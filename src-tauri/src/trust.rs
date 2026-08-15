//! The gatekeeper decision engine.
//!
//! This module is deliberately pure: it takes a bag of facts the database has
//! already looked up and returns a placement plus the reason for it. No I/O, no
//! clock, no Gmail. That keeps the product's one non-obvious behaviour fully
//! covered by unit tests, and makes "why is this email here?" answerable by
//! reading a single function.

use crate::model::{Address, GatekeeperMode, Placement, Reason, RuleStatus, SenderStatus};

/// Everything known about a message's sender at the moment it is classified.
///
/// Note what is *not* here: any address lifted from a forwarded message's body
/// or embedded headers. Trust follows the actual `From` of the message that was
/// delivered, so forwarding a stranger's mail to yourself never trusts the
/// stranger (§11).
#[derive(Debug, Clone)]
pub struct SenderFacts {
    pub address: Address,
    /// `List-Id` header, when the message arrived through a mailing list.
    pub list_id: Option<String>,
    /// The message is from one of the user's own addresses or aliases.
    pub is_own_address: bool,
    /// An explicit decision the user made about this exact address.
    /// `Unknown` means a sender row exists but the user has not decided.
    pub sender_status: SenderStatus,
    /// A rule on the sender's domain (§4 rules 4 and 6).
    pub domain_rule: Option<RuleStatus>,
    /// A rule on the mailing list the message arrived through (§11).
    pub list_rule: Option<RuleStatus>,
    /// The user has previously sent mail to this address (§4 rule 1).
    pub user_sent_to: bool,
    /// The user has previously received mail from this sender that was not
    /// itself gated (§4 rule 2).
    pub seen_before: bool,
    /// The conversation this belongs to was already let through (§11).
    pub thread_accepted: bool,
}

impl SenderFacts {
    /// Facts for a sender nothing is known about — the starting point in tests
    /// and the shape the database fills in.
    pub fn unknown(address: Address) -> Self {
        SenderFacts {
            address,
            list_id: None,
            is_own_address: false,
            sender_status: SenderStatus::Unknown,
            domain_rule: None,
            list_rule: None,
            user_sent_to: false,
            seen_before: false,
            thread_accepted: false,
        }
    }
}

/// Where a message goes, and the sentence explaining it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    pub placement: Placement,
    pub reason: Reason,
}

impl Decision {
    fn new(placement: Placement, reason: Reason) -> Self {
        Decision { placement, reason }
    }

    /// Plain-language explanation for the UI (§10).
    pub fn explain(&self, facts: &SenderFacts) -> String {
        self.reason.explain(&facts.address.email)
    }
}

