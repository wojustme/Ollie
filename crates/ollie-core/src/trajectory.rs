//! Structured per-turn execution trajectory model and legacy fallback synthesis.
//!
//! Each turn persists an ordered spine of `TrajectoryStep` entries alongside its
//! regular columns (`turns.trajectory_json`). Tool steps reference `ToolCallRecord`
//! by `call_id` (zero duplication), and user steps reference `TurnRecord.prompt`.

use crate::types::{
    AgentExecutionMode, AttachmentRef, ContextExecutionMode, TokenUsage, ToolCallRecord,
    ToolCallStatus, TurnStatus,
};
use chrono::DateTime;
use serde::{Deserialize, Serialize};

/// Maximum UTF-8 bytes stored in a single system/context detail payload.
pub const MAX_TRAJECTORY_DETAIL_BYTES: usize = 16 * 1024;

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SystemStepKind {
    InitialPrompt,
    PromptUpdated,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContextStepKind {
    PolicyChanged,
    ModelChanged,
    Environment,
    Skill,
    Note,
    Attachment,
    Steering,
    Compaction,
    Approval,
    Question,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssistantStepPhase {
    Reasoning,
    Text,
}

/// Structured snapshot of one Built-in LLM API request/response cycle.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCallStep {
    pub id: String,
    pub step: u32,
    pub model: String,
    pub protocol: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_names: Vec<String>,
    #[serde(default)]
    pub has_image: bool,
    #[serde(default)]
    pub message_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default)]
    pub estimated_tokens: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub returned_tools: Vec<String>,
    #[serde(default)]
    pub is_error: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_preview: Option<String>,
    pub started_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
}

/// Ordered execution event within a single turn.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TrajectoryStep {
    #[serde(rename_all = "camelCase")]
    System {
        id: String,
        event: SystemStepKind,
        summary: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
        timestamp: String,
    },
    #[serde(rename_all = "camelCase")]
    Context {
        id: String,
        event: ContextStepKind,
        summary: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
        timestamp: String,
    },
    #[serde(rename_all = "camelCase")]
    User { id: String, timestamp: String },
    ModelCall(Box<ModelCallStep>),
    #[serde(rename_all = "camelCase")]
    Assistant {
        id: String,
        phase: AssistantStepPhase,
        text: String,
        started_at: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        completed_at: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Tool { call_id: String },
}

/// Read-only projection of a single turn for Trajectory View.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrajectoryTurn {
    pub turn_id: String,
    pub seq: i64,
    pub agent_id: String,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    pub execution_mode: AgentExecutionMode,
    pub status: TurnStatus,
    pub error_message: Option<String>,
    pub prompt: String,
    pub attachments: Vec<AttachmentRef>,
    pub steering_notes: Vec<String>,
    pub tool_calls: Vec<ToolCallRecord>,
    pub usage: Option<TokenUsage>,
    pub context_mode: ContextExecutionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_of_seq: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_from_agent_id: Option<String>,
    pub has_snapshot: bool,
    pub started_at: String,
    pub completed_at: Option<String>,
    pub steps: Vec<TrajectoryStep>,
}

/// Aggregated thread-level trajectory metrics shown in the sticky top bar.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTrajectorySummary {
    pub active_duration_ms: u64,
    pub turn_count: usize,
    pub call_count: usize,
    pub sub_call_count: usize,
    pub model_steps: usize,
    pub error_count: usize,
    pub total_input_tokens: u64,
    pub total_output_tokens: u64,
    pub total_cache_read_tokens: u64,
}

/// Complete trajectory payload returned by `get_thread_trajectory`.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTrajectoryResponse {
    pub thread_id: String,
    pub summary: ThreadTrajectorySummary,
    pub turns: Vec<TrajectoryTurn>,
}

/// Bounded detail page plus full-thread counters, read from one WAL snapshot.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTrajectoryPage {
    #[serde(flatten)]
    pub trajectory: ThreadTrajectoryResponse,
    pub has_more: bool,
    pub history_epoch: i64,
}

/// Truncate UTF-8 text cleanly to at most `max_bytes`, appending an ellipsis marker.
pub fn bound_trajectory_text(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let suffix = "\n… [truncated]";
    let budget = max_bytes.saturating_sub(suffix.len());
    let mut end = budget.min(input.len());
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = String::with_capacity(end + suffix.len());
    out.push_str(&input[..end]);
    out.push_str(suffix);
    out
}

