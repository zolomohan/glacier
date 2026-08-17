//! The Tauri command surface — everything the UI can ask for.
//!
//! The frontend never sees a token, a client secret, or a Gmail URL. It asks
//! for mail and issues decisions; all credentials stay on this side (§17).

use anyhow::{anyhow, Result};
use serde::Serialize;
use std::sync::{Arc, Mutex};
use tauri::Emitter;

use crate::auth::AuthClient;
use crate::db::{Db, MessageSummary, RuleEntry, SenderSummary, View};
use crate::gmail::{label, GmailClient, GATEKEEPER_LABEL};
use crate::model::{Address, GatekeeperMode, Placement, RuleStatus, SenderStatus};
use crate::sync::{Progress, SyncEngine, SyncReport};

/// Tauri needs errors it can serialise, and the UI needs a sentence rather
/// than a debug dump.
type CmdResult<T> = Result<T, String>;

fn fail<T>(e: anyhow::Error) -> CmdResult<T> {
    tracing::error!("{e:#}");
    Err(format!("{e:#}"))
}

pub struct Session {
    pub email: String,
    pub account_id: i64,
    pub gmail: Arc<GmailClient>,
}

pub struct AppState {
    pub db: Arc<Mutex<Db>>,
    pub auth: Arc<AuthClient>,
    pub session: tokio::sync::Mutex<Option<Arc<Session>>>,
}

impl AppState {
    pub fn new(db: Db, auth: AuthClient) -> AppState {
        AppState {
            db: Arc::new(Mutex::new(db)),
            auth: Arc::new(auth),
            session: tokio::sync::Mutex::new(None),
        }
    }

    async fn session(&self) -> Result<Arc<Session>> {
        if let Some(session) = self.session.lock().await.clone() {
            return Ok(session);
        }
        self.restore()
            .await?
            .ok_or_else(|| anyhow!("No account connected. Connect a Gmail account to continue."))
    }

    /// Reopens the last account without sending the user back through consent.
    ///
    /// Everything needed already survives a restart — the account row is in
    /// SQLite and the refresh token is in the keychain — so a launch only needs
    /// to trade the refresh token for an access token. Without this the app
    /// forgets who you are on every run despite holding valid credentials.
    ///
    /// Returns `Ok(None)` when there is nothing to restore or the saved
    /// credential has expired, which is the normal path back to the connect
    /// screen rather than an error to show.
    async fn restore(&self) -> Result<Option<Arc<Session>>> {
        let account = { self.db.lock().unwrap().active_account()? };
        let Some((account_id, email)) = account else {
            return Ok(None);
        };
        self.open(account_id, email).await
    }

    /// Makes one account the live session, trading its keychain refresh token
    /// for an access token.
    async fn open(&self, account_id: i64, email: String) -> Result<Option<Arc<Session>>> {
        let token = match self.auth.refresh(&email).await {
            Ok(token) => token,
            Err(e) => {
                // An expired or revoked refresh token is the seven-day Testing
                // expiry doing its job, not a fault worth surfacing loudly.
                tracing::info!("could not open {email}: {e:#}");
                return Ok(None);
            }
        };

        let gmail = Arc::new(GmailClient::new(email.clone(), self.auth.clone())?);
        gmail.set_access_token(token).await;

        {
            let db = self.db.lock().unwrap();
            db.set_active_account(&email)?;
        }

        let session = Arc::new(Session {
            email,
            account_id,
            gmail,
        });
        *self.session.lock().await = Some(session.clone());
        Ok(Some(session))
    }
}

#[derive(Debug, Serialize)]
pub struct AccountInfo {
    pub email: String,
    pub initial_sync_done: bool,
    pub is_active: bool,
}

#[derive(Debug, Default, Serialize)]
pub struct Counts {
    pub inbox: i64,
    pub inbox_unread: i64,
    pub gatekeeper: i64,
    pub spam: i64,
    pub trash: i64,
    pub drafts: i64,
    pub starred: i64,
}

// ---- account ----

