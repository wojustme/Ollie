//! Ollie v2 Tauri v2 桌面端宿主核心库。
//!
//! 负责管理桌面壳与本地 `ollied` 守护进程的完整生命周期及操作系统原生能力：
//! - **单守护进程智能附着（Attach-or-Spawn）**：启动时优先探测 `~/.ollie/run/ollied.json` 与 `/healthz`，
//!   若本机已有存活 `ollied`（如通过 `ollie` TUI 启动）则直接附着复用，避免双实例脑裂；否则派生受管 Sidecar，
//!   并在退出时区分“仅脱离附着”与“终止受管 Sidecar”；
//! - **Sidecar 崩溃自愈与诊断日志缓冲**：异步消费 Sidecar stdout/stderr 存入环形缓冲（供前端查看），
//!   非正常退出时自动退避重启；
//! - **关闭最小化至托盘与动态托盘菜单**：拦截主窗口 `CloseRequested` 隐藏至托盘，实时在托盘菜单展示
//!   待审批快捷操作（Allow/Deny）、防休眠模式开关（Auto / On / Off）与快捷唤起入口；
//! - **非抢焦点原生审批通知**：发送系统通知横幅且不强弹模态对话框打断外部 IDE 焦点；
//! - **Profile 持久化、OS Keychain 读写、外部 IDE 精确跳转及 BYOS 隔离登录终端唤起**。

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, RunEvent, State, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};

const MAX_SIDECAR_LOG_LINES: usize = 500;
const MAX_SIDECAR_RESTARTS: u32 = 5;

/// 暴露给前端 `@ollie/desktop` 桥接层的本地守护进程连接信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarProfileInfo {
    /// 当前宿主操作系统标识（`macos` / `windows` / `linux`）
    pub platform: String,
    /// 本地守护进程监听端口（附着已有实例或受管 Sidecar 临时端口）
    pub port: u16,
    /// 鉴权令牌（若附着无令牌守护进程则为空字符串）
    pub token: String,
    /// 是否由本桌面实例托管（`false` 表示附着已有本地 `ollied`）
    pub attached_existing: bool,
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

/// 托盘快捷待审批条目摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayApprovalItem {
    pub approval_id: String,
    pub short_code: String,
    pub label: String,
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
    #[serde(default)]
    pub pending_approval_items: Vec<TrayApprovalItem>,
    #[serde(default)]
    pub keep_awake_override: Option<bool>,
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

/// 从 `~/.ollie/run/ollied.json` 读取的本地已有守护进程元数据。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExistingDaemonMeta {
    host: Option<String>,
    port: u16,
    token: Option<String>,
}

/// 托盘菜单点击快捷审批时向 WebView 广播的载荷。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrayApprovalActionEvent {
    approval_id: String,
    short_code: String,
    decision: String,
}

/// Tauri 全局托管状态。
struct DesktopRuntimeState {
    sidecar_info: SidecarProfileInfo,
    sidecar_owned: bool,
    sidecar_child: Mutex<Option<CommandChild>>,
    sidecar_logs: Mutex<VecDeque<String>>,
    active_profile: Mutex<Option<DaemonConnectionProfile>>,
    prevent_sleep_child: Mutex<Option<Child>>,
    keep_awake_override: Mutex<Option<bool>>,
    last_prevent_sleep_auto: AtomicBool,
    is_exiting: AtomicBool,
}

fn push_sidecar_log(state: &DesktopRuntimeState, line: String) {
    if let Ok(mut logs) = state.sidecar_logs.lock() {
        while logs.len() >= MAX_SIDECAR_LOG_LINES {
            logs.pop_front();
        }
        logs.push_back(line);
    }
}

fn resolve_ollie_home() -> PathBuf {
    if let Ok(custom) = std::env::var("OLLIE_HOME") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".ollie")
}

fn profiles_file_path() -> PathBuf {
    resolve_ollie_home().join("desktop-profiles.json")
}

