//! Where each iCloud message sits on the server.
//!
//! IMAP addresses a message by folder and number, and gives it a new number
//! whenever it moves. These two tables map the app's lasting ids onto that:
//! the account's folders, and which numbers in them are which message.

use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::{HashMap, HashSet};

use crate::gmail::label;

/// The folders with a job of their own, as opposed to ones the user made.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Inbox,
    Sent,
    Trash,
    Spam,
    Archive,
    /// Drafts, and anything else that isn't mail to show.
    Ignored,
}

impl Role {
    fn as_str(self) -> &'static str {
        match self {
            Role::Inbox => "inbox",
            Role::Sent => "sent",
            Role::Trash => "trash",
            Role::Spam => "spam",
            Role::Archive => "archive",
            Role::Ignored => "ignored",
        }
    }

    fn parse(s: &str) -> Option<Role> {
        Some(match s {
            "inbox" => Role::Inbox,
            "sent" => Role::Sent,
            "trash" => Role::Trash,
            "spam" => Role::Spam,
            "archive" => Role::Archive,
            "ignored" => Role::Ignored,
            _ => return None,
        })
    }

    /// The Gmail label that means "in this folder". Archived mail has none.
    pub fn label(self) -> &'static str {
        match self {
            Role::Inbox => label::INBOX,
            Role::Sent => label::SENT,
            Role::Trash => label::TRASH,
            Role::Spam => label::SPAM,
            Role::Archive | Role::Ignored => "",
        }
    }
}

#[derive(Debug, Clone)]
pub struct Folder {
    pub id: i64,
    /// Its name exactly as the server spells it.
    pub wire: String,
    /// Its name in the app.
    pub name: String,
    pub role: Option<Role>,
    /// The label that stands for it: the role's, or one made up here that
    /// stays with the folder when it is renamed.
    pub label: String,
    pub uid_validity: u32,
    /// The server's next number when the folder was last read through.
    pub uid_next: u32,
}

/// Made-up label ids start with this, which no Gmail label id does.
const LABEL_PREFIX: &str = "mbx";

pub fn is_folder_label(l: &str) -> bool {
    l.starts_with(LABEL_PREFIX)
}

pub fn ensure_tables(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS imap_folders (
             id           INTEGER PRIMARY KEY,
             account_id   INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
             wire         TEXT    NOT NULL,
             name         TEXT    NOT NULL,
             role         TEXT,
             label        TEXT    NOT NULL,
             uid_validity INTEGER NOT NULL DEFAULT 0,
             uid_next     INTEGER NOT NULL DEFAULT 0,
             UNIQUE (account_id, wire)
         );
         CREATE TABLE IF NOT EXISTS imap_locations (
             folder_id  INTEGER NOT NULL REFERENCES imap_folders(id) ON DELETE CASCADE,
             uid        INTEGER NOT NULL,
             account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
             message_id TEXT    NOT NULL,
             PRIMARY KEY (folder_id, uid)
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS idx_imap_locations_message
             ON imap_locations (account_id, message_id);",
    )
}

fn row(r: &rusqlite::Row) -> rusqlite::Result<Folder> {
    Ok(Folder {
        id: r.get(0)?,
        wire: r.get(1)?,
        name: r.get(2)?,
        role: r.get::<_, Option<String>>(3)?.as_deref().and_then(Role::parse),
        label: r.get(4)?,
        uid_validity: r.get(5)?,
        uid_next: r.get(6)?,
    })
}