#[tauri::command]
pub async fn connect_account(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> CmdResult<AccountInfo> {
    let auth = state.auth.clone();

    let connected = match auth
        .connect(|url| {
            // Tauri's opener hands the URL to the system browser. Google
            // refuses OAuth inside embedded webviews, and this keeps the user's
            // password out of our process entirely.
            open_url(&app, &url)
        })
        .await
    {
        Ok(c) => c,
        Err(e) => return fail(e),
    };

    let address = match Address::parse(&connected.email) {
        Some(a) => a,
        None => return Err("Google returned an address we couldn't parse".into()),
    };

    let account_id = {
        let db = state.db.lock().unwrap();
        match db.upsert_account(&address) {
            Ok(id) => id,
            Err(e) => return fail(e),
        }
    };

    let gmail = match GmailClient::new(connected.email.clone(), auth) {
        Ok(g) => Arc::new(g),
        Err(e) => return fail(e),
    };
    gmail.set_access_token(connected.access_token).await;

    *state.session.lock().await = Some(Arc::new(Session {
        email: connected.email.clone(),
        account_id,
        gmail,
    }));

    {
        let db = state.db.lock().unwrap();
        db.set_active_account(&connected.email).ok();
    }

    Ok(AccountInfo {
        email: connected.email,
        initial_sync_done: false,
        is_active: true,
    })
}

/// Every connected account, for the switcher.
#[tauri::command]
pub async fn list_accounts(state: tauri::State<'_, AppState>) -> CmdResult<Vec<AccountInfo>> {
    let active = state.session.lock().await.as_ref().map(|s| s.email.clone());
    let db = state.db.lock().unwrap();
    match db.list_accounts() {
        Ok(rows) => Ok(rows
            .into_iter()
            .map(|r| AccountInfo {
                is_active: Some(&r.email) == active.as_ref(),
                email: r.email,
                initial_sync_done: r.initial_sync_done,
            })
            .collect()),
        Err(e) => fail(e),
    }
}

/// Makes another connected account the live one.
#[tauri::command]
pub async fn switch_account(
    state: tauri::State<'_, AppState>,
    email: String,
) -> CmdResult<AccountInfo> {
    let account_id = {
        let db = state.db.lock().unwrap();
        match db.account_id_for(&email) {
            Ok(Some(id)) => id,
            Ok(None) => return Err(format!("{email} isn't connected.")),
            Err(e) => return fail(e),
        }
    };

    // Drop the old session first: leaving it in place while the new one is
    // opened would let a slow request finish against the previous mailbox and
    // write its results under the new account.
    *state.session.lock().await = None;

    match state.open(account_id, email.clone()).await {
        Ok(Some(_)) => Ok(AccountInfo {
            email,
            initial_sync_done: true,
            is_active: true,
        }),
        Ok(None) => Err(format!(
            "Your saved sign-in for {email} has expired. Connect it again."
        )),
        Err(e) => fail(e),
    }
}

/// Disconnects an account — the active one unless another is named.
#[tauri::command]
pub async fn disconnect_account(
    state: tauri::State<'_, AppState>,
    email: Option<String>,
) -> CmdResult<()> {
    let target = match email {
        Some(e) => e,
        None => match state.session.lock().await.as_ref() {
            Some(s) => s.email.clone(),
            None => return Ok(()),
        },
    };

    if let Err(e) = state.auth.disconnect(&target).await {
        return fail(e);
    }

    // Drop the local mirror too. "Disconnect" must not leave a copy of the
    // user's mail metadata behind (§16). Other accounts are untouched: every
    // cached row is scoped by account_id.
    {
        let db = state.db.lock().unwrap();
        if let Ok(Some(id)) = db.account_id_for(&target) {
            if let Err(e) = db.delete_account(id) {
                return fail(e);
            }
        }
    }

    let was_active = state
        .session
        .lock()
        .await
        .as_ref()
        .is_some_and(|s| s.email == target);
    if was_active {
        *state.session.lock().await = None;
        // Fall through to whatever account is left, so removing one of two
        // doesn't drop the user back to the connect screen.
        let _ = state.restore().await;
    }
    Ok(())
}

#[tauri::command]
pub async fn current_account(state: tauri::State<'_, AppState>) -> CmdResult<Option<AccountInfo>> {
    // The UI asks this on launch, so it is also where a saved account is picked
    // back up.
    let session = match state.session().await {
        Ok(s) => s,
        Err(_) => return Ok(None),
    };
    let db = state.db.lock().unwrap();
    let done: i64 = db
        .conn()
        .query_row(
            "SELECT initial_sync_done FROM accounts WHERE id = ?1",
            rusqlite::params![session.account_id],
            |r| r.get(0),
        )
        .unwrap_or(0);
    Ok(Some(AccountInfo {
        email: session.email.clone(),
        initial_sync_done: done == 1,
        is_active: true,
    }))
}

// ---- sync ----

/// Progress, tagged with the mailbox it belongs to.
///
/// A sync outlives an account switch by design — it captured its own session
/// and keeps writing to the right account — but its progress events would
/// otherwise render under whichever mailbox happens to be open, reporting one
/// inbox's numbers against another's name.
#[derive(Debug, Clone, Serialize)]
struct ProgressEvent {
    account: String,
    #[serde(flatten)]
    progress: Progress,
}

#[tauri::command]
pub async fn sync_now(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> CmdResult<SyncReport> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    // Cloned up front: from here on this sync belongs to *this* account, no
    // matter what the user switches to while it runs.
    let engine = SyncEngine::new(session.gmail.clone(), state.db.clone(), session.account_id);
    let account = session.email.clone();

    // Incremental first. It returns None when Gmail's history window has
    // rolled past our cursor, which is the signal to re-import in full.
    match engine.incremental_sync().await {
        Ok(Some(report)) => Ok(report),
        Ok(None) => {
            let emit = |progress: Progress| {
                let _ = app.emit(
                    "sync-progress",
                    ProgressEvent {
                        account: account.clone(),
                        progress,
                    },
                );
            };
            match engine.initial_sync(emit).await {
                Ok(report) => Ok(report),
                Err(e) => fail(e),
            }
        }
        Err(e) => fail(e),
    }
}

// ---- reading ----

#[tauri::command]
pub async fn list_messages(
    state: tauri::State<'_, AppState>,
    view: View,
    query: Option<String>,
    unread_only: Option<bool>,
    limit: Option<i64>,
    offset: Option<i64>,
) -> CmdResult<Vec<MessageSummary>> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let db = state.db.lock().unwrap();
    let query = query.filter(|q| !q.trim().is_empty());
    match db.list_messages(
        session.account_id,
        view,
        query.as_deref(),
        unread_only.unwrap_or(false),
        limit.unwrap_or(200),
        offset.unwrap_or(0),
    ) {
        Ok(rows) => Ok(rows),
        Err(e) => fail(e),
    }
}

