//! Cross-platform OS backend trait (`PlatformBackend`), OS selection, and deterministic
//! `MockPlatformBackend` for unit and integration testing.

use std::collections::HashMap;
use std::sync::Arc;

use image::RgbaImage;
use parking_lot::Mutex;

use crate::config::{
    CaptureRegion, DisplayInfo, MouseButton, PermissionKind, ScrollDirection, WindowInfo,
};
use crate::error::{ComputerError, ComputerResult};
use crate::input::KeySpec;
use crate::snapshot::{AccessibilityNode, SnapshotOptions};

#[cfg(target_os = "macos")]
mod macos;
#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
pub(crate) mod stub;
#[cfg(target_os = "windows")]
mod windows;

/// Raw screenshot capture returned by a [`PlatformBackend`] prior to downscaling and JPEG encoding.
#[derive(Debug, Clone)]
pub struct RawCapture {
    pub image: RgbaImage,
    pub logical_x: i32,
    pub logical_y: i32,
    pub logical_width: u32,
    pub logical_height: u32,
    pub display_id: Option<u32>,
    pub window_id: Option<u32>,
    pub target_label: String,
}

/// Snapshot of OS Computer-Use permissions returned by [`PlatformBackend::check_permissions`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionStatus {
    pub supported: bool,
    pub platform: &'static str,
    pub screen_recording_granted: bool,
    pub accessibility_granted: bool,
    pub needs_restart_after_grant: bool,
}

/// OS abstraction layer implemented for macOS, Windows, Linux stub, and deterministic test mocks.
pub trait PlatformBackend: Send + Sync {
    /// Short OS platform name (`"macos"`, `"windows"`, `"linux"`, ...).
    fn platform_name(&self) -> &'static str;

    /// Whether desktop automation is supported on this platform.
    fn is_supported(&self) -> bool;

    /// Non-intrusive permission preflight (must NEVER pop an OS authorization dialog).
    fn check_permissions(&self) -> PermissionStatus;

    /// Explicitly request an OS permission (only triggered by user action in Settings).
    fn request_permission(&self, kind: PermissionKind) -> ComputerResult<PermissionStatus>;

    /// Enumerate all active displays.
    fn list_displays(&self) -> ComputerResult<Vec<DisplayInfo>>;

    /// Enumerate visible desktop windows in front-to-back z-order.
    ///
    /// Implementations should include Ollie's own windows and OS security dialogs so that
    /// [`crate::guard::SafetyGuard`] can classify and block them accurately.
    fn list_windows(&self) -> ComputerResult<Vec<WindowInfo>>;

    /// Return the currently focused/frontmost visible window, if any.
    fn frontmost_window(&self) -> ComputerResult<Option<WindowInfo>>;

    /// Hit-test the topmost visible window covering OS logical coordinate `(x, y)`.
    fn window_at_point(&self, x: i32, y: i32) -> ComputerResult<Option<WindowInfo>>;

    /// Foreground recovery is stricter than a normal desktop hit test. Never
    /// redirect a refused action to a different window, even with full scope.
    fn recovery_point_matches(&self, target: &WindowInfo, x: i32, y: i32) -> ComputerResult<bool> {
        Ok(self.window_at_point(x, y)?.is_some_and(|w| {
            w.pid == target.pid && w.window_id == target.window_id
        }))
    }

    /// Check whether `window`'s owning process is elevated (Windows UIPI).
    /// Returns `Ok(false)` on platforms without UIPI.
    fn is_window_elevated(&self, window: &WindowInfo) -> ComputerResult<bool> {
        let _ = window;
        Ok(false)
    }

    /// Bring `window` to foreground and focus it.
    fn focus_window(&self, window: &WindowInfo) -> ComputerResult<()>;

    /// Return the currently frontmost application PID, if known.
    fn frontmost_pid(&self) -> Option<u32> {
        self.frontmost_window().ok().flatten().map(|w| w.pid)
    }

    /// Best-effort restore focus to a previously frontmost application PID (brief-foreground mode).
    fn activate_pid(&self, _pid: u32) -> ComputerResult<()> {
        Ok(())
    }

    /// Launch or unhide an installed application by validated exact name or bundle ID.
    fn launch_app(&self, _app_or_bundle: &str) -> ComputerResult<()> {
        Err(ComputerError::UnsupportedPlatform(
            "Launching closed applications natively is not supported on this platform.".into(),
        ))
    }

