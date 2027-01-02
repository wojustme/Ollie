//! Comprehensive unit and mock-CLI integration tests for `ollie-agents`.

use async_trait::async_trait;
use ollie_agents::doctor::run_doctor_for_manifests;
use ollie_agents::manifest::{
    build_sanitized_env, builtin_manifest, builtin_manifests, enrich_path_for_dirs,
    manifest_from_custom,
};
use ollie_agents::protocol::acp::{
    extract_acp_config_catalog, format_acp_permission_response, map_execution_mode_to_acp,
};
use ollie_agents::protocol::claude::{
    build_claude_spawn_args, extract_claude_model_from_line, format_claude_permission_response,
    format_claude_question_response, normalize_claude_permission_mode,
};
use ollie_agents::protocol::codex::{
    map_execution_mode_to_codex, map_inference_speed_to_codex_service_tier,
    normalize_codex_service_tier_to_speed, parse_codex_model_list_response,
};
use ollie_agents::protocol::normalizer::{parse_protocol_line, ParsedProtocolEvent};
use ollie_agents::protocol::{
    is_rate_limit_message, ActivityWatchdog, AgentRuntimeEvent, AgentTurnRequest,
    ApprovalOptionHint, ApprovalOptionKind, ApprovalPrompt, AutoAllowPermissionGate,
    CancelQuestionGate, FailClosedPermissionGate, PermissionGate, QuestionGate, QuestionPrompt,
    TurnAccumulator, TurnOutcomeStatus,
};
use ollie_agents::AgentRuntime;
use ollie_core::{
    AgentExecutionMode, AgentProtocolKind, ApprovalDecision, AttachmentRef, ByosAccount,
    CustomAgentConfig, PlanItemStatus, ToolCallStatus,
};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

// ---------------------------------------------------------------------------
// 1. Environment Sanitization & BYOS Isolation Tests
// ---------------------------------------------------------------------------

#[test]
fn env_allowlist_strips_unrelated_secrets_and_preserves_home_with_byos() {
    let codex = builtin_manifest("codex").expect("codex manifest");
    let mut host = BTreeMap::new();
    host.insert("PATH".to_string(), "/usr/bin:/bin".to_string());
    host.insert("HOME".to_string(), "/Users/tester".to_string());
    host.insert("USERPROFILE".to_string(), "C:\\Users\\tester".to_string());
    host.insert("HTTP_PROXY".to_string(), "http://127.0.0.1:7890".to_string());
    host.insert("OPENAI_API_KEY".to_string(), "sk-host-openai".to_string());
    // Unrelated secrets that MUST be stripped:
    host.insert("ANTHROPIC_API_KEY".to_string(), "sk-ant-leak".to_string());
    host.insert("AWS_SECRET_ACCESS_KEY".to_string(), "aws-leak".to_string());
    host.insert("UNRELATED_APP_SECRET".to_string(), "secret-leak".to_string());
    host.insert("DEEPSEEK_API_KEY".to_string(), "ds-leak".to_string());

    let account = ByosAccount {
        account_id: "acct-1".to_string(),
        agent_id: "codex".to_string(),
        label: "Work Codex".to_string(),
        home_dir: "/Users/tester/.ollie/accounts/codex-work".to_string(),
        priority: 1,
        enabled: true,
        cooldown_until: None,
        last_error: None,
        last_used_at: None,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    };

    let mut extra = BTreeMap::new();
    extra.insert("HOME".to_string(), "/evil/home".to_string());
    extra.insert("USERPROFILE".to_string(), "C:\\evil".to_string());
    extra.insert("OLLIE_TRACE_ID".to_string(), "trace-42".to_string());

    let env = build_sanitized_env(
        &codex,
        &host,
        Some(&account),
        Some("sk-keychain-override"),
        Some(&extra),
    );

    // Stripped secrets
    assert!(!env.contains_key("ANTHROPIC_API_KEY"));
    assert!(!env.contains_key("AWS_SECRET_ACCESS_KEY"));
    assert!(!env.contains_key("UNRELATED_APP_SECRET"));
    assert!(!env.contains_key("DEEPSEEK_API_KEY"));

    // Preserved allowlist + never-overridden HOME / USERPROFILE
    assert_eq!(env.get("HOME").map(String::as_str), Some("/Users/tester"));
    assert_eq!(
        env.get("USERPROFILE").map(String::as_str),
        Some("C:\\Users\\tester")
    );
    assert_eq!(
        env.get("HTTP_PROXY").map(String::as_str),
        Some("http://127.0.0.1:7890")
    );

    // BYOS vendor home key set
    assert_eq!(
        env.get("CODEX_HOME").map(String::as_str),
        Some("/Users/tester/.ollie/accounts/codex-work")
    );

    // Secret API key injected into OPENAI_API_KEY
    assert_eq!(
        env.get("OPENAI_API_KEY").map(String::as_str),
        Some("sk-keychain-override")
    );
    assert_eq!(env.get("OLLIE_TRACE_ID").map(String::as_str), Some("trace-42"));

    // PATH enriched
    let path_str = env.get("PATH").expect("PATH present");
    assert!(path_str.contains("/usr/bin"));
    #[cfg(not(windows))]
    {
        assert!(path_str.contains("/opt/homebrew/bin"));
        assert!(path_str.contains("/Users/tester/.local/bin"));
        assert!(path_str.contains("/Users/tester/.cargo/bin"));
        assert!(path_str.contains("/Users/tester/.bun/bin"));
    }
}

#[test]
fn byos_antigravity_sets_gemini_home_and_file_token_storage() {
    let agy = builtin_manifest("antigravity").expect("antigravity manifest");
    let mut host = BTreeMap::new();
    host.insert("HOME".to_string(), "/Users/dev".to_string());
    let account = ByosAccount {
        account_id: "agy-1".to_string(),
        agent_id: "antigravity".to_string(),
        label: "AGY Personal".to_string(),
        home_dir: "/tmp/agy-home-1".to_string(),
        priority: 1,
        enabled: true,
        cooldown_until: None,
        last_error: None,
        last_used_at: None,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    };
    let env = build_sanitized_env(&agy, &host, Some(&account), None, None);
    assert_eq!(
        env.get("GEMINI_CLI_HOME").map(String::as_str),
        Some("/tmp/agy-home-1")
    );
    assert_eq!(
        env.get("AGY_CLI_FORCE_FILE_TOKEN_STORAGE").map(String::as_str),
        Some("1")
    );
    assert_eq!(env.get("HOME").map(String::as_str), Some("/Users/dev"));
}

#[test]
fn enrich_path_deduplicates_entries_and_adds_user_dirs() {
    let home = Path::new("/Users/alice");
    let enriched = enrich_path_for_dirs(Some("/usr/local/bin:/usr/bin"), Some(home), None, None);
    #[cfg(not(windows))]
    {
        let parts: Vec<&str> = enriched.split(':').collect();
        let usr_local_count = parts.iter().filter(|p| **p == "/usr/local/bin").count();
        assert_eq!(usr_local_count, 1, "should not duplicate /usr/local/bin");
        assert!(parts.contains(&"/opt/homebrew/bin"));
        assert!(parts.contains(&"/Users/alice/.local/bin"));
        assert!(parts.contains(&"/Users/alice/.cargo/bin"));
        assert!(parts.contains(&"/Users/alice/.bun/bin"));
    }
    #[cfg(windows)]
    {
        assert!(enriched.contains(".local\\bin"));
    }
}

#[test]
fn builtin_manifests_cover_all_four_agents_and_custom_manifest_works() {
    let all = builtin_manifests();
    let ids: Vec<&str> = all.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(ids, vec!["codex", "claude", "antigravity", "dsh"]);
    for m in &all {
        assert!(!m.fallback_models.is_empty(), "{} missing models", m.id);
        assert!(
            m.fallback_models.iter().any(|md| md.is_default),
            "{} missing default model",
            m.id
        );
        assert!(!m.supported_efforts.is_empty());
    }

    let custom = manifest_from_custom(&CustomAgentConfig {
        agent_id: "my-acp".to_string(),
        display_name: "My ACP".to_string(),
        command: vec!["my-acp".to_string(), "serve".to_string()],
        protocol: AgentProtocolKind::Acp,
        env_allowlist: vec!["MY_ACP_TOKEN".to_string()],
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });
    assert!(custom.custom);
    assert_eq!(custom.dialect_id.as_deref(), Some("generic"));
    assert!(custom.env_allowlist.iter().any(|k| k == "MY_ACP_TOKEN"));
}

// ---------------------------------------------------------------------------
// 2. ACP Dialect Mapping & configOptions Discovery Tests
// ---------------------------------------------------------------------------

#[test]
fn acp_dialect_mode_mapping_and_plan_fallback() {
    let advertised = vec![
        "default".to_string(),
        "acceptEdits".to_string(),
        "yolo".to_string(),
    ];

    let agy_auto = map_execution_mode_to_acp(
        Some("antigravity"),
        AgentExecutionMode::Auto,
        Some(&advertised),
    );
    assert_eq!(agy_auto.native_mode.as_deref(), Some("acceptEdits"));
    assert!(!agy_auto.requires_prompt_plan_fallback);

    let agy_edits = map_execution_mode_to_acp(
        Some("antigravity"),
        AgentExecutionMode::AcceptEdits,
        Some(&advertised),
    );
    assert_eq!(agy_edits.native_mode.as_deref(), Some("acceptEdits"));

    // Plan mode not advertised -> requires prompt fallback
    let agy_plan = map_execution_mode_to_acp(
        Some("antigravity"),
        AgentExecutionMode::Plan,
        Some(&advertised),
    );
    assert_eq!(agy_plan.native_mode, None);
    assert!(agy_plan.requires_prompt_plan_fallback);

    // DSH prefers workspace-write for accept_edits
    let dsh_modes = vec!["default".to_string(), "workspace-write".to_string()];
    let dsh_edits =
        map_execution_mode_to_acp(Some("dsh"), AgentExecutionMode::AcceptEdits, Some(&dsh_modes));
    assert_eq!(dsh_edits.native_mode.as_deref(), Some("workspace-write"));
}

#[test]
fn acp_config_options_catalog_discovery() {
    let raw = json!({
        "sessionId": "sess-123",
        "configOptions": [
            {
                "id": "model",
                "currentValue": "gemini-4-carbon",
                "options": [
                    { "value": "gemini-4-neon", "name": "Gemini Neon", "contextWindow": 1048576 },
                    { "value": "gemini-4-carbon", "name": "Gemini Carbon", "contextWindow": 1048576 }
                ]
            },
            {
                "id": "mode",
                "currentValue": "default",
                "options": [
                    { "value": "plan" },
                    { "value": "default" },
                    { "value": "auto" }
                ]
            },
            {
                "id": "thought_level",
                "currentValue": "high",
                "options": ["low", "medium", "high"]
            }
        ]
    });

    let catalog = extract_acp_config_catalog(&raw);
    assert_eq!(catalog.models.len(), 2);
    assert_eq!(catalog.models[0].id, "gemini-4-neon");
    assert!(!catalog.models[0].is_default);
    assert_eq!(catalog.models[1].id, "gemini-4-carbon");
    assert!(catalog.models[1].is_default);
    assert_eq!(catalog.models[1].context_window, Some(1_048_576));
    assert_eq!(catalog.modes, vec!["plan", "default", "auto"]);
    assert_eq!(catalog.thought_levels, vec!["low", "medium", "high"]);
}

