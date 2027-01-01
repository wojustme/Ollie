//! Error types for the `ollie-computer` desktop automation crate.

use thiserror::Error;

use crate::config::PermissionKind;
use crate::guard::BlockReason;

/// Unified error type returned by `ollie-computer` operations.
#[derive(Debug, Error)]
pub enum ComputerError {
    #[error("Missing OS permission ({permission}): {detail}")]
    PermissionDenied {
        permission: PermissionKind,
        detail: String,
    },

    #[error("Blocked target '{app_name}' ({reason}): {detail}")]
    BlockedTarget {
        reason: BlockReason,
        app_name: String,
        detail: String,
    },

    #[error("Scope violation: {detail}")]
    ScopeViolation { detail: String },

    #[error(
        "Paused: detected physical mouse takeover by user (cursor moved {distance:.0}px from expected ({}, {}) to ({}, {})). Ask the user before resuming desktop control.",
        expected.0,
        expected.1,
        actual.0,
        actual.1
    )]
    UserTakeover {
        expected: (i32, i32),
        actual: (i32, i32),
        distance: f64,
    },

    #[error("Target window '{app_name}' (pid {pid}) runs with Administrator privileges (UIPI blocked)")]
    UipiElevated { app_name: String, pid: u32 },

    #[error("Window not found: {0}")]
    WindowNotFound(String),

    #[error(
        "Target window '{expected_app}' (#{expected_window_id}) is occluded at the requested point by '{occluding_app}' (#{occluding_window_id}). Call ollie_tool_computer_focus_window first or verify the target window is visible."
    )]
    TargetOccluded {
        expected_app: String,
        expected_window_id: u32,
        occluding_app: String,
        occluding_window_id: u32,
    },

    #[error("Coordinate ({x:.1}, {y:.1}) is outside viewport bounds ({width}x{height})")]
    OutOfBounds {
        x: f64,
        y: f64,
        width: u32,
        height: u32,
    },

    #[error("Computer-Use is not supported on this platform: {0}")]
    UnsupportedPlatform(String),

    #[error("Screen capture failed: {0}")]
    CaptureFailed(String),

    #[error("Input synthesis failed: {0}")]
    InputFailed(String),

    #[error("Operation cancelled: {0}")]
    Cancelled(String),

    #[error("Invalid argument: {0}")]
    InvalidArgument(String),

    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
}

impl ComputerError {
    /// Returns `true` if this error represents a physical user mouse takeover.
    pub fn is_user_takeover(&self) -> bool {
        matches!(self, Self::UserTakeover { .. })
    }

    /// Returns `true` if this error represents a missing OS permission.
    pub fn is_permission_denied(&self) -> bool {
        matches!(self, Self::PermissionDenied { .. })
    }

    /// Returns `true` if this error was caused by a safety denylist or scope violation.
    pub fn is_blocked(&self) -> bool {
        matches!(
            self,
            Self::BlockedTarget { .. } | Self::ScopeViolation { .. } | Self::UipiElevated { .. }
        )
    }
}

/// Convenience result alias for `ollie-computer`.
pub type ComputerResult<T> = Result<T, ComputerError>;