    /// Capture an entire display (or primary display when `display_id` is `None`),
    /// optionally cropped to a sub-region relative to the display origin.
    fn capture_display(
        &self,
        display_id: Option<u32>,
        region: Option<CaptureRegion>,
    ) -> ComputerResult<RawCapture>;

    /// Capture a single window by its platform window ID.
    fn capture_window(&self, window_id: u32) -> ComputerResult<RawCapture>;

    /// Query the current physical mouse cursor position in OS logical coordinates.
    fn cursor_position(&self) -> ComputerResult<(i32, i32)>;

    /// Move the mouse cursor to OS logical coordinate `(x, y)`.
    fn mouse_move(&self, x: i32, y: i32) -> ComputerResult<()>;

    /// Press a mouse button down without releasing it.
    fn mouse_down(&self, button: MouseButton) -> ComputerResult<()>;

    /// Release a previously pressed mouse button.
    fn mouse_up(&self, button: MouseButton) -> ComputerResult<()>;

    /// Move to `(x, y)` and perform `clicks` (`1..=3`) clicks of `button`.
    fn mouse_click(&self, x: i32, y: i32, button: MouseButton, clicks: u8) -> ComputerResult<()>;

    /// Scroll mouse wheel in `direction` by `amount` lines/notches.
    fn mouse_scroll(&self, direction: ScrollDirection, amount: i32) -> ComputerResult<()>;

    /// Press a key down without releasing it.
    fn key_down(&self, key: KeySpec) -> ComputerResult<()>;

    /// Release a previously pressed key.
    fn key_up(&self, key: KeySpec) -> ComputerResult<()>;

    /// Tap (press + release) a key once.
    fn key_tap(&self, key: KeySpec) -> ComputerResult<()>;

    /// Type Unicode text directly via OS keyboard events (zero clipboard pollution).
    fn type_text(&self, text: &str) -> ComputerResult<()>;

    /// Best-effort emergency release of held modifiers and mouse buttons.
    fn release_all_inputs(&self) -> ComputerResult<()>;

    /// Capture an accessibility element tree for `window`, bounded by `opts`.
    ///
    /// Implementations MUST NEVER read or return values for secure/password text fields.
    fn capture_accessibility_tree(
        &self,
        window: &WindowInfo,
        opts: &SnapshotOptions,
    ) -> ComputerResult<Vec<AccessibilityNode>> {
        let _ = (window, opts);
        Err(ComputerError::UnsupportedPlatform(format!(
            "Accessibility tree capture is not supported on '{}'",
            self.platform_name()
        )))
    }

    /// Attempt to trigger a click/press on `node` directly via native AX/UIA without moving
    /// the physical mouse cursor. Returns `Ok(true)` if silently triggered, or `Ok(false)` to
    /// fall back transparently to a physical mouse click at element center.
    fn ax_perform_click(
        &self,
        window: &WindowInfo,
        node: &AccessibilityNode,
    ) -> ComputerResult<bool> {
        let _ = (window, node);
        Ok(false)
    }

    /// Attempt to set the text value of `node` directly via native AX/UIA without moving
    /// the physical mouse cursor or synthesizing keystrokes. Returns `Ok(true)` if silently set,
    /// or `Ok(false)` to fall back transparently to physical click + type.
    fn ax_set_value(
        &self,
        window: &WindowInfo,
        node: &AccessibilityNode,
        text: &str,
    ) -> ComputerResult<bool> {
        let _ = (window, node, text);
        Ok(false)
    }

    /// Best-effort read-only query of the currently focused UI element's normalized role
    /// (e.g. `"textfield"`, `"textarea"`, `"editable"`, `"button"`, `"webarea"`) inside `window`.
    fn focused_element_role(&self, _window: &WindowInfo) -> Option<String> {
        None
    }
}

/// Construct the native [`PlatformBackend`] for the current target operating system.
pub fn default_platform_backend() -> Arc<dyn PlatformBackend> {
    #[cfg(target_os = "macos")]
    {
        Arc::new(macos::MacosBackend::new())
    }
    #[cfg(target_os = "windows")]
    {
        Arc::new(windows::WindowsBackend::new())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Arc::new(stub::StubBackend::new())
    }
}