pub fn folders(conn: &Connection, account: i64) -> Result<Vec<Folder>> {
    let mut stmt = conn.prepare(
        "SELECT id, wire, name, role, label, uid_validity, uid_next FROM imap_folders
         WHERE account_id = ?1 ORDER BY role = 'inbox' DESC, name COLLATE NOCASE",
    )?;
    let rows = stmt.query_map([account], row)?.collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

/// Brings the table in line with what the server lists.
pub fn set_folders(conn: &Connection, account: i64, listed: &[(String, String, Option<Role>)]) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    for old in folders(&tx, account)? {
        if !listed.iter().any(|(wire, _, _)| *wire == old.wire) {
            tx.execute("DELETE FROM imap_folders WHERE id = ?1", [old.id])?;
        }
    }
    for (wire, name, role) in listed {
        let label = match role {
            Some(r) => r.label().to_string(),
            None => format!("{LABEL_PREFIX}{:016x}", rand::random::<u64>()),
        };
        // The label is only for a new row, or one the server now uses for
        // something else: any other keeps its own.
        tx.execute(
            "INSERT INTO imap_folders (account_id, wire, name, role, label) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (account_id, wire) DO UPDATE SET
                 name = ?3, role = ?4, label = CASE WHEN role IS ?4 THEN label ELSE ?5 END",
            params![account, wire, name, role.map(Role::as_str), label],
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// A folder and those inside it now go by another name.
pub fn renamed(conn: &Connection, account: i64, from: &str, to: &str, delimiter: &str) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    for f in folders(&tx, account)? {
        let Some(rest) = f.wire.strip_prefix(from) else { continue };
        if !rest.is_empty() && !rest.starts_with(delimiter) {
            continue;
        }
        let wire = format!("{to}{rest}");
        let name = super::names::from_wire(&wire, delimiter);
        tx.execute("UPDATE imap_folders SET wire = ?2, name = ?3 WHERE id = ?1", params![f.id, wire, name])?;
    }
    tx.commit()?;
    Ok(())
}

/// The server renumbered the folder: what was known about it is void.
pub fn renumbered(conn: &Connection, folder: i64, uid_validity: u32) -> Result<()> {
    conn.execute("DELETE FROM imap_locations WHERE folder_id = ?1", [folder])?;
    conn.execute(
        "UPDATE imap_folders SET uid_validity = ?2, uid_next = 0 WHERE id = ?1",
        params![folder, uid_validity],
    )?;
    Ok(())
}

pub fn set_uid_next(conn: &Connection, folder: i64, uid_validity: u32, uid_next: u32) -> Result<()> {
    // Only if it hasn't been renumbered since.
    conn.execute(
        "UPDATE imap_folders SET uid_next = ?3 WHERE id = ?1 AND uid_validity = ?2",
        params![folder, uid_validity, uid_next],
    )?;
    Ok(())
}

pub fn uids(conn: &Connection, folder: i64) -> Result<HashMap<u32, String>> {
    let mut stmt = conn.prepare("SELECT uid, message_id FROM imap_locations WHERE folder_id = ?1")?;
    let rows = stmt
        .query_map([folder], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

pub fn add(conn: &Connection, account: i64, folder: i64, found: &[(u32, String)]) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    for (uid, id) in found {
        tx.execute(
            "INSERT OR REPLACE INTO imap_locations (folder_id, uid, account_id, message_id) VALUES (?1, ?2, ?3, ?4)",
            params![folder, uid, account, id],
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub fn remove(conn: &Connection, folder: i64, gone: &[u32]) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    for uid in gone {
        tx.execute("DELETE FROM imap_locations WHERE folder_id = ?1 AND uid = ?2", params![folder, uid])?;
    }
    tx.commit()?;
    Ok(())
}

/// Everywhere one message is, as (folder id, uid).
pub fn locations(conn: &Connection, account: i64, id: &str) -> Result<Vec<(i64, u32)>> {
    let mut stmt =
        conn.prepare_cached("SELECT folder_id, uid FROM imap_locations WHERE account_id = ?1 AND message_id = ?2")?;
    let rows = stmt
        .query_map(params![account, id], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

/// The cached labels of one message, or `None` if it isn't in the local copy.
pub fn labels(conn: &Connection, account: i64, id: &str) -> Result<Option<Vec<String>>> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT label_ids FROM messages WHERE account_id = ?1 AND gmail_message_id = ?2",
            params![account, id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(raw.map(|r| serde_json::from_str(&r).unwrap_or_default()))
}

pub fn set_labels(conn: &Connection, account: i64, id: &str, labels: &[String]) -> Result<()> {
    let has = |l: &str| labels.iter().any(|x| x == l) as i64;
    conn.execute(
        "UPDATE messages SET label_ids = ?3, is_unread = ?4, is_starred = ?5, updated_at = ?6
         WHERE account_id = ?1 AND gmail_message_id = ?2",
        params![
            account,
            id,
            serde_json::to_string(labels)?,
            has(label::UNREAD),
            has(label::STARRED),
            crate::db::now_ms()
        ],
    )?;
    Ok(())
}

/// Mail the user already keeps in a folder of their own is filed: it shows
/// under that folder, and Claude doesn't look for another home for it.
pub fn adopt_filed(conn: &Connection, account: i64) -> Result<()> {
    conn.execute(
        "UPDATE messages SET
             folder_id = COALESCE((SELECT f.id FROM imap_locations l
                 JOIN imap_folders i ON i.id = l.folder_id AND i.role IS NULL
                 JOIN folders f ON f.account_id = ?1 AND f.gmail_label_id = i.label AND f.hidden = 0
                 WHERE l.account_id = ?1 AND l.message_id = messages.gmail_message_id LIMIT 1), folder_id),
             filed_at = ?2
         WHERE account_id = ?1 AND filed_at IS NULL AND folder_id IS NULL
           AND label_ids NOT LIKE '%\"INBOX\"%'
           AND gmail_message_id IN (SELECT l.message_id FROM imap_locations l
                 JOIN imap_folders i ON i.id = l.folder_id AND i.role IS NULL
                 WHERE l.account_id = ?1)",
        params![account, crate::db::now_ms()],
    )?;
    Ok(())
}

/// Carries over moves made somewhere else, on the phone say, by comparing
/// where each message is now with where the local copy last had it. Returns the
/// messages that are in no folder at all.
pub fn reconcile(conn: &Connection, account: i64) -> Result<HashSet<String>> {
    let by_folder: HashMap<i64, Folder> = folders(conn, account)?.into_iter().map(|f| (f.id, f)).collect();
    let mut at: HashMap<String, Vec<i64>> = HashMap::new();
    {
        let mut stmt = conn.prepare("SELECT message_id, folder_id FROM imap_locations WHERE account_id = ?1")?;
        let mut rows = stmt.query([account])?;
        while let Some(r) = rows.next()? {
            at.entry(r.get(0)?).or_default().push(r.get(1)?);
        }
    }
    let cached: Vec<(String, String)> = conn
        .prepare("SELECT gmail_message_id, label_ids FROM messages WHERE account_id = ?1")?
        .query_map([account], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;

    const PLACES: [&str; 4] = [label::INBOX, label::SENT, label::TRASH, label::SPAM];
    let mut nowhere = HashSet::new();
    let tx = conn.unchecked_transaction()?;
    for (id, raw) in cached {
        let Some(places) = at.get(&id) else {
            nowhere.insert(id);
            continue;
        };
        let was: Vec<String> = serde_json::from_str(&raw).unwrap_or_default();
        let now: HashSet<&str> = places
            .iter()
            .filter_map(|f| by_folder.get(f))
            .map(|f| f.label.as_str())
            .filter(|l| !l.is_empty())
            .collect();
        let same = PLACES.iter().all(|p| now.contains(p) == was.iter().any(|l| l == p))
            && now.iter().all(|l| was.iter().any(|w| w == l));
        if same {
            continue;
        }
        let in_inbox = now.contains(label::INBOX);
        // Folders the app has it down for, but hasn't moved it into, only
        // mean something while it waits in the inbox.
        let mut labels: Vec<String> = was
            .into_iter()
            .filter(|l| !PLACES.contains(&l.as_str()) && (in_inbox || !is_folder_label(l)))
            .collect();
        labels.retain(|l| !now.contains(l.as_str()));
        labels.extend(now.iter().map(|l| l.to_string()));
        set_labels(&tx, account, &id, &labels)?;

        let folder = if in_inbox { None } else { now.iter().find(|l| is_folder_label(l)) };
        tx.execute(
            "UPDATE messages SET folder_id = (SELECT id FROM folders
                 WHERE account_id = ?1 AND gmail_label_id = ?3 AND hidden = 0)
             WHERE account_id = ?1 AND gmail_message_id = ?2",
            params![account, id, folder],
        )?;
        // Taken out of Junk, or let past the gate, by hand.
        if folder.is_none() && !now.contains(label::TRASH) && !now.contains(label::SPAM) {
            tx.execute(
                "UPDATE messages SET ai_category = 'important'
                 WHERE account_id = ?1 AND gmail_message_id = ?2 AND ai_category = 'promotion'",
                params![account, id],
            )?;
        }
        if in_inbox {
            tx.execute(
                "UPDATE messages SET placement = 'inbox' WHERE account_id = ?1 AND gmail_message_id = ?2",
                params![account, id],
            )?;
        }
    }
    tx.commit()?;
    Ok(nowhere)
}
