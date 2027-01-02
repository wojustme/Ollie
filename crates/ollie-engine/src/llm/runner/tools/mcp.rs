//! One explicitly approved operation on a configured external stdio or Streamable HTTP server.
//! The model never supplies an executable, URL, arguments, or credentials.
//! A fresh session avoids leaking state and credentials between approvals.
mod http;
mod process;
mod rpc;
#[cfg(test)]
mod tests;

use super::{MAX_RESULT, TRUNCATED};
use ollie_agents::{CancellationToken, ResolvedMcpServer};
use serde_json::{json, Value};
use std::{collections::HashSet, path::Path, time::Duration};

const TIMEOUT: Duration = Duration::from_secs(60);
const MAX_PAGES: usize = 16;
const MAX_TOOLS: usize = 512;
const INVALID: &str = "Invalid MCP server, tool or arguments.";
const PROTOCOL: &str = "Invalid or unsupported MCP response.";
const UNAVAILABLE: &str = "Could not start the configured MCP server.";
const CANCELLED: &str = "Cancelled";
const TIMEOUT_ERROR: &str = "MCP request timed out. Check the result before retrying.";
const LIMIT: &str = "MCP response exceeds the size limit.";
const FAILED: &str = "MCP tool reported an error. Details withheld.";
const REDACTED: &str = "[redacted]";

type Result<T> = std::result::Result<T, &'static str>;

pub(super) async fn run(
    server: &ResolvedMcpServer,
    cwd: &Path,
    tool: Option<&str>,
    arguments: &Value,
    cancel: &CancellationToken,
) -> std::result::Result<(String, bool), String> {
    execute(server, cwd, tool, arguments, cancel, TIMEOUT)
        .await
        .map_err(String::from)
}

fn valid_name(name: &str) -> bool {
    (1..=128).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

async fn execute(
    server: &ResolvedMcpServer,
    cwd: &Path,
    tool: Option<&str>,
    arguments: &Value,
    cancel: &CancellationToken,
    timeout: Duration,
) -> Result<(String, bool)> {
    let args = arguments.as_object().ok_or(INVALID)?;
    let http_url = server
        .url
        .as_deref()
        .map(str::trim)
        .filter(|u| !u.is_empty());
    if !valid_name(&server.id)
        || server.id.contains('.')
        || server
            .id
            .eq_ignore_ascii_case(crate::mcp::BUILTIN_BROWSER_MCP_ID)
        || server
            .id
            .eq_ignore_ascii_case(crate::mcp::BUILTIN_COMPUTER_MCP_ID)
        || server
            .id
            .eq_ignore_ascii_case(crate::mcp::BUILTIN_PROTOTYPE_MCP_ID)
        || (http_url.is_none() && server.command.trim().is_empty())
        || tool.is_some_and(|s| !valid_name(s))
        || (tool.is_none() && !args.is_empty())
        || arguments.to_string().len() > MAX_RESULT
    {
        return Err(INVALID);
    }
    if cancel.is_cancelled() {
        return Err(CANCELLED);
    }
    if let Some(url) = http_url {
        return tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(CANCELLED),
            _ = tokio::time::sleep(timeout) => Err(TIMEOUT_ERROR),
            result = async {
                let mut client = http::HttpClient::initialize(url, &server.env, timeout).await?;
                exchange_http(&mut client, server, tool, arguments).await
            } => result,
        };
    }
    let (mut child, group) = process::spawn(server, cwd)?;
    let result = tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(CANCELLED),
        _ = tokio::time::sleep(timeout) => Err(TIMEOUT_ERROR),
        result = exchange(&mut child, server, tool, arguments) => result,
    };
    // Also release descendants after a successful call. The guard and
    // kill_on_drop cover an aborted outer future, not just cancellation.
    drop(group);
    let _ = tokio::time::timeout(Duration::from_secs(1), child.kill()).await;
    result
}