#[tauri::command]
pub async fn counts(state: tauri::State<'_, AppState>) -> CmdResult<Counts> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let db = state.db.lock().unwrap();
    let id = session.account_id;
    let get = |v: View| db.view_count(id, v).unwrap_or(0);
    Ok(Counts {
        inbox: get(View::Inbox),
        inbox_unread: db.unread_count(id, View::Inbox).unwrap_or(0),
        gatekeeper: get(View::Gatekeeper),
        spam: get(View::Spam),
        trash: get(View::Trash),
        drafts: get(View::Drafts),
        starred: get(View::Starred),
    })
}

/// The Gatekeeper queue, grouped by sender (§3's signature screen).
#[tauri::command]
pub async fn list_gatekeeper_senders(
    state: tauri::State<'_, AppState>,
    limit: Option<i64>,
) -> CmdResult<Vec<SenderSummary>> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let db = state.db.lock().unwrap();
    match db.list_gatekeeper_senders(session.account_id, limit.unwrap_or(500)) {
        Ok(rows) => Ok(rows),
        Err(e) => fail(e),
    }
}

/// Senders reaching the inbox on inferred trust, with no rule of their own.
///
/// The answer to "this is in my inbox and I can't find it on any rules screen".
#[tauri::command]
pub async fn list_inbox_senders(
    state: tauri::State<'_, AppState>,
    limit: Option<i64>,
) -> CmdResult<Vec<SenderSummary>> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let db = state.db.lock().unwrap();
    match db.list_inbox_senders(session.account_id, limit.unwrap_or(500)) {
        Ok(rows) => Ok(rows),
        Err(e) => fail(e),
    }
}

/// Everyone the user has blocked, senders and domains alike.
#[tauri::command]
pub async fn list_blocked(state: tauri::State<'_, AppState>) -> CmdResult<Vec<RuleEntry>> {
    list_rules(state, RuleStatus::Blocked).await
}

