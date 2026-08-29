//! OAuth client configuration.
//!
//! Read on the Rust side only. Nothing here is ever handed to the webview —
//! the frontend asks for mail, not for credentials (§17).

use anyhow::{bail, Context, Result};
use std::collections::HashMap;
use std::path::PathBuf;

/// The scope the user chose: full mailbox access.
///
/// This is the broadest scope Gmail offers, and it is required for
/// `messages.delete` / `messages.batchDelete` — the "Clean Spam" flow in §5
/// permanently deletes, and no narrower scope can do that. `gmail.modify` would
/// only be able to move spam to Trash.
pub const GMAIL_SCOPE: &str = "https://mail.google.com/";

/// Read-only access: list and read mail, change nothing.
///
/// Enough for a full sync and for the gatekeeper to classify, but not to label,
/// archive, or delete. Use it whenever a mailbox is being inspected rather than
/// managed — a preview has no business holding a token that can delete mail
/// (§16).
pub const GMAIL_READONLY_SCOPE: &str = "https://www.googleapis.com/auth/gmail.readonly";

/// The user's own Google profile: their name and their picture, nothing else.
///
/// Gmail's profile endpoint returns an address and message counts and no
/// picture, so the face in the account switcher has to come from here. It is
/// read-only and grants nothing over the mailbox.
pub const PROFILE_SCOPE: &str = "https://www.googleapis.com/auth/userinfo.profile";

/// What a normal connect asks for: the mailbox, plus who it belongs to.
///
/// Written out rather than joined at runtime because a scope string is part of
/// what the user consents to, and it should be readable here exactly as Google
/// will show it.
pub const CONNECT_SCOPE: &str = concat!(
    "https://mail.google.com/",
    " ",
    "https://www.googleapis.com/auth/userinfo.profile"
);

#[derive(Debug, Clone)]
pub struct OAuthConfig {
    pub client_id: String,
    pub client_secret: String,
}

impl OAuthConfig {
    /// Loads the client credentials, preferring real environment variables and
    /// falling back to `src-tauri/.env.local`.
    pub fn load() -> Result<OAuthConfig> {
        let from_env = (
            std::env::var("GOOGLE_CLIENT_ID").ok(),
            std::env::var("GOOGLE_CLIENT_SECRET").ok(),
        );
        let (client_id, client_secret) = match from_env {
            (Some(id), Some(secret)) if !id.is_empty() && !secret.is_empty() => (id, secret),
            _ => {
                let file = read_env_file(&env_file_path())?;
                let id = file.get("GOOGLE_CLIENT_ID").cloned().unwrap_or_default();
                let secret = file.get("GOOGLE_CLIENT_SECRET").cloned().unwrap_or_default();
                (id, secret)
            }
        };

        if client_id.is_empty() || client_secret.is_empty() {
            bail!(
                "No Google OAuth client configured.\n\n\
                 Create a Desktop app client in the Google Cloud Console \
                 (APIs & Services -> Clients -> Create client -> Desktop app), \
                 then put its values in {}:\n\n\
                 GOOGLE_CLIENT_ID=...\n\
                 GOOGLE_CLIENT_SECRET=...",
                env_file_path().display()
            );
        }

        Ok(OAuthConfig {
            client_id,
            client_secret,
        })
    }

    /// Whether credentials are present, for the UI to decide between the
    /// "connect your account" screen and a setup hint.
    pub fn is_configured() -> bool {
        OAuthConfig::load().is_ok()
    }
}

fn env_file_path() -> PathBuf {
    // CARGO_MANIFEST_DIR is baked in at compile time and points at src-tauri/,
    // which is where the file lives in dev. In a bundled release the
    // environment variables are the supported route.
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(".env.local")
}

/// Minimal `KEY=VALUE` reader. Blank lines and `#` comments are skipped, and
/// surrounding quotes are stripped. Not a full dotenv implementation — it
/// doesn't need to be, and a dependency here would be one more thing sitting
/// next to the credentials.
fn read_env_file(path: &std::path::Path) -> Result<HashMap<String, String>> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        // A missing file is not an error: the caller reports the actionable
        // "no client configured" message either way.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
        Err(e) => return Err(e).with_context(|| format!("reading {}", path.display())),
    };

    let mut out = HashMap::new();
    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((key, value)) = line.split_once('=') {
            let value = value.trim().trim_matches(['"', '\'']);
            out.insert(key.trim().to_string(), value.to_string());
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn write_temp(contents: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("who-dis-env-{}", contents.len()));
        let mut f = std::fs::File::create(&path).unwrap();
        f.write_all(contents.as_bytes()).unwrap();
        path
    }

    #[test]
    fn parses_keys_ignoring_comments_and_blanks() {
        let path = write_temp("# comment\n\nGOOGLE_CLIENT_ID=abc.apps.googleusercontent.com\n");
        let vars = read_env_file(&path).unwrap();
        assert_eq!(
            vars.get("GOOGLE_CLIENT_ID").unwrap(),
            "abc.apps.googleusercontent.com"
        );
        assert_eq!(vars.len(), 1);
    }

    #[test]
    fn strips_quotes_and_whitespace() {
        let path = write_temp("GOOGLE_CLIENT_SECRET = \"a-secret-value\"  \n");
        let vars = read_env_file(&path).unwrap();
        assert_eq!(vars.get("GOOGLE_CLIENT_SECRET").unwrap(), "a-secret-value");
    }

    #[test]
    fn a_missing_file_is_empty_rather_than_fatal() {
        let vars = read_env_file(&PathBuf::from("/nonexistent/who-dis/.env.local")).unwrap();
        assert!(vars.is_empty());
    }

    #[test]
    fn keeps_base64_padding_in_values() {
        // Secrets can contain '='; only the first one separates key from value.
        let path = write_temp("GOOGLE_CLIENT_SECRET=GOCSPX-aa==\n");
        let vars = read_env_file(&path).unwrap();
        assert_eq!(vars.get("GOOGLE_CLIENT_SECRET").unwrap(), "GOCSPX-aa==");
    }
}
