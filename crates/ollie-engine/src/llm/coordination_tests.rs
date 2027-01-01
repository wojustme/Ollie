//! A controlled loopback service lets tests intervene before an HTTP response
//! and verify child requests really overlap, without sending anything off-box.
use super::{
    action_tests::{approval, calls},
    *,
};
use ollie_core::{AgentExecutionMode, ApprovalDecision, BuiltinToolGrant, PlanItemStatus};
use serde_json::Value;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    time::timeout,
};

async fn receive(listener: &TcpListener) -> (TcpStream, Value) {
    timeout(Duration::from_secs(5), async {
        let mut stream = BufReader::new(listener.accept().await.unwrap().0);
        let mut headers = String::new();
        while !headers.ends_with("\r\n\r\n") {
            assert!(stream.read_line(&mut headers).await.unwrap() > 0);
        }
        assert!(headers.contains(KEY));
        let len: usize = headers
            .to_lowercase()
            .lines()
            .find_map(|line| line.strip_prefix("content-length: ")?.parse().ok())
            .unwrap();
        let mut buf = vec![0; len];
        stream.read_exact(&mut buf).await.unwrap();
        (stream.into_inner(), serde_json::from_slice(&buf).unwrap())
    })
    .await
    .unwrap()
}

async fn reply(mut stream: TcpStream, body: String) {
    stream.write_all(body.as_bytes()).await.unwrap();
    stream.shutdown().await.unwrap();
}

async fn fixture(engine: &Arc<OllieEngine>) -> (TcpListener, ThreadRecord) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut target =
        crate::llm::runner::tests::target(format!("http://{}", listener.local_addr().unwrap()));
    target.model = ollie_core::deepseek_model("deepseek-flash").unwrap();
    target.deepseek = true;
    tokio::join!(connect(engine, target), async {
        let (socket, body) = receive(&listener).await;
        assert!(body.get("tools").is_none());
        reply(socket, response("OK")).await;
    });
    (listener, direct(engine))
}

#[tokio::test]
async fn paused_answer_accepts_a_revised_plan_without_granting_project_tools() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (service, t) = fixture(&engine).await;
    let turn = engine.send_message(message(&t, "hello")).await.unwrap();
    let (socket, first) = receive(&service).await;
    let first_tools = first["tools"].to_string();
    assert!(!first_tools.contains("ollie_tool_list_files") && !first_tools.contains("ollie_tool_read_file"));
    assert!(first_tools.contains("ollie_tool_web_search") && first_tools.contains("ollie_tool_web_fetch"));
    let (thread, id) = (&t.thread_id, &turn.turn_id);
    assert!(engine.set_ollie_paused(thread, "other", true).is_err());
    assert!(engine
        .steer_active_turn(thread, "other", "wrong".into())
        .await
        .is_err());
    engine.set_ollie_paused(thread, id, true).unwrap();
    assert!(engine.get_ollie_paused(thread, id));
    assert!(engine
        .steer_active_turn(thread, id, "a".repeat(4097))
        .await
        .is_err());
    engine
        .steer_active_turn(thread, id, "调整计划，先制定方案再核对".into())
        .await
        .unwrap();
    reply(socket, response("first answer")).await;
    assert!(timeout(Duration::from_millis(90), service.accept())
        .await
        .is_err());
    engine.set_ollie_paused(thread, id, false).unwrap();
    let (socket, revised) = receive(&service).await;
    let revised_names: Vec<&str> = revised["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|d| d["function"]["name"].as_str())
        .collect();
    assert_eq!(revised_names[0], "ollie_tool_update_plan");
    for expected in [
        "ollie_tool_web_search",
        "ollie_tool_web_fetch",
        "ollie_tool_browser_tabs",
        "ollie_tool_list_prototypes",
        "ollie_tool_read_prototype",
        "ollie_tool_publish_prototype",
        "ollie_tool_patch_prototype",
    ] {
        assert!(revised_names.contains(&expected), "missing {expected} in {revised_names:?}");
    }
    assert!(!revised_names.contains(&"ollie_tool_list_files"));
    let revised_text = revised.to_string();
    assert!(revised_text.contains("调整计划"));
    assert!(revised_text.contains("first answer"));
    assert!(!revised_text.contains("wrong"));
    reply(socket,calls(&[("plan","ollie_tool_update_plan",json!({"steps":[{"title":"制定方案","status":"completed"},{"title":"核对","status":"in_progress"}]}))])).await;
    let (socket, body) = receive(&service).await;
    assert!(body.to_string().contains("Plan updated."));
    reply(socket, response("revised answer")).await;
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.status, TurnStatus::Completed);
    assert_eq!(done.plan_items.len(), 2);
    assert!(matches!(
        done.plan_items[1].status,
        PlanItemStatus::InProgress
    ));
    assert_eq!(done.steering_notes, ["调整计划，先制定方案再核对"]);
    assert_eq!(done.assistant_text, "first answer\n\nrevised answer");
    assert!(!engine.get_ollie_paused(thread, id));
    assert!(engine.set_ollie_paused(thread, id, true).is_err());
    assert!(engine
        .steer_active_turn(thread, id, "late".into())
        .await
        .is_err());
    assert!(bridge.events.lock().iter().any(|event| matches!(event,EngineEvent::OlliePauseChanged{turn_id,paused:true,..} if turn_id == id)));
}