#[test]
fn acp_permission_response_matches_option_ids_and_fails_closed() {
    let opts = vec![
        ApprovalOptionHint {
            option_id: "opt_once".to_string(),
            label: "Allow once".to_string(),
            kind: ApprovalOptionKind::AllowOnce,
        },
        ApprovalOptionHint {
            option_id: "opt_always".to_string(),
            label: "Always allow".to_string(),
            kind: ApprovalOptionKind::AllowAlways,
        },
        ApprovalOptionHint {
            option_id: "opt_reject".to_string(),
            label: "Deny".to_string(),
            kind: ApprovalOptionKind::Deny,
        },
    ];

    assert_eq!(
        format_acp_permission_response(&opts, ApprovalDecision::Allow),
        json!({ "outcome": { "outcome": "selected", "optionId": "opt_once" } })
    );
    assert_eq!(
        format_acp_permission_response(&opts, ApprovalDecision::AllowAlways),
        json!({ "outcome": { "outcome": "selected", "optionId": "opt_always" } })
    );
    assert_eq!(
        format_acp_permission_response(&opts, ApprovalDecision::Deny),
        json!({ "outcome": { "outcome": "selected", "optionId": "opt_reject" } })
    );
    // No matching option -> cancelled (Fail-Closed)
    assert_eq!(
        format_acp_permission_response(&[], ApprovalDecision::Deny),
        json!({ "outcome": { "outcome": "cancelled" } })
    );
}

// ---------------------------------------------------------------------------
// 3. Claude Arg Builder & Fail-Closed Control Response Framing Tests
// ---------------------------------------------------------------------------

#[test]
fn claude_arg_builder_and_permission_mode_mapping() {
    assert_eq!(
        normalize_claude_permission_mode(AgentExecutionMode::Plan),
        Some("plan")
    );
    assert_eq!(
        normalize_claude_permission_mode(AgentExecutionMode::Supervised),
        Some("default")
    );
    assert_eq!(
        normalize_claude_permission_mode(AgentExecutionMode::AcceptEdits),
        Some("acceptEdits")
    );
    assert_eq!(
        normalize_claude_permission_mode(AgentExecutionMode::Auto),
        Some("acceptEdits")
    );

    let claude = builtin_manifest("claude").unwrap();
    let mut req = AgentTurnRequest::new("th-1", "turn-1", "claude", "/tmp", "Hello");
    req.model_id = Some("claude-opus-4-6".to_string());
    req.reasoning_effort = Some("high".to_string());
    req.execution_mode = AgentExecutionMode::AcceptEdits;
    req.attachments = vec![
        AttachmentRef {
            attachment_id: "a1".to_string(),
            name: "spec.md".to_string(),
            mime_type: "text/markdown".to_string(),
            path: "/tmp/uploads/spec.md".to_string(),
            size_bytes: 120,
        },
        AttachmentRef {
            attachment_id: "a2".to_string(),
            name: "img.png".to_string(),
            mime_type: "image/png".to_string(),
            path: "/tmp/uploads/img.png".to_string(),
            size_bytes: 2048,
        },
    ];

    let args = build_claude_spawn_args(&claude.command, Some("sess-abc"), &req, true, None);
    assert!(args.contains(&"--include-partial-messages".to_string()));
    assert!(args.windows(2).any(|w| w == ["--input-format", "stream-json"]));
    assert!(args.windows(2).any(|w| w == ["--resume", "sess-abc"]));
    assert!(args.windows(2).any(|w| w == ["--model", "claude-opus-4-6"]));
    assert!(args.windows(2).any(|w| w == ["--effort", "high"]));
    assert!(args
        .windows(2)
        .any(|w| w == ["--permission-mode", "acceptEdits"]));
    // Deduplicated attachment parent directory
    let add_dir_count = args.iter().filter(|a| *a == "--add-dir").count();
    assert_eq!(add_dir_count, 1);
    assert!(args.windows(2).any(|w| w == ["--add-dir", "/tmp/uploads"]));
}

#[test]
fn claude_fail_closed_can_use_tool_and_question_response_framing() {
    let detail = json!({
        "subtype": "can_use_tool",
        "tool_name": "Bash",
        "input": { "command": "rm -rf /tmp/demo" }
    });

    let deny_frame = format_claude_permission_response(
        "req-99",
        "control_request",
        &detail,
        ApprovalDecision::Deny,
        None,
    );
    assert_eq!(deny_frame["type"], "control_response");
    assert_eq!(deny_frame["response"]["subtype"], "success");
    assert_eq!(deny_frame["response"]["request_id"], "req-99");
    assert_eq!(deny_frame["response"]["response"]["behavior"], "deny");

    let allow_frame = format_claude_permission_response(
        "req-99",
        "control_request",
        &detail,
        ApprovalDecision::Allow,
        None,
    );
    assert_eq!(allow_frame["response"]["response"]["behavior"], "allow");
    assert_eq!(
        allow_frame["response"]["response"]["updatedInput"]["command"],
        "rm -rf /tmp/demo"
    );

    let q_detail = json!({
        "tool_name": "AskUserQuestion",
        "input": {
            "questions": [{ "question": "Pick database?", "options": [{ "label": "SQLite" }] }]
        }
    });
    let q_answered = format_claude_question_response("req-q1", &q_detail, Some("SQLite"));
    assert_eq!(q_answered["response"]["response"]["behavior"], "allow");
    assert_eq!(
        q_answered["response"]["response"]["updatedInput"]["answers"]["Pick database?"],
        "SQLite"
    );

    let q_cancelled = format_claude_question_response("req-q1", &q_detail, None);
    assert_eq!(q_cancelled["response"]["response"]["behavior"], "deny");
}

// ---------------------------------------------------------------------------
// 4. Codex Execution Mode Mapping & Event Normalization Tests
// ---------------------------------------------------------------------------

#[test]
fn codex_execution_mode_mapping_and_model_list_parsing() {
    let plan = map_execution_mode_to_codex(AgentExecutionMode::Plan);
    assert_eq!(plan.sandbox, "read-only");
    assert_eq!(plan.approval_policy, "on-request");
    assert_eq!(plan.collaboration_mode, Some("plan"));

    let supervised = map_execution_mode_to_codex(AgentExecutionMode::Supervised);
    assert_eq!(supervised.sandbox, "read-only");
    assert_eq!(supervised.approval_policy, "on-request");
    assert_eq!(supervised.collaboration_mode, None);

    let edits = map_execution_mode_to_codex(AgentExecutionMode::AcceptEdits);
    assert_eq!(edits.sandbox, "workspace-write");
    assert_eq!(edits.approval_policy, "untrusted");

    let auto = map_execution_mode_to_codex(AgentExecutionMode::Auto);
    assert_eq!(auto.sandbox, "workspace-write");
    assert_eq!(auto.approval_policy, "on-request");

    let raw_models = json!({
        "data": [
            { "id": "hidden-model", "hidden": true },
            { "id": "secret-model", "visibility": "hide" },
            { "id": "gpt-6.1-sol", "displayName": "GPT-6.1-Sol", "contextWindow": 256000, "isDefault": true },
            { "slug": "gpt-6-astra", "display_name": "GPT-6-Astra", "context_window": 256000 }
        ]
    });
    let models = parse_codex_model_list_response(&raw_models);
    assert_eq!(models.len(), 2);
    assert_eq!(models[0].id, "gpt-6.1-sol");
    assert!(models[0].is_default);
    assert_eq!(models[0].supported_speeds, None);
    assert_eq!(models[1].id, "gpt-6-astra");
    assert_eq!(models[1].supported_speeds, None);
    let missing_default = parse_codex_model_list_response(&json!({"data":[{"id":"first"}]}));
    assert!(!missing_default[0].is_default);
}

#[test]
fn codex_service_tiers_parsing_and_speed_mapping() {
    let raw_models = json!({
        "data": [
            {
                "id": "gpt-6.1-sol",
                "displayName": "GPT-6.1-Sol",
                "isDefault": true,
                "serviceTiers": [
                    { "id": "priority", "name": "Fast", "description": "2x speed, increased usage" }
                ],
                "defaultServiceTier": null,
                "additionalSpeedTiers": ["fast"]
            },
            {
                "id": "gpt-no-speed",
                "displayName": "GPT No Speed",
                "serviceTiers": [],
                "additionalSpeedTiers": []
            },
            {
                "id": "gpt-legacy-additional",
                "displayName": "GPT Legacy Additional",
                "additionalSpeedTiers": ["fast"]
            },
            {
                "id": "gpt-future-tier",
                "displayName": "GPT Future Tier",
                "serviceTiers": [
                    { "id": "priority", "name": "Fast" },
                    { "id": "turbo", "name": "Turbo" }
                ]
            },
            {
                "id": "gpt-unknown-tiers",
                "displayName": "GPT Unknown Tiers"
            }
        ]
    });

    let models = parse_codex_model_list_response(&raw_models);
    assert_eq!(models.len(), 5);
    assert_eq!(
        models[0].supported_speeds.as_deref(),
        Some(&["standard".to_string(), "fast".to_string()][..])
    );
    assert_eq!(models[1].supported_speeds.as_deref(), Some(&[][..]));
    assert_eq!(
        models[2].supported_speeds.as_deref(),
        Some(&["standard".to_string(), "fast".to_string()][..])
    );
    assert_eq!(
        models[3].supported_speeds.as_deref(),
        Some(
            &[
                "standard".to_string(),
                "fast".to_string(),
                "turbo".to_string()
            ][..]
        )
    );
    assert_eq!(models[4].supported_speeds, None);

    // Mapping Ollie speed -> Codex serviceTier
    assert_eq!(
        map_inference_speed_to_codex_service_tier(Some("fast")),
        Some("priority".to_string())
    );
    assert_eq!(
        map_inference_speed_to_codex_service_tier(Some("priority")),
        Some("priority".to_string())
    );
    assert_eq!(
        map_inference_speed_to_codex_service_tier(Some("standard")),
        None
    );
    assert_eq!(
        map_inference_speed_to_codex_service_tier(Some("default")),
        None
    );
    assert_eq!(map_inference_speed_to_codex_service_tier(Some("flex")), None);
    assert_eq!(map_inference_speed_to_codex_service_tier(Some("")), None);
    assert_eq!(map_inference_speed_to_codex_service_tier(None), None);
    assert_eq!(
        map_inference_speed_to_codex_service_tier(Some("turbo")),
        Some("turbo".to_string())
    );

    // Builtin manifest no longer advertises "flex" for codex
    let codex_manifest = builtin_manifest("codex").expect("codex manifest");
    assert_eq!(codex_manifest.supported_speeds, vec!["standard", "fast"]);
}

