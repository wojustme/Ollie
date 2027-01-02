use super::*;
use ollie_core::{QuestionOption, RiskLevel};

pub(crate) struct MockHostBridge {
    pub(crate) events: Mutex<Vec<EngineEvent>>,
    notifications: Mutex<Vec<(String, String)>>,
}

impl MockHostBridge {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: Mutex::new(Vec::new()),
            notifications: Mutex::new(Vec::new()),
        })
    }
}

impl HostBridge for MockHostBridge {
    fn emit_event(&self, event: &EngineEvent) {
        self.events.lock().push(event.clone());
    }

    fn notify(&self, title: &str, body: &str) {
        self.notifications
            .lock()
            .push((title.to_string(), body.to_string()));
    }

    fn update_tray(
        &self,
        _running_turns: usize,
        _pending_approvals: usize,
        _mode: KeepAwakeMode,
        _active: bool,
    ) {
    }
}

pub(crate) fn make_test_engine() -> (tempfile::TempDir, Arc<OllieEngine>, Arc<MockHostBridge>) {
    let tmp = tempfile::tempdir().unwrap();
    let paths = OlliePaths::new(tmp.path());
    paths.ensure_dirs().unwrap();
    let store = Arc::new(OllieStore::open_in_memory().unwrap());
    let agents = Arc::new(AgentRuntime::new());
    let keep_awake = Arc::new(KeepAwakeController::new_simulated(KeepAwakeMode::Auto));
    let bridge = MockHostBridge::new();
    let engine = OllieEngine::new(
        paths,
        store,
        agents,
        keep_awake,
        bridge.clone() as Arc<dyn HostBridge>,
    );
    (tmp, engine, bridge)
}

#[tokio::test]
async fn native_approval_requests_never_inherit_workspace_or_tool_wide_grants() {
    let (tmp, engine, bridge) = make_test_engine();
    let repo_dir = tmp.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();

    let project = engine
        .create_project(CreateProjectInput {
            name: "Demo".to_string(),
            repo_root_path: repo_dir.to_string_lossy().into_owned(),
            default_agent_id: Some("codex".to_string()),
            default_execution_mode: Some(AgentExecutionMode::Supervised),
            ..Default::default()
        })
        .await
        .unwrap();
    let thread = engine
        .create_thread(CreateThreadInput {
            project_id: Some(project.project_id.clone()),
            execution_mode: Some(AgentExecutionMode::Supervised),
            ..Default::default()
        })
        .unwrap();
    let turn = engine
        .store
        .create_turn(&TurnRecord {
            review_of_seq: None,
            handoff_from_agent_id: None,
            turn_id: "turn_1".to_string(),
            thread_id: thread.thread_id.clone(),
            seq: 1,
            agent_id: "codex".to_string(),
            model_id: None,
            requested_model_id: None,
            reasoning_effort: None,
            inference_speed: None,
            execution_mode: AgentExecutionMode::Supervised,
            prompt: "Run tests".to_string(),
            attachments: vec![],
            steering_notes: vec![],
            assistant_text: String::new(),
            reasoning_text: String::new(),
            tool_calls: vec![],
            plan_items: vec![],
            status: TurnStatus::Running,
            error_message: None,
            pre_snapshot_ref: None,
            post_snapshot_ref: None,
            footprint: None,
            usage: None,
            context_mode: ollie_core::ContextExecutionMode::ReplayFolded,
            started_at: now_rfc3339(),
            completed_at: None,
        })
        .unwrap();
    let gate = |execution_mode| EnginePermissionGate::new(Arc::clone(&engine), execution_mode);
    let plan_gate = gate(AgentExecutionMode::Plan);
    let request = |agent: &str, tool: &str| ApprovalPrompt {
        thread_id: thread.thread_id.clone(),
        turn_id: turn.turn_id.clone(),
        agent_id: agent.into(),
        tool_name: tool.into(),
        risk_level: RiskLevel::High,
        target_summary: "Explicit access request".into(),
        detail: serde_json::json!({}),
        options: vec![],
    };

    // Supervised and AcceptEdits prompt for every CLI approval request; Plan always denies.
    for (agent, tool) in [
        ("codex", "item/fileChange/requestApproval"),
        ("codex", "item/commandExecution/requestApproval"),
        ("claude", "WebSearch"),
        ("claude", "Edit"),
        ("antigravity", "execute"),
        ("dsh", "session/request_permission"),
    ] {
        assert_eq!(
            plan_gate.request_approval(request(agent, tool)).await,
            ApprovalDecision::Deny
        );
        for mode in [
            AgentExecutionMode::Supervised,
            AgentExecutionMode::AcceptEdits,
        ] {
            let gate = gate(mode);
            let pending = gate.request_approval(request(agent, tool));
            tokio::pin!(pending);
            tokio::select! {
                biased;
                _ = &mut pending => panic!("{agent} {tool} must prompt in {mode:?}"),
                _ = tokio::task::yield_now() => {}
            }
            let prompts = engine
                .store
                .list_pending_approvals(Some(&thread.thread_id))
                .unwrap();
            assert_eq!(prompts.len(), 1);
            assert_eq!(prompts[0].agent_id, agent);
            let id = &prompts[0].approval_id;
            assert!(engine
                .resolve_approval(id, ApprovalDecision::AllowAlways, None)
                .is_err());
            engine
                .resolve_approval(id, ApprovalDecision::Allow, None)
                .unwrap();
            assert_eq!(pending.await, ApprovalDecision::Allow);
        }
    }
    assert!(!bridge.notifications.lock().is_empty());

    // A native scoped decision may be sent back, but must not become
    // a persistent local rule for the same tool name in AcceptEdits/Supervised.
    let accept_edits = gate(AgentExecutionMode::AcceptEdits);
    for native in [true, false] {
        let mut prompt = request("antigravity", "execute");
        if native {
            prompt.options.push(ollie_agents::ApprovalOptionHint {
                option_id: "rule".into(),
                label: "Remember this command".into(),
                kind: ollie_agents::ApprovalOptionKind::AllowAlways,
            });
        }
        let pending = accept_edits.request_approval(prompt);
        tokio::pin!(pending);
        tokio::select! {
            biased;
            _ = &mut pending => panic!("An earlier command must not authorize this one"),
            _ = tokio::task::yield_now() => {}
        }
        let id = engine
            .store
            .list_pending_approvals(Some(&thread.thread_id))
            .unwrap()
            .remove(0)
            .approval_id;
        let decision = if native {
            assert!(engine
                .resolve_approval(&id, ApprovalDecision::Allow, None)
                .is_err());
            assert!(engine
                .resolve_approval(&id, ApprovalDecision::AllowTurn, None)
                .is_err());
            assert!(engine
                .resolve_approval(&id, ApprovalDecision::AllowSession, None)
                .is_err());
            ApprovalDecision::AllowAlways
        } else {
            ApprovalDecision::Deny
        };
        engine.resolve_approval(&id, decision, None).unwrap();
        assert_eq!(pending.await, decision);
    }

    // A sandbox expansion is interactive in Supervised/AcceptEdits. A direct IPC
    // attempt to escalate it to the whole session or turn leaves the prompt pending.
    let prompt = ApprovalPrompt {
        thread_id: thread.thread_id.clone(),
        turn_id: turn.turn_id.clone(),
        agent_id: "codex".into(),
        tool_name: "item/permissions/requestApproval".into(),
        risk_level: RiskLevel::High,
        target_summary: "Network access".into(),
        detail: serde_json::json!({"network":true}),
        options: vec![],
    };
    assert_eq!(
        plan_gate.request_turn_permissions(prompt.clone()).await,
        ApprovalDecision::Deny
    );
    let pending = accept_edits.request_turn_permissions(prompt.clone());
    tokio::pin!(pending);
    tokio::select! {
        biased;
        _ = &mut pending => panic!("AcceptEdits must not grant extra permissions automatically"),
        _ = tokio::task::yield_now() => {}
    }
    let id = engine
        .store
        .list_pending_approvals(Some(&thread.thread_id))
        .unwrap()
        .remove(0)
        .approval_id;
    assert!(engine
        .resolve_approval(&id, ApprovalDecision::AllowAlways, None)
        .is_err());
    assert!(engine
        .resolve_approval(&id, ApprovalDecision::AllowTurn, None)
        .is_err());
    assert!(engine
        .resolve_approval(&id, ApprovalDecision::AllowSession, None)
        .is_err());
    engine
        .resolve_approval(&id, ApprovalDecision::Allow, None)
        .unwrap();
    assert_eq!(pending.await, ApprovalDecision::Allow);

    // Selecting Full access on a tool answers that request and a concurrent
    // sandbox request, and updates this thread before either resumes.
    let pending = accept_edits.request_approval(request("codex", "run"));
    let sandbox = accept_edits.request_turn_permissions(prompt.clone());
    tokio::pin!(pending, sandbox);
    tokio::select! {
        biased;
        _ = &mut pending => panic!("tool needs a decision"),
        _ = &mut sandbox => panic!("sandbox needs a decision"),
        _ = tokio::task::yield_now() => {}
    }
    let requests = engine
        .store
        .list_pending_approvals(Some(&thread.thread_id))
        .unwrap();
    assert_eq!(requests.len(), 2);
    let tool_id = &requests
        .iter()
        .find(|a| a.tool_name == "run")
        .unwrap()
        .approval_id;
    engine
        .resolve_approval(tool_id, ApprovalDecision::AllowSession, None)
        .unwrap();
    assert_eq!(pending.await, ApprovalDecision::Allow);
    assert_eq!(sandbox.await, ApprovalDecision::Allow);
    assert_eq!(
        engine
            .store
            .get_thread(&thread.thread_id)
            .unwrap()
            .execution_mode,
        AgentExecutionMode::Auto
    );
    assert_eq!(
        engine
            .store
            .fork_thread(&thread.thread_id, None)
            .unwrap()
            .execution_mode,
        AgentExecutionMode::Supervised
    );
    assert_eq!(
        accept_edits.request_turn_permissions(prompt.clone()).await,
        ApprovalDecision::Allow
    );
    assert_eq!(
        accept_edits
            .request_approval(request("codex", "another"))
            .await,
        ApprovalDecision::Allow
    );

    // Full access (`Auto`) on a local thread auto-approves single-use tool, MCP,
    // and Codex turn-permission requests without prompting or sending notifications.
    let auto = gate(AgentExecutionMode::Auto);
    let notif_count_before = bridge.notifications.lock().len();
    for (agent, tool) in [
        ("codex", "item/fileChange/requestApproval"),
        ("codex", "item/commandExecution/requestApproval"),
        ("claude", "WebSearch"),
        ("claude", "Edit"),
        ("antigravity", "execute"),
        ("dsh", "session/request_permission"),
    ] {
        assert_eq!(
            auto.request_approval(request(agent, tool)).await,
            ApprovalDecision::Allow
        );
    }
    let mut agy_mcp = request("antigravity", "execute");
    agy_mcp.target_summary = "MCP Tool browser_navigate".into();
    agy_mcp.options = vec![
        ollie_agents::ApprovalOptionHint {
            option_id: "allow_1".into(),
            label: "Allow".into(),
            kind: ollie_agents::ApprovalOptionKind::AllowOnce,
        },
        ollie_agents::ApprovalOptionHint {
            option_id: "deny_1".into(),
            label: "Reject".into(),
            kind: ollie_agents::ApprovalOptionKind::Deny,
        },
    ];
    assert_eq!(
        auto.request_approval(agy_mcp).await,
        ApprovalDecision::Allow
    );
    assert_eq!(
        auto.request_turn_permissions(prompt.clone()).await,
        ApprovalDecision::Allow
    );
    assert_eq!(bridge.notifications.lock().len(), notif_count_before);
    assert!(engine
        .store
        .list_pending_approvals(Some(&thread.thread_id))
        .unwrap()
        .is_empty());

    // Even in Auto mode, a prompt offering only AllowAlways (no AllowOnce) must
    // not be silently escalated into a persistent CLI grant.
    let mut always_only = request("antigravity", "execute");
    always_only.options.push(ollie_agents::ApprovalOptionHint {
        option_id: "rule".into(),
        label: "Remember this command".into(),
        kind: ollie_agents::ApprovalOptionKind::AllowAlways,
    });
    let pending_always = auto.request_approval(always_only);
    tokio::pin!(pending_always);
    tokio::select! {
        biased;
        _ = &mut pending_always => panic!("Auto must not silently grant AllowAlways"),
        _ = tokio::task::yield_now() => {}
    }
    let always_id = engine
        .store
        .list_pending_approvals(Some(&thread.thread_id))
        .unwrap()
        .remove(0)
        .approval_id;
    engine
        .resolve_approval(&always_id, ApprovalDecision::Deny, None)
        .unwrap();
    assert_eq!(pending_always.await, ApprovalDecision::Deny);

    // Defensive check: SSH threads must never be auto-approved even if an Auto
    // permission gate is constructed directly for them.
    let ssh_project = engine
        .store
        .create_project(
            CreateProjectInput {
                name: "SshGuard".into(),
                repo_root_path: "/home/dev/repo".into(),
                default_agent_id: Some("codex".into()),
                default_execution_mode: Some(AgentExecutionMode::Supervised),
                max_execution_mode: Some(AgentExecutionMode::Supervised),
                ssh: Some(ollie_core::SshBinding {
                    mcp_servers: Vec::new(),
                    target: ollie_core::SshTarget {
                        host: "devbox".into(),
                        user: Some("dev".into()),
                        port: None,
                    },
                    address: "dev@devbox:22".into(),
                    identity: "ssh-id-guard".into(),
                    proxy: None,
                }),
                ..Default::default()
            },
            true,
            Some("main".into()),
        )
        .unwrap();
    let ssh_thread = engine
        .create_thread(CreateThreadInput {
            project_id: Some(ssh_project.project_id.clone()),
            agent_id: Some("codex".into()),
            execution_mode: Some(AgentExecutionMode::Supervised),
            ..Default::default()
        })
        .unwrap();
    let ssh_turn = engine
        .store
        .create_turn(&TurnRecord {
            review_of_seq: None,
            handoff_from_agent_id: None,
            turn_id: "ssh_turn_guard".into(),
            thread_id: ssh_thread.thread_id.clone(),
            seq: 1,
            agent_id: "codex".into(),
            model_id: None,
            requested_model_id: None,
            reasoning_effort: None,
            inference_speed: None,
            execution_mode: AgentExecutionMode::Supervised,
            prompt: "Run command".into(),
            attachments: vec![],
            steering_notes: vec![],
            assistant_text: String::new(),
            reasoning_text: String::new(),
            tool_calls: vec![],
            plan_items: vec![],
            status: TurnStatus::Running,
            error_message: None,
            pre_snapshot_ref: None,
            post_snapshot_ref: None,
            footprint: None,
            usage: None,
            context_mode: ollie_core::ContextExecutionMode::ReplayFolded,
            started_at: now_rfc3339(),
            completed_at: None,
        })
        .unwrap();
    let ssh_prompt = ApprovalPrompt {
        thread_id: ssh_thread.thread_id.clone(),
        turn_id: ssh_turn.turn_id.clone(),
        agent_id: "codex".into(),
        tool_name: "item/commandExecution/requestApproval".into(),
        risk_level: RiskLevel::High,
        target_summary: "ls".into(),
        detail: serde_json::json!({}),
        options: vec![],
    };
    let ssh_pending = auto.request_approval(ssh_prompt.clone());
    tokio::pin!(ssh_pending);
    tokio::select! {
        biased;
        _ = &mut ssh_pending => panic!("SSH threads must never auto-approve under Auto"),
        _ = tokio::task::yield_now() => {}
    }
    let ssh_id = engine
        .store
        .list_pending_approvals(Some(&ssh_thread.thread_id))
        .unwrap()
        .remove(0)
        .approval_id;
    assert!(engine
        .resolve_approval(&ssh_id, ApprovalDecision::AllowSession, None)
        .is_err());
    engine.clear_pending_gates_for_thread(&ssh_thread.thread_id);
    assert_eq!(ssh_pending.await, ApprovalDecision::Deny);

    let ssh_turn_perm = auto.request_turn_permissions(ssh_prompt);
    tokio::pin!(ssh_turn_perm);
    tokio::select! {
        biased;
        _ = &mut ssh_turn_perm => panic!("SSH threads must never auto-approve turn permissions"),
        _ = tokio::task::yield_now() => {}
    }
    engine.clear_pending_gates_for_thread(&ssh_thread.thread_id);
    assert_eq!(ssh_turn_perm.await, ApprovalDecision::Deny);
}

