//! Gmail API client.
//!
//! Gmail stays the source of truth (§6). This wraps only the endpoints the app
//! needs, with the retry and rate-limit behaviour a full-mailbox sync requires.

pub mod headers;

use anyhow::{bail, Context, Result};
use serde::Deserialize;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;

use crate::auth::{AccessToken, AuthClient};
use crate::model::Address;

const API_BASE: &str = "https://gmail.googleapis.com/gmail/v1/users/me";

/// Gmail's system labels.
pub mod label {
    pub const INBOX: &str = "INBOX";
    pub const UNREAD: &str = "UNREAD";
    pub const STARRED: &str = "STARRED";
    pub const SPAM: &str = "SPAM";
    pub const TRASH: &str = "TRASH";
    pub const SENT: &str = "SENT";
    pub const DRAFT: &str = "DRAFT";
}

/// The label we apply to gated mail, so the gate is visible in Gmail itself and
/// on the user's phone rather than only inside this app.
pub const GATEKEEPER_LABEL: &str = "Gatekeeper";
/// Where Claude files the promotions it archives. A real Gmail label, so they
/// can be found on the phone and in the web client too.
/// Where promotions go: a section of Junk, like the ones the user makes.
pub const PROMOTIONS_LABEL: &str = "Junk/Promotions";
/// Where promotions went before they became part of Junk. Mail still under
/// it is moved across on the next sync.
pub const OLD_PROMOTIONS_LABEL: &str = "Glacier/Promotions";
/// Junk is a set of labels under this prefix, one per kind of discarded
/// mail, rather than Gmail's one Spam heap that empties itself after 30 days.
pub const JUNK_PREFIX: &str = "Junk/";
/// One-time codes and verification emails, out of the inbox in their own
/// place, until they're three days old.
pub const CODES_LABEL: &str = "Codes";
/// Where codes go once they're stale.
pub const JUNK_CODES_LABEL: &str = "Junk/Codes";

/// `batchModify` and `batchDelete` both cap at 1000 ids per call.
const BATCH_LIMIT: usize = 1000;

/// Gmail allows 250 quota units/second/user. `messages.get` costs 5, so ~50
/// requests/second is the ceiling; 10 in flight keeps us comfortably under it
/// while still saturating the round trip.
const MAX_CONCURRENT_REQUESTS: usize = 10;

const MAX_RETRIES: u32 = 5;

// ---- wire types ----

#[derive(Debug, Clone, Deserialize)]
pub struct MessageRef {
    pub id: String,
    #[serde(rename = "threadId")]
    pub thread_id: String,
}

