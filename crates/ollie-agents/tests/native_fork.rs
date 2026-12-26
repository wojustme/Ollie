//! Native fork and read-only reviewer contract tests with offline stdio agents.
use ollie_agents::{
    AgentError, AgentRuntime, AgentTurnRequest, CancelQuestionGate, ContextBlock,
    FailClosedPermissionGate, TurnOutcomeStatus,
};
use ollie_core::{AgentExecutionMode, AgentProtocolKind, CustomAgentConfig};
use std::{path::Path, sync::Arc, time::Duration};
use tokio::sync::mpsc;

const STUB: &str = r#"
import sys, json, os
scenario = sys.argv[1]
def send(**data):
    print(json.dumps(dict(jsonrpc="2.0", **data)), flush=True)
for line in sys.stdin.buffer:
    msg = json.loads(line)
    method, mid, p = msg.get("method"), msg.get("id"), msg.get("params", {})
    with open("calls.txt", "a") as log:
        print(method, file=log)
    if method == "initialize":
        with open("workers.txt", "a") as log:
            print(os.getpid(), file=log)
        caps = {"fork": {}, "resume": {}, "close": {}}
        if scenario == "no-fork":
            caps["fork"] = False
        elif scenario == "no-restore":
            caps.pop("resume")
        elif scenario == "legacy":
            caps = {"fork": True, "load": True}
        elif scenario == "load-fallback":
            caps["load"] = {}
        key = "session_capabilities" if scenario == "legacy" else "sessionCapabilities"
        send(id=mid, result={"protocolVersion":1, "agentCapabilities":{key:caps}})
    elif method == "model/list":
        send(id=mid, result={"data":[]})
    elif method in ("thread/fork", "session/fork"):
        assert os.path.samefile(p["cwd"], os.getcwd())
        assert os.environ["TEST_ACCOUNT"] == "profile-1"
        assert "prompt" not in p and "input" not in p
        if method == "thread/fork":
            assert p["threadId"] == "parent" and p["excludeTurns"]
            assert p["sandbox"] == "read-only" and p["approvalPolicy"] == "on-request"
            assert p["approvalsReviewer"] == "user"
        else:
            assert p["sessionId"] == "parent" and p["mcpServers"] == []
        if scenario == "unsupported":
            send(id=mid, error={"code":-32601,"message":"Method not found"})
        elif scenario == "missing":
            send(id=mid, error={"code":-32600,"message":"no rollout found"})
        elif scenario == "auth":
            send(id=mid, error={"code":-32000,"message":"Authentication required"})
        else:
            target = "parent" if scenario == "alias" else "child"
            if method == "thread/fork":
                source = "different" if scenario == "wrong-parent" else "parent"
                cwd = os.path.dirname(os.getcwd()) if scenario == "wrong-dir" else os.getcwd()
                send(id=mid, result={"thread":{"id":target, "forkedFromId":source},"cwd":cwd})
            else:
                send(id=mid, result={"sessionId":target})
    elif method == "session/new":
        assert scenario == "review"
        send(id=mid, result={"sessionId":"child"})
    elif method == "session/set_mode":
        assert p["sessionId"] == "child" and p["modeId"] == "plan"
        send(id=mid, result={})
    elif method == "session/close":
        assert p["sessionId"] == "child"
        send(id=mid, result={})
    elif method in ("session/resume", "session/load"):
        assert p["sessionId"] == "child"
        if scenario == "load-fallback" and method == "session/resume":
            send(id=mid, error={"code":-32601,"message":"method not found"})
        else:
            send(id=mid, result={})
    elif method == "session/prompt":
        assert p["sessionId"] == "child"
        send(id=mid, result={"stopReason":"end_turn"})
    elif method == "thread/resume":
        assert p["threadId"] == "child"
        assert os.path.samefile(p["cwd"], os.getcwd())
        parent = os.path.dirname(os.getcwd())
        result = {"thread":{"id":"child"}}
        if scenario == "ok":
            result.update(cwd=os.getcwd(), thread={"id":"child","cwd":parent})
        elif scenario == "wrong-resume-dir":
            result.update(cwd=parent, thread={"id":"child","cwd":os.getcwd()})
        elif scenario == "wrong-recorded-dir":
            result["thread"]["cwd"] = parent
        send(id=mid, result=result)
    elif method == "thread/start":
        assert scenario == "review" and p["ephemeral"]
        assert p["approvalPolicy"] == "never" and p["sandbox"] == "read-only"
        send(id=mid, result={"thread":{"id":"child"},"model":"example"})
    elif method == "turn/start":
        assert p["threadId"] == "child"
        assert os.path.samefile(p["cwd"], os.getcwd())
        if scenario == "review" and "review payload" in p["input"][0]["text"]:
            assert p["approvalPolicy"] == "never" and p["sandboxPolicy"]["type"] == "readOnly"
            assert p.get("collaborationMode",{}).get("mode") != "plan"
            text = p["input"][0]["text"]
            assert "review payload" in text and "ollie-plan-mode-policy" not in text
        send(id=mid, result={"turn":{"id":"turn-a"}})
        send(method="turn/completed",params={"threadId":"child","turn":{"id":"turn-a","status":"completed"}})
    elif method != "initialized":
        raise AssertionError(method)
