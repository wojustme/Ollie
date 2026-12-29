use super::*;

fn server() -> ResolvedMcpServer {
    ResolvedMcpServer {
        id: "docs".into(),
        command: "/bin/sh".into(),
        url: None,
        args: vec!["fixture.sh".into(), "--api-key=demo-option".into()],
        env: [("API_TOKEN".to_owned(), "demo-secret".to_owned())].into(),
    }
}

#[test]
fn redacts_secret_fields_in_structured_content_and_its_json_text_mirror() {
    let mut config = server();
    config
        .args
        .push("Authorization: Bearer bearer-example".into());
    config.env.insert("ACCESS_TOKEN".into(), "demo".into());
    let data = json!({"credentials":{"secret":"inner-hidden"},"apiKey":"placeholder","status":"ready",
        "log":"demo-secret bearer-example"});
    let (result, ok) = render(
        json!({
            "content":[{"type":"text","text":data.to_string()}],
            "structuredContent":data,
        }),
        &config,
    )
    .unwrap();
    assert!(ok && result.contains("ready"));
    for secret in ["bearer-example", "inner-hidden", "placeholder", "-secret"] {
        assert!(!result.contains(secret), "{result}");
    }
}

#[test]
fn structured_text_and_unicode_results_are_bounded_and_errors_are_private() {
    let result = json!({
        "content":[{"type":"image","data":"binary-omitted"},
            {"type":"text","text":"Result demo-option demo-secret"}],
        "structuredContent":{"token":"other-secret","value":42, "visible":"demo-secret"}
    });
    let (visible, ok) = render(result, &server()).unwrap();
    assert!(ok && visible.contains("Result") && visible.contains("42"));
    for value in [
        "binary-omitted",
        "demo-secret",
        "other-secret",
        "demo-option",
    ] {
        assert!(!visible.contains(value));
    }
    let error = json!({"isError":true, "content":[{"type":"text","text":"server stack trace"}]});
    assert_eq!(render(error, &server()).unwrap(), (FAILED.into(), false));
    let huge = json!({"content":[{"type":"text","text":"字".repeat(MAX_RESULT)}]});
    let (text, _) = render(huge, &server()).unwrap();
    assert!(text.len() <= MAX_RESULT && text.ends_with(TRUNCATED));
}

#[tokio::test]
async fn invalid_or_reserved_requests_cannot_launch_a_child() {
    let dir = tempfile::tempdir().unwrap();
    let mut server = server();
    server.command = "not-a-real-server".into();
    for (id, tool, arguments) in [
        ("ollie_browser", None, json!({})),
        ("OLLIE_COMPUTER", None, json!({})),
        ("external", Some("tools/call"), json!({})),
        ("external", Some("lookup"), json!(["x"])),
        ("external", None, json!({"name":"invoke"})),
        (
            "external",
            Some("lookup"),
            json!({"x":"a".repeat(MAX_RESULT)}),
        ),
    ] {
        server.id = id.into();
        assert_eq!(
            run(
                &server,
                dir.path(),
                tool,
                &arguments,
                &CancellationToken::new()
            )
            .await
            .unwrap_err(),
            INVALID
        );
    }
}

