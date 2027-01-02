//! High-level `ComputerManager` orchestrating safety guards, HiDPI coordinate mapping,
//! HUD hiding during capture, focus restoration after approvals, physical mouse takeover
//! detection, RAII input release, and all 11 Computer-Use tool operations.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};

use crate::capture::{
    clear_screenshots, process_and_save_capture_with_diff, prune_screenshots, screenshot_stats,
    FrameThumb, HudHideGuard, HudVisibilityHook, ScreenshotOutput, ScreenshotStats,
};
use crate::config::{
    CancelFlag, CaptureRegion, ComputerConfig, ComputerScope, DoctorReport, KeyModifier,
    MouseButton, PermissionKind, ScrollDirection, WindowInfo, DEFAULT_DRAG_STEPS,
    DEFAULT_DRAG_STEP_INTERVAL_MS,
};
use crate::coords::ViewportMapping;
use crate::doctor::{probe_doctor_with_backend, request_permission_with_backend};
use crate::error::{ComputerError, ComputerResult};
use crate::guard::{
    normalize_app_identifier, windows_have_same_identity, MouseTakeoverDetector, SafetyGuard,
};
use crate::input::{
    interpolate_points, parse_key_chord, select_all_chord, KeySpec, PressedInputGuard,
};
use crate::platform::{default_platform_backend, PlatformBackend};
use crate::snapshot::{
    build_snapshot_output, normalize_element_ref, AccessibilityNode, SnapshotOptions,
    SnapshotOutput,
};

const MAX_KEY_REPEAT: u32 = 50;
const MAX_SCROLL_AMOUNT: i32 = 50;
const MIN_WAIT_MS: u64 = 100;
const MAX_WAIT_MS: u64 = 15_000;
const WAIT_POLL_INTERVAL_MS: u64 = 100;

/// Default inter-step delay (ms) for [`ComputerManager::execute_batch`].
pub const DEFAULT_BATCH_DELAY_MS: u64 = 60;
/// Maximum allowed inter-step delay (ms) for [`ComputerManager::execute_batch`].
pub const MAX_BATCH_DELAY_MS: u64 = 2_000;
/// Maximum number of steps permitted in a single [`ComputerManager::execute_batch`] call.
pub const MAX_BATCH_STEPS: usize = 25;

/// Hook implemented by the desktop host (e.g., Tauri) to display a transient visual click ripple
/// at the logical OS coordinates where Computer-Use performs a click.
pub trait ClickFeedbackHook: Send + Sync {
    fn on_click(&self, logical_x: i32, logical_y: i32, button: MouseButton, clicks: u8);
}

/// Options for [`ComputerManager::screenshot`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotOptions {
    pub window_id: Option<u32>,
    pub display_id: Option<u32>,
    pub region: Option<CaptureRegion>,
    #[serde(default)]
    pub show_cursor: bool,
}

/// Options for [`ComputerManager::click`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClickOptions {
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default, alias = "ref", alias = "element_ref")]
    pub element_ref: Option<String>,
    #[serde(default, alias = "window_id")]
    pub window_id: Option<u32>,
    #[serde(default)]
    pub button: MouseButton,
    #[serde(default = "default_clicks")]
    pub clicks: u8,
    #[serde(default)]
    pub modifiers: Vec<KeyModifier>,
}

impl Default for ClickOptions {
    fn default() -> Self {
        Self {
            x: None,
            y: None,
            element_ref: None,
            window_id: None,
            button: MouseButton::Left,
            clicks: default_clicks(),
            modifiers: Vec::new(),
        }
    }
}

fn default_clicks() -> u8 {
    1
}

/// Motion kind for [`ComputerManager::move_drag`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MoveDragAction {
    #[default]
    Move,
    Drag,
}

/// Options for [`ComputerManager::move_drag`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveDragOptions {
    pub action: MoveDragAction,
    pub from_x: Option<f64>,
    pub from_y: Option<f64>,
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub button: MouseButton,
    pub steps: Option<u32>,
    pub step_interval_ms: Option<u64>,
}

/// Options for [`ComputerManager::scroll`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrollOptions {
    pub direction: ScrollDirection,
    #[serde(default = "default_scroll_amount")]
    pub amount: i32,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default, alias = "ref", alias = "element_ref")]
    pub element_ref: Option<String>,
}

fn default_scroll_amount() -> i32 {
    3
}

/// Options for [`ComputerManager::type_text`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeTextOptions {
    pub text: String,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default, alias = "ref", alias = "element_ref")]
    pub element_ref: Option<String>,
    #[serde(default, alias = "window_id")]
    pub window_id: Option<u32>,
    #[serde(default)]
    pub clear: bool,
    #[serde(default)]
    pub submit: bool,
}

/// Options for [`ComputerManager::wait`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitOptions {
    pub duration_ms: Option<u64>,
    pub window_title: Option<String>,
    pub timeout_ms: Option<u64>,
}

fn default_batch_delay_ms() -> u64 {
    DEFAULT_BATCH_DELAY_MS
}

fn default_key_repeat() -> u32 {
    1
}

/// Single step in a sequential [`ComputerManager::execute_batch`] call.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum BatchStep {
    #[serde(rename_all = "camelCase")]
    FocusWindow {
        #[serde(default, alias = "window_id")]
        window_id: Option<u32>,
        #[serde(default)]
        app: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Click {
        #[serde(default)]
        x: Option<f64>,
        #[serde(default)]
        y: Option<f64>,
        #[serde(default, alias = "ref", alias = "element_ref")]
        element_ref: Option<String>,
        #[serde(default, alias = "window_id")]
        window_id: Option<u32>,
        #[serde(default)]
        button: MouseButton,
        #[serde(default = "default_clicks")]
        clicks: u8,
        #[serde(default)]
        modifiers: Vec<KeyModifier>,
    },
    #[serde(rename_all = "camelCase")]
    MoveDrag {
        #[serde(default)]
        mode: MoveDragAction,
        #[serde(default, alias = "from_x")]
        from_x: Option<f64>,
        #[serde(default, alias = "from_y")]
        from_y: Option<f64>,
        x: f64,
        y: f64,
        #[serde(default)]
        button: MouseButton,
        #[serde(default)]
        steps: Option<u32>,
        #[serde(default, alias = "step_interval_ms")]
        step_interval_ms: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Scroll {
        direction: ScrollDirection,
        #[serde(default = "default_scroll_amount")]
        amount: i32,
        #[serde(default)]
        x: Option<f64>,
        #[serde(default)]
        y: Option<f64>,
        #[serde(default, alias = "ref", alias = "element_ref")]
        element_ref: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    TypeText {
        text: String,
        #[serde(default)]
        x: Option<f64>,
        #[serde(default)]
        y: Option<f64>,
        #[serde(default, alias = "ref", alias = "element_ref")]
        element_ref: Option<String>,
        #[serde(default, alias = "window_id")]
        window_id: Option<u32>,
        #[serde(default)]
        clear: bool,
        #[serde(default)]
        submit: bool,
    },
    #[serde(rename_all = "camelCase")]
    PressKey {
        key: String,
        #[serde(default = "default_key_repeat")]
        repeat: u32,
    },
    #[serde(rename_all = "camelCase")]
    Wait {
        #[serde(default, alias = "duration_ms")]
        duration_ms: Option<u64>,
        #[serde(default, alias = "window_title")]
        window_title: Option<String>,
        #[serde(default, alias = "timeout_ms")]
        timeout_ms: Option<u64>,
    },
}

impl BatchStep {
    /// Short snake_case action label for logging and step results.
    pub fn action_name(&self) -> &'static str {
        match self {
            Self::FocusWindow { .. } => "focus_window",
            Self::Click { .. } => "click",
            Self::MoveDrag { .. } => "move_drag",
            Self::Scroll { .. } => "scroll",
            Self::TypeText { .. } => "type_text",
            Self::PressKey { .. } => "press_key",
            Self::Wait { .. } => "wait",
        }
    }
}

/// Options for [`ComputerManager::execute_batch`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchOptions {
    pub steps: Vec<BatchStep>,
    #[serde(default = "default_batch_delay_ms", alias = "delay_ms")]
    pub delay_ms: u64,
}

impl Default for BatchOptions {
    fn default() -> Self {
        Self {
            steps: Vec::new(),
            delay_ms: DEFAULT_BATCH_DELAY_MS,
        }
    }
}

impl BatchOptions {
    /// Returns `delay_ms` clamped to `0..=2000`.
    pub fn clamped_delay_ms(&self) -> u64 {
        self.delay_ms.min(MAX_BATCH_DELAY_MS)
    }
}

/// Per-step outcome recorded inside [`BatchResult`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchStepResult {
    pub index: usize,
    pub action: String,
    pub ok: bool,
    pub summary: String,
    pub error: Option<String>,
}

/// Aggregated result returned by [`ComputerManager::execute_batch`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchResult {
    pub completed_steps: usize,
    pub total_steps: usize,
    pub aborted: bool,
    pub error: Option<String>,
    pub steps: Vec<BatchStepResult>,
    pub target_window_id: Option<u32>,
    pub target_app: Option<String>,
    pub target_window_title: Option<String>,
}

/// Combined response for `computer_status`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerStatusReport {
    pub doctor: DoctorReport,
    pub scope: ComputerScope,
    pub allow_terminal_apps: bool,
    pub allow_password_managers: bool,
    pub custom_blocked_apps: Vec<String>,
    pub max_screenshot_dimension: u32,
}

/// Response for `computer_cursor`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorPosition {
    pub logical_x: i32,
    pub logical_y: i32,
    pub image_x: Option<f64>,
    pub image_y: Option<f64>,
    pub viewport: Option<ViewportMapping>,
}

/// Result returned by pointer actions (`click`, `move_drag`, `scroll`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionPointResult {
    pub logical_x: i32,
    pub logical_y: i32,
    pub target_app: Option<String>,
    pub target_window_title: Option<String>,
    pub target_window_id: Option<u32>,
    #[serde(default, skip_serializing)]
    pub target_pid: Option<u32>,
    #[serde(default)]
    pub used_ax_action: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focus_warning: Option<String>,
}

/// Result returned by `type_text`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeResult {
    pub char_count: usize,
    pub cleared: bool,
    pub submitted: bool,
    pub target_app: Option<String>,
    pub target_window_title: Option<String>,
    pub target_window_id: Option<u32>,
    #[serde(default, skip_serializing)]
    pub target_pid: Option<u32>,
    #[serde(default)]
    pub used_ax_action: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focused_element_role: Option<String>,
}

/// Result returned by `press_key`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyResult {
    pub key: String,
    pub repeat: u32,
    pub target_app: Option<String>,
    pub target_window_title: Option<String>,
    pub target_window_id: Option<u32>,
    #[serde(default, skip_serializing)]
    pub target_pid: Option<u32>,
}

/// Result returned by `wait`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitResult {
    pub elapsed_ms: u64,
    pub matched_window: Option<WindowInfo>,
}

#[derive(Debug, Clone)]
struct SessionState {
    viewport: Option<ViewportMapping>,
    last_target_window: Option<WindowInfo>,
    takeover: MouseTakeoverDetector,
    last_snapshot_elements: HashMap<String, (WindowInfo, AccessibilityNode)>,
    last_frame: Option<(Option<u32>, FrameThumb, u32)>,
}

impl SessionState {
    fn new(threshold_px: f64) -> Self {
        Self {
            viewport: None,
            last_target_window: None,
            takeover: MouseTakeoverDetector::new(threshold_px),
            last_snapshot_elements: HashMap::new(),
            last_frame: None,
        }
    }
}

/// High-level desktop automation manager.
///
/// Thread-safe and designed to be shared across concurrent read-only observers and
/// lease-serialized interactive turns in `ollie-engine`.
pub struct ComputerManager {
    config: RwLock<ComputerConfig>,
    backend: Arc<dyn PlatformBackend>,
    hud_hook: RwLock<Option<Arc<dyn HudVisibilityHook>>>,
    click_feedback_hook: RwLock<Option<Arc<dyn ClickFeedbackHook>>>,
    sessions: Mutex<HashMap<String, SessionState>>,
}

impl ComputerManager {
    /// Construct a `ComputerManager` backed by the native platform driver for the current OS.
    pub fn new(config: ComputerConfig) -> Self {
        Self::with_backend(config, default_platform_backend())
    }

    /// Construct a `ComputerManager` with a custom [`PlatformBackend`] (e.g., [`crate::platform::MockPlatformBackend`]).
    pub fn with_backend(config: ComputerConfig, backend: Arc<dyn PlatformBackend>) -> Self {
        Self {
            config: RwLock::new(config),
            backend,
            hud_hook: RwLock::new(None),
            click_feedback_hook: RwLock::new(None),
            sessions: Mutex::new(HashMap::new()),
        }
    }

    /// Register or replace the optional HUD visibility hook invoked around screenshot capture.
    pub fn set_hud_hook(&self, hook: Option<Arc<dyn HudVisibilityHook>>) {
        *self.hud_hook.write() = hook;
    }

    /// Register or replace the optional click visual feedback hook invoked when clicks fire.
    pub fn set_click_feedback_hook(&self, hook: Option<Arc<dyn ClickFeedbackHook>>) {
        *self.click_feedback_hook.write() = hook;
    }

    /// Snapshot current configuration.
    pub fn config(&self) -> ComputerConfig {
        self.config.read().clone()
    }

    /// Hot-update runtime configuration (e.g., when user toggles settings in Ollie).
    pub fn update_config(&self, config: ComputerConfig) {
        let threshold = config.effective_takeover_threshold();
        *self.config.write() = config;
        let mut sessions = self.sessions.lock();
        for st in sessions.values_mut() {
            st.takeover.set_threshold(threshold);
        }
    }

    /// Borrow the underlying [`PlatformBackend`].
    pub fn backend(&self) -> &Arc<dyn PlatformBackend> {
        &self.backend
    }

    /// Clear all per-session state (viewport mapping, last target window, mouse takeover baseline).
    pub fn reset_session(&self, session_id: &str) {
        self.sessions.lock().remove(session_id);
    }

    /// A driver switch invalidates all previously observed viewports and element refs.
    pub fn reset_sessions(&self) {
        self.sessions.lock().clear();
    }

    /// Reset only the physical mouse takeover baseline for `session_id`
    /// (call when starting a new turn or right after a user approves an interactive card).
    pub fn reset_takeover(&self, session_id: &str) {
        if let Some(st) = self.sessions.lock().get_mut(session_id) {
            st.takeover.reset();
        }
    }

    /// Inspect the last recorded [`ViewportMapping`] for `session_id`.
    pub fn last_viewport(&self, session_id: &str) -> Option<ViewportMapping> {
        self.sessions
            .lock()
            .get(session_id)
            .and_then(|s| s.viewport.clone())
    }

    /// Inspect the last successfully targeted window for `session_id`.
    pub fn last_target_window(&self, session_id: &str) -> Option<WindowInfo> {
        self.sessions
            .lock()
            .get(session_id)
            .and_then(|s| s.last_target_window.clone())
    }

    /// Inspect the last successfully targeted window ID for `session_id`.
    pub fn last_target_window_id(&self, session_id: &str) -> Option<u32> {
        self.sessions
            .lock()
            .get(session_id)
            .and_then(|s| s.last_target_window.as_ref().map(|w| w.window_id))
    }

    /// Look up a cached accessibility snapshot element by `element_ref` (e.g., `"u1"`) for `session_id`.
    pub fn resolve_snapshot_element(
        &self,
        session_id: &str,
        element_ref: &str,
    ) -> Option<(WindowInfo, AccessibilityNode)> {
        let key = normalize_element_ref(element_ref);
        self.sessions
            .lock()
            .get(session_id)
            .and_then(|s| s.last_snapshot_elements.get(&key).cloned())
    }

    /// Manually record or clear the last target window for `session_id`.
    pub fn set_last_target_window(&self, session_id: &str, window: Option<WindowInfo>) {
        let threshold = self.config.read().effective_takeover_threshold();
        let mut sessions = self.sessions.lock();
        let st = sessions
            .entry(session_id.to_string())
            .or_insert_with(|| SessionState::new(threshold));
        st.last_target_window = window;
    }

    /// Non-intrusive health and permission diagnostic probe.
    pub fn probe_doctor(&self) -> DoctorReport {
        let cfg = self.config();
        probe_doctor_with_backend(&cfg, self.backend.as_ref())
    }

    /// Trigger an OS permission prompt (only call from explicit user action in Settings).
    pub fn request_permission(&self, kind: PermissionKind) -> ComputerResult<DoctorReport> {
        let cfg = self.config();
        request_permission_with_backend(&cfg, self.backend.as_ref(), kind)
    }

    /// Delete all cached screenshots in `config.screenshots_dir`.
    pub fn clear_screenshots(&self) -> ComputerResult<usize> {
        let dir = self.config.read().screenshots_dir.clone();
        clear_screenshots(&dir)
    }

    /// Prune expired/excess screenshots according to `max_screenshots` and `screenshot_ttl_secs`.
    pub fn prune_screenshots(&self) -> ComputerResult<usize> {
        let cfg = self.config();
        prune_screenshots(
            &cfg.screenshots_dir,
            cfg.max_screenshots,
            cfg.screenshot_ttl_secs,
        )
    }

    /// Compute current on-disk screenshot count and total bytes.
    pub fn screenshot_stats(&self) -> ScreenshotStats {
        let dir = self.config.read().screenshots_dir.clone();
        screenshot_stats(&dir)
    }

    /// `computer_status`: return doctor report, active scope, and denylist settings summary.
    pub fn status(&self, scope: &ComputerScope) -> ComputerStatusReport {
        let cfg = self.config();
        let doctor = probe_doctor_with_backend(&cfg, self.backend.as_ref());
        ComputerStatusReport {
            doctor,
            scope: scope.clone(),
            allow_terminal_apps: cfg.allow_terminal_apps,
            allow_password_managers: cfg.allow_password_managers,
            custom_blocked_apps: cfg.custom_blocked_apps.clone(),
            max_screenshot_dimension: cfg.clamped_max_dimension(),
        }
    }

