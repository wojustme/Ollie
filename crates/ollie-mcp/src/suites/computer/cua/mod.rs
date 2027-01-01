//! Ollie owns authorization, discovery and the exclusive input lease. Cua owns
//! per-window observations and background input. Never replay uncertain input.
mod actions;
mod apps;
pub(super) use apps::OpenApp;
mod recovery;
mod transport;

use super::*;
use ollie_computer::WindowInfo;
use ollie_core::ComputerDriver;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};
use tokio::time::timeout;
use transport::Client;

type Result<T> = std::result::Result<T, String>;
const STALE: &str = "Missing or stale target. Read the exact window again before acting.";
const STOPPED: &str = "Desktop control stopped or changed. Do not repeat an unverified action.";

#[derive(Default)]
struct Pool {
    native: bool,
    sessions: HashMap<String, Arc<Session>>,
}

#[derive(Default)]
struct Session {
    stop: CancelFlag,
    state: tokio::sync::Mutex<Option<State>>,
}

struct WindowImage {
    data: String,
    mime: String,
}

struct Capture {
    width: u64,
    height: u64,
    id: Option<String>,
    fingerprint: u64,
}

impl WindowImage {
    fn fingerprint(&self) -> u64 {
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut h = DefaultHasher::new();
        self.data.hash(&mut h);
        h.finish()
    }
}

struct State {
    client: Client,
    window: Option<WindowInfo>,
    refs: HashMap<String, String>,
    capture: Option<Capture>,
    tree_fingerprint: Option<u64>,
    last_screenshot: Option<(u32, u64)>,
    unchanged_screenshot_streak: u32,
}

#[derive(Default)]
pub struct CuaDriver {
    binary: Option<PathBuf>,
    pool: Mutex<Pool>,
}

impl CuaDriver {
    pub fn bundled(mode: ComputerDriver) -> Self {
        // Never search PATH or a project directory for a permission-bearing helper.
        let binary = std::env::current_exe().ok().and_then(|exe| {
            let dir = exe.parent()?;
            let file = dir.join(format!("cua-driver{}", std::env::consts::EXE_SUFFIX));
            if !file.is_file() || !cfg!(any(target_os = "macos", windows)) {
                return None;
            }
            #[cfg(target_os = "macos")]
            if !macos_supported() {
                return None;
            }
            if cfg!(windows) && !dir.join("cua-driver-uia.exe").is_file() {
                return None;
            }
            Some(file)
        });
        Self {
            binary,
            pool: Mutex::new(Pool {
                native: mode == ComputerDriver::Native,
                ..Default::default()
            }),
        }
    }

    pub fn available(&self) -> bool {
        self.binary.is_some()
    }
    pub(super) fn active(&self) -> bool {
        self.available() && !self.pool.lock().unwrap().native
    }

    pub fn configure(&self, mode: ComputerDriver) {
        let mut pool = self.pool.lock().unwrap();
        pool.native = mode == ComputerDriver::Native;
        for (_, session) in pool.sessions.drain() {
            session.stop.cancel();
        }
    }

    pub fn reset(&self, id: &str) {
        if let Some(session) = self.pool.lock().unwrap().sessions.remove(id) {
            session.stop.cancel();
        }
    }

    pub fn stop(&self) {
        for (_, session) in self.pool.lock().unwrap().sessions.drain() {
            session.stop.cancel();
        }
    }
}

#[cfg(target_os = "macos")]
fn macos_supported() -> bool {
    std::process::Command::new("/usr/bin/sw_vers")
        .arg("-productVersion")
        .output()
        .ok()
        .and_then(|out| String::from_utf8(out.stdout).ok())
        .and_then(|v| v.trim().split('.').next()?.parse::<u32>().ok())
        .is_some_and(|major| major >= 14)
}

struct Tool {
    name: String,
    native: Arc<dyn McpTool>,
    manager: Arc<ComputerManager>,
    provider: Arc<dyn ComputerLeaseProvider>,
    driver: Arc<CuaDriver>,
}

