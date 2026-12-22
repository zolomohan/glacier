//! Google OAuth 2.0, using the installed-app loopback flow with PKCE.
//!
//! Shape of it: we open the system browser at Google's consent page, listen on
//! a loopback port for the redirect, swap the returned code for tokens, and put
//! the refresh token in the OS keychain. Access tokens stay in memory and are
//! never written to disk or logged (§17).
//!
//! The browser is deliberately the system one rather than an embedded webview.
//! Google blocks OAuth from embedded webviews outright, and it means the user's
//! Google password is typed into Chrome or Safari — never into this app.

use anyhow::{anyhow, bail, Context, Result};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use rand::RngCore;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::config::{OAuthConfig, CONNECT_SCOPE};
use crate::mail::SignedOut;

const AUTH_ENDPOINT: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT: &str = "https://oauth2.googleapis.com/token";
const REVOKE_ENDPOINT: &str = "https://oauth2.googleapis.com/revoke";
const PROFILE_ENDPOINT: &str = "https://gmail.googleapis.com/gmail/v1/users/me/profile";
const USERINFO_ENDPOINT: &str = "https://www.googleapis.com/oauth2/v3/userinfo";

/// Keychain service name. Entries are keyed by account email under it.
const KEYCHAIN_SERVICE: &str = "co.drivea.who-dis.refresh-token";

/// How long we'll wait at the consent screen before giving up and freeing the
/// port. Generous: the user may have to pick an account and read the warning.
const CONSENT_TIMEOUT: Duration = Duration::from_secs(300);

/// Refresh slightly early, so a request that starts just under the wire doesn't
/// land after expiry.
const EXPIRY_MARGIN_SECS: i64 = 60;

/// A live access token plus when it stops being usable.
#[derive(Debug, Clone)]
pub struct AccessToken {
    pub token: String,
    pub expires_at: i64,
}

impl AccessToken {
    pub fn is_valid(&self) -> bool {
        crate::db::now_ms() / 1000 + EXPIRY_MARGIN_SECS < self.expires_at
    }
}

/// The result of a successful connect.
#[derive(Debug, Clone)]
pub struct ConnectedAccount {
    pub email: String,
    pub access_token: AccessToken,
    pub profile: UserProfile,
}

/// Who the mailbox belongs to, as Google describes them.
///
/// Both fields are optional and both are decoration: a connect that only got
/// the mailbox scope — a read-only preview, or an account authorized before
/// this app asked for the profile — still works, it just shows initials.
#[derive(Debug, Clone, Default)]
pub struct UserProfile {
    pub display_name: Option<String>,
    pub picture_url: Option<String>,
}

// ---- PKCE ----

/// A PKCE verifier and its S256 challenge.
///
/// PKCE is what makes the loopback flow safe despite the client secret being
/// public: another process that races us to the redirect still can't redeem the
/// code without the verifier, which never leaves this process.
#[derive(Debug, Clone)]
pub struct Pkce {
    pub verifier: String,
    pub challenge: String,
}

impl Pkce {
    pub fn generate() -> Pkce {
        let verifier = random_urlsafe(64);
        let digest = Sha256::digest(verifier.as_bytes());
        Pkce {
            challenge: URL_SAFE_NO_PAD.encode(digest),
            verifier,
        }
    }
}

fn random_urlsafe(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

/// Builds the consent URL the browser is sent to.
///
/// `access_type=offline` with `prompt=consent` is what makes Google return a
/// refresh token. Without `prompt=consent` it only issues one on the very first
/// authorization for a given client, so a re-connect after a revoke would
/// silently come back with no refresh token and the app would forget the
/// account on next launch.
pub fn authorization_url(
    client_id: &str,
    redirect_uri: &str,
    pkce: &Pkce,
    state: &str,
    scope: &str,
) -> String {
    let params = [
        ("client_id", client_id),
        ("redirect_uri", redirect_uri),
        ("response_type", "code"),
        ("scope", scope),
        ("code_challenge", pkce.challenge.as_str()),
        ("code_challenge_method", "S256"),
        ("state", state),
        ("access_type", "offline"),
        ("prompt", "consent"),
    ];
    let query = params
        .iter()
        .map(|(k, v)| format!("{}={}", k, urlencoding::encode(v)))
        .collect::<Vec<_>>()
        .join("&");
    format!("{AUTH_ENDPOINT}?{query}")
}

// ---- the loopback redirect ----

/// What Google sent back to the loopback listener.
#[derive(Debug, PartialEq, Eq)]
pub enum Redirect {
    Code { code: String, state: String },
    Denied { error: String },
}

/// Pulls the query parameters out of an HTTP request line.
pub fn parse_redirect(request_line: &str) -> Result<Redirect> {
    let target = request_line
        .split_whitespace()
        .nth(1)
        .ok_or_else(|| anyhow!("malformed request from the browser"))?;
    let query = target.split_once('?').map(|(_, q)| q).unwrap_or("");

    let mut params: HashMap<String, String> = HashMap::new();
    for pair in query.split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let v = urlencoding::decode(v)
            .map(|s| s.into_owned())
            .unwrap_or_else(|_| v.to_string());
        params.insert(k.to_string(), v);
    }

    if let Some(error) = params.remove("error") {
        return Ok(Redirect::Denied { error });
    }
    match (params.remove("code"), params.remove("state")) {
        (Some(code), Some(state)) => Ok(Redirect::Code { code, state }),
        _ => bail!("the browser redirect carried no authorization code"),
    }
}

