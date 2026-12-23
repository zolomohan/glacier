//! The Tauri command surface — everything the UI can ask for.
//!
//! The frontend never sees a token, a client secret, or a Gmail URL. It asks
//! for mail and issues decisions; all credentials stay on this side (§17).

use anyhow::{anyhow, bail, Result};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};

use crate::auth::AuthClient;
use crate::db::{Db, Folder, MessageSummary, RuleEntry, SenderSummary, View};
use crate::gmail::{label, GmailClient, GATEKEEPER_LABEL};
use crate::icloud::{IcloudClient, PasswordStore};
use crate::mail::{is_signed_out, MailClient, Provider};
use crate::model::{Address, GatekeeperMode, Placement, RuleStatus, SenderStatus};
use crate::sync::{Progress, SyncEngine, SyncReport};

/// Tauri needs errors it can serialise, and the UI needs a sentence rather
/// than a debug dump.
type CmdResult<T> = Result<T, String>;

fn fail<T>(e: anyhow::Error) -> CmdResult<T> {
    tracing::error!("{e:#}");
    Err(format!("{e:#}"))
}

/// One connected account, open and ready to use.
pub struct Session {
    pub email: String,
    pub account_id: i64,
    pub mail: Arc<MailClient>,
    /// The saved sign-in was refused. The mail already here stays readable;
    /// the UI asks for a new sign-in.
    signed_out: AtomicBool,
    /// Held by a sync, so two of the same account take turns.
    syncing: tokio::sync::Mutex<()>,
    profile_fetched: AtomicBool,
}

impl Session {
    fn new(email: String, account_id: i64, mail: MailClient) -> Arc<Session> {
        Arc::new(Session {
            email,
            account_id,
            mail: Arc::new(mail),
            signed_out: AtomicBool::new(false),
            syncing: tokio::sync::Mutex::new(()),
            profile_fetched: AtomicBool::new(false),
        })
    }
}

tokio::task_local! {
    /// The account a longer piece of work began with. `AppState::session`
    /// answers with this one, so a chat or a reply still running when the user
    /// switches accounts can't carry on in the other mailbox.
    static ACTING: Arc<Session>;
}

/// Runs `work` as `session`'s account, whichever one is on screen.
pub(crate) async fn acting_as<T>(session: Arc<Session>, work: impl std::future::Future<Output = T>) -> T {
    ACTING.scope(session, work).await
}

/// How an email in another account than the one on screen is named, wherever
/// the app and Claude pass emails around. Its own id isn't enough: a mailing
/// that reached two iCloud accounts has the same one in both.
pub(crate) fn email_ref(account_id: i64, id: &str) -> String {
    format!("{account_id}:{id}")
}

/// An email's account, if the reference names one, and its own id.
pub(crate) fn split_ref(email: &str) -> (Option<i64>, &str) {
    match email.split_once(':') {
        Some((account, id)) if account.parse::<i64>().is_ok() => (account.parse().ok(), id),
        _ => (None, email),
    }
}

pub struct AppState {
    pub db: Arc<Mutex<Db>>,
    pub auth: Arc<AuthClient>,
    /// Every account opened since launch. Each is opened once and kept, which
    /// is also what keeps the Keychain from being asked for it again.
    open: tokio::sync::Mutex<Sessions>,
    /// Told when the user gives up on a sign-in waiting in their browser.
    connect_cancelled: tokio::sync::Notify,
}

#[derive(Default)]
struct Sessions {
    by_account: HashMap<i64, Arc<Session>>,
    /// The account on screen.
    active: Option<i64>,
}

impl AppState {
    pub fn new(db: Db, auth: AuthClient) -> AppState {
        AppState {
            db: Arc::new(Mutex::new(db)),
            auth: Arc::new(auth),
            open: Default::default(),
            connect_cancelled: Default::default(),
        }
    }

    /// The account on screen, or the one the current work belongs to.
    pub(crate) async fn session(&self) -> Result<Arc<Session>> {
        if let Ok(session) = ACTING.try_with(Arc::clone) {
            return Ok(session);
        }
        let mut open = self.open.lock().await;
        let id = match open.active {
            Some(id) => id,
            None => {
                let saved = { self.db.lock().unwrap().active_account()? };
                let (id, _) = saved.ok_or_else(|| anyhow!("No account connected. Add an account to continue."))?;
                id
            }
        };
        let session = self.open_in(&mut open, id)?;
        open.active = Some(id);
        Ok(session)
    }

    /// One account by address, or the one on screen when none is named.
    pub(crate) async fn session_for(&self, email: Option<&str>) -> Result<Arc<Session>> {
        let Some(email) = email else {
            return self.session().await;
        };
        let id = { self.db.lock().unwrap().account_id_for(email)? };
        let id = id.ok_or_else(|| anyhow!("{email} isn't connected."))?;
        let mut open = self.open.lock().await;
        self.open_in(&mut open, id)
    }

    /// One account by its row, whichever is on screen.
    pub(crate) async fn session_in(&self, account_id: i64) -> Result<Arc<Session>> {
        let mut open = self.open.lock().await;
        self.open_in(&mut open, account_id)
    }

    /// The account an email is in, and its id there. A bare id is in the
    /// account on screen; one from another account says which (`email_ref`).
    pub(crate) async fn session_of(&self, email: &str) -> Result<(Arc<Session>, String)> {
        let (account, id) = split_ref(email);
        let session = match account {
            Some(account) => {
                let mut open = self.open.lock().await;
                self.open_in(&mut open, account)?
            }
            None => self.session().await?,
        };
        Ok((session, id.to_string()))
    }

    /// The accounts a screen shows: every one, or only the one on screen.
    pub(crate) async fn shown(&self, all: Option<bool>) -> Result<Vec<i64>> {
        if all != Some(true) {
            return Ok(vec![self.session().await?.account_id]);
        }
        Ok(self.db.lock().unwrap().list_accounts()?.into_iter().map(|a| a.id).collect())
    }

    /// Opens an account, or finds it already open.
    ///
    /// Nothing is asked of the network or the Keychain here: each client reads
    /// its own saved sign-in, once, when it first needs it. So an account
    /// whose sign-in has expired, or a launch with no connection, still shows
    /// the mail that is already on this computer.
    fn open_in(&self, open: &mut Sessions, account_id: i64) -> Result<Arc<Session>> {
        if let Some(session) = open.by_account.get(&account_id) {
            return Ok(session.clone());
        }
        let row = { self.db.lock().unwrap().account(account_id)? };
        let row = row.ok_or_else(|| anyhow!("That account isn't connected any more."))?;
        let mail = match row.provider {
            Provider::Gmail => MailClient::Gmail(GmailClient::new(row.email.clone(), self.auth.clone())?),
            Provider::Icloud => MailClient::Icloud(IcloudClient::saved(&row.email, self.db.clone(), account_id)),
        };
        let session = Session::new(row.email, account_id, mail);
        open.by_account.insert(account_id, session.clone());
        Ok(session)
    }

    /// Puts a freshly signed-in account on screen, in place of any older
    /// session it had.
    async fn adopt(&self, session: Arc<Session>) -> Result<()> {
        let mut open = self.open.lock().await;
        self.db.lock().unwrap().set_active_account(&session.email)?;
        open.active = Some(session.account_id);
        open.by_account.insert(session.account_id, session);
        Ok(())
    }

