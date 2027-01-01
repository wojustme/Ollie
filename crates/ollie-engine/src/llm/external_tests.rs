//! Test the desktop entry point with in-memory credentials, mock CDP channels,
//! a mock platform and a disposable JSON-RPC fixture. No user services.
use super::{
    action_tests::{approval, calls},
    *,
};
use ollie_core::{
    AgentExecutionMode as Mode, ApprovalDecision as Decision, BuiltinToolGrant as Grant,
    ThreadComputerScope, ToolCallStatus,
};
use serde_json::Value;
use tokio::sync::mpsc;

fn grant(t: &ThreadRecord, mode: Mode, grants: &[Grant]) -> SendMessageInput {
    SendMessageInput {
        agent_id: Some("ollie".into()),
        model_id: Some(t.active_model_id.clone()),
        execution_mode: Some(mode),
        tool_grants: grants.to_vec(),
        ..message(t, "Check the requested data.")
    }
}

#[tokio::test]
async fn web_is_independent_of_project_access_and_prompts_in_supervised_and_plan() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[
            ("one", "ollie_tool_web_search", json!({"query":"private-query-xyz"})),
            ("two", "ollie_tool_web_fetch", json!({"url":"https://example.org/"})),
        ]),
        response("declined"),
        calls(&[("three", "ollie_tool_list_files", json!({}))]),
        calls(&[("four", "ollie_tool_web_fetch", json!({"url":"https://example.org/"}))]),
        response("denied"),
        response("new message"),
    ])
    .await;
    connect(&engine, target).await;
    let t = direct(&engine);
    let turn = engine
        .send_message(grant(&t, Mode::Supervised, &[Grant::Web]))
        .await
        .unwrap();
    let req = approval(&bridge, &turn, "ollie_tool_web_search").await;
    assert_eq!(req.detail["category"], "web");
    assert_eq!(req.detail["arguments"]["query"], "private-query-xyz");
    assert!(req.detail["target"]
        .as_str()
        .unwrap()
        .starts_with("https://html.duckduckgo.com/html/"));
    let saved = engine.store.list_pending_approvals(None).unwrap();
    assert!(!serde_json::to_string(&saved)
        .unwrap()
        .contains("private-query-xyz"));
    assert_eq!(
        engine.bootstrap_state().unwrap().pending_approvals[0].detail,
        req.detail
    );
    assert!(engine
        .resolve_approval(&req.approval_id, Decision::AllowAlways, None)
        .is_err());
    engine
        .resolve_approval(&req.approval_id, Decision::Deny, None)
        .unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.tool_calls.len(), 1);
    assert_eq!(done.tool_calls[0].status, ToolCallStatus::Denied);
    assert!(!serde_json::to_string(&done)
        .unwrap()
        .contains("private-query-xyz"));
    let next = engine
        .send_message(grant(&t, Mode::Supervised, &[Grant::Web]))
        .await
        .unwrap();
    let denied = finish(&bridge, &next).await;
    assert_eq!(denied.status, TurnStatus::Failed);
    assert!(denied.tool_calls.is_empty());
    let plan = engine
        .send_message(grant(&t, Mode::Plan, &[Grant::Web]))
        .await
        .unwrap();
    let req = approval(&bridge, &plan, "ollie_tool_web_fetch").await;
    // Keep the simulated runner paused during this negative IPC check so even
    // a regression in scope validation cannot dispatch a network request.
    engine
        .set_ollie_paused(&t.thread_id, &plan.turn_id, true)
        .unwrap();
    assert!(engine
        .resolve_approval(&req.approval_id, Decision::AllowSession, None)
        .is_err());
    engine
        .resolve_approval(&req.approval_id, Decision::Deny, None)
        .unwrap();
    engine
        .set_ollie_paused(&t.thread_id, &plan.turn_id, false)
        .unwrap();
    finish(&bridge, &plan).await;
    let next = engine.send_message(message(&t, "next")).await.unwrap();
    finish(&bridge, &next).await;
    let requests = server.await.unwrap();
    let defs = &requests[1]["tools"];
    let def_names: Vec<&str> = defs
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|d| d["function"]["name"].as_str())
        .collect();
    assert_eq!(def_names[0], "ollie_tool_update_plan");
    for expected in [
        "ollie_tool_web_search",
        "ollie_tool_web_fetch",
        "ollie_tool_browser_tabs",
        "ollie_tool_list_prototypes",
        "ollie_tool_read_prototype",
        "ollie_tool_publish_prototype",
        "ollie_tool_patch_prototype",
    ] {
        assert!(def_names.contains(&expected), "missing {expected} in {def_names:?}");
    }
    assert!(!defs.to_string().contains("ollie_tool_list_files"));
    assert!(requests[2].get("tools").is_none());
    let next_tools = requests.last().unwrap()["tools"].to_string();
    assert!(next_tools.contains("ollie_tool_web_search") && next_tools.contains("ollie_tool_web_fetch"));
    assert!(!next_tools.contains("ollie_tool_browser_tabs"));
    assert!(!next_tools.contains("ollie_tool_list_files") && !next_tools.contains("ollie_tool_computer_windows"));
    assert!(!requests
        .last()
        .unwrap()
        .to_string()
        .contains("private-query-xyz"));
}