#[derive(Debug, Default, Deserialize)]
pub struct MessageList {
    #[serde(default)]
    pub messages: Vec<MessageRef>,
    #[serde(rename = "nextPageToken")]
    pub next_page_token: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Header {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Payload {
    #[serde(rename = "partId")]
    pub part_id: Option<String>,
    #[serde(default)]
    pub filename: Option<String>,
    #[serde(default)]
    pub headers: Vec<Header>,
    #[serde(rename = "mimeType")]
    pub mime_type: Option<String>,
    #[serde(default)]
    pub body: Option<Body>,
    #[serde(default)]
    pub parts: Vec<Payload>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Body {
    pub size: Option<i64>,
    pub data: Option<String>,
    /// Set instead of `data` for an attachment too big to send inline.
    #[serde(rename = "attachmentId")]
    pub attachment_id: Option<String>,
}

/// A file attached to a message. Named by its MIME part id, which stays
/// the same across fetches, unlike Gmail's attachment ids.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Attachment {
    pub part: String,
    pub filename: String,
    pub mime_type: String,
    pub size: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Message {
    pub id: String,
    #[serde(rename = "threadId")]
    pub thread_id: String,
    #[serde(default)]
    #[serde(rename = "labelIds")]
    pub label_ids: Vec<String>,
    #[serde(default)]
    pub snippet: String,
    /// Epoch milliseconds, as a string.
    #[serde(rename = "internalDate")]
    pub internal_date: Option<String>,
    #[serde(default)]
    pub payload: Option<Payload>,
}

impl Message {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.payload.as_ref()?.headers.iter().find_map(|h| {
            if h.name.eq_ignore_ascii_case(name) {
                Some(h.value.as_str())
            } else {
                None
            }
        })
    }

    /// The address the message is actually from.
    ///
    /// Only the delivered message's own `From` header. Addresses quoted inside
    /// a forwarded body are never read, so forwarding a stranger's mail to
    /// yourself doesn't trust the stranger (§11).
    pub fn from_address(&self) -> Option<Address> {
        Address::parse(self.header("From")?)
    }

    /// Everyone this was addressed to, across `To` and `Cc`.
    pub fn recipients(&self) -> Vec<Address> {
        let mut out = Vec::new();
        for name in ["To", "Cc"] {
            if let Some(raw) = self.header(name) {
                out.extend(headers::parse_address_list(raw));
            }
        }
        out
    }

    pub fn list_id(&self) -> Option<String> {
        headers::parse_list_id(self.header("List-Id")?)
    }

    pub fn subject(&self) -> Option<&str> {
        self.header("Subject")
    }

    /// Gmail's own receipt timestamp, in epoch milliseconds.
    ///
    /// Preferred over the `Date` header, which is written by the sender and is
    /// routinely wrong, absent, or deliberately backdated by spam.
    pub fn received_at(&self) -> i64 {
        self.internal_date
            .as_deref()
            .and_then(|d| d.parse().ok())
            .unwrap_or(0)
    }

    /// Every part with a file name: the message's attachments, inline
    /// images included.
    pub fn attachments(&self) -> Vec<Attachment> {
        fn walk(p: &Payload, out: &mut Vec<Attachment>) {
            if let (Some(name), Some(part)) = (p.filename.as_deref().filter(|n| !n.is_empty()), p.part_id.as_deref()) {
                out.push(Attachment {
                    part: part.to_string(),
                    filename: name.to_string(),
                    mime_type: p.mime_type.clone().unwrap_or_else(|| "application/octet-stream".into()),
                    size: p.body.as_ref().and_then(|b| b.size).unwrap_or(0),
                });
            }
            for c in &p.parts {
                walk(c, out);
            }
        }
        let mut out = Vec::new();
        if let Some(p) = &self.payload {
            walk(p, &mut out);
        }
        out
    }

    /// The MIME part with this id.
    pub fn part(&self, id: &str) -> Option<&Payload> {
        fn walk<'a>(p: &'a Payload, id: &str) -> Option<&'a Payload> {
            if p.part_id.as_deref() == Some(id) {
                return Some(p);
            }
            p.parts.iter().find_map(|c| walk(c, id))
        }
        walk(self.payload.as_ref()?, id)
    }

    pub fn has_label(&self, label: &str) -> bool {
        self.label_ids.iter().any(|l| l == label)
    }

    pub fn is_unread(&self) -> bool {
        self.has_label(label::UNREAD)
    }

    pub fn is_starred(&self) -> bool {
        self.has_label(label::STARRED)
    }

    /// Bulk mail carries a List-Unsubscribe header; people writing to you don't.
    pub fn has_unsubscribe(&self) -> bool {
        self.header("List-Unsubscribe").is_some_and(|v| !v.trim().is_empty())
    }
}