async fn exchange_http(
    client: &mut http::HttpClient,
    server: &ResolvedMcpServer,
    tool: Option<&str>,
    arguments: &Value,
) -> Result<(String, bool)> {
    let mut params = json!({});
    let mut names = HashSet::new();
    let mut cursors = HashSet::new();
    let mut catalog = Vec::new();
    let mut found = false;
    let mut bytes = 0;
    let mut truncated = false;
    for page in 0..MAX_PAGES {
        let mut result = client.request("tools/list", params).await?;
        let tools = result["tools"].as_array_mut().ok_or(PROTOCOL)?;
        for item in tools {
            let name = item["name"]
                .as_str()
                .filter(|n| valid_name(n))
                .ok_or(PROTOCOL)?;
            if !names.insert(name.to_owned()) || !item["inputSchema"].is_object() {
                return Err(PROTOCOL);
            }
            if names.len() > MAX_TOOLS {
                return Err(LIMIT);
            }
            if tool == Some(name) {
                validate_input(&item["inputSchema"], arguments)?;
                found = true;
            }
            if tool.is_none() && !truncated {
                let spec = json!({
                    "name":name,
                    "description":item["description"].as_str().unwrap_or_default(),
                    "inputSchema":item["inputSchema"],
                });
                bytes += spec.to_string().len() + 1;
                catalog.push(spec);
                truncated = bytes > MAX_RESULT;
            }
        }
        match result.get("nextCursor") {
            None | Some(Value::Null) => break,
            Some(Value::String(cursor))
                if !cursor.is_empty()
                    && cursor.len() <= 4096
                    && cursors.insert(cursor.clone())
                    && page + 1 < MAX_PAGES =>
            {
                params = json!({"cursor":cursor});
            }
            _ => return Err(PROTOCOL),
        }
    }
    let Some(name) = tool else {
        let mut data = Value::Array(catalog);
        redact(&mut data, &secrets(server), true);
        return Ok((bounded(data.to_string()), true));
    };
    if !found {
        return Err("Tool not offered by this MCP server. List its tools before calling.");
    }
    let result = client
        .request("tools/call", json!({"name":name, "arguments":arguments}))
        .await?;
    render(result, server)
}

async fn exchange(
    child: &mut tokio::process::Child,
    server: &ResolvedMcpServer,
    tool: Option<&str>,
    arguments: &Value,
) -> Result<(String, bool)> {
    let mut client = rpc::Client::initialize(child).await?;
    let mut params = json!({});
    let mut names = HashSet::new();
    let mut cursors = HashSet::new();
    let mut catalog = Vec::new();
    let mut found = false;
    let mut bytes = 0;
    let mut truncated = false;
    // Never dispatch a model-invented tool or JSON-RPC method. Check the
    // server's current catalog in the very session that performs this call.
    for page in 0..MAX_PAGES {
        let mut result = client.request("tools/list", params).await?;
        let tools = result["tools"].as_array_mut().ok_or(PROTOCOL)?;
        for item in tools {
            let name = item["name"]
                .as_str()
                .filter(|n| valid_name(n))
                .ok_or(PROTOCOL)?;
            if !names.insert(name.to_owned()) || !item["inputSchema"].is_object() {
                return Err(PROTOCOL);
            }
            if names.len() > MAX_TOOLS {
                return Err(LIMIT);
            }
            if tool == Some(name) {
                validate_input(&item["inputSchema"], arguments)?;
                found = true;
            }
            if tool.is_none() && !truncated {
                let spec = json!({
                    "name":name,
                    "description":item["description"].as_str().unwrap_or_default(),
                    "inputSchema":item["inputSchema"],
                });
                bytes += spec.to_string().len() + 1;
                catalog.push(spec);
                truncated = bytes > MAX_RESULT;
            }
        }
        match result.get("nextCursor") {
            None | Some(Value::Null) => break,
            Some(Value::String(cursor))
                if !cursor.is_empty()
                    && cursor.len() <= 4096
                    && cursors.insert(cursor.clone())
                    && page + 1 < MAX_PAGES =>
            {
                params = json!({"cursor":cursor});
            }
            _ => return Err(PROTOCOL),
        }
    }
    let Some(name) = tool else {
        let mut data = Value::Array(catalog);
        redact(&mut data, &secrets(server), true);
        return Ok((bounded(data.to_string()), true));
    };
    if !found {
        return Err("Tool not offered by this MCP server. List its tools before calling.");
    }
    let result = client
        .request("tools/call", json!({"name":name, "arguments":arguments}))
        .await?;
    render(result, server)
}

// Reject basic shape mistakes before invoking a possibly stateful tool. The
// server remains authoritative for full JSON Schema semantics and constraints.
fn validate_input(schema: &Value, arguments: &Value) -> Result<()> {
    let args = arguments.as_object().ok_or(INVALID)?;
    if let Some(required) = schema.get("required") {
        for key in required.as_array().ok_or(PROTOCOL)? {
            if !args.contains_key(key.as_str().ok_or(PROTOCOL)?) {
                return Err("Missing required MCP tool argument. Check the input schema.");
            }
        }
    }
    if schema["additionalProperties"] == false
        && schema.get("patternProperties").is_none()
        && args
            .keys()
            .any(|key| schema["properties"].get(key).is_none())
    {
        return Err("Unknown MCP tool argument. Check the input schema.");
    }
    Ok(())
}

