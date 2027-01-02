//! Thread, turn, attachment staging, and full-text search IPC commands.

use ollie_core::IpcError;
use crate::commands::err_to_ipc;
use crate::engine::OllieEngine;
use ollie_core::{
    AttachmentRef, CreateThreadInput, SearchHit, SendMessageInput, ThreadRecord, TurnRecord,
    QueueEntry, QueueMutation, UpdateThreadInput,
};
use std::sync::Arc;
use tauri::ipc::{InvokeBody, Request};
use tauri::State;

#[tauri::command]
pub async fn create_thread(
    engine: State<'_, Arc<OllieEngine>>,
    input: CreateThreadInput,
    computer_scope: Option<ollie_core::ThreadComputerScope>,
    request_id: Option<String>,
) -> Result<ThreadRecord, IpcError> {
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || {
        engine.create_thread_with_pending(input, computer_scope.unwrap_or_default(), request_id.as_deref())
    })
    .await
    .map_err(IpcError::internal)?
    .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn update_thread(
    engine: State<'_, Arc<OllieEngine>>,
    input: UpdateThreadInput,
) -> Result<ThreadRecord, IpcError> {
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.update_thread(input))
        .await
        .map_err(IpcError::internal)?
        .map_err(err_to_ipc)
}

/// Shared guarded thread deletion used by both Desktop IPC and Mobile LAN Remote Control
/// so active desktop terminals and workbench tasks are always respected.
pub(crate) async fn delete_thread_guarded(
    terminal: &super::terminal::TerminalState,
    tasks: &super::tasks::TaskRunner,
    engine: &Arc<OllieEngine>,
    thread_id: &str,
    keep_workspaces: bool,
) -> ollie_core::OllieResult<()> {
    let _guard = super::WORKBENCH_LIFECYCLE.write().await;
    if terminal.busy(None, Some(thread_id)) || tasks.busy(None, Some(thread_id)) {
        return Err(ollie_core::OllieError::InvalidInput(
            "请先关闭工作台中的终端并停止运行中的任务。 / Close active terminals and stop workbench tasks before deleting.".into(),
        ));
    }
    engine
        .delete_thread_checked(thread_id, keep_workspaces)
        .await?;
    terminal.forget_scope(None, Some(thread_id));
    tasks.forget_scope(None, Some(thread_id));
    Ok(())
}

#[tauri::command]
pub async fn delete_thread(
    terminal: State<'_, super::terminal::TerminalState>,
    tasks: State<'_, super::tasks::TaskRunner>,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    keep_workspaces: bool,
) -> Result<(), IpcError> {
    delete_thread_guarded(&terminal, &tasks, &engine, &thread_id, keep_workspaces)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn move_thread(
    terminal: State<'_, super::terminal::TerminalState>,
    tasks: State<'_, super::tasks::TaskRunner>,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    target_project_id: Option<String>,
    keep_workspaces: bool,
) -> Result<ThreadRecord, IpcError> {
    let _guard = super::WORKBENCH_LIFECYCLE.write().await;
    if terminal.busy(None, Some(&thread_id)) || tasks.busy(None, Some(&thread_id)) {
        return Err(IpcError::invalid_input(
            "请先关闭工作台中的终端并停止运行中的任务。 / Close active terminals and stop workbench tasks before moving.",
        ));
    }
    let thread = engine
        .move_thread(&thread_id, target_project_id.as_deref(), keep_workspaces)
        .await
        .map_err(err_to_ipc)?;
    terminal.forget_scope(None, Some(&thread_id));
    tasks.forget_scope(None, Some(&thread_id));
    Ok(thread)
}

#[tauri::command]
pub async fn fork_thread(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    through_seq: Option<i64>,
) -> Result<ThreadRecord, IpcError> {
    engine
        .fork_thread(&thread_id, through_seq)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn retry_turn_save(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    turn_id: String,
) -> Result<(), IpcError> {
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.retry_turn_save(&thread_id, &turn_id))
        .await.map_err(IpcError::internal)?.map_err(err_to_ipc)
}

#[tauri::command]
pub async fn list_turns(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
) -> Result<Vec<TurnRecord>, IpcError> {
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.list_turns(&thread_id))
        .await
        .map_err(IpcError::internal)?
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn list_snapshot_seqs(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
) -> Result<Vec<i64>, IpcError> {
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.list_snapshot_seqs(&thread_id))
        .await
        .map_err(IpcError::internal)?
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn thread_usage(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
) -> Result<ollie_core::ThreadUsage, IpcError> {
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.thread_usage(&thread_id))
        .await
        .map_err(IpcError::internal)?
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn list_turns_page(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    before_seq: Option<i64>,
    limit: Option<usize>,
) -> Result<Vec<TurnRecord>, IpcError> {
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || {
        engine.list_turns_page(&thread_id, before_seq, limit.unwrap_or(40))
    })
    .await
    .map_err(IpcError::internal)?
    .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn get_thread_trajectory_page(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    before_seq: Option<i64>,
    limit: Option<usize>,
    query: Option<String>,
    only_errors: Option<bool>,
) -> Result<ollie_core::ThreadTrajectoryPage, IpcError> {
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.get_thread_trajectory_page(
        &thread_id, before_seq, limit.unwrap_or(40), query.as_deref().unwrap_or(""), only_errors.unwrap_or(false),
    ))
        .await.map_err(IpcError::internal)?.map_err(err_to_ipc)
}

