//! iCloud Mail, over IMAP and SMTP.
//!
//! Apple has no mail API and no sign-in for other apps to use, so this logs in
//! the way Apple tells other mail apps to: the address and an app-specific
//! password, which the user makes and can take back at account.apple.com.
//!
//! iCloud has folders where Gmail has labels, and a message is in exactly one.
//! The app's vocabulary is labels, so `batch_modify` turns a change of labels
//! into a move. A folder put on mail that stays in the inbox (or that is
//! already archived) is noted here only; the message moves into the folder when
//! it leaves the inbox. Nothing here ever deletes a message.

mod names;
pub mod parse;
pub mod store;

use anyhow::{anyhow, bail, Context, Result};
use async_imap::imap_proto::{
    AttributeValue, MailboxDatum, MessageSection, NameAttribute, Response, ResponseCode, SectionPath, Status,
};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncWrite};

use crate::db::Db;
use crate::gmail::{label, Attachment, Label, Message};
use crate::keychain::Vault;
use crate::mail::SignedOut;
use names::{quote, uid_set};
use store::{Folder, Role};

const PASSWORDS: Vault = Vault {
    service: "com.zolomohan.who-dis.icloud-password",
    old_service: "co.drivea.who-dis.icloud-password",
};

/// Long enough for a big attachment, short enough that a dead connection
/// doesn't hold everything up.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(120);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// A connection left alone this long is asked whether it's still there.
const IDLE: Duration = Duration::from_secs(20);

/// Messages asked about in one command.
const FETCH_BATCH: usize = 100;
const MOVE_BATCH: usize = 200;
/// How much of a body to read for its preview.
const PREVIEW_BYTES: usize = 6 * 1024;
/// The newest inbox mail whose read and starred marks are checked each sync.
const RECENT_FLAGS: usize = 300;

/// Where to connect. Always Apple's servers, except in tests.
#[derive(Debug, Clone)]
pub struct Server {
    pub imap: (String, u16),
    pub smtp: (String, u16),
    pub tls: bool,
}

impl Server {
    /// From Apple's "iCloud Mail server settings for other email client apps",
    /// https://support.apple.com/102525
    pub fn icloud() -> Server {
        Server {
            imap: ("imap.mail.me.com".into(), 993),
            smtp: ("smtp.mail.me.com".into(), 587),
            tls: true,
        }
    }
}

// ---- the password ----

/// Tidies what the user typed. Apple shows the password in groups with dashes,
/// which are part of it; spaces around them aren't.
pub fn clean_sign_in(email: &str, password: &str) -> Result<(String, String)> {
    let email = email.trim().to_lowercase();
    let password: String = password.chars().filter(|c| !c.is_whitespace()).collect();
    let ours = matches!(email.split_once('@'), Some((local, "icloud.com" | "me.com" | "mac.com")) if !local.is_empty());
    if !ours {
        bail!("Use your @icloud.com, @me.com or @mac.com address, even if you also have a domain of your own on iCloud.");
    }
    if password.is_empty() {
        bail!("Enter an app-specific password.");
    }
    if !password.is_ascii() {
        bail!("An app-specific password has only plain letters and dashes. Copy it again from Apple.");
    }
    Ok((email, password))
}

/// App-specific passwords, in the OS keychain beside Gmail's tokens.
pub struct PasswordStore;

impl PasswordStore {
    pub fn save(email: &str, password: &str) -> Result<()> {
        PASSWORDS.save(email, password)
    }

    pub fn load(email: &str) -> Result<Option<String>> {
        PASSWORDS.load(email)
    }

    pub fn delete(email: &str) -> Result<()> {
        PASSWORDS.delete(email)
    }
}

// ---- one connection ----

trait Io: AsyncRead + AsyncWrite + Unpin + Send + std::fmt::Debug {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send + std::fmt::Debug> Io for T {}

struct Conn {
    session: async_imap::Session<Box<dyn Io>>,
    /// The folder that is open, by its server name.
    open: Option<String>,
    last_used: Instant,
}

/// What opening a folder says about it.
#[derive(Debug, Default, Clone, Copy)]
struct Opened {
    exists: u32,
    uid_validity: u32,
    uid_next: u32,
}

struct Fetched {
    uid: u32,
    flags: Vec<String>,
    received_at: i64,
    header: Vec<u8>,
    text: Vec<u8>,
    body: Vec<u8>,
}

impl Conn {
    async fn connect(server: &Server, email: &str, password: &str) -> Result<Conn> {
        tokio::time::timeout(CONNECT_TIMEOUT, Conn::login(server, email, password))
            .await
            .map_err(|_| anyhow!("iCloud Mail didn't answer in time"))?
    }

    async fn login(server: &Server, email: &str, password: &str) -> Result<Conn> {
        // Apple wants the part before the @ for some accounts and the whole
        // address for others, and says to try the other when one is refused.
        let local = email.split('@').next().unwrap_or(email);
        let mut refused = String::new();
        for user in [email, local] {
            let stream = open_stream(server).await?;
            let mut client = async_imap::Client::new(stream);
            client
                .read_response()
                .await
                .context("greeting iCloud Mail")?
                .ok_or_else(|| anyhow!("iCloud Mail closed the connection"))?;
            match client.login(user, password).await {
                Ok(session) => return Ok(Conn { session, open: None, last_used: Instant::now() }),
                Err((async_imap::error::Error::No(why), _)) => refused = why,
                Err((e, _)) => return Err(e).context("signing in to iCloud Mail"),
            }
        }
        if refused.to_uppercase().contains("UNAVAILABLE") {
            bail!("iCloud Mail is unavailable right now");
        }
        tracing::info!("iCloud refused the sign-in: {refused}");
        Err(SignedOut(format!(
            "iCloud didn't accept the password for {email}. It has to be an app-specific password, \
             not your Apple Account password."
        ))
        .into())
    }

