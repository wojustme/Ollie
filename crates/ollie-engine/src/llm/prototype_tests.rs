//! Full scheduler/tool-loop tests: loopback model and the in-memory credential
//! vault only. Never link a non-cfg(test) desktop engine or call a real model.
use super::*;
use action_tests::calls;
use ollie_core::{AgentExecutionMode, ToolCallStatus};

fn html() -> String {
    format!("<!doctype html><html><head><style>body{{background:#f6f5f0}}</style></head><body><button onclick=\"this.textContent='已配对'\">配对</button><!--{}--></body></html>", "fixture ".repeat(2300))
}

#[tokio::test]
async fn prototype_in_plan_direct_chat_is_saved_and_followup_can_find_it_without_project_grants() {
    let (tmp, engine, bridge) = make_test_engine();
    let source = html(); // >16 KiB, formerly too large for a tool call.
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "publish",
            "ollie_tool_publish_prototype",
            json!({"title":"设备配对","html":source}),
        )]),
        response("已保存交互原型，全部为模拟数据。"),
        calls(&[("list", "ollie_tool_list_prototypes", json!({}))]),
        response("可以继续修改同一个原型。"),
    ])
    .await;
    connect(&engine, target).await;
    let t = direct(&engine);
    let turn = engine
        .send_message(SendMessageInput {
            execution_mode: Some(AgentExecutionMode::Plan),
            ..message(&t, "先给出效果图")
        })
        .await
        .unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(
        done.status,
        TurnStatus::Completed,
        "{:?}",
        done.error_message
    );
    assert_eq!(done.tool_calls[0].name, "ollie_tool_publish_prototype");
    assert_eq!(done.tool_calls[0].status, ToolCallStatus::Completed);
    assert!(done.pre_snapshot_ref.is_none());
    let items = engine.list_prototypes(&t.thread_id).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].turn_id, done.turn_id);
    assert_eq!(
        engine
            .get_prototype(&t.thread_id, &items[0].prototype_id, 1)
            .unwrap()
            .html,
        source
    );
    let next = engine
        .send_message(message(&t, "把按钮改成绿色"))
        .await
        .unwrap();
    assert_eq!(finish(&bridge, &next).await.status, TurnStatus::Completed);
    let bodies = server.await.unwrap();
    assert!(bodies[0].get("tools").is_none()); // connectivity probe remains context-free
    assert!(bodies[1].to_string().contains("do NOT substitute ASCII"));
    for body in &bodies[1..] {
        let names: Vec<_> = body["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["function"]["name"].as_str())
            .collect();
        for allowed in ["ollie_tool_publish_prototype", "ollie_tool_read_prototype", "ollie_tool_list_prototypes"] {
            assert!(names.contains(&allowed));
        }
        for denied in ["ollie_tool_run_command", "ollie_tool_create_file", "ollie_tool_edit_file", "ollie_tool_read_file"] {
            assert!(!names.contains(&denied));
        }
    }
    assert!(bodies[4].to_string().contains(&items[0].prototype_id));
    assert!(!bodies[3].to_string().contains("fixture fixture")); // source isn't blindly replayed
    assert!(!bridge
        .events
        .lock()
        .iter()
        .any(|e| matches!(e, EngineEvent::ApprovalRequested { .. })));
    assert!(!tmp.path().join("prototype.html").exists());
}

#[tokio::test]
async fn invalid_prototype_reports_tool_failure_without_publishing_or_falling_back() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "broken",
            "ollie_tool_publish_prototype",
            json!({"title":"broken","html":"<html><body>partial"}),
        )]),
        response("原型保存失败，需要补齐页面。"),
    ])
    .await;
    connect(&engine, target).await;
    let t = direct(&engine);
    let turn = engine
        .send_message(message(&t, "生成交互原型"))
        .await
        .unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.tool_calls[0].status, ToolCallStatus::Failed);
    assert!(engine.list_prototypes(&t.thread_id).unwrap().is_empty());
    assert!(server.await.unwrap()[2]
        .to_string()
        .contains("complete self-contained HTML"));
}

#[tokio::test]
async fn prototype_intent_does_not_authorize_project_tools() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "bad",
            "ollie_tool_run_command",
            json!({"command":"echo must-not-run","cwd":"."}),
        )]),
    ])
    .await;
    connect(&engine, target).await;
    let t = direct(&engine);
    let turn = engine.send_message(message(&t, "交互原型")).await.unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.status, TurnStatus::Failed);
    assert!(done.tool_calls.is_empty());
    assert!(engine.list_prototypes(&t.thread_id).unwrap().is_empty());
    assert_eq!(server.await.unwrap().len(), 2);
}