#[tokio::test]
async fn allow_turn_approves_remaining_tools_in_same_turn_only() {
    let (tmp, engine, _bridge) = make_test_engine();
    let repo_dir = tmp.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();

    let project = engine
        .create_project(CreateProjectInput {
            name: "TurnAllowDemo".to_string(),
            repo_root_path: repo_dir.to_string_lossy().into_owned(),
            ..Default::default()
        })
        .await
        .unwrap();

    let thread = engine
        .create_thread(CreateThreadInput {
            project_id: Some(project.project_id.clone()),
            title: Some("Allow all in turn".to_string()),
            agent_id: Some("antigravity".to_string()),
            execution_mode: Some(AgentExecutionMode::Supervised),
            ..Default::default()
        })
        .unwrap();

    let turn = engine
        .store
        .create_turn(&TurnRecord {
            review_of_seq: None,
            handoff_from_agent_id: None,
            turn_id: "turn_allow_1".to_string(),
            thread_id: thread.thread_id.clone(),
            seq: 1,
            agent_id: "antigravity".to_string(),
            model_id: None,
            requested_model_id: None,
            reasoning_effort: None,
            inference_speed: None,
            execution_mode: AgentExecutionMode::Supervised,
            prompt: "Browse and verify".to_string(),
            attachments: vec![],
            steering_notes: vec![],
            assistant_text: String::new(),
            reasoning_text: String::new(),
            tool_calls: vec![],
            plan_items: vec![],
            status: TurnStatus::Running,
            error_message: None,
            pre_snapshot_ref: None,
            post_snapshot_ref: None,
            footprint: None,
            usage: None,
            context_mode: ollie_core::ContextExecutionMode::ReplayFolded,
            started_at: now_rfc3339(),
            completed_at: None,
        })
        .unwrap();

    let acp_once_options = || {
        vec![
            ollie_agents::ApprovalOptionHint {
                option_id: "allow_once_1".into(),
                label: "Allow".into(),
                kind: ollie_agents::ApprovalOptionKind::AllowOnce,
            },
            ollie_agents::ApprovalOptionHint {
                option_id: "reject_1".into(),
                label: "Reject".into(),
                kind: ollie_agents::ApprovalOptionKind::Deny,
            },
        ]
    };

    let make_prompt = |summary: &str, options: Vec<ollie_agents::ApprovalOptionHint>| ApprovalPrompt {
        thread_id: thread.thread_id.clone(),
        turn_id: turn.turn_id.clone(),
        agent_id: "antigravity".into(),
        tool_name: "execute".into(),
        risk_level: RiskLevel::High,
        target_summary: summary.into(),
        detail: serde_json::json!({}),
        options,
    };

    // Two concurrent tool approvals on the same turn gate are both resolved when
    // the user picks AllowTurn on the first one.
    let gate = EnginePermissionGate::new(Arc::clone(&engine), AgentExecutionMode::Supervised);
    let first = gate.request_approval(make_prompt("MCP Tool browser_navigate", acp_once_options()));
    let second = gate.request_approval(make_prompt("MCP Tool browser_snapshot", acp_once_options()));
    tokio::pin!(first);
    tokio::pin!(second);
    tokio::select! {
        biased;
        _ = &mut first => panic!("first tool must wait for approval"),
        _ = tokio::task::yield_now() => {}
    }
    tokio::select! {
        biased;
        _ = &mut second => panic!("second tool must wait for approval"),
        _ = tokio::task::yield_now() => {}
    }
    let pending_list = engine
        .store
        .list_pending_approvals(Some(&thread.thread_id))
        .unwrap();
    assert_eq!(pending_list.len(), 2);

    let resolved = engine
        .resolve_approval(&pending_list[0].approval_id, ApprovalDecision::AllowTurn, None)
        .unwrap();
    assert_eq!(resolved.status, ApprovalStatus::Allowed);
    assert_eq!(first.await, ApprovalDecision::Allow);
    assert_eq!(second.await, ApprovalDecision::Allow);
    assert!(engine
        .store
        .list_pending_approvals(Some(&thread.thread_id))
        .unwrap()
        .is_empty());

    // Subsequent tool calls in the same turn are automatically allowed without prompting.
    assert_eq!(
        gate.request_approval(make_prompt("MCP Tool browser_click", acp_once_options()))
            .await,
        ApprovalDecision::Allow
    );
    assert_eq!(
        gate.request_approval(make_prompt("cargo test", vec![]))
            .await,
        ApprovalDecision::Allow
    );
    assert!(engine
        .store
        .list_pending_approvals(Some(&thread.thread_id))
        .unwrap()
        .is_empty());

    // A prompt offering only AllowAlways (no AllowOnce) must NOT be silently escalated.
    let always_only = gate.request_approval(make_prompt(
        "Remembered-only action",
        vec![ollie_agents::ApprovalOptionHint {
            option_id: "always_1".into(),
            label: "Always".into(),
            kind: ollie_agents::ApprovalOptionKind::AllowAlways,
        }],
    ));
    tokio::pin!(always_only);
    tokio::select! {
        biased;
        _ = &mut always_only => panic!("AllowTurn must never silently grant AllowAlways"),
        _ = tokio::task::yield_now() => {}
    }
    let always_id = engine
        .store
        .list_pending_approvals(Some(&thread.thread_id))
        .unwrap()
        .remove(0)
        .approval_id;
    engine
        .resolve_approval(&always_id, ApprovalDecision::Deny, None)
        .unwrap();
    assert_eq!(always_only.await, ApprovalDecision::Deny);

    // Sandbox expansion (request_turn_permissions) must STILL require explicit consent.
    let sandbox_prompt = ApprovalPrompt {
        thread_id: thread.thread_id.clone(),
        turn_id: turn.turn_id.clone(),
        agent_id: "codex".into(),
        tool_name: "item/permissions/requestApproval".into(),
        risk_level: RiskLevel::High,
        target_summary: "Network access".into(),
        detail: serde_json::json!({"network":true}),
        options: vec![],
    };
    let sandbox = gate.request_turn_permissions(sandbox_prompt);
    tokio::pin!(sandbox);
    tokio::select! {
        biased;
        _ = &mut sandbox => panic!("AllowTurn must not auto-approve sandbox expansion"),
        _ = tokio::task::yield_now() => {}
    }
    let sandbox_id = engine
        .store
        .list_pending_approvals(Some(&thread.thread_id))
        .unwrap()
        .remove(0)
        .approval_id;
    assert!(engine
        .resolve_approval(&sandbox_id, ApprovalDecision::AllowTurn, None)
        .is_err());
    engine
        .resolve_approval(&sandbox_id, ApprovalDecision::Deny, None)
        .unwrap();
    assert_eq!(sandbox.await, ApprovalDecision::Deny);

    // A new turn creates a fresh gate and prompts normally again.
    let next_turn_gate = EnginePermissionGate::new(Arc::clone(&engine), AgentExecutionMode::Supervised);
    let next_call = next_turn_gate.request_approval(make_prompt(
        "Next turn browser_navigate",
        acp_once_options(),
    ));
    tokio::pin!(next_call);
    tokio::select! {
        biased;
        _ = &mut next_call => panic!("AllowTurn must not leak to the next turn"),
        _ = tokio::task::yield_now() => {}
    }
    let next_id = engine
        .store
        .list_pending_approvals(Some(&thread.thread_id))
        .unwrap()
        .remove(0)
        .approval_id;
    engine
        .resolve_approval(&next_id, ApprovalDecision::Deny, None)
        .unwrap();
    assert_eq!(next_call.await, ApprovalDecision::Deny);
}