/// 通过轻量 TCP + HTTP `/healthz` 探测本机端口上是否有存活的 `ollied`。
fn probe_daemon_health(host: &str, port: u16) -> bool {
    let resolved_host = if host == "localhost" { "127.0.0.1" } else { host };
    let addr: SocketAddr = match format!("{}:{}", resolved_host, port).parse() {
        Ok(a) => a,
        Err(_) => return false,
    };
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(450)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(450)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(450)));
    let req = format!(
        "GET /healthz HTTP/1.1\r\nHost: {}:{}\r\nConnection: close\r\n\r\n",
        resolved_host, port
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 256];
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => {
            let head = String::from_utf8_lossy(&buf[..n]);
            head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
        }
        _ => false,
    }
}

/// 探测 `~/.ollie/run/ollied.json` 中记录的本地守护进程是否已存活，优先复用避免双实例分裂。
fn detect_existing_local_daemon() -> Option<(u16, String)> {
    let meta_path = resolve_ollie_home().join("run").join("ollied.json");
    let raw = fs::read_to_string(meta_path).ok()?;
    let meta: ExistingDaemonMeta = serde_json::from_str(&raw).ok()?;
    let host = meta.host.as_deref().unwrap_or("127.0.0.1");
    if probe_daemon_health(host, meta.port) {
        return Some((meta.port, meta.token.unwrap_or_default()));
    }
    None
}

/// 停止并回收受管的防休眠子进程，幂等安全。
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

/// 根据自动态与手动覆写态计算并同步操作系统防休眠断言。
fn sync_effective_prevent_sleep(state: &DesktopRuntimeState) -> Result<(), String> {
    let manual = state
        .keep_awake_override
        .lock()
        .map_err(|e| e.to_string())
        .map(|g| *g)?;
    let active = manual.unwrap_or_else(|| state.last_prevent_sleep_auto.load(Ordering::Relaxed));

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

    #[cfg(target_os = "linux")]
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
        if let Ok(child) = Command::new("systemd-inhibit")
            .args([
                "--what=idle",
                "--who=Ollie",
                "--why=Active agent turn",
                "sleep",
                "infinity",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            *guard = Some(child);
        }
    }

    #[cfg(target_os = "windows")]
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

/// 绑定 `127.0.0.1:0` 向内核申请一个临时空闲环回端口。
fn pick_ephemeral_loopback_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .map(|addr| addr.port())
        .unwrap_or(3410)
}

fn build_enriched_path() -> String {
    let home_dir = std::env::var("HOME").unwrap_or_default();
    let current_path = std::env::var("PATH").unwrap_or_default();
    format!(
        "{home_dir}/.local/bin/node/bin:{home_dir}/.local/bin:{home_dir}/.local/node/bin:{home_dir}/.volta/bin:{home_dir}/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:{current_path}"
    )
}

// Resolve both files inside this installation, even when Finder supplies a minimal PATH.
#[cfg(target_os = "macos")]
fn sidecar_command(app: &AppHandle) -> Result<tauri_plugin_shell::process::Command, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let node = exe.with_file_name("node");
    let script = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("ollied.cjs");
    if !node.is_file() || !script.is_file() {
        return Err(format!(
            "Missing bundled runtime or daemon: {node:?}, {script:?}"
        ));
    }

    // Child tools with an env-node shebang can also use the bundled runtime.
    let path = build_enriched_path();
    let dirs = exe
        .parent()
        .into_iter()
        .map(PathBuf::from)
        .chain(std::env::split_paths(&path));
    let child_path = std::env::join_paths(dirs).unwrap_or_else(|_| path.into());
    Ok(app
        .shell()
        .command(node)
        .arg(script)
        .env("NODE_OPTIONS", "")
        .env("NODE_PATH", "")
        .env("PATH", child_path))
}

#[cfg(not(target_os = "macos"))]
fn sidecar_command(app: &AppHandle) -> Result<tauri_plugin_shell::process::Command, String> {
    app.shell()
        .sidecar("ollied")
        .map(|cmd| cmd.env("PATH", build_enriched_path()))
        .map_err(|e| e.to_string())
}