#[tokio::test]
async fn streamable_http_mcp_supports_sse_session_headers_and_redaction() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv_task = tokio::spawn(async move {
        for step in 0..4 {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            assert!(
                req.to_ascii_lowercase()
                    .contains("authorization: bearer secret-http-token"),
                "missing auth header: {req}"
            );
            let body_start = req.find("\r\n\r\n").unwrap() + 4;
            let payload: Value = serde_json::from_str(req[body_start..].trim()).unwrap();
            let method = payload["method"].as_str().unwrap_or("");
            let response = match method {
                "initialize" => {
                    assert_eq!(step, 0);
                    let json = json!({
                        "jsonrpc": "2.0",
                        "id": payload["id"],
                        "result": {
                            "protocolVersion": "2025-06-18",
                            "capabilities": { "tools": {} }
                        }
                    })
                    .to_string();
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: sess-42\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        json.len(),
                        json
                    )
                }
                "notifications/initialized" => {
                    assert!(req.to_ascii_lowercase().contains("mcp-session-id: sess-42"));
                    "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_string()
                }
                "tools/list" => {
                    assert!(req.to_ascii_lowercase().contains("mcp-session-id: sess-42"));
                    let sse = format!(
                        "event: message\ndata: {}\n\n",
                        json!({
                            "jsonrpc": "2.0",
                            "id": payload["id"],
                            "result": {
                                "tools": [{
                                    "name": "remote.echo",
                                    "description": "Echo over HTTP",
                                    "inputSchema": {
                                        "type": "object",
                                        "properties": { "q": { "type": "string" } },
                                        "required": ["q"]
                                    }
                                }]
                            }
                        })
                    );
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        sse.len(),
                        sse
                    )
                }
                "tools/call" => {
                    let json = json!({
                        "jsonrpc": "2.0",
                        "id": payload["id"],
                        "result": {
                            "content": [{
                                "type": "text",
                                "text": "HTTP answer ok secret-http-token"
                            }]
                        }
                    })
                    .to_string();
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        json.len(),
                        json
                    )
                }
                other => panic!("unexpected method: {other}"),
            };
            sock.write_all(response.as_bytes()).await.unwrap();
        }
    });

    let dir = tempfile::tempdir().unwrap();
    let remote_srv = ResolvedMcpServer {
        id: "remote_docs".into(),
        command: String::new(),
        url: Some(format!("http://{addr}/mcp")),
        args: Vec::new(),
        env: [(
            "Authorization".to_string(),
            "Bearer secret-http-token".to_string(),
        )]
        .into(),
    };
    let (out, ok) = run(
        &remote_srv,
        dir.path(),
        Some("remote.echo"),
        &json!({ "q": "hi" }),
        &CancellationToken::new(),
    )
    .await
    .unwrap();
    srv_task.await.unwrap();
    assert!(ok);
    assert!(out.contains("HTTP answer ok"), "{out}");
    assert!(!out.contains("secret-http-token"), "token leaked: {out}");

    // Non-loopback plaintext HTTP must be rejected.
    let bad_srv = ResolvedMcpServer {
        url: Some("http://example.com/mcp".into()),
        ..remote_srv
    };
    assert_eq!(
        run(&bad_srv, dir.path(), None, &json!({}), &CancellationToken::new())
            .await
            .unwrap_err(),
        INVALID
    );
}

#[cfg(unix)]
mod unix {
    use super::*;
    use std::fs;

