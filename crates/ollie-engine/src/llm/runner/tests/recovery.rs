use super::*;

#[tokio::test]
async fn empty_response_retries_only_the_current_request_and_preserves_usage() {
    let root = tempfile::tempdir().unwrap();
    let priced = USAGE.replace(
        "\"prompt_tokens\":12",
        "\"prompt_tokens\":12,\"total_cost_usd\":0.01",
    );
    let call = tool("list").replace(DONE, &format!("{priced}{DONE}"));
    let (target, server) = mock(vec![
        sse(&call),
        sse(""),
        sse(&format!("{}{priced}{priced}{DONE}", text("ok"))),
    ])
    .await;
    let result = execute(&target, root.path()).await;
    assert_eq!(result.status, TurnOutcomeStatus::Completed);
    assert_eq!(result.tool_calls.len(), 1);
    let usage = result.usage.unwrap();
    assert_eq!(
        (
            usage.input_tokens,
            usage.output_tokens,
            usage.cache_read_tokens
        ),
        (24, 6, 8)
    );
    assert_eq!(usage.total_cost_usd, Some(0.02));
    let stats = result.footprint.builtin_meter.unwrap();
    assert_eq!(
        (
            stats.requests,
            stats.retries,
            stats.metered_requests,
            stats.priced_requests
        ),
        (3, 1, 2, 2)
    );
    let bodies = server.await.unwrap();
    assert_eq!(bodies[1], bodies[2]);
}

#[tokio::test]
async fn no_replay_on_partial_events_or_retry_after_and_no_raw_hints() {
    for response in [
        sse(&choice(json!({"content":"partial"}), None)),
        sse(USAGE),
        format!("HTTP/1.1 503 Error\r\nRetry-After: {KEY}\r\nConnection: close\r\n\r\n"),
        "HTTP/1.1 429 Error\r\nRetry-After: 300\r\nConnection: close\r\n\r\n".to_string(),
    ] {
        let limited = response.contains("429 Error");
        let (target, server) = mock(vec![response]).await;
        let result = execute(&target, Path::new(".")).await;
        let stats = result.footprint.builtin_meter.as_ref().unwrap();
        assert_eq!((stats.requests, stats.retries), (1, 0));
        assert_eq!(stats.rate_limited, limited);
        assert_eq!(stats.retry_after.is_some(), limited);
        assert_eq!(stats.retry_after, result.rate_limit_reset_at);
        assert!(!serde_json::to_string(&result).unwrap().contains(KEY));
        server.await.unwrap();
    }
}

#[tokio::test]
async fn chatgpt_only_accepts_explicit_bounded_percentages() {
    let data = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"hello\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n";
    let headers = "x-codex-primary-used-percent: 15.5\r\nx-codex-secondary-used-percent: 120\r\nx-ratelimit-remaining-tokens: 85\r\n";
    let event = "data: {\"type\":\"codex.rate_limits\",\"rate_limits\":{\"secondary\":{\"used_percent\":78}}}\n\n";
    for (chatgpt, stream) in [(true, false), (true, true), (false, false)] {
        let data = if stream {
            format!("{event}{data}")
        } else {
            data.to_string()
        };
        let response = sse(&data).replace("Content-Type:", &format!("{headers}Content-Type:"));
        let (mut t, server) = mock_protocol(OpenaiResponses, vec![response]).await;
        t.chatgpt = chatgpt;
        let result = execute(&t, Path::new(".")).await;
        assert_eq!(result.status, TurnOutcomeStatus::Completed);
        let plan = result.footprint.builtin_meter.unwrap().plan;
        if !chatgpt {
            assert!(plan.is_none());
        } else if stream {
            assert_eq!(plan.unwrap().secondary.unwrap().remaining_percent, 22.);
        } else {
            let plan = plan.unwrap();
            assert_eq!(plan.primary.unwrap().remaining_percent, 84.5);
            assert!(plan.secondary.is_none());
        }
        server.await.unwrap();
    }
}

#[tokio::test]
async fn subtask_usage_adds_once_and_missing_prices_stay_unknown() {
    let priced = USAGE.replace(
        "\"prompt_tokens\":12",
        "\"prompt_tokens\":12,\"cost_usd\":1.2",
    );
    let (t, server) = mock(vec![
        sse(&format!("{}{priced}{DONE}", text("ok"))),
        sse(&format!("{}{USAGE}{DONE}", text("more"))),
    ])
    .await;
    let mut result = execute(&t, Path::new(".")).await;
    assert_eq!(result.usage.as_ref().unwrap().total_cost_usd, Some(1.2));
    let child = execute(&t, Path::new(".")).await;
    wire::merge_child(&mut result, &child);
    let stats = result.footprint.builtin_meter.unwrap();
    assert_eq!(
        (
            stats.requests,
            stats.metered_requests,
            stats.priced_requests
        ),
        (2, 2, 1)
    );
    let usage = result.usage.unwrap();
    assert_eq!(usage.total_cost_usd, None);
    assert_eq!(usage.input_tokens, 24);
    server.await.unwrap();
}

#[tokio::test]
async fn child_backoff_propagates_to_parent_and_longest_reset_wins() {
    let mut parent = empty_outcome();
    let mut previous = None;
    for seconds in [600, 10] {
        let (t, server) = mock(vec![format!(
            "HTTP/1.1 429 Error\r\nRetry-After: {seconds}\r\nConnection: close\r\n\r\n"
        )])
        .await;
        let child = execute(&t, Path::new(".")).await;
        wire::merge_child(&mut parent, &child);
        let stats = parent.footprint.builtin_meter.as_ref().unwrap();
        assert!(stats.rate_limited);
        assert!(stats.retry_after.is_some());
        assert_eq!(stats.retry_after, parent.rate_limit_reset_at);
        if let Some(first) = &previous {
            assert_eq!(&stats.retry_after, first);
        }
        previous = Some(stats.retry_after.clone());
        server.await.unwrap();
    }
}
