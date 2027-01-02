//! Ollie Desktop Tauri v2 host library.
//!
//! Wires together `ollie-core`, `ollie-storage`, `ollie-workspace`, `ollie-agents`,
//! native OS platform helpers (macOS Intel/Apple Silicon & Windows 11), system tray,
//! and all IPC commands with zero Node.js and zero local HTTP/WS server.

pub mod commands;
pub mod engine;
pub mod platform;
mod prototype_preview;
#[cfg(feature = "bindings")]
pub mod bindings;

use crate::engine::{HostBridge, OllieEngine, TauriHostBridge};
use crate::platform::computer_hud::COMPUTER_HUD_LABEL;
use crate::platform::computer_ripple::COMPUTER_RIPPLE_LABEL;
use crate::platform::keep_awake::KeepAwakeController;
use crate::platform::tray;
use ollie_agents::AgentRuntime;
use ollie_core::OlliePaths;
use ollie_storage::OllieStore;
use std::sync::Arc;
use tauri::{Manager, RunEvent, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcut, ShortcutState};
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("info,ollie_desktop_lib=debug,ollie_agents=debug"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(true)
        .try_init();
}

/// Detect whether `ollie-desktop` was launched by Chrome as a Native Messaging Host
/// (`chrome-extension://<id>/`, `chrome-native-host`, or `--chrome-native-host`).
pub fn is_chrome_native_host_args(args: &[String]) -> bool {
    args.iter().skip(1).any(|a| {
        a.starts_with("chrome-extension://")
            || a == "chrome-native-host"
            || a == "--chrome-native-host"
    })
}

/// Extract trailing CLI flags when invoked as a self-hosted stdio MCP server
/// (`ollie-desktop mcp-stdio ...` or `ollie-desktop --mcp-stdio ...`).
pub fn extract_mcp_stdio_args(args: &[String]) -> Option<&[String]> {
    match args.get(1).map(String::as_str) {
        Some("mcp-stdio" | "--mcp-stdio") => Some(&args[2..]),
        _ => None,
    }
}

/// Execute the headless stdio MCP server without starting Tauri, Dock icon, or tray.
pub fn run_mcp_stdio(args: &[String]) -> i32 {
    ollie_mcp::run_stdio_from_args(args)
}

