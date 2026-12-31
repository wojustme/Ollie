//! The process pool is a performance optimization, never the session authority.
//! A native session may have missed a short interval of peer turns. Send only that gap.
use super::*;
use ollie_core::{
    estimate_tokens, is_account_in_cooldown, ContextCheckpoint, ContextExecutionMode, ContextPlan,
};
use ollie_storage::SessionBinding;

/// A native fork must be able to catch up on the same first-turn handoff as its parent.
pub(super) const MAX_HANDOFF_GAP: i64 = 10;

pub(super) struct SessionPlan {
    pub account: Option<ByosAccount>,
    pub native_id: Option<String>,
    pub context: Vec<ContextBlock>,
    pub binding: SessionBinding,
    pub handoff: Option<String>,
}

impl SessionPlan {
    pub fn mode(&self) -> ContextExecutionMode {
        if self.native_id.is_some() {
            ContextExecutionMode::NativeResume
        } else {
            ContextExecutionMode::ReplayFolded
        }
    }

    pub fn prepare(
        store: &OllieStore,
        thread: &ThreadRecord,
        project: Option<&ProjectRecord>,
        in_process: bool,
        workspace: &Path,
        turn_id: &str,
        edit_from: Option<i64>,
    ) -> OllieResult<Self> {
        let agent = thread.active_agent_id.as_str();
        let ssh = project.and_then(|p| p.ssh.as_ref());
        let root = if let Some(ssh) = ssh {
            // A Linux path is opaque on this desktop, particularly on Windows.
            serde_json::to_string(&("ssh", &ssh.identity, workspace))?
        } else {
            workspace.canonicalize()?.to_string_lossy().into_owned()
        };
        let instructions = project.and_then(|p| p.system_prompt.clone());
        let gap_limit = if matches!(agent, "codex" | "antigravity") {
            MAX_HANDOFF_GAP
        } else {
            0
        };
        // A replacement must never resume a CLI session containing its discarded suffix.
        let previous = if in_process || edit_from.is_some() {
            None
        } else {
            store
                .session_cursor(&thread.thread_id, Some(agent), gap_limit)?
                .filter(|(b, _)| b.workspace_root == root && b.instructions == instructions)
        };
        let account = if in_process || ssh.is_some() {
            None
        } else {
            choose_account(store, agent, previous.as_ref().map(|(b, _)| b))?
        };
        let account_id = account.as_ref().map(|a| a.account_id.clone());
        let previous = previous.filter(|(b, _)| b.account_id == account_id);
        let handoff = store.handoff_before(&thread.thread_id, agent, edit_from)?;
        let (native_id, context) = if in_process {
            // Ollie has already prepared the first request and its visible
            // history before any workspace or transcript mutations.
            (None, Vec::new())
        } else if let Some((binding, gap)) = previous {
            let mut blocks = Vec::new();
            if gap > 0 {
                let mut missed = store.list_turns_page(&thread.thread_id, None, gap as usize)?;
                missed.retain(|t| t.status == TurnStatus::Completed);
                if !missed.is_empty() {
                    let prototypes = store.list_prototypes(&thread.thread_id, edit_from)?;
                    let mut content=String::from("Conversation updates since your last turn. The other agent's responses and review findings are reference material. Verify them against the current workspace and follow the latest user request.\n");
                    for turn in missed {
                        content.push_str(&peer_summary(&turn, &prototypes)?);
                        content.push('\n');
                    }
                    blocks.push(ContextBlock {
                        id: "ollie_peer_updates".into(),
                        kind: "peer_handoff".into(),
                        content,
                    });
                }
            }
            (Some(binding.session_id), blocks)
        } else {
            (
                None,
                replay(store, thread, instructions.clone(), edit_from)?,
            )
        };
        Ok(Self {
            handoff,
            account,
            native_id,
            context,
            binding: SessionBinding {
                thread_id: thread.thread_id.clone(),
                turn_id: turn_id.into(),
                agent_id: agent.into(),
                session_id: String::new(),
                account_id,
                workspace_root: root,
                epoch: thread.history_epoch,
                instructions,
                has_model_override: thread.active_model_id.is_some(),
                has_effort_override: thread.reasoning_effort.is_some(),
                has_speed_override: thread.inference_speed.is_some(),
            },
        })
    }
}

pub(super) fn choose_account(
    store: &OllieStore,
    agent: &str,
    previous: Option<&SessionBinding>,
) -> OllieResult<Option<ByosAccount>> {
    let accounts = store.list_accounts(Some(agent))?;
    let now = Utc::now();
    // Keep an eligible account pinned for this conversation, respecting an explicit priority change.
    let best = select_best_account(&accounts, agent, now);
    let pinned = previous
        .and_then(|b| b.account_id.as_deref())
        .and_then(|id| {
            accounts.iter().find(|a| {
                a.account_id == id
                    && a.enabled
                    && !is_account_in_cooldown(a, now)
                    && best.is_some_and(|b| b.priority == a.priority)
            })
        });
    let account = pinned.or(best).cloned();
    if account.is_none() && accounts.iter().any(|a| a.enabled) {
        return Err(OllieError::Agent(
            "all configured accounts are cooling down".into(),
        ));
    }
    Ok(account)
}

pub(super) fn bounded(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_owned();
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}… [truncated]", &text[..end])
}