    /// `computer_windows`: list visible windows annotated with `blocked_reason`,
    /// filtered by active session `scope`, optional `app_filter`, and `include_blocked`.
    pub fn list_windows(
        &self,
        scope: &ComputerScope,
        app_filter: Option<&str>,
        include_blocked: bool,
    ) -> ComputerResult<Vec<WindowInfo>> {
        let cfg = self.config();
        list_windows_with_backend(self.backend.as_ref(), &cfg, scope, app_filter, include_blocked)
    }

    /// `computer_screenshot`: capture target window or display, hide HUD pill during sampling,
    /// downscale preserving aspect ratio, optionally draw cursor crosshair, encode JPEG, persist
    /// with ring-buffer + 24h TTL cleanup, and record [`ViewportMapping`] for `session_id`.
    pub fn screenshot(
        &self,
        session_id: &str,
        scope: &ComputerScope,
        opts: ScreenshotOptions,
    ) -> ComputerResult<ScreenshotOutput> {
        let cfg = self.config();
        let guard = SafetyGuard::from_config(&cfg);

        if matches!(scope, ComputerScope::Paused) {
            return Err(ComputerError::ScopeViolation {
                detail: "Computer-Use is paused for this conversation.".to_string(),
            });
        }

        let effective_window_id = match scope {
            ComputerScope::FullDesktop => opts.window_id,
            ComputerScope::LockedWindow { window_id, .. } => {
                if let Some(requested) = opts.window_id {
                    if requested != *window_id {
                        return Err(ComputerError::ScopeViolation {
                            detail: format!(
                                "Session is locked to window #{window_id}; cannot capture window #{requested}."
                            ),
                        });
                    }
                }
                Some(*window_id)
            }
            ComputerScope::LockedApp { app_name } => {
                let windows = self.backend.list_windows()?;
                if let Some(requested) = opts.window_id {
                    let target = windows
                        .iter()
                        .find(|w| w.window_id == requested)
                        .ok_or_else(|| {
                            ComputerError::WindowNotFound(format!("window #{requested}"))
                        })?;
                    guard.check_scope(Some(target), scope)?;
                    Some(requested)
                } else {
                    let matching = windows
                        .iter()
                        .find(|w| {
                            !w.is_minimized
                                && guard.window_matches_scope(w, scope)
                                && guard.classify_window(w).is_none()
                        })
                        .ok_or_else(|| {
                            ComputerError::WindowNotFound(format!(
                                "No visible window found for locked application '{app_name}'"
                            ))
                        })?;
                    Some(matching.window_id)
                }
            }
            ComputerScope::Paused => unreachable!("checked above"),
        };

        // Safety check when targeting a specific window
        if let Some(wid) = effective_window_id {
            let windows = self.backend.list_windows()?;
            let win = windows
                .iter()
                .find(|w| w.window_id == wid)
                .ok_or_else(|| ComputerError::WindowNotFound(format!("window #{wid}")))?;
            guard.check_window(win)?;
            guard.check_scope(Some(win), scope)?;
        }

        let hud_hook = self.hud_hook.read().clone();
        let raw = {
            let _hud_guard = HudHideGuard::enter(hud_hook.as_deref());
            if let Some(wid) = effective_window_id {
                self.backend.capture_window(wid)?
            } else {
                self.backend.capture_display(opts.display_id, opts.region)?
            }
        };

        let cursor_logical = if opts.show_cursor {
            self.backend.cursor_position().ok()
        } else {
            None
        };

        let (prev_thumb, prev_streak) = {
            let sessions = self.sessions.lock();
            sessions
                .get(session_id)
                .and_then(|s| s.last_frame.as_ref())
                .filter(|(wid, _, _)| *wid == effective_window_id)
                .map(|(_, thumb, streak)| (Some(thumb.clone()), *streak))
                .unwrap_or((None, 0))
        };

        let (output, thumb) = process_and_save_capture_with_diff(
            raw,
            cfg.clamped_max_dimension(),
            cursor_logical,
            &cfg.screenshots_dir,
            cfg.max_screenshots,
            cfg.screenshot_ttl_secs,
            prev_thumb.as_ref(),
            prev_streak,
        )?;
        let next_streak = output
            .diff
            .as_ref()
            .map(|d| d.unchanged_streak)
            .unwrap_or(1);

        let threshold = cfg.effective_takeover_threshold();
        let mut sessions = self.sessions.lock();
        let st = sessions
            .entry(session_id.to_string())
            .or_insert_with(|| SessionState::new(threshold));
        st.viewport = Some(output.viewport.clone());
        st.last_frame = Some((effective_window_id, thumb, next_streak));

        Ok(output)
    }

    /// `computer_snapshot`: extract a compact native OS Accessibility Tree (macOS `AXUIElement` /
    /// Windows `UIAutomation`) for the target window, enforcing `SafetyGuard` + `scope` + strict
    /// password-field redaction, assigning `[u1]..[uN]` refs cached for subsequent ref-based actions.
    pub fn snapshot(
        &self,
        session_id: &str,
        scope: &ComputerScope,
        opts: SnapshotOptions,
    ) -> ComputerResult<SnapshotOutput> {
        if matches!(scope, ComputerScope::Paused) {
            return Err(ComputerError::ScopeViolation {
                detail: "Computer-Use is paused for this conversation.".to_string(),
            });
        }
        self.ensure_accessibility()?;

        let cfg = self.config();
        let guard = SafetyGuard::from_config(&cfg);
        let target = self.resolve_snapshot_target_window(session_id, &guard, scope, opts.window_id)?;

        guard.check_window(&target)?;
        guard.check_scope(Some(&target), scope)?;

        let start = Instant::now();
        let raw_nodes = self.backend.capture_accessibility_tree(&target, &opts)?;
        let elapsed_ms = start.elapsed().as_millis() as u64;
        let mut output = build_snapshot_output(target.clone(), raw_nodes, &opts, elapsed_ms);

        // Adaptive deepening for deeply nested Electron/Chromium trees: when traversal ran at
        // default depth (>= 16) and came back shallow/without editable controls while timeout
        // budget remains, re-traverse once at MAX_SNAPSHOT_MAX_DEPTH (24).
        let has_editable = output.elements.iter().any(|e| {
            matches!(
                e.role.as_str(),
                "textfield" | "textarea" | "combobox" | "secure_textfield"
            )
        });
        let budget_ms = opts.clamped_timeout_ms();
        let should_deepen = opts.max_depth >= crate::snapshot::DEFAULT_SNAPSHOT_MAX_DEPTH
            && opts.max_depth < crate::snapshot::MAX_SNAPSHOT_MAX_DEPTH
            && !output.truncated
            && (output.elements.len() <= 15 || !has_editable)
            && elapsed_ms.saturating_add(150) < budget_ms;
        if should_deepen {
            let deep_opts = SnapshotOptions {
                max_depth: crate::snapshot::MAX_SNAPSHOT_MAX_DEPTH,
                timeout_ms: budget_ms
                    .saturating_sub(elapsed_ms)
                    .max(crate::snapshot::MIN_SNAPSHOT_TIMEOUT_MS),
                ..opts.clone()
            };
            if let Ok(deep_nodes) = self.backend.capture_accessibility_tree(&target, &deep_opts) {
                let total_ms = start.elapsed().as_millis() as u64;
                let deep_output =
                    build_snapshot_output(target.clone(), deep_nodes, &deep_opts, total_ms);
                if deep_output.elements.len() > output.elements.len() {
                    output = deep_output;
                }
            }
        }

        let mut ref_map = HashMap::with_capacity(output.elements.len());
        for elem in &output.elements {
            ref_map.insert(
                normalize_element_ref(&elem.ref_id),
                (target.clone(), elem.to_node()),
            );
        }

        let threshold = cfg.effective_takeover_threshold();
        let mut sessions = self.sessions.lock();
        let st = sessions
            .entry(session_id.to_string())
            .or_insert_with(|| SessionState::new(threshold));
        st.last_snapshot_elements = ref_map;
        st.last_target_window = Some(target);

        Ok(output)
    }

    /// `computer_cursor`: return cursor position in OS logical coordinates and
    /// mapped screenshot canvas coordinates (if a viewport has been captured for `session_id`).
    pub fn cursor(&self, session_id: &str) -> ComputerResult<CursorPosition> {
        let (logical_x, logical_y) = self.backend.cursor_position()?;
        let viewport = self.last_viewport(session_id);
        let mapped = viewport
            .as_ref()
            .and_then(|vp| vp.logical_to_image(logical_x, logical_y));
        Ok(CursorPosition {
            logical_x,
            logical_y,
            image_x: mapped.map(|(x, _)| x),
            image_y: mapped.map(|(_, y)| y),
            viewport,
        })
    }

    /// `computer_focus_window`: validate safety, scope, and UIPI, bring window to front,
    /// and record it as `last_target_window` for post-approval focus restoration.
    pub fn focus_window(
        &self,
        session_id: &str,
        scope: &ComputerScope,
        window_id: Option<u32>,
        app: Option<&str>,
    ) -> ComputerResult<WindowInfo> {
        let target = self.resolve_focus_target(scope, window_id, app)?;
        self.backend.focus_window(&target)?;
        let refreshed = self
            .backend
            .list_windows()
            .ok()
            .and_then(|ws| ws.into_iter().find(|w| w.window_id == target.window_id))
            .unwrap_or(target);
        self.set_last_target_window(session_id, Some(refreshed.clone()));
        Ok(refreshed)
    }

    /// Resolve and check a window without changing keyboard focus.
    pub fn resolve_focus_target(
        &self,
        scope: &ComputerScope,
        window_id: Option<u32>,
        app: Option<&str>,
    ) -> ComputerResult<WindowInfo> {
        if window_id.is_none() && app.map(str::trim).unwrap_or("").is_empty() {
            return Err(ComputerError::InvalidArgument(
                "focus_window requires either 'window_id' or 'app'".to_string(),
            ));
        }

        let cfg = self.config();
        let guard = SafetyGuard::from_config(&cfg);
        let windows = self.backend.list_windows()?;

        let target = if let Some(wid) = window_id {
            windows
                .into_iter()
                .find(|w| w.window_id == wid)
                .ok_or_else(|| ComputerError::WindowNotFound(format!("window #{wid}")))?
        } else {
            let needle = normalize_app_identifier(app.unwrap_or(""));
            let needle_raw = app.unwrap_or("").trim().to_ascii_lowercase();
            windows
                .into_iter()
                .enumerate()
                .filter(|(_, w)| {
                    !w.is_minimized
                        && (normalize_app_identifier(&w.app_name) == needle
                            || normalize_app_identifier(&w.process_name) == needle
                            || w.app_name.to_ascii_lowercase().contains(&needle_raw)
                            || w.title.to_ascii_lowercase().contains(&needle_raw))
                })
                .max_by(|(idx_a, a), (idx_b, b)| {
                    focus_window_match_rank(a, &needle)
                        .cmp(&focus_window_match_rank(b, &needle))
                        .then_with(|| idx_b.cmp(idx_a))
                })
                .map(|(_, w)| w)
                .ok_or_else(|| {
                    ComputerError::WindowNotFound(format!(
                        "No visible window matching '{}'",
                        app.unwrap_or("")
                    ))
                })?
        };

        guard.check_window(&target)?;
        guard.check_scope(Some(&target), scope)?;
        self.check_uipi(&target)?;

        Ok(target)
    }

    /// The sidecar only receives exact, live, host-authorized windows.
    pub fn driver_window(
        &self,
        session_id: &str,
        scope: &ComputerScope,
        requested: Option<u32>,
    ) -> ComputerResult<WindowInfo> {
        let guard = SafetyGuard::from_config(&self.config());
        let target = self.resolve_snapshot_target_window(session_id, &guard, scope, requested)?;
        guard.check_window(&target)?;
        guard.check_scope(Some(&target), scope)?;
        self.check_uipi(&target)?;
        Ok(target)
    }

    /// One foreground click after a proven non-dispatch. The caller must
    /// already have re-read the same image. Revalidate immediately at delivery.
    pub fn recover_driver_click(
        &self,
        id: &str,
        scope: &ComputerScope,
        expected: &WindowInfo,
        point: (i32, i32),
        stopped: impl Fn() -> bool,
    ) -> ComputerResult<()> {
        self.ensure_accessibility()?;
        let (x, y) = point;
        let live = self.driver_window(id, scope, Some(expected.window_id))?;
        let frontmost = self.backend.frontmost_window()?;
        let same_live = windows_have_same_identity(&live, expected)
            && live.title == expected.title
            && (live.x, live.y, live.width, live.height)
                == (expected.x, expected.y, expected.width, expected.height)
            && !live.is_minimized;
        let frontmost_matches = frontmost
            .as_ref()
            .is_some_and(|fg| windows_have_same_identity(fg, &live) && fg.is_focused && !fg.is_minimized);
        if !same_live
            || !live.is_focused
            || !live.contains_point(x, y)
            || !self.backend.recovery_point_matches(&live, x, y)?
            || !frontmost_matches
        {
            return Err(ComputerError::ScopeViolation {
                detail: "Cannot confirm the exact foreground window at the requested point.".into(),
            });
        }
        self.check_mouse_takeover(id)?;
        if stopped() {
            return Err(ComputerError::Cancelled("Desktop control stopped".into()));
        }
        self.backend.mouse_click(x, y, MouseButton::Left, 1)?;
        self.record_synthetic_mouse(id, x, y);
        self.notify_click_feedback(x, y, MouseButton::Left, 1);
        Ok(())
    }

    /// `computer_click`: click either a snapshot `element_ref` (attempting silent AX/UIA `AXPress`
    /// / `Invoke` first for simple left single clicks, transparently falling back to physical click
    /// at element center) or mapped screenshot `(x, y)` coordinates, enforcing safety/scope/UIPI,
    /// focus restoration, physical mouse takeover detection, click feedback hook, and RAII modifier release.
    pub fn click(
        &self,
        session_id: &str,
        scope: &ComputerScope,
        opts: ClickOptions,
    ) -> ComputerResult<ActionPointResult> {
        if !(1..=3).contains(&opts.clicks) {
            return Err(ComputerError::InvalidArgument(format!(
                "clicks must be 1, 2, or 3 (got {})",
                opts.clicks
            )));
        }

        self.ensure_accessibility()?;

        let cfg = self.config();
        let guard = SafetyGuard::from_config(&cfg);

        if let Some(ref_str) = opts
            .element_ref
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let (live_win, node) =
                self.lookup_and_validate_ref(session_id, ref_str, &guard, scope)?;
            if let Some(wid) = opts.window_id {
                if wid != live_win.window_id {
                    return Err(ComputerError::InvalidArgument(format!(
                        "element_ref '{ref_str}' belongs to window #{}, not requested window #{wid}",
                        live_win.window_id
                    )));
                }
            }

            let (cx, cy) = node.center_point();
            let can_try_silent_ax = opts.button == MouseButton::Left
                && opts.clicks == 1
                && opts.modifiers.is_empty();

            if can_try_silent_ax && self.backend.ax_perform_click(&live_win, &node)? {
                self.notify_click_feedback(cx, cy, opts.button, opts.clicks);
                self.set_last_target_window(session_id, Some(live_win.clone()));
                return Ok(ActionPointResult {
                    logical_x: cx,
                    logical_y: cy,
                    target_app: Some(live_win.app_name),
                    target_window_title: Some(live_win.title),
                    target_window_id: Some(live_win.window_id),
                    target_pid: Some(live_win.pid),
                    used_ax_action: true,
                    focus_warning: None,
                });
            }

            // Transparent physical click fallback at element center (cx, cy)
            self.check_mouse_takeover(session_id)?;
            if !live_win.contains_point(cx, cy) {
                return Err(ComputerError::OutOfBounds {
                    x: f64::from(cx),
                    y: f64::from(cy),
                    width: live_win.width,
                    height: live_win.height,
                });
            }
            let needs_focus = !live_win.is_focused
                || self
                    .backend
                    .window_at_point(cx, cy)
                    .ok()
                    .flatten()
                    .is_some_and(|hit| hit.pid != live_win.pid);
            if needs_focus {
                self.backend.focus_window(&live_win)?;
            }
            let target_win = self.validate_and_prepare_point_target(
                &guard,
                scope,
                cx,
                cy,
                Some(live_win.window_id),
            )?;
            if let Some(ref actual) = target_win {
                if actual.pid != live_win.pid {
                    return Err(ComputerError::TargetOccluded {
                        expected_app: live_win.app_name.clone(),
                        expected_window_id: live_win.window_id,
                        occluding_app: actual.app_name.clone(),
                        occluding_window_id: actual.window_id,
                    });
                }
            }

            self.notify_click_feedback(cx, cy, opts.button, opts.clicks);
            let mut input_guard = PressedInputGuard::new(self.backend.as_ref());
            for modifier in &opts.modifiers {
                input_guard.press_modifier(*modifier)?;
            }
            self.backend
                .mouse_click(cx, cy, opts.button, opts.clicks)?;
            input_guard.release_all();

            self.record_synthetic_mouse(session_id, cx, cy);
            let resolved_win = target_win.unwrap_or(live_win);
            self.set_last_target_window(session_id, Some(resolved_win.clone()));

            return Ok(ActionPointResult {
                logical_x: cx,
                logical_y: cy,
                target_app: Some(resolved_win.app_name),
                target_window_title: Some(resolved_win.title),
                target_window_id: Some(resolved_win.window_id),
                target_pid: Some(resolved_win.pid),
                used_ax_action: false,
                focus_warning: None,
            });
        }

        let (ix, iy) = match (opts.x, opts.y) {
            (Some(x), Some(y)) => (x, y),
            _ => {
                return Err(ComputerError::InvalidArgument(
                    "click requires either 'element_ref' or both 'x' and 'y'".to_string(),
                ));
            }
        };

        self.check_mouse_takeover(session_id)?;
        let (lx, ly) = self.map_image_point(session_id, ix, iy)?;
        let prev_target = self.last_target_window(session_id);

