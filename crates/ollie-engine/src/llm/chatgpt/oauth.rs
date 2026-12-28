//! Sign in with ChatGPT for open-source direct clients. No credentials, codes,
//! callback URLs, or raw HTTP errors cross the public API boundary.
mod callback;
mod oidc;
#[cfg(test)]
mod tests;

use crate::llm::runner::wire;
use jsonwebtoken::jwk::JwkSet;
use ollie_core::{OllieError, OllieResult};
use reqwest::{Client, RequestBuilder};
use serde::{Deserialize, Serialize};
use std::time::Duration;

const ISSUER: &str = "https://auth.openai.com";
const RESOURCE: &str = "https://api.openai.com/v1";
const PERMISSION: &str = "chatgpt.tokens.use.direct";
const SIGN_IN_ERROR: &str =
    "无法完成 ChatGPT 登录，请重试。 / Cannot complete ChatGPT sign-in. Try again.";
const VERIFY_ERROR: &str = "无法验证 ChatGPT 身份。 / Could not verify ChatGPT identity.";

fn failure(message: &'static str) -> OllieError {
    OllieError::Agent(message.into())
}

fn issued_id(value: &str) -> bool {
    !value.is_empty()
        && value != "dynamic_agent_client"
        && value.len() <= 1024
        && value.bytes().all(|b| b.is_ascii_graphic())
}

