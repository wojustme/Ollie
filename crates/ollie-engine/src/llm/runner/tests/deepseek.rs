use super::*;

const FLASH: &str = "deepseek-flash";
const PRO: &str = "deepseek-v4-pro";
const IMAGE: &str = "data:image/png;base64,cGl4ZWw=";

fn with_history(root: &Path) -> AgentTurnRequest {
    let mut request = input(root);
    request.context_blocks = [
        ("user", "earlier question"),
        ("assistant", "earlier answer"),
        ("private", "hidden history"),
    ]
    .map(|(kind, content)| ContextBlock {
        id: String::new(),
        kind: kind.into(),
        content: content.into(),
    })
    .into();
    request
}

#[tokio::test]
async fn connection_probe_disables_thinking_and_does_not_forward_errors() {
    let (target, server) = mock_endpoint(
        OpenaiCompletions,
        Some(PRO),
        vec![
            sse(&format!("{}{DONE}", text("OK"))),
            format!("HTTP/1.1 402 Payment Required\r\nConnection: close\r\n\r\n{KEY}"),
        ],
    )
    .await;
    probe(&target).await.unwrap();
    let err = probe(&target).await.unwrap_err();
    assert!(err.contains("balance") && !err.contains(KEY));
    let bodies = server.await.unwrap();
    for body in bodies {
        assert_eq!(
            body["messages"],
            json!([{"role":"user","content":"Reply only with OK."}])
        );
        assert_eq!(body["thinking"]["type"], "disabled");
        assert_eq!(body["max_tokens"], 16);
        for k in ["max_completion_tokens", "tools", "reasoning_effort"] {
            assert!(body.get(k).is_none());
        }
    }
}

#[tokio::test]
async fn thinking_with_tools_replays_only_current_step_reasoning_and_keeps_visible_history() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("fixture.rs"), "ok").unwrap();
    let mut request = with_history(root.path());
    request.reasoning_effort = Some("max".into());
    let step = |id: &str| {
        let prefix = choice(json!({"reasoning_content":"private-"}), None);
        let suffix = choice(json!({"reasoning_content":id}), None);
        sse(&format!(": keep-alive\n\n{prefix}{suffix}{}", tool(id)))
    };
    let usage = json!({"choices":[], "usage":{"prompt_tokens":80,"prompt_cache_hit_tokens":30,"completion_tokens":12}});
    let answer = sse(&format!(
        "{}{}data: {usage}\n\n{DONE}",
        choice(json!({"reasoning_content":"private-final"}), None),
        text("done")
    ));
    let (mut target, server) = mock_endpoint(
        OpenaiCompletions,
        Some(FLASH),
        vec![step("first"), step("second"), answer],
    )
    .await;
    target.images.push(IMAGE.into());
    let (tx, mut rx) = mpsc::channel(64);
    let out = run(&target, &request, tx, CancellationToken::new()).await;
    assert_eq!(
        out.status,
        TurnOutcomeStatus::Completed,
        "{:?}",
        out.error_message
    );
    assert_eq!(out.answer_text, "done");
    assert!(out.reasoning_text.is_empty());
    assert!(!serde_json::to_string(&out).unwrap().contains("private-"));
    while let Some(event) = rx.recv().await {
        assert!(!format!("{event:?}").contains("private-"));
    }
    assert_eq!(out.usage.unwrap().cache_read_tokens, 30);
    assert_eq!(out.tool_calls.len(), 2);
    let requests = server.await.unwrap();
    for (i, body) in requests.iter().enumerate() {
        assert!(body["tools"].is_array());
        assert_eq!(body["stream_options"]["include_usage"], true);
        assert_eq!(body["max_tokens"], 16_384);
        assert!(body.get("max_completion_tokens").is_none());
        assert_eq!(body["reasoning_effort"], "max");
        assert!(!body.to_string().contains("hidden history"));
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 2 + 2 * i);
        assert_eq!(messages[0]["role"], "system");
        assert_eq!(messages[1]["role"], "user");
        let prompt = messages[1]["content"][0]["text"].as_str().unwrap();
        assert!(prompt.contains("earlier question") && prompt.contains("earlier answer"));
        assert!(prompt.ends_with("current prompt"));
        assert_eq!(messages[1]["content"][1]["image_url"]["url"], IMAGE);
        for (step, id) in ["first", "second"].into_iter().take(i).enumerate() {
            let call = &messages[2 + 2 * step];
            assert_eq!(call["role"], "assistant");
            assert_eq!(call["reasoning_content"], format!("private-{id}"));
            assert_eq!(messages[3 + 2 * step]["tool_call_id"], id);
        }
    }
}

#[test]
fn native_history_and_model_capabilities_are_preserved_without_thinking_tools() {
    let mut t = target(ollie_core::DEEPSEEK_BASE_URL.into());
    t.deepseek = true;
    t.model = ollie_core::deepseek_model(PRO).unwrap();
    let mut request = with_history(Path::new("."));
    for effort in [None, Some("none"), Some("low"), Some("high"), Some("max")] {
        request.reasoning_effort = effort.map(str::to_owned);
        let tools = effort == Some("none");
        let body = Conversation::new(&request, tools).body(&t, tools).unwrap();
        assert_eq!(body["messages"][2]["role"], "assistant");
        assert_eq!(body["messages"][2]["content"], "earlier answer");
        assert_eq!(body.get("reasoning_effort").and_then(Value::as_str), effort);
        assert!(body.get("thinking").is_none());
    }
    t.images.push(IMAGE.into());
    assert!(Conversation::new(&request, false).body(&t, false).is_err());
    t.images.clear();
    request.reasoning_effort = Some("medium".into());
    assert!(Conversation::new(&request, false).body(&t, false).is_err());
    // A custom gateway that happens to use the same model name keeps its own wire format.
    t.deepseek = false;
    t.url = "https://gateway.example/v1".into();
    t.model.efforts = vec!["medium".into()];
    let body = Conversation::new(&request, true).body(&t, true).unwrap();
    assert_eq!(body["messages"][2]["role"], "assistant");
    assert_eq!(body["max_completion_tokens"], 4096);
}

