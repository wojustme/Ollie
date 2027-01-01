use super::*;

const PROTOCOLS: [LlmProtocol; 4] = [
    OpenaiCompletions,
    OpenaiResponses,
    AnthropicMessages,
    GoogleGenerativeAi,
];
const IMAGE: &str = "data:image/png;base64,cGl4ZWw=";
const SIGNATURE: &str = "private-signature";

fn events(items: Vec<Value>) -> String {
    items
        .into_iter()
        .map(|item| format!("data: {item}\n\n"))
        .collect()
}

fn partial(protocol: LlmProtocol) -> String {
    match protocol {
        OpenaiCompletions => choice(json!({"content":"回复"}), None),
        OpenaiResponses => events(vec![
            json!({"type":"response.output_text.delta","delta":"回复"}),
        ]),
        AnthropicMessages => events(vec![
            json!({"type":"message_start","message":{"usage":{"input_tokens":6,"cache_read_input_tokens":4,"cache_creation_input_tokens":2,"output_tokens":1}}}),
            json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"回复"}}),
        ]),
        GoogleGenerativeAi => events(vec![
            json!({"candidates":[{"content":{"role":"model","parts":[{"text":"回复"}]}}],"usageMetadata":{"promptTokenCount":12}}),
        ]),
    }
}

fn complete(protocol: LlmProtocol) -> String {
    let mut data = partial(protocol);
    let finish = match protocol {
        OpenaiCompletions => format!("{}{USAGE}{DONE}", choice(json!({}), Some("stop"))),
        OpenaiResponses => events(vec![json!({
            "type":"response.completed","response":{"status":"completed",
              "output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"回复"}]}],
              "usage":{"input_tokens":12,"input_tokens_details":{"cached_tokens":4},"output_tokens":3}}
        })]),
        AnthropicMessages => events(vec![
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}),
            json!({"type":"message_stop"}),
        ]),
        GoogleGenerativeAi => events(vec![json!({"candidates":[{"finishReason":"STOP"}],
                "usageMetadata":{"promptTokenCount":12,"cachedContentTokenCount":4,"thoughtsTokenCount":2,"candidatesTokenCount":1}})]),
    };
    data.push_str(&finish);
    sse(&data)
}

fn tool_step(protocol: LlmProtocol) -> String {
    match protocol {
        OpenaiCompletions => format!(
            "{}{}{}{}",
            choice(
                json!({"reasoning_content":"private-","reasoning_details":[{"type":"reasoning.encrypted","data":SIGNATURE}]}),
                None
            ),
            choice(
                json!({"reasoning_content":"signature","tool_calls":[{"index":0,"id":"call","function":{"name":"ollie_tool_list_files","arguments":"{}"}}]}),
                Some("tool_calls")
            ),
            USAGE,
            DONE
        ),
        OpenaiResponses => events(vec![
            json!({"type":"response.output_item.done","output_index":0,"item":{"type":"reasoning","id":"rs","summary":[],"encrypted_content":SIGNATURE}}),
            json!({"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc","call_id":"call","name":"ollie_tool_list_files","arguments":""}}),
            json!({"type":"response.function_call_arguments.delta","output_index":1,"item_id":"fc","delta":"{"}),
            json!({"type":"response.function_call_arguments.delta","output_index":1,"item_id":"fc","delta":"}"}),
            json!({"type":"response.output_item.done","output_index":1,"item":{"type":"function_call","id":"fc","call_id":"call","name":"ollie_tool_list_files","arguments":"{}","status":"completed"}}),
            json!({"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":12,"input_tokens_details":{"cached_tokens":4},"output_tokens":3}}}),
        ]),
        AnthropicMessages => events(vec![
            json!({"type":"message_start","message":{"usage":{"input_tokens":6,"cache_read_input_tokens":4,"cache_creation_input_tokens":2,"output_tokens":1}}}),
            json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"not-for-display"}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":SIGNATURE}}),
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call","name":"ollie_tool_list_files","input":{}}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"path\":"}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\"\"}"}}),
            json!({"type":"content_block_stop","index":1}),
            json!({"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":3}}),
            json!({"type":"message_stop"}),
        ]),
        GoogleGenerativeAi => events(vec![json!({
            "candidates":[{"content":{"role":"model","parts":[
              {"thought":true,"text":"not-for-display"},
              {"thoughtSignature":SIGNATURE,"functionCall":{"name":"ollie_tool_list_files","args":{}}},
              {"functionCall":{"id":"call","name":"ollie_tool_list_files","args":{}}}
            ]},"finishReason":"STOP"}],
            "usageMetadata":{"promptTokenCount":12,"cachedContentTokenCount":4,"thoughtsTokenCount":2,"candidatesTokenCount":1}
        })]),
    }
}

