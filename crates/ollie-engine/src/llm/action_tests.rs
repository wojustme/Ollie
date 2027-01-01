//! Exercise the production scheduler, approvals and snapshots with a loopback
//! model, an in-memory vault, temporary projects and fixed fixture commands.
use super::*;
use crate::RecoveryTarget;
use ollie_core::{AgentExecutionMode as Mode, ApprovalDecision, ApprovalRequest, ToolCallStatus};
use serde_json::Value;
use std::{fs, path::Path};

pub(super) fn calls(batch: &[(&str, &str, Value)]) -> String {
    let calls: Vec<_> = batch.iter().enumerate().map(|(i,(id,name,args))| {
        json!({"id":id, "index":i, "type":"function","function":{"name":name, "arguments":args.to_string()}})
    }).collect();
    let data =
        json!({"choices":[{"index":0,"delta":{"tool_calls":calls},"finish_reason":"tool_calls"}]});
    sse(&format!("data: {data}\n\n{USAGE}{DONE}"))
}

pub(super) async fn project(engine: &OllieEngine, root: &Path, max: Mode) -> ThreadRecord {
    let record = engine
        .create_project(CreateProjectInput {
            name: "Fixture".into(),
            repo_root_path: root.to_string_lossy().into(),
            worktree_policy: Some(WorktreePolicy::SharedInPlace),
            default_agent_id: Some("ollie".into()),
            max_execution_mode: Some(max),
            ..Default::default()
        })
        .await
        .unwrap();
    engine
        .create_thread(CreateThreadInput {
            project_id: Some(record.project_id),
            ..Default::default()
        })
        .unwrap()
}

pub(super) fn grant(thread: &ThreadRecord, mode: Mode) -> SendMessageInput {
    SendMessageInput {
        agent_id: Some("ollie".into()),
        model_id: Some(thread.active_model_id.clone()),
        execution_mode: Some(mode),
        allow_project_read: true,
        project_read_version: Some(3),
        ..message(thread, "Update the fixture and check it.")
    }
}