fn messages_stream(blocks: &[Value], reason: &str) -> String {
    let start =
        json!({"type":"message_start","message":{"usage":{"input_tokens":30,"output_tokens":1}}});
    let end = json!({"type":"message_delta","delta":{"stop_reason":reason},
        "usage":{"input_tokens":12,"cache_read_input_tokens":8,"cache_creation_input_tokens":0,"output_tokens":4}});
    let mut data = String::from(": keep-alive\n\n");
    for event in std::iter::once(&start)
        .chain(blocks)
        .chain([&end, &json!({"type":"message_stop"})])
    {
        data.push_str(&format!(
            "event: {}\ndata: {event}\n\n",
            event["type"].as_str().unwrap()
        ));
    }
    sse(&data)
}

fn messages_answer() -> String {
    messages_stream(
        &[
            json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}),
            json!({"type":"content_block_stop","index":0}),
        ],
        "end_turn",
    )
}

#[tokio::test]
async fn anthropic_probe_and_effort_levels_match_the_selected_format() {
    let (target, server) = mock_endpoint(
        AnthropicMessages,
        Some(PRO),
        vec![
            messages_answer(),
            sse(&format!("data: {}\n\n", json!({"error":{"message":KEY}}))),
        ],
    )
    .await;
    probe(&target).await.unwrap();
    let error = probe(&target).await.unwrap_err();
    assert!(!error.contains(KEY));
    for body in server.await.unwrap() {
        assert_eq!(body["max_tokens"], 16);
        assert_eq!(
            body["messages"],
            json!([{"role":"user","content":"Reply only with OK."}])
        );
        assert_eq!(body["thinking"], json!({"type":"disabled"}));
        for key in [
            "output_config",
            "reasoning_effort",
            "tools",
            "system",
            "stream_options",
        ] {
            assert!(body.get(key).is_none());
        }
    }
    for level in [None, Some("none"), Some("low"), Some("high"), Some("max")] {
        let mut request = input(Path::new("."));
        request.reasoning_effort = level.map(str::to_owned);
        let body = Conversation::new(&request, false)
            .body(&target, false)
            .unwrap();
        assert!(body.get("reasoning_effort").is_none());
        match level {
            None => assert!(body.get("thinking").is_none() && body.get("output_config").is_none()),
            Some("none") => {
                assert_eq!(body["thinking"], json!({"type":"disabled"}));
                assert_eq!(body["max_tokens"], 4096);
                assert!(body.get("output_config").is_none());
            }
            Some(effort) => {
                assert_eq!(body["thinking"], json!({"type":"enabled"}));
                assert_eq!(body["output_config"], json!({"effort":effort}));
            }
        }
    }
}

#[tokio::test]
async fn anthropic_stream_preserves_native_history_images_and_unsigned_thinking_on_tool_replay() {
    let root = tempfile::tempdir().unwrap();
    let tool = messages_stream(
        &[
            json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"private-step"}}),
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"ping"}),
            json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"ollie_tool_list_files","input":{}}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{}"}}),
            json!({"type":"content_block_stop","index":1}),
        ],
        "tool_use",
    );
    let (mut target, server) = mock_endpoint(
        AnthropicMessages,
        Some(FLASH),
        vec![tool, messages_answer()],
    )
    .await;
    target.images.push(IMAGE.into());
    let mut request = with_history(root.path());
    request.reasoning_effort = Some("max".into());
    let (tx, mut rx) = mpsc::channel(32);
    let out = run(&target, &request, tx, CancellationToken::new()).await;
    assert_eq!(
        out.status,
        TurnOutcomeStatus::Completed,
        "{:?}",
        out.error_message
    );
    assert_eq!(out.answer_text, "OK");
    assert_eq!(out.tool_calls.len(), 1);
    assert!(!serde_json::to_string(&out)
        .unwrap()
        .contains("private-step"));
    while let Some(event) = rx.recv().await {
        assert!(!format!("{event:?}").contains("private-step"));
    }
    let usage = out.usage.unwrap();
    assert_eq!(
        (
            usage.input_tokens,
            usage.cache_read_tokens,
            usage.output_tokens
        ),
        (40, 16, 8)
    );
    let bodies = server.await.unwrap();
    for body in &bodies {
        assert!(body["system"].is_string());
        assert_eq!(body["output_config"]["effort"], "max");
        assert!(body["tools"][0]["input_schema"].is_object());
        let messages = &body["messages"];
        assert_eq!(
            messages[1],
            json!({"role":"assistant","content":"earlier answer"})
        );
        assert_eq!(messages[2]["content"][0]["text"], "current prompt");
        assert_eq!(
            messages[2]["content"][1],
            json!({"type":"image","source":{"type":"base64","media_type":"image/png","data":"cGl4ZWw="}})
        );
        assert!(!body.to_string().contains("hidden history"));
    }
    assert!(!bodies[0].to_string().contains("private-step"));
    let messages = &bodies[1]["messages"];
    assert_eq!(
        messages[3],
        json!({"role":"assistant","content":[
            {"type":"thinking","thinking":"private-step"},
            {"type":"tool_use","id":"t1","name":"ollie_tool_list_files","input":{}}
        ]})
    );
    assert_eq!(messages[4]["role"], "user");
    assert_eq!(messages[4]["content"][0]["type"], "tool_result");
    assert_eq!(messages[4]["content"][0]["tool_use_id"], "t1");
}
