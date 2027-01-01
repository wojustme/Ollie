use super::*;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};

#[test]
fn target_contains_the_exact_search_or_fetch_url_and_no_controlled_headers() {
    let web = Web::default();
    let target = |name: &str, args: &Value| web.target(name, args);
    let url = target("ollie_tool_web_search", &json!({"query":"明天 & +#?","limit":10})).unwrap();
    assert!(url.starts_with(SEARCH));
    assert_eq!(
        Url::parse(&url).unwrap().query_pairs().collect::<Vec<_>>(),
        vec![("q".into(), "明天 & +#?".into())]
    );
    for args in [
        json!({}),
        json!({"query":""}),
        json!({"query":"x\n"}),
        json!({"query":"x","limit":11}),
        json!({"query":"x","limit":null}),
        json!({"query":"x","url":"https://other.com/"}),
    ] {
        assert!(target("ollie_tool_web_search", &args).is_err());
    }
    assert_eq!(
        target(
            "ollie_tool_web_fetch",
            &json!({"url":"https://example.com:443/a#private"})
        )
        .unwrap(),
        "https://example.com/a"
    );
    assert!(target(
        "ollie_tool_web_fetch",
        &json!({"url":"https://example.com","headers":{}})
    )
    .is_err());
}

#[test]
fn urls_and_mixed_dns_answers_cannot_target_local_or_special_addresses() {
    for url in [
        "file:///tmp/doc",
        "http://localhost/",
        "http://app.local/",
        "http://foo/",
        "https://metadata.google.internal/",
        "http://app.localhost./",
        "https://foo.com:80/",
        "http://user:pass@foo.com",
        "https://@foo.com",
        "https://foo.com/?api_key=secret",
        "https://foo.com/?access%5Ftoken=secret",
        "http://127.1",
        "http://2130706433",
        "http://0x7f000001",
        "http://0/",
        "http://10.0.0.1",
        "http://[::ffff:127.0.0.1]",
        "http://[::1]",
        "http://[fc00::1]",
        "http://[2001:db8::1]",
        "http://[2002:7f00:0001::1]",
        "http://100.64.0.5",
        "http://169.254.169.254/",
        "http://172.20.0.1/",
        "http://192.168.1.1",
        "http://198.18.1.2/",
        "http://224.0.0.1",
        "http://255.255.255.255",
    ] {
        assert!(public_url(url).is_err(), "{url}");
    }
    let public: SocketAddr = "1.1.1.1:443".parse().unwrap();
    let local: SocketAddr = "127.0.0.1:443".parse().unwrap();
    assert!(Pinned::checked("domain", vec![public]).is_ok());
    assert!(Pinned::checked("domain", vec![public, local]).is_err());
    assert!(Pinned::checked("domain", Vec::new()).is_err());
}

#[test]
fn search_results_are_bounded_deduplicated_and_link_to_public_sources() {
    let html = r#"
      <div class="result result--ad"><a class="result__a" href="https://ad.com">ad</a></div>
      <div class="result"><a class="result__a" href="http://[::1]/">local</a></div>
      <div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F1&amp;rut=tracking">News &amp; facts</a>
        <a class="result__snippet">Source <b>snippet</b></a></div>
      <div class="result"><a class="result__a" href="https://example.com/1">duplicate</a></div>
      <div class="result"><a class="result__a" href="https://example.com/2">Second</a></div>
      <div class="result"><a class="result__a" href="https://example.com/3">Third</a></div>
    "#;
    let req = parse("ollie_tool_web_search", &json!({"query":"facts","limit":2})).unwrap();
    let output = page::extract(req, html, true).unwrap();
    assert!(output.contains("News & facts\nhttps://example.com/1\nSource snippet"));
    assert!(output.contains("Second\nhttps://example.com/2"));
    for part in ["ad.com", "local", "tracking", "duplicate", "Third"] {
        assert!(!output.contains(part));
    }
}

