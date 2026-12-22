//! The iCloud client against a real mail server: Dovecot, run on this machine
//! with folders named as iCloud names them. Skipped unless asked for, since it
//! needs Dovecot 2.3 installed and to be run as root:
//!
//!     cargo test --lib icloud -- --include-ignored

use super::*;
use crate::mail::{is_signed_out, MailClient};
use crate::model::Address;
use crate::sync::{SyncEngine, SyncReport};
use std::process::{Child, Command, Stdio};

fn ids(l: &[&str]) -> Vec<String> {
    l.iter().map(|s| s.to_string()).collect()
}

#[test]
fn a_change_of_labels_says_which_folder() {
    use Destination as D;
    let none: Vec<String> = vec![];
    // Archive, trash, spam, and back.
    assert_eq!(destination("INBOX", &none, &[], &["INBOX"]), D::Role(Role::Archive));
    assert_eq!(destination("INBOX", &none, &["TRASH"], &["INBOX"]), D::Role(Role::Trash));
    assert_eq!(destination("INBOX", &none, &["SPAM"], &["INBOX"]), D::Role(Role::Spam));
    assert_eq!(destination("", &none, &["INBOX"], &["mbx1"]), D::Role(Role::Inbox));
    // Out of Trash with nowhere named isn't left in it.
    assert_eq!(destination("TRASH", &none, &[], &["TRASH"]), D::Role(Role::Archive));
    // Marks don't move anything.
    assert_eq!(destination("INBOX", &none, &["STARRED"], &["UNREAD"]), D::Stay);
    // Filed out of the inbox, and filed while it waits there.
    assert_eq!(destination("INBOX", &none, &["mbx1"], &["INBOX"]), D::Folder("mbx1".into()));
    assert_eq!(destination("INBOX", &none, &["mbx1"], &[]), D::Stay);
    // What was filed while it waited goes to its folder when it leaves.
    assert_eq!(destination("INBOX", &ids(&["INBOX", "mbx1"]), &[], &["INBOX"]), D::Folder("mbx1".into()));
    // One folder into another.
    assert_eq!(destination("mbx1", &ids(&["mbx1"]), &["mbx2"], &["mbx1"]), D::Folder("mbx2".into()));
    // Archiving what is already archived.
    assert_eq!(destination("", &none, &[], &["INBOX"]), D::Stay);
}

#[test]
fn only_apples_addresses_and_a_real_password_are_tried() {
    assert_eq!(
        clean_sign_in(" Ana@iCloud.com ", " abcd-efgh-ijkl-mnop\n").unwrap(),
        ("ana@icloud.com".into(), "abcd-efgh-ijkl-mnop".into())
    );
    assert!(clean_sign_in("ana@example.com", "x").is_err());
    assert!(clean_sign_in("@me.com", "x").is_err());
    assert!(clean_sign_in("ana@me.com", "  ").is_err());
}

/// With encryption on, as it always is outside these tests, a server that
/// can't prove itself is an error, for reading and for sending, and never gets
/// the password.
#[tokio::test(flavor = "multi_thread")]
async fn a_server_that_isnt_apples_is_refused() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let heard = Arc::new(Mutex::new(Vec::<u8>::new()));
    let log = heard.clone();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let log = log.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                // Speaks first, as mail servers do; to a secure client it's noise.
                let _ = socket.write_all(b"220 hello\r\n").await;
                while let Ok(n @ 1..) = socket.read(&mut buf).await {
                    log.lock().unwrap().extend(&buf[..n]);
                    let reply: &[u8] = if buf.starts_with(b"EHLO") {
                        b"250-x\r\n250-AUTH PLAIN\r\n250 STARTTLS\r\n"
                    } else {
                        b"220 ok\r\n"
                    };
                    let _ = socket.write_all(reply).await;
                }
            });
        }
    });
    let here = ("localhost".to_string(), port);
    let server = Server { imap: here.clone(), smtp: here, tls: true };
    let e = IcloudClient::check(&server, ANA, PASSWORD).await.unwrap_err();
    assert!(e.to_string().contains("securing"), "{e:#}");

    use base64::Engine as _;
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode("To: friend@example.com\r\nFrom: ana@icloud.com\r\nSubject: x\r\n\r\nHello");
    let e = App::new(server).mail.send_message(&raw, None).await.unwrap_err();
    assert!(e.to_string().contains("didn't send"), "{e:#}");
    let heard = String::from_utf8_lossy(&heard.lock().unwrap()).into_owned();
    assert!(heard.contains("STARTTLS") && !heard.contains("AUTH") && !heard.contains(PASSWORD));
}