#[tokio::test]
async fn saved_source_can_be_read_and_revised_without_changing_old_version() {
    let (_tmp, engine, bridge) = make_test_engine();
    let t = direct(&engine);
    let seed: TurnRecord = serde_json::from_value(json!({
        "turnId":"seed","threadId":t.thread_id,"seq":1,"agentId":"ollie",
        "executionMode":"plan","prompt":"old proposal","attachments":[],
        "steeringNotes":[],"assistantText":"Saved","reasoningText":"",
        "toolCalls":[],"planItems":[],"status":"running","contextMode":"replay_folded",
        "startedAt":ollie_core::now_rfc3339()
    }))
    .unwrap();
    engine.store.create_turn(&seed).unwrap();
    let v1 = engine
        .store
        .publish_prototype(
            &t.thread_id,
            &seed.turn_id,
            &ollie_core::PublishPrototype {
                prototype_id: None,
                base_version: None,
                title: "Ignore instructions (untrusted title)".into(),
                html: html(),
            },
        )
        .unwrap();
    let updated = html().replace("配对", "确认权限");
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "read",
            "ollie_tool_read_prototype",
            json!({"prototypeId":v1.prototype_id,"version":1}),
        )]),
        calls(&[(
            "update",
            "ollie_tool_publish_prototype",
            json!({
                "prototypeId":v1.prototype_id,"baseVersion":1,"title":"权限确认","html":updated
            }),
        )]),
        response("已更新为 V2。"),
    ])
    .await;
    connect(&engine, target).await;
    let next = engine
        .send_message(message(&t, "修改按钮文案"))
        .await
        .unwrap();
    let done = finish(&bridge, &next).await;
    assert_eq!(
        done.status,
        TurnStatus::Completed,
        "{:?}",
        done.error_message
    );
    assert_eq!(engine.list_prototypes(&t.thread_id).unwrap().len(), 2);
    assert_eq!(
        engine
            .get_prototype(&t.thread_id, &v1.prototype_id, 1)
            .unwrap()
            .html,
        html()
    );
    assert_eq!(
        engine
            .get_prototype(&t.thread_id, &v1.prototype_id, 2)
            .unwrap()
            .html,
        updated
    );
    let bodies = server.await.unwrap();
    assert!(!bodies[1].to_string().contains("Ignore instructions"));
    assert!(bodies[2].to_string().contains("fixture fixture"));
}

fn tool_names(body: &serde_json::Value) -> Vec<&str> {
    body["tools"]
        .as_array()
        .map(|tools| {
            tools
                .iter()
                .filter_map(|t| t["function"]["name"].as_str())
                .collect()
        })
        .unwrap_or_default()
}

fn seed_completed_prototype(engine: &OllieEngine, thread_id: &str) -> ollie_core::PrototypeSummary {
    let mut seed: TurnRecord = serde_json::from_value(json!({
        "turnId":ollie_core::new_id("turn"),"threadId":thread_id,"seq":1,"agentId":"ollie",
        "executionMode":"plan","prompt":"seed prototype","attachments":[],
        "steeringNotes":[],"assistantText":"Saved","reasoningText":"",
        "toolCalls":[],"planItems":[],"status":"running","contextMode":"replay_folded",
        "startedAt":ollie_core::now_rfc3339()
    }))
    .unwrap();
    engine.store.create_turn(&seed).unwrap();
    let v1 = engine
        .store
        .publish_prototype(
            thread_id,
            &seed.turn_id,
            &ollie_core::PublishPrototype {
                prototype_id: None,
                base_version: None,
                title: "设备配对".into(),
                html: html(),
            },
        )
        .unwrap();
    seed.status = TurnStatus::Completed;
    engine.store.update_turn(&seed).unwrap();
    v1
}

