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
                "computer_windows" | "computer_status" | "computer_cursor"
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
            "computer_open_app" => "Open or reuse an installed application in the background by exact name (e.g. 飞书). No focus step is required for background actions. Call directly instead of enumerating windows or typing into a launcher. Returns its window and a fresh snapshot by default. Do not relaunch while it starts.",
            "computer_screenshot" => "Capture a single window. Use its pixels once for background input. Refresh before the next coordinate action.",
            "computer_snapshot" => "Read one window's accessibility tree. Use the complete fresh ref for a background action.",
            "computer_focus_window" => "Bring the exact authorized window to the foreground and verify focus. Returns a fresh snapshot by default. Use computer_open_app to open an app directly.",
            "computer_type" => "Insert text in the observed window. For clear=true provide a fresh ref. Verify before submitting with computer_key.",
            "computer_move_drag" => "Hover or drag in the background using the last window screenshot. Drag requires from_x and from_y.",
            "computer_batch" => "Run ordered background steps against the observed window. Stops at the first error. Each screenshot is single-use.",
            "computer_click" => "Click by fresh ref or screenshot coordinates. A refused single click may activate and recheck the window for native recovery. Inspect the returned state before repeating or reporting success.",
            "computer_scroll" => "Background scroll by fresh ref or window screenshot coordinates.",
            "computer_key" => "Send a key chord in the background. Before submitting, verify the recipient and draft. Confirm the outcome in the returned state, never repeat an uncertain submission.",
            _ => return spec,
        }.into();
        let props = &mut spec.input_schema["properties"];
        if let Some(map) = props.as_object_mut() {
            for name in ["display_id", "region", "show_cursor"] {
                map.remove(name);
            }
            if let Some(p) = map.get_mut("ref") {
                p["description"] = json!("Exact current ref from computer_snapshot.");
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
                    "computer_open_app"
                        | "computer_focus_window"
                        | "computer_type"
                        | "computer_click"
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
            "computer_snapshot" | "computer_screenshot"
        );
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
                    let code = state.client.code.as_deref().unwrap_or_else(|| {
                        if error.contains(STALE) {
                            "stale_target"
                        } else if error.contains("focus_not_confirmed") {
                            "focus_not_confirmed"
                        } else {
                            "action_failed"
                        }
                    });
                    let mut failure = serde_json::from_str::<Value>(&error)
                        .ok()
                        .filter(Value::is_object)
                        .unwrap_or_else(|| json!({"error":error}));
                    failure["driver"] = json!("cua");
                    failure["code"] = json!(code);
                    failure["targetWindowId"] = json!(state.window.as_ref().map(|w| w.window_id));
                    failure["safeToRetry"] = json!(false);
                    failure["sessionReset"] = json!(!state.client.healthy);
                    failure["hint"] =
                        json!("Read the exact window again. Do not repeat an unverified action.");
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
        let mut result = json!({"driver":"cua","window":win});
        if tree {
            state.tree(&data, &mut result)?;
        }
        let image = if pixels {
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
            state.capture = Some(Capture {
                width: w,
                height: h,
                id: data["capture_id"].as_str().map(str::to_owned),
                fingerprint: image.fingerprint(),
            });
            result["screenshot"] = json!({"width":w,"height":h});
            Some(image)
        } else {
            None
        };
        Ok((result, image))
    }
}

impl State {
    fn tree(&mut self, data: &Value, result: &mut Value) -> Result<()> {
        static GENERATION: AtomicU64 = AtomicU64::new(1);
        let generation = GENERATION.fetch_add(1, Ordering::Relaxed);
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut digest = DefaultHasher::new();
        let mut tree = String::new();
        let mut truncated = data["truncated"] == true;
        let rows = data["elements"]
            .as_array()
            .ok_or("No accessibility tree. Request a window screenshot.")?;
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
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod tests;
