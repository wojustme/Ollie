//! Stateful per-turn SSH workspace tool session for the built-in `ollie-agent`.
//! Desktop owns LLM credentials, prompts, context, and approval UI; this remote
//! endpoint holds the worktree lock, turn receipt lock, and pinned file handles
//! between preview (`PrepareAction`) and commit (`ExecuteAction`).

use super::{turns, workspace, Input, Output, Result, GIT_TIMEOUT};
use crate::{
    read_frame, write_frame, AgentSessionInit, AgentToolCommand, AgentToolReply, Finished,
    Response, Status,
};
use ollie_agent::tools::{self, Call, PreparedWorkspaceTool, ReadOperation};
use ollie_agents::{CancellationToken, ResolvedMcpServer};
use ollie_workspace::{snapshot::capture_snapshot_for, SnapshotPhase};
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncWrite};
use tokio::sync::mpsc;
use tokio::time::timeout;

const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(90);

type FinishPayload = (Option<ollie_agents::AgentTurnOutcome>, Option<String>, bool);

struct ReplyWriter<'a, W> {
    stream: &'a mut W,
    broken: bool,
}

impl<'a, W: AsyncWrite + Unpin> ReplyWriter<'a, W> {
    async fn send_reply(&mut self, reply: AgentToolReply) -> std::io::Result<()> {
        if self.broken {
            return Err(std::io::ErrorKind::BrokenPipe.into());
        }
        let result = timeout(
            Duration::from_secs(30),
            write_frame(self.stream, &reply),
        )
        .await
        .unwrap_or_else(|_| Err(std::io::ErrorKind::TimedOut.into()));
        self.broken = matches!(&result, Err(err) if err.kind() != std::io::ErrorKind::InvalidData);
        result
    }
}

/// Persistent, cancel-safe stdin reader loop that feeds complete `AgentToolCommand` frames
/// into a channel without ever cancelling `read_frame` mid-line.
async fn read_commands<R: AsyncBufRead + Unpin>(
    input: &mut R,
    tx: mpsc::Sender<AgentToolCommand>,
    heartbeat_timeout: Duration,
) {
    while let Ok(Ok(cmd)) =
        timeout(heartbeat_timeout, read_frame::<_, AgentToolCommand>(input)).await
    {
        if tx.send(cmd).await.is_err() {
            break;
        }
    }
}

