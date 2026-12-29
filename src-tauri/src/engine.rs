//! Tauri UI adapter for the headless Ollie engine.
use crate::platform::computer_hud::ComputerHudController;
use crate::platform::computer_ripple::ComputerRippleController;
use crate::platform::tray::TrayController;
use ollie_core::{ComputerControlStatus, EngineEvent, KeepAwakeMode};
pub use ollie_engine::{HostBridge, OllieEngine};
use parking_lot::Mutex;
use std::str::FromStr;
#[cfg(target_os = "macos")]
use tauri::{window::Color, Theme, Window};
use tauri::{AppHandle, Emitter, Manager, Wry};
use tauri_plugin_global_shortcut::{GlobalShortcut, Shortcut};
use tauri_plugin_notification::NotificationExt;
use tracing::{debug, info, warn};

#[derive(Debug, Clone)]
struct RegisteredEmergencyShortcut {
    raw: String,
    shortcut: Shortcut,
}

/// Normalize minor accelerator aliases (such as `Meta`/`Opt`) and parse into a global `Shortcut`.
pub(crate) fn parse_emergency_shortcut(raw: &str) -> Result<Shortcut, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("emergency stop shortcut is empty".to_string());
    }

    let mut tokens = Vec::new();
    for part in trimmed.split('+') {
        let token = part.trim();
        if token.is_empty() {
            return Err(format!("invalid shortcut \"{trimmed}\": empty token"));
        }
        let normalized = match token.to_ascii_lowercase().as_str() {
            "meta" => "Super",
            "opt" => "Alt",
            _ => token,
        };
        tokens.push(normalized);
    }

    let normalized_expr = tokens.join("+");
    Shortcut::from_str(&normalized_expr).map_err(|err| err.to_string())
}

/// Production Tauri v2 bridge emitting `"ollie://event"`, native notifications, tray updates,
/// Computer-Use floating HUD & click-ripple overlay visibility, and global emergency-stop
/// shortcut registration.
pub struct TauriHostBridge {
    app_handle: AppHandle<Wry>,
    tray: Mutex<Option<TrayController>>,
    computer_hud: ComputerHudController,
    computer_ripple: ComputerRippleController,
    emergency_shortcut: Mutex<Option<RegisteredEmergencyShortcut>>,
    #[cfg(target_os = "macos")]
    theme: Mutex<String>,
    #[cfg(target_os = "macos")]
    menu_locale: Mutex<String>,
}

