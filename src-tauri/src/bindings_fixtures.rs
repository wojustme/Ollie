//! Deterministic serde fixtures shared by native, preview and boundary tests.
use ollie_core::*;
use serde_json::{json, Value};

pub(super) fn fixtures() -> Value {
    let mut settings = AppSettings::default();
    // Keep generated fixtures identical on macOS and Windows.
    settings.computer_use.emergency_stop_shortcut = "fixture-shortcut".into();
    let turn: TurnRecord = serde_json::from_value(json!({
        "turnId": "turn_fixture", "threadId": "thread_fixture", "seq": 1,
        "agentId": "codex", "modelId": null, "reasoningEffort": null,
        "executionMode": "supervised", "prompt": "fixture only",
        "attachments": [], "steeringNotes": [], "assistantText": "fixture result",
        "reasoningText": "", "toolCalls": [], "planItems": [], "status": "completed",
        "errorMessage": null, "preSnapshotRef": null, "postSnapshotRef": null,
        "footprint": null, "usage": null, "contextMode": "replay_folded",
        "startedAt": "2026-01-01T00:00:00.000Z", "completedAt": "2026-01-01T00:00:01.000Z"
    }))
    .unwrap();
    let thread: ThreadRecord = serde_json::from_value(json!({
        "threadId": "thread_fixture", "projectId": null, "title": "Fixture", "status": "idle",
        "activeAgentId": "codex", "activeModelId": null, "reasoningEffort": null,
        "executionMode": "supervised", "nativeSessionId": null, "nativeSessionAgentId": null,
        "historyEpoch": 0, "pinned": false, "archived": false, "worktreePath": null,
        "worktreeBranch": null, "totalInputTokens": 0, "totalOutputTokens": 0,
        "createdAt": turn.started_at, "updatedAt": turn.completed_at,
    }))
    .unwrap();
    let bootstrap = BootstrapState {
        platform: "fixture".into(),
        arch: "fixture".into(),
        app_version: env!("CARGO_PKG_VERSION").into(),
        settings,
        projects: vec![],
        threads: vec![thread.clone()],
        pending_approvals: vec![],
        pending_questions: vec![],
        accounts: vec![],
        custom_agents: vec![],
        keep_awake_active: false,
        on_battery: false,
        available_ides: vec![],
        unsaved_turns: vec![],
    };
    let approval = ApprovalRequest {
        approval_id: "approval_fixture".into(),
        short_code: "FIXT".into(),
        thread_id: thread.thread_id.clone(),
        turn_id: turn.turn_id.clone(),
        agent_id: "ollie".into(),
        tool_name: "web_fetch".into(),
        risk_level: RiskLevel::Medium,
        target_summary: "local fixture".into(),
        detail: json!({"ollieAction":"external","category":"web","target":"fixture","arguments":{}}),
        status: ApprovalStatus::Pending,
        created_at: turn.started_at.clone(),
        decided_at: None,
    };
    let control: ComputerControlStatus = serde_json::from_value(json!({
        "active": false, "threadId": null, "targetApp": null,
        "targetWindowTitle": null, "queuedCount": 0,
        "emergencyStopShortcut": "fixture-shortcut",
        "latestScreenshotPath": null
    }))
    .unwrap();
    let patch_unset: UpdateThreadInput =
        serde_json::from_value(json!({"threadId":"thread_fixture"})).unwrap();
    let patch_null: UpdateThreadInput =
        serde_json::from_value(json!({"threadId":"thread_fixture","activeModelId":null})).unwrap();
    let cancelled = IpcError::from(OllieError::Cancelled("已停止本地模拟任务".into()));
    let events = vec![
        EngineEvent::ThreadUpdated {
            thread: thread.clone(),
        },
        EngineEvent::TurnStarted { turn: turn.clone() },
        EngineEvent::TurnDelta {
            thread_id: thread.thread_id.clone(),
            turn_id: turn.turn_id.clone(),
            text_delta: Some("fixture".into()),
            reasoning_delta: None,
        },
        EngineEvent::TurnFinished { turn: turn.clone() },
        EngineEvent::ApprovalRequested {
            approval: approval.clone(),
        },
        EngineEvent::ReviewSkipped {
            thread_id: thread.thread_id.clone(),
            turn_seq: 1,
            reason: cancelled.message.clone(),
            code: Some(cancelled.code),
        },
    ];
    json!({
        "bootstrap": bootstrap, "thread": thread, "turn": turn, "approval": approval,
        "control": control, "llm": LlmConfig::default(), "events": events,
        "cancelled": cancelled, "patchUnset": patch_unset, "patchNull": patch_null,
    })
}