    /// Runs one command, handing `heard` everything the server says before its
    /// verdict. Used instead of the library's own calls because some of those
    /// drop a refused command's error.
    async fn ask(&mut self, command: &str, heard: impl FnMut(&Response<'_>) + Send) -> Result<()> {
        let out = tokio::time::timeout(COMMAND_TIMEOUT, self.exchange(command, heard))
            .await
            .map_err(|_| anyhow!("iCloud Mail stopped answering"))?;
        self.last_used = Instant::now();
        out
    }

    /// Runs a command whose verdict is all that matters.
    async fn command(&mut self, command: &str) -> Result<()> {
        self.ask(command, |_| {}).await
    }

    async fn exchange(&mut self, command: &str, mut heard: impl FnMut(&Response<'_>) + Send) -> Result<()> {
        let id = self.session.run_command(command).await?;
        loop {
            let r = self
                .session
                .read_response()
                .await
                .map_err(async_imap::error::Error::Io)?
                .ok_or(async_imap::error::Error::ConnectionLost)?;
            match r.parsed() {
                Response::Done { tag, status, outcome } if *tag == id => {
                    let said = outcome.information.as_deref().unwrap_or("no reason given").to_string();
                    return match status {
                        Status::Ok => Ok(()),
                        Status::Bad => Err(async_imap::error::Error::Bad(said).into()),
                        _ => Err(async_imap::error::Error::No(said).into()),
                    };
                }
                Response::Done { .. } => {}
                Response::Data { status: Status::Bye, .. } => {
                    return Err(async_imap::error::Error::ConnectionLost.into());
                }
                other => heard(other),
            }
        }
    }

    async fn select(&mut self, wire: &str) -> Result<Opened> {
        self.open = None;
        let mut o = Opened::default();
        self.ask(&format!("SELECT {}", quote(wire)), |r| match r {
            Response::MailboxData(MailboxDatum::Exists(n)) => o.exists = *n,
            Response::Data { outcome, .. } => match outcome.code {
                Some(ResponseCode::UidValidity(v)) => o.uid_validity = v,
                Some(ResponseCode::UidNext(n)) => o.uid_next = n,
                _ => {}
            },
            _ => {}
        })
        .await?;
        self.open = Some(wire.to_string());
        Ok(o)
    }

    async fn uids(&mut self) -> Result<Vec<u32>> {
        let mut out = Vec::new();
        self.ask("UID SEARCH ALL", |r| {
            if let Response::MailboxData(MailboxDatum::Search(found)) = r {
                out.extend(found.iter().copied());
            }
        })
        .await?;
        Ok(out)
    }

    async fn fetch(&mut self, uids: &[u32], what: &str) -> Result<Vec<Fetched>> {
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        self.ask(&format!("UID FETCH {} ({what})", uid_set(uids)), |r| {
            let Response::Fetch(_, attrs) = r else { return };
            let mut f =
                Fetched { uid: 0, flags: vec![], received_at: 0, header: vec![], text: vec![], body: vec![] };
            for a in attrs {
                match a {
                    AttributeValue::Uid(u) => f.uid = *u,
                    AttributeValue::Flags(fl) => f.flags = fl.iter().map(|x| x.to_string()).collect(),
                    AttributeValue::InternalDate(d) => {
                        f.received_at = chrono::DateTime::parse_from_str(d.trim(), "%d-%b-%Y %H:%M:%S %z")
                            .map(|d| d.timestamp_millis())
                            .unwrap_or(0)
                    }
                    AttributeValue::BodySection { section, data: Some(data), .. } => match section {
                        None => f.body = data.to_vec(),
                        Some(SectionPath::Full(MessageSection::Header)) => f.header = data.to_vec(),
                        Some(SectionPath::Full(MessageSection::Text)) => f.text = data.to_vec(),
                        _ => {}
                    },
                    _ => {}
                }
            }
            // A server may slip in news of other messages between these.
            if uids.contains(&f.uid) {
                out.push(f);
            }
        })
        .await?;
        Ok(out)
    }
}

async fn open_stream(server: &Server) -> Result<Box<dyn Io>> {
    let (host, port) = &server.imap;
    let tcp = tokio::net::TcpStream::connect((host.as_str(), *port))
        .await
        .context("reaching iCloud Mail")?;
    tcp.set_nodelay(true).ok();
    if !server.tls {
        return Ok(Box::new(tcp));
    }
    use tokio_rustls::rustls::{self, pki_types::ServerName};
    let roots = rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let tls = tokio_rustls::TlsConnector::from(Arc::new(config))
        .connect(ServerName::try_from(host.clone())?, tcp)
        .await
        .context("securing the connection to iCloud Mail")?;
    Ok(Box::new(tls))
}

/// The connection, for one piece of work.
///
/// It goes back for the next one only when the work says it is `done`. Work
/// that fails, or is dropped half way through a command, takes the connection
/// with it, rather than leaving one with an answer still on its way.
struct Lease<'a> {
    slot: tokio::sync::MutexGuard<'a, Option<Conn>>,
    conn: Conn,
}

impl Lease<'_> {
    fn done(mut self) {
        *self.slot = Some(self.conn);
    }
}

impl std::ops::Deref for Lease<'_> {
    type Target = Conn;
    fn deref(&self) -> &Conn {
        &self.conn
    }
}