#[tauri::command]
pub async fn get_thread_trajectory(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
) -> Result<ollie_core::ThreadTrajectoryResponse, IpcError> {
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.get_thread_trajectory(&thread_id))
        .await
        .map_err(IpcError::internal)?
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn list_pending_messages(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: Option<String>,
) -> Result<Vec<QueueEntry>, IpcError> {
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.list_pending_messages(thread_id.as_deref()))
        .await.map_err(IpcError::internal)?.map_err(err_to_ipc)
}

#[tauri::command]
pub async fn mutate_message_queue(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    change: QueueMutation,
) -> Result<(), IpcError> {
    engine.mutate_message_queue(&thread_id, change).map_err(err_to_ipc)
}

#[tauri::command]
pub async fn set_message_queue_paused(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    paused: bool,
) -> Result<(), IpcError> {
    engine
        .inner()
        .set_message_queue_paused(&thread_id, paused)
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn queue_receipt(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    request_id: String,
) -> Result<Option<String>, IpcError> {
    engine.queue_receipt(&thread_id, &request_id).map_err(err_to_ipc)
}

#[tauri::command]
pub async fn send_message(
    engine: State<'_, Arc<OllieEngine>>,
    input: SendMessageInput,
    request_id: Option<String>,
) -> Result<TurnRecord, IpcError> {
    if let Some(id) = request_id {
        return engine.inner().send_queued_message(&input.thread_id, &id).await.map_err(err_to_ipc);
    }
    engine
        .inner()
        .send_message(input)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn review_turn(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    turn_seq: i64,
) -> Result<TurnRecord, IpcError> {
    engine
        .inner()
        .review_turn(&thread_id, turn_seq)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn steer_turn(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    note: String,
    request_id: Option<String>,
    turn_id: Option<String>,
) -> Result<(), IpcError> {
    if let Some(id) = request_id {
        let turn = turn_id.ok_or("Missing active turn")?;
        return engine.steer_queued(&thread_id, &id, &turn).await.map_err(err_to_ipc);
    }
    if let Some(turn) = turn_id {
        return engine.steer_active_turn(&thread_id, &turn, note).await.map_err(err_to_ipc);
    }
    engine
        .steer_turn(&thread_id, note)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub fn set_ollie_paused(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    turn_id: String,
    paused: bool,
) -> Result<(), IpcError> {
    engine.set_ollie_paused(&thread_id, &turn_id, paused).map_err(err_to_ipc)
}

#[tauri::command]
pub fn get_ollie_paused(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    turn_id: String,
) -> bool {
    engine.get_ollie_paused(&thread_id, &turn_id)
}

#[tauri::command]
pub fn cancel_turn(engine: State<'_, Arc<OllieEngine>>, thread_id: String) -> Result<(), IpcError> {
    engine.cancel_turn(&thread_id).map_err(err_to_ipc)
}

#[tauri::command]
pub async fn stage_attachment(
    engine: State<'_, Arc<OllieEngine>>,
    source_path: String,
) -> Result<AttachmentRef, IpcError> {
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.stage_attachment(&source_path))
        .await
        .map_err(IpcError::internal)?
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn stage_attachment_bytes(
    engine: State<'_, Arc<OllieEngine>>,
    request: Request<'_>,
) -> Result<AttachmentRef, IpcError> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err(IpcError::invalid_input("Expected a binary attachment"));
    };
    // Reject oversized input before taking ownership for the blocking task.
    if data.len() as u64 > ollie_core::attachments::MAX_FILE_BYTES {
        return Err(IpcError::invalid_input("Each attachment may be at most 8 MiB"));
    }
    let encoded = request
        .headers()
        .get("x-ollie-filename")
        .and_then(|value| value.to_str().ok())
        .filter(|name| name.len() <= 3 * 1024)
        .ok_or("Missing or invalid attachment name")?;
    let name = percent_encoding::percent_decode_str(encoded)
        .decode_utf8()
        .map_err(|_| "Invalid attachment name")?
        .into_owned();
    let engine = Arc::clone(engine.inner());
    let data = data.clone();
    tokio::task::spawn_blocking(move || engine.stage_attachment_bytes(&name, &data))
        .await
        .map_err(IpcError::internal)?
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn read_attachment_data_url(
    engine: State<'_, Arc<OllieEngine>>,
    path: String,
) -> Result<String, IpcError> {
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.read_attachment_data_url(&path))
        .await
        .map_err(IpcError::internal)?
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn search_threads(
    engine: State<'_, Arc<OllieEngine>>,
    query: String,
    limit: Option<usize>,
    project_id: Option<String>,
    agent_id: Option<String>,
    archived: Option<bool>,
) -> Result<Vec<SearchHit>, IpcError> {
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || {
        engine.search_threads_filtered(
            &query,
            limit,
            project_id.as_deref(),
            agent_id.as_deref(),
            archived,
        )
    })
    .await
    .map_err(IpcError::internal)?
    .map_err(err_to_ipc)
}