#[tokio::test]
async fn fallback_is_visible_in_approval_but_its_key_never_reaches_the_model_or_history() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[("search", "ollie_tool_web_search", json!({"query":"private-query-xyz"}))]),
        response("declined"),
    ])
    .await;
    connect(&engine, target).await;
    let key = "mock-search-key";
    engine
        .set_search_fallback(Some(ollie_core::SearchProvider::Tavily), Some(key.into()))
        .await
        .unwrap();
    let turn = engine
        .send_message(grant(&direct(&engine), Mode::Supervised, &[Grant::Web]))
        .await
        .unwrap();
    let req = approval(&bridge, &turn, "ollie_tool_web_search").await;
    let target = req.detail["target"].as_str().unwrap();
    assert!(target.contains("https://api.tavily.com/search"));
    assert!(target.contains("https://html.duckduckgo.com/html/"));
    assert_eq!(req.detail["arguments"]["query"], "private-query-xyz");
    assert!(!req.detail.to_string().contains(key));
    let saved = serde_json::to_string(&engine.store.list_pending_approvals(None).unwrap()).unwrap();
    assert!(!saved.contains(key) && !saved.contains("private-query-xyz"));
    engine
        .resolve_approval(&req.approval_id, Decision::Deny, None)
        .unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.tool_calls.len(), 1);
    assert_eq!(done.tool_calls[0].status, ToolCallStatus::Denied);
    let history = serde_json::to_string(&done).unwrap();
    assert!(!history.contains(key) && !history.contains("private-query-xyz"));
    let requests = server.await.unwrap();
    assert!(requests.iter().all(|req| !req.to_string().contains(key)));
    assert!(requests.last().unwrap().get("tools").is_none());
}

#[tokio::test]
async fn missing_or_stale_grants_fail_before_dispatch() {
    let (_tmp, engine, _) = make_test_engine();
    let (target, server) = mock(vec![response("OK")]).await;
    connect(&engine, target).await;
    let t = direct(&engine);
    let web = grant(&t, Mode::Auto, &[Grant::Web]);
    for input in [
        SendMessageInput {
            model_id: None,
            ..web.clone()
        },
        SendMessageInput {
            agent_id: None,
            ..web.clone()
        },
        SendMessageInput {
            execution_mode: None,
            ..web.clone()
        },
        grant(&t, Mode::Plan, &[Grant::Browser]),
        grant(&t, Mode::Supervised, &[Grant::Mcp]),
        grant(&t, Mode::Auto, &[Grant::Computer]),
        grant(&t, Mode::Auto, &[Grant::Web, Grant::Web]),
    ] {
        assert!(engine.send_message(input).await.is_err());
    }
    assert!(serde_json::from_value::<SendMessageInput>(
        json!({"threadId":"unused","prompt":"hi","toolGrants":["unknown"]})
    )
    .is_err());
    assert!(serde_json::to_value(message(&t, "old"))
        .unwrap()
        .get("toolGrants")
        .is_none());
    assert_eq!(server.await.unwrap().len(), 1);
}

fn chrome(engine: &OllieEngine, id: u64) -> (mpsc::Receiver<String>, mpsc::Sender<String>) {
    let (otx, orx) = mpsc::channel(4);
    let (itx, irx) = mpsc::channel(4);
    let cdp = ollie_browser::CdpClient::from_channels("mock-chrome".into(), otx, irx);
    assert!(engine.activate_extension_connection(id, cdp, None, mpsc::channel(2).0));
    (orx, itx)
}