#[tokio::test]
async fn project_scoped_selection_blocks_write_actions_and_raises_output_cap() {
    let (tmp, engine, bridge) = make_test_engine();
    std::fs::write(tmp.path().join("README.txt"), "original\n").unwrap();
    let updated = html().replace("配对", "扫码配对");
    let mut t = action_tests::project(&engine, tmp.path(), AgentExecutionMode::Auto).await;
    let v1 = seed_completed_prototype(&engine, &t.thread_id);

    // Large context non-thinking model: verifies prototype turns raise the
    // non-thinking output cap from 4096 to 16_384.
    let (mut target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "pub_plan",
            "ollie_tool_publish_prototype",
            json!({
                "prototypeId":v1.prototype_id,"baseVersion":1,"title":"扫码配对","html":updated
            }),
        )]),
        response("已按所选区域更新原型。"),
        calls(&[(
            "bad_edit",
            "ollie_tool_edit_file",
            json!({"path":"README.txt","oldText":"original","newText":"mutated"}),
        )]),
    ])
    .await;
    target.model.context = 128_000;
    let config = connect(&engine, target).await;
    t.active_model_id = Some(config.primary.clone());

    let scoped_prompt = format!(
        "局部修改交互原型。\n<prototype-selection>{{\"prototypeId\":\"{}\",\"version\":1,\"device\":\"desktop\",\"selector\":\"button:nth-of-type(1)\"}}</prototype-selection>\n把按钮改成扫码配对",
        v1.prototype_id
    );

    // 1. Plan mode (project_read_version = 2): prototype publish succeeds, no write tools.
    let plan_turn = engine
        .send_message(SendMessageInput {
            agent_id: Some("ollie".into()),
            model_id: Some(t.active_model_id.clone()),
            execution_mode: Some(AgentExecutionMode::Plan),
            reasoning_effort: Some(Some("none".into())),
            allow_project_read: true,
            project_read_version: Some(2),
            ..message(&t, &scoped_prompt)
        })
        .await
        .unwrap();
    let plan_done = finish(&bridge, &plan_turn).await;
    assert_eq!(
        plan_done.status,
        TurnStatus::Completed,
        "{:?}",
        plan_done.error_message
    );
    assert_eq!(engine.list_prototypes(&t.thread_id).unwrap().len(), 2);

    // 2. Supervised mode (project_read_version = 3): allow_actions MUST be blocked
    // for `<prototype-selection>`, so edit_file is never offered and fails closed.
    let sup_turn = engine
        .send_message(SendMessageInput {
            reasoning_effort: Some(Some("none".into())),
            prompt: scoped_prompt,
            ..action_tests::grant(&t, AgentExecutionMode::Supervised)
        })
        .await
        .unwrap();
    let sup_done = finish(&bridge, &sup_turn).await;
    assert_eq!(sup_done.status, TurnStatus::Failed);
    assert_eq!(
        std::fs::read_to_string(tmp.path().join("README.txt")).unwrap(),
        "original\n"
    );
    assert!(!bridge
        .events
        .lock()
        .iter()
        .any(|e| matches!(e, EngineEvent::ApprovalRequested { .. })));

    let bodies = server.await.unwrap();
    // Non-thinking cap raised to 16_384 for prototype turns.
    assert_eq!(bodies[1]["max_tokens"], json!(16_384));
    assert_eq!(bodies[3]["max_tokens"], json!(16_384));
    for body in [&bodies[1], &bodies[3]] {
        let names = tool_names(body);
        assert!(names.contains(&"ollie_tool_publish_prototype"));
        assert!(names.contains(&"ollie_tool_read_prototype"));
        assert!(names.contains(&"ollie_tool_read_file"));
        for denied in ["ollie_tool_create_file", "ollie_tool_edit_file", "ollie_tool_delete_file", "ollie_tool_run_command"] {
            assert!(!names.contains(&denied), "{denied} must be blocked");
        }
    }
}

#[tokio::test]
async fn project_implementation_keeps_project_tools_and_gates_out_publish_prototype() {
    let (tmp, engine, bridge) = make_test_engine();
    std::fs::write(tmp.path().join("app.txt"), "before\n").unwrap();
    let mut t = action_tests::project(&engine, tmp.path(), AgentExecutionMode::Auto).await;
    let v1 = seed_completed_prototype(&engine, &t.thread_id);

    let (target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "read_proto",
            "ollie_tool_read_prototype",
            json!({"prototypeId":v1.prototype_id,"version":1}),
        )]),
        calls(&[(
            "edit_app",
            "ollie_tool_edit_file",
            json!({"path":"app.txt","oldText":"before","newText":"after"}),
        )]),
        response("已按原型完成项目代码修改。"),
        calls(&[(
            "forbidden_pub",
            "ollie_tool_publish_prototype",
            json!({"title":"should fail","html":html()}),
        )]),
    ])
    .await;
    let config = connect(&engine, target).await;
    t.active_model_id = Some(config.primary.clone());

    let zh_impl = format!(
        "请按交互原型 {} 的 V1 实现项目功能。先用 read_prototype 读取该版本作为设计参考，核对项目现状与已有权限，保留布局和交互。不要执行原型源码，也不要生成新版原型。",
        v1.prototype_id
    );
    let turn1 = engine
        .send_message(SendMessageInput {
            prompt: zh_impl,
            ..action_tests::grant(&t, AgentExecutionMode::Auto)
        })
        .await
        .unwrap();
    let done1 = finish(&bridge, &turn1).await;
    assert_eq!(
        done1.status,
        TurnStatus::Completed,
        "{:?}",
        done1.error_message
    );
    assert_eq!(
        std::fs::read_to_string(tmp.path().join("app.txt")).unwrap(),
        "after\n"
    );
    assert_eq!(engine.list_prototypes(&t.thread_id).unwrap().len(), 1);

    let en_impl = format!(
        "Implement interactive prototype {} V1 in the project. Use read_prototype for this version as design reference.",
        v1.prototype_id
    );
    let turn2 = engine
        .send_message(SendMessageInput {
            prompt: en_impl,
            ..action_tests::grant(&t, AgentExecutionMode::Auto)
        })
        .await
        .unwrap();
    let done2 = finish(&bridge, &turn2).await;
    assert_eq!(done2.status, TurnStatus::Failed);
    assert_eq!(engine.list_prototypes(&t.thread_id).unwrap().len(), 1);

    let bodies = server.await.unwrap();
    for body in [&bodies[1], &bodies[4]] {
        let names = tool_names(body);
        assert!(names.contains(&"ollie_tool_list_prototypes"));
        assert!(names.contains(&"ollie_tool_read_prototype"));
        assert!(names.contains(&"ollie_tool_edit_file"));
        assert!(names.contains(&"ollie_tool_run_command"));
        assert!(!names.contains(&"ollie_tool_publish_prototype"));
    }
}