impl std::ops::DerefMut for Lease<'_> {
    fn deref_mut(&mut self) -> &mut Conn {
        &mut self.conn
    }
}

// ---- the client ----

/// Everything one sync learned.
#[derive(Default)]
pub struct Pull {
    /// Mail that wasn't there last time.
    pub messages: Vec<Message>,
    /// How far each folder has been read, to be saved once the messages are.
    read_to: Vec<(i64, u32, u32)>,
}

pub struct IcloudClient {
    email: String,
    /// Read from the keychain when first needed, and then kept.
    password: tokio::sync::Mutex<Option<String>>,
    server: Server,
    db: Arc<Mutex<Db>>,
    account_id: i64,
    /// One connection, one thing at a time: IMAP is a conversation about
    /// whichever folder is open. It also means a move can't slip in between a
    /// sync reading a folder and noting what it read.
    conn: tokio::sync::Mutex<Option<Conn>>,
    /// The server's folder separator, once it has said.
    delimiter: Mutex<String>,
    /// Messages the last sync found nowhere. One that is still nowhere at the
    /// next has been deleted; one that turns up was only on the move.
    missing: Mutex<HashSet<String>>,
}

impl IcloudClient {
    pub fn new(email: &str, password: &str, db: Arc<Mutex<Db>>, account_id: i64) -> IcloudClient {
        IcloudClient::with_server(Server::icloud(), email, Some(password), db, account_id)
    }

    /// An account connected earlier, whose password is in the keychain.
    pub fn saved(email: &str, db: Arc<Mutex<Db>>, account_id: i64) -> IcloudClient {
        IcloudClient::with_server(Server::icloud(), email, None, db, account_id)
    }

    pub fn with_server(
        server: Server,
        email: &str,
        password: Option<&str>,
        db: Arc<Mutex<Db>>,
        account_id: i64,
    ) -> IcloudClient {
        IcloudClient {
            email: email.to_string(),
            password: tokio::sync::Mutex::new(password.map(str::to_string)),
            server,
            db,
            account_id,
            conn: tokio::sync::Mutex::new(None),
            delimiter: Mutex::new("/".into()),
            missing: Mutex::new(HashSet::new()),
        }
    }

    async fn password(&self) -> Result<String> {
        let mut known = self.password.lock().await;
        if let Some(p) = &*known {
            return Ok(p.clone());
        }
        let email = self.email.clone();
        // The keychain may stop to ask the user.
        let saved = tokio::task::spawn_blocking(move || PasswordStore::load(&email)).await??;
        let p = saved
            .ok_or_else(|| SignedOut(format!("The iCloud password for {} is gone. Sign in again.", self.email)))?;
        *known = Some(p.clone());
        Ok(p)
    }

    /// Tries an address and password, without keeping anything.
    pub async fn check(server: &Server, email: &str, password: &str) -> Result<()> {
        let mut conn = Conn::connect(server, email, password).await?;
        conn.select("INBOX").await.context("opening the iCloud inbox")?;
        let _ = conn.session.logout().await;
        Ok(())
    }