#[tokio::test]
async fn probe_only_sends_the_fixed_prompt_on_every_endpoint() {
    for protocol in PROTOCOLS {
        let (mut t, server) = mock_protocol(protocol, vec![complete(protocol)]).await;
        t.images.push(IMAGE.into());
        probe(&t).await.unwrap();
        let body = &server.await.unwrap()[0];
        assert!(body.to_string().contains("Reply only with OK."));
        for key in [
            "cGl4ZWw=",
            "system",
            "tools",
            "effort",
            "thinking",
            "instructions",
        ] {
            assert!(!body.to_string().contains(key));
        }
    }
}

#[tokio::test]
async fn private_tool_continuations_usage_and_multimodal_input_are_protocol_specific() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("fixture.rs"), "ok").unwrap();
    for protocol in PROTOCOLS {
        let (mut t, server) = mock_protocol(
            protocol,
            vec![sse(&tool_step(protocol)), complete(protocol)],
        )
        .await;
        t.images.push(IMAGE.into());
        let mut request = input(root.path());
        request.reasoning_effort = Some("medium".into());
        let (tx, mut rx) = mpsc::channel(32);
        let out = run(&t, &request, tx, CancellationToken::new()).await;
        assert_eq!(
            out.status,
            TurnOutcomeStatus::Completed,
            "{protocol:?}: {:?}",
            out.error_message
        );
        assert_eq!(out.answer_text, "回复");
        assert!(out.reasoning_text.is_empty());
        assert!(out
            .tool_calls
            .iter()
            .all(|tool| tool.status == ToolCallStatus::Completed));
        assert_eq!(
            out.tool_calls.len(),
            if protocol == GoogleGenerativeAi { 2 } else { 1 }
        );
        for private in [SIGNATURE, "not-for-display", "cGl4ZWw="] {
            assert!(!serde_json::to_string(&out).unwrap().contains(private));
        }
        while let Some(event) = rx.recv().await {
            assert!(!format!("{event:?}").contains(SIGNATURE));
        }
        let u = out.usage.unwrap();
        assert_eq!(
            (u.input_tokens, u.output_tokens, u.cache_read_tokens),
            (24, 6, 8)
        );
        assert_eq!(
            u.cache_write_tokens,
            if protocol == AnthropicMessages { 4 } else { 0 }
        );
        let bodies = server.await.unwrap();
        let first = &bodies[0];
        let next = &bodies[1];
        let tools = if protocol == GoogleGenerativeAi {
            &first["tools"][0]["functionDeclarations"]
        } else {
            &first["tools"]
        };
        let names: Vec<_> = tools
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| {
                let definition = if protocol == OpenaiCompletions {
                    &tool["function"]
                } else {
                    tool
                };
                definition["name"].as_str().unwrap()
            })
            .collect();
        assert_eq!(
            names,
            [
                "ollie_tool_list_files",
                "ollie_tool_read_file",
                "ollie_tool_search_text",
                "ollie_tool_git_status",
                "ollie_tool_git_diff",
                "ollie_tool_update_plan"
            ]
        );
        assert!(!first.to_string().contains(SIGNATURE));
        assert!(next.to_string().contains(SIGNATURE));
        assert!(next.to_string().contains("fixture.rs"));
        for body in &bodies {
            assert_eq!(body.to_string().matches("cGl4ZWw=").count(), 1);
            assert!(body.to_string().contains("current prompt"));
        }
        match protocol {
            OpenaiCompletions => {
                assert_eq!(
                    first["messages"][1]["content"][1]["image_url"]["url"],
                    IMAGE
                );
                assert_eq!(first["reasoning_effort"], "medium");
                assert_eq!(next["messages"][2]["reasoning_content"], SIGNATURE);
                assert_eq!(
                    next["messages"][2]["reasoning_details"][0]["data"],
                    SIGNATURE
                );
                assert_eq!(next["messages"][3]["tool_call_id"], "call");
            }
            OpenaiResponses => {
                assert_eq!(first["store"], false);
                assert_eq!(first["include"][0], "reasoning.encrypted_content");
                assert_eq!(first["tools"][0]["name"], "ollie_tool_list_files");
                assert_eq!(first["input"][1]["content"][1]["image_url"], IMAGE);
                assert_eq!(first["reasoning"]["effort"], "medium");
                assert_eq!(next["input"][2]["encrypted_content"], SIGNATURE);
                assert_eq!(next["input"][3]["id"], "fc");
                assert_eq!(next["input"][4]["type"], "function_call_output");
                assert_eq!(next["input"][4]["call_id"], "call");
            }
            AnthropicMessages => {
                assert!(first["system"].is_string());
                assert_eq!(
                    first["messages"][0]["content"][1]["source"]["media_type"],
                    "image/png"
                );
                assert_eq!(first["thinking"]["type"], "adaptive");
                assert_eq!(first["output_config"]["effort"], "medium");
                assert_eq!(first["tools"][0]["input_schema"]["type"], "object");
                assert_eq!(next["messages"][1]["content"][0]["signature"], SIGNATURE);
                assert_eq!(next["messages"][1]["content"][1]["input"]["path"], "");
                assert_eq!(next["messages"][2]["content"][0]["tool_use_id"], "call");
            }
            GoogleGenerativeAi => {
                assert!(first["systemInstruction"]["parts"][0]["text"].is_string());
                assert_eq!(
                    first["generationConfig"]["thinkingConfig"]["thinkingLevel"],
                    "MEDIUM"
                );
                assert_eq!(
                    first["tools"][0]["functionDeclarations"][0]["parametersJsonSchema"]["type"],
                    "object"
                );
                assert_eq!(
                    first["contents"][0]["parts"][1]["inlineData"]["mimeType"],
                    "image/png"
                );
                assert_eq!(
                    next["contents"][1]["parts"][1]["thoughtSignature"],
                    SIGNATURE
                );
                let results = &next["contents"][2]["parts"];
                assert_eq!(results[0]["functionResponse"]["name"], "ollie_tool_list_files");
                assert!(results[0]["functionResponse"].get("id").is_none());
                assert_eq!(results[1]["functionResponse"]["id"], "call");
            }
        }
    }
}

