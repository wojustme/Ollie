#[path = "coordination_tests.rs"]
mod coordination_tests;
#[path = "external_tests.rs"]
mod external_tests;
#[path = "action_tests.rs"]
mod action_tests;
#[path = "input_tests.rs"]
mod input_tests;
#[path = "memory_tests.rs"]
mod memory_tests;
#[path = "prototype_tests.rs"]
mod prototype_tests;

use super::*;
use crate::{
    llm::runner::tests::{mock_endpoint, sse, text, DONE, KEY, USAGE},
    tests::{make_test_engine, MockHostBridge},
};
use ollie_core::{
    ContextExecutionMode, CreateProjectInput, CreateThreadInput, EngineEvent, QueueEntry,
    QueueMutation, SendMessageInput, ThreadRecord, TurnRecord, TurnStatus, WorktreePolicy,
};
use serde_json::json;

fn response(answer: &str) -> String {
    sse(&format!("{}{USAGE}{DONE}", text(answer)))
}

#[test]
fn mock_credential_roundtrip() {
    let mut p = LlmConfig::default().providers.remove(0);
    p.version = Uuid::new_v4().to_string();
    assert!(SystemVault::entry(&p)
        .unwrap()
        .get_credential()
        .is::<keyring::mock::MockCredential>());
    SystemVault.write(&p, KEY).unwrap();
    let result = SystemVault.read(&p);
    let mut changed = p.clone();
    changed.url = "https://other.invalid/v1".into();
    let wrong_address = SystemVault.read(&changed);
    SystemVault.remove(&p).unwrap();
    assert_eq!(result.unwrap(), KEY);
    assert!(wrong_address.is_err());
    assert!(SystemVault.read(&p).is_err());
}

async fn mock(responses: Vec<String>) -> (Target, tokio::task::JoinHandle<Vec<serde_json::Value>>) {
    mock_endpoint(
        LlmProtocol::OpenaiCompletions,
        Some("deepseek-flash"),
        responses,
    )
    .await
}

// Test builds use a loopback HTTP fixture and an in-memory credential vault.
pub(super) fn is_mock_deepseek(p: &LlmProvider) -> bool {
    p.id == DEEPSEEK_PROVIDER_ID
        && p.name == "DeepSeek"
        && p.protocol == LlmProtocol::OpenaiCompletions
        && p.url
            .strip_prefix("http://127.0.0.1:")
            .is_some_and(|port| port.parse::<u16>().is_ok())
}

fn deepseek(config: &LlmConfig) -> &LlmProvider {
    config
        .providers
        .iter()
        .find(|p| p.id == DEEPSEEK_PROVIDER_ID)
        .unwrap()
}

fn provider(target: Target) -> LlmProvider {
    LlmProvider {
        url: target.url,
        protocol: target.protocol,
        models: vec![target.model],
        ..deepseek(&LlmConfig::default()).clone()
    }
}

async fn verify(engine: &Arc<OllieEngine>, p: &LlmProvider) -> String {
    engine
        .test_llm_connection(p.clone(), Some(KEY.into()), p.models[0].id.clone())
        .await
        .unwrap()
}

async fn connect(engine: &Arc<OllieEngine>, target: Target) -> LlmConfig {
    let p = provider(target);
    let ticket = verify(engine, &p).await;
    engine
        .save_llm_provider(p, Some(KEY.into()), Some(ticket))
        .await
        .unwrap()
}

#[tokio::test]
async fn test_engines_do_not_share_saved_api_keys() {
    let (_tmp, engine, _) = make_test_engine();
    let (target, server) = mock(vec![response("OK"), response("OK")]).await;
    let config = connect(&engine, target).await;
    let (provider, model) = config.resolve(&config.primary).unwrap();
    engine
        .test_llm_connection(provider.clone(), None, model.id.clone())
        .await
        .unwrap();
    assert_eq!(server.await.unwrap().len(), 2);

    // Copying settings must not give a fresh test engine access to the key.
    let (_other_tmp, other, _) = make_test_engine();
    other.store.save_llm_config(&config).unwrap();
    assert!(other.llm_target(config.primary, false).await.is_err());
}

fn direct(engine: &OllieEngine) -> ThreadRecord {
    engine
        .create_thread(CreateThreadInput {
            agent_id: Some("ollie".into()),
            ..Default::default()
        })
        .unwrap()
}

fn message(t: &ThreadRecord, prompt: &str) -> SendMessageInput {
    SendMessageInput {
        thread_id: t.thread_id.clone(),
        prompt: prompt.into(),
        ..Default::default()
    }
}

