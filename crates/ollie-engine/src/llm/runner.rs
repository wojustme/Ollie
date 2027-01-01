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
pub(crate) use tools::prototype::{
    IMPLEMENT_INSTRUCTIONS as PROTOTYPE_IMPLEMENT_INSTRUCTIONS,
    INSTRUCTIONS as PROTOTYPE_INSTRUCTIONS,
};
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

fn protocol_label(protocol: ollie_core::LlmProtocol) -> &'static str {
    match protocol {
        ollie_core::LlmProtocol::OpenaiCompletions => "openai-completions",
        ollie_core::LlmProtocol::OpenaiResponses => "openai-responses",
        ollie_core::LlmProtocol::AnthropicMessages => "anthropic-messages",
        ollie_core::LlmProtocol::GoogleGenerativeAi => "google-generative-ai",
    }
}

fn extract_tool_names(tools_val: Option<&serde_json::Value>) -> Vec<String> {
    let Some(arr) = tools_val.and_then(serde_json::Value::as_array) else {
        return Vec::new();
    };
    let mut names = Vec::new();
    for item in arr {
        if let Some(ns_tools) = item.get("tools").and_then(serde_json::Value::as_array) {
            for inner in ns_tools {
                if let Some(n) = inner.get("name").and_then(serde_json::Value::as_str) {
                    names.push(n.to_string());
                }
            }
        } else if let Some(decls) = item
            .get("functionDeclarations")
            .and_then(serde_json::Value::as_array)
        {
            for inner in decls {
                if let Some(n) = inner.get("name").and_then(serde_json::Value::as_str) {
                    names.push(n.to_string());
                }
            }
        } else if let Some(n) = item
            .get("function")
            .and_then(|f| f.get("name"))
            .and_then(serde_json::Value::as_str)
            .or_else(|| item.get("name").and_then(serde_json::Value::as_str))
        {
            names.push(n.to_string());
        }
    }
    names
}

fn sanitize_request_value(val: &serde_json::Value, has_image: &mut bool) -> serde_json::Value {
    match val {
        serde_json::Value::String(s) => {
            if let Some(rest) = s.strip_prefix("data:image/") {
                *has_image = true;
                let mime = rest.split(';').next().unwrap_or("image");
                let kb = (s.len() * 3 / 4).div_ceil(1024).max(1);
                return serde_json::Value::String(format!("[image/{mime} omitted · ~{kb} KiB]"));
            }
            if s.len() > 3072 {
                return serde_json::Value::String(ollie_core::bound_trajectory_text(s, 3072));
            }
            serde_json::Value::String(s.clone())
        }
        serde_json::Value::Array(arr) => serde_json::Value::Array(
            arr.iter()
                .map(|item| sanitize_request_value(item, has_image))
                .collect(),
        ),
        serde_json::Value::Object(map) => {
            if map.get("type").and_then(serde_json::Value::as_str) == Some("base64")
                && map.contains_key("data")
            {
                *has_image = true;
                let mime = map
                    .get("media_type")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("image");
                let len = map
                    .get("data")
                    .and_then(serde_json::Value::as_str)
                    .map_or(0, str::len);
                let kb = (len * 3 / 4).div_ceil(1024).max(1);
                return serde_json::json!(format!("[{mime} omitted · ~{kb} KiB]"));
            }
            if let Some(inline) = map.get("inlineData").and_then(serde_json::Value::as_object) {
                *has_image = true;
                let mime = inline
                    .get("mimeType")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("image");
                let len = inline
                    .get("data")
                    .and_then(serde_json::Value::as_str)
                    .map_or(0, str::len);
                let kb = (len * 3 / 4).div_ceil(1024).max(1);
                return serde_json::json!({"inlineData": format!("[{mime} omitted · ~{kb} KiB]")});
            }
            if matches!(
                map.get("type").and_then(serde_json::Value::as_str),
                Some("thinking" | "redacted_thinking" | "reasoning")
            ) {
                let kind = map
                    .get("type")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("reasoning");
                return serde_json::json!({"type": kind, "content": "[reasoning omitted]"});
            }
            if map.get("thought") == Some(&serde_json::Value::Bool(true)) {
                return serde_json::json!({"thought": true, "text": "[reasoning omitted]"});
            }
            let mut out = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                if k == "tools" {
                    let names = extract_tool_names(Some(v));
                    out.insert(k.clone(), serde_json::json!(names));
                } else if matches!(
                    k.as_str(),
                    "signature" | "encrypted_content" | "thoughtSignature"
                ) {
                    out.insert(k.clone(), serde_json::json!("[signature omitted]"));
                } else if matches!(k.as_str(), "reasoning_content" | "reasoning_details") {
                    out.insert(k.clone(), serde_json::json!("[reasoning omitted]"));
                } else {
                    out.insert(k.clone(), sanitize_request_value(v, has_image));
                }
            }
            serde_json::Value::Object(out)
        }
        other => other.clone(),
    }
}