    /// The connection, opened if there isn't one or the last has dropped.
    async fn lease(&self) -> Result<Lease<'_>> {
        let mut slot = self.conn.lock().await;
        if let Some(mut conn) = slot.take() {
            let alive = conn.last_used.elapsed() < IDLE
                || matches!(tokio::time::timeout(CONNECT_TIMEOUT, conn.command("NOOP")).await, Ok(Ok(_)));
            if alive {
                return Ok(Lease { slot, conn });
            }
            tracing::info!("the iCloud connection had dropped, reconnecting");
        }
        let password = self.password().await?;
        let conn = Conn::connect(&self.server, &self.email, &password).await?;
        Ok(Lease { slot, conn })
    }

    fn folders(&self) -> Result<Vec<Folder>> {
        store::folders(self.db.lock().unwrap().conn(), self.account_id)
    }

    fn delimiter(&self) -> String {
        self.delimiter.lock().unwrap().clone()
    }

    /// Asks the server for its folders.
    async fn list(&self) -> Result<Vec<Folder>> {
        let mut c = self.lease().await?;
        let mut found = Vec::new();
        c.ask("LIST \"\" \"*\"", |r| {
            if let Response::MailboxData(MailboxDatum::List(l)) = r {
                if l.name_attributes.iter().any(|a| matches!(a, NameAttribute::NoSelect)) {
                    return;
                }
                found.push((
                    l.name.to_string(),
                    l.delimiter.as_deref().unwrap_or("").to_string(),
                    special_use(&l.name_attributes),
                ));
            }
        })
        .await
        .context("listing the iCloud folders")?;
        self.rename_old_junk(&mut c, &mut found).await?;
        c.done();
        if !found.iter().any(|(n, _, _)| n.eq_ignore_ascii_case("INBOX")) {
            bail!("iCloud didn't list an inbox");
        }
        if let Some((_, d, _)) = found.iter().find(|(_, d, _)| !d.is_empty()) {
            *self.delimiter.lock().unwrap() = d.clone();
        }
        let delimiter = self.delimiter();
        let mut listed: Vec<(String, String, Option<Role>)> = Vec::new();
        for (wire, _, special) in &found {
            let name = names::from_wire(wire, &delimiter);
            // One folder per role: the server's own word for it, or Apple's
            // name for it, which is all iCloud gives.
            let role = special.or_else(|| by_name(wire).filter(|r| !found.iter().any(|(_, _, s)| s == &Some(*r))));
            // What's inside Trash, spam or Drafts isn't a folder the user files into.
            let role = role.or_else(|| {
                let (parent, _) = wire.split_once(delimiter.as_str()).filter(|_| !delimiter.is_empty())?;
                matches!(by_name(parent), Some(Role::Trash | Role::Spam | Role::Ignored)).then_some(Role::Ignored)
            });
            listed.push((wire.to_string(), name, role));
        }
        store::set_folders(self.db.lock().unwrap().conn(), self.account_id, &listed)?;
        self.folders()
    }

    // ---- folders ----

    pub async fn labels(&self) -> Result<Vec<Label>> {
        Ok(self
            .list()
            .await?
            .into_iter()
            // "Junk" is the shelf the Junk sections stand on, not one of them.
            .filter(|f| f.role.is_none() && f.name != "Junk")
            .map(|f| Label { id: f.label, name: f.name, label_type: "user".into() })
            .collect())
    }

    /// Finds a folder by name, making it and any it sits in.
    pub async fn ensure_label(&self, name: &str) -> Result<String> {
        let name = name.trim().trim_matches('/');
        if name.is_empty() {
            bail!("a folder needs a name");
        }
        // The Junk shelf and iCloud's own Junk share a name here; the shelf is
        // the one that can be filed into.
        let find = |folders: &[Folder]| {
            let mut named: Vec<&Folder> = folders.iter().filter(|f| f.name.eq_ignore_ascii_case(name)).collect();
            named.sort_by_key(|f| f.role.is_some());
            named.first().map(|f| (*f).clone()).filter(|f| f.role.is_none() || name != "Junk")
        };
        let mut found = find(&self.list().await?);
        if found.is_none() {
            let wire = names::to_wire(name, &self.delimiter());
            self.create(&wire).await?;
            found = find(&self.list().await?);
        }
        let f = found.ok_or_else(|| anyhow!("iCloud didn't create the folder {name}"))?;
        if f.role.is_some() {
            bail!("iCloud already uses the name {name} for a folder of its own. Pick another name.");
        }
        Ok(f.label)
    }

    /// Junk's shelf still under the app's old name goes to the new one, its
    /// sections with it. The mail stays where it is, and if the server won't,
    /// the old name goes on working.
    async fn rename_old_junk(&self, c: &mut Conn, found: &mut [(String, String, Option<Role>)]) -> Result<()> {
        let (old, new) = (names::OLD_JUNK_ROOT, names::JUNK_ROOT);
        let Some(delimiter) = found.iter().find(|(wire, _, _)| wire == old).map(|(_, d, _)| d.clone()) else {
            return Ok(());
        };
        if found.iter().any(|(wire, _, _)| wire.eq_ignore_ascii_case(new)) {
            return Ok(());
        }
        // Not while it's open.
        c.select("INBOX").await?;
        if let Err(e) = c.command(&format!("RENAME {} {}", quote(old), quote(new))).await {
            tracing::warn!("iCloud kept the folder {old} under its old name: {e:#}");
            return Ok(());
        }
        let inside = format!("{old}{delimiter}");
        for (wire, _, _) in found.iter_mut() {
            if wire == old || (!delimiter.is_empty() && wire.starts_with(&inside)) {
                *wire = format!("{new}{}", &wire[old.len()..]);
                let _ = c.command(&format!("SUBSCRIBE {}", quote(wire))).await;
            }
        }
        store::renamed(self.db.lock().unwrap().conn(), self.account_id, old, new, &delimiter)
    }

    async fn create(&self, wire: &str) -> Result<()> {
        let delimiter = self.delimiter();
        let have: HashSet<String> = self.folders()?.into_iter().map(|f| f.wire.to_lowercase()).collect();
        let parts: Vec<&str> = if delimiter.is_empty() { vec![wire] } else { wire.split(&delimiter).collect() };
        for n in 1..=parts.len() {
            let path = parts[..n].join(&delimiter);
            if have.contains(&path.to_lowercase()) {
                continue;
            }
            let last = n == parts.len();
            let quoted = quote(&path);
            let mut c = self.lease().await?;
            match c.command(&format!("CREATE {quoted}")).await {
                // Some apps only show folders that are subscribed to.
                Ok(_) => {
                    let _ = c.command(&format!("SUBSCRIBE {quoted}")).await;
                    c.done();
                }
                // A parent may be there without being a mailbox to list, and
                // someone else may have just made this one.
                Err(e) if last && !e.to_string().to_uppercase().contains("EXISTS") => {
                    return Err(e)
                        .with_context(|| format!("creating the iCloud folder {}", names::from_wire(&path, &delimiter)));
                }
                Err(_) => {}
            }
        }
        Ok(())
    }

    fn folder_by_label(&self, label: &str) -> Result<Folder> {
        self.folders()?
            .into_iter()
            .find(|f| f.role.is_none() && f.label == label)
            .ok_or_else(|| anyhow!("that folder isn't in iCloud any more"))
    }

    pub async fn rename_label(&self, id: &str, name: &str) -> Result<()> {
        let folder = self.folder_by_label(id)?;
        let to = names::to_wire(name.trim(), &self.delimiter());
        // Renaming a folder takes its subfolders along, so by the time their
        // own turn comes there is nothing to do.
        if folder.wire == to {
            return Ok(());
        }
        let mut c = self.lease().await?;
        // Not while it's open.
        c.select("INBOX").await?;
        c.command(&format!("RENAME {} {}", quote(&folder.wire), quote(&to)))
            .await
            .with_context(|| format!("renaming the iCloud folder {}", folder.name))?;
        c.done();
        store::renamed(self.db.lock().unwrap().conn(), self.account_id, &folder.wire, &to, &self.delimiter())
    }

    /// Removes a folder. In iCloud that would delete the mail in it, so
    /// whatever is still there goes to the archive first, and the folder is
    /// only removed once the server says it's empty.
    pub async fn delete_label(&self, id: &str) -> Result<()> {
        let folder = self.folder_by_label(id)?;
        let archive = self.role_folder(Role::Archive).await?;
        let left = {
            let mut c = self.lease().await?;
            c.select(&folder.wire).await?;
            let left = c.uids().await?;
            c.done();
            left
        };
        self.move_uids(&folder, &left, &archive).await?;
        {
            let mut c = self.lease().await?;
            let now = c.select(&folder.wire).await?;
            if now.exists > 0 {
                bail!("the folder {} still has {} emails in it, so it was kept", folder.name, now.exists);
            }
            // Open another folder: this one is about to go.
            c.select("INBOX").await?;
            c.command(&format!("DELETE {}", quote(&folder.wire)))
                .await
                .with_context(|| format!("removing the iCloud folder {}", folder.name))?;
            c.done();
        }
        self.list().await?;
        Ok(())
    }

    async fn role_folder(&self, role: Role) -> Result<Folder> {
        let find = |fs: Vec<Folder>| fs.into_iter().find(|f| f.role == Some(role));
        if let Some(f) = find(self.folders()?) {
            return Ok(f);
        }
        if let Some(f) = find(self.list().await?) {
            return Ok(f);
        }
        let name = match role {
            Role::Archive => "Archive",
            Role::Trash => "Deleted Messages",
            Role::Spam => "Junk",
            Role::Sent => "Sent Messages",
            Role::Inbox | Role::Ignored => bail!("iCloud has no such folder"),
        };
        self.create(name).await?;
        find(self.list().await?).ok_or_else(|| anyhow!("iCloud has no {name} folder"))
    }

    // ---- reading ----

    /// Where a message is, looking again on the server if it's not known.
    /// Empty when it's nowhere: deleted, on the phone say.
    async fn locate(&self, id: &str) -> Result<Vec<(Folder, u32)>> {
        for look_again in [true, false] {
            let found = {
                let db = self.db.lock().unwrap();
                let at = store::locations(db.conn(), self.account_id, id)?;
                let folders = store::folders(db.conn(), self.account_id)?;
                at.into_iter()
                    .filter_map(|(f, uid)| folders.iter().find(|x| x.id == f).map(|x| (x.clone(), uid)))
                    .collect::<Vec<_>>()
            };
            if !found.is_empty() {
                return Ok(found);
            }
            if look_again {
                self.read_folders(&|_| {}).await?;
            }
        }
        Ok(Vec::new())
    }

    pub async fn get_message_full(&self, id: &str) -> Result<Message> {
        for attempt in 0..2 {
            let Some((folder, uid)) = self.locate(id).await?.into_iter().next() else { break };
            let (validity, got) = {
                let mut c = self.lease().await?;
                let opened = c.select(&folder.wire).await?;
                let got = c.fetch(&[uid], "UID FLAGS INTERNALDATE BODY.PEEK[]").await?.pop();
                c.done();
                (opened.uid_validity, got)
            };
            if let Some(f) = got {
                if validity == folder.uid_validity && !f.body.is_empty() {
                    let mut labels = flag_labels(&f.flags);
                    labels.extend(Some(folder.label).filter(|l| !l.is_empty()));
                    return parse::full(id, &f.body, f.received_at, labels);
                }
            }
            // Moved since it was last seen.
            if attempt == 0 {
                store::remove(self.db.lock().unwrap().conn(), folder.id, &[uid])?;
            }
        }
        bail!("that email isn't in iCloud any more")
    }

    pub async fn attachment(&self, message_id: &str, part: &str) -> Result<(Attachment, Vec<u8>)> {
        use base64::Engine as _;
        let m = self.get_message_full(message_id).await?;
        let info = m
            .attachments()
            .into_iter()
            .find(|a| a.part == part)
            .with_context(|| format!("that email has no attachment {part}"))?;
        let data = m.part(part).and_then(|p| p.body.as_ref()?.data.clone()).unwrap_or_default();
        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(data)
            .context("decoding the attachment")?;
        Ok((info, bytes))
    }

    /// Reads whatever has changed in every folder: new mail, and mail that has
    /// moved or gone. The first time, that is the whole mailbox.
    pub async fn pull(&self, progress: impl Fn(usize) + Sync) -> Result<Pull> {
        self.list().await?;
        let pull = self.read_folders(&progress).await?;
        self.read_flags().await?;

        let nowhere = store::reconcile(self.db.lock().unwrap().conn(), self.account_id)?;
        let mut missing = self.missing.lock().unwrap();
        let gone: Vec<String> = nowhere.intersection(&missing).cloned().collect();
        let db = self.db.lock().unwrap();
        for id in &gone {
            db.conn().execute(
                "DELETE FROM messages WHERE account_id = ?1 AND gmail_message_id = ?2",
                rusqlite::params![self.account_id, id],
            )?;
        }
        *missing = nowhere.into_iter().filter(|id| !gone.contains(id)).collect();
        Ok(pull)
    }

    /// Notes that everything in `pull` has been recorded, so the next one
    /// starts after it. Until then a failed sync is simply done over.
    pub fn commit(&self, pull: &Pull) -> Result<()> {
        let db = self.db.lock().unwrap();
        for (folder, validity, next) in &pull.read_to {
            store::set_uid_next(db.conn(), *folder, *validity, *next)?;
        }
        store::adopt_filed(db.conn(), self.account_id)
    }

    async fn read_folders(&self, progress: &(impl Fn(usize) + Sync)) -> Result<Pull> {
        let mut pull = Pull::default();
        let mut seen: HashMap<String, usize> = HashMap::new();
        for folder in self.folders()?.into_iter().filter(|f| f.role != Some(Role::Ignored)) {
            // Changed at all? The next number and the count between them give
            // away anything added or taken out, for one short question.
            let known = store::uids(self.db.lock().unwrap().conn(), folder.id)?;
            let (validity, next, count) = self.status(&folder).await?;
            if validity == folder.uid_validity
                && next == folder.uid_next
                && next > 0
                && count as usize == known.len()
            {
                continue;
            }
            let (opened, fresh) = self.changes(&folder).await?;
            for batch in fresh.chunks(FETCH_BATCH) {
                for m in self.read_batch(&folder, opened.uid_validity, batch).await? {
                    match seen.get(&m.id) {
                        // The same email in two folders, a note to self say.
                        Some(&i) => {
                            let already: &mut Message = &mut pull.messages[i];
                            for l in m.label_ids {
                                if !already.label_ids.contains(&l) {
                                    already.label_ids.push(l);
                                }
                            }
                        }
                        None => {
                            seen.insert(m.id.clone(), pull.messages.len());
                            pull.messages.push(m);
                        }
                    }
                }
                progress(pull.messages.len());
            }
            pull.read_to.push((folder.id, opened.uid_validity, opened.uid_next));
        }
        Ok(pull)
    }

    async fn status(&self, folder: &Folder) -> Result<(u32, u32, u32)> {
        use async_imap::imap_proto::StatusAttribute as S;
        let mut c = self.lease().await?;
        // A server may answer for the folder that is open from what it said
        // when it was opened, so that one is opened again instead.
        if c.open.as_deref() == Some(folder.wire.as_str()) {
            let o = c.select(&folder.wire).await?;
            c.done();
            return Ok((o.uid_validity, o.uid_next, o.exists));
        }
        let mut out = (0, 0, 0);
        c.ask(&format!("STATUS {} (MESSAGES UIDNEXT UIDVALIDITY)", quote(&folder.wire)), |r| {
            if let Response::MailboxData(MailboxDatum::Status { status, .. }) = r {
                for s in status {
                    match s {
                        S::UidValidity(v) => out.0 = *v,
                        S::UidNext(v) => out.1 = *v,
                        S::Messages(v) => out.2 = *v,
                        _ => {}
                    }
                }
            }
        })
        .await
        .with_context(|| format!("checking the iCloud folder {}", folder.name))?;
        c.done();
        Ok(out)
    }

    /// Drops what has left a folder from the map, and says what is new in it.
    async fn changes(&self, folder: &Folder) -> Result<(Opened, Vec<u32>)> {
        let mut c = self.lease().await?;
        let mut opened = c
            .select(&folder.wire)
            .await
            .with_context(|| format!("reading the iCloud folder {}", folder.name))?;
        let mut uids = c.uids().await?;
        uids.sort_unstable();
        // An answer that doesn't add up would read as mail deleted.
        if uids.len() < opened.exists as usize {
            bail!("iCloud listed {} of the {} emails in {}", uids.len(), opened.exists, folder.name);
        }
        if opened.uid_next == 0 {
            opened.uid_next = uids.last().map_or(1, |u| u + 1);
        }
        // Noted while the connection is still held, so no move of ours
        // can come between the question and the answer.
        let db = self.db.lock().unwrap();
        let mut read_to = folder.uid_next;
        if opened.uid_validity != folder.uid_validity {
            store::renumbered(db.conn(), folder.id, opened.uid_validity)?;
            read_to = 0;
        }
        let known = store::uids(db.conn(), folder.id)?;
        let there: HashSet<u32> = uids.iter().copied().collect();
        let gone: Vec<u32> = known.keys().copied().filter(|u| !there.contains(u)).collect();
        store::remove(db.conn(), folder.id, &gone)?;
        let mut fresh: Vec<u32> =
            uids.into_iter().filter(|u| *u >= read_to || !known.contains_key(u)).collect();
        fresh.reverse();
        c.done();
        Ok((opened, fresh))
    }

    async fn read_batch(&self, folder: &Folder, validity: u32, uids: &[u32]) -> Result<Vec<Message>> {
        // Sent mail is only read for who it went to.
        let preview = match folder.role {
            Some(Role::Sent) => String::new(),
            _ => format!(" BODY.PEEK[TEXT]<0.{PREVIEW_BYTES}>"),
        };
        let what = format!("UID FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS ({})]{preview}", parse::HEADERS);
        let mut c = self.lease().await?;
        if c.open.as_deref() != Some(folder.wire.as_str()) && c.select(&folder.wire).await?.uid_validity != validity {
            bail!("the iCloud folder {} changed while it was being read", folder.name);
        }
        let mut found = Vec::new();
        let mut out = Vec::new();
        for f in c.fetch(uids, &what).await.with_context(|| format!("reading the iCloud folder {}", folder.name))? {
            let mut labels = flag_labels(&f.flags);
            labels.extend(Some(folder.label.clone()).filter(|l| !l.is_empty()));
            let m = parse::metadata(&f.header, &f.text, f.received_at, labels);
            found.push((f.uid, m.id.clone()));
            out.push(m);
        }
        store::add(self.db.lock().unwrap().conn(), self.account_id, folder.id, &found)?;
        c.done();
        Ok(out)
    }

    /// Picks up mail read or starred somewhere else.
    async fn read_flags(&self) -> Result<()> {
        let Some(inbox) = self.folders()?.into_iter().find(|f| f.role == Some(Role::Inbox)) else {
            return Ok(());
        };
        let mut c = self.lease().await?;
        if c.select(&inbox.wire).await?.uid_validity != inbox.uid_validity {
            return Ok(());
        }
        let known = store::uids(self.db.lock().unwrap().conn(), inbox.id)?;
        let mut uids: Vec<u32> = known.keys().copied().collect();
        uids.sort_unstable_by(|a, b| b.cmp(a));
        uids.truncate(RECENT_FLAGS);
        let fetched = c.fetch(&uids, "UID FLAGS").await?;
        let db = self.db.lock().unwrap();
        for f in fetched {
            let id = &known[&f.uid];
            let Some(was) = store::labels(db.conn(), self.account_id, id)? else { continue };
            let now = flag_labels(&f.flags);
            let marks = |l: &&String| *l == label::UNREAD || *l == label::STARRED;
            if was.iter().filter(marks).collect::<HashSet<_>>() == now.iter().collect::<HashSet<_>>() {
                continue;
            }
            let mut labels: Vec<String> = was.iter().filter(|l| !marks(l)).cloned().collect();
            labels.extend(now);
            store::set_labels(db.conn(), self.account_id, id, &labels)?;
        }
        c.done();
        Ok(())
    }

    // ---- changing ----

    /// Puts labels on messages and takes them off, moving each message to the
    /// folder the result calls for.
    pub async fn batch_modify(&self, ids: &[String], add: &[&str], remove: &[&str]) -> Result<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let mut at: Vec<(&String, Vec<(Folder, u32)>)> = Vec::new();
        for id in ids {
            let found = self.locate(id).await?;
            if !found.is_empty() {
                at.push((id, found));
            } else if ids.len() == 1 {
                bail!("that email isn't in iCloud any more");
            } else {
                // One deleted on the phone shouldn't stop the other ninety-nine.
                tracing::warn!("skipping {id}, which isn't in iCloud any more");
            }
        }

        // Read and starred are marks on the message, wherever it is.
        for (mark, flag, set) in [
            (label::UNREAD, "\\Seen", false),
            (label::STARRED, "\\Flagged", true),
        ] {
            let sign = match (add.contains(&mark), remove.contains(&mark)) {
                (true, _) => set,
                (_, true) => !set,
                _ => continue,
            };
            let mut by_folder: BTreeMap<i64, (Folder, Vec<u32>)> = BTreeMap::new();
            for (f, uid) in at.iter().flat_map(|(_, places)| places) {
                by_folder.entry(f.id).or_insert_with(|| (f.clone(), vec![])).1.push(*uid);
            }
            for (folder, uids) in by_folder.values() {
                for chunk in uids.chunks(MOVE_BATCH) {
                    self.store(folder, chunk, flag, sign).await?;
                }
            }
        }

        // Then where each one goes.
        let mut moves: BTreeMap<(i64, i64), (Folder, Folder, Vec<u32>)> = BTreeMap::new();
        for (id, places) in &at {
            let filed: Vec<String> = {
                let db = self.db.lock().unwrap();
                store::labels(db.conn(), self.account_id, id)?.unwrap_or_default()
            };
            // The copy in Sent is the user's record of sending it.
            let only_sent = places.iter().all(|(f, _)| f.role == Some(Role::Sent));
            for (from, uid) in places {
                if from.role == Some(Role::Sent) && !only_sent {
                    continue;
                }
                let to = match destination(&from.label, &filed, add, remove) {
                    Destination::Stay => continue,
                    Destination::Role(r) => self.role_folder(r).await?,
                    Destination::Folder(l) => self.folder_by_label(&l)?,
                };
                if to.id != from.id {
                    moves
                        .entry((from.id, to.id))
                        .or_insert_with(|| (from.clone(), to.clone(), vec![]))
                        .2
                        .push(*uid);
                }
            }
        }
        for (from, to, uids) in moves.values() {
            self.move_uids(from, uids, to).await?;
        }

        // Mirror it here, the way every caller goes on to do as well.
        let db = self.db.lock().unwrap();
        for (id, _) in &at {
            db.apply_labels(self.account_id, id, add, remove)?;
        }
        Ok(())
    }

    async fn store(&self, folder: &Folder, uids: &[u32], flag: &str, set: bool) -> Result<()> {
        let mut c = self.lease().await?;
        let sign = if set { '+' } else { '-' };
        let command = format!("UID STORE {} {sign}FLAGS.SILENT ({flag})", uid_set(uids));
        if c.select(&folder.wire).await?.uid_validity != folder.uid_validity {
            bail!("the iCloud folder {} was renumbered; check for new mail and try again", folder.name);
        }
        c.command(&command).await.context("marking mail in iCloud")?;
        c.done();
        Ok(())
    }

    /// Moves messages between folders and learns their new numbers.
    async fn move_uids(&self, from: &Folder, uids: &[u32], to: &Folder) -> Result<()> {
        for chunk in uids.chunks(MOVE_BATCH) {
            let mut c = self.lease().await?;
            // Whatever lands in the target from here on is numbered
            // from this up. iCloud doesn't say which number each
            // message got, so they are looked up by Message-ID after.
            let before = c.select(&to.wire).await?;
            if c.select(&from.wire).await?.uid_validity != from.uid_validity {
                bail!("the iCloud folder {} was renumbered; check for new mail and try again", from.name);
            }
            // iCloud doesn't list MOVE among its capabilities, but has it.
            c.command(&format!("UID MOVE {} {}", uid_set(chunk), quote(&to.wire)))
                .await
                .with_context(|| format!("moving mail to {} in iCloud", to.name))?;
            store::remove(self.db.lock().unwrap().conn(), from.id, chunk)?;

            let after = c.select(&to.wire).await?;
            let known = self.folders()?.into_iter().find(|f| f.id == to.id).map_or(0, |f| f.uid_validity);
            if known == 0 {
                // Just made, and never read.
                store::renumbered(self.db.lock().unwrap().conn(), to.id, after.uid_validity)?;
            } else if after.uid_validity != known {
                // Renumbered since: the next sync finds them.
                c.done();
                continue;
            }
            let landed: Vec<u32> = c.uids().await?.into_iter().filter(|u| *u >= before.uid_next).collect();
            let what = format!("UID INTERNALDATE BODY.PEEK[HEADER.FIELDS ({})]", parse::HEADERS);
            let mut found = Vec::new();
            for part in landed.chunks(MOVE_BATCH) {
                for f in c.fetch(part, &what).await? {
                    found.push((f.uid, parse::message_id(&parse::headers(&f.header), f.received_at)));
                }
            }
            store::add(self.db.lock().unwrap().conn(), self.account_id, to.id, &found)?;
            c.done();
        }
        Ok(())
    }

    // ---- sending ----

    /// Sends the reply the app wrote, and keeps a copy in Sent, which iCloud
    /// leaves to the mail app.
    pub async fn send_message(&self, raw: &str) -> Result<()> {
        use base64::Engine as _;
        use lettre::transport::smtp::authentication::Credentials;
        use lettre::{AsyncSmtpTransport, AsyncTransport, Tokio1Executor};

        let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(raw)?;
        let raw = String::from_utf8(raw).context("the message isn't text")?;
        let to = parse::recipients(&raw)
            .iter()
            .map(|a| a.parse().with_context(|| format!("{a} isn't an address iCloud can send to")))
            .collect::<Result<Vec<_>>>()?;
        let envelope = lettre::address::Envelope::new(Some(self.email.parse()?), to)?;
        let domain = self.email.rsplit('@').next().unwrap_or("icloud.com");
        let message = parse::outgoing(&raw, domain);

        let (host, port) = &self.server.smtp;
        let builder = if self.server.tls {
            AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(host)?
        } else {
            AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(host)
        };
        let sent = builder
            .port(*port)
            .credentials(Credentials::new(self.email.clone(), self.password().await?))
            .timeout(Some(CONNECT_TIMEOUT))
            .build()
            .send_raw(&envelope, message.as_bytes())
            .await;
        if let Err(e) = sent {
            bail!("iCloud didn't send it: {e}");
        }

        // It has gone. Failing to file the copy mustn't read as "not sent",
        // or the user sends it twice.
        if let Err(e) = self.keep_copy(&message).await {
            tracing::warn!("couldn't save the sent copy in iCloud: {e:#}");
        }
        Ok(())
    }

    async fn keep_copy(&self, message: &str) -> Result<()> {
        let sent = self.role_folder(Role::Sent).await?;
        let mut c = self.lease().await?;
        tokio::time::timeout(COMMAND_TIMEOUT, c.session.append(&sent.wire, Some("(\\Seen)"), None, message)).await??;
        c.done();
        Ok(())
    }
}