/// Compute non-negative elapsed milliseconds between two RFC3339 timestamps.
pub fn duration_ms_between(started_at: &str, completed_at: Option<&str>) -> u64 {
    let Some(end_raw) = completed_at else {
        return 0;
    };
    let (Ok(start), Ok(end)) = (
        DateTime::parse_from_rfc3339(started_at),
        DateTime::parse_from_rfc3339(end_raw),
    ) else {
        return 0;
    };
    (end - start).num_milliseconds().max(0) as u64
}

/// Context from the preceding turn used for legacy fallback synthesis.
#[derive(Debug, Clone, Default)]
pub struct PrevTurnSnapshot {
    pub agent_id: String,
    pub model_id: Option<String>,
    pub execution_mode: AgentExecutionMode,
}

/// Input slice needed to synthesize a fallback trajectory for historical turns
/// created before `turns.trajectory_json` existed.
pub struct LegacyTurnSource<'a> {
    pub turn_id: &'a str,
    pub seq: i64,
    pub agent_id: &'a str,
    pub model_id: Option<&'a str>,
    pub execution_mode: AgentExecutionMode,
    pub context_mode: ContextExecutionMode,
    pub handoff_from_agent_id: Option<&'a str>,
    pub prompt: &'a str,
    pub attachments: &'a [AttachmentRef],
    pub steering_notes: &'a [String],
    pub reasoning_text: &'a str,
    pub assistant_text: &'a str,
    pub tool_calls: &'a [ToolCallRecord],
    pub started_at: &'a str,
    pub completed_at: Option<&'a str>,
    pub project_system_prompt: Option<&'a str>,
}

/// Deterministically synthesize a chronological trajectory for legacy turns that
/// have an empty `trajectory_json`.
pub fn synthesize_fallback_steps(
    src: &LegacyTurnSource<'_>,
    prev: Option<&PrevTurnSnapshot>,
) -> Vec<TrajectoryStep> {
    let mut steps = Vec::new();
    let ts = src.started_at.to_string();

    if src.seq == 1 {
        if let Some(sys) = src
            .project_system_prompt
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            steps.push(TrajectoryStep::System {
                id: format!("{}:sys:init", src.turn_id),
                event: SystemStepKind::InitialPrompt,
                summary: "初始系统提示词".to_string(),
                detail: Some(bound_trajectory_text(sys, MAX_TRAJECTORY_DETAIL_BYTES)),
                timestamp: ts.clone(),
            });
        }
    }

    if let Some(prev) = prev {
        if prev.execution_mode != src.execution_mode {
            steps.push(TrajectoryStep::Context {
                id: format!("{}:ctx:policy", src.turn_id),
                event: ContextStepKind::PolicyChanged,
                summary: format!(
                    "The user changed the execution mode from \"{}\" to \"{}\".",
                    prev.execution_mode.as_str(),
                    src.execution_mode.as_str()
                ),
                detail: None,
                timestamp: ts.clone(),
            });
        }
        let prev_model = prev.model_id.as_deref().unwrap_or("");
        let curr_model = src.model_id.unwrap_or("");
        if prev.agent_id != src.agent_id || prev_model != curr_model {
            let from_desc = if prev_model.is_empty() {
                prev.agent_id.clone()
            } else {
                format!("{}/{}", prev.agent_id, prev_model)
            };
            let to_desc = if curr_model.is_empty() {
                src.agent_id.to_string()
            } else {
                format!("{}/{}", src.agent_id, curr_model)
            };
            steps.push(TrajectoryStep::Context {
                id: format!("{}:ctx:model", src.turn_id),
                event: ContextStepKind::ModelChanged,
                summary: format!(
                    "[model changed: previous turns used {}; this turn continues with {}]",
                    from_desc, to_desc
                ),
                detail: None,
                timestamp: ts.clone(),
            });
        }
    } else if let Some(from) = src.handoff_from_agent_id {
        steps.push(TrajectoryStep::Context {
            id: format!("{}:ctx:handoff", src.turn_id),
            event: ContextStepKind::ModelChanged,
            summary: format!("[agent handoff: from {} to {}]", from, src.agent_id),
            detail: None,
            timestamp: ts.clone(),
        });
    }

    if src.seq > 1 && src.context_mode == ContextExecutionMode::ReplayFolded {
        steps.push(TrajectoryStep::Context {
            id: format!("{}:ctx:replay", src.turn_id),
            event: ContextStepKind::Compaction,
            summary: "Context restored via folded history replay (ReplayFolded).".to_string(),
            detail: None,
            timestamp: ts.clone(),
        });
    }

    if !src.prompt.is_empty() || !src.attachments.is_empty() {
        steps.push(TrajectoryStep::User {
            id: format!("{}:usr", src.turn_id),
            timestamp: ts.clone(),
        });
    }

    if !src.attachments.is_empty() {
        let names = src
            .attachments
            .iter()
            .map(|a| a.name.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        steps.push(TrajectoryStep::Context {
            id: format!("{}:ctx:att", src.turn_id),
            event: ContextStepKind::Attachment,
            summary: format!("Attached {} file(s): {}", src.attachments.len(), names),
            detail: Some(names),
            timestamp: ts.clone(),
        });
    }

    for (idx, note) in src.steering_notes.iter().enumerate() {
        if !note.trim().is_empty() {
            steps.push(TrajectoryStep::Context {
                id: format!("{}:ctx:steer:{idx}", src.turn_id),
                event: ContextStepKind::Steering,
                summary: format!("[steering] {}", note.trim()),
                detail: Some(bound_trajectory_text(note, MAX_TRAJECTORY_DETAIL_BYTES)),
                timestamp: ts.clone(),
            });
        }
    }

    if !src.reasoning_text.trim().is_empty() {
        steps.push(TrajectoryStep::Assistant {
            id: format!("{}:ast:reasoning", src.turn_id),
            phase: AssistantStepPhase::Reasoning,
            text: src.reasoning_text.to_string(),
            started_at: ts.clone(),
            completed_at: src.completed_at.map(str::to_string),
        });
    }

    for call in src.tool_calls {
        steps.push(TrajectoryStep::Tool {
            call_id: call.call_id.clone(),
        });
    }

    if !src.assistant_text.trim().is_empty() {
        steps.push(TrajectoryStep::Assistant {
            id: format!("{}:ast:text", src.turn_id),
            phase: AssistantStepPhase::Text,
            text: src.assistant_text.to_string(),
            started_at: src
                .tool_calls
                .last()
                .and_then(|c| c.completed_at.clone())
                .unwrap_or_else(|| ts.clone()),
            completed_at: src.completed_at.map(str::to_string),
        });
    }

    steps
}