/// Everyone the user has explicitly allowed.
///
/// Only explicit rules appear here. Senders trusted by inference — you wrote to
/// them, or they were already part of your mail life — are deliberately absent:
/// they aren't rules, and listing them would turn this into a directory of
/// everyone who has ever emailed you.
#[tauri::command]
pub async fn list_allowed(state: tauri::State<'_, AppState>) -> CmdResult<Vec<RuleEntry>> {
    list_rules(state, RuleStatus::Trusted).await
}

async fn list_rules(
    state: tauri::State<'_, AppState>,
    status: RuleStatus,
) -> CmdResult<Vec<RuleEntry>> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let db = state.db.lock().unwrap();
    match db.list_rules(session.account_id, status) {
        Ok(rows) => Ok(rows),
        Err(e) => fail(e),
    }
}

/// Everything one sender (or one domain) has sent, whatever became of it.
#[tauri::command]
pub async fn list_messages_from(
    state: tauri::State<'_, AppState>,
    target: String,
    whole_domain: bool,
    limit: Option<i64>,
) -> CmdResult<Vec<MessageSummary>> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let db = state.db.lock().unwrap();
    match db.list_messages_from(
        session.account_id,
        &target,
        whole_domain,
        limit.unwrap_or(200),
    ) {
        Ok(rows) => Ok(rows),
        Err(e) => fail(e),
    }
}

/// Lifts a block and puts the sender's mail back in the inbox.
///
/// Distinct from `clear_rule`, which only drops the rule and leaves the mail
/// archived. Unblocking someone you want to hear from again should restore what
/// they sent, not just stop hiding what comes next.
#[tauri::command]
pub async fn unblock(
    state: tauri::State<'_, AppState>,
    target: String,
    whole_domain: bool,
    restore: bool,
) -> CmdResult<usize> {
    if !restore {
        clear_rule(state, target, whole_domain).await?;
        return Ok(0);
    }
    let decision = if whole_domain {
        Decision::AllowDomain
    } else {
        Decision::AllowSender
    };
    // A domain rule is keyed on the domain, but `decide` takes an address, so
    // give it one that parses and carries the right domain.
    let email = if whole_domain {
        format!("someone@{target}")
    } else {
        target
    };
    decide(state, decision, &email, false).await
}

/// A message body in whichever forms the sender provided.
#[derive(Debug, Default, Serialize)]
pub struct MessageBody {
    pub html: Option<String>,
    pub text: Option<String>,
}

/// The full message body, fetched on demand rather than cached.
///
/// Bodies are the bulk of a mailbox and none of the gatekeeper's business, so
/// they're never stored locally (§16).
///
/// Both parts are returned rather than one: marketing mail is frequently
/// HTML-only, correspondence is frequently text-only, and the renderer needs to
/// know which it got instead of guessing from the string.
#[tauri::command]
pub async fn get_message_body(
    state: tauri::State<'_, AppState>,
    message_id: String,
) -> CmdResult<MessageBody> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let message = match session.gmail.get_message_full(&message_id).await {
        Ok(m) => m,
        Err(e) => return fail(e),
    };

    let html = extract_part(&message, "text/html");
    let text = extract_part(&message, "text/plain");
    if html.is_none() && text.is_none() {
        // Better the snippet than an empty pane.
        return Ok(MessageBody {
            html: None,
            text: Some(message.snippet.clone()),
        });
    }
    Ok(MessageBody { html, text })
}

// ---- gatekeeper decisions ----

/// What a block would move, so the UI can ask before it moves it.
#[derive(Debug, Serialize)]
pub struct BlockPreview {
    /// Messages already gated — these move regardless.
    pub queued: i64,
    /// Messages sitting in the inbox right now. Non-zero means the user
    /// previously allowed this sender, and blocking would pull delivered mail
    /// back out. That is worth asking about rather than just doing.
    pub in_inbox: i64,
}

#[tauri::command]
pub async fn preview_block(
    state: tauri::State<'_, AppState>,
    email: String,
    whole_domain: bool,
) -> CmdResult<BlockPreview> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let Some(address) = Address::parse(&email) else {
        return Err(format!("{email} isn't an address we can make a rule for"));
    };
    let db = state.db.lock().unwrap();
    let id = session.account_id;
    let result = if whole_domain {
        (
            db.count_queued_from_domain(id, &address.domain),
            db.count_inbox_from_domain(id, &address.domain),
        )
    } else {
        (
            db.count_queued_from_sender(id, &address.canonical),
            db.count_inbox_from_sender(id, &address.canonical),
        )
    };
    match result {
        (Ok(queued), Ok(in_inbox)) => Ok(BlockPreview { queued, in_inbox }),
        (Err(e), _) | (_, Err(e)) => fail(e),
    }
}