#[derive(Debug, Deserialize)]
pub struct Profile {
    #[serde(rename = "emailAddress")]
    pub email_address: String,
    #[serde(rename = "messagesTotal")]
    pub messages_total: Option<i64>,
    #[serde(rename = "threadsTotal")]
    pub threads_total: Option<i64>,
    #[serde(rename = "historyId")]
    pub history_id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Label {
    pub id: String,
    pub name: String,
    /// "user" for labels the user made, "system" for INBOX, SPAM, CATEGORY_*
    /// and the rest. Absent on a freshly created label's response, which is
    /// always a user one.
    #[serde(rename = "type", default = "user_label")]
    pub label_type: String,
}

fn user_label() -> String {
    "user".to_string()
}

impl Label {
    /// Whether this is one of the user's own labels, and not the one this app
    /// puts on held mail — that is machinery, not a folder they made.
    pub fn is_user_folder(&self) -> bool {
        self.label_type == "user" && self.name != GATEKEEPER_LABEL && self.name != OLD_PROMOTIONS_LABEL
    }
}

#[derive(Debug, Default, Deserialize)]
struct LabelList {
    #[serde(default)]
    labels: Vec<Label>,
}

#[derive(Debug, Default, Deserialize)]
pub struct HistoryPage {
    #[serde(default)]
    pub history: Vec<HistoryRecord>,
    #[serde(rename = "nextPageToken")]
    pub next_page_token: Option<String>,
    #[serde(rename = "historyId")]
    pub history_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct HistoryRecord {
    #[serde(default)]
    #[serde(rename = "messagesAdded")]
    pub messages_added: Vec<HistoryMessage>,
    #[serde(default)]
    #[serde(rename = "messagesDeleted")]
    pub messages_deleted: Vec<HistoryMessage>,
    #[serde(default)]
    #[serde(rename = "labelsAdded")]
    pub labels_added: Vec<HistoryLabelChange>,
    #[serde(default)]
    #[serde(rename = "labelsRemoved")]
    pub labels_removed: Vec<HistoryLabelChange>,
}

#[derive(Debug, Deserialize)]
pub struct HistoryMessage {
    pub message: MessageRef,
}

#[derive(Debug, Deserialize)]
pub struct HistoryLabelChange {
    pub message: MessageRef,
    #[serde(default)]
    #[serde(rename = "labelIds")]
    pub label_ids: Vec<String>,
}

// ---- the client ----

pub struct GmailClient {
    email: String,
    auth: Arc<AuthClient>,
    http: reqwest::Client,
    /// Cached until shortly before expiry; refreshed under this lock so a burst
    /// of sync requests triggers one refresh rather than dozens.
    token: Mutex<Option<AccessToken>>,
    limiter: Arc<tokio::sync::Semaphore>,
}

impl GmailClient {
    pub fn new(email: impl Into<String>, auth: Arc<AuthClient>) -> Result<GmailClient> {
        Ok(GmailClient {
            email: email.into(),
            auth,
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(60))
                .build()?,
            token: Mutex::new(None),
            limiter: Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_REQUESTS)),
        })
    }

    pub fn email(&self) -> &str {
        &self.email
    }

    /// Seeds the cache with the token from a just-completed connect, saving a
    /// redundant refresh on first use.
    pub async fn set_access_token(&self, token: AccessToken) {
        *self.token.lock().await = Some(token);
    }

    pub(crate) async fn access_token(&self) -> Result<String> {
        let mut guard = self.token.lock().await;
        if let Some(token) = guard.as_ref() {
            if token.is_valid() {
                return Ok(token.token.clone());
            }
        }
        let fresh = self.auth.refresh(&self.email).await?;
        let value = fresh.token.clone();
        *guard = Some(fresh);
        Ok(value)
    }

    /// One API call, with auth, rate limiting and retries.
    async fn send(&self, build: impl Fn(&reqwest::Client) -> reqwest::RequestBuilder) -> Result<reqwest::Response> {
        let _permit = self.limiter.acquire().await?;

        let mut attempt = 0;
        loop {
            let token = self.access_token().await?;
            let res = build(&self.http).bearer_auth(&token).send().await;

            let retry_in = match &res {
                Ok(r) if r.status().is_success() => return Ok(res?),
                Ok(r) if r.status() == reqwest::StatusCode::UNAUTHORIZED => {
                    // The cached token died early — drop it and let the next
                    // pass fetch a new one. Only worth doing once.
                    *self.token.lock().await = None;
                    if attempt > 0 {
                        bail!("Gmail rejected our credentials");
                    }
                    Some(Duration::from_millis(0))
                }
                // 429 and 403 rateLimitExceeded are both back-off signals, and
                // a full-mailbox sync will hit them. 5xx is Gmail wobbling.
                Ok(r) if r.status().as_u16() == 429 || r.status().as_u16() == 403 || r.status().is_server_error() => {
                    Some(backoff_delay(attempt))
                }
                Ok(r) => {
                    let status = r.status();
                    let body = res?.text().await.unwrap_or_default();
                    bail!("Gmail returned {status}: {}", truncate(&body, 400));
                }
                Err(e) if e.is_timeout() || e.is_connect() => Some(backoff_delay(attempt)),
                Err(_) => return Err(res.unwrap_err().into()),
            };

            attempt += 1;
            if attempt > MAX_RETRIES {
                bail!("Gmail is not responding after {MAX_RETRIES} attempts");
            }
            if let Some(delay) = retry_in {
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
            }
        }
    }

    async fn get_json<T: for<'de> Deserialize<'de>>(&self, url: String) -> Result<T> {
        let res = self.send(|http| http.get(&url)).await?;
        let body = res.text().await?;
        serde_json::from_str(&body)
            .with_context(|| format!("parsing Gmail's response from {}", strip_query(&url)))
    }

    // ---- reads ----

    /// One attachment's bytes, by the message's MIME part id.
    pub async fn attachment(&self, message_id: &str, part: &str) -> Result<(Attachment, Vec<u8>)> {
        let m = self.get_message_full(message_id).await?;
        let info = m
            .attachments()
            .into_iter()
            .find(|a| a.part == part)
            .with_context(|| format!("that email has no attachment {part}"))?;
        let body = m.part(part).and_then(|p| p.body.clone()).unwrap_or_default();
        let data = match (body.data, body.attachment_id) {
            (Some(d), _) => d,
            (None, Some(aid)) => {
                #[derive(Deserialize)]
                struct Data {
                    data: String,
                }
                self.get_json::<Data>(format!("{API_BASE}/messages/{message_id}/attachments/{aid}"))
                    .await?
                    .data
            }
            (None, None) => anyhow::bail!("the attachment {} is empty", info.filename),
        };
        use base64::Engine as _;
        let cleaned: String = data.chars().filter(|c| !c.is_whitespace() && *c != '=').collect();
        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(cleaned)
            .context("decoding the attachment")?;
        Ok((info, bytes))
    }

    pub async fn profile(&self) -> Result<Profile> {
        self.get_json(format!("{API_BASE}/profile")).await
    }

    pub async fn labels(&self) -> Result<Vec<Label>> {
        Ok(self
            .get_json::<LabelList>(format!("{API_BASE}/labels"))
            .await?
            .labels)
    }

    /// Finds the Gatekeeper label, creating it on first run.
    pub async fn ensure_gatekeeper_label(&self) -> Result<String> {
        self.ensure_label(GATEKEEPER_LABEL).await
    }

    /// Finds a label by name, creating it if Gmail doesn't have one.
    ///
    /// Adopting an existing label rather than erroring matters for user folders:
    /// someone who already files mail under "Newsletters" in Gmail should get
    /// that label back when they name a folder the same thing, not a duplicate
    /// or a refusal.
    pub async fn ensure_label(&self, name: &str) -> Result<String> {
        let name = name.trim();
        if name.is_empty() {
            bail!("a folder needs a name");
        }
        // Gmail matches label names case-sensitively for creation but rejects
        // one that differs only in case, so compare the same way it does.
        if let Some(existing) = self
            .labels()
            .await?
            .into_iter()
            .find(|l| l.name.eq_ignore_ascii_case(name))
        {
            return Ok(existing.id);
        }
        let body = serde_json::json!({
            "name": name,
            "labelListVisibility": "labelShow",
            "messageListVisibility": "show",
        });
        let res = self
            .send(|http| http.post(format!("{API_BASE}/labels")).json(&body))
            .await?;
        Ok(res.json::<Label>().await?.id)
    }

    /// Renames a label. Gmail shows "A/B" nested under "A".
    pub async fn rename_label(&self, id: &str, name: &str) -> Result<()> {
        let body = serde_json::json!({ "name": name.trim() });
        self.send(|http| http.patch(format!("{API_BASE}/labels/{id}")).json(&body))
            .await?;
        Ok(())
    }

    /// Removes a label from Gmail. The mail that carried it is untouched: it
    /// only loses that label. Used once a merge has moved the mail elsewhere.
    pub async fn delete_label(&self, id: &str) -> Result<()> {
        self.send(|http| http.delete(format!("{API_BASE}/labels/{id}")))
            .await?;
        Ok(())
    }

    /// One page of message ids. `query` is Gmail search syntax.
    pub async fn list_messages(
        &self,
        query: Option<&str>,
        label_ids: &[&str],
        page_token: Option<&str>,
        page_size: u32,
    ) -> Result<MessageList> {
        let mut url = format!("{API_BASE}/messages?maxResults={page_size}");
        // Gmail hides spam and trash from listings unless asked, and the spam
        // cleanup in §5 needs to see them.
        url.push_str("&includeSpamTrash=true");
        if let Some(q) = query {
            url.push_str(&format!("&q={}", urlencoding::encode(q)));
        }
        for id in label_ids {
            url.push_str(&format!("&labelIds={}", urlencoding::encode(id)));
        }
        if let Some(token) = page_token {
            url.push_str(&format!("&pageToken={}", urlencoding::encode(token)));
        }
        self.get_json(url).await
    }

    /// Headers and labels only — no bodies.
    ///
    /// This is what the sync engine uses. It's a fraction of the bytes of a
    /// full fetch and carries everything the gatekeeper reasons about, which is
    /// what makes syncing an entire mailbox practical.
    pub async fn get_message_metadata(&self, id: &str) -> Result<Message> {
        let headers = ["From", "To", "Cc", "Subject", "Date", "List-Id", "List-Unsubscribe"]
            .iter()
            .map(|h| format!("&metadataHeaders={h}"))
            .collect::<String>();
        self.get_json(format!("{API_BASE}/messages/{id}?format=metadata{headers}"))
            .await
    }

    /// The whole message, fetched only when the user opens one.
    pub async fn get_message_full(&self, id: &str) -> Result<Message> {
        self.get_json(format!("{API_BASE}/messages/{id}?format=full"))
            .await
    }

    /// Changes since `start_history_id` — the incremental sync path (§7).
    pub async fn list_history(
        &self,
        start_history_id: &str,
        page_token: Option<&str>,
    ) -> Result<HistoryPage> {
        let mut url = format!("{API_BASE}/history?startHistoryId={start_history_id}&maxResults=500");
        if let Some(token) = page_token {
            url.push_str(&format!("&pageToken={}", urlencoding::encode(token)));
        }
        self.get_json(url).await
    }

    // ---- writes ----

    pub async fn modify_message(
        &self,
        id: &str,
        add_labels: &[&str],
        remove_labels: &[&str],
    ) -> Result<Message> {
        let body = serde_json::json!({
            "addLabelIds": add_labels,
            "removeLabelIds": remove_labels,
        });
        let res = self
            .send(|http| http.post(format!("{API_BASE}/messages/{id}/modify")).json(&body))
            .await?;
        Ok(res.json().await?)
    }

    /// Relabels up to 1000 messages per call, chunking beyond that.
    pub async fn batch_modify(
        &self,
        ids: &[String],
        add_labels: &[&str],
        remove_labels: &[&str],
    ) -> Result<()> {
        for chunk in ids.chunks(BATCH_LIMIT) {
            let body = serde_json::json!({
                "ids": chunk,
                "addLabelIds": add_labels,
                "removeLabelIds": remove_labels,
            });
            self.send(|http| {
                http.post(format!("{API_BASE}/messages/batchModify"))
                    .json(&body)
            })
            .await?;
        }
        Ok(())
    }

    /// Moves a message to Trash, where Gmail purges it after 30 days.
    pub async fn trash(&self, id: &str) -> Result<()> {
        self.send(|http| http.post(format!("{API_BASE}/messages/{id}/trash")))
            .await?;
        Ok(())
    }

    pub async fn untrash(&self, id: &str) -> Result<()> {
        self.send(|http| http.post(format!("{API_BASE}/messages/{id}/untrash")))
            .await?;
        Ok(())
    }

    /// Moves many messages to Trash, or brings them back, taking `also_remove`
    /// off them on the way.
    ///
    /// `batchModify` handles TRASH as an ordinary system label, which turns what
    /// would be one request per message into one per thousand — auto-deleting a
    /// blocked sender can touch hundreds at once. If Gmail refuses the label,
    /// this falls back to the dedicated per-message endpoints rather than
    /// reporting a block that silently didn't delete anything; the tidying in
    /// `also_remove` is attempted separately so a failed relabel can't stop the
    /// mail actually going in the bin.
    pub async fn batch_trash(
        &self,
        ids: &[String],
        trashed: bool,
        also_remove: &[&str],
    ) -> Result<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let mut remove: Vec<&str> = also_remove.to_vec();
        let add: &[&str] = if trashed {
            remove.push(label::INBOX);
            &[label::TRASH]
        } else {
            remove.push(label::TRASH);
            &[]
        };

        let Err(e) = self.batch_modify(ids, add, &remove).await else {
            return Ok(());
        };
        tracing::warn!("batchModify would not move mail to Trash ({e:#}); using per-message calls");
        for id in ids {
            if trashed {
                self.trash(id).await?;
            } else {
                self.untrash(id).await?;
            }
        }
        // Best effort, and only after the mail is where it belongs.
        if !also_remove.is_empty() {
            let _ = self.batch_modify(ids, &[], also_remove).await;
        }
        Ok(())
    }

    /// Permanently deletes. There is no undo, in this app or in Gmail.
    ///
    /// Only reachable from the explicit "Clean Spam" action the user confirms
    /// (§5). Nothing in the sync path may call this.
    pub async fn batch_delete(&self, ids: &[String]) -> Result<()> {
        for chunk in ids.chunks(BATCH_LIMIT) {
            let body = serde_json::json!({ "ids": chunk });
            self.send(|http| {
                http.post(format!("{API_BASE}/messages/batchDelete"))
                    .json(&body)
            })
            .await?;
        }
        Ok(())
    }

    /// Sends a raw RFC 5322 message, base64url encoded.
    pub async fn send_message(&self, raw: &str, thread_id: Option<&str>) -> Result<Message> {
        let mut body = serde_json::json!({ "raw": raw });
        if let Some(thread_id) = thread_id {
            body["threadId"] = serde_json::Value::String(thread_id.to_string());
        }
        let res = self
            .send(|http| http.post(format!("{API_BASE}/messages/send")).json(&body))
            .await?;
        Ok(res.json().await?)
    }
}