async fn finish(bridge: &MockHostBridge, turn: &TurnRecord) -> TurnRecord {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let found = bridge.events.lock().iter().find_map(|event| match event {
                EngineEvent::TurnFinished { turn: done } if done.turn_id == turn.turn_id => {
                    Some(done.clone())
                }
                _ => None,
            });
            if let Some(done) = found {
                return done;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap()
}

#[test]
fn preset_endpoints_are_fixed() {
    for preset in LlmConfig::default().providers {
        validate(&preset).unwrap();
        for url in [
            "https://company.example/v1/",
            "https://key@example.org",
            "http://localhost",
            "https://api.deepseek.com?key=bad",
            "https://api.deepseek.com/#frag",
        ] {
            let mut moved = preset.clone();
            moved.url = url.into();
            assert!(validate(&moved).is_err());
        }
        for protocol in [
            LlmProtocol::OpenaiCompletions,
            LlmProtocol::OpenaiResponses,
            LlmProtocol::AnthropicMessages,
            LlmProtocol::GoogleGenerativeAi,
        ] {
            let mut switched = preset.clone();
            switched.protocol = protocol;
            assert_eq!(
                validate(&switched).is_ok(),
                protocol == preset.protocol,
                "{} {protocol:?}",
                preset.id
            );
        }
    }
}

#[tokio::test]
async fn legacy_providers_cannot_be_used_or_reactivated() {
    let (_tmp, engine, _) = make_test_engine();
    let mut config = LlmConfig::default();
    for id in ["openai", "anthropic", "google", &Uuid::new_v4().to_string()] {
        let mut legacy = deepseek(&config).clone();
        legacy.id = id.into();
        legacy.version = "legacy".into();
        legacy.connected = true;
        legacy.url = "http://127.0.0.1:1".into();
        legacy.models.truncate(1);
        legacy.models[0].efforts = vec!["high".into()];
        config.primary = legacy.model_key(&legacy.models[0]);
        config.reasoning_effort = Some("high".into());
        config.providers.push(legacy.clone());
        engine.store.save_llm_config(&config).unwrap();
        engine.llm.vault.write(&legacy, KEY).unwrap();
        assert_eq!(engine.get_llm_config().unwrap(), LlmConfig::default());
        assert!(engine
            .llm_target(config.primary.clone(), false)
            .await
            .is_err());
        assert!(engine
            .set_llm_defaults(config.primary.clone(), None)
            .await
            .is_err());
        // A network error would mean the unsupported provider reached the transport.
        assert!(matches!(
            engine
                .list_llm_models(legacy.clone(), Some(KEY.into()))
                .await,
            Err(OllieError::InvalidInput(_))
        ));
        assert!(matches!(
            engine
                .test_llm_connection(
                    legacy.clone(),
                    Some(KEY.into()),
                    legacy.models[0].id.clone()
                )
                .await,
            Err(OllieError::InvalidInput(_))
        ));
        assert!(engine
            .save_llm_provider(legacy.clone(), None, None)
            .await
            .is_err());
        assert!(engine.disconnect_llm_provider(id.into()).await.is_err());
        assert_eq!(engine.llm.vault.read(&legacy).unwrap(), KEY);
    }
    // Seed the conversation and its outbox as they existed before the upgrade.
    let thread = engine
        .store
        .create_thread(CreateThreadInput {
            agent_id: Some("ollie".into()),
            model_id: Some(config.primary.clone()),
            ..Default::default()
        })
        .unwrap();
    let id = &thread.thread_id;
    assert!(engine
        .mutate_message_queue(id, queued_message(&thread))
        .is_err());
    engine
        .store
        .mutate_message_queue(id, queued_message(&thread))
        .unwrap();
    let (target, server) = mock(vec![response("OK")]).await;
    let active = connect(&engine, target).await;
    assert_eq!(active.providers.len(), 2);
    assert_eq!(
        active.resolve(&active.primary).unwrap().0.id,
        DEEPSEEK_PROVIDER_ID
    );
    assert!(active.reasoning_effort.is_none());
    let err = engine.send_queued_message(id, "queued").await.unwrap_err();
    assert!(err.to_string().contains(STALE));
    let pending = engine.store.queued_message(id, "queued").unwrap();
    assert_eq!(pending.input.model_id, Some(Some(config.primary)));
    assert!(engine.queue_receipt(id, "queued").unwrap().is_none());
    assert_eq!(server.await.unwrap().len(), 1);
}

#[tokio::test]
async fn switching_protocol_requires_a_new_verified_key_and_invalidates_old_targets() {
    let (_tmp, engine, _) = make_test_engine();
    let (target, server) = mock(vec![response("OK")]).await;
    let mut saved = provider(target);
    saved.connected = true;
    saved.version = Uuid::new_v4().to_string();
    saved.protocol = LlmProtocol::AnthropicMessages;
    let mock_url = std::mem::replace(
        &mut saved.url,
        ollie_core::DEEPSEEK_ANTHROPIC_BASE_URL.into(),
    );
    let primary = saved.model_key(&saved.models[0]);
    let mut config = LlmConfig {
        primary: primary.clone(),
        ..Default::default()
    };
    config.providers[0] = saved.clone();
    engine.store.save_llm_config(&config).unwrap();
    engine.llm.vault.write(&saved, "old-key").unwrap();
    let mut draft = saved.clone();
    draft.protocol = LlmProtocol::OpenaiCompletions;
    draft.url = mock_url;
    let p0_id = format!("{}\0{}\0{}", draft.version, draft.id, draft.url);
    assert_eq!(
        credential_id(&draft),
        hex::encode(Sha256::digest(p0_id.as_bytes()))
    );
    assert_ne!(credential_id(&saved), credential_id(&draft));
    assert!(engine.list_llm_models(draft.clone(), None).await.is_err());
    assert!(engine
        .test_llm_connection(draft.clone(), None, draft.models[0].id.clone())
        .await
        .is_err());
    assert!(engine
        .save_llm_provider(draft.clone(), None, None)
        .await
        .is_err());
    assert!(engine
        .save_llm_provider(draft.clone(), Some(KEY.into()), None)
        .await
        .is_err());
    let ticket = verify(&engine, &draft).await;
    assert!(engine
        .save_llm_provider(saved.clone(), Some(KEY.into()), Some(ticket.clone()))
        .await
        .is_err());
    let updated = engine
        .save_llm_provider(draft, Some(KEY.into()), Some(ticket))
        .await
        .unwrap();
    let current = deepseek(&updated);
    assert_ne!(current.version, saved.version);
    assert!(engine.llm.vault.read(&saved).is_err());
    assert_eq!(engine.llm.vault.read(current).unwrap(), KEY);
    assert!(updated.primary.is_empty());
    assert!(engine.llm_target(primary, false).await.is_err());
    assert_eq!(server.await.unwrap().len(), 1);
}

#[tokio::test]
async fn default_effort_tracks_the_selected_models_capabilities() {
    let (_tmp, engine, _) = make_test_engine();
    let (mut target, server) = mock(vec![response("OK")]).await;
    target.model.efforts = vec!["low".into(), "high".into()];
    let config = connect(&engine, target).await;
    for level in ["medium", "invalid"] {
        assert!(engine
            .set_llm_defaults(config.primary.clone(), Some(level.into()))
            .await
            .is_err());
    }
    assert!(engine
        .set_llm_defaults(String::new(), Some("low".into()))
        .await
        .is_err());
    let updated = engine
        .set_llm_defaults(config.primary.clone(), Some("high".into()))
        .await
        .unwrap();
    assert_eq!(updated.reasoning_effort.as_deref(), Some("high"));
    let mut p = deepseek(&updated).clone();
    for level in ["invalid", "low"] {
        p.models[0].efforts = vec!["low".into(), level.into()];
        assert!(engine
            .save_llm_provider(p.clone(), None, None)
            .await
            .is_err());
    }
    p.models[0].efforts = vec!["low".into()];
    let updated = engine
        .save_llm_provider(p.clone(), None, None)
        .await
        .unwrap();
    assert_eq!(updated.primary, config.primary);
    assert_eq!(updated.reasoning_effort, None);
    engine
        .set_llm_defaults(config.primary, Some("low".into()))
        .await
        .unwrap();
    p.models[0].enabled = false;
    let disabled = engine.save_llm_provider(p, None, None).await.unwrap();
    assert!(disabled.primary.is_empty());
    assert_eq!(disabled.reasoning_effort, None);
    server.await.unwrap();
}

#[tokio::test]
async fn verification_binds_configuration_and_credential_and_rotation_is_fail_closed() {
    let (_tmp, engine, _) = make_test_engine();
    let (target, server) = mock(vec![response("OK"), response("OK")]).await;
    let p = provider(target);
    let ticket = verify(&engine, &p).await;
    let mut changed = p.clone();
    changed.url.push_str("/elsewhere");
    for (candidate, key) in [(&changed, KEY), (&p, "different")] {
        assert!(engine
            .save_llm_provider(candidate.clone(), Some(key.into()), Some(ticket.clone()))
            .await
            .is_err());
    }
    assert_eq!(engine.store.llm_config().unwrap(), LlmConfig::default());
    let config = engine
        .save_llm_provider(p, Some(KEY.into()), Some(ticket))
        .await
        .unwrap();
    let p = deepseek(&config).clone();
    assert!(p.connected);
    assert!(!config.primary.is_empty());
    assert!(!serde_json::to_string(&config).unwrap().contains(KEY));
    let mut moved = p.clone();
    moved.url.push_str("/different");
    assert!(engine.list_llm_models(moved.clone(), None).await.is_err());
    assert!(engine
        .test_llm_connection(moved.clone(), None, moved.models[0].id.clone())
        .await
        .is_err());
    assert!(engine.save_llm_provider(moved, None, None).await.is_err());
    let ticket = verify(&engine, &p).await;
    engine
        .llm
        .vault
        .fail_write
        .store(true, std::sync::atomic::Ordering::Relaxed);
    assert!(engine
        .save_llm_provider(p.clone(), Some(KEY.into()), Some(ticket.clone()))
        .await
        .is_err());
    assert_eq!(engine.get_llm_config().unwrap(), config);
    assert_eq!(engine.llm.vault.read(&p).unwrap(), KEY);
    engine
        .llm
        .vault
        .fail_write
        .store(false, std::sync::atomic::Ordering::Relaxed);
    let updated = engine
        .save_llm_provider(p.clone(), Some(KEY.into()), Some(ticket))
        .await
        .unwrap();
    assert!(updated.primary.is_empty());
    assert_ne!(p.version, deepseek(&updated).version);
    assert!(engine.llm.vault.read(&p).is_err());
    assert!(engine.llm_target(config.primary, false).await.is_err());
    let disconnected = engine.disconnect_llm_provider(p.id.clone()).await.unwrap();
    assert_eq!(deepseek(&disconnected).models, p.models);
    assert!(!deepseek(&disconnected).connected);
    assert!(engine.llm.vault.entries.lock().is_empty());
    assert_eq!(server.await.unwrap().len(), 2);
}

#[tokio::test]
async fn direct_chat_replays_only_visible_prefix_and_does_not_require_a_cli() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (mut target, server) = mock(vec![
        response("OK"),
        response("一"),
        response("旧回答"),
        response("新回答"),
    ])
    .await;
    target.model.tools = false;
    let config = connect(&engine, target).await;
    let t = direct(&engine);
    assert_eq!(t.active_model_id.as_ref(), Some(&config.primary));
    let mut read = message(&t, "No project");
    read.allow_project_read = true;
    assert!(engine.send_message(read).await.is_err());
    let mut review = message(&t, "No review");
    review.auto_review = true;
    assert!(engine.send_message(review).await.is_err());
    let first = engine.send_message(message(&t, "第一问")).await.unwrap();
    assert_eq!(first.seq, 1);
    let mut done = finish(&bridge, &first).await;
    assert_eq!(done.status, TurnStatus::Completed);
    assert_eq!(done.assistant_text, "一");
    assert_eq!(done.context_mode, ContextExecutionMode::ReplayFolded);
    assert_eq!(done.usage.as_ref().unwrap().output_tokens, 3);
    done.reasoning_text = "private deliberation".into();
    engine.store.update_turn(&done).unwrap();
    let next = engine.send_message(message(&t, "旧问题")).await.unwrap();
    finish(&bridge, &next).await;
    let mut edit = message(&t, "新问题");
    edit.edit_from_seq = Some(2);
    let edited = engine.send_message(edit).await.unwrap();
    assert_eq!(finish(&bridge, &edited).await.assistant_text, "新回答");
    let bodies = server.await.unwrap();
    assert_eq!(bodies[0]["messages"].as_array().unwrap().len(), 1);
    assert_eq!(
        bodies[2]["messages"][2],
        json!({"role":"assistant","content":"一"})
    );
    assert_eq!(bodies[3]["messages"][3]["content"], "新问题");
    for s in ["旧问题", "旧回答", "private deliberation"] {
        assert!(!bodies[3].to_string().contains(s));
    }
    assert!(bodies.iter().all(|v| v.get("tools").is_none()));
    assert!(engine
        .store
        .get_thread(&t.thread_id)
        .unwrap()
        .native_session_id
        .is_none());
    let events = bridge.events.lock();
    assert!(!serde_json::to_string(&*events).unwrap().contains(KEY));
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e, EngineEvent::TurnFinished { .. }))
            .count(),
        3
    );
}