#[tokio::test]
async fn aborted_or_incomplete_native_streams_keep_visible_deltas_but_never_start_tools() {
    for protocol in [OpenaiResponses, AnthropicMessages, GoogleGenerativeAi] {
        for cancel in [false, true] {
            let suffix = if cancel { ": waiting\n\n" } else { "" };
            let (t, server) = mock_protocol(
                protocol,
                vec![sse(&format!("{}{suffix}", partial(protocol)))],
            )
            .await;
            let (tx, mut rx) = mpsc::channel(8);
            let stop = CancellationToken::new();
            let control = stop.clone();
            let task = tokio::spawn(async move { run(&t, &input(Path::new(".")), tx, stop).await });
            assert!(
                matches!(next_non_trajectory(&mut rx).await,Some(AgentRuntimeEvent::TextDelta{delta}) if delta=="回复")
            );
            if cancel {
                control.cancel();
            }
            let out = timeout(Duration::from_secs(3), task)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(out.answer_text, "回复");
            assert_eq!(
                out.status,
                if cancel {
                    TurnOutcomeStatus::Cancelled
                } else {
                    TurnOutcomeStatus::Failed
                }
            );
            server.await.unwrap();
        }
        let step = tool_step(protocol);
        let incomplete = step
            .trim_end()
            .rsplit_once("\n\n")
            .map(|(s, _)| format!("{s}\n\n"))
            .unwrap_or_else(|| step.replace("\"finishReason\":\"STOP\"", "\"index\":0"));
        let (t, server) = mock_protocol(protocol, vec![sse(&incomplete)]).await;
        let out = execute(&t, Path::new(".")).await;
        assert_eq!(out.status, TurnOutcomeStatus::Failed);
        assert!(out.tool_calls.is_empty());
        server.await.unwrap();
    }
}