#[test]
fn page_extracts_sourced_text_and_bounds_work_and_output() {
    let request = || parse("ollie_tool_web_fetch", &json!({"url":"https://example.com/docs"})).unwrap();
    let html = r#"<title>Title</title><nav>Ignore</nav><main><p>文章</p><script>Ignore</script><p hidden>Ignore</p><p aria-hidden="true">Ignore</p></main>"#;
    let output = page::extract(request(), html, true).unwrap();
    assert!(output.contains("https://example.com/docs"));
    assert!(output.contains("Title") && output.contains("文章") && !output.contains("Ignore"));
    assert_eq!(
        page::extract(request(), &"<a>".repeat(17000), true).unwrap_err(),
        Failure::Other(LIMIT)
    );
    let long = page::extract(request(), &"字".repeat(MAX_RESULT), false).unwrap();
    assert!(long.len() <= MAX_RESULT && long.ends_with(TRUNCATED));
}

// Keep the test-only connection entirely on loopback without weakening the
// public address policy or adding a development bypass to the actual client.
async fn fixture(response: String) -> Result<(String, bool, Option<String>), String> {
    serve(response, None).await.map_err(|e| e.to_string())
}

async fn serve(
    response: String,
    limit: Option<usize>,
) -> Result<(String, bool, Option<String>), Failure> {
    serve_sequence(vec![response], "http://mock.test/page", limit).await
}

async fn serve_sequence(
    responses: Vec<String>,
    initial_url: &str,
    limit: Option<usize>,
) -> Result<(String, bool, Option<String>), Failure> {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        for response in responses {
            let mut stream = BufReader::new(listener.accept().await.unwrap().0);
            let mut headers = String::new();
            while !headers.ends_with("\r\n\r\n") {
                assert!(stream.read_line(&mut headers).await.unwrap() > 0);
            }
            let headers = headers.to_ascii_lowercase();
            assert!(headers.contains("accept-encoding: identity"));
            for disallowed in ["cookie:", "authorization:", "referer:"] {
                assert!(!headers.contains(disallowed));
            }
            let _ = stream.write_all(response.as_bytes()).await;
        }
    });
    let request = Request {
        url: Url::parse(initial_url).unwrap(),
        limit,
    };
    let outcome = fetch_with_lookup(request, move |url| async move {
        Ok(Pinned {
            host: url.host_str().unwrap_or_default().into(),
            addresses: vec![addr],
        })
    })
    .await;
    if outcome.is_ok() {
        server.await.unwrap();
    } else {
        server.abort();
    }
    outcome
}

#[tokio::test]
async fn only_the_pinned_server_is_contacted_and_redirects_need_new_approval() {
    let (body, ok, receipt) = fixture(
        "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 5\r\n\r\nhello".into(),
    )
    .await
    .unwrap();
    assert!(ok && receipt.is_none() && body.ends_with("hello"));
    let redirect = "HTTP/1.1 302 Found\r\nContent-Length: 0\r\nLocation: ";
    let (body, ok, receipt) = fixture(format!("{redirect}https://example.org/other\r\n\r\n"))
        .await
        .unwrap();
    assert!(!ok);
    assert_eq!(receipt.as_deref(), Some(REDIRECT_RECEIPT));
    assert!(body.contains("HTTP 302") && body.contains("https://example.org/other"));
    assert!(fixture(format!("{redirect}http://localhost:3000/\r\n\r\n"))
        .await
        .is_err());
}

