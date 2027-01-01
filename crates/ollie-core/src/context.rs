//! Dual-Mode Context Engine: Native Session Resume vs. 3-Tier Folded Replay Handoff.
//!
//! When continuing on the same CLI agent with an intact history epoch, Ollie uses
//! [`ContextPlan::NativeResume`] for zero re-tokenization overhead. Whenever the user
//! switches agents, forks a thread, reverts history, or lacks a native session, Ollie
//! compiles a compact [`ContextPlan::ReplayFolded`] handoff with 3-tier compaction:
//! - Cold (L1): latest [`ContextCheckpoint`] summary + compact 1-line digests of older turns.
//! - Warm (L0): rule-based zero-cost folding of large fenced code blocks and long tool outputs
//!   while preserving file paths, decisions, and [`TurnArtifactFootprint`].
//! - Hot: verbatim recent turns (default last 4) + protected `steering_notes` that are never dropped.

use crate::types::{
    ContextCheckpoint, ContextExecutionMode, ThreadRecord, ToolCallKind, ToolCallRecord,
    TurnArtifactFootprint, TurnRecord, TurnStatus,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// Resulting execution plan for sending a prompt on a thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum ContextPlan {
    NativeResume {
        session_id: String,
    },
    ReplayFolded {
        system_handoff: String,
        turns_included: usize,
        checkpoint_used: bool,
        estimated_tokens: u64,
    },
}

impl ContextPlan {
    pub fn execution_mode(&self) -> ContextExecutionMode {
        match self {
            Self::NativeResume { .. } => ContextExecutionMode::NativeResume,
            Self::ReplayFolded { .. } => ContextExecutionMode::ReplayFolded,
        }
    }
}

/// Configuration knobs for compiling a [`ContextPlan`].
#[derive(Debug, Clone)]
pub struct ContextCompileOptions {
    /// Number of most recent turns kept verbatim in the Hot tier (default: 4).
    pub hot_turn_window: usize,
    /// Maximum number of turns in the Warm L0 tier before demoting older turns to Cold digests (default: 6).
    pub warm_turn_window: usize,
    /// Fenced code blocks strictly exceeding this many body lines are folded in Warm L0 (default: 12).
    pub max_warm_code_lines: usize,
    /// Tool output previews exceeding this many chars are truncated in Warm L0 (default: 280).
    pub max_warm_tool_output_chars: usize,
    /// Soft token budget for the compiled `system_handoff` (default: 12_000).
    pub max_handoff_tokens: u64,
    /// Optional project-level system prompt included at the top of a ReplayFolded handoff.
    pub project_system_prompt: Option<String>,
    /// Optional history epoch recorded when `thread.native_session_id` was established.
    /// If provided and different from `thread.history_epoch`, forces `ReplayFolded`.
    pub native_session_epoch: Option<i64>,
    /// Force `ReplayFolded` even if a matching native session exists.
    pub force_replay: bool,
}

impl Default for ContextCompileOptions {
    fn default() -> Self {
        Self {
            hot_turn_window: 4,
            warm_turn_window: 6,
            max_warm_code_lines: 12,
            max_warm_tool_output_chars: 280,
            max_handoff_tokens: 12_000,
            project_system_prompt: None,
            native_session_epoch: None,
            force_replay: false,
        }
    }
}

/// Decide between [`ContextPlan::NativeResume`] and [`ContextPlan::ReplayFolded`] and compile
/// the folded handoff payload when needed.
pub fn compile_context_plan(
    thread: &ThreadRecord,
    requested_agent_id: &str,
    turns: &[TurnRecord],
    latest_checkpoint: Option<&ContextCheckpoint>,
    options: &ContextCompileOptions,
) -> ContextPlan {
    let mut history: Vec<&TurnRecord> = turns
        .iter()
        .filter(|t| {
            matches!(
                t.status,
                TurnStatus::Completed | TurnStatus::Cancelled | TurnStatus::Failed
            ) || !t.assistant_text.trim().is_empty()
        })
        .collect();
    history.sort_by_key(|t| t.seq);

    if can_use_native_resume(thread, requested_agent_id, &history, options) {
        if let Some(session_id) = thread
            .native_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return ContextPlan::NativeResume {
                session_id: session_id.to_string(),
            };
        }
    }

    compile_replay_folded(&history, latest_checkpoint, options)
}

fn can_use_native_resume(
    thread: &ThreadRecord,
    requested_agent_id: &str,
    history: &[&TurnRecord],
    options: &ContextCompileOptions,
) -> bool {
    if options.force_replay {
        return false;
    }

    let has_session = thread
        .native_session_id
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    if !has_session {
        return false;
    }

    if thread.native_session_agent_id.as_deref() != Some(requested_agent_id) {
        return false;
    }

    if let Some(session_epoch) = options.native_session_epoch {
        if session_epoch != thread.history_epoch {
            return false;
        }
    }

    if let Some(last_completed) = history
        .iter()
        .rev()
        .find(|t| t.status == TurnStatus::Completed)
    {
        if last_completed.agent_id != requested_agent_id {
            return false;
        }
    }

    true
}

