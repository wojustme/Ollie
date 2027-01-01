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
        Self::spawn_with_env(args, None)
    }

    fn spawn_with_env(args: &[&str], session: Option<(String, String)>) -> Self {
        Self::spawn_with_env_and_cwd(args, session, None)
    }

    fn spawn_with_env_and_cwd(
        args: &[&str],
        session: Option<(String, String)>,
        cwd: Option<&std::path::Path>,
    ) -> Self {
        let bin = env!("CARGO_BIN_EXE_ollie-mcp");
        let mut cmd = Command::new(bin);
        cmd.args(args)
            .envs(session)
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        let mut child = cmd.spawn().expect("failed to spawn ollie-mcp binary");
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
        "ollie_tool_browser_status",
        "ollie_tool_browser_tabs",
        "ollie_tool_browser_snapshot",
        "ollie_tool_browser_screenshot",
        "ollie_tool_browser_console_messages",
    ] {
        assert_eq!(hints.get(ro_name), Some(&true), "{ro_name} must be readOnlyHint=true");
    }

    for rw_name in [
        "ollie_tool_browser_navigate",
        "ollie_tool_browser_tab_new",
        "ollie_tool_browser_tab_select",
        "ollie_tool_browser_tab_close",
        "ollie_tool_browser_close",
        "ollie_tool_browser_click",
        "ollie_tool_browser_fill",
        "ollie_tool_browser_press_key",
        "ollie_tool_browser_select_option",
        "ollie_tool_browser_scroll",
        "ollie_tool_browser_wait_for",
        "ollie_tool_browser_evaluate",
    ] {
        assert_eq!(hints.get(rw_name), Some(&false), "{rw_name} must be readOnlyHint=false");
    }

    // Read-only ollie_tool_browser_status succeeds in Plan mode.
    let status_res = proc.call_tool("ollie_tool_browser_status", json!({})).await;
    assert_eq!(status_res["isError"], false);

    // Interactive ollie_tool_browser_click is denied in Plan mode.
    let click_res = proc
        .call_tool("ollie_tool_browser_click", json!({ "ref": "e1" }))
        .await;
    assert_eq!(click_res["isError"], true);
    let msg = click_res["content"][0]["text"].as_str().unwrap();
    assert!(
        msg.contains("Denied in Plan mode") && msg.contains("ollie_tool_browser_click"),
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
        .call_tool("ollie_tool_browser_navigate", json!({ "url": data_url }))
        .await;
    assert_eq!(nav["isError"], false, "navigate failed: {nav}");
    assert!(nav["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Ollie MCP Live Test"));

    // 2. Snapshot & extract element refs
    let snap = proc.call_tool("ollie_tool_browser_snapshot", json!({})).await;
    assert_eq!(snap["isError"], false, "snapshot failed: {snap}");
    let tree = snap["content"][0]["text"].as_str().unwrap();
    let input_ref = extract_ref_from_snapshot(tree, "textbox", "Message")
        .unwrap_or_else(|| panic!("expected Message textbox ref in snapshot:\n{tree}"));
    let submit_ref = extract_ref_from_snapshot(tree, "button", "Send Now")
        .unwrap_or_else(|| panic!("expected Send Now button ref in snapshot:\n{tree}"));

    // 3. Fill textbox
    let fill = proc
        .call_tool(
            "ollie_tool_browser_fill",
            json!({ "ref": input_ref, "text": "Hello MCP 你好", "submit": false }),
        )
        .await;
    assert_eq!(fill["isError"], false, "fill failed: {fill}");

    // 4. Click submit button
    let click = proc
        .call_tool("ollie_tool_browser_click", json!({ "ref": submit_ref }))
        .await;
    assert_eq!(click["isError"], false, "click failed: {click}");

    // 5. Verify DOM result via ollie_tool_browser_wait_for
    let waited = proc
        .call_tool(
            "ollie_tool_browser_wait_for",
            json!({ "text": "Echo: Hello MCP 你好", "selector": "#result", "timeout_ms": 5000 }),
        )
        .await;
    assert_eq!(waited["isError"], false, "wait_for failed: {waited}");

    // 6. Screenshot returns BOTH text metadata and valid PNG image block
    let shot = proc
        .call_tool("ollie_tool_browser_screenshot", json!({ "full_page": false }))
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
    let closed = proc.call_tool("ollie_tool_browser_close", json!({})).await;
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

#[tokio::test]
async fn relay_uses_existing_tab_enforces_mode_and_revokes_on_disconnect() {
    use ollie_browser::{BrowserConfig, BrowserManager, CdpClient};
    use ollie_core::AgentExecutionMode;
    use ollie_mcp::BrowserBridge;
    use std::time::Duration;
    use tokio::time::timeout;

    if ollie_browser::discover_browser(None).is_none() {
        return;
    }
    let tmp = TempDir::new().unwrap();
    let mut config = BrowserConfig::from_browser_dir(tmp.path());
    config.headless = true;
    let browser = BrowserManager::new(config.clone());
    let existing = browser.clone();
    let test = tokio::spawn(async move {
        // A local fixture issues a synthetic HttpOnly login cookie before Ollie attaches.
        use tokio::io::AsyncReadExt;
        let web = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", web.local_addr().unwrap());
        let site = tokio::spawn(async move {
            while let Ok((mut stream, _)) = web.accept().await {
                tokio::spawn(async move {
                    let mut request = Vec::new();
                    let mut chunk = [0; 2048];
                    while !request.ends_with(b"\r\n\r\n") && request.len() < 8192 {
                        let Ok(n) = stream.read(&mut chunk).await else {
                            return;
                        };
                        if n == 0 {
                            return;
                        }
                        request.extend_from_slice(&chunk[..n]);
                    }
                    let request = String::from_utf8_lossy(&request).to_ascii_lowercase();
                    let (headers, title) = if request.starts_with("get /sign-in ") {
                        (
                            "Set-Cookie: fixture=example; Path=/; HttpOnly\r\n",
                            "Existing session",
                        )
                    } else if request.contains("cookie: fixture=example") {
                        ("", "Welcome back")
                    } else {
                        ("", "Signed out")
                    };
                    let body = format!("<h1>{title}</h1>");
                    let response = format!("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });
        let target = existing
            .tab_new(Some(&format!("{base}/sign-in")))
            .await
            .unwrap();
        // The initial about:blank can be ready before the sign-in response arrives.
        if let Err(err) = existing
            .wait_for(Some("Existing session"), Some("h1"), Some(10_000))
            .await
        {
            panic!(
                "fixture sign-in page not ready: {err}, tabs: {:?}",
                existing.list_tabs().await
            );
        }
        existing.tab_new(None).await.unwrap();
        let endpoint = existing.status().await.runtime.active_endpoint.unwrap();
        let client = CdpClient::connect(&endpoint).await.unwrap();
        config.preferred_target_id = Some(target.target_id);
        let plan =
            BrowserBridge::start(config.clone(), client.clone(), AgentExecutionMode::Plan).unwrap();
        let write =
            BrowserBridge::start(config, client.clone(), AgentExecutionMode::Supervised).unwrap();
        let args = ["--browser-bridge", plan.address()];

        // The pipe address and a different mode's credential must not grant access.
        let mut wrong = McpSubprocess::spawn_with_env(&args, Some(write.relay_env()));
        assert!(timeout(Duration::from_secs(5), wrong.child.wait())
            .await
            .is_ok());

        let mut agent = McpSubprocess::spawn_with_env(&args, Some(plan.relay_env()));
        agent
            .send_notification("notifications/initialized", None)
            .await;
        let snap = agent.call_tool("ollie_tool_browser_snapshot", json!({})).await;
        assert_eq!(snap["isError"], false, "sign-in snapshot failed: {snap}");
        assert!(
            snap["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("Existing session"),
            "expected the existing sign-in tab: {snap}"
        );
        let denied = agent.call_tool("ollie_tool_browser_tab_new", json!({})).await;
        assert_eq!(denied["isError"], true);
        drop(plan);
        assert!(timeout(Duration::from_secs(5), agent.child.wait())
            .await
            .is_ok());
        assert!(client.is_alive());

        let mut agent = McpSubprocess::spawn_with_env(
            &["--browser-bridge", write.address()],
            Some(write.relay_env()),
        );
        let account = format!("{base}/account");
        let result = agent
            .call_tool("ollie_tool_browser_navigate", json!({"url": account}))
            .await;
        assert_eq!(result["isError"], false, "navigation failed: {result}");
        let ready = agent
            .call_tool(
                "ollie_tool_browser_wait_for",
                json!({"text": "Welcome back", "selector": "h1", "timeout_ms": 10000}),
            )
            .await;
        assert_eq!(ready["isError"], false, "account page not ready: {ready}");
        let snap = agent.call_tool("ollie_tool_browser_snapshot", json!({})).await;
        assert_eq!(snap["isError"], false, "account snapshot failed: {snap}");
        assert!(
            snap["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("Welcome back"),
            "expected the authenticated account: {snap}"
        );
        agent.finish().await;
        assert!(existing
            .list_tabs()
            .await
            .unwrap()
            .iter()
            .any(|t| t.url == account));
        site.abort();
        client.close().await;
    });
    let outcome = timeout(Duration::from_secs(50), test).await;
    browser.close_browser().await.unwrap();
    outcome.unwrap().unwrap();
}

#[tokio::test]
async fn subprocess_computer_bridge_handshake_forwards_cwd_enforces_token_and_plan_mode() {
    use ollie_computer::{
        ComputerConfig, ComputerManager, ComputerScope, MockPlatformBackend, MockPlatformState,
        WindowInfo,
    };
    use ollie_core::AgentExecutionMode;
    use ollie_mcp::{
        ComputerBridge, ComputerToolSuite, DefaultComputerLeaseProvider, COMPUTER_TOOL_COUNT,
    };
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tokio::time::timeout;

    let tmp = TempDir::new().unwrap();
    let workspace_dir = tmp.path().join("thread-workspace");
    std::fs::create_dir_all(&workspace_dir).unwrap();
    let canonical_workspace = std::fs::canonicalize(&workspace_dir).unwrap();

    let mut cfg = ComputerConfig::new(tmp.path().join("screenshots"));
    cfg.self_pid = 99999;
    let mock_state = MockPlatformState {
        windows: vec![WindowInfo {
            window_id: 101,
            app_name: "Figma".to_string(),
            process_name: "com.figma.Desktop".to_string(),
            pid: 555,
            title: "Design".to_string(),
            display_id: Some(1),
            x: 0,
            y: 0,
            width: 1440,
            height: 900,
            is_focused: true,
            is_minimized: false,
            blocked_reason: None,
        }],
        ax_trees: std::collections::HashMap::from([(
            101,
            vec![ollie_computer::AccessibilityNode {
                role: "button".to_string(),
                title: "Export".to_string(),
                value: None,
                enabled: true,
                focused: false,
                is_secure: false,
                x: 200,
                y: 120,
                width: 90,
                height: 32,
                depth: 1,
                ax_path: vec![0, 1],
            }],
        )]),
        ax_click_succeeds: true,
        ..Default::default()
    };
    let manager = Arc::new(ComputerManager::with_backend(
        cfg,
        Arc::new(MockPlatformBackend::with_state(mock_state)),
    ));

    let seen_cwds: Arc<Mutex<Vec<Option<PathBuf>>>> = Arc::new(Mutex::new(Vec::new()));
    let make_bridge = |mode: AgentExecutionMode| {
        let mgr = Arc::clone(&manager);
        let cwds = Arc::clone(&seen_cwds);
        ComputerBridge::start(mode, move |cwd| {
            cwds.lock().unwrap().push(cwd);
            ComputerToolSuite::with_provider(
                Arc::clone(&mgr),
                Arc::new(DefaultComputerLeaseProvider::new(
                    "bridge-session",
                    ComputerScope::FullDesktop,
                )),
            )
        })
        .unwrap()
    };

    let plan_bridge = make_bridge(AgentExecutionMode::Plan);
    let auto_bridge = make_bridge(AgentExecutionMode::Auto);

    // 1. Missing or wrong token disconnects promptly
    let mut bad_proc = McpSubprocess::spawn_with_env_and_cwd(
        &["--computer-bridge", plan_bridge.address()],
        Some(auto_bridge.relay_env()),
        Some(&workspace_dir),
    );
    assert!(timeout(Duration::from_secs(5), bad_proc.child.wait())
        .await
        .is_ok());

    // 2. Plan bridge lists all 14 tools, allows read-only tools (including computer_snapshot),
    // denies interactive tools (including computer_batch), and records cwd
    let mut plan_proc = McpSubprocess::spawn_with_env_and_cwd(
        &["--computer-bridge", plan_bridge.address()],
        Some(plan_bridge.relay_env()),
        Some(&workspace_dir),
    );
    let init = plan_proc
        .request(
            "initialize",
            Some(json!({ "protocolVersion": "2025-03-26" })),
        )
        .await;
    assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
    plan_proc
        .send_notification("notifications/initialized", None)
        .await;

    let list = plan_proc.request("tools/list", None).await;
    let tools = list["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), COMPUTER_TOOL_COUNT);
    assert_eq!(tools.len(), 14);

    let win_res = plan_proc.call_tool("ollie_tool_computer_windows", json!({})).await;
    assert_eq!(win_res["isError"], false);
    assert!(win_res["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Figma"));

    let snap_res = plan_proc.call_tool("ollie_tool_computer_snapshot", json!({})).await;
    assert_eq!(snap_res["isError"], false, "snapshot in plan mode failed: {snap_res}");
    let snap_json: Value =
        serde_json::from_str(snap_res["content"][0]["text"].as_str().unwrap()).unwrap();
    assert!(snap_json["tree"]
        .as_str()
        .unwrap()
        .contains("[u1] button \"Export\""));

    let denied = plan_proc
        .call_tool("ollie_tool_computer_click", json!({ "x": 100, "y": 100 }))
        .await;
    assert_eq!(denied["isError"], true);
    assert!(denied["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Denied in Plan mode"));

    let denied_batch = plan_proc
        .call_tool(
            "ollie_tool_computer_batch",
            json!({ "actions": [{ "action": "click", "ref": "u1" }] }),
        )
        .await;
    assert_eq!(denied_batch["isError"], true);
    assert!(denied_batch["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Denied in Plan mode"));
    plan_proc.finish().await;

    // 3. Auto bridge executes screenshot + click + batch with capture_after="both"
    let mut auto_proc = McpSubprocess::spawn_with_env_and_cwd(
        &["--computer-bridge", auto_bridge.address()],
        Some(auto_bridge.relay_env()),
        Some(&workspace_dir),
    );
    let shot = auto_proc.call_tool("ollie_tool_computer_screenshot", json!({})).await;
    assert_eq!(shot["isError"], false);
    assert_eq!(shot["content"].as_array().unwrap().len(), 2);
    assert_eq!(shot["content"][1]["mimeType"], "image/jpeg");

    let click = auto_proc
        .call_tool(
            "ollie_tool_computer_click",
            json!({
                "x": 200,
                "y": 150,
                "capture_after": "screenshot",
                "settle_ms": 0
            }),
        )
        .await;
    assert_eq!(click["isError"], false, "click failed: {click}");
    assert_eq!(click["content"].as_array().unwrap().len(), 2);
    assert_eq!(click["content"][1]["mimeType"], "image/jpeg");

    let batch = auto_proc
        .call_tool(
            "ollie_tool_computer_batch",
            json!({
                "actions": [
                    { "action": "focus", "window_id": 101 },
                    { "action": "click", "ref": "u1" }
                ],
                "delay_ms": 0,
                "capture_after": "both",
                "settle_ms": 0
            }),
        )
        .await;
    assert_eq!(batch["isError"], false, "batch failed: {batch}");
    assert_eq!(batch["content"].as_array().unwrap().len(), 2);
    assert_eq!(batch["content"][1]["mimeType"], "image/jpeg");
    let batch_json: Value = serde_json::from_str(batch["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(batch_json["completedSteps"], 2);
    assert!(batch_json["snapshot"]["tree"]
        .as_str()
        .unwrap()
        .contains("[u1] button \"Export\""));
    assert_eq!(batch_json["screenshot"]["viewport"]["windowId"], 101);
    auto_proc.finish().await;

    // Verify both authenticated handshakes delivered the child's canonical cwd
    let recorded = seen_cwds.lock().unwrap().clone();
    assert_eq!(recorded.len(), 2);
    for cwd in recorded {
        let p = cwd.expect("expected handshake cwd");
        assert_eq!(std::fs::canonicalize(p).unwrap(), canonical_workspace);
    }
}

#[tokio::test]
async fn subprocess_standalone_computer_suite_registers_14_tools_and_enforces_plan_mode() {
    let tmp = TempDir::new().unwrap();
    let home = tmp.path().to_string_lossy().into_owned();
    let mut proc = McpSubprocess::spawn(&[
        "--ollie-home",
        &home,
        "--execution-mode",
        "plan",
        "--suite",
        "computer",
    ]);

    let list = proc.request("tools/list", None).await;
    let tools = list["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), ollie_mcp::COMPUTER_TOOL_COUNT);
    assert_eq!(tools.len(), 14);

    let denied = proc
        .call_tool("ollie_tool_computer_key", json!({ "key": "Enter" }))
        .await;
    assert_eq!(denied["isError"], true);
    assert!(denied["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Denied in Plan mode"));

    let denied_batch = proc
        .call_tool(
            "ollie_tool_computer_batch",
            json!({ "actions": [{ "action": "key", "key": "Enter" }] }),
        )
        .await;
    assert_eq!(denied_batch["isError"], true);
    assert!(denied_batch["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Denied in Plan mode"));

    proc.finish().await;
}
