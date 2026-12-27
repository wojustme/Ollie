//! High-level `ComputerManager` orchestrating safety guards, HiDPI coordinate mapping,
//! HUD hiding during capture, focus restoration after approvals, physical mouse takeover
//! detection, RAII input release, and all 11 Computer-Use tool operations.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};

use crate::capture::{
    clear_screenshots, process_and_save_capture, prune_screenshots, screenshot_stats,
    HudHideGuard, HudVisibilityHook, ScreenshotOutput, ScreenshotStats,
};
use crate::config::{
    CancelFlag, CaptureRegion, ComputerConfig, ComputerScope, DoctorReport, KeyModifier,
    MouseButton, PermissionKind, ScrollDirection, WindowInfo, DEFAULT_DRAG_STEPS,
    DEFAULT_DRAG_STEP_INTERVAL_MS,
};
use crate::coords::ViewportMapping;
use crate::doctor::{probe_doctor_with_backend, request_permission_with_backend};
use crate::error::{ComputerError, ComputerResult};
use crate::guard::{normalize_app_identifier, MouseTakeoverDetector, SafetyGuard};
use crate::input::{
    interpolate_points, parse_key_chord, select_all_chord, KeySpec, PressedInputGuard,
};
use crate::platform::{default_platform_backend, PlatformBackend};

const MAX_KEY_REPEAT: u32 = 50;
const MAX_SCROLL_AMOUNT: i32 = 50;
const MIN_WAIT_MS: u64 = 100;
const MAX_WAIT_MS: u64 = 15_000;
const WAIT_POLL_INTERVAL_MS: u64 = 100;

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
    pub x: f64,
    pub y: f64,
    pub window_id: Option<u32>,
    #[serde(default)]
    pub button: MouseButton,
    #[serde(default = "default_clicks")]
    pub clicks: u8,
    #[serde(default)]
    pub modifiers: Vec<KeyModifier>,
}

fn default_clicks() -> u8 {
    1
}

/// Motion kind for [`ComputerManager::move_drag`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MoveDragAction {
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
    pub x: Option<f64>,
    pub y: Option<f64>,
}

fn default_scroll_amount() -> i32 {
    3
}

/// Options for [`ComputerManager::type_text`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeTextOptions {
    pub text: String,
    pub x: Option<f64>,
    pub y: Option<f64>,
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
}

/// Result returned by `press_key`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyResult {
    pub key: String,
    pub repeat: u32,
    pub target_app: Option<String>,
    pub target_window_title: Option<String>,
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
}

impl SessionState {
    fn new(threshold_px: f64) -> Self {
        Self {
            viewport: None,
            last_target_window: None,
            takeover: MouseTakeoverDetector::new(threshold_px),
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
            sessions: Mutex::new(HashMap::new()),
        }
    }

    /// Register or replace the optional HUD visibility hook invoked around screenshot capture.
    pub fn set_hud_hook(&self, hook: Option<Arc<dyn HudVisibilityHook>>) {
        *self.hud_hook.write() = hook;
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
        if matches!(scope, ComputerScope::Paused) {
            return Ok(Vec::new());
        }

        let cfg = self.config();
        let guard = SafetyGuard::from_config(&cfg);
        let raw_windows = self.backend.list_windows()?;
        let filter_lower = app_filter
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());

