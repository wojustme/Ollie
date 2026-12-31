//! Cross-project overview. Only identities, location and live status cross
//! this boundary. Output stays behind scoped, binding-checked IPC.
use ollie_core::IpcError;
use super::tasks::{main_window, ActiveTask, TaskRunner};
use super::terminal::{ActiveTerminal, TerminalState};
use ollie_engine::{OllieEngine, ScheduledTask};
use serde::Serialize;
use std::{path::PathBuf, sync::Arc};
use tauri::{State, WebviewWindow};

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskOverview {
    chats_dir: PathBuf,
    scheduled: Vec<ScheduledTask>,
    workbench: Vec<ActiveTask>,
    terminals: Vec<ActiveTerminal>,
}

#[tauri::command]
pub async fn list_global_tasks(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    runner: State<'_, TaskRunner>,
    terminals: State<'_, TerminalState>,
) -> Result<TaskOverview, IpcError> {
    main_window(&window)?;
    Ok(TaskOverview {
        chats_dir: engine.chats_dir(),
        scheduled: engine.scheduled_tasks(),
        workbench: runner.active_tasks(),
        terminals: terminals.active_terminals(),
    })
}

#[tauri::command]
pub fn stop_scheduled_task(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    task_id: String,
) -> Result<bool, IpcError> {
    main_window(&window)?;
    Ok(engine.stop_scheduled_task(&thread_id, &task_id))
}
