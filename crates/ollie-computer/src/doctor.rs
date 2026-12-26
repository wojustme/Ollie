//! Non-intrusive Computer-Use health diagnostics (`probe_doctor`) and user-triggered
//! OS permission requests (`request_permission`).

use crate::capture::screenshot_stats;
use crate::config::{ComputerConfig, DoctorReport, PermissionKind};
use crate::error::ComputerResult;
use crate::platform::{default_platform_backend, PlatformBackend};

/// Run a non-intrusive diagnostic probe using the provided [`PlatformBackend`].
///
/// On macOS this ONLY calls silent preflight checks (`CGPreflightScreenCaptureAccess` and
/// `AXIsProcessTrusted`) and never pops system permission dialogs.
pub fn probe_doctor_with_backend(
    config: &ComputerConfig,
    backend: &dyn PlatformBackend,
) -> DoctorReport {
    let perms = backend.check_permissions();
    let stats = screenshot_stats(&config.screenshots_dir);

    let (displays, error) = if perms.supported {
        match backend.list_displays() {
            Ok(list) => (list, None),
            Err(err) => (Vec::new(), Some(err.to_string())),
        }
    } else {
        (
            Vec::new(),
            Some(format!(
                "Computer-Use is not supported on platform '{}'",
                perms.platform
            )),
        )
    };

    DoctorReport {
        supported: perms.supported,
        platform: perms.platform.to_string(),
        screen_recording_granted: perms.screen_recording_granted,
        accessibility_granted: perms.accessibility_granted,
        needs_restart_after_grant: perms.needs_restart_after_grant,
        displays,
        screenshot_count: stats.count,
        screenshot_bytes: stats.total_bytes,
        screenshots_dir: stats.screenshots_dir.to_string_lossy().to_string(),
        error,
    }
}

/// Run a non-intrusive diagnostic probe using the current OS platform backend.
pub fn probe_doctor(config: &ComputerConfig) -> DoctorReport {
    let backend = default_platform_backend();
    probe_doctor_with_backend(config, backend.as_ref())
}

/// Explicitly trigger an OS permission prompt (only call in response to a user action in Settings)
/// using the provided [`PlatformBackend`], then return an updated [`DoctorReport`].
pub fn request_permission_with_backend(
    config: &ComputerConfig,
    backend: &dyn PlatformBackend,
    kind: PermissionKind,
) -> ComputerResult<DoctorReport> {
    let _ = backend.request_permission(kind)?;
    Ok(probe_doctor_with_backend(config, backend))
}

/// Explicitly trigger an OS permission prompt on the current OS platform backend.
pub fn request_permission(
    config: &ComputerConfig,
    kind: PermissionKind,
) -> ComputerResult<DoctorReport> {
    let backend = default_platform_backend();
    request_permission_with_backend(config, backend.as_ref(), kind)
}