#[tokio::test]
async fn cancelling_paused_checklist_finishes_and_does_not_pause_next_turn() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (service, t) = fixture(&engine).await;
    let turn = engine
        .send_message(message(&t, "先梳理任务，然后逐步完成"))
        .await
        .unwrap();
    let (socket, body) = receive(&service).await;
    assert_eq!(body["tools"][0]["function"]["name"], "ollie_tool_update_plan");
    engine
        .set_ollie_paused(&t.thread_id, &turn.turn_id, true)
        .unwrap();
    reply(
        socket,
        calls(&[(
            "plan",
            "ollie_tool_update_plan",
            json!({"steps":[{"title":"test","status":"pending"}]}),
        )]),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(40)).await;
    engine.cancel_turn(&t.thread_id).unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.status, TurnStatus::Cancelled);
    assert!(done.plan_items.is_empty());
    let next = engine.send_message(message(&t, "next")).await.unwrap();
    let (socket, body) = receive(&service).await;
    let next_tools = body["tools"].to_string();
    assert!(!next_tools.contains("ollie_tool_list_files") && !next_tools.contains("ollie_tool_read_file"));
    assert!(next_tools.contains("ollie_tool_web_search") && next_tools.contains("ollie_tool_web_fetch"));
    reply(socket, response("fresh")).await;
    assert_eq!(finish(&bridge, &next).await.assistant_text, "fresh");
}

fn parallel(t: &ThreadRecord) -> SendMessageInput {
    SendMessageInput {
        agent_id: Some("ollie".into()),
        model_id: Some(t.active_model_id.clone()),
        execution_mode: Some(AgentExecutionMode::Supervised),
        tool_grants: vec![BuiltinToolGrant::Parallel],
        ..message(t, "parent-only-context")
    }
}

fn batch(id: &str) -> String {
    calls(&[(
        id,
        "ollie_tool_parallel_tasks",
        json!({"tasks":["alpha task","beta task"]}),
    )])
}

#[tokio::test]
async fn parallel_workers_overlap_isolate_prompts_reject_recursive_tools_and_merge_usage() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (service, t) = fixture(&engine).await;
    let turn = engine.send_message(parallel(&t)).await.unwrap();
    let (socket, body) = receive(&service).await;
    assert!(body.to_string().contains("ollie_tool_parallel_tasks"));
    reply(socket, batch("first")).await;
    let req = approval(&bridge, &turn, "ollie_tool_parallel_tasks").await;
    assert_eq!(req.detail["category"], "parallel");
    assert_eq!(
        req.detail["arguments"]["tasks"],
        json!(["alpha task", "beta task"])
    );
    assert!(timeout(Duration::from_millis(60), service.accept())
        .await
        .is_err());
    engine
        .resolve_approval(&req.approval_id, ApprovalDecision::Allow, None)
        .unwrap();
    // A serial implementation deadlocks here. Neither receives a reply until
    // both connections have delivered their full request.
    let a = receive(&service).await;
    let b = receive(&service).await;
    assert_ne!(a.1["messages"][1], b.1["messages"][1]);
    for (socket, request) in [b, a] {
        assert!(request.get("tools").is_none());
        assert_eq!(request["messages"].as_array().unwrap().len(), 2);
        assert!(!request.to_string().contains("parent-only-context"));
        match request["messages"][1]["content"].as_str().unwrap() {
            "alpha task" => reply(socket, response("alpha result")).await,
            "beta task" => reply(socket, batch("forbidden")).await,
            _ => panic!("unapproved text"),
        }
    }
    let (socket, body) = receive(&service).await;
    let result = body["messages"].as_array().unwrap().last().unwrap()["content"]
        .as_str()
        .unwrap();
    assert!(result.contains("alpha result") && result.contains("Tool calls forbidden"));
    reply(socket, batch("again")).await;
    let (socket, body) = receive(&service).await;
    assert!(body.to_string().contains("Only one parallel batch"));
    reply(socket, response("summary")).await;
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.status, TurnStatus::Completed);
    assert_eq!(done.assistant_text, "summary");
    assert_eq!(done.usage.as_ref().unwrap().input_tokens, 60);
    let footprint = done.footprint.as_ref().unwrap();
    assert_eq!(footprint.builtin_meter.as_ref().unwrap().requests, 5);
    assert_eq!(footprint.builtin_context.as_ref().unwrap().input_tokens, 12);
    assert_eq!(done.tool_calls.len(), 2);
    assert!(done.tool_calls[0].output_preview.contains("1/2"));
    assert!(!serde_json::to_string(&done).unwrap().contains("alpha task"));
}