fn compile_replay_folded(
    history: &[&TurnRecord],
    latest_checkpoint: Option<&ContextCheckpoint>,
    options: &ContextCompileOptions,
) -> ContextPlan {
    let mut sections: Vec<String> = Vec::new();
    let mut checkpoint_used = false;

    if let Some(sys) = options
        .project_system_prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        sections.push(format!("## Project Instructions\n{sys}"));
    }

    // Collect protected steering notes across ALL historical turns so they are never dropped.
    let protected_steering: Vec<(i64, &str)> = history
        .iter()
        .flat_map(|turn| {
            turn.steering_notes
                .iter()
                .map(String::as_str)
                .map(str::trim)
                .filter(|n| !n.is_empty())
                .map(move |note| (turn.seq, note))
        })
        .collect();

    if !protected_steering.is_empty() {
        let mut block = String::from("## Protected Steering Notes (Must Preserve)\n");
        for (seq, note) in &protected_steering {
            block.push_str(&format!("- [Turn #{seq}] {note}\n"));
        }
        sections.push(block.trim_end().to_string());
    }

    let checkpoint_seq = match latest_checkpoint {
        Some(cp) if !cp.summary_markdown.trim().is_empty() => {
            checkpoint_used = true;
            sections.push(format!(
                "## Cold History Checkpoint (Through Turn #{})\n{}",
                cp.through_seq,
                cp.summary_markdown.trim()
            ));
            cp.through_seq
        }
        _ => 0,
    };

    let post_checkpoint: Vec<&TurnRecord> = history
        .iter()
        .copied()
        .filter(|t| t.seq > checkpoint_seq)
        .collect();

    if post_checkpoint.is_empty() {
        let handoff = sections.join("\n\n");
        let estimated_tokens = estimate_tokens(&handoff);
        return ContextPlan::ReplayFolded {
            system_handoff: handoff,
            turns_included: 0,
            checkpoint_used,
            estimated_tokens,
        };
    }

    let total = post_checkpoint.len();
    let hot_count = options.hot_turn_window.min(total);
    let hot_start = total - hot_count;
    let remaining_before_hot = hot_start;
    let warm_count = options.warm_turn_window.min(remaining_before_hot);
    let warm_start = hot_start - warm_count;

    let cold_turns = &post_checkpoint[..warm_start];
    let warm_turns = &post_checkpoint[warm_start..hot_start];
    let hot_turns = &post_checkpoint[hot_start..];

    let mut cold_entries: Vec<String> = cold_turns.iter().map(|t| format_cold_digest(t)).collect();
    let mut warm_entries: Vec<String> = warm_turns
        .iter()
        .map(|t| {
            format_warm_turn(
                t,
                options.max_warm_code_lines,
                options.max_warm_tool_output_chars,
            )
        })
        .collect();
    let hot_entries: Vec<String> = hot_turns.iter().map(|t| format_hot_turn(t)).collect();

    // Enforce soft token budget by demoting oldest Warm turns to Cold digests first.
    let mut demoted_idx = 0usize;
    while estimate_sections_tokens(&sections, &cold_entries, &warm_entries, &hot_entries)
        > options.max_handoff_tokens
        && !warm_entries.is_empty()
    {
        warm_entries.remove(0);
        if let Some(turn) = warm_turns.get(demoted_idx) {
            cold_entries.push(format_cold_digest(turn));
        }
        demoted_idx += 1;
    }

    // If still above budget, drop oldest Cold digests (never dropping protected steering or Hot turns).
    while estimate_sections_tokens(&sections, &cold_entries, &warm_entries, &hot_entries)
        > options.max_handoff_tokens
        && cold_entries.len() > 1
    {
        cold_entries.remove(0);
    }

    let turns_included = cold_entries.len() + warm_entries.len() + hot_entries.len();
    let system_handoff = assemble_handoff(&sections, &cold_entries, &warm_entries, &hot_entries);
    let estimated_tokens = estimate_tokens(&system_handoff);

    ContextPlan::ReplayFolded {
        system_handoff,
        turns_included,
        checkpoint_used,
        estimated_tokens,
    }
}