fn flag_labels(flags: &[String]) -> Vec<String> {
    let has = |f: &str| flags.iter().any(|x| x.eq_ignore_ascii_case(f));
    let mut out = Vec::new();
    if !has("\\Seen") {
        out.push(label::UNREAD.to_string());
    }
    if has("\\Flagged") {
        out.push(label::STARRED.to_string());
    }
    out
}

fn special_use(attrs: &[NameAttribute]) -> Option<Role> {
    attrs.iter().find_map(|a| match a {
        NameAttribute::Sent => Some(Role::Sent),
        NameAttribute::Trash => Some(Role::Trash),
        NameAttribute::Junk => Some(Role::Spam),
        NameAttribute::Archive => Some(Role::Archive),
        NameAttribute::Drafts => Some(Role::Ignored),
        _ => None,
    })
}

/// iCloud's names for its own folders, as the server spells them.
fn by_name(wire: &str) -> Option<Role> {
    Some(match wire.to_lowercase().as_str() {
        "inbox" => Role::Inbox,
        "sent messages" => Role::Sent,
        "deleted messages" => Role::Trash,
        "junk" => Role::Spam,
        "archive" => Role::Archive,
        "drafts" | "notes" => Role::Ignored,
        _ => return None,
    })
}

#[derive(Debug, PartialEq, Eq)]
enum Destination {
    Stay,
    Role(Role),
    Folder(String),
}

/// Where a change of labels sends a message that sits in the folder `here`
/// stands for. `filed` is every label the local copy has on it.
fn destination(here: &str, filed: &[String], add: &[&str], remove: &[&str]) -> Destination {
    for (l, role) in [(label::TRASH, Role::Trash), (label::SPAM, Role::Spam), (label::INBOX, Role::Inbox)] {
        if add.contains(&l) {
            return Destination::Role(role);
        }
    }
    let leaving = !here.is_empty() && remove.contains(&here);
    let out_of_inbox = remove.contains(&label::INBOX);
    let named = add.iter().find(|l| store::is_folder_label(l)).map(|l| l.to_string());
    match named {
        Some(l) if leaving || out_of_inbox => return Destination::Folder(l),
        _ if !leaving => return Destination::Stay,
        _ => {}
    }
    // Leaving with nowhere named: the folder it was already down for.
    match filed.iter().rev().find(|l| store::is_folder_label(l) && !remove.contains(&l.as_str())) {
        Some(l) => Destination::Folder(l.clone()),
        None => Destination::Role(Role::Archive),
    }
}


#[cfg(test)]
mod tests;