/// Shared `enigo` mapping helpers compiled only on macOS and Windows.
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(crate) mod enigo_common {
    use enigo::{Axis, Button, Direction, Key, Keyboard, Mouse};

    #[cfg(target_os = "windows")]
    use crate::config::MouseButton;
    use crate::config::{KeyModifier, ScrollDirection};
    use crate::error::{ComputerError, ComputerResult};
    use crate::input::KeySpec;

    #[cfg(target_os = "windows")]
    pub fn map_button(button: MouseButton) -> Button {
        match button {
            MouseButton::Left => Button::Left,
            MouseButton::Right => Button::Right,
            MouseButton::Middle => Button::Middle,
        }
    }

    pub fn map_modifier(modifier: KeyModifier) -> Key {
        match modifier {
            KeyModifier::Meta => Key::Meta,
            KeyModifier::Ctrl => Key::Control,
            KeyModifier::Alt => Key::Alt,
            KeyModifier::Shift => Key::Shift,
        }
    }

    pub fn map_key(key: KeySpec) -> ComputerResult<Key> {
        let mapped = match key {
            KeySpec::Enter => Key::Return,
            KeySpec::Escape => Key::Escape,
            KeySpec::Tab => Key::Tab,
            KeySpec::Backspace => Key::Backspace,
            KeySpec::Delete => Key::Delete,
            KeySpec::Space => Key::Space,
            KeySpec::CapsLock => Key::CapsLock,
            KeySpec::ArrowUp => Key::UpArrow,
            KeySpec::ArrowDown => Key::DownArrow,
            KeySpec::ArrowLeft => Key::LeftArrow,
            KeySpec::ArrowRight => Key::RightArrow,
            KeySpec::Home => Key::Home,
            KeySpec::End => Key::End,
            KeySpec::PageUp => Key::PageUp,
            KeySpec::PageDown => Key::PageDown,
            KeySpec::Function(n) => match n {
                1 => Key::F1,
                2 => Key::F2,
                3 => Key::F3,
                4 => Key::F4,
                5 => Key::F5,
                6 => Key::F6,
                7 => Key::F7,
                8 => Key::F8,
                9 => Key::F9,
                10 => Key::F10,
                11 => Key::F11,
                12 => Key::F12,
                13 => Key::F13,
                14 => Key::F14,
                15 => Key::F15,
                16 => Key::F16,
                17 => Key::F17,
                18 => Key::F18,
                19 => Key::F19,
                20 => Key::F20,
                _ => {
                    return Err(ComputerError::InvalidArgument(format!(
                        "Unsupported function key F{n}"
                    )));
                }
            },
            KeySpec::Modifier(m) => map_modifier(m),
            KeySpec::Char(c) => map_char_key(c),
            KeySpec::VolumeUp => Key::VolumeUp,
            KeySpec::VolumeDown => Key::VolumeDown,
            KeySpec::VolumeMute => Key::VolumeMute,
            KeySpec::MediaPlayPause => Key::MediaPlayPause,
            KeySpec::MediaNextTrack => Key::MediaNextTrack,
            KeySpec::MediaPrevTrack => Key::MediaPrevTrack,
        };
        Ok(mapped)
    }

    #[cfg(target_os = "windows")]
    fn map_char_key(c: char) -> Key {
        match c.to_ascii_lowercase() {
            'a' => Key::A,
            'b' => Key::B,
            'c' => Key::C,
            'd' => Key::D,
            'e' => Key::E,
            'f' => Key::F,
            'g' => Key::G,
            'h' => Key::H,
            'i' => Key::I,
            'j' => Key::J,
            'k' => Key::K,
            'l' => Key::L,
            'm' => Key::M,
            'n' => Key::N,
            'o' => Key::O,
            'p' => Key::P,
            'q' => Key::Q,
            'r' => Key::R,
            's' => Key::S,
            't' => Key::T,
            'u' => Key::U,
            'v' => Key::V,
            'w' => Key::W,
            'x' => Key::X,
            'y' => Key::Y,
            'z' => Key::Z,
            '0' => Key::Num0,
            '1' => Key::Num1,
            '2' => Key::Num2,
            '3' => Key::Num3,
            '4' => Key::Num4,
            '5' => Key::Num5,
            '6' => Key::Num6,
            '7' => Key::Num7,
            '8' => Key::Num8,
            '9' => Key::Num9,
            _ => Key::Unicode(c),
        }
    }

    #[cfg(target_os = "macos")]
    fn map_char_key(c: char) -> Key {
        if c == ' ' {
            return Key::Space;
        }
        if let Some(keycode) = macos_ansi_keycode(c) {
            Key::Other(u32::from(keycode))
        } else {
            Key::Unicode(c)
        }
    }

    /// Direct macOS ANSI virtual keycodes for common ASCII shortcut keys.
    ///
    /// Mapping these directly to `Key::Other(keycode)` bypasses `enigo`'s
    /// `Key::Unicode` layout scan, which queries Carbon/HIToolbox TIS APIs
    /// (`TISCopyCurrentKeyboardInputSource` / `TISGetInputSourceProperty`) that
    /// macOS asserts must run on the main dispatch queue.
    #[cfg(target_os = "macos")]
    pub fn macos_ansi_keycode(c: char) -> Option<u16> {
        use core_graphics::event::KeyCode;

        let code = match c.to_ascii_lowercase() {
            'a' => KeyCode::ANSI_A,
            'b' => KeyCode::ANSI_B,
            'c' => KeyCode::ANSI_C,
            'd' => KeyCode::ANSI_D,
            'e' => KeyCode::ANSI_E,
            'f' => KeyCode::ANSI_F,
            'g' => KeyCode::ANSI_G,
            'h' => KeyCode::ANSI_H,
            'i' => KeyCode::ANSI_I,
            'j' => KeyCode::ANSI_J,
            'k' => KeyCode::ANSI_K,
            'l' => KeyCode::ANSI_L,
            'm' => KeyCode::ANSI_M,
            'n' => KeyCode::ANSI_N,
            'o' => KeyCode::ANSI_O,
            'p' => KeyCode::ANSI_P,
            'q' => KeyCode::ANSI_Q,
            'r' => KeyCode::ANSI_R,
            's' => KeyCode::ANSI_S,
            't' => KeyCode::ANSI_T,
            'u' => KeyCode::ANSI_U,
            'v' => KeyCode::ANSI_V,
            'w' => KeyCode::ANSI_W,
            'x' => KeyCode::ANSI_X,
            'y' => KeyCode::ANSI_Y,
            'z' => KeyCode::ANSI_Z,
            '0' => KeyCode::ANSI_0,
            '1' => KeyCode::ANSI_1,
            '2' => KeyCode::ANSI_2,
            '3' => KeyCode::ANSI_3,
            '4' => KeyCode::ANSI_4,
            '5' => KeyCode::ANSI_5,
            '6' => KeyCode::ANSI_6,
            '7' => KeyCode::ANSI_7,
            '8' => KeyCode::ANSI_8,
            '9' => KeyCode::ANSI_9,
            '-' => KeyCode::ANSI_MINUS,
            '=' => KeyCode::ANSI_EQUAL,
            '+' => KeyCode::ANSI_KEYPAD_PLUS,
            '[' => KeyCode::ANSI_LEFT_BRACKET,
            ']' => KeyCode::ANSI_RIGHT_BRACKET,
            '\\' => KeyCode::ANSI_BACKSLASH,
            ';' => KeyCode::ANSI_SEMICOLON,
            '\'' => KeyCode::ANSI_QUOTE,
            ',' => KeyCode::ANSI_COMMA,
            '.' => KeyCode::ANSI_PERIOD,
            '/' => KeyCode::ANSI_SLASH,
            '`' => KeyCode::ANSI_GRAVE,
            _ => return None,
        };
        Some(code)
    }

    pub fn scroll_with_enigo(
        enigo: &mut enigo::Enigo,
        direction: ScrollDirection,
        amount: i32,
    ) -> ComputerResult<()> {
        let amt = amount.abs().max(1);
        let (delta, axis) = match direction {
            ScrollDirection::Up => (-amt, Axis::Vertical),
            ScrollDirection::Down => (amt, Axis::Vertical),
            ScrollDirection::Left => (-amt, Axis::Horizontal),
            ScrollDirection::Right => (amt, Axis::Horizontal),
        };
        enigo
            .scroll(delta, axis)
            .map_err(|err| ComputerError::InputFailed(format!("scroll failed: {err}")))
    }

    pub fn release_common_inputs(enigo: &mut enigo::Enigo) {
        for btn in [Button::Left, Button::Right, Button::Middle] {
            let _ = enigo.button(btn, Direction::Release);
        }
        for key in [Key::Meta, Key::Control, Key::Alt, Key::Shift] {
            let _ = enigo.key(key, Direction::Release);
        }
    }
}