#[tokio::test]
async fn native_error_events_and_output_limits_do_not_leak_payloads_or_execute_tools() {
    for (protocol, error, limit) in [
        (
            OpenaiResponses,
            json!({"type":"error","code":"rate_limit_exceeded","message":KEY}),
            json!({"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"}}}),
        ),
        (
            AnthropicMessages,
            json!({"type":"error","error":{"type":"rate_limit_error","message":KEY}}),
            json!({"type":"message_delta","delta":{"stop_reason":"max_tokens"}}),
        ),
        (
            GoogleGenerativeAi,
            json!({"error":{"code":429,"message":KEY}}),
            json!({"candidates":[{"finishReason":"MAX_TOKENS"}]}),
        ),
    ] {
        let mut limited = vec![limit];
        if protocol == AnthropicMessages {
            limited.insert(0, json!({"type":"content_block_stop","index":0}));
            limited.push(json!({"type":"message_stop"}));
        }
        let (mut t, server) = mock_protocol(
            protocol,
            vec![
                sse(&events(vec![error])),
                sse(&format!("{}{}", partial(protocol), events(limited))),
                sse(&tool_step(protocol)),
            ],
        )
        .await;
        let out = execute(&t, Path::new(".")).await;
        assert_eq!(out.status, TurnOutcomeStatus::RateLimited);
        assert!(!serde_json::to_string(&out).unwrap().contains(KEY));
        let out = execute(&t, Path::new(".")).await;
        assert_eq!(out.status, TurnOutcomeStatus::Failed);
        assert!(out.error_message.unwrap().contains("token limit"));
        assert_eq!(out.answer_text, "回复");
        t.allow_read = false;
        let out = execute(&t, Path::new(".")).await;
        assert_eq!(out.error_message.as_deref(), Some(NO_TOOLS));
        assert!(out.tool_calls.is_empty());
        assert!(server.await.unwrap()[2].get("tools").is_none());
    }
}

#[test]
fn compatible_chat_domains_are_exact_and_the_custom_gateway_keeps_its_own_fields() {
    let mut request = input(Path::new("."));
    request.reasoning_effort = Some("high".into());
    let conversation = Conversation::new(&request, false);
    for host in [
        "api.deepseek.com",
        "api.moonshot.cn",
        "api.moonshot.ai",
        "api.kimi.com",
        "api.kimi.ai",
        "openrouter.ai",
        "openrouter.ai.example.org",
        "example.org/api.deepseek.com",
    ] {
        let t = target(format!("https://{host}/v1"));
        let body = conversation.body(&t, false).unwrap();
        let gateway = host.contains("example.org");
        assert_eq!(body.get("max_tokens").is_none(), gateway);
        assert_eq!(body.get("max_completion_tokens").is_some(), gateway);
        if host == "openrouter.ai" {
            assert!(body.get("reasoning_effort").is_none());
            assert_eq!(body["reasoning"]["effort"], "high");
        } else {
            assert_eq!(body["reasoning_effort"], "high");
            assert!(body.get("reasoning").is_none());
        }
    }
}