#[tokio::test]
async fn chrome_tabs_only_on_approved_transport_and_no_silent_retarget() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[("first", "ollie_tool_browser_tabs", json!({}))]),
        response("observed"),
        calls(&[("second", "ollie_tool_browser_tabs", json!({}))]),
        response("disconnected"),
    ])
    .await;
    connect(&engine, target).await;
    let t = direct(&engine);
    let (mut out, tx) = chrome(&engine, 1);
    let turn = engine
        .send_message(grant(&t, Mode::Supervised, &[Grant::Browser]))
        .await
        .unwrap();
    let req = approval(&bridge, &turn, "ollie_tool_browser_tabs").await;
    assert!(out.try_recv().is_err());
    assert_eq!(req.detail["target"], "Chrome");
    engine
        .resolve_approval(&req.approval_id, Decision::AllowTurn, None)
        .unwrap();
    let msg = tokio::time::timeout(Duration::from_secs(3), out.recv())
        .await
        .unwrap()
        .unwrap();
    let msg: Value = serde_json::from_str(&msg).unwrap();
    assert_eq!(msg["method"], "Target.getTargets");
    tx.send(json!({"id":msg["id"],"result":{"targetInfos":[{"targetId":"tab-1","type":"page","title":"private-tab-xyz","url":"https://example.org"}]}}).to_string()).await.unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.tool_calls[0].status, ToolCallStatus::Completed);
    assert!(!serde_json::to_string(&done)
        .unwrap()
        .contains("private-tab-xyz"));
    let turn = engine
        .send_message(grant(&t, Mode::Supervised, &[Grant::Browser]))
        .await
        .unwrap();
    let req = approval(&bridge, &turn, "ollie_tool_browser_tabs").await;
    engine.on_extension_disconnected(1);
    let (mut new_out, _tx) = chrome(&engine, 2);
    engine
        .resolve_approval(&req.approval_id, Decision::Allow, None)
        .unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.tool_calls[0].status, ToolCallStatus::Failed);
    assert!(new_out.try_recv().is_err());
    let requests = server.await.unwrap();
    let names = requests[1]["tools"].to_string();
    assert!(names.contains("ollie_tool_browser_tabs") && !names.contains("ollie_tool_browser_evaluate"));
    assert!(requests[2].to_string().contains("private-tab-xyz"));
    assert!(!requests[3].to_string().contains("private-tab-xyz"));
}

fn mock_desktop() -> (tempfile::TempDir, Arc<OllieEngine>, Arc<MockHostBridge>) {
    let (tmp, base, bridge) = make_test_engine();
    let mut settings = base.store.get_settings().unwrap();
    settings.computer_use.enabled = true;
    base.store.save_settings(&settings).unwrap();
    let backend = ollie_computer::MockPlatformBackend::with_state(Default::default());
    let engine = OllieEngine::new_with_computer_backend(
        base.paths.clone(),
        base.store.clone(),
        base.agents.clone(),
        base.keep_awake.clone(),
        bridge.clone(),
        Arc::new(backend),
    );
    (tmp, engine, bridge)
}

#[tokio::test]
async fn full_access_applies_to_this_thread_until_lowered_without_adding_tools() {
    let (_tmp, engine, bridge) = mock_desktop();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[
            ("first", "ollie_tool_computer_windows", json!({})),
            ("second", "ollie_tool_computer_status", json!({})),
        ]),
        response("checked"),
        response("paused no tools"),
        calls(&[("third", "ollie_tool_computer_windows", json!({}))]),
        response("checked again"),
        calls(&[("fourth", "ollie_tool_computer_windows", json!({}))]),
        response("declined"),
    ])
    .await;
    connect(&engine, target).await;
    let t = direct(&engine);
    let other = direct(&engine);
    let request = |thread: &ThreadRecord| grant(thread, thread.execution_mode, &[Grant::Computer]);
    let turn = engine.send_message(request(&t)).await.unwrap();
    let req = approval(&bridge, &turn, "ollie_tool_computer_windows").await;
    engine
        .resolve_approval(&req.approval_id, Decision::AllowSession, None)
        .unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.tool_calls.len(), 2);
    assert!(done
        .tool_calls
        .iter()
        .all(|call| call.status == ToolCallStatus::Completed));
    let current = engine.store.get_thread(&t.thread_id).unwrap();
    assert_eq!(current.execution_mode, Mode::Auto);
    assert_eq!(
        engine
            .store
            .get_thread(&other.thread_id)
            .unwrap()
            .execution_mode,
        Mode::Supervised
    );
    // Pausing computer control removes automatic desktop tools even in Full access,
    // and Full access never adds unrelated tools such as web, browser or file access.
    engine
        .set_thread_computer_scope(&t.thread_id, ThreadComputerScope::Paused)
        .unwrap();
    let plain = engine.send_message(message(&t, "no tools")).await.unwrap();
    assert_eq!(plain.execution_mode, Mode::Auto);
    finish(&bridge, &plain).await;
    engine
        .set_thread_computer_scope(&t.thread_id, ThreadComputerScope::FullDesktop)
        .unwrap();
    let next = engine.send_message(message(&current, "auto desktop")).await.unwrap();
    assert_eq!(
        finish(&bridge, &next).await.tool_calls[0].status,
        ToolCallStatus::Completed
    );

    let lowered = engine
        .update_thread(ollie_core::UpdateThreadInput {
            thread_id: t.thread_id,
            execution_mode: Some(Mode::Supervised),
            ..Default::default()
        })
        .unwrap();
    let next = engine.send_message(message(&lowered, "supervised desktop")).await.unwrap();
    let req = approval(&bridge, &next, "ollie_tool_computer_windows").await;
    engine
        .resolve_approval(&req.approval_id, Decision::Deny, None)
        .unwrap();
    assert_eq!(
        finish(&bridge, &next).await.tool_calls[0].status,
        ToolCallStatus::Denied
    );
    let requests = server.await.unwrap();
    let paused_tools = requests[3]["tools"].to_string();
    assert!(!paused_tools.contains("ollie_tool_computer_windows"));
    assert!(paused_tools.contains("ollie_tool_web_search") && paused_tools.contains("ollie_tool_web_fetch"));
    assert!(paused_tools.contains("ollie_tool_browser_tabs") && !paused_tools.contains("ollie_tool_list_files"));
    let auto_tools = requests[4]["tools"].to_string();
    assert!(auto_tools.contains("ollie_tool_computer_windows"));
    assert!(auto_tools.contains("ollie_tool_web_search") && auto_tools.contains("ollie_tool_web_fetch"));
    assert!(auto_tools.contains("ollie_tool_browser_tabs") && !auto_tools.contains("ollie_tool_list_files"));
}

