//! Local SQLite store and the queries that feed the trust engine.

use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;

use crate::model::{Address, GatekeeperMode, Placement, Reason, RuleStatus, SenderStatus};
use crate::trust::SenderFacts;

const SCHEMA: &str = include_str!("schema.sql");

/// The screens in the sidebar (§3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum View {
    Inbox,
    Gatekeeper,
    Sent,
    Drafts,
    Archive,
    Spam,
    Trash,
    Starred,
}

/// One row in a message list, shaped for the UI.
#[derive(Debug, Clone, serde::Serialize)]
pub struct MessageSummary {
    pub gmail_message_id: String,
    pub gmail_thread_id: String,
    pub sender_name: Option<String>,
    pub sender_email: String,
    pub sender_domain: String,
    pub sender_status: SenderStatus,
    pub subject: Option<String>,
    pub snippet: Option<String>,
    pub received_at: i64,
    pub is_unread: bool,
    pub is_starred: bool,
    pub placement: Placement,
    pub reason: Option<Reason>,
}

impl MessageSummary {
    /// The "why is this here?" line (§10).
    pub fn explanation(&self) -> Option<String> {
        Some(self.reason.as_ref()?.explain(&self.sender_email))
    }
}

/// What is actually waiting on a decision: gated mail whose sender the user has
/// not ruled on yet.
///
/// Shared by the queue and by the sidebar count deliberately. They used to carry
/// separate predicates and drifted: the count kept including mail from senders
/// already blocked, so the badge read 69 over an empty queue.
const AWAITING_DECISION: &str = "m.placement IN ('gatekeeper', 'blocked')
     AND m.label_ids NOT LIKE '%\"TRASH\"%'
     AND s.status = 'unknown'";

/// The columns `map_message_row` expects, in order.
const MESSAGE_COLUMNS: &str = "m.gmail_message_id, m.gmail_thread_id, s.display_name, \
     s.email, s.domain, s.status, m.subject, m.snippet, m.received_at, \
     m.is_unread, m.is_starred, m.placement, m.reason";