    /// Keeps the switcher's picture current, off the sync's path. An account
    /// authorized before this app asked for the profile scope will simply
    /// never answer.
    fn refresh_profile(&self, session: &Arc<Session>) {
        if !matches!(*session.mail, MailClient::Gmail(_)) || session.profile_fetched.swap(true, Ordering::Relaxed) {
            return;
        }
        let (db, auth, session) = (self.db.clone(), self.auth.clone(), session.clone());
        tokio::spawn(async move {
            let MailClient::Gmail(gmail) = &*session.mail else { return };
            let Ok(token) = gmail.access_token().await else { return };
            let profile = auth.fetch_profile(&token).await;
            if profile.display_name.is_none() && profile.picture_url.is_none() {
                return;
            }
            let db = db.lock().unwrap();
            if let Err(e) = db.set_account_profile(
                session.account_id,
                profile.display_name.as_deref(),
                profile.picture_url.as_deref(),
            ) {
                tracing::warn!("could not save the profile for account {}: {e:#}", session.account_id);
            }
        });
    }

    async fn account_info(&self, account_id: i64) -> Result<Option<AccountInfo>> {
        Ok(self.accounts().await?.into_iter().find(|(id, _)| *id == account_id).map(|(_, a)| a))
    }

    async fn accounts(&self) -> Result<Vec<(i64, AccountInfo)>> {
        let open = self.open.lock().await;
        let db = self.db.lock().unwrap();
        db.list_accounts()?
            .into_iter()
            .map(|row| {
                let info = AccountInfo {
                    id: row.id,
                    is_active: open.active == Some(row.id),
                    needs_sign_in: open
                        .by_account
                        .get(&row.id)
                        .is_some_and(|s| s.signed_out.load(Ordering::Relaxed)),
                    unread: db.unread_count(row.id, View::Mail)?,
                    email: row.email,
                    display_name: row.display_name,
                    picture_url: row.picture_url,
                    initial_sync_done: row.initial_sync_done,
                    provider: row.provider,
                };
                Ok((row.id, info))
            })
            .collect()
    }
}

#[derive(Debug, Serialize)]
pub struct AccountInfo {
    /// What `email_ref` calls it.
    pub id: i64,
    pub email: String,
    pub display_name: Option<String>,
    pub picture_url: Option<String>,
    pub initial_sync_done: bool,
    pub is_active: bool,
    pub provider: Provider,
    /// Unread mail that matters, for the switcher.
    pub unread: i64,
    /// The saved sign-in was refused, so nothing new arrives until the user
    /// signs in again.
    pub needs_sign_in: bool,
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
    pub important_unread: i64,
    /// Unread in the inbox outside Important's say: kept mail, not junk or
    /// transactions.
    pub mail_unread: i64,
    pub other_unread: i64,
    pub promotions_unread: i64,
}

// ---- account ----

/// The account's row, made on first connect. Refuses an address that is
/// already here through the other provider, whose mail it would mix with.
fn account_row(db: &Db, address: &Address, provider: Provider) -> Result<i64> {
    if let Some(id) = db.account_id_for(&address.email)? {
        if db.account(id)?.is_some_and(|row| row.provider != provider) {
            bail!("{} is already connected as another kind of account. Disconnect it first.", address.email);
        }
        return Ok(id);
    }
    let id = db.upsert_account(address)?;
    db.set_provider(id, provider)?;
    Ok(id)
}

#[tauri::command]
pub async fn connect_account(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> CmdResult<AccountInfo> {
    let auth = state.auth.clone();

    // Only one sign-in waits at a time: a new one takes over from the last.
    state.connect_cancelled.notify_waiters();
    let signing_in = auth.connect(|url| {
        // Tauri's opener hands the URL to the system browser. Google
        // refuses OAuth inside embedded webviews, and this keeps the user's
        // password out of our process entirely.
        open_url(&app, &url)
    });
    let connected = tokio::select! {
        done = signing_in => match done {
            Ok(c) => c,
            Err(e) => return fail(e),
        },
        _ = state.connect_cancelled.notified() => return Err("Sign-in was cancelled".into()),
    };
    // The user is still in their browser; what happens next is here.
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_focus();
    }

    let Some(address) = Address::parse(&connected.email) else {
        return Err("Google returned an address we couldn't parse".into());
    };
    let account_id = {
        let db = state.db.lock().unwrap();
        let id = match account_row(&db, &address, Provider::Gmail) {
            Ok(id) => id,
            Err(e) => return fail(e),
        };
        // Cosmetic, so a failure here must not cost the user their connect.
        if let Err(e) = db.set_account_profile(
            id,
            connected.profile.display_name.as_deref(),
            connected.profile.picture_url.as_deref(),
        ) {
            tracing::warn!("could not save the profile for {}: {e:#}", connected.email);
        }
        id
    };

    let gmail = match GmailClient::new(connected.email.clone(), auth) {
        Ok(g) => g,
        Err(e) => return fail(e),
    };
    gmail.set_access_token(connected.access_token).await;
    finish_connect(&state, Session::new(connected.email, account_id, MailClient::Gmail(gmail))).await
}

/// Connects an iCloud account with an app-specific password, which goes to the
/// keychain and nowhere else.
#[tauri::command]
pub async fn connect_icloud(
    state: tauri::State<'_, AppState>,
    email: String,
    password: String,
) -> CmdResult<AccountInfo> {
    let (email, password) = match crate::icloud::clean_sign_in(&email, &password) {
        Ok(x) => x,
        Err(e) => return fail(e),
    };
    let Some(address) = Address::parse(&email) else {
        return Err(format!("{email} isn't an email address."));
    };
    if let Err(e) = IcloudClient::check(&crate::icloud::Server::icloud(), &email, &password).await {
        return fail(e);
    }
    let account_id = {
        let db = state.db.lock().unwrap();
        match account_row(&db, &address, Provider::Icloud) {
            Ok(id) => id,
            Err(e) => return fail(e),
        }
    };
    if let Err(e) = PasswordStore::save(&email, &password) {
        return fail(e);
    }
    let client = IcloudClient::new(&email, &password, state.db.clone(), account_id);
    finish_connect(&state, Session::new(email, account_id, MailClient::Icloud(client))).await
}

/// Stops waiting for a Google sign-in the user has given up on.
#[tauri::command]
pub fn cancel_connect(state: tauri::State<'_, AppState>) {
    state.connect_cancelled.notify_waiters();
}

/// The largest picture kept for an account, as the text it's stored as. The
/// UI shrinks what the user chose to far less than this.
const MAX_PICTURE: usize = 256 * 1024;

/// Whether this is a picture small enough to keep, written out as a data URL.
fn is_small_picture(picture: &str) -> bool {
    ["data:image/jpeg;base64,", "data:image/png;base64,"].iter().any(|p| picture.starts_with(p))
        && picture.len() <= MAX_PICTURE
}

/// Keeps a picture the user chose for an account. iCloud gives other apps no
/// picture of its own.
#[tauri::command]
pub fn set_account_picture(state: tauri::State<'_, AppState>, email: String, picture: String) -> CmdResult<()> {
    if !is_small_picture(&picture) {
        return Err("That picture can't be used. Try a JPEG or PNG.".into());
    }
    let db = state.db.lock().unwrap();
    let saved = db.account_id_for(&email).and_then(|id| {
        let id = id.ok_or_else(|| anyhow!("{email} isn't connected."))?;
        db.set_account_profile(id, None, Some(&picture))
    });
    saved.or_else(fail)
}