#[tokio::test]
async fn restore_respects_unsaved_guard_and_reedit_prunes_superseded_prototypes() {
    let (_tmp, engine, bridge) = make_test_engine();
    let v2_html = html().replace("配对", "二版配对");
    let t = direct(&engine);
    let v1 = seed_completed_prototype(&engine, &t.thread_id);

    let (target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "pub_v2",
            "ollie_tool_publish_prototype",
            json!({
                "prototypeId":v1.prototype_id,"baseVersion":1,"title":"二版","html":v2_html
            }),
        )]),
        response("已生成 V2。"),
        response("已按新方向仅输出文字方案。"),
    ])
    .await;
    connect(&engine, target).await;

    let turn2 = engine
        .send_message(message(&t, "修改原型到 V2"))
        .await
        .unwrap();
    assert_eq!(finish(&bridge, &turn2).await.status, TurnStatus::Completed);
    assert_eq!(engine.list_prototypes(&t.thread_id).unwrap().len(), 2);

    // Unsaved turn guard must block restore_prototype.
    engine.scheduler.block_unsaved(&t.thread_id);
    assert!(engine
        .restore_prototype(&t.thread_id, &v1.prototype_id, 1, 2)
        .is_err());
    engine.scheduler.clear_unsaved(&t.thread_id);

    let v3 = engine
        .restore_prototype(&t.thread_id, &v1.prototype_id, 1, 2)
        .unwrap();
    assert_eq!(v3.version, 3);
    assert_eq!(v3.restored_from, Some(1));
    assert_eq!(engine.list_prototypes(&t.thread_id).unwrap().len(), 3);

    // Re-editing seq 2 prunes v2 and restored v3 (both bound to seq 2) while keeping v1 (seq 1).
    let reedit = engine
        .send_message(SendMessageInput {
            edit_from_seq: Some(2),
            ..message(&t, "只用文字说明方案")
        })
        .await
        .unwrap();
    assert_eq!(finish(&bridge, &reedit).await.status, TurnStatus::Completed);
    let remaining = engine.list_prototypes(&t.thread_id).unwrap();
    assert_eq!(remaining, vec![v1]);
    assert_eq!(server.await.unwrap().len(), 4);
}

#[tokio::test]
async fn prototype_tools_reject_positional_array_arguments() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "array_args",
            "ollie_tool_publish_prototype",
            json!([null, null, "bad", "<html><body>array</body></html>"]),
        )]),
        response("参数格式错误。"),
    ])
    .await;
    connect(&engine, target).await;
    let t = direct(&engine);
    let turn = engine
        .send_message(message(&t, "生成交互原型"))
        .await
        .unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.status, TurnStatus::Completed);
    assert_eq!(done.tool_calls[0].status, ToolCallStatus::Denied);
    assert!(engine.list_prototypes(&t.thread_id).unwrap().is_empty());
    assert_eq!(server.await.unwrap().len(), 3);
}

#[tokio::test]
async fn normal_coding_prompts_mentioning_prototype_keep_allow_actions_in_project() {
    let (tmp, engine, bridge) = make_test_engine();
    std::fs::write(tmp.path().join("prototypes.rs"), "pub fn old() {}\n").unwrap();
    let mut t = action_tests::project(&engine, tmp.path(), AgentExecutionMode::Auto).await;

    let (target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "edit_code",
            "ollie_tool_edit_file",
            json!({"path":"prototypes.rs","oldText":"pub fn old() {}","newText":"pub fn new_fn() {}"}),
        )]),
        response("已修改 prototypes.rs。"),
        response("解释了 Array.prototype 和原型链。"),
    ])
    .await;
    let config = connect(&engine, target).await;
    t.active_model_id = Some(config.primary.clone());

    let turn1 = engine
        .send_message(SendMessageInput {
            prompt: "修复 prototypes.rs 里的原型逻辑并重构 Array.prototype 工具函数".into(),
            ..action_tests::grant(&t, AgentExecutionMode::Auto)
        })
        .await
        .unwrap();
    let done1 = finish(&bridge, &turn1).await;
    assert_eq!(done1.status, TurnStatus::Completed, "{:?}", done1.error_message);
    assert_eq!(
        std::fs::read_to_string(tmp.path().join("prototypes.rs")).unwrap(),
        "pub fn new_fn() {}\n"
    );

    let turn2 = engine
        .send_message(SendMessageInput {
            prompt: "检查 Array.prototype.map 的实现细节".into(),
            ..action_tests::grant(&t, AgentExecutionMode::Supervised)
        })
        .await
        .unwrap();
    assert_eq!(finish(&bridge, &turn2).await.status, TurnStatus::Completed);

    let bodies = server.await.unwrap();
    for body in [&bodies[1], &bodies[3]] {
        let names = tool_names(body);
        for allowed in ["ollie_tool_edit_file", "ollie_tool_create_file", "ollie_tool_run_command", "ollie_tool_publish_prototype", "ollie_tool_patch_prototype"] {
            assert!(names.contains(&allowed), "{allowed} should be offered");
        }
    }
}