#[tokio::test]
async fn safe_canonical_redirects_auto_follow_while_downgrades_loops_and_cross_site_stop() {
    let ok_reply =
        "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 7\r\n\r\nweather";
    // 1. Multi-hop canonical chain: apex -> www -> trailing slash (2 hops) succeeds transparently.
    let (body, ok, receipt) = serve_sequence(
        vec![
            "HTTP/1.1 301 Moved Permanently\r\nContent-Length: 0\r\nLocation: http://www.example.org/forecast\r\n\r\n".into(),
            "HTTP/1.1 301 Moved Permanently\r\nContent-Length: 0\r\nLocation: http://www.example.org/forecast/\r\n\r\n".into(),
            ok_reply.into(),
        ],
        "http://example.org/forecast",
        None,
    )
    .await
    .unwrap();
    assert!(ok && receipt.is_none());
    assert!(body.starts_with("Source: http://www.example.org/forecast/\n"));
    assert!(body.ends_with("weather"));

    // 2. Exceeding MAX_SAFE_REDIRECTS (4th redirect) stops cleanly with explicit redirect receipt.
    let (body, ok, receipt) = serve_sequence(
        vec![
            "HTTP/1.1 302 Found\r\nContent-Length: 0\r\nLocation: http://example.org/hop1\r\n\r\n".into(),
            "HTTP/1.1 302 Found\r\nContent-Length: 0\r\nLocation: http://example.org/hop2\r\n\r\n".into(),
            "HTTP/1.1 302 Found\r\nContent-Length: 0\r\nLocation: http://example.org/hop3\r\n\r\n".into(),
            "HTTP/1.1 302 Found\r\nContent-Length: 0\r\nLocation: http://example.org/hop4\r\n\r\n".into(),
        ],
        "http://example.org/start",
        None,
    )
    .await
    .unwrap();
    assert!(!ok);
    assert_eq!(receipt.as_deref(), Some(REDIRECT_RECEIPT));
    assert!(body.contains("http://example.org/hop4"));

    // 3. Self-redirect loop stops immediately without retrying.
    let (body, ok, receipt) = serve_sequence(
        vec!["HTTP/1.1 301 Moved Permanently\r\nContent-Length: 0\r\nLocation: http://example.org/loop\r\n\r\n".into()],
        "http://example.org/loop",
        None,
    )
    .await
    .unwrap();
    assert!(!ok && receipt.as_deref() == Some(REDIRECT_RECEIPT));
    assert!(body.contains("http://example.org/loop"));

    // 4. Search requests never auto-follow redirects even on the same host.
    let (body, ok, receipt) = serve_sequence(
        vec!["HTTP/1.1 302 Found\r\nContent-Length: 0\r\nLocation: http://example.org/page/\r\n\r\n".into()],
        "http://example.org/page",
        Some(5),
    )
    .await
    .unwrap();
    assert!(!ok && receipt.as_deref() == Some(REDIRECT_RECEIPT));
    assert!(body.contains("http://example.org/page/"));

    // 5. Scheme downgrade (https -> http) and cross-subdomain / cross-site are rejected by predicate.
    assert!(is_safe_canonical_redirect(
        &Url::parse("http://weather.gov.sg/a").unwrap(),
        &Url::parse("https://www.weather.gov.sg/a/").unwrap()
    ));
    assert!(is_safe_canonical_redirect(
        &Url::parse("https://www.weather.gov.sg/a").unwrap(),
        &Url::parse("https://weather.gov.sg/a/").unwrap()
    ));
    assert!(!is_safe_canonical_redirect(
        &Url::parse("https://weather.gov.sg/a").unwrap(),
        &Url::parse("http://weather.gov.sg/a").unwrap()
    ));
    assert!(!is_safe_canonical_redirect(
        &Url::parse("https://api.weather.gov.sg/a").unwrap(),
        &Url::parse("https://www.weather.gov.sg/a").unwrap()
    ));
    assert!(!is_safe_canonical_redirect(
        &Url::parse("https://weather.gov.sg/a").unwrap(),
        &Url::parse("https://other.org/a").unwrap()
    ));
}

#[tokio::test]
async fn rejects_compression_binary_and_oversized_responses_with_or_without_length() {
    for response in [
        "Content-Type: text/plain\r\nContent-Encoding: gzip\r\n\r\ninvalid".into(),
        "Content-Type: application/octet-stream\r\n\r\ninvalid".into(),
        "Content-Type: text/html\r\nContent-Length: 1048577\r\n\r\n".into(),
        format!(
            "Content-Type: text/html\r\n\r\n{}",
            "x".repeat(MAX_BYTES + 1)
        ),
    ] {
        let reply = format!("HTTP/1.1 200 OK\r\nConnection: close\r\n{response}");
        let error = fixture(reply).await.unwrap_err();
        assert!(matches!(error.as_str(), FORMAT | LIMIT), "{error}");
    }
}

const CHALLENGE: &str = r#"<form id="challenge-form" action="//duckduckgo.com/anomaly.js?private">
    <div class="anomaly-modal__title">Verify</div><input value="private-token"></form>"#;

async fn search_page(code: &str, body: &str) -> Result<(String, bool, Option<String>), Failure> {
    serve(format!("HTTP/1.1 {code}\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Length: {}\r\n\r\n{body}", body.len()), Some(5)).await
}