#[test]
fn normalizer_parses_codex_acp_claude_and_plaintext_frames() {
    // Codex agentMessage delta
    let evs = parse_protocol_line(
        r#"{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"delta":"Hello "}}"#,
    );
    assert!(matches!(
        evs.as_slice(),
        [ParsedProtocolEvent::TextDelta { text, .. }] if text == "Hello "
    ));

    // Codex command output delta
    let evs = parse_protocol_line(
        r#"{"jsonrpc":"2.0","method":"item/commandExecution/outputDelta","params":{"itemId":"c1","delta":"ok\n","stream":"stdout"}}"#,
    );
    assert!(matches!(
        evs.as_slice(),
        [ParsedProtocolEvent::ToolOutputDelta { call_id, text, stream }]
        if call_id == "c1" && text == "ok\n" && stream == "stdout"
    ));

    // Codex plan update
    let evs = parse_protocol_line(
        r#"{"jsonrpc":"2.0","method":"turn/plan/updated","params":{"plan":[{"id":"p1","step":"Inspect crate","status":"completed"},{"id":"p2","step":"Run tests","status":"in_progress"}]}}"#,
    );
    match evs.as_slice() {
        [ParsedProtocolEvent::PlanUpdated { plan_items }] => {
            assert_eq!(plan_items.len(), 2);
            assert_eq!(plan_items[0].status, PlanItemStatus::Completed);
            assert_eq!(plan_items[1].status, PlanItemStatus::InProgress);
        }
        other => panic!("unexpected events: {other:?}"),
    }

    // Codex item/completed failed command
    let evs = parse_protocol_line(
        r#"{"jsonrpc":"2.0","method":"item/completed","params":{"item":{"id":"cmd-1","type":"commandExecution","command":"cargo test","exitCode":1,"output":"1 failed"}}}"#,
    );
    match evs.as_slice() {
        [ParsedProtocolEvent::ToolCompleted {
            call_id,
            status,
            command_run,
            output_preview,
            ..
        }] => {
            assert_eq!(call_id, "cmd-1");
            assert_eq!(*status, ToolCallStatus::Failed);
            assert_eq!(command_run.as_deref(), Some("cargo test"));
            assert!(output_preview.contains("1 failed"));
        }
        other => panic!("unexpected events: {other:?}"),
    }

    // Claude SSE wrapper + TodoWrite plan extraction
    let evs = parse_protocol_line(
        r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"Planning..."}}}"#,
    );
    assert!(matches!(
        evs.as_slice(),
        [ParsedProtocolEvent::ReasoningDelta { text, .. }] if text == "Planning..."
    ));

    // Plain-text fallback
    let evs = parse_protocol_line("plain text stdout line");
    assert!(matches!(
        evs.as_slice(),
        [ParsedProtocolEvent::TextDelta { text, .. }] if text == "plain text stdout line\n"
    ));
}

// ---------------------------------------------------------------------------
// 5. Rate-Limit 429 Detection & Activity Watchdog Tests
// ---------------------------------------------------------------------------

#[test]
fn rate_limit_429_detection_works_across_protocols() {
    assert!(is_rate_limit_message("HTTP 429 Too Many Requests"));
    assert!(is_rate_limit_message("rate_limit_exceeded: try again later"));
    assert!(is_rate_limit_message("You have reached your usage limit"));
    assert!(is_rate_limit_message("Quota exceeded for model"));
    assert!(!is_rate_limit_message("Syntax error on line 42"));

    let codex_429 = parse_protocol_line(
        r#"{"jsonrpc":"2.0","method":"turn/completed","params":{"turn":{"status":"failed","error":{"message":"429 rate limit exceeded"}}}}"#,
    );
    assert!(matches!(
        codex_429.as_slice(),
        [ParsedProtocolEvent::RateLimited { .. }]
    ));

    let claude_429 = parse_protocol_line(
        r#"{"type":"result","is_error":true,"result":"API error 429: usage limit reached","reset_at":"2026-12-25T00:00:00Z"}"#,
    );
    assert!(matches!(
        claude_429.as_slice(),
        [ParsedProtocolEvent::RateLimited { reset_at: Some(r), .. }] if r == "2026-12-25T00:00:00Z"
    ));
}

#[tokio::test]
async fn activity_watchdog_pauses_during_user_gate_and_expires_after_resume() {
    let watchdog = ActivityWatchdog::new(Duration::from_millis(80));

    // Pause watchdog while waiting on approval/question longer than the idle timeout
    let guard = watchdog.pause_guard();
    let expired_while_paused =
        tokio::time::timeout(Duration::from_millis(160), watchdog.wait_expired()).await;
    assert!(
        expired_while_paused.is_err(),
        "watchdog must NOT expire while paused"
    );

    // Resume and verify it expires cleanly after the timeout elapses
    drop(guard);
    let started = Instant::now();
    let expired_after_resume =
        tokio::time::timeout(Duration::from_millis(400), watchdog.wait_expired()).await;
    assert!(
        expired_after_resume.is_ok(),
        "watchdog should expire after resuming"
    );
    assert!(started.elapsed() >= Duration::from_millis(60));
}

// ---------------------------------------------------------------------------
// 6. Parallel Doctor Probing (Real & Missing Binaries)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn doctor_probes_real_and_missing_binaries_in_parallel() {
    let existing_bin = if cfg!(windows) { "cmd" } else { "sh" };
    let existing_manifest = manifest_from_custom(&CustomAgentConfig {
        agent_id: "real-bin".to_string(),
        display_name: "Real Bin".to_string(),
        command: vec![existing_bin.to_string()],
        protocol: AgentProtocolKind::GenericStdio,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });
    let missing_manifest = manifest_from_custom(&CustomAgentConfig {
        agent_id: "missing-bin".to_string(),
        display_name: "Missing Bin".to_string(),
        command: vec!["ollie-definitely-missing-cli-99999".to_string()],
        protocol: AgentProtocolKind::Acp,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });

    let base_env: BTreeMap<String, String> = std::env::vars().collect();
    let started = Instant::now();
    let items = run_doctor_for_manifests(
        vec![existing_manifest, missing_manifest],
        &base_env,
        Duration::from_secs(2),
    )
    .await;
    let elapsed = started.elapsed();

    assert_eq!(items.len(), 2);
    assert_eq!(items[0].agent_id, "real-bin");
    assert!(items[0].installed);
    assert!(items[0].binary_path.is_some());

    assert_eq!(items[1].agent_id, "missing-bin");
    assert!(!items[1].installed);
    assert!(items[1].binary_path.is_none());
    assert!(items[1].error.is_some());
    assert!(elapsed < Duration::from_secs(2));
}

// ---------------------------------------------------------------------------
// 7. Mock-CLI End-to-End Integration Tests (ACP, Codex, Claude, Stdio)
// ---------------------------------------------------------------------------

fn find_python() -> Option<String> {
    for candidate in ["python3", "python"] {
        if which::which(candidate).is_ok() {
            return Some(candidate.to_string());
        }
    }
    None
}

struct RecordingPermissionGate {
    decision: ApprovalDecision,
    tools: parking_lot::Mutex<Vec<String>>,
}

#[async_trait]
impl PermissionGate for RecordingPermissionGate {
    async fn request_approval(&self, prompt: ApprovalPrompt) -> ApprovalDecision {
        assert!(prompt.options.is_empty());
        assert!(prompt.detail.get("options").is_none());
        self.tools.lock().push(prompt.tool_name);
        self.decision
    }
}

struct StaticQuestionGate {
    answer: Option<String>,
    calls: AtomicUsize,
}

#[async_trait]
impl QuestionGate for StaticQuestionGate {
    async fn ask_question(&self, _prompt: QuestionPrompt) -> Option<String> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.answer.clone()
    }
}

#[tokio::test]
async fn integration_mock_acp_turn_discovers_models_and_enforces_fail_closed() {
    let Some(py) = find_python() else {
        return;
    };

    let tmp = tempfile::tempdir().unwrap();
    let script_path = tmp.path().join("mock_acp.py");
    std::fs::write(
        &script_path,
        r#"
import json, sys

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    rpc_id = msg.get("id")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"protocolVersion": 1}}), flush=True)
    elif method == "session/new":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": {
                "sessionId": "acp-sess-1",
                "configOptions": [
                    {
                        "id": "model",
                        "currentValue": "mock-model-v2",
                        "options": [
                            {"value": "mock-model-v1", "name": "Mock V1"},
                            {"value": "mock-model-v2", "name": "Mock V2"}
                        ]
                    },
                    {
                        "id": "mode",
                        "currentValue": "default",
                        "options": ["plan", "default", "auto"]
                    }
                ]
            }
        }), flush=True)
    elif method == "session/set_config_option":
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"ok": True}}), flush=True)
    elif method == "session/prompt":
        print(json.dumps({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {"sessionUpdate": "agent_thought_chunk", "content": {"text": "Thinking..."}}}}), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": 9001,
            "method": "session/request_permission",
            "params": {
                "toolCall": {"kind": "shell", "title": "echo hi"},
                "options": [
                    {"optionId": "allow_1", "kind": "allow_once", "name": "Allow"},
                    {"optionId": "deny_1", "kind": "reject", "name": "Deny"}
                ]
            }
        }), flush=True)
        resp = json.loads(sys.stdin.readline())
        chosen = resp.get("result", {}).get("outcome", {}).get("optionId", "none")
        print(json.dumps({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {"sessionUpdate": "agent_message_chunk", "content": {"text": f"ACP reply (perm={chosen})"}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"usage": {"input_tokens": 12, "output_tokens": 8}}}), flush=True)