/// 派生受管 Sidecar 并附着异步日志收集与崩溃自动重启 Watchdog。
fn spawn_managed_sidecar(app: &AppHandle, port: u16, token: String, restart_attempt: u32) {
    let sidecar_cmd = match sidecar_command(app) {
        Ok(cmd) => cmd,
        Err(err) => {
            let state = app.state::<DesktopRuntimeState>();
            push_sidecar_log(&state, format!("[sidecar] failed to resolve binary: {}", err));
            return;
        }
    };

    match sidecar_cmd
        .args([
            "--host",
            "127.0.0.1",
            "--port",
            &port.to_string(),
            "--token",
            &token,
        ])
        .spawn()
    {
        Ok((mut rx, child)) => {
            {
                let state = app.state::<DesktopRuntimeState>();
                if let Ok(mut guard) = state.sidecar_child.lock() {
                    *guard = Some(child);
                }
                push_sidecar_log(
                    &state,
                    format!(
                        "[sidecar] started ollied on 127.0.0.1:{} (attempt #{})",
                        port,
                        restart_attempt + 1
                    ),
                );
            }

            let app_clone = app.clone();
            tauri::async_runtime::spawn(async move {
                while let Some(event) = rx.recv().await {
                    let state = app_clone.state::<DesktopRuntimeState>();
                    match event {
                        CommandEvent::Stdout(bytes) => {
                            let line = String::from_utf8_lossy(&bytes).trim_end().to_string();
                            if !line.is_empty() {
                                push_sidecar_log(&state, format!("[stdout] {}", line));
                            }
                        }
                        CommandEvent::Stderr(bytes) => {
                            let line = String::from_utf8_lossy(&bytes).trim_end().to_string();
                            if !line.is_empty() {
                                push_sidecar_log(&state, format!("[stderr] {}", line));
                            }
                        }
                        CommandEvent::Error(err) => {
                            push_sidecar_log(&state, format!("[error] {}", err));
                        }
                        CommandEvent::Terminated(payload) => {
                            push_sidecar_log(
                                &state,
                                format!(
                                    "[sidecar] terminated (code={:?}, signal={:?})",
                                    payload.code, payload.signal
                                ),
                            );
                            if !state.is_exiting.load(Ordering::Relaxed)
                                && restart_attempt < MAX_SIDECAR_RESTARTS
                            {
                                let backoff_ms = 500u64 * (1u64 << restart_attempt.min(4));
                                std::thread::sleep(Duration::from_millis(backoff_ms));
                                if !state.is_exiting.load(Ordering::Relaxed) {
                                    spawn_managed_sidecar(
                                        &app_clone,
                                        port,
                                        token.clone(),
                                        restart_attempt + 1,
                                    );
                                }
                            }
                            break;
                        }
                        _ => {}
                    }
                }
            });
        }
        Err(err) => {
            let state = app.state::<DesktopRuntimeState>();
            push_sidecar_log(&state, format!("[sidecar] spawn failed: {}", err));
        }
    }
}

