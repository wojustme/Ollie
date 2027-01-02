//! Generic line-delimited stdio and DeepSeek Harness (`dsh --profile headless --json`) runner
//! with flexible NDJSON and plain-text fallback parsing, Fail-Closed approvals, and watchdog.

use super::{transport, SteerRequest};
use ollie_core::{AgentExecutionMode, AgentProtocolKind, ApprovalDecision};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::io::BufReader;
use tokio::sync::mpsc;

use crate::manifest::{build_sanitized_env, current_host_env, AgentManifest};
use crate::process::{spawn_agent_process, terminate_child};
use crate::protocol::normalizer::{parse_protocol_line, ParsedProtocolEvent};
use crate::protocol::{
    build_prompt_with_context, classify_risk_level, collect_attachment_dirs, emit_event,
    evaluate_permission, evaluate_question, is_rate_limit_message, read_lossy_line_limited_inner,
    ActivityWatchdog, AgentError, AgentEventCallback, AgentRuntimeEvent, AgentTurnOutcome,
    AgentTurnRequest, ApprovalPrompt, CancellationToken, LossyLineReader, PermissionGate,
    QuestionGate, QuestionPrompt, TurnAccumulator, TurnOutcomeStatus, MAX_CLI_LINE_BYTES,
    MAX_CLI_STDERR_LINE_BYTES,
};

fn map_mode_to_dsh_headless(mode: AgentExecutionMode) -> Option<&'static str> {
    match mode {
        AgentExecutionMode::Plan => Some("read-only"),
        AgentExecutionMode::Supervised => None,
        AgentExecutionMode::AcceptEdits | AgentExecutionMode::Auto => Some("workspace-write"),
    }
}

/// Builds deterministic CLI args for `dsh --profile headless --json -`.
pub fn build_dsh_spawn_args(
    manifest_command: &[String],
    native_session_id: Option<&str>,
    request: &AgentTurnRequest,
) -> Vec<String> {
    let mut args: Vec<String> = if manifest_command.len() > 1 {
        manifest_command[1..].to_vec()
    } else {
        vec![
            "--profile".to_string(),
            "headless".to_string(),
            "--json".to_string(),
        ]
    };

    if let Some(sid) = native_session_id.filter(|s| !s.trim().is_empty()) {
        args.push("--session-id".to_string());
        args.push(sid.to_string());
    }

    if let Some(perm) = map_mode_to_dsh_headless(request.execution_mode) {
        args.push("--permission-mode".to_string());
        args.push(perm.to_string());
    }

    for dir in collect_attachment_dirs(&request.attachments) {
        args.push("--add-dir".to_string());
        args.push(dir);
    }

    args.push("-".to_string());
    args
}

/// Formats a Fail-Closed permission response for DSH headless / generic stdio protocols.
pub fn format_dsh_permission_response(
    request_id: &str,
    rpc_id: Option<&Value>,
    frame_type: &str,
    decision: ApprovalDecision,
    reason: Option<&str>,
) -> Value {
    let is_allow = matches!(
        decision,
        ApprovalDecision::Allow
            | ApprovalDecision::AllowTurn
            | ApprovalDecision::AllowSession
            | ApprovalDecision::AllowAlways
    );
    let decision_str = if is_allow { "allow" } else { "deny" };
    let msg = reason
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(if is_allow {
            "Allowed"
        } else {
            "Permission denied (fail-closed)"
        });

    if frame_type == "jsonrpc" {
        let id = rpc_id
            .cloned()
            .unwrap_or_else(|| Value::String(request_id.to_string()));
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "decision": decision_str,
                "approved": is_allow,
                "reason": msg,
            }
        })
    } else {
        json!({
            "type": "permission_response",
            "requestId": request_id,
            "request_id": request_id,
            "decision": decision_str,
            "approved": is_allow,
            "reason": msg,
        })
    }
}

fn trim_utf8_tail(buf: &mut String, max_bytes: usize) {
    if buf.len() <= max_bytes {
        return;
    }
    let mut split = buf.len() - max_bytes;
    while split < buf.len() && !buf.is_char_boundary(split) {
        split += 1;
    }
    buf.drain(..split);
}

