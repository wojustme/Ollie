//! Unit and mock-CLI integration tests for MCP server injection, warm-pool keying,
//! absolute command path resolution, and Peer Review exclusion across Codex, Claude Code, and ACP.

use ollie_agents::manifest::builtin_manifest;
use ollie_agents::protocol::acp::build_acp_mcp_servers_json;
use ollie_agents::protocol::claude::{
    build_claude_mcp_config_json, build_claude_process_signature, build_claude_spawn_args,
    write_claude_mcp_config_file,
};
use ollie_agents::protocol::codex::{build_codex_spawn_args, build_codex_spawn_config};
use ollie_agents::{
    compute_mcp_signature, AgentRuntime, AgentTurnRequest, CancelQuestionGate, ContextBlock,
    FailClosedPermissionGate, ResolvedMcpServer, TurnOutcomeStatus,
};
use ollie_core::{AgentExecutionMode, AgentProtocolKind, CustomAgentConfig};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

fn sample_server(id: &str, command: &str, args: &[&str], env: &[(&str, &str)]) -> ResolvedMcpServer {
    ResolvedMcpServer {
        id: id.to_string(),
        command: command.to_string(),
        url: None,
        args: args.iter().map(|s| (*s).to_string()).collect(),
        env: env
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect(),
    }
}

fn find_python() -> Option<String> {
    ["python3", "python"]
        .into_iter()
        .find(|p| which::which(p).is_ok())
        .map(str::to_string)
}

#[test]
fn compute_mcp_signature_is_deterministic_order_independent_and_sensitive_to_changes() {
    let s1 = sample_server(
        "ollie_browser",
        "/usr/local/bin/ollie",
        &["mcp-stdio", "--execution-mode", "supervised"],
        &[("OLLIE_HOME", "/tmp/ollie")],
    );
    let s2 = sample_server("ext_fs", "/usr/bin/mcp-fs", &["--root", "/repo"], &[]);

    let sig_a = compute_mcp_signature(&[s1.clone(), s2.clone()]);
    let sig_b = compute_mcp_signature(&[s2.clone(), s1.clone()]);
    assert_eq!(sig_a, sig_b, "signature must be order-independent");
    assert_eq!(sig_a.len(), 64, "signature must be full SHA-256 hex");

    let empty_sig = compute_mcp_signature(&[]);
    assert_ne!(sig_a, empty_sig);

    let mut s1_changed_arg = s1.clone();
    s1_changed_arg.args.push("--headless".to_string());
    assert_ne!(
        compute_mcp_signature(std::slice::from_ref(&s1)),
        compute_mcp_signature(&[s1_changed_arg])
    );

    let mut s1_changed_env = s1.clone();
    s1_changed_env
        .env
        .insert("DEBUG".to_string(), "1".to_string());
    assert_ne!(
        compute_mcp_signature(&[s1]),
        compute_mcp_signature(&[s1_changed_env])
    );
}