#[tokio::test]
async fn project_reads_are_per_message_and_tool_results_are_not_in_future_history() {
    check_project_reads(WorktreePolicy::SharedInPlace).await;
}

#[tokio::test]
async fn isolated_project_never_sends_uncommitted_files_from_the_main_checkout() {
    check_project_reads(WorktreePolicy::IsolatedWorktree).await;
}

async fn check_project_reads(policy: WorktreePolicy) {
    let (tmp, engine, bridge) = make_test_engine();
    let tool = json!({"choices":[{
        "index": 0,
        "delta": {"tool_calls":[{
            "id": "r1", "index": 0, "type": "function",
            "function": {"name": "ollie_tool_read_file", "arguments": json!({"path": "demo.txt"}).to_string()}
        }]},
        "finish_reason": "tool_calls"
    }]});
    let (target, server) = mock(vec![
        response("OK"),
        sse(&format!("data: {tool}\n\n{DONE}")),
        response("demo.txt:1"),
        response("Done"),
    ])
    .await;
    connect(&engine, target).await;
    let root = tmp.path().join("repo");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("demo.txt"), "unique-tool-result").unwrap();
    if policy == WorktreePolicy::IsolatedWorktree {
        for args in [
            vec!["init", "-b", "main"],
            vec!["config", "user.name", "test"],
            vec!["config", "user.email", "test@example.invalid"],
            vec!["config", "commit.gpgsign", "false"],
            vec!["add", "demo.txt"],
            vec!["commit", "-m", "base"],
        ] {
            ollie_workspace::run_git(&root, &args).await.unwrap();
        }
        std::fs::write(root.join("demo.txt"), "private-working-copy").unwrap();
    }
    let before = std::fs::read(root.join("demo.txt")).unwrap();
    let project = engine
        .create_project(CreateProjectInput {
            name: "Test".into(),
            repo_root_path: root.to_string_lossy().into(),
            default_agent_id: Some("ollie".into()),
            worktree_policy: Some(policy),
            system_prompt: Some("Project guidelines".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    let t = engine
        .create_thread(CreateThreadInput {
            project_id: Some(project.project_id),
            ..Default::default()
        })
        .unwrap();
    let mut input = message(&t, "Show me the file");
    input.allow_project_read = true;
    let first = engine.send_message(input).await.unwrap();
    let done = finish(&bridge, &first).await;
    assert_eq!(
        done.status,
        TurnStatus::Completed,
        "{:?}",
        done.error_message
    );
    assert_eq!(done.footprint.as_ref().unwrap().files_read, ["demo.txt"]);
    assert!(!serde_json::to_string(&done)
        .unwrap()
        .contains("unique-tool-result"));
    let second = engine.send_message(message(&t, "Next")).await.unwrap();
    finish(&bridge, &second).await;
    let bodies = server.await.unwrap();
    assert_eq!(bodies[1]["tools"].as_array().unwrap().len(), 2);
    assert!(bodies[1].to_string().contains("Project guidelines"));
    assert!(bodies[2].to_string().contains("unique-tool-result"));
    assert!(!bodies[3].to_string().contains("unique-tool-result"));
    let next_tools = bodies[3]["tools"].to_string();
    assert!(!next_tools.contains("ollie_tool_list_files") && !next_tools.contains("ollie_tool_read_file"));
    assert!(next_tools.contains("ollie_tool_web_search") && next_tools.contains("ollie_tool_web_fetch"));
    assert!(bodies
        .iter()
        .all(|body| !body.to_string().contains("private-working-copy")));
    assert_eq!(std::fs::read(root.join("demo.txt")).unwrap(), before);
}

fn queued_message(t: &ThreadRecord) -> QueueMutation {
    let entry = QueueEntry {
        request_id: "queued".into(),
        input: SendMessageInput {
            agent_id: Some("ollie".into()),
            model_id: Some(t.active_model_id.clone()),
            execution_mode: Some(t.execution_mode),
            ..message(t, "queued")
        },
        history_epoch: t.history_epoch,
        project_id: None,
        worktree_path: None,
        worktree_branch: None,
        repo_root_path: None,
        worktree_policy: None,
        default_branch: None,
        ssh_identity: None,
        uncertain: false,
    };
    QueueMutation::Add {
        entry,
        front: false,
    }
}

fn enqueue(engine: &OllieEngine, t: &ThreadRecord) {
    engine
        .mutate_message_queue(&t.thread_id, queued_message(t))
        .unwrap();
}

#[tokio::test]
async fn desktop_default_applies_to_new_chats_and_disabling_keeps_queued_input() {
    let (_tmp, engine, _) = make_test_engine();
    let (target, server) = mock(vec![response("OK")]).await;
    let config = connect(&engine, target).await;
    assert_eq!(server.await.unwrap().len(), 1);
    let mut settings = engine.store.get_settings().unwrap();
    settings.default_agent_id = "ollie".into();
    engine.update_settings(settings.clone()).unwrap();
    let first = engine.create_thread(Default::default()).unwrap();
    assert_eq!(first.active_agent_id, "ollie");
    assert_eq!(
        first.active_model_id.as_deref(),
        Some(config.primary.as_str())
    );
    enqueue(&engine, &first);

    settings.default_agent_id = "codex".into();
    let cli = settings.agent_overrides.entry("codex".into()).or_default();
    cli.default_model_id = Some("fixture".into());
    cli.default_reasoning_effort = Some("high".into());
    settings
        .agent_overrides
        .entry("ollie".into())
        .or_default()
        .enabled = false;
    engine.update_settings(settings).unwrap();
    let second = engine.create_thread(Default::default()).unwrap();
    assert_eq!(second.active_agent_id, "codex");
    assert_eq!(second.active_model_id.as_deref(), Some("fixture"));
    assert_eq!(second.reasoning_effort.as_deref(), Some("high"));
    let explicit = engine
        .create_thread(CreateThreadInput {
            agent_id: Some("codex".into()),
            model_id: Some("other".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(explicit.active_model_id.as_deref(), Some("other"));
    assert!(explicit.reasoning_effort.is_none());

    let id = &first.thread_id;
    let error = engine.send_queued_message(id, "queued").await.unwrap_err();
    assert!(error.to_string().contains("disabled"));
    assert!(engine
        .mutate_message_queue(id, queued_message(&first))
        .unwrap_err()
        .to_string()
        .contains("disabled"));
    assert_eq!(
        engine.store.get_thread(id).unwrap().active_agent_id,
        "ollie"
    );
    assert_eq!(engine.list_pending_messages(Some(id)).unwrap().len(), 1);
}

#[tokio::test]
async fn oversized_prompt_edit_keeps_original_turn_and_later_history() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (mut target, server) = mock(vec![
        response("OK"),
        response("one"),
        response("two"),
        response("three"),
    ])
    .await;
    target.model.context = 1024;
    target.model.tools = false;
    connect(&engine, target).await;
    let t = direct(&engine);
    for question in ["first", "second", "third"] {
        let turn = engine.send_message(message(&t, question)).await.unwrap();
        assert_eq!(finish(&bridge, &turn).await.status, TurnStatus::Completed);
    }
    assert_eq!(server.await.unwrap().len(), 4);
    let history = || {
        engine
            .store
            .list_turns_page(&t.thread_id, None, 10)
            .unwrap()
    };
    let before = history();
    assert_eq!(before.len(), 3);
    let mut edit = message(&t, &"大".repeat(1500));
    edit.edit_from_seq = Some(2);
    let result = engine.send_message(edit).await;
    if let Ok(turn) = &result {
        finish(&bridge, turn).await;
    }

    let after = history();
    assert_eq!(
        after.len(),
        before.len(),
        "a rejected edit truncated history"
    );
    assert_eq!(json!(after), json!(before));
    assert_eq!(
        engine.store.get_thread(&t.thread_id).unwrap().history_epoch,
        t.history_epoch
    );
    assert!(
        result.is_err(),
        "reject oversized edits before starting a turn"
    );
}

#[tokio::test]
async fn oversized_prompt_stays_queued_without_a_receipt() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (mut target, server) = mock(vec![response("OK")]).await;
    target.model.context = 1024;
    connect(&engine, target).await;
    assert_eq!(server.await.unwrap().len(), 1);
    let t = direct(&engine);
    enqueue(&engine, &t);
    // Seed an already persisted entry independently of checks in the composer.
    let pending = || engine.list_pending_messages(Some(&t.thread_id)).unwrap();
    let mut entry = pending().pop().unwrap();
    entry.input.prompt = "大".repeat(1500);
    engine
        .store
        .mutate_message_queue(&t.thread_id, QueueMutation::Replace { entry })
        .unwrap();
    let before = pending();
    assert_eq!(before.len(), 1);
    let result = engine.send_queued_message(&t.thread_id, "queued").await;
    if let Ok(turn) = &result {
        finish(&bridge, turn).await;
    }

    let after = pending();
    assert_eq!(after.len(), 1, "a rejected send consumed the pending entry");
    assert_eq!(json!(after), json!(before));
    assert!(engine
        .queue_receipt(&t.thread_id, "queued")
        .unwrap()
        .is_none());
    assert_eq!(engine.store.next_turn_seq(&t.thread_id).unwrap(), 1);
    assert!(
        result.is_err(),
        "reject oversized sends before starting a turn"
    );
}

#[tokio::test]
async fn restart_keeps_the_pinned_target_and_queued_sends_are_idempotent() {
    let (tmp, _unused, bridge) = make_test_engine();
    let open = || {
        let paths = ollie_core::OlliePaths::new(tmp.path());
        let db = ollie_storage::OllieStore::open(&paths.db_path()).unwrap();
        OllieEngine::new(
            paths,
            Arc::new(db),
            Arc::new(ollie_agents::AgentRuntime::new()),
            Arc::new(crate::KeepAwakeController::new_simulated(
                ollie_core::KeepAwakeMode::Off,
            )),
            bridge.clone(),
        )
    };
    let (target, server) = mock(vec![
        response("OK"),
        response("remember"),
        response("continued"),
    ])
    .await;
    let engine = open();
    let config = connect(&engine, target).await;
    let t = direct(&engine);
    let first = engine.send_message(message(&t, "start")).await.unwrap();
    finish(&bridge, &first).await;
    enqueue(&engine, &t);
    engine.set_llm_defaults(String::new(), None).await.unwrap();
    drop(engine);
    let engine = open();
    // The test vault is per-engine. Restore its one test entry explicitly.
    engine.llm.vault.write(deepseek(&config), KEY).unwrap();
    assert!(engine.get_llm_config().unwrap().primary.is_empty());
    assert_eq!(engine.list_pending_messages(None).unwrap().len(), 1);
    let next = engine
        .send_queued_message(&t.thread_id, "queued")
        .await
        .unwrap();
    assert_eq!(finish(&bridge, &next).await.assistant_text, "continued");
    assert_eq!(next.model_id, t.active_model_id);
    let receipt = engine
        .send_queued_message(&t.thread_id, "queued")
        .await
        .unwrap();
    assert_eq!(receipt.turn_id, next.turn_id);
    assert!(engine.list_pending_messages(None).unwrap().is_empty());
    let bodies = server.await.unwrap();
    let last_text = bodies[2]["messages"].to_string();
    assert!(last_text.contains("remember"));
    assert!(last_text.contains("queued"));
    assert!(last_text.find("remember").unwrap() < last_text.find("queued").unwrap());
}

#[tokio::test]
async fn stale_provider_does_not_consume_or_redirect_outbox() {
    let (_tmp, engine, _) = make_test_engine();
    let (target, server) = mock(vec![response("OK")]).await;
    let config = connect(&engine, target).await;
    let t = direct(&engine);
    enqueue(&engine, &t);
    engine
        .disconnect_llm_provider(deepseek(&config).id.clone())
        .await
        .unwrap();
    let err = engine
        .send_queued_message(&t.thread_id, "queued")
        .await
        .unwrap_err();
    assert!(err.to_string().contains(STALE));
    assert!(engine
        .queue_receipt(&t.thread_id, "queued")
        .unwrap()
        .is_none());
    assert_eq!(
        engine
            .list_pending_messages(Some(&t.thread_id))
            .unwrap()
            .len(),
        1
    );
    assert_eq!(engine.store.next_turn_seq(&t.thread_id).unwrap(), 1);
    server.await.unwrap();
}

#[tokio::test]
async fn cancel_preserves_partial_answer_and_releases_the_slot() {
    let (_tmp, engine, bridge) = make_test_engine();
    let partial = sse(
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"partial\"}}]}\n\n: waiting\n\n",
    );
    let (target, server) = mock(vec![response("OK"), partial, response("next")]).await;
    connect(&engine, target).await;
    let t = direct(&engine);
    let first = engine.send_message(message(&t, "Start")).await.unwrap();
    tokio::time::timeout(Duration::from_secs(4), async {
        while !bridge
            .events
            .lock()
            .iter()
            .any(|e| matches!(e, EngineEvent::TurnDelta{text_delta:Some(s),..} if s=="partial"))
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert!(engine
        .steer_turn(&t.thread_id, "stop".into())
        .await
        .is_err());
    engine.cancel_turn(&t.thread_id).unwrap();
    assert_eq!(finish(&bridge, &first).await.status, TurnStatus::Cancelled);
    assert_eq!(
        engine
            .store
            .get_turn(&first.turn_id)
            .unwrap()
            .assistant_text,
        "partial"
    );
    let next = engine.send_message(message(&t, "Next")).await.unwrap();
    assert_eq!(finish(&bridge, &next).await.status, TurnStatus::Completed);
    server.await.unwrap();
}

// Issue the same receipt as the probe, without calling a live API in tests.
fn probe_receipt(engine: &OllieEngine, draft: &LlmProvider) -> String {
    let ticket = Uuid::new_v4().to_string();
    *engine.llm.verified.lock() = Some(Verification {
        ticket: ticket.clone(),
        fingerprint: fingerprint(draft, KEY).unwrap(),
        created: Instant::now(),
    });
    ticket
}

#[tokio::test]
async fn deepseek_protocol_switch_binds_endpoint_ticket_and_new_delivery_target() {
    use ollie_core::LlmProtocol::{AnthropicMessages, OpenaiCompletions};
    let (_tmp, engine, _) = make_test_engine();
    let mut draft = engine
        .get_llm_config()
        .unwrap()
        .providers
        .into_iter()
        .find(|p| p.id == DEEPSEEK_PROVIDER_ID)
        .unwrap();
    let mut previous = None;
    for (format, base) in [
        (OpenaiCompletions, "https://api.deepseek.com"),
        (AnthropicMessages, "https://api.deepseek.com/anthropic/v1"),
        (OpenaiCompletions, "https://api.deepseek.com"),
    ] {
        let prior = draft.clone();
        draft.protocol = format;
        if prior.connected {
            // Changing the wire format alone must never redirect a credential.
            assert!(validate(&draft).is_err());
        }
        draft.url = base.into();
        validate(&draft).unwrap();
        if prior.connected {
            assert!(engine.draft_key(&draft, None).is_err());
            let old_ticket = probe_receipt(&engine, &prior);
            assert!(engine
                .save_llm_provider(draft.clone(), Some(KEY.into()), Some(old_ticket))
                .await
                .is_err());
            assert_eq!(engine.llm.vault.read(&prior).unwrap(), KEY);
        }
        let ticket = probe_receipt(&engine, &draft);
        let config = engine
            .save_llm_provider(draft.clone(), Some(KEY.into()), Some(ticket))
            .await
            .unwrap();
        if let Some(old) = previous {
            assert!(engine.llm_target(old, false).await.is_err());
            assert!(engine.llm.vault.read(&prior).is_err());
        }
        draft = config
            .providers
            .into_iter()
            .find(|p| p.id == DEEPSEEK_PROVIDER_ID)
            .unwrap();
        assert_ne!(prior.version, draft.version);
        assert_eq!(prior.models, draft.models);
        let key = draft.model_key(&draft.models[0]);
        let mut target = engine.llm_target(key.clone(), true).await.unwrap();
        assert!(target.deepseek && target.allow_read && !target.chatgpt);
        assert_eq!(target.protocol, format);
        assert_eq!(target.url, base);
        for effort in ["none", "low", "high", "max"] {
            target.prepare_input(Some(effort), &[]).await.unwrap();
        }
        assert!(target.prepare_input(Some("medium"), &[]).await.is_err());
        previous = Some(key);
    }
}

#[tokio::test]
async fn deepseek_preset_pins_credentials_and_validates_its_own_model_capabilities() {
    let (_tmp, engine, _) = make_test_engine();
    let preset = engine
        .get_llm_config()
        .unwrap()
        .providers
        .into_iter()
        .find(|p| p.id == DEEPSEEK_PROVIDER_ID)
        .unwrap();
    validate(&preset).unwrap();
    let mut bad = preset.clone();
    bad.url = "https://api.deepseek.com.example.org".into();
    assert!(validate(&bad).is_err());
    bad = preset.clone();
    bad.protocol = LlmProtocol::OpenaiResponses;
    assert!(validate(&bad).is_err());
    bad = preset.clone();
    bad.models[1].vision = true;
    assert!(validate(&bad).is_err());
    bad = preset.clone();
    bad.models[0].context += 1;
    assert!(validate(&bad).is_err());
    bad = preset.clone();
    bad.models[1].efforts = vec!["medium".into()];
    assert!(validate(&bad).is_err());
    let mut custom = preset.clone();
    custom.id = Uuid::new_v4().to_string();
    custom.name = "Legacy gateway".into();
    assert!(validate(&custom).is_err());

    // Supply a probe receipt for exactly this draft, with no external API call.
    assert!(engine
        .save_llm_provider(preset.clone(), Some(KEY.into()), None)
        .await
        .is_err());
    let ticket = probe_receipt(&engine, &preset);
    let config = engine
        .save_llm_provider(preset, Some(KEY.into()), Some(ticket))
        .await
        .unwrap();
    let key = config.primary.clone();
    let (p, m) = config.resolve(&key).unwrap();
    assert_eq!(m.id, "deepseek-flash");
    assert!(!serde_json::to_string(&config).unwrap().contains(KEY));
    let target = engine.llm_target(key.clone(), true).await.unwrap();
    assert!(target.deepseek && !target.chatgpt && target.allow_read);
    assert_eq!(target.url, ollie_core::DEEPSEEK_BASE_URL);
    assert_eq!(target.api_key, KEY);
    for level in ["none", "low", "high", "max"] {
        engine
            .set_llm_defaults(key.clone(), Some(level.to_owned()))
            .await
            .unwrap();
    }
    assert!(engine
        .set_llm_defaults(key.clone(), Some("medium".into()))
        .await
        .is_err());
    let cleared = engine.disconnect_llm_provider(p.id.clone()).await.unwrap();
    assert!(cleared.primary.is_empty() && cleared.reasoning_effort.is_none());
    assert!(engine.llm_target(key, false).await.is_err());
}

#[tokio::test]
async fn builtin_fills_large_context_past_ten_turns_and_reports_last_input() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (mut target, server) = mock(vec![response("OK"); 13]).await;
    target.model.context = 1_048_576;
    target.model.tools = false;
    connect(&engine, target).await;
    let t = direct(&engine);
    for n in 1..=12 {
        let prompt = format!("question{n:02}");
        let turn = engine.send_message(message(&t, &prompt)).await.unwrap();
        assert_eq!(finish(&bridge, &turn).await.status, TurnStatus::Completed);
    }
    let bodies = server.await.unwrap();
    let input = bodies[12]["messages"].as_array().unwrap();
    assert_eq!(input.len(), 24);
    assert_eq!(input[1]["content"], "question01");
    assert_eq!(input[23]["content"], "question12");
    let stats = engine.thread_usage(&t.thread_id).unwrap().context.unwrap();
    assert_eq!(stats.model_id, t.active_model_id);
    assert_eq!(stats.input_tokens, 12);
    assert_eq!(stats.cache_read_tokens, 4);
    let usage = stats.builtin.unwrap();
    assert!(!usage.estimated);
    assert_eq!(usage.history_turns, 11);
    assert_eq!(usage.compacted_turns + usage.omitted_turns, 0);
    let other = engine
        .store
        .update_thread(ollie_core::UpdateThreadInput {
            thread_id: t.thread_id.clone(),
            active_model_id: Some(Some("other".into())),
            ..Default::default()
        })
        .unwrap();
    assert!(engine
        .thread_usage(&other.thread_id)
        .unwrap()
        .context
        .is_none());
}

#[tokio::test]
async fn builtin_compacts_in_roles_and_marks_missing_meter_without_modifying_history() {
    let (_tmp, engine, bridge) = make_test_engine();
    let long = format!("first line{}final decision", "问".repeat(1300));
    let (mut target, server) = mock(vec![
        response("OK"),
        response(&long),
        response(&long),
        response("last"),
        sse(&format!("{}{DONE}", text("new answer"))),
    ])
    .await;
    target.model.context = 1024;
    target.model.tools = false;
    connect(&engine, target).await;
    let t = direct(&engine);
    for question in ["q1", "q2", "q3", "q4"] {
        let turn = engine.send_message(message(&t, question)).await.unwrap();
        let mut done = finish(&bridge, &turn).await;
        assert_eq!(done.status, TurnStatus::Completed);
        if done.seq < 4 {
            done.reasoning_text = "private-reasoning".into();
            engine.store.update_turn(&done).unwrap();
        }
    }
    let bodies = server.await.unwrap();
    let sent = &bodies[4]["messages"];
    assert!(!sent.to_string().contains("private-reasoning"));
    assert!(sent.to_string().contains("excerpt"));
    assert!(sent.to_string().contains("final decision"));
    assert_eq!(sent[1]["role"], "user");
    assert_eq!(sent[2]["role"], "assistant");
    assert_eq!(
        engine
            .store
            .turn_at(&t.thread_id, 1)
            .unwrap()
            .assistant_text,
        long
    );
    let context = engine.thread_usage(&t.thread_id).unwrap().context.unwrap();
    assert!((1..=768).contains(&context.input_tokens));
    let stats = context.builtin.unwrap();
    assert!(stats.estimated);
    assert_eq!(stats.history_turns, 1);
    assert!(stats.compacted_turns > 0);
    assert_eq!(stats.compacted_turns + stats.omitted_turns, 2);
    assert!(engine
        .store
        .turn_at(&t.thread_id, 4)
        .unwrap()
        .usage
        .is_none());
}

#[tokio::test]
async fn builtin_v2_git_tool_context_is_per_request_not_cumulative() {
    let (tmp, engine, bridge) = make_test_engine();
    let root = tmp.path().join("repo");
    std::fs::create_dir(&root).unwrap();
    ollie_workspace::run_git(&root, &["init", "-b", "main"])
        .await
        .unwrap();
    std::fs::write(root.join("changed.txt"), "sample").unwrap();
    std::fs::write(root.join(".env.local"), "do not send").unwrap();
    let tool = json!({"choices":[{"index":0, "delta":{"tool_calls":[{
        "id":"git1","index":0,"type":"function","function":{"name":"ollie_tool_git_status","arguments":"{}"}
    }]},"finish_reason":"tool_calls"}]});
    let (target, server) = mock(vec![
        response("OK"),
        sse(&format!("data: {tool}\n\n{USAGE}{DONE}")),
        response("done"),
        response("follow-up"),
    ])
    .await;
    connect(&engine, target).await;
    let project = engine
        .create_project(CreateProjectInput {
            name: "Tools".into(),
            repo_root_path: root.to_string_lossy().into(),
            default_agent_id: Some("ollie".into()),
            worktree_policy: Some(WorktreePolicy::SharedInPlace),
            ..Default::default()
        })
        .await
        .unwrap();
    let t = engine
        .create_thread(CreateThreadInput {
            project_id: Some(project.project_id),
            ..Default::default()
        })
        .unwrap();
    let mut ask = message(&t, "Inspect changes");
    ask.allow_project_read = true;
    ask.project_read_version = Some(2);
    let first = engine.send_message(ask).await.unwrap();
    let done = finish(&bridge, &first).await;
    assert_eq!(done.status, TurnStatus::Completed);
    assert_eq!(
        done.tool_calls[0].status,
        ollie_core::ToolCallStatus::Completed
    );
    assert_eq!(done.usage.unwrap().input_tokens, 24);
    let context = engine.thread_usage(&t.thread_id).unwrap().context.unwrap();
    assert_eq!(context.input_tokens, 12);
    assert_eq!(context.cache_read_tokens, 4);
    let next = engine.send_message(message(&t, "next")).await.unwrap();
    finish(&bridge, &next).await;
    let bodies = server.await.unwrap();
    let body_names: Vec<&str> = bodies[1]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|d| d["function"]["name"].as_str())
        .collect();
    assert_eq!(body_names[5], "ollie_tool_update_plan");
    for expected in [
        "ollie_tool_list_files",
        "ollie_tool_git_diff",
        "ollie_tool_web_search",
        "ollie_tool_web_fetch",
        "ollie_tool_browser_tabs",
        "ollie_tool_list_prototypes",
        "ollie_tool_read_prototype",
        "ollie_tool_publish_prototype",
        "ollie_tool_patch_prototype",
    ] {
        assert!(body_names.contains(&expected), "missing {expected} in {body_names:?}");
    }
    assert!(bodies[2].to_string().contains("changed.txt"));
    assert!(!bodies[2].to_string().contains(".env.local"));
    let next_tools = bodies[3]["tools"].to_string();
    assert!(!next_tools.contains("ollie_tool_list_files") && !next_tools.contains("ollie_tool_git_diff"));
    assert!(next_tools.contains("ollie_tool_web_search") && next_tools.contains("ollie_tool_web_fetch"));
    assert!(!bodies[3].to_string().contains("changed.txt"));
}

#[tokio::test]
async fn builtin_bounds_a_large_single_exchange_and_skips_blank_replies_in_omitted_count() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (mut target, server) = mock(vec![response("OK"); 5]).await;
    target.model.context = 1024;
    target.model.tools = false;
    connect(&engine, target).await;
    let t = direct(&engine);
    for question in ["omit me", "blank", "large", "next"] {
        let turn = engine.send_message(message(&t, question)).await.unwrap();
        let mut done = finish(&bridge, &turn).await;
        assert_eq!(done.status, TurnStatus::Completed);
        if question == "blank" {
            done.assistant_text = " \t\n".into();
        } else if question == "large" {
            done.assistant_text = format!("prefix{}suffix", "借".repeat(70_000));
        } else {
            continue;
        }
        engine.store.update_turn(&done).unwrap();
    }
    let bodies = server.await.unwrap();
    let sent = bodies[4]["messages"].to_string();
    assert!(sent.len() < 2048 && sent.contains("prefix") && sent.contains("suffix"));
    assert!(!sent.contains("omit me") && !sent.contains("blank"));
    let stats = engine
        .thread_usage(&t.thread_id)
        .unwrap()
        .context
        .unwrap()
        .builtin
        .unwrap();
    assert_eq!(
        (
            stats.history_turns,
            stats.compacted_turns,
            stats.omitted_turns
        ),
        (0, 1, 1)
    );
}

#[tokio::test]
async fn failed_disconnect_keeps_the_saved_connection_and_allows_retry() {
    let (tmp, _unused, bridge) = make_test_engine();
    let paths = ollie_core::OlliePaths::new(tmp.path());
    let db = paths.db_path();
    let engine = OllieEngine::new(
        paths,
        Arc::new(ollie_storage::OllieStore::open(&db).unwrap()),
        Arc::new(ollie_agents::AgentRuntime::new()),
        Arc::new(crate::KeepAwakeController::new_simulated(
            ollie_core::KeepAwakeMode::Off,
        )),
        bridge,
    );
    let (target, server) = mock(vec![response("OK")]).await;
    let original = connect(&engine, target).await;
    server.await.unwrap();
    let saved = deepseek(&original);
    let conn = rusqlite::Connection::open(&db).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER reject_disconnect BEFORE UPDATE ON settings
         WHEN NEW.key='llm_config_v1' BEGIN SELECT RAISE(ABORT,'write failed'); END;",
    )
    .unwrap();
    assert!(engine
        .disconnect_llm_provider(saved.id.clone())
        .await
        .is_err());
    assert_eq!(engine.get_llm_config().unwrap(), original);
    assert_eq!(engine.llm.vault.read(saved).unwrap(), KEY);
    conn.execute_batch("DROP TRIGGER reject_disconnect")
        .unwrap();
    let fail = &engine.llm.vault.fail_remove;
    fail.store(true, std::sync::atomic::Ordering::Relaxed);
    assert!(engine
        .disconnect_llm_provider(saved.id.clone())
        .await
        .is_err());
    assert_eq!(engine.get_llm_config().unwrap(), original);
    assert_eq!(engine.llm.vault.read(saved).unwrap(), KEY);
    fail.store(false, std::sync::atomic::Ordering::Relaxed);
    engine
        .disconnect_llm_provider(saved.id.clone())
        .await
        .unwrap();
    assert!(engine.llm.vault.read(saved).is_err());
}
