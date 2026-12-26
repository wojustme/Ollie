//! Zero-dependency no-op/unsupported platform stub for Linux and other unsupported targets.
//!
//! Ensures `ubuntu-latest` CI builds `ollie-computer` cleanly without X11/Wayland/PipeWire headers.

use crate::config::{
    CaptureRegion, DisplayInfo, MouseButton, PermissionKind, ScrollDirection, WindowInfo,
};
use crate::error::{ComputerError, ComputerResult};
use crate::input::KeySpec;
use crate::platform::{PermissionStatus, PlatformBackend, RawCapture};

#[derive(Debug, Default)]
pub struct StubBackend;

impl StubBackend {
    pub fn new() -> Self {
        Self
    }

    fn unsupported<T>(&self) -> ComputerResult<T> {
        Err(ComputerError::UnsupportedPlatform(format!(
            "Desktop automation is only supported on macOS and Windows (current OS: '{}').",
            std::env::consts::OS
        )))
    }
}

impl PlatformBackend for StubBackend {
    fn platform_name(&self) -> &'static str {
        std::env::consts::OS
    }

    fn is_supported(&self) -> bool {
        false
    }

    fn check_permissions(&self) -> PermissionStatus {
        PermissionStatus {
            supported: false,
            platform: std::env::consts::OS,
            screen_recording_granted: false,
            accessibility_granted: false,
            needs_restart_after_grant: false,
        }
    }

    fn request_permission(&self, _kind: PermissionKind) -> ComputerResult<PermissionStatus> {
        self.unsupported()
    }

    fn list_displays(&self) -> ComputerResult<Vec<DisplayInfo>> {
        self.unsupported()
    }

    fn list_windows(&self) -> ComputerResult<Vec<WindowInfo>> {
        self.unsupported()
    }

    fn frontmost_window(&self) -> ComputerResult<Option<WindowInfo>> {
        self.unsupported()
    }

    fn window_at_point(&self, _x: i32, _y: i32) -> ComputerResult<Option<WindowInfo>> {
        self.unsupported()
    }

    fn focus_window(&self, _window: &WindowInfo) -> ComputerResult<()> {
        self.unsupported()
    }

    fn capture_display(
        &self,
        _display_id: Option<u32>,
        _region: Option<CaptureRegion>,
    ) -> ComputerResult<RawCapture> {
        self.unsupported()
    }

    fn capture_window(&self, _window_id: u32) -> ComputerResult<RawCapture> {
        self.unsupported()
    }

    fn cursor_position(&self) -> ComputerResult<(i32, i32)> {
        self.unsupported()
    }

    fn mouse_move(&self, _x: i32, _y: i32) -> ComputerResult<()> {
        self.unsupported()
    }

    fn mouse_down(&self, _button: MouseButton) -> ComputerResult<()> {
        self.unsupported()
    }

    fn mouse_up(&self, _button: MouseButton) -> ComputerResult<()> {
        self.unsupported()
    }

    fn mouse_click(
        &self,
        _x: i32,
        _y: i32,
        _button: MouseButton,
        _clicks: u8,
    ) -> ComputerResult<()> {
        self.unsupported()
    }

    fn mouse_scroll(&self, _direction: ScrollDirection, _amount: i32) -> ComputerResult<()> {
        self.unsupported()
    }

    fn key_down(&self, _key: KeySpec) -> ComputerResult<()> {
        self.unsupported()
    }

    fn key_up(&self, _key: KeySpec) -> ComputerResult<()> {
        self.unsupported()
    }

    fn key_tap(&self, _key: KeySpec) -> ComputerResult<()> {
        self.unsupported()
    }

    fn type_text(&self, _text: &str) -> ComputerResult<()> {
        self.unsupported()
    }

    fn release_all_inputs(&self) -> ComputerResult<()> {
        Ok(())
    }
}
