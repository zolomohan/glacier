//! The one interface the rest of the app talks to a mailbox through.
//!
//! Everything above this speaks Gmail's vocabulary: messages with ids, and
//! labels put on and taken off them. Gmail is that natively; `IcloudClient`
//! translates it into IMAP folders and flags. Keeping one vocabulary is what
//! lets triage, folders, Junk and the chat work the same on either.

use anyhow::{bail, Result};

use crate::gmail::{label, Attachment, GmailClient, Label, Message};
use crate::icloud::IcloudClient;

/// Who hosts an account's mail.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Gmail,
    Icloud,
}

impl Provider {
    pub fn as_str(self) -> &'static str {
        match self {
            Provider::Gmail => "gmail",
            Provider::Icloud => "icloud",
        }
    }

    pub fn parse(s: &str) -> Provider {
        match s {
            "icloud" => Provider::Icloud,
            _ => Provider::Gmail,
        }
    }

    /// What the user calls it.
    pub fn name(self) -> &'static str {
        match self {
            Provider::Gmail => "Gmail",
            Provider::Icloud => "iCloud Mail",
        }
    }
}

/// The saved sign-in is gone, expired or refused, and only the user can fix
/// it. Told apart from a dropped connection, which fixes itself.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct SignedOut(pub String);

pub fn is_signed_out(e: &anyhow::Error) -> bool {
    e.chain().any(|c| c.is::<SignedOut>())
}

pub enum MailClient {
    Gmail(GmailClient),
    Icloud(IcloudClient),
}

macro_rules! either {
    ($self:ident, $c:ident => $e:expr) => {
        match $self {
            MailClient::Gmail($c) => $e,
            MailClient::Icloud($c) => $e,
        }
    };
}

impl MailClient {
    pub fn provider(&self) -> Provider {
        match self {
            MailClient::Gmail(_) => Provider::Gmail,
            MailClient::Icloud(_) => Provider::Icloud,
        }
    }

    pub async fn attachment(&self, message_id: &str, part: &str) -> Result<(Attachment, Vec<u8>)> {
        either!(self, c => c.attachment(message_id, part).await)
    }

    pub async fn labels(&self) -> Result<Vec<Label>> {
        either!(self, c => c.labels().await)
    }

    pub async fn ensure_label(&self, name: &str) -> Result<String> {
        either!(self, c => c.ensure_label(name).await)
    }

    pub async fn ensure_gatekeeper_label(&self) -> Result<String> {
        self.ensure_label(crate::gmail::GATEKEEPER_LABEL).await
    }

    /// A label's id, if the mailbox has one by that name.
    pub async fn existing_label(&self, name: &str) -> Result<Option<String>> {
        Ok(self
            .labels()
            .await?
            .into_iter()
            .find(|l| l.name.eq_ignore_ascii_case(name))
            .map(|l| l.id))
    }

    pub async fn rename_label(&self, id: &str, name: &str) -> Result<()> {
        either!(self, c => c.rename_label(id, name).await)
    }

    pub async fn delete_label(&self, id: &str) -> Result<()> {
        either!(self, c => c.delete_label(id).await)
    }

    pub async fn get_message_full(&self, id: &str) -> Result<Message> {
        either!(self, c => c.get_message_full(id).await)
    }

    pub async fn modify_message(&self, id: &str, add: &[&str], remove: &[&str]) -> Result<()> {
        match self {
            MailClient::Gmail(c) => c.modify_message(id, add, remove).await.map(|_| ()),
            MailClient::Icloud(c) => c.batch_modify(&[id.to_string()], add, remove).await,
        }
    }

    pub async fn batch_modify(&self, ids: &[String], add: &[&str], remove: &[&str]) -> Result<()> {
        either!(self, c => c.batch_modify(ids, add, remove).await)
    }

    pub async fn trash(&self, id: &str) -> Result<()> {
        match self {
            MailClient::Gmail(c) => c.trash(id).await,
            MailClient::Icloud(c) => c.batch_modify(&[id.to_string()], &[label::TRASH], &[label::INBOX]).await,
        }
    }

    pub async fn batch_trash(&self, ids: &[String], trashed: bool, also_remove: &[&str]) -> Result<()> {
        match self {
            MailClient::Gmail(c) => c.batch_trash(ids, trashed, also_remove).await,
            MailClient::Icloud(c) => {
                let mut remove = also_remove.to_vec();
                remove.push(if trashed { label::INBOX } else { label::TRASH });
                let add: &[&str] = if trashed { &[label::TRASH] } else { &[] };
                c.batch_modify(ids, add, &remove).await
            }
        }
    }

    /// Every message in Spam, asked of Gmail afresh.
    pub async fn spam_ids(&self) -> Result<Vec<String>> {
        let MailClient::Gmail(c) = self else {
            bail!("Glacier can't empty iCloud's Junk folder. iCloud clears it by itself after 30 days.");
        };
        let mut ids = Vec::new();
        let mut page_token = None;
        loop {
            let page = c.list_messages(None, &[label::SPAM], page_token.as_deref(), 500).await?;
            ids.extend(page.messages.into_iter().map(|m| m.id));
            match page.next_page_token {
                Some(t) => page_token = Some(t),
                None => return Ok(ids),
            }
        }
    }

    /// Permanently deletes. Gmail only, and only from "Clean Spam".
    pub async fn batch_delete(&self, ids: &[String]) -> Result<()> {
        match self {
            MailClient::Gmail(c) => c.batch_delete(ids).await,
            MailClient::Icloud(_) => bail!("Glacier never permanently deletes iCloud mail."),
        }
    }

    /// Sends a raw RFC 5322 message, base64url encoded.
    pub async fn send_message(&self, raw: &str, thread_id: Option<&str>) -> Result<()> {
        match self {
            MailClient::Gmail(c) => c.send_message(raw, thread_id).await.map(|_| ()),
            MailClient::Icloud(c) => c.send_message(raw).await,
        }
    }
}