#[tokio::test]
async fn paused_approval_cannot_launch_superseded_children_on_resume() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (service, t) = fixture(&engine).await;
    let turn = engine.send_message(parallel(&t)).await.unwrap();
    let (socket, _) = receive(&service).await;
    reply(socket, batch("stale")).await;
    let req = approval(&bridge, &turn, "ollie_tool_parallel_tasks").await;
    engine
        .set_ollie_paused(&t.thread_id, &turn.turn_id, true)
        .unwrap();
    engine
        .resolve_approval(&req.approval_id, ApprovalDecision::Allow, None)
        .unwrap();
    assert!(timeout(Duration::from_millis(60), service.accept())
        .await
        .is_err());
    engine
        .steer_active_turn(&t.thread_id, &turn.turn_id, "change direction".into())
        .await
        .unwrap();
    engine
        .set_ollie_paused(&t.thread_id, &turn.turn_id, false)
        .unwrap();
    let (socket, body) = receive(&service).await;
    assert!(body.to_string().contains("change direction"));
    assert!(body.to_string().contains("Skipped after user instruction"));
    reply(socket, response("changed")).await;
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.status, TurnStatus::Completed);
    assert_eq!(done.usage.unwrap().input_tokens, 24);
}

#[tokio::test]
async fn resuming_after_approval_rechecks_a_tightened_workspace_ceiling() {
    let (tmp, engine, bridge) = make_test_engine();
    let (service, _) = fixture(&engine).await;
    let root = tmp.path().join("paused-project");
    std::fs::create_dir(&root).unwrap();
    let t = action_tests::project(&engine, &root, AgentExecutionMode::Auto).await;
    let turn = engine
        .send_message(action_tests::grant(&t, AgentExecutionMode::Supervised))
        .await
        .unwrap();
    let (socket, _) = receive(&service).await;
    reply(
        socket,
        calls(&[(
            "write",
            "ollie_tool_create_file",
            json!({"path":"forbidden.txt","content":"no"}),
        )]),
    )
    .await;
    let req = approval(&bridge, &turn, "ollie_tool_create_file").await;
    engine
        .set_ollie_paused(&t.thread_id, &turn.turn_id, true)
        .unwrap();
    engine
        .resolve_approval(&req.approval_id, ApprovalDecision::Allow, None)
        .unwrap();
    assert!(timeout(Duration::from_millis(80), service.accept())
        .await
        .is_err());
    engine
        .update_project(ollie_core::UpdateProjectInput {
            project_id: t.project_id.unwrap(),
            max_execution_mode: Some(Some(AgentExecutionMode::Plan)),
            ..Default::default()
        })
        .unwrap();
    engine
        .set_ollie_paused(&t.thread_id, &turn.turn_id, false)
        .unwrap();
    let (socket, last) = receive(&service).await;
    assert!(last.get("tools").is_none());
    reply(socket, response("stopped")).await;
    let done = finish(&bridge, &turn).await;
    assert_eq!(
        done.tool_calls[0].status,
        ollie_core::ToolCallStatus::Denied
    );
    assert!(!root.join("forbidden.txt").exists());
}

#[tokio::test]
async fn retry_backoff_respects_pause_and_discards_a_superseded_body() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (service, t) = fixture(&engine).await;
    let turn = engine.send_message(message(&t, "test")).await.unwrap();
    let (socket, _) = receive(&service).await;
    engine
        .set_ollie_paused(&t.thread_id, &turn.turn_id, true)
        .unwrap();
    reply(socket, sse("")).await;
    assert!(timeout(Duration::from_millis(750), service.accept())
        .await
        .is_err());
    engine
        .steer_active_turn(
            &t.thread_id,
            &turn.turn_id,
            "use the revised instruction".into(),
        )
        .await
        .unwrap();
    engine
        .set_ollie_paused(&t.thread_id, &turn.turn_id, false)
        .unwrap();
    let (socket, body) = receive(&service).await;
    assert!(body.to_string().contains("use the revised instruction"));
    reply(socket, response("new response")).await;
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.assistant_text, "new response");
    let meter = done.footprint.unwrap().builtin_meter.unwrap();
    assert_eq!((meter.requests, meter.retries), (2, 0));
}

#[tokio::test]
async fn rate_limited_child_stops_parent_without_an_extra_model_request() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (service, t) = fixture(&engine).await;
    let turn = engine.send_message(parallel(&t)).await.unwrap();
    let (socket, _) = receive(&service).await;
    reply(socket, batch("parallel")).await;
    let req = approval(&bridge, &turn, "ollie_tool_parallel_tasks").await;
    engine
        .resolve_approval(&req.approval_id, ApprovalDecision::Allow, None)
        .unwrap();
    let a = receive(&service).await;
    let b = receive(&service).await;
    reply(a.0, response("ok")).await;
    reply(
        b.0,
        "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 60\r\nConnection: close\r\n\r\n".into(),
    )
    .await;
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.status, TurnStatus::Failed);
    let meter = done.footprint.unwrap().builtin_meter.unwrap();
    assert_eq!(meter.requests, 3);
    assert!(meter.rate_limited && meter.retry_after.is_some());
}
