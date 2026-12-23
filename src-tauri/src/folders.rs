//! What a folder's right-click menu does.
//!
//! Every command takes the folder's own row id and works in the account that
//! folder belongs to, whichever account is on screen.

use std::sync::Arc;

use anyhow::{anyhow, bail, Result};

use crate::commands::{AppState, Session};
use crate::gmail::{label, CODES_LABEL, JUNK_PREFIX};

type CmdResult<T> = std::result::Result<T, String>;

/// Folders pgeon makes and fills by name. Renamed or removed, they would only
/// be made again at the next sync.
pub fn is_built_in(name: &str) -> bool {
    let under = |root: &str| name == root || name.strip_prefix(root).is_some_and(|r| r.starts_with('/'));
    name == CODES_LABEL
        || name == "Junk"
        || under(crate::filing::TRANSACTIONS)
        || name.strip_prefix(JUNK_PREFIX).is_some_and(|s| crate::triage::SECTIONS.contains(&s))
}

struct Target {
    session: Arc<Session>,
    name: String,
}

async fn target(state: &AppState, folder_id: i64) -> Result<Target> {
    let found = { state.db.lock().unwrap().folder_home(folder_id)? };
    let (account_id, name) = found.ok_or_else(|| anyhow!("That folder no longer exists."))?;
    Ok(Target { session: state.session_in(account_id).await?, name })
}

fn own(name: &str) -> Result<()> {
    if is_built_in(name) {
        bail!("pgeon keeps {name} itself, so it can't be renamed or removed.");
    }
    Ok(())
}

/// One part of a folder's name, as typed. A slash would move it elsewhere.
fn leaf(raw: &str) -> Result<String> {
    let name = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        bail!("The folder needs a name.");
    }
    if name.contains('/') {
        bail!("A folder's name can't have a slash in it.");
    }
    Ok(name)
}

fn beside(path: &str, leaf: &str) -> String {
    match path.rsplit_once('/') {
        Some((parent, _)) => format!("{parent}/{leaf}"),
        None => leaf.to_string(),
    }
}

/// Renames a folder where it stands; its subfolders go with it.
#[tauri::command]
pub async fn folder_rename(state: tauri::State<'_, AppState>, folder_id: i64, name: String) -> CmdResult<()> {
    let run = async {
        let t = target(&state, folder_id).await?;
        own(&t.name)?;
        let to = beside(&t.name, &leaf(&name)?);
        if to == t.name {
            return Ok(());
        }
        if is_built_in(&to) {
            bail!("pgeon uses the name {to} itself. Pick another name.");
        }
        let taken = { state.db.lock().unwrap().folder_by_name(t.session.account_id, &to)? };
        if taken.is_some() && !to.eq_ignore_ascii_case(&t.name) {
            bail!("{to} already exists. To join the two, ask Claude to merge them.");
        }
        crate::chat::rename_in(&state, &t.session, &t.name, &to).await.map_err(|e| anyhow!(e))?;
        Ok(())
    };
    run.await.map_err(|e: anyhow::Error| format!("{e:#}"))
}

/// Makes a folder inside this one.
#[tauri::command]
pub async fn folder_add(state: tauri::State<'_, AppState>, folder_id: i64, name: String) -> CmdResult<()> {
    let run = async {
        let t = target(&state, folder_id).await?;
        let path = format!("{}/{}", t.name, leaf(&name)?);
        let taken = { state.db.lock().unwrap().folder_by_name(t.session.account_id, &path)? };
        if taken.is_some() {
            bail!("{} already has a folder called {}.", t.name, leaf(&name)?);
        }
        crate::sync::ensure_folder(&t.session.mail, &state.db, t.session.account_id, &path).await?;
        Ok(())
    };
    run.await.map_err(|e: anyhow::Error| format!("{e:#}"))
}

/// Says what Claude files here, which makes it a smart folder if it wasn't.
#[tauri::command]
pub async fn folder_describe(state: tauri::State<'_, AppState>, folder_id: i64, description: String) -> CmdResult<()> {
    let run = || {
        let description = description.trim();
        if description.is_empty() {
            bail!("Say what belongs in this folder.");
        }
        let db = state.db.lock().unwrap();
        let (account_id, _) = db.folder_home(folder_id)?.ok_or_else(|| anyhow!("That folder no longer exists."))?;
        db.set_smart_rule(account_id, folder_id, description)?;
        Ok(())
    };
    run().map_err(|e: anyhow::Error| format!("{e:#}"))
}

/// Marks everything in a folder read, its subfolders' mail included. Returns
/// how many emails that was.
#[tauri::command]
pub async fn folder_mark_read(state: tauri::State<'_, AppState>, folder_id: i64) -> CmdResult<usize> {
    let run = async {
        let t = target(&state, folder_id).await?;
        let account_id = t.session.account_id;
        let ids = { state.db.lock().unwrap().unread_in_folder(account_id, folder_id)? };
        for chunk in ids.chunks(500) {
            t.session.mail.batch_modify(chunk, &[], &[label::UNREAD]).await?;
            let db = state.db.lock().unwrap();
            for id in chunk {
                db.apply_labels(account_id, id, &[], &[label::UNREAD])?;
            }
        }
        Ok(ids.len())
    };
    run.await.map_err(|e: anyhow::Error| format!("{e:#}"))
}

/// Takes a folder and its subfolders off the sidebar and stops filling them.
/// The mailbox keeps the folder and every email in it.
#[tauri::command]
pub async fn folder_remove(state: tauri::State<'_, AppState>, folder_id: i64) -> CmdResult<()> {
    let run = || {
        let db = state.db.lock().unwrap();
        let (account_id, name) = db.folder_home(folder_id)?.ok_or_else(|| anyhow!("That folder no longer exists."))?;
        own(&name)?;
        db.remove_folder_tree(account_id, &name)
    };
    run().map_err(|e: anyhow::Error| format!("{e:#}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folders_pgeon_fills_by_name_are_left_alone() {
        for name in ["Codes", "Junk", "Transactions", "Transactions/UPI", "Junk/Promotions"] {
            assert!(is_built_in(name), "{name}");
        }
        for name in ["Receipts", "Transactions 2024", "Receipts/Codes", "Junk/Cold sales"] {
            assert!(!is_built_in(name), "{name}");
        }
    }

    #[test]
    fn a_new_name_keeps_its_place() {
        assert_eq!(beside("Receipts/Uber", "Cabs"), "Receipts/Cabs");
        assert_eq!(beside("Receipts", "Bills"), "Bills");
        assert_eq!(leaf("  Two   words ").unwrap(), "Two words");
        assert!(leaf("  ").is_err());
        assert!(leaf("a/b").is_err());
    }
}