/// 根据实时状态动态构建系统托盘菜单（含待审批快捷放行/拒绝与防休眠开关）。
fn build_tray_menu(
    app: &AppHandle,
    sidecar_owned: bool,
    keep_awake_override: Option<bool>,
    pending_items: &[TrayApprovalItem],
) -> tauri::Result<Menu<tauri::Wry>> {
    let show_item = MenuItem::with_id(app, "show", "Open Ollie Command Center", true, None::<&str>)?;
    let quick_item = MenuItem::with_id(app, "quick_prompt", "Quick Prompt…", true, None::<&str>)?;
    let awake_label = match keep_awake_override {
        Some(true) => "Keep Awake: Forced On (click for Off)",
        Some(false) => "Keep Awake: Forced Off (click for Auto)",
        None => "Keep Awake: Auto (click for On)",
    };
    let awake_item = MenuItem::with_id(app, "toggle_awake", awake_label, true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let quit_label = if sidecar_owned {
        "Quit Ollie & Stop Sidecar"
    } else {
        "Quit Ollie (Keep Daemon Running)"
    };
    let quit_item = MenuItem::with_id(app, "quit", quit_label, true, None::<&str>)?;

    let menu = Menu::new(app)?;
    menu.append(&show_item)?;
    menu.append(&quick_item)?;
    menu.append(&awake_item)?;

    if !pending_items.is_empty() {
        let sep_apr = PredefinedMenuItem::separator(app)?;
        menu.append(&sep_apr)?;
        for item in pending_items.iter().take(3) {
            let short = &item.short_code;
            let allow_id = format!("apr_allow:{}:{}", item.approval_id, short);
            let deny_id = format!("apr_deny:{}:{}", item.approval_id, short);
            let allow_mi = MenuItem::with_id(
                app,
                allow_id,
                format!("✓ Allow #{}: {}", short, item.label),
                true,
                None::<&str>,
            )?;
            let deny_mi = MenuItem::with_id(
                app,
                deny_id,
                format!("✗ Deny #{}", short),
                true,
                None::<&str>,
            )?;
            menu.append(&allow_mi)?;
            menu.append(&deny_mi)?;
        }
    }

    menu.append(&sep1)?;
    menu.append(&quit_item)?;
    Ok(menu)
}

/// 返回本实例连接本地 `ollied`（附着已有或受管 Sidecar）的平台、端口与 Bearer Token。
#[tauri::command]
fn ollie_get_sidecar_profile(state: State<'_, DesktopRuntimeState>) -> SidecarProfileInfo {
    state.sidecar_info.clone()
}

/// 更新宿主内存态中记录的当前激活守护进程档案。
#[tauri::command]
fn ollie_set_active_profile(
    profile: DaemonConnectionProfile,
    state: State<'_, DesktopRuntimeState>,
) -> Result<(), String> {
    let mut guard = state.active_profile.lock().map_err(|e| e.to_string())?;
    *guard = Some(profile);
    Ok(())
}

/// 读取 `~/.ollie/desktop-profiles.json` 中已保存的守护进程连接配置列表。
#[tauri::command]
fn ollie_list_profiles() -> Result<Vec<DaemonConnectionProfile>, String> {
    let path = profiles_file_path();
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let profiles: Vec<DaemonConnectionProfile> =
        serde_json::from_str(&raw).unwrap_or_else(|_| Vec::new());
    Ok(profiles)
}

/// 新增或更新一条守护进程连接档案并持久化到 `~/.ollie/desktop-profiles.json`。
#[tauri::command]
fn ollie_save_profile(profile: DaemonConnectionProfile) -> Result<(), String> {
    let mut list = ollie_list_profiles().unwrap_or_default();
    if let Some(existing) = list.iter_mut().find(|p| p.profile_id == profile.profile_id) {
        *existing = profile;
    } else {
        list.push(profile);
    }
    let path = profiles_file_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let serialized = serde_json::to_string_pretty(&list).map_err(|e| e.to_string())?;
    fs::write(&path, serialized).map_err(|e| e.to_string())?;
    Ok(())
}

/// 删除指定 ID 的守护进程连接档案。
#[tauri::command]
fn ollie_delete_profile(profile_id: String) -> Result<(), String> {
    let mut list = ollie_list_profiles().unwrap_or_default();
    list.retain(|p| p.profile_id != profile_id);
    let path = profiles_file_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let serialized = serde_json::to_string_pretty(&list).map_err(|e| e.to_string())?;
    fs::write(&path, serialized).map_err(|e| e.to_string())?;
    Ok(())
}

/// 唤起操作系统原生文件夹选择对话框。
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

/// 以非阻塞方式启动白名单内的外部 IDE 或终端并定位到会话 `git worktree` 目录（或 `file:line`）。
#[tauri::command]
fn ollie_spawn_detached(program: String, args: Vec<String>) -> Result<(), String> {
    if !ALLOWED_EXTERNAL_PROGRAMS.contains(&program.as_str()) {
        return Err(format!("External program '{}' is not in allowlist", program));
    }
    Command::new(&program)
        .args(&args)
        .env("PATH", build_enriched_path())
        .spawn()
        .map_err(|e| format!("Failed to launch {}: {}", program, e))?;
    Ok(())
}

fn shell_single_quote(raw: &str) -> String {
    format!("'{}'", raw.replace('\'', "'\"'\"'"))
}

/// 在外部系统终端中以隔离 HOME 环境变量启动指定 CLI Agent 的交互式登录流程。
#[tauri::command]
fn ollie_launch_account_login(agent_id: String, isolated_home_path: String) -> Result<(), String> {
    let login_cmd = match agent_id.as_str() {
        "claude" => "claude",
        "codex" => "codex login",
        "traex" => "traex login",
        "antigravity" => "agy",
        "dsh" => "dsh login",
        _ => return Err(format!("Unsupported agent '{}' for account login", agent_id)),
    };

    let home_path = PathBuf::from(&isolated_home_path);
    fs::create_dir_all(&home_path).map_err(|e| e.to_string())?;
    let q_home = shell_single_quote(&isolated_home_path);
    let q_xdg = shell_single_quote(&home_path.join(".config").to_string_lossy());
    let q_claude = shell_single_quote(&home_path.join(".claude").to_string_lossy());
    let q_codex = shell_single_quote(&home_path.join(".codex").to_string_lossy());
    let shell_script = format!(
        "export HOME={q_home} XDG_CONFIG_HOME={q_xdg} CLAUDE_CONFIG_DIR={q_claude} CODEX_HOME={q_codex}; echo 'Ollie BYOS Login ({agent_id}) -> HOME='\"$HOME\"; {login_cmd}"
    );

    #[cfg(target_os = "macos")]
    {
        let escaped_for_as = shell_script.replace('\\', "\\\\").replace('"', "\\\"");
        let apple_script = format!(
            "tell application \"Terminal\"\nactivate\ndo script \"{}\"\nend tell",
            escaped_for_as
        );
        Command::new("osascript")
            .args(["-e", &apple_script])
            .spawn()
            .map_err(|e| format!("Failed to open Terminal for login: {}", e))?;
    }

    #[cfg(target_os = "linux")]
    {
        Command::new("x-terminal-emulator")
            .args(["-e", "sh", "-c", &format!("{}; exec sh", shell_script)])
            .spawn()
            .map_err(|e| format!("Failed to open terminal for login: {}", e))?;
    }

    #[cfg(target_os = "windows")]
    {
        Command::new("wt.exe")
            .args(["cmd", "/k", login_cmd])
            .env("HOME", &isolated_home_path)
            .env("USERPROFILE", &isolated_home_path)
            .spawn()
            .map_err(|e| format!("Failed to open Windows Terminal for login: {}", e))?;
    }

    Ok(())
}

/// 将敏感凭据加密写入系统原生 Keychain（服务名 `dev.ollie.desktop`）。
#[tauri::command]
fn ollie_keychain_set(secret_ref: String, plaintext: String) -> Result<(), String> {
    let entry = keyring::Entry::new("dev.ollie.desktop", &secret_ref).map_err(|e| e.to_string())?;
    entry.set_password(&plaintext).map_err(|e| e.to_string())?;
    Ok(())
}

/// 从系统原生 Keychain 读取指定 `secret_ref` 对应的敏感凭据（不存在时返回 `None`）。
#[tauri::command]
fn ollie_keychain_get(secret_ref: String) -> Result<Option<String>, String> {
    let entry = keyring::Entry::new("dev.ollie.desktop", &secret_ref).map_err(|e| e.to_string())?;
    match entry.get_password() {
        Ok(val) => Ok(Some(val)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// 从系统原生 Keychain 删除指定 `secret_ref` 对应的敏感凭据（不存在时幂等忽略）。
#[tauri::command]
fn ollie_keychain_delete(secret_ref: String) -> Result<(), String> {
    let entry = keyring::Entry::new("dev.ollie.desktop", &secret_ref).map_err(|e| e.to_string())?;
    let _ = entry.delete_credential();
    Ok(())
}

/// 返回本地 Sidecar 近期环形日志缓冲区内容，便于在桌面端排障诊断。
#[tauri::command]
fn ollie_get_sidecar_logs(state: State<'_, DesktopRuntimeState>) -> Vec<String> {
    state
        .sidecar_logs
        .lock()
        .map(|logs| logs.iter().cloned().collect())
        .unwrap_or_default()
}

/// 手动覆写系统防休眠状态（`Some(true)` 强制常亮 / `Some(false)` 强制关闭 / `None` 恢复自动）。
#[tauri::command]
fn ollie_set_keep_awake_override(
    app: AppHandle,
    enabled: Option<bool>,
    state: State<'_, DesktopRuntimeState>,
) -> Result<(), String> {
    {
        let mut guard = state.keep_awake_override.lock().map_err(|e| e.to_string())?;
        *guard = enabled;
    }
    sync_effective_prevent_sleep(&state)?;
    if let Some(tray) = app.tray_by_id("ollie-tray") {
        if let Ok(menu) = build_tray_menu(&app, state.sidecar_owned, enabled, &[]) {
            let _ = tray.set_menu(Some(menu));
        }
    }
    Ok(())
}

/// 刷新系统托盘 Tooltip、动态快捷审批菜单及系统防休眠断言。
#[tauri::command]
fn ollie_update_tray(
    app: AppHandle,
    status: TrayStatusPayload,
    state: State<'_, DesktopRuntimeState>,
) -> Result<(), String> {
    state
        .last_prevent_sleep_auto
        .store(status.prevent_sleep_active, Ordering::Relaxed);
    if status.keep_awake_override.is_some() {
        if let Ok(mut guard) = state.keep_awake_override.lock() {
            *guard = status.keep_awake_override;
        }
    }
    let current_override = state
        .keep_awake_override
        .lock()
        .ok()
        .and_then(|g| *g);
    let effective_awake = current_override.unwrap_or(status.prevent_sleep_active);

    if let Some(tray) = app.tray_by_id("ollie-tray") {
        let sleep_suffix = if effective_awake { " · awake" } else { "" };
        let mode_suffix = if state.sidecar_owned { "" } else { " · attached" };
        let tooltip = format!(
            "Ollie · {} running · {} pending approvals · {}/{} bots{}{}",
            status.running_turns,
            status.pending_approvals,
            status.connected_bots,
            status.total_enabled_bots,
            sleep_suffix,
            mode_suffix
        );
        let _ = tray.set_tooltip(Some(tooltip));
        if let Ok(menu) = build_tray_menu(
            &app,
            state.sidecar_owned,
            current_override,
            &status.pending_approval_items,
        ) {
            let _ = tray.set_menu(Some(menu));
        }
    }
    sync_effective_prevent_sleep(&state)?;
    Ok(())
}

/// 非抢焦点推送操作系统原生审批通知横幅：
/// 永不调用阻塞式系统弹窗抢占外部 IDE 焦点，用户可通过系统托盘菜单或主工作台审批。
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
        "[{}] {} — {} (approve in tray or Ollie window)",
        notification.thread_title, notification.tool_name, notification.target_summary
    );
    let _ = app
        .notification()
        .builder()
        .title(&title)
        .body(&body)
        .show();
    Ok(None)
}

/// 初始化并启动 Ollie Tauri v2 桌面宿主进程。
pub fn run() {
    let existing = detect_existing_local_daemon();
    let (sidecar_port, sidecar_token, sidecar_owned) = if let Some((port, token)) = existing {
        (port, token, false)
    } else {
        (pick_ephemeral_loopback_port(), uuid::Uuid::new_v4().to_string(), true)
    };

    let sidecar_info = SidecarProfileInfo {
        platform: current_platform(),
        port: sidecar_port,
        token: sidecar_token.clone(),
        attached_existing: !sidecar_owned,
    };

    let mut initial_logs = VecDeque::with_capacity(MAX_SIDECAR_LOG_LINES);
    if !sidecar_owned {
        initial_logs.push_back(format!(
            "[daemon] attached to existing local ollied on 127.0.0.1:{}",
            sidecar_port
        ));
    }

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(DesktopRuntimeState {
            sidecar_info: sidecar_info.clone(),
            sidecar_owned,
            sidecar_child: Mutex::new(None),
            sidecar_logs: Mutex::new(initial_logs),
            active_profile: Mutex::new(None),
            prevent_sleep_child: Mutex::new(None),
            keep_awake_override: Mutex::new(None),
            last_prevent_sleep_auto: AtomicBool::new(false),
            is_exiting: AtomicBool::new(false),
        })
        .setup(move |app| {
            if sidecar_owned {
                spawn_managed_sidecar(app.handle(), sidecar_port, sidecar_token.clone(), 0);
            }

            let menu = build_tray_menu(app.handle(), sidecar_owned, None, &[])?;
            let mut tray_builder = TrayIconBuilder::with_id("ollie-tray")
                .menu(&menu)
                .tooltip("Ollie Daemon & Multi-Agent Host")
                .on_menu_event(|app, event| {
                    let id = event.id.as_ref();
                    if id == "show" {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    } else if id == "quick_prompt" {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                            let _ = app.emit("ollie://quick-prompt", ());
                        }
                    } else if id == "toggle_awake" {
                        let state = app.state::<DesktopRuntimeState>();
                        let next_override = {
                            let mut guard = state.keep_awake_override.lock().ok();
                            let next = match guard.as_deref().copied().flatten() {
                                None => Some(true),
                                Some(true) => Some(false),
                                Some(false) => None,
                            };
                            if let Some(ref mut g) = guard {
                                **g = next;
                            }
                            next
                        };
                        let _ = sync_effective_prevent_sleep(&state);
                        if let Some(tray) = app.tray_by_id("ollie-tray") {
                            if let Ok(new_menu) =
                                build_tray_menu(app, state.sidecar_owned, next_override, &[])
                            {
                                let _ = tray.set_menu(Some(new_menu));
                            }
                        }
                        let _ = app.emit("ollie://keep-awake-changed", next_override);
                    } else if let Some(rest) = id.strip_prefix("apr_allow:") {
                        if let Some((approval_id, short_code)) = rest.split_once(':') {
                            let _ = app.emit(
                                "ollie://tray-approval-action",
                                TrayApprovalActionEvent {
                                    approval_id: approval_id.to_string(),
                                    short_code: short_code.to_string(),
                                    decision: "allowed".to_string(),
                                },
                            );
                        }
                    } else if let Some(rest) = id.strip_prefix("apr_deny:") {
                        if let Some((approval_id, short_code)) = rest.split_once(':') {
                            let _ = app.emit(
                                "ollie://tray-approval-action",
                                TrayApprovalActionEvent {
                                    approval_id: approval_id.to_string(),
                                    short_code: short_code.to_string(),
                                    decision: "denied".to_string(),
                                },
                            );
                        }
                    } else if id == "quit" {
                        app.exit(0);
                    }
                });
            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            tray_builder.build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            // 关闭窗口转为最小化到系统托盘（Close-to-Tray），保证后台守护进程与运行中回合不断线。
            if let WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .invoke_handler(tauri::generate_handler![
            ollie_get_sidecar_profile,
            ollie_set_active_profile,
            ollie_list_profiles,
            ollie_save_profile,
            ollie_delete_profile,
            ollie_pick_directory,
            ollie_spawn_detached,
            ollie_launch_account_login,
            ollie_keychain_set,
            ollie_keychain_get,
            ollie_keychain_delete,
            ollie_get_sidecar_logs,
            ollie_set_keep_awake_override,
            ollie_update_tray,
            ollie_notify_approval
        ])
        .build(tauri::generate_context!())
        .expect("error while building Ollie Tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            let state = app_handle.state::<DesktopRuntimeState>();
            state.is_exiting.store(true, Ordering::Relaxed);
            stop_prevent_sleep(&state);
            // 仅当由本桌面实例自托管 Sidecar 时才终止子进程；附着已有本地守护进程时保持其运行。
            if state.sidecar_owned {
                let child_opt = state
                    .sidecar_child
                    .lock()
                    .ok()
                    .and_then(|mut guard| guard.take());
                if let Some(child) = child_opt {
                    let _ = child.kill();
                }
            }
        }
    });
}
