use super::*;
use ollie_agents::{AgentRuntimeEvent, ContextBlock};
use ollie_core::{LlmModel, LlmProtocol, LlmProtocol::*};
use std::path::Path;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    sync::mpsc,
    task::JoinHandle,
    time::timeout,
};

pub(in crate::llm) const KEY: &str = "fixture-only";
pub(in crate::llm) const DONE: &str = "data: [DONE]\r\n\r\n";
pub(in crate::llm) const USAGE: &str = "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":12,\"completion_tokens\":3,\"prompt_tokens_details\":{\"cached_tokens\":4}}}\n\n";

pub(in crate::llm) fn target(url: String) -> Target {
    Target {
        url,
        deepseek: false,
        chatgpt: false,
        chatgpt_session: None,
        images: vec![],
        protocol: OpenaiCompletions,
        api_key: KEY.into(),
        model: LlmModel {
            id: "org/model".into(),
            name: "Model".into(),
            context: 32768,
            enabled: true,
            tools: true,
            vision: true,
            efforts: vec!["low".into(), "medium".into(), "high".into()],
        },
        allow_read: true,
        extended_read: true,
        allow_actions: false,
        planning: false,
        documents: String::new(),
        external: None,
        prototype_store: None,
        prototype_publish: false,
        remote_session: None,
    }
}

fn choice(delta: Value, finish: Option<&str>) -> String {
    format!(
        "data: {}\r\n\r\n",
        json!({"choices":[{"index":0,"delta":delta,"finish_reason":finish}]})
    )
}

pub(in crate::llm) fn text(s: &str) -> String {
    choice(json!({"content":s}), Some("stop"))
}

fn tool(id: &str) -> String {
    let data = choice(
        json!({"tool_calls":[{"index":0,"id":id,"type":"function","function":{"name":"ollie_tool_list_files","arguments":"{}"}}]}),
        Some("tool_calls"),
    );
    format!("{data}{DONE}")
}

pub(in crate::llm) fn sse(data: &str) -> String {
    format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{data}")
}

// A minimal HTTP fixture exercises real request headers, body and streaming.
// One connection per response makes any extra request observable.
pub(in crate::llm) async fn mock(responses: Vec<String>) -> (Target, JoinHandle<Vec<Value>>) {
    mock_protocol(OpenaiCompletions, responses).await
}

async fn mock_protocol(
    protocol: LlmProtocol,
    responses: Vec<String>,
) -> (Target, JoinHandle<Vec<Value>>) {
    mock_endpoint(protocol, None, responses).await
}

