use super::*;
use crate::{
    suites::computer::tests::{make_mock_manager_with_backend, parse_text_json},
    ToolRegistry,
};
use ollie_computer::MockPlatformBackend;
use ollie_core::AgentExecutionMode;
use std::{fs, os::unix::fs::PermissionsExt};

// Exercise the actual framed, persistent subprocess path, including macOS socket
// startup, without a desktop, model, credentials, or installed driver.
const FAKE: &str = r#"#!/usr/bin/env python3
import json, os, socket, sys, time
assert '--embedded' in sys.argv and os.environ['DO_NOT_TRACK']=='1'
if sys.argv[1]=='serve':
    assert '--parent-liveness-stdio' in sys.argv
    sock=socket.socket(socket.AF_UNIX)
    sock.bind(sys.argv[sys.argv.index('--socket')+1])
    sock.listen()
    sock.accept()[0].close()
    sys.stdin.read()
    sys.exit()
assert sys.argv[1]=='mcp' and '--legacy-mcp' in sys.argv
assert '--socket' in sys.argv or '--direct' in sys.argv
for line in sys.stdin:
    msg=json.loads(line)
    if 'id' not in msg: continue
    if msg['method']=='initialize':
        result={'protocolVersion':'2025-06-18'}
    else:
        p=msg['params']
        a=p['arguments']
        name=p['name']
        with open('log','a') as f: print(json.dumps([os.getpid(),name,a]), file=f)
        blocks=[]
        if name=='list_apps':
            data={'apps':[{'name':'Feishu','bundle_id':'com.electron.lark','pid':0},
                          {'name':'Notes','bundle_id':'com.apple.Notes','pid':500}]}
        elif name=='launch_app':
            assert a in [{'bundle_id':'com.electron.lark'},{'name':'Feishu'}]
            data={'pid':500,'running':True}
        elif name=='get_window_state':
            assert (a['pid'],a['window_id'])==(500,42)
            data={'pid':500,'window_id':42,'snapshot_id':'s01'}
            if a['include_accessibility_tree']:
                assert a['tree_format']=='elements'
                if os.path.exists('webarea'):
                    data['elements']=[
                        {'element_token':'s01:0','role':'AXWindow','label':'Feishu'},
                        {'element_token':'s01:1','role':'AXWebArea','label':'messenger-chat'},
                        {'element_token':'s01:2','role':'AXButton','label':'ProfileButton'},
                    ]
                else:
                    data['elements']=[{'element_token':'s01:0','role':'Button','label':'Save'},
                        {'element_token':'s01:1','role':'Edit','is_password':True,'value':'private'}]
            else: assert 'tree_format' not in a
            if a['include_screenshot'] and not os.path.exists('no-image'):
                data.update(screenshot_width=600,screenshot_height=500,capture_id='cap1')
                blocks.append({'type':'image','mimeType':'image/png','data':'ZGlmZg==' if os.path.exists('changed') else 'aW1n'})
        else:
            assert a.get('delivery_mode')=='background' or name=='set_value'
            assert a.get('element_token')=='s01:0' or a.get('target')=={'kind':'window','pid':500,'window_id':42}
            assert 'debug_image_out' not in a
            if os.path.exists('hang'): time.sleep(30)
            if os.path.exists('exit'): sys.exit(0)
            data={'effect':'confirmed','route':'accessibility'}
            if os.path.exists('unverifiable'): data={'effect':'unverifiable','route':'synthetic_events'}
            if os.path.exists('refuse'): data={'effect':'refused','code':'background_unavailable'}
            if os.path.exists('nested'): data={'status':'refused','refusal':{'code':'invalid_target'}}
            if os.path.exists('malformed'): data={}
            if os.path.exists('occluded'): data={'status':'refused','effect':'refused','code':'target_occluded','reason':'same_app_popup','pid':500,'window_id':42}
            if os.path.exists('unknown'): data={'status':'failed','effect':'unknown','code':'target_occluded','refusal':{'code':'target_occluded'}}
            if os.path.exists('partial'): data={'effect':'partial','route':'accessibility'}
            if os.path.exists('uncertain'): data['committed']='unproven'
        result={'content':blocks,'structuredContent':data}
    print(json.dumps({'jsonrpc':'2.0','id':msg['id'],'result':result}),flush=True)