#[tokio::test]
async fn computer_use_auto_exposes_when_enabled_and_respects_approval_scope_and_mode() {
    let (_tmp, engine, bridge) = mock_desktop();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[("first", "ollie_tool_computer_windows", json!({}))]),
        response("declined"),
        calls(&[("second", "ollie_tool_computer_windows", json!({}))]),
        response("observed"),
        response("paused chat"),
        response("plan chat"),
        response("disabled chat"),
        response("OK"),
        response("no-tools model chat"),
    ])
    .await;
    connect(&engine, target).await;
    let t = direct(&engine);

    // 1. Supervised turn without explicit tool_grants auto-exposes computer_* and prompts approval.
    let turn = engine.send_message(message(&t, "打开飞书")).await.unwrap();
    let req = approval(&bridge, &turn, "ollie_tool_computer_windows").await;
    assert_eq!(req.detail["category"], "computer");
    assert_eq!(req.detail["target"], "Full desktop");
    engine
        .resolve_approval(&req.approval_id, Decision::Deny, None)
        .unwrap();
    let denied = finish(&bridge, &turn).await;
    assert_eq!(denied.tool_calls.len(), 1);
    assert_eq!(denied.tool_calls[0].status, ToolCallStatus::Denied);

    // 2. Approving executes the automatically exposed desktop tool and returns observations.
    let turn = engine
        .send_message(message(&t, "打开和「徐仁和」的聊天界面"))
        .await
        .unwrap();
    let req = approval(&bridge, &turn, "ollie_tool_computer_windows").await;
    engine
        .resolve_approval(&req.approval_id, Decision::Allow, None)
        .unwrap();
    let allowed = finish(&bridge, &turn).await;
    assert_eq!(allowed.tool_calls.len(), 1);
    assert_eq!(allowed.tool_calls[0].status, ToolCallStatus::Completed);

    // 3. Paused thread scope omits computer_* on plain messages without failing,
    //    while explicit Grant::Computer still fails closed.
    engine
        .set_thread_computer_scope(&t.thread_id, ThreadComputerScope::Paused)
        .unwrap();
    assert!(engine
        .send_message(grant(&t, Mode::Supervised, &[Grant::Computer]))
        .await
        .is_err());
    let paused = engine.send_message(message(&t, "普通提问")).await.unwrap();
    assert_eq!(finish(&bridge, &paused).await.status, TurnStatus::Completed);

    // 4. Plan mode omits computer_* on plain messages without failing,
    //    while explicit Grant::Computer still fails closed.
    engine
        .set_thread_computer_scope(&t.thread_id, ThreadComputerScope::FullDesktop)
        .unwrap();
    assert!(engine
        .send_message(grant(&t, Mode::Plan, &[Grant::Computer]))
        .await
        .is_err());
    let plan = engine
        .send_message(SendMessageInput {
            execution_mode: Some(Mode::Plan),
            ..message(&t, "随便聊聊")
        })
        .await
        .unwrap();
    assert_eq!(finish(&bridge, &plan).await.status, TurnStatus::Completed);

    // 5. Disabling global computer_use omits computer_* on plain messages without failing,
    //    while explicit Grant::Computer still fails closed.
    let mut settings = engine.store.get_settings().unwrap();
    settings.computer_use.enabled = false;
    engine.store.save_settings(&settings).unwrap();
    assert!(engine
        .send_message(grant(&t, Mode::Supervised, &[Grant::Computer]))
        .await
        .is_err());
    let disabled = engine
        .send_message(SendMessageInput {
            execution_mode: Some(Mode::Supervised),
            ..message(&t, "关闭后继续聊")
        })
        .await
        .unwrap();
    assert_eq!(
        finish(&bridge, &disabled).await.status,
        TurnStatus::Completed
    );

    // 6. Re-enabling computer_use on a non-tool model omits computer_* without failing,
    //    while explicit Grant::Computer still fails closed.
    settings.computer_use.enabled = true;
    engine.store.save_settings(&settings).unwrap();
    let mut no_tools_provider = engine
        .get_llm_config()
        .unwrap()
        .providers
        .into_iter()
        .find(|p| p.id == "deepseek")
        .unwrap();
    no_tools_provider.models[0].tools = false;
    let ticket = engine
        .test_llm_connection(
            no_tools_provider.clone(),
            Some(KEY.into()),
            "deepseek-flash".into(),
        )
        .await
        .unwrap();
    let cfg = engine
        .save_llm_provider(no_tools_provider, Some(KEY.into()), Some(ticket))
        .await
        .unwrap();
    let no_tools_key = cfg
        .providers
        .iter()
        .find(|p| p.id == "deepseek")
        .map(|p| format!("[\"{}\",\"{}\",\"deepseek-flash\"]", p.id, p.version))
        .unwrap();
    assert!(engine
        .send_message(SendMessageInput {
            agent_id: Some("ollie".into()),
            model_id: Some(Some(no_tools_key.clone())),
            execution_mode: Some(Mode::Supervised),
            tool_grants: vec![Grant::Computer],
            ..message(&t, "显式电脑控制")
        })
        .await
        .is_err());
    let no_tools_turn = engine
        .send_message(SendMessageInput {
            model_id: Some(Some(no_tools_key)),
            execution_mode: Some(Mode::Supervised),
            ..message(&t, "纯文本模型")
        })
        .await
        .unwrap();
    assert_eq!(
        finish(&bridge, &no_tools_turn).await.status,
        TurnStatus::Completed
    );

    let requests = server.await.unwrap();
    let first_tools = requests[1]["tools"].to_string();
    assert!(first_tools.contains("ollie_tool_computer_windows"));
    assert!(first_tools.contains("ollie_tool_computer_click"));
    assert!(!first_tools.contains("ollie_tool_computer_batch"));
    assert!(first_tools.contains("ollie_tool_web_search"));
    assert!(first_tools.contains("ollie_tool_web_fetch"));
    assert!(
        first_tools.find("ollie_tool_web_search").unwrap() < first_tools.find("ollie_tool_browser_tabs").unwrap()
            && first_tools.find("ollie_tool_browser_tabs").unwrap() < first_tools.find("ollie_tool_computer_windows").unwrap(),
        "tool declaration order must enforce web_search < browser_tabs < computer_windows"
    );
    assert!(!first_tools.contains("ollie_tool_list_files"));
    let first_system = requests[1]["messages"].to_string();
    assert!(first_system.contains("Tool selection priority: ollie_tool_web_search / ollie_tool_web_fetch > ollie_tool_browser_* > ollie_tool_computer_*."));
    assert!(requests[4]["messages"].to_string().contains("windows"));
    // requests[5]: paused, requests[6]: plan, requests[7]: disabled — computer_* omitted, auto web remains
    for idx in [5, 6, 7] {
        let tools_json = requests[idx]["tools"].to_string();
        assert!(!tools_json.contains("ollie_tool_computer_windows"));
        assert!(tools_json.contains("ollie_tool_web_search") && tools_json.contains("ollie_tool_web_fetch"));
        if idx == 6 {
            assert!(!tools_json.contains("ollie_tool_browser_tabs"));
        } else {
            assert!(tools_json.contains("ollie_tool_browser_tabs"));
        }
    }
    // requests[8]: probe, requests[9]: no-tools model — no tools at all
    assert!(requests.last().unwrap().get("tools").is_none());
}