/// Recorded synthetic action emitted against [`MockPlatformBackend`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MockAction {
    FocusWindow(u32),
    MouseMove(i32, i32),
    MouseDown(MouseButton),
    MouseUp(MouseButton),
    MouseClick {
        x: i32,
        y: i32,
        button: MouseButton,
        clicks: u8,
    },
    MouseScroll {
        direction: ScrollDirection,
        amount: i32,
    },
    KeyDown(KeySpec),
    KeyUp(KeySpec),
    KeyTap(KeySpec),
    TypeText(String),
    ReleaseAllInputs,
    AxClick {
        window_id: u32,
        ax_path: Vec<usize>,
    },
    AxSetValue {
        window_id: u32,
        ax_path: Vec<usize>,
        text: String,
    },
}

/// Internal state of [`MockPlatformBackend`] for deterministic testing without touching OS UI.
#[derive(Debug)]
pub struct MockPlatformState {
    pub permissions: PermissionStatus,
    pub displays: Vec<DisplayInfo>,
    /// Front-to-back z-ordered list of visible windows.
    pub windows: Vec<WindowInfo>,
    /// Window IDs simulated as elevated (Windows UIPI).
    pub elevated_window_ids: Vec<u32>,
    /// Current simulated real cursor position.
    pub cursor: (i32, i32),
    /// Optional scripted cursor override triggered on the N-th `mouse_move` (to simulate physical mouse takeover mid-drag).
    pub hijack_cursor_on_move: Option<(usize, (i32, i32))>,
    pub move_count: usize,
    /// Optional forced failure on a specific action for testing RAII input guard cleanup.
    pub fail_next_mouse_click: bool,
    pub fail_next_key_tap: bool,
    /// Mock accessibility tree nodes keyed by `window_id`.
    pub ax_trees: HashMap<u32, Vec<AccessibilityNode>>,
    /// Optional unlisted overlay windows returned by `window_at_point` before `windows`.
    pub hit_test_overlays: Vec<WindowInfo>,
    /// Window IDs for which `focus_window` returns `Ok(())` without bringing them to front
    /// (simulates macOS refusing focus / always-on-top occlusion in tests).
    pub refuse_focus_window_ids: Vec<u32>,
    /// Optional focused UI element role per `window_id` for testing blind-typing checks.
    pub focused_element_roles: HashMap<u32, String>,
    /// PIDs activated via `activate_pid`.
    pub activated_pids: Vec<u32>,
    /// Whether `ax_perform_click` succeeds silently (`true`) or falls back to physical click (`false`).
    pub ax_click_succeeds: bool,
    /// Whether `ax_set_value` succeeds silently (`true`) or falls back to physical click+type (`false`).
    pub ax_set_value_succeeds: bool,
    /// Ordered log of all actions performed against the mock.
    pub actions: Vec<MockAction>,
}

