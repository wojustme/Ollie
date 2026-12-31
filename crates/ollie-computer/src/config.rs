//! Configuration and shared domain types for `ollie-computer`.

use std::fmt;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tokio::sync::Notify;

use crate::error::{ComputerError, ComputerResult};

/// Minimum allowed maximum screenshot dimension (in pixels).
pub const MIN_SCREENSHOT_DIMENSION: u32 = 640;
/// Maximum allowed maximum screenshot dimension (in pixels).
pub const MAX_SCREENSHOT_DIMENSION: u32 = 2560;
/// Default maximum screenshot dimension (longest edge in pixels).
pub const DEFAULT_MAX_SCREENSHOT_DIMENSION: u32 = 1280;
/// Default screenshot ring-buffer retention count.
pub const DEFAULT_MAX_SCREENSHOTS: usize = 100;
/// Default screenshot TTL in seconds (24 hours).
pub const DEFAULT_SCREENSHOT_TTL_SECS: u64 = 86_400;
/// Default JPEG quality (0..=100).
pub const DEFAULT_JPEG_QUALITY: u8 = 82;
/// Default smooth drag interpolation steps.
pub const DEFAULT_DRAG_STEPS: u32 = 12;
/// Default sleep interval between smooth drag steps in milliseconds.
pub const DEFAULT_DRAG_STEP_INTERVAL_MS: u64 = 8;
/// Default physical mouse takeover threshold in logical pixels.
pub const DEFAULT_TAKEOVER_THRESHOLD_PX: f64 = 120.0;

/// Default self app/process identifiers for Ollie Desktop anti-clickjacking protection.
pub fn default_self_app_names() -> Vec<String> {
    vec![
        "Ollie".to_string(),
        "Ollie Desktop".to_string(),
        "ollie-desktop".to_string(),
        "dev.ollie.desktop".to_string(),
        "com.ollie.desktop".to_string(),
    ]
}

/// Runtime configuration for `ComputerManager` and `SafetyGuard`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerConfig {
    /// Directory where captured JPEG screenshots are persisted.
    pub screenshots_dir: PathBuf,
    /// Longest edge of downscaled screenshots (clamped to `640..=2560`, default `1280`).
    #[serde(default = "default_max_screenshot_dimension")]
    pub max_screenshot_dimension: u32,
    /// Whether desktop terminal emulators are permitted targets (default `false`).
    #[serde(default)]
    pub allow_terminal_apps: bool,
    /// Whether password manager apps are permitted targets (default `false`).
    #[serde(default)]
    pub allow_password_managers: bool,
    /// Additional user-configured blocked app / process / bundle names.
    #[serde(default)]
    pub custom_blocked_apps: Vec<String>,
    /// PID of the Ollie host process itself (hard-locked, never unlockable).
    #[serde(default = "std::process::id")]
    pub self_pid: u32,
    /// Maximum number of screenshots retained in `screenshots_dir` (default `100`).
    #[serde(default = "default_max_screenshots")]
    pub max_screenshots: usize,
    /// Maximum age of retained screenshots in seconds (default `86400` = 24h).
    #[serde(default = "default_screenshot_ttl_secs")]
    pub screenshot_ttl_secs: u64,
    /// Physical mouse deviation threshold (in logical px) triggering `UserTakeover` (default `120.0`).
    #[serde(default = "default_takeover_threshold_px")]
    pub takeover_threshold_px: f64,
    /// Process/app/bundle names identifying Ollie itself (hard-locked, never unlockable).
    #[serde(default = "default_self_app_names")]
    pub self_app_names: Vec<String>,
    /// When true in Native mode, briefly focus target window for input and immediately restore
    /// the previously focused app after the interaction finishes.
    #[serde(default)]
    pub restore_previous_focus: bool,
}

fn default_max_screenshot_dimension() -> u32 {
    DEFAULT_MAX_SCREENSHOT_DIMENSION
}

fn default_max_screenshots() -> usize {
    DEFAULT_MAX_SCREENSHOTS
}