        // Bind coordinates to either the explicit `window_id` OR the window-scoped viewport they
        // were measured from. Never blindly click/type into a third-party app (e.g. an IDE) that
        // happened to cover a window-scoped screenshot!
        let bound_window_id = opts
            .window_id
            .or_else(|| self.last_viewport(session_id).and_then(|vp| vp.window_id));
        let bound_window = if let Some(wid) = bound_window_id {
            let windows = self.backend.list_windows()?;
            let expected = windows
                .into_iter()
                .find(|w| w.window_id == wid && !w.is_minimized)
                .ok_or_else(|| ComputerError::WindowNotFound(format!("window #{wid}")))?;
            guard.check_window(&expected)?;
            guard.check_scope(Some(&expected), scope)?;
            self.check_uipi(&expected)?;

            let needs_focus = !expected.is_focused
                || self
                    .backend
                    .window_at_point(lx, ly)
                    .ok()
                    .flatten()
                    .is_some_and(|hit| hit.pid != expected.pid);
            if needs_focus {
                self.backend.focus_window(&expected)?;
            }
            Some(expected)
        } else {
            None
        };

        let target_win =
            self.validate_and_prepare_point_target(&guard, scope, lx, ly, bound_window_id)?;

        if let (Some(ref expected), Some(ref actual)) = (&bound_window, &target_win) {
            if actual.pid != expected.pid {
                return Err(ComputerError::TargetOccluded {
                    expected_app: expected.app_name.clone(),
                    expected_window_id: expected.window_id,
                    occluding_app: actual.app_name.clone(),
                    occluding_window_id: actual.window_id,
                });
            }
        }

        self.notify_click_feedback(lx, ly, opts.button, opts.clicks);
        let mut input_guard = PressedInputGuard::new(self.backend.as_ref());
        for modifier in &opts.modifiers {
            input_guard.press_modifier(*modifier)?;
        }
        self.backend
            .mouse_click(lx, ly, opts.button, opts.clicks)?;
        input_guard.release_all();

        self.record_synthetic_mouse(session_id, lx, ly);
        let focus_warning = if opts.window_id.is_none() {
            match (prev_target.as_ref(), target_win.as_ref()) {
                (Some(prev), Some(hit))
                    if hit.pid != prev.pid
                        && canonical_app_filter_alias(&hit.app_name)
                            != canonical_app_filter_alias(&prev.app_name) =>
                {
                    Some(format!(
                        "Clicked '{}' (window #{}) instead of previous target '{}' (window #{}). Pass window_id={} or call ollie_tool_computer_focus_window first if you intended to target '{}'.",
                        hit.app_name, hit.window_id, prev.app_name, prev.window_id, prev.window_id, prev.app_name
                    ))
                }
                _ => None,
            }
        } else {
            None
        };
        if let Some(ref win) = target_win {
            self.set_last_target_window(session_id, Some(win.clone()));
        }