impl Default for MockPlatformState {
    fn default() -> Self {
        Self {
            permissions: PermissionStatus {
                supported: true,
                platform: "mock",
                screen_recording_granted: true,
                accessibility_granted: true,
                needs_restart_after_grant: false,
            },
            displays: vec![DisplayInfo {
                display_id: 1,
                name: "Mock Retina Display".to_string(),
                x: 0,
                y: 0,
                width: 1440,
                height: 900,
                scale_factor: 2.0,
                is_primary: true,
            }],
            windows: Vec::new(),
            elevated_window_ids: Vec::new(),
            cursor: (100, 100),
            hijack_cursor_on_move: None,
            move_count: 0,
            fail_next_mouse_click: false,
            fail_next_key_tap: false,
            ax_trees: HashMap::new(),
            hit_test_overlays: Vec::new(),
            refuse_focus_window_ids: Vec::new(),
            focused_element_roles: HashMap::new(),
            activated_pids: Vec::new(),
            ax_click_succeeds: false,
            ax_set_value_succeeds: false,
            actions: Vec::new(),
        }
    }
}

/// Deterministic in-memory [`PlatformBackend`] for testing safety rules, coordinate mapping,
/// focus restoration, mouse takeover, and RAII input guards without touching the real OS.
#[derive(Debug, Default)]
pub struct MockPlatformBackend {
    pub state: Mutex<MockPlatformState>,
}