pub(in crate::llm) async fn mock_endpoint(
    protocol: LlmProtocol,
    deepseek: Option<&'static str>,
    responses: Vec<String>,
) -> (Target, JoinHandle<Vec<Value>>) {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = server.local_addr().unwrap();
    let job = tokio::spawn(async move {
        let mut bodies = vec![];
        for response in responses {
            let (socket, _) = timeout(Duration::from_secs(5), server.accept())
                .await
                .unwrap()
                .unwrap();
            let mut reader = BufReader::new(socket);
            let mut headers = String::new();
            while !headers.ends_with("\r\n\r\n") {
                assert!(reader.read_line(&mut headers).await.unwrap() > 0);
            }
            let endpoint = match protocol {
                OpenaiCompletions if deepseek.is_some() => "chat/completions",
                OpenaiCompletions => "v1/chat/completions",
                OpenaiResponses => "v1/responses",
                AnthropicMessages if deepseek.is_some() => "anthropic/v1/messages",
                AnthropicMessages => "v1/messages",
                GoogleGenerativeAi => "v1beta/models/gemini-test:streamGenerateContent?alt=sse",
            };
            assert!(headers.starts_with(&format!("POST /{endpoint} HTTP/1.1")));
            let headers = headers.to_ascii_lowercase();
            assert_eq!(headers.matches(KEY).count(), 1);
            match protocol {
                AnthropicMessages => {
                    assert!(headers.contains(&format!("x-api-key: {KEY}")));
                    assert!(headers.contains("anthropic-version: 2023-06-01"));
                }
                GoogleGenerativeAi => assert!(headers.contains(&format!("x-goog-api-key: {KEY}"))),
                _ => assert!(headers.contains(&format!("authorization: bearer {KEY}"))),
            }
            let length = headers
                .lines()
                .find_map(|line| line.strip_prefix("content-length: "))
                .unwrap()
                .parse::<usize>()
                .unwrap();
            let mut body = vec![0; length];
            reader.read_exact(&mut body).await.unwrap();
            let payload = serde_json::from_slice::<Value>(&body).unwrap();
            if protocol != GoogleGenerativeAi {
                assert_eq!(payload["model"], deepseek.unwrap_or("org/model"));
                assert_eq!(payload["stream"], true);
            }
            assert!(!payload.to_string().contains(KEY));
            bodies.push(payload);
            let mut socket = reader.into_inner();
            // A deliberately unfinished response stays open for the cancel test.
            let slow = response.ends_with(": waiting\n\n");
            for bytes in response.as_bytes().chunks(11) {
                if socket.write_all(bytes).await.is_err() {
                    break;
                }
                tokio::task::yield_now().await;
            }
            if slow {
                let mut sink = vec![];
                // Cancelling may close with a FIN or reset the socket while
                // keepalive bytes are still in flight.
                let closed = timeout(Duration::from_secs(3), socket.read_to_end(&mut sink))
                    .await
                    .unwrap();
                if let Err(error) = closed {
                    assert_eq!(error.kind(), std::io::ErrorKind::ConnectionReset);
                }
            }
        }
        bodies
    });
    let mut t = target(format!("http://{address}"));
    if let Some(model_id) = deepseek {
        t.deepseek = true;
        t.model = ollie_core::deepseek_model(model_id).unwrap();
        if protocol == AnthropicMessages {
            t.url.push_str("/anthropic/v1");
        }
    } else {
        t.url.push_str("/v1");
    }
    t.protocol = protocol;
    if protocol == GoogleGenerativeAi {
        t.url.push_str("beta");
        t.model.id = "gemini-test".into();
    }
    (t, job)
}

fn input(root: &Path) -> AgentTurnRequest {
    AgentTurnRequest::new("thread", "turn", "ollie", root, "current prompt")
}