pub(super) fn wrap(
    tools: Vec<Arc<dyn McpTool>>,
    manager: Arc<ComputerManager>,
    provider: Arc<dyn ComputerLeaseProvider>,
    driver: Arc<CuaDriver>,
) -> Vec<Arc<dyn McpTool>> {
    tools
        .into_iter()
        .map(|native| {
            let name = native.spec().name;
            if matches!(
                name.as_str(),
                TOOL_COMPUTER_WINDOWS | TOOL_COMPUTER_STATUS | TOOL_COMPUTER_CURSOR
            ) {
                return native;
            }
            Arc::new(Tool {
                name,
                native,
                manager: manager.clone(),
                provider: provider.clone(),
                driver: driver.clone(),
            }) as Arc<dyn McpTool>
        })
        .collect()
}

#[async_trait]
impl McpTool for Tool {
    fn spec(&self) -> ToolSpec {
        let mut spec = self.native.spec();
        if !self.driver.active() {
            return spec;
        }
        spec.description = match self.name.as_str() {
            TOOL_COMPUTER_OPEN_APP => "Open or reuse an installed application in the background by exact name (e.g. 飞书). No focus step is required for background actions. Call directly instead of enumerating windows or typing into a launcher. Returns its window and a fresh snapshot by default. Do not relaunch while it starts.",
            TOOL_COMPUTER_SCREENSHOT => "Capture a single window. Use its pixels once for background input. Refresh before the next coordinate action.",
            TOOL_COMPUTER_SNAPSHOT => "Read one window's accessibility tree. Use the complete fresh ref for a background action.",
            TOOL_COMPUTER_FOCUS_WINDOW => "Bring the exact authorized window to the foreground and verify focus. Returns a fresh snapshot by default. Use ollie_tool_computer_open_app to open an app directly.",
            TOOL_COMPUTER_TYPE => "Insert text in the observed window. For clear=true provide a fresh ref. Verify before submitting with ollie_tool_computer_key.",
            TOOL_COMPUTER_MOVE_DRAG => "Hover or drag in the background using the last window screenshot. Drag requires from_x and from_y.",
            TOOL_COMPUTER_BATCH => "Run ordered background steps against the observed window. Stops at the first error. Each screenshot is single-use.",
            TOOL_COMPUTER_CLICK => "Click by fresh ref or screenshot coordinates. A refused single click may activate and recheck the window for native recovery. Inspect the returned state before repeating or reporting success.",
            TOOL_COMPUTER_SCROLL => "Background scroll by fresh ref or window screenshot coordinates.",
            TOOL_COMPUTER_KEY => "Send a key chord in the background. Before submitting, verify the recipient and draft. Confirm the outcome in the returned state, never repeat an uncertain submission.",
            _ => return spec,
        }.into();
        let props = &mut spec.input_schema["properties"];
        if let Some(map) = props.as_object_mut() {
            for name in ["display_id", "region", "show_cursor"] {
                map.remove(name);
            }
            if let Some(p) = map.get_mut("ref") {
                p["description"] = json!("Exact current ref from ollie_tool_computer_snapshot.");
            }
            if let Some(p) = map.get_mut("window_id") {
                p["description"] = json!("Exact authorized window ID.");
            }
            if let Some(p) = map.get_mut("capture_scope") {
                *p = json!({"type":"string","enum":["window"]});
            }
            if let Some(p) = map.get_mut("capture_after") {
                if matches!(
                    self.name.as_str(),
                    TOOL_COMPUTER_OPEN_APP
                        | TOOL_COMPUTER_FOCUS_WINDOW
                        | TOOL_COMPUTER_TYPE
                        | TOOL_COMPUTER_CLICK
                ) {
                    p["default"] = json!("snapshot");
                }
                p["description"] = json!("Observe the same window after acting. An uncertain action or submission always requests evidence.");
            }
            if let Some(p) = map.get_mut("text") {
                p["description"] = json!("Literal Unicode text.");
            }
            if let Some(p) = map.get_mut("from_x") {
                p["description"] = json!("Starting X for drag.");
            }
            if let Some(p) = map.get_mut("from_y") {
                p["description"] = json!("Starting Y for drag.");
            }
        }
        spec
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        if !self.driver.active() {
            return self.native.call(args).await;
        }
        let read = matches!(
            self.name.as_str(),
            TOOL_COMPUTER_SNAPSHOT | TOOL_COMPUTER_SCREENSHOT
        );
        // Fail fast before launching/looping if required OS permissions are missing.
        {
            let m = self.manager.clone();
            let perm = tokio::task::spawn_blocking(move || m.backend().check_permissions())
                .await
                .ok();
            if let Some(status) = perm.filter(|p| p.supported) {
                let needs_screen = self.name == TOOL_COMPUTER_SCREENSHOT
                    || matches!(
                        args.get("capture_after")
                            .or_else(|| args.get("captureAfter"))
                            .and_then(Value::as_str),
                        Some("screenshot" | "both")
                    );
                let needs_ax = !read || self.name == TOOL_COMPUTER_SNAPSHOT;
                let mut missing = Vec::new();
                if needs_ax && !status.accessibility_granted {
                    missing.push("accessibility");
                }
                if needs_screen && !status.screen_recording_granted {
                    missing.push("screen_recording");
                }
                if !missing.is_empty() {
                    return ToolCallOutput::error(
                        json!({
                            "driver": "cua",
                            "code": "permission_denied",
                            "retryable": false,
                            "safeToRetry": false,
                            "missingPermissions": missing,
                            "error": format!(
                                "Missing required OS desktop permission(s): {}.",
                                missing.join(", ")
                            ),
                            "hint": "Stop immediately and ask the user to grant the missing permissions in Ollie Settings > Computer Control. Do not run shell/AppleScript workarounds or retry."
                        })
                        .to_string(),
                    );
                }
            }
        }
        let (ctx, lease) = if read {
            match self.provider.resolve_context().await {
                Ok(ctx) => (ctx, None),
                Err(e) => return ToolCallOutput::error(e),
            }
        } else {
            match self.provider.acquire_interactive(&self.name).await {
                Ok((ctx, lease)) => (ctx, Some(lease)),
                Err(e) => return ToolCallOutput::error(e),
            }
        };
        if ctx.scope == ComputerScope::Paused {
            return ToolCallOutput::error(STOPPED);
        }
        let session = {
            let mut pool = self.driver.pool.lock().unwrap();
            if pool.native {
                return ToolCallOutput::error(STOPPED);
            }
            pool.sessions
                .entry(ctx.session_id.clone())
                .or_default()
                .clone()
        };
        let cancel = ctx.cancel.clone().unwrap_or_default();
        let run = async {
            let mut slot = session.state.lock().await;
            // Taking ownership makes timeout, task cancellation and protocol errors
            // drop both processes and invalidate every outstanding reference.
            let mut state = match slot.take() {
                Some(state) => state,
                None => State {
                    client: timeout(
                        Duration::from_secs(10),
                        Client::start(self.driver.binary.as_ref().ok_or(STOPPED)?),
                    )
                    .await
                    .map_err(|_| "Cua Driver startup timed out.")??,
                    window: None,
                    refs: HashMap::new(),
                    capture: None,
                    tree_fingerprint: None,
                    last_screenshot: None,
                    unchanged_screenshot_streak: 0,
                },
            };
            let call = Call {
                tool: self,
                ctx: &ctx,
                lease: lease.as_deref(),
                stop: &session.stop,
            };
            state.client.code = None;
            state.client.refused = false;
            let result = call.run(&mut state, args, read).await;
            let out = match result {
                Ok(out) => out,
                Err(error) => {
                    // A refusal consumes observations, not the service or its window.
                    state.refs.clear();
                    state.capture = None;
                    state.tree_fingerprint = None;
                    state.last_screenshot = None;
                    state.unchanged_screenshot_streak = 0;
                    let mut hidden_app: Option<(u32, String)> = None;
                    if state.client.code.is_none()
                        && error.contains("Window not found:")
                        && state.client.healthy
                    {
                        if let Some(prev) = state.window.as_ref() {
                            let prev_pid = prev.pid;
                            let prev_app = prev.app_name.clone();
                            let prev_proc = prev.process_name.clone();
                            if let Ok(apps) = state.client.call("list_apps", json!({})).await {
                                let still_running = apps["apps"]
                                    .as_array()
                                    .into_iter()
                                    .flatten()
                                    .any(|a| {
                                        a["pid"].as_u64() == Some(u64::from(prev_pid))
                                            || (a["pid"].as_u64().is_some_and(|p| p > 0)
                                                && ["name", "bundle_id"].iter().any(|k| {
                                                    a[*k].as_str().is_some_and(|s| {
                                                        s.eq_ignore_ascii_case(&prev_app)
                                                            || s.eq_ignore_ascii_case(&prev_proc)
                                                    })
                                                }))
                                    });
                                if still_running {
                                    hidden_app = Some((prev.window_id, prev_app));
                                }
                            }
                        }
                    }
                    let code = if hidden_app.is_some() {
                        "window_off_space_or_hidden"
                    } else {
                        state.client.code.as_deref().unwrap_or_else(|| {
                            if error.contains(STALE) {
                                "stale_target"
                            } else if error.contains("focus_not_confirmed") {
                                "focus_not_confirmed"
                            } else if error.contains("Window not found:") {
                                "window_not_found"
                            } else {
                                "action_failed"
                            }
                        })
                    };
                    let mut failure = serde_json::from_str::<Value>(&error)
                        .ok()
                        .filter(Value::is_object)
                        .unwrap_or_else(|| json!({"error":error}));
                    failure["driver"] = json!("cua");
                    failure["code"] = json!(code);
                    failure["targetWindowId"] = json!(state.window.as_ref().map(|w| w.window_id));
                    failure["safeToRetry"] = json!(false);
                    failure["sessionReset"] = json!(!state.client.healthy);
                    if let Some((wid, app_name)) = hidden_app {
                        failure["appName"] = json!(app_name);
                        failure["hint"] = json!(format!(
                            "Window #{wid} belongs to running app '{app_name}' that is currently hidden, minimized, or on another Space. Call ollie_tool_computer_open_app({{\"app\":\"{app_name}\"}}) to restore it before continuing."
                        ));
                    } else {
                        failure["hint"] =
                            json!("Read the exact window again. Do not repeat an unverified action.");
                    }
                    ToolCallOutput::error(failure.to_string())
                }
            };
            if state.client.healthy {
                *slot = Some(state);
            }
            Ok::<_, String>(out)
        };
        tokio::select! {
            biased;
            _=session.stop.cancelled()=>ToolCallOutput::error(STOPPED),
            _=cancel.cancelled()=>ToolCallOutput::error(STOPPED),
            result=run=>result.unwrap_or_else(ToolCallOutput::error),
        }
    }
}

