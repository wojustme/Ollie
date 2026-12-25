//! Real subprocess integration tests for the `ollie-mcp` stdio JSON-RPC binary.
//!
//! Verifies:
//! 1. JSON-RPC `initialize` -> `notifications/initialized` -> `tools/list` (all 17 tools +
//!    exact `readOnlyHint` annotations) and Plan-mode refusal of mutating tools (`browser_click`).
//! 2. Live headless Chromium roundtrip through the `ollie-mcp` subprocess:
//!    `browser_navigate` -> `browser_snapshot` -> `browser_fill` -> `browser_click` ->
//!    `browser_screenshot` (text + valid PNG image block) -> `browser_close`.

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::process::Stdio;
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

struct McpSubprocess {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: i64,
}

impl McpSubprocess {
    fn spawn(args: &[&str]) -> Self {
        let bin = env!("CARGO_BIN_EXE_ollie-mcp");
        let mut child = Command::new(bin)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("failed to spawn ollie-mcp binary");
        let stdin = child.stdin.take().expect("child stdin");
        let stdout = BufReader::new(child.stdout.take().expect("child stdout"));
        Self {
            child,
            stdin,
            stdout,
            next_id: 1,
        }
    }

    async fn send_notification(&mut self, method: &str, params: Option<Value>) {
        let payload = match params {
            Some(p) => json!({ "jsonrpc": "2.0", "method": method, "params": p }),
            None => json!({ "jsonrpc": "2.0", "method": method }),
        };
        let line = format!("{}\n", serde_json::to_string(&payload).unwrap());
        self.stdin.write_all(line.as_bytes()).await.unwrap();
        self.stdin.flush().await.unwrap();
    }

    async fn request(&mut self, method: &str, params: Option<Value>) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        let payload = match params {
            Some(p) => json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": p }),
            None => json!({ "jsonrpc": "2.0", "id": id, "method": method }),
        };
        let line = format!("{}\n", serde_json::to_string(&payload).unwrap());
        self.stdin.write_all(line.as_bytes()).await.unwrap();
        self.stdin.flush().await.unwrap();

        let mut resp_line = String::new();
        let read = self.stdout.read_line(&mut resp_line).await.unwrap();
        assert!(read > 0, "unexpected EOF waiting for response to {method}");
        let resp: Value = serde_json::from_str(resp_line.trim()).unwrap();
        assert_eq!(resp["jsonrpc"], "2.0");
        assert_eq!(resp["id"], id);
        resp
    }

    async fn call_tool(&mut self, name: &str, arguments: Value) -> Value {
        let resp = self
            .request(
                "tools/call",
                Some(json!({ "name": name, "arguments": arguments })),
            )
            .await;
        assert!(
            resp.get("error").is_none(),
            "unexpected JSON-RPC error calling {name}: {resp}"
        );
        resp["result"].clone()
    }

    async fn finish(mut self) {
        drop(self.stdin);
        let status = self.child.wait().await.unwrap();
        assert!(status.success(), "ollie-mcp exited with non-zero status: {status}");
    }
}

fn percent_encode_data_html(html: &str) -> String {
    let mut out = String::from("data:text/html;charset=utf-8,");
    for &b in html.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn extract_ref_from_snapshot(tree: &str, role: &str, name_needle: &str) -> Option<String> {
    for line in tree.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with("- [e") {
            continue;
        }
        let Some(end_bracket) = trimmed.find(']') else {
            continue;
        };
        let ref_id = &trimmed[3..end_bracket];
        let rest = &trimmed[end_bracket + 1..];
        if rest.contains(role) && rest.contains(name_needle) {
            return Some(ref_id.to_string());
        }
    }
    None
}

#[tokio::test]
async fn subprocess_initialize_lists_17_tools_and_enforces_plan_mode() {
    let tmp = TempDir::new().unwrap();
    let home = tmp.path().to_string_lossy().into_owned();

    let mut proc = McpSubprocess::spawn(&[
        "--ollie-home",
        &home,
        "--execution-mode",
        "plan",
        "--headless",
        "--suite",
        "browser",
    ]);

    let init = proc
        .request(
            "initialize",
            Some(json!({
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "integration-test", "version": "1.0" }
            })),
        )
        .await;
    assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(init["result"]["serverInfo"]["name"], "ollie-mcp");

    proc.send_notification("notifications/initialized", None)
        .await;

    let list = proc.request("tools/list", None).await;
    let tools = list["result"]["tools"].as_array().expect("tools array");
    assert_eq!(tools.len(), ollie_mcp::BROWSER_TOOL_COUNT);
    assert_eq!(tools.len(), 17);

    let hints: HashMap<String, bool> = tools
        .iter()
        .map(|t| {
            let name = t["name"].as_str().unwrap().to_string();
            let ro = t["annotations"]["readOnlyHint"].as_bool().unwrap();
            (name, ro)
        })
        .collect();

    for ro_name in [
        "browser_status",
        "browser_tabs",
        "browser_snapshot",
        "browser_screenshot",
        "browser_console_messages",
    ] {
        assert_eq!(hints.get(ro_name), Some(&true), "{ro_name} must be readOnlyHint=true");
    }

    for rw_name in [
        "browser_navigate",
        "browser_tab_new",
        "browser_tab_select",
        "browser_tab_close",
        "browser_close",
        "browser_click",
        "browser_fill",
        "browser_press_key",
        "browser_select_option",
        "browser_scroll",
        "browser_wait_for",
        "browser_evaluate",
    ] {
        assert_eq!(hints.get(rw_name), Some(&false), "{rw_name} must be readOnlyHint=false");
    }

    // Read-only browser_status succeeds in Plan mode.
    let status_res = proc.call_tool("browser_status", json!({})).await;
    assert_eq!(status_res["isError"], false);

    // Interactive browser_click is denied in Plan mode.
    let click_res = proc
        .call_tool("browser_click", json!({ "ref": "e1" }))
        .await;
    assert_eq!(click_res["isError"], true);
    let msg = click_res["content"][0]["text"].as_str().unwrap();
    assert!(
        msg.contains("Denied in Plan mode") && msg.contains("browser_click"),
        "unexpected plan denial message: {msg}"
    );

    proc.finish().await;
}