#[tauri::command]
pub async fn allow_sender(
    state: tauri::State<'_, AppState>,
    email: String,
) -> CmdResult<usize> {
    decide(state, Decision::AllowSender, &email, false).await
}

/// `sweep_inbox` pulls already-delivered mail back out too. The UI asks first
/// whenever `preview_block` reports anything in the inbox.
#[tauri::command]
pub async fn block_sender(
    state: tauri::State<'_, AppState>,
    email: String,
    sweep_inbox: Option<bool>,
) -> CmdResult<usize> {
    decide(state, Decision::BlockSender, &email, sweep_inbox.unwrap_or(false)).await
}

#[tauri::command]
pub async fn allow_domain(state: tauri::State<'_, AppState>, email: String) -> CmdResult<usize> {
    decide(state, Decision::AllowDomain, &email, false).await
}

#[tauri::command]
pub async fn block_domain(
    state: tauri::State<'_, AppState>,
    email: String,
    sweep_inbox: Option<bool>,
) -> CmdResult<usize> {
    decide(state, Decision::BlockDomain, &email, sweep_inbox.unwrap_or(false)).await
}

/// Returns a sender or domain to undecided (§10 — trust should be revisable).
#[tauri::command]
pub async fn clear_rule(
    state: tauri::State<'_, AppState>,
    email: String,
    whole_domain: bool,
) -> CmdResult<()> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let Some(address) = Address::parse(&email) else {
        return Err(format!("{email} isn't an address we can make a rule for"));
    };
    let db = state.db.lock().unwrap();
    let result = if whole_domain {
        db.clear_domain_rule(session.account_id, &address.domain)
    } else {
        db.clear_sender_rule(session.account_id, &address)
    };
    result.or_else(fail)
}

/// Undoes the decision just made: drops the rule *and* puts the mail back.
///
/// `clear_rule` deliberately leaves mail where it is — a rule and the filing it
/// produced are separate things, and months later the user means only the rule.
/// The Undo on a decision toast means the opposite: nothing should have
/// happened. Blocking from the queue moves gated mail and inbox mail in the same
/// sweep, so each message goes back to its own previous placement rather than
/// all of them landing in one pile.
#[tauri::command]
pub async fn undo_decision(
    state: tauri::State<'_, AppState>,
    email: String,
    whole_domain: bool,
) -> CmdResult<usize> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let Some(address) = Address::parse(&email) else {
        return Err(format!("{email} isn't an address we can make a rule for"));
    };

    let moved = {
        let db = state.db.lock().unwrap();
        let id = session.account_id;
        let cleared = if whole_domain {
            db.clear_domain_rule(id, &address.domain)
        } else {
            db.clear_sender_rule(id, &address)
        };
        if let Err(e) = cleared {
            return fail(e);
        }
        match db.moved_by_decision(id, &address, whole_domain) {
            Ok(rows) => rows,
            Err(e) => return fail(e),
        }
    };

    if moved.is_empty() {
        return Ok(0);
    }

    // Split by where each message is going, so Gmail is told once per direction
    // rather than once per message.
    let (to_inbox, to_queue): (Vec<_>, Vec<_>) = moved
        .iter()
        .partition(|(_, placement)| *placement == Placement::Inbox);
    let ids = |rows: &[&(String, Placement)]| -> Vec<String> {
        rows.iter().map(|(id, _)| id.clone()).collect()
    };

    let gatekeeper_label = match session.gmail.ensure_gatekeeper_label().await {
        Ok(id) => id,
        Err(e) => return fail(e),
    };

    if !to_inbox.is_empty() {
        let result = session
            .gmail
            .batch_modify(&ids(&to_inbox), &[label::INBOX], &[&gatekeeper_label])
            .await;
        if let Err(e) = result {
            return fail(e);
        }
    }
    if !to_queue.is_empty() {
        let result = session
            .gmail
            .batch_modify(&ids(&to_queue), &[&gatekeeper_label], &[label::INBOX])
            .await;
        if let Err(e) = result {
            return fail(e);
        }
    }

    {
        let db = state.db.lock().unwrap();
        for (id, placement) in &moved {
            let _ = db.restore_placement(session.account_id, id, *placement);
        }
    }

    Ok(moved.len())
}