        let mut out = Vec::with_capacity(raw_windows.len());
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
                let app_m = win.app_name.to_ascii_lowercase().contains(needle);
                let proc_m = win.process_name.to_ascii_lowercase().contains(needle);
                let title_m = win.title.to_ascii_lowercase().contains(needle);
                if !app_m && !proc_m && !title_m {
                    continue;
                }
            }
            out.push(win);
        }
        Ok(out)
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

        let output = process_and_save_capture(
            raw,
            cfg.clamped_max_dimension(),
            cursor_logical,
            &cfg.screenshots_dir,
            cfg.max_screenshots,
            cfg.screenshot_ttl_secs,
        )?;

        let threshold = cfg.effective_takeover_threshold();
        let mut sessions = self.sessions.lock();
        let st = sessions
            .entry(session_id.to_string())
            .or_insert_with(|| SessionState::new(threshold));
        st.viewport = Some(output.viewport.clone());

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
                .find(|w| {
                    !w.is_minimized
                        && (normalize_app_identifier(&w.app_name) == needle
                            || normalize_app_identifier(&w.process_name) == needle
                            || w.app_name.to_ascii_lowercase().contains(&needle_raw)
                            || w.title.to_ascii_lowercase().contains(&needle_raw))
                })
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

    /// `computer_click`: map image coordinates to OS logical coordinates, enforce safety/scope/UIPI,
    /// restore focus if Ollie was frontmost after an approval, check physical mouse takeover,
    /// and perform click with RAII modifier release.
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
        self.check_mouse_takeover(session_id)?;

        let cfg = self.config();
        let guard = SafetyGuard::from_config(&cfg);
        let (lx, ly) = self.map_image_point(session_id, opts.x, opts.y)?;

        // If caller passed an explicit window_id, validate and ensure it is focused before hit-testing.
        if let Some(wid) = opts.window_id {
            let windows = self.backend.list_windows()?;
            let explicit = windows
                .iter()
                .find(|w| w.window_id == wid)
                .ok_or_else(|| ComputerError::WindowNotFound(format!("window #{wid}")))?;
            guard.check_window(explicit)?;
            guard.check_scope(Some(explicit), scope)?;
            self.check_uipi(explicit)?;
            if !explicit.is_focused {
                self.backend.focus_window(explicit)?;
            }
        }

        let target_win = self.validate_and_prepare_point_target(&guard, scope, lx, ly)?;

        let mut input_guard = PressedInputGuard::new(self.backend.as_ref());
        for modifier in &opts.modifiers {
            input_guard.press_modifier(*modifier)?;
        }
        self.backend
            .mouse_click(lx, ly, opts.button, opts.clicks)?;
        input_guard.release_all();

        self.record_synthetic_mouse(session_id, lx, ly);
        if let Some(ref win) = target_win {
            self.set_last_target_window(session_id, Some(win.clone()));
        }

        Ok(ActionPointResult {
            logical_x: lx,
            logical_y: ly,
            target_app: target_win.as_ref().map(|w| w.app_name.clone()),
            target_window_title: target_win.as_ref().map(|w| w.title.clone()),
            target_window_id: target_win.as_ref().map(|w| w.window_id),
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

        let target_win = self.validate_and_prepare_point_target(&guard, scope, to_x, to_y)?;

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

                let start_win =
                    self.validate_and_prepare_point_target(&guard, scope, from_x, from_y)?;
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
        })
    }

    /// `computer_scroll`: optionally position mouse at `(x, y)`, validate target safety/scope/UIPI,
    /// restore focus if Ollie stole focus during approval, and synthesize mouse wheel scroll.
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

        let (lx, ly, target_win) = match (opts.x, opts.y) {
            (Some(ix), Some(iy)) => {
                let (lx, ly) = self.map_image_point(session_id, ix, iy)?;
                let win = self.validate_and_prepare_point_target(&guard, scope, lx, ly)?;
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
                    "x and y must either both be provided or both omitted for scroll".to_string(),
                ));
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
        })
    }

    /// `computer_type`: optionally click `(x, y)` to focus field, otherwise automatically restore
    /// focus from Ollie to `last_target_window` if needed, validate target window, optionally clear
    /// (`Meta+a`/`Ctrl+a` + `Backspace`), type Unicode text directly without clipboard, and optionally submit (`Enter`).
    pub fn type_text(
        &self,
        session_id: &str,
        scope: &ComputerScope,
        opts: TypeTextOptions,
    ) -> ComputerResult<TypeResult> {
        self.ensure_accessibility()?;
        self.check_mouse_takeover(session_id)?;

        let cfg = self.config();
        let guard = SafetyGuard::from_config(&cfg);

        let target_win = match (opts.x, opts.y) {
            (Some(ix), Some(iy)) => {
                let click_res = self.click(
                    session_id,
                    scope,
                    ClickOptions {
                        x: ix,
                        y: iy,
                        window_id: None,
                        button: MouseButton::Left,
                        clicks: 1,
                        modifiers: Vec::new(),
                    },
                )?;
                // Hard pre-typing focus guard: verify the actually focused frontmost window
                // is NOT Ollie itself or any blocked/out-of-scope target before injecting keys.
                let mut frontmost = self.backend.frontmost_window()?;
                if let Some(ref fg) = frontmost {
                    if guard.is_ollie_window(fg) {
                        if let Some(wid) = click_res.target_window_id {
                            if let Some(clicked_win) = self
                                .backend
                                .list_windows()
                                .ok()
                                .and_then(|ws| ws.into_iter().find(|w| w.window_id == wid && !w.is_minimized))
                            {
                                guard.check_window(&clicked_win)?;
                                guard.check_scope(Some(&clicked_win), scope)?;
                                self.check_uipi(&clicked_win)?;
                                self.backend.focus_window(&clicked_win)?;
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
                    Some(fg.clone())
                } else {
                    click_res.target_window_id.and_then(|wid| {
                        self.backend
                            .list_windows()
                            .ok()
                            .and_then(|ws| ws.into_iter().find(|w| w.window_id == wid))
                    })
                }
            }
            (None, None) => self.ensure_target_focus_for_keyboard(session_id, &guard, scope)?,
            _ => {
                return Err(ComputerError::InvalidArgument(
                    "x and y must either both be provided or both omitted for type_text"
                        .to_string(),
                ));
            }
        };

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

                let windows = self.list_windows(scope, None, false)?;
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
                "No active screenshot viewport for this session; call computer_screenshot first."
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

    /// Validate the topmost window at `(lx, ly)` against `SafetyGuard`, `scope`, and UIPI.
    /// If Ollie took foreground focus during an approval card while `(lx, ly)` lies over a valid
    /// target window, automatically restores focus to that window and re-validates hit-testing.
    fn validate_and_prepare_point_target(
        &self,
        guard: &SafetyGuard,
        scope: &ComputerScope,
        lx: i32,
        ly: i32,
    ) -> ComputerResult<Option<WindowInfo>> {
        let hit = self.backend.window_at_point(lx, ly)?;
        if let Some(ref win) = hit {
            guard.check_window(win)?;
            guard.check_scope(Some(win), scope)?;
            self.check_uipi(win)?;

            // If Ollie took foreground during an approval card, restore target window focus first
            if let Ok(Some(fg)) = self.backend.frontmost_window() {
                if guard.is_ollie_window(&fg) && fg.window_id != win.window_id {
                    self.backend.focus_window(win)?;
                    // Re-verify hit target after focus change in case a blocked dialog popped up
                    let after = self.backend.window_at_point(lx, ly)?;
                    if let Some(ref after_win) = after {
                        guard.check_window(after_win)?;
                        guard.check_scope(Some(after_win), scope)?;
                        self.check_uipi(after_win)?;
                    } else {
                        guard.check_scope(None, scope)?;
                    }
                    return Ok(after);
                }
            }
        } else {
            guard.check_scope(None, scope)?;
        }
        Ok(hit)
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
                    x: 640.0,
                    y: 400.0,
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
                    x: 100.0,
                    y: 100.0,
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
                    x: 400.0,
                    y: 100.0,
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
                    x: 650.0,
                    y: 100.0,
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
                    x: 900.0,
                    y: 100.0,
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
                x: 800.0,
                y: 400.0,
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
                    x: 200.0,
                    y: 200.0,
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
}