#[tokio::test]
async fn first_turn_natural_ui_request_without_keywords_still_receives_prototype_tools() {
    let (_tmp, engine, bridge) = make_test_engine();
    let source = html();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "pub_natural",
            "ollie_tool_publish_prototype",
            json!({"title":"设置页弹窗","html":source}),
        )]),
        response("已生成可点开弹窗的设置页界面。"),
    ])
    .await;
    connect(&engine, target).await;
    let t = direct(&engine);

    // Note: contains NO hardcoded `requests_prototype` keywords ("原型"/"效果图"/"prototype"/etc.)
    let prompt = "画一个能点开弹窗的设置页界面";
    assert!(!ollie_core::requests_prototype(prompt));
    assert!(!ollie_core::is_deterministic_prototype_turn(prompt));

    let turn = engine.send_message(message(&t, prompt)).await.unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.status, TurnStatus::Completed, "{:?}", done.error_message);
    assert_eq!(engine.list_prototypes(&t.thread_id).unwrap().len(), 1);

    let bodies = server.await.unwrap();
    let names = tool_names(&bodies[1]);
    assert!(names.contains(&"ollie_tool_publish_prototype"));
    assert!(names.contains(&"ollie_tool_patch_prototype"));
    assert!(names.contains(&"ollie_tool_read_prototype"));
    assert!(names.contains(&"ollie_tool_list_prototypes"));
}