#[derive(Clone, Copy)]
enum Decision {
    AllowSender,
    BlockSender,
    AllowDomain,
    BlockDomain,
}

/// Applies a queue decision and re-files everything it affects.
///
/// The point of allowing a sender is that their *waiting* mail appears, not
/// just their future mail — so this moves the already-gated messages back into
/// the inbox in Gmail as well as locally.
async fn decide(
    state: tauri::State<'_, AppState>,
    decision: Decision,
    email: &str,
    sweep_inbox: bool,
) -> CmdResult<usize> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let Some(address) = Address::parse(email) else {
        return Err(format!("{email} isn't an address we can make a rule for"));
    };

    let affected: Vec<String> = {
        let db = state.db.lock().unwrap();
        let id = session.account_id;
        let result = match decision {
            Decision::AllowSender => db
                .set_sender_status(id, &address, SenderStatus::Trusted)
                .map(|_| ()),
            Decision::BlockSender => db
                .set_sender_status(id, &address, SenderStatus::Blocked)
                .map(|_| ()),
            // Domain rules are stored on the registrable domain, so allowing
            // a brand covers every subdomain it sends from.
            Decision::AllowDomain => db.set_domain_rule(id, &address.domain, RuleStatus::Trusted),
            Decision::BlockDomain => db.set_domain_rule(id, &address.domain, RuleStatus::Blocked),
        };
        if let Err(e) = result {
            return fail(e);
        }
        match affected_messages(&db, id, &address, decision, sweep_inbox) {
            Ok(ids) => ids,
            Err(e) => return fail(e),
        }
    };

    if affected.is_empty() {
        return Ok(0);
    }

    let allowing = matches!(decision, Decision::AllowSender | Decision::AllowDomain);
    let gatekeeper_label = match session.gmail.ensure_gatekeeper_label().await {
        Ok(id) => id,
        Err(e) => return fail(e),
    };

    let result = if allowing {
        session
            .gmail
            .batch_modify(&affected, &[label::INBOX], &[&gatekeeper_label])
            .await
    } else {
        session
            .gmail
            .batch_modify(&affected, &[&gatekeeper_label], &[label::INBOX])
            .await
    };
    if let Err(e) = result {
        return fail(e);
    }

    {
        let db = state.db.lock().unwrap();
        let placement = if allowing {
            Placement::Inbox
        } else {
            Placement::Blocked
        };
        for id in &affected {
            let _ = db.move_by_decision(session.account_id, id, placement);
        }
        let _ = db.record_decision(
            session.account_id,
            None,
            None,
            match decision {
                Decision::AllowSender => "allow_sender",
                Decision::BlockSender => "block_sender",
                Decision::AllowDomain => "allow_domain",
                Decision::BlockDomain => "block_domain",
            },
        );
    }

    Ok(affected.len())
}

/// The gated messages a decision should re-file.
fn affected_messages(
    db: &Db,
    account_id: i64,
    address: &Address,
    decision: Decision,
    sweep_inbox: bool,
) -> Result<Vec<String>> {
    // Allowing only ever pulls mail *out* of the queue, so it never needs to
    // touch what is already delivered. Blocking optionally reaches into the
    // inbox as well, but only when the user has said so.
    let placements = if sweep_inbox {
        "('gatekeeper', 'blocked', 'inbox')"
    } else {
        "('gatekeeper', 'blocked')"
    };
    let (sql, param) = match decision {
        Decision::AllowSender | Decision::BlockSender => (
            format!(
                "SELECT m.gmail_message_id FROM messages m
                 JOIN senders s ON s.id = m.sender_id
                 WHERE m.account_id = ?1 AND s.canonical = ?2
                   AND m.placement IN {placements}"
            ),
            address.canonical.clone(),
        ),
        // Matches the domain and everything under it, mirroring how the rule
        // itself is evaluated.
        Decision::AllowDomain | Decision::BlockDomain => (
            format!(
                "SELECT m.gmail_message_id FROM messages m
                 JOIN senders s ON s.id = m.sender_id
                 WHERE m.account_id = ?1
                   AND (s.domain = ?2 OR s.domain LIKE '%.' || ?2)
                   AND m.placement IN {placements}"
            ),
            address.domain.clone(),
        ),
    };
    let mut stmt = db.conn().prepare(&sql)?;
    let ids = stmt
        .query_map(rusqlite::params![account_id, param], |r| {
            r.get::<_, String>(0)
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ids)
}

// ---- message actions ----

#[tauri::command]
pub async fn archive_message(
    state: tauri::State<'_, AppState>,
    message_id: String,
) -> CmdResult<()> {
    modify(state, &message_id, &[], &[label::INBOX]).await
}

#[tauri::command]
pub async fn trash_message(state: tauri::State<'_, AppState>, message_id: String) -> CmdResult<()> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    match session.gmail.trash(&message_id).await {
        Ok(()) => Ok(()),
        Err(e) => fail(e),
    }
}

