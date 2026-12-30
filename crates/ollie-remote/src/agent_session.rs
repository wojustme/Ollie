//! Stateful per-turn SSH workspace tool session for the built-in `ollie-agent`.
//! Desktop owns LLM credentials, prompts, context, and approval UI; this remote
//! endpoint holds the worktree lock, turn receipt lock, and pinned file handles
//! between preview (`PrepareAction`) and commit (`ExecuteAction`).

use super::{turns, workspace, Input, Output, Result, GIT_TIMEOUT};
use ollie_agent::tools::{self, Call, PreparedWorkspaceTool, ReadOperation};
use ollie_agents::{CancellationToken, ResolvedMcpServer};
use crate::{
    read_frame, write_frame, AgentSessionInit, AgentToolCommand, AgentToolReply, Finished,
    Response, Status,
};
use ollie_workspace::{snapshot::capture_snapshot_for, SnapshotPhase};
use std::collections::HashMap;
use std::time::Duration;
use tokio::time::timeout;

const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(90);

async fn send_reply(output: &mut Output, reply: AgentToolReply) -> std::io::Result<()> {
    if output.broken {
        return Err(std::io::ErrorKind::BrokenPipe.into());
    }
    let result = timeout(
        Duration::from_secs(30),
        write_frame(&mut output.stream, &reply),
    )
    .await
    .unwrap_or_else(|_| Err(std::io::ErrorKind::TimedOut.into()));
    output.broken = matches!(&result, Err(err) if err.kind() != std::io::ErrorKind::InvalidData);
    result
}

