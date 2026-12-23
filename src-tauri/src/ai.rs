//! The connection to Claude.
//!
//! Ported from Flow's `ai.rs`, so both apps connect the same way. Credentials
//! come from one of three places, tried in this order:
//!
//! 1. **The Anthropic CLI's sign-in** (`ant auth login`). pgeon never sees a
//!    long-lived secret: it asks `ant` for a short-lived access token each
//!    time it calls Claude, and `ant` refreshes it as needed.
//! 2. **An API key in the macOS Keychain**, pasted once in Settings.
//! 3. **`ANTHROPIC_API_KEY` in the environment** — only ever there in
//!    development, since an app opened from Finder inherits no shell.
//!
//! Usage is billed to the Anthropic Console account behind whichever of those
//! is used, not to a claude.ai plan.

use std::path::Path;
use std::process::Command;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::usage::Meter;

pub type Result<T> = std::result::Result<T, String>;

pub const API: &str = "https://api.anthropic.com";
pub const API_VERSION: &str = "2026-10-21";
/// What pgeon runs on until the user picks something else in Settings.
pub const DEFAULT_MODEL: &str = "claude-haiku-5-5";
/// The models Settings offers, best first.
pub const MODELS: &[&str] = &["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
/// Sent with a CLI sign-in's token, which is OAuth rather than a key.
const OAUTH_BETA: &str = "oauth-2025-04-20";
/// Lets the API re-run a declined request on another model inside the same
/// call, instead of handing the refusal back.
pub const FALLBACK_BETA: &str = "server-side-fallback-2026-07-01";

const KEYCHAIN_SERVICE: &str = "glacier.claude";
const KEYCHAIN_ACCOUNT: &str = "api-key";

// ------------------------------------------------------------ credentials

#[derive(Debug, Clone)]
pub enum Credential {
    /// A short-lived OAuth access token from the CLI's sign-in.
    Bearer(String),
    ApiKey(String),
}

/// Where pgeon would get its credential from right now, and what else is
/// there — Settings shows all of it so nothing about the connection is a
/// guess.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiStatus {
    /// ant | keychain | env — or nothing, when Claude can't be reached.
    pub source: Option<String>,
    /// Where the `ant` binary was found, if it was.
    pub ant_path: Option<String>,
    pub ant_signed_in: bool,
    /// Why the sign-in didn't produce a token, when `ant` is installed.
    pub ant_problem: Option<String>,
    pub has_key: bool,
    pub has_env_key: bool,
}

/// The `ant` binary. An app opened from Finder runs with a bare PATH, so the
/// places Homebrew and `go install` put it are looked in by name as well.
fn find_ant() -> Option<String> {
    let mut dirs: Vec<std::path::PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    for fixed in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
        dirs.push(fixed.into());
    }
    if let Some(home) = std::env::var_os("HOME") {
        let home = std::path::PathBuf::from(home);
        dirs.push(home.join("go/bin"));
        dirs.push(home.join(".local/bin"));
    }
    dirs.into_iter()
        .map(|d| d.join("ant"))
        .find(|p| p.is_file() && is_anthropic_cli(p))
        .map(|p| p.to_string_lossy().into_owned())
}

/// Apache Ant, the Java build tool, also installs a binary called `ant`.
/// Anthropic's knows the `auth` subcommand; Apache's would go looking for a
/// build.xml.
fn is_anthropic_cli(path: &Path) -> bool {
    Command::new(path)
        .args(["auth", "--help"])
        .output()
        .map(|o| {
            let said = [o.stdout, o.stderr].concat();
            String::from_utf8_lossy(&said).contains("login")
        })
        .unwrap_or(false)
}

