//! Read-only workbench browser. The webview supplies identifiers and relative
//! names only. Resolve the binding again for each request, including refreshes.
use crate::engine::OllieEngine;
use ollie_workspace::files::{list, preview, Listing, Preview};
use std::{path::PathBuf, sync::Arc};
use tauri::{State, WebviewWindow};

async fn checkout(
    window: &WebviewWindow,
    engine: &OllieEngine,
    thread_id: Option<&str>,
    project_id: &str,
) -> Result<PathBuf, String> {
    if window.label() != "main" {
        return Err("Files are only available in the main window".into());
    }
    engine
        .workbench_root(thread_id, Some(project_id))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn list_workbench_files(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: Option<String>,
    project_id: String,
    path: String,
    query: Option<String>,
) -> Result<Listing, String> {
    let _lease = super::WORKBENCH_LIFECYCLE.read().await;
    let root = checkout(&window, &engine, thread_id.as_deref(), &project_id).await?;
    tokio::task::spawn_blocking(move || list(&root, &path, query.as_deref().unwrap_or("")))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn read_workbench_file(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: Option<String>,
    project_id: String,
    path: String,
) -> Result<Preview, String> {
    let _lease = super::WORKBENCH_LIFECYCLE.read().await;
    let root = checkout(&window, &engine, thread_id.as_deref(), &project_id).await?;
    tokio::task::spawn_blocking(move || preview(&root, &path))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}