#[tokio::test]
async fn subprocess_live_headless_browser_roundtrip() {
    let Some(discovered) = ollie_browser::discover_browser(None) else {
        eprintln!("Skipping subprocess_live_headless_browser_roundtrip: no Chromium browser found");
        return;
    };
    eprintln!(
        "Running ollie-mcp subprocess live browser roundtrip with {}",
        discovered.name
    );

    let tmp = TempDir::new().unwrap();
    let home = tmp.path().to_string_lossy().into_owned();

    let mut proc = McpSubprocess::spawn(&[
        "--ollie-home",
        &home,
        "--execution-mode",
        "supervised",
        "--headless",
        "--viewport",
        "1280x800",
    ]);

    let init = proc
        .request(
            "initialize",
            Some(json!({
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "integration-test", "version": "1.0" }
            })),
        )
        .await;
    assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
    proc.send_notification("notifications/initialized", None)
        .await;

    let html = r#"<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Ollie MCP Live Test</title></head>
<body style="font-family:sans-serif;padding:24px;">
  <h1>Ollie MCP Live Form</h1>
  <form id="f">
    <label for="msg">Message</label>
    <input id="msg" type="text" placeholder="Type message" />
    <button id="go" type="submit">Send Now</button>
  </form>
  <div id="result" role="status"></div>
  <script>
    document.getElementById('f').addEventListener('submit', function(e) {
      e.preventDefault();
      document.getElementById('result').textContent = 'Echo: ' + document.getElementById('msg').value;
    });
  </script>
</body>
</html>"#;
    let data_url = percent_encode_data_html(html);

    // 1. Navigate
    let nav = proc
        .call_tool("browser_navigate", json!({ "url": data_url }))
        .await;
    assert_eq!(nav["isError"], false, "navigate failed: {nav}");
    assert!(nav["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Ollie MCP Live Test"));

    // 2. Snapshot & extract element refs
    let snap = proc.call_tool("browser_snapshot", json!({})).await;
    assert_eq!(snap["isError"], false, "snapshot failed: {snap}");
    let tree = snap["content"][0]["text"].as_str().unwrap();
    let input_ref = extract_ref_from_snapshot(tree, "textbox", "Message")
        .unwrap_or_else(|| panic!("expected Message textbox ref in snapshot:\n{tree}"));
    let submit_ref = extract_ref_from_snapshot(tree, "button", "Send Now")
        .unwrap_or_else(|| panic!("expected Send Now button ref in snapshot:\n{tree}"));

    // 3. Fill textbox
    let fill = proc
        .call_tool(
            "browser_fill",
            json!({ "ref": input_ref, "text": "Hello MCP 你好", "submit": false }),
        )
        .await;
    assert_eq!(fill["isError"], false, "fill failed: {fill}");

    // 4. Click submit button
    let click = proc
        .call_tool("browser_click", json!({ "ref": submit_ref }))
        .await;
    assert_eq!(click["isError"], false, "click failed: {click}");

    // 5. Verify DOM result via browser_wait_for + browser_evaluate
    let waited = proc
        .call_tool(
            "browser_wait_for",
            json!({ "text": "Echo: Hello MCP 你好", "selector": "#result", "timeout_ms": 5000 }),
        )
        .await;
    assert_eq!(waited["isError"], false, "wait_for failed: {waited}");

    // 6. Screenshot returns BOTH text metadata and valid PNG image block
    let shot = proc
        .call_tool("browser_screenshot", json!({ "full_page": false }))
        .await;
    assert_eq!(shot["isError"], false, "screenshot failed: {shot}");
    let blocks = shot["content"].as_array().unwrap();
    assert_eq!(blocks.len(), 2, "expected text + image blocks: {shot}");
    assert_eq!(blocks[0]["type"], "text");
    assert!(blocks[0]["text"].as_str().unwrap().contains(".png"));
    assert_eq!(blocks[1]["type"], "image");
    assert_eq!(blocks[1]["mimeType"], "image/png");
    let png_b64 = blocks[1]["data"].as_str().unwrap();
    let png_bytes = BASE64_STANDARD
        .decode(png_b64)
        .expect("screenshot image data must be valid base64");
    assert!(png_bytes.len() > 64);
    assert_eq!(&png_bytes[0..8], PNG_MAGIC, "screenshot must be valid PNG");

    // 7. Close managed browser cleanly
    let closed = proc.call_tool("browser_close", json!({})).await;
    assert_eq!(closed["isError"], false, "browser_close failed: {closed}");
    assert!(closed["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("\"closed\": true"));

    proc.finish().await;

    // Verify endpoint.json was cleaned up
    assert!(
        !tmp.path().join("browser").join("endpoint.json").exists(),
        "endpoint.json should be removed after browser_close"
    );
}