struct Call<'a> {
    tool: &'a Tool,
    ctx: &'a ComputerToolContext,
    lease: Option<&'a dyn ComputerLeaseGuard>,
    stop: &'a CancelFlag,
}

impl Call<'_> {
    pub(super) async fn window_json(&self, win: &WindowInfo) -> Value {
        let m = self.tool.manager.clone();
        let displays = tokio::task::spawn_blocking(move || m.backend().list_displays().unwrap_or_default())
            .await
            .unwrap_or_default();
        enrich_window_json(win, &displays)
    }

    async fn check_context(&self) -> Result<ComputerToolContext> {
        let ctx = self.tool.provider.resolve_context().await?;
        if self.stop.is_cancelled()
            || ctx.scope != self.ctx.scope
            || ctx.session_id != self.ctx.session_id
            || ctx.cancel.as_ref().is_some_and(CancelFlag::is_cancelled)
        {
            return Err(STOPPED.into());
        }
        Ok(ctx)
    }

    async fn check(
        &self,
        window_id: Option<u32>,
        expected: Option<&WindowInfo>,
    ) -> Result<WindowInfo> {
        let ctx = self.check_context().await?;
        let m = self.tool.manager.clone();
        let win = tokio::task::spawn_blocking(move || {
            m.driver_window(&ctx.session_id, &ctx.scope, window_id)
        })
        .await
        .map_err(|_| STALE)?
        .map_err(|e| e.to_string())?;
        if expected.is_some_and(|w| {
            w.window_id != win.window_id || w.pid != win.pid || w.app_name != win.app_name
        }) {
            return Err(STALE.into());
        }
        if let Some(lease) = self.lease {
            lease.update_target(Some(&win.app_name), Some(&win.title));
        }
        Ok(win)
    }

    async fn capture_pixels(
        &self,
        state: &mut State,
        win: &WindowInfo,
        data: &mut Value,
        mode: CaptureAfter,
        result: &mut Value,
    ) -> Result<WindowImage> {
        let w = data["screenshot_width"]
            .as_u64()
            .filter(|n| *n > 0)
            .ok_or(STALE)?;
        let h = data["screenshot_height"]
            .as_u64()
            .filter(|n| *n > 0)
            .ok_or(STALE)?;
        if data["screenshot_frame_valid"] == false {
            return Err(STALE.into());
        }
        let mut block = data["_image"].take();
        let mime = block["mimeType"]
            .as_str()
            .ok_or("Missing window image. Check Screen Recording.")?
            .to_owned();
        let bytes = block["data"].take();
        let bytes = bytes
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Cua did not return a window image. Check Screen Recording.")?
            .to_owned();
        let image = WindowImage { data: bytes, mime };
        let fingerprint = image.fingerprint();
        let unchanged_streak = if state.last_screenshot == Some((win.window_id, fingerprint)) {
            state.unchanged_screenshot_streak.saturating_add(1)
        } else {
            state.last_screenshot = Some((win.window_id, fingerprint));
            1
        };
        state.unchanged_screenshot_streak = unchanged_streak;
        state.capture = Some(Capture {
            width: w,
            height: h,
            id: data["capture_id"].as_str().map(str::to_owned),
            fingerprint,
        });
        let cfg = self.tool.manager.config();
        let saved_path = {
            let dir = cfg.screenshots_dir.clone();
            let b64 = image.data.clone();
            let mime = image.mime.clone();
            let max_shots = cfg.max_screenshots;
            let ttl = cfg.screenshot_ttl_secs;
            tokio::task::spawn_blocking(move || {
                ollie_computer::save_screenshot_base64_and_prune(
                    &dir, &b64, &mime, max_shots, ttl,
                )
            })
            .await
            .ok()
            .and_then(|res| res.ok())
        };
        let mut shot_meta = json!({"width": w, "height": h});
        if let Some(path) = saved_path {
            let path_str = path.to_string_lossy().into_owned();
            if let Some(lease) = self.lease {
                lease.update_screenshot(&path_str);
            }
            self.tool
                .provider
                .report_screenshot(&self.ctx.session_id, &path_str);
            shot_meta["path"] = json!(path_str);
        }
        result["screenshot"] = shot_meta;
        if unchanged_streak >= 2 {
            result["unchangedStreak"] = json!(unchanged_streak);
            if mode == CaptureAfter::Screenshot {
                result["hint"] = json!(
                    "Window screenshot is unchanged across consecutive captures. Stop polling screenshots; check window focus or report the current state."
                );
            }
        }
        Ok(image)
    }

    async fn observe(
        &self,
        state: &mut State,
        opts: SnapshotOptions,
        mode: CaptureAfter,
        expected: Option<&WindowInfo>,
    ) -> Result<(Value, Option<WindowImage>)> {
        let win = self.check(opts.window_id, expected).await?;
        let tree = mode != CaptureAfter::Screenshot;
        let pixels = mode != CaptureAfter::Snapshot;
        let mut args = json!({
            "pid": win.pid, "window_id": win.window_id,
            "include_screenshot": pixels, "include_accessibility_tree": tree
        });
        if tree {
            args["tree_format"] = json!("elements");
            args["max_elements"] = json!(opts.clamped_max_elements());
            args["max_depth"] = json!(opts.clamped_max_depth());
            args["timeout_ms"] = json!(opts.clamped_timeout_ms());
        }
        if pixels {
            args["max_image_dimension"] = json!(self.tool.manager.config().clamped_max_dimension());
        }
        let mut data = state.client.call("get_window_state", args).await?;
        if data["pid"] != win.pid || data["window_id"] != win.window_id {
            return Err(STALE.into());
        }
        self.check(Some(win.window_id), Some(&win)).await?;
        state.window = Some(win.clone());
        self.tool
            .manager
            .set_last_target_window(&self.ctx.session_id, Some(win.clone()));
        state.refs.clear();
        state.tree_fingerprint = None;
        state.capture = None;
        let win_json = self.window_json(&win).await;
        let mut result = json!({"driver":"cua","window":win_json});
        let mut ax_quality: Option<&'static str> = None;
        if tree {
            ax_quality = Some(state.tree(&data, &mut result)?);
        }
        let image = if pixels {
            Some(
                self.capture_pixels(state, &win, &mut data, mode, &mut result)
                    .await?,
            )
        } else if ax_quality == Some("opaque_webarea") {
            // Auto-upgrade opaque Electron/WebArea snapshots to an Appshot (AX + screenshot)
            // so the model immediately gets visual coordinates without wasting a round-trip.
            let shot_args = json!({
                "pid": win.pid,
                "window_id": win.window_id,
                "include_screenshot": true,
                "include_accessibility_tree": false,
                "max_image_dimension": self.tool.manager.config().clamped_max_dimension(),
            });
            match state.client.call("get_window_state", shot_args).await {
                Ok(mut shot_data)
                    if shot_data["pid"] == win.pid && shot_data["window_id"] == win.window_id =>
                {
                    match self
                        .capture_pixels(state, &win, &mut shot_data, CaptureAfter::Both, &mut result)
                        .await
                    {
                        Ok(img) => {
                            result["appshot"] = json!(true);
                            result["hint"] = json!(
                                "Opaque AXWebArea detected; bundled a window screenshot (Appshot) so you can target controls by screenshot coordinates."
                            );
                            Some(img)
                        }
                        Err(_) => None,
                    }
                }
                _ => None,
            }
        } else {
            None
        };
        Ok((result, image))
    }
}