/// The page shown in the browser once we have the code.
fn closing_page(message: &str, detail: &str) -> String {
    let body = format!(
        "<!doctype html><meta charset=utf-8><title>who-dis</title>\
         <style>body{{font:16px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;\
         display:grid;place-items:center;height:100vh;margin:0;color:#111;background:#fafafa}}\
         div{{text-align:center}}h1{{font-size:20px;margin:0 0 8px}}\
         p{{margin:0;color:#666}}</style>\
         <div><h1>{message}</h1><p>{detail}</p></div>",
    );
    format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    )
}

// ---- token storage ----

/// Refresh tokens in the OS keychain — Keychain on macOS, Credential Manager on
/// Windows, Secret Service on Linux. Never the SQLite file, which is readable
/// by anything running as the user.
pub struct TokenStore;

impl TokenStore {
    fn entry(email: &str) -> Result<keyring::Entry> {
        keyring::Entry::new(KEYCHAIN_SERVICE, email).context("opening the system keychain")
    }

    pub fn save_refresh_token(email: &str, token: &str) -> Result<()> {
        TokenStore::entry(email)?
            .set_password(token)
            .context("saving the refresh token to the keychain")
    }

    pub fn refresh_token(email: &str) -> Result<Option<String>> {
        match TokenStore::entry(email)?.get_password() {
            Ok(t) => Ok(Some(t)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e).context("reading the refresh token from the keychain"),
        }
    }

    pub fn delete(email: &str) -> Result<()> {
        match TokenStore::entry(email)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e).context("removing the refresh token from the keychain"),
        }
    }

    /// Rewrites the entry from scratch, so the keychain's list of who may read
    /// it names *this* build.
    ///
    /// macOS decides that list when an item is created and identifies the apps
    /// on it by code signature, not by path. An entry written by an earlier,
    /// differently-signed build therefore lists a stranger, and every read
    /// prompts for the login password. Saving over it does not help: that is a
    /// `SecItemUpdate`, which leaves the list alone. Only deleting the item and
    /// adding it back replaces it — with the running app as the app that
    /// created it.
    ///
    /// The read below is the last prompt the user should see; everything after
    /// it is the app reading an entry it owns.
    ///
    /// Returns whether there was anything to rewrite.
    pub fn reseat(email: &str) -> Result<bool> {
        let Some(token) = TokenStore::refresh_token(email)? else {
            return Ok(false);
        };
        TokenStore::delete(email)?;
        TokenStore::save_refresh_token(email, &token)?;
        Ok(true)
    }
}

// ---- the flow ----

#[derive(Debug, Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    expires_in: i64,
}

#[derive(Debug, Deserialize)]
struct ProfileResponse {
    #[serde(rename = "emailAddress")]
    email_address: String,
}

#[derive(Debug, Deserialize)]
struct UserInfoResponse {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    picture: Option<String>,
}

pub struct AuthClient {
    config: OAuthConfig,
    http: reqwest::Client,
}

impl AuthClient {
    pub fn new() -> Result<AuthClient> {
        AuthClient::with(OAuthConfig::load()?)
    }

    #[cfg(test)]
    pub fn with_config(client_id: &str, client_secret: &str) -> Result<AuthClient> {
        AuthClient::with(OAuthConfig { client_id: client_id.into(), client_secret: client_secret.into() })
    }