fn assemble_handoff(
    prefix_sections: &[String],
    cold_entries: &[String],
    warm_entries: &[String],
    hot_entries: &[String],
) -> String {
    let mut parts = prefix_sections.to_vec();

    if !cold_entries.is_empty() {
        parts.push(format!(
            "## Earlier Turn Digest (Cold L1)\n{}",
            cold_entries.join("\n")
        ));
    }

    if !warm_entries.is_empty() {
        parts.push(format!(
            "## Folded Recent History (Warm L0)\n{}",
            warm_entries.join("\n\n")
        ));
    }

    if !hot_entries.is_empty() {
        parts.push(format!(
            "## Recent Conversation (Hot Verbatim)\n{}",
            hot_entries.join("\n\n")
        ));
    }

    parts.join("\n\n")
}

fn estimate_sections_tokens(
    prefix_sections: &[String],
    cold_entries: &[String],
    warm_entries: &[String],
    hot_entries: &[String],
) -> u64 {
    let mut total = 0u64;
    for s in prefix_sections {
        total += estimate_tokens(s) + 4;
    }
    for s in cold_entries {
        total += estimate_tokens(s) + 2;
    }
    for s in warm_entries {
        total += estimate_tokens(s) + 4;
    }
    for s in hot_entries {
        total += estimate_tokens(s) + 4;
    }
    total
}

fn format_cold_digest(turn: &TurnRecord) -> String {
    let fp = turn
        .footprint
        .clone()
        .unwrap_or_else(|| extract_footprint(&turn.tool_calls, &turn.assistant_text));
    let prompt_brief = truncate_chars(collapse_whitespace(&turn.prompt).as_str(), 100);
    let mut extras = Vec::new();
    if !fp.files_modified.is_empty() {
        extras.push(format!("modified: {}", fp.files_modified.join(", ")));
    }
    if !fp.files_read.is_empty() {
        extras.push(format!("read: {}", fp.files_read.join(", ")));
    }
    if !fp.commands_run.is_empty() {
        extras.push(format!("cmds: {}", fp.commands_run.join("; ")));
    }
    let extra_str = if extras.is_empty() {
        String::new()
    } else {
        format!(" [{}]", extras.join(" | "))
    };
    let summary = if fp.summary.is_empty() {
        "(no assistant summary)".to_string()
    } else {
        fp.summary
    };
    format!(
        "- Turn #{} ({}): User: \"{}\" -> {}{}",
        turn.seq, turn.agent_id, prompt_brief, summary, extra_str
    )
}

fn format_warm_turn(
    turn: &TurnRecord,
    max_code_lines: usize,
    max_tool_output_chars: usize,
) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "### Turn #{} [agent: {}, status: {:?}]\n",
        turn.seq, turn.agent_id, turn.status
    ));

    let folded_prompt = fold_fenced_code_blocks(turn.prompt.trim(), max_code_lines);
    out.push_str(&format!("**User:** {folded_prompt}\n"));

    if !turn.steering_notes.is_empty() {
        for note in &turn.steering_notes {
            let trimmed = note.trim();
            if !trimmed.is_empty() {
                out.push_str(&format!("**Steering:** {trimmed}\n"));
            }
        }
    }

    let fp = turn
        .footprint
        .clone()
        .unwrap_or_else(|| extract_footprint(&turn.tool_calls, &turn.assistant_text));
    if !fp.files_read.is_empty() || !fp.files_modified.is_empty() || !fp.commands_run.is_empty() {
        out.push_str("**Artifacts:** ");
        let mut bits = Vec::new();
        if !fp.files_modified.is_empty() {
            bits.push(format!("modified=[{}]", fp.files_modified.join(", ")));
        }
        if !fp.files_read.is_empty() {
            bits.push(format!("read=[{}]", fp.files_read.join(", ")));
        }
        if !fp.commands_run.is_empty() {
            bits.push(format!("commands=[{}]", fp.commands_run.join("; ")));
        }
        out.push_str(&bits.join(" "));
        out.push('\n');
    }

    if !turn.tool_calls.is_empty() {
        out.push_str("**Tools:**\n");
        for tc in &turn.tool_calls {
            let preview = fold_tool_output(&tc.output_preview, max_tool_output_chars);
            if preview.is_empty() {
                out.push_str(&format!(
                    "- `{}` ({:?}): {}\n",
                    tc.name, tc.status, tc.input_summary
                ));
            } else {
                out.push_str(&format!(
                    "- `{}` ({:?}): {} => {}\n",
                    tc.name, tc.status, tc.input_summary, preview
                ));
            }
        }
    }

    let folded_assistant = fold_fenced_code_blocks(turn.assistant_text.trim(), max_code_lines);
    if !folded_assistant.is_empty() {
        out.push_str(&format!("**Assistant:** {folded_assistant}"));
    }

    out.trim_end().to_string()
}