/// Classify one message.
///
/// Precedence, most specific first:
///
/// 1. The user's own mail always gets through.
/// 2. An explicit rule on the exact address — in either direction.
/// 3. A rule on the mailing list.
/// 4. A rule on the domain.
/// 5. Gatekeeper mode (`Off` stops here; blocks above still apply).
/// 6. Inferred trust: sent-to, then live conversation, then seen-before.
/// 7. Otherwise it's a stranger, so it knocks.
///
/// The narrower rule always beats the broader one, so blocking
/// `spam@company.com` works even while `@company.com` is trusted, and trusting
/// one person at a blocked domain works too.
pub fn decide(facts: &SenderFacts, mode: GatekeeperMode) -> Decision {
    if facts.is_own_address {
        return Decision::new(Placement::Inbox, Reason::OwnAddress);
    }

    match facts.sender_status {
        SenderStatus::Blocked => return Decision::new(Placement::Blocked, Reason::SenderRule),
        SenderStatus::Trusted => return Decision::new(Placement::Inbox, Reason::SenderRule),
        SenderStatus::Unknown => {}
    }

    if let (Some(rule), Some(list_id)) = (facts.list_rule, facts.list_id.as_ref()) {
        let reason = Reason::ListRule {
            list_id: list_id.clone(),
        };
        return match rule {
            RuleStatus::Blocked => Decision::new(Placement::Blocked, reason),
            RuleStatus::Trusted => Decision::new(Placement::Inbox, reason),
        };
    }

    if let Some(rule) = facts.domain_rule {
        let reason = Reason::DomainRule {
            domain: facts.address.domain.clone(),
        };
        return match rule {
            RuleStatus::Blocked => Decision::new(Placement::Blocked, reason),
            RuleStatus::Trusted => Decision::new(Placement::Inbox, reason),
        };
    }

    if mode == GatekeeperMode::Off {
        return Decision::new(Placement::Inbox, Reason::GatekeeperOff);
    }

    // Rule 1: you started the conversation, so they're in.
    if facts.user_sent_to {
        return Decision::new(Placement::Inbox, Reason::UserSentTo);
    }

    // §11: once a conversation is accepted it stays visible, so a thread never
    // fragments across two screens mid-exchange.
    if facts.thread_accepted {
        return Decision::new(Placement::Inbox, Reason::ThreadAccepted);
    }

    // Rule 2: don't re-gate someone already part of the user's mail life.
    // Strict mode wants explicit trust instead, so it declines this shortcut.
    if facts.seen_before && mode == GatekeeperMode::Balanced {
        return Decision::new(Placement::Inbox, Reason::SeenBefore);
    }

    // Rule 3: a stranger knocks.
    Decision::new(Placement::Gatekeeper, Reason::FirstContact)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts(raw: &str) -> SenderFacts {
        SenderFacts::unknown(Address::parse(raw).expect("valid test address"))
    }

    fn balanced(f: &SenderFacts) -> Placement {
        decide(f, GatekeeperMode::Balanced).placement
    }

    fn strict(f: &SenderFacts) -> Placement {
        decide(f, GatekeeperMode::Strict).placement
    }

    // ---- §4 Rule 1: existing conversation ----

    #[test]
    fn rule1_sender_the_user_has_written_to_is_trusted() {
        let mut f = facts("john@example.com");
        f.user_sent_to = true;
        let d = decide(&f, GatekeeperMode::Balanced);
        assert_eq!(d.placement, Placement::Inbox);
        assert_eq!(d.reason, Reason::UserSentTo);
        // Holds in strict mode too — the user started it.
        assert_eq!(strict(&f), Placement::Inbox);
    }

    // ---- §4 Rule 2: previously received sender ----

    #[test]
    fn rule2_known_sender_is_not_re_gated() {
        let mut f = facts("john@example.com");
        f.seen_before = true;
        let d = decide(&f, GatekeeperMode::Balanced);
        assert_eq!(d.placement, Placement::Inbox);
        assert_eq!(d.reason, Reason::SeenBefore);
    }

    #[test]
    fn rule2_does_not_apply_in_strict_mode() {
        let mut f = facts("john@example.com");
        f.seen_before = true;
        // Strict wants explicit trust, so merely having appeared before is not
        // enough to reach the inbox.
        assert_eq!(strict(&f), Placement::Gatekeeper);
    }

    // ---- §4 Rule 3: new sender ----

    #[test]
    fn rule3_first_contact_goes_to_the_queue() {
        let f = facts("John Smith <john@example.com>");
        let d = decide(&f, GatekeeperMode::Balanced);
        assert_eq!(d.placement, Placement::Gatekeeper);
        assert_eq!(d.reason, Reason::FirstContact);
        assert_eq!(
            d.explain(&f),
            "You've never exchanged email with john@example.com."
        );
    }

    // ---- §4 Rules 4 and 6: domain rules ----

    #[test]
    fn rule4_trusted_domain_bypasses_the_queue() {
        let mut f = facts("notifications@github.com");
        f.domain_rule = Some(RuleStatus::Trusted);
        let d = decide(&f, GatekeeperMode::Balanced);
        assert_eq!(d.placement, Placement::Inbox);
        assert_eq!(
            d.reason,
            Reason::DomainRule {
                domain: "github.com".into()
            }
        );
    }

    #[test]
    fn rule6_blocked_domain_is_blocked() {
        let mut f = facts("anyone@example-spam.com");
        f.domain_rule = Some(RuleStatus::Blocked);
        assert_eq!(balanced(&f), Placement::Blocked);
    }

    // ---- §4 Rule 5: sender block ----

    #[test]
    fn rule5_blocked_sender_is_blocked() {
        let mut f = facts("spam@example.com");
        f.sender_status = SenderStatus::Blocked;
        let d = decide(&f, GatekeeperMode::Balanced);
        assert_eq!(d.placement, Placement::Blocked);
        assert_eq!(d.reason, Reason::SenderRule);
    }

    // ---- Precedence: the narrower rule wins ----

    #[test]
    fn blocked_sender_beats_a_trusted_domain() {
        let mut f = facts("spam@company.com");
        f.sender_status = SenderStatus::Blocked;
        f.domain_rule = Some(RuleStatus::Trusted);
        assert_eq!(balanced(&f), Placement::Blocked);
    }

    #[test]
    fn trusted_sender_beats_a_blocked_domain() {
        let mut f = facts("friend@company.com");
        f.sender_status = SenderStatus::Trusted;
        f.domain_rule = Some(RuleStatus::Blocked);
        assert_eq!(balanced(&f), Placement::Inbox);
    }

    #[test]
    fn list_rule_beats_a_domain_rule() {
        let mut f = facts("bounce-1234@mailer.example.com");
        f.list_id = Some("rust-users.example.com".into());
        f.list_rule = Some(RuleStatus::Trusted);
        f.domain_rule = Some(RuleStatus::Blocked);
        assert_eq!(balanced(&f), Placement::Inbox);
    }

    #[test]
    fn a_block_still_applies_when_inferred_trust_exists() {
        // Blocking is an explicit, deliberate act. Having once written to
        // someone must not quietly undo it.
        let mut f = facts("ex@example.com");
        f.sender_status = SenderStatus::Blocked;
        f.user_sent_to = true;
        f.seen_before = true;
        f.thread_accepted = true;
        assert_eq!(balanced(&f), Placement::Blocked);
    }

    // ---- §14 modes ----

    #[test]
    fn off_lets_strangers_through() {
        let f = facts("stranger@example.com");
        let d = decide(&f, GatekeeperMode::Off);
        assert_eq!(d.placement, Placement::Inbox);
        assert_eq!(d.reason, Reason::GatekeeperOff);
    }

    #[test]
    fn off_still_honours_explicit_blocks() {
        // Turning the gatekeeper off relaxes *gating*. It is not an amnesty for
        // senders the user deliberately blocked.
        let mut sender = facts("spam@example.com");
        sender.sender_status = SenderStatus::Blocked;
        assert_eq!(decide(&sender, GatekeeperMode::Off).placement, Placement::Blocked);

        let mut domain = facts("anyone@example-spam.com");
        domain.domain_rule = Some(RuleStatus::Blocked);
        assert_eq!(decide(&domain, GatekeeperMode::Off).placement, Placement::Blocked);
    }

    // ---- §11 edge cases ----

    #[test]
    fn accepted_thread_stays_visible() {
        let mut f = facts("colleague@example.com");
        f.thread_accepted = true;
        let d = decide(&f, GatekeeperMode::Strict);
        assert_eq!(d.placement, Placement::Inbox);
        assert_eq!(d.reason, Reason::ThreadAccepted);
    }

    #[test]
    fn no_reply_addresses_follow_the_normal_rules() {
        let f = facts("no-reply@example.com");
        assert_eq!(balanced(&f), Placement::Gatekeeper);

        let mut trusted = facts("no-reply@example.com");
        trusted.domain_rule = Some(RuleStatus::Trusted);
        assert_eq!(balanced(&trusted), Placement::Inbox);
    }

    #[test]
    fn a_list_rule_without_a_list_id_is_ignored() {
        // Guards against a stale rule leaking onto direct mail from the same
        // address once it stops arriving through the list.
        let mut f = facts("someone@example.com");
        f.list_rule = Some(RuleStatus::Trusted);
        f.list_id = None;
        assert_eq!(balanced(&f), Placement::Gatekeeper);
    }

    #[test]
    fn own_mail_always_gets_through() {
        let mut f = facts("me@gmail.com");
        f.is_own_address = true;
        let d = decide(&f, GatekeeperMode::Strict);
        assert_eq!(d.placement, Placement::Inbox);
        assert_eq!(d.reason, Reason::OwnAddress);
    }

    #[test]
    fn explanations_name_the_sender_or_the_rule() {
        let mut f = facts("hello@acme.example");
        f.domain_rule = Some(RuleStatus::Trusted);
        let d = decide(&f, GatekeeperMode::Balanced);
        assert_eq!(d.explain(&f), "You set a rule for @acme.example.");
    }
}