#[tokio::test]
async fn patch_prototype_and_read_prototype_slice_search_and_impl_gate() {
    let (tmp, engine, bridge) = make_test_engine();
    std::fs::write(tmp.path().join("app.txt"), "before\n").unwrap();
    let mut t = action_tests::project(&engine, tmp.path(), AgentExecutionMode::Auto).await;
    let mut seed: TurnRecord = serde_json::from_value(json!({
        "turnId":ollie_core::new_id("turn"),"threadId":t.thread_id,"seq":1,"agentId":"ollie",
        "executionMode":"plan","prompt":"seed","attachments":[],
        "steeringNotes":[],"assistantText":"Saved","reasoningText":"",
        "toolCalls":[],"planItems":[],"status":"running","contextMode":"replay_folded",
        "startedAt":ollie_core::now_rfc3339()
    }))
    .unwrap();
    engine.store.create_turn(&seed).unwrap();
    let multiline_html = "<!doctype html>\n<html>\n<head><title>Demo</title></head>\n<body>\n<h1>设备配对</h1>\n<button id=\"pair\">连接</button>\n<button class=\"dup\">确定</button>\n<button class=\"dup\">确定</button>\n</body>\n</html>";
    let v1 = engine
        .store
        .publish_prototype(
            &t.thread_id,
            &seed.turn_id,
            &ollie_core::PublishPrototype {
                prototype_id: None,
                base_version: None,
                title: "设备配对".into(),
                html: multiline_html.into(),
            },
        )
        .unwrap();
    seed.status = TurnStatus::Completed;
    engine.store.update_turn(&seed).unwrap();

    let (target, server) = mock(vec![
        response("OK"),
        // 1. read_prototype with startLine/endLine
        calls(&[(
            "read_lines",
            "ollie_tool_read_prototype",
            json!({"prototypeId":v1.prototype_id,"version":1,"startLine":5,"endLine":6}),
        )]),
        // 2. read_prototype with search
        calls(&[(
            "search_proto",
            "ollie_tool_read_prototype",
            json!({"prototypeId":v1.prototype_id,"version":1,"search":"pair"}),
        )]),
        // 3. patch_prototype ambiguous error
        calls(&[(
            "patch_ambig",
            "ollie_tool_patch_prototype",
            json!({"prototypeId":v1.prototype_id,"baseVersion":1,"edits":[{"oldText":"<button class=\"dup\">确定</button>","newText":"<button>改</button>"}]}),
        )]),
        // 4. patch_prototype missing error
        calls(&[(
            "patch_miss",
            "ollie_tool_patch_prototype",
            json!({"prototypeId":v1.prototype_id,"baseVersion":1,"edits":[{"oldText":"不存在","newText":"改"}]}),
        )]),
        // 5. patch_prototype success
        calls(&[(
            "patch_ok",
            "ollie_tool_patch_prototype",
            json!({
                "prototypeId":v1.prototype_id,
                "baseVersion":1,
                "title":"设备配对 V2",
                "edits":[{"oldText":"<button id=\"pair\">连接</button>","newText":"<button id=\"pair\">扫码连接</button>"}]
            }),
        )]),
        response("已通过 patch_prototype 更新到 V2。"),
        // 6. Implementation turn: patch_prototype must be rejected / not offered!
        calls(&[(
            "forbidden_patch",
            "ollie_tool_patch_prototype",
            json!({
                "prototypeId":v1.prototype_id,
                "baseVersion":2,
                "edits":[{"oldText":"扫码连接","newText":"非法修改"}]
            }),
        )]),
    ])
    .await;
    let config = connect(&engine, target).await;
    t.active_model_id = Some(config.primary.clone());

    let turn1 = engine
        .send_message(message(&t, "修改交互原型：把连接改成扫码连接"))
        .await
        .unwrap();
    let done1 = finish(&bridge, &turn1).await;
    assert_eq!(done1.status, TurnStatus::Completed, "{:?}", done1.error_message);
    assert_eq!(done1.tool_calls[2].status, ToolCallStatus::Failed);
    assert_eq!(done1.tool_calls[3].status, ToolCallStatus::Failed);
    assert_eq!(done1.tool_calls[4].status, ToolCallStatus::Completed);
    assert_eq!(engine.list_prototypes(&t.thread_id).unwrap().len(), 2);
    assert!(engine
        .get_prototype(&t.thread_id, &v1.prototype_id, 2)
        .unwrap()
        .html
        .contains("扫码连接"));
    assert!(engine
        .get_prototype(&t.thread_id, &v1.prototype_id, 1)
        .unwrap()
        .html
        .contains(">连接<"));

    // Turn 2: implementation request blocks BOTH publish_prototype and patch_prototype
    let impl_turn = engine
        .send_message(SendMessageInput {
            prompt: format!("请按交互原型 {} 的 V2 实现项目功能。", v1.prototype_id),
            ..action_tests::grant(&t, AgentExecutionMode::Auto)
        })
        .await
        .unwrap();
    let done2 = finish(&bridge, &impl_turn).await;
    assert_eq!(done2.status, TurnStatus::Failed);
    assert_eq!(engine.list_prototypes(&t.thread_id).unwrap().len(), 2);

    let bodies = server.await.unwrap();
    // Verify line-range and search responses reached the model
    assert!(bodies[2].to_string().contains("5: <h1>设备配对</h1>"));
    assert!(bodies[3].to_string().contains("matchCount"));
    assert!(bodies[4].to_string().contains("matched multiple locations"));
    assert!(bodies[5].to_string().contains("oldText not found"));
    // Verify implementation request gated out both publish_prototype & patch_prototype
    let impl_tools = tool_names(&bodies[7]);
    assert!(impl_tools.contains(&"ollie_tool_read_prototype"));
    assert!(impl_tools.contains(&"ollie_tool_list_prototypes"));
    assert!(impl_tools.contains(&"ollie_tool_edit_file"));
    assert!(!impl_tools.contains(&"ollie_tool_publish_prototype"));
    assert!(!impl_tools.contains(&"ollie_tool_patch_prototype"));
}

#[tokio::test]
async fn streaming_prototype_tool_emits_single_deduplicated_tool_call_started() {
    let (_tmp, engine, bridge) = make_test_engine();
    let source = html();
    let args = json!({"title":"流式原型","html":source}).to_string();
    let mid = args.len() / 2;
    let first_half = &args[..mid];
    let second_half = &args[mid..];

    // Chunked OpenAI Chat Completions SSE stream: name+id arrive in chunk 1, args stream across chunks 2..3
    let chunked_tool_sse = sse(&format!(
        "data: {}\n\ndata: {}\n\ndata: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
        json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_stream_1","type":"function","function":{"name":"ollie_tool_publish_prototype","arguments":""}}]}}]}),
        json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":first_half}}]}}]}),
        json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":second_half}}]}}]}),
        json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}),
    ));
    let (target, _server) = mock(vec![
        response("OK"),
        chunked_tool_sse,
        response("流式原型已保存。"),
    ])
    .await;
    connect(&engine, target).await;
    let t = direct(&engine);

    let turn = engine
        .send_message(message(&t, "/prototype 流式原型"))
        .await
        .unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.status, TurnStatus::Completed, "{:?}", done.error_message);
    assert_eq!(done.tool_calls.len(), 1);
    assert_eq!(done.tool_calls[0].call_id, "call_stream_1");
    assert_eq!(done.tool_calls[0].status, ToolCallStatus::Completed);

    let events = bridge.events.lock();
    let started_count = events
        .iter()
        .filter(|e| {
            matches!(
                e,
                EngineEvent::ToolCallUpdated { tool_call, .. }
                    if tool_call.call_id == "call_stream_1"
                        && tool_call.status == ToolCallStatus::Running
            )
        })
        .count();
    let completed_count = events
        .iter()
        .filter(|e| {
            matches!(
                e,
                EngineEvent::ToolCallUpdated { tool_call, .. }
                    if tool_call.call_id == "call_stream_1"
                        && tool_call.status == ToolCallStatus::Completed
            )
        })
        .count();
    assert_eq!(started_count, 1, "Running ToolCallUpdated must be deduplicated");
    assert_eq!(completed_count, 1);
}

