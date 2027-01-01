//! Single-hop public requests. Only the fixed, approved fallback search API
//! may receive its own credential. DNS and HTTP start after approval.
mod api;
mod page;
mod search;
pub(super) use search::Web;
#[cfg(test)]
mod tests;

use super::{MAX_RESULT, TRUNCATED};
use ollie_core::{TOOL_WEB_FETCH, TOOL_WEB_SEARCH};
use reqwest::{dns, header};
use serde_json::{json, Value};
use std::{
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::Duration,
};
use url::{Host, Url};

const SEARCH: &str = "https://html.duckduckgo.com/html/";
const MAX_QUERY: usize = 512;
const MAX_LINK: usize = 4096;
const MAX_BYTES: usize = 1024 * 1024;
const MAX_SAFE_REDIRECTS: usize = 3;
const TIMEOUT: Duration = Duration::from_secs(20);
const REDIRECT_RECEIPT: &str = "Redirected (not followed)";
const INVALID: &str = "Invalid web tool arguments.";
const BLOCKED: &str =
    "Only public HTTP or HTTPS URLs without credentials on standard ports are allowed.";
const LIMIT: &str = "Page exceeds the 1 MiB or HTML complexity limit.";
const FORMAT: &str = "Only uncompressed UTF-8 HTML and text pages are supported.";

#[derive(Debug, PartialEq, Eq)]
enum Failure {
    Challenge,
    Unreadable,
    Network,
    Timeout,
    Http(u16),
    Other(&'static str),
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Challenge => "DuckDuckGo 需要人机验证，本轮暂停使用该服务。 / DuckDuckGo requires human verification. Use ollie_tool_web_fetch for known public sources.",
            Self::Unreadable => "无法解析 DuckDuckGo 搜索结果。 / No readable DuckDuckGo search results.",
            Self::Network => "Unable to reach this public page.",
            Self::Timeout => "Public web request timed out.",
            Self::Http(code) => return write!(f, "Public page returned HTTP {code}."),
            Self::Other(message) => message,
        })
    }
}

impl From<&'static str> for Failure {
    fn from(message: &'static str) -> Self {
        Self::Other(message)
    }
}

pub(super) fn definitions() -> Vec<Value> {
    vec![
        json!({"type":"function","function":{
            "name":TOOL_WEB_SEARCH,
            "description":"Search via DuckDuckGo and, if unavailable, the user's configured fallback. Never send secrets or private data. Cite source URLs. If search requires verification, do not retry or solve it. Use ollie_tool_web_fetch on known public source URLs, or explain what could not be verified.",
            "parameters":{"type":"object","properties":{
                "query":{"type":"string","minLength":1,"maxLength":MAX_QUERY},
                "limit":{"type":"integer","minimum":1,"maximum":10,"default":5}
            },"required":["query"],"additionalProperties":false}
        }}),
        json!({"type":"function","function":{
            "name":TOOL_WEB_FETCH,
            "description":"Read visible text from a public HTTP(S) page without credentials, JavaScript or login state. Automatically follows up to 3 safe same-site canonical redirects; cross-site redirects return the target URL for a separate ollie_tool_web_fetch call. Cite the final source URL.",
            "parameters":{"type":"object","properties":{
                "url":{"type":"string","minLength":1,"maxLength":MAX_LINK}
            },"required":["url"],"additionalProperties":false}
        }}),
    ]
}

struct Request {
    url: Url,
    // Only search has a result limit. Fetch returns one document.
    limit: Option<usize>,
}

fn parse(name: &str, args: &Value) -> Result<Request, &'static str> {
    let object = args.as_object().ok_or(INVALID)?;
    match name {
        TOOL_WEB_SEARCH
            if object
                .keys()
                .all(|k| matches!(k.as_str(), "query" | "limit")) =>
        {
            let query = args["query"].as_str().ok_or(INVALID)?;
            if query.trim().is_empty() || query.chars().count() > MAX_QUERY || unsafe_text(query) {
                return Err(INVALID);
            }
            let limit = match args.get("limit") {
                None => 5,
                Some(n) => n.as_u64().filter(|n| (1..=10).contains(n)).ok_or(INVALID)? as usize,
            };
            let mut url = Url::parse(SEARCH).map_err(|_| INVALID)?;
            url.query_pairs_mut().append_pair("q", query);
            Ok(Request {
                url,
                limit: Some(limit),
            })
        }
        TOOL_WEB_FETCH if object.len() == 1 => {
            let url = public_url(args["url"].as_str().ok_or(INVALID)?)?;
            Ok(Request { url, limit: None })
        }
        _ => Err(INVALID),
    }
}