    fn with(config: OAuthConfig) -> Result<AuthClient> {
        Ok(AuthClient {
            config,
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(30))
                .build()?,
        })
    }

    /// Runs the full connect flow and returns the account it authorized.
    ///
    /// `open_browser` is injected so the caller decides how a URL gets opened —
    /// Tauri's opener in the app, a no-op in tests.
    pub async fn connect(
        &self,
        open_browser: impl FnOnce(String) -> Result<()> + Send,
    ) -> Result<ConnectedAccount> {
        self.connect_with_scope(CONNECT_SCOPE, open_browser).await
    }

    /// As `connect`, but requests a specific scope. See `GMAIL_READONLY_SCOPE`.
    pub async fn connect_with_scope(
        &self,
        scope: &str,
        open_browser: impl FnOnce(String) -> Result<()> + Send,
    ) -> Result<ConnectedAccount> {
        // Port 0 lets the OS pick a free port. Google permits any port on
        // 127.0.0.1 for desktop clients, so nothing needs registering up front.
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .context("binding a loopback port for the OAuth redirect")?;
        let port = listener.local_addr()?.port();
        let redirect_uri = format!("http://127.0.0.1:{port}");

        let pkce = Pkce::generate();
        let state = random_urlsafe(24);
        let url = authorization_url(&self.config.client_id, &redirect_uri, &pkce, &state, scope);

        open_browser(url).context("opening the browser for Google sign-in")?;

        let redirect = tokio::time::timeout(CONSENT_TIMEOUT, await_redirect(&listener))
            .await
            .map_err(|_| anyhow!("timed out waiting for Google sign-in"))??;

        let code = match redirect {
            Redirect::Code {
                code,
                state: returned,
            } => {
                // Constant-time-ish equality isn't needed here, but a mismatch
                // means someone else's redirect hit our port — refuse it.
                if returned != state {
                    bail!("the sign-in response didn't match this request; not continuing");
                }
                code
            }
            Redirect::Denied { error } if error == "access_denied" => {
                bail!("sign-in was cancelled")
            }
            Redirect::Denied { error } => bail!("Google refused the sign-in: {error}"),
        };

        let tokens = self.exchange_code(&code, &redirect_uri, &pkce.verifier).await?;
        let refresh_token = tokens
            .refresh_token
            .ok_or_else(|| anyhow!("Google returned no refresh token; try disconnecting the app at myaccount.google.com and connecting again"))?;

        let access_token = AccessToken {
            expires_at: crate::db::now_ms() / 1000 + tokens.expires_in,
            token: tokens.access_token,
        };
        let email = self.fetch_email(&access_token.token).await?;
        // Best effort: a scope that didn't include the profile is a mailbox
        // without a face, not a failed connect.
        let profile = self.fetch_profile(&access_token.token).await;
        TokenStore::save_refresh_token(&email, &refresh_token)?;

        Ok(ConnectedAccount {
            email,
            access_token,
            profile,
        })
    }

    async fn exchange_code(
        &self,
        code: &str,
        redirect_uri: &str,
        verifier: &str,
    ) -> Result<TokenResponse> {
        let res = self
            .http
            .post(TOKEN_ENDPOINT)
            .form(&[
                ("client_id", self.config.client_id.as_str()),
                ("client_secret", self.config.client_secret.as_str()),
                ("code", code),
                ("code_verifier", verifier),
                ("grant_type", "authorization_code"),
                ("redirect_uri", redirect_uri),
            ])
            .send()
            .await
            .context("exchanging the authorization code")?;
        self.parse_token_response(res).await
    }

    /// Trades the stored refresh token for a fresh access token.
    pub async fn refresh(&self, email: &str) -> Result<AccessToken> {
        let refresh_token = TokenStore::refresh_token(email)?
            .ok_or_else(|| SignedOut(format!("The Google sign-in for {email} is gone. Sign in again.")))?;

        let res = self
            .http
            .post(TOKEN_ENDPOINT)
            .form(&[
                ("client_id", self.config.client_id.as_str()),
                ("client_secret", self.config.client_secret.as_str()),
                ("refresh_token", refresh_token.as_str()),
                ("grant_type", "refresh_token"),
            ])
            .send()
            .await
            .context("refreshing the access token")?;

        // A revoked or expired refresh token comes back as 400 invalid_grant.
        // That is the normal end of a session — the app in Testing status has
        // its refresh tokens expired by Google after seven days — so clear the
        // dead credential rather than retrying it forever.
        if res.status() == reqwest::StatusCode::BAD_REQUEST {
            let body = res.text().await.unwrap_or_default();
            if body.contains("invalid_grant") {
                TokenStore::delete(email).ok();
                return Err(SignedOut(format!("Your Google sign-in for {email} has expired. Sign in again.")).into());
            }
            bail!("Google rejected the token refresh: {body}");
        }

        let tokens = self.parse_token_response(res).await?;
        Ok(AccessToken {
            expires_at: crate::db::now_ms() / 1000 + tokens.expires_in,
            token: tokens.access_token,
        })
    }

    /// Revokes access at Google and forgets the local credential (§17).
    pub async fn disconnect(&self, email: &str) -> Result<()> {
        if let Some(token) = TokenStore::refresh_token(email)? {
            // Best-effort: if the network call fails we still drop the local
            // copy, so "disconnect" never leaves a usable token behind.
            let _ = self
                .http
                .post(REVOKE_ENDPOINT)
                .form(&[("token", token.as_str())])
                .send()
                .await;
        }
        TokenStore::delete(email)
    }

    async fn fetch_email(&self, access_token: &str) -> Result<String> {
        let res = self
            .http
            .get(PROFILE_ENDPOINT)
            .bearer_auth(access_token)
            .send()
            .await
            .context("reading the Gmail profile")?;
        if !res.status().is_success() {
            let status = res.status();
            bail!("Gmail refused the profile request ({status})");
        }
        Ok(res.json::<ProfileResponse>().await?.email_address)
    }

    /// The account's display name and picture, for the switcher.
    ///
    /// Never fails the caller: without `PROFILE_SCOPE` Google answers 403, and
    /// an account with no picture set answers with the field absent. Both mean
    /// the same thing here — fall back to initials.
    pub async fn fetch_profile(&self, access_token: &str) -> UserProfile {
        let res = match self
            .http
            .get(USERINFO_ENDPOINT)
            .bearer_auth(access_token)
            .send()
            .await
        {
            Ok(res) if res.status().is_success() => res,
            Ok(res) => {
                tracing::debug!("no Google profile available ({})", res.status());
                return UserProfile::default();
            }
            Err(e) => {
                tracing::debug!("could not read the Google profile: {e}");
                return UserProfile::default();
            }
        };
        match res.json::<UserInfoResponse>().await {
            Ok(info) => UserProfile {
                display_name: info.name.filter(|n| !n.trim().is_empty()),
                picture_url: info.picture.filter(|p| !p.trim().is_empty()),
            },
            Err(e) => {
                tracing::debug!("could not parse the Google profile: {e}");
                UserProfile::default()
            }
        }
    }

    async fn parse_token_response(&self, res: reqwest::Response) -> Result<TokenResponse> {
        let status = res.status();
        let body = res.text().await.unwrap_or_default();
        if !status.is_success() {
            // Deliberately does not log the request — it carries the code and
            // the client secret.
            bail!("Google returned {status} for the token request: {body}");
        }
        serde_json::from_str(&body).context("parsing Google's token response")
    }
}

