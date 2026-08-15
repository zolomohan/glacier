//! Core domain types shared by the trust engine, the database and the UI.

use serde::{Deserialize, Serialize};

/// Where a sender stands with the user. Deliberately only three states —
/// the product promise is that the user can always answer "why is this email
/// here?" without a tutorial.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SenderStatus {
    Trusted,
    Unknown,
    Blocked,
}

impl SenderStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            SenderStatus::Trusted => "trusted",
            SenderStatus::Unknown => "unknown",
            SenderStatus::Blocked => "blocked",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "trusted" => Some(SenderStatus::Trusted),
            "unknown" => Some(SenderStatus::Unknown),
            "blocked" => Some(SenderStatus::Blocked),
            _ => None,
        }
    }
}

/// A rule the user set on a whole domain or mailing list. There is no
/// `Unknown` here: an absent rule *is* the unknown case.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleStatus {
    Trusted,
    Blocked,
}

impl RuleStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            RuleStatus::Trusted => "trusted",
            RuleStatus::Blocked => "blocked",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "trusted" => Some(RuleStatus::Trusted),
            "blocked" => Some(RuleStatus::Blocked),
            _ => None,
        }
    }
}

/// Where a message ends up once the gatekeeper has looked at it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Placement {
    /// Reaches the primary inbox.
    Inbox,
    /// Held in the Gatekeeper queue for review.
    Gatekeeper,
    /// Handled per the user's block policy.
    Blocked,
}

impl Placement {
    pub fn as_str(self) -> &'static str {
        match self {
            Placement::Inbox => "inbox",
            Placement::Gatekeeper => "gatekeeper",
            Placement::Blocked => "blocked",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "inbox" => Some(Placement::Inbox),
            "gatekeeper" => Some(Placement::Gatekeeper),
            "blocked" => Some(Placement::Blocked),
            _ => None,
        }
    }
}

/// Why a message landed where it did. Every placement carries one, so the UI
/// can always explain itself in plain language (§10).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    /// The user explicitly allowed or blocked this exact address.
    SenderRule,
    /// A rule on the sender's domain applied (§4 rules 4 and 6).
    DomainRule { domain: String },
    /// A rule on the mailing list this arrived through (§11).
    ListRule { list_id: String },
    /// The user has previously sent mail to this address (§4 rule 1).
    UserSentTo,
    /// The user has received from this sender before (§4 rule 2).
    SeenBefore,
    /// The conversation was already accepted, so it stays visible (§11).
    ThreadAccepted,
    /// Never exchanged mail with this address (§4 rule 3).
    FirstContact,
    /// The gatekeeper is switched off (§14).
    GatekeeperOff,
    /// The message came from one of the user's own addresses or aliases.
    OwnAddress,
}

impl Reason {
    /// The sentence the UI shows under "why is this email here?".
    pub fn explain(&self, sender_email: &str) -> String {
        match self {
            Reason::SenderRule => format!("You set a rule for {sender_email}."),
            Reason::DomainRule { domain } => format!("You set a rule for @{domain}."),
            Reason::ListRule { list_id } => format!("You set a rule for the mailing list {list_id}."),
            Reason::UserSentTo => format!("You've sent email to {sender_email} before."),
            Reason::SeenBefore => format!("You've received email from {sender_email} before."),
            Reason::ThreadAccepted => "You've already accepted this conversation.".to_string(),
            Reason::FirstContact => {
                format!("You've never exchanged email with {sender_email}.")
            }
            Reason::GatekeeperOff => "Gatekeeper is turned off.".to_string(),
            Reason::OwnAddress => "You sent this.".to_string(),
        }
    }
}

/// How aggressive the gatekeeper is (§14).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GatekeeperMode {
    /// Only explicitly trusted senders and live conversations reach the inbox.
    Strict,
    /// First-time senders are gated; anyone already seen behaves normally.
    Balanced,
    /// Everything reaches the inbox.
    Off,
}

impl GatekeeperMode {
    pub fn as_str(self) -> &'static str {
        match self {
            GatekeeperMode::Strict => "strict",
            GatekeeperMode::Balanced => "balanced",
            GatekeeperMode::Off => "off",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "strict" => Some(GatekeeperMode::Strict),
            "balanced" => Some(GatekeeperMode::Balanced),
            "off" => Some(GatekeeperMode::Off),
            _ => None,
        }
    }
}

