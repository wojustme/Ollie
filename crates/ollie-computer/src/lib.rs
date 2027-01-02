//! Pure-Rust cross-platform desktop automation crate for Ollie Desktop.
//!
//! Provides macOS 13.5+ and Windows 11 x64 screen capture (`xcap`), input synthesis (`enigo`),
//! HiDPI/multi-monitor coordinate mapping (`ViewportMapping`), hard-locked anti-clickjacking
//! & denylist safety guards (`SafetyGuard`), physical mouse takeover detection, HUD hide hooks,
//! non-intrusive OS permission diagnostics (`doctor`), and a zero-system-lib stub on Linux.

pub mod capture;
pub mod config;
pub mod coords;
pub mod doctor;
pub mod error;
pub mod guard;
pub mod input;
pub mod manager;
pub mod platform;
pub mod snapshot;

pub use capture::{
    clear_screenshots, compute_thumbnail_and_diff, content_fingerprint_base64, downscale_image,
    draw_cursor_crosshair, encode_jpeg, prune_screenshots, save_screenshot_and_prune,
    save_screenshot_base64_and_prune, save_screenshot_bytes_and_prune, screenshot_stats,
    FrameThumb, HudHideGuard, HudVisibilityHook, ScreenshotDiff, ScreenshotOutput,
    ScreenshotStats,
};
pub use config::{
    CancelFlag, CaptureRegion, ComputerConfig, ComputerScope, DisplayInfo, DoctorReport,
    KeyModifier, MouseButton, PermissionKind, ScrollDirection, WindowInfo,
    DEFAULT_DRAG_STEPS, DEFAULT_DRAG_STEP_INTERVAL_MS, DEFAULT_JPEG_QUALITY,
    DEFAULT_MAX_SCREENSHOTS, DEFAULT_MAX_SCREENSHOT_DIMENSION, DEFAULT_SCREENSHOT_TTL_SECS,
    DEFAULT_TAKEOVER_THRESHOLD_PX, MAX_SCREENSHOT_DIMENSION, MIN_SCREENSHOT_DIMENSION,
};
pub use coords::{compute_scaled_dimensions, ViewportMapping};
pub use doctor::{
    probe_doctor, probe_doctor_with_backend, request_permission, request_permission_with_backend,
};
pub use error::{ComputerError, ComputerResult};
pub use guard::{
    normalize_app_identifier, BlockReason, MouseTakeoverDetector, SafetyGuard,
};
pub use input::{
    interpolate_points, parse_key_chord, select_all_chord, KeyChord, KeySpec, PressedInputGuard,
};
pub use manager::{
    ActionPointResult, BatchOptions, BatchResult, BatchStep, BatchStepResult, ClickFeedbackHook,
    ClickOptions, ComputerManager, ComputerStatusReport, CursorPosition, KeyResult,
    MoveDragAction, MoveDragOptions, ScreenshotOptions, ScrollOptions, TypeResult,
    TypeTextOptions, WaitOptions, WaitResult, DEFAULT_BATCH_DELAY_MS, MAX_BATCH_DELAY_MS,
    MAX_BATCH_STEPS,
};
pub use platform::{
    default_platform_backend, MockAction, MockPlatformBackend, MockPlatformState,
    PermissionStatus, PlatformBackend, RawCapture,
};
pub use snapshot::{
    build_snapshot_output, format_snapshot_tree, normalize_element_ref, AccessibilityNode,
    SnapshotElement, SnapshotOptions, SnapshotOutput, DEFAULT_SNAPSHOT_MAX_DEPTH,
    DEFAULT_SNAPSHOT_MAX_ELEMENTS, DEFAULT_SNAPSHOT_TIMEOUT_MS, MAX_SNAPSHOT_MAX_DEPTH,
    MAX_SNAPSHOT_MAX_ELEMENTS, MAX_SNAPSHOT_TIMEOUT_MS, MAX_SNAPSHOT_TREE_BYTES,
    MIN_SNAPSHOT_MAX_DEPTH, MIN_SNAPSHOT_MAX_ELEMENTS, MIN_SNAPSHOT_TIMEOUT_MS,
};