/// Accepts connections until one carries the OAuth redirect.
///
/// Browsers open speculative connections and ask for `/favicon.ico`, so a
/// single accept is not enough — we answer and keep listening until the real
/// redirect arrives.
async fn await_redirect(listener: &TcpListener) -> Result<Redirect> {
    loop {
        let (mut stream, _) = listener.accept().await?;

        let mut buf = vec![0u8; 8192];
        let n = stream.read(&mut buf).await?;
        if n == 0 {
            continue;
        }
        let request = String::from_utf8_lossy(&buf[..n]);
        let request_line = request.lines().next().unwrap_or("");

        if request_line.contains("/favicon.ico") {
            let _ = stream
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
            continue;
        }

        let parsed = parse_redirect(request_line);
        let page = match &parsed {
            Ok(Redirect::Code { .. }) => {
                closing_page("You're connected", "You can close this tab and return to who-dis.")
            }
            Ok(Redirect::Denied { .. }) => {
                closing_page("Sign-in cancelled", "Nothing was connected. You can close this tab.")
            }
            Err(_) => continue,
        };
        let _ = stream.write_all(page.as_bytes()).await;
        let _ = stream.flush().await;

        return parsed;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{GMAIL_SCOPE, PROFILE_SCOPE};

    #[test]
    fn pkce_challenge_is_the_s256_of_the_verifier() {
        let pkce = Pkce::generate();
        let expected = URL_SAFE_NO_PAD.encode(Sha256::digest(pkce.verifier.as_bytes()));
        assert_eq!(pkce.challenge, expected);
    }

    #[test]
    fn pkce_verifier_meets_the_rfc_length_bounds() {
        // RFC 7636 requires 43..=128 characters.
        let pkce = Pkce::generate();
        assert!((43..=128).contains(&pkce.verifier.len()), "{}", pkce.verifier.len());
    }

    #[test]
    fn pkce_values_differ_per_flow() {
        assert_ne!(Pkce::generate().verifier, Pkce::generate().verifier);
    }

    #[test]
    fn authorization_url_carries_the_pkce_and_offline_parameters() {
        let pkce = Pkce::generate();
        let url = authorization_url(
            "client-123",
            "http://127.0.0.1:5544",
            &pkce,
            "state-abc",
            GMAIL_SCOPE,
        );
        assert!(url.starts_with(AUTH_ENDPOINT));
        assert!(url.contains("client_id=client-123"));
        assert!(url.contains("code_challenge_method=S256"));
        assert!(url.contains(&format!("code_challenge={}", pkce.challenge)));
        assert!(url.contains("state=state-abc"));
        // Without both of these Google may not return a refresh token.
        assert!(url.contains("access_type=offline"));
        assert!(url.contains("prompt=consent"));
        // The redirect and scope must survive percent-encoding intact.
        assert!(url.contains("redirect_uri=http%3A%2F%2F127.0.0.1%3A5544"));
        assert!(url.contains("scope=https%3A%2F%2Fmail.google.com%2F"));
    }

    #[test]
    fn the_client_secret_never_appears_in_the_authorization_url() {
        let url = authorization_url(
            "client-123",
            "http://127.0.0.1:1",
            &Pkce::generate(),
            "s",
            GMAIL_SCOPE,
        );
        assert!(!url.contains("client_secret"));
    }

    #[test]
    fn parses_a_successful_redirect() {
        let r = parse_redirect("GET /?state=xyz&code=4%2F0Ab_C-d HTTP/1.1").unwrap();
        assert_eq!(
            r,
            Redirect::Code {
                // The code arrives percent-encoded and must be decoded before
                // it goes back to Google.
                code: "4/0Ab_C-d".into(),
                state: "xyz".into(),
            }
        );
    }

    #[test]
    fn parses_a_denied_redirect() {
        let r = parse_redirect("GET /?error=access_denied&state=xyz HTTP/1.1").unwrap();
        assert_eq!(
            r,
            Redirect::Denied {
                error: "access_denied".into()
            }
        );
    }

    #[test]
    fn rejects_a_redirect_with_no_code() {
        assert!(parse_redirect("GET / HTTP/1.1").is_err());
        assert!(parse_redirect("GET /?state=xyz HTTP/1.1").is_err());
        assert!(parse_redirect("").is_err());
    }

    #[test]
    fn access_token_expiry_leaves_a_margin() {
        let now = crate::db::now_ms() / 1000;
        let expiring = AccessToken {
            token: "t".into(),
            expires_at: now + EXPIRY_MARGIN_SECS / 2,
        };
        // Still nominally valid, but close enough that we refresh instead.
        assert!(!expiring.is_valid());

        let fresh = AccessToken {
            token: "t".into(),
            expires_at: now + 3600,
        };
        assert!(fresh.is_valid());
    }

    #[test]
    fn the_configured_scope_is_the_one_the_user_chose() {
        assert_eq!(GMAIL_SCOPE, "https://mail.google.com/");
    }

    #[test]
    fn a_normal_connect_asks_for_the_mailbox_and_the_profile() {
        assert!(CONNECT_SCOPE.starts_with(GMAIL_SCOPE));
        assert!(CONNECT_SCOPE.contains(PROFILE_SCOPE));
        // Scopes are space-separated; a missing space would ask for one
        // nonsense scope and Google would reject the whole consent.
        assert_eq!(CONNECT_SCOPE.split(' ').count(), 2);
    }

    #[test]
    fn a_read_only_connect_requests_only_the_read_only_scope() {
        use crate::config::GMAIL_READONLY_SCOPE;
        let url = authorization_url(
            "c",
            "http://127.0.0.1:1",
            &Pkce::generate(),
            "s",
            GMAIL_READONLY_SCOPE,
        );
        assert!(url.contains("gmail.readonly"));
        // The delete-capable scope must not leak into a preview's consent.
        assert!(!url.contains("mail.google.com"));
    }
}
