//! Mailbox synchronisation.
//!
//! Two paths, per §7: a full import on first connect, then incremental catch-up
//! driven by Gmail's history feed. Gmail stays authoritative; this only mirrors
//! the metadata the gatekeeper reasons about.

use anyhow::{Context, Result};
use futures::stream::{self, StreamExt};
use std::sync::{Arc, Mutex};

use crate::db::{Db, MessageRecord};
use crate::gmail::{label, GmailClient, Message};
use crate::model::{GatekeeperMode, Placement, Reason, SenderStatus};
use crate::trust;

/// How many metadata fetches to have in flight. The client's own semaphore is
/// the real limit; this just keeps the queue fed.
const FETCH_CONCURRENCY: usize = 10;

const PAGE_SIZE: u32 = 500;

/// Progress for the UI during a long first sync.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(tag = "stage", rename_all = "lowercase")]
pub enum Progress {
    Listing { found: usize },
    Fetching { done: usize, total: usize },
    Classifying { done: usize, total: usize },
    Applying { count: usize },
    Done,
}

#[derive(Debug, Default, Clone, serde::Serialize)]
pub struct SyncReport {
    pub messages_seen: usize,
    pub sent_scanned: usize,
    /// Messages that established sender history without being gated.
    pub history_scanned: usize,
    pub inbox_classified: usize,
    pub gated: usize,
    pub blocked: usize,
    pub trusted_senders: usize,
    /// Set when nothing was written to Gmail.
    pub dry_run: bool,
}

pub struct SyncEngine {
    gmail: Arc<GmailClient>,
    db: Arc<Mutex<Db>>,
    account_id: i64,
    /// When set, nothing is written to Gmail. The local classification still
    /// runs, so a sync can be inspected before it touches a real mailbox.
    dry_run: bool,
    max_messages: Option<usize>,
    gatekeeper_label_id: Mutex<Option<String>>,
}

impl SyncEngine {
    pub fn new(gmail: Arc<GmailClient>, db: Arc<Mutex<Db>>, account_id: i64) -> SyncEngine {
        SyncEngine {
            gmail,
            db,
            account_id,
            dry_run: false,
            max_messages: None,
            gatekeeper_label_id: Mutex::new(None),
        }
    }

    pub fn dry_run(mut self, dry_run: bool) -> Self {
        self.dry_run = dry_run;
        self
    }

    /// Caps how many messages a sync will read, newest first.
    ///
    /// Only for trying the engine against a large mailbox without waiting for a
    /// complete import: at Gmail's ~50 metadata fetches/second, 100k messages is
    /// half an hour. A capped run under-reports sender history, so the queue it
    /// produces is a preview rather than the real result.
    pub fn max_messages(mut self, max: Option<usize>) -> Self {
        self.max_messages = max;
        self
    }

    fn mode(&self) -> GatekeeperMode {
        self.db
            .lock()
            .unwrap()
            .gatekeeper_mode(self.account_id)
            .unwrap_or(GatekeeperMode::Balanced)
    }

