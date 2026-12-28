//! Local, stateless model runner. The engine owns persistence,
//! scheduling and the final turn event, including on interruption.
mod context;
pub(crate) use context::{prepare, Prepared};
use context::{Conversation, Frame};
mod payload;
#[cfg(test)]
pub(in crate::llm) mod tests;
mod tools;
pub(in crate::llm) mod wire;

use super::Target;
use ollie_agents::{
    AgentEventCallback, AgentTurnOutcome, AgentTurnRequest, CancellationToken, TurnOutcomeStatus,
};
use ollie_core::{now_rfc3339, ToolCallStatus, WriterContextUsage};
use serde_json::json;
#[cfg(test)]
use serde_json::Value;
use std::time::Duration;

const MAX_STEPS: usize = 6;
const MAX_TOOLS: usize = 8;
const TOOL_LIMIT: &str = "Ollie reached the limit of 8 tool calls for this turn.";
const STEP_LIMIT: &str = "Ollie reached the limit of 6 model requests for this turn.";
const NO_TOOLS: &str = "Project file access is not available for this turn.";
const CONTEXT_FULL: &str =
    "[ollie_context_full] 当前消息超出模型上下文，请缩短内容或选择更大窗口的模型。 / The current request exceeds the model context. Shorten it or select a larger model.";

fn empty_outcome() -> AgentTurnOutcome {
    AgentTurnOutcome {
        status: TurnOutcomeStatus::Completed,
        answer_text: String::new(),
        reasoning_text: String::new(),
        native_session_id: None,
        resolved_model_id: None,
        resolved_reasoning_effort: None,
        resolved_inference_speed: None,
        tool_calls: vec![],
        plan_items: vec![],
        usage: None,
        footprint: Default::default(),
        error_message: None,
        rate_limit_reset_at: None,
    }
}

/// Fixed, short and deliberately independent of any thread, workspace or local instructions.
pub(super) async fn probe(target: &Target) -> Result<(), String> {
    let mut body = payload::Prompt {
        messages: vec![json!({"role":"user","content":"Reply only with OK."})],
        followup: &[],
        tools: false,
        images: &[],
        limit: if target.deepseek { 16 } else { 512 },
        effort: None,
    }
    .body(target)?;
    if target.deepseek {
        // The service enables thinking by default. The fixed connectivity
        // check needs only a short visible answer, even on a high-effort model.
        body["thinking"] = json!({"type":"disabled"});
    }
    let mut outcome = empty_outcome();
    let client = wire::client()?;
    let result = tokio::time::timeout(
        Duration::from_secs(20),
        wire::request(&client, target, &body, &mut outcome, None),
    )
    .await
    .map_err(|_| "The connection test timed out.")?
    .map_err(|err| err.message)?;
    if result.calls.is_empty() && !outcome.answer_text.trim().is_empty() {
        Ok(())
    } else {
        Err("Connection test did not return text.".into())
    }
}

fn legacy_tool(name: &str) -> bool {
    matches!(name, "list_files" | "read_file")
}

