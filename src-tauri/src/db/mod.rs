//! Local SQLite store and the queries that feed the trust engine.

use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashMap;
use std::path::Path;

use crate::model::{Address, GatekeeperMode, Placement, Reason, RuleStatus, SenderStatus};
use crate::trust::SenderFacts;

const SCHEMA: &str = include_str!("schema.sql");

/// How a screen's list is ordered. Every order ends on the newest first and
/// then `id`, so paging is stable.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Sort {
    #[default]
    Newest,
    Oldest,
    /// Important, high, normal, low.
    Priority,
    /// By sender name, A to Z.
    Sender,
    /// Unread first.
    Unread,
}

impl Sort {
    fn order_by(self) -> &'static str {
        match self {
            Sort::Newest => "m.received_at DESC, m.id DESC",
            Sort::Oldest => "m.received_at ASC, m.id ASC",
            Sort::Priority => {
                "CASE m.priority WHEN 'important' THEN 0 WHEN 'high' THEN 1 WHEN 'low' THEN 3 ELSE 2 END,
                 m.received_at DESC, m.id DESC"
            }
            Sort::Sender => "LOWER(COALESCE(NULLIF(s.display_name, ''), s.email, '')), m.received_at DESC, m.id DESC",
            Sort::Unread => "m.is_unread DESC, m.received_at DESC, m.id DESC",
        }
    }
}

/// The priorities a user can give mail, highest first. Normal is stored as
/// NULL.
pub const PRIORITIES: &[&str] = &["important", "high", "normal", "low"];

/// The screens in the sidebar (§3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum View {
    Inbox,
    /// Mail the user set to the Important priority, wherever it is (not
    /// trash or spam). Nothing reaches it on Claude's say-so alone.
    Important,
    /// The inbox, minus junk and what's filed under Transactions. Untriaged
    /// mail shows here, so nothing is hidden because Claude couldn't be
    /// reached. A search of it finds transactions too.
    Mail,
    /// In the inbox, but Claude judged it not worth interrupting for.
    Other,
    /// Advertising Claude archived out of the inbox.
    Promotions,
    Gatekeeper,
    Sent,
    Drafts,
    Archive,
    Spam,
    Trash,
    Starred,
    /// One of the user's own folders, by id. Serialises as `{"folder": 3}`.
    Folder(i64),
}

/// A folder the user made for allowed senders to land in, and how much is in it.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Folder {
    pub id: i64,
    /// The same folder in every account shown, by id, `id` first. More than
    /// one only when several accounts are listed together.
    pub ids: Vec<i64>,
    pub name: String,
    pub gmail_label_id: String,
    pub message_count: i64,
    pub unread_count: i64,
    /// How many sender rules currently file mail here, so deleting a folder can
    /// say what it would undo.
    pub sender_count: i64,
}

/// Where a trusted sender's mail should be filed, resolved to what both Gmail
/// and the local store need to do it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Route {
    pub folder_id: i64,
    pub folder_name: String,
    pub gmail_label_id: String,
    pub mark_read: bool,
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
    /// important | everyday | promotion, once Claude has triaged it.
    pub ai_category: Option<String>,
    pub ai_kind: Option<String>,
    /// Claude's one line about the message.
    pub ai_reason: Option<String>,
    /// The subject as Claude puts it, for the list. Empty when it had none.
    pub ai_subject: Option<String>,
    /// important | high | low, as the user set it; None is normal.
    pub priority: Option<String>,
    pub account_id: i64,
    /// The address of the account it's in, filled in when there are several.
    pub account: Option<String>,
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
/// Everything let into the inbox and still there. Important and Other split
/// this between them.
const INBOX: &str = "m.placement = 'inbox' AND m.folder_id IS NULL
     AND m.label_ids LIKE '%\"INBOX\"%'
     AND m.label_ids NOT LIKE '%\"TRASH\"%' AND m.label_ids NOT LIKE '%\"SPAM\"%'";

const AWAITING_DECISION: &str = "m.placement IN ('gatekeeper', 'blocked')
     AND m.label_ids NOT LIKE '%\"TRASH\"%'
     AND s.status = 'unknown'";

/// The columns `map_message_row` expects, in order.
const MESSAGE_COLUMNS: &str = "m.gmail_message_id, m.gmail_thread_id, s.display_name, \
     s.email, s.domain, s.status, m.subject, m.snippet, m.received_at, \
     m.is_unread, m.is_starred, m.placement, m.reason, m.ai_category, m.ai_kind, m.ai_reason, \
     m.ai_subject, m.priority, m.account_id";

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
        ai_category: r.get(13)?,
        ai_kind: r.get(14)?,
        ai_reason: r.get(15)?,
        ai_subject: r.get(16)?,
        priority: r.get(17)?,
        account_id: r.get(18)?,
        account: None,
    })
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct AccountRow {
    pub id: i64,
    pub email: String,
    pub display_name: Option<String>,
    pub picture_url: Option<String>,
    pub initial_sync_done: bool,
    pub provider: crate::mail::Provider,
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
    /// Where an allow rule files their mail. `None` is the inbox. Always `None`
    /// for a block, and for domain rules, which route nowhere.
    pub folder_id: Option<i64>,
    pub folder_name: Option<String>,
    pub mark_read: bool,
    /// Whether a block sends their mail straight to Trash. Always false for an
    /// allow, which has nothing to delete.
    pub auto_delete: bool,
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
    /// The message carries a List-Unsubscribe header: a strong sign of bulk mail.
    pub has_unsubscribe: bool,
}

/// A folder Claude keeps filled, and what belongs in it.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartRule {
    pub id: i64,
    /// The address of the account it files mail in.
    pub account: String,
    pub folder_id: i64,
    pub name: String,
    pub gmail_label_id: String,
    pub description: String,
    /// Under Junk/: its mail never reaches the inbox.
    pub is_junk: bool,
}

/// One untriaged message, with what Claude is told about it.
#[derive(Debug, Clone)]
pub struct TriageRow {
    pub gmail_message_id: String,
    pub sender_name: Option<String>,
    pub sender_email: String,
    pub sender_canonical: String,
    pub subject: Option<String>,
    pub snippet: Option<String>,
    pub list_id: Option<String>,
    pub has_unsubscribe: bool,
    pub gmail_labels: Vec<String>,
    pub user_sent_to: bool,
    pub in_conversation: bool,
    /// The user's "always treat as" for this sender, if they set one.
    pub sender_override: Option<String>,
    /// Let in by an explicit allow rule or the user's own address.
    pub explicit_allow: bool,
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

    /// Records who hosts an account. Set once, on first connect.
    pub fn set_provider(&self, account_id: i64, provider: crate::mail::Provider) -> Result<()> {
        self.conn.execute(
            "UPDATE accounts SET provider = ?2 WHERE id = ?1",
            params![account_id, provider.as_str()],
        )?;
        Ok(())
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
            "SELECT id, email, display_name, picture_url, initial_sync_done, provider
             FROM accounts ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([], account_row)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// One account by id, for the commands that report on the live session.
    pub fn account(&self, account_id: i64) -> Result<Option<AccountRow>> {
        Ok(self
            .conn
            .query_row(
                "SELECT id, email, display_name, picture_url, initial_sync_done, provider
                 FROM accounts WHERE id = ?1",
                params![account_id],
                account_row,
            )
            .optional()?)
    }

    /// Records the name and picture Google gave for an account.
    ///
    /// `COALESCE` rather than a plain assignment: the profile fetch is best
    /// effort, and a launch where it failed must leave the picture from the
    /// last one that worked rather than blanking the switcher.
    pub fn set_account_profile(
        &self,
        account_id: i64,
        display_name: Option<&str>,
        picture_url: Option<&str>,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE accounts
                SET display_name = COALESCE(?2, display_name),
                    picture_url  = COALESCE(?3, picture_url),
                    updated_at   = ?4
              WHERE id = ?1",
            params![account_id, display_name, picture_url, now_ms()],
        )?;
        Ok(())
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
        // The folder and the auto-delete were part of the rule, so they go with
        // it. Leaving either set would quietly re-file or bin their mail the
        // moment inferred trust let them back in, which is not what "undecided"
        // should mean.
        self.conn.execute(
            "UPDATE senders SET status = 'unknown', folder_id = NULL, mark_read = 0,
                                auto_delete = 0, updated_at = ?3
             WHERE account_id = ?1 AND canonical = ?2",
            params![account_id, address.canonical, now_ms()],
        )?;
        Ok(())
    }

    /// Whether a blocked sender's mail should go straight to Trash.
    ///
    /// Only ever true for a sender the user blocked *and* asked to auto-delete;
    /// the flag is cleared whenever the rule is.
    pub fn sender_auto_delete(&self, account_id: i64, canonical: &str) -> Result<bool> {
        Ok(self
            .conn
            .query_row(
                "SELECT auto_delete FROM senders
                  WHERE account_id = ?1 AND canonical = ?2 AND status = 'blocked'",
                params![account_id, canonical],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .unwrap_or(0)
            == 1)
    }

    pub fn set_sender_auto_delete(
        &self,
        account_id: i64,
        address: &Address,
        auto_delete: bool,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE senders SET auto_delete = ?3, updated_at = ?4
              WHERE account_id = ?1 AND canonical = ?2",
            params![
                account_id,
                address.canonical,
                auto_delete as i64,
                now_ms()
            ],
        )?;
        Ok(())
    }

    /// Whether this address is covered by *any* rule that says bin it — their
    /// own, or the block on their domain.
    ///
    /// Checked as one question because the sync path only needs one answer, and
    /// because a sender blocked by their domain has no row of their own to
    /// carry the flag.
    pub fn should_auto_delete(&self, account_id: i64, address: &Address) -> Result<bool> {
        if self.sender_auto_delete(account_id, &address.canonical)? {
            return Ok(true);
        }
        // Their own rule, in either direction, settles it. The narrower rule
        // wins here exactly as it does in the engine (§4 rule 4): a sender
        // blocked without "and delete" keeps their mail, and one the user
        // trusts is not binned because of the company they keep.
        if self.sender_status(account_id, &address.canonical)? != SenderStatus::Unknown {
            return Ok(false);
        }
        self.domain_auto_delete(account_id, &address.domain)
    }