"#;

fn fixture(
    dir: &Path,
    protocol: AgentProtocolKind,
    scenario: &str,
) -> Option<(AgentRuntime, AgentTurnRequest)> {
    let py = ["python3", "python"]
        .into_iter()
        .find(|x| which::which(x).is_ok())?;
    let script = dir.join("server.py");
    std::fs::write(&script, STUB).unwrap();
    let runtime = AgentRuntime::new();
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "stub".into(),
        display_name: "stub".into(),
        command: vec![py.into(), script.display().to_string(), scenario.into()],
        protocol,
        env_allowlist: vec![],
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".into(),
    });
    let mut request = AgentTurnRequest::new("fork", "local-turn", "stub", dir, "follow up");
    request
        .extra_env
        .insert("TEST_ACCOUNT".into(), "profile-1".into());
    request.native_session_id = Some("parent".into());
    Some((runtime, request))
}

async fn run_turn(runtime: &AgentRuntime, request: AgentTurnRequest) -> Result<(), AgentError> {
    let outcome = tokio::time::timeout(
        Duration::from_secs(7),
        runtime.run_turn(
            request,
            mpsc::channel(128).0,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        ),
    )
    .await
    .expect("turn stalled")?;
    assert_eq!(outcome.status, TurnOutcomeStatus::Completed);
    assert_eq!(outcome.native_session_id.as_deref(), Some("child"));
    Ok(())
}