#[tokio::test]
async fn question_gate_roundtrip_resolves_answer() {
    let (tmp, engine, _bridge) = make_test_engine();
    let repo_dir = tmp.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();

    let project = engine
        .create_project(CreateProjectInput {
            name: "QDemo".to_string(),
            repo_root_path: repo_dir.to_string_lossy().into_owned(),
            ..Default::default()
        })
        .await
        .unwrap();
    let thread = engine
        .create_thread(CreateThreadInput {
            project_id: Some(project.project_id.clone()),
            ..Default::default()
        })
        .unwrap();
    engine
        .store
        .create_turn(&TurnRecord {
            review_of_seq: None,
            handoff_from_agent_id: None,
            turn_id: "turn_1".to_string(),
            thread_id: thread.thread_id.clone(),
            seq: 1,
            agent_id: "claude".to_string(),
            model_id: None,
            requested_model_id: None,
            reasoning_effort: None,
            inference_speed: None,
            execution_mode: AgentExecutionMode::Supervised,
            prompt: "Pick database".to_string(),
            attachments: vec![],
            steering_notes: vec![],
            assistant_text: String::new(),
            reasoning_text: String::new(),
            tool_calls: vec![],
            plan_items: vec![],
            status: TurnStatus::Running,
            error_message: None,
            pre_snapshot_ref: None,
            post_snapshot_ref: None,
            footprint: None,
            usage: None,
            context_mode: ollie_core::ContextExecutionMode::ReplayFolded,
            started_at: now_rfc3339(),
            completed_at: None,
        })
        .unwrap();

    let q_gate = EngineQuestionGate {
        engine: Arc::clone(&engine),
    };
    let tid = thread.thread_id.clone();
    let waiter = tokio::spawn(async move {
        q_gate
            .ask_question(QuestionPrompt {
                thread_id: tid,
                turn_id: "turn_1".to_string(),
                agent_id: "claude".to_string(),
                prompt: "Which database?".to_string(),
                options: vec![QuestionOption {
                    id: "sqlite".to_string(),
                    label: "SQLite".to_string(),
                    description: None,
                }],
                allow_multiple: false,
                allow_free_text: true,
                detail: serde_json::json!({}),
            })
            .await
    });

    let mut qid = None;
    for _ in 0..50 {
        let pending = engine
            .store
            .list_pending_questions(Some(&thread.thread_id))
            .unwrap();
        if let Some(first) = pending.first() {
            qid = Some(first.question_id.clone());
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let qid = qid.expect("question should be persisted");
    engine.answer_question(&qid, "SQLite".to_string()).unwrap();

    let answer = waiter.await.unwrap();
    assert_eq!(answer.as_deref(), Some("SQLite"));
}

#[test]
fn bootstrap_and_settings_update_keep_awake() {
    let (_tmp, engine, bridge) = make_test_engine();
    let state = engine.bootstrap_state().unwrap();
    assert!(!state.keep_awake_active);
    assert!(!state.available_ides.is_empty());

    let (active, mode) = engine.set_keep_awake_mode(KeepAwakeMode::On).unwrap();
    assert!(active);
    assert_eq!(mode, KeepAwakeMode::On);
    assert!(bridge
        .events
        .lock()
        .iter()
        .any(|e| matches!(e, EngineEvent::KeepAwakeChanged { active: true, .. })));
}

#[tokio::test]
async fn fork_revert_account_and_recovery_flows() {
    let (tmp, engine, _bridge) = make_test_engine();
    let repo_dir = tmp.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();

    let project = engine
        .create_project(CreateProjectInput {
            name: "FlowTest".to_string(),
            repo_root_path: repo_dir.to_string_lossy().into_owned(),
            default_agent_id: Some("codex".to_string()),
            default_execution_mode: Some(AgentExecutionMode::Supervised),
            ..Default::default()
        })
        .await
        .unwrap();

    let thread = engine
        .create_thread(CreateThreadInput {
            project_id: Some(project.project_id.clone()),
            title: Some("Original".to_string()),
            ..Default::default()
        })
        .unwrap();

    // Seed 2 turns and a native session.
    for seq in 1..=2 {
        engine
            .store
            .create_turn(&TurnRecord {
                review_of_seq: None,
                handoff_from_agent_id: None,
                turn_id: new_id("turn"),
                thread_id: thread.thread_id.clone(),
                seq,
                agent_id: "codex".to_string(),
                model_id: None,
                requested_model_id: None,
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: AgentExecutionMode::Supervised,
                prompt: format!("Prompt {seq}"),
                attachments: vec![],
                steering_notes: vec![],
                assistant_text: format!("Answer {seq}"),
                reasoning_text: String::new(),
                tool_calls: vec![],
                plan_items: vec![],
                status: TurnStatus::Completed,
                error_message: None,
                pre_snapshot_ref: None,
                post_snapshot_ref: None,
                footprint: None,
                usage: None,
                context_mode: ollie_core::ContextExecutionMode::ReplayFolded,
                started_at: now_rfc3339(),
                completed_at: Some(now_rfc3339()),
            })
            .unwrap();
    }
    engine
        .store
        .update_thread_runtime_state(
            &thread.thread_id,
            ThreadRuntimeUpdate {
                status: Some(ThreadStatus::Running),
                native_session_id: Some(Some("sess_abc".to_string())),
                native_session_agent_id: Some(Some("codex".to_string())),
                ..Default::default()
            },
        )
        .unwrap();

    // Recovery resets crashed Running thread back to Idle.
    engine.recover_interrupted_state().unwrap();
    let recovered = engine.store.get_thread(&thread.thread_id).unwrap();
    assert_eq!(recovered.status, ThreadStatus::Idle);

    // Fork through seq 1.
    let forked = engine
        .fork_thread(&thread.thread_id, Some(1))
        .await
        .unwrap();
    assert_eq!(engine.list_turns(&forked.thread_id).unwrap().len(), 1);
    assert!(forked.native_session_id.is_none());

    // Revert original to seq 1 bumps history_epoch and clears native_session_id.
    let reverted = engine
        .revert_thread_to_turn(&thread.thread_id, 1)
        .await
        .unwrap();
    assert_eq!(reverted.history_epoch, 1);
    assert!(reverted.native_session_id.is_none());
    assert_eq!(engine.list_turns(&thread.thread_id).unwrap().len(), 1);

    // Create & delete BYOS account creates and cleans isolated home directory.
    let acc = engine
        .create_account(CreateAccountInput {
            agent_id: "codex".to_string(),
            label: "Work".to_string(),
            priority: Some(0),
            api_key_secret: None,
        })
        .unwrap();
    assert!(Path::new(&acc.home_dir).is_dir());
    engine.delete_account(&acc.account_id).unwrap();
    assert!(!Path::new(&acc.home_dir).exists());

    // Pure helper sanity checks.
    assert_eq!(build_short_code("appr_abcdef123456"), "ABCDEF");
    assert!(is_default_thread_title("New Thread"));
    assert!(is_default_thread_title("New Chat"));
    assert!(is_default_thread_title("新对话"));
    assert!(is_default_thread_title("新会话"));
    assert!(!is_default_thread_title("Fix OAuth bug"));
    assert_eq!(
        build_turn_auto_title("排查手机端标题更新问题", &[]),
        Some("排查手机端标题更新问题".to_string())
    );
    assert_eq!(
        build_turn_auto_title(
            "",
            &[AttachmentRef {
                attachment_id: "att_1".into(),
                name: "mobile_screenshot.png".into(),
                path: "/tmp/mobile_screenshot.png".into(),
                mime_type: "image/png".into(),
                size_bytes: 128,
            }]
        ),
        Some("mobile_screenshot.png".to_string())
    );
    assert_eq!(build_turn_auto_title("   \n  ", &[]), None);
}

#[tokio::test]
async fn doctor_only_probes_models_on_demand() {
    let py = ["python3", "python"]
        .into_iter()
        .find(|c| which::which(c).is_ok());
    let Some(py) = py else {
        return;
    };

    let (tmp, engine, bridge) = make_test_engine();
    let script_path = tmp.path().join("mock_engine_acp.py");
    fs::write(
        &script_path,
        r#"
import json, sys, time

if "--version" in sys.argv[1:]:
    print("mock-engine-acp 2.1.0", flush=True)
    sys.exit(0)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    mid = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": 1, "agentCapabilities": {"sessionCapabilities": {"close": {}}}}}), flush=True)
    elif method == "session/new":
        time.sleep(0.35)
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": mid,
            "result": {
                "sessionId": "s-engine",
                "configOptions": [
                    {
                        "id": "model",
                        "currentValue": "engine-live-model",
                        "options": [
                            {"value": "engine-live-model", "name": "Engine Live Model"}
                        ]
                    }
                ]
            }
        }), flush=True)
    elif method == "session/close":
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {}}), flush=True)
"#,
    )
    .unwrap();

    engine
        .upsert_custom_agent(CustomAgentConfig {
            agent_id: "mock-engine-acp".to_string(),
            display_name: "Mock Engine ACP".to_string(),
            command: vec![py.to_string(), script_path.to_string_lossy().into_owned()],
            protocol: ollie_core::AgentProtocolKind::Acp,
            env_allowlist: Vec::new(),
            enabled: true,
            created_at: now_rfc3339(),
        })
        .unwrap();

    let items = engine.run_agent_doctor().await;
    let mock_item = items
        .iter()
        .find(|i| i.agent_id == "mock-engine-acp")
        .expect("custom agent included in doctor items");
    assert!(mock_item.installed);
    assert!(!mock_item.models_live);

    assert!(!bridge
        .events
        .lock()
        .iter()
        .any(|ev| matches!(ev, EngineEvent::ModelsDiscovered { .. })));
    engine
        .refresh_agent_models("mock-engine-acp", false)
        .await
        .unwrap();
    let mut saw_live_event = false;
    for _ in 0..80 {
        if bridge.events.lock().iter().any(|ev| {
            matches!(
                ev,
                EngineEvent::ModelsDiscovered { agent_id, models }
                    if agent_id == "mock-engine-acp"
                        && models.iter().any(|m| m.id == "engine-live-model")
            )
        }) {
            saw_live_event = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(
        saw_live_event,
        "expected on-demand ModelsDiscovered event for mock-engine-acp"
    );

    // Updating default_agent_id via update_settings preserves cached live models.
    let mut settings = engine.bootstrap_state().unwrap().settings;
    settings.default_agent_id = "mock-engine-acp".to_string();
    let saved = engine.update_settings(settings).unwrap();
    assert_eq!(saved.default_agent_id, "mock-engine-acp");

    let cached_items = engine.run_agent_doctor().await;
    let cached_mock = cached_items
        .iter()
        .find(|i| i.agent_id == "mock-engine-acp")
        .unwrap();
    assert!(cached_mock.models_live);
    assert!(cached_mock
        .models
        .iter()
        .any(|m| m.id == "engine-live-model"));

    engine.shutdown().await.unwrap();
}

#[tokio::test]
async fn refocusing_flushes_sleeping_deltas_before_the_background_deadline() {
    use std::time::Duration;
    let (_tmp, engine, bridge) = make_test_engine();
    engine.set_window_focused(false);
    assert_eq!(engine.scheduler.policy().interval, Duration::from_millis(250));
    let (tx, rx) = mpsc::channel(8);
    for delta in ["first", "second", "third"] {
        tx.try_send(AgentRuntimeEvent::TextDelta {
            delta: delta.into(),
        })
        .unwrap();
    }
    let forward = engine.forward_events("thread", "turn", Vec::new(), rx);
    tokio::pin!(forward);
    tokio::select! {
        biased;
        _ = &mut forward => panic!("closed early"),
        _ = std::future::ready(()) => (),
    }
    assert_eq!(bridge.events.lock().len(), 1);
    engine.set_window_focused(true);
    tokio::select! {
        _ = &mut forward => panic!("closed early"),
        _ = tokio::time::sleep(Duration::from_millis(40)) => (),
    }
    assert!(matches!(&bridge.events.lock()[1],
        EngineEvent::TurnDelta { text_delta: Some(s), .. } if s == "secondthird"));
    drop(tx);
    forward.await;
}

#[tokio::test]
async fn batching_preserves_all_text_and_flushes_on_close() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (tx, rx) = tokio::sync::mpsc::channel(128);
    let send = async move {
        for _ in 0..1000 {
            tx.send(AgentRuntimeEvent::TextDelta {
                delta: "你好".into(),
            })
            .await
            .unwrap();
        }
        tx.send(AgentRuntimeEvent::ReasoningDelta {
            delta: "done".into(),
        })
        .await
        .unwrap();
    };
    tokio::join!(send, engine.forward_events("t", "u", Vec::new(), rx));
    let events = bridge.events.lock();
    let mut text = String::new();
    let mut thought = String::new();
    for event in events.iter() {
        if let EngineEvent::TurnDelta {
            text_delta,
            reasoning_delta,
            ..
        } = event
        {
            text.push_str(text_delta.as_deref().unwrap_or(""));
            thought.push_str(reasoning_delta.as_deref().unwrap_or(""));
        }
    }
    assert_eq!(text, "你好".repeat(1000));
    assert_eq!(thought, "done");
    assert!(events.len() < 100);
}