#[test]
fn capability_checks_precede_network_and_auto_never_forces_reasoning() {
    for protocol in PROTOCOLS {
        let mut t = target(String::new());
        t.protocol = protocol;
        t.images.push(IMAGE.into());
        t.model.vision = false;
        let mut request = input(Path::new("."));
        assert!(Conversation::new(&request, false).body(&t, false).is_err());
        t.model.vision = true;
        request.prompt.clear();
        let body = Conversation::new(&request, false).body(&t, false).unwrap();
        assert!(!body.to_string().contains("reasoning"));
        assert!(!body.to_string().contains("thinking"));
        assert!(body.to_string().contains("cGl4ZWw="));
        request.reasoning_effort = Some("low".into());
        if protocol == GoogleGenerativeAi {
            t.model.id = "gemini-2.5-flash".into();
            let body = Conversation::new(&request, false).body(&t, false).unwrap();
            assert_eq!(
                body["generationConfig"]["thinkingConfig"]["thinkingBudget"],
                512
            );
        }
        t.model.efforts.clear();
        assert!(Conversation::new(&request, false).body(&t, false).is_err());
    }
}
#[tokio::test]
async fn compatible_streams_accept_inline_or_separate_final_usage_and_keep_hidden_text_private() {
    let deepseek = events(vec![
        json!({"choices":[{"delta":{"reasoning_content":"private"}}]}),
        json!({"choices":[{"delta":{"content":"visible"}}]}),
        json!({"choices":[{"delta":{},"finish_reason":"stop"}],
            "usage":{"prompt_tokens":45,"prompt_cache_hit_tokens":17,"completion_tokens":16}}),
    ]);
    let kimi = events(vec![
        json!({"choices":[{"delta":{"reasoning_content":"private"}}]}),
        json!({"choices":[{"delta":{"content":"visible"},"finish_reason":"stop"}]}),
        json!({"choices":[],"usage":{"prompt_tokens":45,"completion_tokens":16,
            "prompt_tokens_details":{"cached_tokens":17,"cache_write_tokens":12}}}),
    ]);
    for (stream, write) in [(deepseek, 0), (kimi, 12)] {
        let (t, server) = mock(vec![sse(&format!("{stream}{DONE}"))]).await;
        let out = execute(&t, Path::new(".")).await;
        assert_eq!(out.status, TurnOutcomeStatus::Completed);
        assert_eq!(out.answer_text, "visible");
        assert!(out.reasoning_text.is_empty());
        let u = out.usage.unwrap();
        assert_eq!(
            (
                u.input_tokens,
                u.output_tokens,
                u.cache_read_tokens,
                u.cache_write_tokens
            ),
            (45, 16, 17, write)
        );
        server.await.unwrap();
    }
}
fn plan_tool(namespace: &str) -> String {
    sse(&events(vec![json!({
        "type":"response.completed",
        "response":{"status":"completed","output":[
            {"type":"reasoning","id":"rs","encrypted_content":SIGNATURE,"summary":[]},
            {"type":"function_call","id":"fc","namespace":namespace,"name":"ollie_tool_list_files","arguments":"{}","call_id":"plan-call","status":"completed"}
        ]}
    })]))
}