pub async fn run(
    init: AgentSessionInit,
    input: &mut Input,
    output: &mut Output,
) -> Result<()> {
    let path = turns::marker(&init.turn_id)?;
    if let Status::Finished(existing) = turns::status(&init.turn_id)? {
        output.send(Response::Finished(existing)).await?;
        return Ok(());
    }
    workspace::check_seq(init.seq)?;
    if init.mcp_servers.len() > 32 || init.mcp_servers.iter().any(|s| !s.portable()) {
        return Err("Invalid remote MCP command".into());
    }
    let edit = init
        .workspace
        .snapshot_edits
        .get(&init.seq)
        .map(String::as_str);
    if edit.is_some_and(|id| id != init.turn_id) {
        return Err("Snapshot version does not belong to this turn".into());
    }

    let _lease = workspace::lock_workspace(&init.workspace)?;
    let root = timeout(GIT_TIMEOUT, async {
        let root = workspace::bound(&init.workspace).await?;
        workspace::check_pre(&root, &init.workspace, init.seq).await?;
        Result::Ok(root)
    })
    .await??;

    // Exclusive turn lock guarantees idempotency and allows reconnect reconciliation.
    let _running = turns::claim(&path)?;

    let mcp_servers: Vec<ResolvedMcpServer> = init
        .mcp_servers
        .into_iter()
        .map(|server| ResolvedMcpServer {
            id: server.id,
            command: server.command,
            url: None,
            args: server.args,
            env: Default::default(),
        })
        .collect();

    output
        .send(Response::AgentSessionReady {
            worktree_path: root.to_string_lossy().into_owned(),
            agent_version: ollie_agent::AGENT_VERSION.to_owned(),
        })
        .await?;

    let mut prepared: HashMap<String, PreparedWorkspaceTool> = HashMap::new();
    let mut finish_payload: Option<(Option<ollie_agents::AgentTurnOutcome>, Option<String>, bool)> =
        None;

    loop {
        let cmd: AgentToolCommand = match timeout(HEARTBEAT_TIMEOUT, read_frame(input)).await {
            Ok(Ok(cmd)) => cmd,
            _ => {
                // Disconnected or heartbeat expired before explicit Finish.
                break;
            }
        };

        match cmd {
            AgentToolCommand::Ping => {
                if send_reply(output, AgentToolReply::Pong).await.is_err() {
                    break;
                }
            }
            AgentToolCommand::CancelTool => {
                // No tool currently in-flight at top-level loop; ignore cleanly.
            }
            AgentToolCommand::DiscardAction { call_id } => {
                prepared.remove(&call_id);
                if send_reply(output, AgentToolReply::Discarded { call_id })
                    .await
                    .is_err()
                {
                    break;
                }
            }
            AgentToolCommand::RunRead {
                call_id,
                name,
                arguments,
            } => {
                let call = Call {
                    id: call_id.clone(),
                    name,
                    arguments,
                };
                let root_buf = root.clone();
                let cancel = CancellationToken::new();
                let reply = match tokio::task::spawn_blocking(move || {
                    ReadOperation::parse(&call).and_then(|op| op.execute(&root_buf, &cancel))
                })
                .await
                {
                    Ok(Ok(out)) => AgentToolReply::Output {
                        call_id,
                        output: out,
                    },
                    Ok(Err(err)) => AgentToolReply::ToolError {
                        call_id,
                        message: err.to_owned(),
                    },
                    Err(_) => AgentToolReply::ToolError {
                        call_id,
                        message: tools::UNAVAILABLE.to_owned(),
                    },
                };
                if send_reply(output, reply).await.is_err() {
                    break;
                }
            }
            AgentToolCommand::PrepareAction {
                call_id,
                name,
                arguments,
            } => {
                let call = Call {
                    id: call_id.clone(),
                    name: name.clone(),
                    arguments,
                };
                let prep_result = if matches!(name.as_str(), "mcp_list_tools" | "mcp_call_tool") {
                    PreparedWorkspaceTool::prepare_mcp(&mcp_servers, &call)
                } else if tools::needs_actions(&name) && !init.allow_actions {
                    Err(tools::UNAVAILABLE.to_owned())
                } else {
                    let root_buf = root.clone();
                    tokio::task::spawn_blocking(move || {
                        PreparedWorkspaceTool::prepare(&root_buf, &call)
                    })
                    .await
                    .unwrap_or_else(|_| Err(tools::UNAVAILABLE.to_owned()))
                };
                let reply = match prep_result {
                    Ok(tool) => {
                        let (kind, input_summary) = tool.describe();
                        let approval = tool.approval_detail(&root, &name);
                        prepared.insert(call_id.clone(), tool);
                        AgentToolReply::Prepared {
                            call_id,
                            kind,
                            input_summary,
                            approval,
                        }
                    }
                    Err(message) => AgentToolReply::ToolError { call_id, message },
                };
                if send_reply(output, reply).await.is_err() {
                    break;
                }
            }
            AgentToolCommand::ExecuteAction { call_id } => {
                let Some(tool) = prepared.remove(&call_id) else {
                    if send_reply(
                        output,
                        AgentToolReply::ToolError {
                            call_id,
                            message: "Prepared remote action not found or already executed."
                                .to_owned(),
                        },
                    )
                    .await
                    .is_err()
                    {
                        break;
                    }
                    continue;
                };
                let cancel = CancellationToken::new();
                let exec_fut = tool.execute(&root, &cancel);
                tokio::pin!(exec_fut);
                let mut disconnected = false;
                let mut deferred_finish = None;

                let exec_res = loop {
                    tokio::select! {
                        biased;
                        res = &mut exec_fut => break res,
                        frame = timeout(HEARTBEAT_TIMEOUT, read_frame::<_, AgentToolCommand>(input)) => {
                            match frame {
                                Ok(Ok(AgentToolCommand::Ping)) => {
                                    if send_reply(output, AgentToolReply::Pong).await.is_err() {
                                        cancel.cancel();
                                        disconnected = true;
                                        break exec_fut.await;
                                    }
                                }
                                Ok(Ok(AgentToolCommand::CancelTool)) => {
                                    cancel.cancel();
                                }
                                Ok(Ok(AgentToolCommand::Finish { outcome, error, cancelled })) => {
                                    cancel.cancel();
                                    deferred_finish = Some((outcome.map(|o| *o), error, cancelled));
                                }
                                _ => {
                                    cancel.cancel();
                                    disconnected = true;
                                    break exec_fut.await;
                                }
                            }
                        }
                    }
                };

                if disconnected {
                    break;
                }
                let reply = match exec_res {
                    Ok(out) => AgentToolReply::Output {
                        call_id,
                        output: out,
                    },
                    Err(message) => AgentToolReply::ToolError { call_id, message },
                };
                if send_reply(output, reply).await.is_err() {
                    break;
                }
                if let Some(fin) = deferred_finish {
                    finish_payload = Some(fin);
                    break;
                }
            }
            AgentToolCommand::Finish {
                outcome,
                error,
                cancelled,
            } => {
                finish_payload = Some((outcome.map(|o| *o), error, cancelled));
                break;
            }
        }
    }

    // Release any unused pinned directory handles before taking post snapshot.
    prepared.clear();

    let post_snapshot_ref = timeout(GIT_TIMEOUT, async {
        let dir = workspace::bound(&init.workspace).await.ok()?;
        capture_snapshot_for(dir, &init.workspace.thread_id, init.seq, SnapshotPhase::Post, edit)
            .await
            .ok()
            .flatten()
    })
    .await
    .unwrap_or(None);

    let (outcome, error, cancelled) = finish_payload.unwrap_or((
        None,
        Some("SSH agent tool session ended unexpectedly.".into()),
        true,
    ));
    let mut finished = Box::new(Finished {
        outcome,
        error,
        cancelled,
        resume_unavailable: false,
        post_snapshot_ref,
    });
    if turns::save_result(&path, &mut finished).is_err() {
        eprintln!("Could not persist the remote agent turn receipt");
    }
    let _ = send_reply(output, AgentToolReply::Finished(finished)).await;
    Ok(())
}