pub(super) async fn approval(
    bridge: &MockHostBridge,
    started: &TurnRecord,
    name: &str,
) -> ApprovalRequest {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            for event in bridge.events.lock().iter() {
                match event {
                    EngineEvent::ApprovalRequested { approval: req }
                        if req.turn_id == started.turn_id && req.tool_name == name =>
                    {
                        return req.clone()
                    }
                    EngineEvent::TurnFinished { turn } if turn.turn_id == started.turn_id => {
                        panic!(
                            "Missing {name} approval: {:?} {:?}",
                            turn.error_message, turn.tool_calls
                        )
                    }
                    _ => {}
                }
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn supervised_exact_preview_and_single_use_approval_then_undo_preserves_history_and_prior_edits(
) {
    let (tmp, engine, bridge) = make_test_engine();
    let root = tmp.path().join("repo");
    fs::create_dir(&root).unwrap();
    let file = root.join("demo.txt");
    fs::write(&file, "initial\n").unwrap();
    for args in [
        vec!["init", "-b", "main"],
        // The fixture uses LF bytes, regardless of the host's Git defaults.
        vec!["config", "core.autocrlf", "false"],
        vec!["add", "demo.txt"],
        vec![
            "-c",
            "user.name=fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-m",
            "base",
        ],
    ] {
        ollie_workspace::run_git(&root, &args).await.unwrap();
    }
    let (target, server) = mock(vec![
        response("OK"),
        response("before"),
        calls(&[(
            "1",
            "ollie_tool_update_plan",
            json!({"steps":[{"title":"Edit and verify","status":"in_progress"}]}),
        )]),
        calls(&[(
            "2",
            "ollie_tool_edit_file",
            json!({"path":"demo.txt","oldText":"initial","newText":"updated"}),
        )]),
        calls(&[(
            "3",
            "ollie_tool_run_command",
            json!({"command":"echo fixture-check","timeoutMs":5000}),
        )]),
        calls(&[(
            "4",
            "ollie_tool_update_plan",
            json!({"steps":[{"title":"Edit and verify","status":"completed"}]}),
        )]),
        response("done"),
    ])
    .await;
    connect(&engine, target).await;
    let t = project(&engine, &root, Mode::Supervised).await;
    let first = engine
        .send_message(message(&t, "Previous conversation"))
        .await
        .unwrap();
    assert_eq!(finish(&bridge, &first).await.status, TurnStatus::Completed);
    fs::write(&file, "initial\nmy existing edit\n").unwrap();
    let started = engine.send_message(grant(&t, Mode::Auto)).await.unwrap();
    assert_eq!(started.execution_mode, Mode::Supervised);
    let req = approval(&bridge, &started, "ollie_tool_edit_file").await;
    assert_eq!(req.detail["ollieAction"], "edit");
    assert!(req.detail["diff"]
        .as_str()
        .unwrap()
        .contains("-initial\n+updated"));
    assert_eq!(
        fs::read_to_string(&file).unwrap(),
        "initial\nmy existing edit\n"
    );
    let saved = engine
        .store
        .list_pending_approvals(Some(&t.thread_id))
        .unwrap();
    assert!(saved[0].detail.get("diff").is_none());
    assert_eq!(
        engine.bootstrap_state().unwrap().pending_approvals[0].detail,
        req.detail
    );
    for decision in [
        ApprovalDecision::AllowSession,
        ApprovalDecision::AllowAlways,
    ] {
        assert!(engine
            .resolve_approval(&req.approval_id, decision, None)
            .is_err());
    }
    assert_eq!(
        engine
            .store
            .get_thread(&t.thread_id)
            .unwrap()
            .execution_mode,
        Mode::Supervised
    );
    engine
        .resolve_approval(&req.approval_id, ApprovalDecision::Allow, None)
        .unwrap();
    let cmd = approval(&bridge, &started, "ollie_tool_run_command").await;
    assert_eq!(cmd.detail["command"], "echo fixture-check");
    assert_eq!(cmd.detail["timeoutMs"], 5000);
    assert_eq!(cmd.detail["cwd"], ".");
    assert_eq!(
        fs::read_to_string(&file).unwrap(),
        "updated\nmy existing edit\n"
    );
    engine
        .resolve_approval(&cmd.approval_id, ApprovalDecision::Allow, None)
        .unwrap();
    let done = finish(&bridge, &started).await;
    assert_eq!(done.status, TurnStatus::Completed);
    assert_eq!(
        done.plan_items[0].status,
        ollie_core::PlanItemStatus::Completed
    );
    assert!(done
        .tool_calls
        .iter()
        .all(|tool| tool.status == ToolCallStatus::Completed));
    let footprint = done.footprint.as_ref().unwrap();
    assert_eq!(footprint.files_modified, ["demo.txt"]);
    assert_eq!(footprint.commands_run, ["echo fixture-check"]);
    let bodies = server.await.unwrap();
    assert!(bodies[5]["messages"].to_string().contains("Exit code: 0"));
    assert!(!serde_json::to_string(&done)
        .unwrap()
        .contains("my existing edit"));

    let target = RecoveryTarget::BeforeTurn { seq: 2 };
    let plan = engine
        .preview_recovery(&t.thread_id, target.clone())
        .await
        .unwrap();
    assert_eq!(plan.removed_turns, 0);
    assert_eq!(plan.changes.len(), 1);
    fs::write(&file, "new user work\n").unwrap();
    assert!(engine.apply_recovery(plan.stamp).await.is_err());
    let blocked = engine
        .preview_recovery(&t.thread_id, target.clone())
        .await
        .unwrap();
    assert!(blocked.blocked);
    assert!(engine.apply_recovery(blocked.stamp).await.is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), "new user work\n");
    fs::write(&file, "updated\nmy existing edit\n").unwrap();
    let fresh = engine.preview_recovery(&t.thread_id, target).await.unwrap();
    engine.apply_recovery(fresh.stamp).await.unwrap();
    assert_eq!(
        fs::read_to_string(&file).unwrap(),
        "initial\nmy existing edit\n"
    );
    assert_eq!(
        engine.store.turn_at(&t.thread_id, 2).unwrap().turn_id,
        done.turn_id
    );
}

#[tokio::test]
async fn turn_approval_covers_different_tools_and_expires_with_the_turn() {
    let (tmp, engine, bridge) = make_test_engine();
    let root = tmp.path().join("repo");
    fs::create_dir(&root).unwrap();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "create",
            "ollie_tool_create_file",
            json!({"path":"new.txt","content":"keep"}),
        )]),
        calls(&[(
            "check",
            "ollie_tool_run_command",
            json!({"command":"echo fixture-check"}),
        )]),
        response("done"),
        calls(&[("delete", "ollie_tool_delete_file", json!({"path":"new.txt"}))]),
        response("declined"),
    ])
    .await;
    connect(&engine, target).await;
    let t = project(&engine, &root, Mode::Supervised).await;
    let turn = engine
        .send_message(grant(&t, Mode::Supervised))
        .await
        .unwrap();
    let req = approval(&bridge, &turn, "ollie_tool_create_file").await;
    engine
        .resolve_approval(&req.approval_id, ApprovalDecision::AllowTurn, None)
        .unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.tool_calls.len(), 2);
    assert!(done
        .tool_calls
        .iter()
        .all(|call| call.status == ToolCallStatus::Completed));
    let current = engine.store.get_thread(&t.thread_id).unwrap();
    assert_eq!(current.execution_mode, Mode::Supervised);
    let next = engine
        .send_message(grant(&current, current.execution_mode))
        .await
        .unwrap();
    let req = approval(&bridge, &next, "ollie_tool_delete_file").await;
    engine
        .resolve_approval(&req.approval_id, ApprovalDecision::Deny, None)
        .unwrap();
    let done = finish(&bridge, &next).await;
    assert_eq!(done.tool_calls[0].status, ToolCallStatus::Denied);
    assert_eq!(fs::read_to_string(root.join("new.txt")).unwrap(), "keep");
    assert_eq!(server.await.unwrap().len(), 6);
}

