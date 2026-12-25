//! Contract checks against CLI stubs. No model, credentials or network access required.
use ollie_agents::{
    protocol::{
        acp::format_acp_permission_response,
        normalizer::{parse_protocol_line, ParsedProtocolEvent},
    },
    AgentError, AgentRuntime, AgentRuntimeEvent, AgentTurnOutcome, AgentTurnRequest,
    CancelQuestionGate, FailClosedPermissionGate, TurnOutcomeStatus,
};
use ollie_core::{AgentExecutionMode, AgentProtocolKind, ApprovalDecision, CustomAgentConfig};
use std::{path::Path, sync::Arc, time::Duration};
use tokio::sync::mpsc;

#[test]
fn acp_never_upgrades_single_permission_or_treats_rejection_as_an_allow() {
    for kind in [
        "allow_always",
        "reject_always",
        "disallow",
        "not_allow_once",
    ] {
        let frame = serde_json::json!({
            "method":"session/request_permission","id":51,
            "params":{"options":[{"optionId":"id","kind":kind}]}
        });
        let events = parse_protocol_line(&frame.to_string());
        let ParsedProtocolEvent::PermissionRequest { options, .. } = &events[0] else {
            panic!("missing permission request");
        };
        let cancelled = serde_json::json!({"outcome":{"outcome":"cancelled"}});
        assert_eq!(
            format_acp_permission_response(options, ApprovalDecision::Allow),
            cancelled
        );
        if kind != "allow_always" {
            assert_eq!(
                format_acp_permission_response(options, ApprovalDecision::AllowAlways),
                cancelled
            );
        }
    }
}

fn fixture(path: &Path, protocol: AgentProtocolKind, stub: &str) -> Option<Arc<AgentRuntime>> {
    let py = ["python3", "python"]
        .into_iter()
        .find(|x| which::which(x).is_ok())?;
    let script = path.join("server.py");
    std::fs::write(&script, format!(r#"
import sys, json, os, time
sys.stdin.reconfigure(encoding="utf-8")
def send(**data):
    print(json.dumps(dict(jsonrpc="2.0", **data)), flush=True)
def recv():
    line = sys.stdin.readline()
    if not line:
        return None
    # Only the stub sees this opt-in sink, never a user's real CLI session.
    if root := os.getenv("OLLIE_TEST_WIRE_DIR"):
        with open(os.path.join(root, str(os.getpid()) + ".jsonl"), "a", encoding="utf8") as f:
            f.write(line)
    return json.loads(line)
while (msg := recv()) is not None:
    method, mid, params = msg.get("method"), msg.get("id"), msg.get("params", {{}})
    with open("calls.txt", "a") as log:
        print(method, file=log)
    if method == "initialize":
        send(id=mid, result={{"protocolVersion":1, "agentCapabilities":{{"sessionCapabilities":{{"resume":{{}}}}}}}})
{stub}
    elif method == "model/list":
        send(id=mid, result={{"data":[]}})
    elif method == "config/read":
        send(id=mid, error={{"code":-32601, "message":"unsupported"}})
"#)).unwrap();
    let runtime = Arc::new(AgentRuntime::new());
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "stub".into(),
        display_name: "Stub".into(),
        command: vec![py.into(), script.to_string_lossy().into_owned()],
        protocol,
        env_allowlist: if protocol == AgentProtocolKind::CodexAppServer {
            vec!["OLLIE_TEST_WIRE_DIR".into()]
        } else {
            vec![]
        },
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".into(),
    });
    Some(runtime)
}

fn req(dir: &Path) -> AgentTurnRequest {
    let mut r = AgentTurnRequest::new("thread", "local-turn", "stub", dir, "test");
    r.idle_timeout = Duration::from_secs(4);
    r
}

async fn run(
    runtime: &AgentRuntime,
    req: AgentTurnRequest,
) -> Result<AgentTurnOutcome, AgentError> {
    tokio::time::timeout(
        Duration::from_secs(8),
        runtime.run_turn(
            req,
            mpsc::channel(128).0,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        ),
    )
    .await
    .expect("protocol runner stalled")
}