async fn execute(target: &Target, root: &Path) -> AgentTurnOutcome {
    let (tx, _rx) = mpsc::channel(128);
    timeout(
        Duration::from_secs(5),
        run(target, &input(root), tx, CancellationToken::new()),
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn probe_has_no_context_or_tools_and_never_follows_redirects() {
    let (t, server) = mock(vec![sse(&format!("{}{DONE}", text("OK")))]).await;
    probe(&t).await.unwrap();
    let body = &server.await.unwrap()[0];
    assert_eq!(
        body["messages"],
        json!([{"role":"user","content":"Reply only with OK."}])
    );
    assert!(body.get("tools").is_none());
    let (t, server) = mock(vec![format!(
        "HTTP/1.1 307 Redirect\r\nLocation: http://127.0.0.1:1/{KEY}\r\nConnection: close\r\n\r\n"
    )])
    .await;
    let error = probe(&t).await.unwrap_err();
    assert!(error.contains("redirect"));
    assert!(!error.contains(KEY));
    server.await.unwrap();
}

async fn next_non_trajectory(
    rx: &mut mpsc::Receiver<AgentRuntimeEvent>,
) -> Option<AgentRuntimeEvent> {
    while let Some(ev) = rx.recv().await {
        if !matches!(ev, AgentRuntimeEvent::TrajectoryStep { .. }) {
            return Some(ev);
        }
    }
    None
}

#[tokio::test]
async fn text_delta_is_immediate_and_duplicate_end_or_usage_is_ignored() {
    let data = format!(
        ": keepalive\n\n{}{USAGE}{USAGE}{DONE}{DONE}",
        text("启动命令 ✓")
    );
    let (t, server) = mock(vec![sse(&data)]).await;
    let (tx, mut rx) = mpsc::channel(8);
    let out = run(&t, &input(Path::new(".")), tx, CancellationToken::new()).await;
    assert_eq!(out.status, TurnOutcomeStatus::Completed);
    assert_eq!(out.answer_text, "启动命令 ✓");
    assert!(
        matches!(next_non_trajectory(&mut rx).await,Some(AgentRuntimeEvent::TextDelta{delta}) if delta==out.answer_text)
    );
    assert!(next_non_trajectory(&mut rx).await.is_none());
    let usage = out.usage.unwrap();
    assert_eq!(
        (
            usage.input_tokens,
            usage.output_tokens,
            usage.cache_read_tokens
        ),
        (12, 3, 4)
    );
    server.await.unwrap();
}

#[tokio::test]
async fn streaming_failure_and_stop_keep_partial_text() {
    for stop in [false, true] {
        let mut chunk = choice(json!({"content":"part"}), None);
        if stop {
            chunk.push_str(": waiting\n\n");
        }
        let (t, server) = mock(vec![sse(&chunk)]).await;
        let cancel = CancellationToken::new();
        let (tx, mut rx) = mpsc::channel(8);
        let control = cancel.clone();
        let job = tokio::spawn(async move { run(&t, &input(Path::new(".")), tx, cancel).await });
        assert!(matches!(
            next_non_trajectory(&mut rx).await,
            Some(AgentRuntimeEvent::TextDelta { .. })
        ));
        if stop {
            control.cancel();
        }
        let out = timeout(Duration::from_secs(2), job).await.unwrap().unwrap();
        assert_eq!(
            out.status,
            if stop {
                TurnOutcomeStatus::Cancelled
            } else {
                TurnOutcomeStatus::Failed
            }
        );
        assert_eq!(out.answer_text, "part");
        assert!(out.usage.is_none());
        server.await.unwrap();
    }
}

#[tokio::test]
async fn errors_are_classified_without_echoing_upstream_bodies() {
    for (code, needle) in [
        (401, "Authentication"),
        (404, "not found"),
        (408, "timed out"),
        (429, "429"),
        (500, "unavailable"),
    ] {
        let attempts = if matches!(code, 408 | 500) { 2 } else { 1 };
        let response = format!("HTTP/1.1 {code} Error\r\nConnection: close\r\n\r\n{KEY}");
        let (t, server) = mock(vec![response; attempts]).await;
        let out = execute(&t, Path::new(".")).await;
        assert_eq!(
            out.status,
            if code == 429 {
                TurnOutcomeStatus::RateLimited
            } else {
                TurnOutcomeStatus::Failed
            }
        );
        assert_eq!(
            out.footprint.builtin_meter.as_ref().unwrap().requests as usize,
            attempts
        );
        assert!(out.error_message.as_ref().unwrap().contains(needle));
        assert!(!serde_json::to_string(&out).unwrap().contains(KEY));
        server.await.unwrap();
    }
    let (t, server) = mock(vec![sse(&format!(
        "data: {{\"error\":{{\"message\":\"{KEY}\"}}}}\n\n{DONE}"
    ))])
    .await;
    let out = execute(&t, Path::new(".")).await;
    assert_eq!(out.status, TurnOutcomeStatus::Failed);
    assert!(!serde_json::to_string(&out).unwrap().contains(KEY));
    server.await.unwrap();
}

#[tokio::test]
async fn fragmented_parallel_calls_run_in_index_order_then_feed_the_followup() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(
        root.path().join("app.ts"),
        "one\nprivate fixture value\nthree\n",
    )
    .unwrap();
    let a = choice(
        json!({"tool_calls":[
            {"index":1,"id":"read","function":{"name":"ollie_tool_read_","arguments":"{\"path\":\"app."}},
            {"index":0,"id":"list","function":{"name":"ollie_tool_list_files","arguments":"{}"}}
        ]}),
        None,
    );
    let b = choice(
        json!({"tool_calls":[{"index":1,"function":{"name":"file","arguments":"ts\",\"startLine\":2,\"endLine\":2}"}}]}),
        Some("tool_calls"),
    );
    let (t, server) = mock(vec![
        sse(&format!("{a}{b}{USAGE}{DONE}")),
        sse(&format!("{}{USAGE}{DONE}", text("app.ts:2"))),
    ])
    .await;
    let out = execute(&t, root.path()).await;
    assert_eq!(out.status, TurnOutcomeStatus::Completed);
    assert_eq!(out.footprint.files_read, vec!["app.ts"]);
    assert_eq!(out.answer_text, "app.ts:2");
    assert_eq!(out.tool_calls.len(), 2);
    assert!(out
        .tool_calls
        .iter()
        .all(|c| c.status == ToolCallStatus::Completed));
    assert!(!serde_json::to_string(&out)
        .unwrap()
        .contains("private fixture value"));
    assert_eq!(out.usage.unwrap().input_tokens, 24);
    let bodies = server.await.unwrap();
    let declared = bodies[0]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["function"]["name"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        declared,
        [
            "ollie_tool_list_files",
            "ollie_tool_read_file",
            "ollie_tool_search_text",
            "ollie_tool_git_status",
            "ollie_tool_git_diff",
            "ollie_tool_update_plan"
        ]
    );
    let msgs = bodies[1]["messages"].as_array().unwrap();
    assert_eq!(msgs[2]["tool_calls"][0]["id"], "list");
    assert_eq!(msgs[3]["tool_call_id"], "list");
    assert_eq!(msgs[4]["tool_call_id"], "read");
    assert_eq!(msgs[4]["content"], "2: private fixture value\n");
}

#[tokio::test]
async fn search_then_read_late_lines_exposes_content_only_in_current_tool_results() {
    let root = tempfile::tempdir().unwrap();
    let prefix = "filler\n".repeat(50_000);
    std::fs::write(
        root.path().join("app.ts"),
        format!("{prefix}function lateFixture() {{\n  privateLine();\n}}\n"),
    )
    .unwrap();
    std::fs::write(root.path().join(".env.local"), "lateFixture=secret").unwrap();
    let call = |name: &str, args: Value| {
        let reply = choice(
            json!({"tool_calls":[{"index":0, "id":name,
            "function":{"name":name, "arguments":args.to_string()}}]}),
            Some("tool_calls"),
        );
        sse(&format!("{reply}{DONE}"))
    };
    let (t, server) = mock(vec![
        call("ollie_tool_search_text", json!({"query":"lateFixture"})),
        call(
            "ollie_tool_read_file",
            json!({"path":"app.ts","startLine":50001,"endLine":50002}),
        ),
        sse(&format!("{}{DONE}", text("app.ts:50001"))),
    ])
    .await;
    let out = execute(&t, root.path()).await;
    assert_eq!(out.status, TurnOutcomeStatus::Completed);
    assert_eq!(out.footprint.files_read, ["app.ts"]);
    assert_eq!(out.tool_calls[0].kind, ollie_core::ToolCallKind::Search);
    assert!(out.tool_calls[0].output_preview.contains("1 matching line"));
    assert_eq!(out.tool_calls[1].output_preview, "Lines 50001–50002");
    for private in ["lateFixture", "privateLine", ".env.local"] {
        assert!(!serde_json::to_string(&out).unwrap().contains(private));
    }
    let bodies = server.await.unwrap();
    assert_eq!(
        bodies[1]["messages"][3]["content"],
        "app.ts:50001: function lateFixture() {\n"
    );
    assert_eq!(
        bodies[2]["messages"][5]["content"],
        "50001: function lateFixture() {\n50002:   privateLine();\n"
    );
}

#[tokio::test]
async fn legacy_file_grants_never_advertise_or_execute_expanded_tools() {
    let root = tempfile::tempdir().unwrap();
    for name in ["ollie_tool_search_text", "ollie_tool_git_status", "ollie_tool_git_diff"] {
        let unsolicited = tool("forbidden").replace("ollie_tool_list_files", name);
        let (mut t, server) = mock(vec![sse(&unsolicited)]).await;
        t.extended_read = false;
        let out = execute(&t, root.path()).await;
        assert_eq!(out.status, TurnOutcomeStatus::Failed);
        assert_eq!(out.error_message.as_deref(), Some(NO_TOOLS));
        assert!(out.tool_calls.is_empty());
        let body = &server.await.unwrap()[0];
        assert_eq!(body["tools"].as_array().unwrap().len(), 2);
        assert_eq!(body["tools"][0]["function"]["name"], "ollie_tool_list_files");
        assert_eq!(body["tools"][1]["function"]["name"], "ollie_tool_read_file");
    }
}

#[tokio::test]
async fn project_reads_require_both_permission_and_model_capability() {
    for enabled in [false, true] {
        let (mut t, server) = mock(vec![sse(&tool("forbidden"))]).await;
        t.model.tools = enabled;
        t.allow_read = !enabled;
        let out = execute(&t, Path::new(".")).await;
        assert_eq!(out.status, TurnOutcomeStatus::Failed);
        assert_eq!(out.error_message.as_deref(), Some(NO_TOOLS));
        assert!(out.tool_calls.is_empty());
        assert!(server.await.unwrap()[0].get("tools").is_none());
    }
}

#[tokio::test]
async fn repeated_tools_cannot_loop_forever() {
    let root = tempfile::tempdir().unwrap();
    let (t, server) = mock((0..MAX_STEPS).map(|i| sse(&tool(&i.to_string()))).collect()).await;
    let out = execute(&t, root.path()).await;
    assert_eq!(out.status, TurnOutcomeStatus::Failed);
    assert_eq!(out.error_message.as_deref(), Some(STEP_LIMIT));
    assert_eq!(out.tool_calls.len(), MAX_STEPS - 1);
    assert_eq!(server.await.unwrap().len(), MAX_STEPS);
}

#[test]
fn action_schemas_are_scoped_to_project_consent_on_both_supported_providers() {
    for (protocol, chatgpt) in [(OpenaiCompletions, false), (OpenaiResponses, true)] {
        let mut t = target(String::new());
        t.protocol = protocol;
        t.chatgpt = chatgpt;
        t.deepseek = !chatgpt;
        for allowed in [true, false] {
            t.allow_actions = allowed;
            let body = Conversation::new(&input(Path::new(".")), true)
                .body(&t, true)
                .unwrap();
            let tools = if chatgpt {
                assert_eq!(body["tools"][0]["name"], "ollie_project");
                &body["tools"][0]["tools"]
            } else {
                &body["tools"]
            };
            let names: Vec<_> = tools
                .as_array()
                .unwrap()
                .iter()
                .map(|tool| {
                    let function = if chatgpt { tool } else { &tool["function"] };
                    function["name"].as_str().unwrap()
                })
                .collect();
            assert_eq!(names.len(), if allowed { 10 } else { 6 });
            assert!(names.contains(&"ollie_tool_update_plan"));
            for name in ["ollie_tool_create_file", "ollie_tool_edit_file", "ollie_tool_delete_file", "ollie_tool_run_command"] {
                assert_eq!(names.contains(&name), allowed);
            }
        }
    }
}

#[tokio::test]
async fn action_and_step_budgets_reserve_a_tool_free_checkpoint() {
    for batch in [1, MAX_TOOLS] {
        let root = tempfile::tempdir().unwrap();
        let steps = (MAX_STEPS - 1).min(TURN_TOOL_BUDGET / batch);
        let mut replies = Vec::new();
        for i in 0..steps {
            let calls: Vec<_> = (0..batch)
                .map(|j| {
                    json!({
                        "index": j, "id": format!("id{i}-{j}"), "type":"function",
                        "function":{"name":"ollie_tool_list_files","arguments":"{}"}
                    })
                })
                .collect();
            let event = choice(json!({"tool_calls":calls}), Some("tool_calls"));
            replies.push(sse(&format!("{event}{DONE}")));
        }
        replies.push(sse(&format!("{}{DONE}", text("Progress and next steps"))));
        let (t, server) = mock(replies).await;
        let out = execute(&t, root.path()).await;
        assert_eq!(
            out.status,
            TurnOutcomeStatus::Completed,
            "{:?}",
            out.error_message
        );
        assert_eq!(out.tool_calls.len(), steps * batch);
        let stats = out.footprint.builtin_context.unwrap().builtin.unwrap();
        assert!(stats.can_continue);
        assert_eq!(stats.compacted_steps as usize, steps);
        let last = server.await.unwrap().pop().unwrap();
        assert!(last.get("tools").is_none());
        let summary = last["messages"].as_array().unwrap().last().unwrap()["content"]
            .as_str()
            .unwrap();
        assert!(summary.contains("ollie_tool_list_files") && summary.ends_with("current prompt"));
    }
}

#[tokio::test]
async fn bulky_replay_is_folded_once_without_losing_recent_tool_pairs() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("big.txt"), "字".repeat(5000)).unwrap();
    let event = choice(
        json!({"tool_calls":[{
            "index":0, "id":"large", "type":"function",
            "function":{"name":"ollie_tool_read_file","arguments":json!({"path":"big.txt"}).to_string()}
        }]}),
        Some("tool_calls"),
    );
    let (mut t, server) = mock(vec![
        sse(&format!("{event}{DONE}")),
        sse(&tool("recent")),
        sse(&format!("{}{DONE}", text("done"))),
    ])
    .await;
    t.model.context = 4096;
    let out = execute(&t, root.path()).await;
    assert_eq!(
        out.status,
        TurnOutcomeStatus::Completed,
        "{:?}",
        out.error_message
    );
    let stats = out.footprint.builtin_context.unwrap().builtin.unwrap();
    assert_eq!(stats.compacted_steps, 1);
    assert!(!stats.can_continue);
    let bodies = server.await.unwrap();
    for body in &bodies[1..] {
        let content = body["messages"][1]["content"].as_str().unwrap();
        assert!(content.contains("read_file big.txt") && content.ends_with("current prompt"));
        assert!(!body["messages"].to_string().contains("large"));
    }
    assert_eq!(bodies[2]["messages"][2]["tool_calls"][0]["id"], "recent");
    assert_eq!(bodies[2]["messages"][3]["tool_call_id"], "recent");
}

