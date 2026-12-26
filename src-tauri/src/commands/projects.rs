//! Project lifecycle IPC commands.

use crate::commands::err_to_string;
use crate::engine::OllieEngine;
use ollie_core::{
    CreateProjectInput, ProjectRecord, SshBinding, SshProbe, SshTarget, UpdateProjectInput,
};
use ollie_engine::RemoteDirectories;
use std::sync::Arc;
use tauri::State;

#[tauri::command]
pub async fn create_project(
    engine: State<'_, Arc<OllieEngine>>,
    input: CreateProjectInput,
) -> Result<ProjectRecord, String> {
    engine.create_project(input).await.map_err(err_to_string)
}

#[tauri::command]
pub fn update_project(
    engine: State<'_, Arc<OllieEngine>>,
    input: UpdateProjectInput,
) -> Result<ProjectRecord, String> {
    engine.update_project(input).map_err(err_to_string)
}

#[tauri::command]
pub async fn delete_project(
    engine: State<'_, Arc<OllieEngine>>,
    project_id: String,
) -> Result<(), String> {
    engine
        .delete_project(&project_id)
        .await
        .map_err(err_to_string)
}

#[tauri::command]
pub async fn list_ssh_hosts(engine: State<'_, Arc<OllieEngine>>) -> Result<Vec<String>, String> {
    engine.list_ssh_hosts().await.map_err(err_to_string)
}

#[tauri::command]
pub async fn connect_ssh(
    engine: State<'_, Arc<OllieEngine>>,
    target: SshTarget,
    fingerprint: Option<String>,
    install: Option<bool>,
    expected_identity: Option<String>,
) -> Result<SshProbe, String> {
    engine
        .connect_ssh(
            target,
            fingerprint.as_deref(),
            install.unwrap_or(false),
            expected_identity.as_deref(),
        )
        .await
        .map_err(err_to_string)
}

#[tauri::command]
pub async fn list_remote_dirs(
    engine: State<'_, Arc<OllieEngine>>,
    ssh: SshBinding,
    path: String,
) -> Result<RemoteDirectories, String> {
    engine
        .list_remote_dirs(&ssh, path)
        .await
        .map_err(err_to_string)
}

#[tauri::command]
pub fn ssh_status(engine: State<'_, Arc<OllieEngine>>, ssh: SshBinding) -> bool {
    engine.ssh_status(&ssh)
}

#[tauri::command]
pub fn disconnect_ssh(engine: State<'_, Arc<OllieEngine>>, ssh: SshBinding) -> Result<(), String> {
    engine.disconnect_ssh(&ssh).map_err(err_to_string)
}
