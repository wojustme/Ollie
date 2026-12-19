//! Ollie v2 Tauri v2 桌面端宿主核心库。
//!
//! 负责管理桌面壳与本地 `ollied` Sidecar 的完整生命周期及操作系统原生能力：
//! - **Sidecar 托管**：启动前探测空闲环回端口（`127.0.0.1:0`）并生成单实例 UUIDv4 Bearer Token，
//!   补齐 macOS Finder/Dock 启动缺失的常用 `PATH` 目录后派生独立打包的 `ollied` Sidecar；
//! - **关闭最小化至托盘**：拦截主窗口 `CloseRequested` 仅隐藏窗口而不杀掉 `ollied`，
//!   保证后台 Agent 回合与审批通道常驻；仅在用户从托盘点击退出触发 `RunEvent::Exit` 时清理子进程；
//! - **原生安全与桥接能力**：暴露 `ollie_*` Tauri Command，提供受白名单约束的外部 IDE/终端启动、
//!   系统原生目录选择器、OS Keychain 密钥托管、托盘运行态提示及系统级审批通知。

use serde::{Deserialize, Serialize};
use std::net::TcpListener;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Manager, RunEvent, State, WindowEvent,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_shell::{process::CommandChild, ShellExt};

/// 暴露给前端 `@ollie/desktop` 桥接层的本地 Sidecar 连接信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarProfileInfo {
    /// 当前宿主操作系统标识（`macos` / `windows` / `linux`）
    pub platform: String,
    /// 本次启动动态分配的环回监听端口
    pub port: u16,
    /// 单实例随机生成的 Bearer 鉴权令牌，防止本机其他进程未授权访问 Sidecar
    pub token: String,
}

/// 桌面端当前激活的守护进程连接档案（可为本地 Sidecar 或远程团队 `ollied`）。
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

/// 前端同步至系统托盘的实时运行态聚合指标。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayStatusPayload {
    pub running_turns: u32,
    pub pending_approvals: u32,
    pub connected_bots: u32,
    pub total_enabled_bots: u32,
    pub prevent_sleep_active: bool,
}

/// 触发桌面原生系统通知的高危工具待审批摘要。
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

/// Tauri 全局托管状态：保存 Sidecar 档案、子进程句柄、防休眠子进程句柄及当前激活连接配置。
struct DesktopRuntimeState {
    sidecar_info: SidecarProfileInfo,
    sidecar_child: Mutex<Option<CommandChild>>,
    active_profile: Mutex<Option<DaemonConnectionProfile>>,
    prevent_sleep_child: Mutex<Option<Child>>,
}