        Ok(ActionPointResult {
            logical_x: lx,
            logical_y: ly,
            target_app: target_win.as_ref().map(|w| w.app_name.clone()),
            target_window_title: target_win.as_ref().map(|w| w.title.clone()),
            target_window_id: target_win.as_ref().map(|w| w.window_id),
            target_pid: target_win.as_ref().map(|w| w.pid),
            used_ax_action: false,
            focus_warning,
        })
    }

    /// `computer_move_drag`: move cursor or perform smoothly interpolated drag (`steps` default 12,
    /// `8ms` interval), checking cancellation and physical mouse takeover between every step and
    /// guaranteeing mouse button release via [`PressedInputGuard`].
    pub fn move_drag(
        &self,
        session_id: &str,
        scope: &ComputerScope,
        opts: MoveDragOptions,
        cancel: Option<&CancelFlag>,
    ) -> ComputerResult<ActionPointResult> {
        self.ensure_accessibility()?;
        self.check_mouse_takeover(session_id)?;

        let cfg = self.config();
        let guard = SafetyGuard::from_config(&cfg);
        let (to_x, to_y) = self.map_image_point(session_id, opts.x, opts.y)?;

        let bound_window_id = self.last_viewport(session_id).and_then(|vp| vp.window_id);
        let bound_window = if let Some(wid) = bound_window_id {
            let expected = self
                .backend
                .list_windows()?
                .into_iter()
                .find(|w| w.window_id == wid && !w.is_minimized)
                .ok_or_else(|| ComputerError::WindowNotFound(format!("window #{wid}")))?;
            guard.check_window(&expected)?;
            guard.check_scope(Some(&expected), scope)?;
            self.check_uipi(&expected)?;
            let needs_focus = !expected.is_focused
                || self
                    .backend
                    .window_at_point(to_x, to_y)
                    .ok()
                    .flatten()
                    .is_some_and(|hit| hit.pid != expected.pid);
            if needs_focus {
                self.backend.focus_window(&expected)?;
            }
            Some(expected)
        } else {
            None
        };

        let target_win =
            self.validate_and_prepare_point_target(&guard, scope, to_x, to_y, bound_window_id)?;
        if let (Some(ref expected), Some(ref actual)) = (&bound_window, &target_win) {
            if actual.pid != expected.pid {
                return Err(ComputerError::TargetOccluded {
                    expected_app: expected.app_name.clone(),
                    expected_window_id: expected.window_id,
                    occluding_app: actual.app_name.clone(),
                    occluding_window_id: actual.window_id,
                });
            }
        }

        match opts.action {
            MoveDragAction::Move => {
                self.backend.mouse_move(to_x, to_y)?;
                self.record_synthetic_mouse(session_id, to_x, to_y);
            }
            MoveDragAction::Drag => {
                let (from_x, from_y) = match (opts.from_x, opts.from_y) {
                    (Some(fx), Some(fy)) => self.map_image_point(session_id, fx, fy)?,
                    (None, None) => self.backend.cursor_position()?,
                    _ => {
                        return Err(ComputerError::InvalidArgument(
                            "from_x and from_y must either both be provided or both omitted"
                                .to_string(),
                        ));
                    }
                };

                if let Some(ref expected) = bound_window {
                    if self
                        .backend
                        .window_at_point(from_x, from_y)
                        .ok()
                        .flatten()
                        .is_some_and(|hit| hit.pid != expected.pid)
                    {
                        self.backend.focus_window(expected)?;
                    }
                }
                let start_win = self.validate_and_prepare_point_target(
                    &guard,
                    scope,
                    from_x,
                    from_y,
                    bound_window_id,
                )?;
                if let (Some(ref expected), Some(ref actual)) = (&bound_window, &start_win) {
                    if actual.pid != expected.pid {
                        return Err(ComputerError::TargetOccluded {
                            expected_app: expected.app_name.clone(),
                            expected_window_id: expected.window_id,
                            occluding_app: actual.app_name.clone(),
                            occluding_window_id: actual.window_id,
                        });
                    }
                }
                self.backend.mouse_move(from_x, from_y)?;
                self.record_synthetic_mouse(session_id, from_x, from_y);

                let steps = opts.steps.unwrap_or(DEFAULT_DRAG_STEPS).clamp(1, 200);
                let interval_ms = opts
                    .step_interval_ms
                    .unwrap_or(DEFAULT_DRAG_STEP_INTERVAL_MS)
                    .min(200);
                let points = interpolate_points((from_x, from_y), (to_x, to_y), steps);

                let mut input_guard = PressedInputGuard::new(self.backend.as_ref());
                input_guard.press_button(opts.button)?;

                for (idx, (px, py)) in points.into_iter().enumerate() {
                    if let Some(flag) = cancel {
                        if flag.is_cancelled() {
                            return Err(ComputerError::Cancelled(
                                "Drag interrupted by emergency stop / cancellation.".to_string(),
                            ));
                        }
                    }
                    self.check_mouse_takeover(session_id)?;
                    if let Some(step_win) = self.backend.window_at_point(px, py)? {
                        guard.check_window(&step_win)?;
                        guard.check_scope(Some(&step_win), scope)?;
                        self.check_uipi(&step_win)?;
                        if let Some(ref expected) = bound_window {
                            if step_win.pid != expected.pid {
                                return Err(ComputerError::TargetOccluded {
                                    expected_app: expected.app_name.clone(),
                                    expected_window_id: expected.window_id,
                                    occluding_app: step_win.app_name,
                                    occluding_window_id: step_win.window_id,
                                });
                            }
                        }
                    } else {
                        guard.check_scope(None, scope)?;
                    }
                    self.backend.mouse_move(px, py)?;
                    self.record_synthetic_mouse(session_id, px, py);

                    if idx + 1 < steps as usize && interval_ms > 0 {
                        std::thread::sleep(Duration::from_millis(interval_ms));
                    }
                }

                // Final takeover check before releasing button
                self.check_mouse_takeover(session_id)?;
                input_guard.release_button(opts.button)?;

                if let Some(win) = start_win.or_else(|| target_win.clone()) {
                    self.set_last_target_window(session_id, Some(win));
                }
            }
        }

        if let Some(ref win) = target_win {
            self.set_last_target_window(session_id, Some(win.clone()));
        }

        Ok(ActionPointResult {
            logical_x: to_x,
            logical_y: to_y,
            target_app: target_win.as_ref().map(|w| w.app_name.clone()),
            target_window_title: target_win.as_ref().map(|w| w.title.clone()),
            target_window_id: target_win.as_ref().map(|w| w.window_id),
            target_pid: target_win.as_ref().map(|w| w.pid),
            used_ax_action: false,
            focus_warning: None,
        })
    }

    /// `computer_scroll`: optionally position mouse at `element_ref` center or `(x, y)`,
    /// validate target safety/scope/UIPI, restore focus if Ollie stole focus during approval,
    /// and synthesize mouse wheel scroll.
    pub fn scroll(
        &self,
        session_id: &str,
        scope: &ComputerScope,
        opts: ScrollOptions,
    ) -> ComputerResult<ActionPointResult> {
        self.ensure_accessibility()?;
        self.check_mouse_takeover(session_id)?;

        let cfg = self.config();
        let guard = SafetyGuard::from_config(&cfg);
        let amount = opts.amount.abs().clamp(1, MAX_SCROLL_AMOUNT);

        let (lx, ly, target_win) = if let Some(ref_str) = opts
            .element_ref
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let (live_win, node) =
                self.lookup_and_validate_ref(session_id, ref_str, &guard, scope)?;
            let (cx, cy) = node.center_point();
            if !live_win.contains_point(cx, cy) {
                return Err(ComputerError::OutOfBounds {
                    x: f64::from(cx),
                    y: f64::from(cy),
                    width: live_win.width,
                    height: live_win.height,
                });
            }
            let needs_focus = !live_win.is_focused
                || self
                    .backend
                    .window_at_point(cx, cy)
                    .ok()
                    .flatten()
                    .is_some_and(|hit| hit.pid != live_win.pid);
            if needs_focus {
                self.backend.focus_window(&live_win)?;
            }
            let hit_win = self.validate_and_prepare_point_target(
                &guard,
                scope,
                cx,
                cy,
                Some(live_win.window_id),
            )?;
            if let Some(ref actual) = hit_win {
                if actual.pid != live_win.pid {
                    return Err(ComputerError::TargetOccluded {
                        expected_app: live_win.app_name.clone(),
                        expected_window_id: live_win.window_id,
                        occluding_app: actual.app_name.clone(),
                        occluding_window_id: actual.window_id,
                    });
                }
            }
            let win = hit_win.or(Some(live_win));
            self.backend.mouse_move(cx, cy)?;
            self.record_synthetic_mouse(session_id, cx, cy);
            (cx, cy, win)
        } else {
            match (opts.x, opts.y) {
                (Some(ix), Some(iy)) => {
                    let (lx, ly) = self.map_image_point(session_id, ix, iy)?;
                    let bound_wid = self.last_viewport(session_id).and_then(|vp| vp.window_id);
                    let bound_win = if let Some(wid) = bound_wid {
                        let expected = self
                            .backend
                            .list_windows()?
                            .into_iter()
                            .find(|w| w.window_id == wid && !w.is_minimized)
                            .ok_or_else(|| {
                                ComputerError::WindowNotFound(format!("window #{wid}"))
                            })?;
                        guard.check_window(&expected)?;
                        guard.check_scope(Some(&expected), scope)?;
                        self.check_uipi(&expected)?;
                        if self
                            .backend
                            .window_at_point(lx, ly)
                            .ok()
                            .flatten()
                            .is_some_and(|hit| hit.pid != expected.pid)
                        {
                            self.backend.focus_window(&expected)?;
                        }
                        Some(expected)
                    } else {
                        None
                    };
                    let win =
                        self.validate_and_prepare_point_target(&guard, scope, lx, ly, bound_wid)?;
                    if let (Some(ref expected), Some(ref actual)) = (&bound_win, &win) {
                        if actual.pid != expected.pid {
                            return Err(ComputerError::TargetOccluded {
                                expected_app: expected.app_name.clone(),
                                expected_window_id: expected.window_id,
                                occluding_app: actual.app_name.clone(),
                                occluding_window_id: actual.window_id,
                            });
                        }
                    }
                    self.backend.mouse_move(lx, ly)?;
                    self.record_synthetic_mouse(session_id, lx, ly);
                    (lx, ly, win)
                }
                (None, None) => {
                    let win = self.ensure_target_focus_for_keyboard(session_id, &guard, scope)?;
                    let (cx, cy) = self.backend.cursor_position()?;
                    (cx, cy, win)
                }
                _ => {
                    return Err(ComputerError::InvalidArgument(
                        "x and y must either both be provided or both omitted for scroll"
                            .to_string(),
                    ));
                }
            }
        };

        self.backend.mouse_scroll(opts.direction, amount)?;
        if let Some(ref win) = target_win {
            self.set_last_target_window(session_id, Some(win.clone()));
        }

        Ok(ActionPointResult {
            logical_x: lx,
            logical_y: ly,
            target_app: target_win.as_ref().map(|w| w.app_name.clone()),
            target_window_title: target_win.as_ref().map(|w| w.title.clone()),
            target_window_id: target_win.as_ref().map(|w| w.window_id),
            target_pid: target_win.as_ref().map(|w| w.pid),
            used_ax_action: false,
            focus_warning: None,
        })
    }

    /// `computer_type`: target an `element_ref` (attempting silent AX/UIA `set_value` first when
    /// `!clear && !submit && !is_secure`, falling back to clicking center + typing), or optionally
    /// click `(x, y)` to focus a field, otherwise restore focus from Ollie to `last_target_window`,
    /// validate target window, optionally clear (`Meta+a`/`Ctrl+a` + `Backspace`), type Unicode
    /// text directly without clipboard, and optionally submit (`Enter`).
    pub fn type_text(
        &self,
        session_id: &str,
        scope: &ComputerScope,
        opts: TypeTextOptions,
    ) -> ComputerResult<TypeResult> {
        self.ensure_accessibility()?;

        let cfg = self.config();
        let guard = SafetyGuard::from_config(&cfg);

        let target_win = if let Some(ref_str) = opts
            .element_ref
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let (live_win, node) =
                self.lookup_and_validate_ref(session_id, ref_str, &guard, scope)?;
            let can_try_silent_ax = !opts.clear && !opts.submit && !node.is_secure;
            if can_try_silent_ax && self.backend.ax_set_value(&live_win, &node, &opts.text)? {
                self.set_last_target_window(session_id, Some(live_win.clone()));
                return Ok(TypeResult {
                    char_count: opts.text.chars().count(),
                    cleared: false,
                    submitted: false,
                    target_app: Some(live_win.app_name),
                    target_window_title: Some(live_win.title),
                    target_window_id: Some(live_win.window_id),
                    target_pid: Some(live_win.pid),
                    used_ax_action: true,
                    focused_element_role: Some(node.role),
                });
            }

            // Fallback: physically click element center and focus-verify before typing
            self.check_mouse_takeover(session_id)?;
            let (cx, cy) = node.center_point();
            if !live_win.contains_point(cx, cy) {
                return Err(ComputerError::OutOfBounds {
                    x: f64::from(cx),
                    y: f64::from(cy),
                    width: live_win.width,
                    height: live_win.height,
                });
            }
            let needs_focus = !live_win.is_focused
                || self
                    .backend
                    .window_at_point(cx, cy)
                    .ok()
                    .flatten()
                    .is_some_and(|hit| hit.pid != live_win.pid);
            if needs_focus {
                self.backend.focus_window(&live_win)?;
            }
            let hit_win = self.validate_and_prepare_point_target(
                &guard,
                scope,
                cx,
                cy,
                Some(live_win.window_id),
            )?;
            if let Some(ref actual) = hit_win {
                if actual.pid != live_win.pid {
                    return Err(ComputerError::TargetOccluded {
                        expected_app: live_win.app_name.clone(),
                        expected_window_id: live_win.window_id,
                        occluding_app: actual.app_name.clone(),
                        occluding_window_id: actual.window_id,
                    });
                }
            }
            self.notify_click_feedback(cx, cy, MouseButton::Left, 1);
            self.backend.mouse_click(cx, cy, MouseButton::Left, 1)?;
            self.record_synthetic_mouse(session_id, cx, cy);

            let clicked_wid = hit_win
                .as_ref()
                .map(|w| w.window_id)
                .or(Some(live_win.window_id));
            self.verify_frontmost_for_typing(session_id, &guard, scope, clicked_wid)?
        } else {
            self.check_mouse_takeover(session_id)?;
            match (opts.x, opts.y) {
                (Some(ix), Some(iy)) => {
                    let click_res = self.click(
                        session_id,
                        scope,
                        ClickOptions {
                            x: Some(ix),
                            y: Some(iy),
                            element_ref: None,
                            window_id: opts.window_id,
                            button: MouseButton::Left,
                            clicks: 1,
                            modifiers: Vec::new(),
                        },
                    )?;
                    self.verify_frontmost_for_typing(
                        session_id,
                        &guard,
                        scope,
                        click_res.target_window_id,
                    )?
                }
                (None, None) => self.ensure_target_focus_for_keyboard(session_id, &guard, scope)?,
                _ => {
                    return Err(ComputerError::InvalidArgument(
                        "x and y must either both be provided or both omitted for type_text"
                            .to_string(),
                    ));
                }
            }
        };

        let focused_element_role = target_win
            .as_ref()
            .and_then(|w| self.backend.focused_element_role(w));

        if opts.clear {
            let chord = select_all_chord();
            let mut input_guard = PressedInputGuard::new(self.backend.as_ref());
            for m in &chord.modifiers {
                input_guard.press_modifier(*m)?;
            }
            self.backend.key_tap(chord.key)?;
            input_guard.release_all();
            self.backend.key_tap(KeySpec::Backspace)?;
        }

        if !opts.text.is_empty() {
            self.backend.type_text(&opts.text)?;
        }

        if opts.submit {
            self.backend.key_tap(KeySpec::Enter)?;
        }

        Ok(TypeResult {
            char_count: opts.text.chars().count(),
            cleared: opts.clear,
            submitted: opts.submit,
            target_app: target_win.as_ref().map(|w| w.app_name.clone()),
            target_window_title: target_win.as_ref().map(|w| w.title.clone()),
            target_window_id: target_win.as_ref().map(|w| w.window_id),
            target_pid: target_win.as_ref().map(|w| w.pid),
            used_ax_action: false,
            focused_element_role,
        })
    }

    /// `computer_key`: parse shortcut chord (e.g., `"Enter"`, `"Meta+s"`, `"Control+Shift+p"`),
    /// restore target focus if Ollie stole focus during approval, validate target safety/scope/UIPI,
    /// and send chord `repeat` times with RAII modifier release protection.
    pub fn press_key(
        &self,
        session_id: &str,
        scope: &ComputerScope,
        key: &str,
        repeat: u32,
    ) -> ComputerResult<KeyResult> {
        let chord = parse_key_chord(key)?;
        if repeat == 0 || repeat > MAX_KEY_REPEAT {
            return Err(ComputerError::InvalidArgument(format!(
                "repeat must be between 1 and {MAX_KEY_REPEAT} (got {repeat})"
            )));
        }

        self.ensure_accessibility()?;
        self.check_mouse_takeover(session_id)?;

        let cfg = self.config();
        let guard = SafetyGuard::from_config(&cfg);
        let target_win = self.ensure_target_focus_for_keyboard(session_id, &guard, scope)?;

        let mut input_guard = PressedInputGuard::new(self.backend.as_ref());
        for modifier in &chord.modifiers {
            input_guard.press_modifier(*modifier)?;
        }
        for _ in 0..repeat {
            self.backend.key_tap(chord.key)?;
        }
        input_guard.release_all();

        Ok(KeyResult {
            key: key.to_string(),
            repeat,
            target_app: target_win.as_ref().map(|w| w.app_name.clone()),
            target_window_title: target_win.as_ref().map(|w| w.title.clone()),
            target_window_id: target_win.as_ref().map(|w| w.window_id),
            target_pid: target_win.as_ref().map(|w| w.pid),
        })
    }

    /// `computer_batch`: execute a bounded sequence of desktop actions (`1..=25` steps) with
    /// cancellable inter-step delays (`0..=2000ms`), short-circuiting immediately on the first
    /// error (safety block, takeover, cancellation, out-of-bounds) while returning every completed
    /// step summary plus the failing step error.
    pub async fn execute_batch(
        self: &Arc<Self>,
        session_id: &str,
        scope: &ComputerScope,
        opts: BatchOptions,
        cancel: Option<&CancelFlag>,
    ) -> ComputerResult<BatchResult> {
        if matches!(scope, ComputerScope::Paused) {
            return Err(ComputerError::ScopeViolation {
                detail: "Computer-Use is paused for this conversation.".to_string(),
            });
        }
        if opts.steps.is_empty() {
            return Err(ComputerError::InvalidArgument(
                "execute_batch requires at least 1 step.".to_string(),
            ));
        }
        if opts.steps.len() > MAX_BATCH_STEPS {
            return Err(ComputerError::InvalidArgument(format!(
                "execute_batch supports at most {MAX_BATCH_STEPS} steps (got {}).",
                opts.steps.len()
            )));
        }

        let delay_ms = opts.clamped_delay_ms();
        let total_steps = opts.steps.len();
        let mut step_results = Vec::with_capacity(total_steps);
        let mut completed_steps = 0usize;
        let mut aborted = false;
        let mut batch_error: Option<String> = None;
        let mut target_window_id: Option<u32> = None;
        let mut target_app: Option<String> = None;
        let mut target_window_title: Option<String> = None;

        for (index, step) in opts.steps.into_iter().enumerate() {
            let action_name = step.action_name().to_string();

            if let Some(flag) = cancel {
                if flag.is_cancelled() {
                    let msg = "Batch interrupted by emergency stop / cancellation.".to_string();
                    step_results.push(BatchStepResult {
                        index,
                        action: action_name,
                        ok: false,
                        summary: String::new(),
                        error: Some(msg.clone()),
                    });
                    aborted = true;
                    batch_error = Some(msg);
                    break;
                }
            }

            struct StepOutcome {
                summary: String,
                window_id: Option<u32>,
                app_name: Option<String>,
                window_title: Option<String>,
            }

            let step_outcome: ComputerResult<StepOutcome> = match step {
                BatchStep::Wait {
                    duration_ms,
                    window_title,
                    timeout_ms,
                } => self
                    .wait(
                        scope,
                        WaitOptions {
                            duration_ms,
                            window_title,
                            timeout_ms,
                        },
                        cancel,
                    )
                    .await
                    .map(|r| {
                        let summary = if let Some(ref w) = r.matched_window {
                            format!(
                                "Matched window \"{}\" after {}ms",
                                w.title, r.elapsed_ms
                            )
                        } else {
                            format!("Waited {}ms", r.elapsed_ms)
                        };
                        StepOutcome {
                            summary,
                            window_id: r.matched_window.as_ref().map(|w| w.window_id),
                            app_name: r.matched_window.as_ref().map(|w| w.app_name.clone()),
                            window_title: r.matched_window.as_ref().map(|w| w.title.clone()),
                        }
                    }),
                blocking_step => {
                    let mgr = Arc::clone(self);
                    let sid = session_id.to_string();
                    let sc = scope.clone();
                    let cancel_owned = cancel.cloned();
                    tokio::task::spawn_blocking(move || match blocking_step {
                        BatchStep::FocusWindow { window_id, app } => mgr
                            .focus_window(&sid, &sc, window_id, app.as_deref())
                            .map(|w| StepOutcome {
                                summary: format!(
                                    "Focused {} \"{}\" (w{})",
                                    w.app_name, w.title, w.window_id
                                ),
                                window_id: Some(w.window_id),
                                app_name: Some(w.app_name),
                                window_title: Some(w.title),
                            }),
                        BatchStep::Click {
                            x,
                            y,
                            element_ref,
                            window_id,
                            button,
                            clicks,
                            modifiers,
                        } => mgr
                            .click(
                                &sid,
                                &sc,
                                ClickOptions {
                                    x,
                                    y,
                                    element_ref,
                                    window_id,
                                    button,
                                    clicks,
                                    modifiers,
                                },
                            )
                            .map(|r| {
                                let mode = if r.used_ax_action { " [ax]" } else { "" };
                                StepOutcome {
                                    summary: format!(
                                        "Clicked ({}, {}){mode}",
                                        r.logical_x, r.logical_y
                                    ),
                                    window_id: r.target_window_id,
                                    app_name: r.target_app,
                                    window_title: r.target_window_title,
                                }
                            }),
                        BatchStep::MoveDrag {
                            mode,
                            from_x,
                            from_y,
                            x,
                            y,
                            button,
                            steps,
                            step_interval_ms,
                        } => mgr
                            .move_drag(
                                &sid,
                                &sc,
                                MoveDragOptions {
                                    action: mode,
                                    from_x,
                                    from_y,
                                    x,
                                    y,
                                    button,
                                    steps,
                                    step_interval_ms,
                                },
                                cancel_owned.as_ref(),
                            )
                            .map(|r| {
                                let verb = match mode {
                                    MoveDragAction::Move => "Moved",
                                    MoveDragAction::Drag => "Dragged",
                                };
                                StepOutcome {
                                    summary: format!(
                                        "{verb} to ({}, {})",
                                        r.logical_x, r.logical_y
                                    ),
                                    window_id: r.target_window_id,
                                    app_name: r.target_app,
                                    window_title: r.target_window_title,
                                }
                            }),
                        BatchStep::Scroll {
                            direction,
                            amount,
                            x,
                            y,
                            element_ref,
                        } => mgr
                            .scroll(
                                &sid,
                                &sc,
                                ScrollOptions {
                                    direction,
                                    amount,
                                    x,
                                    y,
                                    element_ref,
                                },
                            )
                            .map(|r| StepOutcome {
                                summary: format!(
                                    "Scrolled {:?} x{} at ({}, {})",
                                    direction, amount, r.logical_x, r.logical_y
                                ),
                                window_id: r.target_window_id,
                                app_name: r.target_app,
                                window_title: r.target_window_title,
                            }),
                        BatchStep::TypeText {
                            text,
                            x,
                            y,
                            element_ref,
                            window_id,
                            clear,
                            submit,
                        } => mgr
                            .type_text(
                                &sid,
                                &sc,
                                TypeTextOptions {
                                    text,
                                    x,
                                    y,
                                    element_ref,
                                    window_id,
                                    clear,
                                    submit,
                                },
                            )
                            .map(|r| {
                                let mode = if r.used_ax_action { " [ax]" } else { "" };
                                StepOutcome {
                                    summary: format!(
                                        "Typed {} chars (cleared={}, submitted={}){mode}",
                                        r.char_count, r.cleared, r.submitted
                                    ),
                                    window_id: r.target_window_id,
                                    app_name: r.target_app,
                                    window_title: r.target_window_title,
                                }
                            }),
                        BatchStep::PressKey { key, repeat } => mgr
                            .press_key(&sid, &sc, &key, repeat)
                            .map(|r| StepOutcome {
                                summary: format!("Pressed {} (x{})", r.key, r.repeat),
                                window_id: r.target_window_id,
                                app_name: r.target_app,
                                window_title: r.target_window_title,
                            }),
                        BatchStep::Wait { .. } => unreachable!("handled in async arm"),
                    })
                    .await
                    .map_err(|err| {
                        ComputerError::InputFailed(format!(
                            "computer_batch worker panicked or was cancelled: {err}"
                        ))
                    })?
                }
            };

            match step_outcome {
                Ok(out) => {
                    if out.window_id.is_some() {
                        target_window_id = out.window_id;
                    }
                    if out.app_name.is_some() {
                        target_app = out.app_name;
                    }
                    if out.window_title.is_some() {
                        target_window_title = out.window_title;
                    }
                    completed_steps += 1;
                    step_results.push(BatchStepResult {
                        index,
                        action: action_name,
                        ok: true,
                        summary: out.summary,
                        error: None,
                    });
                }
                Err(err) => {
                    let msg = err.to_string();
                    step_results.push(BatchStepResult {
                        index,
                        action: action_name,
                        ok: false,
                        summary: String::new(),
                        error: Some(msg.clone()),
                    });
                    aborted = true;
                    batch_error = Some(msg);
                    break;
                }
            }

            if index + 1 < total_steps && delay_ms > 0 {
                if let Err(err) = sleep_or_cancel(Duration::from_millis(delay_ms), cancel).await {
                    aborted = true;
                    batch_error = Some(err.to_string());
                    break;
                }
            }
        }

        if target_window_id.is_none() {
            if let Some(last) = self.last_target_window(session_id) {
                target_window_id = Some(last.window_id);
                if target_app.is_none() {
                    target_app = Some(last.app_name);
                }
                if target_window_title.is_none() {
                    target_window_title = Some(last.title);
                }
            }
        }

        Ok(BatchResult {
            completed_steps,
            total_steps,
            aborted,
            error: batch_error,
            steps: step_results,
            target_window_id,
            target_app,
            target_window_title,
        })
    }

    /// `computer_wait`: either sleep for a bounded duration (`100..=15000ms`) or poll until
    /// an unblocked in-scope window with a title matching `window_title` appears, aborting
    /// immediately if `cancel` is triggered.
    pub async fn wait(
        &self,
        scope: &ComputerScope,
        opts: WaitOptions,
        cancel: Option<&CancelFlag>,
    ) -> ComputerResult<WaitResult> {
        if matches!(scope, ComputerScope::Paused) {
            return Err(ComputerError::ScopeViolation {
                detail: "Computer-Use is paused for this conversation.".to_string(),
            });
        }

        let start = Instant::now();

        if let Some(title_needle) = opts
            .window_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let needle_lower = title_needle.to_ascii_lowercase();
            let timeout = Duration::from_millis(
                opts.timeout_ms
                    .unwrap_or(5_000)
                    .clamp(MIN_WAIT_MS, MAX_WAIT_MS),
            );
            let deadline = start + timeout;

            loop {
                if let Some(flag) = cancel {
                    if flag.is_cancelled() {
                        return Err(ComputerError::Cancelled(
                            "Wait cancelled by user / emergency stop.".to_string(),
                        ));
                    }
                }

                let backend = Arc::clone(&self.backend);
                let cfg = self.config();
                let scope_owned = scope.clone();
                let windows = tokio::task::spawn_blocking(move || {
                    list_windows_with_backend(backend.as_ref(), &cfg, &scope_owned, None, false)
                })
                .await
                .map_err(|err| {
                    ComputerError::CaptureFailed(format!("computer_wait window poll failed: {err}"))
                })??;
                if let Some(found) = windows
                    .into_iter()
                    .find(|w| w.title.to_ascii_lowercase().contains(&needle_lower))
                {
                    return Ok(WaitResult {
                        elapsed_ms: start.elapsed().as_millis() as u64,
                        matched_window: Some(found),
                    });
                }

                let now = Instant::now();
                if now >= deadline {
                    return Err(ComputerError::WindowNotFound(format!(
                        "Timed out after {}ms waiting for window titled '{title_needle}'",
                        timeout.as_millis()
                    )));
                }

                let sleep_dur =
                    Duration::from_millis(WAIT_POLL_INTERVAL_MS).min(deadline.saturating_duration_since(now));
                sleep_or_cancel(sleep_dur, cancel).await?;
            }
        } else {
            let dur = Duration::from_millis(
                opts.duration_ms
                    .unwrap_or(500)
                    .clamp(MIN_WAIT_MS, MAX_WAIT_MS),
            );
            sleep_or_cancel(dur, cancel).await?;
            Ok(WaitResult {
                elapsed_ms: start.elapsed().as_millis() as u64,
                matched_window: None,
            })
        }
    }

    /// Emergency release of all potentially held mouse buttons and modifier keys,
    /// plus clearing mouse takeover baselines across all sessions.
    pub fn emergency_release_all(&self) -> ComputerResult<()> {
        let res = self.backend.release_all_inputs();
        let mut sessions = self.sessions.lock();
        for st in sessions.values_mut() {
            st.takeover.reset();
        }
        res
    }

    fn notify_click_feedback(
        &self,
        logical_x: i32,
        logical_y: i32,
        button: MouseButton,
        clicks: u8,
    ) {
        if let Some(hook) = self.click_feedback_hook.read().clone() {
            hook.on_click(logical_x, logical_y, button, clicks);
        }
    }

    fn resolve_snapshot_target_window(
        &self,
        session_id: &str,
        guard: &SafetyGuard,
        scope: &ComputerScope,
        requested_window_id: Option<u32>,
    ) -> ComputerResult<WindowInfo> {
        let windows = self.backend.list_windows()?;

        match scope {
            ComputerScope::Paused => Err(ComputerError::ScopeViolation {
                detail: "Computer-Use is paused for this conversation.".to_string(),
            }),
            ComputerScope::LockedWindow { window_id, .. } => {
                if let Some(req) = requested_window_id {
                    if req != *window_id {
                        return Err(ComputerError::ScopeViolation {
                            detail: format!(
                                "Session is locked to window #{window_id}; cannot snapshot window #{req}."
                            ),
                        });
                    }
                }
                windows
                    .into_iter()
                    .find(|w| w.window_id == *window_id && !w.is_minimized)
                    .ok_or_else(|| ComputerError::WindowNotFound(format!("window #{window_id}")))
            }
            ComputerScope::LockedApp { app_name } => {
                if let Some(req) = requested_window_id {
                    let target = windows
                        .into_iter()
                        .find(|w| w.window_id == req && !w.is_minimized)
                        .ok_or_else(|| ComputerError::WindowNotFound(format!("window #{req}")))?;
                    guard.check_scope(Some(&target), scope)?;
                    return Ok(target);
                }
                if let Some(last) = self.last_target_window(session_id) {
                    if let Some(live) = windows.iter().find(|w| {
                        w.window_id == last.window_id
                            && !w.is_minimized
                            && guard.window_matches_scope(w, scope)
                            && guard.classify_window(w).is_none()
                    }) {
                        return Ok(live.clone());
                    }
                }
                windows
                    .into_iter()
                    .find(|w| {
                        !w.is_minimized
                            && guard.window_matches_scope(w, scope)
                            && guard.classify_window(w).is_none()
                    })
                    .ok_or_else(|| {
                        ComputerError::WindowNotFound(format!(
                            "No visible window found for locked application '{app_name}'"
                        ))
                    })
            }
            ComputerScope::FullDesktop => {
                if let Some(req) = requested_window_id {
                    return windows
                        .into_iter()
                        .find(|w| w.window_id == req && !w.is_minimized)
                        .ok_or_else(|| ComputerError::WindowNotFound(format!("window #{req}")));
                }
                if let Some(last) = self.last_target_window(session_id) {
                    if let Some(live) = windows.iter().find(|w| {
                        w.window_id == last.window_id
                            && !w.is_minimized
                            && guard.classify_window(w).is_none()
                    }) {
                        return Ok(live.clone());
                    }
                }
                if let Ok(Some(fg)) = self.backend.frontmost_window() {
                    if !fg.is_minimized && !guard.is_ollie_window(&fg) {
                        return Ok(fg);
                    }
                }
                windows
                    .into_iter()
                    .find(|w| !w.is_minimized && !guard.is_ollie_window(w))
                    .ok_or_else(|| {
                        ComputerError::WindowNotFound(
                            "No non-Ollie desktop window available for snapshot.".to_string(),
                        )
                    })
            }
        }
    }

    fn lookup_and_validate_ref(
        &self,
        session_id: &str,
        element_ref: &str,
        guard: &SafetyGuard,
        scope: &ComputerScope,
    ) -> ComputerResult<(WindowInfo, AccessibilityNode)> {
        if matches!(scope, ComputerScope::Paused) {
            return Err(ComputerError::ScopeViolation {
                detail: "Computer-Use is paused for this conversation.".to_string(),
            });
        }
        let (cached_win, node) = self
            .resolve_snapshot_element(session_id, element_ref)
            .ok_or_else(|| {
                ComputerError::InvalidArgument(format!(
                    "Unknown or expired element_ref '{element_ref}'; call ollie_tool_computer_snapshot first."
                ))
            })?;

        let live_win = self
            .backend
            .list_windows()?
            .into_iter()
            .find(|w| w.window_id == cached_win.window_id && !w.is_minimized)
            .ok_or_else(|| {
                ComputerError::WindowNotFound(format!(
                    "Window #{} for element_ref '{element_ref}' is no longer visible",
                    cached_win.window_id
                ))
            })?;

        guard.check_window(&live_win)?;
        guard.check_scope(Some(&live_win), scope)?;
        self.check_uipi(&live_win)?;

        Ok((live_win, node))
    }

    fn verify_frontmost_for_typing(
        &self,
        session_id: &str,
        guard: &SafetyGuard,
        scope: &ComputerScope,
        clicked_window_id: Option<u32>,
    ) -> ComputerResult<Option<WindowInfo>> {
        // Hard pre-typing focus guard: verify the actually focused frontmost window
        // matches the clicked target window (when one was targeted) and is NOT Ollie
        // itself or any blocked/out-of-scope target before injecting keys.
        let expected_target = clicked_window_id.and_then(|wid| {
            self.backend
                .list_windows()
                .ok()
                .and_then(|ws| ws.into_iter().find(|w| w.window_id == wid && !w.is_minimized))
        });

        let mut frontmost = self.backend.frontmost_window()?;
        if let Some(ref fg) = frontmost {
            if guard.is_ollie_window(fg) {
                if let Some(ref expected) = expected_target {
                    guard.check_window(expected)?;
                    guard.check_scope(Some(expected), scope)?;
                    self.check_uipi(expected)?;
                    self.backend.focus_window(expected)?;
                    frontmost = self.backend.frontmost_window()?;
                }
            }
        }

        if let Some(ref fg) = frontmost {
            guard.check_window(fg)?;
            guard.check_scope(Some(fg), scope)?;
            self.check_uipi(fg)?;
            if let Some(ref expected) = expected_target {
                if fg.pid != expected.pid {
                    return Err(ComputerError::TargetOccluded {
                        expected_app: expected.app_name.clone(),
                        expected_window_id: expected.window_id,
                        occluding_app: fg.app_name.clone(),
                        occluding_window_id: fg.window_id,
                    });
                }
            }
            self.set_last_target_window(session_id, Some(fg.clone()));
            Ok(Some(fg.clone()))
        } else {
            guard.check_scope(None, scope)?;
            Ok(expected_target)
        }
    }

    fn ensure_accessibility(&self) -> ComputerResult<()> {
        let perms = self.backend.check_permissions();
        if !perms.supported {
            return Err(ComputerError::UnsupportedPlatform(format!(
                "Desktop input is unsupported on '{}'",
                perms.platform
            )));
        }
        if !perms.accessibility_granted {
            return Err(ComputerError::PermissionDenied {
                permission: PermissionKind::Accessibility,
                detail: "OS Accessibility permission is required for keyboard and mouse input."
                    .to_string(),
            });
        }
        Ok(())
    }

    fn check_uipi(&self, window: &WindowInfo) -> ComputerResult<()> {
        if self.backend.is_window_elevated(window)? {
            return Err(ComputerError::UipiElevated {
                app_name: window.app_name.clone(),
                pid: window.pid,
            });
        }
        Ok(())
    }

    fn map_image_point(&self, session_id: &str, x: f64, y: f64) -> ComputerResult<(i32, i32)> {
        let vp = self.last_viewport(session_id).ok_or_else(|| {
            ComputerError::InvalidArgument(
                "No active screenshot viewport for this session; call ollie_tool_computer_screenshot first."
                    .to_string(),
            )
        })?;
        vp.image_to_logical(x, y)
    }

    fn check_mouse_takeover(&self, session_id: &str) -> ComputerResult<()> {
        let detector_opt = {
            let sessions = self.sessions.lock();
            sessions.get(session_id).map(|s| s.takeover.clone())
        };
        if let Some(detector) = detector_opt {
            if detector.last_synthetic().is_some() {
                let actual = self.backend.cursor_position()?;
                detector.check(actual)?;
            }
        }
        Ok(())
    }

    fn record_synthetic_mouse(&self, session_id: &str, x: i32, y: i32) {
        let threshold = self.config.read().effective_takeover_threshold();
        let mut sessions = self.sessions.lock();
        let st = sessions
            .entry(session_id.to_string())
            .or_insert_with(|| SessionState::new(threshold));
        st.takeover.record_synthetic(x, y);
    }

    /// Normalize a hit-test window back to a canonical enumerable window from `list_windows()`
    /// when `window_at_point()` hits an invisible/untitled same-PID overlay or corporate watermark
    /// window (e.g., Feishu/Electron floating watermark layers filtered out by `list_windows()`).
    /// Safety, scope, and UIPI checks MUST already have run on `hit` before calling this.
    fn resolve_canonical_hit_window(
        &self,
        hit: WindowInfo,
        preferred_window_id: Option<u32>,
        lx: i32,
        ly: i32,
    ) -> WindowInfo {
        let Ok(listed) = self.backend.list_windows() else {
            return hit;
        };
        if listed.iter().any(|w| w.window_id == hit.window_id) {
            return hit;
        }
        if let Some(pref_id) = preferred_window_id {
            if let Some(pref) = listed
                .iter()
                .find(|w| w.window_id == pref_id && w.pid == hit.pid)
            {
                return pref.clone();
            }
        }
        listed
            .iter()
            .filter(|w| w.pid == hit.pid && !w.is_minimized)
            .max_by_key(|w| {
                (
                    w.contains_point(lx, ly),
                    !w.title.trim().is_empty(),
                    w.is_focused,
                    u64::from(w.width).saturating_mul(u64::from(w.height)),
                )
            })
            .cloned()
            .unwrap_or(hit)
    }

    /// Validate the topmost window at `(lx, ly)` against `SafetyGuard`, `scope`, and UIPI.
    /// If Ollie took foreground focus during an approval card while `(lx, ly)` lies over a valid
    /// target window, automatically restores focus to that window and re-validates hit-testing.
    fn validate_and_prepare_point_target(
        &self,
        guard: &SafetyGuard,
        scope: &ComputerScope,
        lx: i32,
        ly: i32,
        preferred_window_id: Option<u32>,
    ) -> ComputerResult<Option<WindowInfo>> {
        let hit = self.backend.window_at_point(lx, ly)?;
        if let Some(win) = hit {
            guard.check_window(&win)?;
            guard.check_scope(Some(&win), scope)?;
            self.check_uipi(&win)?;
            let canonical = self.resolve_canonical_hit_window(win, preferred_window_id, lx, ly);

            // If Ollie took foreground during an approval card, restore target window focus first
            if let Ok(Some(fg)) = self.backend.frontmost_window() {
                if guard.is_ollie_window(&fg) && fg.window_id != canonical.window_id {
                    self.backend.focus_window(&canonical)?;
                    // Re-verify hit target after focus change in case a blocked dialog popped up
                    let after = self.backend.window_at_point(lx, ly)?;
                    if let Some(after_win) = after {
                        guard.check_window(&after_win)?;
                        guard.check_scope(Some(&after_win), scope)?;
                        self.check_uipi(&after_win)?;
                        return Ok(Some(self.resolve_canonical_hit_window(
                            after_win,
                            preferred_window_id.or(Some(canonical.window_id)),
                            lx,
                            ly,
                        )));
                    } else {
                        guard.check_scope(None, scope)?;
                    }
                    return Ok(None);
                }
            }
            return Ok(Some(canonical));
        } else {
            guard.check_scope(None, scope)?;
        }
        Ok(None)
    }

    /// Ensure the active frontmost window is safe, in scope, and non-elevated before keyboard input.
    /// Automatically restores `last_target_window` when Ollie itself is currently frontmost
    /// (the standard post-approval-card focus-stealing scenario).
    fn ensure_target_focus_for_keyboard(
        &self,
        session_id: &str,
        guard: &SafetyGuard,
        scope: &ComputerScope,
    ) -> ComputerResult<Option<WindowInfo>> {
        let mut frontmost = self.backend.frontmost_window()?;

        if let Some(ref fg) = frontmost {
            if guard.is_ollie_window(fg) {
                if let Some(prev) = self.last_target_window(session_id) {
                    // Re-fetch live window info so closed/changed windows are caught
                    let live = self
                        .backend
                        .list_windows()?
                        .into_iter()
                        .find(|w| w.window_id == prev.window_id && !w.is_minimized);
                    if let Some(ref restore_target) = live {
                        guard.check_window(restore_target)?;
                        guard.check_scope(Some(restore_target), scope)?;
                        self.check_uipi(restore_target)?;
                        self.backend.focus_window(restore_target)?;
                        frontmost = self.backend.frontmost_window()?;
                    }
                }
            }
        }

        if let Some(ref fg) = frontmost {
            guard.check_window(fg)?;
            guard.check_scope(Some(fg), scope)?;
            self.check_uipi(fg)?;
            self.set_last_target_window(session_id, Some(fg.clone()));
        } else {
            guard.check_scope(None, scope)?;
        }

        Ok(frontmost)
    }
}