#[tokio::test]
async fn web_search_auto_exposes_before_browser_and_computer_with_priority_prompt() {
    let (_tmp, engine, bridge) = mock_desktop();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[("weather", "ollie_tool_web_search", json!({"query":"Singapore weather forecast"}))]),
        response("declined"),
        calls(&[("plan-weather", "ollie_tool_web_search", json!({"query":"Singapore weather"}))]),
        response("plan declined"),
        response("all tools"),
    ])
    .await;
    connect(&engine, target).await;
    let t = direct(&engine);

    // 1. Plain question without explicit tool_grants auto-exposes web_search ahead of computer_*
    //    and prompts approval in Supervised mode.
    let turn = engine
        .send_message(message(&t, "未来新加坡天气怎么样？"))
        .await
        .unwrap();
    let req = approval(&bridge, &turn, "ollie_tool_web_search").await;
    assert_eq!(req.detail["category"], "web");
    engine
        .resolve_approval(&req.approval_id, Decision::Deny, None)
        .unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.tool_calls.len(), 1);
    assert_eq!(done.tool_calls[0].status, ToolCallStatus::Denied);

    // 2. Plan mode still auto-exposes web_search (read-only), omits computer_*,
    //    and disallows AllowSession.
    let plan = engine
        .send_message(SendMessageInput {
            execution_mode: Some(Mode::Plan),
            ..message(&t, "查一下新加坡天气")
        })
        .await
        .unwrap();
    let req = approval(&bridge, &plan, "ollie_tool_web_search").await;
    engine
        .set_ollie_paused(&t.thread_id, &plan.turn_id, true)
        .unwrap();
    assert!(engine
        .resolve_approval(&req.approval_id, Decision::AllowSession, None)
        .is_err());
    engine
        .resolve_approval(&req.approval_id, Decision::Deny, None)
        .unwrap();
    engine
        .set_ollie_paused(&t.thread_id, &plan.turn_id, false)
        .unwrap();
    finish(&bridge, &plan).await;

    // 3. When browser is also explicitly granted alongside auto web + auto computer,
    //    tool declaration order and system prompt both enforce web_search > browser_* > computer_*.
    let (_out, _tx) = chrome(&engine, 99);
    let combined = engine
        .send_message(grant(&t, Mode::Supervised, &[Grant::Browser]))
        .await
        .unwrap();
    finish(&bridge, &combined).await;

    let requests = server.await.unwrap();
    let weather_req = &requests[1];
    let weather_tools = weather_req["tools"].to_string();
    assert!(weather_tools.contains("ollie_tool_web_search") && weather_tools.contains("ollie_tool_web_fetch"));
    assert!(weather_tools.contains("ollie_tool_computer_windows"));
    assert!(
        weather_tools.find("ollie_tool_web_search").unwrap() < weather_tools.find("ollie_tool_computer_windows").unwrap()
    );
    let weather_sys = weather_req["messages"].to_string();
    assert!(weather_sys.contains("Tool selection priority: ollie_tool_web_search / ollie_tool_web_fetch > ollie_tool_browser_* > ollie_tool_computer_*."));
    assert!(weather_sys.contains("never use ollie_tool_computer_* merely to look up public web information"));

    let plan_tools = requests[3]["tools"].to_string();
    assert!(plan_tools.contains("ollie_tool_web_search") && plan_tools.contains("ollie_tool_web_fetch"));
    assert!(!plan_tools.contains("ollie_tool_browser_tabs"));
    assert!(!plan_tools.contains("ollie_tool_computer_windows"));

    let combined_tools = requests[5]["tools"].to_string();
    let web_pos = combined_tools.find("ollie_tool_web_search").unwrap();
    let browser_pos = combined_tools.find("ollie_tool_browser_tabs").unwrap();
    let computer_pos = combined_tools.find("ollie_tool_computer_windows").unwrap();
    assert!(
        web_pos < browser_pos && browser_pos < computer_pos,
        "expected web_search ({web_pos}) < browser_tabs ({browser_pos}) < computer_windows ({computer_pos})"
    );
}