/// Exponential backoff with jitter, as Google's own guidance recommends.
///
/// The jitter matters: a sync that fires ten parallel requests would otherwise
/// have all ten back off in lockstep and collide again on every retry.
fn backoff_delay(attempt: u32) -> Duration {
    let base = 2u64.saturating_pow(attempt).min(32);
    let jitter = rand::random::<u64>() % 1000;
    Duration::from_millis(base * 1000 + jitter)
}

fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max {
        s.to_string()
    } else {
        format!("{}...", &s[..max])
    }
}

/// Drops the query string, so URLs in error messages can't carry tokens or
/// search terms into a log.
fn strip_query(url: &str) -> &str {
    url.split('?').next().unwrap_or(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(headers: &[(&str, &str)], labels: &[&str], internal_date: &str) -> Message {
        Message {
            id: "m1".into(),
            thread_id: "t1".into(),
            label_ids: labels.iter().map(|s| s.to_string()).collect(),
            snippet: "snippet".into(),
            internal_date: Some(internal_date.into()),
            payload: Some(Payload {
                headers: headers
                    .iter()
                    .map(|(n, v)| Header {
                        name: n.to_string(),
                        value: v.to_string(),
                    })
                    .collect(),
                ..Default::default()
            }),
        }
    }

    #[test]
    fn header_lookup_is_case_insensitive() {
        // Gmail's casing is consistent, but RFC 5322 says these are
        // case-insensitive and intermediaries do rewrite them.
        let m = message(&[("from", "john@example.com")], &[], "0");
        assert_eq!(m.header("From"), Some("john@example.com"));
        assert_eq!(m.header("FROM"), Some("john@example.com"));
    }

    #[test]
    fn extracts_the_from_address() {
        let m = message(&[("From", "John Smith <John@Example.com>")], &[], "0");
        let from = m.from_address().unwrap();
        assert_eq!(from.email, "john@example.com");
        assert_eq!(from.display_name.as_deref(), Some("John Smith"));
    }

    #[test]
    fn collects_recipients_from_to_and_cc() {
        let m = message(
            &[
                ("To", "\"Smith, John\" <john@example.com>, jane@example.com"),
                ("Cc", "team@example.com"),
            ],
            &[],
            "0",
        );
        let emails: Vec<_> = m.recipients().into_iter().map(|a| a.email).collect();
        assert_eq!(
            emails,
            vec!["john@example.com", "jane@example.com", "team@example.com"]
        );
    }

    #[test]
    fn a_message_with_no_recipients_yields_an_empty_list() {
        let m = message(&[("From", "a@b.com")], &[], "0");
        assert!(m.recipients().is_empty());
    }

    #[test]
    fn reads_the_list_id_when_present() {
        let m = message(&[("List-Id", "Rust <rust.example.com>")], &[], "0");
        assert_eq!(m.list_id().as_deref(), Some("rust.example.com"));

        let plain = message(&[("From", "a@b.com")], &[], "0");
        assert_eq!(plain.list_id(), None);
    }

    #[test]
    fn received_at_uses_gmails_internal_date() {
        let m = message(
            // A sender-supplied Date wildly at odds with reality — common in
            // spam trying to pin itself to the top of the list.
            &[("Date", "Tue, 1 Jan 2030 00:00:00 +0000")],
            &[],
            "1700000000000",
        );
        assert_eq!(m.received_at(), 1_700_000_000_000);
    }

    #[test]
    fn a_missing_or_unparseable_internal_date_is_zero_not_a_panic() {
        let mut m = message(&[], &[], "not-a-number");
        assert_eq!(m.received_at(), 0);
        m.internal_date = None;
        assert_eq!(m.received_at(), 0);
    }

    #[test]
    fn reads_label_state() {
        let m = message(&[], &[label::INBOX, label::UNREAD], "0");
        assert!(m.is_unread());
        assert!(!m.is_starred());
        assert!(m.has_label(label::INBOX));
        assert!(!m.has_label(label::SPAM));
    }

    #[test]
    fn a_metadata_only_message_has_no_payload_and_does_not_panic() {
        let m = Message {
            id: "m1".into(),
            thread_id: "t1".into(),
            label_ids: vec![],
            snippet: String::new(),
            internal_date: None,
            payload: None,
        };
        assert_eq!(m.header("From"), None);
        assert_eq!(m.from_address(), None);
        assert!(m.recipients().is_empty());
    }

    #[test]
    fn backoff_grows_and_stays_bounded() {
        let first = backoff_delay(0);
        let later = backoff_delay(3);
        assert!(first < later);
        assert!(later.as_secs() <= 9);
        // The cap keeps a long sync from stalling for minutes.
        assert!(backoff_delay(20).as_secs() <= 33);
    }

    #[test]
    fn error_urls_drop_their_query_string() {
        assert_eq!(
            strip_query("https://gmail.googleapis.com/v1/messages?q=secret&pageToken=abc"),
            "https://gmail.googleapis.com/v1/messages"
        );
    }

    #[test]
    fn message_list_tolerates_an_empty_mailbox() {
        // Gmail omits `messages` entirely rather than sending [].
        let list: MessageList = serde_json::from_str(r#"{"resultSizeEstimate":0}"#).unwrap();
        assert!(list.messages.is_empty());
        assert_eq!(list.next_page_token, None);
    }

    #[test]
    fn history_page_tolerates_absent_change_arrays() {
        let page: HistoryPage =
            serde_json::from_str(r#"{"history":[{"id":"1"}],"historyId":"99"}"#).unwrap();
        assert_eq!(page.history.len(), 1);
        assert!(page.history[0].messages_added.is_empty());
        assert_eq!(page.history_id.as_deref(), Some("99"));
    }
}