fn unsafe_text(text: &str) -> bool {
    text.chars()
        .any(|c| c.is_control() || matches!(c,'\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
}

fn public_url(raw: &str) -> Result<Url, &'static str> {
    if raw.len() > MAX_LINK || raw.trim() != raw || unsafe_text(raw) || raw.contains('\\') {
        return Err(BLOCKED);
    }
    let mut url = Url::parse(raw).map_err(|_| BLOCKED)?;
    let authority = raw
        .split_once("://")
        .ok_or(BLOCKED)?
        .1
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    url.set_fragment(None);
    if !matches!(url.scheme(), "https" | "http")
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || authority.is_empty()
        || authority.contains('@')
        || url.as_str().len() > MAX_LINK
        || url.query_pairs().any(|(key, _)| {
            let key = key.to_ascii_lowercase().replace(['-', '_'], "");
            [
                "password",
                "apikey",
                "token",
                "secret",
                "signature",
                "authorization",
                "credential",
                "auth",
                "cookie",
                "sessionid",
            ]
            .iter()
            .any(|suffix| key.ends_with(suffix))
        })
    {
        return Err(BLOCKED);
    }
    let allowed = match url.host().ok_or(BLOCKED)? {
        Host::Ipv4(ip) => public_ip(ip.into()),
        Host::Ipv6(ip) => public_ip(ip.into()),
        Host::Domain(domain) => {
            domain.len() <= 253
                && domain.contains('.')
                && domain.split('.').all(|part| {
                    !part.is_empty()
                        && part.len() <= 63
                        && !part.starts_with('-')
                        && !part.ends_with('-')
                        && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                })
                && !matches!(
                    domain.rsplit('.').next(),
                    Some(
                        "internal"
                            | "localhost"
                            | "local"
                            | "test"
                            | "invalid"
                            | "onion"
                            | "example"
                            | "arpa"
                            | "lan"
                            | "corp"
                            | "home"
                            | "alt"
                            | "localdomain"
                            | "intranet"
                    )
                )
        }
    };
    allowed.then_some(url).ok_or(BLOCKED)
}

fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            !v.is_private()
                && !v.is_loopback()
                && !v.is_link_local()
                && !v.is_documentation()
                && !matches!(
                    v.octets(),
                    [0 | 224..=255, ..]
                        | [100, 64..=127, ..]
                        | [192, 0, 0, _]
                        | [192, 88, 99, _]
                        | [198, 18..=19, ..]
                        | [168, 63, 129, 16]
                )
        }
        // Only global unicast. Reject special-use assignments, documentation,
        // 6to4, mapped IPv4, NAT64, loopback, unique-local and scoped addresses.
        IpAddr::V6(v) => {
            matches!(v.segments()[0], 0x2000..=0x3fff)
                && !matches!(
                    v.segments(),
                    [0x2001, 0..=0x1ff | 0xdb8, ..] | [0x2002, ..] | [0x3fff, 0..=0xfff, ..]
                )
        }
    }
}

struct Pinned {
    host: String,
    addresses: Vec<SocketAddr>,
}

impl Pinned {
    fn checked(host: &str, addresses: Vec<SocketAddr>) -> Result<Self, &'static str> {
        if addresses.is_empty()
            || addresses.len() > 32
            || addresses.iter().any(|a| !public_ip(a.ip()))
        {
            return Err(BLOCKED);
        }
        Ok(Self {
            host: host.into(),
            addresses,
        })
    }

    async fn lookup(url: &Url) -> Result<Self, Failure> {
        let host = url.host_str().ok_or(BLOCKED)?;
        let port = url.port_or_known_default().ok_or(BLOCKED)?;
        let addresses = match url.host().ok_or(BLOCKED)? {
            Host::Domain(domain) => tokio::net::lookup_host((domain, port))
                .await
                .map_err(|_| Failure::Network)?
                .take(33)
                .collect(),
            Host::Ipv4(ip) => vec![SocketAddr::new(ip.into(), port)],
            Host::Ipv6(ip) => vec![SocketAddr::new(ip.into(), port)],
        };
        Ok(Self::checked(host, addresses)?)
    }
}

// Do not fall back to a new system DNS resolution at connection time. The URI
// still names the original host for TLS certificate verification and SNI.
impl dns::Resolve for Pinned {
    fn resolve(&self, name: dns::Name) -> dns::Resolving {
        let addresses = self.addresses.clone();
        let matched = name.as_str() == self.host;
        Box::pin(async move {
            if !matched {
                return Err(BLOCKED.into());
            }
            Ok(Box::new(addresses.into_iter()) as dns::Addrs)
        })
    }
}