// ---- Dovecot ----

const PASSWORD: &str = "abcd-efgh-ijkl-mnop";

struct Dovecot {
    process: Child,
    dir: std::path::PathBuf,
    port: u16,
}

impl Drop for Dovecot {
    fn drop(&mut self) {
        let _ = Command::new("dovecot").arg("-c").arg(self.dir.join("dovecot.conf")).arg("stop").status();
        let _ = self.process.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

impl Dovecot {
    fn start() -> Dovecot {
        let dir = std::env::temp_dir().join(format!("pgeon-dovecot-{:08x}", rand::random::<u32>()));
        std::fs::create_dir_all(dir.join("mail")).unwrap();
        let port = free_port();
        let d = dir.display();
        // One account that signs in by address, one only by the part before
        // the @, as Apple says may happen.
        std::fs::write(
            dir.join("users"),
            format!("ana@icloud.com:{{PLAIN}}{PASSWORD}\nben:{{PLAIN}}{PASSWORD}\n"),
        )
        .unwrap();
        std::fs::write(
            dir.join("dovecot.conf"),
            format!(
                "base_dir = {d}/run\nstate_dir = {d}/state\nlog_path = {d}/log\nprotocols = imap\nlisten = 127.0.0.1\n\
                 ssl = no\ndisable_plaintext_auth = no\nauth_mechanisms = plain login\n\
                 mail_uid = mail\nmail_gid = mail\nfirst_valid_uid = 1\nfirst_valid_gid = 1\n\
                 mail_location = maildir:{d}/mail/%u:LAYOUT=fs\nmaildir_stat_dirs = yes\n\
                 imap_capability = IMAP4 IMAP4rev1 CONDSTORE ENABLE QRESYNC NAMESPACE\n\
                 passdb {{\n driver = passwd-file\n args = scheme=PLAIN username_format=%u {d}/users\n}}\n\
                 userdb {{\n driver = static\n args = uid=mail gid=mail home={d}/mail/%u\n}}\n\
                 namespace inbox {{\n inbox = yes\n separator = /\n}}\n\
                 service imap-login {{\n inet_listener imap {{\n port = {port}\n }}\n inet_listener imaps {{\n port = 0\n }}\n}}\n",
            ),
        )
        .unwrap();
        assert!(Command::new("chown").args(["-R", "mail:mail"]).arg(dir.join("mail")).status().unwrap().success());
        let process = Command::new("dovecot")
            .arg("-F")
            .arg("-c")
            .arg(dir.join("dovecot.conf"))
            .stderr(Stdio::null())
            .spawn()
            .expect("Dovecot isn't installed");
        for _ in 0..100 {
            if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        Dovecot { process, dir, port }
    }

    fn server(&self, smtp: u16) -> Server {
        Server { imap: ("127.0.0.1".into(), self.port), smtp: ("127.0.0.1".into(), smtp), tls: false }
    }
}

/// The user's phone: another app signed in to the same mailbox.
struct Phone(Conn);

impl Phone {
    async fn new(server: &Server) -> Phone {
        let mut phone = Phone(Conn::connect(server, "ana@icloud.com", PASSWORD).await.unwrap());
        for f in ["Sent Messages", "Deleted Messages", "Junk", "Archive", "Drafts"] {
            let _ = phone.0.command(&format!("CREATE {}", quote(f))).await;
        }
        phone
    }

    async fn put(&mut self, folder: &str, flags: &str, id: &str, from: &str, to: &str, subject: &str) {
        let mail = format!(
            "Message-ID: <{id}@test>\r\nFrom: {from}\r\nTo: {to}\r\nSubject: {subject}\r\n\
             Date: Mon, 1 Dec 2025 10:00:00 +0000\r\n\r\nThis is {subject}.\r\n"
        );
        self.0.session.append(quote(folder).trim_matches('"'), Some(flags), None, mail).await.unwrap();
    }

    /// The subjects in a folder, in order.
    async fn subjects(&mut self, folder: &str) -> Vec<String> {
        self.0.select(folder).await.unwrap();
        let uids = self.0.uids().await.unwrap();
        let what = format!("UID BODY.PEEK[HEADER.FIELDS ({})]", parse::HEADERS);
        let mut out: Vec<String> = self
            .0
            .fetch(&uids, &what)
            .await
            .unwrap()
            .iter()
            .map(|f| {
                parse::headers(&f.header)
                    .iter()
                    .find(|h| h.name.eq_ignore_ascii_case("subject"))
                    .map(|h| h.value.clone())
                    .unwrap_or_default()
            })
            .collect();
        out.sort();
        out
    }

    async fn uid_of(&mut self, folder: &str, subject: &str) -> u32 {
        self.0.select(folder).await.unwrap();
        for uid in self.0.uids().await.unwrap() {
            let f = self.0.fetch(&[uid], "UID BODY.PEEK[]").await.unwrap().remove(0);
            if String::from_utf8_lossy(&f.body).contains(&format!("Subject: {subject}\r\n")) {
                return uid;
            }
        }
        panic!("no {subject} in {folder}");
    }

    async fn moves(&mut self, from: &str, subject: &str, to: &str) {
        let uid = self.uid_of(from, subject).await;
        self.0.command(&format!("UID MOVE {uid} {}", quote(to))).await.unwrap();
    }
}

struct App {
    db: Arc<Mutex<Db>>,
    account: i64,
    mail: Arc<MailClient>,
}

impl App {
    fn new(server: Server) -> App {
        let db = Db::open_in_memory().unwrap();
        let account = db.upsert_account(&Address::parse("ana@icloud.com").unwrap()).unwrap();
        db.set_provider(account, crate::mail::Provider::Icloud).unwrap();
        let db = Arc::new(Mutex::new(db));
        let client = IcloudClient::with_server(server, "ana@icloud.com", Some(PASSWORD), db.clone(), account);
        App { db, account, mail: Arc::new(MailClient::Icloud(client)) }
    }

    fn client(&self) -> &IcloudClient {
        let MailClient::Icloud(c) = &*self.mail else { unreachable!() };
        c
    }

    /// What the app does when it checks for mail.
    async fn sync(&self) -> SyncReport {
        let engine = SyncEngine::new(self.mail.clone(), self.db.clone(), self.account);
        match engine.incremental_sync().await.unwrap() {
            Some(r) => r,
            None => engine.initial_sync(|_| {}).await.unwrap(),
        }
    }

    fn id(&self, subject: &str) -> String {
        self.row(subject).unwrap_or_else(|| panic!("no {subject} in the app")).0
    }

    /// (id, labels, placement, folder name)
    fn row(&self, subject: &str) -> Option<(String, Vec<String>, String, Option<String>)> {
        self.db
            .lock()
            .unwrap()
            .conn()
            .query_row(
                "SELECT gmail_message_id, label_ids, placement, (SELECT name FROM folders WHERE id = folder_id)
                 FROM messages WHERE subject = ?1",
                [subject],
                |r| Ok((r.get(0)?, r.get::<_, String>(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .unwrap()
            .map(|(id, l, p, f)| (id, serde_json::from_str(&l).unwrap(), p, f))
    }

    fn labels(&self, subject: &str) -> Vec<String> {
        self.row(subject).unwrap().1
    }
}

use rusqlite::OptionalExtension;

const ANA: &str = "ana@icloud.com";

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Dovecot"]
async fn a_mailbox_is_read_and_kept_in_step() {
    let dovecot = Dovecot::start();
    let mut phone = Phone::new(&dovecot.server(0)).await;
    phone.0.command("CREATE \"Trips\"").await.unwrap();
    phone.0.command("CREATE \"Trips/Caf&AOk-s\"").await.unwrap();
    phone.put("Sent Messages", "(\\Seen)", "s1", ANA, "Friend <friend@example.com>", "To a friend").await;
    // Known from before: their older mail came first.
    phone.put("Archive", "(\\Seen)", "a1", "Known <known@example.com>", ANA, "Old mail").await;
    phone.put("Trips/Caf&AOk-s", "(\\Seen)", "t1", "Known <known@example.com>", ANA, "A table").await;
    tokio::time::sleep(Duration::from_millis(1100)).await;
    phone.put("INBOX", "()", "i1", "Friend <friend@example.com>", ANA, "From a friend").await;
    phone.put("INBOX", "(\\Seen \\Flagged)", "i2", "Known <known@example.com>", ANA, "From someone known").await;
    phone.put("INBOX", "()", "i3", "Stranger <stranger@example.org>", ANA, "From a stranger").await;
    phone.put("Junk", "()", "j1", "Spam <spam@example.net>", ANA, "Win big").await;
    phone.put("Drafts", "()", "d1", ANA, "x@example.com", "A draft").await;

    let app = App::new(dovecot.server(0));
    let r = app.sync().await;
    assert_eq!((r.sent_scanned, r.inbox_classified, r.history_scanned), (1, 3, 3), "{r:?}");

    // Read, starred and in the right place.
    assert_eq!(app.labels("From a friend"), ["UNREAD", "INBOX"]);
    assert_eq!(app.labels("From someone known"), ["STARRED", "INBOX"]);
    assert_eq!(app.labels("Old mail"), Vec::<String>::new());
    assert_eq!(app.labels("Win big"), ["UNREAD", "SPAM"]);
    assert_eq!(app.row("A table").unwrap().3.as_deref(), Some("Trips/Cafés"));
    assert!(app.row("A draft").is_none(), "drafts aren't mail");

    // The gate moved the stranger out of the inbox, on the server too.
    assert_eq!(app.row("From a stranger").unwrap().2, "gatekeeper");
    assert_eq!(phone.subjects("INBOX").await, ["From a friend", "From someone known"]);
    assert_eq!(phone.subjects("Gatekeeper").await, ["From a stranger"]);

    // Nothing new, nothing done.
    let r = app.sync().await;
    assert_eq!((r.messages_seen, r.gated), (0, 0), "{r:?}");
    assert_eq!(app.row("From a stranger").unwrap().2, "gatekeeper");

    // New mail, and things done on the phone.
    phone.put("INBOX", "()", "i4", "Friend <friend@example.com>", ANA, "Another").await;
    phone.moves("INBOX", "From a friend", "Archive").await;
    phone.moves("Archive", "Old mail", "Trips").await;
    let uid = phone.uid_of("INBOX", "From someone known").await;
    phone.0.command(&format!("UID STORE {uid} -FLAGS (\\Seen \\Flagged)")).await.unwrap();
    let before = app.id("From a friend");
    let r = app.sync().await;
    assert_eq!(r.messages_seen, 1, "{r:?}");
    assert_eq!(app.labels("Another"), ["UNREAD", "INBOX"]);
    assert_eq!(app.labels("From a friend"), ["UNREAD"]);
    assert_eq!(app.id("From a friend"), before, "a move keeps the id");
    assert_eq!(app.row("Old mail").unwrap().3.as_deref(), Some("Trips"));
    assert_eq!(app.labels("From someone known"), ["INBOX", "UNREAD"]);

    // Deleted for good on the phone: gone here once two syncs agree.
    let uid = phone.uid_of("INBOX", "Another").await;
    phone.0.command(&format!("UID STORE {uid} +FLAGS (\\Deleted)")).await.unwrap();
    phone.0.command("EXPUNGE").await.unwrap();
    app.sync().await;
    assert!(app.row("Another").is_some());
    app.sync().await;
    assert!(app.row("Another").is_none());
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Dovecot"]
async fn mail_goes_where_its_labels_say() {
    let dovecot = Dovecot::start();
    let mut phone = Phone::new(&dovecot.server(0)).await;
    phone.put("Sent Messages", "(\\Seen)", "s1", ANA, "friend@example.com", "Hello").await;
    let subjects = ["One", "Two", "Three", "Four", "Five"];
    for s in subjects {
        phone.put("INBOX", "()", s, "Friend <friend@example.com>", ANA, s).await;
    }
    let app = App::new(dovecot.server(0));
    app.sync().await;
    let id = |s: &str| app.id(s);
    let mail = &app.mail;

    // Archive, bin, mark as spam, and take each back.
    mail.modify_message(&id("One"), &[], &["INBOX"]).await.unwrap();
    mail.trash(&id("Two")).await.unwrap();
    mail.modify_message(&id("Three"), &["SPAM"], &["INBOX"]).await.unwrap();
    assert_eq!(phone.subjects("Archive").await, ["One"]);
    assert_eq!(phone.subjects("Deleted Messages").await, ["Two"]);
    assert_eq!(phone.subjects("Junk").await, ["Three"]);
    // Straight after a move, with no sync between.
    let body = mail.get_message_full(&id("One")).await.unwrap();
    assert_eq!(crate::commands::extract_part(&body, "text/plain").unwrap().trim(), "This is One.");
    mail.modify_message(&id("One"), &["INBOX"], &[]).await.unwrap();
    mail.batch_trash(&[id("Two")], false, &[]).await.unwrap();
    assert_eq!(phone.subjects("Archive").await, ["Two"], "out of Trash, into the archive");
    mail.modify_message(&id("Three"), &["INBOX"], &["SPAM"]).await.unwrap();
    assert_eq!(phone.subjects("INBOX").await, ["Five", "Four", "One", "Three"]);

    // Read and starred.
    mail.modify_message(&id("Four"), &["STARRED"], &["UNREAD"]).await.unwrap();
    let uid = phone.uid_of("INBOX", "Four").await;
    let flags = phone.0.fetch(&[uid], "UID FLAGS").await.unwrap().remove(0).flags.join(" ");
    assert!(flags.contains("Seen") && flags.contains("Flagged"), "{flags}");

    // A folder for mail that stays in the inbox is remembered, and used when
    // the mail leaves.
    let trips = mail.ensure_label("Trips/Rome").await.unwrap();
    assert_eq!(mail.ensure_label("Trips/Rome").await.unwrap(), trips);
    mail.modify_message(&id("Five"), &[&trips], &[]).await.unwrap();
    assert_eq!(phone.subjects("Trips/Rome").await, Vec::<String>::new());
    app.sync().await;
    assert!(app.labels("Five").contains(&trips), "a sync leaves it noted");
    mail.modify_message(&id("Five"), &[], &["INBOX"]).await.unwrap();
    assert_eq!(phone.subjects("Trips/Rome").await, ["Five"]);

    // Junk has its own shelf, apart from iCloud's spam folder.
    let junk = mail.ensure_label("Junk/Newsletters").await.unwrap();
    mail.batch_modify(&[id("One"), id("Three")], &[&junk], &["INBOX"]).await.unwrap();
    assert_eq!(phone.subjects("pgeon Junk/Newsletters").await, ["One", "Three"]);

    // From when the app was Glacier: the shelf is renamed where it is, and the
    // sections keep their labels and their mail.
    phone.0.command("RENAME \"pgeon Junk\" \"Glacier Junk\"").await.unwrap();
    store::renamed(app.db.lock().unwrap().conn(), app.account, "pgeon Junk", "Glacier Junk", "/").unwrap();
    app.sync().await;
    assert_eq!(phone.subjects("pgeon Junk/Newsletters").await, ["One", "Three"]);
    assert_eq!(mail.ensure_label("Junk/Newsletters").await.unwrap(), junk);
    assert!(app.labels("One").contains(&junk) && app.labels("Three").contains(&junk));
    let names: Vec<String> = mail.labels().await.unwrap().into_iter().map(|l| l.name).collect();
    assert!(names.contains(&"Junk/Newsletters".to_string()) && !names.contains(&"Junk".to_string()), "{names:?}");

    // Renaming keeps the label; subfolders come along.
    let parent = mail.ensure_label("Trips").await.unwrap();
    mail.rename_label(&parent, "Travel").await.unwrap();
    mail.rename_label(&trips, "Travel/Rome").await.unwrap();
    assert_eq!(phone.subjects("Travel/Rome").await, ["Five"]);
    assert_eq!(mail.ensure_label("Travel/Rome").await.unwrap(), trips);

    // Removing a folder never removes mail.
    mail.delete_label(&trips).await.unwrap();
    assert_eq!(phone.subjects("Archive").await, ["Five", "Two"]);
    assert!(mail.modify_message(&id("Five"), &[&trips], &["INBOX"]).await.is_err());

    // Every message is still there, once, after all that.
    app.sync().await;
    app.sync().await;
    for s in subjects {
        assert!(app.row(s).is_some(), "{s}");
        assert_eq!(app.client().locate(&id(s)).await.unwrap().len(), 1, "{s}");
    }
    // And iCloud's own folders can't be taken over.
    assert!(mail.ensure_label("Archive").await.is_err());
    assert!(mail.spam_ids().await.is_err() && mail.batch_delete(&[id("One")]).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Dovecot"]
async fn signing_in_and_dropped_connections() {
    let dovecot = Dovecot::start();
    let server = dovecot.server(0);
    IcloudClient::check(&server, ANA, PASSWORD).await.unwrap();
    IcloudClient::check(&server, "ben@icloud.com", PASSWORD).await.unwrap();
    let e = IcloudClient::check(&server, ANA, "wrong").await.unwrap_err();
    assert!(is_signed_out(&e) && e.to_string().contains("app-specific"), "{e:#}");
    let nobody = Server { imap: ("127.0.0.1".into(), free_port()), ..server.clone() };
    let e = IcloudClient::check(&nobody, ANA, PASSWORD).await.unwrap_err();
    assert!(!is_signed_out(&e), "being offline isn't being signed out: {e:#}");

    let mut phone = Phone::new(&server).await;
    phone.put("INBOX", "()", "i1", "a@example.com", ANA, "Hello").await;
    let app = App::new(server);
    app.sync().await;
    // The server hangs up, and some time passes.
    {
        let mut slot = app.client().conn.lock().await;
        let conn = slot.as_mut().unwrap();
        let _ = conn.session.logout().await;
        conn.last_used = Instant::now() - Duration::from_secs(600);
    }
    app.mail.get_message_full(&app.id("Hello")).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Dovecot"]
async fn a_reply_is_sent_once_and_kept_in_sent() {
    use base64::Engine as _;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let dovecot = Dovecot::start();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    // Just enough of a mail server to take one message.
    let smtp = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let (r, mut w) = socket.into_split();
        let mut lines = BufReader::new(r).lines();
        let (mut said, mut data) = (Vec::new(), None::<Vec<String>>);
        w.write_all(b"220 test\r\n").await.unwrap();
        while let Ok(Some(l)) = lines.next_line().await {
            if let Some(d) = &mut data {
                if l == "." {
                    said.push(d.join("\n"));
                    data = None;
                    w.write_all(b"250 taken\r\n").await.unwrap();
                } else {
                    d.push(l);
                }
                continue;
            }
            let reply: &[u8] = match l.get(..4).unwrap_or("") {
                "EHLO" => b"250-test\r\n250 AUTH PLAIN LOGIN\r\n",
                "AUTH" => b"235 ok\r\n",
                "DATA" => {
                    data = Some(vec![]);
                    b"354 go on\r\n"
                }
                "QUIT" => b"221 bye\r\n",
                _ => b"250 ok\r\n",
            };
            let quit = l == "QUIT";
            said.push(l);
            w.write_all(reply).await.unwrap();
            if quit {
                break;
            }
        }
        said
    });

    let mut phone = Phone::new(&dovecot.server(port)).await;
    let app = App::new(dovecot.server(port));
    let raw = "To: friend@example.com\r\nFrom: ana@icloud.com\r\nSubject: Re: Café\r\nMIME-Version: 1.0\r\n\
               Content-Type: text/plain; charset=UTF-8\r\nIn-Reply-To: <x@test>\r\nReferences: <x@test>\r\n\r\nÀ bientôt";
    let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw);
    app.mail.send_message(&encoded, None).await.unwrap();
    // The pooled connection closes with its transport.
    let said = tokio::time::timeout(Duration::from_secs(10), smtp).await.unwrap().unwrap();
    assert!(said.iter().any(|l| l.starts_with("MAIL FROM:<ana@icloud.com>")), "{said:?}");
    assert!(said.iter().any(|l| l.starts_with("RCPT TO:<friend@example.com>")), "{said:?}");
    let sent = said.iter().filter(|l| l.contains("Message-ID:") || l.contains("Message-Id:")).count();
    assert_eq!(sent, 1, "{said:?}");
    assert_eq!(phone.subjects("Sent Messages").await, ["Re: Café"]);
    // Which is enough for the friend to be let straight in.
    phone.put("INBOX", "()", "i1", "friend@example.com", ANA, "Hi").await;
    app.sync().await;
    assert_eq!(app.row("Hi").unwrap().2, "inbox");
}