/// Launch the Ollie Native Desktop Application.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let args: Vec<String> = std::env::args().collect();
    if is_chrome_native_host_args(&args) {
        std::process::exit(ollie_engine::run_chrome_native_host());
    }
    if let Some(mcp_args) = extract_mcp_stdio_args(&args) {
        std::process::exit(run_mcp_stdio(mcp_args));
    }

    init_tracing();

    let paths = OlliePaths::resolve().expect("failed to resolve Ollie data directories");
    paths
        .ensure_dirs()
        .expect("failed to create Ollie data directories");

    let store =
        Arc::new(OllieStore::open(&paths.db_path()).expect("failed to open Ollie SQLite database"));

    let initial_settings = store.get_settings().unwrap_or_default();
    let keep_awake = Arc::new(KeepAwakeController::new(initial_settings.keep_awake_mode));

    let agents = Arc::new(AgentRuntime::new());
    if let Ok(custom_agents) = store.list_custom_agents() {
        agents.set_custom_agents(custom_agents);
    }

    let context = tauri::generate_context!();
    #[cfg(target_os = "macos")]
    let context = {
        // Let AppKit draw the title bar with the saved appearance from the
        // first frame. A fixed light window background overrides its tint.
        let mut context = context;
        for window in &mut context.config_mut().app.windows {
            if window.label == "main" {
                window.background_color = None;
                window.theme = engine::native_theme(&initial_settings.theme);
            }
        }
        context
    };

    let app = tauri::Builder::default()
        .register_uri_scheme_protocol("ollie-prototype", |_context, request| prototype_preview::response(&request))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        if let Some(engine) = app.try_state::<Arc<OllieEngine>>() {
                            let stopped = engine.emergency_stop_computer();
                            info!(
                                stopped_threads = ?stopped,
                                "global Computer-Use emergency-stop shortcut triggered"
                            );
                        }
                    }
                })
                .build(),
        )
        .setup(move |app| {
            #[cfg(feature = "performance-bench")]
            {
                use tauri::Listener;
                app.listen("ollie://bench", |event| {
                    eprintln!("OLLIE_BENCH {}", event.payload())
                });
            }
            let app_handle = app.handle().clone();
            let bridge = Arc::new(TauriHostBridge::new(app_handle.clone()));
            #[cfg(target_os = "macos")]
            bridge.sync_theme(&initial_settings.theme);
            let window_state = platform::window_state::WindowStateStore::new(&paths.state_dir());
            let host_id_path = paths.state_dir().join("remote_host_identity.json");
            let engine = OllieEngine::new(
                paths,
                store,
                agents,
                keep_awake,
                bridge.clone() as Arc<dyn HostBridge>,
            );

            let id_store = ollie_control::FileHostIdentityStore::new(host_id_path);
            let remote_control =
                ollie_control::RemoteControlService::new(Arc::clone(&engine), &id_store, None)
                    .expect("failed to initialize LAN remote control service");
            let remote_on_boot = engine
                .store_arc()
                .get_remote_control_settings()
                .unwrap_or_default()
                .enabled;
            if remote_on_boot {
                let svc_boot = Arc::clone(&remote_control);
                tauri::async_runtime::spawn(async move {
                    if let Err(err) = svc_boot.start_from_settings().await {
                        warn!(error = %err, "failed to auto-start LAN remote control service");
                    }
                });
            }

            engine.recover_interrupted_state()?;
            let engine_for_ext = Arc::clone(&engine);
            tauri::async_runtime::spawn(async move {
                engine_for_ext.start_chrome_extension_bridge();
            });
            tauri::async_runtime::spawn(OllieEngine::maintain_resources(Arc::downgrade(&engine)));

            match tray::setup_tray(&app_handle, Arc::clone(&engine), &initial_settings.locale) {
                Ok(controller) => {
                    bridge.attach_tray(controller);
                    engine.refresh_tray();
                }
                Err(err) => {
                    warn!(error = %err, "failed to initialize native system tray");
                }
            }
            #[cfg(target_os = "macos")]
            {
                bridge.set_initial_menu_locale(&initial_settings.locale);
                if let Err(err) =
                    platform::menu::setup_app_menu(&app_handle, &initial_settings.locale)
                {
                    warn!(error = %err, "failed to initialize macOS application menu");
                }
            }

            if let Some(main) = app.get_webview_window("main") {
                window_state.restore(&main);
                engine.set_window_focused(main.is_focused().unwrap_or(true));
            }
            app.manage(window_state);
            app.manage(commands::terminal::TerminalState::default());
            app.manage(commands::tasks::TaskRunner::default());
            app.manage(bridge);

            // Wire Desktop workbench lifecycle guard into LAN Remote Control thread deletion (M19).
            let app_for_rc = app_handle.clone();
            let engine_for_rc = Arc::clone(&engine);
            remote_control.set_thread_delete_guard(Arc::new(move |thread_id, keep_workspaces| {
                let app_handle = app_for_rc.clone();
                let engine = Arc::clone(&engine_for_rc);
                Box::pin(async move {
                    let terminal = app_handle.state::<commands::terminal::TerminalState>();
                    let tasks = app_handle.state::<commands::tasks::TaskRunner>();
                    commands::threads::delete_thread_guarded(
                        &terminal,
                        &tasks,
                        &engine,
                        &thread_id,
                        keep_workspaces,
                    )
                    .await
                })
            }));

            app.manage(remote_control);
            app.manage(engine.clone());
            engine.start_computer_use();
            info!(
                platform = platform::platform_name(),
                arch = platform::arch_name(),
                version = env!("CARGO_PKG_VERSION"),
                "Ollie Desktop host initialized"
            );
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::Focused(focused) => {
                if window.label() == "main" {
                    if let Some(engine) = window.try_state::<Arc<OllieEngine>>() {
                        engine.set_window_focused(*focused);
                    }
                }
            }
            #[cfg(target_os = "macos")]
            WindowEvent::ThemeChanged(theme) => {
                if window.label() == "main" {
                    engine::sync_background(window, *theme);
                }
            }
            WindowEvent::Moved(_) | WindowEvent::Resized(_) if window.label() == "main" => {
                if let Some(ws) = window.try_state::<platform::window_state::WindowStateStore>() {
                    ws.record(window, false);
                }
            }
            WindowEvent::CloseRequested { api, .. } => {
                if window.label() == "main" {
                    if let Some(ws) =
                        window.try_state::<platform::window_state::WindowStateStore>()
                    {
                        ws.record(window, true);
                    }
                }
                if window.label() == COMPUTER_HUD_LABEL || window.label() == COMPUTER_RIPPLE_LABEL {
                    let quitting = window
                        .try_state::<Arc<OllieEngine>>()
                        .is_some_and(|engine| engine.is_quitting());
                    if !quitting {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                } else if window.label() == "main" {
                    let keep_in_tray = window.try_state::<Arc<OllieEngine>>().is_some_and(
                        |engine| !engine.is_quitting() && engine.should_minimize_to_tray(),
                    );
                    if keep_in_tray {
                        api.prevent_close();
                        let _ = window.hide();
                    } else {
                        // Do not destroy the only save/retry UI before
                        // ExitRequested has finished the durability checks.
                        api.prevent_close();
                        if let Some(engine) = window.try_state::<Arc<OllieEngine>>() {
                            engine.mark_quitting();
                        }
                        window.app_handle().exit(0);
                    }
                }
            }
            WindowEvent::Destroyed if window.label() == "main" => {
                if let Some(bridge) = window.try_state::<Arc<TauriHostBridge>>() {
                    bridge.shutdown_computer_host();
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::prototypes::list_prototypes,
            commands::prototypes::get_prototype,
            commands::prototypes::restore_prototype,
            commands::prototypes::rename_prototype,
            commands::prototypes::delete_prototype,
            commands::prototypes::promote_prototype_to_project,
            commands::prototypes::export_prototype,
            // Bootstrap & Settings
            commands::bootstrap::bootstrap_state,
            commands::bootstrap::update_settings,
            commands::bootstrap::set_keep_awake_mode,
            // Projects
            commands::projects::list_ssh_hosts,
            commands::projects::connect_ssh,
            commands::projects::list_remote_dirs,
            commands::projects::ssh_status,
            commands::projects::ssh_agents,
            commands::projects::disconnect_ssh,
            commands::projects::create_project,
            commands::projects::update_project,
            commands::projects::preview_deletion,
            commands::projects::delete_project,
            // Threads, Turns, Attachments & Search
            commands::threads::create_thread,
            commands::threads::update_thread,
            commands::threads::delete_thread,
            commands::threads::move_thread,
            commands::threads::fork_thread,
            commands::threads::list_turns,
            commands::threads::retry_turn_save,
            commands::threads::list_turns_page,
            commands::threads::get_thread_trajectory,
            commands::threads::get_thread_trajectory_page,
            commands::threads::thread_usage,
            commands::threads::list_snapshot_seqs,
            commands::threads::list_pending_messages,
            commands::threads::mutate_message_queue,
            commands::threads::set_message_queue_paused,
            commands::threads::queue_receipt,
            commands::threads::send_message,
            commands::threads::review_turn,
            commands::threads::steer_turn,
            commands::threads::get_ollie_paused,
            commands::threads::set_ollie_paused,
            commands::threads::cancel_turn,
            commands::threads::stage_attachment,
            commands::threads::stage_attachment_bytes,
            commands::threads::read_attachment_data_url,
            commands::threads::search_threads,
            // Approvals & QuestionGate
            commands::approvals::resolve_approval,
            commands::approvals::answer_question,
            // Git Worktree & Hidden-Ref Snapshots
            commands::workspace::get_thread_diff,
            commands::workspace::get_thread_diff_summary,
            commands::workspace::get_thread_file_diff,
            commands::workspace::get_thread_diff_count,
            commands::workspace::preview_recovery,
            commands::workspace::apply_recovery,
            commands::workspace::list_rescues,
            commands::workspace::preview_land_worktree,
            commands::workspace::landing_file_patch,
            commands::workspace::land_worktree,
            commands::workspace::list_project_branches,
            commands::workspace::push_project_branch,
            commands::workspace::create_pull_request,
            commands::workspace::list_workspace_files,
            commands::workspace::export_thread_patch,
            // Local workbench
            commands::files::list_workbench_files,
            commands::files::read_workbench_file,
            commands::files::search_workbench_content,
            commands::files::write_workbench_file,
            commands::activity::list_global_tasks,
            commands::activity::stop_scheduled_task,
            commands::terminal::list_terminals,
            commands::terminal::open_terminal,
            commands::terminal::read_terminal,
            commands::terminal::write_terminal,
            commands::terminal::resize_terminal,
            commands::terminal::close_terminal,
            commands::tasks::start_workbench_task,
            commands::tasks::start_project_check,
            commands::tasks::list_workbench_tasks,
            commands::tasks::read_workbench_log,
            commands::tasks::stop_workbench_task,
            commands::tasks::workbench_revision,
            commands::tasks::open_workbench_port,
            // Agents & Doctor
            commands::agents::run_agent_doctor,
            commands::agents::refresh_agent_models,
            commands::agents::upsert_custom_agent,
            commands::agents::delete_custom_agent,
            commands::agents::probe_browser_doctor,
            commands::agents::close_managed_browser,
            commands::agents::connect_current_chrome,
            commands::agents::current_chrome_status,
            commands::agents::select_chrome_tab,
            commands::agents::disconnect_current_chrome,
            commands::agents::reconnect_chrome_extension,
            commands::agents::prepare_chrome_extension_dir,
            commands::agents::check_chrome_extension,
            // Computer-Use Desktop Automation
            commands::computer::list_computer_activity,
            commands::computer::probe_computer_doctor,
            commands::computer::request_computer_permission,
            commands::computer::list_desktop_windows,
            commands::computer::get_thread_computer_scope,
            commands::computer::set_thread_computer_scope,
            commands::computer::get_computer_control_status,
            commands::computer::emergency_stop_computer,
            commands::computer::clear_computer_screenshots,
            // Built-in agent model providers
            commands::llm::get_llm_config,
            commands::llm::set_search_fallback,
            commands::llm::builtin_usage,
            commands::llm::list_ollie_context,
            commands::llm::save_ollie_context_item,
            commands::llm::delete_ollie_context_item,
            commands::llm::chatgpt_sign_in,
            commands::llm::chatgpt_cancel_sign_in,
            commands::llm::chatgpt_select,
            commands::llm::chatgpt_sign_out,
            commands::llm::chatgpt_refresh_models,
            commands::llm::open_chatgpt_usage,
            commands::llm::list_llm_models,
            commands::llm::test_llm_connection,
            commands::llm::save_llm_provider,
            commands::llm::disconnect_llm_provider,
            commands::llm::set_llm_defaults,
            // BYOS Accounts & Keychain
            commands::accounts::create_account,
            commands::accounts::update_account,
            commands::accounts::clear_account_cooldown,
            commands::accounts::delete_account,
            commands::accounts::launch_account_login_terminal,
            // Native OS Actions
            commands::native::open_in_ide,
            commands::native::reveal_in_file_manager,
            commands::native::open_external_url,
            // LAN Mobile Remote Control
            commands::remote_control::get_remote_control_status,
            commands::remote_control::set_remote_control_enabled,
            commands::remote_control::update_remote_control_settings,
            commands::remote_control::create_remote_pairing_invite,
            commands::remote_control::cancel_remote_pairing_invite,
            commands::remote_control::confirm_remote_pairing,
            commands::remote_control::reject_remote_pairing,
            commands::remote_control::update_remote_device,
            commands::remote_control::revoke_remote_device,
        ])
        .build(context)
        .expect("error while building Ollie desktop application");

    // Exit is allowed only after the engine has durably finalized every turn.
    // Keep the UI responsive (and its save-only retry button usable) on failure.
    let exit_state = Arc::new(std::sync::atomic::AtomicU8::new(0));
    app.run(move |app_handle, event| {
        use std::sync::atomic::Ordering;
        if let RunEvent::ExitRequested { api, code, .. } = &event {
            if exit_state.load(Ordering::SeqCst) != 2 {
                api.prevent_exit();
                if exit_state.compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst).is_ok() {
                    let app = app_handle.clone();
                    let state = exit_state.clone();
                    let code = code.unwrap_or(0);
                    tauri::async_runtime::spawn(async move {
                        let remote_was_listening = if let Some(remote) =
                            app.try_state::<Arc<ollie_control::RemoteControlService>>()
                        {
                            let was_listening =
                                remote.status().map(|s| s.listening).unwrap_or(false);
                            // Stop LAN listener & disconnect mobile clients BEFORE engine shutdown
                            // without overwriting persisted `settings.enabled`.
                            let _ = remote.shutdown();
                            was_listening
                        } else {
                            false
                        };
                        if let Some(tasks) = app.try_state::<commands::tasks::TaskRunner>() {
                            tasks.shutdown();
                        }
                        if let Some(terminals) = app.try_state::<commands::terminal::TerminalState>() {
                            terminals.shutdown();
                        }
                        if let Some(engine) = app.try_state::<Arc<OllieEngine>>() {
                            if let Err(error) = engine.shutdown().await {
                                warn!(%error, "exit deferred until turn results can be saved");
                                engine.emit(ollie_core::EngineEvent::SystemNotice {
                                    level: "error".into(),
                                    message: format!("退出已暂停，请重试保存后再退出。 / Quit deferred; retry saving before quitting. {error}"),
                                    meta: None,
                                });
                                if remote_was_listening {
                                    if let Some(remote) =
                                        app.try_state::<Arc<ollie_control::RemoteControlService>>()
                                    {
                                        let _ = remote.start_from_settings().await;
                                    }
                                }
                                tray::show_main_window(&app);
                                state.store(0, Ordering::SeqCst);
                                return;
                            }
                        }
                        if let Some(tasks) = app.try_state::<commands::tasks::TaskRunner>() {
                            tasks.drain_checkouts().await;
                        }
                        state.store(2, Ordering::SeqCst);
                        app.exit(code);
                    });
                }
            }
        }
        if let RunEvent::Exit = event {
            if let Some(remote) =
                app_handle.try_state::<Arc<ollie_control::RemoteControlService>>()
            {
                let _ = remote.shutdown();
            }
            if let Some(terminals) = app_handle.try_state::<commands::terminal::TerminalState>() {
                terminals.shutdown();
            }
            if let Some(bridge) = app_handle.try_state::<Arc<TauriHostBridge>>() {
                bridge.shutdown_computer_host();
                bridge.unregister_computer_shortcut();
            }
            if let Some(gs) = app_handle.try_state::<GlobalShortcut<tauri::Wry>>() {
                let _ = gs.unregister_all();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{extract_mcp_stdio_args, is_chrome_native_host_args};

    #[test]
    fn detects_chrome_native_host_launch_arguments() {
        let mac_args: Vec<String> = [
            "/Applications/Ollie.app/Contents/MacOS/ollie-desktop",
            "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        assert!(is_chrome_native_host_args(&mac_args));

        let win_args: Vec<String> = [
            r"C:\Program Files\Ollie\ollie-desktop.exe",
            "--parent-window=12345",
            "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        assert!(is_chrome_native_host_args(&win_args));

        let explicit_flag: Vec<String> = ["ollie-desktop", "--chrome-native-host"]
            .into_iter()
            .map(String::from)
            .collect();
        assert!(is_chrome_native_host_args(&explicit_flag));

        let explicit_subcmd: Vec<String> = ["ollie-desktop", "chrome-native-host"]
            .into_iter()
            .map(String::from)
            .collect();
        assert!(is_chrome_native_host_args(&explicit_subcmd));

        let gui_args: Vec<String> = ["ollie-desktop", "--other"]
            .into_iter()
            .map(String::from)
            .collect();
        assert!(!is_chrome_native_host_args(&gui_args));
        assert!(!is_chrome_native_host_args(&[]));
    }

    #[test]
    fn detects_mcp_stdio_first_arg_and_preserves_trailing_flags() {
        let args: Vec<String> = [
            "ollie-desktop",
            "mcp-stdio",
            "--execution-mode",
            "plan",
            "--headless",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        assert_eq!(
            extract_mcp_stdio_args(&args),
            Some(&args[2..])
        );

        let flag_args: Vec<String> = ["ollie-desktop", "--mcp-stdio", "--headed"]
            .into_iter()
            .map(String::from)
            .collect();
        assert_eq!(
            extract_mcp_stdio_args(&flag_args),
            Some(&flag_args[2..])
        );

        let gui_args: Vec<String> = ["ollie-desktop", "--other"]
            .into_iter()
            .map(String::from)
            .collect();
        assert_eq!(extract_mcp_stdio_args(&gui_args), None);
        assert_eq!(extract_mcp_stdio_args(&[]), None);
    }
}
