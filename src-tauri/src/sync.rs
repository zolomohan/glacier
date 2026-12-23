//! Mailbox synchronisation.
//!
//! Two paths, per §7: a full import on first connect, then incremental catch-up
//! driven by Gmail's history feed. Gmail stays authoritative; this only mirrors
//! the metadata the gatekeeper reasons about.

use anyhow::{Context, Result};
use futures::stream::{self, StreamExt};
use std::sync::{Arc, Mutex};

use crate::ai::{self, Credential};
use crate::db::{Db, MessageRecord};
use crate::gmail::{label, GmailClient, Message, CODES_LABEL, JUNK_CODES_LABEL, OLD_PROMOTIONS_LABEL, PROMOTIONS_LABEL};
use crate::icloud::IcloudClient;
use crate::mail::MailClient;
use crate::model::{GatekeeperMode, Placement, Reason, SenderStatus};
use crate::triage::{self, Category, Example, RuleHint, TriageInput};
use crate::trust;
use crate::usage::{Feature, Meter};

/// How far back triage reaches. Older inbox mail stays untriaged, which the
/// Important view shows, until the user asks for a longer backfill.
pub const TRIAGE_WINDOW_DAYS: i64 = 30;
/// The most messages one sync will send to Claude.
/// How long a code stays in Codes before it goes to Junk.
const CODES_KEEP_DAYS: i64 = 3;
/// Emails given a folder per sync, so a big mailbox is filed over a few.
const FILING_LIMIT: i64 = 400;
/// Older subjects put simply per sync.
const SUBJECTS_LIMIT: i64 = 400;
const TRIAGE_LIMIT: i64 = 1000;

/// How many metadata fetches to have in flight. The client's own semaphore is
/// the real limit; this just keeps the queue fed.
const FETCH_CONCURRENCY: usize = 10;

const PAGE_SIZE: u32 = 500;

/// Stands where Gmail's history id would, to say the first import is done.
const ICLOUD_CURSOR: &str = "icloud";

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
    /// Let through, but filed into a folder by a sender rule rather than
    /// delivered to the inbox.
    pub filed: usize,
    /// Blocked and sent straight to Trash by a block-and-delete rule.
    pub binned: usize,
    /// The user's own Gmail labels, adopted as folders.
    pub folders: usize,
    pub trusted_senders: usize,
    /// Set when nothing was written to Gmail.
    pub dry_run: bool,
    /// Messages Claude sorted this sync.
    pub triaged: usize,
    /// Promotions archived out of the inbox this sync.
    pub promotions: usize,
    /// Why triage didn't run or didn't finish. The sync itself still counts.
    pub triage_error: Option<String>,
}

/// What one triage pass did.
#[derive(Debug, Default, Clone, serde::Serialize)]
pub struct TriageReport {
    pub triaged: usize,
    pub promotions: usize,
    /// Filed into smart folders, Junk sections included.
    pub filed: usize,
}

/// What one classification pass decided, and what Gmail still has to be told.
struct Classification {
    /// Messages to pull out of the inbox and label as held.
    gated: Vec<String>,
    /// Messages a sender rule files into a folder instead of the inbox.
    routed: Vec<RoutedBatch>,
    /// Messages a block-and-delete rule sends straight to Trash.
    binned: Vec<String>,
    queued: usize,
    blocked: usize,
    filed: usize,
}

/// Messages heading for the same folder under the same read rule, so they can
/// be relabelled in one call.
struct RoutedBatch {
    gmail_label_id: String,
    mark_read: bool,
    ids: Vec<String>,
}

pub struct SyncEngine {
    mail: Arc<MailClient>,
    db: Arc<Mutex<Db>>,
    account_id: i64,
    /// When set, nothing is written to Gmail. The local classification still
    /// runs, so a sync can be inspected before it touches a real mailbox.
    dry_run: bool,
    max_messages: Option<usize>,
    gatekeeper_label_id: Mutex<Option<String>>,
    /// Set when Claude is connected. Triage then runs after every sync, and
    /// strangers go to Claude instead of the Gatekeeper queue.
    claude: Option<Credential>,
}

impl SyncEngine {
    pub fn new(mail: Arc<MailClient>, db: Arc<Mutex<Db>>, account_id: i64) -> SyncEngine {
        SyncEngine {
            mail,
            db,
            account_id,
            dry_run: false,
            max_messages: None,
            gatekeeper_label_id: Mutex::new(None),
            claude: None,
        }
    }