/// 停止并回收受管的防休眠子进程（如 macOS `caffeinate`），幂等安全。
fn stop_prevent_sleep(state: &DesktopRuntimeState) {
    let child_opt = state
        .prevent_sleep_child
        .lock()
        .ok()
        .and_then(|mut guard| guard.take());
    if let Some(mut child) = child_opt {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// 根据托盘运行态同步操作系统防休眠断言：
/// - macOS：通过 `caffeinate -i -w <pid>` 阻止系统空闲休眠，宿主意外崩溃时 `-w` 也会自动退出避免孤儿；
/// - 其他操作系统：安全无副作用降级（不引入额外原生 crate）。
fn sync_prevent_sleep(state: &DesktopRuntimeState, active: bool) -> Result<(), String> {
    if !active {
        stop_prevent_sleep(state);
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        let mut guard = state
            .prevent_sleep_child
            .lock()
            .map_err(|e| e.to_string())?;
        if let Some(existing) = guard.as_mut() {
            if matches!(existing.try_wait(), Ok(None)) {
                return Ok(());
            }
            *guard = None;
        }
        let pid = std::process::id().to_string();
        let child = Command::new("caffeinate")
            .args(["-i", "-w", &pid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Failed to spawn caffeinate: {}", e))?;
        *guard = Some(child);
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = state;
    }

    Ok(())
}

/// 返回前端 `DesktopBridge["platform"]` 约定的归一化平台字符串。
fn current_platform() -> String {
    if cfg!(target_os = "macos") {
        "macos".to_string()
    } else if cfg!(target_os = "windows") {
        "windows".to_string()
    } else {
        "linux".to_string()
    }
}

/// 绑定 `127.0.0.1:0` 向内核申请一个临时空闲环回端口，避免与用户手动启动的 `3410` 冲突。
fn pick_ephemeral_loopback_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .map(|addr| addr.port())
        .unwrap_or(3410)
}

/// 返回本实例托管 `ollied` Sidecar 的平台、动态端口与 Bearer Token，供前端引导连接。
#[tauri::command]
fn ollie_get_sidecar_profile(state: State<'_, DesktopRuntimeState>) -> SidecarProfileInfo {
    state.sidecar_info.clone()
}

/// 更新宿主内存态中记录的当前激活守护进程档案（本地 Sidecar 或远程团队节点）。
#[tauri::command]
fn ollie_set_active_profile(
    profile: DaemonConnectionProfile,
    state: State<'_, DesktopRuntimeState>,
) -> Result<(), String> {
    let mut guard = state.active_profile.lock().map_err(|e| e.to_string())?;
    *guard = Some(profile);
    Ok(())
}

/// 唤起操作系统原生文件夹选择对话框，供绑定本地 Git 仓库时免手输路径。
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

/// 允许由前端 `ollie_spawn_detached` 唤起的外部 IDE / 终端可执行文件白名单（安全边界）。
const ALLOWED_EXTERNAL_PROGRAMS: &[&str] = &[
    "cursor",
    "code",
    "agy",
    "zed",
    "open",
    "wt.exe",
    "x-terminal-emulator",
];

/// 以非阻塞方式启动白名单内的外部 IDE 或终端并定位到会话 `git worktree` 目录。
///
/// 任何不在 `ALLOWED_EXTERNAL_PROGRAMS` 中的程序名均会被 Fail-Closed 拒绝。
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

/// 将敏感凭据（如 Bot Token 或远程守护进程密钥）写入系统原生 Keychain（服务名 `dev.ollie.desktop`）。
#[tauri::command]
fn ollie_keychain_set(secret_ref: String, plaintext: String) -> Result<(), String> {
    let entry = keyring::Entry::new("dev.ollie.desktop", &secret_ref).map_err(|e| e.to_string())?;
    entry.set_password(&plaintext).map_err(|e| e.to_string())?;
    Ok(())
}

/// 从系统原生 Keychain 删除指定 `secret_ref` 对应的敏感凭据（不存在时幂等忽略）。
#[tauri::command]
fn ollie_keychain_delete(secret_ref: String) -> Result<(), String> {
    let entry = keyring::Entry::new("dev.ollie.desktop", &secret_ref).map_err(|e| e.to_string())?;
    let _ = entry.delete_credential();
    Ok(())
}

/// 刷新系统托盘悬停 Tooltip 与系统防休眠断言，实时反映运行中回合数、待审批数与已连 Bot 数量。
#[tauri::command]
fn ollie_update_tray(
    app: AppHandle,
    status: TrayStatusPayload,
    state: State<'_, DesktopRuntimeState>,
) -> Result<(), String> {
    if let Some(tray) = app.tray_by_id("ollie-tray") {
        let sleep_suffix = if status.prevent_sleep_active {
            " · awake"
        } else {
            ""
        };
        let tooltip = format!(
            "Ollie · {} running · {} pending approvals · {}/{} bots{}",
            status.running_turns,
            status.pending_approvals,
            status.connected_bots,
            status.total_enabled_bots,
            sleep_suffix
        );
        let _ = tray.set_tooltip(Some(tooltip));
    }
    sync_prevent_sleep(&state, status.prevent_sleep_active)?;
    Ok(())
}

/// 推送操作系统原生审批通知：
/// - 始终发送系统级通知横幅提醒用户；
/// - 若主窗口当前可见且处于聚焦态，非阻塞返回 `None`（用户在工作台内联横幅中处理）；
/// - 若主窗口已隐藏到托盘或处于后台失焦态，弹出原生 Allow / Deny 确认对话框并返回裁决结果（取消按 Fail-Closed 视为 `"denied"`）。
#[tauri::command]
async fn ollie_notify_approval(
    app: AppHandle,
    notification: DesktopApprovalNotification,
) -> Result<Option<String>, String> {
    let title = format!(
        "Ollie Approval #{} ({})",
        notification.short_code, notification.agent_name
    );
    let body = format!(
        "[{}] {} — {}",
        notification.thread_title, notification.tool_name, notification.target_summary
    );
    let notify_result = app
        .notification()
        .builder()
        .title(&title)
        .body(&body)
        .show();

    let main_window_focused = app
        .get_webview_window("main")
        .map(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false))
        .unwrap_or(false);

    if main_window_focused {
        notify_result.map_err(|e| e.to_string())?;
        return Ok(None);
    }

    let dialog_body = format!(
        "Thread: {}\nAgent: {}\nTool: {}\nTarget: {}\n\nAllow this tool execution? (Deny/Cancel rejects fail-closed.)",
        notification.thread_title,
        notification.agent_name,
        notification.tool_name,
        notification.target_summary
    );
    let allowed = app
        .dialog()
        .message(dialog_body)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Allow".to_string(),
            "Deny".to_string(),
        ))
        .blocking_show();

    Ok(Some(if allowed {
        "allowed".to_string()
    } else {
        "denied".to_string()
    }))
}

/// 初始化并启动 Ollie Tauri v2 桌面宿主进程。
///
/// 核心生命周期流程：
/// 1. 分配临时环回端口并生成随机 UUIDv4 Bearer Token；
/// 2. 在 `setup` 钩子中补齐 `PATH` 后启动独立打包的 `ollied` Sidecar，并创建系统托盘菜单；
/// 3. 拦截主窗口关闭事件转为隐藏窗口（Close-to-Tray），确保后台任务持续运行；
/// 4. 在应用真正退出（`RunEvent::Exit`）时向托管的 `ollied` Sidecar 发送终止信号。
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
            prevent_sleep_child: Mutex::new(None),
        })
        .setup(move |app| {
            // 补齐常见 Node 与用户 CLI 工具目录（GUI 从 Finder/Dock 启动时通常缺失登录 Shell PATH），
            // 并以临时环回端口 + 单实例 Bearer Token 派生本地 `ollied` Sidecar。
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

            // 构建常驻系统托盘菜单：支持一键唤回主窗口或彻底退出应用并停止 Sidecar。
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
            // 关闭窗口转为最小化到系统托盘（Close-to-Tray），保证后台 `ollied` 与运行中 Agent 回合不被中断。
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
        // 仅当整个桌面应用彻底退出时，终止受管的防休眠进程与 `ollied` Sidecar 子进程，避免产生孤儿进程。
        if let RunEvent::Exit = event {
            let state = app_handle.state::<DesktopRuntimeState>();
            stop_prevent_sleep(&state);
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