#[tokio::test]
async fn fork_is_resumable_after_reaping_and_never_prompts_parent() {
    for (protocol, scenario, restore) in [
        (AgentProtocolKind::CodexAppServer, "ok", "thread/resume"),
        (AgentProtocolKind::Acp, "ok", "session/resume"),
        (AgentProtocolKind::Acp, "legacy", "session/load"),
        (AgentProtocolKind::Acp, "load-fallback", "session/load"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let Some((runtime, mut request)) = fixture(dir.path(), protocol, scenario) else {
            return;
        };
        let id = runtime.fork_session(&request).await.unwrap().unwrap();
        assert_eq!(id, "child");
        let log = dir.path().join("calls.txt");
        let calls = std::fs::read_to_string(&log).unwrap();
        assert!(!calls.contains("turn/start") && !calls.contains("session/prompt"));
        if protocol == AgentProtocolKind::Acp {
            assert_eq!(calls.contains("session/close"), scenario != "legacy");
        }
        runtime.trim_idle(Duration::ZERO, 0).await;
        request.native_session_id = Some(id);
        run_turn(&runtime, request).await.unwrap();
        runtime.shutdown().await;
        let calls = std::fs::read_to_string(&log).unwrap();
        assert!(calls.contains(restore), "{calls}");
        assert!(!calls.contains("thread/start") && !calls.contains("session/new"));
    }
}

#[tokio::test]
async fn codex_rejects_a_fork_resumed_in_another_workspace_before_submission() {
    for scenario in ["wrong-resume-dir", "wrong-recorded-dir"] {
        let dir = tempfile::tempdir().unwrap();
        let Some((runtime, mut request)) =
            fixture(dir.path(), AgentProtocolKind::CodexAppServer, scenario)
        else {
            return;
        };
        request.native_session_id = runtime.fork_session(&request).await.unwrap();
        runtime.trim_idle(Duration::ZERO, 0).await;
        let result = run_turn(&runtime, request).await;
        runtime.shutdown().await;
        assert!(matches!(result, Err(AgentError::Protocol(msg)) if msg.contains("workspace")));
        let calls = std::fs::read_to_string(dir.path().join("calls.txt")).unwrap();
        assert!(calls.contains("thread/resume"), "{calls}");
        assert!(!calls.contains("turn/start"), "{calls}");
    }
}

#[tokio::test]
async fn incompatible_or_missing_sessions_are_replayable_but_invalid_identities_and_auth_fail() {
    for (protocol, scenario, can_replay) in [
        (AgentProtocolKind::Acp, "no-fork", true),
        (AgentProtocolKind::Acp, "no-restore", true),
        (AgentProtocolKind::CodexAppServer, "missing", true),
        (AgentProtocolKind::CodexAppServer, "unsupported", true),
        (AgentProtocolKind::CodexAppServer, "wrong-parent", false),
        (AgentProtocolKind::CodexAppServer, "wrong-dir", false),
        (AgentProtocolKind::CodexAppServer, "alias", false),
        (AgentProtocolKind::Acp, "alias", false),
        (AgentProtocolKind::Acp, "auth", false),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let Some((runtime, mut request)) = fixture(dir.path(), protocol, scenario) else {
            return;
        };
        let log = dir.path().join("calls.txt");
        request.native_session_id = None;
        assert!(runtime.fork_session(&request).await.unwrap().is_none());
        assert!(!log.exists());
        request.native_session_id = Some("parent".into());
        let fork = runtime.fork_session(&request).await;
        runtime.shutdown().await;
        if can_replay {
            assert!(matches!(fork, Ok(None)), "{scenario} {fork:?}");
        } else {
            assert!(
                matches!(fork, Err(AgentError::Protocol(_))),
                "{scenario} {fork:?}"
            );
        }
        let calls = std::fs::read_to_string(log).unwrap();
        if scenario.starts_with("no-") {
            assert_eq!(calls.trim(), "initialize");
        }
        assert!(!calls.contains("session/close"));
    }
}

#[tokio::test]
async fn review_uses_fresh_read_only_process_and_preserves_warm_writer() {
    for protocol in [AgentProtocolKind::CodexAppServer, AgentProtocolKind::Acp] {
        let dir = tempfile::tempdir().unwrap();
        let Some((runtime, mut request)) = fixture(dir.path(), protocol, "review") else {
            return;
        };
        request.native_session_id = Some("child".into());
        let writer = request.clone();
        run_turn(&runtime, writer.clone()).await.unwrap();
        request.context_blocks.push(ContextBlock {
            id: "review".into(),
            kind: "peer_review".into(),
            content: "review payload".into(),
        });
        request.execution_mode = AgentExecutionMode::Plan;
        assert!(matches!(
            run_turn(&runtime, request.clone()).await,
            Err(AgentError::Protocol(_))
        ));
        request.native_session_id = None;
        run_turn(&runtime, request).await.unwrap();
        let pids = std::fs::read_to_string(dir.path().join("workers.txt")).unwrap();
        let workers = pids.lines().collect::<Vec<_>>();
        assert_eq!(workers.len(), 2);
        assert_ne!(workers[0], workers[1]);
        #[cfg(unix)]
        assert!(!std::process::Command::new("kill")
            .args(["-0", workers[1]])
            .output()
            .unwrap()
            .status
            .success());
        run_turn(&runtime, writer).await.unwrap();
        runtime.shutdown().await;
        let calls = std::fs::read_to_string(dir.path().join("calls.txt")).unwrap();
        assert_eq!(calls.lines().filter(|m| *m == "initialize").count(), 2);
        if protocol == AgentProtocolKind::Acp {
            assert_eq!(calls.matches("session/resume").count(), 1);
            assert!(calls
                .lines()
                .collect::<Vec<_>>()
                .windows(4)
                .any(|calls| calls
                    == [
                        "session/new",
                        "session/set_mode",
                        "session/prompt",
                        "session/close"
                    ]));
        } else {
            assert_eq!(calls.matches("thread/resume").count(), 2);
            assert_eq!(calls.matches("thread/start").count(), 1);
        }
    }
}