fn classify_ax_quality(rows: &[Value]) -> &'static str {
    let mut has_web_area = false;
    let mut editable_inputs = 0usize;
    let mut labeled_interactive = 0usize;
    for row in rows {
        let role = row["role"].as_str().unwrap_or("");
        let label = row["label"].as_str().unwrap_or("").trim();
        if role == "AXWebArea" {
            has_web_area = true;
        }
        if matches!(
            role,
            "AXTextField" | "AXTextArea" | "AXComboBox" | "AXSearchField" | "Edit" | "Document"
        ) {
            editable_inputs += 1;
        } else if !label.is_empty()
            && matches!(
                role,
                "AXButton" | "Button" | "AXLink" | "AXCheckBox" | "AXRadioButton" | "AXPopUpButton"
            )
        {
            labeled_interactive += 1;
        }
    }
    if has_web_area && editable_inputs == 0 && labeled_interactive <= 6 {
        "opaque_webarea"
    } else if rows.len() <= 3 && editable_inputs == 0 && labeled_interactive == 0 {
        "sparse"
    } else {
        "rich"
    }
}

impl State {
    fn tree(&mut self, data: &Value, result: &mut Value) -> Result<&'static str> {
        static GENERATION: AtomicU64 = AtomicU64::new(1);
        let generation = GENERATION.fetch_add(1, Ordering::Relaxed);
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut digest = DefaultHasher::new();
        let mut tree = String::new();
        let mut truncated = data["truncated"] == true;
        let rows = data["elements"]
            .as_array()
            .ok_or("No accessibility tree. Request a window screenshot.")?;
        let quality = classify_ax_quality(rows);
        for (i, row) in rows.iter().enumerate() {
            let role = row["role"].as_str().unwrap_or("unknown");
            let secure = row["is_password"] == true
                || row["is_secure"] == true
                || role.to_ascii_lowercase().contains("secure")
                || role.to_ascii_lowercase().contains("password");
            let token = row["element_token"]
                .as_str()
                .filter(|s| !s.is_empty() && !secure);
            let id = format!("u{generation}_{}", i + 1);
            let label = if secure {
                "[redacted]"
            } else {
                row["label"].as_str().unwrap_or("")
            };
            let value = if secure {
                ""
            } else {
                row["value"].as_str().unwrap_or("")
            };
            let line = format!(
                "[{}] {role} {label:?} {value:?}{}\n",
                if token.is_some() { &id } else { "-" },
                if row["enabled"] == false {
                    " disabled"
                } else {
                    ""
                }
            );
            if tree.len() + line.len() > 10000 {
                truncated = true;
                break;
            }
            // Compare visible semantics, never driver tokens or generated refs.
            (
                role,
                label,
                value,
                row["enabled"].as_bool(),
                row["focused"].as_bool(),
            )
                .hash(&mut digest);
            tree.push_str(&line);
            if let Some(t) = token {
                self.refs.insert(id, t.to_owned());
            }
        }
        if !tree.is_empty() {
            self.tree_fingerprint = Some(digest.finish());
        }
        result["tree"] = json!(tree);
        result["elementCount"] = json!(rows.len());
        result["truncated"] = json!(truncated);
        result["axQuality"] = json!(quality);
        Ok(quality)
    }
}

#[cfg(all(test, unix))]
mod tests;