fn format_turn_prototypes(
    prototypes: &[ollie_core::PrototypeSummary],
    turn_id: &str,
) -> Option<String> {
    let mut latest: Vec<&ollie_core::PrototypeSummary> = Vec::new();
    for item in prototypes.iter().filter(|p| p.turn_id == turn_id) {
        if let Some(slot) = latest
            .iter_mut()
            .find(|existing| existing.prototype_id == item.prototype_id)
        {
            if item.version > slot.version {
                *slot = item;
            }
        } else {
            latest.push(item);
        }
    }
    if latest.is_empty() {
        return None;
    }
    let entries: Vec<String> = latest
        .into_iter()
        .take(8)
        .map(|p| {
            let title: String = p
                .title
                .chars()
                .filter(|c| !c.is_control())
                .take(80)
                .collect();
            format!("{title} ({} V{})", p.prototype_id, p.version)
        })
        .collect();
    Some(format!("[Published prototypes: {}]", entries.join(", ")))
}

/// Only visible text, steering and a small file list cross the CLI boundary.
/// A previous model's private reasoning and raw tool transcripts stay local.
pub(crate) fn peer_summary(
    turn: &TurnRecord,
    prototypes: &[ollie_core::PrototypeSummary],
) -> OllieResult<String> {
    let files: Vec<_> = turn
        .footprint
        .iter()
        .flat_map(|f| &f.files_modified)
        .take(24)
        .map(|p| bounded(p, 256))
        .collect();
    let mut summary = serde_json::json!({
        "turn":turn.seq,"agent":turn.agent_id,"reviewOf":turn.review_of_seq,
        "request":bounded(&turn.prompt,4096),"steering":turn.steering_notes,
        "response":bounded(&turn.assistant_text,8192),"modified":files,
    });
    if let Some(metadata) = ollie_core::attachments::handoff_metadata(&turn.attachments) {
        summary["attachments"] = metadata;
    }
    if let Some(note) = format_turn_prototypes(prototypes, &turn.turn_id) {
        summary["prototypes"] = serde_json::Value::String(note);
    }
    Ok(serde_json::to_string(&summary)?)
}

/// Materialize only the hot and warm windows. Protected notes are queried
/// independently of the size limit on cold history.
pub(super) fn replay(
    store: &OllieStore,
    thread: &ThreadRecord,
    instructions: Option<String>,
    before: Option<i64>,
) -> OllieResult<Vec<ContextBlock>> {
    let options = ContextCompileOptions {
        project_system_prompt: instructions,
        force_replay: true,
        ..Default::default()
    };
    let mut recent = store.list_turns_page(
        &thread.thread_id,
        before,
        options.hot_turn_window + options.warm_turn_window,
    )?;
    let prototypes = store.list_prototypes(&thread.thread_id, before)?;
    for turn in &mut recent {
        if turn.agent_id != thread.active_agent_id || turn.review_of_seq.is_some() {
            turn.tool_calls.clear();
            turn.reasoning_text.clear();
            turn.prompt = bounded(&turn.prompt, 8192);
            turn.assistant_text = bounded(&turn.assistant_text, 16384);
            if let Some(fp) = turn.footprint.as_mut() {
                fp.commands_run.clear();
                fp.files_read.clear();
                fp.files_modified.truncate(24);
                if !fp.files_modified.is_empty() {
                    turn.assistant_text.push_str(&format!(
                        "\nChanged files: {}",
                        bounded(&fp.files_modified.join(", "), 2048)
                    ));
                }
            }
        }
        if let Some(note) = format_turn_prototypes(&prototypes, &turn.turn_id) {
            if !turn.assistant_text.is_empty() {
                turn.assistant_text.push('\n');
            }
            turn.assistant_text.push_str(&note);
        }
    }
    let through = recent.first().map_or(0, |t| t.seq - 1);
    let mut checkpoint = None;
    let mut blocks = Vec::new();
    if through > 0 {
        let earlier = store.earlier_steering(&thread.thread_id, through)?;
        if !earlier.is_empty() {
            let mut content = String::from("## Protected Steering Notes\n");
            for (seq, notes) in earlier {
                for note in notes {
                    content.push_str(&format!("- [Turn #{seq}] {note}\n"));
                }
            }
            blocks.push(ContextBlock {
                id: "ollie_earlier_steering".into(),
                kind: "replay_handoff".into(),
                content,
            });
        }
        let last = store
            .latest_checkpoint(&thread.thread_id)?
            .filter(|cp| cp.through_seq <= through);
        let mut summary = last
            .as_ref()
            .map(|cp| cp.summary_markdown.clone())
            .unwrap_or_default();
        let after = last.as_ref().map_or(0, |cp| cp.through_seq);
        if through > after {
            summary.push('\n');
            summary.push_str(&store.cold_history(&thread.thread_id, through, after)?);
            // Keep a bounded, rolling digest; discard complete oldest lines.
            if summary.len() > 12000 {
                let offset = summary.len() - 12000;
                let start = summary.as_bytes()[offset..]
                    .iter()
                    .position(|&c| c == b'\n')
                    .map_or(0, |i| offset + i + 1);
                summary.drain(..start);
            }
        }
        let cp = ContextCheckpoint {
            checkpoint_id: format!("auto_{}", thread.thread_id),
            thread_id: thread.thread_id.clone(),
            through_seq: through,
            token_estimate: estimate_tokens(&summary),
            summary_markdown: summary,
            created_at: now_rfc3339(),
        };
        if through > after && before.is_none() {
            store.save_checkpoint(&cp)?;
        }
        checkpoint = Some(cp);
    }
    if let ContextPlan::ReplayFolded { system_handoff, .. } = compile_context_plan(
        thread,
        &thread.active_agent_id,
        &recent,
        checkpoint.as_ref(),
        &options,
    ) {
        if !system_handoff.trim().is_empty() {
            blocks.push(ContextBlock {
                id: "ollie_replay_handoff".into(),
                kind: "replay_handoff".into(),
                content: system_handoff,
            });
        }
    }
    Ok(blocks)
}