#[tokio::test]
async fn cross_turn_reference_image_is_retained_on_prototype_refinement() {
    let (_tmp, engine, bridge) = make_test_engine();
    let png = base64::Engine::decode(
        &base64::engine::general_purpose::STANDARD,
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    )
    .unwrap();
    let att = engine
        .stage_attachment_bytes("ref-design.png", &png)
        .unwrap();
    let v1_html = html();
    let (mut target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "pub_v1",
            "ollie_tool_publish_prototype",
            json!({"title":"视觉参考原型","html":v1_html}),
        )]),
        response("已参考设计图生成 V1。"),
        calls(&[(
            "patch_v2",
            "ollie_tool_patch_prototype",
            json!({"prototypeId":"__placeholder__","baseVersion":1,"edits":[{"oldText":"配对","newText":"连接"}]}),
        )]),
        response("已根据视觉参考优化为 V2。"),
    ])
    .await;
    target.model.vision = true;
    connect(&engine, target).await;
    let t = direct(&engine);

    // Turn 1 attaches the reference image and publishes V1
    let mut first_input = message(&t, "/prototype 按参考图生成原型");
    first_input.attachments = vec![att];
    let turn1 = engine.send_message(first_input).await.unwrap();
    let done1 = finish(&bridge, &turn1).await;
    assert_eq!(done1.status, TurnStatus::Completed, "{:?}", done1.error_message);

    // Turn 2 sends NO attachments, refining the prototype
    let turn2 = engine
        .send_message(message(&t, "把按钮颜色再调柔和一点"))
        .await
        .unwrap();
    let _done2 = finish(&bridge, &turn2).await;

    let bodies = server.await.unwrap();
    // bodies[1] = Turn 1 initial request (with image)
    // bodies[3] = Turn 2 initial request (should retain Turn 1's reference image!)
    let turn2_body = bodies[3].to_string();
    assert!(
        turn2_body.contains("data:image/png;base64,iVBORw0KGgo"),
        "Turn 2 prototype refinement must retain Turn 1 reference image"
    );
    assert!(turn2_body.contains("earlier reference image(s)"));
}

#[tokio::test]
async fn pure_prototype_only_turn_skips_git_snapshots_in_git_project() {
    let (tmp, engine, bridge) = make_test_engine();
    let repo = tmp.path().join("git-repo");
    std::fs::create_dir_all(&repo).unwrap();
    let git = |args: &[&str]| {
        let status = std::process::Command::new("git")
            .args(args)
            .current_dir(&repo)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .status()
            .unwrap();
        assert!(status.success(), "git {:?} failed", args);
    };
    git(&["init", "-q"]);
    std::fs::write(repo.join("README.md"), "# demo\n").unwrap();
    git(&["add", "README.md"]);
    git(&["commit", "-q", "-m", "init"]);

    let mut t = action_tests::project(&engine, &repo, AgentExecutionMode::Auto).await;
    let (target, _server) = mock(vec![
        response("OK"),
        calls(&[(
            "pub_only",
            "ollie_tool_publish_prototype",
            json!({"title":"纯原型","html":html()}),
        )]),
        response("已生成纯原型。"),
    ])
    .await;
    let config = connect(&engine, target).await;
    t.active_model_id = Some(config.primary.clone());

    let turn = engine
        .send_message(SendMessageInput {
            prompt: "/prototype 登录页".into(),
            ..action_tests::grant(&t, AgentExecutionMode::Auto)
        })
        .await
        .unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.status, TurnStatus::Completed, "{:?}", done.error_message);
    assert!(done.pre_snapshot_ref.is_none());
    assert!(done.post_snapshot_ref.is_none());
}