    fn domain_auto_delete(&self, account_id: i64, domain: &str) -> Result<bool> {
        for candidate in domain_candidates(domain) {
            let row: Option<(String, i64)> = self
                .conn
                .query_row(
                    "SELECT status, auto_delete FROM domain_rules
                      WHERE account_id = ?1 AND domain = ?2",
                    params![account_id, candidate],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            // Stop at the first rule found, matched or not: a trusted parent
            // domain shouldn't be searched past for a blocked grandparent.
            if let Some((status, auto_delete)) = row {
                return Ok(status == "blocked" && auto_delete == 1);
            }
        }
        Ok(false)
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

    // ---- folders ----

    /// Records a folder and the Gmail label behind it.
    ///
    /// Upserts on the name so adopting a label that already exists in Gmail —
    /// a "Newsletters" the user made years ago — reuses it rather than failing.
    pub fn upsert_folder(&self, account_id: i64, name: &str, gmail_label_id: &str) -> Result<i64> {
        let now = now_ms();
        self.conn.execute(
            "INSERT INTO folders (account_id, name, gmail_label_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?4)
             ON CONFLICT (account_id, name) DO UPDATE SET
                 gmail_label_id = ?3, updated_at = ?4",
            params![account_id, name.trim(), gmail_label_id, now],
        )?;
        Ok(self.conn.query_row(
            "SELECT id FROM folders WHERE account_id = ?1 AND name = ?2",
            params![account_id, name.trim()],
            |r| r.get(0),
        )?)
    }

    /// Puts a hidden folder back on the sidebar. Naming a folder you had
    /// previously removed is a clear request to have it back, and is the only
    /// way to undo hiding one.
    pub fn show_folder(&self, account_id: i64, folder_id: i64) -> Result<()> {
        self.conn.execute(
            "UPDATE folders SET hidden = 0, updated_at = ?3
              WHERE account_id = ?1 AND id = ?2",
            params![account_id, folder_id, now_ms()],
        )?;
        Ok(())
    }

    /// Whether a message is in the inbox and not filed out of it.
    pub fn shows_in_inbox(&self, account_id: i64, gmail_message_id: &str) -> Result<bool> {
        Ok(self
            .conn
            .query_row(
                "SELECT folder_id IS NULL AND label_ids LIKE '%\"INBOX\"%' FROM messages
                 WHERE account_id = ?1 AND gmail_message_id = ?2",
                params![account_id, gmail_message_id],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or(true))
    }

    /// The folder a message was moved into, by id.
    pub fn message_folder_id(&self, account_id: i64, gmail_message_id: &str) -> Result<Option<i64>> {
        Ok(self
            .conn
            .query_row(
                "SELECT folder_id FROM messages WHERE account_id = ?1 AND gmail_message_id = ?2",
                params![account_id, gmail_message_id],
                |r| r.get(0),
            )
            .optional()?
            .flatten())
    }

    /// The folder a message is filed in, as (name, Gmail label id).
    pub fn message_folder(&self, account_id: i64, gmail_message_id: &str) -> Result<Option<(String, String)>> {
        Ok(self
            .conn
            .query_row(
                "SELECT f.name, f.gmail_label_id FROM messages m JOIN folders f ON f.id = m.folder_id
                 WHERE m.account_id = ?1 AND m.gmail_message_id = ?2",
                params![account_id, gmail_message_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
    }

    pub fn list_folders(&self, account_id: i64) -> Result<Vec<Folder>> {
        let mut stmt = self.conn.prepare(
            "SELECT f.id, f.name, f.gmail_label_id,
                    (SELECT COUNT(*) FROM messages m
                      WHERE m.account_id = ?1 AND (m.folder_id = f.id
                            OR m.label_ids LIKE '%\"' || f.gmail_label_id || '\"%')
                        AND m.label_ids NOT LIKE '%\"TRASH\"%'
                        AND m.label_ids NOT LIKE '%\"SPAM\"%'),
                    (SELECT COUNT(*) FROM messages m
                      WHERE m.account_id = ?1 AND (m.folder_id = f.id
                            OR m.label_ids LIKE '%\"' || f.gmail_label_id || '\"%')
                        AND m.is_unread = 1
                        AND m.label_ids NOT LIKE '%\"TRASH\"%'
                        AND m.label_ids NOT LIKE '%\"SPAM\"%'),
                    (SELECT COUNT(*) FROM senders s
                      WHERE s.account_id = ?1 AND s.folder_id = f.id)
             FROM folders f
             WHERE f.account_id = ?1 AND f.hidden = 0
             ORDER BY f.name COLLATE NOCASE",
        )?;
        let rows = stmt.query_map(params![account_id], |r| {
            Ok(Folder {
                id: r.get(0)?,
                ids: vec![r.get(0)?],
                name: r.get(1)?,
                gmail_label_id: r.get(2)?,
                message_count: r.get(3)?,
                unread_count: r.get(4)?,
                sender_count: r.get(5)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// The folders of several accounts as one list: folders with the same
    /// name, however it's capitalised, are one folder with all their mail.
    pub fn list_folders_in(&self, accounts: &[i64]) -> Result<Vec<Folder>> {
        let mut out: Vec<Folder> = Vec::new();
        // Each path as it was first spelled, so receipts/Uber in one account
        // sits under Receipts from another.
        let mut spelled: HashMap<String, String> = HashMap::new();
        let mut at: HashMap<String, usize> = HashMap::new();
        for account in accounts {
            for mut folder in self.list_folders(*account)? {
                let mut name = String::new();
                for part in folder.name.split('/') {
                    let path = if name.is_empty() { part.to_string() } else { format!("{name}/{part}") };
                    name = spelled.entry(path.to_lowercase()).or_insert(path).clone();
                }
                folder.name = name;
                match at.get(&folder.name) {
                    Some(&i) => {
                        let into = &mut out[i];
                        into.ids.extend(folder.ids);
                        into.message_count += folder.message_count;
                        into.unread_count += folder.unread_count;
                        into.sender_count += folder.sender_count;
                    }
                    None => {
                        at.insert(folder.name.clone(), out.len());
                        out.push(folder);
                    }
                }
            }
        }
        out.sort_by_key(|f| f.name.to_lowercase());
        Ok(out)
    }

    /// The account a folder is in, from the folder's id alone.
    pub fn folder_account(&self, folder_id: i64) -> Result<Option<i64>> {
        Ok(self
            .conn
            .query_row("SELECT account_id FROM folders WHERE id = ?1", params![folder_id], |r| r.get(0))
            .optional()?)
    }

    /// What counts as being in a folder.
    ///
    /// Two ways in, because a folder has two origins. Mail this app filed
    /// carries `folder_id`, set the moment the rule ran. Mail the user had
    /// already labelled in Gmail — the labels they made years before installing
    /// this — carries only the label, and importing those folders would show
    /// them empty if we asked about `folder_id` alone. Gmail stays the source
    /// of truth (§6); `folder_id` is this app's own note of what it did.
    ///
    /// A folder also holds its subfolders' mail: Receipts shows Receipts/Uber.
    pub fn in_folder(&self, account_id: i64, folder_id: i64) -> Result<String> {
        let mut stmt = self.conn.prepare(
            "SELECT c.id, c.gmail_label_id FROM folders f JOIN folders c
               ON c.account_id = f.account_id AND (c.id = f.id OR c.name LIKE f.name || '/%')
             WHERE f.account_id = ?1 AND f.id = ?2",
        )?;
        let rows: Vec<(i64, String)> = stmt
            .query_map(params![account_id, folder_id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        let mut parts = vec![format!("m.folder_id = {folder_id}")];
        for (id, label) in rows {
            // Gmail label ids are `[A-Za-z0-9_-]`; anything else cannot have
            // come from Gmail and has no business being interpolated into SQL.
            let label: String = label
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .collect();
            parts.push(format!("m.folder_id = {id}"));
            if !label.is_empty() {
                parts.push(format!("m.label_ids LIKE '%\"{label}\"%'"));
            }
        }
        Ok(format!("({})", parts.join(" OR ")))
    }

    /// Keeps payment alerts out of Important: mail in a folder named
    /// Transactions, wherever it nests, is read there. Bank security mail (a
    /// changed PIN) can be filed there too and still shows, and so does the
    /// mail of a folder hidden from the sidebar, which has no other screen.
    ///
    /// Only until filing has checked an email (`txn_at`). That takes payments
    /// out of the inbox itself, so one that is in the inbox after it is there
    /// because the user put it back.
    fn not_transactions(&self, account_id: i64) -> Result<String> {
        let mut stmt = self.conn.prepare(
            "SELECT id FROM folders
             WHERE account_id = ?1 AND hidden = 0
               AND '/' || LOWER(name) || '/' LIKE '%/transactions/%'",
        )?;
        let ids: Vec<i64> = stmt
            .query_map(params![account_id], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        // COALESCE: comparing a missing folder_id gives NULL, and NOT NULL
        // would drop every email that isn't in any folder.
        let mut out = String::new();
        for id in ids {
            out.push_str(&format!(
                " AND (m.txn_at IS NOT NULL OR COALESCE(m.ai_kind, '') = 'security' OR NOT COALESCE({}, 0))",
                self.in_folder(account_id, id)?
            ));
        }
        Ok(out)
    }

    pub fn folder(&self, account_id: i64, folder_id: i64) -> Result<Option<(String, String)>> {
        Ok(self
            .conn
            .query_row(
                "SELECT name, gmail_label_id FROM folders WHERE account_id = ?1 AND id = ?2",
                params![account_id, folder_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
    }

    /// Takes a folder off this app's sidebar. The Gmail label and the mail
    /// inside it are left alone — the user's mail is Gmail's (§6), and deleting
    /// a label there would take their filing with it.
    ///
    /// Hidden rather than deleted, because every sync re-reads the mailbox's
    /// labels and a deleted row would reappear on the next one. Senders routed
    /// here fall back to the inbox and the messages already filed rejoin the
    /// inbox list, since the folder that was keeping them out of it is gone.
    /// Nothing is lost either way.
    pub fn delete_folder(&self, account_id: i64, folder_id: i64) -> Result<()> {
        // Done by hand: the `ON DELETE SET NULL` that used to do this only
        // fires on a real delete.
        self.conn.execute(
            "UPDATE senders SET folder_id = NULL, mark_read = 0, updated_at = ?3
              WHERE account_id = ?1 AND folder_id = ?2",
            params![account_id, folder_id, now_ms()],
        )?;
        self.conn.execute(
            "UPDATE messages SET folder_id = NULL, updated_at = ?3
              WHERE account_id = ?1 AND folder_id = ?2",
            params![account_id, folder_id, now_ms()],
        )?;
        self.conn.execute(
            "UPDATE folders SET hidden = 1, updated_at = ?3
              WHERE account_id = ?1 AND id = ?2",
            params![account_id, folder_id, now_ms()],
        )?;
        Ok(())
    }

    /// The account a folder on the sidebar is in, and its name.
    pub fn folder_home(&self, folder_id: i64) -> Result<Option<(i64, String)>> {
        Ok(self
            .conn
            .query_row(
                "SELECT account_id, name FROM folders WHERE id = ?1 AND hidden = 0",
                params![folder_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
    }

    /// Whether the user took a folder of this name off the sidebar.
    pub fn folder_removed(&self, account_id: i64, name: &str) -> Result<bool> {
        Ok(self.conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM folders
              WHERE account_id = ?1 AND hidden = 1 AND name = ?2 COLLATE NOCASE)",
            params![account_id, name],
            |r| r.get(0),
        )?)
    }

    /// Takes a folder and its subfolders off the sidebar, and stops Claude
    /// filling them: a rule left behind would go on moving mail out of sight.
    pub fn remove_folder_tree(&self, account_id: i64, name: &str) -> Result<()> {
        let under = format!("{name}/");
        for f in self.list_folders(account_id)? {
            if f.name == name || f.name.starts_with(&under) {
                self.delete_smart_rule(account_id, f.id)?;
                self.delete_folder(account_id, f.id)?;
            }
        }
        Ok(())
    }

    /// Ids of the unread mail a folder shows, its subfolders' included.
    pub fn unread_in_folder(&self, account_id: i64, folder_id: i64) -> Result<Vec<String>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT m.gmail_message_id FROM messages m
             WHERE m.account_id = ?1 AND m.is_unread = 1
               AND m.label_ids NOT LIKE '%\"TRASH\"%'
               AND m.label_ids NOT LIKE '%\"SPAM\"%'
               AND {}",
            self.in_folder(account_id, folder_id)?
        ))?;
        let rows = stmt.query_map(params![account_id], |r| r.get(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Where this sender's mail should be filed, or `None` for the inbox.
    pub fn sender_route(&self, account_id: i64, canonical: &str) -> Result<Option<Route>> {
        Ok(self
            .conn
            .query_row(
                "SELECT f.id, f.name, f.gmail_label_id, s.mark_read
                   FROM senders s JOIN folders f ON f.id = s.folder_id
                  WHERE s.account_id = ?1 AND s.canonical = ?2 AND s.status = 'trusted'",
                params![account_id, canonical],
                |r| {
                    Ok(Route {
                        folder_id: r.get(0)?,
                        folder_name: r.get(1)?,
                        gmail_label_id: r.get(2)?,
                        mark_read: r.get::<_, i64>(3)? == 1,
                    })
                },
            )
            .optional()?)
    }

    /// Points a sender at a folder, or back at the inbox when `folder_id` is
    /// `None`. Assumes the caller has already made them trusted.
    pub fn set_sender_route(
        &self,
        account_id: i64,
        address: &Address,
        folder_id: Option<i64>,
        mark_read: bool,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE senders SET folder_id = ?3, mark_read = ?4, updated_at = ?5
              WHERE account_id = ?1 AND canonical = ?2",
            params![
                account_id,
                address.canonical,
                folder_id,
                mark_read as i64,
                now_ms()
            ],
        )?;
        Ok(())
    }

    /// Files a message into a folder, or back into the inbox with `None`.
    pub fn set_message_folder(
        &self,
        account_id: i64,
        gmail_message_id: &str,
        folder_id: Option<i64>,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE messages SET folder_id = ?3, updated_at = ?4
              WHERE account_id = ?1 AND gmail_message_id = ?2",
            params![account_id, gmail_message_id, folder_id, now_ms()],
        )?;
        Ok(())
    }

    /// Mirrors a trash or untrash locally, so the message leaves (or rejoins)
    /// every list straight away rather than at the next sync.
    ///
    /// Views are driven by the cached `label_ids`, so this edits that JSON array
    /// rather than inventing a placement: TRASH is Gmail's own answer to "where
    /// is this?", and keeping one source of truth for it means the Trash screen,
    /// the queue count and the folder counts all agree without extra rules.
    pub fn set_message_trashed(
        &self,
        account_id: i64,
        gmail_message_id: &str,
        trashed: bool,
    ) -> Result<()> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT label_ids FROM messages
                  WHERE account_id = ?1 AND gmail_message_id = ?2",
                params![account_id, gmail_message_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(raw) = raw else { return Ok(()) };

        let mut labels: Vec<String> = serde_json::from_str(&raw).unwrap_or_default();
        labels.retain(|l| l != "TRASH");
        if trashed {
            labels.push("TRASH".to_string());
            // Gmail takes a trashed message out of the inbox, and the local
            // cache has to say the same or it would show up in both.
            labels.retain(|l| l != "INBOX");
        }
        self.conn.execute(
            "UPDATE messages SET label_ids = ?3, updated_at = ?4
              WHERE account_id = ?1 AND gmail_message_id = ?2",
            params![
                account_id,
                gmail_message_id,
                serde_json::to_string(&labels)?,
                now_ms()
            ],
        )?;
        Ok(())
    }

    /// Mirrors a label change just made in Gmail, so every screen reflects it
    /// before the next sync. Unread and starred follow their labels.
    pub fn apply_labels(
        &self,
        account_id: i64,
        gmail_message_id: &str,
        add: &[&str],
        remove: &[&str],
    ) -> Result<()> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT label_ids FROM messages
                  WHERE account_id = ?1 AND gmail_message_id = ?2",
                params![account_id, gmail_message_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(raw) = raw else { return Ok(()) };
        let mut labels: Vec<String> = serde_json::from_str(&raw).unwrap_or_default();
        labels.retain(|l| !remove.contains(&l.as_str()) && !add.contains(&l.as_str()));
        labels.extend(add.iter().map(|l| l.to_string()));
        let unread = labels.iter().any(|l| l == "UNREAD");
        let starred = labels.iter().any(|l| l == "STARRED");
        self.conn.execute(
            "UPDATE messages SET label_ids = ?3, is_unread = ?4, is_starred = ?5, updated_at = ?6
              WHERE account_id = ?1 AND gmail_message_id = ?2",
            params![
                account_id,
                gmail_message_id,
                serde_json::to_string(&labels)?,
                unread as i64,
                starred as i64,
                now_ms()
            ],
        )?;
        Ok(())
    }

    /// Marks a message read locally, mirroring the UNREAD label we just took off
    /// in Gmail so the folder's unread count is right before the next sync.
    pub fn mark_message_read(&self, account_id: i64, gmail_message_id: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE messages SET is_unread = 0, updated_at = ?3
              WHERE account_id = ?1 AND gmail_message_id = ?2",
            params![account_id, gmail_message_id, now_ms()],
        )?;
        Ok(())
    }

    /// The folders a set of messages currently sit in, so an action that undoes
    /// the filing knows which labels to take off in Gmail.
    pub fn folders_of_messages(
        &self,
        account_id: i64,
        gmail_message_ids: &[String],
    ) -> Result<Vec<String>> {
        let mut out = Vec::new();
        for id in gmail_message_ids {
            let label: Option<String> = self
                .conn
                .query_row(
                    "SELECT f.gmail_label_id FROM messages m
                       JOIN folders f ON f.id = m.folder_id
                      WHERE m.account_id = ?1 AND m.gmail_message_id = ?2",
                    params![account_id, id],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(label) = label {
                if !out.contains(&label) {
                    out.push(label);
                }
            }
        }
        Ok(out)
    }

    // ---- rules ----

    pub fn set_domain_rule(&self, account_id: i64, domain: &str, status: RuleStatus) -> Result<()> {
        self.set_domain_rule_with(account_id, domain, status, false)
    }

    /// As `set_domain_rule`, but says whether a block should bin the mail too.
    pub fn set_domain_rule_with(
        &self,
        account_id: i64,
        domain: &str,
        status: RuleStatus,
        auto_delete: bool,
    ) -> Result<()> {
        let now = now_ms();
        self.conn.execute(
            "INSERT INTO domain_rules
                 (account_id, domain, status, auto_delete, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)
             ON CONFLICT (account_id, domain) DO UPDATE SET
                 status = ?3, auto_delete = ?4, updated_at = ?5",
            params![
                account_id,
                domain.to_lowercase(),
                status.as_str(),
                auto_delete as i64,
                now
            ],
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
                  placement, reason, has_unsubscribe, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?15, ?14, ?14)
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
                m.has_unsubscribe as i64,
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

    /// What belongs on one screen of the app, as a SQL predicate.
    ///
    /// Shared by the list and its count so the number over a screen cannot
    /// disagree with the rows under it — they are one filter, written once.
    /// The caller says which account, and every parameter slot is its own.
    fn message_predicate(&self, account_id: i64, view: View) -> Result<String> {
        // Gmail's labels stay authoritative for its own folders, so a message
        // the user trashed on their phone leaves these lists on next sync
        // without needing a placement of its own.
        // Inbox and Archive both exclude filed mail explicitly. A routed message
        // keeps `placement = 'inbox'` — it was let through, after all — and its
        // cached `label_ids` still carry the INBOX it arrived with, so the
        // folder is the only thing that knows it has been moved out of the way.
        let predicate = match view {
            View::Inbox => INBOX.to_string(),
            View::Important => "m.priority = 'important'
                 AND m.label_ids NOT LIKE '%\"TRASH\"%' AND m.label_ids NOT LIKE '%\"SPAM\"%'"
                .to_string(),
            View::Mail => format!("{INBOX} AND COALESCE(m.ai_category, 'important') <> 'promotion'"),
            View::Other => format!("{INBOX} AND m.ai_category = 'everyday'"),
            View::Promotions => "m.ai_category = 'promotion' AND m.folder_id IS NULL
                 AND m.label_ids NOT LIKE '%\"TRASH\"%' AND m.label_ids NOT LIKE '%\"SPAM\"%'"
                .to_string(),
            View::Gatekeeper => AWAITING_DECISION.to_string(),
            View::Sent => "m.label_ids LIKE '%\"SENT\"%'".to_string(),
            View::Drafts => "m.label_ids LIKE '%\"DRAFT\"%'".to_string(),
            View::Spam => "m.label_ids LIKE '%\"SPAM\"%'".to_string(),
            View::Trash => "m.label_ids LIKE '%\"TRASH\"%'".to_string(),
            View::Starred => "m.is_starred = 1 AND m.label_ids NOT LIKE '%\"TRASH\"%'".to_string(),
            View::Archive => {
                "m.label_ids NOT LIKE '%\"INBOX\"%' AND m.label_ids NOT LIKE '%\"TRASH\"%'
                 AND m.label_ids NOT LIKE '%\"SPAM\"%' AND m.label_ids NOT LIKE '%\"SENT\"%'
                 AND m.placement = 'inbox' AND m.folder_id IS NULL
                 AND COALESCE(m.ai_category, '') <> 'promotion'"
                    .to_string()
            }
            // Interpolated rather than bound: the parameter slots are already
            // spoken for by limit/offset/search, and `in_folder` sanitises the
            // only part of it that didn't come from this app.
            View::Folder(id) => format!(
                "{}
                 AND m.label_ids NOT LIKE '%\"TRASH\"%' AND m.label_ids NOT LIKE '%\"SPAM\"%'",
                self.in_folder(account_id, id)?
            ),
        };
        Ok(predicate)
    }

    /// Search runs against the local cache only. Gmail's own search would be
    /// better, but it can't know a message's gatekeeper placement, so a remote
    /// hit would have nothing to render in these views.
    ///
    /// `slot` is the parameter the caller has left free for the pattern.
    fn search_clause(query: Option<&str>, slot: u8) -> (Option<String>, String) {
        match query {
            Some(q) => (
                Some(format!("%{}%", q.trim().to_lowercase())),
                format!(
                    "AND (LOWER(m.subject) LIKE ?{slot} OR LOWER(COALESCE(m.ai_subject, '')) LIKE ?{slot} OR LOWER(m.snippet) LIKE ?{slot}
                          OR LOWER(s.email) LIKE ?{slot}
                          OR LOWER(COALESCE(s.display_name, '')) LIKE ?{slot})"
                ),
            ),
            None => (None, String::new()),
        }
    }

    /// Messages for one screen of the app, a page at a time.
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
        self.list_messages_sorted(&[account_id], view, query, unread_only, limit, offset, Sort::Newest)
    }

    /// One screen over several accounts, as a SQL predicate that names them.
    ///
    /// Each account keeps its own test: a folder is another row with another
    /// label in each, and label ids repeat from one Gmail account to the next.
    fn screen_predicate(&self, accounts: &[i64], view: View, searching: bool) -> Result<String> {
        let mut each = Vec::new();
        for &account_id in accounts {
            let view = match view {
                View::Folder(id) if accounts.len() > 1 => match self.folder_like(account_id, id)? {
                    Some(own) => View::Folder(own),
                    None => continue,
                },
                v => v,
            };
            let mut predicate = self.message_predicate(account_id, view)?;
            if view == View::Mail && !searching {
                predicate.push_str(&self.not_transactions(account_id)?);
            }
            each.push(format!("(m.account_id = {account_id} AND {predicate})"));
        }
        Ok(if each.is_empty() { "0".into() } else { format!("({})", each.join(" OR ")) })
    }

    /// This account's folder of the same name as `folder_id`, which may be in
    /// another account.
    fn folder_like(&self, account_id: i64, folder_id: i64) -> Result<Option<i64>> {
        let found = self
            .conn
            .query_row("SELECT account_id, name FROM folders WHERE id = ?1", params![folder_id], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            })
            .optional()?;
        Ok(match found {
            Some((home, _)) if home == account_id => Some(folder_id),
            Some((_, name)) => self.folder_by_name(account_id, &name)?.map(|(id, _, _)| id),
            None => None,
        })
    }

    /// `list_messages`, for one account or several together, in the order the
    /// user picked for that screen.
    #[allow(clippy::too_many_arguments)]
    pub fn list_messages_sorted(
        &self,
        accounts: &[i64],
        view: View,
        query: Option<&str>,
        unread_only: bool,
        limit: i64,
        offset: i64,
        sort: Sort,
    ) -> Result<Vec<MessageSummary>> {
        let predicate = self.screen_predicate(accounts, view, query.is_some())?;
        let (needle, search) = Self::search_clause(query, 3);
        let unread = if unread_only { "AND m.is_unread = 1" } else { "" };

        // `id` breaks ties on the timestamp. A bulk send lands dozens of
        // messages on the same second, and without a total order SQLite is free
        // to shuffle them between queries — which, page by page, shows some
        // twice and drops others entirely.
        let sql = format!(
            "SELECT {MESSAGE_COLUMNS}
             FROM messages m LEFT JOIN senders s ON s.id = m.sender_id
             WHERE {predicate} {unread} {search}
             ORDER BY {order}
             LIMIT ?1 OFFSET ?2",
            order = sort.order_by(),
        );

        let mut stmt = self.conn.prepare(&sql)?;
        let rows = match &needle {
            Some(n) => stmt.query_map(params![limit, offset, n], map_message_row)?,
            None => stmt.query_map(params![limit, offset], map_message_row)?,
        };
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// How many messages that same screen holds in total.
    ///
    /// The list only ever fetches a page, so the number above it has to come
    /// from the database — count the rows on screen and a mailbox of thousands
    /// reads as however many happen to have been scrolled into view.
    pub fn count_messages(
        &self,
        account_id: i64,
        view: View,
        query: Option<&str>,
        unread_only: bool,
    ) -> Result<i64> {
        let predicate = self.screen_predicate(&[account_id], view, query.is_some())?;
        let (needle, search) = Self::search_clause(query, 1);
        let unread = if unread_only { "AND m.is_unread = 1" } else { "" };

        let sql = format!(
            "SELECT COUNT(*)
             FROM messages m LEFT JOIN senders s ON s.id = m.sender_id
             WHERE {predicate} {unread} {search}"
        );

        Ok(match &needle {
            Some(n) => self.conn.query_row(&sql, params![n], |r| r.get(0))?,
            None => self.conn.query_row(&sql, [], |r| r.get(0))?,
        })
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

    /// What's in a folder, grouped by sender for the same reason the queue is:
    /// a folder exists because a rule sends someone's mail there, so the thing
    /// the user is actually looking for is a *correspondent*, not a message.
    /// One vendor's receipts arrive by the hundred and read identically.
    pub fn list_folder_senders(
        &self,
        account_id: i64,
        folder_id: i64,
        limit: i64,
    ) -> Result<Vec<SenderSummary>> {
        self.senders_grouped(
            account_id,
            &format!(
                "{}
                 AND m.label_ids NOT LIKE '%\"TRASH\"%'
                 AND m.label_ids NOT LIKE '%\"SPAM\"%'",
                self.in_folder(account_id, folder_id)?
            ),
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
                    COUNT(m.id), MAX(m.received_at), f.id, f.name, s.mark_read,
                    s.auto_delete
             FROM senders s
             LEFT JOIN messages m ON m.sender_id = s.id AND m.account_id = ?1
             LEFT JOIN folders f ON f.id = s.folder_id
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
                folder_id: r.get(6)?,
                folder_name: r.get(7)?,
                mark_read: r.get::<_, i64>(8)? == 1,
                auto_delete: r.get::<_, i64>(9)? == 1,
            })
        })?;
        out.extend(rows.collect::<Result<Vec<_>, _>>()?);

        // Domain rules stand on their own: a rule on @example.com need not have
        // produced a single sender row with that status, so counting them
        // separately is the only way the screen reflects every rule in force.
        let mut stmt = self.conn.prepare(
            "SELECT d.domain, d.updated_at, d.auto_delete,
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
                auto_delete: r.get::<_, i64>(2)? == 1,
                message_count: r.get(3)?,
                latest_received_at: r.get(4)?,
                folder_id: None,
                folder_name: None,
                mark_read: false,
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
        self.count_messages(account_id, view, None, true)
    }

    pub fn view_count(&self, account_id: i64, view: View) -> Result<i64> {
        self.count_messages(account_id, view, None, false)
    }

    // ---- triage ----

    /// Inbox mail Claude hasn't looked at yet, newest first, received at or
    /// after `since` (ms). Mail let in by an explicit allow rule, and the
    /// user's own, is left out: the user has already said those matter.
    pub fn untriaged(&self, account_id: i64, since: i64, limit: i64) -> Result<Vec<TriageRow>> {
        let sql = format!(
            "SELECT m.gmail_message_id, s.display_name, s.email, s.canonical, m.subject,
                    m.snippet, m.list_id, m.has_unsubscribe, m.label_ids,
                    EXISTS (SELECT 1 FROM sent_recipients r
                            WHERE r.account_id = m.account_id AND r.canonical = s.canonical),
                    COALESCE((SELECT t.accepted FROM threads t
                              WHERE t.account_id = m.account_id
                                AND t.gmail_thread_id = m.gmail_thread_id), 0),
                    s.ai_override, m.reason
             FROM messages m JOIN senders s ON s.id = m.sender_id
             WHERE m.account_id = ?1 AND {INBOX}
               AND m.ai_category IS NULL AND m.received_at >= ?2
             ORDER BY m.received_at DESC
             LIMIT ?3"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt
            .query_map(params![account_id, since, limit], |r| {
                let reason: Option<Reason> = r
                    .get::<_, Option<String>>(12)?
                    .and_then(|raw| serde_json::from_str(&raw).ok());
                let labels: Vec<String> =
                    serde_json::from_str(&r.get::<_, String>(8)?).unwrap_or_default();
                Ok(TriageRow {
                    gmail_message_id: r.get(0)?,
                    sender_name: r.get(1)?,
                    sender_email: r.get(2)?,
                    sender_canonical: r.get(3)?,
                    subject: r.get(4)?,
                    snippet: r.get(5)?,
                    list_id: r.get(6)?,
                    has_unsubscribe: r.get::<_, i64>(7)? == 1,
                    // Only Gmail's own sorting is useful to Claude; the user's
                    // label ids are opaque strings.
                    gmail_labels: labels
                        .into_iter()
                        .filter(|l| l.starts_with("CATEGORY_") || l == "IMPORTANT")
                        .collect(),
                    user_sent_to: r.get::<_, i64>(9)? == 1,
                    in_conversation: r.get::<_, i64>(10)? == 1,
                    sender_override: r.get(11)?,
                    explicit_allow: matches!(
                        reason,
                        Some(Reason::SenderRule)
                            | Some(Reason::DomainRule { .. })
                            | Some(Reason::ListRule { .. })
                            | Some(Reason::OwnAddress)
                    ),
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Records where triage put a message. `archived` marks a promotion this
    /// app took out of the inbox, so it can be put back.
    #[allow(clippy::too_many_arguments)]
    /// Mail Claude hasn't given a folder yet, newest first: kept mail (not
    /// junk, not trash or spam, not the user's own), inbox or archived, that
    /// nothing has filed. Inbox mail waits until triage has looked at it, so
    /// junk is never filed as if it were kept.
    pub fn unfiled(&self, account_id: i64, limit: i64) -> Result<Vec<crate::filing::FilingInput>> {
        let mut stmt = self.conn.prepare(
            "SELECT m.gmail_message_id, s.display_name, s.email, m.subject, m.snippet,
                    (m.filed_at IS NULL AND m.folder_id IS NULL)
             FROM messages m JOIN senders s ON s.id = m.sender_id
             WHERE m.account_id = ?1
               AND ((m.filed_at IS NULL AND m.folder_id IS NULL) OR m.txn_at IS NULL)
               AND (m.folder_id IS NULL OR m.folder_id NOT IN
                    (SELECT f.id FROM folders f WHERE f.name LIKE 'Junk/%' OR f.name = 'Codes'))
               AND m.placement = 'inbox'
               AND COALESCE(m.ai_category, '') <> 'promotion'
               AND NOT (m.ai_category IS NULL AND m.label_ids LIKE '%\"INBOX\"%')
               AND m.label_ids NOT LIKE '%\"TRASH\"%' AND m.label_ids NOT LIKE '%\"SPAM\"%'
               AND m.label_ids NOT LIKE '%\"SENT\"%' AND m.label_ids NOT LIKE '%\"DRAFT\"%'
             ORDER BY m.received_at DESC
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![account_id, limit], |r| {
            Ok(crate::filing::FilingInput {
                id: r.get(0)?,
                sender_name: r.get(1)?,
                sender_email: r.get(2)?,
                subject: r.get(3)?,
                snippet: r.get(4)?,
                needs_folder: r.get(5)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// How much mail is still waiting for a folder.
    pub fn unfiled_count(&self, account_id: i64) -> Result<i64> {
        Ok(self.conn.query_row(
            "SELECT COUNT(*) FROM messages m
             WHERE m.account_id = ?1 AND m.filed_at IS NULL AND m.folder_id IS NULL
               AND m.placement = 'inbox' AND m.sender_id IS NOT NULL
               AND COALESCE(m.ai_category, '') <> 'promotion'
               AND NOT (m.ai_category IS NULL AND m.label_ids LIKE '%\"INBOX\"%')
               AND m.label_ids NOT LIKE '%\"TRASH\"%' AND m.label_ids NOT LIKE '%\"SPAM\"%'
               AND m.label_ids NOT LIKE '%\"SENT\"%' AND m.label_ids NOT LIKE '%\"DRAFT\"%'",
            params![account_id],
            |r| r.get(0),
        )?)
    }

    /// Mail in a folder (by id or label) received before `before` (ms), not
    /// in Trash or Spam.
    pub fn stale_in_folder(&self, account_id: i64, folder_id: i64, label_id: &str, before: i64) -> Result<Vec<String>> {
        let mut stmt = self.conn.prepare(
            "SELECT gmail_message_id FROM messages
             WHERE account_id = ?1 AND (folder_id = ?2 OR label_ids LIKE '%\"' || ?3 || '\"%')
               AND received_at < ?4
               AND label_ids NOT LIKE '%\"TRASH\"%' AND label_ids NOT LIKE '%\"SPAM\"%'",
        )?;
        let rows = stmt.query_map(params![account_id, folder_id, label_id, before], |r| r.get(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Once per account: inbox mail Claude called security since `since` is
    /// sorted again, so the codes among it move into Codes.
    pub fn retriage_security_once(&self, account_id: i64, since: i64) -> Result<usize> {
        let key = format!("codes_resorted_{account_id}");
        if self.setting(&key)?.is_some() {
            return Ok(0);
        }
        let n = self.conn.execute(
            "UPDATE messages SET ai_category = NULL, triaged_at = NULL
             WHERE account_id = ?1 AND ai_kind = 'security' AND received_at >= ?2
               AND folder_id IS NULL AND label_ids LIKE '%\"INBOX\"%'",
            params![account_id, since],
        )?;
        self.set_setting(&key, "1")?;
        Ok(n)
    }

    /// Saves a standing rule about Important: `important` says whether mail
    /// like `description` belongs there. Returns its id.
    pub fn add_important_pref(&self, account_id: i64, description: &str, important: bool) -> Result<i64> {
        self.conn.execute(
            "INSERT INTO important_prefs (account_id, description, important, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![account_id, description.trim(), important, now_ms()],
        )?;
        Ok(self.conn.last_insert_rowid())
    }

    /// The standing rules about Important, oldest first, as (id, description, important).
    pub fn important_prefs(&self, account_id: i64) -> Result<Vec<(i64, String, bool)>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, description, important FROM important_prefs WHERE account_id = ?1 ORDER BY id",
        )?;
        let rows = stmt.query_map(params![account_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn delete_important_pref(&self, account_id: i64, id: i64) -> Result<bool> {
        Ok(self.conn.execute("DELETE FROM important_prefs WHERE account_id = ?1 AND id = ?2", params![account_id, id])? > 0)
    }

    /// Sets a message's priority. "normal" (or anything unknown) clears it.
    pub fn set_priority(&self, account_id: i64, gmail_message_id: &str, level: &str) -> Result<()> {
        let level = match level {
            "important" | "high" | "low" => Some(level),
            _ => None,
        };
        self.conn.execute(
            "UPDATE messages SET priority = ?3, updated_at = ?4 WHERE account_id = ?1 AND gmail_message_id = ?2",
            params![account_id, gmail_message_id, level, now_ms()],
        )?;
        Ok(())
    }

    /// Saves "mail like this gets this priority". Returns its id.
    pub fn add_priority_rule(&self, account_id: i64, description: &str, level: &str) -> Result<i64> {
        self.conn.execute(
            "INSERT INTO priority_rules (account_id, description, level, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![account_id, description.trim(), level, now_ms()],
        )?;
        Ok(self.conn.last_insert_rowid())
    }

    /// The priority rules, oldest first, as (id, description, level).
    pub fn priority_rules(&self, account_id: i64) -> Result<Vec<(i64, String, String)>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, description, level FROM priority_rules WHERE account_id = ?1 ORDER BY id",
        )?;
        let rows = stmt.query_map(params![account_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn delete_priority_rule(&self, account_id: i64, id: i64) -> Result<bool> {
        Ok(self.conn.execute("DELETE FROM priority_rules WHERE account_id = ?1 AND id = ?2", params![account_id, id])? > 0)
    }

    /// Notes that Claude has checked whether this message is a transaction.
    pub fn set_txn_checked(&self, account_id: i64, gmail_message_id: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE messages SET txn_at = ?3 WHERE account_id = ?1 AND gmail_message_id = ?2",
            params![account_id, gmail_message_id, now_ms()],
        )?;
        Ok(())
    }

    /// Junk that still carries the label of a folder outside Junk, as
    /// (message id, label ids to take off). Junk is mail in a Junk section,
    /// or mail triage called junk.
    pub fn junk_in_folders(&self, account_id: i64) -> Result<Vec<(String, Vec<String>)>> {
        let folders: Vec<(i64, String, String)> = {
            let mut stmt = self.conn.prepare("SELECT id, name, gmail_label_id FROM folders WHERE account_id = ?1")?;
            let rows = stmt.query_map(params![account_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
            rows.collect::<Result<_, _>>()?
        };
        let is_junk = |name: &str| name == "Junk" || name.starts_with(crate::gmail::JUNK_PREFIX);
        let junk_ids: std::collections::HashSet<i64> = folders.iter().filter(|f| is_junk(&f.1)).map(|f| f.0).collect();
        let junk_labels: std::collections::HashSet<&str> = folders.iter().filter(|f| is_junk(&f.1)).map(|f| f.2.as_str()).collect();
        let kept_labels: std::collections::HashSet<&str> = folders.iter().filter(|f| !is_junk(&f.1)).map(|f| f.2.as_str()).collect();
        let mut stmt = self.conn.prepare(
            "SELECT gmail_message_id, label_ids, folder_id, COALESCE(ai_category, '') FROM messages
             WHERE account_id = ?1 AND label_ids NOT LIKE '%\"TRASH\"%'",
        )?;
        let rows = stmt.query_map(params![account_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<i64>>(2)?, r.get::<_, String>(3)?))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (id, labels, folder, category) = row?;
            let labels: Vec<String> = serde_json::from_str(&labels).unwrap_or_default();
            let in_junk = folder.is_some_and(|f| junk_ids.contains(&f))
                || labels.iter().any(|l| junk_labels.contains(l.as_str()))
                || (category == "promotion" && !labels.iter().any(|l| l == "INBOX"));
            if !in_junk {
                continue;
            }
            let strip: Vec<String> = labels.into_iter().filter(|l| kept_labels.contains(l.as_str())).collect();
            if !strip.is_empty() {
                out.push((id, strip));
            }
        }
        Ok(out)
    }

    /// Notes that Claude has filed this message, or decided it needs no folder.
    pub fn set_filed(&self, account_id: i64, gmail_message_id: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE messages SET filed_at = ?3 WHERE account_id = ?1 AND gmail_message_id = ?2",
            params![account_id, gmail_message_id, now_ms()],
        )?;
        Ok(())
    }

    /// Renames a folder and every subfolder under it, locally. Returns the
    /// (old name, new name, label id) of each one renamed, parent first.
    pub fn rename_folder_tree(&self, account_id: i64, from: &str, to: &str) -> Result<Vec<(String, String, String)>> {
        let mut stmt = self.conn.prepare(
            "SELECT name, gmail_label_id FROM folders
             WHERE account_id = ?1 AND hidden = 0 AND (name = ?2 OR name LIKE ?2 || '/%')
             ORDER BY length(name)",
        )?;
        let rows: Vec<(String, String)> = stmt
            .query_map(params![account_id, from], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        let mut out = Vec::new();
        for (name, label) in rows {
            let new = format!("{to}{}", &name[from.len()..]);
            self.conn.execute(
                "UPDATE folders SET name = ?3, updated_at = ?4 WHERE account_id = ?1 AND name = ?2",
                params![account_id, name, new, now_ms()],
            )?;
            out.push((name, new, label));
        }
        Ok(out)
    }

    /// A visible folder by name, as (id, label id), case-insensitively.
    pub fn folder_by_name(&self, account_id: i64, name: &str) -> Result<Option<(i64, String, String)>> {
        Ok(self
            .conn
            .query_row(
                "SELECT id, name, gmail_label_id FROM folders
                 WHERE account_id = ?1 AND hidden = 0 AND name = ?2 COLLATE NOCASE",
                params![account_id, name.trim()],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?)
    }

    /// Ids of the mail in one folder (by its own label, not its subfolders').
    pub fn ids_in_folder(&self, account_id: i64, folder_id: i64, label_id: &str) -> Result<Vec<String>> {
        let mut stmt = self.conn.prepare(
            "SELECT gmail_message_id FROM messages
             WHERE account_id = ?1 AND (folder_id = ?2 OR label_ids LIKE '%\"' || ?3 || '\"%')",
        )?;
        let rows = stmt.query_map(params![account_id, folder_id, label_id], |r| r.get(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// After a merge: everything that pointed at `from` points at `into` —
    /// filed mail, senders routed there, and the folder's rule (kept as the
    /// target's rule when it has none, or added to its description).
    pub fn repoint_folder(&self, account_id: i64, from: i64, into: i64) -> Result<()> {
        let now = now_ms();
        self.conn.execute(
            "UPDATE messages SET folder_id = ?3, updated_at = ?4 WHERE account_id = ?1 AND folder_id = ?2",
            params![account_id, from, into, now],
        )?;
        self.conn.execute(
            "UPDATE senders SET folder_id = ?3, updated_at = ?4 WHERE account_id = ?1 AND folder_id = ?2",
            params![account_id, from, into, now],
        )?;
        let rule = |f: i64| -> Result<Option<String>> {
            Ok(self
                .conn
                .query_row(
                    "SELECT description FROM smart_rules WHERE account_id = ?1 AND folder_id = ?2",
                    params![account_id, f],
                    |r| r.get(0),
                )
                .optional()?)
        };
        if let Some(from_rule) = rule(from)? {
            let merged = match rule(into)? {
                Some(into_rule) => format!("{into_rule}; also {from_rule}"),
                None => from_rule,
            };
            self.set_smart_rule(account_id, into, &merged)?;
            self.delete_smart_rule(account_id, from)?;
        }
        self.conn.execute(
            "UPDATE folders SET hidden = 1, updated_at = ?3 WHERE account_id = ?1 AND id = ?2",
            params![account_id, from, now],
        )?;
        Ok(())
    }

    pub fn set_triage(
        &self,
        account_id: i64,
        gmail_message_id: &str,
        category: &str,
        kind: Option<&str>,
        reason: Option<&str>,
        confidence: Option<&str>,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE messages SET ai_category = ?3, ai_kind = ?4, ai_reason = ?5,
                    ai_confidence = ?6, triaged_at = ?7, updated_at = ?7
             WHERE account_id = ?1 AND gmail_message_id = ?2",
            params![account_id, gmail_message_id, category, kind, reason, confidence, now_ms()],
        )?;
        Ok(())
    }

    /// Keeps the subject as Claude put it.
    pub fn set_simple_subject(&self, account_id: i64, gmail_message_id: &str, subject: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE messages SET ai_subject = ?3, updated_at = ?4
             WHERE account_id = ?1 AND gmail_message_id = ?2",
            params![account_id, gmail_message_id, subject, now_ms()],
        )?;
        Ok(())
    }

    /// Received mail since `since` (ms) whose subject hasn't been put simply
    /// yet, newest first.
    pub fn without_simple_subject(
        &self,
        account_id: i64,
        since: i64,
        limit: i64,
    ) -> Result<Vec<crate::subjects::SubjectInput>> {
        let mut stmt = self.conn.prepare(
            "SELECT m.gmail_message_id, s.display_name, s.email, m.subject, m.snippet
             FROM messages m JOIN senders s ON s.id = m.sender_id
             WHERE m.account_id = ?1 AND m.received_at >= ?2 AND m.ai_subject IS NULL
               AND m.label_ids NOT LIKE '%\"TRASH\"%' AND m.label_ids NOT LIKE '%\"SPAM\"%'
               AND m.label_ids NOT LIKE '%\"SENT\"%' AND m.label_ids NOT LIKE '%\"DRAFT\"%'
             ORDER BY m.received_at DESC
             LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![account_id, since, limit], |r| {
            Ok(crate::subjects::SubjectInput {
                id: r.get(0)?,
                sender_name: r.get(1)?,
                sender_email: r.get(2)?,
                subject: r.get(3)?,
                snippet: r.get(4)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Changes just the category, keeping Claude's kind and reason.
    pub fn set_category(&self, account_id: i64, gmail_message_id: &str, category: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE messages SET ai_category = ?3, triaged_at = COALESCE(triaged_at, ?4),
                    updated_at = ?4
             WHERE account_id = ?1 AND gmail_message_id = ?2",
            params![account_id, gmail_message_id, category, now_ms()],
        )?;
        Ok(())
    }

    /// Keeps the cached labels in step with an inbox move made in Gmail, so
    /// the screens update without waiting for a full re-import.
    /// Promotions archived with no folder: sorted before promotions moved
    /// under Junk.
    pub fn unfiled_promotions(&self, account_id: i64) -> Result<Vec<String>> {
        let mut stmt = self.conn.prepare(
            "SELECT gmail_message_id FROM messages
             WHERE account_id = ?1 AND ai_category = 'promotion' AND folder_id IS NULL
               AND label_ids NOT LIKE '%\"INBOX\"%'
               AND label_ids NOT LIKE '%\"TRASH\"%' AND label_ids NOT LIKE '%\"SPAM\"%'",
        )?;
        let ids = stmt
            .query_map(params![account_id], |r| r.get::<_, String>(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(ids)
    }

    pub fn set_in_inbox(&self, account_id: i64, gmail_message_id: &str, in_inbox: bool) -> Result<()> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT label_ids FROM messages WHERE account_id = ?1 AND gmail_message_id = ?2",
                params![account_id, gmail_message_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(raw) = raw else { return Ok(()) };
        let mut labels: Vec<String> = serde_json::from_str(&raw).unwrap_or_default();
        labels.retain(|l| l != "INBOX");
        if in_inbox {
            labels.push("INBOX".into());
        }
        self.conn.execute(
            "UPDATE messages SET label_ids = ?3, ai_archived = ?4, updated_at = ?5
             WHERE account_id = ?1 AND gmail_message_id = ?2",
            params![
                account_id,
                gmail_message_id,
                serde_json::to_string(&labels)?,
                (!in_inbox) as i64,
                now_ms()
            ],
        )?;
        Ok(())
    }

    /// What triage said about one message: (category, sender, subject).
    pub fn triage_of(
        &self,
        account_id: i64,
        gmail_message_id: &str,
    ) -> Result<Option<(Option<String>, String, Option<String>)>> {
        Ok(self
            .conn
            .query_row(
                "SELECT m.ai_category, s.canonical, m.subject
                 FROM messages m JOIN senders s ON s.id = m.sender_id
                 WHERE m.account_id = ?1 AND m.gmail_message_id = ?2",
                params![account_id, gmail_message_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?)
    }

    /// Remembers that the user moved a message, and returns how many times
    /// they've now moved this sender's mail to the same place.
    pub fn record_correction(
        &self,
        account_id: i64,
        sender: &str,
        subject: Option<&str>,
        from: Option<&str>,
        to: &str,
    ) -> Result<i64> {
        self.conn.execute(
            "INSERT INTO triage_corrections
                 (account_id, sender, subject, from_category, to_category, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![account_id, sender, subject, from, to, now_ms()],
        )?;
        Ok(self.conn.query_row(
            "SELECT COUNT(*) FROM triage_corrections
             WHERE account_id = ?1 AND sender = ?2 AND to_category = ?3",
            params![account_id, sender, to],
            |r| r.get(0),
        )?)
    }

    /// The user's most recent corrections, newest first: (sender, subject, category).
    pub fn recent_corrections(
        &self,
        account_id: i64,
        limit: i64,
    ) -> Result<Vec<(String, Option<String>, String)>> {
        let mut stmt = self.conn.prepare(
            "SELECT sender, subject, to_category FROM triage_corrections
             WHERE account_id = ?1 ORDER BY created_at DESC, id DESC LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(params![account_id, limit], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// "Always treat this sender as ..." — `None` hands them back to Claude.
    pub fn set_sender_override(
        &self,
        account_id: i64,
        canonical: &str,
        category: Option<&str>,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE senders SET ai_override = ?3, updated_at = ?4
             WHERE account_id = ?1 AND canonical = ?2",
            params![account_id, canonical, category, now_ms()],
        )?;
        Ok(())
    }

    /// How many messages Claude has triaged since `since` (ms).
    pub fn triaged_since(&self, account_id: i64, since: i64) -> Result<i64> {
        Ok(self.conn.query_row(
            "SELECT COUNT(*) FROM messages WHERE account_id = ?1 AND triaged_at >= ?2",
            params![account_id, since],
            |r| r.get(0),
        )?)
    }

    /// Makes `folder_id` a smart folder with this description, or rewrites
    /// the description if it already is one.
    pub fn set_smart_rule(&self, account_id: i64, folder_id: i64, description: &str) -> Result<i64> {
        self.conn.execute(
            "INSERT INTO smart_rules (account_id, folder_id, description, created_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (account_id, folder_id) DO UPDATE SET description = ?3",
            params![account_id, folder_id, description.trim(), now_ms()],
        )?;
        Ok(self.conn.query_row(
            "SELECT id FROM smart_rules WHERE account_id = ?1 AND folder_id = ?2",
            params![account_id, folder_id],
            |r| r.get(0),
        )?)
    }

    pub fn smart_rules(&self, account_id: i64) -> Result<Vec<SmartRule>> {
        let mut stmt = self.conn.prepare(
            "SELECT r.id, r.folder_id, f.name, f.gmail_label_id, r.description, a.email
             FROM smart_rules r JOIN folders f ON f.id = r.folder_id JOIN accounts a ON a.id = r.account_id
             WHERE r.account_id = ?1 ORDER BY f.name",
        )?;
        let rows = stmt
            .query_map(params![account_id], |r| {
                let name: String = r.get(2)?;
                Ok(SmartRule {
                    id: r.get(0)?,
                    folder_id: r.get(1)?,
                    is_junk: name.starts_with(crate::gmail::JUNK_PREFIX),
                    name,
                    gmail_label_id: r.get(3)?,
                    description: r.get(4)?,
                    account: r.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn delete_smart_rule(&self, account_id: i64, folder_id: i64) -> Result<()> {
        self.conn.execute(
            "DELETE FROM smart_rules WHERE account_id = ?1 AND folder_id = ?2",
            params![account_id, folder_id],
        )?;
        Ok(())
    }

    /// A folder by its full name, e.g. "Flights" or "Junk/Marketing". One
    /// spelled exactly so comes before one that differs in capitals.
    pub fn folder_named(&self, account_id: i64, name: &str) -> Result<Option<(i64, String)>> {
        Ok(self
            .conn
            .query_row(
                "SELECT id, gmail_label_id FROM folders WHERE account_id = ?1 AND name = ?2 COLLATE NOCASE
                 ORDER BY name = ?2 DESC LIMIT 1",
                params![account_id, name.trim()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
    }

    /// The model triage uses, chosen in Settings.
    pub fn ai_model(&self) -> Result<Option<String>> {
        self.setting("ai_model")
    }

    pub fn set_ai_model(&self, model: &str) -> Result<()> {
        self.set_setting("ai_model", model)
    }

    /// The publishable Logo.dev key, once the user has added one.
    pub fn logo_key(&self) -> Result<Option<String>> {
        Ok(self.setting("logo_key")?.filter(|k| !k.is_empty()))
    }

    pub fn set_logo_key(&self, key: &str) -> Result<()> {
        self.set_setting("logo_key", key)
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
    if !column_exists(conn, "accounts", "display_name")? {
        conn.execute("ALTER TABLE accounts ADD COLUMN display_name TEXT", [])?;
    }

    if !column_exists(conn, "accounts", "picture_url")? {
        conn.execute("ALTER TABLE accounts ADD COLUMN picture_url TEXT", [])?;
    }

    // Every account from before there was a choice is a Gmail one.
    if !column_exists(conn, "accounts", "provider")? {
        conn.execute("ALTER TABLE accounts ADD COLUMN provider TEXT NOT NULL DEFAULT 'gmail'", [])?;
    }
    crate::icloud::store::ensure_tables(conn)?;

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
    // Folder routing. NULL throughout means "the inbox", which is what every
    // existing allow rule meant before folders existed, so no rule changes
    // behaviour on upgrade.
    if !column_exists(conn, "senders", "folder_id")? {
        conn.execute(
            "ALTER TABLE senders ADD COLUMN folder_id INTEGER
                 REFERENCES folders(id) ON DELETE SET NULL",
            [],
        )?;
    }
    if !column_exists(conn, "senders", "mark_read")? {
        conn.execute(
            "ALTER TABLE senders ADD COLUMN mark_read INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    if !column_exists(conn, "messages", "folder_id")? {
        conn.execute(
            "ALTER TABLE messages ADD COLUMN folder_id INTEGER
                 REFERENCES folders(id) ON DELETE SET NULL",
            [],
        )?;
    }
    // Auto-delete on a block. 0 everywhere on upgrade, so no existing block
    // starts throwing mail away because the app was updated.
    if !column_exists(conn, "senders", "auto_delete")? {
        conn.execute(
            "ALTER TABLE senders ADD COLUMN auto_delete INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    if !column_exists(conn, "folders", "hidden")? {
        conn.execute(
            "ALTER TABLE folders ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    if !column_exists(conn, "domain_rules", "auto_delete")? {
        conn.execute(
            "ALTER TABLE domain_rules ADD COLUMN auto_delete INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    // Claude's triage. NULL until a message is triaged, which the Important
    // view treats as important, so nothing is hidden before Claude has looked.
    for (column, ddl) in [
        ("ai_category", "TEXT"),
        ("ai_kind", "TEXT"),
        ("ai_reason", "TEXT"),
        ("ai_confidence", "TEXT"),
        // The subject in simpler words. Empty means Claude had nothing better.
        ("ai_subject", "TEXT"),
        ("ai_archived", "INTEGER NOT NULL DEFAULT 0"),
        ("triaged_at", "INTEGER"),
        ("has_unsubscribe", "INTEGER NOT NULL DEFAULT 0"),
        // When Claude gave it a folder (or decided it needs none).
        ("filed_at", "INTEGER"),
        // The user's priority: important | high | low. NULL is normal.
        ("priority", "TEXT"),
        // When Claude checked whether it is a transaction (UPI, card, transfer).
        ("txn_at", "INTEGER"),
    ] {
        if !column_exists(conn, "messages", column)? {
            conn.execute(&format!("ALTER TABLE messages ADD COLUMN {column} {ddl}"), [])?;
        }
    }
    // "Always treat this sender as ..." — skips Claude for them entirely.
    if !column_exists(conn, "senders", "ai_override")? {
        conn.execute("ALTER TABLE senders ADD COLUMN ai_override TEXT", [])?;
    }
    conn.execute(
        "CREATE TABLE IF NOT EXISTS triage_corrections (
             id         INTEGER PRIMARY KEY,
             account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
             sender     TEXT    NOT NULL,
             subject    TEXT,
             from_category TEXT,
             to_category   TEXT NOT NULL,
             created_at INTEGER NOT NULL
         )",
        [],
    )?;
    // What the user said does or doesn't belong in Important, in their words.
    conn.execute(
        "CREATE TABLE IF NOT EXISTS important_prefs (
             id          INTEGER PRIMARY KEY,
             account_id  INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
             description TEXT    NOT NULL,
             important   INTEGER NOT NULL,
             created_at  INTEGER NOT NULL
         )",
        [],
    )?;
    // Priorities the user set for "mail like this", checked at triage.
    conn.execute(
        "CREATE TABLE IF NOT EXISTS priority_rules (
             id          INTEGER PRIMARY KEY,
             account_id  INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
             description TEXT    NOT NULL,
             level       TEXT    NOT NULL,
             created_at  INTEGER NOT NULL
         )",
        [],
    )?;
    // "Belongs in Important" rules from before priorities are Important
    // priority rules now.
    if column_exists(conn, "messages", "priority")? {
        conn.execute(
            "INSERT INTO priority_rules (account_id, description, level, created_at)
             SELECT account_id, description, 'important', created_at FROM important_prefs WHERE important = 1",
            [],
        )?;
        conn.execute("DELETE FROM important_prefs WHERE important = 1", [])?;
    }
    // Folders Claude keeps filled: a description of what belongs, checked
    // against every new email at triage. A folder under Junk/ is a discard
    // rule, and its mail leaves the inbox for that section of Junk.
    conn.execute(
        "CREATE TABLE IF NOT EXISTS smart_rules (
             id          INTEGER PRIMARY KEY,
             account_id  INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
             folder_id   INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
             description TEXT    NOT NULL,
             created_at  INTEGER NOT NULL,
             UNIQUE (account_id, folder_id)
         )",
        [],
    )?;
    // Triage used to have a middle bucket, "everyday", shown as Other. Mail is
    // now important or junk. Mail in Other goes back to untriaged, which shows
    // as important and lets the next sync sort it again; a sender the user
    // pinned to Other is pinned to important. Nothing new is ever "everyday",
    // so this does nothing after the first run.
    conn.execute("UPDATE senders SET ai_override = 'important' WHERE ai_override = 'everyday'", [])?;
    conn.execute("UPDATE triage_corrections SET to_category = 'important' WHERE to_category = 'everyday'", [])?;
    conn.execute(
        "UPDATE messages SET ai_category = NULL, ai_kind = NULL, ai_reason = NULL,
             ai_confidence = NULL, triaged_at = NULL
         WHERE ai_category = 'everyday'",
        [],
    )?;
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_messages_triage
             ON messages (account_id, ai_category, received_at DESC)",
        [],
    )?;
    // Indexed here rather than in schema.sql, which runs before this and would
    // reference a column an existing `messages` table doesn't have yet.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_messages_folder
             ON messages (account_id, folder_id, received_at DESC)",
        [],
    )?;
    Ok(())
}

/// Shared by `list_accounts` and `account`, which select the same columns.
fn account_row(r: &rusqlite::Row) -> rusqlite::Result<AccountRow> {
    Ok(AccountRow {
        id: r.get(0)?,
        email: r.get(1)?,
        display_name: r.get(2)?,
        picture_url: r.get(3)?,
        initial_sync_done: r.get::<_, i64>(4)? == 1,
        provider: crate::mail::Provider::parse(&r.get::<_, String>(5)?),
    })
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

    /// A database from before accounts had a provider: everything in it is
    /// kept, and the account is a Gmail one.
    #[test]
    fn an_older_database_opens_with_everything_in_it() {
        let (db, id) = db();
        crate::chat::ensure_table(&db).unwrap();
        record(&db, id, "a@example.com", "t1", 1, Placement::Inbox);
        db.upsert_folder(id, "Receipts", "Label_7").unwrap();
        db.set_history_id(id, "123").unwrap();
        crate::chat::save_chat(&db, id, "c1", "Hello", &[], &[]).unwrap();
        db.conn
            .execute_batch(
                "DROP TABLE imap_locations; DROP TABLE imap_folders;
                 ALTER TABLE accounts DROP COLUMN provider;",
            )
            .unwrap();

        for _ in 0..2 {
            migrate(&db.conn).unwrap();
        }

        let account = db.account(id).unwrap().unwrap();
        assert_eq!(account.provider, crate::mail::Provider::Gmail);
        assert_eq!(db.history_id(id).unwrap().as_deref(), Some("123"));
        assert_eq!(db.list_folders(id).unwrap().len(), 1);
        assert_eq!(crate::chat::list_chats(&db, Some(id)).unwrap().len(), 1);
        let mail: i64 = db.conn.query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0)).unwrap();
        assert_eq!(mail, 1);
        assert!(crate::icloud::store::folders(&db.conn, id).unwrap().is_empty());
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
    fn a_simple_subject_is_asked_for_once_and_shown_in_the_list() {
        let (db, account) = db();
        record(&db, account, "shop@example.com", "t1", 1000, Placement::Inbox);
        record(&db, account, "bank@example.com", "t2", 2000, Placement::Inbox);
        record(&db, account, "old@example.com", "t3", 10, Placement::Inbox);
        let waiting = |db: &Db| -> Vec<String> {
            db.without_simple_subject(account, 500, 10).unwrap().into_iter().map(|m| m.id).collect()
        };
        assert_eq!(waiting(&db), ["msg-bank@example.com-2000", "msg-shop@example.com-1000"]);

        db.set_simple_subject(account, "msg-shop@example.com-1000", "Order shipped").unwrap();
        // Nothing better to say is an answer too.
        db.set_simple_subject(account, "msg-bank@example.com-2000", "").unwrap();
        assert!(waiting(&db).is_empty());
        let list = db.list_messages(account, View::Mail, None, false, 10, 0).unwrap();
        assert_eq!(list[1].ai_subject.as_deref(), Some("Order shipped"));
        // The words in the list can be searched for.
        assert_eq!(db.list_messages(account, View::Mail, Some("shipped"), false, 10, 0).unwrap().len(), 1);
    }

    #[test]
    fn untriaged_mail_shows_as_important_until_claude_says_otherwise() {
        let (db, account) = db();
        record(&db, account, "friend@example.com", "t1", 1000, Placement::Inbox);
        record(&db, account, "shop@example.com", "t2", 1001, Placement::Inbox);
        record(&db, account, "news@example.com", "t3", 1002, Placement::Inbox);
        assert_eq!(db.view_count(account, View::Mail).unwrap(), 3);
        assert_eq!(db.untriaged(account, 0, 100).unwrap().len(), 3);

        db.set_triage(account, "msg-shop@example.com-1001", "promotion", Some("marketing"), Some("Sale"), Some("high"))
            .unwrap();
        db.set_in_inbox(account, "msg-shop@example.com-1001", false).unwrap();
        db.set_triage(account, "msg-news@example.com-1002", "everyday", None, None, None).unwrap();

        // Mail from the old middle bucket shows as important.
        assert_eq!(db.view_count(account, View::Mail).unwrap(), 2);
        assert_eq!(db.view_count(account, View::Promotions).unwrap(), 1);
        // An archived promotion lives under Promotions, not in Archive too.
        assert_eq!(db.view_count(account, View::Archive).unwrap(), 0);
        assert_eq!(db.untriaged(account, 0, 100).unwrap().len(), 1);
        // On the next start it goes back to untriaged, to be sorted again.
        migrate(&db.conn).unwrap();
        assert_eq!(db.untriaged(account, 0, 100).unwrap().len(), 2);
        assert_eq!(db.view_count(account, View::Mail).unwrap(), 2);
        let promo = db.list_messages(account, View::Promotions, None, false, 10, 0).unwrap();
        assert_eq!(promo[0].ai_reason.as_deref(), Some("Sale"));

        // Rescued: back in the inbox, and important.
        db.set_in_inbox(account, "msg-shop@example.com-1001", true).unwrap();
        db.set_category(account, "msg-shop@example.com-1001", "important").unwrap();
        assert_eq!(db.view_count(account, View::Mail).unwrap(), 3);
        assert_eq!(db.view_count(account, View::Promotions).unwrap(), 0);
    }

    #[test]
    fn transactions_stay_out_of_important_but_can_be_searched() {
        let (db, account) = db();
        for (from, at) in [("friend@example.com", 1), ("upi@bank.example", 2), ("pin@bank.example", 3), ("card@bank.example", 4)] {
            record(&db, account, from, &format!("t{at}"), at, Placement::Inbox);
        }
        let tx = db.upsert_folder(account, "Transactions", "Label_T").unwrap();
        db.upsert_folder(account, "Cards/Transactions/HDFC", "Label_H").unwrap();
        db.upsert_folder(account, "Transactions archive", "Label_A").unwrap();
        db.apply_labels(account, "msg-friend@example.com-1", &["Label_A"], &[]).unwrap();
        db.apply_labels(account, "msg-upi@bank.example-2", &["Label_T"], &[]).unwrap();
        db.apply_labels(account, "msg-pin@bank.example-3", &["Label_T"], &[]).unwrap();
        db.apply_labels(account, "msg-card@bank.example-4", &["Label_H"], &[]).unwrap();
        db.set_triage(account, "msg-pin@bank.example-3", "important", Some("security"), None, None).unwrap();

        // The friend, and the PIN change; the two payments are in their folder.
        assert_eq!(db.view_count(account, View::Mail).unwrap(), 2);
        assert_eq!(db.list_messages(account, View::Mail, None, false, 10, 0).unwrap().len(), 2);
        assert_eq!(db.view_count(account, View::Folder(tx)).unwrap(), 2);
        assert_eq!(db.list_messages(account, View::Mail, Some("upi@"), false, 10, 0).unwrap().len(), 1);

        // Checked, and still in the inbox: the user wants it in Important.
        db.set_txn_checked(account, "msg-upi@bank.example-2").unwrap();
        assert_eq!(db.view_count(account, View::Mail).unwrap(), 3);
    }

    #[test]
    fn codes_go_stale_and_old_security_mail_is_sorted_again_once() {
        let (db, account) = db();
        record(&db, account, "otp@bank.example", "t1", 1000, Placement::Inbox);
        record(&db, account, "otp@bank.example", "t2", 9000, Placement::Inbox);
        let codes = db.upsert_folder(account, crate::gmail::CODES_LABEL, "Label_C").unwrap();
        db.set_message_folder(account, "msg-otp@bank.example-1000", Some(codes)).unwrap();
        db.apply_labels(account, "msg-otp@bank.example-9000", &["Label_C"], &[]).unwrap();
        assert_eq!(db.stale_in_folder(account, codes, "Label_C", 5000).unwrap(), vec!["msg-otp@bank.example-1000".to_string()]);
        assert_eq!(db.stale_in_folder(account, codes, "Label_C", 10_000).unwrap().len(), 2);

        record(&db, account, "alerts@bank.example", "t3", 2000, Placement::Inbox);
        db.set_triage(account, "msg-alerts@bank.example-2000", "important", Some("security"), None, None).unwrap();
        assert_eq!(db.retriage_security_once(account, 0).unwrap(), 1);
        db.set_triage(account, "msg-alerts@bank.example-2000", "important", Some("security"), None, None).unwrap();
        assert_eq!(db.retriage_security_once(account, 0).unwrap(), 0, "only once");
    }

    #[test]
    fn junk_leaves_other_folders_and_important_rules_are_kept() {
        let (db, account) = db();
        record(&db, account, "offers@federal.example", "t1", 1000, Placement::Inbox);
        record(&db, account, "alerts@federal.example", "t2", 1001, Placement::Inbox);
        db.upsert_folder(account, "Bank/Federal Bank", "Label_B").unwrap();
        let junk = db.upsert_folder(account, "Junk/Marketing", "Label_J").unwrap();
        for id in ["msg-offers@federal.example-1000", "msg-alerts@federal.example-1001"] {
            db.apply_labels(account, id, &["Label_B"], &[]).unwrap();
        }
        db.set_message_folder(account, "msg-offers@federal.example-1000", Some(junk)).unwrap();
        db.apply_labels(account, "msg-offers@federal.example-1000", &["Label_J"], &["INBOX"]).unwrap();
        let found = db.junk_in_folders(account).unwrap();
        assert_eq!(found, vec![("msg-offers@federal.example-1000".to_string(), vec!["Label_B".to_string()])]);

        let id = db.add_important_pref(account, "bank offers", false).unwrap();
        assert_eq!(db.important_prefs(account).unwrap(), vec![(id, "bank offers".to_string(), false)]);
        assert!(db.delete_important_pref(account, id).unwrap());
        assert!(db.important_prefs(account).unwrap().is_empty());
    }

    #[test]
    fn important_holds_only_what_the_user_set_and_lists_sort() {
        let (db, account) = db();
        record(&db, account, "a@x.example", "t1", 1000, Placement::Inbox);
        record(&db, account, "b@x.example", "t2", 2000, Placement::Inbox);
        record(&db, account, "c@x.example", "t3", 3000, Placement::Inbox);
        assert_eq!(db.view_count(account, View::Important).unwrap(), 0);
        assert_eq!(db.view_count(account, View::Mail).unwrap(), 3);
        db.set_priority(account, "msg-a@x.example-1000", "important").unwrap();
        db.set_priority(account, "msg-c@x.example-3000", "low").unwrap();
        assert_eq!(db.view_count(account, View::Important).unwrap(), 1);
        let order = |sort| {
            db.list_messages_sorted(&[account], View::Mail, None, false, 10, 0, sort)
                .unwrap()
                .into_iter()
                .map(|m| m.sender_email)
                .collect::<Vec<_>>()
        };
        assert_eq!(order(Sort::Priority), vec!["a@x.example", "b@x.example", "c@x.example"]);
        assert_eq!(order(Sort::Newest), vec!["c@x.example", "b@x.example", "a@x.example"]);
        assert_eq!(order(Sort::Oldest), vec!["a@x.example", "b@x.example", "c@x.example"]);
        db.set_priority(account, "msg-a@x.example-1000", "normal").unwrap();
        assert_eq!(db.view_count(account, View::Important).unwrap(), 0);
        let id = db.add_priority_rule(account, "mail from my landlord", "important").unwrap();
        assert_eq!(db.priority_rules(account).unwrap(), vec![(id, "mail from my landlord".to_string(), "important".to_string())]);
    }

    #[test]
    fn folders_nest_rename_and_merge() {
        let (db, account) = db();
        record(&db, account, "noreply@uber.com", "t1", 1000, Placement::Inbox);
        record(&db, account, "orders@swiggy.in", "t2", 1001, Placement::Inbox);
        record(&db, account, "friend@example.com", "t3", 1002, Placement::Inbox);
        record(&db, account, "deals@shop.example", "t4", 1003, Placement::Inbox);
        // Triage first: inbox mail it hasn't seen isn't filed yet, and junk never is.
        assert!(db.unfiled(account, 10).unwrap().is_empty());
        for id in ["msg-noreply@uber.com-1000", "msg-orders@swiggy.in-1001", "msg-friend@example.com-1002"] {
            db.set_triage(account, id, "important", None, None, None).unwrap();
        }
        db.set_triage(account, "msg-deals@shop.example-1003", "promotion", None, None, None).unwrap();
        assert_eq!(db.unfiled(account, 10).unwrap().len(), 3);
        db.set_filed(account, "msg-friend@example.com-1002").unwrap();
        assert_eq!(db.unfiled_count(account).unwrap(), 2);

        let receipts = db.upsert_folder(account, "Receipts", "Label_1").unwrap();
        db.upsert_folder(account, "Receipts/Uber", "Label_2").unwrap();
        let swiggy = db.upsert_folder(account, "Swiggy", "Label_3").unwrap();
        db.apply_labels(account, "msg-noreply@uber.com-1000", &["Label_2"], &[]).unwrap();
        db.apply_labels(account, "msg-orders@swiggy.in-1001", &["Label_3"], &[]).unwrap();
        // A folder holds its subfolders' mail, and filing leaves the inbox alone.
        assert_eq!(db.view_count(account, View::Folder(receipts)).unwrap(), 1);
        assert_eq!(db.view_count(account, View::Mail).unwrap(), 3);

        let renamed = db.rename_folder_tree(account, "Receipts", "Bills").unwrap();
        assert_eq!(renamed.iter().map(|r| r.1.as_str()).collect::<Vec<_>>(), vec!["Bills", "Bills/Uber"]);
        assert_eq!(db.folder_by_name(account, "bills/uber").unwrap().unwrap().1, "Bills/Uber");

        let ids = db.ids_in_folder(account, swiggy, "Label_3").unwrap();
        assert_eq!(ids, vec!["msg-orders@swiggy.in-1001".to_string()]);
        db.set_smart_rule(account, swiggy, "Swiggy orders").unwrap();
        db.repoint_folder(account, swiggy, receipts).unwrap();
        assert!(db.folder_by_name(account, "Swiggy").unwrap().is_none());
        let rules = db.smart_rules(account).unwrap();
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].description, "Swiggy orders");
    }

    #[test]
    fn a_removed_folder_takes_its_subfolders_and_rules_along() {
        let (db, account) = db();
        record(&db, account, "noreply@uber.com", "t1", 1000, Placement::Inbox);
        record(&db, account, "friend@example.com", "t2", 1001, Placement::Inbox);
        let receipts = db.upsert_folder(account, "Receipts", "Label_1").unwrap();
        let uber = db.upsert_folder(account, "Receipts/Uber", "Label_2").unwrap();
        db.upsert_folder(account, "Receipts 2024", "Label_3").unwrap();
        db.set_smart_rule(account, uber, "Uber receipts").unwrap();
        db.apply_labels(account, "msg-noreply@uber.com-1000", &["Label_2", "UNREAD"], &[]).unwrap();
        db.apply_labels(account, "msg-friend@example.com-1001", &["UNREAD"], &[]).unwrap();

        assert_eq!(db.folder_home(uber).unwrap(), Some((account, "Receipts/Uber".to_string())));
        assert_eq!(db.unread_in_folder(account, receipts).unwrap(), vec!["msg-noreply@uber.com-1000".to_string()]);

        db.remove_folder_tree(account, "Receipts").unwrap();
        let left: Vec<String> = db.list_folders(account).unwrap().into_iter().map(|f| f.name).collect();
        assert_eq!(left, vec!["Receipts 2024"]);
        assert!(db.smart_rules(account).unwrap().is_empty());
        assert!(db.folder_home(uber).unwrap().is_none());
        assert!(db.folder_removed(account, "receipts/uber").unwrap());
        assert!(!db.folder_removed(account, "Receipts 2024").unwrap());
    }

    #[test]
    fn promotions_sorted_before_junk_are_found_to_move() {
        let (db, account) = db();
        record(&db, account, "shop@example.com", "t1", 1000, Placement::Inbox);
        record(&db, account, "deals@example.com", "t2", 1001, Placement::Inbox);
        record(&db, account, "friend@example.com", "t3", 1002, Placement::Inbox);
        for id in ["msg-shop@example.com-1000", "msg-deals@example.com-1001"] {
            db.set_triage(account, id, "promotion", None, None, None).unwrap();
            db.set_in_inbox(account, id, false).unwrap();
        }
        assert_eq!(db.unfiled_promotions(account).unwrap().len(), 2);

        // Once filed under Junk/Promotions, there's nothing left to move.
        let folder = db.upsert_folder(account, crate::gmail::PROMOTIONS_LABEL, "Label_9").unwrap();
        db.set_message_folder(account, "msg-shop@example.com-1000", Some(folder)).unwrap();
        assert_eq!(db.unfiled_promotions(account).unwrap(), vec!["msg-deals@example.com-1001".to_string()]);
        // A promotion still in the inbox (rescued, or not yet archived) stays.
        db.set_in_inbox(account, "msg-deals@example.com-1001", true).unwrap();
        assert!(db.unfiled_promotions(account).unwrap().is_empty());
    }

    #[test]
    fn corrections_are_counted_per_sender_and_destination() {
        let (db, account) = db();
        assert_eq!(db.record_correction(account, "a@x.com", Some("s"), Some("promotion"), "important").unwrap(), 1);
        assert_eq!(db.record_correction(account, "a@x.com", None, Some("everyday"), "important").unwrap(), 2);
        assert_eq!(db.record_correction(account, "a@x.com", None, None, "everyday").unwrap(), 1);
        let recent = db.recent_corrections(account, 2).unwrap();
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[0].2, "everyday");
    }

    #[test]
    fn a_sender_override_reaches_triage() {
        let (db, account) = db();
        record(&db, account, "shop@example.com", "t1", 1000, Placement::Inbox);
        db.set_sender_override(account, "shop@example.com", Some("promotion")).unwrap();
        let rows = db.untriaged(account, 0, 10).unwrap();
        assert_eq!(rows[0].sender_override.as_deref(), Some("promotion"));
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

    // ---- folders ----

    /// Opening a database made by an older build must work.
    ///
    /// This caught a real one: the index on `messages.folder_id` was declared in
    /// schema.sql, which runs in full before `migrate` and hits a `CREATE TABLE
    /// IF NOT EXISTS messages` that does nothing on an existing install — so the
    /// index referenced a column that wasn't there yet and every upgrade failed
    /// to open its own database. A fresh in-memory database can't show that,
    /// because there the CREATE TABLE really does create the column.
    #[test]
    fn several_accounts_read_as_one_mailbox() {
        let (db, a) = db();
        let b = db.upsert_account(&addr("me@icloud.com")).unwrap();
        // The same mailing, under the same id, reached both.
        for account in [a, b] {
            record(&db, account, "shop@example.com", "t1", 1000, Placement::Inbox);
        }
        record(&db, a, "ann@example.com", "t2", 3000, Placement::Inbox);
        record(&db, b, "bo@example.com", "t3", 2000, Placement::Inbox);
        // One label id, two different folders.
        let theirs = db.upsert_folder(a, "Receipts", "Label_1").unwrap();
        let trips = db.upsert_folder(b, "Trips", "Label_1").unwrap();
        let ours = db.upsert_folder(b, "receipts", "Label_2").unwrap();
        let uber = db.upsert_folder(b, "receipts/Uber", "Label_3").unwrap();
        db.set_message_folder(a, "msg-shop@example.com-1000", Some(theirs)).unwrap();
        db.apply_labels(a, "msg-shop@example.com-1000", &["Label_1"], &[]).unwrap();
        db.set_message_folder(b, "msg-shop@example.com-1000", Some(uber)).unwrap();

        let list = |accounts: &[i64], view| -> Vec<(i64, i64)> {
            db.list_messages_sorted(accounts, view, None, false, 10, 0, Sort::Newest)
                .unwrap()
                .into_iter()
                .map(|m| (m.account_id, m.received_at))
                .collect()
        };
        assert_eq!(list(&[a, b], View::Mail), [(a, 3000), (b, 2000)], "by date, not by account");
        assert_eq!(list(&[b], View::Mail), [(b, 2000)]);
        assert_eq!(list(&[a, b], View::Folder(theirs)).len(), 2, "with the other account's subfolder");
        assert_eq!(list(&[a, b], View::Folder(ours)).len(), 2, "whichever account's folder is named");
        assert_eq!(list(&[a, b], View::Folder(trips)), []);
        assert_eq!(list(&[a], View::Folder(theirs)), [(a, 1000)]);
        let found = db.list_messages_sorted(&[a, b], View::Mail, Some("bo@"), false, 10, 0, Sort::Newest).unwrap();
        assert_eq!(found.len(), 1);

        let folders = db.list_folders_in(&[a, b]).unwrap();
        let names: Vec<&str> = folders.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["Receipts", "Receipts/Uber", "Trips"]);
        assert_eq!((folders[0].id, folders[0].ids.as_slice()), (theirs, [theirs, ours].as_slice()));
        assert_eq!(db.folder_account(uber).unwrap(), Some(b));
        assert_eq!(db.list_folders_in(&[b]).unwrap()[0].name, "receipts");
    }

    #[test]
    fn a_database_from_before_folders_still_opens() {
        let conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        // The shape of the tables the folder work changed, as they were before
        // it. Enough to reproduce the upgrade, not the whole old schema.
        conn.execute_batch(
            "CREATE TABLE accounts (
                 id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE,
                 canonical_email TEXT NOT NULL, history_id TEXT,
                 initial_sync_done INTEGER NOT NULL DEFAULT 0,
                 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
             CREATE TABLE senders (
                 id INTEGER PRIMARY KEY,
                 account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                 email TEXT NOT NULL, canonical TEXT NOT NULL, display_name TEXT,
                 domain TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unknown',
                 first_seen INTEGER, last_seen INTEGER,
                 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                 UNIQUE (account_id, canonical));
             CREATE TABLE messages (
                 id INTEGER PRIMARY KEY,
                 account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                 gmail_message_id TEXT NOT NULL, gmail_thread_id TEXT NOT NULL,
                 sender_id INTEGER REFERENCES senders(id) ON DELETE SET NULL,
                 subject TEXT, snippet TEXT, received_at INTEGER NOT NULL,
                 label_ids TEXT NOT NULL DEFAULT '[]', list_id TEXT,
                 is_unread INTEGER NOT NULL DEFAULT 0,
                 is_starred INTEGER NOT NULL DEFAULT 0,
                 placement TEXT NOT NULL DEFAULT 'inbox',
                 reason TEXT,
                 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                 UNIQUE (account_id, gmail_message_id));
             CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
        )
        .unwrap();

        let db = Db::init(conn).expect("an older database should still open");

        // And it comes out the other side able to do the new work.
        let account = db.upsert_account(&addr("me@gmail.com")).unwrap();
        let a = addr("digest@newsletter.example");
        let folder = db.upsert_folder(account, "Newsletters", "Label_7").unwrap();
        db.set_sender_status(account, &a, SenderStatus::Trusted).unwrap();
        db.set_sender_route(account, &a, Some(folder), true).unwrap();
        assert!(db.sender_route(account, &a.canonical).unwrap().is_some());
    }

    /// A folder rule is an allow, not a block: the sender is trusted and their
    /// mail is let through. It just lands somewhere other than the inbox.
    #[test]
    fn a_folder_rule_files_mail_without_hiding_it_from_the_engine() {
        let (db, account) = db();
        let a = addr("digest@newsletter.example");
        let folder = db.upsert_folder(account, "Newsletters", "Label_7").unwrap();
        record(&db, account, &a.email, "t1", 500, Placement::Inbox);
        let msg = format!("msg-{}-500", a.email);

        db.set_sender_status(account, &a, SenderStatus::Trusted).unwrap();
        db.set_sender_route(account, &a, Some(folder), true).unwrap();
        db.set_message_folder(account, &msg, Some(folder)).unwrap();
        db.mark_message_read(account, &msg).unwrap();

        // Still trusted, so nothing about them goes back to knocking.
        assert_eq!(place(&db, account, &a.email, "t2", 1_000), Placement::Inbox);
        // But their mail is out of the inbox and in the folder.
        assert_eq!(db.view_count(account, View::Inbox).unwrap(), 0);
        assert_eq!(db.view_count(account, View::Folder(folder)).unwrap(), 1);
        // And filed mail isn't archived mail — Archive would be the wrong home
        // for something the user deliberately gave a place to.
        assert_eq!(db.view_count(account, View::Archive).unwrap(), 0);

        let listed = db.list_folders(account).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].message_count, 1);
        assert_eq!(listed[0].unread_count, 0, "mark_read applied");
        assert_eq!(listed[0].sender_count, 1);
    }

    /// A folder is read the way the queue is: by correspondent, because one
    /// vendor's receipts arrive by the hundred and read identically.
    #[test]
    fn a_folder_lists_its_senders_not_its_messages() {
        let (db, account) = db();
        let folder = db.upsert_folder(account, "Receipts", "Label_7").unwrap();
        let vendor = addr("receipts@shop.example");
        let other = addr("billing@utility.example");
        let elsewhere = addr("john@example.com");

        // Three from one vendor, one from another, and one left in the inbox.
        for at in [500, 600, 700] {
            record(&db, account, &vendor.email, "t1", at, Placement::Inbox);
            db.set_message_folder(account, &format!("msg-{}-{at}", vendor.email), Some(folder))
                .unwrap();
        }
        record(&db, account, &other.email, "t2", 800, Placement::Inbox);
        db.set_message_folder(account, &format!("msg-{}-800", other.email), Some(folder))
            .unwrap();
        record(&db, account, &elsewhere.email, "t3", 900, Placement::Inbox);

        let senders = db.list_folder_senders(account, folder, 500).unwrap();
        assert_eq!(senders.len(), 2, "two correspondents, not five messages");

        let vendor_row = senders
            .iter()
            .find(|s| s.sender_email == vendor.email)
            .unwrap();
        assert_eq!(vendor_row.message_count, 3);
        // Newest first within the sender, so the row stands for their latest.
        assert_eq!(vendor_row.latest_received_at, 700);
        // And the busiest sender leads, which is what makes the list readable.
        assert_eq!(senders[0].sender_email, vendor.email);

        // Mail that was never filed here belongs to no folder row.
        assert!(!senders.iter().any(|s| s.sender_email == elsewhere.email));
    }

    #[test]
    fn the_route_is_only_read_for_a_sender_who_is_actually_trusted() {
        let (db, account) = db();
        let a = addr("digest@newsletter.example");
        let folder = db.upsert_folder(account, "Newsletters", "Label_7").unwrap();

        db.set_sender_status(account, &a, SenderStatus::Trusted).unwrap();
        db.set_sender_route(account, &a, Some(folder), false).unwrap();
        assert!(db.sender_route(account, &a.canonical).unwrap().is_some());

        // Blocking someone must not leave a rule behind that would file their
        // mail the moment anything let it through again.
        db.set_sender_status(account, &a, SenderStatus::Blocked).unwrap();
        assert!(db.sender_route(account, &a.canonical).unwrap().is_none());
    }

    /// Clearing the rule clears the destination with it. Otherwise a sender the
    /// user returned to undecided would still be filed away by inferred trust,
    /// with no rule on any screen to explain why.
    #[test]
    fn returning_a_sender_to_undecided_forgets_where_their_mail_was_going() {
        let (db, account) = db();
        let a = addr("digest@newsletter.example");
        let folder = db.upsert_folder(account, "Newsletters", "Label_7").unwrap();
        db.set_sender_status(account, &a, SenderStatus::Trusted).unwrap();
        db.set_sender_route(account, &a, Some(folder), true).unwrap();

        db.clear_sender_rule(account, &a).unwrap();

        assert!(db.sender_route(account, &a.canonical).unwrap().is_none());
        let rules = db.list_rules(account, RuleStatus::Trusted).unwrap();
        assert!(rules.is_empty());
    }

    /// Adopting a Gmail label the user already had is the point of the upsert:
    /// naming a folder "Newsletters" when one exists should reuse it rather
    /// than fail or make a second one.
    #[test]
    fn naming_a_folder_twice_reuses_the_same_row() {
        let (db, account) = db();
        let first = db.upsert_folder(account, "Newsletters", "Label_7").unwrap();
        let second = db.upsert_folder(account, "Newsletters", "Label_9").unwrap();
        assert_eq!(first, second);
        assert_eq!(db.list_folders(account).unwrap().len(), 1);
        assert_eq!(db.list_folders(account).unwrap()[0].gmail_label_id, "Label_9");
    }

    /// Deleting a folder must not lose mail. It stays in Gmail under its label,
    /// and locally it goes back to being ordinary inbox mail rather than
    /// vanishing into a folder id that no longer resolves.
    #[test]
    fn deleting_a_folder_returns_its_mail_to_the_inbox() {
        let (db, account) = db();
        let a = addr("digest@newsletter.example");
        let folder = db.upsert_folder(account, "Newsletters", "Label_7").unwrap();
        record(&db, account, &a.email, "t1", 500, Placement::Inbox);
        let msg = format!("msg-{}-500", a.email);
        db.set_sender_status(account, &a, SenderStatus::Trusted).unwrap();
        db.set_sender_route(account, &a, Some(folder), false).unwrap();
        db.set_message_folder(account, &msg, Some(folder)).unwrap();
        assert_eq!(db.view_count(account, View::Inbox).unwrap(), 0);

        db.delete_folder(account, folder).unwrap();

        assert_eq!(db.view_count(account, View::Inbox).unwrap(), 1);
        assert!(db.sender_route(account, &a.canonical).unwrap().is_none());
        assert!(db.list_folders(account).unwrap().is_empty());
    }

    /// A folder adopted from Gmail holds the mail already carrying its label.
    ///
    /// Nothing in this app filed that mail, so it has no `folder_id` — asking
    /// only about `folder_id` would show every imported folder empty, which is
    /// the whole of what the user would see on their first sync.
    #[test]
    fn an_imported_folder_shows_mail_that_was_already_labelled() {
        let (db, account) = db();
        let a = addr("receipts@shop.example");
        let folder = db.upsert_folder(account, "Receipts", "Label_7").unwrap();

        // Labelled in Gmail long before this app existed.
        record(&db, account, &a.email, "t1", 500, Placement::Inbox);
        let msg = format!("msg-{}-500", a.email);
        db.conn
            .execute(
                "UPDATE messages SET label_ids = ?2 WHERE gmail_message_id = ?1",
                params![msg, r#"["INBOX","Label_7"]"#],
            )
            .unwrap();

        assert_eq!(db.view_count(account, View::Folder(folder)).unwrap(), 1);
        assert_eq!(db.list_folders(account).unwrap()[0].message_count, 1);
        assert_eq!(db.list_folder_senders(account, folder, 500).unwrap().len(), 1);

        // And it is still in the inbox, because in Gmail it is: labelling mail
        // does not take it out of the inbox, and pretending otherwise would
        // empty the user's inbox the moment their labels were imported.
        assert_eq!(db.view_count(account, View::Inbox).unwrap(), 1);
    }

    /// Removing a folder has to outlast the next sync, which re-reads every
    /// label on the mailbox and would otherwise put it straight back.
    #[test]
    fn a_removed_folder_stays_removed_when_its_label_is_imported_again() {
        let (db, account) = db();
        let folder = db.upsert_folder(account, "Receipts", "Label_7").unwrap();
        db.delete_folder(account, folder).unwrap();
        assert!(db.list_folders(account).unwrap().is_empty());

        // What the next sync does.
        let same = db.upsert_folder(account, "Receipts", "Label_7").unwrap();
        assert_eq!(same, folder, "the row is reused, not duplicated");
        assert!(
            db.list_folders(account).unwrap().is_empty(),
            "importing must not undo the user's removal"
        );

        // Naming it again is how you ask for it back.
        db.show_folder(account, folder).unwrap();
        assert_eq!(db.list_folders(account).unwrap().len(), 1);
    }

    /// The rules screen has to say where an allow sends mail, or a sender
    /// filed into a folder looks identical to one reaching the inbox.
    #[test]
    fn an_allow_rule_reports_its_destination() {
        let (db, account) = db();
        let filed = addr("digest@newsletter.example");
        let direct = addr("john@example.com");
        let folder = db.upsert_folder(account, "Newsletters", "Label_7").unwrap();
        db.set_sender_status(account, &filed, SenderStatus::Trusted).unwrap();
        db.set_sender_route(account, &filed, Some(folder), true).unwrap();
        db.set_sender_status(account, &direct, SenderStatus::Trusted).unwrap();

        let rules = db.list_rules(account, RuleStatus::Trusted).unwrap();
        let entry = |email: &str| {
            rules
                .iter()
                .find(|r| r.target == email)
                .unwrap_or_else(|| panic!("no rule for {email}"))
        };

        let filed_rule = entry(&filed.email);
        assert_eq!(filed_rule.folder_name.as_deref(), Some("Newsletters"));
        assert!(filed_rule.mark_read);

        let direct_rule = entry(&direct.email);
        assert_eq!(direct_rule.folder_name, None, "no folder means the inbox");
        assert!(!direct_rule.mark_read);
    }

    // ---- block and delete ----

    /// The flag only bites for a sender who is actually blocked, and it is the
    /// rule — not the mail — that carries it.
    #[test]
    fn auto_delete_applies_only_to_a_blocked_sender() {
        let (db, account) = db();
        let a = addr("spam@bad.example");

        db.set_sender_status(account, &a, SenderStatus::Blocked).unwrap();
        db.set_sender_auto_delete(account, &a, true).unwrap();
        assert!(db.should_auto_delete(account, &a).unwrap());

        // Letting them back in must stop the binning, whatever the flag says.
        db.set_sender_status(account, &a, SenderStatus::Trusted).unwrap();
        assert!(!db.should_auto_delete(account, &a).unwrap());
    }

    /// A domain block can bin mail for senders who have no rule of their own —
    /// which is most of them, since a domain block never writes a sender row.
    #[test]
    fn a_domain_rule_can_bin_mail_for_senders_with_no_rule_of_their_own() {
        let (db, account) = db();
        db.set_domain_rule_with(account, "bad.example", RuleStatus::Blocked, true)
            .unwrap();

        assert!(db
            .should_auto_delete(account, &addr("anyone@bad.example"))
            .unwrap());
        // Subdomains too, matching how the block itself is evaluated.
        assert!(db
            .should_auto_delete(account, &addr("anyone@mail.bad.example"))
            .unwrap());
        assert!(!db
            .should_auto_delete(account, &addr("someone@good.example"))
            .unwrap());
    }

    /// §4 rule 4 again: the narrower rule wins. Blocking one address without
    /// "and delete" has to survive a domain that bins everything, and trusting
    /// one person at a binned domain must not throw their mail away.
    #[test]
    fn a_senders_own_rule_beats_their_domains_auto_delete() {
        let (db, account) = db();
        db.set_domain_rule_with(account, "company.example", RuleStatus::Blocked, true)
            .unwrap();

        let held = addr("noisy@company.example");
        db.set_sender_status(account, &held, SenderStatus::Blocked).unwrap();
        assert!(
            !db.should_auto_delete(account, &held).unwrap(),
            "blocked, but nobody asked for their mail to be binned"
        );

        let friend = addr("real@company.example");
        db.set_sender_status(account, &friend, SenderStatus::Trusted).unwrap();
        assert!(!db.should_auto_delete(account, &friend).unwrap());
    }

    /// Trashing is recorded in the cached labels, because that is what every
    /// view reads. Getting this wrong would leave binned mail listed in the
    /// inbox until the next full sync.
    #[test]
    fn trashing_a_message_takes_it_out_of_the_inbox_and_puts_it_back() {
        let (db, account) = db();
        let a = addr("spam@bad.example");
        record(&db, account, &a.email, "t1", 500, Placement::Inbox);
        let msg = format!("msg-{}-500", a.email);
        assert_eq!(db.view_count(account, View::Inbox).unwrap(), 1);

        db.set_message_trashed(account, &msg, true).unwrap();
        assert_eq!(db.view_count(account, View::Inbox).unwrap(), 0);
        assert_eq!(db.view_count(account, View::Trash).unwrap(), 1);

        // Undo has to be able to bring it back out.
        db.set_message_trashed(account, &msg, false).unwrap();
        assert_eq!(db.view_count(account, View::Trash).unwrap(), 0);
    }

    /// The header's number and the rows under it are two queries, so they have
    /// to be one filter. Counting a page's worth of rows would report 200 for
    /// any mailbox larger than that.
    #[test]
    fn the_count_over_a_screen_matches_what_is_on_it() {
        let (db, account) = db();
        for i in 0..250 {
            record(&db, account, &format!("s{i}@example.com"), "t1", 500 + i, Placement::Inbox);
        }
        // Somewhere else entirely, so a count that ignored the view would see it.
        record(&db, account, "gated@example.com", "t2", 900, Placement::Gatekeeper);

        assert_eq!(db.count_messages(account, View::Inbox, None, false).unwrap(), 250);
        // The first page is all the list has; the count is not bounded by it.
        let page = db
            .list_messages(account, View::Inbox, None, false, 200, 0)
            .unwrap();
        assert_eq!(page.len(), 200);

        // And it narrows with the screen's search box the same way the list does.
        let hits = db
            .list_messages(account, View::Inbox, Some("s7@"), false, 200, 0)
            .unwrap();
        assert_eq!(
            db.count_messages(account, View::Inbox, Some("s7@"), false).unwrap(),
            hits.len() as i64
        );
        assert_eq!(hits.len(), 1);
    }

    /// The inbox is paged in as you scroll, so the same list read a page at a
    /// time has to add up to the list read whole. A bulk send lands many
    /// messages on one timestamp, which is exactly where an unstable sort would
    /// show some twice and lose others between pages.
    #[test]
    fn paging_the_inbox_covers_every_message_exactly_once() {
        let (db, account) = db();
        // All on the same second, so the timestamp alone can't order them.
        for i in 0..10 {
            record(&db, account, &format!("s{i}@example.com"), "t1", 500, Placement::Inbox);
        }

        let whole = db
            .list_messages(account, View::Inbox, None, false, 100, 0)
            .unwrap();
        assert_eq!(whole.len(), 10);

        let mut paged = Vec::new();
        for page in 0..4 {
            paged.extend(
                db.list_messages(account, View::Inbox, None, false, 3, page * 3)
                    .unwrap(),
            );
        }

        let ids = |ms: &[MessageSummary]| {
            ms.iter().map(|m| m.gmail_message_id.clone()).collect::<Vec<_>>()
        };
        assert_eq!(ids(&paged), ids(&whole));
    }

    /// Clearing the rule clears the binning with it, so a sender returned to
    /// undecided can't keep having their mail thrown away by a rule that no
    /// longer appears on any screen.
    #[test]
    fn returning_a_sender_to_undecided_stops_deleting_their_mail() {
        let (db, account) = db();
        let a = addr("spam@bad.example");
        db.set_sender_status(account, &a, SenderStatus::Blocked).unwrap();
        db.set_sender_auto_delete(account, &a, true).unwrap();

        db.clear_sender_rule(account, &a).unwrap();

        assert!(!db.should_auto_delete(account, &a).unwrap());
        assert!(db.list_rules(account, RuleStatus::Blocked).unwrap().is_empty());
    }

    /// The Blocked screen has to distinguish a block that holds mail from one
    /// that bins it — they are different promises.
    #[test]
    fn a_block_rule_reports_whether_it_deletes() {
        let (db, account) = db();
        let binned = addr("spam@bad.example");
        let held = addr("noisy@other.example");
        db.set_sender_status(account, &binned, SenderStatus::Blocked).unwrap();
        db.set_sender_auto_delete(account, &binned, true).unwrap();
        db.set_sender_status(account, &held, SenderStatus::Blocked).unwrap();
        db.set_domain_rule_with(account, "ads.example", RuleStatus::Blocked, true)
            .unwrap();

        let rules = db.list_rules(account, RuleStatus::Blocked).unwrap();
        let entry = |target: &str| {
            rules
                .iter()
                .find(|r| r.target == target)
                .unwrap_or_else(|| panic!("no rule for {target}"))
        };

        assert!(entry(&binned.email).auto_delete);
        assert!(!entry(&held.email).auto_delete);
        assert!(entry("ads.example").auto_delete, "domain rules carry it too");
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