#[tokio::test]
async fn invalid_external_tool_arguments_return_schema_hint_to_model_without_leaking_to_record() {
    let (_tmp, engine, bridge) = mock_desktop();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "bad",
            "ollie_tool_computer_focus_window",
            json!({"windowId": 123, "secret value": "private-arg-xyz"}),
        )]),
        response("corrected"),
    ])
    .await;
    connect(&engine, target).await;
    let t = direct(&engine);
    let turn = engine.send_message(message(&t, "聚焦飞书")).await.unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.tool_calls.len(), 1);
    assert_eq!(done.tool_calls[0].name, "invalid_tool");
    assert_eq!(done.tool_calls[0].status, ToolCallStatus::Denied);
    assert_eq!(
        done.tool_calls[0].output_preview,
        "Invalid tool name or arguments."
    );
    assert!(!serde_json::to_string(&done)
        .unwrap()
        .contains("private-arg-xyz"));
    let requests = server.await.unwrap();
    let tool_msg = requests[2]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["role"] == "tool")
        .unwrap()["content"]
        .as_str()
        .unwrap();
    assert!(tool_msg.contains("Unexpected argument(s) for ollie_tool_computer_focus_window"));
    assert!(tool_msg.contains("windowId"));
    assert!(tool_msg.contains("<invalid-key>"));
    assert!(tool_msg.contains("window_id"));
    assert!(!tool_msg.contains("private-arg-xyz") && !tool_msg.contains("secret value"));
}