fn default_screenshot_ttl_secs() -> u64 {
    DEFAULT_SCREENSHOT_TTL_SECS
}

fn default_takeover_threshold_px() -> f64 {
    DEFAULT_TAKEOVER_THRESHOLD_PX
}

impl ComputerConfig {
    /// Create a new configuration pointing at `screenshots_dir` with safe defaults.
    pub fn new(screenshots_dir: PathBuf) -> Self {
        Self {
            screenshots_dir,
            max_screenshot_dimension: DEFAULT_MAX_SCREENSHOT_DIMENSION,
            allow_terminal_apps: false,
            allow_password_managers: false,
            custom_blocked_apps: Vec::new(),
            self_pid: std::process::id(),
            max_screenshots: DEFAULT_MAX_SCREENSHOTS,
            screenshot_ttl_secs: DEFAULT_SCREENSHOT_TTL_SECS,
            takeover_threshold_px: DEFAULT_TAKEOVER_THRESHOLD_PX,
            self_app_names: default_self_app_names(),
            restore_previous_focus: false,
        }
    }

    /// Returns `max_screenshot_dimension` clamped to `640..=2560`.
    pub fn clamped_max_dimension(&self) -> u32 {
        self.max_screenshot_dimension
            .clamp(MIN_SCREENSHOT_DIMENSION, MAX_SCREENSHOT_DIMENSION)
    }

    /// Returns a validated positive takeover threshold (falling back to `120.0` if non-finite or `<= 0`).
    pub fn effective_takeover_threshold(&self) -> f64 {
        if self.takeover_threshold_px.is_finite() && self.takeover_threshold_px > 0.0 {
            self.takeover_threshold_px
        } else {
            DEFAULT_TAKEOVER_THRESHOLD_PX
        }
    }
}

impl Default for ComputerConfig {
    fn default() -> Self {
        Self::new(std::env::temp_dir().join("ollie-computer-screenshots"))
    }
}

/// Per-session desktop control scope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum ComputerScope {
    #[default]
    FullDesktop,
    #[serde(rename_all = "camelCase")]
    LockedWindow {
        window_id: u32,
        pid: u32,
        app_name: String,
        title: String,
    },
    #[serde(rename_all = "camelCase")]
    LockedApp { app_name: String },
    Paused,
}

/// Active display geometry and DPI metadata.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayInfo {
    pub display_id: u32,
    pub name: String,
    /// Origin X in OS coordinate space (macOS logical points; Windows virtual desktop px).
    pub x: i32,
    /// Origin Y in OS coordinate space.
    pub y: i32,
    /// Width in OS coordinate space.
    pub width: u32,
    /// Height in OS coordinate space.
    pub height: u32,
    /// Backing pixel scale factor (e.g., `2.0` on Retina, `1.5` at Windows 150% DPI).
    pub scale_factor: f64,
    pub is_primary: bool,
}

impl DisplayInfo {
    /// Approximate physical pixel width of this display.
    pub fn physical_width(&self) -> u32 {
        ((self.width as f64) * self.scale_factor.max(1.0)).round() as u32
    }

    /// Approximate physical pixel height of this display.
    pub fn physical_height(&self) -> u32 {
        ((self.height as f64) * self.scale_factor.max(1.0)).round() as u32
    }

    /// Returns `true` if logical point `(px, py)` lies within this display's bounds.
    pub fn contains_point(&self, px: i32, py: i32) -> bool {
        let max_x = i64::from(self.x) + i64::from(self.width);
        let max_y = i64::from(self.y) + i64::from(self.height);
        i64::from(px) >= i64::from(self.x)
            && i64::from(px) < max_x
            && i64::from(py) >= i64::from(self.y)
            && i64::from(py) < max_y
    }
}

/// Metadata for a visible desktop window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowInfo {
    pub window_id: u32,
    pub app_name: String,
    pub process_name: String,
    pub pid: u32,
    pub title: String,
    pub display_id: Option<u32>,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub is_focused: bool,
    #[serde(default)]
    pub is_minimized: bool,
    pub blocked_reason: Option<String>,
}

