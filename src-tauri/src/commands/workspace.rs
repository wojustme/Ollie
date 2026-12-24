//! Git worktree diff, hidden-ref snapshot revert, and landing IPC commands.

use crate::commands::err_to_string;
use crate::engine::OllieEngine;
use ollie_core::{LandWorktreeResult, ThreadRecord, WorktreeDiffResponse};
use std::sync::Arc;
use tauri::State;

#[tauri::command]
pub async fn get_thread_diff(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    turn_seq: Option<i64>,
) -> Result<WorktreeDiffResponse, String> {
    engine
        .get_thread_diff(&thread_id, turn_seq)
        .await
        .map_err(err_to_string)
}

#[tauri::command]
pub async fn revert_thread_to_turn(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    turn_seq: i64,
) -> Result<ThreadRecord, String> {
    engine
        .revert_thread_to_turn(&thread_id, turn_seq)
        .await
        .map_err(err_to_string)
}

#[tauri::command]
pub async fn land_worktree(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    target_branch: Option<String>,
    commit_message: Option<String>,
) -> Result<LandWorktreeResult, String> {
    engine
        .land_worktree(
            &thread_id,
            target_branch.as_deref(),
            commit_message.as_deref(),
        )
        .await
        .map_err(err_to_string)
}