    /// Full import (§7). Safe to re-run: it re-derives inferred trust and
    /// leaves the user's explicit decisions alone.
    pub async fn initial_sync(&self, progress: impl Fn(Progress)) -> Result<SyncReport> {
        let mut report = SyncReport {
            dry_run: self.dry_run,
            ..Default::default()
        };

        // Take the history cursor *before* reading messages. Anything arriving
        // during the sync then shows up in the first incremental pass rather
        // than falling into the gap between the two.
        let profile = self.gmail.profile().await?;
        let start_history_id = profile.history_id.clone();

        let refs = self.list_all_messages(&progress).await?;
        report.messages_seen = refs.len();

        let ids: Vec<String> = refs.into_iter().map(|r| r.id).collect();
        let total = ids.len();
        let messages = self
            .fetch_metadata(&ids, |done| progress(Progress::Fetching { done, total }))
            .await;

        // Partition once, in memory. Fetching every message's metadata a second
        // time to answer "was this in the inbox?" would double the API cost for
        // no gain.
        let mut sent = Vec::new();
        let mut inbox = Vec::new();
        let mut history = Vec::new();
        for m in messages {
            if m.has_label(label::SENT) || m.has_label(label::DRAFT) {
                sent.push(m);
            } else if m.has_label(label::INBOX) {
                inbox.push(m);
            } else {
                history.push(m);
            }
        }

        // 1. Sent mail first: writing to someone is the strongest trust signal
        //    (§4 rule 1) and must be in place before anything is classified.
        report.sent_scanned = sent.len();
        self.scan_sent(&sent)?;

        // 2. Everything already filed away — archived, read, labelled — makes
        //    its senders known. Without this the queue would open containing
        //    the user's entire correspondence history rather than the strangers
        //    currently at the door (§24).
        report.history_scanned = history.len();
        self.record_history(&history)?;

        // 3. Only what is sitting in the inbox right now gets gated. Oldest
        //    first, so a sender's earliest message is the one that knocks and
        //    later ones follow the decision it produced.
        inbox.sort_by_key(|m| m.received_at());
        let total_inbox = inbox.len();
        let (gated_ids, counts) = self.classify(&inbox, |done| {
            progress(Progress::Classifying {
                done,
                total: total_inbox,
            })
        })?;
        report.inbox_classified = total_inbox;
        report.gated = counts.0;
        report.blocked = counts.1;

        // 4. Push the gate into Gmail, so the inbox is calm on every device.
        if !gated_ids.is_empty() {
            progress(Progress::Applying {
                count: gated_ids.len(),
            });
            self.apply_gate(&gated_ids).await?;
        }

        {
            let db = self.db.lock().unwrap();
            db.set_history_id(self.account_id, &start_history_id)?;
            db.conn().execute(
                "UPDATE accounts SET initial_sync_done = 1 WHERE id = ?1",
                rusqlite::params![self.account_id],
            )?;
            report.trusted_senders = db.conn().query_row(
                "SELECT COUNT(*) FROM sent_recipients WHERE account_id = ?1",
                rusqlite::params![self.account_id],
                |r| r.get(0),
            )?;
        }

        progress(Progress::Done);
        Ok(report)
    }

    /// Catch-up via Gmail's history feed (§7).
    ///
    /// Returns `Ok(None)` when the stored cursor is too old for Gmail to serve,
    /// which means the caller should run a full sync instead. Gmail keeps
    /// roughly a week of history, so this is normal after a long gap rather
    /// than an error.
    pub async fn incremental_sync(&self) -> Result<Option<SyncReport>> {
        let start = match self.db.lock().unwrap().history_id(self.account_id)? {
            Some(id) => id,
            None => return Ok(None),
        };

        let mut new_ids = Vec::new();
        let mut page_token = None;
        let mut latest_history_id = start.clone();

        loop {
            let page = match self.gmail.list_history(&start, page_token.as_deref()).await {
                Ok(page) => page,
                Err(e) if is_history_expired(&e) => return Ok(None),
                Err(e) => return Err(e),
            };

            for record in &page.history {
                for added in &record.messages_added {
                    new_ids.push(added.message.id.clone());
                }
                for deleted in &record.messages_deleted {
                    self.db.lock().unwrap().conn().execute(
                        "DELETE FROM messages WHERE account_id = ?1 AND gmail_message_id = ?2",
                        rusqlite::params![self.account_id, deleted.message.id],
                    )?;
                }
            }
            if let Some(id) = page.history_id.clone() {
                latest_history_id = id;
            }
            match page.next_page_token {
                Some(t) => page_token = Some(t),
                None => break,
            }
        }

        // Gmail reports the same message once per change, so a message that
        // arrived and was then labelled appears twice.
        new_ids.sort();
        new_ids.dedup();
        new_ids.retain(|id| {
            !self
                .db
                .lock()
                .unwrap()
                .has_message(self.account_id, id)
                .unwrap_or(false)
        });

        let mut report = SyncReport {
            dry_run: self.dry_run,
            messages_seen: new_ids.len(),
            ..Default::default()
        };

        if !new_ids.is_empty() {
            let messages = self.fetch_metadata(&new_ids, |_| {}).await;

            let mut sent = Vec::new();
            let mut arrivals = Vec::new();
            for m in messages {
                if m.has_label(label::SENT) || m.has_label(label::DRAFT) {
                    sent.push(m);
                } else {
                    arrivals.push(m);
                }
            }

            // A reply the user sent trusts its recipients immediately (§11).
            report.sent_scanned = sent.len();
            self.scan_sent(&sent)?;

            arrivals.sort_by_key(|m| m.received_at());
            report.inbox_classified = arrivals.len();
            let (gated_ids, counts) = self.classify(&arrivals, |_| {})?;
            report.gated = counts.0;
            report.blocked = counts.1;

            if !gated_ids.is_empty() {
                self.apply_gate(&gated_ids).await?;
            }
        }

        self.db
            .lock()
            .unwrap()
            .set_history_id(self.account_id, &latest_history_id)?;

        Ok(Some(report))
    }