impl WindowInfo {
    /// Returns `true` if logical point `(px, py)` falls inside this window rectangle.
    pub fn contains_point(&self, px: i32, py: i32) -> bool {
        let max_x = i64::from(self.x) + i64::from(self.width);
        let max_y = i64::from(self.y) + i64::from(self.height);
        i64::from(px) >= i64::from(self.x)
            && i64::from(px) < max_x
            && i64::from(py) >= i64::from(self.y)
            && i64::from(py) < max_y
    }

    /// Center point of this window in OS logical coordinates.
    pub fn center_point(&self) -> (i32, i32) {
        (
            self.x.saturating_add((self.width / 2) as i32),
            self.y.saturating_add((self.height / 2) as i32),
        )
    }
}

/// OS permission types probed and requested by `doctor`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionKind {
    ScreenRecording,
    Accessibility,
}

impl fmt::Display for PermissionKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ScreenRecording => write!(f, "screen_recording"),
            Self::Accessibility => write!(f, "accessibility"),
        }
    }
}

impl FromStr for PermissionKind {
    type Err = ComputerError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "screen_recording" | "screenrecording" | "screen-recording" => {
                Ok(Self::ScreenRecording)
            }
            "accessibility" | "ax" => Ok(Self::Accessibility),
            other => Err(ComputerError::InvalidArgument(format!(
                "Unknown permission kind '{other}'. Expected 'screen_recording' or 'accessibility'."
            ))),
        }
    }
}

/// Non-intrusive health & permission diagnostic report for Computer-Use.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub supported: bool,
    pub platform: String,
    pub screen_recording_granted: bool,
    pub accessibility_granted: bool,
    pub needs_restart_after_grant: bool,
    pub displays: Vec<DisplayInfo>,
    pub screenshot_count: u32,
    pub screenshot_bytes: u64,
    pub screenshots_dir: String,
    pub error: Option<String>,
}

impl DoctorReport {
    /// Serialize this diagnostic report into a JSON value.
    pub fn to_json_value(&self) -> serde_json::Value {
        serde_json::to_value(self).unwrap_or(serde_json::Value::Null)
    }
}

/// Mouse button for click and drag actions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MouseButton {
    #[default]
    Left,
    Right,
    Middle,
}

impl FromStr for MouseButton {
    type Err = ComputerError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "left" => Ok(Self::Left),
            "right" => Ok(Self::Right),
            "middle" => Ok(Self::Middle),
            other => Err(ComputerError::InvalidArgument(format!(
                "Unknown mouse button '{other}'. Expected 'left', 'right', or 'middle'."
            ))),
        }
    }
}

/// Keyboard modifier key for click and shortcut chords.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeyModifier {
    Meta,
    Ctrl,
    Alt,
    Shift,
}

impl FromStr for KeyModifier {
    type Err = ComputerError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "meta" | "cmd" | "command" | "super" | "win" | "windows" => Ok(Self::Meta),
            "ctrl" | "control" => Ok(Self::Ctrl),
            "alt" | "option" | "opt" => Ok(Self::Alt),
            "shift" => Ok(Self::Shift),
            other => Err(ComputerError::InvalidArgument(format!(
                "Unknown key modifier '{other}'. Expected 'meta', 'ctrl', 'alt', or 'shift'."
            ))),
        }
    }
}

/// Scroll direction for mouse wheel synthesis.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScrollDirection {
    Up,
    Down,
    Left,
    Right,
}

impl FromStr for ScrollDirection {
    type Err = ComputerError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "up" => Ok(Self::Up),
            "down" => Ok(Self::Down),
            "left" => Ok(Self::Left),
            "right" => Ok(Self::Right),
            other => Err(ComputerError::InvalidArgument(format!(
                "Unknown scroll direction '{other}'. Expected 'up', 'down', 'left', or 'right'."
            ))),
        }
    }
}