#[tokio::test]
async fn chatgpt_uses_stateless_responses_and_replays_only_authorized_project_functions() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("fixture.rs"), "ok").unwrap();
    let (mut t, server) = mock_protocol(
        OpenaiResponses,
        vec![
            plan_tool("ollie_project"),
            complete(OpenaiResponses),
            plan_tool("outside"),
            complete(OpenaiResponses),
        ],
    )
    .await;
    t.chatgpt = true;
    t.images.push(IMAGE.into());
    let mut request = input(root.path());
    request.context_blocks = vec![
        ContextBlock {
            id: "system".into(),
            kind: "system".into(),
            content: "Local instructions".into(),
        },
        ContextBlock {
            id: "previous".into(),
            kind: "user".into(),
            content: "Earlier message".into(),
        },
        ContextBlock {
            id: "reply".into(),
            kind: "assistant".into(),
            content: "Visible reply".into(),
        },
    ];
    let (tx, _rx) = mpsc::channel(16);
    let out = run(&t, &request, tx, CancellationToken::new()).await;
    assert_eq!(
        out.status,
        TurnOutcomeStatus::Completed,
        "{:?}",
        out.error_message
    );
    assert_eq!(out.answer_text, "回复");
    assert_eq!(out.tool_calls.len(), 1);
    assert!(!serde_json::to_string(&out).unwrap().contains(SIGNATURE));
    let bad = execute(&t, root.path()).await;
    assert_eq!(bad.status, TurnOutcomeStatus::Failed);
    assert!(bad.tool_calls.is_empty());
    t.allow_read = false;
    assert_eq!(
        execute(&t, root.path()).await.status,
        TurnOutcomeStatus::Completed
    );
    let bodies = server.await.unwrap();
    for body in &bodies {
        assert_eq!(body["stream"], true);
        assert_eq!(body["store"], false);
        assert!(body["input"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["role"] != "system"));
        for unsupported in [
            "max_output_tokens",
            "previous_response_id",
            "tool_choice",
            "max_tool_calls",
            "metadata",
            "conversation",
            "truncation",
        ] {
            assert!(body.get(unsupported).is_none());
        }
    }
    for body in &bodies[..2] {
        assert!(body["instructions"]
            .as_str()
            .unwrap()
            .contains("Local instructions"));
        assert_eq!(body["input"][0]["content"], "Earlier message");
        assert_eq!(body["input"][1]["content"], "Visible reply");
        assert_eq!(body["input"][2]["content"][1]["image_url"], IMAGE);
        assert_eq!(body["tools"][0]["type"], "namespace");
        assert_eq!(body["tools"][0]["name"], "ollie_project");
        assert_eq!(body["tools"][0]["tools"][0]["name"], "ollie_tool_list_files");
        assert_eq!(body["tools"][0]["tools"][1]["name"], "ollie_tool_read_file");
        assert_eq!(body["tools"][0]["tools"][2]["name"], "ollie_tool_search_text");
        assert_eq!(body["tools"][0]["tools"][3]["name"], "ollie_tool_git_status");
        assert_eq!(body["tools"][0]["tools"][4]["name"], "ollie_tool_git_diff");
    }
    assert_eq!(bodies[1]["input"][3]["encrypted_content"], SIGNATURE);
    assert_eq!(bodies[1]["input"][4]["namespace"], "ollie_project");
    assert_eq!(bodies[1]["input"][5]["call_id"], "plan-call");
    assert!(bodies[1]["input"][5]["output"]
        .as_str()
        .unwrap()
        .contains("fixture.rs"));
    assert!(bodies[3].get("tools").is_none());
}