    // ---- steps ----

    async fn list_all_messages(
        &self,
        progress: &impl Fn(Progress),
    ) -> Result<Vec<crate::gmail::MessageRef>> {
        let mut all = Vec::new();
        let mut page_token: Option<String> = None;
        loop {
            let page = self
                .gmail
                .list_messages(None, &[], page_token.as_deref(), PAGE_SIZE)
                .await
                .context("listing the mailbox")?;
            all.extend(page.messages);
            progress(Progress::Listing { found: all.len() });
            if let Some(max) = self.max_messages {
                if all.len() >= max {
                    all.truncate(max);
                    break;
                }
            }
            match page.next_page_token {
                Some(t) => page_token = Some(t),
                None => break,
            }
        }
        Ok(all)
    }

    /// Fetches metadata concurrently, skipping messages that fail.
    ///
    /// One unreadable message must not abort a 40-minute mailbox import, so
    /// failures are dropped rather than propagated.
    async fn fetch_metadata(&self, ids: &[String], progress: impl Fn(usize)) -> Vec<Message> {
        let done = std::sync::atomic::AtomicUsize::new(0);
        stream::iter(ids.iter().cloned())
            .map(|id| {
                let done = &done;
                let progress = &progress;
                async move {
                    let result = self.gmail.get_message_metadata(&id).await;
                    let n = done.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
                    if n % 25 == 0 {
                        progress(n);
                    }
                    match result {
                        Ok(m) => Some(m),
                        Err(e) => {
                            tracing::warn!("skipping message {id}: {e}");
                            None
                        }
                    }
                }
            })
            .buffer_unordered(FETCH_CONCURRENCY)
            .filter_map(|m| async move { m })
            .collect()
            .await
    }

    /// Records everyone the user has written to (§4 rule 1).
    fn scan_sent(&self, sent: &[Message]) -> Result<()> {
        let db = self.db.lock().unwrap();
        for m in sent {
            let at = m.received_at();
            for recipient in m.recipients() {
                db.record_sent_to(self.account_id, &recipient, at)?;
                // Seed the sender row too, so a reply from them carries their
                // display name straight away.
                db.touch_sender(self.account_id, &recipient, at)?;
            }
            db.touch_thread(self.account_id, &m.thread_id, m.subject(), at)?;
            // The user is part of this conversation, so it is already accepted.
            db.accept_thread(self.account_id, &m.thread_id)?;
        }
        Ok(())
    }

    /// Files already-handled mail so its senders count as known (§4 rule 2).
    fn record_history(&self, history: &[Message]) -> Result<()> {
        let db = self.db.lock().unwrap();
        for m in history {
            let Some(from) = m.from_address() else {
                continue;
            };
            let at = m.received_at();
            let sender_id = db.touch_sender(self.account_id, &from, at)?;
            // Spam the user never dealt with shouldn't confer familiarity.
            let placement = if m.has_label(label::SPAM) {
                Placement::Blocked
            } else {
                Placement::Inbox
            };
            db.upsert_message(
                self.account_id,
                &record_from(m, Some(sender_id), placement, Some(Reason::SeenBefore)),
            )?;
            db.touch_thread(self.account_id, &m.thread_id, m.subject(), at)?;
        }
        Ok(())
    }