#[tauri::command]
pub async fn mark_spam(state: tauri::State<'_, AppState>, message_id: String) -> CmdResult<()> {
    modify(state, &message_id, &[label::SPAM], &[label::INBOX]).await
}

#[tauri::command]
pub async fn set_read(
    state: tauri::State<'_, AppState>,
    message_id: String,
    read: bool,
) -> CmdResult<()> {
    if read {
        modify(state, &message_id, &[], &[label::UNREAD]).await
    } else {
        modify(state, &message_id, &[label::UNREAD], &[]).await
    }
}

#[tauri::command]
pub async fn set_starred(
    state: tauri::State<'_, AppState>,
    message_id: String,
    starred: bool,
) -> CmdResult<()> {
    if starred {
        modify(state, &message_id, &[label::STARRED], &[]).await
    } else {
        modify(state, &message_id, &[], &[label::STARRED]).await
    }
}

async fn modify(
    state: tauri::State<'_, AppState>,
    message_id: &str,
    add: &[&str],
    remove: &[&str],
) -> CmdResult<()> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    match session.gmail.modify_message(message_id, add, remove).await {
        Ok(_) => Ok(()),
        Err(e) => fail(e),
    }
}

// ---- composing ----

/// Replies to a message, in its thread.
///
/// The trust side-effect is the point of §4 rule 1 and §11: replying to a
/// stranger trusts them immediately, and pulls the rest of the conversation out
/// of the queue with them. Gmail is told the thread id and the RFC 5322
/// `In-Reply-To`/`References` headers, without which mail clients on the other
/// end start a fresh thread.
#[tauri::command]
pub async fn reply(
    state: tauri::State<'_, AppState>,
    message_id: String,
    body: String,
) -> CmdResult<()> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };

    // Re-fetch rather than trusting the cache: we need Message-ID and
    // References, which the metadata sync doesn't keep.
    let original = match session.gmail.get_message_full(&message_id).await {
        Ok(m) => m,
        Err(e) => return fail(e),
    };
    let Some(to) = original.from_address() else {
        return Err("That message has no reply address.".into());
    };

    let subject = original.subject().unwrap_or("");
    let subject = if subject.to_lowercase().starts_with("re:") {
        subject.to_string()
    } else {
        format!("Re: {subject}")
    };

    let mut headers = vec![
        format!("To: {}", to.email),
        format!("From: {}", session.email),
        format!("Subject: {subject}"),
        "MIME-Version: 1.0".to_string(),
        "Content-Type: text/plain; charset=UTF-8".to_string(),
    ];
    if let Some(id) = original.header("Message-ID") {
        headers.push(format!("In-Reply-To: {id}"));
        // References accumulates the whole chain, so appending keeps deep
        // threads intact rather than restarting them at this message.
        let refs = match original.header("References") {
            Some(existing) => format!("{existing} {id}"),
            None => id.to_string(),
        };
        headers.push(format!("References: {refs}"));
    }

    let raw = format!("{}\r\n\r\n{}", headers.join("\r\n"), body);
    let encoded = {
        use base64::engine::general_purpose::URL_SAFE_NO_PAD;
        use base64::Engine as _;
        URL_SAFE_NO_PAD.encode(raw)
    };

    if let Err(e) = session
        .gmail
        .send_message(&encoded, Some(&original.thread_id))
        .await
    {
        return fail(e);
    }

    {
        let db = state.db.lock().unwrap();
        let id = session.account_id;
        // Writing to someone is the strongest trust signal there is, so record
        // it before anything else can re-gate them.
        let _ = db.record_sent_to(id, &to, crate::db::now_ms());
        let _ = db.set_sender_status(id, &to, SenderStatus::Trusted);
        let _ = db.accept_thread(id, &original.thread_id);
    }

    // Anything of theirs still waiting in the queue belongs in the inbox now.
    let _ = decide(state, Decision::AllowSender, &to.email, false).await;
    Ok(())
}