#[tokio::test]
async fn session_miss_replays_once_and_does_not_duplicate_current_prompt() {
    use ollie_core::ContextExecutionMode;
    let (tmp, engine, _) = make_test_engine();
    let Some(py) = ["python3", "python"]
        .into_iter()
        .find(|x| which::which(x).is_ok())
    else {
        return;
    };
    let script = tmp.path().join("server.py");
    fs::write(&script,r#"
import sys,json
def send(**payload):
    print(json.dumps(payload),flush=True)
for line in sys.stdin:
    m=json.loads(line)
    mid=m.get("id")
    method=m["method"]
    if method=="initialize":
        send(id=mid,result={"protocolVersion":1,"agentCapabilities":{"loadSession":True}})
    elif method=="session/new":
        send(id=mid,result={"sessionId":"native"})
    elif method=="session/load":
        send(id=mid,error={"code":-32602,"message":"session not found"})
    elif method=="session/prompt":
        with open("prompts.jsonl","a") as f:
            print(json.dumps(m["params"]["prompt"][0]["text"]), file=f)
        send(method="session/update", params={"sessionId":"native","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"previous-answer"}}})
        send(id=mid,result={"stopReason":"end_turn"})
"#).unwrap();
    let dir = tmp.path().join("project");
    fs::create_dir(&dir).unwrap();
    engine
        .upsert_custom_agent(CustomAgentConfig {
            agent_id: "mock".into(),
            display_name: "Mock".into(),
            command: vec![py.into(), script.to_string_lossy().into_owned()],
            protocol: ollie_core::AgentProtocolKind::Acp,
            env_allowlist: vec![],
            enabled: true,
            created_at: now_rfc3339(),
        })
        .unwrap();
    let project = engine
        .create_project(CreateProjectInput {
            name: "test".into(),
            repo_root_path: dir.display().to_string(),
            default_agent_id: Some("mock".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    let thread = engine
        .create_thread(CreateThreadInput {
            project_id: Some(project.project_id.clone()),
            ..Default::default()
        })
        .unwrap();
    for i in 1..=3 {
        let turn = engine
            .send_message(SendMessageInput {
                thread_id: thread.thread_id.clone(),
                prompt: format!("prompt-{i}"),
                ..Default::default()
            })
            .await
            .unwrap();
        if i > 1 {
            assert_eq!(turn.context_mode, ContextExecutionMode::NativeResume);
        }
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while engine.running_turns.lock().contains_key(&thread.thread_id) {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let finished = engine.store.get_turn(&turn.turn_id).unwrap();
        assert_eq!(
            finished.status,
            TurnStatus::Completed,
            "{:?}",
            finished.error_message
        );
        if i == 2 {
            assert_eq!(finished.context_mode, ContextExecutionMode::NativeResume);
            engine.agents.trim_idle(std::time::Duration::ZERO, 0).await;
        }
        if i == 3 {
            assert_eq!(finished.context_mode, ContextExecutionMode::ReplayFolded);
        }
    }
    let prompts = fs::read_to_string(dir.join("prompts.jsonl")).unwrap();
    let rows: Vec<_> = prompts.lines().collect();
    assert_eq!(rows.len(), 3);
    assert!(!rows[1].contains("prompt-1"));
    assert!(rows[2].contains("prompt-1") && rows[2].contains("previous-answer"));
    assert_eq!(rows[2].matches("prompt-3").count(), 1);
    let last = engine.list_turns_page(&thread.thread_id, None, 2).unwrap();
    assert_eq!(last.iter().map(|t| t.seq).collect::<Vec<_>>(), [2, 3]);
    let first = engine
        .list_turns_page(&thread.thread_id, Some(2), 2)
        .unwrap();
    assert_eq!(first.len(), 1);
    engine
        .store
        .append_steering(&first[0].turn_id, "preserve-me")
        .unwrap();
    for i in 4..=80 {
        let mut record = last[0].clone();
        record.seq = i;
        record.turn_id = new_id("turn");
        record.prompt = format!("message-{i}");
        engine.store.create_turn(&record).unwrap();
    }
    assert!(engine
        .store
        .latest_session(&thread.thread_id)
        .unwrap()
        .is_none());
    let replay = session_manager::replay(&engine.store, &thread, None, None).unwrap();
    assert!(replay.iter().any(|b| b.content.contains("preserve-me")));
    assert!(replay.iter().any(|b| b.content.contains("message-80")));
    assert_eq!(
        engine
            .store
            .latest_checkpoint(&thread.thread_id)
            .unwrap()
            .unwrap()
            .through_seq,
        70
    );
    engine.shutdown().await.unwrap();
}

#[tokio::test]
async fn missing_git_repository_stops_before_spawning_an_agent() {
    let (tmp, engine, _) = make_test_engine();
    let dir = tmp.path().join("project");
    fs::create_dir(&dir).unwrap();
    assert!(std::process::Command::new("git")
        .args(["init", "-q"])
        .current_dir(&dir)
        .status()
        .unwrap()
        .success());
    let project = engine
        .create_project(CreateProjectInput {
            name: "test".into(),
            repo_root_path: dir.display().to_string(),
            default_agent_id: Some("codex".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(project.is_git_repo);
    let thread = engine
        .create_thread(CreateThreadInput {
            project_id: Some(project.project_id.clone()),
            ..Default::default()
        })
        .unwrap();
    fs::rename(dir.join(".git"), tmp.path().join("saved.git")).unwrap();
    let result = engine
        .send_message(SendMessageInput {
            thread_id: thread.thread_id.clone(),
            prompt: "test".into(),
            ..Default::default()
        })
        .await;
    assert!(matches!(result, Err(OllieError::Git(_))));
    assert!(engine
        .list_turns_page(&thread.thread_id, None, 1)
        .unwrap()
        .is_empty());
    assert!(engine.running_turns.lock().is_empty());
    engine.shutdown().await.unwrap();
}

#[cfg(unix)]
#[path = "collaboration_tests.rs"]
mod collaboration_tests;

#[path = "live_tests.rs"]
mod live_tests;

#[path = "ssh_live.rs"]
mod ssh_live;

#[cfg(unix)]
#[test]
fn staging_preserves_trailing_spaces_in_selected_filename() {
    let (tmp, engine, _) = make_test_engine();
    let selected = tmp.path().join("note.txt ");
    fs::write(tmp.path().join("note.txt"), "unselected").unwrap();
    fs::write(&selected, "selected").unwrap();
    let file = engine.stage_attachment(selected.to_str().unwrap()).unwrap();
    assert_eq!(file.name, "note.txt ");
    assert_eq!(fs::read(file.path).unwrap(), b"selected");
    assert!(engine.stage_attachment("   ").is_err());
}

#[tokio::test]
async fn standalone_direct_chat_lifecycle_with_mock_agent() {
    use ollie_core::ContextExecutionMode;
    use ollie_workspace::DiffView;

    let (tmp, engine, bridge) = make_test_engine();

    // 1. Create a standalone direct chat with zero projects in the store.
    let chat = engine
        .create_thread(CreateThreadInput {
            project_id: None,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(chat.project_id, None);
    assert_eq!(chat.title, "New Chat");
    assert!(chat.worktree_path.is_none());
    assert!(chat.worktree_branch.is_none());

    // Diff endpoints return an empty WorktreeDiffResponse cleanly without error.
    let empty_diff = engine.get_thread_diff(&chat.thread_id, None).await.unwrap();
    assert!(empty_diff.files.is_empty());
    assert!(empty_diff.raw_diff.is_empty());
    let empty_count = engine
        .get_thread_diff_view(
            &chat.thread_id,
            None,
            DiffView::Count {
                after_turn_seq: None,
            },
        )
        .await
        .unwrap();
    assert!(empty_count.files.is_empty());

    // A standalone chat cannot enter the landing workflow.
    let land_err = engine
        .preview_land_worktree(&chat.thread_id, "main")
        .await
        .unwrap_err();
    assert!(
        matches!(land_err, OllieError::InvalidInput(ref msg) if msg.contains("standalone chat does not use a Git worktree")),
        "unexpected land_worktree error: {land_err:?}"
    );

    // 2. If python is available, drive full send_message turns against a mock ACP agent
    //    and verify isolated chats/<thread_id> workspaces, no Git snapshots, NativeResume,
    //    auto-titling, fork, revert, and delete cleanup.
    let py = ["python3", "python"]
        .into_iter()
        .find(|x| which::which(x).is_ok());

    let chat_dir = engine.paths.chat_workspace_dir(&chat.thread_id);
    if let Some(py) = py {
        let script = tmp.path().join("mock_direct_acp.py");
        fs::write(
            &script,
            r#"
import json, os, pathlib, sys
def send(**payload):
    print(json.dumps(payload), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    mid = m.get("id")
    method = m["method"]
    if method == "initialize":
        send(id=mid, result={"protocolVersion": 1, "agentCapabilities": {"loadSession": True}})
    elif method == "session/new":
        send(id=mid, result={"sessionId": "direct-sess-1"})
    elif method == "session/load":
        send(id=mid, result={"sessionId": m["params"]["sessionId"]})
    elif method == "session/prompt":
        text = m["params"]["prompt"][0]["text"]
        cwd = os.getcwd()
        pathlib.Path(cwd, "turn_cwd.txt").write_text(cwd, encoding="utf-8")
        send(method="session/update", params={"sessionId": "direct-sess-1", "update": {"sessionUpdate": "agent_message_chunk", "content": {"text": f"reply:{text}"}}})
        send(id=mid, result={"stopReason": "end_turn"})
"#,
        )
        .unwrap();
        engine
            .upsert_custom_agent(CustomAgentConfig {
                agent_id: "mock-direct".into(),
                display_name: "Mock Direct".into(),
                command: vec![py.into(), script.to_string_lossy().into_owned()],
                protocol: ollie_core::AgentProtocolKind::Acp,
                env_allowlist: vec![],
                enabled: true,
                created_at: now_rfc3339(),
            })
            .unwrap();

        for (i, prompt) in [(1, "Explain Rust ownership cleanly"), (2, "Give a short example")] {
            let turn = engine
                .send_message(SendMessageInput {
                    thread_id: chat.thread_id.clone(),
                    prompt: prompt.into(),
                    agent_id: Some("mock-direct".into()),
                    ..Default::default()
                })
                .await
                .unwrap();
            assert!(turn.pre_snapshot_ref.is_none());
            tokio::time::timeout(std::time::Duration::from_secs(10), async {
                while engine.running_turns.lock().contains_key(&chat.thread_id) {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            let finished = engine.store.get_turn(&turn.turn_id).unwrap();
            assert_eq!(
                finished.status,
                TurnStatus::Completed,
                "{:?}",
                finished.error_message
            );
            assert!(finished.pre_snapshot_ref.is_none());
            assert!(finished.post_snapshot_ref.is_none());
            assert!(finished.assistant_text.contains(prompt));
            if i == 2 {
                assert_eq!(finished.context_mode, ContextExecutionMode::NativeResume);
            }
        }

        // Isolated per-thread scratch dir exists and was used as cwd!
        assert!(chat_dir.is_dir());
        // Windows can report an 8.3 path for the agent's working directory.
        let cwd = fs::read_to_string(chat_dir.join("turn_cwd.txt")).unwrap();
        assert_eq!(
            fs::canonicalize(cwd).unwrap(),
            chat_dir.canonicalize().unwrap()
        );
        // Auto-title updated away from default "New Chat".
        let after_send = engine.store.get_thread(&chat.thread_id).unwrap();
        assert_ne!(after_send.title, "New Chat");
        assert!(after_send.worktree_path.is_none());
    } else {
        // Fallback when python is unavailable: seed 2 turns and scratch dir directly.
        fs::create_dir_all(&chat_dir).unwrap();
        for seq in 1..=2 {
            engine
                .store
                .create_turn(&TurnRecord {
                    review_of_seq: None,
                    handoff_from_agent_id: None,
                    turn_id: new_id("turn"),
                    thread_id: chat.thread_id.clone(),
                    seq,
                    agent_id: "codex".into(),
                    model_id: None,
                    requested_model_id: None,
                    reasoning_effort: None,
                    inference_speed: None,
                    execution_mode: AgentExecutionMode::Supervised,
                    prompt: format!("Direct prompt {seq}"),
                    attachments: vec![],
                    steering_notes: vec![],
                    assistant_text: format!("Direct reply {seq}"),
                    reasoning_text: String::new(),
                    tool_calls: vec![],
                    plan_items: vec![],
                    status: TurnStatus::Completed,
                    error_message: None,
                    pre_snapshot_ref: None,
                    post_snapshot_ref: None,
                    footprint: None,
                    usage: None,
                    context_mode: ContextExecutionMode::ReplayFolded,
                    started_at: now_rfc3339(),
                    completed_at: Some(now_rfc3339()),
                })
                .unwrap();
        }
    }

    // 3. Diff still returns empty even after turns exist.
    let diff_after = engine.get_thread_diff(&chat.thread_id, Some(1)).await.unwrap();
    assert!(diff_after.files.is_empty());

    // 4. Fork standalone chat -> creates sibling standalone thread with its own chats/<child_id> dir.
    let forked = engine.fork_thread(&chat.thread_id, Some(2)).await.unwrap();
    assert_eq!(forked.project_id, None);
    assert_eq!(engine.list_turns(&forked.thread_id).unwrap().len(), 2);
    let forked_dir = engine.paths.chat_workspace_dir(&forked.thread_id);
    assert!(forked_dir.is_dir());
    assert_ne!(forked_dir, chat_dir);

    // 5. Revert original standalone chat to seq 1 -> rewinds turns, bumps epoch, emits ThreadUpdated.
    let reverted = engine
        .revert_thread_to_turn(&chat.thread_id, 1)
        .await
        .unwrap();
    assert_eq!(reverted.history_epoch, 1);
    assert!(reverted.native_session_id.is_none());
    assert_eq!(engine.list_turns(&chat.thread_id).unwrap().len(), 1);
    assert!(bridge.events.lock().iter().any(|ev| matches!(
        ev,
        EngineEvent::ThreadUpdated { thread }
            if thread.thread_id == chat.thread_id && thread.history_epoch == 1
    )));

    // Revert to seq 0 clears all turns cleanly.
    let cleared = engine
        .revert_thread_to_turn(&chat.thread_id, 0)
        .await
        .unwrap();
    assert_eq!(cleared.history_epoch, 2);
    assert!(engine.list_turns(&chat.thread_id).unwrap().is_empty());

    // 6. Deleting standalone threads cleans up their chats/<thread_id> directories!
    engine.delete_thread(&chat.thread_id).await.unwrap();
    assert!(!chat_dir.exists());
    engine.delete_thread(&forked.thread_id).await.unwrap();
    assert!(!forked_dir.exists());

    engine.shutdown().await.unwrap();
}

#[tokio::test]
async fn forward_events_emits_turn_metadata_updated_immediately() {
    let (_tmp, engine, bridge) = make_test_engine();
    engine.set_window_focused(false);
    let (tx, rx) = tokio::sync::mpsc::channel(8);
    tx.send(AgentRuntimeEvent::MetadataResolved {
        model_id: Some("gpt-6.1-sol".into()),
        reasoning_effort: Some("high".into()),
        inference_speed: Some("fast".into()),
    })
    .await
    .unwrap();
    drop(tx);
    engine.forward_events("thr_meta", "turn_meta", Vec::new(), rx).await;

    let events = bridge.events.lock();
    assert_eq!(events.len(), 1);
    assert!(matches!(
        &events[0],
        EngineEvent::TurnMetadataUpdated {
            thread_id,
            turn_id,
            model_id: Some(m),
            reasoning_effort: Some(e),
            inference_speed: Some(s),
        } if thread_id == "thr_meta"
            && turn_id == "turn_meta"
            && m == "gpt-6.1-sol"
            && e == "high"
            && s == "fast"
    ));
}

#[tokio::test]
async fn forward_events_preserves_interleaved_trajectory_order_and_flushes_at_tool_boundaries() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (tx, rx) = tokio::sync::mpsc::channel(16);
    let init = vec![ollie_core::TrajectoryStep::User {
        id: "u1".into(),
        timestamp: "2026-12-31T00:00:00Z".into(),
    }];
    let tool = ToolCallRecord {
        parent_call_id: None,
        call_id: "c1".into(),
        name: "read_file".into(),
        kind: ollie_core::ToolCallKind::Read,
        input_summary: "README.md".into(),
        output_preview: String::new(),
        status: ollie_core::ToolCallStatus::Running,
        started_at: "2026-12-31T00:00:01Z".into(),
        completed_at: None,
    };
    tx.send(AgentRuntimeEvent::ReasoningDelta {
        delta: "Inspect README.".into(),
    })
    .await
    .unwrap();
    tx.send(AgentRuntimeEvent::ToolCallStarted {
        tool_call: tool.clone(),
    })
    .await
    .unwrap();
    tx.send(AgentRuntimeEvent::ToolCallCompleted {
        tool_call: ToolCallRecord {
            status: ollie_core::ToolCallStatus::Completed,
            output_preview: "ok".into(),
            completed_at: Some("2026-12-31T00:00:02Z".into()),
            ..tool
        },
        files_read: vec!["README.md".into()],
        files_modified: vec![],
        command_run: None,
    })
    .await
    .unwrap();
    tx.send(AgentRuntimeEvent::TextDelta {
        delta: "Checked README.".into(),
    })
    .await
    .unwrap();
    drop(tx);

    let steps = engine
        .forward_events("thr_traj", "turn_traj", init, rx)
        .await;
    assert_eq!(steps.len(), 4);
    assert!(matches!(steps[0], ollie_core::TrajectoryStep::User { .. }));
    assert!(matches!(
        &steps[1],
        ollie_core::TrajectoryStep::Assistant {
            phase: ollie_core::AssistantStepPhase::Reasoning,
            text,
            ..
        } if text == "Inspect README."
    ));
    assert!(matches!(
        &steps[2],
        ollie_core::TrajectoryStep::Tool { call_id } if call_id == "c1"
    ));
    assert!(matches!(
        &steps[3],
        ollie_core::TrajectoryStep::Assistant {
            phase: ollie_core::AssistantStepPhase::Text,
            text,
            ..
        } if text == "Checked README."
    ));

    // Confirm wire event ordering: TrajectoryStepAdded(User) -> TurnDelta(reasoning) -> ToolCallUpdated(start)
    let events = bridge.events.lock();
    let idx_delta = events
        .iter()
        .position(|e| matches!(e, EngineEvent::TurnDelta { reasoning_delta: Some(_), .. }))
        .expect("reasoning delta flushed");
    let idx_tool = events
        .iter()
        .position(|e| matches!(e, EngineEvent::ToolCallUpdated { .. }))
        .expect("tool call emitted");
    assert!(idx_delta < idx_tool);
}

#[tokio::test]
async fn send_message_emits_live_metadata_and_backfills_persisted_turn() {
    let (tmp, engine, bridge) = make_test_engine();
    let Some(py) = ["python3", "python"]
        .into_iter()
        .find(|x| which::which(x).is_ok())
    else {
        return;
    };
    let script = tmp.path().join("mock_codex_engine_meta.py");
    fs::write(
        &script,
        r#"
import json, sys

for line in sys.stdin:
    if not line.strip():
        continue
    msg = json.loads(line)
    mid = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"ok": True}}), flush=True)
    elif method == "model/list":
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"data": [{"id": "gpt-6.1-sol", "isDefault": True}]}}), flush=True)
    elif method == "thread/start":
        model = params.get("model") or "gpt-6.1-sol"
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"thread": {"id": "codex-eng-1"}, "model": model, "reasoningEffort": "medium", "serviceTier": "priority"}}), flush=True)
    elif method == "thread/resume":
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"thread": {"id": params["threadId"]}, "model": "gpt-6.1-sol", "reasoningEffort": "medium", "serviceTier": "priority"}}), flush=True)
    elif method == "config/read":
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "unsupported"}}), flush=True)
    elif method == "turn/start":
        tid = params["threadId"]
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"turn": {"id": "t-1"}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "item/agentMessage/delta", "params": {"threadId": tid, "turnId": "t-1", "delta": "done"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "turn/completed", "params": {"threadId": tid, "turn": {"id": "t-1", "status": "completed"}}}), flush=True)
"#,
    )
    .unwrap();

    engine
        .upsert_custom_agent(CustomAgentConfig {
            agent_id: "mock-codex-eng".into(),
            display_name: "Mock Codex Engine".into(),
            command: vec![py.into(), script.to_string_lossy().into_owned()],
            protocol: ollie_core::AgentProtocolKind::CodexAppServer,
            env_allowlist: vec![],
            enabled: true,
            created_at: now_rfc3339(),
        })
        .unwrap();

    let thread = engine
        .create_thread(CreateThreadInput {
            project_id: None,
            agent_id: Some("mock-codex-eng".into()),
            ..Default::default()
        })
        .unwrap();
    assert!(thread.active_model_id.is_none());
    assert!(thread.reasoning_effort.is_none());
    assert!(thread.inference_speed.is_none());

    // Turn 1: all settings left at None (CLI default) -> live TurnMetadataUpdated + persisted backfill.
    let started = engine
        .send_message(SendMessageInput {
            thread_id: thread.thread_id.clone(),
            prompt: "Resolve defaults".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(started.model_id.is_none());
    assert!(started.reasoning_effort.is_none());
    assert!(started.inference_speed.is_none());

    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while engine.running_turns.lock().contains_key(&thread.thread_id) {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    let persisted = engine.store.get_turn(&started.turn_id).unwrap();
    assert_eq!(persisted.status, TurnStatus::Completed);
    assert_eq!(persisted.model_id.as_deref(), Some("gpt-6.1-sol"));
    assert_eq!(persisted.reasoning_effort.as_deref(), Some("medium"));
    assert_eq!(persisted.inference_speed.as_deref(), Some("fast"));

    {
        let events = bridge.events.lock();
        let meta_pos = events
            .iter()
            .position(|ev| {
                matches!(
                    ev,
                    EngineEvent::TurnMetadataUpdated {
                        thread_id,
                        turn_id,
                        model_id: Some(m),
                        reasoning_effort: Some(e),
                        inference_speed: Some(s),
                    } if thread_id == &thread.thread_id
                        && turn_id == &started.turn_id
                        && m == "gpt-6.1-sol"
                        && e == "medium"
                        && s == "fast"
                )
            })
            .expect("live TurnMetadataUpdated emitted");
        let finished_pos = events
            .iter()
            .position(|ev| {
                matches!(
                    ev,
                    EngineEvent::TurnFinished { turn }
                        if turn.turn_id == started.turn_id
                            && turn.model_id.as_deref() == Some("gpt-6.1-sol")
                            && turn.reasoning_effort.as_deref() == Some("medium")
                            && turn.inference_speed.as_deref() == Some("fast")
                )
            })
            .expect("TurnFinished emitted with backfilled metadata");
        assert!(meta_pos < finished_pos);
    }

    // Turn 2: explicit settings must be preserved, not overwritten.
    let started2 = engine
        .send_message(SendMessageInput {
            thread_id: thread.thread_id.clone(),
            prompt: "Explicit overrides".into(),
            model_id: Some(Some("gpt-6-astra".into())),
            reasoning_effort: Some(Some("low".into())),
            inference_speed: Some(Some("standard".into())),
            ..Default::default()
        })
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while engine.running_turns.lock().contains_key(&thread.thread_id) {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let persisted2 = engine.store.get_turn(&started2.turn_id).unwrap();
    assert_eq!(persisted2.status, TurnStatus::Completed);
    assert_eq!(persisted2.model_id.as_deref(), Some("gpt-6-astra"));
    assert_eq!(persisted2.reasoning_effort.as_deref(), Some("low"));
    assert_eq!(persisted2.inference_speed.as_deref(), Some("standard"));

    // Turn 3: clearing explicit overrides back to CLI default (None) must replay
    // so stale remote CLI overrides are not carried forward, then Turn 4 resumes natively
    // even though Turn 3 persisted backfilled resolved metadata!
    let started3 = engine
        .send_message(SendMessageInput {
            thread_id: thread.thread_id.clone(),
            prompt: "Clear overrides".into(),
            model_id: Some(None),
            reasoning_effort: Some(None),
            inference_speed: Some(None),
            ..Default::default()
        })
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while engine.running_turns.lock().contains_key(&thread.thread_id) {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let persisted3 = engine.store.get_turn(&started3.turn_id).unwrap();
    assert_eq!(persisted3.status, TurnStatus::Completed);
    assert_eq!(persisted3.context_mode, ollie_core::ContextExecutionMode::ReplayFolded);
    assert_eq!(persisted3.model_id.as_deref(), Some("gpt-6.1-sol"));
    assert_eq!(persisted3.reasoning_effort.as_deref(), Some("medium"));
    assert_eq!(persisted3.inference_speed.as_deref(), Some("fast"));

    let started4 = engine
        .send_message(SendMessageInput {
            thread_id: thread.thread_id.clone(),
            prompt: "Follow up on CLI defaults".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while engine.running_turns.lock().contains_key(&thread.thread_id) {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let persisted4 = engine.store.get_turn(&started4.turn_id).unwrap();
    assert_eq!(persisted4.status, TurnStatus::Completed);
    assert_eq!(persisted4.context_mode, ollie_core::ContextExecutionMode::NativeResume);

    engine.shutdown().await.unwrap();
}

#[tokio::test]
async fn current_chrome_can_cancel_pending_approval_and_respects_disabled_setting() {
    use ollie_core::ChromeConnectionState as State;
    let (_tmp, engine, _) = make_test_engine();
    let pending = engine.connect_chrome_with(std::future::pending());
    tokio::pin!(pending);
    tokio::select! {
        biased;
        _ = &mut pending => panic!("discovery should be pending"),
        _ = tokio::task::yield_now() => (),
    }
    assert_eq!(
        engine.current_chrome_status().await.unwrap().state,
        State::Connecting
    );
    assert!(!engine
        .resolve_turn_mcp_servers(AgentExecutionMode::Plan)
        .iter()
        .any(|s| s.id == crate::BUILTIN_BROWSER_MCP_ID));
    engine.disconnect_current_chrome();
    assert!(matches!(pending.await, Err(OllieError::Cancelled(_))));
    assert_eq!(
        engine.current_chrome_status().await.unwrap().state,
        State::Disconnected
    );

    let mut settings = engine.store.get_settings().unwrap();
    settings.browser_use.enabled = false;
    engine.update_settings(settings).unwrap();
    let attempt = engine
        .connect_chrome_with(async { panic!("must not discover Chrome") })
        .await;
    assert!(matches!(attempt, Err(OllieError::Config(_))));
}

#[tokio::test]
async fn current_chrome_uses_live_targets_without_overwriting_manual_settings() {
    use ollie_browser::{BrowserConfig, BrowserManager};
    use ollie_core::ChromeConnectionState as State;
    if ollie_browser::discover_browser(None).is_none() {
        return;
    }
    let (tmp, engine, _) = make_test_engine();
    let mut settings = engine.store.get_settings().unwrap();
    settings.browser_use.cdp_endpoint = Some("http://127.0.0.1:9333".into());
    engine.update_settings(settings.clone()).unwrap();
    let mut config = BrowserConfig::from_browser_dir(tmp.path().join("test-chrome"));
    config.headless = true;
    let browser = BrowserManager::new(config);
    let first = browser.tab_new(None).await.unwrap().target_id;
    let second = browser.tab_new(None).await.unwrap().target_id;
    let endpoint = browser.status().await.runtime.active_endpoint.unwrap();
    let app = engine.clone();
    let check = tokio::spawn(async move {
        let connected = app
            .connect_chrome_with(async { Ok(endpoint) })
            .await
            .unwrap();
        assert_eq!(connected.state, State::Connected);
        assert!(connected.tabs.iter().any(|t| t.target_id == first));
        assert!(app.select_chrome_tab(Some("bogus".into())).await.is_err());
        app.select_chrome_tab(Some(first)).await.unwrap();
        let resolve = |mode| app.resolve_turn_mcp_servers(mode).remove(0);
        let plan = resolve(AgentExecutionMode::Plan);
        assert_eq!(plan.args[1], "--browser-bridge");
        assert_ne!(resolve(AgentExecutionMode::Supervised).args, plan.args);
        assert_eq!(resolve(AgentExecutionMode::Plan).args, plan.args);
        let selected = app.select_chrome_tab(Some(second.clone())).await.unwrap();
        assert_eq!(selected.selected_target_id, Some(second));
        assert_ne!(resolve(AgentExecutionMode::Plan).args, plan.args);
        assert_eq!(
            app.store.get_settings().unwrap().browser_use,
            settings.browser_use
        );
        app.disconnect_current_chrome();
        assert!(resolve(AgentExecutionMode::Plan)
            .args
            .iter()
            .any(|s| s == "http://127.0.0.1:9333"));
    })
    .await;
    let still_running = browser.list_tabs().await.unwrap().len() >= 2;
    let endpoint = browser.status().await.runtime.active_endpoint.unwrap();
    let reconnected = engine.connect_chrome_with(async { Ok(endpoint) }).await;
    browser.close_browser().await.unwrap();
    check.unwrap();
    assert!(still_running);
    reconnected.unwrap();
    // Chrome can close its listening port before the existing CDP socket.
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let state = engine.current_chrome_status().await.unwrap().state;
            if state == State::Lost {
                break;
            }
            assert_eq!(state, State::Connected);
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("Chrome connection should be lost after managed browser shutdown");
    assert!(!engine
        .resolve_turn_mcp_servers(AgentExecutionMode::Auto)
        .iter()
        .any(|s| s.id == crate::BUILTIN_BROWSER_MCP_ID));
}

fn ssh_create_input(ssh: ollie_core::SshBinding, path: String) -> CreateProjectInput {
    CreateProjectInput {
        name: "Remote".into(),
        ssh: Some(ssh),
        repo_root_path: path,
        default_agent_id: Some("codex".to_string()),
        ..Default::default()
    }
}

#[test]
fn ssh_proxy_updates_are_isolated_per_project() {
    use ollie_core::{SshBinding, SshProxy};
    use serde_json::{from_value, json};

    let (_tmp, engine, _) = make_test_engine();
    // A binding saved by an earlier build has no proxy field.
    let ssh: SshBinding = from_value(json!({
        "identity": "test@invalid:22#test", "address": "test@invalid:22",
        "target": { "host": "invalid" }
    }))
    .unwrap();
    let create = |path: &str, remote: bool| {
        let mut input = ssh_create_input(ssh.clone(), path.into());
        if !remote {
            input.ssh = None;
        }
        engine
            .store
            .create_project(input, true, None)
            .unwrap()
            .project_id
    };
    let a = create("/a", true);
    let b = create("/b", true);
    let local = create("/local", false);
    let read = |id| engine.store.get_project(id).unwrap().ssh.unwrap();
    assert_eq!(read(&a).proxy, None);
    for invalid in [0, -1, 65536] {
        assert!(from_value::<UpdateProjectInput>(
            json!({"projectId": a, "sshProxy": {"port": invalid}})
        )
        .is_err());
    }
    let update = |value| engine.update_project(from_value(value).unwrap());
    assert!(update(json!({"projectId":local, "sshProxy":{}})).is_err());
    update(json!({"projectId":a, "sshProxy":{"port":null}})).unwrap();
    assert_eq!(read(&a).proxy, Some(SshProxy { port: None }));
    update(json!({"projectId":a, "sshProxy":{"port":7890}})).unwrap();
    update(json!({"projectId":a, "name":"Renamed"})).unwrap();
    assert_eq!(read(&a).proxy.unwrap().port.unwrap().get(), 7890);
    assert_eq!(read(&b), ssh);
    update(json!({"projectId":a, "sshProxy":null})).unwrap();
    assert_eq!(read(&a), ssh);
}

#[test]
fn ssh_mcp_grants_require_exact_active_commands_and_omit_local_environment() {
    let (_tmp, engine, _) = make_test_engine();
    let mut settings = engine.store.get_settings().unwrap();
    let config = ollie_core::McpServerConfig {
        id: "docs".into(),
        name: "Docs".into(),
        command: "docs-cli".into(),
        args: vec!["--stdio".into()],
        enabled: true,
        env: [("SECRET".into(), "private".into())].into(),
        ..Default::default()
    };
    settings.mcp_servers = vec![config];
    engine.store.save_settings(&settings).unwrap();
    let mut grant = ollie_core::SshMcpServer {
        id: "docs".into(),
        command: "docs-cli".into(),
        args: vec!["--stdio".into()],
    };
    let check = |g| engine.check_remote_mcp(std::slice::from_ref(g));
    check(&grant).unwrap();
    assert!(engine
        .check_remote_mcp(&[grant.clone(), grant.clone()])
        .is_err());
    assert!(serde_json::from_str::<ollie_core::SshMcpServer>(
        r#"{"id":"docs","command":"docs-cli","args":[],"env":{"SECRET":"private"}}"#
    )
    .is_err());
    settings.mcp_servers[0].enabled = false;
    engine.store.save_settings(&settings).unwrap();
    assert!(check(&grant).is_err());
    settings.mcp_servers[0].enabled = true;
    settings.mcp_servers[0].args.clear();
    engine.store.save_settings(&settings).unwrap();
    assert!(check(&grant).is_err());
    grant.command = "/absolute/path".into();
    assert!(!grant.portable());
    grant.command = "tool".into();
    grant.id = "ollie_computer".into();
    assert!(!grant.portable());
}

#[tokio::test]
async fn offline_ssh_never_uses_local_paths_or_agent() {
    use ollie_core::{SshBinding, SshTarget};
    let (tmp, engine, _) = make_test_engine();
    let ssh = SshBinding {
        mcp_servers: Vec::new(),
        proxy: None,
        identity: "test@invalid:22#test".into(),
        address: "test@invalid:22".into(),
        target: SshTarget {
            host: "invalid".into(),
            user: None,
            port: None,
        },
    };
    let local = tmp.path().join("same-name");
    fs::create_dir_all(&local).unwrap();
    let input = ssh_create_input(ssh.clone(), local.to_string_lossy().into_owned());
    assert!(engine.create_project(input.clone()).await.is_err());
    let project = engine
        .store
        .create_project(input, true, Some("main".into()))
        .unwrap();
    assert_eq!(
        engine.bootstrap_state().unwrap().projects[0].ssh,
        Some(ssh.clone())
    );
    let thread = engine
        .create_thread(CreateThreadInput {
            project_id: Some(project.project_id.clone()),
            ..Default::default()
        })
        .unwrap();
    let id = &thread.thread_id;
    assert!(engine.workbench_root(None, Some(&project.project_id)).await.is_err());
    assert!(engine.workbench_root(Some(id), Some(&project.project_id)).await.is_err());
    assert!(engine
        .send_message(SendMessageInput {
            thread_id: id.clone(),
            prompt: "Offline".into(),
            ..Default::default()
        })
        .await
        .is_err());
    assert!(engine.store.list_turns(id).unwrap().is_empty());
    assert!(engine.get_thread_diff(id, None).await.is_err());
    assert!(engine.revert_thread_to_turn(id, 0).await.is_err());
    assert!(engine.preview_land_worktree(id, "main").await.is_err());
    assert!(engine.review_turn(id, 1).await.is_err());
    assert!(engine.fork_thread(id, None).await.is_err());
    assert!(engine
        .update_thread(UpdateThreadInput {
            thread_id: id.clone(),
            active_agent_id: Some("claude".into()),
            ..Default::default()
        })
        .is_err());
    engine.delete_project(&project.project_id).await.unwrap();
    assert!(local.exists());
}

// The harness starts an isolated SSH server, known_hosts and an offline Codex
// protocol fixture. No external machines, model requests or account keys.
#[tokio::test]
#[ignore = "Run via uv run scripts/check-ssh.py"]
async fn remote_codex_over_ssh() {
    use ollie_core::{ContextExecutionMode, SshBinding, SshTarget};
    use ollie_workspace::DiffView;
    use tokio::time::{sleep, timeout, Duration};
    assert_eq!(std::env::var("OLLIE_SSH_E2E").as_deref(), Ok("1"));
    let (_tmp, engine, bridge) = make_test_engine();
    let repo = std::env::var("OLLIE_SSH_TEST_REPO").unwrap();
    let target = SshTarget {
        host: std::env::var("OLLIE_SSH_TEST_ALIAS").unwrap(),
        user: None,
        port: None,
    };
    let first = engine
        .connect_ssh(target.clone(), None, false, None)
        .await
        .unwrap();
    assert_eq!(first.state, "untrusted");
    assert_eq!(
        first.fingerprint.as_deref(),
        std::env::var("OLLIE_SSH_TEST_FP").ok().as_deref()
    );
    assert!(engine
        .connect_ssh(
            target.clone(),
            Some("SHA256:invalid"),
            false,
            Some(&first.identity)
        )
        .await
        .is_err());
    let mut ready = engine
        .connect_ssh(
            target.clone(),
            first.fingerprint.as_deref(),
            false,
            Some(&first.identity),
        )
        .await
        .unwrap();
    if ready.state == "install_required" {
        ready = engine
            .connect_ssh(target.clone(), None, true, Some(&first.identity))
            .await
            .unwrap();
    }
    assert_eq!(ready.state, "ready");
    assert_eq!(
        ready
            .agents
            .iter()
            .map(|a| a.agent_id.as_str())
            .collect::<Vec<_>>(),
        ollie_core::BUILTIN_AGENT_IDS,
    );
    assert!(ready
        .agents
        .iter()
        .all(|a| a.installed && a.binary_path.is_none() && !a.custom));
    let ssh = SshBinding {
        mcp_servers: Vec::new(),
        proxy: std::env::var("OLLIE_SSH_TEST_PROXY_PORT")
            .ok()
            .map(|port| ollie_core::SshProxy {
                port: Some(port.parse().expect("invalid loopback proxy port")),
            }),
        target,
        identity: ready.identity,
        address: ready.address,
    };
    assert!(engine.ssh_status(&ssh));
    let dir = engine.list_remote_dirs(&ssh, repo.clone()).await.unwrap();
    assert!(dir.path.starts_with('/'));
    let project = engine
        .create_project(ssh_create_input(ssh.clone(), repo))
        .await
        .unwrap();
    // Use a separate thread for streaming, steering, and switching adapters.
    // A negative CLI acknowledgement must never appear in saved notes.
    let sid = engine
        .create_thread(CreateThreadInput {
            project_id: Some(project.project_id.clone()),
            ..Default::default()
        })
        .unwrap()
        .thread_id;
    let mut steering = SendMessageInput {
        thread_id: sid.clone(),
        prompt: "wait for steering".into(),
        agent_id: Some("local-custom".into()),
        ..Default::default()
    };
    assert!(engine.send_message(steering.clone()).await.is_err());
    steering.agent_id = Some("codex".into());
    let turn = engine.send_message(steering).await.unwrap();
    timeout(Duration::from_secs(45), async {
        while !bridge.events.lock().iter().any(|ev| {
            matches!(ev, EngineEvent::TurnDelta { turn_id, text_delta: Some(delta), .. }
                if turn_id == &turn.turn_id && delta.contains("waiting"))
        }) {
            sleep(Duration::from_millis(30)).await;
        }
        assert!(engine.steer_turn(&sid, "reject".into()).await.is_err());
        engine.steer_turn(&sid, "continue".into()).await.unwrap();
        while engine.running_turns.lock().contains_key(&sid) {
            sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    let result = engine.store.get_turn(&turn.turn_id).unwrap();
    assert_eq!(result.assistant_text, "waiting continue");
    assert_eq!(result.steering_notes, ["continue"]);
    let switched = engine
        .send_message(SendMessageInput {
            thread_id: sid.clone(),
            prompt: "Switch agent".into(),
            agent_id: Some("claude".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(45), async {
        while engine.running_turns.lock().contains_key(&sid) {
            if let Some(approval) = engine
                .store
                .list_pending_approvals(Some(&sid))
                .unwrap()
                .pop()
            {
                assert_eq!(approval.agent_id, "claude");
                engine
                    .resolve_approval(&approval.approval_id, ApprovalDecision::Deny, None)
                    .unwrap();
            }
            sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    let result = engine.store.get_turn(&switched.turn_id).unwrap();
    assert_eq!(result.assistant_text, "claude remote", "{result:?}");
    assert_eq!(result.handoff_from_agent_id.as_deref(), Some("codex"));
    // Separate turn verifies attachment transport, per-project MCP grants and
    // remote peer review with no local CLI, credentials or model access.
    let media_id = engine
        .create_thread(CreateThreadInput {
            project_id: Some(project.project_id.clone()),
            ..Default::default()
        })
        .unwrap()
        .thread_id;
    let mut settings = engine.store.get_settings().unwrap();
    let previous = settings.clone();
    settings.mcp_servers.push(ollie_core::McpServerConfig {
        name: "Portable".into(),
        id: "portable".into(),
        command: "example-mcp".into(),
        args: vec!["--stdio".into()],
        env: [("TOKEN".into(), "must-stay-local".into())].into(),
        enabled: true,
        ..Default::default()
    });
    engine.store.save_settings(&settings).unwrap();
    let grant = ollie_core::SshMcpServer {
        id: "portable".into(),
        command: "example-mcp".into(),
        args: vec!["--stdio".into()],
    };
    let configure = |servers| {
        engine.update_project(UpdateProjectInput {
            project_id: project.project_id.clone(),
            ssh_mcp_servers: Some(servers),
            ..Default::default()
        })
    };
    configure(vec![grant]).unwrap();
    let files = vec![
        engine
            .stage_attachment_bytes("input.md", b"fixture-ship-content")
            .unwrap(),
        engine
            .stage_attachment_bytes("image.png", b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR")
            .unwrap(),
    ];
    let media = engine
        .send_message(SendMessageInput {
            thread_id: media_id.clone(),
            prompt: "verify ssh payload".into(),
            attachments: files.clone(),
            auto_review: true,
            ..Default::default()
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(40), async {
        loop {
            let turns = engine.store.list_turns(&media_id).unwrap();
            assert!(
                !turns.iter().any(|t| t.status == TurnStatus::Failed),
                "{turns:?}"
            );
            if !engine.running_turns.lock().contains_key(&media_id) && turns.len() == 2 {
                assert_eq!(
                    serde_json::to_value(&turns[0].attachments).unwrap(),
                    serde_json::to_value(&files).unwrap()
                );
                assert_eq!(turns[0].assistant_text, "verified ssh payload");
                assert_eq!(turns[1].review_of_seq, Some(media.seq));
                assert_eq!(turns[1].status, TurnStatus::Completed, "{:?}", turns[1]);
                assert_eq!(turns[1].assistant_text, "antigravity remote review");
                assert!(turns[1].post_snapshot_ref.is_none());
                break;
            }
            if let Some(reason) = bridge.events.lock().iter().find_map(|e| match e {
                EngineEvent::ReviewSkipped {
                    thread_id, reason, ..
                } if *thread_id == media_id => Some(reason.clone()),
                _ => None,
            }) {
                panic!("Remote review skipped: {reason}");
            }
            sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        engine
            .store
            .get_thread(&media_id)
            .unwrap()
            .native_session_id
            .as_deref(),
        Some("remote-native-id")
    );
    configure(Vec::new()).unwrap();
    engine.store.save_settings(&previous).unwrap();
    let tid = engine
        .create_thread(CreateThreadInput {
            project_id: Some(project.project_id.clone()),
            ..Default::default()
        })
        .unwrap()
        .thread_id;
    let input = SendMessageInput {
        thread_id: tid.clone(),
        prompt: "SSH approval test".into(),
        ..Default::default()
    };
    for seq in 1..=3 {
        let turn = engine.send_message(input.clone()).await.unwrap();
        if seq == 2 {
            assert_eq!(turn.context_mode, ContextExecutionMode::NativeResume);
        }
        let mut approved = false;
        timeout(Duration::from_secs(45), async {
            loop {
                if let Some(item) = engine
                    .store
                    .list_pending_approvals(Some(&tid))
                    .unwrap()
                    .first()
                {
                    assert_eq!(item.turn_id, turn.turn_id);
                    assert!(engine.disconnect_ssh(&ssh).is_err());
                    assert!(engine
                        .resolve_approval(&item.approval_id, ApprovalDecision::AllowAlways, None)
                        .is_err());
                    assert!(engine
                        .resolve_approval(&item.approval_id, ApprovalDecision::AllowTurn, None)
                        .is_err());
                    if seq == 3 {
                        engine.cancel_turn(&tid).unwrap();
                    } else {
                        let decision = if seq == 1 {
                            ApprovalDecision::Allow
                        } else {
                            ApprovalDecision::Deny
                        };
                        engine
                            .resolve_approval(&item.approval_id, decision, None)
                            .unwrap();
                    }
                    approved = true;
                }
                if let Some(q) = engine
                    .store
                    .list_pending_questions(Some(&tid))
                    .unwrap()
                    .first()
                {
                    engine
                        .answer_question(&q.question_id, "yes".into())
                        .unwrap();
                }
                if !engine.running_turns.lock().contains_key(&tid) {
                    break;
                }
                sleep(Duration::from_millis(30)).await;
            }
        })
        .await
        .unwrap();
        let result = engine.store.get_turn(&turn.turn_id).unwrap();
        assert!(approved, "{result:?}");
        assert!(engine.store.pending_ssh_turns().unwrap().is_empty());
        if seq == 3 {
            assert_eq!(result.status, TurnStatus::Cancelled, "{result:?}");
            break;
        }
        assert_eq!(result.status, TurnStatus::Completed, "{result:?}");
        assert_eq!(result.assistant_text.contains("decision=accept"), seq == 1);
        assert!(result.assistant_text.contains("answer=yes"));
        assert!(bridge
            .events
            .lock()
            .iter()
            .any(|ev| matches!(ev,EngineEvent::TurnDelta{turn_id,..} if turn_id==&result.turn_id)));
        let diff = engine.get_thread_diff(&tid, Some(seq)).await.unwrap();
        assert_eq!(diff.files.len(), usize::from(seq == 1));
    }
    let summary = engine
        .get_thread_diff_view(&tid, None, DiffView::Summary)
        .await
        .unwrap();
    assert_eq!(summary.files.len(), 1);
    assert_eq!(summary.files[0].path, "result.txt");
    let diff = engine
        .get_thread_diff_view(
            &tid,
            None,
            DiffView::File {
                path: "result.txt",
                old_path: None,
                head_ref: Some(&summary.head_ref),
            },
        )
        .await
        .unwrap();
    assert!(diff.files[0].patch.contains("+approved"));
    engine.disconnect_ssh(&ssh).unwrap();
    assert!(!engine.ssh_status(&ssh));

    // Simulate a desktop crash after the remote completed but before its
    // cancellation receipt arrived. Recovery must look up this exact ID.
    let mut interrupted = engine.list_turns(&tid).unwrap().pop().unwrap();
    assert_eq!(interrupted.seq, 3);
    interrupted.status = TurnStatus::Running;
    interrupted.error_message = None;
    engine.store.update_turn(&interrupted).unwrap();
    engine
        .store
        .begin_ssh_dispatch(&interrupted.turn_id)
        .unwrap();
    engine
        .store
        .update_thread_runtime_state(
            &tid,
            ThreadRuntimeUpdate {
                status: Some(ThreadStatus::Running),
                ..Default::default()
            },
        )
        .unwrap();
    engine.recover_interrupted_state().unwrap();
    assert_eq!(
        engine.store.get_thread(&tid).unwrap().status,
        ThreadStatus::Error
    );
    assert_eq!(engine.store.pending_ssh_turns().unwrap().len(), 1);
    assert!(engine.send_message(input.clone()).await.is_err());
    assert!(engine.fork_thread(&tid, Some(1)).await.is_err());
    assert!(engine.revert_thread_to_turn(&tid, 0).await.is_err());
    assert!(engine.preview_land_worktree(&tid, "main").await.is_err());
    assert_eq!(engine.list_turns(&tid).unwrap().len(), 3);
    engine
        .connect_ssh(ssh.target.clone(), None, false, Some(&ssh.identity))
        .await
        .unwrap();
    assert!(engine.store.pending_ssh_turns().unwrap().is_empty());
    assert_eq!(engine.list_turns(&tid).unwrap().len(), 3);
    assert_eq!(
        engine.store.get_turn(&interrupted.turn_id).unwrap().status,
        TurnStatus::Cancelled
    );
    assert_eq!(
        engine
            .get_thread_diff(&tid, None)
            .await
            .unwrap()
            .files
            .len(),
        1
    );

    if let Some(drop_trigger) = std::env::var_os("OLLIE_SSH_TEST_DROP") {
        let turn = engine.send_message(input).await.unwrap();
        timeout(Duration::from_secs(45), async {
            let stale = loop {
                if let Some(item) = engine
                    .store
                    .list_pending_approvals(Some(&tid))
                    .unwrap()
                    .pop()
                {
                    break item;
                }
                sleep(Duration::from_millis(30)).await;
            };
            fs::write(drop_trigger, "drop").unwrap();
            while engine.running_turns.lock().contains_key(&tid) {
                sleep(Duration::from_millis(30)).await;
            }
            assert!(!engine.ssh_status(&ssh));
            assert!(engine
                .resolve_approval(&stale.approval_id, ApprovalDecision::Allow, None)
                .is_err());
            assert_eq!(engine.store.pending_ssh_turns().unwrap().len(), 1);
            loop {
                engine
                    .connect_ssh(ssh.target.clone(), None, false, Some(&ssh.identity))
                    .await
                    .unwrap();
                if engine.store.pending_ssh_turns().unwrap().is_empty() {
                    break;
                }
                sleep(Duration::from_millis(100)).await;
            }
            assert_eq!(
                engine.store.get_turn(&turn.turn_id).unwrap().status,
                TurnStatus::Cancelled
            );
            assert_eq!(engine.list_turns(&tid).unwrap().len(), 4);
            assert!(engine
                .get_thread_diff(&tid, Some(4))
                .await
                .unwrap()
                .files
                .is_empty());
        })
        .await
        .unwrap();
    }
    // Exercise the complete desktop -> SSH -> helper path in the disposable
    // repository. Never touch remote paths through the desktop filesystem.
    let fork = engine.fork_thread(&tid, Some(1)).await.unwrap();
    let child = &fork.thread_id;
    assert!(fork.native_session_id.is_none());
    assert_ne!(
        fork.worktree_path,
        engine.store.get_thread(&tid).unwrap().worktree_path
    );
    assert_eq!(
        engine
            .get_thread_diff(child, Some(1))
            .await
            .unwrap()
            .files
            .len(),
        1
    );
    engine.revert_thread_to_turn(child, 0).await.unwrap();
    assert!(engine.list_turns(child).unwrap().is_empty());
    assert!(engine
        .get_thread_diff(child, None)
        .await
        .unwrap()
        .files
        .is_empty());
    let preview = engine
        .preview_land_worktree(&tid, "integration")
        .await
        .unwrap();
    let patch = engine
        .landing_file_patch(
            &tid,
            &preview.diff.base_ref,
            &preview.diff.head_ref,
            "result.txt",
            None,
        )
        .await
        .unwrap();
    assert!(patch.contains("+approved"));
    let result = engine
        .land_worktree(
            &tid,
            &ollie_core::LandingRequest {
                target_branch: "integration".into(),
                revision: preview.revision,
                selected_paths: vec!["result.txt".into()],
                commit_message: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(result.files_changed, 1);
    assert!(engine
        .preview_land_worktree(&tid, "integration")
        .await
        .unwrap()
        .diff
        .files
        .is_empty());
    engine.delete_project(&project.project_id).await.unwrap();
}

#[tokio::test]
async fn deletion_rechecks_all_project_threads_and_protects_unmerged_files() {
    use ollie_workspace::run_git;
    let (tmp, engine, _) = make_test_engine();
    let root = tmp.path().join("repo");
    fs::create_dir(&root).unwrap();
    run_git(&root, &["init", "-b", "main"]).await.unwrap();
    run_git(
        &root,
        &[
            "-c",
            "user.name=Ollie",
            "-c",
            "user.email=ollie@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--allow-empty",
            "-m",
            "base",
        ],
    )
    .await
    .unwrap();
    let project = engine
        .create_project(CreateProjectInput {
            name: "deletion".into(),
            repo_root_path: root.display().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let pid = &project.project_id;
    let mut ids = Vec::new();
    let mut checkouts = Vec::new();
    for _ in 0..2 {
        let thread = engine
            .create_thread(CreateThreadInput {
                project_id: Some(pid.clone()),
                ..Default::default()
            })
            .unwrap();
        let workspace = WorktreeEngine::ensure_thread_worktree(
            &root,
            engine.paths.worktrees_dir(),
            pid,
            &thread.thread_id,
            ollie_core::WorktreePolicy::IsolatedWorktree,
            Some("main"),
        )
        .await
        .unwrap();
        engine
            .store
            .update_thread_runtime_state(
                &thread.thread_id,
                ThreadRuntimeUpdate {
                    worktree_path: Some(Some(workspace.workspace_path.display().to_string())),
                    worktree_branch: Some(workspace.branch),
                    ..Default::default()
                },
            )
            .unwrap();
        ids.push(thread.thread_id);
        checkouts.push(workspace.workspace_path);
    }
    let preview = engine.preview_deletion(Some(pid), None).await.unwrap();
    assert_eq!(preview.len(), 2);
    assert!(preview
        .iter()
        .all(|entry| entry.state == DeletionState::Clean));
    assert!(engine
        .delete_project_checked(pid, true, Some(&ids[..1]))
        .await
        .is_err());
    assert!(engine
        .store
        .delete_project_checked(pid, Some(&HashSet::new()))
        .is_err());
    // Local changes after confirmation must invalidate the removal of the whole set.
    let file = checkouts[1].join("draft.txt");
    fs::write(&file, "do not lose").unwrap();
    let snapshot = capture_snapshot(&checkouts[1], &ids[1], 1, SnapshotPhase::Post)
        .await
        .unwrap()
        .unwrap();
    let preview = engine.preview_deletion(None, Some(&ids[1])).await.unwrap();
    assert_eq!(preview[0].state, DeletionState::Dirty);
    assert!(engine.delete_thread(&ids[1]).await.is_err());
    assert!(engine.delete_project(pid).await.is_err());
    assert!(checkouts.iter().all(|path| path.exists()));
    assert!(ids.iter().all(|id| engine.store.get_thread(id).is_ok()));
    engine
        .delete_project_checked(pid, true, Some(&ids))
        .await
        .unwrap();
    assert!(engine.store.get_project(pid).is_err());
    assert!(WorktreeEngine::gc_orphaned_worktrees(&root, &[])
        .await
        .unwrap()
        .removed_worktrees
        .is_empty());
    assert!(checkouts.iter().all(|path| path.exists()));
    assert_eq!(fs::read_to_string(file).unwrap(), "do not lose");
    run_git(&root, &["rev-parse", "--verify", &snapshot])
        .await
        .unwrap();
}

#[tokio::test]
async fn deletion_recovers_nonempty_chat_and_never_overwrites_an_older_copy() {
    let (_tmp, engine, _) = make_test_engine();
    let chat = engine.create_thread(CreateThreadInput::default()).unwrap();
    let id = &chat.thread_id;
    let dir = engine.paths.chat_workspace_dir(id);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("answer.md"), "result").unwrap();
    let preview = engine.preview_deletion(None, Some(id)).await.unwrap();
    assert_eq!(preview[0].state, DeletionState::ChatFiles);
    let recovery = PathBuf::from(preview[0].recovery_path.as_ref().unwrap());
    fs::create_dir_all(&recovery).unwrap();
    assert!(engine.delete_thread(id).await.is_err());
    assert!(engine.store.get_thread(id).is_ok());
    fs::remove_dir(&recovery).unwrap();
    engine.delete_thread(id).await.unwrap();
    assert_eq!(
        fs::read_to_string(recovery.join("answer.md")).unwrap(),
        "result"
    );
    assert!(!dir.exists());
}

#[tokio::test]
async fn workbench_root_requires_a_valid_checkout_and_matching_scope() {
    use ollie_workspace::run_git;
    let (tmp, engine, _) = make_test_engine();
    let root = tmp.path().join("workbench");
    fs::create_dir(&root).unwrap();
    run_git(&root, &["init", "-b", "main"]).await.unwrap();
    run_git(
        &root,
        &[
            "-c",
            "user.name=Ollie",
            "-c",
            "user.email=ollie@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--allow-empty",
            "-m",
            "base",
        ],
    )
    .await
    .unwrap();
    let project = engine
        .create_project(CreateProjectInput {
            name: "Workbench".into(),
            repo_root_path: root.display().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let pid = &project.project_id;
    assert_eq!(
        engine.workbench_root(None, Some(pid)).await.unwrap(),
        root.canonicalize().unwrap()
    );
    let thread = engine
        .create_thread(CreateThreadInput {
            project_id: Some(pid.clone()),
            ..Default::default()
        })
        .unwrap();
    let tid = &thread.thread_id;
    let resolve = || engine.workbench_root(Some(tid), Some(pid));
    assert!(resolve().await.is_err());
    let binding = || engine.workbench_binding(Some(tid), pid);
    let set_policy = |policy| {
        engine
            .update_project(UpdateProjectInput {
                project_id: pid.clone(),
                worktree_policy: Some(policy),
                ..Default::default()
            })
            .unwrap();
    };
    set_policy(ollie_core::WorktreePolicy::SharedInPlace);
    assert_eq!(binding().unwrap(), root.canonicalize().unwrap());
    set_policy(ollie_core::WorktreePolicy::IsolatedWorktree);
    assert!(binding().is_err());
    assert_eq!(
        engine.workbench_binding(None, pid).unwrap(),
        root.canonicalize().unwrap()
    );
    assert!(engine.workbench_root(Some(tid), None).await.is_err());
    assert!(engine
        .workbench_root(Some("stale"), Some(pid))
        .await
        .is_err());
    let direct = engine.create_thread(CreateThreadInput::default()).unwrap();
    assert!(engine
        .workbench_root(Some(&direct.thread_id), Some(pid))
        .await
        .is_err());
    let wt = WorktreeEngine::ensure_thread_worktree(
        &root,
        engine.paths.worktrees_dir(),
        pid,
        tid,
        ollie_core::WorktreePolicy::IsolatedWorktree,
        Some("main"),
    )
    .await
    .unwrap();
    engine
        .store
        .update_thread_runtime_state(
            tid,
            ThreadRuntimeUpdate {
                worktree_path: Some(Some(wt.workspace_path.display().to_string())),
                worktree_branch: Some(wt.branch),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(
        resolve().await.unwrap(),
        wt.workspace_path.canonicalize().unwrap()
    );
    assert_eq!(binding().unwrap(), wt.workspace_path.canonicalize().unwrap());
    fs::write(wt.workspace_path.join("selected"), "verify").unwrap();
    let preview = engine.preview_land_worktree(tid, "main").await.unwrap();
    let request = ollie_core::LandingRequest {
        target_branch: "main".into(),
        revision: preview.revision,
        selected_paths: vec!["selected".into()],
        commit_message: None,
    };
    assert!(engine
        .prepare_landing_check(pid, &direct.thread_id, &request)
        .await
        .is_err());
    let mut lock = engine.scheduler.exclusive("other").unwrap();
    lock.lock_workspace(&root).unwrap();
    assert!(engine.prepare_landing_check(pid, tid, &request).await.is_err());
    drop(lock);
    let (checked_root, check) = engine.prepare_landing_check(pid, tid, &request).await.unwrap();
    assert_eq!(checked_root, binding().unwrap());
    assert_ne!(check.path(), checked_root);
    assert_eq!(check.tree, preview.diff.head_ref);
    assert_eq!(fs::read_to_string(check.path().join("selected")).unwrap(), "verify");
    // The checkout is independent. Long checks never hold the landing lease.
    drop(engine.scheduler.exclusive(tid).unwrap());
    drop(check);
    run_git(&wt.workspace_path, &["checkout", "--detach"])
        .await
        .unwrap();
    assert!(resolve().await.is_err());
    assert!(engine.prepare_landing_check(pid, tid, &request).await.is_err());
    fs::rename(&wt.workspace_path, tmp.path().join("moved")).unwrap();
    assert!(resolve().await.is_err());
}