"#,
    )
    .unwrap();

    let runtime = AgentRuntime::new();
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-acp".to_string(),
        display_name: "Mock ACP".to_string(),
        command: vec![py, script_path.to_string_lossy().into_owned()],
        protocol: AgentProtocolKind::Acp,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });

    let (tx, mut rx) = mpsc::channel(128);
    let req = AgentTurnRequest::new("th-acp", "turn-1", "mock-acp", tmp.path(), "Run check");

    let outcome = runtime
        .run_turn(
            req,
            tx,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        )
        .await
        .expect("acp turn succeeds");

    assert_eq!(outcome.status, TurnOutcomeStatus::Completed);
    assert_eq!(outcome.native_session_id.as_deref(), Some("acp-sess-1"));
    assert_eq!(outcome.answer_text, "ACP reply (perm=deny_1)");
    assert_eq!(outcome.reasoning_text, "Thinking...");
    assert_eq!(outcome.usage.as_ref().unwrap().input_tokens, 12);

    // Verify passive model discovery cached on runtime & emitted as event
    let discovered = runtime.discovered_models("mock-acp").expect("models cached");
    assert_eq!(discovered.len(), 2);
    assert!(discovered.iter().any(|m| m.id == "mock-model-v2" && m.is_default));

    let mut saw_models_event = false;
    while let Ok(ev) = rx.try_recv() {
        if matches!(ev, AgentRuntimeEvent::ModelsDiscovered { .. }) {
            saw_models_event = true;
        }
    }
    assert!(saw_models_event);

    runtime.shutdown().await;
}

#[tokio::test]
async fn integration_mock_codex_warm_pool_reuses_process_and_handles_approval_and_question() {
    let Some(py) = find_python() else {
        return;
    };

    let tmp = tempfile::tempdir().unwrap();
    let script_path = tmp.path().join("mock_codex.py");
    std::fs::write(
        &script_path,
        r#"
import json, os, sys

pid = os.getpid()
opened = False
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    rpc_id = msg.get("id")
    params = msg.get("params") or {}
    if method in ("thread/start", "thread/resume", "thread/fork", "turn/start"):
        assert params["approvalPolicy"] == "on-request" and params["approvalsReviewer"] == "user"
        if method == "turn/start":
            assert params["sandboxPolicy"] == {"type": "workspaceWrite"}
        else:
            assert params["sandbox"] == "workspace-write"
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"ok": True}}), flush=True)
    elif method == "model/list":
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"data": [{"id": "gpt-6.1-sol", "isDefault": True}]}}), flush=True)
    elif method == "thread/start":
        assert not opened
        opened = True
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"thread": {"id": "codex-th-1"}}}), flush=True)
    elif method == "thread/fork":
        assert params["threadId"] == "codex-th-1"
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"thread": {"id": "child"}}}), flush=True)
    elif method == "thread/resume":
        assert opened and params["threadId"] == "codex-th-1"
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"thread": {"id": params.get("threadId", "codex-th-1")}}}), flush=True)
    elif method == "turn/start":
        tid = params.get("threadId", "codex-th-1")
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"turnId": "t1"}}), flush=True)
        for key, kind, details, expected in [
            (75, "commandExecution", {"kind": "command", "command": "ls -la",
                "availableDecisions": ["acceptForSession", "decline"]}, "decline"),
            (76, "fileChange", {"toolName": "read", "reason": "Write outside the workspace",
                "options": [{"optionId": "remember", "kind": "allow_always"}]}, "accept"),
            (77, "commandExecution", {"kind": "command", "command": "ls -la",
                "availableDecisions": ["accept", "decline"]}, "accept"),
        ]:
            args = dict(threadId=tid, turnId="t1", itemId=str(key), **details)
            print(json.dumps({"jsonrpc": "2.0", "id": key, "method": f"item/{kind}/requestApproval", "params": args}), flush=True)
            reply = json.loads(sys.stdin.readline())
            decision = reply["result"]["decision"]
            assert reply["id"] == key and decision == expected
        print(json.dumps({"jsonrpc": "2.0", "id": 78, "method": "item/tool/requestUserInput", "params": {"threadId": tid, "questions": [{"id": "q_1", "question": "Continue?"}]}}), flush=True)
        q_resp = json.loads(sys.stdin.readline())
        ans = q_resp.get("result", {}).get("answers", {}).get("q_1", {}).get("answers", ["none"])[0]
        print(json.dumps({"jsonrpc": "2.0", "method": "item/agentMessage/delta", "params": {"threadId": tid, "delta": f"pid={pid} decision={decision} ans={ans}"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "turn/completed", "params": {"threadId": tid, "turn": {"status": "completed"}}}), flush=True)
"#,
    )
    .unwrap();

    let runtime = AgentRuntime::new();
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-codex".to_string(),
        display_name: "Mock Codex".to_string(),
        command: vec![py, script_path.to_string_lossy().into_owned()],
        protocol: AgentProtocolKind::CodexAppServer,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });

    let perm_gate = Arc::new(RecordingPermissionGate {
        decision: ApprovalDecision::Allow,
        tools: Default::default(),
    });
    let q_gate = Arc::new(StaticQuestionGate {
        answer: Some("yes".to_string()),
        calls: AtomicUsize::new(0),
    });

    let (tx1, _rx1) = mpsc::channel(128);
    let mut req1 = AgentTurnRequest::new("th-c", "t1", "mock-codex", tmp.path(), "Turn 1");
    req1.execution_mode = AgentExecutionMode::Auto;
    let out1 = runtime
        .run_turn(req1, tx1, perm_gate.clone(), q_gate.clone())
        .await
        .expect("turn 1");

    assert_eq!(out1.status, TurnOutcomeStatus::Completed);
    assert!(out1.answer_text.contains("decision=accept ans=yes"));
    let expected = [
        "item/fileChange/requestApproval",
        "item/commandExecution/requestApproval",
    ];
    assert_eq!(perm_gate.tools.lock().as_slice(), expected);
    perm_gate.tools.lock().clear();
    assert_eq!(q_gate.calls.load(Ordering::SeqCst), 1);

    // Second turn reuses the SAME warm codex process (same PID!)
    let (tx2, _rx2) = mpsc::channel(128);
    let mut req2 = AgentTurnRequest::new("th-c", "t2", "mock-codex", tmp.path(), "Turn 2");
    req2.execution_mode = AgentExecutionMode::Auto;
    req2.native_session_id = out1.native_session_id.clone();
    assert_eq!(
        runtime.fork_session(&req2).await.unwrap().as_deref(),
        Some("child")
    );
    let out2 = runtime
        .run_turn(req2, tx2, perm_gate.clone(), q_gate.clone())
        .await
        .expect("turn 2");

    assert_eq!(out2.status, TurnOutcomeStatus::Completed);
    assert_eq!(perm_gate.tools.lock().as_slice(), expected);
    assert_eq!(
        out1.answer_text, out2.answer_text,
        "warm pool should reuse the exact same child PID across turns"
    );

    runtime.shutdown().await;
}

#[tokio::test]
async fn integration_mock_claude_stream_json_and_generic_stdio() {
    let Some(py) = find_python() else {
        return;
    };

    let tmp = tempfile::tempdir().unwrap();
    let claude_script = tmp.path().join("mock_claude.py");
    std::fs::write(
        &claude_script,
        r#"
import json, sys

user_msg = json.loads(sys.stdin.readline())
print(json.dumps({"type": "system", "session_id": "claude-s-1"}), flush=True)
print(json.dumps({
    "type": "control_request",
    "request_id": "perm-1",
    "request": {"subtype": "can_use_tool", "tool_name": "Write", "input": {"path": "a.txt"}}
}), flush=True)
perm_reply = json.loads(sys.stdin.readline())
behavior = perm_reply["response"]["response"]["behavior"]
print(json.dumps({
    "type": "stream_event",
    "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": f"Claude saw {behavior}"}}
}), flush=True)
print(json.dumps({
    "type": "result",
    "is_error": False,
    "session_id": "claude-s-1",
    "result": f"Claude saw {behavior}",
    "usage": {"input_tokens": 20, "output_tokens": 5}
}), flush=True)
"#,
    )
    .unwrap();

    let runtime = AgentRuntime::new();
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-claude".to_string(),
        display_name: "Mock Claude".to_string(),
        command: vec![
            py.clone(),
            claude_script.to_string_lossy().into_owned(),
        ],
        protocol: AgentProtocolKind::ClaudeStreamJson,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });

    // Plan mode must force Fail-Closed deny for Write tool even if gate would auto-allow!
    let (tx, _rx) = mpsc::channel(128);
    let mut req = AgentTurnRequest::new("th-cl", "t1", "mock-claude", tmp.path(), "Write a file");
    req.execution_mode = AgentExecutionMode::Plan;
    let out = runtime
        .run_turn(
            req,
            tx,
            Arc::new(AutoAllowPermissionGate),
            Arc::new(CancelQuestionGate),
        )
        .await
        .expect("claude turn");

    assert_eq!(out.status, TurnOutcomeStatus::Completed);
    assert_eq!(out.native_session_id.as_deref(), Some("claude-s-1"));
    assert_eq!(out.answer_text, "Claude saw deny");
    assert_eq!(out.usage.as_ref().unwrap().input_tokens, 20);

    // Generic stdio plain-text fallback test
    let stdio_script = tmp.path().join("mock_stdio.py");
    std::fs::write(
        &stdio_script,
        "import sys\np = sys.stdin.read().strip()\nprint('Echo: ' + p, flush=True)\n",
    )
    .unwrap();
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-stdio".to_string(),
        display_name: "Mock Stdio".to_string(),
        command: vec![py, stdio_script.to_string_lossy().into_owned()],
        protocol: AgentProtocolKind::GenericStdio,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });

    let (tx_s, _rx_s) = mpsc::channel(128);
    let req_s = AgentTurnRequest::new("th-s", "t1", "mock-stdio", tmp.path(), "Hello stdio");
    let out_s = runtime
        .run_turn(
            req_s,
            tx_s,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        )
        .await
        .expect("stdio turn");
    assert_eq!(out_s.status, TurnOutcomeStatus::Completed);
    assert_eq!(out_s.answer_text, "Echo: Hello stdio");

    runtime.shutdown().await;
}