    /// Runs the gatekeeper over messages, returning the ids to gate in Gmail
    /// and a `(gated, blocked)` tally.
    fn classify(
        &self,
        messages: &[Message],
        progress: impl Fn(usize),
    ) -> Result<(Vec<String>, (usize, usize))> {
        let mode = self.mode();
        let db = self.db.lock().unwrap();
        let mut gated = Vec::new();
        let mut blocked = 0usize;

        for (i, m) in messages.iter().enumerate() {
            let Some(from) = m.from_address() else {
                // No usable From header. Leave it in the inbox: silently hiding
                // mail we can't reason about is the worse failure.
                continue;
            };
            let at = m.received_at();
            let list_id = m.list_id();
            let facts = db.facts_for(
                self.account_id,
                &from,
                list_id.as_deref(),
                &m.thread_id,
                at,
            )?;
            let decision = trust::decide(&facts, mode);

            let sender_id = db.touch_sender(self.account_id, &from, at)?;
            db.upsert_message(
                self.account_id,
                &record_from(
                    m,
                    Some(sender_id),
                    decision.placement,
                    Some(decision.reason.clone()),
                ),
            )?;
            db.touch_thread(self.account_id, &m.thread_id, m.subject(), at)?;

            match decision.placement {
                Placement::Gatekeeper => gated.push(m.id.clone()),
                Placement::Blocked => {
                    blocked += 1;
                    gated.push(m.id.clone());
                }
                Placement::Inbox => {
                    // Keep the rest of the conversation with it (§11).
                    db.accept_thread(self.account_id, &m.thread_id)?;
                }
            }

            if i % 25 == 0 {
                progress(i);
            }
        }
        let queued = gated.len() - blocked;
        Ok((gated, (queued, blocked)))
    }

    /// Applies the Gatekeeper label and pulls the message out of the inbox.
    ///
    /// Nothing is deleted here. Blocked mail is filed alongside gated mail
    /// rather than destroyed — §5 is explicit that the first version never
    /// permanently deletes without the user asking.
    async fn apply_gate(&self, ids: &[String]) -> Result<()> {
        if self.dry_run {
            tracing::info!("dry run: would gate {} messages", ids.len());
            return Ok(());
        }
        let label_id = self.gatekeeper_label().await?;
        self.gmail
            .batch_modify(ids, &[&label_id], &[label::INBOX])
            .await
            .context("applying the Gatekeeper label in Gmail")
    }

    async fn gatekeeper_label(&self) -> Result<String> {
        if let Some(id) = self.gatekeeper_label_id.lock().unwrap().clone() {
            return Ok(id);
        }
        let id = self.gmail.ensure_gatekeeper_label().await?;
        *self.gatekeeper_label_id.lock().unwrap() = Some(id.clone());
        Ok(id)
    }
}

/// Marks a sender trusted and returns their message ids so the caller can put
/// them back in the inbox.
pub fn allow_sender(db: &Db, account_id: i64, address: &crate::model::Address) -> Result<Vec<String>> {
    db.set_sender_status(account_id, address, SenderStatus::Trusted)?;
    let mut stmt = db.conn().prepare(
        "SELECT m.gmail_message_id FROM messages m
         JOIN senders s ON s.id = m.sender_id
         WHERE m.account_id = ?1 AND s.canonical = ?2 AND m.placement = 'gatekeeper'",
    )?;
    let ids = stmt
        .query_map(rusqlite::params![account_id, address.canonical], |r| {
            r.get::<_, String>(0)
        })?
        .collect::<Result<Vec<_>, _>>()?;
    for id in &ids {
        db.set_message_placement(account_id, id, Placement::Inbox)?;
    }
    Ok(ids)
}

fn record_from(
    m: &Message,
    sender_id: Option<i64>,
    placement: Placement,
    reason: Option<Reason>,
) -> MessageRecord {
    MessageRecord {
        gmail_message_id: m.id.clone(),
        gmail_thread_id: m.thread_id.clone(),
        sender_id,
        subject: m.subject().map(str::to_string),
        snippet: Some(m.snippet.clone()),
        received_at: m.received_at(),
        label_ids: m.label_ids.clone(),
        list_id: m.list_id(),
        is_unread: m.is_unread(),
        is_starred: m.is_starred(),
        placement,
        reason,
    }
}

/// Gmail answers 404 when `startHistoryId` predates the window it keeps.
fn is_history_expired(e: &anyhow::Error) -> bool {
    let text = e.to_string();
    text.contains("404") || text.contains("Requested entity was not found")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_expired_history_cursor_is_recognised() {
        assert!(is_history_expired(&anyhow::anyhow!(
            "Gmail returned 404 Not Found: Requested entity was not found."
        )));
        assert!(!is_history_expired(&anyhow::anyhow!(
            "Gmail returned 500: backend error"
        )));
    }
}
