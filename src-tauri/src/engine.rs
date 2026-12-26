//! Tauri UI adapter for the headless Ollie engine.
use crate::platform::tray::TrayController;
use ollie_core::{EngineEvent, KeepAwakeMode};
pub use ollie_engine::{HostBridge, OllieEngine};
use parking_lot::Mutex;
#[cfg(target_os = "macos")]
use tauri::{window::Color, Manager, Theme, Window};
use tauri::{AppHandle, Emitter, Wry};
use tauri_plugin_notification::NotificationExt;
use tracing::debug;

/// Production Tauri v2 bridge emitting `"ollie://event"`, native notifications, and tray updates.
pub struct TauriHostBridge {
    app_handle: AppHandle<Wry>,
    tray: Mutex<Option<TrayController>>,
    #[cfg(target_os = "macos")]
    theme: Mutex<String>,
}

impl TauriHostBridge {
    pub fn new(app_handle: AppHandle<Wry>) -> Self {
        Self {
            app_handle,
            tray: Mutex::new(None),
            #[cfg(target_os = "macos")]
            theme: Mutex::default(),
        }
    }

    pub fn attach_tray(&self, controller: TrayController) {
        *self.tray.lock() = Some(controller);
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
        if let EngineEvent::SettingsUpdated { settings } = event {
            #[cfg(target_os = "macos")]
            self.sync_theme(&settings.theme);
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
}