#[tokio::test]
async fn integration_live_steering_and_cancellation_and_dsh_headless_and_429() {
    let Some(py) = find_python() else {
        return;
    };

    let tmp = tempfile::tempdir().unwrap();

    // 1. Live steering on ACP mock
    let steer_script = tmp.path().join("mock_acp_steer.py");
    std::fs::write(
        &steer_script,
        r#"
import json, sys

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    rpc_id = msg.get("id")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"protocolVersion": 1}}), flush=True)
    elif method == "session/new":
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"sessionId": "acp-steer-1"}}), flush=True)
    elif method == "session/set_config_option":
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"ok": True}}), flush=True)
    elif method == "session/prompt" and rpc_id is not None:
        # Notify host we started so it can send steer
        print(json.dumps({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {"sessionUpdate": "agent_message_chunk", "content": {"text": "started;"}}}}), flush=True)
        # Wait for steering notification
        steer_line = sys.stdin.readline().strip()
        steer_msg = json.loads(steer_line)
        steer_text = steer_msg["params"]["prompt"][0]["text"]
        print(json.dumps({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {"sessionUpdate": "agent_message_chunk", "content": {"text": f"steered={steer_text}"}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {}}), flush=True)
"#,
    )
    .unwrap();

    let runtime = Arc::new(AgentRuntime::new());
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-steer".to_string(),
        display_name: "Mock Steer".to_string(),
        command: vec![py.clone(), steer_script.to_string_lossy().into_owned()],
        protocol: AgentProtocolKind::Acp,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });

    let (tx, mut rx) = mpsc::channel(128);
    let rt_clone = runtime.clone();
    let ws = tmp.path().to_path_buf();
    let turn_task = tokio::spawn(async move {
        let req = AgentTurnRequest::new("th-steer", "t1", "mock-steer", ws, "initial");
        rt_clone
            .run_turn(
                req,
                tx,
                Arc::new(FailClosedPermissionGate),
                Arc::new(CancelQuestionGate),
            )
            .await
    });

    // Wait until first delta arrives, then live-steer the turn!
    while let Some(ev) = rx.recv().await {
        if let AgentRuntimeEvent::TextDelta { delta } = ev {
            if delta.contains("started;") {
                assert!(runtime.steer_turn("th-steer", "switch to rust"));
                break;
            }
        }
    }

    let steer_outcome = turn_task.await.unwrap().expect("steer turn ok");
    assert_eq!(steer_outcome.status, TurnOutcomeStatus::Completed);
    assert_eq!(steer_outcome.answer_text, "started;steered=switch to rust");

    // 2. Cancellation on slow stdio process
    let slow_script = tmp.path().join("mock_slow.py");
    std::fs::write(
        &slow_script,
        "import sys, time\nprint('working...', flush=True)\ntime.sleep(30)\n",
    )
    .unwrap();
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-slow".to_string(),
        display_name: "Mock Slow".to_string(),
        command: vec![py.clone(), slow_script.to_string_lossy().into_owned()],
        protocol: AgentProtocolKind::GenericStdio,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });

    let (tx_c, mut rx_c) = mpsc::channel(128);
    let rt_cancel = runtime.clone();
    let ws2 = tmp.path().to_path_buf();
    let cancel_task = tokio::spawn(async move {
        let req = AgentTurnRequest::new("th-cancel", "t1", "mock-slow", ws2, "wait");
        rt_cancel
            .run_turn(
                req,
                tx_c,
                Arc::new(FailClosedPermissionGate),
                Arc::new(CancelQuestionGate),
            )
            .await
    });
    while let Some(ev) = rx_c.recv().await {
        if matches!(ev, AgentRuntimeEvent::TextDelta { .. }) {
            assert!(runtime.cancel_turn("th-cancel"));
            break;
        }
    }
    let cancel_outcome = cancel_task.await.unwrap().expect("cancel turn ok");
    assert_eq!(cancel_outcome.status, TurnOutcomeStatus::Cancelled);

    // 3. DSH Headless with 429 rate-limit error frame
    let dsh_script = tmp.path().join("mock_dsh_429.py");
    std::fs::write(
        &dsh_script,
        r#"
import json, sys
_ = sys.stdin.readline()
print(json.dumps({"type": "session", "sessionId": "dsh-s-9"}), flush=True)
print(json.dumps({"type": "error", "message": "HTTP 429 rate limit exceeded", "reset_at": "2026-12-25T01:00:00Z"}), flush=True)
"#,
    )
    .unwrap();
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-dsh".to_string(),
        display_name: "Mock DSH".to_string(),
        command: vec![py, dsh_script.to_string_lossy().into_owned()],
        protocol: AgentProtocolKind::DshHeadless,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });
    let (tx_d, _rx_d) = mpsc::channel(128);
    let req_d = AgentTurnRequest::new("th-dsh", "t1", "mock-dsh", tmp.path(), "hello");
    let dsh_out = runtime
        .run_turn(
            req_d,
            tx_d,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        )
        .await
        .expect("dsh turn");
    assert_eq!(dsh_out.status, TurnOutcomeStatus::RateLimited);
    assert_eq!(dsh_out.native_session_id.as_deref(), Some("dsh-s-9"));
    assert_eq!(
        dsh_out.rate_limit_reset_at.as_deref(),
        Some("2026-12-25T01:00:00Z")
    );

    runtime.shutdown().await;
}

#[test]
fn acp_catalog_deduplicates_available_models_and_extracts_efforts() {
    let raw = json!({
        "sessionId": "sess-agy-1",
        "models": {
            "currentModelId": "gemini-4-neon-high",
            "availableModels": [
                { "modelId": "gemini-4-neon-high", "name": "Gemini Neon (High)" },
                { "modelId": "gemini-4-neon-xhigh", "name": "Gemini Neon (XHigh)" },
                { "modelId": "gemini-4-neon-medium", "name": "Gemini Neon (Medium)" },
                { "modelId": "gemini-4-neon-low", "name": "Gemini Neon (Low)" },
                { "modelId": "gemini-pro-orchestrator-neon", "name": "Orchestrator (Neon)" }
            ]
        },
        "configOptions": [
            {
                "id": "model",
                "currentValue": "gemini-4-neon",
                "options": [
                    { "value": "gemini-4-neon", "name": "Gemini Neon" },
                    { "value": "gemini-pro-orchestrator-neon", "name": "Orchestrator (Neon)" }
                ]
            },
            {
                "id": "thought_level",
                "currentValue": "high",
                "options": [
                    { "value": "low", "name": "Low" },
                    { "value": "medium", "name": "Medium" },
                    { "value": "high", "name": "High" },
                    { "value": "xhigh", "name": "Extra" }
                ]
            }
        ]
    });

    let catalog = extract_acp_config_catalog(&raw);
    assert_eq!(catalog.models.len(), 2, "must not duplicate effort-suffixed models");
    assert_eq!(catalog.models[0].id, "gemini-4-neon");
    assert!(catalog.models[0].is_default);
    assert_eq!(
        catalog.models[0].supported_efforts.as_deref(),
        Some(
            &[
                "low".to_string(),
                "medium".to_string(),
                "high".to_string(),
                "xhigh".to_string()
            ][..]
        )
    );
    assert_eq!(catalog.models[0].default_effort.as_deref(), Some("high"));

    assert_eq!(catalog.models[1].id, "gemini-pro-orchestrator-neon");
    assert_eq!(catalog.models[1].supported_efforts.as_deref(), Some(&[][..]));
    assert_eq!(catalog.models[1].default_effort, None);
}

#[tokio::test]
async fn live_refresh_agent_models_probes_codex_and_acp() {
    let Some(py) = find_python() else {
        return;
    };
    let tmp = tempfile::tempdir().unwrap();

    let codex_script = tmp.path().join("mock_codex_models.py");
    std::fs::write(
        &codex_script,
        r#"
import json, sys
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    mid = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"id": mid, "result": {"userAgent": "mock-codex"}}), flush=True)
    elif method == "model/list":
        print(json.dumps({
            "id": mid,
            "result": {
                "data": [
                    {
                        "id": "gpt-6.3-astra",
                        "displayName": "GPT-6.3-Astra",
                        "isDefault": True,
                        "supportedReasoningEfforts": [
                            {"reasoningEffort": "low"},
                            {"reasoningEffort": "medium"},
                            {"reasoningEffort": "persistent"}
                        ],
                        "defaultReasoningEffort": "medium",
                        "serviceTiers": [
                            {"id": "priority", "name": "Fast", "description": "2x speed"}
                        ]
                    },
                    {
                        "id": "gpt-6.2-sol",
                        "displayName": "GPT-6.2-Sol",
                        "isDefault": False,
                        "serviceTiers": []
                    }
                ],
                "nextCursor": None
            }
        }), flush=True)
"#,
    )
    .unwrap();

    let acp_script = tmp.path().join("mock_acp_models.py");
    std::fs::write(
        &acp_script,
        r#"
import json, sys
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
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": mid,
            "result": {
                "sessionId": "s-probe",
                "configOptions": [
                    {
                        "id": "model",
                        "currentValue": "live-acp-model",
                        "options": [
                            {"value": "live-acp-model", "name": "Live ACP Model"}
                        ]
                    },
                    {
                        "id": "thought_level",
                        "currentValue": "high",
                        "options": ["low", "high"]
                    }
                ]
            }
        }), flush=True)
    elif method == "session/close":
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {}}), flush=True)
"#,
    )
    .unwrap();

    let runtime = AgentRuntime::new();
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-codex-probe".to_string(),
        display_name: "Mock Codex Probe".to_string(),
        command: vec![py.clone(), codex_script.to_string_lossy().into_owned()],
        protocol: AgentProtocolKind::CodexAppServer,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-acp-probe".to_string(),
        display_name: "Mock ACP Probe".to_string(),
        command: vec![py, acp_script.to_string_lossy().into_owned()],
        protocol: AgentProtocolKind::Acp,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });

    let codex_res = runtime
        .refresh_agent_models("mock-codex-probe", true)
        .await
        .expect("codex probe ok");
    assert!(codex_res.live);
    assert_eq!(codex_res.models.len(), 2);
    assert_eq!(codex_res.models[0].id, "gpt-6.3-astra");
    assert!(codex_res.models[0].is_default);
    assert_eq!(
        codex_res.models[0].supported_speeds.as_deref(),
        Some(&["standard".to_string(), "fast".to_string()][..])
    );
    assert_eq!(codex_res.models[1].supported_speeds.as_deref(), Some(&[][..]));
    assert!(codex_res.supported_efforts.contains(&"persistent".to_string()));
    assert_eq!(codex_res.supported_speeds, vec!["standard", "fast"]);

    let acp_res = runtime
        .refresh_agent_models("mock-acp-probe", true)
        .await
        .expect("acp probe ok");
    assert!(acp_res.live);
    assert_eq!(acp_res.models.len(), 1);
    assert_eq!(acp_res.models[0].id, "live-acp-model");
    assert_eq!(acp_res.supported_efforts, vec!["low", "high"]);
    assert!(acp_res.supported_speeds.is_empty());

    runtime.shutdown().await;
}

#[tokio::test]
async fn doctor_fast_returns_immediately_and_probes_live_models_with_singleflight_dedup() {
    let Some(py) = find_python() else {
        return;
    };

    let tmp = tempfile::tempdir().unwrap();
    let counter_path = tmp.path().join("acp_probe_count.txt");
    let script_path = tmp.path().join("mock_slow_acp_doctor.py");
    std::fs::write(
        &script_path,
        format!(
            r#"
import json, sys, time

if "--version" in sys.argv[1:]:
    print("mock-slow-acp 3.4.5", flush=True)
    sys.exit(0)

counter_file = {counter:?}
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    mid = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"protocolVersion": 1, "agentCapabilities": {{"sessionCapabilities": {{"close": {{}}}}}}}}}}), flush=True)
    elif method == "session/new":
        with open(counter_file, "a") as f:
            f.write("probe\n")
        time.sleep(0.5)
        print(json.dumps({{
            "jsonrpc": "2.0",
            "id": mid,
            "result": {{
                "sessionId": "s-slow-doctor",
                "configOptions": [
                    {{
                        "id": "model",
                        "currentValue": "slow-live-model",
                        "options": [
                            {{"value": "slow-live-model", "name": "Slow Live Model"}}
                        ]
                    }},
                    {{
                        "id": "thought_level",
                        "currentValue": "high",
                        "options": ["low", "high"]
                    }}
                ]
            }}
        }}), flush=True)
    elif method == "session/close":
        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{}}}}), flush=True)