fn format_hot_turn(turn: &TurnRecord) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "### Turn #{} [agent: {}, status: {:?}]\n",
        turn.seq, turn.agent_id, turn.status
    ));
    out.push_str(&format!("**User:** {}\n", turn.prompt.trim()));
    if let Some(metadata) = crate::attachments::handoff_metadata(&turn.attachments) {
        out.push_str(&format!("**Attachments:** {metadata}\n"));
    }

    if !turn.steering_notes.is_empty() {
        for note in &turn.steering_notes {
            let trimmed = note.trim();
            if !trimmed.is_empty() {
                out.push_str(&format!("**Steering:** {trimmed}\n"));
            }
        }
    }

    if !turn.tool_calls.is_empty() {
        out.push_str("**Tools:**\n");
        for tc in &turn.tool_calls {
            let preview = fold_tool_output(&tc.output_preview, 800);
            if preview.is_empty() {
                out.push_str(&format!(
                    "- `{}` ({:?}): {}\n",
                    tc.name, tc.status, tc.input_summary
                ));
            } else {
                out.push_str(&format!(
                    "- `{}` ({:?}): {} => {}\n",
                    tc.name, tc.status, tc.input_summary, preview
                ));
            }
        }
    }

    if !turn.assistant_text.trim().is_empty() {
        out.push_str(&format!("**Assistant:** {}", turn.assistant_text.trim()));
    }

    out.trim_end().to_string()
}

/// Rule-based zero-cost L0 folding of fenced code blocks strictly exceeding `max_lines` body lines.
///
/// Replaces large code blocks with `[code block omitted: N lines, lang]` (or
/// `[code block omitted: N lines]` when no language tag is present).
pub fn fold_fenced_code_blocks(text: &str, max_lines: usize) -> String {
    let mut result = String::with_capacity(text.len());
    let mut in_fence = false;
    let mut fence_marker = String::new();
    let mut fence_lang = String::new();
    let mut fence_opening_line = String::new();
    let mut body_lines: Vec<&str> = Vec::new();

    for line in text.split('\n') {
        let trimmed = line.trim_start();
        if !in_fence {
            if let Some((marker, lang)) = parse_fence_open(trimmed) {
                in_fence = true;
                fence_marker = marker;
                fence_lang = lang;
                fence_opening_line = line.to_string();
                body_lines.clear();
            } else {
                if !result.is_empty() {
                    result.push('\n');
                }
                result.push_str(line);
            }
        } else if is_fence_close(trimmed, &fence_marker) {
            if !result.is_empty() {
                result.push('\n');
            }
            if body_lines.len() > max_lines {
                let placeholder = if fence_lang.is_empty() {
                    format!("[code block omitted: {} lines]", body_lines.len())
                } else {
                    format!(
                        "[code block omitted: {} lines, {}]",
                        body_lines.len(),
                        fence_lang
                    )
                };
                result.push_str(&placeholder);
            } else {
                result.push_str(&fence_opening_line);
                for b in &body_lines {
                    result.push('\n');
                    result.push_str(b);
                }
                result.push('\n');
                result.push_str(line);
            }
            in_fence = false;
            body_lines.clear();
        } else {
            body_lines.push(line);
        }
    }

    // Handle unclosed fence gracefully.
    if in_fence {
        if !result.is_empty() {
            result.push('\n');
        }
        if body_lines.len() > max_lines {
            let placeholder = if fence_lang.is_empty() {
                format!("[code block omitted: {} lines]", body_lines.len())
            } else {
                format!(
                    "[code block omitted: {} lines, {}]",
                    body_lines.len(),
                    fence_lang
                )
            };
            result.push_str(&placeholder);
        } else {
            result.push_str(&fence_opening_line);
            for b in &body_lines {
                result.push('\n');
                result.push_str(b);
            }
        }
    }

    result
}

fn parse_fence_open(trimmed: &str) -> Option<(String, String)> {
    let ch = trimmed.chars().next()?;
    if ch != '`' && ch != '~' {
        return None;
    }
    let count = trimmed.chars().take_while(|&c| c == ch).count();
    if count < 3 {
        return None;
    }
    let rest = trimmed[count..].trim();
    // Backtick info strings cannot contain backticks per CommonMark.
    if ch == '`' && rest.contains('`') {
        return None;
    }
    let lang = rest
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .to_string();
    Some((ch.to_string().repeat(count), lang))
}

fn is_fence_close(trimmed: &str, marker: &str) -> bool {
    let Some(ch) = marker.chars().next() else {
        return false;
    };
    let count = trimmed.chars().take_while(|&c| c == ch).count();
    count >= marker.len() && trimmed[count..].trim().is_empty()
}