fn map_message_row(r: &rusqlite::Row) -> rusqlite::Result<MessageSummary> {
    Ok(MessageSummary {
        gmail_message_id: r.get(0)?,
        gmail_thread_id: r.get(1)?,
        sender_name: r.get(2)?,
        sender_email: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
        sender_domain: r.get::<_, Option<String>>(4)?.unwrap_or_default(),
        sender_status: r
            .get::<_, Option<String>>(5)?
            .as_deref()
            .and_then(SenderStatus::parse)
            .unwrap_or(SenderStatus::Unknown),
        subject: r.get(6)?,
        snippet: r.get(7)?,
        received_at: r.get(8)?,
        is_unread: r.get::<_, i64>(9)? == 1,
        is_starred: r.get::<_, i64>(10)? == 1,
        placement: r
            .get::<_, String>(11)?
            .as_str()
            .pipe(Placement::parse)
            .unwrap_or(Placement::Inbox),
        reason: r
            .get::<_, Option<String>>(12)?
            .and_then(|raw| serde_json::from_str(&raw).ok()),
    })
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct AccountRow {
    pub id: i64,
    pub email: String,
    pub initial_sync_done: bool,
}

/// A rule the user has set on a sender or a domain, in either direction.
#[derive(Debug, Clone, serde::Serialize)]
pub struct RuleEntry {
    pub kind: RuleKind,
    /// The address or domain the rule is written against.
    pub target: String,
    pub display_name: Option<String>,
    pub domain: String,
    pub message_count: i64,
    pub latest_received_at: Option<i64>,
    pub decided_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleKind {
    Sender,
    Domain,
}

/// Tiny helper so the row mapping above reads left to right.
trait Pipe: Sized {
    fn pipe<T>(self, f: impl FnOnce(Self) -> T) -> T {
        f(self)
    }
}
impl<T> Pipe for T {}

/// A sender, grouped with everything they've sent — enough to rule on them in
/// one decision. Used by the queue and by the inbox-sender list.
#[derive(Debug, Clone, serde::Serialize)]
pub struct SenderSummary {
    pub sender_email: String,
    pub sender_name: Option<String>,
    pub domain: String,
    pub sender_status: SenderStatus,
    pub message_count: i64,
    pub unread_count: i64,
    pub latest_subject: Option<String>,
    pub latest_snippet: Option<String>,
    pub latest_received_at: i64,
    /// Gated messages from this sender's whole domain, so "Block domain" can
    /// say what it would actually sweep up.
    pub domain_message_count: i64,
    pub reason: Option<Reason>,
}

impl SenderSummary {
    pub fn explanation(&self) -> Option<String> {
        Some(self.reason.as_ref()?.explain(&self.sender_email))
    }
}

/// The cached metadata for one message, as the sync engine assembles it.
#[derive(Debug, Clone)]
pub struct MessageRecord {
    pub gmail_message_id: String,
    pub gmail_thread_id: String,
    pub sender_id: Option<i64>,
    pub subject: Option<String>,
    pub snippet: Option<String>,
    pub received_at: i64,
    pub label_ids: Vec<String>,
    pub list_id: Option<String>,
    pub is_unread: bool,
    pub is_starred: bool,
    pub placement: Placement,
    pub reason: Option<Reason>,
}

pub struct Db {
    conn: Connection,
}

impl Db {
    pub fn open(path: &Path) -> Result<Db> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).context("creating the data directory")?;
        }
        let conn = Connection::open(path).context("opening the local database")?;
        Db::init(conn)
    }

    /// In-memory database, for tests.
    pub fn open_in_memory() -> Result<Db> {
        Db::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> Result<Db> {
        // WAL keeps the UI readable while a sync writes. `foreign_keys` is off
        // by default in SQLite and the cascades above depend on it.
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.execute_batch(SCHEMA)
            .context("applying the database schema")?;
        migrate(&conn).context("migrating the database")?;
        Ok(Db { conn })
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    // ---- accounts ----

    /// Finds the account for `email`, creating it on first connect.
    pub fn upsert_account(&self, address: &Address) -> Result<i64> {
        let now = now_ms();
        self.conn.execute(
            "INSERT INTO accounts (email, canonical_email, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?3)
             ON CONFLICT (email) DO UPDATE SET updated_at = ?3",
            params![address.email, address.canonical, now],
        )?;
        let id = self.conn.query_row(
            "SELECT id FROM accounts WHERE email = ?1",
            params![address.email],
            |r| r.get(0),
        )?;
        // The account's own address is always one of its aliases.
        self.add_alias(id, address)?;
        Ok(id)
    }

    pub fn add_alias(&self, account_id: i64, address: &Address) -> Result<()> {
        self.conn.execute(
            "INSERT INTO account_aliases (account_id, email, canonical)
             VALUES (?1, ?2, ?3)
             ON CONFLICT (account_id, canonical) DO NOTHING",
            params![account_id, address.email, address.canonical],
        )?;
        Ok(())
    }

    /// The account to reopen on launch: whichever the user last had open,
    /// falling back to the most recently touched.
    pub fn active_account(&self) -> Result<Option<(i64, String)>> {
        if let Some(email) = self.setting("active_account")? {
            if let Some(row) = self
                .conn
                .query_row(
                    "SELECT id, email FROM accounts WHERE email = ?1",
                    params![email],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?
            {
                return Ok(Some(row));
            }
        }
        Ok(self
            .conn
            .query_row(
                "SELECT id, email FROM accounts ORDER BY updated_at DESC LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
    }

    pub fn set_active_account(&self, email: &str) -> Result<()> {
        self.set_setting("active_account", email)
    }

    /// Every connected account, for the switcher.
    pub fn list_accounts(&self) -> Result<Vec<AccountRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, email, initial_sync_done FROM accounts ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(AccountRow {
                id: r.get(0)?,
                email: r.get(1)?,
                initial_sync_done: r.get::<_, i64>(2)? == 1,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn account_id_for(&self, email: &str) -> Result<Option<i64>> {
        Ok(self
            .conn
            .query_row("SELECT id FROM accounts WHERE email = ?1", params![email], |r| {
                r.get(0)
            })
            .optional()?)
    }

    /// Removes an account and, by cascade, everything cached for it.
    pub fn delete_account(&self, account_id: i64) -> Result<()> {
        self.conn
            .execute("DELETE FROM accounts WHERE id = ?1", params![account_id])?;
        Ok(())
    }

    fn setting(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row("SELECT value FROM settings WHERE key = ?1", params![key], |r| {
                r.get(0)
            })
            .optional()?)
    }

    fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        self.conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT (key) DO UPDATE SET value = ?2",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn set_history_id(&self, account_id: i64, history_id: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE accounts SET history_id = ?2, updated_at = ?3 WHERE id = ?1",
            params![account_id, history_id, now_ms()],
        )?;
        Ok(())
    }

    pub fn history_id(&self, account_id: i64) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row(
                "SELECT history_id FROM accounts WHERE id = ?1",
                params![account_id],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten())
    }

    // ---- senders ----

    /// Records that a sender exists and was seen at `seen_at`. Never changes an
    /// existing `status`: only the user does that.
    pub fn touch_sender(&self, account_id: i64, address: &Address, seen_at: i64) -> Result<i64> {
        let now = now_ms();
        self.conn.execute(
            "INSERT INTO senders
                 (account_id, email, canonical, display_name, domain,
                  first_seen, last_seen, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?7)
             ON CONFLICT (account_id, canonical) DO UPDATE SET
                 display_name = COALESCE(excluded.display_name, senders.display_name),
                 first_seen   = MIN(COALESCE(senders.first_seen, excluded.first_seen), excluded.first_seen),
                 last_seen    = MAX(COALESCE(senders.last_seen, excluded.last_seen), excluded.last_seen),
                 updated_at   = ?7",
            params![
                account_id,
                address.email,
                address.canonical,
                address.display_name,
                address.domain,
                seen_at,
                now
            ],
        )?;
        Ok(self.conn.query_row(
            "SELECT id FROM senders WHERE account_id = ?1 AND canonical = ?2",
            params![account_id, address.canonical],
            |r| r.get(0),
        )?)
    }

    pub fn set_sender_status(
        &self,
        account_id: i64,
        address: &Address,
        status: SenderStatus,
    ) -> Result<i64> {
        let id = self.touch_sender(account_id, address, now_ms())?;
        self.conn.execute(
            "UPDATE senders SET status = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, status.as_str(), now_ms()],
        )?;
        Ok(id)
    }

    fn sender_status(&self, account_id: i64, canonical: &str) -> Result<SenderStatus> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT status FROM senders WHERE account_id = ?1 AND canonical = ?2",
                params![account_id, canonical],
                |r| r.get(0),
            )
            .optional()?;
        Ok(raw
            .as_deref()
            .and_then(SenderStatus::parse)
            .unwrap_or(SenderStatus::Unknown))
    }

    /// Returns a sender to undecided, undoing an Allow or a Block.
    ///
    /// Their mail stays where it currently is; only the rule goes. Inferred
    /// trust (sent-to, seen-before) is untouched and will apply again, which is
    /// the point — "undecided" means the engine gets to decide.
    pub fn clear_sender_rule(&self, account_id: i64, address: &Address) -> Result<()> {
        self.conn.execute(
            "UPDATE senders SET status = 'unknown', updated_at = ?3
             WHERE account_id = ?1 AND canonical = ?2",
            params![account_id, address.canonical, now_ms()],
        )?;
        Ok(())
    }

    /// How much mail from this sender is currently sitting in the inbox.
    ///
    /// Drives the "also remove the 84 already in your inbox?" prompt, so a
    /// block never silently empties a chunk of the inbox.
    pub fn count_inbox_from_sender(&self, account_id: i64, canonical: &str) -> Result<i64> {
        Ok(self.conn.query_row(
            "SELECT COUNT(*) FROM messages m JOIN senders s ON s.id = m.sender_id
             WHERE m.account_id = ?1 AND s.canonical = ?2
               AND m.placement = 'inbox' AND m.label_ids LIKE '%\"INBOX\"%'",
            params![account_id, canonical],
            |r| r.get(0),
        )?)
    }

    pub fn count_inbox_from_domain(&self, account_id: i64, domain: &str) -> Result<i64> {
        Ok(self.conn.query_row(
            "SELECT COUNT(*) FROM messages m JOIN senders s ON s.id = m.sender_id
             WHERE m.account_id = ?1 AND (s.domain = ?2 OR s.domain LIKE '%.' || ?2)
               AND m.placement = 'inbox' AND m.label_ids LIKE '%\"INBOX\"%'",
            params![account_id, domain.to_lowercase()],
            |r| r.get(0),
        )?)
    }

    pub fn count_queued_from_sender(&self, account_id: i64, canonical: &str) -> Result<i64> {
        Ok(self.conn.query_row(
            "SELECT COUNT(*) FROM messages m JOIN senders s ON s.id = m.sender_id
             WHERE m.account_id = ?1 AND s.canonical = ?2
               AND m.placement IN ('gatekeeper', 'blocked')",
            params![account_id, canonical],
            |r| r.get(0),
        )?)
    }

    pub fn count_queued_from_domain(&self, account_id: i64, domain: &str) -> Result<i64> {
        Ok(self.conn.query_row(
            "SELECT COUNT(*) FROM messages m JOIN senders s ON s.id = m.sender_id
             WHERE m.account_id = ?1 AND (s.domain = ?2 OR s.domain LIKE '%.' || ?2)
               AND m.placement IN ('gatekeeper', 'blocked')",
            params![account_id, domain.to_lowercase()],
            |r| r.get(0),
        )?)
    }

    // ---- rules ----

    pub fn set_domain_rule(&self, account_id: i64, domain: &str, status: RuleStatus) -> Result<()> {
        let now = now_ms();
        self.conn.execute(
            "INSERT INTO domain_rules (account_id, domain, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?4)
             ON CONFLICT (account_id, domain) DO UPDATE SET status = ?3, updated_at = ?4",
            params![account_id, domain.to_lowercase(), status.as_str(), now],
        )?;
        Ok(())
    }

    pub fn clear_domain_rule(&self, account_id: i64, domain: &str) -> Result<()> {
        self.conn.execute(
            "DELETE FROM domain_rules WHERE account_id = ?1 AND domain = ?2",
            params![account_id, domain.to_lowercase()],
        )?;
        Ok(())
    }

    /// Finds the rule governing `domain`, checking the exact domain first and
    /// then walking up to its parents.
    ///
    /// Real senders spread themselves across subdomains — one retailer here
    /// sends from `mail.`, `info.` and `feature.` of the same site, and Apple
    /// uses six. Matching only the exact domain would make "Allow domain" mean
    /// "allow one of this brand's six domains", so the user would keep meeting
    /// the same sender in the queue and reasonably conclude the feature is
    /// broken (§4 rule 4).
    ///
    /// The most specific rule still wins, so blocking `mail.example.com` holds
    /// even under a trusted `example.com`.
    fn domain_rule(&self, account_id: i64, domain: &str) -> Result<Option<RuleStatus>> {
        for candidate in domain_candidates(domain) {
            let raw: Option<String> = self
                .conn
                .query_row(
                    "SELECT status FROM domain_rules WHERE account_id = ?1 AND domain = ?2",
                    params![account_id, candidate],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(status) = raw.as_deref().and_then(RuleStatus::parse) {
                return Ok(Some(status));
            }
        }
        Ok(None)
    }

    pub fn set_list_rule(&self, account_id: i64, list_id: &str, status: RuleStatus) -> Result<()> {
        let now = now_ms();
        self.conn.execute(
            "INSERT INTO list_rules (account_id, list_id, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?4)
             ON CONFLICT (account_id, list_id) DO UPDATE SET status = ?3, updated_at = ?4",
            params![account_id, list_id.to_lowercase(), status.as_str(), now],
        )?;
        Ok(())
    }

    fn list_rule(&self, account_id: i64, list_id: &str) -> Result<Option<RuleStatus>> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT status FROM list_rules WHERE account_id = ?1 AND list_id = ?2",
                params![account_id, list_id.to_lowercase()],
                |r| r.get(0),
            )
            .optional()?;
        Ok(raw.as_deref().and_then(RuleStatus::parse))
    }

    // ---- inferred trust ----

    /// Records that the user sent mail to `address` — §4 rule 1, the strongest
    /// signal the gatekeeper has.
    pub fn record_sent_to(&self, account_id: i64, address: &Address, sent_at: i64) -> Result<()> {
        self.conn.execute(
            "INSERT INTO sent_recipients (account_id, canonical, last_sent_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT (account_id, canonical) DO UPDATE SET
                 last_sent_at = MAX(sent_recipients.last_sent_at, ?3)",
            params![account_id, address.canonical, sent_at],
        )?;
        Ok(())
    }

    fn user_sent_to(&self, account_id: i64, canonical: &str) -> Result<bool> {
        Ok(self.conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM sent_recipients
                            WHERE account_id = ?1 AND canonical = ?2)",
            params![account_id, canonical],
            |r| r.get::<_, i64>(0),
        )? == 1)
    }

    fn is_own_address(&self, account_id: i64, canonical: &str) -> Result<bool> {
        Ok(self.conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM account_aliases
                            WHERE account_id = ?1 AND canonical = ?2)",
            params![account_id, canonical],
            |r| r.get::<_, i64>(0),
        )? == 1)
    }

    /// Whether mail from this sender has reached the user before `before`.
    ///
    /// Messages still sitting in the queue don't count: a stranger sending
    /// twice must not talk their way in on the second try.
    fn seen_before(&self, account_id: i64, canonical: &str, before: i64) -> Result<bool> {
        Ok(self.conn.query_row(
            "SELECT EXISTS (
                 SELECT 1 FROM messages m
                 JOIN senders s ON s.id = m.sender_id
                 WHERE m.account_id = ?1
                   AND s.canonical = ?2
                   AND m.received_at < ?3
                   AND m.placement = 'inbox'
             )",
            params![account_id, canonical, before],
            |r| r.get::<_, i64>(0),
        )? == 1)
    }

    fn thread_accepted(&self, account_id: i64, thread_id: &str) -> Result<bool> {
        Ok(self
            .conn
            .query_row(
                "SELECT accepted FROM threads WHERE account_id = ?1 AND gmail_thread_id = ?2",
                params![account_id, thread_id],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .unwrap_or(0)
            == 1)
    }

    pub fn accept_thread(&self, account_id: i64, thread_id: &str) -> Result<()> {
        let now = now_ms();
        self.conn.execute(
            "INSERT INTO threads (account_id, gmail_thread_id, accepted, created_at, updated_at)
             VALUES (?1, ?2, 1, ?3, ?3)
             ON CONFLICT (account_id, gmail_thread_id) DO UPDATE SET
                 accepted = 1, updated_at = ?3",
            params![account_id, thread_id, now],
        )?;
        Ok(())
    }

    // ---- the lookup the engine runs on ----

    /// Gathers everything `trust::decide` needs for one incoming message.
    pub fn facts_for(
        &self,
        account_id: i64,
        address: &Address,
        list_id: Option<&str>,
        thread_id: &str,
        received_at: i64,
    ) -> Result<SenderFacts> {
        let list_rule = match list_id {
            Some(id) => self.list_rule(account_id, id)?,
            None => None,
        };
        Ok(SenderFacts {
            is_own_address: self.is_own_address(account_id, &address.canonical)?,
            sender_status: self.sender_status(account_id, &address.canonical)?,
            domain_rule: self.domain_rule(account_id, &address.domain)?,
            list_rule,
            user_sent_to: self.user_sent_to(account_id, &address.canonical)?,
            seen_before: self.seen_before(account_id, &address.canonical, received_at)?,
            thread_accepted: self.thread_accepted(account_id, thread_id)?,
            list_id: list_id.map(str::to_string),
            address: address.clone(),
        })
    }

    // ---- messages and threads ----

    /// Inserts or updates the cached metadata for one message.
    ///
    /// `placement` is only written on insert. Once the gatekeeper has ruled on
    /// a message, a later sync seeing the same message again must not silently
    /// re-file it — the user may have acted on it in between.
    pub fn upsert_message(&self, account_id: i64, m: &MessageRecord) -> Result<i64> {
        let now = now_ms();
        self.conn.execute(
            "INSERT INTO messages
                 (account_id, gmail_message_id, gmail_thread_id, sender_id, subject,
                  snippet, received_at, label_ids, list_id, is_unread, is_starred,
                  placement, reason, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14)
             ON CONFLICT (account_id, gmail_message_id) DO UPDATE SET
                 label_ids  = excluded.label_ids,
                 is_unread  = excluded.is_unread,
                 is_starred = excluded.is_starred,
                 snippet    = excluded.snippet,
                 updated_at = ?14",
            params![
                account_id,
                m.gmail_message_id,
                m.gmail_thread_id,
                m.sender_id,
                m.subject,
                m.snippet,
                m.received_at,
                serde_json::to_string(&m.label_ids)?,
                m.list_id,
                m.is_unread as i64,
                m.is_starred as i64,
                m.placement.as_str(),
                m.reason.as_ref().map(|r| serde_json::to_string(r)).transpose()?,
                now,
            ],
        )?;
        Ok(self.conn.query_row(
            "SELECT id FROM messages WHERE account_id = ?1 AND gmail_message_id = ?2",
            params![account_id, m.gmail_message_id],
            |r| r.get(0),
        )?)
    }

    /// Re-files a message the user has ruled on.
    pub fn set_message_placement(
        &self,
        account_id: i64,
        gmail_message_id: &str,
        placement: Placement,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE messages SET placement = ?3, updated_at = ?4
             WHERE account_id = ?1 AND gmail_message_id = ?2",
            params![account_id, gmail_message_id, placement.as_str(), now_ms()],
        )?;
        Ok(())
    }

    /// Re-files a message as part of a user decision, remembering where it came
    /// from so the decision can be undone.
    ///
    /// A block moves mail out of the queue *and* out of the inbox in one go, so
    /// "put it back" has two different answers and undo has to know which is
    /// which. The previous placement is only overwritten when the message
    /// actually moves: re-blocking someone already blocked must not overwrite
    /// the inbox they were originally swept from.
    pub fn move_by_decision(
        &self,
        account_id: i64,
        gmail_message_id: &str,
        placement: Placement,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE messages
                SET previous_placement = CASE WHEN placement <> ?3
                                              THEN placement
                                              ELSE previous_placement END,
                    placement = ?3,
                    updated_at = ?4
              WHERE account_id = ?1 AND gmail_message_id = ?2",
            params![account_id, gmail_message_id, placement.as_str(), now_ms()],
        )?;
        Ok(())
    }

    /// The messages a decision moved, paired with where they were before it.
    ///
    /// Messages that never moved carry no previous placement and are left out,
    /// which is what makes undo a no-op rather than a guess for mail the app
    /// has not touched.
    pub fn moved_by_decision(
        &self,
        account_id: i64,
        address: &Address,
        whole_domain: bool,
    ) -> Result<Vec<(String, Placement)>> {
        let sql = format!(
            "SELECT m.gmail_message_id, m.previous_placement
               FROM messages m JOIN senders s ON s.id = m.sender_id
              WHERE m.account_id = ?1 AND {}
                AND m.previous_placement IS NOT NULL
                AND m.previous_placement <> m.placement",
            if whole_domain {
                "(s.domain = ?2 OR s.domain LIKE '%.' || ?2)"
            } else {
                "s.canonical = ?2"
            }
        );
        let target = if whole_domain {
            address.domain.clone()
        } else {
            address.canonical.clone()
        };
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map(params![account_id, target], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (id, previous) = row?;
            if let Some(placement) = Placement::parse(&previous) {
                out.push((id, placement));
            }
        }
        Ok(out)
    }

    /// Puts a message back where it was and forgets the decision that moved it,
    /// so a second undo can't move it again.
    pub fn restore_placement(
        &self,
        account_id: i64,
        gmail_message_id: &str,
        placement: Placement,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE messages
                SET placement = ?3, previous_placement = NULL, updated_at = ?4
              WHERE account_id = ?1 AND gmail_message_id = ?2",
            params![account_id, gmail_message_id, placement.as_str(), now_ms()],
        )?;
        Ok(())
    }

    pub fn touch_thread(
        &self,
        account_id: i64,
        thread_id: &str,
        subject: Option<&str>,
        last_message_at: i64,
    ) -> Result<()> {
        let now = now_ms();
        self.conn.execute(
            "INSERT INTO threads
                 (account_id, gmail_thread_id, subject, last_message_at, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)
             ON CONFLICT (account_id, gmail_thread_id) DO UPDATE SET
                 subject         = COALESCE(threads.subject, excluded.subject),
                 last_message_at = MAX(COALESCE(threads.last_message_at, 0), excluded.last_message_at),
                 updated_at      = ?5",
            params![account_id, thread_id, subject, last_message_at, now],
        )?;
        Ok(())
    }

    pub fn record_decision(
        &self,
        account_id: i64,
        message_id: Option<i64>,
        sender_id: Option<i64>,
        decision: &str,
    ) -> Result<()> {
        self.conn.execute(
            "INSERT INTO gatekeeper_decisions
                 (account_id, message_id, sender_id, decision, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![account_id, message_id, sender_id, decision, now_ms()],
        )?;
        Ok(())
    }

    pub fn count_by_placement(&self, account_id: i64, placement: Placement) -> Result<i64> {
        Ok(self.conn.query_row(
            "SELECT COUNT(*) FROM messages WHERE account_id = ?1 AND placement = ?2",
            params![account_id, placement.as_str()],
            |r| r.get(0),
        )?)
    }

    /// Whether we've already cached this message, so a re-sync can skip it.
    pub fn has_message(&self, account_id: i64, gmail_message_id: &str) -> Result<bool> {
        Ok(self.conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM messages
                            WHERE account_id = ?1 AND gmail_message_id = ?2)",
            params![account_id, gmail_message_id],
            |r| r.get::<_, i64>(0),
        )? == 1)
    }

    /// Messages for one screen of the app.
    ///
    /// `Inbox`, `Gatekeeper` and the Gmail folders are all views over the same
    /// table — placement decides the first two, Gmail's own labels the rest.
    pub fn list_messages(
        &self,
        account_id: i64,
        view: View,
        query: Option<&str>,
        unread_only: bool,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<MessageSummary>> {
        // Gmail's labels stay authoritative for its own folders, so a message
        // the user trashed on their phone leaves these lists on next sync
        // without needing a placement of its own.
        let predicate = match view {
            View::Inbox => {
                "m.placement = 'inbox' AND m.label_ids LIKE '%\"INBOX\"%'
                 AND m.label_ids NOT LIKE '%\"TRASH\"%' AND m.label_ids NOT LIKE '%\"SPAM\"%'"
            }
            View::Gatekeeper => AWAITING_DECISION,
            View::Sent => "m.label_ids LIKE '%\"SENT\"%'",
            View::Drafts => "m.label_ids LIKE '%\"DRAFT\"%'",
            View::Spam => "m.label_ids LIKE '%\"SPAM\"%'",
            View::Trash => "m.label_ids LIKE '%\"TRASH\"%'",
            View::Starred => {
                "m.is_starred = 1 AND m.label_ids NOT LIKE '%\"TRASH\"%'"
            }
            View::Archive => {
                "m.label_ids NOT LIKE '%\"INBOX\"%' AND m.label_ids NOT LIKE '%\"TRASH\"%'
                 AND m.label_ids NOT LIKE '%\"SPAM\"%' AND m.label_ids NOT LIKE '%\"SENT\"%'
                 AND m.placement = 'inbox'"
            }
        };

        // Search runs against the local cache only. Gmail's own search would be
        // better, but it can't know a message's gatekeeper placement, so a
        // remote hit would have nothing to render in these views.
        let needle = query.map(|q| format!("%{}%", q.trim().to_lowercase()));
        let search = if needle.is_some() {
            "AND (LOWER(m.subject) LIKE ?4 OR LOWER(m.snippet) LIKE ?4
                  OR LOWER(s.email) LIKE ?4 OR LOWER(COALESCE(s.display_name, '')) LIKE ?4)"
        } else {
            ""
        };
        let unread = if unread_only { "AND m.is_unread = 1" } else { "" };

        let sql = format!(
            "SELECT {MESSAGE_COLUMNS}
             FROM messages m LEFT JOIN senders s ON s.id = m.sender_id
             WHERE m.account_id = ?1 AND {predicate} {unread} {search}
             ORDER BY m.received_at DESC
             LIMIT ?2 OFFSET ?3"
        );

        let mut stmt = self.conn.prepare(&sql)?;
        let rows = match &needle {
            Some(n) => stmt.query_map(params![account_id, limit, offset, n], map_message_row)?,
            None => stmt.query_map(params![account_id, limit, offset], map_message_row)?,
        };
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// The Gatekeeper queue, one row per sender rather than per message.
    ///
    /// A real mailbox produces thousands of gated messages from only a few
    /// hundred senders — one bank alert address accounted for 571 of 3,621 in
    /// testing. Listing messages would bury the user in identical cards; the
    /// decision they actually want to make is about the sender, once.
    ///
    /// `domain_message_count` lets the UI offer "block the whole domain" with
    /// an honest count of what that would sweep up.
    pub fn list_gatekeeper_senders(
        &self,
        account_id: i64,
        limit: i64,
    ) -> Result<Vec<SenderSummary>> {
        self.senders_grouped(account_id, AWAITING_DECISION, limit)
    }

    /// Senders currently reaching the inbox on inferred trust alone.
    ///
    /// These are the people §4 rules 1 and 2 let through without the user ever
    /// deciding anything — which means they appear on no rules screen and, until
    /// this existed, could only be managed by opening one of their messages.
    /// A sender you can see in your inbox but cannot find anywhere to act on is
    /// a dead end.
    pub fn list_inbox_senders(&self, account_id: i64, limit: i64) -> Result<Vec<SenderSummary>> {
        self.senders_grouped(
            account_id,
            "m.placement = 'inbox'
             AND m.label_ids LIKE '%\"INBOX\"%'
             AND m.label_ids NOT LIKE '%\"TRASH\"%'
             AND m.label_ids NOT LIKE '%\"SPAM\"%'
             AND m.label_ids NOT LIKE '%\"SENT\"%'
             AND s.status = 'unknown'",
            limit,
        )
    }

    /// Groups messages by sender under an arbitrary predicate.
    fn senders_grouped(
        &self,
        account_id: i64,
        predicate: &str,
        limit: i64,
    ) -> Result<Vec<SenderSummary>> {
        let mut domain_totals: std::collections::HashMap<String, i64> =
            std::collections::HashMap::new();
        {
            let sql = format!(
                "SELECT s.domain, COUNT(*) FROM messages m
                 JOIN senders s ON s.id = m.sender_id
                 WHERE m.account_id = ?1 AND {predicate}
                 GROUP BY s.domain"
            );
            let mut stmt = self.conn.prepare(&sql)?;
            let rows = stmt.query_map(params![account_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            })?;
            for row in rows {
                let (domain, n) = row?;
                domain_totals.insert(domain, n);
            }
        }

        let sql = format!(
            "SELECT s.id, s.email, s.display_name, s.domain,
                    COUNT(*)                AS n,
                    SUM(m.is_unread)        AS unread,
                    MAX(m.received_at)      AS latest,
                    s.status
             FROM messages m
             JOIN senders s ON s.id = m.sender_id
             WHERE m.account_id = ?1 AND {predicate}
             GROUP BY s.id
             ORDER BY n DESC, latest DESC
             LIMIT ?2"
        );
        let mut stmt = self.conn.prepare(&sql)?;

        let rows = stmt.query_map(params![account_id, limit], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                SenderSummary {
                    sender_email: r.get(1)?,
                    sender_name: r.get(2)?,
                    domain: r.get(3)?,
                    message_count: r.get(4)?,
                    unread_count: r.get::<_, Option<i64>>(5)?.unwrap_or(0),
                    latest_received_at: r.get(6)?,
                    sender_status: r
                        .get::<_, String>(7)?
                        .as_str()
                        .pipe(SenderStatus::parse)
                        .unwrap_or(SenderStatus::Unknown),
                    latest_subject: None,
                    latest_snippet: None,
                    domain_message_count: 0,
                    reason: None,
                },
            ))
        })?;

        let mut out = Vec::new();
        for row in rows {
            let (sender_id, mut sender) = row?;
            // The newest message stands in for the sender, so the user has
            // something concrete to judge rather than an address alone.
            let latest: Option<(Option<String>, Option<String>, Option<String>)> = self
                .conn
                .query_row(
                    &format!(
                        "SELECT m.subject, m.snippet, m.reason FROM messages m
                         JOIN senders s ON s.id = m.sender_id
                         WHERE m.account_id = ?1 AND m.sender_id = ?2 AND {predicate}
                         ORDER BY m.received_at DESC LIMIT 1"
                    ),
                    params![account_id, sender_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            if let Some((subject, snippet, reason)) = latest {
                sender.latest_subject = subject;
                sender.latest_snippet = snippet;
                sender.reason = reason.and_then(|raw| serde_json::from_str(&raw).ok());
            }
            sender.domain_message_count =
                domain_totals.get(&sender.domain).copied().unwrap_or(0);
            out.push(sender);
        }
        Ok(out)
    }

    /// Every rule the user has set in one direction — senders and whole
    /// domains — with what each currently governs.
    ///
    /// Both directions matter as screens. Blocked mail is archived rather than
    /// deleted (§5), so a block needs somewhere to be inspected and undone; and
    /// a trust rule silently widens who reaches the inbox, so it needs the same.
    /// A rule you can't find is a rule you can't revisit.
    pub fn list_rules(&self, account_id: i64, status: RuleStatus) -> Result<Vec<RuleEntry>> {
        let mut out = Vec::new();

        let mut stmt = self.conn.prepare(
            "SELECT s.email, s.display_name, s.domain, s.updated_at,
                    COUNT(m.id), MAX(m.received_at)
             FROM senders s
             LEFT JOIN messages m ON m.sender_id = s.id AND m.account_id = ?1
             WHERE s.account_id = ?1 AND s.status = ?2
             GROUP BY s.id
             ORDER BY s.updated_at DESC",
        )?;
        let rows = stmt.query_map(params![account_id, status.as_str()], |r| {
            Ok(RuleEntry {
                kind: RuleKind::Sender,
                target: r.get(0)?,
                display_name: r.get(1)?,
                domain: r.get(2)?,
                decided_at: r.get(3)?,
                message_count: r.get(4)?,
                latest_received_at: r.get(5)?,
            })
        })?;
        out.extend(rows.collect::<Result<Vec<_>, _>>()?);

        // Domain rules stand on their own: a rule on @example.com need not have
        // produced a single sender row with that status, so counting them
        // separately is the only way the screen reflects every rule in force.
        let mut stmt = self.conn.prepare(
            "SELECT d.domain, d.updated_at,
                    (SELECT COUNT(*) FROM messages m
                     JOIN senders s2 ON s2.id = m.sender_id
                     WHERE m.account_id = ?1
                       AND (s2.domain = d.domain OR s2.domain LIKE '%.' || d.domain)),
                    (SELECT MAX(m.received_at) FROM messages m
                     JOIN senders s2 ON s2.id = m.sender_id
                     WHERE m.account_id = ?1
                       AND (s2.domain = d.domain OR s2.domain LIKE '%.' || d.domain))
             FROM domain_rules d
             WHERE d.account_id = ?1 AND d.status = ?2
             ORDER BY d.updated_at DESC",
        )?;
        let rows = stmt.query_map(params![account_id, status.as_str()], |r| {
            let domain: String = r.get(0)?;
            Ok(RuleEntry {
                kind: RuleKind::Domain,
                target: domain.clone(),
                display_name: None,
                domain,
                decided_at: r.get(1)?,
                message_count: r.get(2)?,
                latest_received_at: r.get(3)?,
            })
        })?;
        out.extend(rows.collect::<Result<Vec<_>, _>>()?);

        out.sort_by_key(|e| std::cmp::Reverse(e.decided_at));
        Ok(out)
    }

    /// Every message from one sender, or from a domain and its subdomains.
    ///
    /// Unlike the folder views this ignores placement and labels entirely — the
    /// point is to show everything that sender has ever sent, including what
    /// the block swept out of sight.
    pub fn list_messages_from(
        &self,
        account_id: i64,
        target: &str,
        whole_domain: bool,
        limit: i64,
    ) -> Result<Vec<MessageSummary>> {
        let (predicate, param) = if whole_domain {
            (
                "(s.domain = ?2 OR s.domain LIKE '%.' || ?2)",
                target.to_lowercase(),
            )
        } else {
            // Matched on the canonical address so Gmail aliases of the same
            // person are gathered together, exactly as the engine treats them.
            match Address::parse(target) {
                Some(a) => ("s.canonical = ?2", a.canonical),
                None => ("s.email = ?2", target.to_lowercase()),
            }
        };

        let sql = format!(
            "SELECT {MESSAGE_COLUMNS}
             FROM messages m JOIN senders s ON s.id = m.sender_id
             WHERE m.account_id = ?1 AND {predicate}
             ORDER BY m.received_at DESC
             LIMIT ?3"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map(params![account_id, param, limit], map_message_row)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn unread_count(&self, account_id: i64, view: View) -> Result<i64> {
        Ok(self
            .list_messages(account_id, view, None, true, i64::MAX, 0)?
            .len() as i64)
    }

    pub fn view_count(&self, account_id: i64, view: View) -> Result<i64> {
        Ok(self
            .list_messages(account_id, view, None, false, i64::MAX, 0)?
            .len() as i64)
    }

    // ---- settings ----

    /// How strict the gatekeeper is for one account (§14, §21).
    pub fn gatekeeper_mode(&self, account_id: i64) -> Result<GatekeeperMode> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT gatekeeper_mode FROM accounts WHERE id = ?1",
                params![account_id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(raw
            .as_deref()
            .and_then(GatekeeperMode::parse)
            .unwrap_or(GatekeeperMode::Balanced))
    }

    pub fn set_gatekeeper_mode(&self, account_id: i64, mode: GatekeeperMode) -> Result<()> {
        self.conn.execute(
            "UPDATE accounts SET gatekeeper_mode = ?2, updated_at = ?3 WHERE id = ?1",
            params![account_id, mode.as_str(), now_ms()],
        )?;
        Ok(())
    }
}

/// Additive migrations, applied after the schema.
///
/// `CREATE TABLE IF NOT EXISTS` silently does nothing to a table that already
/// exists, so a new column on an existing install needs an explicit ALTER. Each
/// step checks for its own effect first, so this is safe to run on every open.
fn migrate(conn: &Connection) -> Result<()> {
    if !column_exists(conn, "accounts", "gatekeeper_mode")? {
        conn.execute(
            "ALTER TABLE accounts ADD COLUMN gatekeeper_mode TEXT NOT NULL DEFAULT 'balanced'",
            [],
        )?;
        // Carry the old global setting onto every existing account, so nobody's
        // gatekeeper quietly changes strictness because they updated the app.
        let previous: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'gatekeeper_mode'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(mode) = previous.as_deref().filter(|m| GatekeeperMode::parse(m).is_some()) {
            conn.execute("UPDATE accounts SET gatekeeper_mode = ?1", params![mode])?;
        }
        conn.execute("DELETE FROM settings WHERE key = 'gatekeeper_mode'", [])?;
    }
    if !column_exists(conn, "messages", "previous_placement")? {
        // Left NULL for existing mail: nothing recorded where it sat before, so
        // undo has nothing to restore it to and says so rather than guessing.
        conn.execute(
            "ALTER TABLE messages ADD COLUMN previous_placement TEXT
                 CHECK (previous_placement IN ('inbox', 'gatekeeper', 'blocked'))",
            [],
        )?;
    }
    Ok(())
}

fn column_exists(conn: &Connection, table: &str, column: &str) -> Result<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        if row.get::<_, String>(1)? == column {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// A domain and its parents, most specific first, stopping before the last two
/// labels.
///
/// `mail.bookmyshow.com` yields `["mail.bookmyshow.com", "bookmyshow.com"]` —
/// never `"com"`, which would let one rule swallow the internet.
///
/// This is a deliberate approximation. A true public-suffix list would know
/// that `example.co.uk` stops at `example.co.uk` rather than `co.uk`; here that
/// only matters if the user creates a rule for a bare suffix like `co.uk`,
/// which nothing in the UI encourages. Worth revisiting if multi-part suffixes
/// show up in practice.
pub fn domain_candidates(domain: &str) -> Vec<String> {
    let domain = domain.trim().trim_matches('.').to_lowercase();
    if domain.is_empty() {
        return Vec::new();
    }
    let labels: Vec<&str> = domain.split('.').collect();
    let mut out = Vec::new();
    for start in 0..labels.len().saturating_sub(1) {
        out.push(labels[start..].join("."));
    }
    if out.is_empty() {
        out.push(domain);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Placement;
    use crate::trust::decide;

    fn addr(raw: &str) -> Address {
        Address::parse(raw).expect("valid test address")
    }

    /// A database with one account, `me@gmail.com`.
    fn db() -> (Db, i64) {
        let db = Db::open_in_memory().unwrap();
        let id = db.upsert_account(&addr("me@gmail.com")).unwrap();
        (db, id)
    }

    fn place(db: &Db, account: i64, from: &str, thread: &str, at: i64) -> Placement {
        let a = addr(from);
        let facts = db.facts_for(account, &a, None, thread, at).unwrap();
        decide(&facts, db.gatekeeper_mode(account).unwrap()).placement
    }

    /// Stores a message the way the sync engine will, so `seen_before` and
    /// thread state have something to read.
    fn record(db: &Db, account: i64, from: &str, thread: &str, at: i64, placement: Placement) {
        let a = addr(from);
        let sender_id = db.touch_sender(account, &a, at).unwrap();
        db.conn
            .execute(
                "INSERT INTO messages
                     (account_id, gmail_message_id, gmail_thread_id, sender_id,
                      received_at, placement, label_ids, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?5, ?5)",
                params![
                    account,
                    format!("msg-{from}-{at}"),
                    thread,
                    sender_id,
                    at,
                    placement.as_str(),
                    if placement == Placement::Inbox { r#"["INBOX"]"# } else { "[]" }
                ],
            )
            .unwrap();
    }

    #[test]
    fn defaults_to_balanced_mode() {
        let (db, account) = db();
        assert_eq!(
            db.gatekeeper_mode(account).unwrap(),
            GatekeeperMode::Balanced
        );
    }

    #[test]
    fn each_account_keeps_its_own_mode() {
        let (db, personal) = db();
        let work = db.upsert_account(&addr("me@work.example")).unwrap();

        db.set_gatekeeper_mode(work, GatekeeperMode::Strict).unwrap();

        // A work mailbox can be strict while the personal one stays balanced.
        assert_eq!(db.gatekeeper_mode(work).unwrap(), GatekeeperMode::Strict);
        assert_eq!(
            db.gatekeeper_mode(personal).unwrap(),
            GatekeeperMode::Balanced
        );

        // And the modes actually govern their own account's decisions.
        record(&db, personal, "john@example.com", "t1", 500, Placement::Inbox);
        record(&db, work, "john@example.com", "t1", 500, Placement::Inbox);
        assert_eq!(
            place(&db, personal, "john@example.com", "t2", 1_000),
            Placement::Inbox
        );
        assert_eq!(
            place(&db, work, "john@example.com", "t2", 1_000),
            Placement::Gatekeeper
        );
    }

    #[test]
    fn a_stranger_is_gated() {
        let (db, account) = db();
        assert_eq!(
            place(&db, account, "john@example.com", "t1", 1_000),
            Placement::Gatekeeper
        );
    }

    #[test]
    fn writing_to_someone_trusts_them() {
        let (db, account) = db();
        db.record_sent_to(account, &addr("john@example.com"), 500)
            .unwrap();
        assert_eq!(
            place(&db, account, "John Smith <john@example.com>", "t1", 1_000),
            Placement::Inbox
        );
    }

    #[test]
    fn gmail_aliases_share_one_trust_decision() {
        let (db, account) = db();
        db.record_sent_to(account, &addr("j.smith@gmail.com"), 500)
            .unwrap();
        // Same person, written differently — still trusted.
        assert_eq!(
            place(&db, account, "jsmith+news@gmail.com", "t1", 1_000),
            Placement::Inbox
        );
    }

    #[test]
    fn a_previously_received_sender_is_not_re_gated() {
        let (db, account) = db();
        record(&db, account, "john@example.com", "t1", 500, Placement::Inbox);
        assert_eq!(
            place(&db, account, "john@example.com", "t2", 1_000),
            Placement::Inbox
        );
    }

    #[test]
    fn a_second_message_from_a_queued_stranger_stays_queued() {
        let (db, account) = db();
        record(
            &db,
            account,
            "spam@example.com",
            "t1",
            500,
            Placement::Gatekeeper,
        );
        assert_eq!(
            place(&db, account, "spam@example.com", "t2", 1_000),
            Placement::Gatekeeper
        );
    }

    #[test]
    fn allowing_a_sender_lets_later_mail_through() {
        let (db, account) = db();
        let a = addr("john@example.com");
        assert_eq!(
            place(&db, account, "john@example.com", "t1", 1_000),
            Placement::Gatekeeper
        );
        db.set_sender_status(account, &a, SenderStatus::Trusted)
            .unwrap();
        assert_eq!(
            place(&db, account, "john@example.com", "t2", 2_000),
            Placement::Inbox
        );
    }

    #[test]
    fn trusting_a_domain_covers_everyone_at_it() {
        let (db, account) = db();
        db.set_domain_rule(account, "github.com", RuleStatus::Trusted)
            .unwrap();
        assert_eq!(
            place(&db, account, "notifications@github.com", "t1", 1_000),
            Placement::Inbox
        );
        assert_eq!(
            place(&db, account, "noreply@github.com", "t2", 1_000),
            Placement::Inbox
        );
    }

    #[test]
    fn blocking_a_domain_blocks_everyone_at_it() {
        let (db, account) = db();
        db.set_domain_rule(account, "Example-Spam.com", RuleStatus::Blocked)
            .unwrap();
        // Rules are stored lowercased, so the header's casing doesn't matter.
        assert_eq!(
            place(&db, account, "Sales <SALES@example-spam.com>", "t1", 1_000),
            Placement::Blocked
        );
    }

    #[test]
    fn domain_candidates_walk_up_to_but_not_past_the_registrable_domain() {
        assert_eq!(
            domain_candidates("mail.bookmyshow.com"),
            vec!["mail.bookmyshow.com", "bookmyshow.com"]
        );
        assert_eq!(domain_candidates("apple.com"), vec!["apple.com"]);
        assert_eq!(
            domain_candidates("a.b.c.example.com"),
            vec![
                "a.b.c.example.com",
                "b.c.example.com",
                "c.example.com",
                "example.com"
            ]
        );
        // Never a bare TLD.
        assert!(!domain_candidates("mail.example.com").contains(&"com".to_string()));
    }

    #[test]
    fn trusting_a_domain_covers_its_subdomains() {
        let (db, account) = db();
        db.set_domain_rule(account, "bookmyshow.com", RuleStatus::Trusted)
            .unwrap();
        // The three domains this brand actually sends from.
        for from in [
            "no-reply@mail.bookmyshow.com",
            "no-reply@info.bookmyshow.com",
            "no-reply@feature.bookmyshow.com",
        ] {
            assert_eq!(place(&db, account, from, "t1", 1_000), Placement::Inbox, "{from}");
        }
        // A lookalike registered elsewhere must not ride along.
        assert_eq!(
            place(&db, account, "no-reply@bookmyshow.com.evil.net", "t2", 1_000),
            Placement::Gatekeeper
        );
    }

    #[test]
    fn a_subdomain_rule_overrides_its_parent() {
        let (db, account) = db();
        db.set_domain_rule(account, "apple.com", RuleStatus::Trusted)
            .unwrap();
        db.set_domain_rule(account, "insideapple.apple.com", RuleStatus::Blocked)
            .unwrap();
        assert_eq!(
            place(&db, account, "no_reply@email.apple.com", "t1", 1_000),
            Placement::Inbox
        );
        assert_eq!(
            place(&db, account, "onlineresearch@insideapple.apple.com", "t2", 1_000),
            Placement::Blocked
        );
    }

    #[test]
    fn clearing_a_rule_returns_a_sender_to_the_engine() {
        let (db, account) = db();
        let a = addr("john@example.com");
        db.set_sender_status(account, &a, SenderStatus::Blocked).unwrap();
        assert_eq!(place(&db, account, "john@example.com", "t1", 1_000), Placement::Blocked);

        db.clear_sender_rule(account, &a).unwrap();
        // Back to undecided: no explicit rule, so it knocks like anyone new.
        assert_eq!(place(&db, account, "john@example.com", "t2", 2_000), Placement::Gatekeeper);

        // And inferred trust applies again rather than staying suppressed.
        db.record_sent_to(account, &a, 1_500).unwrap();
        assert_eq!(place(&db, account, "john@example.com", "t3", 3_000), Placement::Inbox);
    }

    #[test]
    fn block_preview_separates_queued_mail_from_delivered_mail() {
        let (db, account) = db();
        let a = addr("news@example.com");
        record(&db, account, "news@example.com", "t1", 100, Placement::Gatekeeper);
        record(&db, account, "news@example.com", "t2", 200, Placement::Gatekeeper);
        record(&db, account, "news@example.com", "t3", 300, Placement::Inbox);

        assert_eq!(db.count_queued_from_sender(account, &a.canonical).unwrap(), 2);
        // The delivered one is what the user gets asked about before a block
        // reaches into the inbox.
        assert_eq!(db.count_inbox_from_sender(account, &a.canonical).unwrap(), 1);
    }

    #[test]
    fn a_decided_sender_leaves_the_queue() {
        let (db, account) = db();
        let a = addr("news@example.com");
        record(&db, account, "news@example.com", "t1", 100, Placement::Gatekeeper);
        assert_eq!(db.list_gatekeeper_senders(account, 50).unwrap().len(), 1);

        db.set_sender_status(account, &a, SenderStatus::Blocked).unwrap();
        // Blocking must actually clear them, or the queue can never be emptied.
        assert!(db.list_gatekeeper_senders(account, 50).unwrap().is_empty());
    }

    #[test]
    fn a_blocked_sender_survives_a_trusted_domain() {
        let (db, account) = db();
        db.set_domain_rule(account, "company.com", RuleStatus::Trusted)
            .unwrap();
        db.set_sender_status(account, &addr("spam@company.com"), SenderStatus::Blocked)
            .unwrap();
        assert_eq!(
            place(&db, account, "spam@company.com", "t1", 1_000),
            Placement::Blocked
        );
        assert_eq!(
            place(&db, account, "real@company.com", "t2", 1_000),
            Placement::Inbox
        );
    }

    #[test]
    fn accepting_a_thread_keeps_the_conversation_together() {
        let (db, account) = db();
        db.accept_thread(account, "t1").unwrap();
        // A different address replying into an accepted thread still shows up.
        assert_eq!(
            place(&db, account, "colleague@example.com", "t1", 1_000),
            Placement::Inbox
        );
        // But their mail on a fresh thread is still a first contact.
        assert_eq!(
            place(&db, account, "colleague@example.com", "t2", 1_000),
            Placement::Gatekeeper
        );
    }

    #[test]
    fn mail_from_the_users_own_alias_is_never_gated() {
        let (db, account) = db();
        db.add_alias(account, &addr("me+work@gmail.com")).unwrap();
        assert_eq!(
            place(&db, account, "me@gmail.com", "t1", 1_000),
            Placement::Inbox
        );
    }

    #[test]
    fn strict_mode_gates_a_merely_familiar_sender() {
        let (db, account) = db();
        db.set_gatekeeper_mode(account, GatekeeperMode::Strict).unwrap();
        record(&db, account, "john@example.com", "t1", 500, Placement::Inbox);
        assert_eq!(
            place(&db, account, "john@example.com", "t2", 1_000),
            Placement::Gatekeeper
        );
    }

    #[test]
    fn a_user_decision_is_not_overwritten_by_later_sync() {
        let (db, account) = db();
        let a = addr("john@example.com");
        db.set_sender_status(account, &a, SenderStatus::Blocked)
            .unwrap();
        // Sync sees the sender again; touch_sender must not reset the status.
        db.touch_sender(account, &a, 9_000).unwrap();
        assert_eq!(
            db.sender_status(account, &a.canonical).unwrap(),
            SenderStatus::Blocked
        );
    }

    /// The sidebar badge and the queue have to answer the same question. They
    /// once didn't: mail from senders the user had already blocked kept counting
    /// towards the badge, which read 69 over an empty queue.
    #[test]
    fn the_gatekeeper_count_only_counts_what_the_queue_shows() {
        let (db, account) = db();

        // A stranger knocking...
        record(&db, account, "new@example.com", "t1", 500, Placement::Gatekeeper);
        // ...and mail from someone already blocked, which is decided, not waiting.
        record(&db, account, "spam@bad.example", "t2", 600, Placement::Blocked);
        record(&db, account, "spam@bad.example", "t3", 700, Placement::Blocked);
        db.set_sender_status(account, &addr("spam@bad.example"), SenderStatus::Blocked)
            .unwrap();

        let queue = db.list_gatekeeper_senders(account, 500).unwrap();
        assert_eq!(queue.len(), 1, "only the undecided sender is still waiting");

        let waiting: i64 = queue.iter().map(|s| s.message_count).sum();
        assert_eq!(waiting, 1);
        assert_eq!(db.view_count(account, View::Gatekeeper).unwrap(), waiting);
    }

    /// The other direction: a domain block leaves each sender's own status
    /// `unknown`, so their mail is still awaiting a decision on them personally
    /// and has to keep counting.
    #[test]
    fn mail_blocked_by_a_domain_rule_still_counts() {
        let (db, account) = db();
        record(&db, account, "sales@ads.example", "t1", 500, Placement::Blocked);

        let queue = db.list_gatekeeper_senders(account, 500).unwrap();
        assert_eq!(queue.len(), 1);
        assert_eq!(db.view_count(account, View::Gatekeeper).unwrap(), 1);
    }

    fn placement_of(db: &Db, gmail_message_id: &str) -> Placement {
        db.conn
            .query_row(
                "SELECT placement FROM messages WHERE gmail_message_id = ?1",
                params![gmail_message_id],
                |r| r.get::<_, String>(0),
            )
            .unwrap()
            .as_str()
            .pipe(Placement::parse)
            .unwrap()
    }

    /// Blocking from the queue sweeps gated mail and delivered mail in one
    /// action, so undo has two destinations to honour, not one.
    #[test]
    fn undo_puts_each_message_back_where_it_came_from() {
        let (db, account) = db();
        let a = addr("news@example.com");
        record(&db, account, &a.email, "t1", 500, Placement::Inbox);
        record(&db, account, &a.email, "t2", 600, Placement::Gatekeeper);
        let delivered = format!("msg-{}-500", a.email);
        let gated = format!("msg-{}-600", a.email);

        // The block: both end up blocked.
        for id in [&delivered, &gated] {
            db.move_by_decision(account, id, Placement::Blocked).unwrap();
        }
        assert_eq!(placement_of(&db, &delivered), Placement::Blocked);
        assert_eq!(placement_of(&db, &gated), Placement::Blocked);

        let moved = db.moved_by_decision(account, &a, false).unwrap();
        assert_eq!(moved.len(), 2);
        for (id, previous) in &moved {
            db.restore_placement(account, id, *previous).unwrap();
        }

        // Each goes home, rather than both landing in whichever pile is easier.
        assert_eq!(placement_of(&db, &delivered), Placement::Inbox);
        assert_eq!(placement_of(&db, &gated), Placement::Gatekeeper);

        // And undo is spent: pressing it twice must not move anything again.
        assert!(db.moved_by_decision(account, &a, false).unwrap().is_empty());
    }

    /// Blocking someone already blocked must not rewrite history — the inbox is
    /// still where their mail has to go back to.
    #[test]
    fn re_deciding_keeps_the_placement_the_first_decision_moved_from() {
        let (db, account) = db();
        let a = addr("news@example.com");
        record(&db, account, &a.email, "t1", 500, Placement::Inbox);
        let id = format!("msg-{}-500", a.email);

        db.move_by_decision(account, &id, Placement::Blocked).unwrap();
        db.move_by_decision(account, &id, Placement::Blocked).unwrap();

        let moved = db.moved_by_decision(account, &a, false).unwrap();
        assert_eq!(moved, vec![(id, Placement::Inbox)]);
    }

    /// Mail the app has never moved has nowhere to be put back to, so undo
    /// leaves it alone instead of inventing a placement for it.
    #[test]
    fn undo_ignores_mail_no_decision_ever_moved() {
        let (db, account) = db();
        let a = addr("news@example.com");
        record(&db, account, &a.email, "t1", 500, Placement::Inbox);

        assert!(db.moved_by_decision(account, &a, false).unwrap().is_empty());
    }

    #[test]
    fn first_and_last_seen_widen_as_mail_arrives() {
        let (db, account) = db();
        let a = addr("john@example.com");
        db.touch_sender(account, &a, 5_000).unwrap();
        db.touch_sender(account, &a, 1_000).unwrap();
        db.touch_sender(account, &a, 9_000).unwrap();
        let (first, last): (i64, i64) = db
            .conn
            .query_row(
                "SELECT first_seen, last_seen FROM senders WHERE canonical = ?1",
                params![a.canonical],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((first, last), (1_000, 9_000));
    }
}
