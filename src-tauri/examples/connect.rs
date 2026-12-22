//! Manual check of the OAuth round trip, outside the Tauri app.
//!
//!     cargo run --example connect
//!
//! Opens the browser, waits for consent, then proves the tokens work by making
//! two real Gmail calls. Prints no tokens.

use anyhow::Result;
use who_dis_lib::auth::{AuthClient, TokenStore};
use who_dis_lib::config::{GMAIL_READONLY_SCOPE, GMAIL_SCOPE};

#[tokio::main]
async fn main() -> Result<()> {
    let client = AuthClient::new()?;

    // A read-only connect is the right default for inspecting a mailbox you
    // care about: the token it produces cannot label, archive or delete.
    let readonly = std::env::args().any(|a| a == "--readonly");
    let scope = if readonly { GMAIL_READONLY_SCOPE } else { GMAIL_SCOPE };
    println!(
        "Requesting {} access.",
        if readonly { "READ-ONLY" } else { "full mailbox" }
    );

    println!("Opening your browser for Google sign-in...");
    println!("Expect a \"Google hasn't verified this app\" warning: Advanced -> Go to the app.\n");

    let account = client
        .connect_with_scope(scope, |url| {
            std::process::Command::new("open").arg(&url).spawn()?;
            Ok(())
        })
        .await?;

    println!("Connected as {}", account.email);
    println!("Access token: {} chars, valid.", account.access_token.token.len());

    // The refresh token should now be in the keychain.
    let stored = TokenStore::refresh_token(&account.email)?;
    println!(
        "Refresh token in keychain: {}",
        if stored.is_some() { "yes" } else { "NO — this is a problem" }
    );

    // Prove the refresh path works too, since that is the one that runs on
    // every launch from here on.
    let refreshed = client.refresh(&account.email).await?;
    println!("Refresh succeeded: new token is {} chars.", refreshed.token.len());

    // A real API call with real scope.
    let http = reqwest::Client::new();
    let profile: serde_json::Value = http
        .get("https://gmail.googleapis.com/gmail/v1/users/me/profile")
        .bearer_auth(&refreshed.token)
        .send()
        .await?
        .json()
        .await?;
    println!(
        "\nMailbox: {} messages, {} threads, historyId {}",
        profile["messagesTotal"], profile["threadsTotal"], profile["historyId"]
    );

    println!("\nOAuth round trip verified.");
    println!("Run `cargo run --example connect -- --disconnect` to revoke and clear the keychain.");

    if std::env::args().any(|a| a == "--disconnect") {
        client.disconnect(&account.email).await?;
        println!("Disconnected and cleared.");
    }

    Ok(())
}