fn client(pinned: Pinned) -> Result<reqwest::Client, Failure> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .referer(false)
        .retry(reqwest::retry::never())
        .no_gzip()
        .no_brotli()
        .no_zstd()
        .no_deflate()
        .dns_resolver(Arc::new(pinned))
        .connect_timeout(Duration::from_secs(8))
        .timeout(TIMEOUT)
        .user_agent(concat!("Ollie/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| Failure::Network)
}

/// Allow auto-following only safe same-site canonical redirects on `web_fetch`:
/// - Same domain host, or apex <-> `www.` toggle on the exact same domain.
/// - No `https` -> `http` scheme downgrade.
/// - Never cross-domain and never self-looping.
fn is_safe_canonical_redirect(from: &Url, to: &Url) -> bool {
    if from == to {
        return false;
    }
    if from.scheme() == "https" && to.scheme() != "https" {
        return false;
    }
    let (Some(Host::Domain(from_host)), Some(Host::Domain(to_host))) = (from.host(), to.host())
    else {
        return false;
    };
    let a = from_host.to_ascii_lowercase();
    let b = to_host.to_ascii_lowercase();
    if a == b {
        return true;
    }
    a.strip_prefix("www.") == Some(b.as_str()) || b.strip_prefix("www.") == Some(a.as_str())
}

enum Hop {
    Done(String),
    Redirect { status: u16, location: Url },
}

async fn fetch_hop(request: Request, pinned: Pinned) -> Result<Hop, Failure> {
    let response = client(pinned)?
        .get(request.url.clone())
        .header(header::ACCEPT_ENCODING, "identity")
        .header(
            header::ACCEPT,
            "text/html, application/xhtml+xml, text/plain, text/markdown, application/json",
        )
        .send()
        .await
        .map_err(|_| Failure::Network)?;
    let status = response.status().as_u16();
    if response.status().is_redirection() {
        let location = response
            .headers()
            .get(header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| request.url.join(s).ok())
            .and_then(|url| public_url(url.as_str()).ok());
        return match location {
            Some(url) => Ok(Hop::Redirect {
                status,
                location: url,
            }),
            None => Err("Web redirect blocked.".into()),
        };
    }
    let search = request.limit.is_some();
    let (text, html) = read(
        response,
        if search {
            Content::Search
        } else {
            Content::Page
        },
    )
    .await?;
    let bytes = text.len();
    let output = tokio::task::spawn_blocking(move || page::extract(request, &text, html))
        .await
        .map_err(|_| FORMAT)?;
    if search {
        // Do not log the URL, query, result text or challenge parameters.
        tracing::debug!(status, bytes, error = ?output.as_ref().err(), "DuckDuckGo search");
    }
    Ok(Hop::Done(output?))
}

fn redirect_outcome(status: u16, location: &Url) -> (String, bool, Option<String>) {
    (
        format!(
            "Redirected (not followed, HTTP {status}): {location}. Call ollie_tool_web_fetch with that exact URL if you want to read the destination."
        ),
        false,
        Some(REDIRECT_RECEIPT.into()),
    )
}

async fn fetch_with_lookup<F, Fut>(
    mut request: Request,
    mut lookup: F,
) -> Result<(String, bool, Option<String>), Failure>
where
    F: FnMut(Url) -> Fut,
    Fut: std::future::Future<Output = Result<Pinned, Failure>>,
{
    let mut visited = std::collections::HashSet::new();
    visited.insert(request.url.clone());

    for hop in 0..=MAX_SAFE_REDIRECTS {
        let pinned = lookup(request.url.clone()).await?;
        let current_url = request.url.clone();
        let limit = request.limit;
        match fetch_hop(request, pinned).await? {
            Hop::Done(output) => return Ok((output, true, None)),
            Hop::Redirect { status, location } => {
                if limit.is_none()
                    && hop < MAX_SAFE_REDIRECTS
                    && is_safe_canonical_redirect(&current_url, &location)
                    && visited.insert(location.clone())
                {
                    request = Request {
                        url: location,
                        limit: None,
                    };
                    continue;
                }
                return Ok(redirect_outcome(status, &location));
            }
        }
    }
    Err("Web redirect blocked.".into())
}

async fn fetch(request: Request) -> Result<(String, bool, Option<String>), Failure> {
    fetch_with_lookup(request, |url| async move { Pinned::lookup(&url).await }).await
}

#[derive(Clone, Copy)]
enum Content {
    Search,
    Page,
    Api,
}

async fn read(
    mut response: reqwest::Response,
    expected: Content,
) -> Result<(String, bool), Failure> {
    if !response.status().is_success() {
        return Err(Failure::Http(response.status().as_u16()));
    }
    if response
        .content_length()
        .is_some_and(|size| size > MAX_BYTES as u64)
    {
        return Err(LIMIT.into());
    }
    if response
        .headers()
        .get_all(header::CONTENT_ENCODING)
        .iter()
        .any(|v| !v.as_bytes().eq_ignore_ascii_case(b"identity"))
    {
        return Err(FORMAT.into());
    }
    let mime = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .ok_or(FORMAT)?
        .trim()
        .to_ascii_lowercase();
    let html = match (expected, mime.as_str()) {
        (Content::Page | Content::Search, "text/html" | "application/xhtml+xml") => true,
        (Content::Page | Content::Api, "application/json") => false,
        (Content::Page, "text/plain" | "text/markdown" | "text/csv") => false,
        _ => return Err(FORMAT.into()),
    };
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| Failure::Network)? {
        if bytes.len() + chunk.len() > MAX_BYTES {
            return Err(LIMIT.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let text = String::from_utf8(bytes).map_err(|_| FORMAT)?;
    if text.contains('\0') {
        return Err(FORMAT.into());
    }
    Ok((text, html))
}