struct ModelRequestMeta {
    step_id: String,
    step: u32,
    model: String,
    protocol: String,
    effort: Option<String>,
    tool_names: Vec<String>,
    has_image: bool,
    message_count: usize,
    request_preview: String,
    started_at: String,
}

fn capture_model_request(
    turn_id: &str,
    step: usize,
    target: &Target,
    body: &serde_json::Value,
    effort: Option<&str>,
) -> ModelRequestMeta {
    let tool_names = extract_tool_names(body.get("tools"));
    let mut has_image = false;
    let sanitized = sanitize_request_value(body, &mut has_image);
    let message_count = body
        .get("input")
        .or_else(|| body.get("messages"))
        .or_else(|| body.get("contents"))
        .and_then(serde_json::Value::as_array)
        .map_or(0, Vec::len);
    let raw_json = serde_json::to_string(&sanitized).unwrap_or_default();
    let request_preview = ollie_core::bound_trajectory_text(&raw_json, 24 * 1024);
    ModelRequestMeta {
        step_id: format!("{turn_id}:mdl:{step}"),
        step: step as u32,
        model: target.model.id.clone(),
        protocol: protocol_label(target.protocol).to_string(),
        effort: effort.map(str::to_string),
        tool_names,
        has_image,
        message_count,
        request_preview,
        started_at: now_rfc3339(),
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
    let mut last_compacted_steps = 0u32;
    let mut reported_history_compaction = false;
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
            for note in &notes {
                let _ = session
                    .events
                    .send(ollie_agents::AgentRuntimeEvent::TrajectoryStep {
                        step: ollie_core::TrajectoryStep::Context {
                            id: ollie_core::new_id("tstep"),
                            event: ollie_core::ContextStepKind::Steering,
                            summary: format!("[steering] {}", note.trim()),
                            detail: Some(ollie_core::bound_trajectory_text(
                                note,
                                ollie_core::MAX_TRAJECTORY_DETAIL_BYTES,
                            )),
                            timestamp: now_rfc3339(),
                        },
                    })
                    .await;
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
        if frame.usage.compacted_steps > last_compacted_steps
            || (!reported_history_compaction
                && (frame.usage.compacted_turns > 0 || frame.usage.omitted_turns > 0))
        {
            last_compacted_steps = frame.usage.compacted_steps;
            reported_history_compaction = true;
            let _ = session
                .events
                .send(ollie_agents::AgentRuntimeEvent::TrajectoryStep {
                    step: ollie_core::TrajectoryStep::Context {
                        id: ollie_core::new_id("tstep"),
                        event: ollie_core::ContextStepKind::Compaction,
                        summary: format!(
                            "Context budget adjusted: {} history turns ({} compacted, {} omitted, {} tool groups condensed).",
                            frame.usage.history_turns,
                            frame.usage.compacted_turns,
                            frame.usage.omitted_turns,
                            frame.usage.compacted_steps
                        ),
                        detail: None,
                        timestamp: now_rfc3339(),
                    },
                })
                .await;
        }
        let previous = outcome.usage.clone().unwrap_or_default();
        let answer_start = outcome.answer_text.len();
        let req_meta = capture_model_request(
            &session.request.turn_id,
            step,
            target,
            &frame.body,
            session.request.reasoning_effort.as_deref(),
        );
        let _ = session
            .events
            .try_send(ollie_agents::AgentRuntimeEvent::TrajectoryStep {
                step: ollie_core::TrajectoryStep::ModelCall(Box::new(ollie_core::ModelCallStep {
                    id: req_meta.step_id.clone(),
                    step: req_meta.step,
                    model: req_meta.model.clone(),
                    protocol: req_meta.protocol.clone(),
                    effort: req_meta.effort.clone(),
                    tool_names: req_meta.tool_names.clone(),
                    has_image: req_meta.has_image,
                    message_count: req_meta.message_count,
                    input_tokens: Some(frame.input_tokens),
                    cache_read_tokens: None,
                    output_tokens: None,
                    estimated_tokens: true,
                    response_summary: Some("waiting…".to_string()),
                    returned_tools: Vec::new(),
                    is_error: false,
                    request_preview: Some(req_meta.request_preview.clone()),
                    started_at: req_meta.started_at.clone(),
                    completed_at: None,
                })),
            });

        let req_result = tokio::select! {
            biased;
            _ = session.cancel.cancelled() => Err("Cancelled".into()),
            result = wire::request(&client, target, &frame.body, outcome, Some(session)) => result,
        };
        let completed_at = now_rfc3339();
        let total = outcome.usage.as_ref();
        let measured = total.map_or(0, |u| u.input_tokens.saturating_sub(previous.input_tokens));
        let cached_delta = total.map_or(0, |u| {
            u.cache_read_tokens
                .saturating_sub(previous.cache_read_tokens)
        });
        let output_delta = total.map_or(0, |u| u.output_tokens.saturating_sub(previous.output_tokens));
        let (
            wire::Reply {
                calls,
                replay,
                early_started,
            },
            resp_summary,
            returned_tools,
        ) = match req_result {
            Ok(reply) => {
                let returned_tools: Vec<String> =
                    reply.calls.iter().map(|c| c.name.clone()).collect();
                let resp_summary = if !returned_tools.is_empty() {
                    format!("tool_call: {}", returned_tools.join(", "))
                } else {
                    let snippet = outcome.answer_text[answer_start..].trim();
                    if snippet.is_empty() {
                        "completed".to_string()
                    } else {
                        ollie_core::bound_trajectory_text(snippet, 180)
                    }
                };
                (reply, resp_summary, returned_tools)
            }
            Err(err) => {
                let _ = session
                    .events
                    .try_send(ollie_agents::AgentRuntimeEvent::TrajectoryStep {
                        step: ollie_core::TrajectoryStep::ModelCall(Box::new(
                            ollie_core::ModelCallStep {
                                id: req_meta.step_id,
                                step: req_meta.step,
                                model: req_meta.model,
                                protocol: req_meta.protocol,
                                effort: req_meta.effort,
                                tool_names: req_meta.tool_names,
                                has_image: req_meta.has_image,
                                message_count: req_meta.message_count,
                                input_tokens: Some(if measured == 0 {
                                    frame.input_tokens
                                } else {
                                    measured
                                }),
                                cache_read_tokens: (cached_delta > 0).then_some(cached_delta),
                                output_tokens: (output_delta > 0).then_some(output_delta),
                                estimated_tokens: measured == 0,
                                response_summary: Some(format!("Error: {}", err.message)),
                                returned_tools: Vec::new(),
                                is_error: true,
                                request_preview: Some(req_meta.request_preview),
                                started_at: req_meta.started_at,
                                completed_at: Some(completed_at),
                            },
                        )),
                    });
                return Err(err);
            }
        };
        let _ = session
            .events
            .try_send(ollie_agents::AgentRuntimeEvent::TrajectoryStep {
                step: ollie_core::TrajectoryStep::ModelCall(Box::new(ollie_core::ModelCallStep {
                    id: req_meta.step_id,
                    step: req_meta.step,
                    model: req_meta.model,
                    protocol: req_meta.protocol,
                    effort: req_meta.effort,
                    tool_names: req_meta.tool_names,
                    has_image: req_meta.has_image,
                    message_count: req_meta.message_count,
                    input_tokens: Some(if measured == 0 {
                        frame.input_tokens
                    } else {
                        measured
                    }),
                    cache_read_tokens: (cached_delta > 0).then_some(cached_delta),
                    output_tokens: (output_delta > 0).then_some(output_delta),
                    estimated_tokens: measured == 0,
                    response_summary: Some(resp_summary),
                    returned_tools,
                    is_error: false,
                    request_preview: Some(req_meta.request_preview),
                    started_at: req_meta.started_at,
                    completed_at: Some(completed_at),
                })),
            });
        // The turn's usage is cumulative, but context occupancy belongs to
        // the final individual request, including only its own tool inputs.
        let mut stats = frame.usage;
        stats.estimated = measured == 0;
        outcome.footprint.builtin_context = Some(WriterContextUsage {
            model_id: session.request.model_id.clone(),
            input_tokens: if measured == 0 {
                frame.input_tokens
            } else {
                measured
            },
            cache_read_tokens: cached_delta,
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
            results.push(
                session
                    .execute(&call, outcome, early_started.contains(&call.id))
                    .await,
            );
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