#[tokio::test]
async fn chatgpt_failures_are_redacted_and_never_retried_or_assigned_a_reset_time() {
    for (status, code, expected) in [
        (
            403,
            "subscription_sharing_user_not_eligible",
            "account or workspace",
        ),
        (
            429,
            "subscription_sharing_usage_limit_exceeded",
            "https://chatgpt.com/settings/usage",
        ),
        (503, "subscription_sharing_usage_unavailable", "checked"),
        (503, "subscription_sharing_user_unavailable", "temporarily"),
        (
            400,
            "subscription_sharing_unsupported_capability",
            "param=tools[0]",
        ),
        (403, "subscription_sharing_route_not_supported", "endpoint"),
        (401, "subscription_sharing_invalid_user", "verify"),
        (403, "chatpass_v2_scope_not_authorized", "permission"),
        (
            403,
            "chatpass_v2_invalid_authorization_context",
            "permission",
        ),
    ] {
        let error = json!({"code":code,"param":"tools[0]","message":KEY});
        let early = format!(
            "HTTP/1.1 {status} Error\r\nx-request-id: req_safe123\r\nConnection: close\r\n\r\n{}",
            json!({"error":error})
        );
        let late = sse(&format!(
            "{}{}",
            partial(OpenaiResponses),
            events(vec![
                json!({"type":"response.failed","response":{"error":error,"status":"failed","usage":{"input_tokens":12,"output_tokens":3}}})
            ])
        ));
        let (mut t, server) = mock_protocol(OpenaiResponses, vec![early, late]).await;
        t.chatgpt = true;
        for stream in [false, true] {
            let out = execute(&t, Path::new(".")).await;
            assert_eq!(
                out.status,
                if status == 429 {
                    TurnOutcomeStatus::RateLimited
                } else {
                    TurnOutcomeStatus::Failed
                }
            );
            assert_eq!(out.answer_text, if stream { "回复" } else { "" });
            assert_eq!(out.usage.map(|u| u.output_tokens), stream.then_some(3));
            assert!(out.rate_limit_reset_at.is_none());
            let message = out.error_message.unwrap();
            assert!(
                message.contains(code) && message.contains(expected),
                "{message}"
            );
            if !stream {
                assert!(
                    message.contains("req_safe123") && message.contains(&format!("HTTP {status}"))
                );
            }
            assert!(!message.contains(KEY));
        }
        assert_eq!(server.await.unwrap().len(), 2);
    }
    let response = format!(
        "HTTP/1.1 403 Error\r\nx-request-id: req_{KEY}\r\nConnection: close\r\n\r\n{}",
        json!({"error":{"code":KEY,"param":KEY,"message":KEY}})
    );
    let (mut t, server) = mock_protocol(OpenaiResponses, vec![response]).await;
    t.chatgpt = true;
    let out = execute(&t, Path::new(".")).await;
    assert!(!out.error_message.unwrap().contains(KEY));
    server.await.unwrap();
}

#[tokio::test]
async fn chatgpt_sign_out_cuts_the_shared_session_without_cancelling_the_turn_lease() {
    let (mut t, server) = mock_protocol(
        OpenaiResponses,
        vec![sse(&format!("{}: waiting\n\n", partial(OpenaiResponses)))],
    )
    .await;
    let session = CancellationToken::new();
    t.chatgpt = true;
    t.chatgpt_session = Some(session.clone());
    let lease = CancellationToken::new();
    let observed = lease.clone();
    let (tx, mut rx) = mpsc::channel(8);
    let job = tokio::spawn(async move { run(&t, &input(Path::new(".")), tx, lease).await });
    assert!(matches!(
        next_non_trajectory(&mut rx).await,
        Some(AgentRuntimeEvent::TextDelta { .. })
    ));
    session.cancel();
    let outcome = timeout(Duration::from_secs(2), job).await.unwrap().unwrap();
    assert_eq!(outcome.status, TurnOutcomeStatus::Cancelled);
    assert_eq!(outcome.answer_text, "回复");
    assert!(!observed.is_cancelled());
    server.await.unwrap();
}

