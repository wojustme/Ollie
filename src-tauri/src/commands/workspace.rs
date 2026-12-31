//! Git worktree diff, hidden-ref snapshot revert, and landing IPC commands.

use ollie_core::IpcError;
use crate::commands::err_to_ipc;
use crate::engine::OllieEngine;
use ollie_core::{
    LandWorktreeResult, LandingPreview, LandingRequest, ThreadRecord, WorktreeDiffResponse,
};
use ollie_engine::{RecoveryPreview, RecoveryStamp, RecoveryTarget, Rescue};
use ollie_workspace::DiffView;
use std::sync::Arc;
use tauri::State;

#[tauri::command]
pub async fn get_thread_diff(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    turn_seq: Option<i64>,
) -> Result<WorktreeDiffResponse, IpcError> {
    engine
        .get_thread_diff(&thread_id, turn_seq)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn get_thread_diff_count(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    after_turn_seq: Option<i64>,
) -> Result<usize, IpcError> {
    engine
        .get_thread_diff_view(&thread_id, None, DiffView::Count { after_turn_seq })
        .await
        .map(|diff| diff.files.len())
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn get_thread_diff_summary(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    turn_seq: Option<i64>,
    preview_path: Option<String>,
    include_stats: Option<bool>,
    head_ref: Option<String>,
) -> Result<WorktreeDiffResponse, IpcError> {
    let include_stats = include_stats.unwrap_or(true);
    let pinned_head = if turn_seq.is_none() {
        head_ref.as_deref()
    } else {
        None
    };
    let view = if include_stats && pinned_head.is_none() {
        match preview_path.as_deref() {
            None => DiffView::Summary,
            Some(path) => DiffView::Preview {
                preferred_path: (!path.is_empty()).then_some(path),
            },
        }
    } else {
        DiffView::SummaryWithOptions {
            preview: preview_path
                .as_deref()
                .map(|path| (!path.is_empty()).then_some(path)),
            include_stats,
            head_ref: pinned_head,
        }
    };
    engine
        .get_thread_diff_view(&thread_id, turn_seq, view)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn get_thread_file_diff(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    turn_seq: Option<i64>,
    path: String,
    old_path: Option<String>,
    head_ref: Option<String>,
    omit_raw_diff: Option<bool>,
) -> Result<WorktreeDiffResponse, IpcError> {
    let view = DiffView::File {
        path: &path,
        old_path: old_path.as_deref(),
        head_ref: head_ref.as_deref(),
    };
    let mut diff = engine
        .get_thread_diff_view(&thread_id, turn_seq, view)
        .await
        .map_err(err_to_ipc)?;
    // The file viewer reads files[].patch. Avoid serializing a second copy
    // of up to 128 KiB, but preserve the response for legacy callers.
    if omit_raw_diff == Some(true) {
        diff.raw_diff.clear();
    }
    Ok(diff)
}

#[tauri::command]
pub async fn preview_recovery(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    target: RecoveryTarget,
) -> Result<RecoveryPreview, IpcError> {
    engine
        .preview_recovery(&thread_id, target)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn apply_recovery(
    engine: State<'_, Arc<OllieEngine>>,
    stamp: RecoveryStamp,
) -> Result<ThreadRecord, IpcError> {
    engine.apply_recovery(stamp).await.map_err(err_to_ipc)
}

#[tauri::command]
pub async fn list_rescues(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
) -> Result<Vec<Rescue>, IpcError> {
    engine.list_rescues(&thread_id).await.map_err(err_to_ipc)
}

#[tauri::command]
pub async fn export_thread_patch(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
) -> Result<Option<std::path::PathBuf>, IpcError> {
    engine
        .export_thread_patch(&thread_id)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn list_workspace_files(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: Option<String>,
    project_id: Option<String>,
    query: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<String>, IpcError> {
    engine
        .list_workspace_files(
            thread_id.as_deref(),
            project_id.as_deref(),
            query.as_deref(),
            limit.unwrap_or(40),
        )
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn preview_land_worktree(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    target_branch: String,
) -> Result<LandingPreview, IpcError> {
    engine
        .preview_land_worktree(&thread_id, &target_branch)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn landing_file_patch(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    base_ref: String,
    head_ref: String,
    path: String,
    old_path: Option<String>,
) -> Result<String, IpcError> {
    engine
        .landing_file_patch(&thread_id, &base_ref, &head_ref, &path, old_path.as_deref())
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn land_worktree(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    request: LandingRequest,
) -> Result<LandWorktreeResult, IpcError> {
    engine
        .land_worktree(&thread_id, &request)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn list_project_branches(
    engine: State<'_, Arc<OllieEngine>>,
    project_id: String,
) -> Result<ollie_workspace::GitBranchesInfo, IpcError> {
    engine
        .list_project_branches(&project_id)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn push_project_branch(
    engine: State<'_, Arc<OllieEngine>>,
    project_id: String,
    branch: String,
    remote: Option<String>,
) -> Result<ollie_workspace::GitPushResult, IpcError> {
    engine
        .push_project_branch(&project_id, &branch, remote.as_deref())
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn create_pull_request(
    engine: State<'_, Arc<OllieEngine>>,
    project_id: String,
    head_branch: String,
    base_branch: String,
    title: String,
    body: String,
) -> Result<ollie_workspace::PullRequestResult, IpcError> {
    engine
        .create_pull_request(&project_id, &head_branch, &base_branch, &title, &body)
        .await
        .map_err(err_to_ipc)
}
