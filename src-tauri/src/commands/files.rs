//! Local workbench file browser, content search, and bounded text editor.
//! The webview supplies identifiers and relative names only. Resolve the binding again for each request.
use ollie_core::IpcError;
use crate::engine::OllieEngine;
use ollie_workspace::files::{
    list, preview, search_text_options, write_text_file, Listing, Preview, TextSearch,
};
use std::{path::PathBuf, sync::Arc};
use tauri::{State, WebviewWindow};

const IGNORED_SEARCH_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".turbo",
    ".cache",
    "__pycache__",
    ".venv",
    "venv",
];

fn allow_workbench_search_segment(name: &str) -> bool {
    !name.eq_ignore_ascii_case(".git")
        && !IGNORED_SEARCH_DIRS
            .iter()
            .any(|ignored| name.eq_ignore_ascii_case(ignored))
}

async fn checkout(
    window: &WebviewWindow,
    engine: &OllieEngine,
    thread_id: Option<&str>,
    project_id: &str,
) -> Result<PathBuf, IpcError> {
    if window.label() != "main" {
        return Err(IpcError::permission_denied("Files are only available in the main window"));
    }
    engine
        .workbench_root(thread_id, Some(project_id))
        .await
        .map_err(IpcError::internal)
}

#[tauri::command]
pub async fn list_workbench_files(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: Option<String>,
    project_id: String,
    path: String,
    query: Option<String>,
) -> Result<Listing, IpcError> {
    let _lease = super::WORKBENCH_LIFECYCLE.read().await;
    let root = checkout(&window, &engine, thread_id.as_deref(), &project_id).await?;
    tokio::task::spawn_blocking(move || list(&root, &path, query.as_deref().unwrap_or("")))
        .await
        .map_err(IpcError::internal)?
        .map_err(IpcError::internal)
}

#[tauri::command]
pub async fn read_workbench_file(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: Option<String>,
    project_id: String,
    path: String,
) -> Result<Preview, IpcError> {
    let _lease = super::WORKBENCH_LIFECYCLE.read().await;
    let root = checkout(&window, &engine, thread_id.as_deref(), &project_id).await?;
    tokio::task::spawn_blocking(move || preview(&root, &path))
        .await
        .map_err(IpcError::internal)?
        .map_err(IpcError::internal)
}

#[tauri::command]
pub async fn search_workbench_content(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: Option<String>,
    project_id: String,
    query: String,
    case_sensitive: Option<bool>,
) -> Result<TextSearch, IpcError> {
    let _lease = super::WORKBENCH_LIFECYCLE.read().await;
    let root = checkout(&window, &engine, thread_id.as_deref(), &project_id).await?;
    let case_sensitive = case_sensitive.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        search_text_options(
            &root,
            "",
            &query,
            case_sensitive,
            allow_workbench_search_segment,
            || false,
        )
    })
    .await
    .map_err(IpcError::internal)?
    .map_err(IpcError::internal)
}

#[tauri::command]
pub async fn write_workbench_file(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: Option<String>,
    project_id: String,
    path: String,
    content: String,
) -> Result<u64, IpcError> {
    let _lease = super::WORKBENCH_LIFECYCLE.read().await;
    let root = checkout(&window, &engine, thread_id.as_deref(), &project_id).await?;
    tokio::task::spawn_blocking(move || write_text_file(&root, &path, &content))
        .await
        .map_err(IpcError::internal)?
        .map_err(IpcError::internal)
}