"#;

struct Fixture {
    tmp: tempfile::TempDir,
    mock: Arc<MockPlatformBackend>,
    registry: ToolRegistry,
    driver: Arc<CuaDriver>,
}

impl Fixture {
    fn new() -> Self {
        Self::scoped(ComputerScope::LockedWindow {
            window_id: 42,
            pid: 500,
            app_name: "Notes".into(),
            title: "Meeting Scratchpad".into(),
        })
    }
    fn scoped(scope: ComputerScope) -> Self {
        let (tmp, mock, manager) = make_mock_manager_with_backend();
        let path = tmp.path().join("mock-driver");
        fs::write(&path, FAKE).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        let driver = Arc::new(CuaDriver {
            binary: Some(path),
            ..Default::default()
        });
        let mut registry = ToolRegistry::new();
        registry.register_suite(Box::new(
            ComputerToolSuite::with_provider(
                manager,
                Arc::new(DefaultComputerLeaseProvider::new("session", scope)),
            )
            .with_driver(driver.clone()),
        ));
        Self {
            tmp,
            mock,
            registry,
            driver,
        }
    }
    async fn call(&self, name: &str, args: Value) -> ToolCallOutput {
        self.registry
            .call_tool(
                &format!("{}{name}", ollie_core::TOOL_COMPUTER_PREFIX),
                args,
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap()
    }
    fn flag(&self, name: &str) {
        fs::write(self.tmp.path().join(name), "").unwrap();
    }
    fn calls(&self) -> Vec<Value> {
        fs::read_to_string(self.tmp.path().join("log"))
            .unwrap_or_default()
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect()
    }
    async fn observe(&self) -> String {
        let out = self.call("snapshot", json!({})).await;
        assert!(!out.is_error, "{out:?}");
        let v = parse_text_json(&out);
        assert!(!v.to_string().contains("private"));
        v["tree"].as_str().unwrap().split(']').next().unwrap()[1..].to_owned()
    }
}

#[tokio::test]
async fn background_window_ref_pixels_batch_and_post_capture() {
    let f = Fixture::new();
    f.mock.state.lock().windows[0].is_focused = false;
    let id = f.observe().await;
    let out = f
        .call(
            "click",
            json!({"ref":id,"debug_image_out":"/never","capture_after":"both","settle_ms":0}),
        )
        .await;
    assert!(!out.is_error, "{out:?}");
    assert_eq!(parse_text_json(&out)["effect"], "confirmed");
    assert!(matches!(&out.content[1],ContentBlock::Image{data,..} if data=="aW1n"));
    let out=f.call("batch",json!({"delay_ms":0,"actions":[{"action":"click","x":25,"y":15},{"action":"type","text":"你好"},{"action":"key","key":"Meta+s"}]})).await;
    assert!(!out.is_error, "{out:?}");
    assert_eq!(parse_text_json(&out)["completedSteps"], 3);
    let calls = f.calls();
    assert_eq!(calls.len(), 6);
    assert!(calls.iter().all(|r| r[0] == calls[0][0]));
    assert_eq!(calls[1][2]["element_token"], "s01:0");
    assert_eq!(calls[3][2]["capture_id"], "cap1");
    assert_eq!(calls[5][2]["modifiers"], json!(["cmd"]));
    assert!(!f.mock.state.lock().windows[0].is_focused);
    assert!(f.call("click", json!({"x":25,"y":15})).await.is_error);
    assert!(f.mock.actions().is_empty());
}

#[tokio::test]
async fn rejects_replaced_refs_wrong_window_and_plan_mutations() {
    let f = Fixture::new();
    let old = f.observe().await;
    assert_ne!(old, f.observe().await);
    assert!(f.call("click", json!({"ref":old})).await.is_error);
    assert!(f.call("screenshot", json!({"window_id":88})).await.is_error);
    let id = f.observe().await;
    assert!(
        f.registry
            .call_tool(
                TOOL_COMPUTER_CLICK,
                json!({"ref":id}),
                AgentExecutionMode::Plan
            )
            .await
            .unwrap()
            .is_error
    );
    f.mock.state.lock().windows[0].pid = 777;
    assert!(f.call("click", json!({"ref":id})).await.is_error);
    assert!(f.calls().iter().all(|a| a[1] == "get_window_state"));
    assert!(f.mock.actions().is_empty());
}

#[tokio::test]
async fn no_replay_on_refusal_or_disconnect_and_native_is_explicit() {
    for flag in ["refuse", "nested", "malformed", "exit"] {
        let f = Fixture::new();
        assert_eq!(
            parse_text_json(&f.call("status", json!({})).await)["driver"],
            "cua"
        );
        let id = f.observe().await;
        f.flag(flag);
        assert!(f.call("click", json!({"ref":id})).await.is_error);
        assert!(f.call("click", json!({"ref":id})).await.is_error);
        assert_eq!(f.calls().len(), 2);
        assert!(f.mock.actions().is_empty());
        f.driver.configure(ComputerDriver::Native);
        assert_eq!(
            parse_text_json(&f.call("status", json!({})).await)["driver"],
            "native"
        );
        let out = f.call("snapshot", json!({})).await;
        assert!(parse_text_json(&out)["tree"]
            .as_str()
            .unwrap()
            .contains("[u1]"));
        assert_eq!(f.calls().len(), 2);
    }
}

#[tokio::test]
async fn uncertain_edit_withholds_enter_and_stops_batch() {
    let f = Fixture::new();
    let id = f.observe().await;
    f.flag("uncertain");
    let out = f
        .call(
            "batch",
            json!({"actions":[
                {"action":"type_text","ref":id,"clear":true,"text":"草稿","submit":true},
                {"action":"press_key","key":"Enter"}
            ]}),
        )
        .await;
    let result = parse_text_json(&out);
    assert_eq!(result["aborted"], true);
    assert_eq!(result["steps"][0]["executed"], true);
    assert_eq!(result["steps"][0]["submitted"], false);
    assert_eq!(result["steps"][0]["safeToRetry"], false);
    assert_eq!(f.calls().len(), 3);
    assert_eq!(f.calls()[1][1], "set_value");
    assert_eq!(f.calls()[2][1], "get_window_state");
    assert!(result["snapshot"]["tree"].is_string());
    assert!(f.mock.actions().is_empty());
}

#[tokio::test]
async fn drag_uses_only_valid_points_from_the_current_window_image() {
    let f = Fixture::new();
    for start in [600, 12] {
        let image = f.call("screenshot", json!({})).await;
        assert!(!image.is_error);
        let out = f
            .call(
                "move_drag",
                json!({
                    "action":"drag","from_x":start,"from_y":25,"x":40,"y":35
                }),
            )
            .await;
        assert_eq!(out.is_error, start == 600, "{out:?}");
    }
    let calls = f.calls();
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[2][1], "drag");
    assert_eq!(calls[2][2]["capture_id"], "cap1");
    assert_eq!(calls[2][2]["to_x"], 40.0);
}