async fn drive_session_loop<R: AsyncBufRead + Unpin, W: AsyncWrite + Unpin>(
    input: &mut R,
    writer: &mut ReplyWriter<'_, W>,
    root: PathBuf,
    mcp_servers: Vec<ResolvedMcpServer>,
    allow_actions: bool,
    heartbeat_timeout: Duration,
) -> Option<FinishPayload> {
    let (cmd_tx, mut cmd_rx) = mpsc::channel::<AgentToolCommand>(16);

    let reader_fut = read_commands(input, cmd_tx, heartbeat_timeout);
    let session_fut = async move {
        let mut prepared: HashMap<String, PreparedWorkspaceTool> = HashMap::new();
        let mut finish_payload: Option<FinishPayload> = None;

        while let Some(cmd) = cmd_rx.recv().await {
            match cmd {
                AgentToolCommand::Ping => {
                    if writer.send_reply(AgentToolReply::Pong).await.is_err() {
                        break;
                    }
                }
                AgentToolCommand::CancelTool => {
                    // No tool currently in-flight at top-level loop; ignore cleanly.
                }
                AgentToolCommand::DiscardAction { call_id } => {
                    prepared.remove(&call_id);
                    if writer
                        .send_reply(AgentToolReply::Discarded { call_id })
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
                    let cancel_bg = cancel.clone();
                    let mut read_handle = tokio::task::spawn_blocking(move || {
                        ReadOperation::parse(&call)
                            .and_then(|op| op.execute(&root_buf, &cancel_bg))
                    });
                    let mut disconnected = false;
                    let mut deferred_finish: Option<FinishPayload> = None;

                    let read_res = loop {
                        tokio::select! {
                            biased;
                            res = &mut read_handle => break res,
                            maybe_cmd = cmd_rx.recv() => {
                                match maybe_cmd {
                                    Some(AgentToolCommand::Ping) => {
                                        if writer.send_reply(AgentToolReply::Pong).await.is_err() {
                                            cancel.cancel();
                                            disconnected = true;
                                            break read_handle.await;
                                        }
                                    }
                                    Some(AgentToolCommand::CancelTool) => {
                                        cancel.cancel();
                                    }
                                    Some(AgentToolCommand::Finish { outcome, error, cancelled }) => {
                                        cancel.cancel();
                                        deferred_finish = Some((outcome.map(|o| *o), error, cancelled));
                                    }
                                    _ => {
                                        cancel.cancel();
                                        disconnected = true;
                                        break read_handle.await;
                                    }
                                }
                            }
                        }
                    };

                    if disconnected {
                        break;
                    }
                    let reply = match read_res {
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
                    if writer.send_reply(reply).await.is_err() {
                        break;
                    }
                    if let Some(fin) = deferred_finish {
                        finish_payload = Some(fin);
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
                    let prep_result = if ollie_core::is_mcp_meta_tool(&name) {
                        PreparedWorkspaceTool::prepare_mcp(&mcp_servers, &call)
                    } else if tools::needs_actions(&name) && !allow_actions {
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
                    if writer.send_reply(reply).await.is_err() {
                        break;
                    }
                }
                AgentToolCommand::ExecuteAction { call_id } => {
                    let Some(tool) = prepared.remove(&call_id) else {
                        if writer
                            .send_reply(AgentToolReply::ToolError {
                                call_id,
                                message: "Prepared remote action not found or already executed."
                                    .to_owned(),
                            })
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
                    let mut deferred_finish: Option<FinishPayload> = None;

                    let exec_res = loop {
                        tokio::select! {
                            biased;
                            res = &mut exec_fut => break res,
                            maybe_cmd = cmd_rx.recv() => {
                                match maybe_cmd {
                                    Some(AgentToolCommand::Ping) => {
                                        if writer.send_reply(AgentToolReply::Pong).await.is_err() {
                                            cancel.cancel();
                                            disconnected = true;
                                            break exec_fut.await;
                                        }
                                    }
                                    Some(AgentToolCommand::CancelTool) => {
                                        cancel.cancel();
                                    }
                                    Some(AgentToolCommand::Finish { outcome, error, cancelled }) => {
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
                    if writer.send_reply(reply).await.is_err() {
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

        // Release any unused pinned directory handles before returning for post snapshot.
        prepared.clear();
        finish_payload
    };

    tokio::pin!(reader_fut);
    tokio::pin!(session_fut);
    let mut reader_done = false;
    loop {
        tokio::select! {
            biased;
            res = &mut session_fut => return res,
            _ = &mut reader_fut, if !reader_done => {
                // Reader exited (EOF or heartbeat timeout) and dropped `cmd_tx`.
                // Keep polling `session_fut` so any active tool cancels cleanly and unwinds.
                reader_done = true;
            }
        }
    }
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

    let mut reply_writer = ReplyWriter {
        stream: &mut output.stream,
        broken: output.broken,
    };
    let finish_payload = drive_session_loop(
        input,
        &mut reply_writer,
        root,
        mcp_servers,
        init.allow_actions,
        HEARTBEAT_TIMEOUT,
    )
    .await;
    output.broken = reply_writer.broken;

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
    let mut final_writer = ReplyWriter {
        stream: &mut output.stream,
        broken: output.broken,
    };
    let _ = final_writer
        .send_reply(AgentToolReply::Finished(finished))
        .await;
    output.broken = final_writer.broken;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncWriteExt, BufReader};

    #[cfg(unix)]
    #[tokio::test]
    async fn execute_action_handles_interleaved_split_ping_and_cancel_without_desync() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();

        let (mut client_tx, server_rx) = tokio::io::duplex(64 * 1024);
        let (server_tx, client_rx) = tokio::io::duplex(64 * 1024);

        let root_srv = root.clone();
        let srv = tokio::spawn(async move {
            let mut input = BufReader::new(server_rx);
            let mut output_stream = server_tx;
            let mut writer = ReplyWriter {
                stream: &mut output_stream,
                broken: false,
            };
            drive_session_loop(
                &mut input,
                &mut writer,
                root_srv,
                Vec::new(),
                true,
                Duration::from_secs(10),
            )
            .await
        });

        let mut client_in = BufReader::new(client_rx);

        // 1. Prepare a shell command that sleeps long enough for us to interleave Ping + CancelTool.
        write_frame(
            &mut client_tx,
            &AgentToolCommand::PrepareAction {
                call_id: "c1".into(),
                name: ollie_core::TOOL_RUN_COMMAND.into(),
                arguments: serde_json::json!({ "command": "sleep 5" }).to_string(),
            },
        )
        .await
        .unwrap();
        let prep: AgentToolReply = read_frame(&mut client_in).await.unwrap();
        assert!(matches!(prep, AgentToolReply::Prepared { ref call_id, .. } if call_id == "c1"));

        // 2. Start ExecuteAction
        write_frame(
            &mut client_tx,
            &AgentToolCommand::ExecuteAction {
                call_id: "c1".into(),
            },
        )
        .await
        .unwrap();

        // 3. Send a Ping split across two writes (exercising cancel-safe persistent reader!).
        let ping_frame = serde_json::to_vec(&serde_json::json!({
            "version": crate::PROTOCOL_VERSION,
            "message": AgentToolCommand::Ping,
        }))
        .unwrap();
        let split = ping_frame.len() / 2;
        client_tx.write_all(&ping_frame[..split]).await.unwrap();
        client_tx.flush().await.unwrap();
        tokio::time::sleep(Duration::from_millis(30)).await;
        client_tx.write_all(&ping_frame[split..]).await.unwrap();
        client_tx.write_all(b"\n").await.unwrap();
        client_tx.flush().await.unwrap();

        let pong: AgentToolReply = timeout(Duration::from_secs(3), read_frame(&mut client_in))
            .await
            .expect("timed out waiting for Pong during ExecuteAction")
            .unwrap();
        assert!(matches!(pong, AgentToolReply::Pong));

        // 4. Send CancelTool and verify the sleeping shell command cancels quickly.
        write_frame(&mut client_tx, &AgentToolCommand::CancelTool)
            .await
            .unwrap();
        let reply: AgentToolReply = timeout(Duration::from_secs(3), read_frame(&mut client_in))
            .await
            .expect("timed out waiting for cancelled ExecuteAction reply")
            .unwrap();
        assert!(
            matches!(reply, AgentToolReply::ToolError { ref call_id, .. } if call_id == "c1"),
            "expected ToolError after CancelTool, got {reply:?}"
        );

        // 5. Subsequent Ping + Finish must parse cleanly with zero framing desync!
        write_frame(&mut client_tx, &AgentToolCommand::Ping)
            .await
            .unwrap();
        assert!(matches!(
            read_frame::<_, AgentToolReply>(&mut client_in).await.unwrap(),
            AgentToolReply::Pong
        ));
        write_frame(
            &mut client_tx,
            &AgentToolCommand::Finish {
                outcome: None,
                error: None,
                cancelled: false,
            },
        )
        .await
        .unwrap();

        let fin = timeout(Duration::from_secs(3), srv).await.unwrap().unwrap();
        assert!(fin.is_some());
    }

    #[tokio::test]
    async fn run_read_replies_to_ping_and_cancels_cleanly_without_frame_desync() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        // Create enough small files so a search runs briefly, and also test a fast read + interleaved Ping.
        for i in 0..80 {
            std::fs::write(root.join(format!("f{i}.txt")), "hello world\n".repeat(200)).unwrap();
        }

        let (mut client_tx, server_rx) = tokio::io::duplex(64 * 1024);
        let (server_tx, client_rx) = tokio::io::duplex(64 * 1024);

        let root_srv = root.clone();
        let srv = tokio::spawn(async move {
            let mut input = BufReader::new(server_rx);
            let mut output_stream = server_tx;
            let mut writer = ReplyWriter {
                stream: &mut output_stream,
                broken: false,
            };
            drive_session_loop(
                &mut input,
                &mut writer,
                root_srv,
                Vec::new(),
                false,
                Duration::from_secs(10),
            )
            .await
        });

        let mut client_in = BufReader::new(client_rx);

        // Send RunRead followed immediately by Ping + CancelTool + another Ping + Finish.
        write_frame(
            &mut client_tx,
            &AgentToolCommand::RunRead {
                call_id: "r1".into(),
                name: ollie_core::TOOL_SEARCH_TEXT.into(),
                arguments: serde_json::json!({ "path": ".", "query": "hello" }).to_string(),
            },
        )
        .await
        .unwrap();
        write_frame(&mut client_tx, &AgentToolCommand::Ping)
            .await
            .unwrap();
        write_frame(&mut client_tx, &AgentToolCommand::CancelTool)
            .await
            .unwrap();
        write_frame(&mut client_tx, &AgentToolCommand::Ping)
            .await
            .unwrap();
        write_frame(
            &mut client_tx,
            &AgentToolCommand::Finish {
                outcome: None,
                error: None,
                cancelled: false,
            },
        )
        .await
        .unwrap();

        // Collect replies until the session finishes; we must observe the RunRead reply (Output or ToolError)
        // and clean Pong replies with zero framing errors.
        let mut saw_read_reply = false;
        let mut pongs = 0usize;
        while let Ok(Ok(reply)) =
            timeout(Duration::from_secs(3), read_frame::<_, AgentToolReply>(&mut client_in)).await
        {
            match reply {
                AgentToolReply::Output { call_id, .. } | AgentToolReply::ToolError { call_id, .. }
                    if call_id == "r1" =>
                {
                    saw_read_reply = true;
                }
                AgentToolReply::Pong => {
                    pongs += 1;
                }
                other => panic!("unexpected reply: {other:?}"),
            }
        }
        let fin = timeout(Duration::from_secs(3), srv).await.unwrap().unwrap();
        assert!(fin.is_some());
        assert!(saw_read_reply);
        assert!(pongs >= 1, "expected at least one Pong reply, got {pongs}");
    }
}