async fn exercise_controls(runtime: Arc<AgentRuntime>, request: AgentTurnRequest) {
    let (tx, mut rx) = mpsc::channel(128);
    let worker = runtime.clone();
    let task = tokio::spawn(async move {
        worker
            .run_turn(
                request,
                tx,
                Arc::new(FailClosedPermissionGate),
                Arc::new(CancelQuestionGate),
            )
            .await
    });
    tokio::time::timeout(Duration::from_secs(8), async {
        while let Some(ev) = rx.recv().await {
            if matches!(ev, AgentRuntimeEvent::TextDelta { .. }) {
                runtime.trim_idle(Duration::ZERO, 0).await;
                runtime
                    .steer_confirmed("thread", "correction".into())
                    .await
                    .unwrap();
                assert!(runtime.cancel_turn("thread"));
                break;
            }
        }
        let result = task.await.unwrap().unwrap();
        assert_eq!(result.status, TurnOutcomeStatus::Cancelled, "{result:?}");
        // An acknowledgement is not a terminal event. Drain late chunks before a snapshot.
        assert_eq!(result.answer_text, "before-after");
    })
    .await
    .expect("control request timed out");
    runtime.shutdown().await;
}

#[tokio::test]
async fn codex_uses_remote_id_for_plan_steer_and_cancel_and_ignores_stale_notifications() {
    let dir = tempfile::tempdir().unwrap();
    let Some(runtime) = fixture(
        dir.path(),
        AgentProtocolKind::CodexAppServer,
        r#"
    elif method == "thread/start":
        assert params["sandbox"] == "read-only"
        send(id=mid, result={"thread":{"id":"remote-thread"},"model":"my-model"})
    elif method == "turn/start":
        assert params["sandboxPolicy"] == {"type":"readOnly"}
        assert params["collaborationMode"]["mode"] == "plan"
        assert params["collaborationMode"]["settings"]["model"] == "my-model"
        send(id=mid, result={"turn":{"id":"remote-turn"}})
        send(method="turn/completed", params={"threadId":"remote-thread","turn":{"id":"stale","status":"completed"}})
        send(method="item/agentMessage/delta", params={"threadId":"remote-thread","turnId":"remote-turn","delta":"before-"})
    elif method == "turn/steer":
        assert mid and params["expectedTurnId"] == "remote-turn" and params["threadId"] == "remote-thread"
        send(id=mid, result={"turnId":"remote-turn"})
    elif method == "turn/interrupt":
        assert mid and params == {"threadId":"remote-thread","turnId":"remote-turn"}
        send(id=mid,result={})
        time.sleep(.04)
        send(method="item/agentMessage/delta", params={"threadId":"remote-thread","turnId":"remote-turn","delta":"after"})
        send(method="turn/completed", params={"threadId":"remote-thread","turn":{"id":"remote-turn","status":"interrupted"}})
"#,
    ) else {
        return;
    };
    let mut request = req(dir.path());
    request.execution_mode = AgentExecutionMode::Plan;
    exercise_controls(runtime, request).await;
}

