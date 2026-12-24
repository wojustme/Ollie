//! Fail-Closed Approval & interactive QuestionGate IPC commands.

use crate::commands::err_to_string;
use crate::engine::OllieEngine;
use ollie_core::{ApprovalDecision, ApprovalRequest, QuestionRequest};
use std::sync::Arc;
use tauri::State;

#[tauri::command]
pub fn resolve_approval(
    engine: State<'_, Arc<OllieEngine>>,
    approval_id: String,
    decision: ApprovalDecision,
    reason: Option<String>,
) -> Result<ApprovalRequest, String> {
    engine
        .resolve_approval(&approval_id, decision, reason.as_deref())
        .map_err(err_to_string)
}

#[tauri::command]
pub fn answer_question(
    engine: State<'_, Arc<OllieEngine>>,
    question_id: String,
    answer: String,
) -> Result<QuestionRequest, String> {
    engine
        .answer_question(&question_id, answer)
        .map_err(err_to_string)
}
