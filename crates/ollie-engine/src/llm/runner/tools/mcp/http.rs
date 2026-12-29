//! MCP Streamable HTTP client (JSON + SSE response handling, `Mcp-Session-Id`, bounded body reads).
//! HTTPS is required except for local loopback (`127.0.0.1`, `localhost`, `[::1]`).
use super::{Result, LIMIT, PROTOCOL, UNAVAILABLE};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, CONTENT_TYPE};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::time::Duration;

const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const RPC_ERROR: &str = "MCP server rejected the request. Details withheld.";

pub(super) fn validate_http_url(raw: &str) -> Result<reqwest::Url> {
    let trimmed = raw.trim();
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| super::INVALID)?;
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.fragment().is_some() {
        return Err(super::INVALID);
    }
    let host = parsed.host_str().ok_or(super::INVALID)?;
    let is_loopback = host.eq_ignore_ascii_case("localhost")
        || host == "127.0.0.1"
        || host == "[::1]"
        || host == "::1";
    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" if is_loopback => Ok(parsed),
        _ => Err(super::INVALID),
    }
}

pub(super) struct HttpClient {
    http: reqwest::Client,
    url: reqwest::Url,
    headers: HeaderMap,
    protocol_version: String,
    session_id: Option<String>,
    id: u32,
}

impl HttpClient {
    pub(super) async fn initialize(
        raw_url: &str,
        custom_headers: &BTreeMap<String, String>,
        timeout: Duration,
    ) -> Result<Self> {
        let url = validate_http_url(raw_url)?;
        let mut headers = HeaderMap::new();
        for (k, v) in custom_headers {
            let name = HeaderName::from_bytes(k.trim().as_bytes()).map_err(|_| super::INVALID)?;
            let val = HeaderValue::from_str(v).map_err(|_| super::INVALID)?;
            headers.insert(name, val);
        }
        let http = reqwest::Client::builder()
            .timeout(timeout)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| UNAVAILABLE)?;
        let mut client = Self {
            http,
            url,
            headers,
            protocol_version: ollie_mcp::MCP_PROTOCOL_VERSION_2025_06_18.to_string(),
            session_id: None,
            id: 0,
        };
        let hello = client
            .request(
                "initialize",
                json!({
                    "protocolVersion": ollie_mcp::MCP_PROTOCOL_VERSION_2025_06_18,
                    "capabilities": {},
                    "clientInfo": { "name": "ollie", "version": env!("CARGO_PKG_VERSION") }
                }),
            )
            .await?;
        let version = hello["protocolVersion"].as_str().ok_or(PROTOCOL)?;
        if !ollie_mcp::SUPPORTED_PROTOCOL_VERSIONS.contains(&version)
            || !hello["capabilities"]["tools"].is_object()
        {
            return Err(PROTOCOL);
        }
        client.protocol_version = version.to_string();
        // Best-effort notifications/initialized per Streamable HTTP spec (202/200/204).
        let _ = client
            .post_frame(&json!({"jsonrpc": "2.0", "method": "notifications/initialized"}))
            .await;
        Ok(client)
    }

    async fn post_frame(&mut self, payload: &Value) -> Result<reqwest::Response> {
        let mut req = self
            .http
            .post(self.url.clone())
            .headers(self.headers.clone())
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT, "application/json, text/event-stream")
            .header("MCP-Protocol-Version", &self.protocol_version)
            .json(payload);
        if let Some(ref sid) = self.session_id {
            if let Ok(val) = HeaderValue::from_str(sid) {
                req = req.header("Mcp-Session-Id", val);
            }
        }
        let resp = req.send().await.map_err(|_| UNAVAILABLE)?;
        if let Some(sid) = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 512)
        {
            self.session_id = Some(sid.to_string());
        }
        Ok(resp)
    }

    pub(super) async fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        self.id += 1;
        let expected_id = self.id;
        let resp = self
            .post_frame(&json!({
                "jsonrpc": "2.0",
                "id": expected_id,
                "method": method,
                "params": params,
            }))
            .await?;
        if !resp.status().is_success() {
            return Err(RPC_ERROR);
        }
        let is_sse = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.to_ascii_lowercase().starts_with("text/event-stream"));

        let mut resp = resp;
        let mut body = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(|_| UNAVAILABLE)? {
            if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
                return Err(LIMIT);
            }
            body.extend_from_slice(&chunk);
        }

        let mut frame = if is_sse {
            parse_sse_response(&body, expected_id)?
        } else {
            serde_json::from_slice::<Value>(&body).map_err(|_| PROTOCOL)?
        };
        if frame["jsonrpc"] != "2.0" || frame["id"] != expected_id {
            return Err(PROTOCOL);
        }
        if frame.get("error").is_some() {
            return Err(RPC_ERROR);
        }
        if !frame["result"].is_object() {
            return Err(PROTOCOL);
        }
        Ok(frame["result"].take())
    }
}

fn parse_sse_response(body: &[u8], expected_id: u32) -> Result<Value> {
    let text = std::str::from_utf8(body).map_err(|_| PROTOCOL)?;
    let mut data_lines: Vec<&str> = Vec::new();
    let mut matched: Option<Value> = None;

    let flush = |lines: &mut Vec<&str>, target: &mut Option<Value>| -> Result<()> {
        if lines.is_empty() {
            return Ok(());
        }
        let joined = lines.join("\n");
        lines.clear();
        let trimmed = joined.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            if val["jsonrpc"] == "2.0" && val["id"] == expected_id {
                *target = Some(val);
            }
        }
        Ok(())
    };

    for raw_line in text.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            flush(&mut data_lines, &mut matched)?;
            if matched.is_some() {
                break;
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("data:") {
            data_lines.push(rest.trim_start());
        }
    }
    if matched.is_none() {
        flush(&mut data_lines, &mut matched)?;
    }
    matched.ok_or(PROTOCOL)
}