fn fold_tool_output(output: &str, max_chars: usize) -> String {
    let trimmed = output.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let char_count = trimmed.chars().count();
    if char_count <= max_chars {
        return collapse_whitespace(trimmed);
    }
    let kept: String = trimmed.chars().take(max_chars).collect();
    let omitted = char_count - max_chars;
    format!(
        "{}... [tool output omitted: {} chars]",
        collapse_whitespace(&kept),
        omitted
    )
}

/// Extract a structured [`TurnArtifactFootprint`] from tool calls and assistant text.
pub fn extract_footprint(
    tool_calls: &[ToolCallRecord],
    assistant_text: &str,
) -> TurnArtifactFootprint {
    let mut files_read = Vec::new();
    let mut seen_read = HashSet::new();
    let mut files_modified = Vec::new();
    let mut seen_modified = HashSet::new();
    let mut commands_run = Vec::new();
    let mut seen_cmds = HashSet::new();

    for tc in tool_calls {
        let lower_name = tc.name.to_ascii_lowercase();
        let effective_kind = match tc.kind {
            ToolCallKind::Other => {
                if lower_name.contains("read")
                    || lower_name.contains("view")
                    || lower_name.contains("cat")
                {
                    ToolCallKind::Read
                } else if lower_name.contains("edit")
                    || lower_name.contains("write")
                    || lower_name.contains("patch")
                {
                    ToolCallKind::Edit
                } else if lower_name.contains("shell")
                    || lower_name.contains("bash")
                    || lower_name.contains("exec")
                    || lower_name.contains("command")
                {
                    ToolCallKind::Shell
                } else {
                    ToolCallKind::Other
                }
            }
            other => other,
        };

        match effective_kind {
            ToolCallKind::Read => {
                for path in extract_paths_from_summary(&tc.input_summary) {
                    if seen_read.insert(path.clone()) {
                        files_read.push(path);
                    }
                }
            }
            ToolCallKind::Edit => {
                for path in extract_paths_from_summary(&tc.input_summary) {
                    if seen_modified.insert(path.clone()) {
                        files_modified.push(path);
                    }
                }
            }
            ToolCallKind::Shell => {
                let cmd = truncate_chars(collapse_whitespace(&tc.input_summary).as_str(), 120);
                if !cmd.is_empty() && seen_cmds.insert(cmd.clone()) {
                    commands_run.push(cmd);
                }
            }
            _ => {}
        }
    }

    let summary = extract_one_line_summary(assistant_text, &files_modified, &commands_run);

    TurnArtifactFootprint {
        builtin_meter: None,
        builtin_context: None,
        files_read,
        files_modified,
        commands_run,
        summary,
    }
}

fn extract_paths_from_summary(summary: &str) -> Vec<String> {
    let trimmed = summary.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    // If the summary itself looks like a direct file path without spaces, return it directly.
    if !trimmed.contains(' ') && looks_like_path(trimmed) {
        return vec![clean_path_token(trimmed)];
    }

    let mut out = Vec::new();
    for raw_tok in trimmed.split_whitespace() {
        let tok = clean_path_token(raw_tok);
        if looks_like_path(&tok) {
            out.push(tok);
        }
    }

    if out.is_empty() && !trimmed.contains('\n') && trimmed.len() <= 160 {
        out.push(clean_path_token(trimmed));
    }
    out
}

fn clean_path_token(tok: &str) -> String {
    let mut s = tok.trim_matches(|c: char| {
        matches!(c, '"' | '\'' | '`' | ',' | ';' | '(' | ')' | '[' | ']' | '<' | '>')
    });
    if let Some((_, rhs)) = s.split_once('=') {
        if !rhs.is_empty() {
            s = rhs.trim_matches(|c: char| matches!(c, '"' | '\'' | '`'));
        }
    }
    s.to_string()
}

fn looks_like_path(tok: &str) -> bool {
    if tok.is_empty() || tok.starts_with("http://") || tok.starts_with("https://") {
        return false;
    }
    if tok.contains('/') || tok.contains('\\') {
        return true;
    }
    if let Some((_, ext)) = tok.rsplit_once('.') {
        let ext_len = ext.len();
        return (1..=6).contains(&ext_len)
            && ext.chars().all(|c| c.is_ascii_alphanumeric())
            && !tok.starts_with('.');
    }
    false
}

fn extract_one_line_summary(
    assistant_text: &str,
    files_modified: &[String],
    commands_run: &[String],
) -> String {
    let mut in_fence = false;
    for line in assistant_text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence || trimmed.is_empty() {
            continue;
        }
        let cleaned = trimmed
            .trim_start_matches(['#', '-', '*', '>', ' '])
            .trim();
        if !cleaned.is_empty() {
            return truncate_chars(&collapse_whitespace(cleaned), 160);
        }
    }

    if !files_modified.is_empty() {
        return format!("Modified {}", files_modified.join(", "));
    }
    if !commands_run.is_empty() {
        return format!("Ran {}", commands_run[0]);
    }
    String::new()
}

