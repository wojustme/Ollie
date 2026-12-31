//! Project lifecycle IPC commands.

use ollie_core::IpcError;
use crate::commands::err_to_ipc;
use crate::engine::OllieEngine;
use ollie_core::{
    CreateProjectInput, ProjectRecord, SshBinding, SshProbe, SshTarget, UpdateProjectInput,
};
use ollie_engine::{DeletionEntry, RemoteDirectories};
use std::sync::Arc;
use tauri::State;

#[tauri::command]
pub async fn create_project(
    engine: State<'_, Arc<OllieEngine>>,
    input: CreateProjectInput,
) -> Result<ProjectRecord, IpcError> {
    engine.create_project(input).await.map_err(err_to_ipc)
}

#[tauri::command]
pub fn update_project(
    engine: State<'_, Arc<OllieEngine>>,
    input: UpdateProjectInput,
) -> Result<ProjectRecord, IpcError> {
    engine.update_project(input).map_err(err_to_ipc)
}

#[tauri::command]
pub async fn preview_deletion(
    engine: State<'_, Arc<OllieEngine>>,
    project_id: Option<String>,
    thread_id: Option<String>,
) -> Result<Vec<DeletionEntry>, IpcError> {
    engine
        .preview_deletion(project_id.as_deref(), thread_id.as_deref())
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn delete_project(
    terminal: State<'_, super::terminal::TerminalState>,
    tasks: State<'_, super::tasks::TaskRunner>,
    engine: State<'_, Arc<OllieEngine>>,
    project_id: String,
    keep_workspaces: bool,
    expected_thread_ids: Vec<String>,
) -> Result<(), IpcError> {
    let _guard = super::WORKBENCH_LIFECYCLE.write().await;
    super::ensure_workbench_idle(&terminal, &tasks, Some(&project_id), None)?;
    engine
        .delete_project_checked(&project_id, keep_workspaces, Some(&expected_thread_ids))
        .await
        .map_err(err_to_ipc)?;
    terminal.forget_scope(Some(&project_id), None);
    tasks.forget_scope(Some(&project_id), None);
    Ok(())
}

#[tauri::command]
pub async fn list_ssh_hosts(engine: State<'_, Arc<OllieEngine>>) -> Result<Vec<String>, IpcError> {
    engine.list_ssh_hosts().await.map_err(err_to_ipc)
}

#[tauri::command]
pub async fn connect_ssh(
    engine: State<'_, Arc<OllieEngine>>,
    target: SshTarget,
    fingerprint: Option<String>,
    install: Option<bool>,
    expected_identity: Option<String>,
) -> Result<SshProbe, IpcError> {
    engine
        .connect_ssh(
            target,
            fingerprint.as_deref(),
            install.unwrap_or(false),
            expected_identity.as_deref(),
        )
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn list_remote_dirs(
    engine: State<'_, Arc<OllieEngine>>,
    ssh: SshBinding,
    path: String,
) -> Result<RemoteDirectories, IpcError> {
    engine
        .list_remote_dirs(&ssh, path)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub fn ssh_status(engine: State<'_, Arc<OllieEngine>>, ssh: SshBinding) -> bool {
    engine.ssh_status(&ssh)
}

#[tauri::command]
pub fn ssh_agents(
    engine: State<'_, Arc<OllieEngine>>,
    ssh: SshBinding,
) -> Vec<ollie_core::AgentDoctorItem> {
    engine.ssh_agents(&ssh)
}

#[tauri::command]
pub fn disconnect_ssh(engine: State<'_, Arc<OllieEngine>>, ssh: SshBinding) -> Result<(), IpcError> {
    engine.disconnect_ssh(&ssh).map_err(err_to_ipc)
}