/// Executes a single turn against a `dsh-headless` or `generic-stdio` CLI agent.
#[allow(clippy::too_many_arguments)]
pub async fn run_stdio_turn(
    manifest: &AgentManifest,
    request: &AgentTurnRequest,
    event_tx: &AgentEventCallback,
    permission_gate: Arc<dyn PermissionGate>,
    question_gate: Arc<dyn QuestionGate>,
    cancel_token: CancellationToken,
    mut steer_rx: mpsc::Receiver<SteerRequest>,
) -> Result<AgentTurnOutcome, AgentError> {
    let binary = manifest
        .binary()
        .ok_or_else(|| AgentError::Protocol("empty stdio command".to_string()))?;

    let is_dsh = manifest.protocol == AgentProtocolKind::DshHeadless;
    let args = if is_dsh {
        build_dsh_spawn_args(
            &manifest.command,
            request.native_session_id.as_deref(),
            request,
        )
    } else if manifest.command.len() > 1 {
        manifest.command[1..].to_vec()
    } else {
        Vec::new()
    };

    let base_env = current_host_env();
    let env = build_sanitized_env(
        manifest,
        &base_env,
        request.account.as_ref(),
        request.api_key_secret.as_deref(),
        if request.extra_env.is_empty() {
            None
        } else {
            Some(&request.extra_env)
        },
    );

    let mut child = spawn_agent_process(binary, &args, &request.workspace_root, &env)?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| AgentError::Protocol("missing stdio child stdin".to_string()))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| AgentError::Protocol("missing stdio child stdout".to_string()))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| AgentError::Protocol("missing stdio child stderr".to_string()))?;

    let compiled_prompt = build_prompt_with_context(
        &request.prompt,
        &request.attachments,
        &request.context_blocks,
    );
    let compiled_prompt_len = compiled_prompt.len();

    // Start draining stdout immediately. Generic CLIs need EOF after the first
    // line; only DSH keeps the pipe open for interactive commands.
    let (stdin_tx, writer_handle) = transport::spawn_writer(stdin, is_dsh);
    transport::enqueue(&stdin_tx, compiled_prompt).map_err(AgentError::Protocol)?;

    let stderr_buf = Arc::new(Mutex::new(String::new()));
    let stderr_clone = stderr_buf.clone();
    let stderr_handle = tokio::spawn(async move {
        let mut reader = BufReader::new(stderr);
        let mut line_buf = Vec::new();
        while let Ok(Some(line)) = read_lossy_line_limited_inner(
            &mut reader,
            &mut line_buf,
            MAX_CLI_STDERR_LINE_BYTES,
            true,
        )
        .await
        {
            let mut buf = stderr_clone.lock();
            if !buf.is_empty() {
                buf.push('\n');
            }
            buf.push_str(&line);
            trim_utf8_tail(&mut buf, 8192);
        }
    });

    let watchdog = ActivityWatchdog::new(request.idle_timeout);
    let mut stdout_lines = LossyLineReader::new(BufReader::new(stdout), MAX_CLI_LINE_BYTES, false);
    let mut acc = TurnAccumulator::default();
    let mut cancelled = false;
    let mut timed_out = false;

    'turn: loop {
        tokio::select! {
            biased;

            _ = cancel_token.cancelled(), if !cancelled => {
                cancelled = true;
                break;
            }

            _ = stdin_tx.closed(), if is_dsh => {
                acc.error_message = Some("DSH stdin closed unexpectedly".into());
                break;
            }

            Some(control) = steer_rx.recv() => {
                if control.expired() { continue; }
                let result = if is_dsh {
                    watchdog.touch();
                    transport::enqueue(&stdin_tx, control.note)
                } else {
                    Err("One-shot stdio does not support steering".into())
                };
                let _ = control.ack.send(result);
            }

            line_res = stdout_lines.next_line() => {
                match line_res {
                    Ok(Some(line)) => {
                        watchdog.touch();
                        let mut saw_final = false;
                        for ev in parse_protocol_line(&line) {
                            match ev {
                                ParsedProtocolEvent::SessionReady { session_ref } => {
                                    acc.native_session_id = Some(session_ref.clone());
                                    emit_event(
                                        event_tx,
                                        AgentRuntimeEvent::SessionReady {
                                            native_session_id: session_ref,
                                        },
                                    ).await;
                                }
                                ParsedProtocolEvent::TextDelta { text, .. } => {
                                    acc.answer_text.push_str(&text);
                                    emit_event(event_tx, AgentRuntimeEvent::TextDelta { delta: text }).await;
                                }
                                ParsedProtocolEvent::ReasoningDelta { text, .. } => {
                                    acc.reasoning_text.push_str(&text);
                                    emit_event(
                                        event_tx,
                                        AgentRuntimeEvent::ReasoningDelta { delta: text },
                                    ).await;
                                }
                                ParsedProtocolEvent::ToolStarted {
                                    call_id,
                                    parent_call_id,
                                    tool_name,
                                    summary,
                                } => {
                                    let rec = acc.record_tool_started_with_parent(
                                        call_id,
                                        parent_call_id,
                                        tool_name,
                                        summary,
                                    );
                                    emit_event(
                                        event_tx,
                                        AgentRuntimeEvent::ToolCallStarted { tool_call: rec },
                                    ).await;
                                }
                                ParsedProtocolEvent::ToolOutputDelta {
                                    call_id,
                                    text,
                                    stream,
                                } => {
                                    acc.append_tool_output_delta(&call_id, &text);
                                    emit_event(
                                        event_tx,
                                        AgentRuntimeEvent::ToolCallOutputDelta {
                                            call_id,
                                            delta: text,
                                            stream,
                                        },
                                    ).await;
                                }
                                ParsedProtocolEvent::ToolCompleted {
                                    call_id,
                                    tool_name,
                                    summary,
                                    output_preview,
                                    status,
                                    files_read,
                                    files_modified,
                                    command_run,
                                } => {
                                    let rec = acc.record_tool_completed(
                                        call_id,
                                        tool_name,
                                        summary,
                                        output_preview,
                                        status,
                                        &files_read,
                                        &files_modified,
                                        command_run.as_deref(),
                                    );
                                    emit_event(
                                        event_tx,
                                        AgentRuntimeEvent::ToolCallCompleted {
                                            tool_call: rec,
                                            files_read,
                                            files_modified,
                                            command_run,
                                        },
                                    ).await;
                                }
                                ParsedProtocolEvent::PlanUpdated { plan_items } => {
                                    acc.plan_items = plan_items.clone();
                                    emit_event(
                                        event_tx,
                                        AgentRuntimeEvent::PlanUpdated { plan_items },
                                    ).await;
                                }
                                ParsedProtocolEvent::Usage { usage } => {
                                    acc.usage = Some(usage.clone());
                                    emit_event(event_tx, AgentRuntimeEvent::UsageUpdated { usage }).await;
                                }
                                ParsedProtocolEvent::PermissionRequest {
                                    request_id,
                                    rpc_id,
                                    frame_type,
                                    tool_name,
                                    summary,
                                    detail,
                                    options,
                                } => {
                                    let risk_level = classify_risk_level(&tool_name, &summary);
                                    let prompt = ApprovalPrompt {
                                        thread_id: request.thread_id.clone(),
                                        turn_id: request.turn_id.clone(),
                                        agent_id: manifest.id.clone(),
                                        tool_name,
                                        risk_level,
                                        target_summary: summary,
                                        detail,
                                        options,
                                    };
                                    let decision = tokio::select! {
                                        biased;
                                        _ = cancel_token.cancelled() => {
                                            cancelled = true;
                                            break 'turn;
                                        }
                                        decision = evaluate_permission(
                                            request.execution_mode,
                                            permission_gate.as_ref(),
                                            prompt,
                                            &watchdog,
                                        ) => decision,
                                    };
                                    let resp = format_dsh_permission_response(
                                        &request_id,
                                        rpc_id.as_ref(),
                                        &frame_type,
                                        decision,
                                        None,
                                    );
                                    if let Err(err) = transport::enqueue(&stdin_tx, resp.to_string()) {
                                        acc.error_message = Some(err);
                                        break 'turn;
                                    }
                                }
                                ParsedProtocolEvent::QuestionRequest {
                                    request_id,
                                    prompt,
                                    options,
                                    allow_multiple,
                                    allow_free_text,
                                    detail,
                                    ..
                                } => {
                                    let q_prompt = QuestionPrompt {
                                        thread_id: request.thread_id.clone(),
                                        turn_id: request.turn_id.clone(),
                                        agent_id: manifest.id.clone(),
                                        prompt,
                                        options,
                                        allow_multiple,
                                        allow_free_text,
                                        detail,
                                    };
                                    let answer = tokio::select! {
                                        biased;
                                        _ = cancel_token.cancelled() => {
                                            cancelled = true;
                                            break 'turn;
                                        }
                                        answer = evaluate_question(
                                            question_gate.as_ref(),
                                            q_prompt,
                                            &watchdog,
                                        ) => answer,
                                    };
                                    let resp = json!({
                                        "type": "question_response",
                                        "request_id": request_id,
                                        "answer": answer,
                                    });
                                    if let Err(err) = transport::enqueue(&stdin_tx, resp.to_string()) {
                                        acc.error_message = Some(err);
                                        break 'turn;
                                    }
                                }
                                ParsedProtocolEvent::FinalAnswer {
                                    text,
                                    session_ref,
                                    usage,
                                } => {
                                    if let Some(sid) = session_ref {
                                        acc.native_session_id = Some(sid.clone());
                                        emit_event(
                                            event_tx,
                                            AgentRuntimeEvent::SessionReady {
                                                native_session_id: sid,
                                            },
                                        ).await;
                                    }
                                    if !text.is_empty() {
                                        acc.final_answer_override = Some(text);
                                    }
                                    if let Some(u) = usage {
                                        acc.usage = Some(u.clone());
                                        emit_event(
                                            event_tx,
                                            AgentRuntimeEvent::UsageUpdated { usage: u },
                                        ).await;
                                    }
                                    saw_final = true;
                                }
                                ParsedProtocolEvent::RateLimited { message, reset_at } => {
                                    acc.rate_limited = Some((message.clone(), reset_at.clone()));
                                    emit_event(
                                        event_tx,
                                        AgentRuntimeEvent::RateLimited { message, reset_at },
                                    ).await;
                                    saw_final = true;
                                }
                                ParsedProtocolEvent::Error { message } => {
                                    acc.error_message = Some(message);
                                    saw_final = true;
                                }
                            }
                        }
                        if saw_final && is_dsh {
                            break;
                        }
                    }
                    Ok(None) => break,
                    Err(_) => break,
                }
            }

            _ = watchdog.wait_expired() => {
                timed_out = true;
                break;
            }
        }
    }

    watchdog.stop();
    drop(stdin_tx);
    writer_handle.abort();

    if cancelled || timed_out || acc.error_message.is_some() {
        terminate_child(&mut child).await;
    }

    let exit_status = tokio::time::timeout(std::time::Duration::from_secs(2), child.wait())
        .await
        .ok()
        .and_then(Result::ok);
    if exit_status.is_none() {
        terminate_child(&mut child).await;
    }
    let _ = tokio::time::timeout(std::time::Duration::from_millis(200), stderr_handle).await;

    if cancelled {
        return Ok(acc.into_outcome(
            TurnOutcomeStatus::Cancelled,
            Some("Turn cancelled by user".to_string()),
            compiled_prompt_len,
        ));
    }

    if timed_out {
        return Ok(acc.into_outcome(
            TurnOutcomeStatus::Failed,
            Some(format!(
                "CLI turn became silent for {}s",
                request.idle_timeout.as_secs()
            )),
            compiled_prompt_len,
        ));
    }

    if acc.rate_limited.is_some() {
        return Ok(acc.into_outcome(TurnOutcomeStatus::RateLimited, None, compiled_prompt_len));
    }

    let stderr_tail = stderr_buf.lock().trim().to_string();
    if is_rate_limit_message(&stderr_tail) {
        emit_event(
            event_tx,
            AgentRuntimeEvent::RateLimited {
                message: stderr_tail.clone(),
                reset_at: None,
            },
        )
        .await;
        return Ok(acc.into_outcome(
            TurnOutcomeStatus::RateLimited,
            Some(stderr_tail),
            compiled_prompt_len,
        ));
    }

    if acc.error_message.is_some() {
        return Ok(acc.into_outcome(TurnOutcomeStatus::Failed, None, compiled_prompt_len));
    }

    if let Some(status) = exit_status {
        if !status.success() {
            let msg = if stderr_tail.is_empty() {
                format!("CLI exited with status {status}")
            } else {
                stderr_tail
            };
            return Ok(acc.into_outcome(TurnOutcomeStatus::Failed, Some(msg), compiled_prompt_len));
        }
    }

    Ok(acc.into_outcome(TurnOutcomeStatus::Completed, None, compiled_prompt_len))
}