async fn drive(
    target: &Target,
    request: &AgentTurnRequest,
    conversation: &mut Conversation,
    mut first: Option<Frame>,
    events: &AgentEventCallback,
    outcome: &mut AgentTurnOutcome,
    cancel: &CancellationToken,
) -> Result<(), wire::Failure> {
    let client = wire::client()?;
    let allow_tools = target.allow_read && target.model.tools;
    for step in 1..=MAX_STEPS {
        let frame = match first.take() {
            Some(prepared) => prepared,
            None => conversation.frame(target, allow_tools)?,
        };
        if cancel.is_cancelled() {
            return Err("Cancelled".into());
        }
        let previous = outcome.usage.clone().unwrap_or_default();
        let wire::Reply { calls, replay } =
            wire::request(&client, target, &frame.body, outcome, Some(events)).await?;
        // The turn's usage is cumulative, but context occupancy belongs to
        // the final individual request, including only its own tool inputs.
        let total = outcome.usage.as_ref();
        let measured = total.map_or(0, |u| u.input_tokens.saturating_sub(previous.input_tokens));
        let mut stats = frame.usage;
        stats.estimated = measured == 0;
        outcome.footprint.builtin_context = Some(WriterContextUsage {
            model_id: request.model_id.clone(),
            input_tokens: if measured == 0 {
                frame.input_tokens
            } else {
                measured
            },
            cache_read_tokens: total.map_or(0, |u| {
                u.cache_read_tokens
                    .saturating_sub(previous.cache_read_tokens)
            }),
            builtin: Some(stats),
        });
        if calls.is_empty() {
            return Ok(());
        }
        if !allow_tools
            || (!target.extended_read && calls.iter().any(|call| !legacy_tool(&call.name)))
        {
            return Err(NO_TOOLS.into());
        }
        if step == MAX_STEPS {
            return Err(STEP_LIMIT.into());
        }
        if calls.len() + outcome.tool_calls.len() > MAX_TOOLS {
            return Err(TOOL_LIMIT.into());
        }
        if calls.iter().any(|call| {
            outcome
                .tool_calls
                .iter()
                .any(|done| done.call_id == call.id)
        }) {
            return Err("Repeated tool call ID.".into());
        }
        conversation.followup.extend(replay);
        let mut results = Vec::with_capacity(calls.len());
        for call in calls {
            if cancel.is_cancelled() {
                return Err("Cancelled".into());
            }
            results.push(
                tools::execute(&request.workspace_root, &call, events, outcome, cancel).await,
            );
        }
        payload::append_results(target, &mut conversation.followup, results);
    }
    Err(STEP_LIMIT.into())
}

pub(crate) async fn run_prepared(
    prepared: Prepared,
    request: &AgentTurnRequest,
    events: AgentEventCallback,
    cancel: CancellationToken,
) -> AgentTurnOutcome {
    run_inner(
        &prepared.target,
        request,
        prepared.conversation,
        Some(prepared.first),
        events,
        cancel,
    )
    .await
}

#[cfg(test)]
async fn run(
    target: &Target,
    request: &AgentTurnRequest,
    events: AgentEventCallback,
    cancel: CancellationToken,
) -> AgentTurnOutcome {
    let conversation = Conversation::new(request, target.allow_read && target.model.tools);
    run_inner(target, request, conversation, None, events, cancel).await
}

async fn run_inner(
    target: &Target,
    request: &AgentTurnRequest,
    mut conversation: Conversation,
    first: Option<Frame>,
    events: AgentEventCallback,
    cancel: CancellationToken,
) -> AgentTurnOutcome {
    let mut outcome = empty_outcome();
    let signed_out = async {
        match &target.chatgpt_session {
            Some(session) => session.cancelled().await,
            None => std::future::pending().await,
        }
    };
    // Either stop signal must also reach a blocking file reader without
    // cancelling the caller's lease or other turns in the same session.
    let stop = CancellationToken::new();
    // Dropping the drive future aborts a blocked connect, response read or
    // channel send. Keep the accumulated text even when the stream is cut.
    let result = tokio::select! {
        biased;
        _ = cancel.cancelled() => None,
        _ = signed_out => None,
        result = drive(target, request, &mut conversation, first, &events, &mut outcome, &stop) =>
            (!cancel.is_cancelled() && !target.chatgpt_session.as_ref().is_some_and(CancellationToken::is_cancelled)).then_some(result),
    };
    match result {
        Some(Ok(())) => {}
        Some(Err(failure)) => {
            outcome.status = if failure.rate_limited {
                TurnOutcomeStatus::RateLimited
            } else {
                TurnOutcomeStatus::Failed
            };
            outcome.error_message = Some(failure.message);
        }
        None => {
            stop.cancel();
            outcome.status = TurnOutcomeStatus::Cancelled;
            if let Some(tool) = outcome
                .tool_calls
                .last_mut()
                .filter(|t| t.status == ToolCallStatus::Running)
            {
                tool.status = ToolCallStatus::Failed;
                tool.completed_at = Some(now_rfc3339());
                tool.output_preview = "Cancelled".into();
            }
        }
    }
    outcome
}