impl TauriHostBridge {
    pub fn new(app_handle: AppHandle<Wry>) -> Self {
        let computer_hud = ComputerHudController::new(app_handle.clone());
        let computer_ripple = ComputerRippleController::new(app_handle.clone());
        Self {
            app_handle,
            tray: Mutex::new(None),
            computer_hud,
            computer_ripple,
            emergency_shortcut: Mutex::new(None),
            #[cfg(target_os = "macos")]
            theme: Mutex::default(),
            #[cfg(target_os = "macos")]
            menu_locale: Mutex::default(),
        }
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn set_initial_menu_locale(&self, locale: &str) {
        locale.clone_into(&mut self.menu_locale.lock());
    }

    pub fn attach_tray(&self, controller: TrayController) {
        *self.tray.lock() = Some(controller);
    }

    pub(crate) fn shutdown_computer_host(&self) {
        self.computer_hud.close();
        self.computer_ripple.close();
    }

    pub(crate) fn unregister_computer_shortcut(&self) {
        let _ = self.sync_computer_emergency_shortcut("", false);
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn sync_theme(&self, preference: &str) {
        // SettingsUpdated also fires when the user resizes the sidebar.
        if self.theme.lock().as_str() == preference {
            return;
        }
        let Some(main) = self.app_handle.get_webview_window("main") else {
            return;
        };
        let window = main.as_ref().window();
        let theme = native_theme(preference);
        match window.set_theme(theme).and_then(|_| window.theme()) {
            Ok(effective) => {
                sync_background(&window, effective);
                preference.clone_into(&mut self.theme.lock());
            }
            Err(err) => debug!(error = %err, "failed to apply macOS window theme"),
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn native_theme(preference: &str) -> Option<Theme> {
    match preference {
        "dark" => Some(Theme::Dark),
        "system" => None,
        _ => Some(Theme::Light),
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn sync_background(window: &Window, theme: Theme) {
    // Match --bg-canvas in src/styles.css, including system appearance changes.
    let color = match theme {
        Theme::Dark => Color(0x12, 0x14, 0x17, 255),
        _ => Color(0xf6, 0xf5, 0xf0, 255),
    };
    if let Err(err) = window.set_background_color(Some(color)) {
        debug!(error = %err, "failed to apply macOS window background");
    }
}

impl HostBridge for TauriHostBridge {
    fn emit_event(&self, event: &EngineEvent) {
        if matches!(
            event,
            EngineEvent::ProjectUpdated { .. } | EngineEvent::ThreadUpdated { .. }
        ) {
            if let Some(state) = self
                .app_handle
                .try_state::<crate::commands::terminal::TerminalState>()
            {
                state.invalidate_bindings();
            }
        }
        if let EngineEvent::SettingsUpdated { settings } = event {
            #[cfg(target_os = "macos")]
            self.sync_theme(&settings.theme);
            #[cfg(target_os = "macos")]
            {
                let locale_changed = {
                    let mut guard = self.menu_locale.lock();
                    if guard.as_str() != settings.locale.as_str() {
                        settings.locale.clone_into(&mut guard);
                        true
                    } else {
                        false
                    }
                };
                if locale_changed {
                    if let Err(err) =
                        crate::platform::menu::update_app_menu_locale(&self.app_handle, &settings.locale)
                    {
                        debug!(error = %err, "failed to update macOS application menu locale");
                    }
                }
            }
            if let Some(ref tray) = *self.tray.lock() {
                tray.set_locale(&settings.locale);
            }
        }
        if let Err(err) = self.app_handle.emit("ollie://event", event) {
            debug!(error = %err, "failed to emit ollie://event to frontend");
        }
    }

    fn notify(&self, title: &str, body: &str) {
        let res = self
            .app_handle
            .notification()
            .builder()
            .title(title)
            .body(body)
            .show();
        if let Err(err) = res {
            debug!(error = %err, "OS notification could not be displayed");
        }
    }

    fn update_tray(
        &self,
        running_turns: usize,
        pending_approvals: usize,
        mode: KeepAwakeMode,
        active: bool,
    ) {
        if let Some(ref tray) = *self.tray.lock() {
            tray.update(running_turns, pending_approvals, mode, active);
        }
        #[cfg(target_os = "macos")]
        if let Some(main) = self.app_handle.get_webview_window("main") {
            let count = (pending_approvals > 0).then_some(pending_approvals as i64);
            if let Err(err) = main.set_badge_count(count) {
                debug!(error = %err, "failed to update macOS dock badge count");
            }
        }
    }

    fn set_computer_hud(&self, status: &ComputerControlStatus) {
        self.computer_hud.set_hud_status(status);
    }

    fn set_computer_hud_hidden_for_capture(&self, hidden: bool) {
        self.computer_hud.set_hidden_for_capture(hidden);
        self.computer_ripple.set_hidden_for_capture(hidden);
    }

    fn show_computer_click_ripple(&self, logical_x: i32, logical_y: i32, button: &str, clicks: u8) {
        self.computer_ripple
            .show_ripple(logical_x, logical_y, button, clicks);
    }

    fn sync_computer_emergency_shortcut(&self, shortcut: &str, enabled: bool) -> bool {
        let mut slot = self.emergency_shortcut.lock();
        let Some(gs) = self.app_handle.try_state::<GlobalShortcut<Wry>>() else {
            slot.take();
            return false;
        };

        let trimmed = shortcut.trim();
        let desired = if enabled && !trimmed.is_empty() {
            match parse_emergency_shortcut(trimmed) {
                Ok(parsed) => Some(parsed),
                Err(err) => {
                    warn!(
                        shortcut = %trimmed,
                        error = %err,
                        "invalid Computer-Use emergency-stop shortcut; leaving unregistered"
                    );
                    None
                }
            }
        } else {
            None
        };

        if let Some(parsed) = desired {
            if let Some(prev) = slot.as_mut() {
                if prev.shortcut == parsed && gs.is_registered(prev.shortcut) {
                    trimmed.clone_into(&mut prev.raw);
                    return true;
                }
            }
        }

        if let Some(prev) = slot.take() {
            if let Err(err) = gs.unregister(prev.shortcut) {
                debug!(
                    shortcut = %prev.raw,
                    error = %err,
                    "failed to unregister previous Computer-Use emergency-stop shortcut"
                );
            }
        }

        let Some(parsed) = desired else {
            return false;
        };

        match gs.register(parsed) {
            Ok(()) => {
                *slot = Some(RegisteredEmergencyShortcut {
                    raw: trimmed.to_string(),
                    shortcut: parsed,
                });
                info!(
                    shortcut = %trimmed,
                    "registered Computer-Use global emergency-stop shortcut"
                );
                true
            }
            Err(err) => {
                warn!(
                    shortcut = %trimmed,
                    error = %err,
                    "failed to register Computer-Use global emergency-stop shortcut"
                );
                false
            }
        }
    }

    fn is_computer_shortcut_registered(&self) -> bool {
        let slot = self.emergency_shortcut.lock();
        let Some(entry) = slot.as_ref() else {
            return false;
        };
        self.app_handle
            .try_state::<GlobalShortcut<Wry>>()
            .is_some_and(|gs| gs.is_registered(entry.shortcut))
    }
}

#[cfg(test)]
mod tests {
    use super::parse_emergency_shortcut;

    #[test]
    fn parses_default_presets_and_aliases() {
        for preset in [
            "CommandOrControl+Shift+Escape",
            "Alt+Shift+Escape",
            "CommandOrControl+Alt+Escape",
            "CommandOrControl+Shift+F12",
            "CmdOrCtrl+Shift+Esc",
            "Meta+Shift+Escape",
            "Opt+Shift+Esc",
        ] {
            assert!(
                parse_emergency_shortcut(preset).is_ok(),
                "expected valid shortcut preset: {preset}"
            );
        }
    }

    #[test]
    fn rejects_empty_or_malformed_shortcuts() {
        for bad in ["", "   ", "Shift+", "+Escape", "CommandOrControl+NoSuchKey"] {
            assert!(
                parse_emergency_shortcut(bad).is_err(),
                "expected invalid shortcut to fail: {bad}"
            );
        }
    }
}
