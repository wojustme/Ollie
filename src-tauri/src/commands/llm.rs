//! Only main-window settings can change an HTTP destination or supply a key.
use ollie_core::IpcError;
use crate::{commands::err_to_ipc, engine::OllieEngine};
use ollie_core::{
    ChatgptResult, LlmConfig, LlmModel, LlmProvider, OllieContextItem, SearchProvider,
};
use std::sync::Arc;
use tauri::{State, WebviewWindow};

fn ensure_main(window: &WebviewWindow) -> Result<(), IpcError> {
    if window.label() != "main" {
        return Err(IpcError::permission_denied("Model configuration is only available in the main window."));
    }
    Ok(())
}

#[tauri::command]
pub fn list_ollie_context(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    project_id: Option<String>,
    with_content: bool,
) -> Result<Vec<OllieContextItem>, IpcError> {
    ensure_main(&window)?;
    engine
        .list_ollie_context(project_id.as_deref(), with_content)
        .map_err(err_to_ipc)
}

#[tauri::command]
pub fn save_ollie_context_item(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    id: Option<String>,
    project_id: Option<String>,
    skill_name: Option<String>,
    content: String,
) -> Result<(), IpcError> {
    ensure_main(&window)?;
    engine
        .save_ollie_context_item(
            id.as_deref(),
            project_id.as_deref(),
            skill_name.as_deref(),
            &content,
        )
        .map_err(err_to_ipc)
}

#[tauri::command]
pub fn delete_ollie_context_item(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    id: String,
) -> Result<(), IpcError> {
    ensure_main(&window)?;
    engine.delete_ollie_context_item(&id).map_err(err_to_ipc)
}

#[tauri::command]
pub async fn builtin_usage(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    days: u32,
) -> Result<ollie_core::BuiltinUsage, IpcError> {
    ensure_main(&window)?;
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.builtin_usage(days))
        .await
        .map_err(IpcError::internal)?
        .map_err(err_to_ipc)
}

#[tauri::command]
pub fn get_llm_config(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<LlmConfig, IpcError> {
    ensure_main(&window)?;
    engine.get_llm_config().map_err(err_to_ipc)
}

#[tauri::command]
pub async fn set_search_fallback(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    provider: Option<SearchProvider>,
    api_key: Option<String>,
) -> Result<LlmConfig, IpcError> {
    ensure_main(&window)?;
    engine
        .set_search_fallback(provider, api_key)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn list_llm_models(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    provider: LlmProvider,
    api_key: Option<String>,
) -> Result<Vec<LlmModel>, IpcError> {
    ensure_main(&window)?;
    engine
        .list_llm_models(provider, api_key)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn test_llm_connection(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    provider: LlmProvider,
    api_key: Option<String>,
    model_id: String,
) -> Result<String, IpcError> {
    ensure_main(&window)?;
    engine
        .test_llm_connection(provider, api_key, model_id)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn save_llm_provider(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    provider: LlmProvider,
    api_key: Option<String>,
    ticket: Option<String>,
) -> Result<LlmConfig, IpcError> {
    ensure_main(&window)?;
    engine
        .save_llm_provider(provider, api_key, ticket)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn disconnect_llm_provider(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    provider_id: String,
) -> Result<LlmConfig, IpcError> {
    ensure_main(&window)?;
    engine
        .disconnect_llm_provider(provider_id)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn set_llm_defaults(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    primary: String,
    reasoning_effort: Option<String>,
) -> Result<LlmConfig, IpcError> {
    ensure_main(&window)?;
    engine
        .set_llm_defaults(primary, reasoning_effort)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn chatgpt_sign_in(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    account_id: Option<String>,
) -> Result<ChatgptResult, IpcError> {
    ensure_main(&window)?;
    engine
        .chatgpt_sign_in(account_id)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn chatgpt_select(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    account_id: String,
) -> Result<ChatgptResult, IpcError> {
    ensure_main(&window)?;
    engine
        .chatgpt_select(account_id)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn chatgpt_sign_out(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    account_id: String,
) -> Result<ChatgptResult, IpcError> {
    ensure_main(&window)?;
    engine
        .chatgpt_sign_out(account_id)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn chatgpt_refresh_models(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<ChatgptResult, IpcError> {
    ensure_main(&window)?;
    engine.chatgpt_refresh_models().await.map_err(err_to_ipc)
}

#[tauri::command]
pub fn chatgpt_cancel_sign_in(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<(), IpcError> {
    ensure_main(&window)?;
    engine.chatgpt_cancel_sign_in();
    Ok(())
}

#[tauri::command]
pub async fn open_chatgpt_usage(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<(), IpcError> {
    ensure_main(&window)?;
    engine.open_chatgpt_usage().map_err(err_to_ipc)
}