#[tokio::test]
async fn read_grants_plan_and_direct_chats_cannot_run_model_generated_actions() {
    let (tmp, engine, bridge) = make_test_engine();
    let root = tmp.path().join("repo");
    fs::create_dir(&root).unwrap();
    let unsolicited = calls(&[(
        "1",
        "ollie_tool_create_file",
        json!({"path":"file.txt","content":"forbidden"}),
    )]);
    let (target, server) = mock(vec![
        response("OK"),
        unsolicited.clone(),
        unsolicited.clone(),
        unsolicited,
    ])
    .await;
    connect(&engine, target).await;
    assert!(engine
        .send_message(grant(&direct(&engine), Mode::Auto))
        .await
        .is_err());
    let t = project(&engine, &root, Mode::Auto).await;
    let mut missing = grant(&t, Mode::Auto);
    missing.execution_mode = None;
    assert!(engine.send_message(missing).await.is_err());
    for (version, mode) in [
        (None, Mode::Auto),
        (Some(2), Mode::Auto),
        (Some(3), Mode::Plan),
    ] {
        let mut input = grant(&t, mode);
        input.project_read_version = version;
        let turn = engine.send_message(input).await.unwrap();
        let done = finish(&bridge, &turn).await;
        assert_eq!(done.status, TurnStatus::Failed);
        assert!(done.tool_calls.is_empty());
    }
    for body in server.await.unwrap() {
        assert!(!body["tools"].to_string().contains("ollie_tool_create_file"));
    }
    assert!(!root.join("file.txt").exists());
}

#[tokio::test]
async fn edits_mode_rechecks_each_command_and_delete_after_automatic_create() {
    let (tmp, engine, bridge) = make_test_engine();
    let root = tmp.path().join("repo");
    fs::create_dir(&root).unwrap();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "1",
            "ollie_tool_create_file",
            json!({"path":"new.txt","content":"keep"}),
        )]),
        calls(&[("2", "ollie_tool_run_command", json!({"command":"echo approved"}))]),
        calls(&[
            ("3", "ollie_tool_delete_file", json!({"path":"new.txt"})),
            (
                "4",
                "ollie_tool_create_file",
                json!({"path":"later","content":"never"}),
            ),
        ]),
        response("The user declined the deletion."),
    ])
    .await;
    connect(&engine, target).await;
    let t = project(&engine, &root, Mode::Auto).await;
    let turn = engine
        .send_message(grant(&t, Mode::AcceptEdits))
        .await
        .unwrap();
    let cmd = approval(&bridge, &turn, "ollie_tool_run_command").await;
    assert_eq!(fs::read_to_string(root.join("new.txt")).unwrap(), "keep");
    engine
        .resolve_approval(&cmd.approval_id, ApprovalDecision::Allow, None)
        .unwrap();
    let req = approval(&bridge, &turn, "ollie_tool_delete_file").await;
    engine
        .resolve_approval(&req.approval_id, ApprovalDecision::Deny, None)
        .unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.status, TurnStatus::Completed);
    assert_eq!(done.tool_calls.len(), 3);
    assert_eq!(done.tool_calls[2].status, ToolCallStatus::Denied);
    assert_eq!(fs::read_to_string(root.join("new.txt")).unwrap(), "keep");
    assert!(!root.join("later").exists());
    assert!(server.await.unwrap().last().unwrap().get("tools").is_none());
}