pub(super) struct Grant {
    pub(super) client_id: String,
    pub(super) code: String,
    pub(super) verifier: String,
    pub(super) redirect_uri: String,
    pub(super) nonce: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Tokens {
    pub(super) subject: String,
    pub(super) email: Option<String>,
    pub(super) access_token: String,
    pub(super) refresh_token: Option<String>,
    pub(super) id_token: String,
    pub(super) expires_at: i64,
    pub(super) earliest_refresh_at: Option<i64>,
    pub(super) scopes: Vec<String>,
}

impl Tokens {
    pub(super) fn sharing(&self) -> bool {
        self.scopes.iter().any(|s| s == PERMISSION)
    }
}

pub(super) enum RefreshError {
    Terminal,
    RetryLater,
}

pub(super) fn open_usage() -> OllieResult<()> {
    callback::open_browser("https://chatgpt.com/settings/usage")
}

pub(super) async fn authorize(
    host_id: &str,
    existing: Option<&str>,
    consent: bool,
    hint: Option<&str>,
) -> OllieResult<Grant> {
    callback::authorize(host_id, existing, consent, hint).await
}

pub(super) async fn exchange(grant: Grant) -> OllieResult<Tokens> {
    let service = Service::new().map_err(|_| failure(SIGN_IN_ERROR))?;
    service.exchange(grant).await
}

pub(super) async fn refresh(client_id: &str, old: &Tokens) -> Result<Tokens, RefreshError> {
    let service = Service::new().map_err(|_| RefreshError::RetryLater)?;
    service.refresh(client_id, old).await
}

pub(super) async fn revoke(client_id: &str, refresh_token: &str) -> bool {
    let Ok(service) = Service::new() else {
        return false;
    };
    service.revoke(client_id, refresh_token).await
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    refresh_token: Option<String>,
    id_token: Option<String>,
    token_type: String,
    expires_in: i64,
    earliest_refresh_at: Option<serde_json::Value>,
    scope: Option<String>,
}

#[derive(Deserialize)]
struct Discovery {
    issuer: String,
    revocation_endpoint: String,
}

enum Flow<'a> {
    Login { nonce: &'a str },
    Refresh { old: &'a Tokens },
}

fn usable_token(token: &str) -> bool {
    !token.is_empty() && token.bytes().all(|b| b.is_ascii_graphic())
}

fn timestamp(raw: serde_json::Value) -> Option<i64> {
    if let Some(seconds) = raw.as_i64() {
        return Some(seconds);
    }
    let text = raw.as_str()?;
    text.parse().ok().or_else(|| {
        chrono::DateTime::parse_from_rfc3339(text)
            .ok()
            .map(|dt| dt.timestamp())
    })
}

impl TokenResponse {
    fn validate(self, keys: &JwkSet, client_id: &str, flow: Flow<'_>) -> Option<Tokens> {
        if !self.token_type.eq_ignore_ascii_case("Bearer")
            || !usable_token(&self.access_token)
            || self.expires_in <= 0
            || self
                .refresh_token
                .as_deref()
                .is_some_and(|t| !usable_token(t))
        {
            return None;
        }
        let now = chrono::Utc::now().timestamp();
        let expires_at = now.checked_add(self.expires_in)?;
        let earliest_refresh_at = match self.earliest_refresh_at {
            Some(v) => Some(timestamp(v)?),
            None => None,
        };
        let (previous, nonce) = match flow {
            Flow::Login { nonce } => (None, Some(nonce)),
            Flow::Refresh { old } => {
                // Rotation is mandatory. Never keep the already spent token.
                if self.refresh_token.is_none() || old.refresh_token == self.refresh_token {
                    return None;
                }
                (Some(old), None)
            }
        };
        let (subject, email, id_token) = match self.id_token {
            Some(jwt) => {
                let claims = oidc::verify(&jwt, keys, client_id, nonce)?;
                if previous.is_some_and(|old| old.subject != claims.sub) {
                    return None;
                }
                let email = claims
                    .email
                    .or_else(|| previous.and_then(|old| old.email.clone()));
                (claims.sub, email, jwt)
            }
            None => {
                // An OAuth refresh need not issue a replacement ID token.
                let old = previous?;
                (old.subject.clone(), old.email.clone(), old.id_token.clone())
            }
        };
        // Only a refresh may inherit an earlier grant. A missing scope on
        // first sign-in conveys identity only, never plan authorization.
        let scopes = match self.scope {
            Some(scope) => scope.split_ascii_whitespace().map(str::to_owned).collect(),
            None => previous.map(|old| old.scopes.clone()).unwrap_or_default(),
        };
        Some(Tokens {
            subject,
            email,
            id_token,
            access_token: self.access_token,
            refresh_token: self.refresh_token,
            expires_at,
            earliest_refresh_at,
            scopes,
        })
    }
}

// Fixed production endpoints. Neither the gateway configuration nor the
// token header can select the recipient of a credential or the signing keys.
struct Service<'a> {
    http: Client,
    token: &'a str,
    jwks: &'a str,
    discovery: &'a str,
    revocation: &'a str,
}

impl Service<'_> {
    fn new() -> Result<Self, &'static str> {
        Ok(Self {
            http: wire::client()?,
            token: "https://auth.openai.com/api/accounts/oauth/token",
            jwks: "https://auth.openai.com/.well-known/jwks.json",
            discovery: "https://auth.openai.com/.well-known/openid-configuration",
            revocation: "https://auth.openai.com/api/accounts/oauth/revoke",
        })
    }

    fn form(&self, url: &str, pairs: &[(&str, &str)]) -> RequestBuilder {
        let encoded = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs(pairs)
            .finish();
        self.http
            .post(url)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .body(encoded)
    }

    async fn keys(&self) -> Option<JwkSet> {
        let (200, bytes) = send(self.http.get(self.jwks)).await? else {
            return None;
        };
        serde_json::from_slice(&bytes).ok()
    }

    async fn exchange(&self, grant: Grant) -> OllieResult<Tokens> {
        if !issued_id(&grant.client_id) {
            return Err(failure(SIGN_IN_ERROR));
        }
        let keys = self.keys().await.ok_or_else(|| failure(VERIFY_ERROR))?;
        let request = self.form(
            self.token,
            &[
                ("grant_type", "authorization_code"),
                ("client_id", &grant.client_id),
                ("code", &grant.code),
                ("code_verifier", &grant.verifier),
                ("redirect_uri", &grant.redirect_uri),
                ("resource", RESOURCE),
            ],
        );
        let Some((200, bytes)) = send(request).await else {
            return Err(failure(SIGN_IN_ERROR));
        };
        let response: TokenResponse =
            serde_json::from_slice(&bytes).map_err(|_| failure(SIGN_IN_ERROR))?;
        response
            .validate(
                &keys,
                &grant.client_id,
                Flow::Login {
                    nonce: &grant.nonce,
                },
            )
            .ok_or_else(|| failure(VERIFY_ERROR))
    }

    async fn refresh(&self, client_id: &str, old: &Tokens) -> Result<Tokens, RefreshError> {
        use RefreshError::{RetryLater, Terminal};
        let token = old
            .refresh_token
            .as_deref()
            .filter(|t| usable_token(t))
            .ok_or(Terminal)?;
        if !issued_id(client_id) {
            return Err(RetryLater);
        }
        // Fetch signing keys before spending a rotating refresh token, so a
        // JWKS network failure cannot discard a successful rotation.
        let keys = self.keys().await.ok_or(RetryLater)?;
        let request = self.form(
            self.token,
            &[
                ("grant_type", "refresh_token"),
                ("client_id", client_id),
                ("refresh_token", token),
                ("resource", RESOURCE),
            ],
        );
        let (status, bytes) = send(request).await.ok_or(RetryLater)?;
        if status != 200 {
            if matches!(status, 400..=499) && terminal_refresh_error(&bytes) {
                return Err(Terminal);
            }
            return Err(RetryLater);
        }
        let response: TokenResponse = serde_json::from_slice(&bytes).map_err(|_| RetryLater)?;
        response
            .validate(&keys, client_id, Flow::Refresh { old })
            .ok_or(RetryLater)
    }

    async fn revoke(&self, client_id: &str, token: &str) -> bool {
        if !issued_id(client_id) || !usable_token(token) {
            return false;
        }
        let Some((200, bytes)) = send_with_backoff(|| self.http.get(self.discovery)).await else {
            return false;
        };
        let Ok(doc) = serde_json::from_slice::<Discovery>(&bytes) else {
            return false;
        };
        if doc.issuer != ISSUER || doc.revocation_endpoint != self.revocation {
            return false;
        }
        let result = send_with_backoff(|| {
            self.form(
                &doc.revocation_endpoint,
                &[
                    ("token", token),
                    ("token_type_hint", "refresh_token"),
                    ("client_id", client_id),
                ],
            )
        })
        .await;
        // Revocation returns an empty 200, including for an already revoked
        // token. An HTML interstitial must not be reported as a confirmed logout.
        matches!(result, Some((200, body)) if body.iter().all(u8::is_ascii_whitespace))
    }
}

fn terminal_refresh_error(bytes: &[u8]) -> bool {
    let Ok(body) = serde_json::from_slice::<serde_json::Value>(bytes) else {
        return false;
    };
    let code = body["error"]
        .as_str()
        .or_else(|| body["error"]["code"].as_str())
        .or_else(|| body["code"].as_str());
    matches!(
        code,
        Some(
            "invalid_grant"
                | "invalid_refresh_token"
                | "token_expired"
                | "refresh_token_expired"
                | "refresh_token_invalidated"
                | "refresh_token_reused"
        )
    )
}

// Only discovery and idempotent revocation may be retried automatically.
async fn send_with_backoff(build: impl Fn() -> RequestBuilder) -> Option<(u16, Vec<u8>)> {
    match send(build()).await {
        None | Some((500..=599, _)) => {
            tokio::time::sleep(Duration::from_millis(300)).await;
            send(build()).await
        }
        response => response,
    }
}

async fn send(request: RequestBuilder) -> Option<(u16, Vec<u8>)> {
    let mut response = request.timeout(Duration::from_secs(8)).send().await.ok()?;
    let status = response.status().as_u16();
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if body.len() + chunk.len() > 256 * 1024 {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    Some((status, body))
}
