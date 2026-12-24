//! Project lifecycle IPC commands.

use crate::commands::err_to_string;
use crate::engine::OllieEngine;
use ollie_core::{CreateProjectInput, ProjectRecord, UpdateProjectInput};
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
