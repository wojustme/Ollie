//! Thread, turn, attachment staging, and full-text search IPC commands.

use crate::commands::err_to_string;
use crate::engine::OllieEngine;
use ollie_core::{
    AttachmentRef, CreateThreadInput, SearchHit, SendMessageInput, ThreadRecord, TurnRecord,
    UpdateThreadInput,
};
use std::sync::Arc;
use tauri::State;

#[tauri::command]
pub fn create_thread(
    engine: State<'_, Arc<OllieEngine>>,
    input: CreateThreadInput,
) -> Result<ThreadRecord, String> {
    engine.create_thread(input).map_err(err_to_string)
}

#[tauri::command]
pub fn update_thread(
    engine: State<'_, Arc<OllieEngine>>,
    input: UpdateThreadInput,
) -> Result<ThreadRecord, String> {
    engine.update_thread(input).map_err(err_to_string)
}

#[tauri::command]
pub async fn delete_thread(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
) -> Result<(), String> {
    engine.delete_thread(&thread_id).await.map_err(err_to_string)
}

#[tauri::command]
pub fn fork_thread(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    through_seq: Option<i64>,
) -> Result<ThreadRecord, String> {
    engine
        .fork_thread(&thread_id, through_seq)
        .map_err(err_to_string)
}

#[tauri::command]
pub fn list_turns(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
) -> Result<Vec<TurnRecord>, String> {
    engine.list_turns(&thread_id).map_err(err_to_string)
}

#[tauri::command]
pub async fn send_message(
    engine: State<'_, Arc<OllieEngine>>,
    input: SendMessageInput,
) -> Result<TurnRecord, String> {
    engine.inner().send_message(input).await.map_err(err_to_string)
}

#[tauri::command]
pub fn steer_turn(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    note: String,
) -> Result<(), String> {
    engine.steer_turn(&thread_id, note).map_err(err_to_string)
}

#[tauri::command]
pub fn cancel_turn(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
) -> Result<(), String> {
    engine.cancel_turn(&thread_id).map_err(err_to_string)
}

#[tauri::command]
pub fn stage_attachment(
    engine: State<'_, Arc<OllieEngine>>,
    source_path: String,
) -> Result<AttachmentRef, String> {
    engine.stage_attachment(&source_path).map_err(err_to_string)
}

#[tauri::command]
pub fn search_threads(
    engine: State<'_, Arc<OllieEngine>>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<SearchHit>, String> {
    engine.search_threads(&query, limit).map_err(err_to_string)
}
