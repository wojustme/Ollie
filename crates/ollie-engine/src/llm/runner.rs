//! Local, stateless model runner. The engine owns persistence,
//! scheduling and the final turn event, including on interruption.
mod context;
mod control;
pub(crate) use context::{prepare, Prepared};
use context::{Conversation, Frame};
pub(crate) use control::Control;
mod payload;
#[cfg(test)]
pub(in crate::llm) mod tests;
mod tools;
pub(crate) use tools::External;
pub(in crate::llm) mod wire;

use super::Target;
use ollie_agents::protocol::PermissionGate;
use ollie_agents::{
    AgentEventCallback, AgentTurnOutcome, AgentTurnRequest, CancellationToken, TurnOutcomeStatus,
};
use ollie_core::{now_rfc3339, ToolCallStatus, WriterContextUsage};
use serde_json::json;
#[cfg(test)]
use serde_json::Value;
use std::time::Duration;

// Reserve the final model request for a tool-free progress report.
const MAX_STEPS: usize = 24;
const TURN_TOOL_BUDGET: usize = 48;
// Independent wire bound for a single batch, before any of it runs.
const MAX_TOOLS: usize = 8;
const TOOL_LIMIT: &str = "Ollie accepts up to 8 tool calls in one model response.";
const STEP_LIMIT: &str = "The model requested more tools during the final summary.";
const NO_TOOLS: &str = "此消息未授权该工具。 / This tool is not authorized for this message.";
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
    session: &tools::Session<'_>,
    conversation: &mut Conversation,
    mut first: Option<Frame>,
    outcome: &mut AgentTurnOutcome,
) -> Result<(), wire::Failure> {
    let client = wire::client()?;
    let mut allow_tools = target.has_tools();
    let mut closing = None;
    for step in 1..=MAX_STEPS {
        if step == MAX_STEPS || outcome.tool_calls.len() >= TURN_TOOL_BUDGET {
            closing.get_or_insert(context::Closing::Budget);
        }
        let notes = session
            .control
            .take_notes(session.cancel, closing.is_some())
            .await?;
        if !notes.is_empty() {
            if !allow_tools && target.can_plan() {
                conversation.enable_checklist();
                allow_tools = true;
            }
            conversation.steer(&notes);
            first = None;
        }
        let frame = if let Some(reason) = closing {
            conversation.close_frame(target, reason)?
        } else if let Some(prepared) = first.take() {
            prepared
        } else {
            conversation.frame(target, allow_tools)?
        };
        let previous = outcome.usage.clone().unwrap_or_default();
        let answer_start = outcome.answer_text.len();
        let wire::Reply { calls, replay } = tokio::select! {
            biased;
            _ = session.cancel.cancelled() => return Err("Cancelled".into()),
            result = wire::request(&client, target, &frame.body, outcome, Some(session)) => result?,
        };
        // The turn's usage is cumulative, but context occupancy belongs to
        // the final individual request, including only its own tool inputs.
        let total = outcome.usage.as_ref();
        let measured = total.map_or(0, |u| u.input_tokens.saturating_sub(previous.input_tokens));
        let mut stats = frame.usage;
        stats.estimated = measured == 0;
        outcome.footprint.builtin_context = Some(WriterContextUsage {
            model_id: session.request.model_id.clone(),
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
            if session.control.finish(session.cancel).await? {
                return Ok(());
            }
            // The previous request completed while the user was steering.
            // Carry forward only the visible answer, never private reasoning.
            conversation.interrupted_answer(&outcome.answer_text[answer_start..]);
            if outcome.answer_text.len() > answer_start {
                outcome.answer_text.push_str("\n\n");
            }
            continue;
        }
        if closing.is_some() {
            return Err(STEP_LIMIT.into());
        }
        if !allow_tools || calls.iter().any(|call| !session.permits(&call.name)) {
            return Err(NO_TOOLS.into());
        }
        if calls.len() + outcome.tool_calls.len() > TURN_TOOL_BUDGET {
            closing = Some(context::Closing::Budget);
            continue;
        }
        if calls.iter().any(|call| {
            outcome
                .tool_calls
                .iter()
                .any(|done| done.call_id == call.id)
        }) {
            return Err("Repeated tool call ID.".into());
        }
        let start = outcome.tool_calls.len();
        let mut results = Vec::with_capacity(calls.len());
        for call in calls {
            if session.cancel.is_cancelled() {
                return Err("Cancelled".into());
            }
            // Complete the protocol batch with explicit skipped results. A
            // superseded tool call cannot run after a change of direction.
            if !session.control.current(session.cancel).await? {
                results.push(json!({"role":"tool","tool_call_id":call.id,"content":"Skipped. The user changed the task; follow the updated instruction."}));
                continue;
            }
            results.push(session.execute(&call, outcome).await);
            // A child can receive a service-wide rate limit. Do not make a
            // synthesis request or start more actions during that backoff.
            if let Some(meter) = &outcome.footprint.builtin_meter {
                if meter.rate_limited || meter.retry_after.is_some() {
                    return Err(wire::Failure {
                        rate_limited: meter.rate_limited,
                        message: if meter.rate_limited {
                            wire::RATE_LIMIT.into()
                        } else {
                            "The model service requested a delay. Try again later.".into()
                        },
                    });
                }
            }
            if outcome.tool_calls.last().is_some_and(tools::was_declined) {
                // Do not execute sibling calls or give the model another route
                // to perform an action after the user has declined it.
                closing = Some(context::Closing::Declined);
                break;
            }
        }
        conversation.record(
            target,
            replay,
            results,
            &outcome.tool_calls[start..],
            &outcome.plan_items,
        );
    }
    Err(STEP_LIMIT.into())
}

pub(crate) async fn run_prepared(
    prepared: Prepared,
    request: &AgentTurnRequest,
    gate: &dyn PermissionGate,
    events: AgentEventCallback,
    cancel: CancellationToken,
) -> AgentTurnOutcome {
    run_inner(
        &prepared.target,
        request,
        prepared.conversation,
        Some(prepared.first),
        gate,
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
    let conversation = Conversation::new(request, target.has_tools());
    run_inner(
        target,
        request,
        conversation,
        None,
        &ollie_agents::protocol::FailClosedPermissionGate,
        events,
        cancel,
    )
    .await
}

async fn run_inner(
    target: &Target,
    request: &AgentTurnRequest,
    mut conversation: Conversation,
    first: Option<Frame>,
    gate: &dyn PermissionGate,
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
    // Notify the active tool before returning. This also drains pending file
    // commits and process cleanup before the engine records its Git snapshot.
    let stop = CancellationToken::new();
    let result = {
        let session = tools::Session {
            target,
            request,
            gate,
            control: conversation.control.clone(),
            events: &events,
            cancel: &stop,
            actions: target.allow_actions
                && request.execution_mode != ollie_core::AgentExecutionMode::Plan,
        };
        let work = drive(target, &session, &mut conversation, first, &mut outcome);
        tokio::pin!(work);
        tokio::select! {
            biased;
            _ = cancel.cancelled() => { stop.cancel(); let _ = work.await; None },
            _ = signed_out => { stop.cancel(); let _ = work.await; None },
            result = &mut work =>
                (!cancel.is_cancelled() && !target.chatgpt_session.as_ref().is_some_and(CancellationToken::is_cancelled)).then_some(result),
        }
    };
    conversation.control.close();
    if let Some(external) = &target.external {
        external.release().await;
    }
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
