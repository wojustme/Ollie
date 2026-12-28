//! One browser authorization transaction. The listener is owned by the
//! calling future, so cancelling the attempt also closes the loopback port.
use super::{failure, issued_id, usable_token, Grant, ISSUER, RESOURCE};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use ollie_core::OllieResult;
use sha2::{Digest, Sha256};
use std::{net::Ipv4Addr, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};
use url::Url;

const NEW_CLIENT: &str = "dynamic_agent_client";
const SCOPES: &str =
    "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const CALLBACK: &str = "/auth/callback";
const AUTHORIZE: &str = "https://auth.openai.com/api/accounts/authorize";
const BAD_CALLBACK: &str = "ChatGPT 登录回调无效，请重试。 / Invalid sign-in callback. Try again.";
const BROWSER: &str = "无法打开系统浏览器。 / Could not open the default browser.";
const LISTENER: &str = "无法接收本地登录回调。 / Cannot receive the local sign-in callback.";

fn random() -> OllieResult<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| failure("Cannot start secure sign-in."))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub(super) async fn authorize(
    host_id: &str,
    existing: Option<&str>,
    consent: bool,
    hint: Option<&str>,
) -> OllieResult<Grant> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|_| failure(LISTENER))?;
    let address = listener
        .local_addr()
        .map_err(|_| failure(LISTENER))?
        .to_string();
    let redirect_uri = format!("http://{address}{CALLBACK}");
    let state = random()?;
    let nonce = random()?;
    let verifier = random()?;
    let url = authorization_url(
        host_id,
        existing,
        consent,
        &redirect_uri,
        &state,
        &nonce,
        &verifier,
    )?;
    let (browser_url, start) = browser_target(url, &address, hint)?;
    let (client_id, code) = timeout(Duration::from_secs(600), async {
        // Some desktop openers stay alive until the browser closes. Keep
        // serving the callback while launching, and surface startup errors.
        let response = receive(&listener, &address, &state, existing, start);
        tokio::pin!(response);
        tokio::select! {
            finished = tokio::task::spawn_blocking(move || open_browser(&browser_url)) => {
                finished.map_err(|_| failure(BROWSER))??;
                response.await
            }
            result = &mut response => result,
        }
    })
    .await
    .map_err(|_| failure("登录已超时，请重试。 / Sign-in timed out. Try again."))??;
    Ok(Grant {
        client_id,
        code,
        redirect_uri,
        verifier,
        nonce,
    })
}

fn authorization_url(
    host_id: &str,
    existing: Option<&str>,
    consent: bool,
    redirect: &str,
    state: &str,
    nonce: &str,
    verifier: &str,
) -> OllieResult<Url> {
    if host_id.trim().is_empty() || existing.is_some_and(|s| !issued_id(s)) {
        return Err(failure(BAD_CALLBACK));
    }
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let mut url = Url::parse(AUTHORIZE).map_err(|_| failure(BROWSER))?;
    url.query_pairs_mut().extend_pairs([
        ("client_id", existing.unwrap_or(NEW_CLIENT)),
        ("ext_agent_host_id", host_id),
        ("response_type", "code"),
        ("redirect_uri", redirect),
        ("scope", SCOPES),
        ("resource", RESOURCE),
        ("state", state),
        ("nonce", nonce),
        ("code_challenge_method", "S256"),
        ("code_challenge", &challenge),
    ]);
    if existing.is_none() {
        url.query_pairs_mut()
            .append_pair("agent_name_hint", "Ollie");
    }
    if consent {
        url.query_pairs_mut().append_pair("prompt", "consent");
    }
    Ok(url)
}

struct Start {
    path: String,
    destination: Url,
}

// The OS opener may expose its arguments to a process list. On reauthorization
// with a retained ID token, pass only a single-use loopback URL to the opener.
fn browser_target(
    mut url: Url,
    address: &str,
    hint: Option<&str>,
) -> OllieResult<(String, Option<Start>)> {
    let Some(hint) = hint else {
        return Ok((url.into(), None));
    };
    if !usable_token(hint)
        || &url[..url::Position::AfterPath] != AUTHORIZE
        || !url
            .query_pairs()
            .any(|(k, v)| k == "client_id" && issued_id(&v))
    {
        return Err(failure(BAD_CALLBACK));
    }
    url.query_pairs_mut().append_pair("id_token_hint", hint);
    let path = format!("/start/{}", random()?);
    Ok((
        format!("http://{address}{path}"),
        Some(Start {
            path,
            destination: url,
        }),
    ))
}