#[tokio::test]
async fn desktop_tools_use_the_turn_scope_and_recheck_it_after_approval() {
    let (_tmp, engine, bridge) = mock_desktop();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[("first", "ollie_tool_computer_windows", json!({}))]),
        response("checked"),
        calls(&[("second", "ollie_tool_computer_windows", json!({}))]),
        response("paused"),
    ])
    .await;
    connect(&engine, target).await;
    let t = direct(&engine);
    for paused in [false, true] {
        let turn = engine
            .send_message(grant(&t, Mode::Supervised, &[Grant::Computer]))
            .await
            .unwrap();
        let req = approval(&bridge, &turn, "ollie_tool_computer_windows").await;
        assert_eq!(req.detail["category"], "computer");
        assert_eq!(req.detail["target"], "Full desktop");
        if paused {
            engine
                .set_thread_computer_scope(&t.thread_id, ThreadComputerScope::Paused)
                .unwrap();
        }
        engine
            .resolve_approval(&req.approval_id, Decision::Allow, None)
            .unwrap();
        let done = finish(&bridge, &turn).await;
        assert_eq!(
            done.tool_calls[0].status,
            if paused {
                ToolCallStatus::Failed
            } else {
                ToolCallStatus::Completed
            }
        );
    }
    let bodies = server.await.unwrap();
    assert!(bodies[2]["messages"].to_string().contains("windows"));
    assert!(!bodies[1]["tools"].to_string().contains("ollie_tool_computer_batch"));
}

#[cfg(unix)]
#[tokio::test]
async fn mcp_single_use_approval_does_not_cover_the_next_operation_or_expose_secrets() {
    let (tmp, engine, bridge) = make_test_engine();
    let script = tmp.path().join("private-mock-server.sh");
    let started = tmp.path().join("started");
    std::fs::write(&script,r#"set -eu
printf 'start\n' >> "$MARKER"
read -r request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{}}}}'
read -r initialized
read -r list
echo '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"lookup","inputSchema":{"type":"object","properties":{"q":{"type":"string"}}}}]}}'
read -r args
echo '{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"MCP private answer"}]}}'
"#).unwrap();
    let mut settings = engine.store.get_settings().unwrap();
    settings.mcp_servers = vec![ollie_core::McpServerConfig {
        id: "lookup_server".into(),
        name: "fixture".into(),
        command: "/bin/sh".into(),
        args: vec![script.to_string_lossy().into_owned()],
        env: [
            ("MARKER".into(), started.to_string_lossy().into_owned()),
            ("API_KEY".into(), "mock-secret-853".into()),
        ]
        .into(),
        enabled: true,
        ..Default::default()
    }];
    engine.store.save_settings(&settings).unwrap();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[(
            "discover",
            "ollie_mcp_list_tools",
            json!({"server":"lookup_server"}),
        )]),
        calls(&[(
            "call",
            "ollie_mcp_call_tool",
            json!({"server":"lookup_server","tool":"lookup","arguments":{"q":"mock input"}}),
        )]),
        response("answered"),
        calls(&[(
            "changed",
            "ollie_mcp_list_tools",
            json!({"server":"lookup_server"}),
        )]),
        response("changed"),
    ])
    .await;
    connect(&engine, target).await;
    let t = direct(&engine);
    let turn = engine
        .send_message(grant(&t, Mode::Supervised, &[Grant::Mcp]))
        .await
        .unwrap();
    for name in ["ollie_mcp_list_tools", "ollie_mcp_call_tool"] {
        let req = approval(&bridge, &turn, name).await;
        if name == "ollie_mcp_list_tools" {
            assert!(!started.exists());
        } else {
            assert_eq!(std::fs::read_to_string(&started).unwrap(), "start\n");
            assert_eq!(req.detail["arguments"]["arguments"]["q"], "mock input");
        }
        assert_eq!(req.detail["category"], "mcp");
        assert!(!req.detail.to_string().contains("mock-secret-853"));
        engine
            .resolve_approval(&req.approval_id, Decision::Allow, None)
            .unwrap();
    }
    let done = finish(&bridge, &turn).await;
    assert!(
        done.tool_calls
            .iter()
            .all(|tool| tool.status == ToolCallStatus::Completed),
        "{:?}",
        done.tool_calls
    );
    assert!(!serde_json::to_string(&done)
        .unwrap()
        .contains("MCP private answer"));
    let turn = engine
        .send_message(grant(&t, Mode::Supervised, &[Grant::Mcp]))
        .await
        .unwrap();
    let req = approval(&bridge, &turn, "ollie_mcp_list_tools").await;
    settings.mcp_servers[0].enabled = false;
    engine.store.save_settings(&settings).unwrap();
    engine
        .resolve_approval(&req.approval_id, Decision::Allow, None)
        .unwrap();
    assert_eq!(
        finish(&bridge, &turn).await.tool_calls[0].status,
        ToolCallStatus::Failed
    );
    assert_eq!(std::fs::read_to_string(started).unwrap(), "start\nstart\n");
    let requests = server.await.unwrap();
    assert!(requests[3].to_string().contains("MCP private answer"));
    assert!(!requests[4].to_string().contains("MCP private answer"));
    let all = serde_json::to_string(&requests).unwrap();
    assert!(!all.contains("private-mock-server") && !all.contains("mock-secret-853"));
}