/// Summarize metrics across a sequence of `TrajectoryTurn` records.
pub fn summarize_trajectory(turns: &[TrajectoryTurn]) -> ThreadTrajectorySummary {
    let mut summary = ThreadTrajectorySummary {
        turn_count: turns.len(),
        ..Default::default()
    };

    for turn in turns {
        summary.active_duration_ms = summary
            .active_duration_ms
            .saturating_add(duration_ms_between(&turn.started_at, turn.completed_at.as_deref()));

        if matches!(turn.status, TurnStatus::Failed) {
            summary.error_count += 1;
        }

        for call in &turn.tool_calls {
            if call.parent_call_id.is_some() {
                summary.sub_call_count += 1;
            } else {
                summary.call_count += 1;
            }
            if matches!(call.status, ToolCallStatus::Failed | ToolCallStatus::Denied) {
                summary.error_count += 1;
            }
        }

        let has_model_calls = turn
            .steps
            .iter()
            .any(|s| matches!(s, TrajectoryStep::ModelCall(_)));
        for step in &turn.steps {
            match step {
                TrajectoryStep::ModelCall(mc) => {
                    summary.model_steps += 1;
                    if mc.is_error {
                        summary.error_count += 1;
                    }
                }
                TrajectoryStep::Assistant { .. } if !has_model_calls => {
                    summary.model_steps += 1;
                }
                _ => {}
            }
        }

        if let Some(usage) = &turn.usage {
            summary.total_input_tokens = summary
                .total_input_tokens
                .saturating_add(usage.input_tokens);
            summary.total_output_tokens = summary
                .total_output_tokens
                .saturating_add(usage.output_tokens);
            summary.total_cache_read_tokens = summary
                .total_cache_read_tokens
                .saturating_add(usage.cache_read_tokens);
        }
    }

    summary
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::ToolCallKind;

    #[test]
    fn synthesize_fallback_detects_policy_and_model_changes_and_counts_subcalls() {
        let prev = PrevTurnSnapshot {
            agent_id: "dsh".into(),
            model_id: Some("deepseek-v3".into()),
            execution_mode: AgentExecutionMode::Supervised,
        };
        let calls = vec![
            ToolCallRecord {
                parent_call_id: None,
                call_id: "c1".into(),
                name: "cua_run_code".into(),
                kind: ToolCallKind::Mcp,
                input_summary: "Check Lark".into(),
                output_preview: "ok".into(),
                status: ToolCallStatus::Completed,
                started_at: "2026-12-31T00:00:01Z".into(),
                completed_at: Some("2026-12-31T00:00:03Z".into()),
            },
            ToolCallRecord {
                parent_call_id: Some("c1".into()),
                call_id: "c2".into(),
                name: "cua".into(),
                kind: ToolCallKind::Mcp,
                input_summary: "findApps".into(),
                output_preview: "Error: timed out".into(),
                status: ToolCallStatus::Failed,
                started_at: "2026-12-31T00:00:01Z".into(),
                completed_at: Some("2026-12-31T00:00:02Z".into()),
            },
        ];
        let src = LegacyTurnSource {
            turn_id: "turn_2",
            seq: 2,
            agent_id: "dsh",
            model_id: Some("deepseek-flash"),
            execution_mode: AgentExecutionMode::Auto,
            context_mode: ContextExecutionMode::NativeResume,
            handoff_from_agent_id: None,
            prompt: "打开飞书",
            attachments: &[],
            steering_notes: &[],
            reasoning_text: "Let me inspect running apps.",
            assistant_text: "飞书已打开。",
            tool_calls: &calls,
            started_at: "2026-12-31T00:00:00Z",
            completed_at: Some("2026-12-31T00:00:05Z"),
            project_system_prompt: None,
        };
        let steps = synthesize_fallback_steps(&src, Some(&prev));
        assert!(matches!(
            steps[0],
            TrajectoryStep::Context {
                event: ContextStepKind::PolicyChanged,
                ..
            }
        ));
        assert!(matches!(
            steps[1],
            TrajectoryStep::Context {
                event: ContextStepKind::ModelChanged,
                ..
            }
        ));
        assert!(matches!(steps[2], TrajectoryStep::User { .. }));
        assert!(matches!(
            steps[3],
            TrajectoryStep::Assistant {
                phase: AssistantStepPhase::Reasoning,
                ..
            }
        ));
        assert!(matches!(steps[4], TrajectoryStep::Tool { ref call_id } if call_id == "c1"));
        assert!(matches!(steps[5], TrajectoryStep::Tool { ref call_id } if call_id == "c2"));
        assert!(matches!(
            steps[6],
            TrajectoryStep::Assistant {
                phase: AssistantStepPhase::Text,
                ..
            }
        ));

        let summary = summarize_trajectory(&[TrajectoryTurn {
            turn_id: "turn_2".into(),
            seq: 2,
            agent_id: "dsh".into(),
            model_id: Some("deepseek-flash".into()),
            reasoning_effort: None,
            execution_mode: AgentExecutionMode::Auto,
            status: TurnStatus::Completed,
            error_message: None,
            prompt: "打开飞书".into(),
            attachments: vec![],
            steering_notes: vec![],
            tool_calls: calls,
            usage: Some(TokenUsage {
                input_tokens: 100,
                output_tokens: 50,
                cache_read_tokens: 20,
                cache_write_tokens: 0,
                total_cost_usd: None,
            }),
            context_mode: ContextExecutionMode::NativeResume,
            review_of_seq: None,
            handoff_from_agent_id: None,
            has_snapshot: false,
            started_at: "2026-12-31T00:00:00Z".into(),
            completed_at: Some("2026-12-31T00:00:05Z".into()),
            steps,
        }]);
        assert_eq!(summary.active_duration_ms, 5000);
        assert_eq!(summary.turn_count, 1);
        assert_eq!(summary.call_count, 1);
        assert_eq!(summary.sub_call_count, 1);
        assert_eq!(summary.model_steps, 2);
        assert_eq!(summary.error_count, 1);
        assert_eq!(summary.total_input_tokens, 100);
        assert_eq!(summary.total_cache_read_tokens, 20);
    }

    #[test]
    fn bound_trajectory_text_respects_utf8_boundaries() {
        let s = "你好世界".repeat(10);
        let bounded = bound_trajectory_text(&s, 25);
        assert!(bounded.ends_with("[truncated]"));
        assert!(bounded.len() <= 25);
    }
}