#[cfg(not(windows))]
pub(super) fn open_browser(url: &str) -> OllieResult<()> {
    use std::process::Stdio;
    let opener = if cfg!(target_os = "macos") {
        "/usr/bin/open"
    } else {
        "xdg-open"
    };
    let status = std::process::Command::new(opener)
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|_| failure(BROWSER))?;
    if status.success() {
        Ok(())
    } else {
        Err(failure(BROWSER))
    }
}

#[cfg(windows)]
pub(super) fn open_browser(url: &str) -> OllieResult<()> {
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
    let opened = {
        let wide: Vec<_> = url.encode_utf16().chain(Some(0)).collect();
        // SAFETY: the only non-null pointer is the NUL-terminated URL buffer
        // owned for this call. The OS chooses the default HTTPS handler.
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                std::ptr::null(),
                wide.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        result as isize > 32
    };
    if opened {
        Ok(())
    } else {
        Err(failure(BROWSER))
    }
}

async fn receive(
    listener: &TcpListener,
    address: &str,
    state: &str,
    existing: Option<&str>,
    mut start: Option<Start>,
) -> OllieResult<(String, String)> {
    loop {
        let (mut socket, _) = listener.accept().await.map_err(|_| failure(LISTENER))?;
        let target = timeout(Duration::from_secs(2), request_target(&mut socket, address))
            .await
            .ok()
            .flatten();
        if let Some(redirect) = start.take_if(|s| target.as_ref() == Some(&s.path)) {
            let response = format!("HTTP/1.1 302 Found\r\nLocation: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", redirect.destination);
            let _ = timeout(
                Duration::from_secs(1),
                socket.write_all(response.as_bytes()),
            )
            .await;
            continue;
        }
        let result = target
            .as_deref()
            .and_then(|s| s.split_once('?'))
            .filter(|(path, query)| *path == CALLBACK && !query.contains('#'))
            .and_then(|(_, query)| parse_callback(query, state, existing));
        // Never reflect the query, provider error, or callback code. At this
        // point identity and granted scopes have not yet been verified.
        let (status, message) = if result.as_ref().is_some_and(Result::is_ok) {
            (
                "200 OK",
                "Return to Ollie to finish signing in. You can close this tab.",
            )
        } else {
            (
                "400 Bad Request",
                "Sign-in did not complete. Return to Ollie.",
            )
        };
        let response = format!("HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{message}", message.len());
        let _ = timeout(
            Duration::from_secs(1),
            socket.write_all(response.as_bytes()),
        )
        .await;
        if let Some(result) = result {
            return result;
        }
    }
}

async fn request_target(stream: &mut TcpStream, address: &str) -> Option<String> {
    let mut bytes = vec![0; 16 * 1024];
    let mut used = 0;
    loop {
        let n = stream.read(&mut bytes[used..]).await.ok()?;
        if n == 0 {
            return None;
        }
        used += n;
        let mut headers = [httparse::EMPTY_HEADER; 64];
        let mut req = httparse::Request::new(&mut headers);
        if req.parse(&bytes[..used]).ok()?.is_partial() {
            continue;
        }
        let mut hosts = req
            .headers
            .iter()
            .filter(|h| h.name.eq_ignore_ascii_case("host"));
        if req.method != Some("GET")
            || hosts.next()?.value != address.as_bytes()
            || hosts.next().is_some()
        {
            return None;
        }
        return req.path.map(str::to_owned);
    }
}

// Unrelated requests (including a different state) cannot consume this attempt.
// Once a matching callback is received it is consumed, even on access_denied.
fn parse_callback(
    query: &str,
    state: &str,
    existing: Option<&str>,
) -> Option<OllieResult<(String, String)>> {
    let mut query_fields = std::collections::HashMap::new();
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        if query_fields.insert(k, v).is_some() {
            return None;
        }
    }
    if query_fields.get("state")? != state {
        return None;
    }
    if query_fields.get("iss").is_some_and(|iss| iss != ISSUER) {
        return Some(Err(failure(BAD_CALLBACK)));
    }
    if query_fields.contains_key("error") {
        return Some(Err(failure(
            "ChatGPT 未授权登录。 / ChatGPT sign-in was not authorized.",
        )));
    }
    let returned = query_fields.get("client_id").map(|v| v.as_ref());
    let client_id = match (existing, returned) {
        (Some(expected), Some(id)) if expected != id => return Some(Err(failure(BAD_CALLBACK))),
        (Some(expected), _) => expected,
        (None, Some(id)) if issued_id(id) => id,
        _ => return Some(Err(failure(BAD_CALLBACK))),
    };
    let Some(code) = query_fields
        .get("code")
        .filter(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_graphic()))
    else {
        return Some(Err(failure(BAD_CALLBACK)));
    };
    Some(Ok((client_id.into(), code.to_string())))
}

#[cfg(test)]
mod tests;