#[tokio::test]
async fn codex_resume_restores_configured_or_automatic_defaults_without_guessing() {
    let stub = r#"
    elif method == "model/list":
        send(id=mid, result={"data":[{"id":"first"},{"id":"catalog","isDefault":True,
            "defaultReasoningEffort":"low"},{"id":"configured"}]})
    elif method == "config/read":
        assert os.path.samefile(params["cwd"], os.getcwd())
        case = os.environ["CONFIG_CASE"]
        if case == "unsupported":
            send(id=mid, error={"code":-32601, "message":"unsupported"})
        else:
            config = {"manual":{"model":"configured","model_reasoning_effort":"medium"},
                      "auto":{"model":None,"model_reasoning_effort":None},"missing":{}}[case]
            send(id=mid, result={"config":config})
    elif method == "thread/resume":
        tid = params["threadId"]
        model, effort = "old", "xhigh"
        settings = {"model":model, "reasoning_effort":effort, "developer_instructions":None}
        send(id=mid, result={"thread":{"id":tid}, "model":model, "reasoningEffort":effort,
            "collaborationMode":{"mode":"default","settings":settings}})
    elif method in ("thread/settings/update", "turn/start"):
        assert params["threadId"] == tid
        # Collaboration settings take precedence. Only their explicit null clears effort.
        if params.get("collaborationMode"):
            settings = params["collaborationMode"]["settings"]
            model, effort = settings["model"], settings["reasoning_effort"]
        else:
            model, effort = params.get("model") or model, params.get("effort") or effort
        if method == "thread/settings/update":
            send(id=mid, result={})
        else:
            send(id=mid, result={"turn":{"id":"turn"}})
            send(method="item/agentMessage/delta", params={"threadId":tid,"turnId":"turn",
                "delta":model + "/" + ("auto" if effort is None else effort)})
            send(method="turn/completed",params={"threadId":tid,"turn":{"id":"turn","status":"completed"}})
"#;
    for (case, expected) in [
        ("manual", "configured/medium"),
        ("auto", "catalog/auto"),
        ("missing", "old/xhigh"),
        ("unsupported", "old/xhigh"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let Some(runtime) = fixture(dir.path(), AgentProtocolKind::CodexAppServer, stub) else {
            return;
        };
        let mut request = req(dir.path());
        request.native_session_id = Some("existing".into());
        request.extra_env.insert("CONFIG_CASE".into(), case.into());
        let result = run(&runtime, request).await.unwrap();
        runtime.shutdown().await;
        assert_eq!(result.status, TurnOutcomeStatus::Completed, "{case}");
        assert_eq!(result.answer_text, expected, "{case}");
    }
}

#[tokio::test]
async fn acp_waits_for_prompt_cancellation_and_acknowledges_steering() {
    let dir = tempfile::tempdir().unwrap();
    let Some(runtime) = fixture(
        dir.path(),
        AgentProtocolKind::Acp,
        r#"
    elif method == "session/new":
        send(id=mid,result={"sessionId":"server"})
    elif method == "session/prompt":
        assert mid and params["sessionId"] == "server"
        if params["prompt"][0]["text"] == "correction":
            send(id=mid,result={"stopReason":"end_turn"})
        else:
            turn = mid
            send(method="session/update", params={"sessionId":"server","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"before-"}}})
    elif method == "session/cancel":
        assert mid is None and params["sessionId"] == "server"
        time.sleep(.04)
        send(method="session/update", params={"sessionId":"server","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"after"}}})
        send(id=turn,result={"stopReason":"cancelled"})
"#,
    ) else {
        return;
    };
    exercise_controls(runtime, req(dir.path())).await;
}

#[tokio::test]
async fn codex_unknown_resume_is_recoverable_but_auth_and_start_errors_are_not_retried() {
    let dir = tempfile::tempdir().unwrap();
    let Some(runtime) = fixture(
        dir.path(),
        AgentProtocolKind::CodexAppServer,
        r#"
    elif method == "thread/resume":
        assert params["excludeTurns"]
        msg = "no rollout found for thread" if params["threadId"] == "lost" else "authentication required"
        send(id=mid,error={"code":-32600, "message":msg})
    elif method == "thread/start":
        send(id=mid,result={"thread":{"id":"abc"}})
    elif method == "turn/start":
        send(id=mid,error={"code":-32603, "message":"unknown internal error"})
"#,
    ) else {
        return;
    };
    let mut request = req(dir.path());
    request.native_session_id = Some("lost".into());
    assert!(matches!(
        run(&runtime, request.clone()).await,
        Err(AgentError::ResumeUnavailable(_))
    ));
    request.native_session_id = Some("private".into());
    assert!(matches!(
        run(&runtime, request.clone()).await,
        Err(AgentError::Protocol(_))
    ));
    request.native_session_id = None;
    request.inference_speed = Some("fast".into());
    assert_eq!(
        run(&runtime, request).await.unwrap().status,
        TurnOutcomeStatus::Failed
    );
    runtime.shutdown().await;
    let log = std::fs::read_to_string(dir.path().join("calls.txt")).unwrap();
    assert_eq!(log.matches("thread/start").count(), 1);
    assert_eq!(log.matches("turn/start").count(), 1);
}

#[tokio::test]
async fn acp_clearing_overrides_restores_session_and_model_choices_without_replaying() {
    let dir = tempfile::tempdir().unwrap();
    let Some(runtime) = fixture(
        dir.path(),
        AgentProtocolKind::Acp,
        r#"
    elif method in ("session/new", "session/resume"):
        sid = params.get("sessionId", "fresh")
        model, effort = ("base", "medium") if sid == "fresh" else ("restored", "low")
        key = "thought_level" if sid == "fresh" else "reasoning_effort"
        def options():
            return [{"id":"model", "currentValue":model, "options":["other","base","restored"]},
                    {"id":key, "currentValue":effort, "options":["high","low","medium"]}]
        send(id=mid,result={"sessionId":sid,"configOptions":options()})
    elif method == "session/set_config_option":
        if params["configId"] == "model":
            model = params["value"]
            key = "reasoning_effort" if model != "base" else "thought_level"
            effort = {"base":"medium","restored":"low","other":"low"}[model]
        else:
            assert params["configId"] == key
            effort = params["value"]
        send(id=mid,result={"configOptions":options()})
    elif method == "session/prompt":
        assert params["sessionId"] == sid
        with open("selections.txt","a") as log:
            print(sid,model,effort,file=log)
        send(id=mid,result={"stopReason":"end_turn"})
"#,
    ) else {
        return;
    };
    let mut request = req(dir.path());
    for native in [None, Some("existing")] {
        request.native_session_id = native.map(str::to_owned);
        for (model, effort) in [
            (None, Some("high")),
            (None, None),
            (Some("other"), Some("high")),
            (Some("other"), Some("default")),
            (None, None),
            (None, None),
        ] {
            request.model_id = model.map(str::to_owned);
            request.reasoning_effort = effort.map(str::to_owned);
            let outcome = run(&runtime, request.clone()).await.unwrap();
            assert_eq!(outcome.status, TurnOutcomeStatus::Completed);
            request.native_session_id = outcome.native_session_id;
        }
    }
    runtime.shutdown().await;
    let log = std::fs::read_to_string(dir.path().join("selections.txt")).unwrap();
    assert_eq!(
        log.lines().collect::<Vec<_>>(),
        [
            "fresh base high",
            "fresh base medium",
            "fresh other high",
            "fresh other low",
            "fresh base medium",
            "fresh base medium",
            "existing restored high",
            "existing restored low",
            "existing other high",
            "existing other low",
            "existing restored low",
            "existing restored low",
        ]
    );
    let calls = std::fs::read_to_string(dir.path().join("calls.txt")).unwrap();
    assert_eq!(calls.matches("session/new").count(), 1);
    assert_eq!(calls.matches("session/resume").count(), 1);
    assert_eq!(calls.matches("session/set_config_option").count(), 12);
}

#[tokio::test]
async fn acp_legacy_reset_uses_current_model_and_never_guesses_missing_defaults() {
    let dir = tempfile::tempdir().unwrap();
    let Some(runtime) = fixture(
        dir.path(),
        AgentProtocolKind::Acp,
        r#"
    elif method == "session/resume":
        sid = params["sessionId"]
        models = {"availableModels":[{"modelId":"first"},{"modelId":"base"},{"modelId":"other"}]}
        if sid == "known":
            models["currentModelId"] = "base"
        send(id=mid, result={"models":models, "configOptions":[
            {"id":"thought_level","currentValue":"medium","options":["low","medium","high"]}]})
    elif method == "session/set_model":
        with open("changes.txt","a") as log:
            print(sid,params["modelId"],file=log)
        send(id=mid, result={})
    elif method == "session/set_config_option":
        assert params["configId"] == "thought_level" and params["value"] == "high"
        send(id=mid, result={})
    elif method == "session/prompt":
        send(id=mid,result={"stopReason":"end_turn"})
"#,
    ) else {
        return;
    };
    for native in ["known", "unknown"] {
        let mut request = req(dir.path());
        request.native_session_id = Some(native.into());
        request.model_id = Some("other".into());
        request.reasoning_effort = Some("high".into());
        run(&runtime, request.clone()).await.unwrap();
        request.reasoning_effort = None;
        run(&runtime, request.clone()).await.unwrap();
        request.model_id = None;
        run(&runtime, request).await.unwrap();
    }
    runtime.shutdown().await;
    let changes = std::fs::read_to_string(dir.path().join("changes.txt")).unwrap();
    assert_eq!(
        changes.lines().collect::<Vec<_>>(),
        ["known other", "known base", "unknown other"]
    );
    let calls = std::fs::read_to_string(dir.path().join("calls.txt")).unwrap();
    assert_eq!(calls.matches("session/set_config_option").count(), 2);
    assert_eq!(calls.matches("session/resume").count(), 2);
}

#[tokio::test]
async fn acp_replay_replaces_stale_session_and_refuses_unconfirmed_policy_changes() {
    let dir = tempfile::tempdir().unwrap();
    let Some(runtime) = fixture(
        dir.path(),
        AgentProtocolKind::Acp,
        r#"
    elif method in ["session/new", "session/resume"]:
        sid = params.get("sessionId", str(os.getpid()))
        if sid == "lost":
            send(id=mid,error={"code":-32002,"message":"Session not found"})
        else:
            send(id=mid,result={"sessionId":sid, "configOptions":[
                {"id":"model","options":["mock"]}, {"id":"thought_level","options":["high"]},
                {"id":"mode","options":["default","auto","plan"]}]})
    elif method == "session/set_config_option":
        if params["configId"] != "mode" or params["value"] == "plan":
            send(id=mid,error={"code":-32602, "message":"setting rejected"})
        else:
            send(id=mid,result={})
    elif method == "session/prompt":
        send(id=mid,result={"stopReason":"end_turn"})
"#,
    ) else {
        return;
    };
    let mut request = req(dir.path());
    request.execution_mode = AgentExecutionMode::Auto;
    let first = run(&runtime, request.clone()).await.unwrap();
    assert_eq!(first.status, TurnOutcomeStatus::Completed);
    let second = run(&runtime, request.clone()).await.unwrap();
    assert_ne!(first.native_session_id, second.native_session_id);
    request.native_session_id = second.native_session_id.clone();
    request.execution_mode = AgentExecutionMode::Plan;
    assert!(matches!(
        run(&runtime, request.clone()).await,
        Err(AgentError::Protocol(_))
    ));
    request.native_session_id = Some("lost".into());
    assert!(matches!(
        run(&runtime, request.clone()).await,
        Err(AgentError::ResumeUnavailable(_))
    ));
    request.native_session_id = second.native_session_id;
    request.execution_mode = AgentExecutionMode::Supervised;
    request.model_id = Some("mock".into());
    assert!(matches!(
        run(&runtime, request.clone()).await,
        Err(AgentError::Protocol(_))
    ));
    request.model_id = None;
    request.reasoning_effort = Some("high".into());
    assert!(matches!(
        run(&runtime, request).await,
        Err(AgentError::Protocol(_))
    ));
    runtime.shutdown().await;
    let log = std::fs::read_to_string(dir.path().join("calls.txt")).unwrap();
    assert_eq!(log.matches("session/prompt").count(), 2);
    assert_eq!(log.matches("session/resume").count(), 3);
}

#[test]
fn codex_counts_only_latest_usage_and_ignores_retriable_errors() {
    let frame = serde_json::json!({"method":"thread/tokenUsage/updated","params":{
        "tokenUsage":{"total":{"inputTokens":250,"outputTokens":100},
                      "last":{"inputTokens":100,"outputTokens":50}}
    }});
    let events = parse_protocol_line(&frame.to_string());
    let ParsedProtocolEvent::Usage { usage } = &events[0] else {
        panic!("missing usage")
    };
    assert_eq!((usage.input_tokens, usage.output_tokens), (100, 50));
    let retry = serde_json::json!({"method":"error","params":{"willRetry":true,"error":{"message":"transient"}}});
    assert!(parse_protocol_line(&retry.to_string()).is_empty());
}

struct EchoQuestion;

#[async_trait::async_trait]
impl ollie_agents::QuestionGate for EchoQuestion {
    async fn ask_question(&self, q: ollie_agents::QuestionPrompt) -> Option<String> {
        Some(q.prompt)
    }
}

#[tokio::test]
async fn codex_maps_question_ids_and_rejects_unrepresented_privileges() {
    let dir = tempfile::tempdir().unwrap();
    let Some(runtime) = fixture(
        dir.path(),
        AgentProtocolKind::CodexAppServer,
        r#"
    elif method == "thread/start":
        send(id=mid,result={"thread":{"id":"abc"}})
    elif method == "turn/start":
        send(id=mid,result={"turn":{"id":"turn"}})
        send(id=201,method="item/tool/requestUserInput",params={"threadId":"abc","turnId":"turn",
             "questions":[{"id":"keyOne","question":"First?"},{"id":"keyTwo","question":"Next?"}]})
        reply=recv()
        assert reply["id"]==201 and reply["result"]["answers"]=={"keyOne":{"answers":["First?"]},"keyTwo":{"answers":["Next?"]}}
        send(id=202,method="item/permissions/requestApproval",params={"threadId":"abc","turnId":"turn","permissions":{"network":{"enabled":True}}})
        reply=recv()
        assert reply["id"]==202 and reply["result"]["permissions"]=={}
        send(method="turn/completed",params={"threadId":"abc","turn":{"id":"turn","status":"completed"}})
"#,
    ) else {
        return;
    };
    let result = tokio::time::timeout(
        Duration::from_secs(8),
        runtime.run_turn(
            req(dir.path()),
            mpsc::channel(128).0,
            Arc::new(FailClosedPermissionGate),
            Arc::new(EchoQuestion),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(result.status, TurnOutcomeStatus::Completed, "{result:?}");
    runtime.shutdown().await;
}

#[tokio::test]
async fn acp_rejects_unhandled_requests_and_preserves_incomplete_output() {
    let dir = tempfile::tempdir().unwrap();
    let Some(runtime) = fixture(
        dir.path(),
        AgentProtocolKind::Acp,
        r#"
    elif method == "session/new":
        send(method="ext/notification",params={})
        send(id="pre",method="fs/read_text_file",params={"path":"unused"})
        reply=json.loads(sys.stdin.readline())
        assert reply["id"]=="pre" and reply["error"]["code"]==-32601
        send(id=mid,result={"sessionId":"current"})
    elif method == "session/prompt":
        for n, (op, sid) in enumerate([("terminal/create","current"),("session/request_permission","stale")]):
            send(id=n,method=op,params={"sessionId":sid})
            reply=json.loads(sys.stdin.readline())
            assert reply["id"]==n and reply["error"]["code"]==-32601
        send(method="session/update", params={"sessionId":"current","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"partial answer"}}})
        send(id=mid,result={"stopReason":params["prompt"][0]["text"]})
"#,
    ) else {
        return;
    };
    for stop in [
        "refusal",
        "max_tokens",
        "max_turn_requests",
        "unknown_reason",
        "end_turn",
    ] {
        let mut request = req(dir.path());
        request.prompt = stop.into();
        let outcome = run(&runtime, request).await.unwrap();
        assert_eq!(outcome.answer_text, "partial answer");
        if stop == "end_turn" {
            assert_eq!(outcome.status, TurnOutcomeStatus::Completed);
        } else {
            assert_eq!(outcome.status, TurnOutcomeStatus::Failed);
            assert!(outcome.error_message.unwrap().contains(stop));
        }
    }
    runtime.shutdown().await;
}

#[tokio::test]
async fn codex_keeps_declared_answers_separate_from_streaming_progress() {
    let dir = tempfile::tempdir().unwrap();
    let Some(runtime) = fixture(
        dir.path(),
        AgentProtocolKind::CodexAppServer,
        r#"
    elif method == "thread/start":
        send(id=mid,result={"thread":{"id":"abc"}})
    elif method == "turn/start":
        send(id=mid,result={"turn":{"id":"turn"}})
        for item,phase,text in [("a","partial_answer","First"),("b","commentary","Editing."),("c","final_answer","DONE")]:
            if params["input"][0]["text"]=="partial-only" and item!="a":
                break
            if item!="a":
                send(method="item/agentMessage/delta",params={"threadId":"abc","turnId":"turn","itemId":item,"delta":text})
            send(method="item/completed",params={"threadId":"abc","turnId":"turn",
                 "item":{"id":item,"type":"agentMessage","phase":phase,"text":text}})
        else:
            send(method="item/completed",params={"threadId":"abc","turnId":"turn",
                 "item":{"id":"c","type":"agentMessage","phase":"final_answer","text":"DONE"}})
        send(method="turn/completed",params={"threadId":"abc","turn":{"id":"turn","status":"completed"}})
"#,
    ) else {
        return;
    };
    let (tx, mut rx) = mpsc::channel(128);
    let outcome = tokio::time::timeout(
        Duration::from_secs(8),
        runtime.run_turn(
            req(dir.path()),
            tx,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    let mut partial = req(dir.path());
    partial.prompt = "partial-only".to_string();
    assert_eq!(run(&runtime, partial).await.unwrap().answer_text, "First");
    runtime.shutdown().await;
    let mut streamed = String::new();
    while let Ok(event) = rx.try_recv() {
        if let AgentRuntimeEvent::TextDelta { delta } = event {
            streamed.push_str(&delta);
        }
    }
    assert_eq!(streamed, "Editing.\n\nDONE");
    assert_eq!(outcome.answer_text, "First\n\nDONE");
}

#[tokio::test]
async fn codex_permission_profiles_are_explicit_exact_and_turn_scoped() {
    use ollie_agents::{ApprovalPrompt, PermissionGate};

    struct User;
    #[async_trait::async_trait]
    impl PermissionGate for User {
        async fn request_approval(&self, _: ApprovalPrompt) -> ApprovalDecision {
            panic!("permission profiles must bypass generic tool policies")
        }

        async fn request_turn_permissions(&self, prompt: ApprovalPrompt) -> ApprovalDecision {
            assert_eq!(prompt.turn_id, "local-turn");
            assert_eq!(prompt.detail["scope"], "turn");
            assert_eq!(prompt.detail["network"], true);
            assert_eq!(prompt.detail["environmentId"], "local");
            assert_eq!(prompt.detail["read"].as_array().unwrap().len(), 1);
            assert_eq!(prompt.detail["write"].as_array().unwrap().len(), 1);
            match prompt.detail["reason"].as_str().unwrap() {
                "grant" => ApprovalDecision::Allow,
                "deny" => ApprovalDecision::Deny,
                "persistent" => ApprovalDecision::AllowAlways,
                _ => panic!("invalid or stale profiles must not reach the user"),
            }
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let Some(runtime) = fixture(
        dir.path(),
        AgentProtocolKind::CodexAppServer,
        r#"
    elif method == "thread/start":
        send(id=mid, result={"thread":{"id":"remote-thread"},"model":"test"})
    elif method == "turn/start":
        send(id=mid, result={"turn":{"id":"remote-turn"}})
        profile={"network":{"enabled":True},"fileSystem":{
            "read":[os.path.join(os.getcwd(), "file name")],
            "entries":[{"access":"write","path":{"type":"path","path":os.path.join(os.getcwd(), "out")}}]}}
        for reason in ("grant","deny","persistent","stale","orphan","unknown","special","relative","root"):
            p=dict(threadId="remote-thread",turnId="remote-turn",cwd=os.getcwd(),
                startedAtMs=1,itemId=reason,reason=reason,permissions=profile,environmentId="local")
            if reason=="stale": p["turnId"]="previous"
            if reason=="orphan": p["threadId"]="other"
            if reason=="unknown": p["permissions"]={**profile,"unknown":True}
            if reason=="relative": p["permissions"]={"fileSystem":{"write":["../secret"]}}
            if reason=="root": p["permissions"]={"fileSystem":{"read":[os.path.abspath(os.sep)]}}
            if reason=="special": p["permissions"]={"fileSystem":{"entries":[
                {"access":"write","path":{"type":"special","value":{"kind":"root"}}}]}}
            send(id=reason,method="item/permissions/requestApproval",params=p)
            reply=recv()
            assert reply["id"]==reason
            assert reply["result"]=={"permissions":profile if reason=="grant" else {},"scope":"turn"},reply
        send(method="turn/completed",params={"threadId":"remote-thread","turn":{"id":"remote-turn","status":"completed"}})
"#,
    ) else {
        return;
    };
    let (tx, _rx) = mpsc::channel(128);
    let outcome = tokio::time::timeout(
        Duration::from_secs(8),
        runtime.run_turn(
            req(dir.path()),
            tx,
            Arc::new(User),
            Arc::new(CancelQuestionGate),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    runtime.shutdown().await;
    assert_eq!(outcome.status, TurnOutcomeStatus::Completed, "{outcome:?}");
}

#[tokio::test]
async fn cancellation_reaches_both_clis_when_the_event_consumer_stalls() {
    for protocol in [AgentProtocolKind::CodexAppServer, AgentProtocolKind::Acp] {
        let dir = tempfile::tempdir().unwrap();
        let Some(runtime) = fixture(
            dir.path(),
            protocol,
            r#"
    elif method == "thread/start":
        send(id=mid, result={"thread":{"id":"thread"}})
    elif method == "turn/start":
        send(id=mid, result={"turn":{"id":"turn"}})
        for _ in range(1024):
            send(method="item/agentMessage/delta",params={"threadId":"thread","turnId":"turn","delta":"x"})
    elif method == "turn/interrupt":
        send(id=mid, result={})
        send(method="turn/completed",params={"threadId":"thread","turn":{"id":"turn","status":"interrupted"}})
    elif method == "session/new":
        send(id=mid, result={"sessionId":"server"})
    elif method == "session/prompt":
        prompt = mid
        for _ in range(1024):
            send(method="session/update",params={"sessionId":"server","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"x"}}})
    elif method == "session/cancel":
        send(id=prompt, result={"stopReason":"cancelled"})
"#,
        ) else {
            return;
        };
        let (tx, mut rx) = mpsc::channel(1);
        let run = runtime.run_turn(
            req(dir.path()),
            tx,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        );
        let stall = async {
            while !matches!(rx.recv().await.unwrap(), AgentRuntimeEvent::TextDelta { .. }) {}
            // Leave the receiver alive and stop draining it until the turn ends.
            tokio::time::sleep(Duration::from_millis(30)).await;
            assert!(runtime.cancel_turn("thread"));
        };
        let (outcome, ()) = tokio::time::timeout(Duration::from_secs(6), async {
            tokio::join!(run, stall)
        })
        .await
        .expect("A full event queue blocked cancellation");
        let outcome = outcome.unwrap();
        assert_eq!(outcome.status, TurnOutcomeStatus::Cancelled);
        assert_eq!(outcome.answer_text.len(), 1024);
        assert!(!runtime.is_turn_active("thread"));
        runtime.shutdown().await;
    }
}
