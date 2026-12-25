//! End-to-end headless Chromium CDP integration test for `ollie-browser`.
//!
//! Runs automatically when Google Chrome, Microsoft Edge, Brave, or Chromium is installed
//! on the machine, and skips gracefully otherwise.

use ollie_browser::{
    discover_browser, probe_browser_status, BrowserConfig, BrowserManager, ElementTarget,
    MouseButton, NavigateTarget, ScrollDirection,
};
use std::fs;
use tempfile::TempDir;

const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

fn percent_encode_data_html(html: &str) -> String {
    let mut out = String::from("data:text/html;charset=utf-8,");
    for &b in html.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => {
                out.push_str(&format!("%{b:02X}"));
            }
        }
    }
    out
}

#[tokio::test]
async fn headless_browser_full_cdp_roundtrip() {
    let Some(discovered) = discover_browser(None) else {
        eprintln!("Skipping headless_browser_full_cdp_roundtrip: no local Chromium browser found");
        return;
    };
    eprintln!(
        "Running headless CDP integration test with {} ({:?})",
        discovered.name, discovered.version
    );

    let tmp = TempDir::new().unwrap();
    let mut config = BrowserConfig::from_browser_dir(tmp.path().join("browser"));
    config.headless = true;

    let manager = BrowserManager::new(config.clone());

    let html = r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Ollie CDP Test Form</title>
  <style>
    body { font-family: sans-serif; padding: 24px; height: 2200px; }
    label { display: block; margin-top: 12px; }
    input, select, button { font-size: 16px; padding: 6px 10px; margin-top: 4px; }
    #output { margin-top: 16px; font-weight: bold; }
  </style>
</head>
<body>
  <h1>Ollie Browser Automation Test</h1>
  <form id="demo-form">
    <label for="greeting">Greeting Message</label>
    <input id="greeting" name="greeting" type="text" value="stale value" placeholder="Enter greeting" />

    <label for="role">Role</label>
    <select id="role" name="role">
      <option value="eng">Engineer</option>
      <option value="des">Designer</option>
      <option value="pm">Product Manager</option>
    </select>

    <button id="submit-btn" type="submit">Submit Form</button>
  </form>
  <div id="output" role="status"></div>

  <script>
    console.log('ollie-test-booted');
    document.getElementById('demo-form').addEventListener('submit', function (e) {
      e.preventDefault();
      var text = document.getElementById('greeting').value;
      var role = document.getElementById('role').value;
      document.getElementById('output').textContent = 'Submitted: ' + text + ' [' + role + ']';
      console.warn('ollie-form-submitted', text);
    });
  </script>
</body>
</html>"#;

    let data_url = percent_encode_data_html(html);

    // Ensure cleanup even if an assertion panics by capturing the result inside a block.
    let result: Result<(), Box<dyn std::error::Error>> = async {
        // 1. Navigate to interactive data URL
        let nav = manager
            .navigate(NavigateTarget::Url(data_url.clone()))
            .await?;
        assert_eq!(nav.title, "Ollie CDP Test Form");

        // Verify managed browser status + endpoint persistence
        let status = probe_browser_status(&config).await;
        assert!(status.installed);
        assert!(status.managed_running);
        assert_eq!(status.managed_headless, Some(true));
        assert!(status.active_endpoint.is_some());

        // 2. Take snapshot and find interactive refs
        let snap = manager.snapshot(None).await?;
        assert_eq!(snap.title, "Ollie CDP Test Form");
        assert!(!snap.captcha_detected);
        assert!(snap.ref_count >= 3, "expected at least 3 interactive refs, got {}", snap.ref_count);

        let input_ref = snap
            .elements
            .iter()
            .find(|el| el.role == "textbox" && el.name.contains("Greeting"))
            .map(|el| el.r#ref.clone())
            .expect("missing greeting textbox ref in snapshot");
        let select_ref = snap
            .elements
            .iter()
            .find(|el| el.role == "combobox")
            .map(|el| el.r#ref.clone())
            .expect("missing role combobox ref in snapshot");
        let submit_ref = snap
            .elements
            .iter()
            .find(|el| el.role == "button" && el.name.contains("Submit"))
            .map(|el| el.r#ref.clone())
            .expect("missing submit button ref in snapshot");

        // 3. Fill with mixed English + Chinese text (verifying clear + Input.insertText)
        let mixed_text = "Hello Ollie 你好世界";
        manager
            .fill(ElementTarget::from_ref(&input_ref), mixed_text, false)
            .await?;

        // 4. Select dropdown option by label
        let selected = manager
            .select_option(ElementTarget::from_ref(&select_ref), "Designer")
            .await?;
        assert_eq!(selected.value, "des");
        assert_eq!(selected.label, "Designer");

        // 5. Click submit button via CDP mouse events
        manager
            .click(ElementTarget::from_ref(&submit_ref), MouseButton::Left, false)
            .await?;

        // 6. Wait for rendered status text
        manager
            .wait_for(Some("Submitted: Hello Ollie 你好世界 [des]"), Some("#output"), Some(5_000))
            .await?;

        // 7. Evaluate JS to verify exact DOM state
        let js_val = manager
            .evaluate_js("document.getElementById('output').textContent")
            .await?;
        assert_eq!(
            js_val.as_str(),
            Some("Submitted: Hello Ollie 你好世界 [des]")
        );

        // 8. Check console messages were captured
        let logs = manager.console_messages(Some(20)).await?;
        assert!(
            logs.iter().any(|m| m.text.contains("ollie-form-submitted")),
            "expected console warn log, got: {logs:?}"
        );

        // 9. Test scrolling
        let pos = manager.scroll(ScrollDirection::Down, Some(300), None).await?;
        assert!(pos.scroll_y > 0.0, "expected scroll_y > 0, got {}", pos.scroll_y);

        // 10. Test viewport + full-page screenshot (assert valid PNG magic bytes & full-page > viewport)
        let shot = manager.screenshot(false).await?;
        assert!(shot.path.is_file());
        assert!(shot.width > 0 && shot.height > 0);
        let saved_bytes = fs::read(&shot.path)?;
        assert!(saved_bytes.len() > 64);
        assert_eq!(&saved_bytes[0..8], PNG_MAGIC);

        let full_shot = manager.screenshot(true).await?;
        assert!(full_shot.path.is_file());
        assert!(
            full_shot.height > shot.height,
            "expected full-page height ({}) > viewport height ({})",
            full_shot.height,
            shot.height
        );

        // 11. Test fill with submit=true + press_key
        manager
            .fill(ElementTarget::from_selector("#greeting"), "PressKey 测试", true)
            .await?;
        manager
            .wait_for(Some("Submitted: PressKey 测试 [des]"), Some("#output"), Some(5_000))
            .await?;
        manager.press_key("Escape").await?;

        // 12. Verify manager.status() includes active tab
        let mgr_status = manager.status().await;
        assert!(mgr_status.runtime.managed_running);
        assert!(mgr_status.active_tab.is_some());

        // 13. Verify cross-instance reuse via endpoint.json (simulating next turn / second MCP process)
        let manager2 = BrowserManager::new(config.clone());
        let tabs = manager2.list_tabs().await?;
        assert!(!tabs.is_empty());
        let val2 = manager2
            .evaluate_js("document.getElementById('output').textContent")
            .await?;
        assert_eq!(
            val2.as_str(),
            Some("Submitted: PressKey 测试 [des]")
        );

        // 14. Test tab lifecycle (new with CAPTCHA page -> snapshot detects CAPTCHA -> tab_select -> tab_close)
        let captcha_html = r#"<!doctype html><html><head><title>Verify</title></head><body><div class="cf-turnstile">Verify you are human</div></body></html>"#;
        let captcha_url = percent_encode_data_html(captcha_html);
        let new_tab = manager.tab_new(Some(&captcha_url)).await?;
        let captcha_snap = manager.snapshot(None).await?;
        assert!(
            captcha_snap.captcha_detected,
            "expected CAPTCHA detection on challenge page"
        );
        assert!(captcha_snap.captcha_hint.is_some());

        let tabs_after_new = manager.list_tabs().await?;
        assert!(tabs_after_new.len() >= 2);
        let selected_tab = manager.tab_select(&nav.target_id).await?;
        assert_eq!(selected_tab.target_id, nav.target_id);
        manager.tab_close(Some(&new_tab.target_id)).await?;

        // 15. Test reload navigation
        let reloaded = manager.navigate(NavigateTarget::Reload).await?;
        assert_eq!(reloaded.title, "Ollie CDP Test Form");

        Ok(())
    }
    .await;

    // Always close the managed headless browser so no orphan Chrome process remains.
    let closed = manager.close_browser().await;
    result.expect("headless CDP integration flow failed");
    assert!(
        closed.expect("close_browser failed"),
        "expected close_browser() to close managed browser"
    );

    let status_after = probe_browser_status(&config).await;
    assert!(!status_after.managed_running);
    assert!(!config.endpoint_state_path().exists());
}