/// A fresh access token from the CLI's active profile. `print-credentials`
/// refreshes the token itself when it has run out.
fn ant_token(ant: &str) -> Result<String> {
    let out = Command::new(ant)
        .args(["auth", "print-credentials", "--access-token"])
        .env_remove("ANTHROPIC_API_KEY")
        .env_remove("ANTHROPIC_AUTH_TOKEN")
        .output()
        .map_err(|e| format!("Couldn't run ant: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let first = err.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim();
        return Err(if first.is_empty() {
            "Not signed in. Run `ant auth login` in Terminal.".into()
        } else {
            format!("{first} — run `ant auth login` in Terminal to sign in again.")
        });
    }
    let token = String::from_utf8_lossy(&out.stdout).trim().to_string();
    // The flagless form prints JSON; a token is one unbroken word.
    if token.is_empty() || token.contains(char::is_whitespace) || token.starts_with('{') {
        return Err("ant didn't hand back a token. Run `ant auth login` in Terminal.".into());
    }
    Ok(token)
}

fn keychain_entry() -> Result<keyring::Entry> {
    keyring::Entry::new(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).map_err(|e| e.to_string())
}

fn keychain_key() -> Option<String> {
    keychain_entry()
        .ok()?
        .get_password()
        .ok()
        .filter(|k| !k.trim().is_empty())
}

fn env_key() -> Option<String> {
    std::env::var("ANTHROPIC_API_KEY").ok().filter(|k| !k.trim().is_empty())
}

/// Checks the shape of a pasted key before it goes anywhere.
pub fn validate_key(key: &str) -> Result<&str> {
    let key = key.trim();
    if !key.starts_with("sk-ant-") {
        return Err("That doesn't look like an Anthropic API key — they start with sk-ant-.".into());
    }
    Ok(key)
}

pub fn save_key(key: &str) -> Result<()> {
    let key = validate_key(key)?;
    keychain_entry()?
        .set_password(key)
        .map_err(|e| format!("The Keychain refused the key: {e}"))
}

pub fn forget_key() -> Result<()> {
    match keychain_entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// Every source, looked at. Asking `ant` for a token is how "signed in" is
/// known — there is no cheaper question that is also a true one.
pub fn status() -> AiStatus {
    let ant_path = find_ant();
    let (ant_signed_in, ant_problem) = match ant_path.as_deref().map(ant_token) {
        Some(Ok(_)) => (true, None),
        Some(Err(e)) => (false, Some(e)),
        None => (false, None),
    };
    let has_key = keychain_key().is_some();
    let has_env_key = env_key().is_some();
    let source = if ant_signed_in {
        Some("ant")
    } else if has_key {
        Some("keychain")
    } else if has_env_key {
        Some("env")
    } else {
        None
    };
    AiStatus {
        source: source.map(String::from),
        ant_path,
        ant_signed_in,
        ant_problem,
        has_key,
        has_env_key,
    }
}

/// The credential to call Claude with right now. Blocking: it may run `ant`.
pub fn credential() -> Result<Credential> {
    let mut ant_problem = None;
    if let Some(ant) = find_ant() {
        match ant_token(&ant) {
            Ok(token) => return Ok(Credential::Bearer(token)),
            Err(e) => ant_problem = Some(e),
        }
    }
    if let Some(key) = keychain_key().or_else(env_key) {
        return Ok(Credential::ApiKey(key));
    }
    Err(ant_problem.unwrap_or_else(|| {
        "Claude isn't connected yet. Sign in or add an API key in Settings.".into()
    }))
}

/// `credential`, off the async runtime.
pub async fn credential_async() -> Result<Credential> {
    tauri::async_runtime::spawn_blocking(credential)
        .await
        .map_err(|e| e.to_string())?
}

pub fn request(
    client: &reqwest::Client,
    method: reqwest::Method,
    path: &str,
    cred: &Credential,
    betas: &[&str],
) -> reqwest::RequestBuilder {
    let mut betas: Vec<&str> = betas.to_vec();
    let builder = client
        .request(method, format!("{API}{path}"))
        .header("anthropic-version", API_VERSION);
    let builder = match cred {
        Credential::Bearer(token) => {
            betas.push(OAUTH_BETA);
            builder.bearer_auth(token)
        }
        Credential::ApiKey(key) => builder.header("x-api-key", key),
    };
    if betas.is_empty() {
        builder
    } else {
        builder.header("anthropic-beta", betas.join(","))
    }
}

/// The API's own words for a failed request, put the way a person reading a
/// Settings page would want them.
pub async fn api_error(resp: reqwest::Response) -> String {
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    let message = serde_json::from_str::<Value>(&body)
        .ok()
        .and_then(|v| v["error"]["message"].as_str().map(String::from))
        .unwrap_or_else(|| body.chars().take(200).collect());
    match status.as_u16() {
        401 => format!("Claude didn't accept the credentials ({message}). Sign in again or check the key in Settings."),
        403 => format!("This account isn't allowed to do that: {message}"),
        429 => format!("Claude is rate-limiting this account — wait a minute and try again. ({message})"),
        529 | 503 => "Claude is overloaded right now. Try again in a minute.".into(),
        _ => format!("Claude returned {status}: {message}"),
    }
}

/// Sends a Messages request, counts what it used, and hands back the response. Server-side
/// fallbacks are a beta; if this account can't have them, the request goes
/// again without rather than not at all.
pub async fn send_message(client: &reqwest::Client, cred: &Credential, body: &Value, meter: &Meter) -> Result<Value> {
    let post = |body: &Value, betas: &[&str]| {
        request(client, reqwest::Method::POST, "/v1/messages", cred, betas)
            .json(body)
            .send()
    };
    let unreachable = |e: reqwest::Error| format!("Couldn't reach Claude: {e}");
    let with_fallbacks = body.get("fallbacks").is_some();
    let betas: &[&str] = if with_fallbacks { &[FALLBACK_BETA] } else { &[] };
    let mut resp = post(body, betas).await.map_err(unreachable)?;
    if resp.status() == reqwest::StatusCode::BAD_REQUEST && with_fallbacks {
        let err = api_error(resp).await;
        if !err.to_lowercase().contains("fallback") {
            return Err(err);
        }
        let mut plain = body.clone();
        if let Some(obj) = plain.as_object_mut() {
            obj.remove("fallbacks");
        }
        resp = post(&plain, &[]).await.map_err(unreachable)?;
    }
    if !resp.status().is_success() {
        return Err(api_error(resp).await);
    }
    let answer: Value = resp.json().await.map_err(|e| e.to_string())?;
    meter.record(&answer);
    Ok(answer)
}

pub fn client(timeout: Duration) -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(timeout)
        .build()
        .map_err(|e| e.to_string())
}

/// Checks the credential against the API without spending anything: the
/// model lookup is free.
pub async fn test(model: &str) -> Result<String> {
    let cred = credential_async().await?;
    let client = client(Duration::from_secs(30))?;
    let resp = request(&client, reqwest::Method::GET, &format!("/v1/models/{model}"), &cred, &[])
        .send()
        .await
        .map_err(|e| format!("Couldn't reach Claude: {e}"))?;
    if !resp.status().is_success() {
        return Err(api_error(resp).await);
    }
    let v: Value = resp.json().await.map_err(|e| e.to_string())?;
    Ok(v["display_name"].as_str().unwrap_or(model).to_string())
}

/// Where the next server-sent event ends in a buffer: the end of its text,
/// and where the one after it starts. Either line ending is allowed.
pub fn find_event_end(buf: &[u8]) -> Option<(usize, usize)> {
    let lf = buf.windows(2).position(|w| w == b"\n\n").map(|i| (i, i + 2));
    let crlf = buf.windows(4).position(|w| w == b"\r\n\r\n").map(|i| (i, i + 4));
    match (lf, crlf) {
        (Some(a), Some(b)) => Some(if a.0 < b.0 { a } else { b }),
        (a, b) => a.or(b),
    }
}

/// Whether a model takes the server-side `fallbacks` parameter. Haiku doesn't.
pub fn supports_fallbacks(model: &str) -> bool {
    !model.contains("haiku")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_must_look_like_an_anthropic_key() {
        assert!(validate_key("sk-ant-api03-abc").is_ok());
        assert_eq!(validate_key("  sk-ant-x  ").unwrap(), "sk-ant-x");
        assert!(validate_key("sk-openai-123").is_err());
        assert!(validate_key("").is_err());
    }

    #[test]
    fn only_haiku_goes_without_fallbacks() {
        assert!(supports_fallbacks("claude-opus-5-5"));
        assert!(supports_fallbacks("claude-sonnet-5-5"));
        assert!(!supports_fallbacks("claude-haiku-5-5"));
    }
}