"#,
            counter = counter_path.to_string_lossy().into_owned()
        ),
    )
    .unwrap();

    let runtime = Arc::new(AgentRuntime::new());
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-slow-acp".to_string(),
        display_name: "Mock Slow ACP".to_string(),
        command: vec![py, script_path.to_string_lossy().into_owned()],
        protocol: AgentProtocolKind::Acp,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });

    // 1. run_doctor_fast() only checks binaries/--version, NOT the 500ms live ACP handshake.
    let items = runtime.run_doctor_fast().await;
    let fast_item = items
        .iter()
        .find(|i| i.agent_id == "mock-slow-acp")
        .expect("mock-slow-acp present in fast doctor");
    assert!(fast_item.installed);
    assert!(!fast_item.models_live);
    assert!(
        !counter_path.exists(),
        "run_doctor_fast must not invoke live ACP session/new"
    );

    // 2. Concurrent probe_installed_models_with_callback + refresh_agent_models deduplicate
    //    into a SINGLE live CLI handshake.
    let single_item_slice = vec![fast_item.clone()];
    let streamed = Arc::new(parking_lot::Mutex::new(Vec::<(String, Vec<String>)>::new()));
    let streamed_cb = streamed.clone();

    let rt_bg = Arc::clone(&runtime);
    let bg_task = tokio::spawn(async move {
        rt_bg
            .probe_installed_models_with_callback(&single_item_slice, move |agent_id, models| {
                streamed_cb
                    .lock()
                    .push((agent_id, models.into_iter().map(|m| m.id).collect()));
            })
            .await;
    });

    // Give the background task a brief head start so refresh_agent_models collides with it.
    tokio::time::sleep(Duration::from_millis(80)).await;
    let refresh_res = runtime
        .refresh_agent_models("mock-slow-acp", false)
        .await
        .expect("refresh_agent_models succeeds");
    bg_task.await.unwrap();

    assert!(refresh_res.live);
    assert_eq!(refresh_res.models.len(), 1);
    assert_eq!(refresh_res.models[0].id, "slow-live-model");
    assert_eq!(refresh_res.supported_efforts, vec!["low", "high"]);

    let callbacks = streamed.lock().clone();
    assert_eq!(callbacks.len(), 1);
    assert_eq!(callbacks[0].0, "mock-slow-acp");
    assert_eq!(callbacks[0].1, vec!["slow-live-model".to_string()]);

    let probe_lines: Vec<String> = std::fs::read_to_string(&counter_path)
        .expect("counter file written")
        .lines()
        .map(str::to_string)
        .collect();
    assert_eq!(
        probe_lines.len(),
        1,
        "concurrent doctor probe + refresh_agent_models must only run one live CLI handshake"
    );

    // 3. Subsequent run_doctor_fast() immediately hydrates cached live models & efforts.
    let cached_items = runtime.run_doctor_fast().await;
    let cached_item = cached_items
        .iter()
        .find(|i| i.agent_id == "mock-slow-acp")
        .unwrap();
    assert!(cached_item.installed);
    assert!(cached_item.models_live);
    assert_eq!(cached_item.models.len(), 1);
    assert_eq!(cached_item.models[0].id, "slow-live-model");
    assert_eq!(cached_item.supported_efforts, vec!["low", "high"]);

    runtime.shutdown().await;
}

#[tokio::test]
async fn integration_mock_codex_sends_priority_service_tier_and_standard_override() {
    let Some(py) = find_python() else {
        return;
    };

    let tmp = tempfile::tempdir().unwrap();
    let script_path = tmp.path().join("mock_codex_tiers.py");
    std::fs::write(
        &script_path,
        r#"
import json, sys

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    rpc_id = msg.get("id")
    params = msg.get("params") or {}
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"ok": True}}), flush=True)
    elif method == "model/list":
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"data": [{"id": "gpt-6.1-sol", "isDefault": True, "serviceTiers": [{"id": "priority", "name": "Fast"}]}]}}), flush=True)
    elif method == "thread/start":
        st = params.get("serviceTier")
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"thread": {"id": f"th-{st}"}}}), flush=True)
    elif method == "thread/resume":
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"thread": {"id": params.get("threadId", "th-None")}}}), flush=True)
    elif method == "turn/start":
        tid = params.get("threadId", "th-None")
        st = params.get("serviceTier")
        st_turn = params.get("serviceTierForTurn")
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"turnId": "t1"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "item/agentMessage/delta", "params": {"threadId": tid, "delta": f"tid={tid} serviceTier={st} serviceTierForTurn={st_turn}"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "turn/completed", "params": {"threadId": tid, "turn": {"status": "completed"}}}), flush=True)
"#,
    )
    .unwrap();

    let runtime = AgentRuntime::new();
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-codex-tiers".to_string(),
        display_name: "Mock Codex Tiers".to_string(),
        command: vec![py, script_path.to_string_lossy().into_owned()],
        protocol: AgentProtocolKind::CodexAppServer,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });

    // Fast is per-turn only so a later default will not inherit priority.
    let (tx1, _rx1) = mpsc::channel(128);
    let mut req1 = AgentTurnRequest::new("th-tier-1", "t1", "mock-codex-tiers", tmp.path(), "Fast");
    req1.inference_speed = Some("fast".to_string());
    let out1 = runtime
        .run_turn(
            req1,
            tx1,
            Arc::new(AutoAllowPermissionGate),
            Arc::new(CancelQuestionGate),
        )
        .await
        .expect("fast turn ok");
    assert_eq!(out1.status, TurnOutcomeStatus::Completed);
    assert_eq!(
        out1.answer_text,
        "tid=th-None serviceTier=None serviceTierForTurn=priority"
    );

    // 2. Explicit "standard" -> serviceTier omitted on thread/start, serviceTierForTurn="default" on turn/start
    let (tx2, _rx2) = mpsc::channel(128);
    let mut req2 = AgentTurnRequest::new(
        "th-tier-1",
        "t2",
        "mock-codex-tiers",
        tmp.path(),
        "Standard",
    );
    req2.native_session_id = out1.native_session_id.clone();
    req2.inference_speed = Some("standard".to_string());
    let out2 = runtime
        .run_turn(
            req2,
            tx2,
            Arc::new(AutoAllowPermissionGate),
            Arc::new(CancelQuestionGate),
        )
        .await
        .expect("standard turn ok");
    assert_eq!(out2.status, TurnOutcomeStatus::Completed);
    assert_eq!(
        out2.answer_text,
        "tid=th-None serviceTier=None serviceTierForTurn=default"
    );

    // 3. Legacy "flex" -> gracefully ignored (neither serviceTier nor serviceTierForTurn sent)
    let (tx3, _rx3) = mpsc::channel(128);
    let mut req3 = AgentTurnRequest::new("th-tier-2", "t3", "mock-codex-tiers", tmp.path(), "Flex");
    req3.inference_speed = Some("flex".to_string());
    let out3 = runtime
        .run_turn(
            req3,
            tx3,
            Arc::new(AutoAllowPermissionGate),
            Arc::new(CancelQuestionGate),
        )
        .await
        .expect("flex turn ok");
    assert_eq!(out3.status, TurnOutcomeStatus::Completed);
    assert_eq!(
        out3.answer_text,
        "tid=th-None serviceTier=None serviceTierForTurn=None"
    );

    // Also verify Doctor hydrates discovered supported_speeds from cached live models
    let doctor_items = runtime.run_doctor_fast().await;
    let tier_item = doctor_items
        .iter()
        .find(|i| i.agent_id == "mock-codex-tiers")
        .expect("mock-codex-tiers in doctor");
    assert!(tier_item.models_live);
    assert_eq!(tier_item.supported_speeds, vec!["standard", "fast"]);

    runtime.shutdown().await;
}

#[test]
fn turn_accumulator_record_metadata_merges_and_normalizes_cleanly() {
    let mut acc = TurnAccumulator::default();
    acc.record_metadata(
        Some("  ".to_string()),
        Some(" high ".to_string()),
        Some("".to_string()),
    );
    assert_eq!(acc.resolved_model_id, None);
    assert_eq!(acc.resolved_reasoning_effort.as_deref(), Some("high"));
    assert_eq!(acc.resolved_inference_speed, None);

    acc.record_metadata(
        Some("claude-sonnet-4-6".to_string()),
        None,
        Some("standard".to_string()),
    );
    assert_eq!(
        acc.resolved_model_id.as_deref(),
        Some("claude-sonnet-4-6")
    );
    assert_eq!(acc.resolved_reasoning_effort.as_deref(), Some("high"));
    assert_eq!(acc.resolved_inference_speed.as_deref(), Some("standard"));

    let outcome = acc.into_outcome(TurnOutcomeStatus::Completed, None, 12);
    assert_eq!(
        outcome.resolved_model_id.as_deref(),
        Some("claude-sonnet-4-6")
    );
    assert_eq!(outcome.resolved_reasoning_effort.as_deref(), Some("high"));
    assert_eq!(
        outcome.resolved_inference_speed.as_deref(),
        Some("standard")
    );
}

#[test]
fn normalize_codex_service_tier_to_speed_handles_tiers_and_blanks() {
    assert_eq!(normalize_codex_service_tier_to_speed(None), None);
    assert_eq!(normalize_codex_service_tier_to_speed(Some("")), None);
    assert_eq!(normalize_codex_service_tier_to_speed(Some("   ")), None);
    assert_eq!(
        normalize_codex_service_tier_to_speed(Some("priority")).as_deref(),
        Some("fast")
    );
    assert_eq!(
        normalize_codex_service_tier_to_speed(Some("PRIORITY")).as_deref(),
        Some("fast")
    );
    assert_eq!(
        normalize_codex_service_tier_to_speed(Some("fast")).as_deref(),
        Some("fast")
    );
    assert_eq!(
        normalize_codex_service_tier_to_speed(Some("default")).as_deref(),
        Some("standard")
    );
    assert_eq!(
        normalize_codex_service_tier_to_speed(Some("standard")).as_deref(),
        Some("standard")
    );
    assert_eq!(
        normalize_codex_service_tier_to_speed(Some("  turbo  ")).as_deref(),
        Some("turbo")
    );
}