#[tokio::test]
async fn verification_is_identified_by_markup_and_only_pauses_search_for_this_turn() {
    for (code, body) in [
        ("202 Accepted", CHALLENGE),
        ("200 OK", r#"<form id="challenge-form"></form>"#),
        (
            "200 OK",
            r#"<div class="anomaly-modal__title">Verify</div>"#,
        ),
    ] {
        assert_eq!(
            search_page(code, body).await.unwrap_err(),
            Failure::Challenge
        );
    }
    let web = Web::default();
    let reason = web
        .search(search_page("202 Accepted", CHALLENGE), |_| async {
            panic!("unconfigured backup")
        })
        .await
        .err()
        .unwrap();
    assert!(reason.contains("人机验证") && reason.contains("ollie_tool_web_fetch"));
    assert!(!reason.contains("private"));
    assert!(web.paused());
    assert!(!Web::default().paused());
    let fetch = parse("ollie_tool_web_fetch", &json!({"url":"https://example.com"})).unwrap();
    let article = format!("<main>article</main>{CHALLENGE}");
    assert!(page::extract(fetch, &article, true)
        .unwrap()
        .contains("article"));
}

#[tokio::test]
async fn backup_receives_only_failed_searches_and_never_repeats_challenged_ddg() {
    use ollie_core::{SearchFallback, SearchProvider::Brave};
    let cfg = SearchFallback {
        provider: Brave,
        version: "version-only".into(),
    };
    let web = Web::new(Some(cfg.clone()));
    let args = json!({"query":"明天杭州天气怎么样？"});
    let approval = web.target("ollie_tool_web_search", &args).unwrap();
    assert!(approval.contains(SEARCH) && approval.contains(api::endpoint(Brave)));
    assert!(!approval.contains("version-only"));
    assert_eq!(
        web.target("ollie_tool_web_fetch", &json!({"url":"https://example.org/"}))
            .unwrap(),
        "https://example.org/"
    );
    let mut requests = 0;
    let mut fallback = |approved| {
        assert_eq!(approved, cfg);
        requests += 1;
        async { Ok("result".to_owned()) }
    };
    let valid = r#"<div class="result"><a class="result__a" href="https://example.org/">challenge-form</a></div>"#;
    for body in [valid, r#"<div class="no-results">None</div>"#] {
        let output = web
            .search(search_page("202 Accepted", body), &mut fallback)
            .await
            .unwrap();
        assert!(output.ok && output.receipt.is_none());
        assert_ne!(output.text, "result");
    }
    for err in [
        Failure::Other(BLOCKED),
        Failure::Other(LIMIT),
        Failure::Http(400),
    ] {
        assert!(web.search(async { Err(err) }, &mut fallback).await.is_err());
    }
    for err in [
        Failure::Http(429),
        Failure::Http(503),
        Failure::Timeout,
        Failure::Network,
    ] {
        assert_eq!(
            web.search(async { Err(err) }, &mut fallback)
                .await
                .unwrap()
                .text,
            "result"
        );
    }
    for body in ["<html>changed layout</html>", CHALLENGE] {
        let result = web
            .search(search_page("200 OK", body), &mut fallback)
            .await
            .unwrap();
        assert!(result.ok && result.receipt.unwrap().contains("Brave"));
        assert_eq!(result.text, "result");
    }
    assert!(!web.paused());
    assert_eq!(
        web.target("ollie_tool_web_search", &args).unwrap(),
        api::endpoint(Brave)
    );
    let next = web
        .search(async { panic!("second DDG request") }, &mut fallback)
        .await
        .unwrap();
    assert_eq!(next.text, "result");
    assert_eq!(requests, 7);
    let error = web
        .search(async { panic!("must skip DDG") }, |_| async {
            Err("test outage".to_owned())
        })
        .await
        .err()
        .unwrap();
    assert!(error.contains("Brave") && error.contains("test outage") && error.contains("人机验证"));

    let cancel = ollie_agents::CancellationToken::new();
    cancel.cancel();
    let err = web
        .run("ollie_tool_web_search", &args, &cancel, |_| async {
            panic!("no credential reads after cancellation")
        })
        .await
        .err()
        .unwrap();
    assert_eq!(err, "Cancelled");
}