#[test]
fn chatgpt_screen_is_an_image_only_on_the_next_tool_followup() {
    let mut t = target(String::new());
    t.protocol = OpenaiResponses;
    t.chatgpt = true;
    t.allow_read = false;
    let mut conversation = Conversation::new(&input(Path::new(".")), false);
    let record = |conversation: &mut Conversation, id: &str, result: Value| {
        conversation.record(
            &t,
            vec![json!({
                "type":"function_call","name":"ollie_tool_browser_screenshot","namespace":"ollie_project",
                "call_id":id,"arguments":"{}"
            })],
            vec![result],
            &[],
            &[],
        );
    };
    record(
        &mut conversation,
        "one",
        json!({"role":"tool","tool_call_id":"one","content":"Screenshot","_screen":IMAGE}),
    );
    let replay = conversation.frame(&t, false).unwrap().body;
    assert_eq!(replay["input"][2]["type"], "function_call_output");
    assert_eq!(replay["input"][3]["content"][0]["type"], "input_image");
    assert_eq!(replay["input"][3]["content"][0]["image_url"], IMAGE);
    assert!(replay["input"]
        .as_array()
        .unwrap()
        .iter()
        .all(|item| item.get("_screen").is_none()));
    conversation.steer(&["Updated instruction".to_owned()]);
    assert!(!conversation
        .frame(&t, false)
        .unwrap()
        .body
        .to_string()
        .contains(IMAGE));
    record(
        &mut conversation,
        "two",
        json!({"role":"tool","tool_call_id":"two","content":"No screenshot"}),
    );
    assert!(!conversation
        .frame(&t, false)
        .unwrap()
        .body
        .to_string()
        .contains(IMAGE));
    assert!(!conversation
        .close_frame(&t, context::Closing::Budget)
        .unwrap()
        .body
        .to_string()
        .contains(IMAGE));
}

#[test]
fn visual_context_retains_last_two_screenshots_and_survives_snapshot() {
    let mut t = target(String::new());
    t.protocol = OpenaiResponses;
    t.chatgpt = true;
    t.allow_read = false;
    let img1 = IMAGE;
    let img2 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC";
    let mut conversation = Conversation::new(&input(Path::new(".")), false);
    let record = |conversation: &mut Conversation, id: &str, name: &str, result: Value| {
        conversation.record(
            &t,
            vec![json!({
                "type":"function_call","name":name,"namespace":"ollie_project",
                "call_id":id,"arguments":"{}"
            })],
            vec![result],
            &[],
            &[],
        );
    };

    // 1. First screenshot -> single unlabeled image observation.
    record(
        &mut conversation,
        "c1",
        "ollie_tool_computer_type",
        json!({"role":"tool","tool_call_id":"c1","content":"typed","_screen":img1}),
    );
    let f1 = conversation.frame(&t, false).unwrap().body;
    let obs1 = f1["input"].as_array().unwrap().last().unwrap();
    assert_eq!(obs1["content"].as_array().unwrap().len(), 1);
    assert_eq!(obs1["content"][0]["image_url"], img1);

    // 2. Second screenshot -> carries both Previous (img1) and Latest (img2) frames.
    record(
        &mut conversation,
        "c2",
        "ollie_tool_computer_key",
        json!({"role":"tool","tool_call_id":"c2","content":"pressed","_screen":img2}),
    );
    let f2 = conversation.frame(&t, false).unwrap().body;
    let obs2 = f2["input"].as_array().unwrap().last().unwrap();
    let parts = obs2["content"].as_array().unwrap();
    assert_eq!(parts.len(), 4);
    assert!(parts[0]["text"].as_str().unwrap().contains("Previous"));
    assert_eq!(parts[1]["image_url"], img1);
    assert!(parts[2]["text"].as_str().unwrap().contains("Latest"));
    assert_eq!(parts[3]["image_url"], img2);

    // 3. Following computer_snapshot (text-only) preserves the latest screenshot (img2) for one step.
    record(
        &mut conversation,
        "c3",
        "ollie_tool_computer_snapshot",
        json!({"role":"tool","tool_call_id":"c3","content":"tree"}),
    );
    let f3 = conversation.frame(&t, false).unwrap().body;
    let obs3 = f3["input"].as_array().unwrap().last().unwrap();
    assert_eq!(obs3["content"].as_array().unwrap().len(), 1);
    assert_eq!(obs3["content"][0]["image_url"], img2);

    // 4. Another non-image step expires the carried screenshot.
    record(
        &mut conversation,
        "c4",
        "ollie_tool_computer_snapshot",
        json!({"role":"tool","tool_call_id":"c4","content":"tree2"}),
    );
    let f4 = conversation.frame(&t, false).unwrap().body;
    assert!(!f4.to_string().contains(img2));
}