#[test]
fn context_preserves_prompt_and_instructions_and_compacts_old_exchanges() {
    let mut t = target(String::new());
    t.model.context = 1024;
    let mut request = input(Path::new("."));
    let block = |kind: &str, s: &str| ContextBlock {
        id: "".into(),
        kind: kind.into(),
        content: s.into(),
    };
    request.context_blocks = vec![
        block("system", "project"),
        block("user", &"a".repeat(5000)),
        block("assistant", "discard"),
        block("user", "recent"),
        block("assistant", "visible"),
        block("private", "hidden"),
    ];
    let body = Conversation::new(&request, false).body(&t, false).unwrap();
    let msgs = body["messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 7);
    assert_eq!(msgs[1]["content"], "project");
    assert!(msgs[2]["content"].as_str().unwrap().contains("excerpt"));
    assert_eq!(msgs[3]["content"], "discard");
    assert_eq!(msgs[4]["content"], "recent");
    assert_eq!(msgs[5]["content"], "visible");
    assert_eq!(msgs[6]["content"], "current prompt");
    request.prompt = "大".repeat(1500);
    assert_eq!(
        Conversation::new(&request, false)
            .body(&t, false)
            .unwrap_err(),
        CONTEXT_FULL
    );
}

#[tokio::test]
async fn cancellation_stops_a_tool_turn_even_with_a_stalled_event_consumer() {
    let root = tempfile::tempdir().unwrap();
    let (t, server) = mock(vec![sse(&tool("one"))]).await;
    let (tx, mut rx) = mpsc::channel(1);
    let cancel = CancellationToken::new();
    let tx_cancel = cancel.clone();
    let request = input(root.path());
    let job = tokio::spawn(async move { run(&t, &request, tx, cancel).await });
    timeout(Duration::from_secs(3), async {
        while let Some(ev) = rx.recv().await {
            if matches!(ev, AgentRuntimeEvent::ToolCallStarted { .. }) {
                break;
            }
        }
    })
    .await
    .unwrap();
    tx_cancel.cancel();
    let out = timeout(Duration::from_secs(2), job).await.unwrap().unwrap();
    assert_eq!(out.status, TurnOutcomeStatus::Cancelled);
    assert_eq!(out.tool_calls.len(), 1);
    assert_ne!(out.tool_calls[0].status, ToolCallStatus::Running);
    assert_eq!(server.await.unwrap().len(), 1);
}

#[tokio::test]
async fn excessive_or_incomplete_tool_requests_never_start_reading() {
    let root = tempfile::tempdir().unwrap();
    let many = (0..=MAX_TOOLS).map(|index| json!({"index":index,"id":index.to_string(),"function":{"name":"ollie_tool_list_files","arguments":"{}"}})).collect::<Vec<_>>();
    let excessive = choice(json!({"tool_calls":many}), Some("tool_calls"));
    let incomplete = tool("unfinished").replace(DONE, "");
    for data in [format!("{excessive}{DONE}"), incomplete] {
        let (t, server) = mock(vec![sse(&data)]).await;
        let out = execute(&t, root.path()).await;
        assert_eq!(out.status, TurnOutcomeStatus::Failed);
        assert!(out.tool_calls.is_empty());
        server.await.unwrap();
    }
}

mod deepseek;
mod protocols;
mod recovery;