    /// Hands the engine a Claude credential, which turns triage on.
    pub fn with_claude(mut self, claude: Option<Credential>) -> Self {
        self.claude = claude;
        self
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
    pub async fn initial_sync(&self, progress: impl Fn(Progress) + Sync) -> Result<SyncReport> {
        let mut report = SyncReport {
            dry_run: self.dry_run,
            ..Default::default()
        };

        // Folders first, so the mail classified below can already be counted
        // against the labels this mailbox arrived with.
        report.folders = self.import_labels().await?;

        let (messages, cursor, pull) = match &*self.mail {
            MailClient::Gmail(gmail) => {
                // Take the history cursor *before* reading messages. Anything
                // arriving during the sync then shows up in the first
                // incremental pass rather than falling into the gap between
                // the two.
                let cursor = gmail.profile().await?.history_id;
                let refs = self.list_all_messages(gmail, &progress).await?;
                let ids: Vec<String> = refs.into_iter().map(|r| r.id).collect();
                let total = ids.len();
                let messages = self
                    .fetch_metadata(gmail, &ids, |done| progress(Progress::Fetching { done, total }))
                    .await;
                report.messages_seen = total;
                (messages, cursor, None)
            }
            MailClient::Icloud(icloud) => {
                let mut pull = icloud.pull(|found| progress(Progress::Listing { found })).await?;
                let messages = std::mem::take(&mut pull.messages);
                report.messages_seen = messages.len();
                (messages, ICLOUD_CURSOR.to_string(), Some((icloud, pull)))
            }
        };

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
        let classified = self.classify(&inbox, |done| {
            progress(Progress::Classifying {
                done,
                total: total_inbox,
            })
        })?;
        report.inbox_classified = total_inbox;
        report.gated = classified.queued;
        report.blocked = classified.blocked;
        report.filed = classified.filed;

        // 4. Push the gate into Gmail, so the inbox is calm on every device,
        //    and file what a folder rule claimed.
        if !classified.gated.is_empty() {
            progress(Progress::Applying {
                count: classified.gated.len(),
            });
            self.apply_gate(&classified.gated).await?;
        }
        if !classified.routed.is_empty() {
            progress(Progress::Applying {
                count: classified.filed,
            });
            self.apply_routes(&classified.routed).await?;
        }
        if !classified.binned.is_empty() {
            progress(Progress::Applying {
                count: classified.binned.len(),
            });
            report.binned = classified.binned.len();
            self.apply_bin(&classified.binned).await?;
        }
        if let Some((icloud, pull)) = &pull {
            icloud.commit(pull)?;
        }

        {
            let db = self.db.lock().unwrap();
            db.set_history_id(self.account_id, &cursor)?;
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

        self.triage_into(&mut report).await;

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

        // One extra request per sync, and it is how a label made on the phone
        // this morning turns up here this afternoon.
        let folders = self.import_labels().await?;
        let gmail = match &*self.mail {
            MailClient::Gmail(gmail) => gmail,
            MailClient::Icloud(icloud) => return self.icloud_catch_up(icloud, folders).await.map(Some),
        };

        let mut new_ids = Vec::new();
        let mut page_token = None;
        let mut latest_history_id = start.clone();

        loop {
            let page = match gmail.list_history(&start, page_token.as_deref()).await {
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
            folders,
            ..Default::default()
        };

        if !new_ids.is_empty() {
            let messages = self.fetch_metadata(gmail, &new_ids, |_| {}).await;

            let mut sent = Vec::new();
            let mut arrivals = Vec::new();
            for m in messages {
                if m.has_label(label::SENT) || m.has_label(label::DRAFT) {
                    sent.push(m);
                } else {
                    arrivals.push(m);
                }
            }

            self.receive(sent, arrivals, &mut report).await?;
        }

        self.db
            .lock()
            .unwrap()
            .set_history_id(self.account_id, &latest_history_id)?;

        self.triage_into(&mut report).await;

        Ok(Some(report))
    }

    /// The same for iCloud, which has no feed of changes: each folder is
    /// compared with what it held last time.
    async fn icloud_catch_up(&self, icloud: &IcloudClient, folders: usize) -> Result<SyncReport> {
        let mut pull = icloud.pull(|_| {}).await?;
        let (mut sent, mut arrivals, mut elsewhere) = (Vec::new(), Vec::new(), Vec::new());
        for m in std::mem::take(&mut pull.messages) {
            // Mail that only moved is here already.
            if self.db.lock().unwrap().has_message(self.account_id, &m.id)? {
                continue;
            }
            if m.has_label(label::SENT) {
                sent.push(m);
            } else if m.has_label(label::INBOX) {
                arrivals.push(m);
            } else {
                elsewhere.push(m);
            }
        }
        let mut report = SyncReport {
            dry_run: self.dry_run,
            messages_seen: sent.len() + arrivals.len() + elsewhere.len(),
            history_scanned: elsewhere.len(),
            folders,
            ..Default::default()
        };
        // Never in the inbox, so there is nothing to gate: iCloud's own rules
        // or its spam filter put it where it is.
        self.record_history(&elsewhere)?;
        self.receive(sent, arrivals, &mut report).await?;
        icloud.commit(&pull)?;
        self.triage_into(&mut report).await;
        Ok(report)
    }

    // ---- steps ----

    /// Takes in new mail: who the user wrote to, then what arrived, then what
    /// the gate and the folder rules want done about it on the server.
    async fn receive(&self, sent: Vec<Message>, mut arrivals: Vec<Message>, report: &mut SyncReport) -> Result<()> {
        // A reply the user sent trusts its recipients immediately (§11).
        report.sent_scanned = sent.len();
        self.scan_sent(&sent)?;

        arrivals.sort_by_key(|m| m.received_at());
        report.inbox_classified = arrivals.len();
        let classified = self.classify(&arrivals, |_| {})?;
        report.gated = classified.queued;
        report.blocked = classified.blocked;
        report.filed = classified.filed;

        if !classified.gated.is_empty() {
            self.apply_gate(&classified.gated).await?;
        }
        if !classified.routed.is_empty() {
            self.apply_routes(&classified.routed).await?;
        }
        if !classified.binned.is_empty() {
            report.binned = classified.binned.len();
            self.apply_bin(&classified.binned).await?;
        }
        Ok(())
    }

    async fn list_all_messages(
        &self,
        gmail: &GmailClient,
        progress: &impl Fn(Progress),
    ) -> Result<Vec<crate::gmail::MessageRef>> {
        let mut all = Vec::new();
        let mut page_token: Option<String> = None;
        loop {
            let page = gmail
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
    async fn fetch_metadata(&self, gmail: &GmailClient, ids: &[String], progress: impl Fn(usize)) -> Vec<Message> {
        let done = std::sync::atomic::AtomicUsize::new(0);
        stream::iter(ids.iter().cloned())
            .map(|id| {
                let done = &done;
                let progress = &progress;
                async move {
                    let result = gmail.get_message_metadata(&id).await;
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

    /// Runs the gatekeeper over messages, returning what Gmail still has to be
    /// told and a tally of where everything went.
    fn classify(
        &self,
        messages: &[Message],
        progress: impl Fn(usize),
    ) -> Result<Classification> {
        let mode = self.mode();
        let db = self.db.lock().unwrap();
        let mut gated = Vec::new();
        let mut blocked = 0usize;
        // Keyed by the folder's Gmail label and whether that rule marks mail
        // read, so each distinct treatment is one batchModify rather than one
        // per message.
        let mut routed: Vec<RoutedBatch> = Vec::new();
        let mut binned: Vec<String> = Vec::new();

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
            let mut decision = trust::decide(&facts, mode);
            // With Claude connected, a stranger isn't held at the gate: they
            // stay in the inbox and Claude decides whether they matter.
            // Explicit blocks still apply, since those came from the user.
            let to_claude = self.claude.is_some()
                && decision.placement == Placement::Gatekeeper
                && decision.reason == Reason::FirstContact;
            if to_claude {
                decision.placement = Placement::Inbox;
            }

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
                    // A block that says "and delete" bins it instead of holding
                    // it. Still counted as blocked, because that is what the
                    // gatekeeper decided; the binning is what the rule does
                    // about it.
                    if db.should_auto_delete(self.account_id, &from)? {
                        db.set_message_trashed(self.account_id, &m.id, true)?;
                        binned.push(m.id.clone());
                    } else {
                        gated.push(m.id.clone());
                    }
                }
                Placement::Inbox => {
                    // Keep the rest of the conversation with it (§11). Not for
                    // a stranger Claude has yet to judge: an accepted thread
                    // tells triage the user is part of the conversation.
                    if !to_claude {
                        db.accept_thread(self.account_id, &m.thread_id)?;
                    }

                    // The sender is through the gate; the rule now says where
                    // they land. Checked on every let-through rather than only
                    // on `Reason::SenderRule`, because "file their mail here"
                    // should hold whatever let this particular message in.
                    if let Some(route) = db.sender_route(self.account_id, &from.canonical)? {
                        db.set_message_folder(self.account_id, &m.id, Some(route.folder_id))?;
                        if route.mark_read {
                            db.mark_message_read(self.account_id, &m.id)?;
                        }
                        match routed.iter_mut().find(|b| {
                            b.gmail_label_id == route.gmail_label_id
                                && b.mark_read == route.mark_read
                        }) {
                            Some(batch) => batch.ids.push(m.id.clone()),
                            None => routed.push(RoutedBatch {
                                gmail_label_id: route.gmail_label_id,
                                mark_read: route.mark_read,
                                ids: vec![m.id.clone()],
                            }),
                        }
                    }
                }
            }

            if i % 25 == 0 {
                progress(i);
            }
        }
        // `blocked` counts every blocked message; only the ones still being held
        // are in `gated`, so the queued figure is what's left after the binning.
        let queued = gated.len().saturating_sub(blocked - binned.len());
        let filed = routed.iter().map(|b| b.ids.len()).sum();
        Ok(Classification {
            gated,
            routed,
            binned,
            queued,
            blocked,
            filed,
        })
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
        self.mail
            .batch_modify(ids, &[&label_id], &[label::INBOX])
            .await
            .context("applying the Gatekeeper label in Gmail")
    }

    /// Adopts the user's own Gmail labels as folders.
    ///
    /// Most mailboxes arrive with years of labels already on them, and those
    /// are folders in every sense this app means — the user made them to file
    /// mail out of the way. Creating a parallel set here would have been a
    /// second filing system next to the one they already keep.
    ///
    /// Additive only. A label deleted in Gmail leaves its folder behind rather
    /// than silently dropping the sender rules pointing at it; removing a
    /// folder is a decision, and there is a button for it.
    async fn import_labels(&self) -> Result<usize> {
        let labels = self
            .mail
            .labels()
            .await
            .context("reading the labels on this mailbox")?;
        let db = self.db.lock().unwrap();
        let mut found = 0;
        for label in labels.iter().filter(|l| l.is_user_folder()) {
            db.upsert_folder(self.account_id, &label.name, &label.id)?;
            found += 1;
        }
        Ok(found)
    }

    /// Moves mail from a block-and-delete sender to Trash in Gmail.
    ///
    /// Trash, never `batch_delete`: §5 says the first version doesn't destroy
    /// mail without the user asking each time, and an automatic rule is the
    /// opposite of asking. Gmail keeps it for 30 days, which is what makes
    /// "auto-delete" a setting rather than a gamble.
    async fn apply_bin(&self, ids: &[String]) -> Result<()> {
        if ids.is_empty() {
            return Ok(());
        }
        if self.dry_run {
            tracing::info!("dry run: would bin {} messages", ids.len());
            return Ok(());
        }
        let label_id = self.gatekeeper_label().await?;
        self.mail
            .batch_trash(ids, true, &[&label_id])
            .await
            .context("moving blocked mail to Trash in Gmail")
    }

    /// Files allowed-but-routed mail into its folder in Gmail.
    ///
    /// Done here rather than left to the local store so the filing holds on the
    /// phone and in the web client too — the whole point of a folder rule is
    /// that the mail is out of the inbox everywhere, not just in this window.
    async fn apply_routes(&self, batches: &[RoutedBatch]) -> Result<()> {
        for batch in batches {
            if self.dry_run {
                tracing::info!("dry run: would file {} messages", batch.ids.len());
                continue;
            }
            let mut remove = vec![label::INBOX];
            if batch.mark_read {
                remove.push(label::UNREAD);
            }
            self.mail
                .batch_modify(&batch.ids, &[&batch.gmail_label_id], &remove)
                .await
                .context("filing mail into its folder in Gmail")?;
        }
        Ok(())
    }

    /// Runs triage and records the outcome on the report, never failing the
    /// sync: mail Claude couldn't get to simply stays in the main view.
    async fn triage_into(&self, report: &mut SyncReport) {
        if self.claude.is_none() {
            return;
        }
        // Promotions sorted before they lived under Junk move there now.
        if !self.dry_run {
            match self.move_old_promotions().await {
                Ok(n) => report.promotions += n,
                Err(e) => tracing::warn!("moving promotions into Junk: {e:#}"),
            }
        }
        let since = crate::db::now_ms() - TRIAGE_WINDOW_DAYS * 24 * 60 * 60 * 1000;
        // Codes sorted before they had a section of their own are sorted again.
        if let Err(e) = self.db.lock().unwrap().retriage_security_once(self.account_id, since) {
            tracing::warn!("re-sorting codes: {e:#}");
        }
        match self.triage(since, TRIAGE_LIMIT).await {
            Ok(t) => {
                report.triaged = t.triaged;
                report.promotions += t.promotions;
                report.filed += t.filed;
            }
            Err(e) => {
                tracing::warn!("triage: {e:#}");
                report.triage_error = Some(format!("{e:#}"));
            }
        }
        // Junk never shows in a folder outside Junk.
        if !self.dry_run {
            if let Err(e) = unfile_junk(&self.mail, &self.db, self.account_id).await {
                tracing::warn!("taking junk out of folders: {e:#}");
            }
        }
        // Codes three days old go to Junk.
        if !self.dry_run {
            match self.expire_codes().await {
                Ok(n) => report.promotions += n,
                Err(e) => tracing::warn!("moving old codes to Junk: {e:#}"),
            }
        }
        // Then folders: kept mail, new and old, a batch each sync until the
        // whole mailbox has a place.
        match self.file_into_folders(FILING_LIMIT).await {
            Ok(n) => report.filed += n,
            Err(e) => tracing::warn!("filing into folders: {e:#}"),
        }
        // Last, subjects for the list that triage didn't already write.
        if let Err(e) = self.simplify_subjects(since, SUBJECTS_LIMIT).await {
            tracing::warn!("simplifying subjects: {e:#}");
        }
    }

    fn meter(&self, feature: Feature) -> Meter {
        Meter::new(self.db.clone(), feature)
    }

    /// Puts subjects simply for mail triage never wrote one for: mail sorted
    /// before the list showed them, and mail the user's own rules settled.
    async fn simplify_subjects(&self, since: i64, limit: i64) -> Result<()> {
        let Some(cred) = self.claude.clone() else {
            return Ok(());
        };
        let (inputs, model) = {
            let db = self.db.lock().unwrap();
            let model = db.ai_model()?.unwrap_or_else(|| ai::DEFAULT_MODEL.to_string());
            (db.without_simple_subject(self.account_id, since, limit)?, model)
        };
        let subjects = crate::subjects::simplify(&cred, &self.meter(Feature::Subjects), &model, inputs)
            .await
            .map_err(|e| anyhow::anyhow!(e))?;
        let db = self.db.lock().unwrap();
        for (id, subject) in &subjects {
            db.set_simple_subject(self.account_id, id, subject)?;
        }
        Ok(())
    }

    /// Moves codes and verification mail older than three days from Codes to
    /// Junk/Codes. Archived and relabelled, never deleted. Returns how many.
    pub async fn expire_codes(&self) -> Result<usize> {
        let codes = { self.db.lock().unwrap().folder_by_name(self.account_id, CODES_LABEL)? };
        let Some((codes_id, _, codes_label)) = codes else {
            return Ok(0);
        };
        let cutoff = crate::db::now_ms() - CODES_KEEP_DAYS * 24 * 60 * 60 * 1000;
        let ids = { self.db.lock().unwrap().stale_in_folder(self.account_id, codes_id, &codes_label, cutoff)? };
        if ids.is_empty() {
            return Ok(0);
        }
        let (junk_id, junk_label) = ensure_folder(&self.mail, &self.db, self.account_id, JUNK_CODES_LABEL).await?;
        let remove = [label::INBOX, codes_label.as_str()];
        for chunk in ids.chunks(500) {
            self.mail
                .batch_modify(chunk, &[&junk_label], &remove)
                .await
                .context("moving old codes to Junk in Gmail")?;
            let db = self.db.lock().unwrap();
            for id in chunk {
                db.set_in_inbox(self.account_id, id, false)?;
                db.apply_labels(self.account_id, id, &[&junk_label], &remove)?;
                db.set_message_folder(self.account_id, id, Some(junk_id))?;
            }
        }
        Ok(ids.len())
    }

    /// Asks Claude for a folder for up to `limit` emails that have none, and
    /// labels them there in Gmail, making folders and subfolders as needed.
    /// Labels only: nothing leaves the inbox. Returns how many were filed.
    pub async fn file_into_folders(&self, limit: i64) -> Result<usize> {
        let Some(cred) = self.claude.clone() else {
            return Ok(0);
        };
        let (inputs, model, existing) = {
            let db = self.db.lock().unwrap();
            let inputs = db.unfiled(self.account_id, limit)?;
            let model = db.ai_model()?.unwrap_or_else(|| ai::DEFAULT_MODEL.to_string());
            let existing: Vec<String> = db.list_folders(self.account_id)?.into_iter().map(|f| f.name).collect();
            (inputs, model, existing)
        };
        if inputs.is_empty() {
            return Ok(0);
        }
        let needs_folder: std::collections::HashSet<String> =
            inputs.iter().filter(|i| i.needs_folder).map(|i| i.id.clone()).collect();
        let filings = crate::filing::file(&cred, &self.meter(Feature::Folders), &model, inputs, &existing)
            .await
            .map_err(|e| anyhow::anyhow!(e))?;
        if self.dry_run {
            tracing::info!("dry run: would file {} into folders", filings.len());
            return Ok(0);
        }
        let mut by_folder: std::collections::BTreeMap<String, Vec<String>> = Default::default();
        let mut by_txn: std::collections::BTreeMap<String, Vec<String>> = Default::default();
        let mut unfiled: Vec<String> = Vec::new();
        for f in &filings {
            if let Some(t) = f.transaction_folder() {
                by_txn.entry(t).or_default().push(f.id.clone());
            }
            if !needs_folder.contains(&f.id) {
                continue;
            }
            match f.folder.as_deref().and_then(|p| crate::filing::clean_path(p, &existing)) {
                // The user took this folder away; filing doesn't bring it back.
                Some(path) if self.db.lock().unwrap().folder_removed(self.account_id, &path)? => unfiled.push(f.id.clone()),
                Some(path) => by_folder.entry(path).or_default().push(f.id.clone()),
                None => unfiled.push(f.id.clone()),
            }
        }
        let mut filed = 0;
        for (path, ids) in &by_folder {
            let (folder_id, label_id) = ensure_folder(&self.mail, &self.db, self.account_id, path).await?;
            file_into(&self.mail, &self.db, self.account_id, ids, folder_id, &label_id, true).await?;
            let db = self.db.lock().unwrap();
            for id in ids {
                db.set_filed(self.account_id, id)?;
            }
            filed += ids.len();
        }
        {
            let db = self.db.lock().unwrap();
            for id in &unfiled {
                db.set_filed(self.account_id, id)?;
            }
        }
        // Then transactions: out of the inbox into their section, after the
        // usual folder so they keep that label too. Every kind's folder
        // exists from the first pass, so the section is whole.
        if !filings.is_empty() {
            for kind in crate::filing::TRANSACTION_KINDS {
                let path = format!("{}/{kind}", crate::filing::TRANSACTIONS);
                let (folder_id, label_id) = ensure_folder(&self.mail, &self.db, self.account_id, &path).await?;
                if let Some(ids) = by_txn.get(&path) {
                    file_into(&self.mail, &self.db, self.account_id, ids, folder_id, &label_id, false).await?;
                    filed += ids.len();
                }
            }
            let db = self.db.lock().unwrap();
            for f in &filings {
                db.set_txn_checked(self.account_id, &f.id)?;
            }
        }
        Ok(filed)
    }

    /// Sends untriaged inbox mail received since `since` (ms) to Claude, files
    /// what it says, and archives the promotions in Gmail.
    pub async fn triage(&self, since: i64, limit: i64) -> Result<TriageReport> {
        let Some(cred) = self.claude.clone() else {
            return Ok(TriageReport::default());
        };
        let (rows, examples, model, rules, prefs, priorities) = {
            let db = self.db.lock().unwrap();
            let rows = db.untriaged(self.account_id, since, limit)?;
            let examples: Vec<Example> = db
                .recent_corrections(self.account_id, triage::MAX_EXAMPLES as i64)?
                .into_iter()
                .filter_map(|(sender, subject, category)| {
                    Some(Example {
                        sender_email: sender,
                        subject,
                        category: Category::parse(&category)?,
                    })
                })
                .collect();
            let model = db.ai_model()?.unwrap_or_else(|| ai::DEFAULT_MODEL.to_string());
            let rules = db.smart_rules(self.account_id)?;
            let prefs: Vec<triage::Preference> = db
                .important_prefs(self.account_id)?
                .into_iter()
                .map(|(_, description, important)| triage::Preference { description, important })
                .collect();
            let priorities: Vec<triage::PriorityHint> = db
                .priority_rules(self.account_id)?
                .into_iter()
                .map(|(id, description, level)| triage::PriorityHint { id, description, level })
                .collect();
            (rows, examples, model, rules, prefs, priorities)
        };
        let hints: Vec<RuleHint> = rules
            .iter()
            .map(|r| RuleHint { id: r.id, name: r.name.clone(), description: r.description.clone() })
            .collect();
        if rows.is_empty() {
            return Ok(TriageReport::default());
        }

        // The user's own word first: an "always" on the sender, or an allow
        // rule, settles it without asking Claude.
        let mut settled: Vec<(String, Category)> = Vec::new();
        let mut inputs = Vec::new();
        for row in rows {
            if let Some(c) = row.sender_override.as_deref().and_then(Category::parse) {
                let c = if c == Category::Promotion { c } else { Category::Important };
                settled.push((row.gmail_message_id, c));
            } else if row.explicit_allow {
                settled.push((row.gmail_message_id, Category::Important));
            } else {
                inputs.push(TriageInput {
                    id: row.gmail_message_id,
                    sender_name: row.sender_name,
                    sender_email: row.sender_email,
                    subject: row.subject,
                    snippet: row.snippet,
                    list_id: row.list_id,
                    has_unsubscribe: row.has_unsubscribe,
                    gmail_labels: row.gmail_labels,
                    user_sent_to: row.user_sent_to,
                    in_conversation: row.in_conversation,
                });
            }
        }

        // Who the user talks to, so a Junk rule never swallows a conversation.
        let conversational: std::collections::HashSet<String> = inputs
            .iter()
            .filter(|i| i.in_conversation || i.user_sent_to)
            .map(|i| i.id.clone())
            .collect();
        let verdicts = triage::triage(&cred, &self.meter(Feature::Sorting), &model, inputs, &examples, &hints, &prefs, &priorities)
            .await
            .map_err(|e| anyhow::anyhow!(e))?;

        // Junk, with the section of Junk each one goes in.
        let mut promotions: Vec<(String, String)> = Vec::new();
        let triaged = settled.len() + verdicts.len();
        {
            let db = self.db.lock().unwrap();
            for (id, c) in &settled {
                db.set_triage(self.account_id, id, c.as_str(), None, None, None)?;
                if *c == Category::Promotion {
                    promotions.push((id.clone(), PROMOTIONS_LABEL.to_string()));
                }
            }
            for (v, c) in &verdicts {
                let confidence = serde_json::to_value(v.confidence)
                    .ok()
                    .and_then(|x| x.as_str().map(String::from));
                db.set_triage(
                    self.account_id,
                    &v.id,
                    c.as_str(),
                    Some(&v.kind),
                    Some(&v.reason),
                    confidence.as_deref(),
                )?;
                db.set_simple_subject(self.account_id, &v.id, &crate::subjects::clean(&v.simple_subject))?;
                if *c == Category::Promotion {
                    promotions.push((v.id.clone(), v.junk_folder()));
                }
            }
        }

        // Priorities the user set for mail like this. Junk gets none.
        {
            let db = self.db.lock().unwrap();
            for (v, c) in &verdicts {
                if *c == Category::Promotion {
                    continue;
                }
                if let Some(p) = v.priority_rule.and_then(|id| priorities.iter().find(|p| p.id == id)) {
                    db.set_priority(self.account_id, &v.id, &p.level)?;
                }
            }
        }

        // Kept mail the user wants out of Important: archived, keeping its
        // folders, so it's still found in them.
        let hidden: Vec<String> = verdicts
            .iter()
            .filter(|(v, c)| v.out_of_important && *c == Category::Important && v.kind != "code")
            .filter(|(v, _)| !conversational.contains(&v.id))
            .map(|(v, _)| v.id.clone())
            .collect();
        if !hidden.is_empty() && !self.dry_run {
            for chunk in hidden.chunks(500) {
                self.mail
                    .batch_modify(chunk, &[], &[label::INBOX])
                    .await
                    .context("taking mail out of Important")?;
                let db = self.db.lock().unwrap();
                for id in chunk {
                    db.set_in_inbox(self.account_id, id, false)?;
                    db.apply_labels(self.account_id, id, &[], &[label::INBOX])?;
                }
            }
        }

        // Codes and verification mail: out of the inbox into Codes, where
        // they wait three days before going to Junk. Nothing else claims them.
        let codes: Vec<String> = verdicts
            .iter()
            .filter(|(v, c)| v.kind == "code" && *c == Category::Important)
            .map(|(v, _)| v.id.clone())
            .collect();
        let mut filed = 0;
        if !codes.is_empty() && !self.dry_run {
            let (folder_id, label_id) = ensure_folder(&self.mail, &self.db, self.account_id, CODES_LABEL).await?;
            file_into(&self.mail, &self.db, self.account_id, &codes, folder_id, &label_id, false).await?;
            let db = self.db.lock().unwrap();
            for id in &codes {
                db.set_filed(self.account_id, id)?;
            }
            filed += codes.len();
        }

        // Smart folders. Mail Claude put in one leaves the inbox for it,
        // unless it is also important: then it is labelled and stays put.
        for rule in &rules {
            let matched: Vec<&(triage::Verdict, Category)> = verdicts
                .iter()
                .filter(|(v, _)| v.rule == Some(rule.id))
                .filter(|(v, _)| !codes.contains(&v.id))
                .filter(|(v, _)| !(rule.is_junk && conversational.contains(&v.id)))
                // Junk never goes in a folder outside Junk, smart or not.
                .filter(|(_, c)| rule.is_junk || *c != Category::Promotion)
                .collect();
            if matched.is_empty() {
                continue;
            }
            let keep: Vec<String> = matched
                .iter()
                .filter(|(_, c)| !rule.is_junk && *c == Category::Important)
                .map(|(v, _)| v.id.clone())
                .collect();
            let move_out: Vec<String> = matched
                .iter()
                .map(|(v, _)| v.id.clone())
                .filter(|id| !keep.contains(id))
                .collect();
            // Already out of the inbox as promotions; the folder is their home now.
            promotions.retain(|(id, _)| !move_out.contains(id) && !keep.contains(id));
            if !self.dry_run {
                file_into(&self.mail, &self.db, self.account_id, &move_out, rule.folder_id, &rule.gmail_label_id, false).await?;
                file_into(&self.mail, &self.db, self.account_id, &keep, rule.folder_id, &rule.gmail_label_id, true).await?;
                // Already has its folder; the filing pass leaves it be.
                let db = self.db.lock().unwrap();
                for id in &keep {
                    db.set_filed(self.account_id, id)?;
                }
            }
            filed += matched.len();
        }

        self.archive_promotions(&promotions).await?;
        Ok(TriageReport {
            triaged,
            promotions: promotions.len(),
            filed,
        })
    }

    /// Takes promotions out of the inbox in Gmail and files them under the
    /// Promotions label. Archived, never trashed: each one can be put back.
    async fn archive_promotions(&self, junk: &[(String, String)]) -> Result<()> {
        if junk.is_empty() {
            return Ok(());
        }
        if self.dry_run {
            tracing::info!("dry run: would file {} as junk", junk.len());
            return Ok(());
        }
        let mut by_section: std::collections::BTreeMap<&str, Vec<String>> = Default::default();
        for (id, section) in junk {
            by_section.entry(section.as_str()).or_default().push(id.clone());
        }
        for (section, ids) in by_section {
            junk_into(&self.mail, &self.db, self.account_id, &ids, section, false).await?;
        }
        Ok(())
    }

    /// Promotions sorted before they lived under Junk (archived with no
    /// folder), moved into Junk/Promotions. Returns how many moved.
    async fn move_old_promotions(&self) -> Result<usize> {
        let ids = { self.db.lock().unwrap().unfiled_promotions(self.account_id)? };
        junk_promotions(&self.mail, &self.db, self.account_id, &ids, true).await?;
        Ok(ids.len())
    }

    async fn gatekeeper_label(&self) -> Result<String> {
        if let Some(id) = self.gatekeeper_label_id.lock().unwrap().clone() {
            return Ok(id);
        }
        let id = self.mail.ensure_gatekeeper_label().await?;
        *self.gatekeeper_label_id.lock().unwrap() = Some(id.clone());
        Ok(id)
    }
}

/// Files promotions under Junk/Promotions: out of the inbox, labelled in
/// Gmail so the phone shows them there too. `migrate` also takes off the
/// label promotions had before they moved into Junk.
pub async fn junk_promotions(
    mail: &MailClient,
    db: &Arc<Mutex<Db>>,
    account_id: i64,
    ids: &[String],
    migrate: bool,
) -> Result<()> {
    junk_into(mail, db, account_id, ids, PROMOTIONS_LABEL, migrate).await
}

/// Files junk under one section of Junk (a label like "Junk/Newsletters"),
/// the same way `junk_promotions` does.
pub async fn junk_into(
    mail: &MailClient,
    db: &Arc<Mutex<Db>>,
    account_id: i64,
    ids: &[String],
    section: &str,
    migrate: bool,
) -> Result<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let label_id = mail.ensure_label(section).await?;
    let folder_id = { db.lock().unwrap().upsert_folder(account_id, section, &label_id)? };
    let old = if migrate { mail.existing_label(OLD_PROMOTIONS_LABEL).await? } else { None };
    let mut remove: Vec<&str> = vec![label::INBOX];
    if let Some(old) = &old {
        remove.push(old);
    }
    for chunk in ids.chunks(500) {
        mail
            .batch_modify(chunk, &[&label_id], &remove)
            .await
            .context("filing promotions under Junk in Gmail")?;
        let db = db.lock().unwrap();
        for id in chunk {
            db.set_in_inbox(account_id, id, false)?;
            db.apply_labels(account_id, id, &[&label_id], &remove)?;
            db.set_message_folder(account_id, id, Some(folder_id))?;
        }
    }
    Ok(())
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
        has_unsubscribe: m.has_unsubscribe(),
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

/// Files emails into a folder, in Gmail and here. `keep_in_inbox` only adds
/// the folder's label, for mail that also belongs in front of the user.
/// Finds or makes a folder by path, and every parent it needs, in Gmail and
/// locally. Returns the folder's (id, label id).
/// Takes the labels of folders outside Junk off mail that is junk, in the
/// mailbox and here, so junk never shows in a smart folder or any other.
/// Returns how many emails it cleaned.
pub async fn unfile_junk(mail: &MailClient, db: &Arc<Mutex<Db>>, account_id: i64) -> Result<usize> {
    let found = { db.lock().unwrap().junk_in_folders(account_id)? };
    let mut by_label: std::collections::BTreeMap<String, Vec<String>> = Default::default();
    for (id, labels) in &found {
        for l in labels {
            by_label.entry(l.clone()).or_default().push(id.clone());
        }
    }
    for (label_id, ids) in &by_label {
        for chunk in ids.chunks(500) {
            mail.batch_modify(chunk, &[], &[label_id.as_str()])
                .await
                .context("taking junk out of folders")?;
            let db = db.lock().unwrap();
            for id in chunk {
                db.apply_labels(account_id, id, &[], &[label_id.as_str()])?;
            }
        }
    }
    Ok(found.len())
}

pub async fn ensure_folder(mail: &MailClient, db: &Arc<Mutex<Db>>, account_id: i64, path: &str) -> Result<(i64, String)> {
    let mut last = None;
    for name in crate::filing::with_parents(path) {
        let known = { db.lock().unwrap().folder_by_name(account_id, &name)? };
        if let Some((id, existing, label_id)) = known {
            if existing == name {
                last = Some((id, label_id));
                continue;
            }
        }
        let label_id = mail.ensure_label(&name).await?;
        let db = db.lock().unwrap();
        let id = db.upsert_folder(account_id, &name, &label_id)?;
        db.show_folder(account_id, id)?;
        last = Some((id, label_id));
    }
    last.ok_or_else(|| anyhow::anyhow!("a folder needs a name"))
}

pub async fn file_into(
    mail: &MailClient,
    db: &Arc<Mutex<Db>>,
    account_id: i64,
    ids: &[String],
    folder_id: i64,
    label_id: &str,
    keep_in_inbox: bool,
) -> Result<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let remove: &[&str] = if keep_in_inbox { &[] } else { &[label::INBOX] };
    mail
        .batch_modify(ids, &[label_id], remove)
        .await
        .context("filing mail into its folder in Gmail")?;
    let db = db.lock().unwrap();
    for id in ids {
        db.apply_labels(account_id, id, &[label_id], remove)?;
        if !keep_in_inbox {
            db.set_message_folder(account_id, id, Some(folder_id))?;
        }
    }
    Ok(())
}