#[tokio::test]
async fn remote_mobile_turns_execute_computer_use_in_auto_and_supervised_modes() {
    let (_tmp, engine, bridge) = mock_desktop();
    let (target, server) = mock(vec![
        response("OK"),
        calls(&[("auto-win", "ollie_tool_computer_windows", json!({}))]),
        response("已打开微信并检查窗口。"),
        calls(&[("sup-win", "ollie_tool_computer_windows", json!({}))]),
        response("已打开浏览器。"),
        calls(&[("explicit-win", "ollie_tool_computer_windows", json!({}))]),
        response("已执行显式桌面操控。"),
    ])
    .await;
    connect(&engine, target).await;
    let t = direct(&engine);

    // 1. Auto mode via mobile remote enqueue executes Computer-Use directly without blocking.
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
    engine
        .enqueue_remote_message(
            "mdev-1",
            "remote-cua-auto".into(),
            t.thread_id.clone(),
            "打开微信".into(),
            vec![],
            None,
            None,
            None,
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
    assert_eq!(done_auto.tool_calls[0].name, "ollie_tool_computer_windows");
    assert_eq!(done_auto.tool_calls[0].status, ToolCallStatus::Completed);

    // 2. Supervised mode via mobile remote enqueue prompts computer approval and executes after remote approval.
    engine
        .enqueue_remote_message(
            "mdev-1",
            "remote-cua-sup".into(),
            t.thread_id.clone(),
            "打开浏览器".into(),
            vec![],
            None,
            None,
            Some(Mode::Supervised),
            false,
        )
        .unwrap();
    let req = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(req) = bridge.events.lock().iter().find_map(|event| match event {
                EngineEvent::ApprovalRequested { approval }
                    if approval.thread_id == t.thread_id
                        && approval.tool_name == "ollie_tool_computer_windows" =>
                {
                    Some(approval.clone())
                }
                _ => None,
            }) {
                return req;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(req.detail["category"], "computer");
    engine
        .resolve_approval_from_remote(
            "mdev-1",
            &req.approval_id,
            Some(&req.turn_id),
            None,
            ollie_control_protocol::RemoteApprovalDecision::AllowOnce,
            false,
        )
        .unwrap();
    let done_sup = tokio::time::timeout(Duration::from_secs(5), async {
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
    assert_eq!(done_sup.status, TurnStatus::Completed);
    assert_eq!(done_sup.tool_calls.len(), 1);
    assert_eq!(done_sup.tool_calls[0].name, "ollie_tool_computer_windows");
    assert_eq!(done_sup.tool_calls[0].status, ToolCallStatus::Completed);

    // 3. Explicit Grant::Computer on RequestOrigin::Remote is also permitted.
    let explicit_turn = engine
        .send_message_with_origin(
            grant(&t, Mode::Auto, &[Grant::Computer]),
            crate::RequestOrigin::Remote {
                device_id: "mdev-1".into(),
            },
        )
        .await
        .unwrap();
    let done_explicit = finish(&bridge, &explicit_turn).await;
    assert_eq!(done_explicit.status, TurnStatus::Completed);
    assert_eq!(done_explicit.tool_calls.len(), 1);
    assert_eq!(
        done_explicit.tool_calls[0].status,
        ToolCallStatus::Completed
    );

    let requests = server.await.unwrap();
    assert!(requests[1]["tools"]
        .to_string()
        .contains("ollie_tool_computer_windows"));
    assert!(requests[3]["tools"]
        .to_string()
        .contains("ollie_tool_computer_windows"));
}