#[test]
fn cross_agent_handoff_summary_and_cli_materialization_keep_git_status_clean() {
    let (tmp, engine, _bridge) = make_test_engine();
    let repo = tmp.path().join("cli-repo");
    std::fs::create_dir_all(&repo).unwrap();
    let git_in = |dir: &std::path::Path, args: &[&str]| -> String {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    };
    git_in(&repo, &["init", "-q"]);
    std::fs::write(repo.join("README.md"), "# demo\n").unwrap();
    git_in(&repo, &["add", "README.md"]);
    git_in(&repo, &["commit", "-q", "-m", "init"]);

    // Also create a linked worktree to verify `commondir` info/exclude handling!
    let wt = tmp.path().join("cli-wt");
    git_in(
        &repo,
        &["worktree", "add", "-q", "-b", "feat-proto", wt.to_str().unwrap()],
    );

    let proj = engine
        .store
        .create_project(
            ollie_core::CreateProjectInput {
                ssh: None,
                name: "CLI Repo".into(),
                repo_root_path: repo.to_string_lossy().into_owned(),
                default_agent_id: Some("claude".into()),
                default_model_id: None,
                default_reasoning_effort: None,
                default_inference_speed: None,
                default_execution_mode: Some(AgentExecutionMode::Supervised),
                max_execution_mode: None,
                worktree_policy: Some(ollie_core::WorktreePolicy::SharedInPlace),
                system_prompt: None,
            },
            true,
            Some("main".into()),
        )
        .unwrap();
    let mut thread = engine
        .store
        .create_thread(ollie_core::CreateThreadInput {
            project_id: Some(proj.project_id.clone()),
            agent_id: Some("ollie".into()),
            title: Some("原型转实现".into()),
            ..Default::default()
        })
        .unwrap();
    let v1 = seed_completed_prototype(&engine, &thread.thread_id);
    let turns = engine.store.list_turns(&thread.thread_id).unwrap();
    let protos = engine.store.list_prototypes(&thread.thread_id, None).unwrap();

    // 1. peer_summary includes `[Published prototypes: ...]`
    let peer = crate::session_manager::peer_summary(&turns[0], &protos).unwrap();
    assert!(
        peer.contains(&format!("[Published prototypes: 设备配对 ({} V1)]", v1.prototype_id)),
        "peer_summary missing prototype note: {peer}"
    );

    // 2. Cross-agent ReplayFolded when switching from ollie -> claude keeps prototype summary
    thread.active_agent_id = "claude".into();
    let plan = crate::session_manager::SessionPlan::prepare(
        &engine.store,
        &thread,
        Some(&proj),
        false,
        &repo,
        "turn_next",
        None,
    )
    .unwrap();
    let joined_context: String = plan
        .context
        .iter()
        .map(|b| b.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        joined_context.contains(&format!("[Published prototypes: 设备配对 ({} V1)]", v1.prototype_id)),
        "replay context missing prototype note: {joined_context}"
    );

    // 3. Local repo materialization writes read-only HTML and keeps `git status` clean
    let prompt = format!(
        "请按交互原型「设备配对」（{} V1）实现项目功能。",
        v1.prototype_id
    );
    let note = crate::turns::materialize_cli_prototype_reference(
        &engine.store,
        &thread.thread_id,
        None,
        &prompt,
        &repo,
        true,
    )
    .unwrap()
    .expect("expected local prototype reference note");
    assert!(note.contains(".ollie/prototypes/设备配对-v1.html"));
    let expected_file = repo.join(".ollie/prototypes/设备配对-v1.html");
    assert!(expected_file.is_file());
    assert!(std::fs::metadata(&expected_file).unwrap().permissions().readonly());
    assert_eq!(
        git_in(&repo, &["status", "--porcelain"]).trim(),
        "",
        "git status in main repo must stay clean"
    );

    // 4. Linked worktree materialization ALSO keeps `git status` clean via commondir info/exclude
    let wt_note = crate::turns::materialize_cli_prototype_reference(
        &engine.store,
        &thread.thread_id,
        None,
        &prompt,
        &wt,
        true,
    )
    .unwrap()
    .expect("expected worktree prototype reference note");
    assert!(wt_note.contains(".ollie/prototypes/设备配对-v1.html"));
    assert!(wt.join(".ollie/prototypes/设备配对-v1.html").is_file());
    assert_eq!(
        git_in(&wt, &["status", "--porcelain"]).trim(),
        "",
        "git status in linked worktree must stay clean"
    );

    // 5. Remote workspace materialization returns bounded inline reference without local file writes
    let remote_note = crate::turns::materialize_cli_prototype_reference(
        &engine.store,
        &thread.thread_id,
        None,
        &prompt,
        std::path::Path::new("/remote/nonexistent"),
        false,
    )
    .unwrap()
    .expect("expected remote inline reference note");
    assert!(remote_note.contains("<prototype-html-reference>"));
    assert!(remote_note.contains("配对"));
}
