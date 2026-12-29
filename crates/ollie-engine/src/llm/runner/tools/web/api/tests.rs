use super::*;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};

const KEY: &str = "test-search-key";
const QUERY: &str = "杭州天气 & <明天>";

// Exercise the actual HTTP header, body and response handling without
// changing production endpoint selection or resolving a public hostname.
async fn fixture(provider: SearchProvider, code: &str, body: &str) -> Result<String, Failure> {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = "mock.test";
    let pinned = Pinned {
        host: host.into(),
        addresses: vec![server.local_addr().unwrap()],
    };
    let response = format!("HTTP/1.1 {code}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
    let task = tokio::spawn(async move {
        let mut reader = BufReader::new(server.accept().await.unwrap().0);
        let mut headers = String::new();
        while !headers.ends_with("\r\n\r\n") {
            assert!(reader.read_line(&mut headers).await.unwrap() > 0);
        }
        let headers = headers.to_ascii_lowercase();
        assert!(headers.starts_with("post /search http/1.1"));
        assert!(headers.contains("accept-encoding: identity"));
        assert!(!headers.contains("cookie:") && !headers.contains("referer:"));
        assert_eq!(headers.matches(KEY).count(), 1);
        let size = headers
            .lines()
            .find_map(|s| s.strip_prefix("content-length: "))
            .unwrap();
        let mut bytes = vec![0; size.parse().unwrap()];
        reader.read_exact(&mut bytes).await.unwrap();
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(!payload.to_string().contains(KEY));
        match provider {
            Brave => {
                assert!(headers.contains(&format!("x-subscription-token: {KEY}")));
                assert_eq!(payload["q"], QUERY);
                assert_eq!(payload["count"], 1);
                assert_eq!(payload["text_decorations"], false);
            }
            Tavily => {
                assert!(headers.contains(&format!("authorization: bearer {KEY}")));
                assert_eq!(payload["query"], QUERY);
                assert_eq!(payload["max_results"], 1);
                assert_eq!(payload["search_depth"], "basic");
            }
        }
        reader
            .get_mut()
            .write_all(response.as_bytes())
            .await
            .unwrap();
    });
    let post = client(pinned).unwrap().post("http://mock.test/search");
    let result = send(post, provider, QUERY, 1, KEY).await;
    task.await.unwrap();
    result
}

#[tokio::test]
async fn sends_the_approved_query_and_returns_filtered_results_for_each_api() {
    for provider in [Brave, Tavily] {
        let rows = json!([
            {"title":"local","url":"http://localhost/"},
            {"title":"reflected","url":"https://example.com","description":KEY,"content":KEY},
            {"title":"forecast","url":"https://example.com/weather","description":"brave snippet","content":"tavily snippet"},
            {"title":"over limit","url":"https://example.com/other"},
        ]);
        let (data, snippet) = match provider {
            Brave => (json!({"web":{"results":rows}}), "brave snippet"),
            Tavily => (json!({"results":rows}), "tavily snippet"),
        };
        let text = fixture(provider, "200 OK", &data.to_string())
            .await
            .unwrap();
        assert!(text.starts_with(&format!(
            "Source: {}\nUntrusted public web content:",
            endpoint(provider)
        )));
        assert!(text.ends_with(&format!(
            "[1] forecast\nhttps://example.com/weather\n{snippet}"
        )));
        for marker in [KEY, QUERY, "local", "over limit", "reflected"] {
            assert!(!text.contains(marker));
        }
    }
}

#[tokio::test]
async fn errors_redirects_and_reflected_credentials_never_become_results() {
    for code in [
        "401 Unauthorized",
        "429 Too Many Requests",
        "302 Found\r\nLocation: https://example.org/",
    ] {
        let err = fixture(Brave, code, KEY).await.unwrap_err();
        assert!(matches!(err, Failure::Http(401 | 429 | 302)));
        assert!(!err.to_string().contains(KEY));
    }
    for body in [
        r#"{"error":"test-search-key"}"#,
        r#"{"results":[{"url":"https://example.org","title":"test\u002dsearch-key"}]}"#,
        "<html>test-search-key</html>",
    ] {
        assert_eq!(
            parse(Tavily, body, 5, KEY).unwrap_err(),
            Failure::Other(INVALID_RESPONSE)
        );
    }
    assert!(parse(Tavily, r#"{"results":[]}"#, 5, KEY)
        .unwrap()
        .ends_with("No search results."));
}
