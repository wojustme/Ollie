use serde::{Deserialize, Serialize};
use std::net::TcpListener;
use std::process::Command;
use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Manager, RunEvent, State, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_shell::{process::CommandChild, ShellExt};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarProfileInfo {
    pub platform: String,
    pub port: u16,
    pub token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonConnectionProfile {
    pub profile_id: String,
    pub label: String,
    pub mode: String,
    pub http_base_url: String,
    pub ws_rpc_url: String,
    pub auth_token_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayStatusPayload {
    pub running_turns: u32,
    pub pending_approvals: u32,
    pub connected_bots: u32,
    pub total_enabled_bots: u32,
    pub prevent_sleep_active: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopApprovalNotification {
    pub approval_id: String,
    pub short_code: String,
    pub thread_title: String,
    pub agent_name: String,
    pub tool_name: String,
    pub target_summary: String,
}

struct DesktopRuntimeState {
    sidecar_info: SidecarProfileInfo,
    sidecar_child: Mutex<Option<CommandChild>>,
    active_profile: Mutex<Option<DaemonConnectionProfile>>,
}

fn current_platform() -> String {
    if cfg!(target_os = "macos") {
        "macos".to_string()
    } else if cfg!(target_os = "windows") {
        "windows".to_string()
    } else {
        "linux".to_string()
    }
}

fn pick_ephemeral_loopback_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .map(|addr| addr.port())
        .unwrap_or(3410)
}

#[tauri::command]
fn ollie_get_sidecar_profile(state: State<'_, DesktopRuntimeState>) -> SidecarProfileInfo {
    state.sidecar_info.clone()
}

#[tauri::command]
fn ollie_set_active_profile(
    profile: DaemonConnectionProfile,
    state: State<'_, DesktopRuntimeState>,
) -> Result<(), String> {
    let mut guard = state.active_profile.lock().map_err(|e| e.to_string())?;
    *guard = Some(profile);
    Ok(())
}

#[tauri::command]
async fn ollie_pick_directory(
    app: AppHandle,
    initial_path: Option<String>,
) -> Result<Option<String>, String> {
    let mut builder = app.dialog().file();
    if let Some(path) = initial_path {
        builder = builder.set_directory(path);
    }
    let picked = builder.blocking_pick_folder();
    Ok(picked.map(|p| p.to_string()))
}

const ALLOWED_EXTERNAL_PROGRAMS: &[&str] = &[
    "cursor",
    "code",
    "agy",
    "zed",
    "open",
    "wt.exe",
    "x-terminal-emulator",
];

#[tauri::command]
fn ollie_spawn_detached(program: String, args: Vec<String>) -> Result<(), String> {
    if !ALLOWED_EXTERNAL_PROGRAMS.contains(&program.as_str()) {
        return Err(format!("External program '{}' is not in allowlist", program));
    }
    Command::new(&program)
        .args(&args)
        .spawn()
        .map_err(|e| format!("Failed to launch {}: {}", program, e))?;
    Ok(())
}

#[tauri::command]
fn ollie_keychain_set(secret_ref: String, plaintext: String) -> Result<(), String> {
    let entry = keyring::Entry::new("dev.ollie.desktop", &secret_ref).map_err(|e| e.to_string())?;
    entry.set_password(&plaintext).map_err(|e| e.to_string())
}

#[tauri::command]
fn ollie_keychain_delete(secret_ref: String) -> Result<(), String> {
    let entry = keyring::Entry::new("dev.ollie.desktop", &secret_ref).map_err(|e| e.to_string())?;
    let _ = entry.delete_credential();
    Ok(())
}

#[tauri::command]
fn ollie_update_tray(app: AppHandle, status: TrayStatusPayload) -> Result<(), String> {
    if let Some(tray) = app.tray_by_id("ollie-tray") {
        let tooltip = format!(
            "Ollie · {} running · {} pending approvals · {}/{} bots",
            status.running_turns,
            status.pending_approvals,
            status.connected_bots,
            status.total_enabled_bots
        );
        let _ = tray.set_tooltip(Some(tooltip));
    }
    Ok(())
}

#[tauri::command]
fn ollie_notify_approval(
    app: AppHandle,
    notification: DesktopApprovalNotification,
) -> Result<Option<String>, String> {
    let title = format!("Ollie Approval #{} ({})", notification.short_code, notification.agent_name);
    let body = format!(
        "[{}] {} — {}",
        notification.thread_title, notification.tool_name, notification.target_summary
    );
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| e.to_string())?;
    Ok(None)
}

pub fn run() {
    let sidecar_port = pick_ephemeral_loopback_port();
    let sidecar_token = uuid::Uuid::new_v4().to_string();
    let sidecar_info = SidecarProfileInfo {
        platform: current_platform(),
        port: sidecar_port,
        token: sidecar_token.clone(),
    };

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(DesktopRuntimeState {
            sidecar_info: sidecar_info.clone(),
            sidecar_child: Mutex::new(None),
            active_profile: Mutex::new(None),
        })
        .setup(move |app| {
            // Launch local `ollied` Sidecar on ephemeral loopback port with per-instance Bearer token
            let home_dir = std::env::var("HOME").unwrap_or_default();
            let current_path = std::env::var("PATH").unwrap_or_default();
            let enriched_path = format!(
                "{home_dir}/.local/bin:{home_dir}/.local/node/bin:/opt/homebrew/bin:/usr/local/bin:{current_path}"
            );
            if let Ok(sidecar_cmd) = app.shell().sidecar("ollied") {
                if let Ok((_rx, child)) = sidecar_cmd
                    .env("PATH", enriched_path)
                    .args([
                        "--host",
                        "127.0.0.1",
                        "--port",
                        &sidecar_port.to_string(),
                        "--token",
                        &sidecar_token,
                    ])
                    .spawn()
                {
                    let state = app.state::<DesktopRuntimeState>();
                    let lock_result = state.sidecar_child.lock();
                    if let Ok(mut guard) = lock_result {
                        *guard = Some(child);
                    }
                }
            }

            // Build persistent system tray so closing the main window keeps `ollied` resident
            let show_item = MenuItem::with_id(app, "show", "Open Ollie Command Center", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit Ollie & Stop Daemon", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("ollie-tray")
                .menu(&menu)
                .tooltip("Ollie Daemon & Multi-Agent Host")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            tray_builder.build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            // Close-to-tray behavior: keep background daemon & active agent turns alive
            if let WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .invoke_handler(tauri::generate_handler![
            ollie_get_sidecar_profile,
            ollie_set_active_profile,
            ollie_pick_directory,
            ollie_spawn_detached,
            ollie_keychain_set,
            ollie_keychain_delete,
            ollie_update_tray,
            ollie_notify_approval
        ])
        .build(tauri::generate_context!())
        .expect("error while building Ollie Tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            let state = app_handle.state::<DesktopRuntimeState>();
            let child_opt = state
                .sidecar_child
                .lock()
                .ok()
                .and_then(|mut guard| guard.take());
            if let Some(child) = child_opt {
                let _ = child.kill();
            }
        }
    });
}