/// Derive a concise, clean thread title from an initial user prompt.
pub fn build_heuristic_title(prompt: &str) -> String {
    let mut first_line = String::new();
    let mut in_fence = false;
    for line in prompt.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence || trimmed.is_empty() {
            continue;
        }
        let cleaned = trimmed
            .trim_start_matches(['#', '-', '*', '>', ' ', '\t'])
            .trim();
        if !cleaned.is_empty() {
            first_line = collapse_whitespace(cleaned);
            break;
        }
    }

    if first_line.is_empty() {
        return "New Thread".to_string();
    }

    // Prefer stopping at a natural sentence boundary if reasonably early.
    let candidate = first_line
        .split(['\n', '。', '！', '？'])
        .next()
        .unwrap_or(&first_line)
        .trim();
    let candidate = if candidate.is_empty() {
        first_line.as_str()
    } else {
        candidate
    };

    const MAX_TITLE_CHARS: usize = 52;
    let char_count = candidate.chars().count();
    let title = if char_count <= MAX_TITLE_CHARS {
        candidate.to_string()
    } else {
        let truncated: String = candidate.chars().take(MAX_TITLE_CHARS - 1).collect();
        format!("{}…", truncated.trim_end())
    };

    let final_title = title.trim_matches(|c: char| matches!(c, ':' | ';' | ',' | ' '));
    if final_title.is_empty() {
        "New Thread".to_string()
    } else {
        final_title.to_string()
    }
}

/// Fast, CJK-aware token count heuristic.
pub fn estimate_tokens(text: &str) -> u64 {
    if text.is_empty() {
        return 0;
    }
    let mut cjk_chars = 0u64;
    let mut other_chars = 0u64;
    for ch in text.chars() {
        if is_cjk(ch) {
            cjk_chars += 1;
        } else {
            other_chars += 1;
        }
    }
    (cjk_chars + other_chars.div_ceil(4)).max(1)
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3000..=0x30FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0xFF00..=0xFFEF
    )
}

