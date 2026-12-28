//! Only main-window settings can change an HTTP destination or supply a key.
use crate::{commands::err_to_string, engine::OllieEngine};
use ollie_core::{ChatgptResult, LlmConfig, LlmModel, LlmProvider};
use std::sync::Arc;
use tauri::{State, WebviewWindow};

fn ensure_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Model configuration is only available in the main window.".into());
    }
    Ok(())
}

#[tauri::command]
pub fn get_llm_config(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<LlmConfig, String> {
    ensure_main(&window)?;
    engine.get_llm_config().map_err(err_to_string)
}

#[tauri::command]
pub async fn list_llm_models(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    provider: LlmProvider,
    api_key: Option<String>,
) -> Result<Vec<LlmModel>, String> {
    ensure_main(&window)?;
    engine
        .list_llm_models(provider, api_key)
        .await
        .map_err(err_to_string)
}

#[tauri::command]
pub async fn test_llm_connection(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    provider: LlmProvider,
    api_key: Option<String>,
    model_id: String,
) -> Result<String, String> {
    ensure_main(&window)?;
    engine
        .test_llm_connection(provider, api_key, model_id)
        .await
        .map_err(err_to_string)
}

#[tauri::command]
pub async fn save_llm_provider(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    provider: LlmProvider,
    api_key: Option<String>,
    ticket: Option<String>,
) -> Result<LlmConfig, String> {
    ensure_main(&window)?;
    engine
        .save_llm_provider(provider, api_key, ticket)
        .await
        .map_err(err_to_string)
}

#[tauri::command]
pub async fn disconnect_llm_provider(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    provider_id: String,
) -> Result<LlmConfig, String> {
    ensure_main(&window)?;
    engine
        .remove_llm_connection(provider_id, false)
        .await
        .map_err(err_to_string)
}

#[tauri::command]
pub async fn delete_llm_provider(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    provider_id: String,
) -> Result<LlmConfig, String> {
    ensure_main(&window)?;
    engine
        .remove_llm_connection(provider_id, true)
        .await
        .map_err(err_to_string)
}

#[tauri::command]
pub async fn set_llm_defaults(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    primary: String,
    reasoning_effort: Option<String>,
) -> Result<LlmConfig, String> {
    ensure_main(&window)?;
    engine
        .set_llm_defaults(primary, reasoning_effort)
        .await
        .map_err(err_to_string)
}

#[tauri::command]
pub async fn chatgpt_sign_in(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    account_id: Option<String>,
) -> Result<ChatgptResult, String> {
    ensure_main(&window)?;
    engine
        .chatgpt_sign_in(account_id)
        .await
        .map_err(err_to_string)
}

#[tauri::command]
pub async fn chatgpt_select(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    account_id: String,
) -> Result<ChatgptResult, String> {
    ensure_main(&window)?;
    engine
        .chatgpt_select(account_id)
        .await
        .map_err(err_to_string)
}

#[tauri::command]
pub async fn chatgpt_sign_out(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    account_id: String,
) -> Result<ChatgptResult, String> {
    ensure_main(&window)?;
    engine
        .chatgpt_sign_out(account_id)
        .await
        .map_err(err_to_string)
}

#[tauri::command]
pub async fn chatgpt_refresh_models(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<ChatgptResult, String> {
    ensure_main(&window)?;
    engine.chatgpt_refresh_models().await.map_err(err_to_string)
}

#[tauri::command]
pub fn chatgpt_cancel_sign_in(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<(), String> {
    ensure_main(&window)?;
    engine.chatgpt_cancel_sign_in();
    Ok(())
}

#[tauri::command]
pub async fn open_chatgpt_usage(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<(), String> {
    ensure_main(&window)?;
    engine.open_chatgpt_usage().map_err(err_to_string)
}