#[tokio::test]
async fn auto_recovers_from_tool_failure_and_does_not_carry_consent_forward() {
    let (tmp, engine, bridge) = make_test_engine();
    let root = tmp.path().join("repo");
    fs::create_dir(&root).unwrap();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "1",
            "ollie_tool_edit_file",
            json!({"path":"new.txt","oldText":"missing","newText":"new"}),
        )]),
        calls(&[(
            "2",
            "ollie_tool_create_file",
            json!({"path":"new.txt","content":"new"}),
        )]),
        calls(&[(
            "3",
            "ollie_tool_run_command",
            json!({"command":"echo output-only-824"}),
        )]),
        calls(&[("4", "ollie_tool_delete_file", json!({"path":"new.txt"}))]),
        response("done"),
        response("next"),
    ])
    .await;
    connect(&engine, target).await;
    let t = project(&engine, &root, Mode::Auto).await;
    let turn = engine.send_message(grant(&t, Mode::Auto)).await.unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.status, TurnStatus::Completed);
    assert_ne!(done.tool_calls[0].status, ToolCallStatus::Completed);
    assert!(done.tool_calls[1..]
        .iter()
        .all(|c| c.status == ToolCallStatus::Completed));
    assert!(!root.join("new.txt").exists());
    let next = engine
        .send_message(message(&t, "new prompt"))
        .await
        .unwrap();
    finish(&bridge, &next).await;
    let requests = server.await.unwrap();
    assert!(
        requests[4]["messages"].as_array().unwrap().last().unwrap()["content"]
            .as_str()
            .unwrap()
            .contains("output-only-824")
    );
    let last_tools = requests.last().unwrap()["tools"].to_string();
    for tool in [
        "ollie_tool_list_files",
        "ollie_tool_read_file",
        "ollie_tool_create_file",
        "ollie_tool_edit_file",
        "ollie_tool_delete_file",
        "ollie_tool_run_command",
    ] {
        assert!(!last_tools.contains(tool), "unexpected project tool {tool}");
    }
    assert!(last_tools.contains("ollie_tool_web_search") && last_tools.contains("ollie_tool_web_fetch"));
    let history = requests.last().unwrap().to_string();
    assert!(history.contains("Update the fixture"));
    assert!(!history.contains("output-only-824"));
}

#[tokio::test]
async fn tightening_the_project_ceiling_while_approving_prevents_the_write() {
    let (tmp, engine, bridge) = make_test_engine();
    let root = tmp.path().join("repo");
    fs::create_dir(&root).unwrap();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[("1", "ollie_tool_create_file", json!({"path":"no.txt","content":"no"}))]),
        response("stopped"),
    ])
    .await;
    connect(&engine, target).await;
    let thread = project(&engine, &root, Mode::Auto).await;
    let turn = engine
        .send_message(grant(&thread, Mode::Supervised))
        .await
        .unwrap();
    let req = approval(&bridge, &turn, "ollie_tool_create_file").await;
    engine
        .update_project(ollie_core::UpdateProjectInput {
            project_id: thread.project_id.unwrap(),
            max_execution_mode: Some(Some(Mode::Plan)),
            ..Default::default()
        })
        .unwrap();
    engine
        .resolve_approval(&req.approval_id, ApprovalDecision::Allow, None)
        .unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.tool_calls[0].status, ToolCallStatus::Denied);
    assert!(!root.join("no.txt").exists());
    assert!(server.await.unwrap().last().unwrap().get("tools").is_none());
}

