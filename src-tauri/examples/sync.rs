//! Full mailbox sync against the connected account.
//!
//!     cargo run --example sync -- you@gmail.com          # dry run, reads only
//!     cargo run --example sync -- you@gmail.com --apply  # writes labels to Gmail
//!
//! The dry run touches nothing in Gmail. It classifies into a scratch database
//! and prints what it would have done, which is the safe way to check the trust
//! graph against a real mailbox.

use anyhow::{bail, Result};
use std::sync::{Arc, Mutex};
use who_dis_lib::auth::AuthClient;
use who_dis_lib::db::Db;
use who_dis_lib::gmail::GmailClient;
use who_dis_lib::mail::MailClient;
use who_dis_lib::model::{Address, Placement};
use who_dis_lib::sync::{Progress, SyncEngine};

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter("who_dis_lib=warn")
        .init();

    let args: Vec<String> = std::env::args().collect();
    let Some(email) = args.get(1).filter(|a| a.contains('@')) else {
        bail!("usage: cargo run --example sync -- you@gmail.com [--apply]");
    };
    let apply = args.iter().any(|a| a == "--apply");

    let auth = Arc::new(AuthClient::new()?);
    let token = auth.refresh(email).await?;

    let gmail = GmailClient::new(email.clone(), auth)?;
    gmail.set_access_token(token).await;
    let mail = Arc::new(MailClient::Gmail(gmail));

    // Namespaced per account, so a dry run on one mailbox can't be read as
    // another's — and so the file is obvious to find and delete afterwards.
    let slug: String = email
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { '-' })
        .collect();
    let db_path = std::env::temp_dir().join(format!(
        "who-dis-{}-{slug}.sqlite",
        if apply { "live" } else { "dryrun" }
    ));
    // A dry run starts from a clean slate so its numbers reflect a first
    // connect rather than whatever a previous run left behind.
    if !apply {
        let _ = std::fs::remove_file(&db_path);
    }
    println!("Database: {}\n", db_path.display());

    let db = Db::open(&db_path)?;
    let account_id = db.upsert_account(&Address::parse(email).unwrap())?;
    let db = Arc::new(Mutex::new(db));

    let max = args
        .iter()
        .position(|a| a == "--max")
        .and_then(|i| args.get(i + 1))
        .and_then(|v| v.parse::<usize>().ok());

    let engine = SyncEngine::new(mail, db.clone(), account_id)
        .dry_run(!apply)
        .max_messages(max);
    if let Some(max) = max {
        println!("Reading at most {max} messages (newest first).\n");
    }

    if apply {
        println!("APPLYING to Gmail: gated mail will be labelled and leave the inbox.\n");
    } else {
        println!("Dry run — Gmail will not be modified.\n");
    }

    let report = engine
        .initial_sync(|p| match p {
            Progress::Listing { found } => println!("  listing... {found} messages"),
            Progress::Fetching { done, total } => println!("  fetching metadata {done}/{total}"),
            Progress::Classifying { done, total } => println!("  classifying {done}/{total}"),
            Progress::Applying { count } => println!("  applying to {count} messages"),
            Progress::Done => println!("  done"),
        })
        .await?;

    println!("\n─────────────────────────────────────────");
    println!("Messages seen        {}", report.messages_seen);
    println!("  sent               {}", report.sent_scanned);
    println!("  already filed      {}", report.history_scanned);
    println!("  in inbox           {}", report.inbox_classified);
    println!("Gated                {}", report.gated);
    println!("Blocked              {}", report.blocked);
    println!("People you've mailed {}", report.trusted_senders);
    println!("─────────────────────────────────────────\n");

    let db = db.lock().unwrap();
    let reached_inbox = db.count_by_placement(account_id, Placement::Inbox)?;
    println!("Inbox would hold {reached_inbox} messages.\n");

    println!("Gatekeeper queue:");
    let mut stmt = db.conn().prepare(
        "SELECT s.display_name, s.email, m.subject, m.reason
         FROM messages m JOIN senders s ON s.id = m.sender_id
         WHERE m.account_id = ?1 AND m.placement = 'gatekeeper'
         ORDER BY m.received_at DESC",
    )?;
    let rows = stmt.query_map([account_id], |r| {
        Ok((
            r.get::<_, Option<String>>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, Option<String>>(2)?,
            r.get::<_, Option<String>>(3)?,
        ))
    })?;

    let mut count = 0;
    for row in rows {
        let (name, email, subject, _reason) = row?;
        count += 1;
        println!(
            "  {:<28} {:<34} {}",
            name.unwrap_or_else(|| "—".into()),
            email,
            subject.unwrap_or_else(|| "(no subject)".into()),
        );
    }
    if count == 0 {
        println!("  (empty)");
    }

    if !apply {
        println!("\nNothing was changed in Gmail. Re-run with --apply to commit this.");
    }
    Ok(())
}