#[test]
fn extract_claude_model_from_line_handles_init_assistant_and_stream_frames() {
    assert_eq!(
        extract_claude_model_from_line(
            r#"{"type":"system","subtype":"init","session_id":"s1","model":"claude-sonnet-4-6"}"#
        )
        .as_deref(),
        Some("claude-sonnet-4-6")
    );
    assert_eq!(
        extract_claude_model_from_line(
            r#"{"type":"assistant","message":{"id":"msg_1","model":"claude-opus-4-6","content":[]}}"#
        )
        .as_deref(),
        Some("claude-opus-4-6")
    );
    assert_eq!(
        extract_claude_model_from_line(
            r#"{"type":"stream_event","event":{"type":"message_start","message":{"model":"claude-sonnet-4-5"}}}"#
        )
        .as_deref(),
        Some("claude-sonnet-4-5")
    );
    // Ignore subagent frames with non-null parent_tool_use_id
    assert_eq!(
        extract_claude_model_from_line(
            r#"{"type":"assistant","parent_tool_use_id":"toolu_1","message":{"model":"claude-haiku-4-5"}}"#
        ),
        None
    );
    // Ignore default sentinel or unrelated frame types
    assert_eq!(
        extract_claude_model_from_line(r#"{"type":"system","model":"default"}"#),
        None
    );
    assert_eq!(
        extract_claude_model_from_line(r#"{"type":"user","model":"claude-opus-4-6"}"#),
        None
    );
}

#[tokio::test]
async fn integration_mock_codex_resolves_and_emits_live_metadata() {
    let Some(py) = find_python() else {
        return;
    };

    let tmp = tempfile::tempdir().unwrap();
    let script_path = tmp.path().join("mock_codex_meta.py");
    std::fs::write(
        &script_path,
        r#"
import json, os, sys

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    rpc_id = msg.get("id")
    params = msg.get("params") or {}
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"ok": True}}), flush=True)
    elif method == "model/list":
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"data": [{"id": "gpt-6.1-sol", "isDefault": True, "defaultReasoningEffort": "medium"}]}}), flush=True)
    elif method == "config/read":
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"config": {"model": "gpt-6-astra", "model_reasoning_effort": "medium", "service_tier": None}}}), flush=True)
    elif method == "thread/start":
        scenario = os.environ.get("META_SCENARIO", "priority")
        if scenario == "priority":
            res = {"thread": {"id": "th-meta-1"}, "model": "gpt-6.1-sol", "reasoningEffort": "high", "serviceTier": "priority"}
        else:
            res = {"thread": {"id": "th-meta-2"}, "model": "gpt-6.1-sol", "reasoningEffort": "low"}
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": res}), flush=True)
    elif method == "thread/resume":
        tid = params["threadId"]
        res = {"thread": {"id": tid}, "model": "gpt-old", "reasoningEffort": "xhigh", "serviceTier": "priority"}
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": res}), flush=True)
    elif method == "turn/start":
        tid = params["threadId"]
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "result": {"turn": {"id": "turn-1"}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "item/agentMessage/delta", "params": {"threadId": tid, "turnId": "turn-1", "delta": "ok"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "turn/completed", "params": {"threadId": tid, "turn": {"id": "turn-1", "status": "completed"}}}), flush=True)
"#,
    )
    .unwrap();

    let runtime = AgentRuntime::new();
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-codex-meta".to_string(),
        display_name: "Mock Codex Meta".to_string(),
        command: vec![py, script_path.to_string_lossy().into_owned()],
        protocol: AgentProtocolKind::CodexAppServer,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });

    // 1. Fresh thread/start with CLI defaults (None) and priority serviceTier -> resolves live before TextDelta.
    let (tx1, mut rx1) = mpsc::channel(128);
    let mut req1 = AgentTurnRequest::new("th-m1", "t1", "mock-codex-meta", tmp.path(), "Hello");
    req1.extra_env
        .insert("META_SCENARIO".into(), "priority".into());
    let out1 = runtime
        .run_turn(
            req1,
            tx1,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        )
        .await
        .expect("codex turn 1");
    let mut evs1 = Vec::new();
    while let Ok(ev) = rx1.try_recv() {
        evs1.push(ev);
    }
    let meta_pos = evs1
        .iter()
        .position(|ev| matches!(ev, AgentRuntimeEvent::MetadataResolved { .. }))
        .expect("MetadataResolved emitted");
    let delta_pos = evs1
        .iter()
        .position(|ev| matches!(ev, AgentRuntimeEvent::TextDelta { .. }))
        .expect("TextDelta emitted");
    assert!(meta_pos < delta_pos, "MetadataResolved must arrive before TextDelta");
    assert!(matches!(
        &evs1[meta_pos],
        AgentRuntimeEvent::MetadataResolved {
            model_id: Some(m),
            reasoning_effort: Some(e),
            inference_speed: Some(s),
        } if m == "gpt-6.1-sol" && e == "high" && s == "fast"
    ));
    assert_eq!(out1.resolved_model_id.as_deref(), Some("gpt-6.1-sol"));
    assert_eq!(out1.resolved_reasoning_effort.as_deref(), Some("high"));
    assert_eq!(out1.resolved_inference_speed.as_deref(), Some("fast"));

    // 2. Fresh thread/start without serviceTier -> defaults speed to "standard".
    let (tx2, mut rx2) = mpsc::channel(128);
    let mut req2 = AgentTurnRequest::new("th-m2", "t2", "mock-codex-meta", tmp.path(), "Hello");
    req2.extra_env
        .insert("META_SCENARIO".into(), "standard".into());
    let out2 = runtime
        .run_turn(
            req2,
            tx2,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        )
        .await
        .expect("codex turn 2");
    assert_eq!(out2.resolved_model_id.as_deref(), Some("gpt-6.1-sol"));
    assert_eq!(out2.resolved_reasoning_effort.as_deref(), Some("low"));
    assert_eq!(out2.resolved_inference_speed.as_deref(), Some("standard"));
    let mut saw_std = false;
    while let Ok(ev) = rx2.try_recv() {
        if let AgentRuntimeEvent::MetadataResolved {
            inference_speed, ..
        } = ev
        {
            saw_std = inference_speed.as_deref() == Some("standard");
        }
    }
    assert!(saw_std);

    // 3. Resumed thread where config/read restores defaults over old thread overrides.
    let (tx3, mut rx3) = mpsc::channel(128);
    let mut req3 = AgentTurnRequest::new("th-m3", "t3", "mock-codex-meta", tmp.path(), "Resume");
    req3.native_session_id = Some("th-meta-1".into());
    let out3 = runtime
        .run_turn(
            req3,
            tx3,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        )
        .await
        .expect("codex turn 3");
    assert_eq!(out3.resolved_model_id.as_deref(), Some("gpt-6-astra"));
    assert_eq!(out3.resolved_reasoning_effort.as_deref(), Some("medium"));
    assert_eq!(out3.resolved_inference_speed.as_deref(), Some("standard"));
    let mut saw_resumed = false;
    while let Ok(ev) = rx3.try_recv() {
        if let AgentRuntimeEvent::MetadataResolved {
            model_id,
            reasoning_effort,
            inference_speed,
        } = ev
        {
            saw_resumed = model_id.as_deref() == Some("gpt-6-astra")
                && reasoning_effort.as_deref() == Some("medium")
                && inference_speed.as_deref() == Some("standard");
        }
    }
    assert!(saw_resumed);

    runtime.shutdown().await;
}

#[tokio::test]
async fn integration_mock_claude_resolves_and_emits_live_metadata() {
    let Some(py) = find_python() else {
        return;
    };

    let tmp = tempfile::tempdir().unwrap();
    let script_path = tmp.path().join("mock_claude_meta.py");
    std::fs::write(
        &script_path,
        r#"
import json, os, sys

mode = os.environ.get("CLAUDE_META_MODE", "init")
for line in sys.stdin:
    if not line.strip():
        continue
    _ = json.loads(line)
    if mode == "init":
        print(json.dumps({"type": "system", "subtype": "init", "session_id": "cl-m-1", "model": "claude-sonnet-4-6"}), flush=True)
        # Subagent message must not override turn model
        print(json.dumps({"type": "assistant", "parent_tool_use_id": "toolu_sub", "message": {"model": "claude-haiku-4-5", "content": []}}), flush=True)
        # Same main model repeated on assistant message must not emit duplicate event
        print(json.dumps({"type": "assistant", "message": {"model": "claude-sonnet-4-6", "content": [{"type": "text", "text": "hello"}]}}), flush=True)
        print(json.dumps({"type": "result", "is_error": False, "session_id": "cl-m-1", "result": "hello"}), flush=True)
    else:
        # No system init; model appears only in assistant message
        print(json.dumps({"type": "assistant", "message": {"model": "claude-opus-4-6", "content": [{"type": "text", "text": "hi"}]}}), flush=True)
        print(json.dumps({"type": "result", "is_error": False, "session_id": "cl-m-2", "result": "hi"}), flush=True)
"#,
    )
    .unwrap();

    let runtime = AgentRuntime::new();
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-claude-meta".to_string(),
        display_name: "Mock Claude Meta".to_string(),
        command: vec![py, script_path.to_string_lossy().into_owned()],
        protocol: AgentProtocolKind::ClaudeStreamJson,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });

    // 1. Request leaves model at None (CLI default) but sets effort="high":
    //    emits initial MetadataResolved(None, Some("high"), None), then updates to Some("claude-sonnet-4-6") on system init.
    let (tx1, mut rx1) = mpsc::channel(128);
    let mut req1 = AgentTurnRequest::new("th-cl-m1", "t1", "mock-claude-meta", tmp.path(), "Hi");
    req1.reasoning_effort = Some("high".into());
    req1.extra_env.insert("CLAUDE_META_MODE".into(), "init".into());
    let out1 = runtime
        .run_turn(
            req1,
            tx1,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        )
        .await
        .expect("claude turn 1");
    let mut meta_evs1 = Vec::new();
    while let Ok(ev) = rx1.try_recv() {
        if let AgentRuntimeEvent::MetadataResolved {
            model_id,
            reasoning_effort,
            inference_speed,
        } = ev
        {
            meta_evs1.push((model_id, reasoning_effort, inference_speed));
        }
    }
    assert_eq!(
        meta_evs1,
        vec![
            (None, Some("high".to_string()), None),
            (
                Some("claude-sonnet-4-6".to_string()),
                Some("high".to_string()),
                None,
            ),
        ]
    );
    assert_eq!(
        out1.resolved_model_id.as_deref(),
        Some("claude-sonnet-4-6")
    );
    assert_eq!(out1.resolved_reasoning_effort.as_deref(), Some("high"));
    assert_eq!(out1.resolved_inference_speed, None);

    // 2. Assistant-only model discovery without system init.
    let (tx2, mut rx2) = mpsc::channel(128);
    let mut req2 = AgentTurnRequest::new("th-cl-m2", "t2", "mock-claude-meta", tmp.path(), "Hi");
    req2.extra_env
        .insert("CLAUDE_META_MODE".into(), "assistant_only".into());
    let out2 = runtime
        .run_turn(
            req2,
            tx2,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        )
        .await
        .expect("claude turn 2");
    let mut meta_evs2 = Vec::new();
    while let Ok(ev) = rx2.try_recv() {
        if let AgentRuntimeEvent::MetadataResolved {
            model_id,
            reasoning_effort,
            inference_speed,
        } = ev
        {
            meta_evs2.push((model_id, reasoning_effort, inference_speed));
        }
    }
    assert_eq!(
        meta_evs2,
        vec![(Some("claude-opus-4-6".to_string()), None, None)]
    );
    assert_eq!(out2.resolved_model_id.as_deref(), Some("claude-opus-4-6"));

    runtime.shutdown().await;
}