fn list_windows_with_backend(
    backend: &dyn PlatformBackend,
    cfg: &ComputerConfig,
    scope: &ComputerScope,
    app_filter: Option<&str>,
    include_blocked: bool,
) -> ComputerResult<Vec<WindowInfo>> {
    if matches!(scope, ComputerScope::Paused) {
        return Ok(Vec::new());
    }

    let guard = SafetyGuard::from_config(cfg);
    let raw_windows = backend.list_windows()?;
    let filter_lower = app_filter
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let filter_alias = filter_lower.as_deref().map(canonical_app_filter_alias);

    let mut app_matches = Vec::with_capacity(raw_windows.len());
    let mut title_only_matches = Vec::new();
    for mut win in raw_windows {
        if win.is_minimized {
            continue;
        }
        if !guard.window_matches_scope(&win, scope) {
            continue;
        }
        let reason = guard.classify_window(&win);
        win.blocked_reason = reason.as_ref().map(|r| r.code().to_string());

        if !include_blocked && win.blocked_reason.is_some() {
            continue;
        }
        if let Some(needle) = &filter_lower {
            let app_m = win.app_name.to_ascii_lowercase().contains(needle)
                || win.process_name.to_ascii_lowercase().contains(needle)
                || filter_alias.as_deref().is_some_and(|alias| {
                    canonical_app_filter_alias(&win.app_name) == alias
                        || canonical_app_filter_alias(&win.process_name) == alias
                });
            if app_m {
                app_matches.push(win);
            } else if win.title.to_ascii_lowercase().contains(needle) {
                title_only_matches.push(win);
            }
        } else {
            app_matches.push(win);
        }
    }
    if !app_matches.is_empty() || filter_lower.is_none() {
        Ok(app_matches)
    } else {
        Ok(title_only_matches)
    }
}

fn canonical_app_filter_alias(name: &str) -> String {
    let norm = normalize_app_identifier(name);
    match norm.as_str() {
        "飞书" | "feishu" | "lark" | "com.electron.lark" | "com.bytedance.lark" => {
            "com.electron.lark".into()
        }
        _ => norm,
    }
}

fn focus_window_match_rank(window: &WindowInfo, normalized_needle: &str) -> (bool, bool, bool, u64) {
    let exact_app = normalize_app_identifier(&window.app_name) == normalized_needle
        || normalize_app_identifier(&window.process_name) == normalized_needle;
    let has_title = !window.title.trim().is_empty();
    let normal_size = window.width >= 200 && window.height >= 120;
    let area = u64::from(window.width).saturating_mul(u64::from(window.height));
    (exact_app, has_title, normal_size, area)
}