#[tokio::test]
async fn capture_failure_preserves_dispatch_and_stop_aborts_inflight() {
    let f = Arc::new(Fixture::new());
    let id = f.observe().await;
    f.flag("no-image");
    let out = f
        .call(
            "click",
            json!({"ref":id,"capture_after":"screenshot","settle_ms":0}),
        )
        .await;
    assert!(!out.is_error);
    let receipt = parse_text_json(&out);
    assert_eq!(receipt["executed"], true);
    assert_eq!(receipt["safeToRetry"], false);
    assert!(receipt["captureError"].is_string());
    let id = f.observe().await;
    f.flag("hang");
    let other = f.clone();
    let task = tokio::spawn(async move { other.call("click", json!({"ref":id})).await });
    timeout(Duration::from_secs(4), async {
        while f.calls().len() < 5 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    f.driver.stop();
    assert!(
        timeout(Duration::from_secs(2), task)
            .await
            .unwrap()
            .unwrap()
            .is_error
    );
    assert!(f.mock.actions().is_empty());
}

#[tokio::test]
async fn refusal_preserves_service_but_broken_frames_reset_it() {
    for (flag, reset) in [
        ("refuse", false),
        ("nested", false),
        ("malformed", true),
        ("exit", true),
    ] {
        let f = Fixture::new();
        let id = f.observe().await;
        f.flag(flag);
        let err = f.call("click", json!({"ref":id})).await;
        assert!(err.is_error);
        let receipt = parse_text_json(&err);
        assert_eq!(receipt["sessionReset"], reset);
        if flag == "refuse" {
            assert_eq!(receipt["code"], "background_unavailable");
        }
        if flag == "nested" {
            assert_eq!(receipt["code"], "invalid_target");
        }
        f.observe().await;
        let calls = f.calls();
        assert_eq!(calls[0][0] != calls[2][0], reset);
        assert!(f.mock.actions().is_empty());
    }
}

#[tokio::test]
async fn focus_really_activates_and_open_reuses_authorized_windows() {
    let f = Fixture::new();
    f.mock.state.lock().windows[0].is_focused = false;
    let out = f.call("focus_window", json!({"window_id":42})).await;
    assert_eq!(parse_text_json(&out)["raised"], true);
    assert!(f.mock.state.lock().windows[0].is_focused);
    f.mock.state.lock().windows[0].is_focused = false;
    let out = f
        .call("open_app", json!({"app":"Notes","settle_ms":0}))
        .await;
    let receipt = parse_text_json(&out);
    assert_eq!(receipt["launchRequested"], false);
    assert_eq!(receipt["raised"], false);
    assert!(!f.mock.state.lock().windows[0].is_focused);
    assert!(matches!(
        f.mock.actions().as_slice(),
        [ollie_computer::MockAction::FocusWindow(42)]
    ));
    assert!(receipt["snapshot"]["tree"].is_string());
    for args in [
        json!({"app":"飞书"}),
        json!({"app":"Notes","urls":["bad"]}),
        json!({"app":"../Notes"}),
    ] {
        assert!(f.call("open_app", args).await.is_error);
    }
    assert_eq!(
        f.calls().iter().map(|c| c[1].clone()).collect::<Vec<_>>(),
        vec!["get_window_state", "get_window_state"]
    );
}

#[tokio::test]
async fn opens_installed_feishu_without_shell_or_repeated_enumeration() {
    let f = Arc::new(Fixture::scoped(ComputerScope::FullDesktop));
    for name in [
        "Terminal",
        "Ollie",
        "https://invalid",
        "/bin/bash",
        "1Password",
    ] {
        assert!(f.call("open_app", json!({"app":name})).await.is_error);
    }
    assert!(f.calls().is_empty());
    let other = f.clone();
    let task = tokio::spawn(async move {
        other
            .call("open_app", json!({"app":"飞书","settle_ms":0}))
            .await
    });
    timeout(Duration::from_secs(4), async {
        while f.calls().len() < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    {
        let mut state = f.mock.state.lock();
        state.windows[0].is_focused = false;
        state.windows[0].app_name = "飞书".into();
        state.windows[0].process_name = "com.electron.lark".into();
    }
    let out = task.await.unwrap();
    assert!(!out.is_error, "{out:?}");
    let receipt = parse_text_json(&out);
    assert_eq!(receipt["launchRequested"], true);
    assert_eq!(receipt["raised"], false);
    assert!(f.mock.actions().is_empty());
    assert!(!f.mock.state.lock().windows[0].is_focused);
    assert_eq!(receipt["windowReady"], true);
    assert_eq!(
        f.calls().iter().map(|c| c[1].clone()).collect::<Vec<_>>(),
        vec!["list_apps", "launch_app", "get_window_state"]
    );
}

#[tokio::test]
async fn occlusion_requires_proof_of_non_dispatch_and_an_unchanged_frame() {
    use ollie_computer::MockAction;
    for flag in ["occluded", "changed", "unknown", "partial", "exit"] {
        let f = Fixture::new();
        f.mock.state.lock().windows[0].is_focused = false;
        f.call("screenshot", json!({})).await;
        f.flag(flag);
        if flag == "changed" {
            f.flag("occluded");
        }
        let out = f
            .call("click", json!({"x":100,"y":100,"settle_ms":0}))
            .await;
        let calls = f.calls();
        assert_eq!(calls.iter().filter(|c| c[1] == "click").count(), 1);
        let native = f.mock.actions();
        if flag == "occluded" {
            assert!(!out.is_error, "{out:?}");
            let receipt = parse_text_json(&out);
            assert_eq!(receipt["recoveredFrom"], "target_occluded");
            assert_eq!(receipt["verified"], false);
            assert!(receipt["snapshot"]["tree"].is_string());
            assert!(matches!(
                native.as_slice(),
                [
                    MockAction::FocusWindow(42),
                    MockAction::MouseClick {
                        x: 240,
                        y: 180,
                        clicks: 1,
                        ..
                    }
                ]
            ));
        } else {
            assert!(!native
                .iter()
                .any(|a| matches!(a, MockAction::MouseClick { .. })));
            if flag != "changed" {
                assert!(native.is_empty());
            }
        }
    }
}

#[tokio::test]
async fn recovery_does_not_raise_an_already_focused_target() {
    let f = Fixture::new();
    f.call("screenshot", json!({})).await;
    f.flag("occluded");
    let out = f
        .call("click", json!({"x":100,"y":100,"settle_ms":0}))
        .await;
    assert!(!out.is_error, "{out:?}");
    assert!(matches!(
        f.mock.actions().as_slice(),
        [ollie_computer::MockAction::MouseClick { clicks: 1, .. }]
    ));
}

#[tokio::test]
async fn uncertain_repeat_and_submission_return_a_readback_without_replaying() {
    let f = Fixture::new();
    f.observe().await;
    f.flag("partial");
    let out = f
        .call("key", json!({"key":"Enter","repeat":3,"settle_ms":0}))
        .await;
    let receipt = parse_text_json(&out);
    assert_eq!(receipt["dispatchCount"], 1);
    assert_eq!(receipt["treeChanged"], false);
    assert_eq!(receipt["safeToRetry"], false);
    assert!(receipt["snapshot"]["tree"].is_string());
    assert_eq!(f.calls().iter().filter(|c| c[1] == "press_key").count(), 1);
}

#[tokio::test]
async fn cua_screenshots_persist_to_disk_and_track_unchanged_streak_and_focus() {
    let f = Fixture::new();
    let first = parse_text_json(&f.call("screenshot", json!({})).await);
    let first_path = first["screenshot"]["path"]
        .as_str()
        .expect("saved screenshot path");
    assert!(first_path.ends_with(".png"), "unexpected path: {first_path}");
    assert!(std::path::Path::new(first_path).is_file());
    assert!(first["unchangedStreak"].is_null());

    // Second identical screenshot triggers unchangedStreak=2 and a stop-polling hint.
    let second = parse_text_json(&f.call("screenshot", json!({})).await);
    assert_eq!(second["unchangedStreak"], 2);
    assert!(second["hint"]
        .as_str()
        .is_some_and(|h| h.contains("Stop polling screenshots")));

    // Changing pixels resets the streak.
    f.flag("changed");
    let third = parse_text_json(&f.call("screenshot", json!({})).await);
    assert!(third["unchangedStreak"].is_null());

    // Unfocused background keyboard action reports isFocused=false and wasFocusedAtDispatch=false.
    f.mock.state.lock().windows[0].is_focused = false;
    f.flag("partial");
    let typed = parse_text_json(
        &f.call(
            "type",
            json!({"text":"hello","capture_after":"screenshot","settle_ms":0}),
        )
        .await,
    );
    assert_eq!(typed["isFocused"], false);
    assert_eq!(typed["wasFocusedAtDispatch"], false);
    assert!(typed["screenshot"]["path"]
        .as_str()
        .is_some_and(|p| std::path::Path::new(p).is_file()));
    assert!(typed["hint"]
        .as_str()
        .is_some_and(|h| h.contains("unfocused")));
}

#[tokio::test]
async fn cua_permission_gate_secondary_display_metadata_appshot_and_electron_batch() {
    // 1. Permission gate fails fast with non-retryable permission_denied without spawning driver.
    let f_perm = Fixture::new();
    {
        let mut st = f_perm.mock.state.lock();
        st.permissions.accessibility_granted = false;
        st.permissions.screen_recording_granted = false;
    }
    let denied = f_perm.call("screenshot", json!({})).await;
    assert!(denied.is_error);
    let denied_json = parse_text_json(&denied);
    assert_eq!(denied_json["code"], "permission_denied");
    assert_eq!(denied_json["retryable"], false);
    assert!(f_perm.calls().is_empty());

    // 2. Secondary display negative coordinates carry explicit visibility metadata,
    //    and opaque AXWebArea snapshots automatically upgrade to an Appshot with image.
    let f = Fixture::new();
    {
        let mut st = f.mock.state.lock();
        st.displays.push(ollie_computer::DisplayInfo {
            display_id: 2,
            name: "Secondary".into(),
            x: -1920,
            y: -1050,
            width: 1920,
            height: 1050,
            scale_factor: 1.0,
            is_primary: false,
        });
        st.windows[0].display_id = Some(2);
        st.windows[0].x = -1920;
        st.windows[0].y = -1050;
    }
    f.flag("webarea");
    let snap = f.call("snapshot", json!({})).await;
    assert!(!snap.is_error, "{snap:?}");
    let snap_json = parse_text_json(&snap);
    assert_eq!(snap_json["axQuality"], "opaque_webarea");
    assert_eq!(snap_json["appshot"], true);
    assert_eq!(snap_json["window"]["isOnScreen"], true);
    assert_eq!(snap_json["window"]["isPrimaryDisplay"], false);
    assert!(snap_json["window"]["coordinateNote"]
        .as_str()
        .is_some_and(|n| n.contains("secondary display")));
    assert!(matches!(&snap.content[1], ContentBlock::Image { data, .. } if data == "aW1n"));

    // 3. Electron background unverifiable steps do not early-abort computer_batch.
    f.flag("unverifiable");
    let batch = f
        .call(
            "batch",
            json!({
                "delay_ms": 0,
                "capture_after": "screenshot",
                "settle_ms": 0,
                "actions": [
                    {"action": "click", "x": 100, "y": 100},
                    {"action": "type", "text": "hello"}
                ]
            }),
        )
        .await;
    assert!(!batch.is_error, "{batch:?}");
    let batch_json = parse_text_json(&batch);
    assert_eq!(batch_json["aborted"], false);
    assert_eq!(batch_json["completedSteps"], 2);
    assert_eq!(batch_json["steps"][0]["action"], "click");
    assert_eq!(batch_json["steps"][1]["action"], "type");
}

#[tokio::test]
async fn cua_splits_coordinate_type_into_click_then_type_and_classifies_hidden_windows() {
    // 1. computer_type with (x, y) splits into click(x, y) followed by coordinate-free type_text.
    let f = Fixture::new();
    let _ = f.call("screenshot", json!({})).await;
    let typed = f
        .call(
            "type",
            json!({"x": 120, "y": 240, "text": "hello", "capture_after": "none"}),
        )
        .await;
    assert!(!typed.is_error, "{typed:?}");
    let typed_json = parse_text_json(&typed);
    assert_eq!(typed_json["clickedBeforeType"], true);
    let calls = f.calls();
    assert_eq!(calls[1][1], "click");
    assert_eq!(calls[1][2]["x"], 120.0);
    assert_eq!(calls[1][2]["y"], 240.0);
    assert_eq!(calls[2][1], "type_text");
    assert_eq!(calls[2][2]["text"], "hello");
    assert!(calls[2][2].get("x").is_none());
    assert!(calls[2][2].get("y").is_none());

    // 2. If the observed window disappears from on-screen list while its app PID is still running,
    //    CUA returns window_off_space_or_hidden with a direct computer_open_app restore hint.
    f.mock.state.lock().windows.clear();
    let hidden = f
        .call("type", json!({"text": "hello", "capture_after": "none"}))
        .await;
    assert!(hidden.is_error);
    let hidden_json = parse_text_json(&hidden);
    assert_eq!(hidden_json["code"], "window_off_space_or_hidden");
    assert_eq!(hidden_json["appName"], "Notes");
    assert!(hidden_json["hint"]
        .as_str()
        .is_some_and(|h| h.contains(TOOL_COMPUTER_OPEN_APP)));

    // 3. computer_windows prioritizes app/process matches and flags title-only fallback matches.
    let f2 = Fixture::scoped(ComputerScope::FullDesktop);
    {
        let mut st = f2.mock.state.lock();
        st.windows.clear();
        st.windows.push(ollie_computer::WindowInfo {
            window_id: 901,
            app_name: "DeepSeek Harness".into(),
            process_name: "DeepSeek Harness".into(),
            pid: 9001,
            title: "打开飞书 — DeepSeek Harness".into(),
            display_id: Some(1),
            x: 0,
            y: 0,
            width: 1200,
            height: 800,
            is_focused: false,
            is_minimized: false,
            blocked_reason: None,
        });
    }
    let title_only = parse_text_json(&f2.call("windows", json!({"app": "飞书"})).await);
    assert_eq!(title_only["count"], 1);
    assert_eq!(title_only["titleMatchOnly"], true);
    assert!(title_only["hint"]
        .as_str()
        .is_some_and(|h| h.contains(TOOL_COMPUTER_OPEN_APP)));

    // Once Feishu itself is visible, app/process match takes priority and excludes title-only noise.
    f2.mock.state.lock().windows.push(ollie_computer::WindowInfo {
        window_id: 902,
        app_name: "飞书".into(),
        process_name: "com.electron.lark".into(),
        pid: 9002,
        title: "飞书".into(),
        display_id: Some(1),
        x: 0,
        y: 0,
        width: 1200,
        height: 800,
        is_focused: false,
        is_minimized: false,
        blocked_reason: None,
    });
    let app_matched = parse_text_json(&f2.call("windows", json!({"app": "飞书"})).await);
    assert_eq!(app_matched["count"], 1);
    assert_eq!(app_matched["windows"][0]["windowId"], 902);
    assert!(app_matched["titleMatchOnly"].is_null());
}

#[tokio::test]
async fn cua_batch_accepts_steps_alias_and_lark_prefers_app_name() {
    // 1. Cua batch accepts "steps" alias alongside "actions"
    let f = Fixture::new();
    let _ = f.observe().await;
    let out = f
        .call(
            "batch",
            json!({
                "delay_ms": 0,
                "steps": [
                    {"action": "key", "key": "Escape"}
                ]
            }),
        )
        .await;
    assert!(!out.is_error, "{out:?}");
    let res = parse_text_json(&out);
    assert_eq!(res["completedSteps"], 1);

    // 2. Native launch candidates for "Lark" do not force com.electron.lark first
    let candidates = apps::native_launch_candidates("Lark");
    assert_eq!(candidates[0], "Lark");
    assert!(candidates.iter().any(|c| c == "com.bytedance.lark"));
    assert!(candidates.iter().any(|c| c == "com.electron.lark"));
}