// ---- spam ----

/// Permanently deletes everything in Spam (§5).
///
/// Irreversible, and deliberately not automatic: the caller is the explicit
/// "Clean Spam" button, and `confirmed_count` must match what the user was
/// shown. If new spam arrived since they looked, this refuses rather than
/// deleting more than they agreed to.
#[tauri::command]
pub async fn clean_spam(
    state: tauri::State<'_, AppState>,
    confirmed_count: i64,
) -> CmdResult<usize> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };

    let mut ids = Vec::new();
    let mut page_token = None;
    loop {
        let page = match session
            .gmail
            .list_messages(None, &[label::SPAM], page_token.as_deref(), 500)
            .await
        {
            Ok(p) => p,
            Err(e) => return fail(e),
        };
        ids.extend(page.messages.into_iter().map(|m| m.id));
        match page.next_page_token {
            Some(t) => page_token = Some(t),
            None => break,
        }
    }

    if ids.len() as i64 != confirmed_count {
        return Err(format!(
            "Spam now holds {} messages, not the {confirmed_count} you confirmed. \
             Nothing was deleted — take another look.",
            ids.len()
        ));
    }

    match session.gmail.batch_delete(&ids).await {
        Ok(()) => {
            let db = state.db.lock().unwrap();
            for id in &ids {
                let _ = db.conn().execute(
                    "DELETE FROM messages WHERE account_id = ?1 AND gmail_message_id = ?2",
                    rusqlite::params![session.account_id, id],
                );
            }
            Ok(ids.len())
        }
        Err(e) => fail(e),
    }
}

// ---- settings ----

#[tauri::command]
pub async fn get_gatekeeper_mode(state: tauri::State<'_, AppState>) -> CmdResult<GatekeeperMode> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let db = state.db.lock().unwrap();
    db.gatekeeper_mode(session.account_id).or_else(fail)
}

#[tauri::command]
pub async fn set_gatekeeper_mode(
    state: tauri::State<'_, AppState>,
    mode: GatekeeperMode,
) -> CmdResult<()> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let db = state.db.lock().unwrap();
    db.set_gatekeeper_mode(session.account_id, mode).or_else(fail)
}

// ---- helpers ----

fn open_url(app: &tauri::AppHandle, url: &str) -> Result<()> {
    tauri_plugin_opener::OpenerExt::opener(app)
        .open_url(url, None::<&str>)
        .map_err(|e| anyhow!("couldn't open the browser: {e}"))
}

/// Finds the first part of a given MIME type anywhere in the tree.
fn extract_part(m: &crate::gmail::Message, want: &str) -> Option<String> {
    fn walk(p: &crate::gmail::Payload, want: &str) -> Option<String> {
        if p.mime_type.as_deref() == Some(want) {
            if let Some(data) = p.body.as_ref().and_then(|b| b.data.as_ref()) {
                if let Some(decoded) = decode_base64url(data) {
                    if !decoded.trim().is_empty() {
                        return Some(decoded);
                    }
                }
            }
        }
        p.parts.iter().find_map(|part| walk(part, want))
    }
    walk(m.payload.as_ref()?, want)
}

fn decode_base64url(data: &str) -> Option<String> {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine as _;
    // Gmail pads inconsistently, so strip padding and use the no-pad decoder.
    let cleaned: String = data.chars().filter(|c| !c.is_whitespace() && *c != '=').collect();
    let bytes = URL_SAFE_NO_PAD.decode(cleaned).ok()?;
    // Mail still arrives in Latin-1 and friends. Lossy beats dropping the body
    // entirely over one bad byte.
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// The label name shown in Settings, so the UI and Gmail agree on what it's
/// called.
pub fn gatekeeper_label_name() -> &'static str {
    GATEKEEPER_LABEL
}
