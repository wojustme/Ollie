//! Test against a temporary profile. Never discover or use the user's Chrome.
use ollie_browser::{discover_browser, BrowserConfig, BrowserManager, CdpClient, NavigateTarget};
use serde_json::json;
use std::time::Duration;

const BADGE: &str = "[data-ollie-control]";

async fn expect_marker(observer: &BrowserManager, visible: bool) {
    let condition = format!(
        "document.querySelectorAll('{BADGE}').length === {}",
        usize::from(visible)
    );
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if observer.evaluate_js(&condition).await.unwrap() == true {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("Expected marker visible={visible}"));
}

// Only this independent test observer inspects the closed shadow tree.
async fn expect_label(observer: &CdpClient, sid: &str, status: &str) {
    use serde_json::Value;

    fn badge_items(node: &Value) -> Option<&[Value]> {
        if node["attributes"]
            .as_array()
            .is_some_and(|attrs| attrs.iter().step_by(2).any(|a| a == "data-ollie-control"))
        {
            return Some(node["shadowRoots"][0]["children"][0]["children"].as_array()?);
        }
        node["children"].as_array()?.iter().find_map(badge_items)
    }

    for method in ["DOM.enable", "CSS.enable"] {
        observer.send(method, json!({}), Some(sid)).await.unwrap();
    }
    let computed = async |node: &Value, property: &str| {
        let params = json!({"nodeId":node["nodeId"]});
        let css = observer
            .send("CSS.getComputedStyleForNode", params, Some(sid))
            .await
            .unwrap();
        css["computedStyle"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["name"] == property)
            .unwrap()["value"]
            .clone()
    };
    let busy = matches!(status, "正在操作" | "In control");
    let expected_dot = if busy {
        "rgb(96, 165, 250)"
    } else {
        "rgb(80, 219, 157)"
    };
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let doc = observer
                .send(
                    "DOM.getDocument",
                    json!({"depth":-1,"pierce":true}),
                    Some(sid),
                )
                .await
                .unwrap();
            if let Some([dot, brand, label, pid]) = badge_items(&doc["root"]) {
                if label["children"][0]["nodeValue"] == status {
                    assert_eq!(brand["children"][0]["nodeValue"], "Ollie");
                    assert_eq!(
                        pid["children"][0]["nodeValue"],
                        format!("PID {}", std::process::id())
                    );
                    assert_eq!(computed(dot, "background-color").await, expected_dot);
                    for text in [brand, label] {
                        let color = computed(text, "color").await;
                        assert_eq!(color == "rgb(147, 197, 253)", busy, "{status}: {color}");
                    }
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("Expected badge with process name, PID and {status}"));
}

#[tokio::test]
async fn chrome_indicator_follows_tool_targets_and_does_not_appear_in_tool_output() {
    if discover_browser(None).is_none() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let mut config = BrowserConfig::from_browser_dir(dir.path());
    config.headless = true;
    let browser = BrowserManager::new(config.clone());
    let first = browser.tab_new(None).await.unwrap().target_id;
    let endpoint = browser.status().await.runtime.active_endpoint.unwrap();
    let page = browser.clone();
    let check = tokio::spawn(exercise_indicator(page, config, first, endpoint)).await;
    browser.close_browser().await.unwrap();
    check.unwrap();
}

async fn exercise_indicator(
    page: BrowserManager,
    mut config: BrowserConfig,
    first: String,
    endpoint: String,
) {
    let viewer = CdpClient::connect(&endpoint).await.unwrap();
    let session = viewer
        .send(
            "Target.attachToTarget",
            json!({"targetId":first,"flatten":true}),
            None,
        )
        .await
        .unwrap();
    let sid = session["sessionId"].as_str().unwrap();
    let normal = page.screenshot(false).await.unwrap();
    let client = CdpClient::connect(&endpoint)
        .await
        .unwrap()
        .with_control_indicator("zh-CN");
    client.indicate_tab(&first);
    expect_marker(&page, true).await;
    expect_label(&viewer, sid, "已连接").await;
    let shown = page.screenshot(false).await.unwrap();
    assert!(normal.png_base64 != shown.png_base64);
    assert_eq!(
        page.evaluate_js(
            r#"(() => {
            const host = document.querySelector('[data-ollie-control]');
            return host.inert && !host.shadowRoot && host.innerText === '' &&
                document.elementFromPoint(innerWidth/2, 16) !== host &&
                getComputedStyle(host).pointerEvents === 'none' && !window.__ollieControlIndicator;
        })()"#
        )
        .await
        .unwrap(),
        true
    );
    config.preferred_target_id = Some(first.clone());
    let other = BrowserManager::from_shared_client(config.clone(), client.clone());
    let app = BrowserManager::from_shared_client(config, client.clone());
    let snapshot = app.snapshot(None).await.unwrap();
    assert!(!snapshot.tree.contains("Ollie"));
    expect_label(&viewer, sid, "正在操作").await;
    let (one, two) = tokio::join!(app.screenshot(false), other.screenshot(false));
    for shot in [one, two] {
        assert!(
            shot.unwrap().png_base64 == normal.png_base64,
            "app screenshot contains a badge"
        );
    }
    expect_label(&viewer, sid, "已连接").await;
    client.set_indicator_locale("en-US");
    expect_label(&viewer, sid, "Connected").await;
    // A tool in a different turn may still be acting on the original page.
    let long_wait = tokio::spawn(async move {
        other
            .wait_for(Some("never appears"), None, Some(10000))
            .await
    });
    expect_label(&viewer, sid, "In control").await;
    let second = app.tab_new(None).await.unwrap().target_id;
    expect_marker(&page, true).await;
    long_wait.abort();
    let _ = long_wait.await;
    expect_marker(&page, false).await;
    page.tab_select(&second).await.unwrap();
    expect_marker(&page, true).await;
    let strict = concat!(
        "data:text/html,<meta http-equiv='Content-Security-Policy' ",
        "content=\"default-src 'none'\"><title>Strict</title><p>test</p>"
    );
    app.navigate(NavigateTarget::Url(strict.into()))
        .await
        .unwrap();
    expect_marker(&page, true).await;
    assert_eq!(page.evaluate_js("document.title").await.unwrap(), "Strict");
    assert_eq!(
        page.evaluate_js(
            "getComputedStyle(document.querySelector('[data-ollie-control]')).position"
        )
        .await
        .unwrap(),
        "fixed"
    );
    // A reload by the user must not require another agent call.
    page.navigate(NavigateTarget::Reload).await.unwrap();
    expect_marker(&page, true).await;
    app.tab_select(&first).await.unwrap();
    expect_marker(&page, false).await;
    page.tab_select(&first).await.unwrap();
    expect_marker(&page, true).await;
    client.indicate_tab(&second);
    expect_marker(&page, false).await;
    client.indicate_tab(&first);
    expect_marker(&page, true).await;
    let temporary = app.tab_new(None).await.unwrap();
    expect_marker(&page, false).await;
    app.tab_close(Some(&temporary.target_id)).await.unwrap();
    expect_marker(&page, true).await;
    client.disconnect();
    assert!(!client.is_alive());
    assert!(app.list_tabs().await.is_err());
    expect_marker(&page, false).await;
    // An unexpected transport failure cannot issue a removal command.
    // The page must still expire its badge without help from Ollie.
    let lost = CdpClient::connect(&endpoint)
        .await
        .unwrap()
        .with_control_indicator("en-US");
    lost.indicate_tab(&first);
    expect_marker(&page, true).await;
    lost.close().await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    expect_marker(&page, false).await;
    viewer.close().await;
}