#[tokio::test]
async fn integration_mock_acp_resolves_and_emits_live_metadata() {
    let Some(py) = find_python() else {
        return;
    };

    let tmp = tempfile::tempdir().unwrap();
    let script_path = tmp.path().join("mock_acp_meta.py");
    std::fs::write(
        &script_path,
        r#"
import json, sys

def send(**payload):
    print(json.dumps(dict(jsonrpc="2.0", **payload)), flush=True)

for line in sys.stdin:
    if not line.strip():
        continue
    msg = json.loads(line)
    mid = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}
    if method == "initialize":
        send(id=mid, result={"protocolVersion": 1, "agentCapabilities": {"loadSession": True}})
    elif method == "session/new":
        send(id=mid, result={
            "sessionId": "acp-meta-1",
            "configOptions": [
                {"id": "model", "currentValue": "gemini-4-carbon", "options": [{"value": "gemini-4-carbon"}, {"value": "gemini-4-neon"}]},
                {"id": "thought_level", "currentValue": "high", "options": ["low", "medium", "high"]},
                {"id": "mode", "currentValue": "default", "options": ["default", "plan"]}
            ]
        })
    elif method == "session/set_config_option":
        cid = params.get("configId")
        val = params.get("value")
        if cid == "model" and val == "gemini-4-neon":
            send(id=mid, result={
                "configOptions": [
                    {"id": "model", "currentValue": "gemini-4-neon", "options": [{"value": "gemini-4-carbon"}, {"value": "gemini-4-neon"}]},
                    {"id": "thought_level", "currentValue": "medium", "options": ["low", "medium", "high"]},
                    {"id": "mode", "currentValue": "default", "options": ["default", "plan"]}
                ]
            })
        else:
            send(id=mid, result={"ok": True})
    elif method == "session/prompt":
        send(method="session/update", params={"sessionId": "acp-meta-1", "update": {"sessionUpdate": "agent_message_chunk", "content": {"text": "acp-ok"}}})
        send(id=mid, result={"stopReason": "end_turn"})
"#,
    )
    .unwrap();

    let runtime = AgentRuntime::new();
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-acp-meta".to_string(),
        display_name: "Mock ACP Meta".to_string(),
        command: vec![py, script_path.to_string_lossy().into_owned()],
        protocol: AgentProtocolKind::Acp,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });

    // 1. CLI defaults (all None) -> resolves baseline model & effort from ACP configOptions before TextDelta.
    let (tx1, mut rx1) = mpsc::channel(128);
    let req1 = AgentTurnRequest::new("th-acp-m1", "t1", "mock-acp-meta", tmp.path(), "Hello");
    let out1 = runtime
        .run_turn(
            req1,
            tx1,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        )
        .await
        .expect("acp turn 1");
    let mut evs1 = Vec::new();
    while let Ok(ev) = rx1.try_recv() {
        evs1.push(ev);
    }
    let meta_pos = evs1
        .iter()
        .position(|ev| matches!(ev, AgentRuntimeEvent::MetadataResolved { .. }))
        .expect("MetadataResolved emitted");
    let delta_pos = evs1
        .iter()
        .position(|ev| matches!(ev, AgentRuntimeEvent::TextDelta { .. }))
        .expect("TextDelta emitted");
    assert!(meta_pos < delta_pos);
    assert!(matches!(
        &evs1[meta_pos],
        AgentRuntimeEvent::MetadataResolved {
            model_id: Some(m),
            reasoning_effort: Some(e),
            inference_speed: None,
        } if m == "gemini-4-carbon" && e == "high"
    ));
    assert_eq!(out1.resolved_model_id.as_deref(), Some("gemini-4-carbon"));
    assert_eq!(out1.resolved_reasoning_effort.as_deref(), Some("high"));
    assert_eq!(out1.resolved_inference_speed, None);

    // 2. Warm reuse switching model to gemini-4-neon with effort left at None & speed="fast":
    //    picks up updated baseline_effort="medium" from set_config_option reply.
    let (tx2, mut rx2) = mpsc::channel(128);
    let mut req2 = AgentTurnRequest::new("th-acp-m1", "t2", "mock-acp-meta", tmp.path(), "Second");
    req2.native_session_id = out1.native_session_id.clone();
    req2.model_id = Some("gemini-4-neon".into());
    req2.inference_speed = Some("fast".into());
    let out2 = runtime
        .run_turn(
            req2,
            tx2,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        )
        .await
        .expect("acp turn 2");
    assert_eq!(out2.resolved_model_id.as_deref(), Some("gemini-4-neon"));
    assert_eq!(out2.resolved_reasoning_effort.as_deref(), Some("medium"));
    assert_eq!(out2.resolved_inference_speed.as_deref(), Some("fast"));
    let mut saw_meta2 = false;
    while let Ok(ev) = rx2.try_recv() {
        if let AgentRuntimeEvent::MetadataResolved {
            model_id,
            reasoning_effort,
            inference_speed,
        } = ev
        {
            saw_meta2 = model_id.as_deref() == Some("gemini-4-neon")
                && reasoning_effort.as_deref() == Some("medium")
                && inference_speed.as_deref() == Some("fast");
        }
    }
    assert!(saw_meta2);

    runtime.shutdown().await;
}

#[tokio::test]
async fn claude_cancel_during_permission_gate_and_midstream_eof_crash() {
    let Some(py) = find_python() else {
        return;
    };

    struct HangingPermissionGate {
        entered: Arc<tokio::sync::Notify>,
    }

    #[async_trait]
    impl PermissionGate for HangingPermissionGate {
        async fn request_approval(&self, _prompt: ApprovalPrompt) -> ApprovalDecision {
            self.entered.notify_one();
            std::future::pending::<ApprovalDecision>().await
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let gate_script = tmp.path().join("mock_claude_hang_gate.py");
    std::fs::write(
        &gate_script,
        r#"
import json, sys, time
_ = sys.stdin.readline()
print(json.dumps({"type": "system", "session_id": "claude-hang-1"}), flush=True)
print(json.dumps({
    "type": "control_request",
    "request_id": "perm-hang-1",
    "request": {"subtype": "can_use_tool", "tool_name": "Bash", "input": {"command": "echo hi"}}
}), flush=True)
time.sleep(30)
"#,
    )
    .unwrap();

    let crash_script = tmp.path().join("mock_claude_crash.py");
    std::fs::write(
        &crash_script,
        r#"
import json, sys
_ = sys.stdin.readline()
print(json.dumps({"type": "system", "session_id": "claude-crash-1"}), flush=True)
print(json.dumps({
    "type": "stream_event",
    "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Partial output before crash"}}
}), flush=True)
sys.exit(1)
"#,
    )
    .unwrap();

    let runtime = AgentRuntime::new();
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-claude-hang".to_string(),
        display_name: "Mock Claude Hang".to_string(),
        command: vec![py.clone(), gate_script.to_string_lossy().into_owned()],
        protocol: AgentProtocolKind::ClaudeStreamJson,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });
    runtime.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock-claude-crash".to_string(),
        display_name: "Mock Claude Crash".to_string(),
        command: vec![py, crash_script.to_string_lossy().into_owned()],
        protocol: AgentProtocolKind::ClaudeStreamJson,
        env_allowlist: Vec::new(),
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    });

    // 1. Cancel while blocked inside permission gate must return Cancelled promptly.
    let entered = Arc::new(tokio::sync::Notify::new());
    let gate = Arc::new(HangingPermissionGate {
        entered: Arc::clone(&entered),
    });
    let (tx, _rx) = mpsc::channel(64);
    let mut req = AgentTurnRequest::new(
        "th-cl-cancel",
        "t-cancel",
        "mock-claude-hang",
        tmp.path(),
        "Run command",
    );
    req.execution_mode = AgentExecutionMode::Supervised;
    let cancel = ollie_agents::CancellationToken::new();
    let cancel_trigger = cancel.clone();
    let waiter = tokio::spawn(async move {
        entered.notified().await;
        cancel_trigger.cancel();
    });
    let out = tokio::time::timeout(
        Duration::from_secs(5),
        runtime.run_controlled(&req, tx, gate, Arc::new(CancelQuestionGate), cancel),
    )
    .await
    .expect("cancel during permission gate must not hang")
    .expect("turn outcome");
    waiter.await.unwrap();
    assert_eq!(out.status, TurnOutcomeStatus::Cancelled);

    // 2. Mid-stream crash after partial output without terminal result must fail (not Completed).
    let (tx2, _rx2) = mpsc::channel(64);
    let req2 = AgentTurnRequest::new(
        "th-cl-crash",
        "t-crash",
        "mock-claude-crash",
        tmp.path(),
        "Crash mid-stream",
    );
    let out2 = runtime
        .run_turn(
            req2,
            tx2,
            Arc::new(AutoAllowPermissionGate),
            Arc::new(CancelQuestionGate),
        )
        .await
        .expect("crash outcome");
    assert_eq!(out2.status, TurnOutcomeStatus::Failed);
    assert!(out2.answer_text.contains("Partial output before crash"));

    runtime.shutdown().await;
}

#[tokio::test]
#[ignore = "Manual live smoke test against host-installed CLI agents"]
async fn live_host_doctor_smoke_test() {
    let runtime = AgentRuntime::new();
    let items = runtime.run_doctor().await;
    for item in &items {
        println!(
            "AGENT={} installed={} live={} version={:?} efforts={:?} speeds={:?} models={}",
            item.agent_id,
            item.installed,
            item.models_live,
            item.version,
            item.supported_efforts,
            item.supported_speeds,
            item.models.len()
        );
        if item.installed {
            for m in &item.models {
                println!(
                    "  - {} ({}) default={} ctx={:?} efforts={:?} default_effort={:?} speeds={:?}",
                    m.id,
                    m.display_name,
                    m.is_default,
                    m.context_window,
                    m.supported_efforts,
                    m.default_effort,
                    m.supported_speeds
                );
            }
        }
    }
    runtime.shutdown().await;
}