    // Local single-purpose JSON-RPC fixture. The test executes no installed
    // agent, configured MCP service, credential store or network request.
    const SCRIPT: &str = r#"
set -eu
receive() {
  IFS= read -r line
  printf '%s\n' "$line" >> received
}
receive
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{}}}}'
receive
receive
printf '%s\n' '{"jsonrpc":"2.0","method":"notifications/message","params":{"data":"private-log"}}'
printf '%s\n' '{"jsonrpc":"2.0","method":"ping","id":"ping-me"}'
receive
printf '%s\n' '{"jsonrpc":"2.0","method":"sampling/createMessage","id":77}'
receive
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"info","description":"demo-option demo-secret","inputSchema":{"type":"object"}}],"nextCursor":"p2"}}'
receive
printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"tools":[{"name":"docs.lookup","inputSchema":{"type":"object","properties":{"q":{"type":"string"}},"required":["q"],"additionalProperties":false}}]}}'
receive
printf '%s\n' "private stderr" >&2
printf '{"jsonrpc":"2.0","id":4,"result":{"content":[{"type":"text","text":"found %s"}],"structuredContent":{"hits":2}}}\n' "$API_TOKEN"
"#;

    fn fixture(script: &str) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("fixture.sh"), script).unwrap();
        dir
    }

    fn requests(root: &Path) -> Vec<Value> {
        fs::read_to_string(root.join("received"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    #[tokio::test]
    async fn handshake_pagination_and_call_forward_only_the_requested_arguments() {
        for list_only in [true, false] {
            let dir = fixture(SCRIPT);
            let tool = (!list_only).then_some("docs.lookup");
            let args = if list_only {
                json!({})
            } else {
                json!({"q":"hello\nworld"})
            };
            let (text, ok) = run(
                &server(),
                dir.path(),
                tool,
                &args,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
            assert!(ok);
            for fragment in [
                "private-log",
                "demo-secret",
                "demo-option",
                "private stderr",
            ] {
                assert!(!text.contains(fragment), "{text}");
            }
            let log = requests(dir.path());
            assert_eq!(log[0]["method"], "initialize");
            assert_eq!(log[0]["params"]["capabilities"], json!({}));
            assert_eq!(log[1]["method"], "notifications/initialized");
            assert!(log[1].get("id").is_none());
            assert_eq!(log[2]["method"], "tools/list");
            assert_eq!(log[3]["id"], "ping-me");
            assert_eq!(log[3]["result"], json!({}));
            assert_eq!(log[4]["error"]["code"], -32601);
            assert_eq!(log[5]["params"], json!({"cursor":"p2"}));
            if list_only {
                assert_eq!(log.len(), 6);
                assert!(text.contains("docs.lookup") && text.contains("inputSchema"));
            } else {
                assert_eq!(log.len(), 7);
                assert_eq!(log[6]["method"], "tools/call");
                assert_eq!(log[6]["params"], json!({"name":tool,"arguments":args}));
                assert!(text.contains("found") && text.contains("\"hits\":2"));
            }
        }
    }

    #[tokio::test]
    async fn unknown_tools_and_bad_arguments_never_reach_call() {
        for (tool, args) in [
            ("unknown", json!({})),
            ("docs.lookup", json!({})),
            ("docs.lookup", json!({"q":"ok","extra":true})),
        ] {
            let dir = fixture(SCRIPT);
            assert!(run(
                &server(),
                dir.path(),
                Some(tool),
                &args,
                &CancellationToken::new()
            )
            .await
            .is_err());
            assert!(!requests(dir.path())
                .iter()
                .any(|r| r["method"] == "tools/call"));
        }
    }

    #[tokio::test]
    async fn malformed_mismatched_oversized_and_remote_errors_fail_closed() {
        for reply in [
            r#"printf '%s\n' 'demo-secret'"#,
            r#"printf '%s\n' '{"jsonrpc":"2.0","id":8,"result":{}}'"#,
            r#"printf '%s\n' '{"jsonrpc":"2.0","id":1,"error":{"message":"demo-secret","code":1}}'"#,
            r#"printf '%1100000s' ''"#,
        ] {
            let dir = fixture(&format!("read -r request\n{reply}"));
            let error = run(
                &server(),
                dir.path(),
                None,
                &json!({}),
                &CancellationToken::new(),
            )
            .await
            .unwrap_err();
            assert!(!error.contains("demo-secret"));
        }
    }

    #[tokio::test]
    async fn timeout_and_stop_clean_up_the_whole_server_group() {
        for stop in [true, false] {
            let dir = fixture("(: > started; /bin/sleep 0.6; : > leaked) & wait");
            let cwd = dir.path().to_owned();
            let cancel = CancellationToken::new();
            let token = cancel.clone();
            let task = tokio::spawn(async move {
                let timeout = if stop {
                    TIMEOUT
                } else {
                    Duration::from_millis(150)
                };
                execute(&server(), &cwd, None, &json!({}), &token, timeout).await
            });
            if stop {
                tokio::time::timeout(Duration::from_secs(3), async {
                    while !dir.path().join("started").exists() {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                })
                .await
                .unwrap();
                cancel.cancel();
            }
            assert_eq!(
                task.await.unwrap().unwrap_err(),
                if stop { CANCELLED } else { TIMEOUT_ERROR }
            );
            tokio::time::sleep(Duration::from_millis(660)).await;
            assert!(!dir.path().join("leaked").exists());
        }
    }
}