async fn finish_connect(state: &AppState, session: Arc<Session>) -> CmdResult<AccountInfo> {
    let id = session.account_id;
    if let Err(e) = state.adopt(session).await {
        return fail(e);
    }
    match state.account_info(id).await {
        Ok(Some(info)) => Ok(info),
        Ok(None) => Err("The account was connected but couldn't be read back.".into()),
        Err(e) => fail(e),
    }
}

/// Every connected account, for the switcher.
#[tauri::command]
pub async fn list_accounts(state: tauri::State<'_, AppState>) -> CmdResult<Vec<AccountInfo>> {
    match state.accounts().await {
        Ok(all) => Ok(all.into_iter().map(|(_, a)| a).collect()),
        Err(e) => fail(e),
    }
}

/// Puts another connected account on screen.
#[tauri::command]
pub async fn switch_account(
    state: tauri::State<'_, AppState>,
    email: String,
) -> CmdResult<AccountInfo> {
    let session = match state.session_for(Some(&email)).await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    finish_connect(&state, session).await
}

/// Disconnects an account — the active one unless another is named.
#[tauri::command]
pub async fn disconnect_account(
    state: tauri::State<'_, AppState>,
    email: Option<String>,
) -> CmdResult<()> {
    let target = match email {
        Some(e) => e,
        None => match state.session().await {
            Ok(s) => s.email.clone(),
            Err(_) => return Ok(()),
        },
    };
    let row = {
        let db = state.db.lock().unwrap();
        match db.list_accounts() {
            Ok(rows) => rows.into_iter().find(|r| r.email == target),
            Err(e) => return fail(e),
        }
    };
    let Some(row) = row else { return Ok(()) };

    let forgotten = match row.provider {
        Provider::Gmail => state.auth.disconnect(&target).await,
        Provider::Icloud => PasswordStore::delete(&target),
    };
    if let Err(e) = forgotten {
        return fail(e);
    }

    // Drop the local mirror too. "Disconnect" must not leave a copy of the
    // user's mail metadata behind (§16). Other accounts are untouched: every
    // cached row is scoped by account_id.
    let mut open = state.open.lock().await;
    if let Err(e) = state.db.lock().unwrap().delete_account(row.id) {
        return fail(e);
    }
    open.by_account.remove(&row.id);
    if open.active == Some(row.id) {
        // The next question about the mailbox picks up whichever account is
        // left, so removing one of two doesn't end at the connect screen.
        open.active = None;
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
    state.account_info(session.account_id).await.or_else(fail)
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

/// Syncs one account: the one named, or the one on screen.
#[tauri::command]
pub async fn sync_now(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    email: Option<String>,
) -> CmdResult<SyncReport> {
    let session = match state.session_for(email.as_deref()).await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let _syncing = session.syncing.lock().await;
    // Cloned up front: from here on this sync belongs to *this* account, no
    // matter what the user switches to while it runs.
    // Claude is optional: without a credential the sync runs as it always
    // did, gatekeeper and all.
    let claude = crate::ai::credential_async().await.ok();
    let engine = SyncEngine::new(session.mail.clone(), state.db.clone(), session.account_id)
        .with_claude(claude);

    // Incremental first. It returns None when Gmail's history window has
    // rolled past our cursor, which is the signal to re-import in full.
    let result = match engine.incremental_sync().await {
        Ok(None) => {
            let emit = |progress: Progress| {
                let _ = app.emit(
                    "sync-progress",
                    ProgressEvent {
                        account: session.email.clone(),
                        progress,
                    },
                );
            };
            engine.initial_sync(emit).await
        }
        Ok(Some(report)) => Ok(report),
        Err(e) => Err(e),
    };
    match &result {
        Ok(_) => {
            session.signed_out.store(false, Ordering::Relaxed);
            state.refresh_profile(&session);
        }
        Err(e) if is_signed_out(e) => session.signed_out.store(true, Ordering::Relaxed),
        Err(_) => {}
    }
    result.or_else(fail)
}

// ---- reading ----

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn list_messages(
    state: tauri::State<'_, AppState>,
    view: View,
    query: Option<String>,
    unread_only: Option<bool>,
    limit: Option<i64>,
    offset: Option<i64>,
    sort: Option<crate::db::Sort>,
    all: Option<bool>,
) -> CmdResult<Vec<MessageSummary>> {
    let accounts = match state.shown(all).await {
        Ok(a) => a,
        Err(e) => return fail(e),
    };
    let db = state.db.lock().unwrap();
    let query = query.filter(|q| !q.trim().is_empty());
    let rows = db.list_messages_sorted(
        &accounts,
        view,
        query.as_deref(),
        unread_only.unwrap_or(false),
        limit.unwrap_or(200),
        offset.unwrap_or(0),
        sort.unwrap_or_default(),
    );
    match rows.and_then(|rows| Ok((rows, db.list_accounts()?))) {
        Ok((rows, known)) => Ok(rows.into_iter().map(|m| named(m, &known)).collect()),
        Err(e) => fail(e),
    }
}

/// An email as a list hands it out: its id says which account it's in, so
/// whatever is done to it later happens there, and so does its address when
/// there's more than one it could be.
fn named(mut m: MessageSummary, known: &[crate::db::AccountRow]) -> MessageSummary {
    m.gmail_message_id = email_ref(m.account_id, &m.gmail_message_id);
    if known.len() > 1 {
        m.account = known.iter().find(|a| a.id == m.account_id).map(|a| a.email.clone());
    }
    m
}

/// How many messages the same screen holds, under the same search and filter.
///
/// The list is paged, so its length is only what has been scrolled in; the
/// header needs the real total from the start.
#[tauri::command]
pub async fn count_messages(
    state: tauri::State<'_, AppState>,
    view: View,
    query: Option<String>,
    unread_only: Option<bool>,
) -> CmdResult<i64> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let db = state.db.lock().unwrap();
    let query = query.filter(|q| !q.trim().is_empty());
    match db.count_messages(
        session.account_id,
        view,
        query.as_deref(),
        unread_only.unwrap_or(false),
    ) {
        Ok(n) => Ok(n),
        Err(e) => fail(e),
    }
}

#[tauri::command]
pub async fn counts(state: tauri::State<'_, AppState>, all: Option<bool>) -> CmdResult<Counts> {
    let accounts = match state.shown(all).await {
        Ok(a) => a,
        Err(e) => return fail(e),
    };
    let db = state.db.lock().unwrap();
    let get = |v: View| accounts.iter().map(|id| db.view_count(*id, v).unwrap_or(0)).sum();
    let unread = |v: View| accounts.iter().map(|id| db.unread_count(*id, v).unwrap_or(0)).sum();
    Ok(Counts {
        inbox: get(View::Inbox),
        inbox_unread: unread(View::Inbox),
        gatekeeper: get(View::Gatekeeper),
        spam: get(View::Spam),
        trash: get(View::Trash),
        drafts: get(View::Drafts),
        starred: get(View::Starred),
        important_unread: unread(View::Important),
        mail_unread: unread(View::Mail),
        other_unread: unread(View::Other),
        promotions_unread: unread(View::Promotions),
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

/// What's in one folder, grouped by sender the way the queue is.
#[tauri::command]
pub async fn list_folder_senders(
    state: tauri::State<'_, AppState>,
    folder_id: i64,
    limit: Option<i64>,
) -> CmdResult<Vec<SenderSummary>> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let db = state.db.lock().unwrap();
    match db.list_folder_senders(session.account_id, folder_id, limit.unwrap_or(500)) {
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
    decide(state, decision, &email, false, Destination::inbox()).await
}

/// A message body in whichever forms the sender provided.
#[derive(Debug, Default, Serialize)]
pub struct MessageBody {
    pub html: Option<String>,
    pub text: Option<String>,
    pub attachments: Vec<crate::gmail::Attachment>,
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
    let (session, message_id) = match state.session_of(&message_id).await {
        Ok(x) => x,
        Err(e) => return fail(e),
    };
    let message = match session.mail.get_message_full(&message_id).await {
        Ok(m) => m,
        Err(e) => return fail(e),
    };

    let html = extract_part(&message, "text/html");
    let text = extract_part(&message, "text/plain");
    let attachments = message.attachments();
    if html.is_none() && text.is_none() {
        // Better the snippet than an empty pane.
        return Ok(MessageBody {
            html: None,
            text: Some(message.snippet.clone()),
            attachments,
        });
    }
    Ok(MessageBody { html, text, attachments })
}

/// Saves an attachment to Downloads and opens it in its own app.
#[tauri::command]
pub async fn open_attachment(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    message_id: String,
    part: String,
) -> CmdResult<String> {
    use tauri::Manager;
    use tauri_plugin_opener::OpenerExt;
    let (session, message_id) = match state.session_of(&message_id).await {
        Ok(x) => x,
        Err(e) => return fail(e),
    };
    let (info, bytes) = match session.mail.attachment(&message_id, &part).await {
        Ok(x) => x,
        Err(e) => return fail(e),
    };
    let dir = app.path().download_dir().map_err(|e| e.to_string())?;
    // Only the file's own name: a sender's "../../x" goes nowhere.
    let name: String = std::path::Path::new(&info.filename)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty() && n != "." && n != "..")
        .unwrap_or_else(|| "attachment".into());
    let mut path = dir.join(&name);
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) => (s.to_string(), format!(".{e}")),
        None => (name.clone(), String::new()),
    };
    let mut n = 1;
    while path.exists() {
        path = dir.join(format!("{stem} ({n}){ext}"));
        n += 1;
    }
    std::fs::write(&path, &bytes).map_err(|e| format!("Couldn't save {name}: {e}"))?;
    let shown = path.to_string_lossy().into_owned();
    app.opener()
        .open_path(&shown, None::<&str>)
        .map_err(|e| format!("Saved to {shown}, but couldn't open it: {e}"))?;
    Ok(shown)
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

/// Allows a sender, optionally into a folder rather than the inbox.
///
/// `folder_id` of `None` is the plain "Allow to Inbox". With a folder, their
/// waiting mail and everything they send from now on is filed there instead,
/// and `mark_read` decides whether it arrives already read.
#[tauri::command]
pub async fn allow_sender(
    state: tauri::State<'_, AppState>,
    email: String,
    folder_id: Option<i64>,
    mark_read: Option<bool>,
) -> CmdResult<usize> {
    decide(
        state,
        Decision::AllowSender,
        &email,
        false,
        Destination {
            folder_id,
            mark_read: mark_read.unwrap_or(false),
            auto_delete: false,
        },
    )
    .await
}

/// `sweep_inbox` pulls already-delivered mail back out too. The UI asks first
/// whenever `preview_block` reports anything in the inbox.
///
/// `auto_delete` sends their mail to Trash rather than holding it — this one
/// and everything they send from now on. Trash, not oblivion: Gmail keeps it
/// for 30 days, and §5 reserves permanent deletion for the one action the user
/// confirms by hand.
#[tauri::command]
pub async fn block_sender(
    state: tauri::State<'_, AppState>,
    email: String,
    sweep_inbox: Option<bool>,
    auto_delete: Option<bool>,
) -> CmdResult<usize> {
    let auto_delete = auto_delete.unwrap_or(false);
    decide(
        state,
        Decision::BlockSender,
        &email,
        // Deleting future mail while leaving the delivered mail sitting in the
        // inbox isn't a coherent answer to "get rid of them".
        sweep_inbox.unwrap_or(false) || auto_delete,
        Destination {
            folder_id: None,
            mark_read: false,
            auto_delete,
        },
    )
    .await
}

#[tauri::command]
pub async fn allow_domain(state: tauri::State<'_, AppState>, email: String) -> CmdResult<usize> {
    decide(state, Decision::AllowDomain, &email, false, Destination::inbox()).await
}

#[tauri::command]
pub async fn block_domain(
    state: tauri::State<'_, AppState>,
    email: String,
    sweep_inbox: Option<bool>,
    auto_delete: Option<bool>,
) -> CmdResult<usize> {
    let auto_delete = auto_delete.unwrap_or(false);
    decide(
        state,
        Decision::BlockDomain,
        &email,
        sweep_inbox.unwrap_or(false) || auto_delete,
        Destination {
            folder_id: None,
            mark_read: false,
            auto_delete,
        },
    )
    .await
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

// ---- folders ----

/// The folders the user has made, with what is in each.
#[tauri::command]
pub async fn list_folders(state: tauri::State<'_, AppState>, all: Option<bool>) -> CmdResult<Vec<Folder>> {
    let accounts = match state.shown(all).await {
        Ok(a) => a,
        Err(e) => return fail(e),
    };
    state.db.lock().unwrap().list_folders_in(&accounts).or_else(fail)
}

/// Creates a folder, which means creating the Gmail label behind it.
///
/// The label comes first: a folder that only exists locally would file mail
/// nowhere the user could find it on their phone, and Gmail is where the mail
/// actually lives (§6).
#[tauri::command]
pub async fn create_folder(
    state: tauri::State<'_, AppState>,
    name: String,
) -> CmdResult<Folder> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("Give the folder a name.".into());
    }
    if name.eq_ignore_ascii_case(GATEKEEPER_LABEL) {
        return Err(format!(
            "\"{GATEKEEPER_LABEL}\" is the label this app uses for held mail. Pick another name."
        ));
    }

    let label_id = match session.mail.ensure_label(&name).await {
        Ok(id) => id,
        Err(e) => return fail(e),
    };

    let db = state.db.lock().unwrap();
    let folder_id = match db.upsert_folder(session.account_id, &name, &label_id) {
        Ok(id) => id,
        Err(e) => return fail(e),
    };
    // Naming a folder you had previously removed asks for it back.
    if let Err(e) = db.show_folder(session.account_id, folder_id) {
        return fail(e);
    }
    match db.list_folders(session.account_id) {
        Ok(folders) => folders
            .into_iter()
            .find(|f| f.name == name)
            .ok_or_else(|| "The folder was created but couldn't be read back.".to_string()),
        Err(e) => fail(e),
    }
}

/// Forgets a folder without touching Gmail.
///
/// The label and the mail under it stay exactly where they are — this app made
/// the label, but deleting it would take the user's own filing with it. Senders
/// pointed here go back to landing in the inbox, and the mail already filed
/// shows up in the inbox list again rather than disappearing.
#[tauri::command]
pub async fn delete_folder(state: tauri::State<'_, AppState>, folder_id: i64) -> CmdResult<()> {
    let db = state.db.lock().unwrap();
    match db.folder_account(folder_id) {
        Ok(Some(account)) => db.delete_folder(account, folder_id).or_else(fail),
        Ok(None) => Ok(()),
        Err(e) => fail(e),
    }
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

    let (moved, was_binned) = {
        let db = state.db.lock().unwrap();
        let id = session.account_id;
        // Read before clearing: the rule carries whether it binned their mail,
        // and clearing it takes that answer with it. Only mail *this* decision
        // trashed comes back, so undoing an ordinary block can't resurrect
        // something the user threw away by hand.
        let was_binned = match db.should_auto_delete(id, &address) {
            Ok(binned) => binned,
            Err(e) => return fail(e),
        };
        let cleared = if whole_domain {
            db.clear_domain_rule(id, &address.domain)
        } else {
            db.clear_sender_rule(id, &address)
        };
        if let Err(e) = cleared {
            return fail(e);
        }
        match db.moved_by_decision(id, &address, whole_domain) {
            Ok(rows) => (rows, was_binned),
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

    let gatekeeper_label = match session.mail.ensure_gatekeeper_label().await {
        Ok(id) => id,
        Err(e) => return fail(e),
    };

    // Undoing an allow-to-folder has to take the folder's label back off, or the
    // mail would sit in the queue and in the folder at once.
    let filed_under = {
        let db = state.db.lock().unwrap();
        let all: Vec<String> = moved.iter().map(|(id, _)| id.clone()).collect();
        match db.folders_of_messages(session.account_id, &all) {
            Ok(labels) => labels,
            Err(e) => return fail(e),
        }
    };

    // A block that binned their mail has to lift it out of the Trash first,
    // otherwise "undo" would leave every message sitting there waiting to be
    // purged in 30 days while the app reported it restored.
    if was_binned {
        let all: Vec<String> = moved.iter().map(|(id, _)| id.clone()).collect();
        if let Err(e) = session.mail.batch_trash(&all, false, &[]).await {
            return fail(e);
        }
    }

    if !to_inbox.is_empty() {
        let mut remove: Vec<&str> = vec![&gatekeeper_label];
        remove.extend(filed_under.iter().map(String::as_str));
        let result = session
            .mail
            .batch_modify(&ids(&to_inbox), &[label::INBOX], &remove)
            .await;
        if let Err(e) = result {
            return fail(e);
        }
    }
    if !to_queue.is_empty() {
        let mut remove: Vec<&str> = vec![label::INBOX];
        remove.extend(filed_under.iter().map(String::as_str));
        let result = session
            .mail
            .batch_modify(&ids(&to_queue), &[&gatekeeper_label], &remove)
            .await;
        if let Err(e) = result {
            return fail(e);
        }
    }

    {
        let db = state.db.lock().unwrap();
        for (id, placement) in &moved {
            let _ = db.restore_placement(session.account_id, id, *placement);
            let _ = db.set_message_folder(session.account_id, id, None);
            if was_binned {
                let _ = db.set_message_trashed(session.account_id, id, false);
            }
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

/// Where a decision should put the sender's mail: which folder an allow files
/// it into, or whether a block bins it outright.
#[derive(Clone, Copy)]
struct Destination {
    /// `None` is the inbox. Allows only.
    folder_id: Option<i64>,
    mark_read: bool,
    /// Blocks only: send it to Trash instead of holding it.
    auto_delete: bool,
}

impl Destination {
    fn inbox() -> Destination {
        Destination {
            folder_id: None,
            mark_read: false,
            auto_delete: false,
        }
    }
}

/// Applies a queue decision and re-files everything it affects.
///
/// The point of allowing a sender is that their *waiting* mail appears, not
/// just their future mail — so this moves the already-gated messages back into
/// the inbox in Gmail as well as locally. When the allow names a folder, the
/// same mail goes there instead: the message is still let through, it just
/// lands somewhere quieter.
async fn decide(
    state: tauri::State<'_, AppState>,
    decision: Decision,
    email: &str,
    sweep_inbox: bool,
    destination: Destination,
) -> CmdResult<usize> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let Some(address) = Address::parse(email) else {
        return Err(format!("{email} isn't an address we can make a rule for"));
    };

    // Resolve the destination folder before anything is written, so naming a
    // folder that has since been deleted fails without half-applying the rule.
    let folder = match destination.folder_id {
        Some(fid) => {
            let found = { state.db.lock().unwrap().folder(session.account_id, fid) };
            match found {
                Ok(Some((name, label_id))) => Some((fid, name, label_id)),
                Ok(None) => return Err("That folder no longer exists.".into()),
                Err(e) => return fail(e),
            }
        }
        None => None,
    };

    // Whatever folder they were routed to *before* this decision. Its label has
    // to come off the messages we move, or a sender re-pointed at a new folder
    // would end up filed under both.
    let previous_route = {
        let db = state.db.lock().unwrap();
        match db.sender_route(session.account_id, &address.canonical) {
            Ok(route) => route,
            Err(e) => return fail(e),
        }
    };

    // And whether the rule being replaced was binning their mail. Read now,
    // because writing the new rule is what erases the answer — and letting
    // someone back in has to fetch their mail out of the Trash first, or the
    // allow would apply to messages queued for deletion in 30 days.
    let previously_binned = {
        let db = state.db.lock().unwrap();
        match db.should_auto_delete(session.account_id, &address) {
            Ok(binned) => binned,
            Err(e) => return fail(e),
        }
    };

    let affected: Vec<String> = {
        let db = state.db.lock().unwrap();
        let id = session.account_id;
        let result = match decision {
            Decision::AllowSender => db
                .set_sender_status(id, &address, SenderStatus::Trusted)
                .map(|_| ())
                .and_then(|()| {
                    db.set_sender_route(
                        id,
                        &address,
                        folder.as_ref().map(|(fid, _, _)| *fid),
                        destination.mark_read,
                    )
                }),
            // A block clears the routing with it: the rule that filed their
            // mail is the one being replaced.
            Decision::BlockSender => db
                .set_sender_status(id, &address, SenderStatus::Blocked)
                .map(|_| ())
                .and_then(|()| db.set_sender_route(id, &address, None, false))
                .and_then(|()| {
                    db.set_sender_auto_delete(id, &address, destination.auto_delete)
                }),
            // Domain rules are stored on the registrable domain, so allowing
            // a brand covers every subdomain it sends from.
            Decision::AllowDomain => db.set_domain_rule(id, &address.domain, RuleStatus::Trusted),
            Decision::BlockDomain => db.set_domain_rule_with(
                id,
                &address.domain,
                RuleStatus::Blocked,
                destination.auto_delete,
            ),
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
    let gatekeeper_label = match session.mail.ensure_gatekeeper_label().await {
        Ok(id) => id,
        Err(e) => return fail(e),
    };

    let mut add: Vec<&str> = Vec::new();
    let mut remove: Vec<&str> = Vec::new();
    if allowing {
        match &folder {
            // Filed rather than delivered: the folder's label goes on and INBOX
            // deliberately does not, which is what keeps it out of the inbox on
            // every device rather than only in this app.
            Some((_, _, label_id)) => {
                add.push(label_id);
                remove.push(label::INBOX);
            }
            None => add.push(label::INBOX),
        }
        remove.push(&gatekeeper_label);
        if destination.mark_read {
            remove.push(label::UNREAD);
        }
    } else if destination.auto_delete {
        // Binned rather than held, so no Gatekeeper label goes on and any it
        // already carries comes off: mail in the Trash needs no queue, and
        // labelling it would leave it listed as though still kept for review.
        // `batch_trash` supplies TRASH and the INBOX removal itself.
        remove.push(&gatekeeper_label);
    } else {
        add.push(&gatekeeper_label);
        remove.push(label::INBOX);
    }
    // Old folder label off, unless the decision is putting it right back on.
    if let Some(route) = &previous_route {
        let keeping = folder
            .as_ref()
            .is_some_and(|(_, _, label_id)| *label_id == route.gmail_label_id);
        if !keeping {
            remove.push(&route.gmail_label_id);
        }
    }

    // Out of the Trash before anything else: Gmail ignores an added INBOX label
    // on a trashed message, so an allow would otherwise report success and
    // leave the mail exactly where the block put it.
    let unbinning = allowing && previously_binned;
    if unbinning {
        if let Err(e) = session.mail.batch_trash(&affected, false, &[]).await {
            return fail(e);
        }
    }

    let binning = destination.auto_delete && !allowing;
    let written = if binning {
        // Goes through `batch_trash` for its fallback: if Gmail won't take
        // TRASH as an ordinary label, a block that quietly deleted nothing
        // would be the worst possible outcome.
        session.mail.batch_trash(&affected, true, &remove).await
    } else {
        session.mail.batch_modify(&affected, &add, &remove).await
    };
    if let Err(e) = written {
        return fail(e);
    }

    {
        let db = state.db.lock().unwrap();
        let placement = if allowing {
            Placement::Inbox
        } else {
            Placement::Blocked
        };
        let folder_id = folder.as_ref().map(|(fid, _, _)| *fid);
        for id in &affected {
            let _ = db.move_by_decision(session.account_id, id, placement);
            // Blocked mail leaves its folder too, so it is found in one place.
            let _ = db.set_message_folder(session.account_id, id, if allowing { folder_id } else { None });
            if allowing && destination.mark_read {
                let _ = db.mark_message_read(session.account_id, id);
            }
            if binning || unbinning {
                let _ = db.set_message_trashed(session.account_id, id, binning);
            }
        }
        let _ = db.record_decision(
            session.account_id,
            None,
            None,
            match decision {
                Decision::AllowSender if folder.is_some() => "allow_sender_to_folder",
                Decision::AllowSender => "allow_sender",
                Decision::BlockSender if binning => "block_sender_and_delete",
                Decision::BlockSender => "block_sender",
                Decision::AllowDomain => "allow_domain",
                Decision::BlockDomain if binning => "block_domain_and_delete",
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
    let (session, message_id) = match state.session_of(&message_id).await {
        Ok(x) => x,
        Err(e) => return fail(e),
    };
    if let Err(e) = session.mail.trash(&message_id).await {
        return fail(e);
    }
    let db = state.db.lock().unwrap();
    let _ = db.set_message_trashed(session.account_id, &message_id, true);
    Ok(())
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

/// What the mail list does to a selection of messages.
#[derive(Debug, Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BulkChange {
    Archive,
    Trash,
    Read,
    Unread,
    Star,
    Unstar,
}

/// One change to many messages, in as few requests as the provider allows.
#[tauri::command]
pub async fn change_messages(
    state: tauri::State<'_, AppState>,
    message_ids: Vec<String>,
    change: BulkChange,
) -> CmdResult<()> {
    if message_ids.is_empty() {
        return Ok(());
    }
    // Each account's own provider is told about its own mail. One that can't
    // be reached doesn't keep the rest from changing.
    let mut result = Ok(());
    for (session, ids) in match by_account(&state, &message_ids).await {
        Ok(x) => x,
        Err(e) => return fail(e),
    } {
        if let Err(e) = change_in(&state, &session, &ids, change).await {
            result = result.and(fail(e));
        }
    }
    result
}

/// Splits emails by the account each is in, with their own ids there.
async fn by_account(state: &AppState, emails: &[String]) -> Result<Vec<(Arc<Session>, Vec<String>)>> {
    let mut out: Vec<(Arc<Session>, Vec<String>)> = Vec::new();
    for email in emails {
        let (session, id) = state.session_of(email).await?;
        match out.iter_mut().find(|(s, _)| s.account_id == session.account_id) {
            Some((_, ids)) => ids.push(id),
            None => out.push((session, vec![id])),
        }
    }
    Ok(out)
}

async fn change_in(state: &AppState, session: &Session, ids: &[String], change: BulkChange) -> Result<()> {
    let (add, remove): (&[&str], &[&str]) = match change {
        BulkChange::Archive => (&[], &[label::INBOX]),
        BulkChange::Read => (&[], &[label::UNREAD]),
        BulkChange::Unread => (&[label::UNREAD], &[]),
        BulkChange::Star => (&[label::STARRED], &[]),
        BulkChange::Unstar => (&[], &[label::STARRED]),
        BulkChange::Trash => {
            session.mail.batch_trash(ids, true, &[]).await?;
            let db = state.db.lock().unwrap();
            for id in ids {
                let _ = db.set_message_trashed(session.account_id, id, true);
            }
            return Ok(());
        }
    };
    session.mail.batch_modify(ids, add, remove).await?;
    let db = state.db.lock().unwrap();
    for id in ids {
        if let Err(e) = db.apply_labels(session.account_id, id, add, remove) {
            tracing::warn!("could not mirror a label change locally: {e:#}");
        }
    }
    Ok(())
}

async fn modify(
    state: tauri::State<'_, AppState>,
    message_id: &str,
    add: &[&str],
    remove: &[&str],
) -> CmdResult<()> {
    let (session, message_id) = match state.session_of(message_id).await {
        Ok(x) => x,
        Err(e) => return fail(e),
    };
    if let Err(e) = session.mail.modify_message(&message_id, add, remove).await {
        return fail(e);
    }
    let db = state.db.lock().unwrap();
    if let Err(e) = db.apply_labels(session.account_id, &message_id, add, remove) {
        tracing::warn!("could not mirror a label change locally: {e:#}");
    }
    Ok(())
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
    let (session, message_id) = match state.session_of(&message_id).await {
        Ok(x) => x,
        Err(e) => return fail(e),
    };

    // Re-fetch rather than trusting the cache: we need Message-ID and
    // References, which the metadata sync doesn't keep.
    let original = match session.mail.get_message_full(&message_id).await {
        Ok(m) => m,
        Err(e) => return fail(e),
    };
    let Some(to) = original.from_address() else {
        return Err("That message has no reply address.".into());
    };

    // One line, whatever the sender put in it: a line break here would let
    // their subject add headers to the reply.
    let subject = original.subject().unwrap_or("").replace(|c: char| c.is_control(), " ");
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
        .mail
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

    // Anything of theirs still waiting in the queue belongs in the inbox now —
    // or in their folder, if replying to someone the user had already chosen to
    // file away. Trusting them harder shouldn't quietly undo that choice.
    let destination = {
        let db = state.db.lock().unwrap();
        match db.sender_route(session.account_id, &to.canonical) {
            Ok(Some(route)) => Destination {
                folder_id: Some(route.folder_id),
                mark_read: route.mark_read,
                auto_delete: false,
            },
            _ => Destination::inbox(),
        }
    };
    let _ = acting_as(session, decide(state, Decision::AllowSender, &to.email, false, destination)).await;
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

    let ids = match session.mail.spam_ids().await {
        Ok(ids) => ids,
        Err(e) => return fail(e),
    };

    if ids.len() as i64 != confirmed_count {
        return Err(format!(
            "Spam now holds {} messages, not the {confirmed_count} you confirmed. \
             Nothing was deleted — take another look.",
            ids.len()
        ));
    }

    match session.mail.batch_delete(&ids).await {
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

pub(crate) fn open_url(app: &tauri::AppHandle, url: &str) -> Result<()> {
    tauri_plugin_opener::OpenerExt::opener(app)
        .open_url(url, None::<&str>)
        .map_err(|e| anyhow!("couldn't open the browser: {e}"))
}

/// Finds the first part of a given MIME type anywhere in the tree.
pub(crate) fn extract_part(m: &crate::gmail::Message, want: &str) -> Option<String> {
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

// ---- Claude ----

/// Where Claude's credential would come from, and which model triage uses.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiInfo {
    #[serde(flatten)]
    pub status: crate::ai::AiStatus,
    pub model: String,
    pub models: Vec<String>,
    /// Messages triaged in the last 30 days, for the usage line.
    pub triaged_recently: i64,
}

#[tauri::command]
pub async fn ai_status(state: tauri::State<'_, AppState>) -> CmdResult<AiInfo> {
    let status = tauri::async_runtime::spawn_blocking(crate::ai::status)
        .await
        .map_err(|e| e.to_string())?;
    let db = state.db.lock().unwrap();
    let model = db
        .ai_model()
        .ok()
        .flatten()
        .unwrap_or_else(|| crate::ai::DEFAULT_MODEL.to_string());
    let since = crate::db::now_ms() - 30 * 24 * 60 * 60 * 1000;
    let triaged_recently = db
        .list_accounts()
        .unwrap_or_default()
        .iter()
        .map(|a| db.triaged_since(a.id, since).unwrap_or(0))
        .sum();
    Ok(AiInfo {
        status,
        model,
        models: crate::ai::MODELS.iter().map(|m| m.to_string()).collect(),
        triaged_recently,
    })
}

#[tauri::command]
pub fn ai_save_key(key: String) -> CmdResult<()> {
    crate::ai::save_key(&key)
}

#[tauri::command]
pub fn ai_forget_key() -> CmdResult<()> {
    crate::ai::forget_key()
}

#[tauri::command]
pub async fn ai_test(state: tauri::State<'_, AppState>) -> CmdResult<String> {
    let model = {
        let db = state.db.lock().unwrap();
        db.ai_model()
            .ok()
            .flatten()
            .unwrap_or_else(|| crate::ai::DEFAULT_MODEL.to_string())
    };
    crate::ai::test(&model).await
}

#[tauri::command]
pub async fn set_ai_model(state: tauri::State<'_, AppState>, model: String) -> CmdResult<()> {
    if !crate::ai::MODELS.contains(&model.as_str()) {
        return Err(format!("{model} isn't one of the models pgeon offers."));
    }
    let db = state.db.lock().unwrap();
    db.set_ai_model(&model).map_err(|e| format!("{e:#}"))
}

/// The user's Logo.dev key, for the logos beside senders. A publishable key:
/// Logo.dev means it to be used where pictures are shown, so unlike every
/// other credential the frontend may have it.
#[tauri::command]
pub fn logo_key(state: tauri::State<'_, AppState>) -> CmdResult<Option<String>> {
    state.db.lock().unwrap().logo_key().or_else(fail)
}

/// Saves the key, or forgets it when there is none.
#[tauri::command]
pub fn set_logo_key(state: tauri::State<'_, AppState>, key: Option<String>) -> CmdResult<()> {
    let key = key.unwrap_or_default();
    let key = key.trim();
    if !key.is_empty() && !is_publishable_key(key) {
        return Err("That doesn't look like a Logo.dev publishable key. They start with pk_.".into());
    }
    state.db.lock().unwrap().set_logo_key(key).or_else(fail)
}

/// Only a publishable key will do: a secret one (`sk_`) must not reach the
/// frontend, and nothing else belongs in a picture's address.
fn is_publishable_key(key: &str) -> bool {
    key.strip_prefix("pk_")
        .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-')))
}

/// Triages inbox mail from the last `days` days that Claude hasn't seen yet,
/// in every account.
#[tauri::command]
pub async fn triage_recent(
    state: tauri::State<'_, AppState>,
    days: i64,
) -> CmdResult<crate::sync::TriageReport> {
    let accounts = { state.db.lock().unwrap().list_accounts() }.or_else(fail)?;
    let cred = crate::ai::credential_async().await?;
    let since = crate::db::now_ms() - days.clamp(1, 365) * 24 * 60 * 60 * 1000;
    let mut total = crate::sync::TriageReport::default();
    for account in accounts {
        let session = state.session_for(Some(&account.email)).await.or_else(fail)?;
        let engine = SyncEngine::new(session.mail.clone(), state.db.clone(), session.account_id)
            .with_claude(Some(cred.clone()));
        let report = engine.triage(since, 5000).await.or_else(fail)?;
        total.triaged += report.triaged;
        total.promotions += report.promotions;
        total.filed += report.filed;
    }
    Ok(total)
}

#[derive(Debug, Serialize)]
pub struct Correction {
    pub sender: String,
    /// How many times the user has now moved this sender's mail here. The UI
    /// offers "always" from the second time.
    pub times: i64,
}

/// Moves a message between Important, Other and Promotions, in Gmail as well
/// as here, and remembers the move so Claude learns from it.
#[tauri::command]
pub async fn set_category(
    state: tauri::State<'_, AppState>,
    message_id: String,
    category: String,
) -> CmdResult<Correction> {
    let (session, message_id) = match state.session_of(&message_id).await {
        Ok(x) => x,
        Err(e) => return fail(e),
    };
    let Some(to) = crate::triage::Category::parse(&category) else {
        return Err(format!("Unknown category {category}"));
    };
    // Two ways now: important or junk. The old middle bucket means important.
    let to = if to == crate::triage::Category::Promotion { to } else { crate::triage::Category::Important };
    let current = { state.db.lock().unwrap().triage_of(session.account_id, &message_id) };
    let Some((from, sender, subject)) = current.map_err(|e| format!("{e:#}"))? else {
        return Err("That message isn't in the local mailbox.".into());
    };
    let from = from.as_deref().and_then(crate::triage::Category::parse);
    let was_promotion = from == Some(crate::triage::Category::Promotion);
    let is_promotion = to == crate::triage::Category::Promotion;

    if is_promotion && !was_promotion {
        // Into Junk/Promotions, the same as triage files it.
        let ids = [message_id.clone()];
        if let Err(e) = crate::sync::junk_promotions(&session.mail, &state.db, session.account_id, &ids, false).await {
            return fail(e);
        }
    } else if was_promotion && !is_promotion {
        // Back to the inbox, out of every promotions label and out of the
        // section of Junk it was filed in.
        let mut remove = Vec::new();
        for name in [crate::gmail::PROMOTIONS_LABEL, crate::gmail::OLD_PROMOTIONS_LABEL] {
            match session.mail.existing_label(name).await {
                Ok(id) => remove.extend(id),
                Err(e) => return fail(e),
            }
        }
        let filed = { state.db.lock().unwrap().message_folder(session.account_id, &message_id) };
        if let Ok(Some((name, label_id))) = filed {
            if name.starts_with(crate::gmail::JUNK_PREFIX) && !remove.contains(&label_id) {
                remove.push(label_id);
            }
        }
        let remove: Vec<&str> = remove.iter().map(String::as_str).collect();
        if let Err(e) = session.mail.modify_message(&message_id, &[label::INBOX], &remove).await {
            return fail(e);
        }
        let db = state.db.lock().unwrap();
        let undone = db
            .apply_labels(session.account_id, &message_id, &[label::INBOX], &remove)
            .and_then(|_| db.set_message_folder(session.account_id, &message_id, None))
            .and_then(|_| db.set_in_inbox(session.account_id, &message_id, true));
        if let Err(e) = undone {
            return fail(e);
        }
    } else if !is_promotion {
        // Into Important: back in the inbox if it was archived or filed out
        // of it. Its folder labels stay, so it's still in those folders.
        let shown = { state.db.lock().unwrap().shows_in_inbox(session.account_id, &message_id) };
        if !shown.map_err(|e| format!("{e:#}"))? {
            if let Err(e) = session.mail.modify_message(&message_id, &[label::INBOX], &[]).await {
                return fail(e);
            }
            let db = state.db.lock().unwrap();
            let back = db
                .apply_labels(session.account_id, &message_id, &[label::INBOX], &[])
                .and_then(|_| db.set_message_folder(session.account_id, &message_id, None))
                .and_then(|_| db.set_in_inbox(session.account_id, &message_id, true));
            if let Err(e) = back {
                return fail(e);
            }
        }
    }

    let db = state.db.lock().unwrap();
    let result = (|| -> Result<Correction> {
        db.set_category(session.account_id, &message_id, to.as_str())?;
        let times = if from == Some(to) {
            0
        } else {
            db.record_correction(
                session.account_id,
                &sender,
                subject.as_deref(),
                from.map(|c| c.as_str()),
                to.as_str(),
            )?
        };
        Ok(Correction { sender, times })
    })();
    match result {
        Ok(c) => Ok(c),
        Err(e) => fail(e),
    }
}

/// Sets one email's priority: important, high, normal or low.
#[tauri::command]
pub async fn set_priority(state: tauri::State<'_, AppState>, message_id: String, level: String) -> CmdResult<()> {
    if !crate::db::PRIORITIES.contains(&level.as_str()) {
        return Err(format!("Unknown priority {level}"));
    }
    let (session, id) = match state.session_of(&message_id).await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let db = state.db.lock().unwrap();
    match db.set_priority(session.account_id, &id, &level) {
        Ok(()) => Ok(()),
        Err(e) => fail(e),
    }
}

/// "Always treat this sender as ..." — or, with no category, hand them back
/// to Claude.
#[tauri::command]
pub async fn set_sender_category(
    state: tauri::State<'_, AppState>,
    email: String,
    category: Option<String>,
) -> CmdResult<()> {
    let session = match state.session().await {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    let category = match category.as_deref().map(|c| (c, crate::triage::Category::parse(c))) {
        None => None,
        Some((c, None)) => return Err(format!("Unknown category {c}")),
        Some((_, Some(crate::triage::Category::Promotion))) => Some("promotion".to_string()),
        Some((_, Some(_))) => Some("important".to_string()),
    };
    let Some(address) = Address::parse(&email) else {
        return Err(format!("{email} isn't an email address."));
    };
    let db = state.db.lock().unwrap();
    match db.set_sender_override(session.account_id, &address.canonical, category.as_deref()) {
        Ok(()) => Ok(()),
        Err(e) => fail(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> AppState {
        let db = Db::open_in_memory().unwrap();
        for (email, provider) in [("me@gmail.com", Provider::Gmail), ("me@icloud.com", Provider::Icloud)] {
            account_row(&db, &Address::parse(email).unwrap(), provider).unwrap();
        }
        db.set_active_account("me@gmail.com").unwrap();
        AppState::new(db, AuthClient::with_config("id", "secret").unwrap())
    }

    #[tokio::test]
    async fn accounts_open_once_and_switch() {
        let state = state();
        let gmail = state.session().await.unwrap();
        assert_eq!((gmail.email.as_str(), gmail.mail.provider()), ("me@gmail.com", Provider::Gmail));

        // Another account can be worked on without putting it on screen.
        let icloud = state.session_for(Some("me@icloud.com")).await.unwrap();
        assert_eq!(icloud.mail.provider(), Provider::Icloud);
        assert_eq!(state.session().await.unwrap().email, "me@gmail.com");

        let info = finish_connect(&state, icloud.clone()).await.unwrap();
        assert!(info.is_active && !info.needs_sign_in);
        assert!(Arc::ptr_eq(&state.session().await.unwrap(), &icloud), "the same one, not opened again");
        assert!(state.session_for(Some("nobody@example.com")).await.is_err());

        icloud.signed_out.store(true, Ordering::Relaxed);
        let flags: Vec<bool> = state.accounts().await.unwrap().iter().map(|(_, a)| a.needs_sign_in).collect();
        assert_eq!(flags.iter().filter(|f| **f).count(), 1);
    }

    #[tokio::test]
    async fn work_stays_with_the_account_it_began_in() {
        let state = state();
        let gmail = state.session().await.unwrap();
        acting_as(gmail, async {
            let icloud = state.session_for(Some("me@icloud.com")).await.unwrap();
            state.adopt(icloud).await.unwrap();
            assert_eq!(state.session().await.unwrap().email, "me@gmail.com");
        })
        .await;
        assert_eq!(state.session().await.unwrap().email, "me@icloud.com");
    }

    #[tokio::test]
    async fn an_email_is_acted_on_in_its_own_account() {
        let state = state();
        let gmail = state.session().await.unwrap();
        let icloud = state.session_for(Some("me@icloud.com")).await.unwrap();

        let (session, id) = state.session_of("18c2f0").await.unwrap();
        assert_eq!((session.account_id, id.as_str()), (gmail.account_id, "18c2f0"));
        let (session, id) = state.session_of(&email_ref(icloud.account_id, "ic01")).await.unwrap();
        assert_eq!((session.account_id, id.as_str()), (icloud.account_id, "ic01"));
        assert!(state.session_of("99:ic01").await.is_err(), "an account that has gone");

        // A chat begun in the other account keeps its bare ids there.
        let (session, _) = acting_as(icloud.clone(), state.session_of("ic01")).await.unwrap();
        assert_eq!(session.account_id, icloud.account_id);
    }

    #[tokio::test]
    async fn a_selection_is_split_by_account() {
        let state = state();
        let all = state.shown(Some(true)).await.unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(state.shown(None).await.unwrap(), all[..1]);
        let ids = [email_ref(all[1], "x"), email_ref(all[0], "a"), email_ref(all[1], "y"), "b".to_string()];
        let split: Vec<(i64, Vec<String>)> =
            by_account(&state, &ids).await.unwrap().into_iter().map(|(s, ids)| (s.account_id, ids)).collect();
        assert_eq!(split, [(all[1], vec!["x".into(), "y".into()]), (all[0], vec!["a".into(), "b".into()])]);
    }

    #[test]
    fn an_address_belongs_to_one_provider() {
        let db = Db::open_in_memory().unwrap();
        let me = Address::parse("me@icloud.com").unwrap();
        let id = account_row(&db, &me, Provider::Icloud).unwrap();
        assert_eq!(account_row(&db, &me, Provider::Icloud).unwrap(), id);
        assert!(account_row(&db, &me, Provider::Gmail).is_err());
    }

    #[test]
    fn only_a_small_picture_is_kept() {
        assert!(is_small_picture("data:image/jpeg;base64,/9j/4AAQ"));
        assert!(!is_small_picture("https://example.com/me.jpg"));
        assert!(!is_small_picture("data:image/svg+xml;base64,PHN2Zz4="));
        assert!(!is_small_picture(&format!("data:image/png;base64,{}", "A".repeat(MAX_PICTURE))));
    }
}