impl MockPlatformBackend {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_state(state: MockPlatformState) -> Self {
        Self {
            state: Mutex::new(state),
        }
    }

    pub fn actions(&self) -> Vec<MockAction> {
        self.state.lock().actions.clone()
    }

    pub fn clear_actions(&self) {
        self.state.lock().actions.clear();
    }

    pub fn set_cursor(&self, x: i32, y: i32) {
        self.state.lock().cursor = (x, y);
    }

    /// Populate mock accessibility nodes for `window_id`.
    pub fn set_ax_tree(&self, window_id: u32, nodes: Vec<AccessibilityNode>) {
        self.state.lock().ax_trees.insert(window_id, nodes);
    }

    /// Move a window to the front of z-order and mark it focused.
    pub fn bring_to_front(&self, window_id: u32) {
        let mut st = self.state.lock();
        if let Some(idx) = st.windows.iter().position(|w| w.window_id == window_id) {
            let win = st.windows.remove(idx);
            st.windows.insert(0, win);
        }
        for w in &mut st.windows {
            w.is_focused = w.window_id == window_id;
        }
    }
}

impl PlatformBackend for MockPlatformBackend {
    fn platform_name(&self) -> &'static str {
        self.state.lock().permissions.platform
    }

    fn is_supported(&self) -> bool {
        self.state.lock().permissions.supported
    }

    fn check_permissions(&self) -> PermissionStatus {
        self.state.lock().permissions.clone()
    }

    fn request_permission(&self, kind: PermissionKind) -> ComputerResult<PermissionStatus> {
        let mut st = self.state.lock();
        match kind {
            PermissionKind::ScreenRecording => st.permissions.screen_recording_granted = true,
            PermissionKind::Accessibility => st.permissions.accessibility_granted = true,
        }
        Ok(st.permissions.clone())
    }

    fn list_displays(&self) -> ComputerResult<Vec<DisplayInfo>> {
        Ok(self.state.lock().displays.clone())
    }

    fn list_windows(&self) -> ComputerResult<Vec<WindowInfo>> {
        Ok(self.state.lock().windows.clone())
    }

    fn frontmost_window(&self) -> ComputerResult<Option<WindowInfo>> {
        let st = self.state.lock();
        Ok(st
            .windows
            .iter()
            .find(|w| w.is_focused && !w.is_minimized)
            .or_else(|| st.windows.iter().find(|w| !w.is_minimized))
            .cloned())
    }

    fn window_at_point(&self, x: i32, y: i32) -> ComputerResult<Option<WindowInfo>> {
        let st = self.state.lock();
        if let Some(overlay) = st
            .hit_test_overlays
            .iter()
            .find(|w| !w.is_minimized && w.contains_point(x, y))
        {
            return Ok(Some(overlay.clone()));
        }
        Ok(st
            .windows
            .iter()
            .find(|w| !w.is_minimized && w.contains_point(x, y))
            .cloned())
    }

    fn frontmost_pid(&self) -> Option<u32> {
        let st = self.state.lock();
        st.windows
            .iter()
            .find(|w| w.is_focused && !w.is_minimized)
            .map(|w| w.pid)
    }

    fn activate_pid(&self, pid: u32) -> ComputerResult<()> {
        let mut st = self.state.lock();
        st.activated_pids.push(pid);
        for w in &mut st.windows {
            w.is_focused = w.pid == pid;
        }
        Ok(())
    }

    fn is_window_elevated(&self, window: &WindowInfo) -> ComputerResult<bool> {
        Ok(self
            .state
            .lock()
            .elevated_window_ids
            .contains(&window.window_id))
    }

    fn focus_window(&self, window: &WindowInfo) -> ComputerResult<()> {
        let mut st = self.state.lock();
        if st.elevated_window_ids.contains(&window.window_id) {
            return Err(ComputerError::UipiElevated {
                app_name: window.app_name.clone(),
                pid: window.pid,
            });
        }
        let Some(idx) = st
            .windows
            .iter()
            .position(|w| w.window_id == window.window_id)
        else {
            return Err(ComputerError::WindowNotFound(format!(
                "window #{}",
                window.window_id
            )));
        };
        st.actions.push(MockAction::FocusWindow(window.window_id));
        if st.refuse_focus_window_ids.contains(&window.window_id) {
            return Ok(());
        }
        let win = st.windows.remove(idx);
        st.windows.insert(0, win);
        for w in &mut st.windows {
            w.is_focused = w.window_id == window.window_id;
        }
        Ok(())
    }

    fn capture_display(
        &self,
        display_id: Option<u32>,
        region: Option<CaptureRegion>,
    ) -> ComputerResult<RawCapture> {
        let st = self.state.lock();
        if !st.permissions.screen_recording_granted {
            return Err(ComputerError::PermissionDenied {
                permission: PermissionKind::ScreenRecording,
                detail: "Screen Recording permission is not granted.".to_string(),
            });
        }
        let display = match display_id {
            Some(id) => st
                .displays
                .iter()
                .find(|d| d.display_id == id)
                .cloned()
                .ok_or_else(|| ComputerError::CaptureFailed(format!("Display {id} not found")))?,
            None => st
                .displays
                .iter()
                .find(|d| d.is_primary)
                .or_else(|| st.displays.first())
                .cloned()
                .ok_or_else(|| ComputerError::CaptureFailed("No active displays".to_string()))?,
        };

        let (lx, ly, lw, lh) = if let Some(reg) = region {
            reg.validate()?;
            (
                display.x.saturating_add(reg.x),
                display.y.saturating_add(reg.y),
                reg.width,
                reg.height,
            )
        } else {
            (display.x, display.y, display.width, display.height)
        };

        let scale = display.scale_factor.max(1.0);
        let raw_w = ((f64::from(lw) * scale).round() as u32).max(1);
        let raw_h = ((f64::from(lh) * scale).round() as u32).max(1);
        let image = RgbaImage::from_pixel(raw_w, raw_h, image::Rgba([30, 40, 50, 255]));

        Ok(RawCapture {
            image,
            logical_x: lx,
            logical_y: ly,
            logical_width: lw,
            logical_height: lh,
            display_id: Some(display.display_id),
            window_id: None,
            target_label: format!("display {} ({})", display.display_id, display.name),
        })
    }

    fn capture_window(&self, window_id: u32) -> ComputerResult<RawCapture> {
        let st = self.state.lock();
        if !st.permissions.screen_recording_granted {
            return Err(ComputerError::PermissionDenied {
                permission: PermissionKind::ScreenRecording,
                detail: "Screen Recording permission is not granted.".to_string(),
            });
        }
        let win = st
            .windows
            .iter()
            .find(|w| w.window_id == window_id)
            .cloned()
            .ok_or_else(|| ComputerError::WindowNotFound(format!("window #{window_id}")))?;

        let scale = win
            .display_id
            .and_then(|did| st.displays.iter().find(|d| d.display_id == did))
            .map(|d| d.scale_factor)
            .unwrap_or(1.0)
            .max(1.0);
        let raw_w = ((f64::from(win.width) * scale).round() as u32).max(1);
        let raw_h = ((f64::from(win.height) * scale).round() as u32).max(1);
        let image = RgbaImage::from_pixel(raw_w, raw_h, image::Rgba([50, 60, 70, 255]));

        Ok(RawCapture {
            image,
            logical_x: win.x,
            logical_y: win.y,
            logical_width: win.width,
            logical_height: win.height,
            display_id: win.display_id,
            window_id: Some(win.window_id),
            target_label: format!("window {} ({} - {})", win.window_id, win.app_name, win.title),
        })
    }

    fn cursor_position(&self) -> ComputerResult<(i32, i32)> {
        Ok(self.state.lock().cursor)
    }

    fn mouse_move(&self, x: i32, y: i32) -> ComputerResult<()> {
        let mut st = self.state.lock();
        st.move_count += 1;
        st.cursor = (x, y);
        st.actions.push(MockAction::MouseMove(x, y));
        if let Some((trigger_idx, hijack_pos)) = st.hijack_cursor_on_move {
            if st.move_count == trigger_idx {
                st.cursor = hijack_pos;
            }
        }
        Ok(())
    }

    fn mouse_down(&self, button: MouseButton) -> ComputerResult<()> {
        self.state.lock().actions.push(MockAction::MouseDown(button));
        Ok(())
    }

    fn mouse_up(&self, button: MouseButton) -> ComputerResult<()> {
        self.state.lock().actions.push(MockAction::MouseUp(button));
        Ok(())
    }

    fn mouse_click(&self, x: i32, y: i32, button: MouseButton, clicks: u8) -> ComputerResult<()> {
        let mut st = self.state.lock();
        if st.fail_next_mouse_click {
            st.fail_next_mouse_click = false;
            return Err(ComputerError::InputFailed("injected click failure".into()));
        }
        st.cursor = (x, y);
        st.actions.push(MockAction::MouseClick {
            x,
            y,
            button,
            clicks,
        });
        Ok(())
    }

    fn mouse_scroll(&self, direction: ScrollDirection, amount: i32) -> ComputerResult<()> {
        self.state
            .lock()
            .actions
            .push(MockAction::MouseScroll { direction, amount });
        Ok(())
    }

    fn key_down(&self, key: KeySpec) -> ComputerResult<()> {
        self.state.lock().actions.push(MockAction::KeyDown(key));
        Ok(())
    }

    fn key_up(&self, key: KeySpec) -> ComputerResult<()> {
        self.state.lock().actions.push(MockAction::KeyUp(key));
        Ok(())
    }

    fn key_tap(&self, key: KeySpec) -> ComputerResult<()> {
        let mut st = self.state.lock();
        if st.fail_next_key_tap {
            st.fail_next_key_tap = false;
            return Err(ComputerError::InputFailed("injected key tap failure".into()));
        }
        st.actions.push(MockAction::KeyTap(key));
        Ok(())
    }

    fn type_text(&self, text: &str) -> ComputerResult<()> {
        self.state
            .lock()
            .actions
            .push(MockAction::TypeText(text.to_string()));
        Ok(())
    }

    fn release_all_inputs(&self) -> ComputerResult<()> {
        self.state.lock().actions.push(MockAction::ReleaseAllInputs);
        Ok(())
    }

    fn capture_accessibility_tree(
        &self,
        window: &WindowInfo,
        opts: &SnapshotOptions,
    ) -> ComputerResult<Vec<AccessibilityNode>> {
        let st = self.state.lock();
        if !st.permissions.accessibility_granted {
            return Err(ComputerError::PermissionDenied {
                permission: PermissionKind::Accessibility,
                detail: "Accessibility permission is not granted.".to_string(),
            });
        }
        let max_depth = opts.clamped_max_depth();
        let max_elements = opts.clamped_max_elements();
        let nodes = st
            .ax_trees
            .get(&window.window_id)
            .cloned()
            .unwrap_or_default();
        let mut out = Vec::new();
        for mut node in nodes {
            if node.depth > max_depth {
                continue;
            }
            node.sanitize_security();
            out.push(node);
            // Collect up to max_elements + 1 so caller detects truncation accurately.
            if out.len() > max_elements {
                break;
            }
        }
        Ok(out)
    }

    fn ax_perform_click(
        &self,
        window: &WindowInfo,
        node: &AccessibilityNode,
    ) -> ComputerResult<bool> {
        let mut st = self.state.lock();
        if !st.ax_click_succeeds {
            return Ok(false);
        }
        st.actions.push(MockAction::AxClick {
            window_id: window.window_id,
            ax_path: node.ax_path.clone(),
        });
        Ok(true)
    }

    fn ax_set_value(
        &self,
        window: &WindowInfo,
        node: &AccessibilityNode,
        text: &str,
    ) -> ComputerResult<bool> {
        if node.is_secure {
            return Ok(false);
        }
        let mut st = self.state.lock();
        if !st.ax_set_value_succeeds {
            return Ok(false);
        }
        st.actions.push(MockAction::AxSetValue {
            window_id: window.window_id,
            ax_path: node.ax_path.clone(),
            text: text.to_string(),
        });
        Ok(true)
    }

    fn focused_element_role(&self, window: &WindowInfo) -> Option<String> {
        self.state
            .lock()
            .focused_element_roles
            .get(&window.window_id)
            .cloned()
    }
}