#[tokio::test]
async fn cancelling_pending_approval_leaves_no_active_grant_or_file() {
    let (tmp, engine, bridge) = make_test_engine();
    let root = tmp.path().join("repo");
    fs::create_dir(&root).unwrap();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "1",
            "ollie_tool_create_file",
            json!({"path":"wait.txt","content":"never"}),
        )]),
    ])
    .await;
    connect(&engine, target).await;
    let t = project(&engine, &root, Mode::Auto).await;
    let turn = engine
        .send_message(grant(&t, Mode::Supervised))
        .await
        .unwrap();
    let req = approval(&bridge, &turn, "ollie_tool_create_file").await;
    engine.cancel_turn(&t.thread_id).unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.status, TurnStatus::Cancelled);
    assert!(!root.join("wait.txt").exists());
    for decision in [ApprovalDecision::Allow, ApprovalDecision::AllowSession] {
        assert!(engine
            .resolve_approval(&req.approval_id, decision, None)
            .is_err());
    }
    assert_eq!(
        engine
            .store
            .get_thread(&t.thread_id)
            .unwrap()
            .execution_mode,
        Mode::Supervised
    );
    assert!(engine
        .store
        .list_pending_approvals(Some(&t.thread_id))
        .unwrap()
        .is_empty());
    assert_eq!(server.await.unwrap().len(), 2);
}

#[tokio::test]
async fn remote_mobile_message_to_builtin_project_thread_can_read_project_files() {
    let (tmp, engine, bridge) = make_test_engine();
    let root = tmp.path().join("repo-remote-read");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("delay_capture.txt"), "countdown=3s,5s,10s\n").unwrap();

    let (target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "1",
            "ollie_tool_read_file",
            json!({"path": "delay_capture.txt"}),
        )]),
        response("Read delay_capture.txt successfully."),
        calls(&[(
            "2",
            "ollie_tool_read_file",
            json!({"path": "delay_capture.txt"}),
        )]),
        response("Read delay_capture.txt in plan mode."),
    ])
    .await;
    connect(&engine, target).await;
    let t = project(&engine, &root, Mode::Auto).await;
    engine
        .update_thread_config_from_remote(
            &t.thread_id,
            None,
            None,
            None,
            None,
            Some(Mode::Auto),
            true,
        )
        .unwrap();

    // Auto mode: remote message should get full project access (v3) and read project files.
    engine
        .enqueue_remote_message(
            "mdev-1",
            "remote-auto-read".into(),
            t.thread_id.clone(),
            "Read delay_capture.txt".into(),
            vec![],
            None,
            None,
            Some(Mode::Auto),
            true,
        )
        .unwrap();
    let done_auto = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(turn) = bridge.events.lock().iter().find_map(|event| match event {
                EngineEvent::TurnFinished { turn }
                    if turn.thread_id == t.thread_id && turn.seq == 1 =>
                {
                    Some(turn.clone())
                }
                _ => None,
            }) {
                return turn;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(done_auto.status, TurnStatus::Completed);
    assert_eq!(done_auto.tool_calls.len(), 1);
    assert_eq!(done_auto.tool_calls[0].name, "ollie_tool_read_file");
    assert_eq!(done_auto.tool_calls[0].status, ToolCallStatus::Completed);

    // Plan mode: remote message should get read-only project access (v2), no write tools.
    engine
        .enqueue_remote_message(
            "mdev-1",
            "remote-plan-read".into(),
            t.thread_id.clone(),
            "Plan from delay_capture.txt".into(),
            vec![],
            None,
            None,
            Some(Mode::Plan),
            false,
        )
        .unwrap();
    let done_plan = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(turn) = bridge.events.lock().iter().find_map(|event| match event {
                EngineEvent::TurnFinished { turn }
                    if turn.thread_id == t.thread_id && turn.seq == 2 =>
                {
                    Some(turn.clone())
                }
                _ => None,
            }) {
                return turn;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(done_plan.status, TurnStatus::Completed);
    assert_eq!(done_plan.tool_calls.len(), 1);
    assert_eq!(done_plan.tool_calls[0].name, "ollie_tool_read_file");
    assert_eq!(done_plan.tool_calls[0].status, ToolCallStatus::Completed);

    let requests = server.await.unwrap();
    // requests[0] is the connection test; requests[1..=2] are Auto turn; requests[3..=4] are Plan turn.
    let auto_req = &requests[1];
    assert!(auto_req["tools"]
        .to_string()
        .contains("ollie_tool_read_file"));
    assert!(auto_req["tools"]
        .to_string()
        .contains("ollie_tool_run_command"));
    assert!(!auto_req["messages"]
        .to_string()
        .contains("There is no project or terminal access"));

    let plan_req = &requests[3];
    assert!(plan_req["tools"]
        .to_string()
        .contains("ollie_tool_read_file"));
    assert!(!plan_req["tools"]
        .to_string()
        .contains("ollie_tool_run_command"));
    assert!(!plan_req["messages"]
        .to_string()
        .contains("There is no project or terminal access"));
}