async fn sleep_or_cancel(duration: Duration, cancel: Option<&CancelFlag>) -> ComputerResult<()> {
    if let Some(flag) = cancel {
        if flag.is_cancelled() {
            return Err(ComputerError::Cancelled(
                "Operation cancelled.".to_string(),
            ));
        }
        tokio::select! {
            _ = tokio::time::sleep(duration) => Ok(()),
            _ = flag.cancelled() => Err(ComputerError::Cancelled("Operation cancelled.".to_string())),
        }
    } else {
        tokio::time::sleep(duration).await;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tempfile::TempDir;

    use super::*;
    use crate::guard::BlockReason;
    use crate::platform::{MockAction, MockPlatformBackend, MockPlatformState};

    #[allow(clippy::too_many_arguments)]
    fn win(
        id: u32,
        pid: u32,
        app: &str,
        proc_name: &str,
        title: &str,
        x: i32,
        y: i32,
        width: u32,
        height: u32,
        is_focused: bool,
    ) -> WindowInfo {
        WindowInfo {
            window_id: id,
            app_name: app.to_string(),
            process_name: proc_name.to_string(),
            pid,
            title: title.to_string(),
            display_id: Some(1),
            x,
            y,
            width,
            height,
            is_focused,
            is_minimized: false,
            blocked_reason: None,
        }
    }

    fn setup_manager(windows: Vec<WindowInfo>) -> (TempDir, Arc<MockPlatformBackend>, ComputerManager) {
        let tmp = TempDir::new().unwrap();
        let mut cfg = ComputerConfig::new(tmp.path().join("screenshots"));
        cfg.self_pid = 9999;

        let st = MockPlatformState {
            windows,
            ..Default::default()
        };
        let backend = Arc::new(MockPlatformBackend::with_state(st));
        let mgr = ComputerManager::with_backend(cfg, backend.clone());
        (tmp, backend, mgr)
    }

    struct RecordingHudHook {
        before: AtomicUsize,
        after: AtomicUsize,
    }

    impl HudVisibilityHook for RecordingHudHook {
        fn before_capture(&self) {
            self.before.fetch_add(1, Ordering::SeqCst);
        }
        fn after_capture(&self) {
            self.after.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn screenshot_hides_hud_downscales_and_maps_click_coords() {
        let (_tmp, backend, mgr) = setup_manager(vec![win(
            10,
            100,
            "Safari",
            "com.apple.Safari",
            "Ollie Docs",
            0,
            0,
            1440,
            900,
            true,
        )]);

        let hook = Arc::new(RecordingHudHook {
            before: AtomicUsize::new(0),
            after: AtomicUsize::new(0),
        });
        mgr.set_hud_hook(Some(hook.clone()));

        let shot = mgr
            .screenshot(
                "thread-1",
                &ComputerScope::FullDesktop,
                ScreenshotOptions {
                    show_cursor: true,
                    ..Default::default()
                },
            )
            .unwrap();

        // Mock display is 1440x900 @ 2x -> raw 2880x1800 -> downscaled to 1280x800
        assert_eq!((shot.width, shot.height), (1280, 800));
        assert!(shot.path.exists());
        assert_eq!(shot.mime_type, "image/jpeg");
        assert!(!shot.base64.is_empty());
        assert_eq!(hook.before.load(Ordering::SeqCst), 1);
        assert_eq!(hook.after.load(Ordering::SeqCst), 1);

        // Click at center of 1280x800 screenshot -> logical (720, 450)
        let res = mgr
            .click(
                "thread-1",
                &ComputerScope::FullDesktop,
                ClickOptions {
                    x: Some(640.0),
                    y: Some(400.0),
                    element_ref: None,
                    window_id: None,
                    button: MouseButton::Left,
                    clicks: 2,
                    modifiers: vec![KeyModifier::Shift],
                },
            )
            .unwrap();
        assert_eq!((res.logical_x, res.logical_y), (720, 450));
        assert_eq!(res.target_app.as_deref(), Some("Safari"));

        // Verify modifier pressed, click executed, and modifier released
        assert_eq!(
            backend.actions(),
            vec![
                MockAction::KeyDown(KeySpec::Modifier(KeyModifier::Shift)),
                MockAction::MouseClick {
                    x: 720,
                    y: 450,
                    button: MouseButton::Left,
                    clicks: 2,
                },
                MockAction::KeyUp(KeySpec::Modifier(KeyModifier::Shift)),
            ]
        );
    }

    #[test]
    fn click_blocks_ollie_self_security_agent_password_manager_and_terminal() {
        let (_tmp, _backend, mgr) = setup_manager(vec![
            win(1, 9999, "Ollie Desktop", "com.ollie.desktop", "Approve", 0, 0, 300, 300, true),
            win(2, 200, "SecurityAgent", "com.apple.SecurityAgent", "Auth", 300, 0, 300, 300, false),
            win(3, 300, "1Password", "com.1password.1password", "Vault", 600, 0, 300, 300, false),
            win(4, 400, "iTerm2", "com.googlecode.iterm2", "zsh", 900, 0, 300, 300, false),
        ]);

        mgr.screenshot("s1", &ComputerScope::FullDesktop, ScreenshotOptions::default())
            .unwrap();

        // Map helpers: image 1280x800 -> logical 1440x900 (ratio 1.125)
        // Clicking (100, 100) -> logical (113, 113) -> hits OllieSelf
        let err_self = mgr
            .click(
                "s1",
                &ComputerScope::FullDesktop,
                ClickOptions {
                    x: Some(100.0),
                    y: Some(100.0),
                    element_ref: None,
                    window_id: None,
                    button: MouseButton::Left,
                    clicks: 1,
                    modifiers: vec![],
                },
            )
            .unwrap_err();
        assert!(matches!(
            err_self,
            ComputerError::BlockedTarget {
                reason: BlockReason::OllieSelf,
                ..
            }
        ));

        // Clicking (400, 100) -> logical (450, 113) -> hits SecurityAgent
        let err_sec = mgr
            .click(
                "s1",
                &ComputerScope::FullDesktop,
                ClickOptions {
                    x: Some(400.0),
                    y: Some(100.0),
                    element_ref: None,
                    window_id: None,
                    button: MouseButton::Left,
                    clicks: 1,
                    modifiers: vec![],
                },
            )
            .unwrap_err();
        assert!(matches!(
            err_sec,
            ComputerError::BlockedTarget {
                reason: BlockReason::SystemSecurity,
                ..
            }
        ));

        // Clicking (650, 100) -> logical (731, 113) -> hits 1Password
        let err_pw = mgr
            .click(
                "s1",
                &ComputerScope::FullDesktop,
                ClickOptions {
                    x: Some(650.0),
                    y: Some(100.0),
                    element_ref: None,
                    window_id: None,
                    button: MouseButton::Left,
                    clicks: 1,
                    modifiers: vec![],
                },
            )
            .unwrap_err();
        assert!(matches!(
            err_pw,
            ComputerError::BlockedTarget {
                reason: BlockReason::PasswordManager,
                ..
            }
        ));

        // Clicking (900, 100) -> logical (1013, 113) -> hits iTerm2 (blocked by default)
        let err_term = mgr
            .click(
                "s1",
                &ComputerScope::FullDesktop,
                ClickOptions {
                    x: Some(900.0),
                    y: Some(100.0),
                    element_ref: None,
                    window_id: None,
                    button: MouseButton::Left,
                    clicks: 1,
                    modifiers: vec![],
                },
            )
            .unwrap_err();
        assert!(matches!(
            err_term,
            ComputerError::BlockedTarget {
                reason: BlockReason::Terminal,
                ..
            }
        ));
    }

    #[test]
    fn focus_restoration_after_ollie_approval_card_works_for_click_and_type() {
        let (_tmp, backend, mgr) = setup_manager(vec![
            // Ollie is positioned at left (0..400) and currently focused (simulating approval click)
            win(1, 9999, "Ollie Desktop", "com.ollie.desktop", "Ollie", 0, 0, 400, 900, true),
            // Target Notes app is positioned at right (500..1400)
            win(20, 500, "Notes", "com.apple.Notes", "Scratchpad", 500, 0, 900, 900, false),
        ]);

        mgr.screenshot("s1", &ComputerScope::FullDesktop, ScreenshotOptions::default())
            .unwrap();

        // Click on Notes (image x=800 -> logical 900, inside Notes) while Ollie is frontmost
        mgr.click(
            "s1",
            &ComputerScope::FullDesktop,
            ClickOptions {
                x: Some(800.0),
                y: Some(400.0),
                element_ref: None,
                window_id: None,
                button: MouseButton::Left,
                clicks: 1,
                modifiers: vec![],
            },
        )
        .unwrap();

        // Should have focused Notes (#20) BEFORE clicking
        let actions = backend.actions();
        assert_eq!(actions[0], MockAction::FocusWindow(20));
        assert!(matches!(actions[1], MockAction::MouseClick { x: 900, y: 450, .. }));

        // Now simulate user clicking Approve in Ollie again -> Ollie becomes frontmost!
        backend.bring_to_front(1);
        backend.clear_actions();

        // type_text without (x, y) should restore focus to last_target_window (Notes #20) and type there!
        let typed = mgr
            .type_text(
                "s1",
                &ComputerScope::FullDesktop,
                TypeTextOptions {
                    text: "Hello 世界".to_string(),
                    x: None,
                    y: None,
                    element_ref: None,
                    window_id: None,
                    clear: true,
                    submit: true,
                },
            )
            .unwrap();
        assert_eq!(typed.char_count, 8);
        assert_eq!(typed.target_app.as_deref(), Some("Notes"));

        let type_actions = backend.actions();
        assert_eq!(type_actions[0], MockAction::FocusWindow(20));
        assert!(type_actions.contains(&MockAction::TypeText("Hello 世界".to_string())));
        assert_eq!(*type_actions.last().unwrap(), MockAction::KeyTap(KeySpec::Enter));
    }

    #[test]
    fn type_text_with_coords_restores_window_scoped_target_covered_by_ollie() {
        let (_tmp, backend, mgr) = setup_manager(vec![
            win(893, 24816, "微信", "com.tencent.xinWeChat", "微信", 280, 130, 880, 640, true),
            win(1068, 9999, "Ollie", "dev.ollie.desktop", "Ollie", 30, 25, 1380, 875, false),
        ]);

        // Capture a window-scoped screenshot of WeChat (#893).
        mgr.screenshot(
            "s1",
            &ComputerScope::FullDesktop,
            ScreenshotOptions {
                window_id: Some(893),
                ..ScreenshotOptions::default()
            },
        )
        .unwrap();

        // Simulate Ollie's main window coming in front and completely overlapping WeChat.
        backend.bring_to_front(1068);
        backend.clear_actions();

        let typed = mgr
            .type_text(
                "s1",
                &ComputerScope::FullDesktop,
                TypeTextOptions {
                    text: "hello".to_string(),
                    x: Some(600.0),
                    y: Some(600.0),
                    element_ref: None,
                    window_id: None,
                    clear: false,
                    submit: false,
                },
            )
            .unwrap();

        assert_eq!(typed.target_window_id, Some(893));
        assert_eq!(typed.target_app.as_deref(), Some("微信"));
        let actions = backend.actions();
        assert_eq!(actions[0], MockAction::FocusWindow(893));
        assert!(actions.contains(&MockAction::TypeText("hello".to_string())));
    }

    #[test]
    fn type_text_without_prior_target_never_types_into_ollie() {
        let (_tmp, _backend, mgr) = setup_manager(vec![win(
            1,
            9999,
            "Ollie Desktop",
            "com.ollie.desktop",
            "Ollie",
            0,
            0,
            800,
            600,
            true,
        )]);

        let err = mgr
            .type_text(
                "fresh-session",
                &ComputerScope::FullDesktop,
                TypeTextOptions {
                    text: "should never type".to_string(),
                    x: None,
                    y: None,
                    element_ref: None,
                    window_id: None,
                    clear: false,
                    submit: false,
                },
            )
            .unwrap_err();
        assert!(matches!(
            err,
            ComputerError::BlockedTarget {
                reason: BlockReason::OllieSelf,
                ..
            }
        ));
    }

    #[test]
    fn drag_detects_mid_flight_user_takeover_and_releases_mouse_button() {
        let (_tmp, backend, mgr) = setup_manager(vec![win(
            10,
            100,
            "Figma",
            "com.figma.Desktop",
            "Canvas",
            0,
            0,
            1440,
            900,
            true,
        )]);

        mgr.screenshot("s1", &ComputerScope::FullDesktop, ScreenshotOptions::default())
            .unwrap();

        // Simulate user violently yanking the physical mouse to (1400, 850) on move #3
        backend.state.lock().hijack_cursor_on_move = Some((3, (1400, 850)));

        let err = mgr
            .move_drag(
                "s1",
                &ComputerScope::FullDesktop,
                MoveDragOptions {
                    action: MoveDragAction::Drag,
                    from_x: Some(100.0),
                    from_y: Some(100.0),
                    x: 500.0,
                    y: 400.0,
                    button: MouseButton::Left,
                    steps: Some(12),
                    step_interval_ms: Some(0),
                },
                None,
            )
            .unwrap_err();

        assert!(err.is_user_takeover());
        // RAII PressedInputGuard MUST have released MouseButton::Left despite UserTakeover error!
        let actions = backend.actions();
        assert!(actions.contains(&MockAction::MouseDown(MouseButton::Left)));
        assert_eq!(*actions.last().unwrap(), MockAction::MouseUp(MouseButton::Left));
    }

    #[test]
    fn raii_guard_releases_modifiers_even_when_click_or_key_fails() {
        let (_tmp, backend, mgr) = setup_manager(vec![win(
            10,
            100,
            "Safari",
            "com.apple.Safari",
            "Page",
            0,
            0,
            1440,
            900,
            true,
        )]);

        mgr.screenshot("s1", &ComputerScope::FullDesktop, ScreenshotOptions::default())
            .unwrap();

        // Inject failure on click while holding Meta + Shift
        backend.state.lock().fail_next_mouse_click = true;
        let err = mgr
            .click(
                "s1",
                &ComputerScope::FullDesktop,
                ClickOptions {
                    x: Some(200.0),
                    y: Some(200.0),
                    element_ref: None,
                    window_id: None,
                    button: MouseButton::Left,
                    clicks: 1,
                    modifiers: vec![KeyModifier::Meta, KeyModifier::Shift],
                },
            )
            .unwrap_err();
        assert!(matches!(err, ComputerError::InputFailed(_)));
        assert_eq!(
            backend.actions(),
            vec![
                MockAction::KeyDown(KeySpec::Modifier(KeyModifier::Meta)),
                MockAction::KeyDown(KeySpec::Modifier(KeyModifier::Shift)),
                MockAction::KeyUp(KeySpec::Modifier(KeyModifier::Shift)),
                MockAction::KeyUp(KeySpec::Modifier(KeyModifier::Meta)),
            ]
        );

        // Inject failure on press_key while holding Control + Shift
        backend.clear_actions();
        backend.state.lock().fail_next_key_tap = true;
        let err_key = mgr
            .press_key("s1", &ComputerScope::FullDesktop, "Control+Shift+p", 1)
            .unwrap_err();
        assert!(matches!(err_key, ComputerError::InputFailed(_)));
        assert_eq!(
            backend.actions(),
            vec![
                MockAction::KeyDown(KeySpec::Modifier(KeyModifier::Ctrl)),
                MockAction::KeyDown(KeySpec::Modifier(KeyModifier::Shift)),
                MockAction::KeyUp(KeySpec::Modifier(KeyModifier::Shift)),
                MockAction::KeyUp(KeySpec::Modifier(KeyModifier::Ctrl)),
            ]
        );
    }

    #[test]
    fn uipi_elevated_window_is_rejected_clearly() {
        let (_tmp, backend, mgr) = setup_manager(vec![win(
            77,
            777,
            "Installer",
            "setup.exe",
            "Admin Setup",
            0,
            0,
            1440,
            900,
            true,
        )]);
        backend.state.lock().elevated_window_ids.push(77);

        let err = mgr
            .focus_window("s1", &ComputerScope::FullDesktop, Some(77), None)
            .unwrap_err();
        assert!(matches!(
            err,
            ComputerError::UipiElevated { pid: 777, .. }
        ));
        assert!(err.to_string().contains("UIPI blocked"));
    }

    #[test]
    fn locked_window_scope_auto_targets_screenshot_and_blocks_other_windows() {
        let (_tmp, _backend, mgr) = setup_manager(vec![
            win(10, 100, "Safari", "com.apple.Safari", "Docs", 0, 0, 700, 900, true),
            win(20, 200, "Finder", "com.apple.finder", "Home", 700, 0, 700, 900, false),
        ]);

        let locked = ComputerScope::LockedWindow {
            window_id: 10,
            pid: 100,
            app_name: "Safari".into(),
            title: "Docs".into(),
        };

        // list_windows only returns locked window
        let listed = mgr.list_windows(&locked, None, false).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].window_id, 10);

        // screenshot with no window_id automatically captures locked window #10
        let shot = mgr
            .screenshot("s1", &locked, ScreenshotOptions::default())
            .unwrap();
        assert_eq!(shot.viewport.window_id, Some(10));

        // screenshot requesting window #20 is rejected by scope
        assert!(matches!(
            mgr.screenshot(
                "s1",
                &locked,
                ScreenshotOptions {
                    window_id: Some(20),
                    ..Default::default()
                }
            ),
            Err(ComputerError::ScopeViolation { .. })
        ));

        // focus_window on #20 is rejected by scope
        assert!(matches!(
            mgr.focus_window("s1", &locked, Some(20), None),
            Err(ComputerError::ScopeViolation { .. })
        ));
    }

    #[tokio::test]
    async fn wait_supports_window_title_polling_and_cancellation() {
        let (_tmp, _backend, mgr) = setup_manager(vec![win(
            10,
            100,
            "Safari",
            "com.apple.Safari",
            "Build Report - Ready",
            0,
            0,
            800,
            600,
            true,
        )]);

        let found = mgr
            .wait(
                &ComputerScope::FullDesktop,
                WaitOptions {
                    duration_ms: None,
                    window_title: Some("build report".into()),
                    timeout_ms: Some(1000),
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(found.matched_window.unwrap().window_id, 10);

        // Immediate cancellation aborts wait
        let flag = CancelFlag::new();
        flag.cancel();
        let err = mgr
            .wait(
                &ComputerScope::FullDesktop,
                WaitOptions {
                    duration_ms: Some(5000),
                    window_title: None,
                    timeout_ms: None,
                },
                Some(&flag),
            )
            .await
            .unwrap_err();
        assert!(matches!(err, ComputerError::Cancelled(_)));
    }

    #[test]
    fn doctor_status_cursor_scroll_press_key_and_emergency_release() {
        let (_tmp, backend, mgr) = setup_manager(vec![win(
            10,
            100,
            "Safari",
            "com.apple.Safari",
            "Docs",
            0,
            0,
            1440,
            900,
            true,
        )]);

        // Probe doctor with missing permissions -> non-intrusive report
        {
            let mut st = backend.state.lock();
            st.permissions.screen_recording_granted = false;
            st.permissions.accessibility_granted = false;
        }
        let doc = mgr.probe_doctor();
        assert!(doc.supported);
        assert!(!doc.screen_recording_granted);
        assert!(!doc.accessibility_granted);
        assert_eq!(doc.displays.len(), 1);
        assert!(doc.to_json_value().get("platform").is_some());

        // Screenshot fails with PermissionDenied when screen recording missing
        let sr_err = mgr
            .screenshot("s1", &ComputerScope::FullDesktop, ScreenshotOptions::default())
            .unwrap_err();
        assert!(sr_err.is_permission_denied());

        // Grant both via request_permission
        let after_sr = mgr
            .request_permission(PermissionKind::ScreenRecording)
            .unwrap();
        assert!(after_sr.screen_recording_granted);
        let after_ax = mgr
            .request_permission(PermissionKind::Accessibility)
            .unwrap();
        assert!(after_ax.accessibility_granted);

        // Status reflects config + scope
        let status = mgr.status(&ComputerScope::FullDesktop);
        assert!(status.doctor.screen_recording_granted);
        assert!(!status.allow_terminal_apps);
        assert_eq!(status.max_screenshot_dimension, 1280);

        // Screenshot + cursor mapping
        mgr.screenshot("s1", &ComputerScope::FullDesktop, ScreenshotOptions::default())
            .unwrap();
        backend.set_cursor(720, 450);
        let cur = mgr.cursor("s1").unwrap();
        assert_eq!((cur.logical_x, cur.logical_y), (720, 450));
        assert!((cur.image_x.unwrap() - 640.0).abs() < 1e-6);
        assert!((cur.image_y.unwrap() - 400.0).abs() < 1e-6);

        // Scroll at coordinates + press_key chord
        let sc = mgr
            .scroll(
                "s1",
                &ComputerScope::FullDesktop,
                ScrollOptions {
                    direction: ScrollDirection::Down,
                    amount: 5,
                    x: Some(640.0),
                    y: Some(400.0),
                    element_ref: None,
                },
            )
            .unwrap();
        assert_eq!((sc.logical_x, sc.logical_y), (720, 450));

        let key_res = mgr
            .press_key("s1", &ComputerScope::FullDesktop, "Meta+s", 2)
            .unwrap();
        assert_eq!(key_res.repeat, 2);
        assert!(backend
            .actions()
            .contains(&MockAction::MouseScroll {
                direction: ScrollDirection::Down,
                amount: 5
            }));

        // Emergency release resets takeover tracking and invokes backend release
        backend.set_cursor(1400, 850); // far away -> would trigger takeover
        mgr.emergency_release_all().unwrap();
        assert!(backend.actions().contains(&MockAction::ReleaseAllInputs));
        // Next action succeeds cleanly after takeover baseline reset
        mgr.press_key("s1", &ComputerScope::FullDesktop, "Escape", 1)
            .unwrap();
    }

    #[test]
    fn paused_and_locked_app_scopes_enforce_restrictions() {
        let (_tmp, _backend, mgr) = setup_manager(vec![
            win(10, 100, "Figma", "com.figma.Desktop", "Design", 0, 0, 700, 900, true),
            win(20, 200, "Notes", "com.apple.Notes", "Todo", 700, 0, 700, 900, false),
        ]);

        // Paused scope blocks list_windows (returns empty) and screenshot
        assert!(mgr.list_windows(&ComputerScope::Paused, None, true).unwrap().is_empty());
        assert!(matches!(
            mgr.screenshot("s1", &ComputerScope::Paused, ScreenshotOptions::default()),
            Err(ComputerError::ScopeViolation { .. })
        ));

        // LockedApp auto-captures Figma window and hides Notes from list_windows
        let locked_app = ComputerScope::LockedApp {
            app_name: "Figma".into(),
        };
        let wins = mgr.list_windows(&locked_app, None, false).unwrap();
        assert_eq!(wins.len(), 1);
        assert_eq!(wins[0].app_name, "Figma");

        let shot = mgr
            .screenshot("s1", &locked_app, ScreenshotOptions::default())
            .unwrap();
        assert_eq!(shot.viewport.window_id, Some(10));
    }

    #[test]
    fn stub_backend_reports_unsupported_cleanly() {
        let stub = crate::platform::stub::StubBackend::new();
        assert!(!stub.is_supported());
        let perms = stub.check_permissions();
        assert!(!perms.supported);
        assert!(!perms.screen_recording_granted);
        assert!(!perms.accessibility_granted);
        assert!(matches!(
            stub.list_displays(),
            Err(ComputerError::UnsupportedPlatform(_))
        ));
        assert!(stub.release_all_inputs().is_ok());
    }

    #[test]
    fn type_text_with_coords_refuses_typing_if_frontmost_remains_ollie() {
        let (_tmp, backend, mgr) = setup_manager(vec![
            win(10, 100, "WeChat", "com.tencent.xinWeChat", "WeChat", 0, 0, 880, 640, false),
            win(99, 9999, "Ollie", "dev.ollie.desktop", "Ollie", 900, 0, 540, 900, true),
        ]);
        mgr.screenshot("s1", &ComputerScope::FullDesktop, ScreenshotOptions::default())
            .unwrap();

        // Simulate a stubborn OS focus race where Ollie remains focused even after focus_window()
        // by overriding focus_window behavior via keeping Ollie focused after click:
        // MockPlatformBackend updates focus_window normally, so test both:
        // 1) Normal case: clicking WeChat while Ollie was focused restores focus to WeChat and types safely.
        let ok_res = mgr
            .type_text(
                "s1",
                &ComputerScope::FullDesktop,
                TypeTextOptions {
                    text: "hello".into(),
                    x: Some(300.0),
                    y: Some(300.0),
                    element_ref: None,
                    window_id: None,
                    clear: false,
                    submit: false,
                },
            )
            .unwrap();
        assert_eq!(ok_res.target_app.as_deref(), Some("WeChat"));
        assert!(backend
            .actions()
            .contains(&MockAction::TypeText("hello".into())));

        // 2) Stubborn/adversarial case: if frontmost is a blocked SecurityAgent modal right before typing
        backend.clear_actions();
        backend.state.lock().windows = vec![
            win(10, 100, "WeChat", "com.tencent.xinWeChat", "WeChat", 0, 0, 880, 640, false),
            win(
                77,
                555,
                "SecurityAgent",
                "com.apple.SecurityAgent",
                "Authenticate",
                900,
                0,
                400,
                300,
                true,
            ),
        ];
        let err = mgr
            .type_text(
                "s1",
                &ComputerScope::FullDesktop,
                TypeTextOptions {
                    text: "secret".into(),
                    x: Some(300.0),
                    y: Some(300.0),
                    element_ref: None,
                    window_id: None,
                    clear: false,
                    submit: false,
                },
            )
            .unwrap_err();
        assert!(matches!(err, ComputerError::BlockedTarget { .. }));
        assert!(
            !backend
                .actions()
                .iter()
                .any(|a| matches!(a, MockAction::TypeText(_))),
            "must never inject text when a blocked window holds keyboard focus"
        );
    }

    struct RecordingClickHook {
        events: Mutex<Vec<(i32, i32, MouseButton, u8)>>,
    }

    impl RecordingClickHook {
        fn new() -> Self {
            Self {
                events: Mutex::new(Vec::new()),
            }
        }

        fn events(&self) -> Vec<(i32, i32, MouseButton, u8)> {
            self.events.lock().clone()
        }
    }

    impl ClickFeedbackHook for RecordingClickHook {
        fn on_click(&self, logical_x: i32, logical_y: i32, button: MouseButton, clicks: u8) {
            self.events
                .lock()
                .push((logical_x, logical_y, button, clicks));
        }
    }

    fn sample_ax_nodes() -> Vec<AccessibilityNode> {
        vec![
            AccessibilityNode {
                role: "button".to_string(),
                title: "Send".to_string(),
                value: None,
                enabled: true,
                focused: false,
                is_secure: false,
                x: 400,
                y: 280,
                width: 80,
                height: 30,
                depth: 1,
                ax_path: vec![0, 1],
            },
            AccessibilityNode {
                role: "textfield".to_string(),
                title: "Message".to_string(),
                value: Some("Draft".to_string()),
                enabled: true,
                focused: true,
                is_secure: false,
                x: 100,
                y: 280,
                width: 280,
                height: 30,
                depth: 2,
                ax_path: vec![0, 2],
            },
            AccessibilityNode {
                role: "secure_textfield".to_string(),
                title: "Password".to_string(),
                value: Some("never-expose-me".to_string()),
                enabled: true,
                focused: false,
                is_secure: true,
                x: 100,
                y: 330,
                width: 280,
                height: 30,
                depth: 2,
                ax_path: vec![0, 3],
            },
        ]
    }

    #[test]
    fn snapshot_formats_tree_redacts_passwords_and_skips_ollie_frontmost() {
        let (_tmp, backend, mgr) = setup_manager(vec![
            win(1, 9999, "Ollie Desktop", "com.ollie.desktop", "Ollie", 0, 0, 400, 900, true),
            win(42, 500, "Messages", "com.apple.MobileSMS", "Team Chat", 400, 0, 900, 700, false),
        ]);
        backend.set_ax_tree(42, sample_ax_nodes());

        let snap = mgr
            .snapshot("s1", &ComputerScope::FullDesktop, SnapshotOptions::default())
            .unwrap();
        assert_eq!(snap.window.window_id, 42);
        assert_eq!(mgr.last_target_window_id("s1"), Some(42));
        assert!(!snap.truncated);
        assert_eq!(snap.elements.len(), 3);
        assert_eq!(snap.elements[0].ref_id, "u1");
        assert_eq!(snap.elements[1].ref_id, "u2");
        assert_eq!(snap.elements[2].ref_id, "u3");
        assert!(snap.elements[2].is_secure);
        assert_eq!(snap.elements[2].value, None);
        assert!(snap.tree.contains("Window [w42] \"Team Chat\" (app=\"Messages\""));
        assert!(snap.tree.contains("  [u1] button \"Send\" (400,280 80x30)"));
        assert!(snap
            .tree
            .contains("    [u2] textfield \"Message\" value=\"Draft\" (100,280 280x30) focused"));
        assert!(snap
            .tree
            .contains("    [u3] secure_textfield \"Password\" [redacted] (100,330 280x30)"));
        assert!(!snap.tree.contains("never-expose-me"));

        // Paused scope blocks snapshot
        assert!(matches!(
            mgr.snapshot("s1", &ComputerScope::Paused, SnapshotOptions::default()),
            Err(ComputerError::ScopeViolation { .. })
        ));
    }

    #[test]
    fn ref_click_and_type_use_silent_ax_when_available_and_fallback_transparently() {
        let (_tmp, backend, mgr) = setup_manager(vec![
            win(1, 9999, "Ollie Desktop", "com.ollie.desktop", "Ollie", 0, 0, 400, 900, true),
            win(42, 500, "Messages", "com.apple.MobileSMS", "Team Chat", 0, 0, 900, 700, false),
        ]);
        // Put Messages at 400..1300 so point hit-testing doesn't collide with Ollie at 0..400
        backend.state.lock().windows[1].x = 400;
        let mut nodes = sample_ax_nodes();
        nodes[0].x = 600; // center (640, 295) inside Messages (400..1300)
        nodes[1].x = 450; // center (590, 295) inside Messages
        nodes[2].x = 450; // center (590, 345) inside Messages
        backend.set_ax_tree(42, nodes);

        let click_hook = Arc::new(RecordingClickHook::new());
        mgr.set_click_feedback_hook(Some(click_hook.clone()));

        mgr.snapshot("s1", &ComputerScope::FullDesktop, SnapshotOptions::default())
            .unwrap();

        // 1) Silent AX click succeeds: NO focus stolen, NO physical mouse click, click ripple still fires!
        backend.state.lock().ax_click_succeeds = true;
        backend.state.lock().ax_set_value_succeeds = true;
        // Even if physical cursor was moved far away, silent AX does NOT trigger mouse takeover!
        mgr.record_synthetic_mouse("s1", 10, 10);
        backend.set_cursor(1300, 800);

        let click_res = mgr
            .click(
                "s1",
                &ComputerScope::FullDesktop,
                ClickOptions {
                    element_ref: Some("u1".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert!(click_res.used_ax_action);
        assert_eq!((click_res.logical_x, click_res.logical_y), (640, 295));
        assert_eq!(click_res.target_window_id, Some(42));
        assert_eq!(
            backend.actions(),
            vec![MockAction::AxClick {
                window_id: 42,
                ax_path: vec![0, 1],
            }]
        );
        assert_eq!(
            click_hook.events(),
            vec![(640, 295, MouseButton::Left, 1)]
        );

        // 2) Silent AX set_value succeeds on non-secure textfield u2 (when !clear && !submit)
        backend.clear_actions();
        let type_res = mgr
            .type_text(
                "s1",
                &ComputerScope::FullDesktop,
                TypeTextOptions {
                    text: "Hello silent AX".into(),
                    x: None,
                    y: None,
                    element_ref: Some("u2".into()),
                    window_id: None,
                    clear: false,
                    submit: false,
                },
            )
            .unwrap();
        assert!(type_res.used_ax_action);
        assert_eq!(type_res.char_count, 15);
        assert_eq!(type_res.target_window_id, Some(42));
        assert_eq!(
            backend.actions(),
            vec![MockAction::AxSetValue {
                window_id: 42,
                ax_path: vec![0, 2],
                text: "Hello silent AX".into(),
            }]
        );

        // 3) Transparent fallback to physical click & type when AX returns false
        mgr.reset_takeover("s1");
        backend.state.lock().ax_click_succeeds = false;
        backend.state.lock().ax_set_value_succeeds = false;
        backend.clear_actions();

        let fallback_click = mgr
            .click(
                "s1",
                &ComputerScope::FullDesktop,
                ClickOptions {
                    element_ref: Some("[u1]".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert!(!fallback_click.used_ax_action);
        assert!(backend.actions().contains(&MockAction::MouseClick {
            x: 640,
            y: 295,
            button: MouseButton::Left,
            clicks: 1,
        }));
        assert_eq!(click_hook.events().len(), 2);

        // 4) Secure field u3 NEVER calls ax_set_value even when ax_set_value_succeeds = true
        backend.state.lock().ax_set_value_succeeds = true;
        backend.clear_actions();
        let secure_type = mgr
            .type_text(
                "s1",
                &ComputerScope::FullDesktop,
                TypeTextOptions {
                    text: "pw123".into(),
                    x: None,
                    y: None,
                    element_ref: Some("u3".into()),
                    window_id: None,
                    clear: false,
                    submit: false,
                },
            )
            .unwrap();
        assert!(!secure_type.used_ax_action);
        assert!(!backend
            .actions()
            .iter()
            .any(|a| matches!(a, MockAction::AxSetValue { .. })));
        assert!(backend
            .actions()
            .contains(&MockAction::TypeText("pw123".into())));

        // 5) Scroll with element_ref moves cursor to element center and scrolls
        backend.clear_actions();
        let scroll_res = mgr
            .scroll(
                "s1",
                &ComputerScope::FullDesktop,
                ScrollOptions {
                    direction: ScrollDirection::Down,
                    amount: 4,
                    x: None,
                    y: None,
                    element_ref: Some("u2".into()),
                },
            )
            .unwrap();
        assert_eq!((scroll_res.logical_x, scroll_res.logical_y), (590, 295));
        assert!(backend.actions().contains(&MockAction::MouseMove(590, 295)));
        assert!(backend.actions().contains(&MockAction::MouseScroll {
            direction: ScrollDirection::Down,
            amount: 4,
        }));
    }

    #[tokio::test]
    async fn execute_batch_runs_full_sequence_and_short_circuits_on_blocked_or_cancel() {
        let (_tmp, backend, mgr) = setup_manager(vec![
            win(10, 100, "Safari", "com.apple.Safari", "Docs", 0, 0, 900, 700, true),
            win(20, 200, "1Password", "com.1password.1password", "Vault", 900, 0, 500, 700, false),
        ]);
        let mgr = Arc::new(mgr);
        backend.set_ax_tree(10, sample_ax_nodes());
        backend.state.lock().ax_click_succeeds = true;
        backend.state.lock().ax_set_value_succeeds = true;

        mgr.snapshot("s1", &ComputerScope::FullDesktop, SnapshotOptions::default())
            .unwrap();

        // 1) Full batch run
        let fut = mgr.execute_batch(
            "s1",
            &ComputerScope::FullDesktop,
            BatchOptions {
                steps: vec![
                    BatchStep::FocusWindow {
                        window_id: Some(10),
                        app: None,
                    },
                    BatchStep::Click {
                        x: None,
                        y: None,
                        element_ref: Some("u1".into()),
                        window_id: None,
                        button: MouseButton::Left,
                        clicks: 1,
                        modifiers: vec![],
                    },
                    BatchStep::TypeText {
                        text: "hello batch".into(),
                        x: None,
                        y: None,
                        element_ref: Some("u2".into()),
                        window_id: None,
                        clear: false,
                        submit: false,
                    },
                    BatchStep::PressKey {
                        key: "Enter".into(),
                        repeat: 1,
                    },
                    BatchStep::Wait {
                        duration_ms: Some(100),
                        window_title: None,
                        timeout_ms: None,
                    },
                ],
                delay_ms: 0,
            },
            None,
        );
        fn assert_send<T: Send>(_: &T) {}
        assert_send(&fut);

        let ok = fut.await.unwrap();
        assert!(!ok.aborted);
        assert_eq!(ok.completed_steps, 5);
        assert_eq!(ok.total_steps, 5);
        assert!(ok.error.is_none());
        assert_eq!(ok.target_window_id, Some(10));
        assert_eq!(ok.target_app.as_deref(), Some("Safari"));
        assert!(ok.steps.iter().all(|s| s.ok));

        // 2) Short-circuit on blocked target (step 1 fails, step 2 MUST NOT execute!)
        backend.clear_actions();
        let partial = mgr
            .execute_batch(
                "s1",
                &ComputerScope::FullDesktop,
                BatchOptions {
                    steps: vec![
                        BatchStep::PressKey {
                            key: "Escape".into(),
                            repeat: 1,
                        },
                        BatchStep::FocusWindow {
                            window_id: Some(20), // 1Password -> BlockedTarget!
                            app: None,
                        },
                        BatchStep::TypeText {
                            text: "must-not-run".into(),
                            x: None,
                            y: None,
                            element_ref: None,
                            window_id: None,
                            clear: false,
                            submit: false,
                        },
                    ],
                    delay_ms: 0,
                },
                None,
            )
            .await
            .unwrap();
        assert!(partial.aborted);
        assert_eq!(partial.completed_steps, 1);
        assert_eq!(partial.total_steps, 3);
        assert_eq!(partial.steps.len(), 2);
        assert!(partial.steps[0].ok);
        assert!(!partial.steps[1].ok);
        assert!(partial.error.as_deref().unwrap_or("").contains("1Password"));
        assert!(!backend
            .actions()
            .iter()
            .any(|a| matches!(a, MockAction::TypeText(_))));

        // 3) Immediate cancellation aborts batch before step 0 runs
        let flag = CancelFlag::new();
        flag.cancel();
        let cancelled = mgr
            .execute_batch(
                "s1",
                &ComputerScope::FullDesktop,
                BatchOptions {
                    steps: vec![BatchStep::PressKey {
                        key: "Enter".into(),
                        repeat: 1,
                    }],
                    delay_ms: 0,
                },
                Some(&flag),
            )
            .await
            .unwrap();
        assert!(cancelled.aborted);
        assert_eq!(cancelled.completed_steps, 0);
        assert!(cancelled
            .error
            .as_deref()
            .unwrap_or("")
            .contains("cancellation"));

        // 4) Exceeding MAX_BATCH_STEPS is rejected cleanly
        let too_many: Vec<BatchStep> = (0..=MAX_BATCH_STEPS)
            .map(|_| BatchStep::PressKey {
                key: "Escape".into(),
                repeat: 1,
            })
            .collect();
        assert!(matches!(
            mgr.execute_batch(
                "s1",
                &ComputerScope::FullDesktop,
                BatchOptions {
                    steps: too_many,
                    delay_ms: 0,
                },
                None,
            )
            .await,
            Err(ComputerError::InvalidArgument(_))
        ));
    }

    #[test]
    fn click_feedback_hook_fires_on_coordinate_click() {
        let (_tmp, _backend, mgr) = setup_manager(vec![win(
            10,
            100,
            "Safari",
            "com.apple.Safari",
            "Docs",
            0,
            0,
            1440,
            900,
            true,
        )]);
        let hook = Arc::new(RecordingClickHook::new());
        mgr.set_click_feedback_hook(Some(hook.clone()));

        mgr.screenshot("s1", &ComputerScope::FullDesktop, ScreenshotOptions::default())
            .unwrap();
        mgr.click(
            "s1",
            &ComputerScope::FullDesktop,
            ClickOptions {
                x: Some(640.0),
                y: Some(400.0),
                element_ref: None,
                window_id: None,
                button: MouseButton::Right,
                clicks: 2,
                modifiers: vec![],
            },
        )
        .unwrap();

        assert_eq!(hook.events(), vec![(720, 450, MouseButton::Right, 2)]);
    }

    #[test]
    fn focus_window_prefers_titled_main_window_over_untitled_overlay_or_strip() {
        let (_tmp, backend, mgr) = setup_manager(vec![
            win(7264, 500, "飞书", "Lark", "", 0, 33, 1728, 1084, true),
            win(187, 500, "飞书", "Lark", "", 0, 0, 1728, 33, false),
            win(198, 500, "飞书", "Lark", "飞书", 0, 33, 1728, 1084, false),
        ]);

        let focused = mgr
            .focus_window("s1", &ComputerScope::FullDesktop, None, Some("飞书"))
            .unwrap();
        assert_eq!(focused.window_id, 198);
        assert_eq!(focused.title, "飞书");
        assert!(backend
            .actions()
            .contains(&MockAction::FocusWindow(198)));
    }

    #[test]
    fn click_normalizes_unlisted_same_pid_overlay_window_back_to_canonical_window() {
        let (_tmp, backend, mgr) = setup_manager(vec![win(
            11581,
            32410,
            "飞书",
            "com.electron.lark",
            "飞书",
            0,
            0,
            1440,
            900,
            true,
        )]);
        // Simulate Feishu's untitled watermark/overlay window #11583 returned by hit-test
        // but filtered out of `list_windows()`.
        backend.state.lock().hit_test_overlays.push(win(
            11583,
            32410,
            "飞书",
            "com.electron.lark",
            "",
            0,
            0,
            1440,
            900,
            false,
        ));

        mgr.screenshot(
            "s1",
            &ComputerScope::FullDesktop,
            ScreenshotOptions {
                window_id: Some(11581),
                ..Default::default()
            },
        )
        .unwrap();

        let clicked = mgr
            .click(
                "s1",
                &ComputerScope::FullDesktop,
                ClickOptions {
                    x: Some(400.0),
                    y: Some(200.0),
                    element_ref: None,
                    window_id: Some(11581),
                    button: MouseButton::Left,
                    clicks: 1,
                    modifiers: vec![],
                },
            )
            .unwrap();

        assert_eq!(clicked.target_window_id, Some(11581));
        assert_eq!(clicked.target_window_title.as_deref(), Some("飞书"));
        assert_eq!(mgr.last_target_window_id("s1"), Some(11581));
        assert!(clicked.focus_warning.is_none());
    }

    #[test]
    fn click_without_window_id_warns_when_hitting_different_app_than_previous_target() {
        let (_tmp, _backend, mgr) = setup_manager(vec![
            win(11815, 41535, "Antigravity", "Antigravity", "Editor", 0, 0, 1440, 900, true),
            win(11581, 32410, "飞书", "com.electron.lark", "飞书", 0, 0, 1440, 900, false),
        ]);
        // Previously targeted Feishu #11581
        mgr.set_last_target_window(
            "s1",
            Some(win(
                11581,
                32410,
                "飞书",
                "com.electron.lark",
                "飞书",
                0,
                0,
                1440,
                900,
                false,
            )),
        );
        // Display screenshot (window_id = None), then click without window_id hits Antigravity
        mgr.screenshot("s1", &ComputerScope::FullDesktop, ScreenshotOptions::default())
            .unwrap();
        let clicked = mgr
            .click(
                "s1",
                &ComputerScope::FullDesktop,
                ClickOptions {
                    x: Some(300.0),
                    y: Some(200.0),
                    element_ref: None,
                    window_id: None,
                    button: MouseButton::Left,
                    clicks: 1,
                    modifiers: vec![],
                },
            )
            .unwrap();

        assert_eq!(clicked.target_window_id, Some(11815));
        let warning = clicked.focus_warning.expect("expected cross-app focus_warning");
        assert!(warning.contains("Antigravity"), "warning: {warning}");
        assert!(warning.contains("飞书"), "warning: {warning}");
        assert!(warning.contains("11581"), "warning: {warning}");
    }

    #[test]
    fn snapshot_adaptively_deepens_from_default_16_to_24_for_shallow_electron_trees() {
        let (_tmp, backend, mgr) = setup_manager(vec![win(
            11581,
            32410,
            "飞书",
            "com.electron.lark",
            "飞书",
            0,
            0,
            1440,
            900,
            true,
        )]);
        let mut nodes = Vec::new();
        for i in 0..8 {
            nodes.push(AccessibilityNode {
                role: "button".to_string(),
                title: format!("Chrome {i}"),
                value: None,
                enabled: true,
                focused: false,
                is_secure: false,
                x: 10,
                y: 10 + i * 30,
                width: 80,
                height: 24,
                depth: 8,
                ax_path: vec![0, i as usize],
            });
        }
        // Deep chat nodes nested beyond default depth 16 (typical Electron AXWebArea)
        nodes.push(AccessibilityNode {
            role: "button".to_string(),
            title: "徐仁和".to_string(),
            value: None,
            enabled: true,
            focused: false,
            is_secure: false,
            x: 200,
            y: 120,
            width: 240,
            height: 48,
            depth: 21,
            ax_path: vec![1, 0],
        });
        nodes.push(AccessibilityNode {
            role: "textfield".to_string(),
            title: "发送消息".to_string(),
            value: None,
            enabled: true,
            focused: false,
            is_secure: false,
            x: 400,
            y: 800,
            width: 600,
            height: 60,
            depth: 22,
            ax_path: vec![1, 1],
        });
        backend.set_ax_tree(11581, nodes);

        // Default depth (16) auto-deepens to 24 and picks up the deep chat controls
        let auto_snap = mgr
            .snapshot("s1", &ComputerScope::FullDesktop, SnapshotOptions::default())
            .unwrap();
        assert_eq!(auto_snap.elements.len(), 10);
        assert!(auto_snap.tree.contains("徐仁和"));
        assert!(auto_snap.tree.contains("发送消息"));

        // Explicit shallow max_depth (< DEFAULT_SNAPSHOT_MAX_DEPTH) stays capped at requested depth
        let capped = mgr
            .snapshot(
                "s1",
                &ComputerScope::FullDesktop,
                SnapshotOptions {
                    max_depth: 10,
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(capped.elements.len(), 8);
        assert!(!capped.tree.contains("徐仁和"));
    }

    #[test]
    fn window_scoped_type_text_focuses_occluded_target_and_fails_closed_if_still_occluded() {
        // TRAE CN (#7094) sits on top of Feishu (#11581) with identical bounds.
        let (_tmp, backend, mgr) = setup_manager(vec![
            win(7094, 41000, "TRAE CN", "TRAE CN", "飞书卡片翻页交互改造", 0, 0, 1440, 900, true),
            win(11581, 32410, "飞书", "com.electron.lark", "飞书", 0, 0, 1440, 900, false),
        ]);
        backend
            .state
            .lock()
            .focused_element_roles
            .insert(11581, "textarea".to_string());

        // Window-scoped screenshot of Feishu #11581
        mgr.screenshot(
            "s1",
            &ComputerScope::FullDesktop,
            ScreenshotOptions {
                window_id: Some(11581),
                ..Default::default()
            },
        )
        .unwrap();

        // 1) Normal case: type_text(x, y) focuses Feishu #11581 first so input lands on Feishu, NEVER TRAE CN!
        let typed = mgr
            .type_text(
                "s1",
                &ComputerScope::FullDesktop,
                TypeTextOptions {
                    text: "hello".into(),
                    x: Some(623.0),
                    y: Some(666.0),
                    element_ref: None,
                    window_id: None,
                    clear: false,
                    submit: true,
                },
            )
            .unwrap();
        assert_eq!(typed.target_window_id, Some(11581));
        assert_eq!(typed.target_app.as_deref(), Some("飞书"));
        assert_eq!(typed.focused_element_role.as_deref(), Some("textarea"));

        // 2) Persistent occlusion: TRAE CN stays on top even after focus_window -> FAIL CLOSED!
        backend.bring_to_front(7094);
        backend.state.lock().refuse_focus_window_ids.push(11581);
        backend.clear_actions();

        let err = mgr
            .type_text(
                "s1",
                &ComputerScope::FullDesktop,
                TypeTextOptions {
                    text: "never-into-trae".into(),
                    x: Some(623.0),
                    y: Some(666.0),
                    element_ref: None,
                    window_id: None,
                    clear: false,
                    submit: true,
                },
            )
            .unwrap_err();
        assert!(
            matches!(
                err,
                ComputerError::TargetOccluded {
                    expected_window_id: 11581,
                    occluding_window_id: 7094,
                    ..
                }
            ),
            "expected TargetOccluded, got: {err:?}"
        );
        // Zero mouse clicks or keystrokes may reach TRAE CN!
        assert!(!backend
            .actions()
            .iter()
            .any(|a| matches!(a, MockAction::MouseClick { .. } | MockAction::TypeText(_))));
    }

    #[test]
    fn recover_driver_click_tolerates_windows_display_id_and_dwm_frame_differences() {
        // Custom mock backend where list_windows() returns PE FileDescription + display_id=Some(1)
        // while frontmost_window() returns exe stem + display_id=None + 7px DWM frame inset.
        struct WindowsStyleMock {
            inner: MockPlatformBackend,
        }
        impl PlatformBackend for WindowsStyleMock {
            fn platform_name(&self) -> &'static str {
                "windows"
            }
            fn is_supported(&self) -> bool {
                true
            }
            fn check_permissions(&self) -> crate::platform::PermissionStatus {
                self.inner.check_permissions()
            }
            fn request_permission(
                &self,
                kind: PermissionKind,
            ) -> ComputerResult<crate::platform::PermissionStatus> {
                self.inner.request_permission(kind)
            }
            fn list_displays(&self) -> ComputerResult<Vec<crate::config::DisplayInfo>> {
                self.inner.list_displays()
            }
            fn list_windows(&self) -> ComputerResult<Vec<WindowInfo>> {
                self.inner.list_windows()
            }
            fn frontmost_window(&self) -> ComputerResult<Option<WindowInfo>> {
                let Some(mut w) = self.inner.frontmost_window()? else {
                    return Ok(None);
                };
                // Simulate window_info_from_hwnd differences on Windows
                w.app_name = "chrome".into();
                w.display_id = None;
                w.x += 7;
                w.width = w.width.saturating_sub(14);
                w.height = w.height.saturating_sub(7);
                Ok(Some(w))
            }
            fn window_at_point(&self, x: i32, y: i32) -> ComputerResult<Option<WindowInfo>> {
                self.inner.window_at_point(x, y)
            }
            fn focus_window(&self, window: &WindowInfo) -> ComputerResult<()> {
                self.inner.focus_window(window)
            }
            fn capture_display(
                &self,
                display_id: Option<u32>,
                region: Option<CaptureRegion>,
            ) -> ComputerResult<crate::platform::RawCapture> {
                self.inner.capture_display(display_id, region)
            }
            fn capture_window(&self, window_id: u32) -> ComputerResult<crate::platform::RawCapture> {
                self.inner.capture_window(window_id)
            }
            fn cursor_position(&self) -> ComputerResult<(i32, i32)> {
                self.inner.cursor_position()
            }
            fn mouse_move(&self, x: i32, y: i32) -> ComputerResult<()> {
                self.inner.mouse_move(x, y)
            }
            fn mouse_down(&self, button: MouseButton) -> ComputerResult<()> {
                self.inner.mouse_down(button)
            }
            fn mouse_up(&self, button: MouseButton) -> ComputerResult<()> {
                self.inner.mouse_up(button)
            }
            fn mouse_click(
                &self,
                x: i32,
                y: i32,
                button: MouseButton,
                clicks: u8,
            ) -> ComputerResult<()> {
                self.inner.mouse_click(x, y, button, clicks)
            }
            fn mouse_scroll(&self, direction: ScrollDirection, amount: i32) -> ComputerResult<()> {
                self.inner.mouse_scroll(direction, amount)
            }
            fn key_down(&self, key: KeySpec) -> ComputerResult<()> {
                self.inner.key_down(key)
            }
            fn key_up(&self, key: KeySpec) -> ComputerResult<()> {
                self.inner.key_up(key)
            }
            fn key_tap(&self, key: KeySpec) -> ComputerResult<()> {
                self.inner.key_tap(key)
            }
            fn type_text(&self, text: &str) -> ComputerResult<()> {
                self.inner.type_text(text)
            }
            fn release_all_inputs(&self) -> ComputerResult<()> {
                self.inner.release_all_inputs()
            }
        }

        let tmp = TempDir::new().unwrap();
        let mut cfg = ComputerConfig::new(tmp.path().join("screenshots"));
        cfg.self_pid = 9999;
        let expected = win(
            5001,
            3100,
            "Google Chrome",
            "chrome.exe",
            "Ollie Docs",
            0,
            0,
            1200,
            800,
            true,
        );
        let backend = Arc::new(WindowsStyleMock {
            inner: MockPlatformBackend::with_state(MockPlatformState {
                windows: vec![expected.clone()],
                ..Default::default()
            }),
        });
        let mgr = ComputerManager::with_backend(cfg, backend.clone());
        let scope = ComputerScope::LockedWindow {
            window_id: 5001,
            pid: 3100,
            app_name: "Google Chrome".into(),
            title: "Ollie Docs".into(),
        };

        let mut expected_no_display = expected.clone();
        expected_no_display.display_id = None;
        mgr.recover_driver_click("s1", &scope, &expected_no_display, (400, 300), || false)
            .expect("Windows-style metadata differences must not break recover_driver_click");
        assert!(matches!(
            backend.inner.actions().as_slice(),
            [MockAction::MouseClick { x: 400, y: 300, clicks: 1, .. }]
        ));
    }

    #[test]
    fn element_ref_physical_fallback_enforces_bounds_and_occlusion_for_click_scroll_type() {
        let (_tmp, backend, mgr) = setup_manager(vec![
            win(200, 500, "OtherApp", "other.app", "Covering", 0, 0, 1440, 900, true),
            win(100, 300, "Notes", "com.apple.Notes", "Doc", 0, 0, 800, 600, false),
        ]);
        backend.set_ax_tree(
            100,
            vec![
                AccessibilityNode {
                    role: "button".into(),
                    title: "Submit".into(),
                    value: None,
                    enabled: true,
                    focused: false,
                    is_secure: false,
                    x: 100,
                    y: 100,
                    width: 80,
                    height: 30,
                    depth: 1,
                    ax_path: vec![0],
                },
                AccessibilityNode {
                    role: "button".into(),
                    title: "OffWindow".into(),
                    value: None,
                    enabled: true,
                    focused: false,
                    is_secure: false,
                    x: 1200,
                    y: 700,
                    width: 80,
                    height: 30,
                    depth: 1,
                    ax_path: vec![1],
                },
            ],
        );

        mgr.snapshot(
            "s1",
            &ComputerScope::FullDesktop,
            SnapshotOptions {
                window_id: Some(100),
                ..Default::default()
            },
        )
        .unwrap();

        // Out-of-bounds element_ref center fails before clicking/scrolling/typing
        assert!(matches!(
            mgr.click(
                "s1",
                &ComputerScope::FullDesktop,
                ClickOptions {
                    element_ref: Some("u2".into()),
                    ..Default::default()
                }
            ),
            Err(ComputerError::OutOfBounds { .. })
        ));
        assert!(matches!(
            mgr.scroll(
                "s1",
                &ComputerScope::FullDesktop,
                ScrollOptions {
                    direction: ScrollDirection::Down,
                    amount: 3,
                    x: None,
                    y: None,
                    element_ref: Some("u2".into()),
                }
            ),
            Err(ComputerError::OutOfBounds { .. })
        ));
        assert!(matches!(
            mgr.type_text(
                "s1",
                &ComputerScope::FullDesktop,
                TypeTextOptions {
                    text: "hi".into(),
                    x: None,
                    y: None,
                    element_ref: Some("u2".into()),
                    window_id: None,
                    clear: false,
                    submit: false,
                }
            ),
            Err(ComputerError::OutOfBounds { .. })
        ));

        // Persistent occlusion on u1 fails closed with TargetOccluded for click, scroll, and type_text
        backend.state.lock().refuse_focus_window_ids.push(100);
        backend.clear_actions();
        assert!(matches!(
            mgr.click(
                "s1",
                &ComputerScope::FullDesktop,
                ClickOptions {
                    element_ref: Some("u1".into()),
                    ..Default::default()
                }
            ),
            Err(ComputerError::TargetOccluded {
                expected_window_id: 100,
                occluding_window_id: 200,
                ..
            })
        ));
        assert!(matches!(
            mgr.scroll(
                "s1",
                &ComputerScope::FullDesktop,
                ScrollOptions {
                    direction: ScrollDirection::Down,
                    amount: 3,
                    x: None,
                    y: None,
                    element_ref: Some("u1".into()),
                }
            ),
            Err(ComputerError::TargetOccluded {
                expected_window_id: 100,
                occluding_window_id: 200,
                ..
            })
        ));
        assert!(matches!(
            mgr.type_text(
                "s1",
                &ComputerScope::FullDesktop,
                TypeTextOptions {
                    text: "hi".into(),
                    x: None,
                    y: None,
                    element_ref: Some("u1".into()),
                    window_id: None,
                    clear: false,
                    submit: false,
                }
            ),
            Err(ComputerError::TargetOccluded {
                expected_window_id: 100,
                occluding_window_id: 200,
                ..
            })
        ));
        assert!(!backend.actions().iter().any(|a| matches!(
            a,
            MockAction::MouseClick { .. } | MockAction::MouseScroll { .. } | MockAction::TypeText(_)
        )));
    }

    #[test]
    fn move_drag_enforces_viewport_occlusion_and_mid_drag_safety_guard() {
        // 1. Occluded window-scoped viewport rejects drag
        let (_tmp, backend, mgr) = setup_manager(vec![
            win(200, 500, "Cover", "cover.app", "Top", 0, 0, 1440, 900, true),
            win(100, 300, "Canvas", "canvas.app", "Board", 0, 0, 1440, 900, false),
        ]);
        mgr.screenshot(
            "s1",
            &ComputerScope::FullDesktop,
            ScreenshotOptions {
                window_id: Some(100),
                ..Default::default()
            },
        )
        .unwrap();
        backend.state.lock().refuse_focus_window_ids.push(100);
        assert!(matches!(
            mgr.move_drag(
                "s1",
                &ComputerScope::FullDesktop,
                MoveDragOptions {
                    action: MoveDragAction::Drag,
                    from_x: Some(100.0),
                    from_y: Some(100.0),
                    x: 400.0,
                    y: 400.0,
                    button: MouseButton::Left,
                    steps: Some(4),
                    step_interval_ms: Some(0),
                },
                None,
            ),
            Err(ComputerError::TargetOccluded {
                expected_window_id: 100,
                occluding_window_id: 200,
                ..
            })
        ));

        // 2. Drag crossing over a blocked Terminal window mid-path aborts and releases mouse button!
        let (_tmp2, backend2, mgr2) = setup_manager(vec![
            win(300, 600, "Terminal", "com.apple.Terminal", "zsh", 400, 0, 200, 900, false),
            win(100, 300, "Canvas", "canvas.app", "Board", 0, 0, 1440, 900, true),
        ]);
        mgr2.screenshot("s2", &ComputerScope::FullDesktop, ScreenshotOptions::default())
            .unwrap();
        let err = mgr2
            .move_drag(
                "s2",
                &ComputerScope::FullDesktop,
                MoveDragOptions {
                    action: MoveDragAction::Drag,
                    from_x: Some(100.0),
                    from_y: Some(300.0),
                    x: 900.0,
                    y: 300.0,
                    button: MouseButton::Left,
                    steps: Some(10),
                    step_interval_ms: Some(0),
                },
                None,
            )
            .unwrap_err();
        assert!(matches!(
            err,
            ComputerError::BlockedTarget {
                reason: BlockReason::Terminal,
                ..
            }
        ));
        // PressedInputGuard must have released the mouse button on error
        assert!(backend2
            .actions()
            .iter()
            .any(|a| matches!(a, MockAction::MouseUp(MouseButton::Left))));
    }

    #[test]
    fn verify_frontmost_for_typing_fails_closed_when_frontmost_is_none_under_locked_scope() {
        let (_tmp, _backend, mgr) = setup_manager(vec![]);
        let guard = SafetyGuard::from_config(&mgr.config());
        let scope = ComputerScope::LockedWindow {
            window_id: 100,
            pid: 300,
            app_name: "Notes".into(),
            title: "Doc".into(),
        };
        assert!(matches!(
            mgr.verify_frontmost_for_typing("s1", &guard, &scope, Some(100)),
            Err(ComputerError::ScopeViolation { .. })
        ));
    }
}