fn render(mut result: Value, server: &ResolvedMcpServer) -> Result<(String, bool)> {
    // Neither JSON-RPC errors nor MCP tool-level errors are safe to echo.
    // They can include environment variables, credentials and stack traces.
    match result.get("isError") {
        None | Some(Value::Bool(false)) => {}
        Some(Value::Bool(true)) => return Ok((FAILED.to_owned(), false)),
        _ => return Err(PROTOCOL),
    }
    let mut output = Vec::new();
    if !result["content"].is_array() && !result["structuredContent"].is_object() {
        return Err(PROTOCOL);
    }
    if let Some(content) = result.get("content") {
        for block in content.as_array().ok_or(PROTOCOL)? {
            if block["type"] == "text" {
                let text = block["text"].as_str().ok_or(PROTOCOL)?;
                // Servers often mirror structured output as a JSON text block.
                // Give both forms the same treatment for sensitive fields.
                let data = text
                    .trim_start()
                    .starts_with(['{', '['])
                    .then(|| serde_json::from_str::<Value>(text).ok())
                    .flatten();
                output.push(data.unwrap_or_else(|| Value::String(text.to_owned())));
            }
        }
    }
    if result["structuredContent"].is_object() {
        output.push(result["structuredContent"].take());
    }
    if output.is_empty() {
        return Ok(("MCP returned no text or structured content.".into(), true));
    }
    let mut rendered = String::new();
    let secrets = secrets(server);
    for mut block in output {
        redact(&mut block, &secrets, false);
        if !rendered.is_empty() {
            rendered.push('\n');
        }
        match block {
            Value::String(text) => rendered.push_str(&text),
            data => rendered.push_str(&data.to_string()),
        }
        if rendered.len() > MAX_RESULT {
            break;
        }
    }
    Ok((bounded(rendered), true))
}

fn bounded(mut text: String) -> String {
    if text.len() > MAX_RESULT {
        text.truncate(text.floor_char_boundary(MAX_RESULT - TRUNCATED.len()));
        text.push_str(TRUNCATED);
    }
    text
}

fn sensitive(key: &str) -> bool {
    let lower = key.to_ascii_lowercase().replace(['_', '-'], "");
    matches!(lower.as_str(), "auth" | "key" | "bearer" | "credentials")
        || [
            "token",
            "secret",
            "apikey",
            "password",
            "authorization",
            "cookie",
            "privatekey",
        ]
        .iter()
        .any(|suffix| lower.ends_with(suffix))
}

fn secrets(server: &ResolvedMcpServer) -> Vec<&str> {
    // Defend against accidental echoes of configured secrets, including
    // '--token=VALUE' and '--api-key VALUE'. Do this before truncating UTF-8.
    let mut secrets = Vec::new();
    for (key, value) in &server.env {
        if sensitive(key) || value.len() >= 6 {
            secrets.push(value.as_str());
            let trimmed = value.trim();
            for prefix in ["Bearer ", "bearer ", "Token ", "token ", "Basic ", "basic "] {
                if let Some(bare) = trimmed.strip_prefix(prefix).map(str::trim) {
                    if !bare.is_empty() {
                        secrets.push(bare);
                    }
                }
            }
        }
    }
    let mut secret = false;
    for arg in &server.args {
        if secret || arg.len() >= 16 {
            secrets.push(arg.as_str());
        }
        if let Some((key, value)) = arg.split_once(':') {
            if sensitive(key) {
                let value = value.trim();
                secrets.push(value.strip_prefix("Bearer ").unwrap_or(value));
            }
        }
        if let Some((key, value)) = arg.split_once('=') {
            if sensitive(key) {
                secrets.push(value);
            }
        }
        secret = arg.starts_with('-') && sensitive(arg);
    }
    // A short overlapping credential cannot hide a longer one from matching,
    // and repeated single-character values can never expand the response.
    secrets.sort_unstable_by_key(|s| std::cmp::Reverse(s.len()));
    secrets
}

fn scrub(text: &mut String, secrets: &[&str]) {
    for value in secrets {
        if !value.is_empty() && text.contains(value) {
            *text = text.replace(value, "*");
        }
    }
}

fn redact(value: &mut Value, secrets: &[&str], schema: bool) {
    match value {
        Value::String(text) => scrub(text, secrets),
        Value::Array(array) => array
            .iter_mut()
            .for_each(|item| redact(item, secrets, schema)),
        Value::Object(object) => {
            for (mut key, mut value) in std::mem::take(object) {
                if !schema && sensitive(&key) {
                    value = Value::String(REDACTED.to_owned());
                } else {
                    redact(&mut value, secrets, schema);
                }
                scrub(&mut key, secrets);
                object.insert(key, value);
            }
        }
        _ => {}
    }
}