fn collapse_whitespace(input: &str) -> String {
    input.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    let count = input.chars().count();
    if count <= max_chars {
        return input.to_string();
    }
    let kept: String = input.chars().take(max_chars.saturating_sub(1)).collect();
    format!("{kept}…")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{AgentExecutionMode, ThreadStatus, ToolCallStatus};

    fn make_thread(
        agent_id: &str,
        native_session_id: Option<&str>,
        native_session_agent_id: Option<&str>,
        history_epoch: i64,
    ) -> ThreadRecord {
        ThreadRecord {
            thread_id: "thr_1".to_string(),
            project_id: Some("proj_1".to_string()),
            title: "Test Thread".to_string(),
            status: ThreadStatus::Idle,
            active_agent_id: agent_id.to_string(),
            active_model_id: None,
            reasoning_effort: None,
            inference_speed: None,
            execution_mode: AgentExecutionMode::Supervised,
            native_session_id: native_session_id.map(str::to_string),
            native_session_agent_id: native_session_agent_id.map(str::to_string),
            history_epoch,
            pinned: false,
            archived: false,
            worktree_path: None,
            worktree_branch: None,
            total_input_tokens: 0,
            total_output_tokens: 0,
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
        }
    }

    fn make_turn(seq: i64, agent_id: &str, prompt: &str, assistant: &str) -> TurnRecord {
        TurnRecord {
            review_of_seq: None,
            handoff_from_agent_id: None,
            turn_id: format!("turn_{seq}"),
            thread_id: "thr_1".to_string(),
            seq,
            agent_id: agent_id.to_string(),
            model_id: None,
            requested_model_id: None,
            reasoning_effort: None,
            inference_speed: None,
            execution_mode: AgentExecutionMode::Supervised,
            prompt: prompt.to_string(),
            attachments: vec![],
            steering_notes: vec![],
            assistant_text: assistant.to_string(),
            reasoning_text: String::new(),
            tool_calls: vec![],
            plan_items: vec![],
            status: TurnStatus::Completed,
            error_message: None,
            pre_snapshot_ref: None,
            post_snapshot_ref: None,
            footprint: None,
            usage: None,
            context_mode: ContextExecutionMode::NativeResume,
            started_at: "2026-01-01T00:00:00Z".to_string(),
            completed_at: Some("2026-01-01T00:00:10Z".to_string()),
        }
    }

    #[test]
    fn native_resume_when_session_matches_and_epoch_intact() {
        let thread = make_thread("codex", Some("sess_abc"), Some("codex"), 2);
        let turns = vec![make_turn(1, "codex", "hi", "hello")];
        let opts = ContextCompileOptions {
            native_session_epoch: Some(2),
            ..Default::default()
        };

        let plan = compile_context_plan(&thread, "codex", &turns, None, &opts);
        assert_eq!(
            plan,
            ContextPlan::NativeResume {
                session_id: "sess_abc".to_string()
            }
        );
        assert_eq!(plan.execution_mode(), ContextExecutionMode::NativeResume);
    }

    #[test]
    fn switches_to_replay_folded_on_agent_switch_or_epoch_change() {
        let thread = make_thread("codex", Some("sess_abc"), Some("codex"), 3);
        let turns = vec![make_turn(1, "codex", "implement auth", "done")];

        // Agent switch -> ReplayFolded
        let switched = compile_context_plan(
            &thread,
            "claude",
            &turns,
            None,
            &ContextCompileOptions::default(),
        );
        assert_eq!(switched.execution_mode(), ContextExecutionMode::ReplayFolded);

        // Epoch mismatch -> ReplayFolded
        let stale_epoch = compile_context_plan(
            &thread,
            "codex",
            &turns,
            None,
            &ContextCompileOptions {
                native_session_epoch: Some(2),
                ..Default::default()
            },
        );
        assert_eq!(
            stale_epoch.execution_mode(),
            ContextExecutionMode::ReplayFolded
        );
    }

    #[test]
    fn replay_folded_applies_l0_code_folding_checkpoint_and_preserves_steering() {
        let thread = make_thread("claude", None, None, 1);

        let large_code = (1..=20)
            .map(|i| format!("let line_{i} = {i};"))
            .collect::<Vec<_>>()
            .join("\n");

        let mut turns = Vec::new();
        for seq in 1..=8 {
            let mut t = make_turn(
                seq,
                "codex",
                &format!("Task {seq}"),
                &format!("Completed task {seq}.\n```rust\n{large_code}\n```"),
            );
            if seq == 1 {
                t.steering_notes
                    .push("NEVER touch production migrations".to_string());
            }
            if seq == 4 {
                t.tool_calls.push(ToolCallRecord {
                    parent_call_id: None,
                    call_id: "c1".to_string(),
                    name: "edit_file".to_string(),
                    kind: ToolCallKind::Edit,
                    input_summary: "crates/ollie-core/src/context.rs".to_string(),
                    output_preview: "x".repeat(400),
                    status: ToolCallStatus::Completed,
                    started_at: "2026-01-01T00:00:00Z".to_string(),
                    completed_at: Some("2026-01-01T00:00:01Z".to_string()),
                });
            }
            turns.push(t);
        }

        let checkpoint = ContextCheckpoint {
            checkpoint_id: "cp_1".to_string(),
            thread_id: "thr_1".to_string(),
            through_seq: 2,
            summary_markdown: "Initial bootstrap completed cleanly.".to_string(),
            token_estimate: 20,
            created_at: "2026-01-01T00:00:00Z".to_string(),
        };

        let opts = ContextCompileOptions {
            hot_turn_window: 4,
            warm_turn_window: 6,
            max_warm_code_lines: 12,
            max_warm_tool_output_chars: 100,
            ..Default::default()
        };

        let plan = compile_context_plan(&thread, "claude", &turns, Some(&checkpoint), &opts);
        match plan {
            ContextPlan::ReplayFolded {
                system_handoff,
                turns_included,
                checkpoint_used,
                estimated_tokens,
            } => {
                assert!(checkpoint_used);
                assert_eq!(turns_included, 6); // turns 3..=8 after checkpoint through_seq=2
                assert!(estimated_tokens > 0);
                // Steering note from checkpointed turn 1 MUST survive!
                assert!(system_handoff.contains("NEVER touch production migrations"));
                // Checkpoint summary included
                assert!(system_handoff.contains("Initial bootstrap completed cleanly."));
                // Warm turns (3, 4) had their 20-line code blocks folded
                assert!(system_handoff.contains("[code block omitted: 20 lines, rust]"));
                // Warm tool output was folded while preserving edited file path
                assert!(system_handoff.contains("crates/ollie-core/src/context.rs"));
                assert!(system_handoff.contains("[tool output omitted:"));
                // Hot turns (5..=8) kept verbatim code lines
                assert!(system_handoff.contains("let line_20 = 20;"));
            }
            other => panic!("expected ReplayFolded, got {other:?}"),
        }
    }

    #[test]
    fn extract_footprint_collects_files_commands_and_summary() {
        let calls = vec![
            ToolCallRecord {
                parent_call_id: None,
                call_id: "1".to_string(),
                name: "read_file".to_string(),
                kind: ToolCallKind::Read,
                input_summary: "src/main.rs".to_string(),
                output_preview: String::new(),
                status: ToolCallStatus::Completed,
                started_at: String::new(),
                completed_at: None,
            },
            ToolCallRecord {
                parent_call_id: None,
                call_id: "2".to_string(),
                name: "edit_file".to_string(),
                kind: ToolCallKind::Edit,
                input_summary: "path=crates/ollie-core/src/lib.rs".to_string(),
                output_preview: String::new(),
                status: ToolCallStatus::Completed,
                started_at: String::new(),
                completed_at: None,
            },
            ToolCallRecord {
                parent_call_id: None,
                call_id: "3".to_string(),
                name: "bash".to_string(),
                kind: ToolCallKind::Shell,
                input_summary: "cargo test -p ollie-core".to_string(),
                output_preview: String::new(),
                status: ToolCallStatus::Completed,
                started_at: String::new(),
                completed_at: None,
            },
        ];

        let fp = extract_footprint(&calls, "## Done\nUpdated core library exports and verified tests.");
        assert_eq!(fp.files_read, vec!["src/main.rs"]);
        assert_eq!(fp.files_modified, vec!["crates/ollie-core/src/lib.rs"]);
        assert_eq!(fp.commands_run, vec!["cargo test -p ollie-core"]);
        assert_eq!(fp.summary, "Done");
    }

    #[test]
    fn heuristic_title_and_token_estimation_handle_english_and_chinese() {
        assert_eq!(
            build_heuristic_title("# 修复 SQLite FTS5 搜索中文问题。\n更多细节"),
            "修复 SQLite FTS5 搜索中文问题"
        );
        assert_eq!(build_heuristic_title("   \n\n  "), "New Thread");
        assert!(estimate_tokens("hello world") >= 2);
        assert!(estimate_tokens("中文测试数据") >= 6);
        assert_eq!(estimate_tokens(""), 0);
    }

    #[test]
    fn execution_mode_clamping_enforces_strict_ordering() {
        assert_eq!(
            AgentExecutionMode::Auto.clamp_to_ceiling(Some(AgentExecutionMode::Supervised)),
            AgentExecutionMode::Supervised
        );
        assert_eq!(
            AgentExecutionMode::Plan.clamp_to_ceiling(Some(AgentExecutionMode::AcceptEdits)),
            AgentExecutionMode::Plan
        );
        assert_eq!(
            AgentExecutionMode::Auto.clamp_to_ceiling(None),
            AgentExecutionMode::Auto
        );
        assert_eq!(
            AgentExecutionMode::parse_flexible("read-only"),
            AgentExecutionMode::Plan
        );
        assert_eq!(
            AgentExecutionMode::parse_flexible("workspace-write"),
            AgentExecutionMode::AcceptEdits
        );
        assert_eq!(
            AgentExecutionMode::parse_flexible("yolo"),
            AgentExecutionMode::Auto
        );
    }

    #[test]
    fn code_folding_preserves_small_blocks_and_budget_preserves_steering() {
        let small = "Intro\n```ts\nconst a = 1;\nconst b = 2;\n```\nOutro";
        assert_eq!(fold_fenced_code_blocks(small, 5), small);

        let no_lang_big = format!(
            "Before\n```\n{}\n```\nAfter",
            (1..=15).map(|i| format!("row {i}")).collect::<Vec<_>>().join("\n")
        );
        let folded = fold_fenced_code_blocks(&no_lang_big, 10);
        assert!(folded.contains("[code block omitted: 15 lines]"));
        assert!(folded.contains("Before"));
        assert!(folded.contains("After"));

        // Tight token budget demotes warm turns to cold digests while keeping steering & hot turn.
        let thread = make_thread("codex", None, None, 0);
        let mut turns = Vec::new();
        for seq in 1..=12 {
            let mut t = make_turn(
                seq,
                "codex",
                &format!("Implement feature {seq} with detailed specification"),
                &format!("Detailed explanation for turn {seq}: {}", "abcde ".repeat(80)),
            );
            if seq == 2 {
                t.steering_notes
                    .push("CRITICAL: keep zero-copy snapshot invariants".to_string());
            }
            turns.push(t);
        }

        let plan = compile_context_plan(
            &thread,
            "codex",
            &turns,
            None,
            &ContextCompileOptions {
                hot_turn_window: 2,
                warm_turn_window: 6,
                max_handoff_tokens: 400,
                ..Default::default()
            },
        );
        match plan {
            ContextPlan::ReplayFolded { system_handoff, .. } => {
                assert!(system_handoff.contains("CRITICAL: keep zero-copy snapshot invariants"));
                assert!(system_handoff.contains("Turn #12"));
            }
            other => panic!("expected ReplayFolded, got {other:?}"),
        }
    }
}
