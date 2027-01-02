//! Contract checks against CLI stubs. No model, credentials or network access required.
use ollie_agents::{
    protocol::{
        acp::{
            format_acp_permission_response, map_execution_mode_to_acp, run_acp_turn, AcpWarmPool,
        },
        normalizer::{parse_protocol_line, ParsedProtocolEvent},
    },
    AgentError, AgentRuntime, AgentRuntimeEvent, AgentTurnOutcome, AgentTurnRequest,
    CancelQuestionGate, CancellationToken, FailClosedPermissionGate, TurnOutcomeStatus,
};
use ollie_core::{AgentExecutionMode, AgentProtocolKind, ApprovalDecision, CustomAgentConfig};
use std::{path::Path, sync::Arc, time::Duration};
use tokio::sync::mpsc;

#[test]
fn acp_workspace_access_never_selects_an_approval_bypass() {
    let resolve = |dialect, ids: &[&str]| {
        let ids: Vec<_> = ids.iter().map(|id| id.to_string()).collect();
        map_execution_mode_to_acp(Some(dialect), AgentExecutionMode::Auto, Some(&ids)).native_mode
    };
    for dialect in ["antigravity", "dsh", "generic"] {
        assert_eq!(
            resolve(
                dialect,
                &["yolo", "full-auto", "bypass", "bypassPermissions"]
            ),
            None
        );
        assert_eq!(
            resolve(dialect, &["yolo", "default"]).as_deref(),
            Some("default")
        );
    }
    assert_eq!(
        resolve("antigravity", &["default", "auto"]).as_deref(),
        Some("default")
    );
    assert_eq!(
        resolve("generic", &["auto", "workspace-write"]).as_deref(),
        Some("workspace-write")
    );
    assert_eq!(resolve("generic", &["auto"]).as_deref(), Some("auto"));
}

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
        assert_eq!(
            format_acp_permission_response(options, ApprovalDecision::AllowTurn),
            cancelled
        );
        assert_eq!(
            format_acp_permission_response(options, ApprovalDecision::AllowSession),
            cancelled
        );
        if kind != "allow_always" {
            assert_eq!(
                format_acp_permission_response(options, ApprovalDecision::AllowAlways),
                cancelled
            );
        }
    }

    let both = serde_json::json!({
        "method":"session/request_permission","id":52,
        "params":{"options":[
            {"optionId":"always","kind":"allow_always"},
            {"optionId":"once","kind":"allow_once"}
        ]}
    });
    let events = parse_protocol_line(&both.to_string());
    let ParsedProtocolEvent::PermissionRequest { options, .. } = &events[0] else {
        panic!("missing permission request");
    };
    assert_eq!(
        format_acp_permission_response(options, ApprovalDecision::AllowTurn),
        serde_json::json!({"outcome":{"outcome":"selected","optionId":"once"}})
    );
    assert_eq!(
        format_acp_permission_response(options, ApprovalDecision::AllowSession),
        serde_json::json!({"outcome":{"outcome":"selected","optionId":"once"}})
    );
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
async fn acp_builtin_permissions_survive_warm_downgrades_and_resumes() {
    use AgentExecutionMode::{AcceptEdits, Auto, Plan, Supervised};
    let Some(py) = ["python3", "python"]
        .into_iter()
        .find(|x| which::which(x).is_ok())
    else {
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("acp.py");
    std::fs::write(&script, r#"
import json, os, sys, pathlib
dsh = sys.argv[1] == 'dsh'
if dsh:
    mode = os.environ['DSH_PERMISSION_MODE']
    policy = os.environ['OLLIE_EXECUTION_MODE']
    patch = json.loads(pathlib.Path(sys.argv[sys.argv.index('--patch') + 1]).read_text())
    assert patch[0]['insert'][0]['name'].startswith('data:text/javascript;base64,')
    assert 'ollieGate' in next(row for row in patch if row.get('id') == 'acp')['inject']
else:
    assert '--sandbox' in sys.argv
    name = next(a.split('=',1)[1] for a in sys.argv if a.startswith('--cli_dir_name='))
    base = pathlib.Path(next(a.split('=',1)[1] for a in sys.argv if a.startswith('--gemini-dir=')))
    settings = json.loads((base / 'antigravity-cli' / name / 'settings.json').read_text())
    assert settings['modelProvider'] == 'gemini'
    assert settings['enableTerminalSandbox'] and not settings['allowNonWorkspaceAccess']
    assert settings['permissions'] == {'deny':['read_file(secret)'], 'ask':['command(git push)']}
    assert 'agentMode' not in settings
    policy = settings['toolPermission']
for line in sys.stdin:
    msg = json.loads(line)
    method, params, result = msg['method'], msg['params'], {}
    if method == 'initialize':
        result = {'protocolVersion':1, 'agentCapabilities':{'sessionCapabilities':{'resume':{},'close':{}}}}
    elif method in ('session/new', 'session/resume'):
        if dsh:
            assert not os.path.exists('active')
            open('active','w').close()
        opts = [{'id':'model'}, {'id':'reasoning_effort'}]
        if not dsh:
            opts.append({'id':'mode','options':['plan','default','accept-edits','auto','yolo']})
        result = {'sessionId':'one','configOptions':opts}
    elif method == 'session/set_config_option':
        assert not dsh and params['configId'] == 'mode'
        mode = params['value']
    elif method == 'session/prompt':
        assert mode + '/' + policy == params['prompt'][0]['text'], (mode, policy, params)
        result = {'stopReason':'end_turn'}
    elif method == 'session/close':
        if dsh: os.unlink('active')
    else: raise AssertionError(method)
    print(json.dumps({'jsonrpc':'2.0','id':msg['id'],'result':result}), flush=True)
"#).unwrap();
    let base = dir.path().join(".gemini/antigravity-cli");
    std::fs::create_dir_all(&base).unwrap();
    let original = serde_json::json!({
        "modelProvider":"gemini", "agentMode":"auto", "toolPermission":"always-proceed",
        "allowNonWorkspaceAccess":true,
        "permissions":{"allow":["command(*)"],"deny":["read_file(secret)"], "ask":["command(git push)"]}
    }).to_string();
    std::fs::write(base.join("settings.json"), &original).unwrap();
    for (agent, expected) in [
        (
            "dsh",
            [
                "workspace-write/auto",
                "workspace-write/accept_edits",
                "workspace-write/auto",
                "read-only/plan",
                "read-only/supervised",
                "workspace-write/accept_edits",
            ],
        ),
        (
            "antigravity",
            [
                "accept-edits/proceed-in-sandbox",
                "accept-edits/request-review",
                "accept-edits/proceed-in-sandbox",
                "plan/request-review",
                "default/request-review",
                "accept-edits/request-review",
            ],
        ),
    ] {
        let pool = Arc::new(AcpWarmPool::default());
        let mut manifest = ollie_agents::builtin_manifest(agent).unwrap();
        manifest.command = vec![py.into(), script.display().to_string(), agent.into()];
        let mut request = AgentTurnRequest::new("thread", "turn", agent, dir.path(), "");
        request
            .extra_env
            .insert("GEMINI_CLI_HOME".into(), dir.path().display().to_string());
        for (mode, policy) in [Auto, AcceptEdits, Auto, Plan, Supervised, AcceptEdits]
            .into_iter()
            .zip(expected)
        {
            request.execution_mode = mode;
            request.prompt = policy.into();
            let result = run_acp_turn(
                &pool,
                &manifest,
                &request,
                &mpsc::channel(8).0,
                Arc::new(FailClosedPermissionGate),
                Arc::new(CancelQuestionGate),
                CancellationToken::new(),
                mpsc::channel(1).1,
            )
            .await
            .unwrap();
            assert_eq!(result.status, TurnOutcomeStatus::Completed, "{result:?}");
            request.native_session_id = result.native_session_id;
        }
        pool.shutdown_all().await;
    }
    assert_eq!(
        std::fs::read_to_string(base.join("settings.json")).unwrap(),
        original
    );
    assert_eq!(std::fs::read_dir(base).unwrap().count(), 1);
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
async fn codex_preserves_agent_activity_and_search_details_without_fabricating_output() {
    let dir = tempfile::tempdir().unwrap();
    let Some(runtime) = fixture(
        dir.path(),
        AgentProtocolKind::CodexAppServer,
        r#"
    elif method == "thread/start":
        send(id=mid,result={"thread":{"id":"abc"}})
    elif method == "turn/start":
        send(id=mid,result={"turn":{"id":"turn"}})
        def item(phase, **record):
            send(method="item/"+phase,params={"threadId":"abc","turnId":"turn","item":record})
        item("completed", id="a", type="subAgentActivity", kind="started", agentPath="/root/weather",
             agentThreadId="child", model="model-1", reasoningEffort="high", internal="private")
        item("started", id="b", type="collabAgentToolCall", tool="spawnAgent")
        item("completed", id="b", type="collabAgentToolCall", tool="spawnAgent", prompt="Check forecasts",
             agentsStates={"child":{"status":"completed","message":"Forecast ready","internal":"private"}})
        item("started", id="c", type="webSearch", query="preliminary search")
        item("completed", id="c", type="webSearch", query="", action={"type":"search","queries":["HK","SG"]},
             results=[{"title":"Forecast","url":"https://example.org"}])
        item("completed", id="d", type="subAgentActivity", kind="completed", agentThreadId="child")
        send(method="turn/completed",params={"threadId":"abc","turn":{"id":"turn","status":"completed"}})
"#,
    ) else {
        return;
    };
    let outcome = run(&runtime, req(dir.path())).await.unwrap();
    runtime.shutdown().await;
    let [activity, collab, search, done] = outcome.tool_calls.as_slice() else {
        panic!("unexpected tool calls: {:?}", outcome.tool_calls);
    };
    assert_eq!(
        activity.input_summary,
        "started · /root/weather · model-1 · high"
    );
    assert!(activity.output_preview.is_empty());
    assert_eq!(collab.input_summary, "spawnAgent\nCheck forecasts");
    assert_eq!(collab.output_preview, "child · completed\nForecast ready");
    assert_eq!(search.input_summary, "HK\nSG");
    assert_eq!(search.output_preview, "Forecast\nhttps://example.org");
    assert_eq!(done.input_summary, "completed · child");
    assert!(done.output_preview.is_empty());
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

#[tokio::test]
async fn codex_mcp_elicitation_requests_bridge_approvals_forms_and_orphans() {
    use ollie_agents::{ApprovalPrompt, PermissionGate, QuestionGate, QuestionPrompt};

    struct UserPermission;
    #[async_trait::async_trait]
    impl PermissionGate for UserPermission {
        async fn request_approval(&self, prompt: ApprovalPrompt) -> ApprovalDecision {
            assert_eq!(prompt.turn_id, "local-turn");
            assert!(prompt.options.is_empty());
            match prompt.tool_name.as_str() {
                "ollie_browser.ollie_tool_browser_tab_new" => {
                    assert_eq!(prompt.detail["server"], "ollie_browser");
                    ApprovalDecision::Allow
                }
                "cua_repl.open_app" => {
                    assert_eq!(prompt.detail["server"], "cua_repl");
                    ApprovalDecision::Deny
                }
                "mcp.oauth" => {
                    assert_eq!(prompt.detail["mode"], "url");
                    ApprovalDecision::Allow
                }
                other => panic!("unexpected approval prompt: {other}"),
            }
        }
    }

    struct UserQuestion;
    #[async_trait::async_trait]
    impl QuestionGate for UserQuestion {
        async fn ask_question(&self, prompt: QuestionPrompt) -> Option<String> {
            assert_eq!(prompt.turn_id, "local-turn");
            assert!(prompt.prompt.contains("Target URL"));
            Some("https://example.com".into())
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
        cases = [
            ("browser-allow", {
                "threadId": "remote-thread",
                "turnId": "remote-turn",
                "serverName": "ollie_browser",
                "mode": "form",
                "message": "Allow ollie_browser to open a new tab?",
                "requestedSchema": {"type": "object", "properties": {}},
                "_meta": {"codex_approval_kind": "mcp_tool_call", "tool_name": "ollie_tool_browser_tab_new"},
            }, {"action": "accept", "content": {}}),
            ("cua-deny", {
                "threadId": "remote-thread",
                "turnId": None,
                "serverName": "cua_repl",
                "mode": "form",
                "message": "Allow Computer Use to use Google Chrome",
                "requestedSchema": {"type": "object", "properties": {}},
                "_meta": {"codex_approval_kind": "mcp_tool_call", "tool_name": "open_app"},
            }, {"action": "decline", "content": None}),
            ("stale", {
                "threadId": "remote-thread",
                "turnId": "previous-turn",
                "serverName": "ollie_browser",
                "mode": "form",
                "message": "Stale request",
                "requestedSchema": {"type": "object", "properties": {}},
            }, {"action": "decline", "content": None}),
            ("orphan", {
                "threadId": "other-thread",
                "turnId": "remote-turn",
                "serverName": "ollie_browser",
                "mode": "form",
                "message": "Orphan request",
                "requestedSchema": {"type": "object", "properties": {}},
            }, {"action": "decline", "content": None}),
            ("form-input", {
                "threadId": "remote-thread",
                "turnId": "remote-turn",
                "serverName": "ollie_browser",
                "mode": "form",
                "message": "Provide destination",
                "requestedSchema": {
                    "type": "object",
                    "properties": {"url": {"type": "string", "title": "Target URL"}},
                    "required": ["url"],
                },
            }, {"action": "accept", "content": {"url": "https://example.com"}}),
            ("url-allow", {
                "threadId": "remote-thread",
                "turnId": "remote-turn",
                "serverName": "oauth",
                "mode": "url",
                "elicitationId": "el-1",
                "url": "https://example.com/oauth",
                "message": "Sign in to continue",
            }, {"action": "accept", "content": None}),
        ]
        for cid, params, expected in cases:
            send(id=cid, method="mcpServer/elicitation/request", params=params)
            reply = recv()
            assert reply["id"] == cid, reply
            assert reply["result"] == expected, (cid, reply, expected)
        send(method="turn/completed", params={"threadId":"remote-thread","turn":{"id":"remote-turn","status":"completed"}})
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
            Arc::new(UserPermission),
            Arc::new(UserQuestion),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    runtime.shutdown().await;
    assert_eq!(outcome.status, TurnOutcomeStatus::Completed, "{outcome:?}");
}