/// An RFC 5322 address split into the parts the gatekeeper reasons about.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Address {
    /// Lowercased, whitespace-trimmed address as written.
    pub email: String,
    /// The identity used for trust lookups. For Gmail addresses this folds
    /// away dots and `+tags`, so `j.smith+news@gmail.com` and
    /// `jsmith@gmail.com` are recognised as the same person.
    pub canonical: String,
    pub display_name: Option<String>,
    pub domain: String,
}

impl Address {
    pub fn parse(raw: &str) -> Option<Address> {
        let (display_name, email) = split_display_name(raw)?;
        let email = email.trim().trim_matches(['<', '>']).trim().to_lowercase();
        if !email.contains('@') || email.starts_with('@') || email.ends_with('@') {
            return None;
        }
        let (local, domain) = email.rsplit_once('@')?;
        if local.is_empty() || domain.is_empty() {
            return None;
        }
        Some(Address {
            canonical: canonicalize(local, domain),
            domain: domain.to_string(),
            email,
            display_name,
        })
    }
}

/// Splits `Some Name <addr@example.com>` into its two halves. Bare addresses
/// come back with no display name.
fn split_display_name(raw: &str) -> Option<(Option<String>, &str)> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    match raw.rfind('<') {
        Some(open) => {
            let close = raw[open..].find('>')? + open;
            let name = raw[..open].trim().trim_matches('"').trim();
            let name = if name.is_empty() {
                None
            } else {
                Some(name.to_string())
            };
            Some((name, &raw[open + 1..close]))
        }
        None => Some((None, raw)),
    }
}

/// Folds provider-specific address aliasing so trust survives it.
///
/// Only Gmail's rules are applied. Plus-addressing is common elsewhere but not
/// universal, and wrongly merging two distinct addresses would silently let a
/// stranger inherit someone else's trust — the one mistake this engine must
/// not make.
fn canonicalize(local: &str, domain: &str) -> String {
    if domain == "gmail.com" || domain == "googlemail.com" {
        let local = local.split('+').next().unwrap_or(local);
        let local: String = local.chars().filter(|c| *c != '.').collect();
        format!("{local}@gmail.com")
    } else {
        let local = local.split('+').next().unwrap_or(local);
        format!("{local}@{domain}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_display_name_and_address() {
        let a = Address::parse("John Smith <John@Example.com>").unwrap();
        assert_eq!(a.display_name.as_deref(), Some("John Smith"));
        assert_eq!(a.email, "john@example.com");
        assert_eq!(a.domain, "example.com");
    }

    #[test]
    fn parses_bare_address() {
        let a = Address::parse("  hello@acme.example ").unwrap();
        assert_eq!(a.display_name, None);
        assert_eq!(a.email, "hello@acme.example");
    }

    #[test]
    fn strips_quotes_around_display_name() {
        let a = Address::parse("\"Smith, John\" <john@example.com>").unwrap();
        assert_eq!(a.display_name.as_deref(), Some("Smith, John"));
    }

    #[test]
    fn gmail_dots_and_tags_fold_to_one_identity() {
        let tagged = Address::parse("j.smith+newsletter@gmail.com").unwrap();
        let plain = Address::parse("jsmith@gmail.com").unwrap();
        assert_eq!(tagged.canonical, plain.canonical);
        // The address as written is preserved for display and for replying.
        assert_eq!(tagged.email, "j.smith+newsletter@gmail.com");
    }

    #[test]
    fn googlemail_is_the_same_identity_as_gmail() {
        let a = Address::parse("jsmith@googlemail.com").unwrap();
        let b = Address::parse("jsmith@gmail.com").unwrap();
        assert_eq!(a.canonical, b.canonical);
    }

    #[test]
    fn dots_are_significant_outside_gmail() {
        let a = Address::parse("j.smith@example.com").unwrap();
        let b = Address::parse("jsmith@example.com").unwrap();
        assert_ne!(a.canonical, b.canonical);
    }

    #[test]
    fn rejects_malformed_addresses() {
        assert!(Address::parse("not-an-address").is_none());
        assert!(Address::parse("@example.com").is_none());
        assert!(Address::parse("john@").is_none());
        assert!(Address::parse("").is_none());
    }
}