#[test]
fn codex_spawn_args_toml_quoting_sanitization_and_empty_args() {
    let codex = builtin_manifest("codex").unwrap();

    // Empty MCP list preserves exact original args
    assert_eq!(
        build_codex_spawn_args(&codex.command, &[]),
        vec!["app-server".to_string()]
    );

    // Windows path backslashes, spaces, quotes, special IDs, collision dedup, empty args omitted
    let servers = vec![
        sample_server(
            "ollie.browser/v1",
            r#"C:\Program Files\Ollie\ollie.exe"#,
            &["mcp-stdio", "--label", "say \"hi\""],
            &[
                ("OLLIE_HOME", r#"C:\Users\Dev\.ollie"#),
                ("SECRET_TOKEN", "super-secret-value-123"),
                ("bad.key", "val\n2"),
            ],
        ),
        sample_server("ollie.browser/v1", "/usr/bin/dup", &[], &[]),
        ResolvedMcpServer {
            id: "remote_http".to_string(),
            command: String::new(),
            url: Some("https://mcp.example.com/rpc".to_string()),
            args: Vec::new(),
            env: BTreeMap::from([(
                "Authorization".to_string(),
                "Bearer http-secret-xyz".to_string(),
            )]),
        },
    ];

    let spawn_cfg = build_codex_spawn_config(&codex.command, &BTreeMap::new(), &servers);
    let args = &spawn_cfg.args;
    assert_eq!(args[0], "app-server");

    // Extract all `-c <expr>` pairs
    let mut configs = Vec::new();
    let mut i = 1;
    while i < args.len() {
        assert_eq!(args[i], "-c");
        configs.push(args[i + 1].clone());
        i += 2;
    }

    assert!(
        configs.contains(&r#"mcp_servers.ollie_browser_v1.command="C:\\Program Files\\Ollie\\ollie.exe""#.to_string()),
        "{configs:?}"
    );
    assert!(
        configs.contains(&r#"mcp_servers.ollie_browser_v1.args=["mcp-stdio","--label","say \"hi\""]"#.to_string()),
        "{configs:?}"
    );
    // Portable, non-colliding stdio env keys MUST use env_vars + child process env (off argv!)
    assert!(
        configs.contains(&r#"mcp_servers.ollie_browser_v1.env_vars=["OLLIE_HOME","SECRET_TOKEN"]"#.to_string()),
        "{configs:?}"
    );
    assert_eq!(
        spawn_cfg.extra_env.get("OLLIE_HOME").map(String::as_str),
        Some(r#"C:\Users\Dev\.ollie"#)
    );
    assert_eq!(
        spawn_cfg.extra_env.get("SECRET_TOKEN").map(String::as_str),
        Some("super-secret-value-123")
    );
    assert!(
        !args.iter().any(|a| a.contains("super-secret-value-123")),
        "stdio secret value must NOT appear in argv: {args:?}"
    );
    // Non-identifier env key falls back cleanly to inline env override
    assert!(
        configs.contains(&r#"mcp_servers.ollie_browser_v1.env."bad.key"="val\n2""#.to_string()),
        "{configs:?}"
    );
    // HTTP server MUST use env_http_headers referencing an injected env var (off argv!)
    assert!(
        configs.contains(&r#"mcp_servers.remote_http.url="https://mcp.example.com/rpc""#.to_string()),
        "{configs:?}"
    );
    let hdr_cfg = configs
        .iter()
        .find(|c| c.starts_with("mcp_servers.remote_http.env_http_headers.Authorization="))
        .expect("env_http_headers entry present");
    let env_var_name = hdr_cfg
        .split_once('=')
        .unwrap()
        .1
        .trim_matches('"');
    assert_eq!(
        spawn_cfg.extra_env.get(env_var_name).map(String::as_str),
        Some("Bearer http-secret-xyz")
    );
    assert!(
        !args.iter().any(|a| a.contains("http-secret-xyz")),
        "HTTP secret value must NOT appear in argv: {args:?}"
    );
    // Second colliding ID gets disambiguated and omits empty args
    assert!(
        configs.contains(&r#"mcp_servers.ollie_browser_v1_2.command="/usr/bin/dup""#.to_string()),
        "{configs:?}"
    );
    assert!(
        !configs
            .iter()
            .any(|c| c.starts_with("mcp_servers.ollie_browser_v1_2.args=")),
        "empty args must not emit an args override: {configs:?}"
    );

    // Colliding env keys across two distinct stdio servers fall back to inline env so neither breaks
    let colliding = vec![
        sample_server("srv_a", "/bin/a", &[], &[("SHARED_KEY", "val-a")]),
        sample_server("srv_b", "/bin/b", &[], &[("SHARED_KEY", "val-b")]),
    ];
    let col_cfg = build_codex_spawn_config(&codex.command, &BTreeMap::new(), &colliding);
    assert!(col_cfg
        .args
        .contains(&r#"mcp_servers.srv_a.env.SHARED_KEY="val-a""#.to_string()));
    assert!(col_cfg
        .args
        .contains(&r#"mcp_servers.srv_b.env.SHARED_KEY="val-b""#.to_string()));
    assert!(!col_cfg.extra_env.contains_key("SHARED_KEY"));
}

#[test]
fn claude_spawn_args_mcp_config_signature_and_peer_review_exclusion() {
    let claude = builtin_manifest("claude").unwrap();
    let mut req = AgentTurnRequest::new("th-1", "t1", "claude", "/tmp", "Inspect page");

    // Without MCP servers -> no --mcp-config
    let args_empty = build_claude_spawn_args(&claude.command, None, &req, true, None);
    assert!(!args_empty.contains(&"--mcp-config".to_string()));
    let sig_empty = build_claude_process_signature(&req, "envhash1");

    // With MCP servers -> --mcp-config points to a 0600 temp file (NOT inline JSON with secrets)
    req.mcp_servers = vec![sample_server(
        "ollie_browser",
        "/opt/ollie/ollie",
        &["mcp-stdio", "--execution-mode", "supervised"],
        &[("OLLIE_HOME", "/tmp/home"), ("API_SECRET", "claude-secret-999")],
    )];
    let cfg_file = write_claude_mcp_config_file(req.effective_mcp_servers())
        .unwrap()
        .expect("config file written");
    let args_with_mcp =
        build_claude_spawn_args(&claude.command, None, &req, true, Some(cfg_file.path()));
    let idx = args_with_mcp
        .iter()
        .position(|a| a == "--mcp-config")
        .expect("--mcp-config flag present");
    let arg_path = Path::new(&args_with_mcp[idx + 1]);
    assert_eq!(arg_path, cfg_file.path());
    assert!(
        !args_with_mcp
            .iter()
            .any(|a| a.contains("claude-secret-999")),
        "MCP secrets must NOT appear in Claude argv: {args_with_mcp:?}"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(arg_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "Claude MCP config file must be 0600");
    }
    let parsed: Value = serde_json::from_str(&std::fs::read_to_string(arg_path).unwrap()).unwrap();
    assert_eq!(
        parsed,
        json!({
            "mcpServers": {
                "ollie_browser": {
                    "command": "/opt/ollie/ollie",
                    "args": ["mcp-stdio", "--execution-mode", "supervised"],
                    "env": {
                        "OLLIE_HOME": "/tmp/home",
                        "API_SECRET": "claude-secret-999"
                    }
                }
            }
        })
    );
    let saved_path = arg_path.to_path_buf();
    drop(cfg_file);
    assert!(!saved_path.exists(), "temp MCP config file must be deleted on drop");
    let sig_with_mcp = build_claude_process_signature(&req, "envhash1");
    assert_ne!(sig_empty, sig_with_mcp);

    // Changing MCP config changes signature
    let mut req_modified = req.clone();
    req_modified.mcp_servers[0].args.push("--headless".to_string());
    let sig_modified = build_claude_process_signature(&req_modified, "envhash1");
    assert_ne!(sig_with_mcp, sig_modified);

    // Peer review MUST drop all MCP servers from args and signature
    let mut review_req = req.clone();
    review_req.context_blocks.push(ContextBlock {
        id: "rev-1".to_string(),
        kind: "peer_review".to_string(),
        content: "Review diff".to_string(),
    });
    assert!(review_req.effective_mcp_servers().is_empty());
    let review_cfg = write_claude_mcp_config_file(review_req.effective_mcp_servers()).unwrap();
    assert!(review_cfg.is_none());
    let args_review = build_claude_spawn_args(&claude.command, None, &review_req, true, None);
    assert!(!args_review.contains(&"--mcp-config".to_string()));
    assert_eq!(
        build_claude_process_signature(&review_req, "envhash1"),
        sig_empty
    );

    // Blank commands are ignored cleanly
    assert_eq!(
        build_claude_mcp_config_json(&[sample_server("empty", "   ", &[], &[])]),
        None
    );
}

#[test]
fn acp_mcp_servers_json_resolves_absolute_paths_and_formats_env_array() {
    let bare_cmd = if cfg!(windows) { "cmd" } else { "sh" };
    let env: BTreeMap<String, String> = std::env::vars().collect();

    let servers = vec![
        sample_server(
            "shell_mcp",
            bare_cmd,
            &["-c", "echo ok"],
            &[("ALPHA", "1"), ("BETA", "two")],
        ),
        sample_server(
            "missing_mcp",
            "ollie-definitely-nonexistent-mcp-bin-99999",
            &["--serve"],
            &[],
        ),
        sample_server(
            "abs_mcp",
            if cfg!(windows) {
                r#"C:\opt\ollie\ollie.exe"#
            } else {
                "/opt/ollie/ollie"
            },
            &["mcp-stdio"],
            &[],
        ),
    ];

    let rendered = build_acp_mcp_servers_json(&servers, &env);
    assert_eq!(rendered.len(), 3);

    // 1. Bare command resolved to absolute path
    let resolved_cmd = rendered[0]["command"].as_str().unwrap();
    assert!(
        Path::new(resolved_cmd).is_absolute(),
        "expected absolute path for '{bare_cmd}', got '{resolved_cmd}'"
    );
    assert_eq!(rendered[0]["name"], "shell_mcp");
    assert_eq!(rendered[0]["args"], json!(["-c", "echo ok"]));
    assert_eq!(
        rendered[0]["env"],
        json!([
            { "name": "ALPHA", "value": "1" },
            { "name": "BETA", "value": "two" }
        ])
    );

    // 2. Unresolved command falls back gracefully
    assert_eq!(rendered[1]["name"], "missing_mcp");
    assert_eq!(
        rendered[1]["command"],
        "ollie-definitely-nonexistent-mcp-bin-99999"
    );
    assert_eq!(rendered[1]["env"], json!([]));

    // 3. Already-absolute command preserved
    assert_eq!(rendered[2]["name"], "abs_mcp");
    assert!(Path::new(rendered[2]["command"].as_str().unwrap()).is_absolute());
}

#[tokio::test]
async fn integration_codex_injects_cli_mcp_args_rekeys_pool_and_excludes_peer_review() {
    let Some(py) = find_python() else {
        return;
    };
    let tmp = tempfile::tempdir().unwrap();
    let script = tmp.path().join("mock_codex_mcp.py");
    std::fs::write(
        &script,
        r#"
import json, os, sys

with open("spawn_log.jsonl", "a", encoding="utf-8") as f:
    f.write(json.dumps({
        "pid": os.getpid(),
        "argv": sys.argv[1:],
        "env_ollie_home": os.environ.get("OLLIE_HOME"),
    }) + "\n")

def send(**data):
    print(json.dumps(dict(jsonrpc="2.0", **data)), flush=True)

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    method, mid, params = msg.get("method"), msg.get("id"), msg.get("params", {})
    if method == "initialize":
        send(id=mid, result={"serverInfo": {"name": "mock-codex"}})
    elif method == "model/list":
        send(id=mid, result={"data": [{"id": "gpt-test", "isDefault": True}]})
    elif method == "thread/start":
        # Codex MUST NOT receive mcp_servers inside thread/start params
        assert "mcp_servers" not in params and "mcpServers" not in params and "config" not in params, params
        send(id=mid, result={"thread": {"id": "thr-1"}, "model": "gpt-test"})
    elif method == "turn/start":
        send(id=mid, result={"turn": {"id": "turn-1"}})
        send(method="turn/completed", params={"threadId": "thr-1", "turn": {"id": "turn-1", "status": "completed"}})
"#,
    )
    .unwrap();

    let runtime = AgentRuntime::new();
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-codex-mcp".to_string(),
        display_name: "Mock Codex MCP".to_string(),
        command: vec![py, script.display().to_string()],
        protocol: AgentProtocolKind::CodexAppServer,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });

    // Turn 1: with MCP server A
    let mut req1 = AgentTurnRequest::new("th-1", "t1", "mock-codex-mcp", tmp.path(), "Turn 1");
    req1.mcp_servers = vec![sample_server(
        "ollie_browser",
        "/opt/ollie/ollie",
        &["mcp-stdio"],
        &[("OLLIE_HOME", "/tmp/ollie")],
    )];
    let out1 = tokio::time::timeout(
        Duration::from_secs(8),
        runtime.run_turn(
            req1.clone(),
            mpsc::channel(64).0,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(out1.status, TurnOutcomeStatus::Completed);

    // Turn 2: identical MCP config -> MUST reuse the warm process (no new spawn)
    let out2 = tokio::time::timeout(
        Duration::from_secs(8),
        runtime.run_turn(
            req1.clone(),
            mpsc::channel(64).0,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(out2.status, TurnOutcomeStatus::Completed);

    // Turn 3: changed MCP config -> MUST spawn a fresh process with updated -c flags
    let mut req3 = req1.clone();
    req3.mcp_servers.push(sample_server("extra", "/bin/extra", &[], &[]));
    let out3 = tokio::time::timeout(
        Duration::from_secs(8),
        runtime.run_turn(
            req3.clone(),
            mpsc::channel(64).0,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(out3.status, TurnOutcomeStatus::Completed);

    // Turn 4: Peer Review with non-empty mcp_servers -> MUST strip all -c mcp_servers.* flags
    let mut review = req3;
    review.execution_mode = AgentExecutionMode::Plan;
    review.context_blocks.push(ContextBlock {
        id: "review".to_string(),
        kind: "peer_review".to_string(),
        content: "Review patch".to_string(),
    });
    let out4 = tokio::time::timeout(
        Duration::from_secs(8),
        runtime.run_turn(
            review,
            mpsc::channel(64).0,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(out4.status, TurnOutcomeStatus::Completed);

    runtime.shutdown().await;

    let spawns: Vec<Value> = std::fs::read_to_string(tmp.path().join("spawn_log.jsonl"))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(spawns.len(), 3, "expected 3 spawns (reuse on turn 2): {spawns:?}");

    let argv0: Vec<String> = serde_json::from_value(spawns[0]["argv"].clone()).unwrap();
    assert!(argv0.contains(&r#"mcp_servers.ollie_browser.command="/opt/ollie/ollie""#.to_string()));
    assert!(argv0.contains(&r#"mcp_servers.ollie_browser.args=["mcp-stdio"]"#.to_string()));
    assert!(argv0.contains(&r#"mcp_servers.ollie_browser.env_vars=["OLLIE_HOME"]"#.to_string()));
    assert!(
        !argv0.iter().any(|a| a.contains("/tmp/ollie")),
        "MCP env secret value must NOT appear in Codex argv: {argv0:?}"
    );
    assert_eq!(spawns[0]["env_ollie_home"].as_str(), Some("/tmp/ollie"));

    let argv1: Vec<String> = serde_json::from_value(spawns[1]["argv"].clone()).unwrap();
    assert!(argv1.contains(&r#"mcp_servers.extra.command="/bin/extra""#.to_string()));

    let argv2: Vec<String> = serde_json::from_value(spawns[2]["argv"].clone()).unwrap();
    assert!(
        !argv2.iter().any(|a| a.contains("mcp_servers")),
        "peer review must never pass mcp_servers to Codex: {argv2:?}"
    );
}

#[tokio::test]
async fn integration_acp_injects_mcp_on_new_resume_fork_rekeys_pool_and_excludes_peer_review() {
    let Some(py) = find_python() else {
        return;
    };
    let tmp = tempfile::tempdir().unwrap();
    let script = tmp.path().join("mock_acp_mcp.py");
    std::fs::write(
        &script,
        r#"
import json, os, sys

def send(**data):
    print(json.dumps(dict(jsonrpc="2.0", **data)), flush=True)

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    method, mid, params = msg.get("method"), msg.get("id"), msg.get("params", {})
    if method == "initialize":
        send(id=mid, result={
            "protocolVersion": 1,
            "agentCapabilities": {"sessionCapabilities": {"fork": {}, "resume": {}, "close": {}}}
        })
    elif method in ("session/new", "session/resume", "session/load", "session/fork"):
        with open("acp_mcp_log.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps({
                "pid": os.getpid(),
                "method": method,
                "mcpServers": params.get("mcpServers"),
            }) + "\n")
        sid = "forked-sess" if method == "session/fork" else params.get("sessionId", f"sess-{os.getpid()}")
        send(id=mid, result={"sessionId": sid})
    elif method == "session/set_mode":
        send(id=mid, result={})
    elif method == "session/close":
        send(id=mid, result={})
    elif method == "session/prompt":
        send(id=mid, result={"stopReason": "end_turn"})
"#,
    )
    .unwrap();

    let runtime = AgentRuntime::new();
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-acp-mcp".to_string(),
        display_name: "Mock ACP MCP".to_string(),
        command: vec![py, script.display().to_string()],
        protocol: AgentProtocolKind::Acp,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });

    let bare_cmd = if cfg!(windows) { "cmd" } else { "sh" };
    let srv_a = sample_server("ollie_browser", bare_cmd, &["-c", "true"], &[("K", "V")]);
    let srv_b = sample_server("ext_tool", "/opt/ext/mcp", &["--stdio"], &[]);

    // 1. session/new with srv_a
    let mut req = AgentTurnRequest::new("th-acp", "t1", "mock-acp-mcp", tmp.path(), "hello");
    req.mcp_servers = vec![srv_a.clone()];
    let out1 = tokio::time::timeout(
        Duration::from_secs(8),
        runtime.run_turn(
            req.clone(),
            mpsc::channel(64).0,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(out1.status, TurnOutcomeStatus::Completed);
    let sid1 = out1.native_session_id.clone().unwrap();

    // 2. Follow-up on same thread with same MCP config -> warm pool hit (NO new session/resume)
    let mut req2 = req.clone();
    req2.native_session_id = Some(sid1.clone());
    let out2 = tokio::time::timeout(
        Duration::from_secs(8),
        runtime.run_turn(
            req2.clone(),
            mpsc::channel(64).0,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(out2.status, TurnOutcomeStatus::Completed);

    // 3. Follow-up with changed MCP config -> fresh ACP process + session/resume with [srv_a, srv_b]
    let mut req3 = req2.clone();
    req3.mcp_servers = vec![srv_a.clone(), srv_b.clone()];
    let out3 = tokio::time::timeout(
        Duration::from_secs(8),
        runtime.run_turn(
            req3.clone(),
            mpsc::channel(64).0,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(out3.status, TurnOutcomeStatus::Completed);

    // 4. session/fork forwards effective_mcp_servers
    let forked = runtime.fork_session(&req3).await.unwrap();
    assert_eq!(forked.as_deref(), Some("forked-sess"));

    // 5. Peer review receives mcpServers: [] even when request.mcp_servers is non-empty
    let mut review = req3;
    review.native_session_id = None;
    review.execution_mode = AgentExecutionMode::Plan;
    review.context_blocks.push(ContextBlock {
        id: "rev".to_string(),
        kind: "peer_review".to_string(),
        content: "Check diff".to_string(),
    });
    let out_rev = tokio::time::timeout(
        Duration::from_secs(8),
        runtime.run_turn(
            review,
            mpsc::channel(64).0,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(out_rev.status, TurnOutcomeStatus::Completed);

    runtime.shutdown().await;

    let entries: Vec<Value> = std::fs::read_to_string(tmp.path().join("acp_mcp_log.jsonl"))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(entries.len(), 4, "expected new, resume, fork, review-new: {entries:?}");

    // Entry 0: session/new with srv_a (absolute path + env array)
    assert_eq!(entries[0]["method"], "session/new");
    let mcp0 = entries[0]["mcpServers"].as_array().unwrap();
    assert_eq!(mcp0.len(), 1);
    assert_eq!(mcp0[0]["name"], "ollie_browser");
    assert!(Path::new(mcp0[0]["command"].as_str().unwrap()).is_absolute());
    assert_eq!(mcp0[0]["env"], json!([{"name": "K", "value": "V"}]));

    // Entry 1: session/resume with [srv_a, srv_b] on a DIFFERENT pid
    assert_eq!(entries[1]["method"], "session/resume");
    assert_ne!(entries[1]["pid"], entries[0]["pid"]);
    assert_eq!(entries[1]["mcpServers"].as_array().unwrap().len(), 2);

    // Entry 2: session/fork with [srv_a, srv_b]
    assert_eq!(entries[2]["method"], "session/fork");
    assert_eq!(entries[2]["mcpServers"].as_array().unwrap().len(), 2);

    // Entry 3: peer review session/new with []
    assert_eq!(entries[3]["method"], "session/new");
    assert_eq!(entries[3]["mcpServers"], json!([]));
}

#[tokio::test]
async fn integration_claude_injects_mcp_config_and_refreshes_warm_process_on_change() {
    let Some(py) = find_python() else {
        return;
    };
    let tmp = tempfile::tempdir().unwrap();
    let script = tmp.path().join("mock_claude_mcp.py");
    std::fs::write(
        &script,
        r#"
import json, os, stat, sys

cfg_path = None
cfg_content = None
cfg_mode = None
for i, arg in enumerate(sys.argv[1:]):
    if arg == "--mcp-config" and i + 1 < len(sys.argv[1:]):
        cfg_path = sys.argv[1:][i + 1]
        with open(cfg_path, "r", encoding="utf-8") as cf:
            cfg_content = json.load(cf)
        cfg_mode = stat.S_IMODE(os.stat(cfg_path).st_mode)

with open("claude_spawns.jsonl", "a", encoding="utf-8") as f:
    f.write(json.dumps({
        "pid": os.getpid(),
        "argv": sys.argv[1:],
        "cfg_path": cfg_path,
        "cfg_content": cfg_content,
        "cfg_mode": cfg_mode,
    }) + "\n")

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    if msg.get("type") == "user":
        print(json.dumps({"type": "system", "subtype": "init", "session_id": "claude-sess-1"}), flush=True)
        print(json.dumps({"type": "result", "subtype": "success", "result": "ok", "session_id": "claude-sess-1"}), flush=True)
"#,
    )
    .unwrap();

    let runtime = AgentRuntime::new();
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-claude-mcp".to_string(),
        display_name: "Mock Claude MCP".to_string(),
        command: vec![
            py,
            script.display().to_string(),
            "-p".to_string(),
            "--output-format".to_string(),
            "stream-json".to_string(),
            "--verbose".to_string(),
        ],
        protocol: AgentProtocolKind::ClaudeStreamJson,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });

    // Turn 1: with MCP server A
    let mut req1 = AgentTurnRequest::new("th-cl", "t1", "mock-claude-mcp", tmp.path(), "Turn 1");
    req1.mcp_servers = vec![sample_server(
        "ollie_browser",
        "/opt/ollie/ollie",
        &["mcp-stdio"],
        &[("OLLIE_HOME", "/tmp/ollie"), ("API_KEY", "secret-claude-token-42")],
    )];
    let out1 = tokio::time::timeout(
        Duration::from_secs(8),
        runtime.run_turn(
            req1.clone(),
            mpsc::channel(64).0,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(out1.status, TurnOutcomeStatus::Completed);

    // Turn 2: same MCP config and native session -> reuses warm Claude process
    let mut req2 = req1.clone();
    req2.turn_id = "t2".to_string();
    req2.native_session_id = out1.native_session_id.clone();
    let out2 = tokio::time::timeout(
        Duration::from_secs(8),
        runtime.run_turn(
            req2,
            mpsc::channel(64).0,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(out2.status, TurnOutcomeStatus::Completed);

    // Turn 3: changed MCP config -> spawns fresh Claude process with updated --mcp-config
    let mut req3 = req1;
    req3.turn_id = "t3".to_string();
    req3.native_session_id = out2.native_session_id.clone();
    req3.mcp_servers
        .push(sample_server("ext_db", "/usr/bin/mcp-db", &[], &[]));
    let out3 = tokio::time::timeout(
        Duration::from_secs(8),
        runtime.run_turn(
            req3,
            mpsc::channel(64).0,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(out3.status, TurnOutcomeStatus::Completed);

    runtime.shutdown().await;

    let spawns: Vec<Value> = std::fs::read_to_string(tmp.path().join("claude_spawns.jsonl"))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(spawns.len(), 2, "expected 2 spawns (reuse on turn 2, refresh on turn 3): {spawns:?}");

    let assert_spawn_mcp = |spawn: &Value| -> Value {
        let argv: Vec<String> = serde_json::from_value(spawn["argv"].clone()).unwrap();
        let idx = argv
            .iter()
            .position(|a| a == "--mcp-config")
            .expect("--mcp-config present");
        let cfg_path = &argv[idx + 1];
        assert!(
            !cfg_path.trim_start().starts_with('{'),
            "--mcp-config must pass a file path, not inline JSON: {cfg_path}"
        );
        assert!(
            !argv.iter().any(|a| a.contains("secret-claude-token-42")),
            "secrets must NOT appear in Claude argv: {argv:?}"
        );
        #[cfg(unix)]
        assert_eq!(
            spawn["cfg_mode"].as_u64(),
            Some(0o600),
            "temp --mcp-config file must have 0600 permissions"
        );
        assert!(
            !Path::new(cfg_path).exists(),
            "temp --mcp-config file must be cleaned up on shutdown: {cfg_path}"
        );
        spawn["cfg_content"].clone()
    };

    let cfg0 = assert_spawn_mcp(&spawns[0]);
    assert!(cfg0["mcpServers"]["ollie_browser"].is_object());
    assert_eq!(
        cfg0["mcpServers"]["ollie_browser"]["env"]["API_KEY"],
        "secret-claude-token-42"
    );
    assert!(cfg0["mcpServers"].get("ext_db").is_none());

    let cfg1 = assert_spawn_mcp(&spawns[1]);
    assert!(cfg1["mcpServers"]["ollie_browser"].is_object());
    assert!(cfg1["mcpServers"]["ext_db"].is_object());
}