/// Optional sub-region in OS logical coordinates (relative to display origin) for partial capture.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureRegion {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl CaptureRegion {
    /// Validate that width and height are non-zero.
    pub fn validate(&self) -> ComputerResult<()> {
        if self.width == 0 || self.height == 0 {
            return Err(ComputerError::InvalidArgument(format!(
                "Capture region width and height must be positive, got {}x{}",
                self.width, self.height
            )));
        }
        Ok(())
    }
}

/// Lightweight cloneable cancellation flag shared across long-running drag/wait operations.
#[derive(Debug, Clone, Default)]
pub struct CancelFlag {
    cancelled: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl CancelFlag {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    pub async fn cancelled(&self) {
        if self.is_cancelled() {
            return;
        }
        let notified = self.notify.notified();
        if self.is_cancelled() {
            return;
        }
        notified.await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_clamps_screenshot_dimension() {
        let mut cfg = ComputerConfig::new(PathBuf::from("/tmp/shots"));
        assert_eq!(cfg.clamped_max_dimension(), 1280);

        cfg.max_screenshot_dimension = 100;
        assert_eq!(cfg.clamped_max_dimension(), MIN_SCREENSHOT_DIMENSION);

        cfg.max_screenshot_dimension = 9999;
        assert_eq!(cfg.clamped_max_dimension(), MAX_SCREENSHOT_DIMENSION);

        cfg.max_screenshot_dimension = 1568;
        assert_eq!(cfg.clamped_max_dimension(), 1568);
    }

    #[test]
    fn scope_serde_wire_format_matches_spec() {
        let full = serde_json::to_value(ComputerScope::FullDesktop).unwrap();
        assert_eq!(full, serde_json::json!({ "mode": "full_desktop" }));

        let locked = serde_json::to_value(ComputerScope::LockedWindow {
            window_id: 42,
            pid: 1234,
            app_name: "Safari".into(),
            title: "Docs".into(),
        })
        .unwrap();
        assert_eq!(
            locked,
            serde_json::json!({
                "mode": "locked_window",
                "windowId": 42,
                "pid": 1234,
                "appName": "Safari",
                "title": "Docs"
            })
        );

        let app = serde_json::to_value(ComputerScope::LockedApp {
            app_name: "Figma".into(),
        })
        .unwrap();
        assert_eq!(
            app,
            serde_json::json!({ "mode": "locked_app", "appName": "Figma" })
        );

        let paused = serde_json::to_value(ComputerScope::Paused).unwrap();
        assert_eq!(paused, serde_json::json!({ "mode": "paused" }));
    }

    #[test]
    fn enum_parsers_handle_aliases() {
        assert_eq!("cmd".parse::<KeyModifier>().unwrap(), KeyModifier::Meta);
        assert_eq!("control".parse::<KeyModifier>().unwrap(), KeyModifier::Ctrl);
        assert_eq!("option".parse::<KeyModifier>().unwrap(), KeyModifier::Alt);
        assert_eq!("SHIFT".parse::<KeyModifier>().unwrap(), KeyModifier::Shift);
        assert!("bogus".parse::<KeyModifier>().is_err());

        assert_eq!("left".parse::<MouseButton>().unwrap(), MouseButton::Left);
        assert_eq!("right".parse::<MouseButton>().unwrap(), MouseButton::Right);
        assert_eq!(
            "middle".parse::<MouseButton>().unwrap(),
            MouseButton::Middle
        );

        assert_eq!("up".parse::<ScrollDirection>().unwrap(), ScrollDirection::Up);
        assert_eq!(
            "down".parse::<ScrollDirection>().unwrap(),
            ScrollDirection::Down
        );
        assert_eq!(
            "screen_recording".parse::<PermissionKind>().unwrap(),
            PermissionKind::ScreenRecording
        );
        assert_eq!(
            "accessibility".parse::<PermissionKind>().unwrap(),
            PermissionKind::Accessibility
        );
    }
}
