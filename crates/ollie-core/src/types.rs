//! Canonical domain types and IPC DTOs for Ollie Desktop.
//!
//! Pure desktop client model: zero Web server, zero IM bot channel abstractions,
//! zero remote-daemon or multi-user RBAC baggage.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

// A missing field means "leave unchanged". Explicit null must reach the store as a clear.
fn patch_field<'de, D, T>(d: D) -> Result<Option<Option<T>>, D::Error>
where D: serde::Deserializer<'de>, T: Deserialize<'de> {
    Option::<T>::deserialize(d).map(Some)
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum PerformanceMode {
    Eco,
    #[default]
    Balanced,
    Performance,
}

/// Builtin CLI agent identifiers in standard display order.
pub const BUILTIN_AGENT_IDS: [&str; 4] = ["codex", "claude", "antigravity", "dsh"];

/// Unified 4-tier execution mode ordered strictly from most restrictive to most permissive:
/// `Plan < Supervised < AcceptEdits < Auto`.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AgentExecutionMode {
    Plan,
    #[default]
    Supervised,
    AcceptEdits,
    Auto,
}

impl AgentExecutionMode {
    pub fn rank(self) -> u8 {
        match self {
            Self::Plan => 0,
            Self::Supervised => 1,
            Self::AcceptEdits => 2,
            Self::Auto => 3,
        }
    }

    pub fn parse_flexible(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "plan" | "read-only" | "readonly" | "read_only" => Self::Plan,
            "accept_edits" | "acceptedits" | "accept-edits" | "workspace-write" => {
                Self::AcceptEdits
            }
            "auto" | "workspace_auto" | "full-access" | "full_access" | "full_auto" | "yolo" => {
                Self::Auto
            }
            _ => Self::Supervised,
        }
    }

    pub fn clamp_to_ceiling(self, ceiling: Option<Self>) -> Self {
        match ceiling {
            Some(max) if self.rank() > max.rank() => max,
            _ => self,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Plan => "plan",
            Self::Supervised => "supervised",
            Self::AcceptEdits => "accept_edits",
            Self::Auto => "auto",
        }
    }
}

/// CLI agent wire protocol family.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AgentProtocolKind {
    CodexAppServer,
    ClaudeStreamJson,
    Acp,
    DshHeadless,
    GenericStdio,
}

/// Workspace isolation policy per project.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum WorktreePolicy {
    #[default]
    IsolatedWorktree,
    SharedInPlace,
}

/// User-entered endpoint or an alias from the local OpenSSH configuration.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[cfg_attr(feature = "bindings", ts(optional_fields = nullable))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct SshTarget {
    pub host: String,
    pub user: Option<String>,
    pub port: Option<u16>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct SshProxy {
    /// A missing upstream uses the desktop's own network. The upstream is
    /// always a loopback HTTP CONNECT proxy, never an arbitrary destination.
    pub port: Option<std::num::NonZeroU16>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct SshBinding {
    /// Only explicit project grants. The host environment never crosses SSH.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mcp_servers: Vec<SshMcpServer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy: Option<SshProxy>,
    pub target: SshTarget,
    pub identity: String,
    pub address: String,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAgentSync {
    /// One of `"up_to_date"`, `"missing"`, `"version_mismatch"`, `"checksum_mismatch"`.
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_version: Option<String>,
    pub desktop_version: String,
    #[serde(default)]
    pub auto_updated: bool,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshProbe {
    /// Installed builtins reported by the verified helper, never the desktop Doctor.
    #[serde(default)]
    pub agents: Vec<AgentDoctorItem>,
    pub target: SshTarget,
    pub identity: String,
    pub address: String,
    pub state: String,
    pub message: String,
    pub fingerprint: Option<String>,
    pub home: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ollie_agent_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_sync: Option<RemoteAgentSync>,
}

/// Project paths are meaningful only within their bound execution target.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRecord {
    #[serde(default)]
    pub ssh: Option<SshBinding>,
    pub project_id: String,
    pub name: String,
    pub repo_root_path: String,
    pub is_git_repo: bool,
    pub default_branch: Option<String>,
    pub default_agent_id: String,
    pub default_model_id: Option<String>,
    #[serde(default)]
    pub default_reasoning_effort: Option<String>,
    #[serde(default)]
    pub default_inference_speed: Option<String>,
    pub default_execution_mode: AgentExecutionMode,
    pub max_execution_mode: Option<AgentExecutionMode>,
    pub worktree_policy: WorktreePolicy,
    pub system_prompt: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[cfg_attr(feature = "bindings", ts(optional_fields = nullable))]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateProjectInput {
    #[serde(default)]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub ssh: Option<SshBinding>,
    pub name: String,
    pub repo_root_path: String,
    pub default_agent_id: Option<String>,
    pub default_model_id: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub default_reasoning_effort: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub default_inference_speed: Option<String>,
    pub default_execution_mode: Option<AgentExecutionMode>,
    pub max_execution_mode: Option<AgentExecutionMode>,
    pub worktree_policy: Option<WorktreePolicy>,
    pub system_prompt: Option<String>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[cfg_attr(feature = "bindings", ts(optional_fields = nullable))]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProjectInput {
    pub project_id: String,
    #[serde(default, deserialize_with = "patch_field", skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub ssh_proxy: Option<Option<SshProxy>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub ssh_mcp_servers: Option<Vec<SshMcpServer>>,
    pub name: Option<String>,
    pub default_agent_id: Option<String>,
    #[serde(default, deserialize_with = "patch_field", skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub default_model_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "patch_field", skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub default_reasoning_effort: Option<Option<String>>,
    #[serde(default, deserialize_with = "patch_field", skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub default_inference_speed: Option<Option<String>>,
    pub default_execution_mode: Option<AgentExecutionMode>,
    #[serde(default, deserialize_with = "patch_field", skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub max_execution_mode: Option<Option<AgentExecutionMode>>,
    pub worktree_policy: Option<WorktreePolicy>,
    #[serde(default, deserialize_with = "patch_field", skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub system_prompt: Option<Option<String>>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ThreadStatus {
    #[default]
    Idle,
    Running,
    AwaitingApproval,
    AwaitingQuestion,
    Error,
    Archived,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadRecord {
    pub thread_id: String,
    pub project_id: Option<String>,
    pub title: String,
    pub status: ThreadStatus,
    pub active_agent_id: String,
    pub active_model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub inference_speed: Option<String>,
    pub execution_mode: AgentExecutionMode,
    pub native_session_id: Option<String>,
    pub native_session_agent_id: Option<String>,
    pub history_epoch: i64,
    pub pinned: bool,
    pub archived: bool,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
    pub total_input_tokens: i64,
    pub total_output_tokens: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[cfg_attr(feature = "bindings", ts(optional_fields = nullable))]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateThreadInput {
    #[serde(default)]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub project_id: Option<String>,
    pub title: Option<String>,
    pub agent_id: Option<String>,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub inference_speed: Option<String>,
    pub execution_mode: Option<AgentExecutionMode>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[cfg_attr(feature = "bindings", ts(optional_fields = nullable))]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateThreadInput {
    pub thread_id: String,
    pub title: Option<String>,
    pub active_agent_id: Option<String>,
    #[serde(default, deserialize_with = "patch_field", skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub active_model_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "patch_field", skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub reasoning_effort: Option<Option<String>>,
    #[serde(default, deserialize_with = "patch_field", skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub inference_speed: Option<Option<String>>,
    pub execution_mode: Option<AgentExecutionMode>,
    pub pinned: Option<bool>,
    pub archived: Option<bool>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum TurnStatus {
    #[default]
    Pending,
    Running,
    Completed,
    Cancelled,
    Failed,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ContextExecutionMode {
    #[default]
    NativeResume,
    ReplayFolded,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ToolCallKind {
    Read,
    Edit,
    Shell,
    Search,
    Web,
    Mcp,
    #[default]
    Other,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ToolCallStatus {
    #[default]
    Running,
    Completed,
    Failed,
    Denied,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_call_id: Option<String>,
    pub call_id: String,
    pub name: String,
    pub kind: ToolCallKind,
    pub input_summary: String,
    pub output_preview: String,
    pub status: ToolCallStatus,
    pub started_at: String,
    pub completed_at: Option<String>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum PlanItemStatus {
    #[default]
    Pending,
    InProgress,
    Completed,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanItem {
    pub id: String,
    pub title: String,
    pub status: PlanItemStatus,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentRef {
    pub attachment_id: String,
    pub name: String,
    pub mime_type: String,
    pub path: String,
    pub size_bytes: u64,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub total_cost_usd: Option<f64>,
}

/// Counts refer to earlier visible exchanges in the last model request, not
/// the accumulated cost of a whole tool loop.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinContext {
    pub estimated: bool,
    pub history_turns: u64,
    pub compacted_turns: u64,
    pub omitted_turns: u64,
    /// Earlier groups of tool calls condensed during this same turn.
    #[serde(default)]
    pub compacted_steps: u32,
    /// The runner saved a checkpoint instead of claiming the task is finished.
    #[serde(default)]
    pub can_continue: bool,
}

/// Approximate context occupancy from the last prompt in the writing session.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriterContextUsage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builtin: Option<BuiltinContext>,
    pub model_id: Option<String>,
    pub input_tokens: u64,
    pub cache_read_tokens: u64,
}

/// The thread record already carries the cumulative input and output token counts.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadUsage {
    pub finished_turns: i64,
    pub priced_turns: i64,
    pub total_cost_usd: Option<f64>,
    pub context: Option<WriterContextUsage>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnArtifactFootprint {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builtin_meter: Option<crate::BuiltinMeter>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builtin_context: Option<WriterContextUsage>,
    pub files_read: Vec<String>,
    pub files_modified: Vec<String>,
    pub commands_run: Vec<String>,
    pub summary: String,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnRecord {
    #[serde(default)]
    pub review_of_seq: Option<i64>,
    #[serde(default)]
    pub handoff_from_agent_id: Option<String>,
    pub turn_id: String,
    pub thread_id: String,
    pub seq: i64,
    pub agent_id: String,
    pub model_id: Option<String>,
    /// Original configured model preference before live `TurnMetadataUpdated` overwrote `model_id`.
    /// Omitted when unchanged so persisted history records stay compact.
    #[serde(default, deserialize_with = "patch_field", skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub requested_model_id: Option<Option<String>>,
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub inference_speed: Option<String>,
    pub execution_mode: AgentExecutionMode,
    pub prompt: String,
    pub attachments: Vec<AttachmentRef>,
    pub steering_notes: Vec<String>,
    pub assistant_text: String,
    pub reasoning_text: String,
    pub tool_calls: Vec<ToolCallRecord>,
    pub plan_items: Vec<PlanItem>,
    pub status: TurnStatus,
    pub error_message: Option<String>,
    pub pre_snapshot_ref: Option<String>,
    pub post_snapshot_ref: Option<String>,
    pub footprint: Option<TurnArtifactFootprint>,
    pub usage: Option<TokenUsage>,
    pub context_mode: ContextExecutionMode,
    pub started_at: String,
    pub completed_at: Option<String>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BuiltinToolGrant {
    Web,
    Browser,
    Computer,
    Mcp,
    Parallel,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[cfg_attr(feature = "bindings", ts(optional_fields = nullable))]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendMessageInput {
    #[serde(default)]
    #[cfg_attr(feature = "bindings", ts(as = "Option<_>", optional))]
    pub auto_review: bool,
    /// Applies only to this message. Keep legacy outbox payloads byte-identical.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "bindings", ts(as = "Option<_>", optional))]
    pub allow_project_read: bool,
    /// v1/absent: list and read. v2: also search and Git reads.
    /// v3: explicit per-message project actions, subject to the execution mode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub project_read_version: Option<u8>,
    /// Independent of project access. Each external call still needs its own approval.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "bindings", ts(as = "Option<_>", optional))]
    pub tool_grants: Vec<BuiltinToolGrant>,
    /// A local, immutable SKILL.md snapshot selected for this message only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub ollie_skill: Option<OllieSkillRef>,
    pub thread_id: String,
    pub prompt: String,
    pub agent_id: Option<String>,
    #[serde(default, deserialize_with = "patch_field", skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub model_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "patch_field", skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub reasoning_effort: Option<Option<String>>,
    #[serde(default, deserialize_with = "patch_field", skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub inference_speed: Option<Option<String>>,
    pub execution_mode: Option<AgentExecutionMode>,
    #[serde(default)]
    #[cfg_attr(feature = "bindings", ts(as = "Option<_>", optional))]
    pub attachments: Vec<AttachmentRef>,
    /// When set, discard this 1-based turn and all subsequent turns (and their
    /// conversation context) before running the new message in place at this `seq`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    pub edit_from_seq: Option<i64>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OllieSkillRef {
    pub id: String,
    pub name: String,
}

/// A skill is global and opt-in per turn. Notes are scoped to all Ollie
/// chats or a single local project. Neither is part of the CLI settings.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OllieContextItem {
    pub id: String,
    pub project_id: Option<String>,
    pub skill_name: Option<String>,
    pub content: String,
}

/// Immutable delivery context captured when the user queues or reconfirms a message.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueEntry {
    pub request_id: String,
    pub input: SendMessageInput,
    pub history_epoch: i64,
    pub project_id: Option<String>,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
    pub repo_root_path: Option<String>,
    pub worktree_policy: Option<WorktreePolicy>,
    pub default_branch: Option<String>,
    pub ssh_identity: Option<String>,
    #[serde(default)]
    pub uncertain: bool,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum QueueMutation {
    Add { entry: QueueEntry, front: bool },
    Replace { entry: QueueEntry },
    Remove { request_id: String },
    Order { request_ids: Vec<String> },
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RiskLevel {
    Low,
    #[default]
    Medium,
    High,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalStatus {
    #[default]
    Pending,
    Allowed,
    Denied,
    Expired,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRequest {
    pub approval_id: String,
    pub short_code: String,
    pub thread_id: String,
    pub turn_id: String,
    pub agent_id: String,
    pub tool_name: String,
    pub risk_level: RiskLevel,
    pub target_summary: String,
    pub detail: serde_json::Value,
    pub status: ApprovalStatus,
    pub created_at: String,
    pub decided_at: Option<String>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    Allow,
    AllowTurn,
    /// Switch this conversation to Full access. Reply to the CLI with a single-use grant.
    AllowSession,
    /// An explicit persistent option offered and managed by the CLI.
    AllowAlways,
    Deny,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionOption {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum QuestionStatus {
    #[default]
    Pending,
    Answered,
    Cancelled,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionRequest {
    pub question_id: String,
    pub thread_id: String,
    pub turn_id: String,
    pub agent_id: String,
    pub prompt: String,
    pub options: Vec<QuestionOption>,
    pub allow_multiple: bool,
    pub allow_free_text: bool,
    pub status: QuestionStatus,
    pub answer: Option<String>,
    pub created_at: String,
    pub answered_at: Option<String>,
}

/// BYOS (Bring Your Own Subscription) isolated account pool entry.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ByosAccount {
    pub account_id: String,
    pub agent_id: String,
    pub label: String,
    pub home_dir: String,
    pub priority: i32,
    pub enabled: bool,
    pub cooldown_until: Option<String>,
    pub last_error: Option<String>,
    pub last_used_at: Option<String>,
    pub created_at: String,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[cfg_attr(feature = "bindings", ts(optional_fields = nullable))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAccountInput {
    pub agent_id: String,
    pub label: String,
    pub priority: Option<i32>,
    pub api_key_secret: Option<String>,
}

/// Custom user-registered ACP or stdio CLI agent.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomAgentConfig {
    pub agent_id: String,
    pub display_name: String,
    pub command: Vec<String>,
    pub protocol: AgentProtocolKind,
    #[serde(default)]
    pub env_allowlist: Vec<String>,
    pub enabled: bool,
    pub created_at: String,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentModelDescriptor {
    pub id: String,
    pub display_name: String,
    pub context_window: Option<u64>,
    #[serde(default)]
    pub is_default: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_efforts: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_speeds: Option<Vec<String>>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentDoctorItem {
    pub agent_id: String,
    pub display_name: String,
    pub protocol: AgentProtocolKind,
    pub custom: bool,
    pub installed: bool,
    pub binary_path: Option<String>,
    pub version: Option<String>,
    pub models: Vec<AgentModelDescriptor>,
    #[serde(default)]
    pub models_live: bool,
    pub supported_efforts: Vec<String>,
    #[serde(default)]
    pub supported_speeds: Vec<String>,
    pub error: Option<String>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffFileStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffFileEntry {
    /// Git modes, before/after blob IDs and status, used for revision-aware review marks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_key: Option<String>,
    pub path: String,
    pub old_path: Option<String>,
    pub status: DiffFileStatus,
    pub additions: u32,
    pub deletions: u32,
    pub patch: String,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDiffResponse {
    pub thread_id: String,
    pub base_ref: String,
    pub head_ref: String,
    pub files: Vec<DiffFileEntry>,
    pub raw_diff: String,
    pub total_additions: u32,
    pub total_deletions: u32,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LandingPreview {
    pub target_branch: String,
    pub revision: String,
    pub has_uncommitted: bool,
    pub preserve_source: bool,
    pub diff: WorktreeDiffResponse,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LandingRequest {
    pub target_branch: String,
    pub revision: String,
    pub selected_paths: Vec<String>,
    pub commit_message: Option<String>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LandWorktreeResult {
    pub thread_id: String,
    pub target_branch: String,
    pub merged_commit: String,
    pub files_changed: u32,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub thread_id: String,
    pub thread_title: String,
    pub project_id: Option<String>,
    pub turn_id: Option<String>,
    pub turn_seq: Option<i64>,
    pub snippet: String,
    pub updated_at: String,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum KeepAwakeMode {
    #[default]
    Auto,
    On,
    Off,
}

fn default_true() -> bool {
    true
}

fn default_viewport_width() -> u32 {
    1280
}

fn default_viewport_height() -> u32 {
    800
}

fn default_max_screenshot_dimension() -> u32 {
    1280
}

/// Default global emergency-stop shortcut for built-in Computer-Use.
pub fn default_computer_emergency_shortcut() -> String {
    #[cfg(target_os = "macos")]
    {
        "CommandOrControl+Shift+Escape".to_string()
    }
    #[cfg(not(target_os = "macos"))]
    {
        "Alt+Shift+Escape".to_string()
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComputerDriver {
    #[default]
    Auto,
    Native,
}

/// Built-in Computer-Use MCP settings stored inside [`AppSettings`].
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseSettings {
    #[serde(default)]
    pub driver: ComputerDriver,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_max_screenshot_dimension")]
    pub max_screenshot_dimension: u32,
    #[serde(default)]
    pub allow_terminal_apps: bool,
    #[serde(default)]
    pub custom_blocked_apps: Vec<String>,
    #[serde(default = "default_computer_emergency_shortcut")]
    pub emergency_stop_shortcut: String,
    #[serde(default)]
    pub restore_previous_focus: bool,
}

impl Default for ComputerUseSettings {
    fn default() -> Self {
        Self {
            driver: ComputerDriver::Auto,
            enabled: false,
            max_screenshot_dimension: default_max_screenshot_dimension(),
            allow_terminal_apps: false,
            custom_blocked_apps: Vec::new(),
            emergency_stop_shortcut: default_computer_emergency_shortcut(),
            restore_previous_focus: false,
        }
    }
}

/// Metadata-only view of a desktop tool call saved in conversation history.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerActivity {
    pub cursor: (i64, i64),
    pub thread_id: String,
    pub title: String,
    pub turn_seq: i64,
    pub agent_id: String,
    pub tool_name: String,
    pub turn_status: TurnStatus,
    pub status: ToolCallStatus,
    pub started_at: String,
}

/// Physical/logical display descriptor returned by Computer-Use diagnostics and tools.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopDisplayInfo {
    pub display_id: u32,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    pub is_primary: bool,
}

/// Visible desktop window descriptor returned by Computer-Use window enumeration.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopWindowInfo {
    pub window_id: u32,
    pub app_name: String,
    pub process_name: String,
    pub pid: u32,
    pub title: String,
    pub display_id: Option<u32>,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub is_focused: bool,
    pub blocked_reason: Option<String>,
}

/// Diagnostic status for OS desktop control permissions, displays, and screenshot storage.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerDoctorStatus {
    #[serde(default)]
    pub cua_available: bool,
    pub supported: bool,
    pub platform: String,
    pub screen_recording_granted: bool,
    pub accessibility_granted: bool,
    pub needs_restart_after_grant: bool,
    pub displays: Vec<DesktopDisplayInfo>,
    pub screenshot_count: u32,
    pub screenshot_bytes: u64,
    pub screenshots_dir: String,
    pub emergency_stop_shortcut: String,
    pub shortcut_registered: bool,
    pub error: Option<String>,
}

/// Per-thread Computer-Use target. Window handles are valid only in this process.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum ThreadComputerScope {
    #[default]
    FullDesktop,
    #[serde(rename_all = "camelCase")]
    LockedWindow {
        window_id: u32,
        pid: u32,
        app_name: String,
        title: String,
    },
    #[serde(rename_all = "camelCase")]
    LockedApp {
        app_name: String,
    },
    Paused,
}

/// Live lease/control status for built-in Computer-Use (HUD pill and UI indicator).
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ComputerControlStatus {
    pub active: bool,
    pub thread_id: Option<String>,
    pub target_app: Option<String>,
    pub target_window_title: Option<String>,
    pub queued_count: usize,
    pub emergency_stop_shortcut: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_screenshot_path: Option<String>,
}

/// Built-in Interactive Prototype MCP settings stored inside [`AppSettings`].
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrototypeUseSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
}

impl Default for PrototypeUseSettings {
    fn default() -> Self {
        Self { enabled: true }
    }
}

/// Built-in Browser-Use MCP settings stored inside [`AppSettings`].
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserUseSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub headless: bool,
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub cdp_endpoint: Option<String>,
    #[serde(default = "default_viewport_width")]
    pub viewport_width: u32,
    #[serde(default = "default_viewport_height")]
    pub viewport_height: u32,
    #[serde(default = "default_true")]
    pub extension_enabled: bool,
    #[serde(default = "default_true")]
    pub extension_group_tabs: bool,
    #[serde(default)]
    pub custom_extension_ids: Vec<String>,
}

impl Default for BrowserUseSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            headless: false,
            binary_path: None,
            cdp_endpoint: None,
            viewport_width: default_viewport_width(),
            viewport_height: default_viewport_height(),
            extension_enabled: true,
            extension_group_tabs: true,
            custom_extension_ids: Vec::new(),
        }
    }
}

/// Transport protocol for a user-configured external MCP server.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum McpTransport {
    #[default]
    Stdio,
    StreamableHttp,
}

/// User-configured external MCP server definition stored inside [`AppSettings`].
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub transport: McpTransport,
    #[serde(default)]
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    /// Write-only input when creating or replacing environment variables (stdio) or HTTP headers (streamable-http);
    /// persisted values live in the OS keychain and are cleared before saving to SQLite or returning over IPC.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Sorted names of environment variables / headers stored in the OS keychain.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub env_keys: Vec<String>,
    /// Opaque OS keychain record identifier managed by `OllieEngine`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env_secret_id: Option<String>,
    /// Set to `true` when submitting a replacement `env` map (including clearing all entries with `{}`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub env_replace: bool,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

impl Default for McpServerConfig {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            transport: McpTransport::Stdio,
            command: String::new(),
            url: None,
            args: Vec::new(),
            env: BTreeMap::new(),
            env_keys: Vec::new(),
            env_secret_id: None,
            env_replace: false,
            enabled: true,
        }
    }
}

/// An exact, user-approved command for execution on a specific SSH project.
/// No environment, local executable paths or implicit built-in servers.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SshMcpServer {
    pub id: String,
    pub command: String,
    pub args: Vec<String>,
}

impl SshMcpServer {
    pub fn portable(&self) -> bool {
        !crate::tools::is_builtin_mcp_server_id(&self.id)
            && !self.id.is_empty()
            && self.id.len() <= 128
            && self
                .id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
            && self
                .command
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
            && self.command.len() <= 128
            && self
                .command
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_'))
            && self.args.len() <= 64
            && self
                .args
                .iter()
                .all(|a| a.len() <= 4096 && !a.chars().any(char::is_control))
    }

    pub fn matches(&self, server: &McpServerConfig) -> bool {
        server.enabled
            && server.transport == McpTransport::Stdio
            && self.id == server.id
            && self.command == server.command
            && self.args == server.args
    }
}

/// Diagnostic status for local browser discovery and managed CDP runtime.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserDoctorStatus {
    pub installed: bool,
    pub browser_name: Option<String>,
    pub binary_path: Option<String>,
    pub version: Option<String>,
    pub managed_running: bool,
    pub managed_headless: Option<bool>,
    pub active_endpoint: Option<String>,
    pub profile_dir: String,
    pub error: Option<String>,
}

/// Ephemeral picker data. Never include Chrome connection details in AppSettings.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeTab {
    pub target_id: String,
    pub title: String,
    pub url: String,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChromeConnectionState {
    Disconnected,
    Connecting,
    Connected,
    Lost,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChromeConnectionSource {
    Extension,
    RemoteDebugging,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentChromeStatus {
    pub state: ChromeConnectionState,
    pub tabs: Vec<ChromeTab>,
    pub selected_target_id: Option<String>,
    #[serde(default)]
    pub source: Option<ChromeConnectionSource>,
    #[serde(default)]
    pub extension_version: Option<String>,
    #[serde(default)]
    pub native_host_installed: bool,
    #[serde(default)]
    pub extension_dir: String,
    #[serde(default)]
    pub builtin_extension_id: String,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChromeExtensionCheckLevel {
    Ok,
    Warn,
    Error,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeExtensionInstallRecord {
    pub browser_name: String,
    pub profile_name: String,
    pub extension_id: String,
    pub enabled: bool,
    pub unpacked: bool,
    pub allowed_origin_matched: bool,
    pub version: Option<String>,
    pub install_path: Option<String>,
    pub disable_reasons: Vec<String>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeExtensionCheckItem {
    pub id: String,
    pub status: ChromeExtensionCheckLevel,
    pub code: String,
    pub detail: String,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeExtensionCheckReport {
    pub overall_status: ChromeExtensionCheckLevel,
    pub ready: bool,
    pub installed_in_browser: bool,
    pub live_connected: bool,
    pub extension_version: Option<String>,
    pub expected_version: String,
    pub builtin_extension_id: String,
    pub extension_dir: String,
    pub registered_browsers: Vec<String>,
    pub installations: Vec<ChromeExtensionInstallRecord>,
    pub ping_ms: Option<u64>,
    pub open_tab_count: Option<usize>,
    pub checked_at: String,
    pub items: Vec<ChromeExtensionCheckItem>,
}

/// Per-agent user overrides stored inside `AppSettings.agent_overrides`.
///
/// CLI model and effort preferences apply to new direct chats only. Ollie Agent
/// stores its versioned model and effort in the provider configuration instead.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentOverrideConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_reasoning_effort: Option<String>,
    #[serde(default)]
    pub custom_models: Vec<AgentModelDescriptor>,
}

impl Default for AgentOverrideConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            binary_path: None,
            default_model_id: None,
            default_reasoning_effort: None,
            custom_models: Vec::new(),
        }
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default)]
    pub performance_mode: PerformanceMode,
    pub locale: String,
    pub theme: String,
    pub send_shortcut: String,
    pub keep_awake_mode: KeepAwakeMode,
    pub preferred_ide: String,
    pub default_agent_id: String,
    pub sidebar_width: u32,
    pub minimize_to_tray: bool,
    #[serde(default)]
    pub agent_overrides: BTreeMap<String, AgentOverrideConfig>,
    #[serde(default)]
    pub browser_use: BrowserUseSettings,
    #[serde(default)]
    pub computer_use: ComputerUseSettings,
    #[serde(default)]
    pub prototype_use: PrototypeUseSettings,
    #[serde(default)]
    pub mcp_servers: Vec<McpServerConfig>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            locale: "zh-CN".to_string(),
            performance_mode: PerformanceMode::default(),
            theme: "light".to_string(),
            send_shortcut: "enter".to_string(),
            keep_awake_mode: KeepAwakeMode::Auto,
            preferred_ide: "cursor".to_string(),
            default_agent_id: "codex".to_string(),
            sidebar_width: 280,
            minimize_to_tray: true,
            agent_overrides: BTreeMap::new(),
            browser_use: BrowserUseSettings::default(),
            computer_use: ComputerUseSettings::default(),
            prototype_use: PrototypeUseSettings::default(),
            mcp_servers: Vec::new(),
        }
    }
}

/// Initial hydrated state returned by `bootstrap_state` in a single IPC round-trip.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapState {
    pub platform: String,
    pub arch: String,
    pub app_version: String,
    pub settings: AppSettings,
    pub projects: Vec<ProjectRecord>,
    pub threads: Vec<ThreadRecord>,
    pub pending_approvals: Vec<ApprovalRequest>,
    pub pending_questions: Vec<QuestionRequest>,
    pub accounts: Vec<ByosAccount>,
    pub custom_agents: Vec<CustomAgentConfig>,
    pub keep_awake_active: bool,
    #[serde(default)]
    pub on_battery: bool,
    pub available_ides: Vec<IdeDescriptor>,
    #[serde(default)]
    pub unsaved_turns: Vec<TurnSaveFailure>,
}

/// An executed result retained in memory until its atomic storage commit succeeds.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnSaveFailure {
    pub turn: TurnRecord,
    pub error: String,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeDescriptor {
    pub id: String,
    pub name: String,
    pub installed: bool,
}

/// Summary checkpoint stored for Cold L1 history compaction.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextCheckpoint {
    pub checkpoint_id: String,
    pub thread_id: String,
    pub through_seq: i64,
    pub summary_markdown: String,
    pub token_estimate: u64,
    pub created_at: String,
}

/// Real-time events pushed from Rust engine to React frontend via Tauri event `"ollie://event"`.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum EngineEvent {
    TurnSaveFailed { failure: TurnSaveFailure },
    SshStatusChanged {
        identity: String,
        connected: bool,
        #[serde(default)]
        agents: Vec<AgentDoctorItem>,
    },
    #[serde(rename_all = "camelCase")]
    ProjectUpdated { project: ProjectRecord },
    #[serde(rename_all = "camelCase")]
    ProjectDeleted { project_id: String },
    #[serde(rename_all = "camelCase")]
    ThreadUpdated { thread: ThreadRecord },
    #[serde(rename_all = "camelCase")]
    ThreadDeleted { thread_id: String },
    #[serde(rename_all = "camelCase")]
    TurnStarted { turn: TurnRecord },
    #[serde(rename_all = "camelCase")]
    ReviewQueued {
        thread_id: String,
        turn_seq: i64,
        agent_id: String,
    },
    #[serde(rename_all = "camelCase")]
    ReviewSkipped {
        thread_id: String,
        turn_seq: i64,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        code: Option<crate::IpcErrorCode>,
    },
    #[serde(rename_all = "camelCase")]
    TurnDelta {
        thread_id: String,
        turn_id: String,
        text_delta: Option<String>,
        reasoning_delta: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    TurnMetadataUpdated {
        thread_id: String,
        turn_id: String,
        model_id: Option<String>,
        reasoning_effort: Option<String>,
        inference_speed: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ToolCallUpdated {
        thread_id: String,
        turn_id: String,
        tool_call: ToolCallRecord,
    },
    #[serde(rename_all = "camelCase")]
    TrajectoryStepAdded {
        thread_id: String,
        turn_id: String,
        step: crate::TrajectoryStep,
    },
    #[serde(rename_all = "camelCase")]
    OlliePauseChanged {
        thread_id: String,
        turn_id: String,
        paused: bool,
    },
    #[serde(rename_all = "camelCase")]
    PlanUpdated {
        thread_id: String,
        turn_id: String,
        plan_items: Vec<PlanItem>,
    },
    #[serde(rename_all = "camelCase")]
    TurnFinished { turn: TurnRecord },
    #[serde(rename_all = "camelCase")]
    TurnSteered {
        thread_id: String,
        turn_id: String,
        note: String,
    },
    #[serde(rename_all = "camelCase")]
    QueueUpdated {
        thread_id: String,
        paused: bool,
        editing_by: Option<String>,
        revision: i64,
        entries: Vec<QueueEntry>,
    },
    #[serde(rename_all = "camelCase")]
    ApprovalRequested { approval: ApprovalRequest },
    #[serde(rename_all = "camelCase")]
    ApprovalResolved { approval: ApprovalRequest },
    #[serde(rename_all = "camelCase")]
    QuestionRequested { question: QuestionRequest },
    #[serde(rename_all = "camelCase")]
    QuestionResolved { question: QuestionRequest },
    #[serde(rename_all = "camelCase")]
    AccountUpdated { account: ByosAccount },
    #[serde(rename_all = "camelCase")]
    AccountDeleted { account_id: String },
    #[serde(rename_all = "camelCase")]
    ModelsDiscovered {
        agent_id: String,
        models: Vec<AgentModelDescriptor>,
    },
    #[serde(rename_all = "camelCase")]
    KeepAwakeChanged { active: bool, mode: KeepAwakeMode },
    #[serde(rename_all = "camelCase")]
    SettingsUpdated { settings: AppSettings },
    #[serde(rename_all = "camelCase")]
    ChromeStatusChanged { status: CurrentChromeStatus },
    #[serde(rename_all = "camelCase")]
    ComputerControlChanged { status: ComputerControlStatus },
    #[serde(rename_all = "camelCase")]
    ThreadComputerScopeChanged {
        thread_id: String,
        scope: ThreadComputerScope,
    },
    #[serde(rename_all = "camelCase")]
    PrototypeChanged {
        thread_id: String,
        prototype: crate::PrototypeSummary,
    },
    #[serde(rename_all = "camelCase")]
    PowerChanged { on_battery: bool },
    #[serde(rename_all = "camelCase")]
    SystemNotice {
        level: String,
        message: String,
        meta: Option<BTreeMap<String, String>>,
    },
}

#[test]
fn ipc_patch_distinguishes_clear_from_missing() {
    let patch: UpdateThreadInput = serde_json::from_str(r#"{"threadId":"t","inferenceSpeed":null,"activeModelId":"m"}"#).unwrap();
    assert_eq!(patch.inference_speed, Some(None));
    assert_eq!(patch.active_model_id, Some(Some("m".into())));
    assert_eq!(patch.reasoning_effort, None);
    let msg: SendMessageInput = serde_json::from_str(r#"{"threadId":"t","prompt":"test","reasoningEffort":null}"#).unwrap();
    assert_eq!(msg.reasoning_effort, Some(None));
    assert_eq!(msg.model_id,None);
}

#[test]
fn app_settings_backwards_compatible_without_browser_use_or_mcp_servers() {
    let legacy_json = r#"{
        "locale": "en-US",
        "theme": "dark",
        "sendShortcut": "enter",
        "keepAwakeMode": "auto",
        "preferredIde": "vscode",
        "defaultAgentId": "claude",
        "sidebarWidth": 300,
        "minimizeToTray": false
    }"#;
    let parsed: AppSettings = serde_json::from_str(legacy_json).unwrap();
    assert_eq!(parsed.locale, "en-US");
    assert_eq!(parsed.default_agent_id, "claude");
    assert_eq!(parsed.browser_use, BrowserUseSettings::default());
    assert!(parsed.browser_use.enabled);
    assert!(!parsed.browser_use.headless);
    assert_eq!(parsed.browser_use.binary_path, None);
    assert_eq!(parsed.browser_use.cdp_endpoint, None);
    assert_eq!(parsed.browser_use.viewport_width, 1280);
    assert_eq!(parsed.browser_use.viewport_height, 800);
    assert!(parsed.browser_use.extension_enabled);
    assert!(parsed.browser_use.extension_group_tabs);
    assert!(parsed.browser_use.custom_extension_ids.is_empty());
    assert_eq!(parsed.computer_use, ComputerUseSettings::default());
    assert!(!parsed.computer_use.enabled);
    assert_eq!(parsed.computer_use.max_screenshot_dimension, 1280);
    assert!(!parsed.computer_use.allow_terminal_apps);
    assert!(parsed.computer_use.custom_blocked_apps.is_empty());
    assert_eq!(
        parsed.computer_use.emergency_stop_shortcut,
        default_computer_emergency_shortcut()
    );
    assert!(parsed.mcp_servers.is_empty());
}

#[test]
fn chrome_extension_status_and_event_ipc_contract() {
    let status = CurrentChromeStatus {
        state: ChromeConnectionState::Connected,
        tabs: vec![ChromeTab {
            target_id: "tab-42".into(),
            title: "GitHub".into(),
            url: "https://github.com/".into(),
        }],
        selected_target_id: None,
        source: Some(ChromeConnectionSource::Extension),
        extension_version: Some("1.2.1".into()),
        native_host_installed: true,
        extension_dir: "/tmp/.ollie/browser/chrome-extension".into(),
        builtin_extension_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
    };
    let ev = EngineEvent::ChromeStatusChanged {
        status: status.clone(),
    };
    let json = serde_json::to_value(&ev).unwrap();
    assert_eq!(json["type"], "chrome_status_changed");
    assert_eq!(json["status"]["state"], "connected");
    assert_eq!(json["status"]["source"], "extension");
    assert_eq!(json["status"]["extensionVersion"], "1.2.1");
    assert_eq!(json["status"]["nativeHostInstalled"], true);
    assert_eq!(
        json["status"]["extensionDir"],
        "/tmp/.ollie/browser/chrome-extension"
    );
    assert_eq!(
        json["status"]["builtinExtensionId"],
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    );
    assert!(json["status"]["selectedTargetId"].is_null());

    let roundtrip: EngineEvent = serde_json::from_value(json).unwrap();
    assert!(matches!(
        roundtrip,
        EngineEvent::ChromeStatusChanged { status: s } if s == status
    ));

    let remote_source = serde_json::to_value(ChromeConnectionSource::RemoteDebugging).unwrap();
    assert_eq!(remote_source, "remote_debugging");

    // Partial legacy status JSON without new fields deserializes cleanly via #[serde(default)].
    let minimal: CurrentChromeStatus = serde_json::from_str(
        r#"{"state":"disconnected","tabs":[],"selectedTargetId":null}"#,
    )
    .unwrap();
    assert_eq!(minimal.source, None);
    assert_eq!(minimal.extension_version, None);
    assert!(!minimal.native_host_installed);
    assert!(minimal.extension_dir.is_empty());
    assert!(minimal.builtin_extension_id.is_empty());
}

#[test]
fn browser_use_mcp_and_doctor_types_use_camel_case_and_defaults() {
    let partial_browser: BrowserUseSettings =
        serde_json::from_str(r#"{"headless":true}"#).unwrap();
    assert!(partial_browser.enabled);
    assert!(partial_browser.headless);
    assert_eq!(partial_browser.viewport_width, 1280);
    assert_eq!(partial_browser.viewport_height, 800);

    let mcp: McpServerConfig =
        serde_json::from_str(r#"{"id":"fs","name":"Filesystem","command":"mcp-fs"}"#).unwrap();
    assert!(mcp.enabled);
    assert!(mcp.args.is_empty());
    assert!(mcp.env.is_empty());

    let serialized_mcp = serde_json::to_value(&mcp).unwrap();
    assert_eq!(serialized_mcp["id"], "fs");
    assert_eq!(serialized_mcp["enabled"], true);

    let doctor = BrowserDoctorStatus {
        installed: true,
        browser_name: Some("Google Chrome".to_string()),
        binary_path: Some("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".to_string()),
        version: Some("135.0.0.0".to_string()),
        managed_running: true,
        managed_headless: Some(false),
        active_endpoint: Some("ws://127.0.0.1:9222/devtools/browser/abc".to_string()),
        profile_dir: "/Users/test/.ollie/browser/profile".to_string(),
        error: None,
    };
    let doctor_json = serde_json::to_value(&doctor).unwrap();
    assert_eq!(doctor_json["browserName"], "Google Chrome");
    assert_eq!(doctor_json["managedRunning"], true);
    assert_eq!(doctor_json["managedHeadless"], false);
    assert_eq!(
        doctor_json["activeEndpoint"],
        "ws://127.0.0.1:9222/devtools/browser/abc"
    );
    assert_eq!(doctor_json["profileDir"], "/Users/test/.ollie/browser/profile");
    let roundtrip: BrowserDoctorStatus = serde_json::from_value(doctor_json).unwrap();
    assert_eq!(roundtrip, doctor);
}

#[test]
fn projectless_direct_chat_types_serialize_nullable_project_id() {
    let omitted: CreateThreadInput = serde_json::from_str(r#"{"title":"Quick Chat"}"#).unwrap();
    assert_eq!(omitted.project_id, None);
    assert_eq!(omitted.title.as_deref(), Some("Quick Chat"));

    let explicit_null: CreateThreadInput =
        serde_json::from_str(r#"{"projectId":null,"agentId":"claude"}"#).unwrap();
    assert_eq!(explicit_null.project_id, None);
    assert_eq!(explicit_null.agent_id.as_deref(), Some("claude"));

    let with_project: CreateThreadInput =
        serde_json::from_str(r#"{"projectId":"proj_123"}"#).unwrap();
    assert_eq!(with_project.project_id.as_deref(), Some("proj_123"));

    let hit = SearchHit {
        thread_id: "thr_1".into(),
        thread_title: "New Chat".into(),
        project_id: None,
        turn_id: None,
        turn_seq: None,
        snippet: "hello".into(),
        updated_at: "2026-01-01T00:00:00Z".into(),
    };
    let hit_json = serde_json::to_value(&hit).unwrap();
    assert!(hit_json["projectId"].is_null());
}

#[test]
fn turn_metadata_updated_serializes_with_expected_ipc_contract() {
    let ev = EngineEvent::TurnMetadataUpdated {
        thread_id: "thr_1".into(),
        turn_id: "turn_1".into(),
        model_id: Some("gpt-6.1-sol".into()),
        reasoning_effort: Some("high".into()),
        inference_speed: Some("fast".into()),
    };
    let json = serde_json::to_value(&ev).unwrap();
    assert_eq!(
        json,
        serde_json::json!({
            "type": "turn_metadata_updated",
            "threadId": "thr_1",
            "turnId": "turn_1",
            "modelId": "gpt-6.1-sol",
            "reasoningEffort": "high",
            "inferenceSpeed": "fast",
        })
    );
    let roundtrip: EngineEvent = serde_json::from_value(json).unwrap();
    assert!(matches!(
        roundtrip,
        EngineEvent::TurnMetadataUpdated {
            thread_id,
            turn_id,
            model_id: Some(m),
            reasoning_effort: Some(e),
            inference_speed: Some(s),
        } if thread_id == "thr_1"
            && turn_id == "turn_1"
            && m == "gpt-6.1-sol"
            && e == "high"
            && s == "fast"
    ));

    let partial = EngineEvent::TurnMetadataUpdated {
        thread_id: "thr_2".into(),
        turn_id: "turn_2".into(),
        model_id: Some("claude-sonnet-4-6".into()),
        reasoning_effort: None,
        inference_speed: None,
    };
    let partial_json = serde_json::to_value(&partial).unwrap();
    assert_eq!(partial_json["type"], "turn_metadata_updated");
    assert_eq!(partial_json["modelId"], "claude-sonnet-4-6");
    assert!(partial_json["reasoningEffort"].is_null());
    assert!(partial_json["inferenceSpeed"].is_null());
}

#[test]
fn chrome_extension_check_report_ipc_contract() {
    let report = ChromeExtensionCheckReport {
        overall_status: ChromeExtensionCheckLevel::Ok,
        ready: true,
        installed_in_browser: true,
        live_connected: true,
        extension_version: Some("1.2.1".into()),
        expected_version: "1.2.1".into(),
        builtin_extension_id: "ibljclceabclpfcnffhfimhpcbcddmon".into(),
        extension_dir: "/tmp/.ollie/browser/chrome-extension".into(),
        registered_browsers: vec!["Google Chrome".into()],
        installations: vec![ChromeExtensionInstallRecord {
            browser_name: "Google Chrome".into(),
            profile_name: "Default".into(),
            extension_id: "ibljclceabclpfcnffhfimhpcbcddmon".into(),
            enabled: true,
            unpacked: true,
            allowed_origin_matched: true,
            version: Some("1.2.1".into()),
            install_path: Some("/tmp/.ollie/browser/chrome-extension".into()),
            disable_reasons: vec![],
        }],
        ping_ms: Some(12),
        open_tab_count: Some(3),
        checked_at: "2026-12-26T14:20:11.000Z".into(),
        items: vec![
            ChromeExtensionCheckItem {
                id: "extension_files".into(),
                status: ChromeExtensionCheckLevel::Ok,
                code: "ready".into(),
                detail: "ok".into(),
            },
            ChromeExtensionCheckItem {
                id: "native_host".into(),
                status: ChromeExtensionCheckLevel::Warn,
                code: "path_mismatch".into(),
                detail: "warn".into(),
            },
            ChromeExtensionCheckItem {
                id: "browser_install".into(),
                status: ChromeExtensionCheckLevel::Error,
                code: "not_installed".into(),
                detail: "error".into(),
            },
        ],
    };

    let json = serde_json::to_value(&report).unwrap();
    assert_eq!(json["overallStatus"], "ok");
    assert_eq!(json["ready"], true);
    assert_eq!(json["installedInBrowser"], true);
    assert_eq!(json["liveConnected"], true);
    assert_eq!(json["extensionVersion"], "1.2.1");
    assert_eq!(json["expectedVersion"], "1.2.1");
    assert_eq!(json["builtinExtensionId"], "ibljclceabclpfcnffhfimhpcbcddmon");
    assert_eq!(json["extensionDir"], "/tmp/.ollie/browser/chrome-extension");
    assert_eq!(json["registeredBrowsers"], serde_json::json!(["Google Chrome"]));
    assert_eq!(json["pingMs"], 12);
    assert_eq!(json["openTabCount"], 3);
    assert_eq!(json["checkedAt"], "2026-12-26T14:20:11.000Z");

    let inst = &json["installations"][0];
    assert_eq!(inst["browserName"], "Google Chrome");
    assert_eq!(inst["profileName"], "Default");
    assert_eq!(inst["extensionId"], "ibljclceabclpfcnffhfimhpcbcddmon");
    assert_eq!(inst["enabled"], true);
    assert_eq!(inst["unpacked"], true);
    assert_eq!(inst["allowedOriginMatched"], true);
    assert_eq!(inst["version"], "1.2.1");
    assert_eq!(inst["installPath"], "/tmp/.ollie/browser/chrome-extension");
    assert_eq!(inst["disableReasons"], serde_json::json!([]));

    assert_eq!(json["items"][0]["status"], "ok");
    assert_eq!(json["items"][1]["status"], "warn");
    assert_eq!(json["items"][2]["status"], "error");

    let roundtrip: ChromeExtensionCheckReport = serde_json::from_value(json).unwrap();
    assert_eq!(roundtrip, report);
}

#[test]
fn computer_use_settings_defaults_and_camel_case_roundtrip() {
    #[cfg(target_os = "macos")]
    assert_eq!(
        default_computer_emergency_shortcut(),
        "CommandOrControl+Shift+Escape"
    );
    #[cfg(not(target_os = "macos"))]
    assert_eq!(default_computer_emergency_shortcut(), "Alt+Shift+Escape");

    let from_empty: ComputerUseSettings = serde_json::from_str("{}").unwrap();
    assert_eq!(from_empty, ComputerUseSettings::default());
    assert!(!from_empty.enabled);
    assert_eq!(from_empty.max_screenshot_dimension, 1280);
    assert!(!from_empty.allow_terminal_apps);
    assert!(from_empty.custom_blocked_apps.is_empty());
    assert_eq!(
        from_empty.emergency_stop_shortcut,
        default_computer_emergency_shortcut()
    );

    let partial: ComputerUseSettings =
        serde_json::from_str(r#"{"enabled":true,"allowTerminalApps":true}"#).unwrap();
    assert!(partial.enabled);
    assert_eq!(partial.max_screenshot_dimension, 1280);
    assert!(partial.allow_terminal_apps);
    assert!(partial.custom_blocked_apps.is_empty());
    assert_eq!(
        partial.emergency_stop_shortcut,
        default_computer_emergency_shortcut()
    );

    let custom = ComputerUseSettings {
        driver: ComputerDriver::Native,
        enabled: true,
        max_screenshot_dimension: 1568,
        allow_terminal_apps: true,
        custom_blocked_apps: vec!["1Password".into(), "com.apple.keychainaccess".into()],
        emergency_stop_shortcut: "CommandOrControl+Alt+Escape".into(),
        restore_previous_focus: true,
    };
    let json = serde_json::to_value(&custom).unwrap();
    assert_eq!(
        json,
        serde_json::json!({
            "enabled": true,
            "driver": "native",
            "maxScreenshotDimension": 1568,
            "allowTerminalApps": true,
            "customBlockedApps": ["1Password", "com.apple.keychainaccess"],
            "emergencyStopShortcut": "CommandOrControl+Alt+Escape",
            "restorePreviousFocus": true,
        })
    );
    let roundtrip: ComputerUseSettings = serde_json::from_value(json).unwrap();
    assert_eq!(roundtrip, custom);

    let settings_json = serde_json::to_value(AppSettings::default()).unwrap();
    assert_eq!(settings_json["computerUse"]["enabled"], false);
    assert_eq!(settings_json["computerUse"]["maxScreenshotDimension"], 1280);
    assert_eq!(settings_json["computerUse"]["allowTerminalApps"], false);
    assert_eq!(settings_json["computerUse"]["customBlockedApps"], serde_json::json!([]));
    assert_eq!(
        settings_json["computerUse"]["emergencyStopShortcut"],
        default_computer_emergency_shortcut()
    );
}

#[test]
fn computer_display_window_and_doctor_ipc_contract() {
    let primary_display = DesktopDisplayInfo {
        display_id: 1,
        name: "Built-in Retina Display".into(),
        x: 0,
        y: 0,
        width: 1728,
        height: 1117,
        scale_factor: 2.0,
        is_primary: true,
    };
    let secondary_display = DesktopDisplayInfo {
        display_id: 2,
        name: "Studio Display".into(),
        x: -2560,
        y: -120,
        width: 2560,
        height: 1440,
        scale_factor: 1.5,
        is_primary: false,
    };
    let disp_json = serde_json::to_value(&secondary_display).unwrap();
    assert_eq!(
        disp_json,
        serde_json::json!({
            "displayId": 2,
            "name": "Studio Display",
            "x": -2560,
            "y": -120,
            "width": 2560,
            "height": 1440,
            "scaleFactor": 1.5,
            "isPrimary": false,
        })
    );
    let disp_roundtrip: DesktopDisplayInfo = serde_json::from_value(disp_json).unwrap();
    assert_eq!(disp_roundtrip, secondary_display);

    let window = DesktopWindowInfo {
        window_id: 1024,
        app_name: "Safari".into(),
        process_name: "com.apple.Safari".into(),
        pid: 4321,
        title: "Ollie Spec".into(),
        display_id: Some(1),
        x: 120,
        y: 80,
        width: 1280,
        height: 840,
        is_focused: true,
        blocked_reason: None,
    };
    let win_json = serde_json::to_value(&window).unwrap();
    assert_eq!(
        win_json,
        serde_json::json!({
            "windowId": 1024,
            "appName": "Safari",
            "processName": "com.apple.Safari",
            "pid": 4321,
            "title": "Ollie Spec",
            "displayId": 1,
            "x": 120,
            "y": 80,
            "width": 1280,
            "height": 840,
            "isFocused": true,
            "blockedReason": null,
        })
    );
    let win_roundtrip: DesktopWindowInfo = serde_json::from_value(win_json).unwrap();
    assert_eq!(win_roundtrip, window);

    let blocked_window = DesktopWindowInfo {
        window_id: 2048,
        app_name: "Ollie".into(),
        process_name: "ollie-desktop".into(),
        pid: 9999,
        title: "Ollie Desktop".into(),
        display_id: None,
        x: 0,
        y: 0,
        width: 1200,
        height: 800,
        is_focused: false,
        blocked_reason: Some("ollie_self".into()),
    };
    let blocked_json = serde_json::to_value(&blocked_window).unwrap();
    assert!(blocked_json["displayId"].is_null());
    assert_eq!(blocked_json["blockedReason"], "ollie_self");
    let blocked_roundtrip: DesktopWindowInfo = serde_json::from_value(blocked_json).unwrap();
    assert_eq!(blocked_roundtrip, blocked_window);

    let doctor = ComputerDoctorStatus {
        cua_available: true,
        supported: true,
        platform: "macos".into(),
        screen_recording_granted: true,
        accessibility_granted: false,
        needs_restart_after_grant: true,
        displays: vec![primary_display, secondary_display],
        screenshot_count: 14,
        screenshot_bytes: 2_457_600,
        screenshots_dir: "/Users/test/.ollie/computer/screenshots".into(),
        emergency_stop_shortcut: "CommandOrControl+Shift+Escape".into(),
        shortcut_registered: true,
        error: None,
    };
    let doctor_json = serde_json::to_value(&doctor).unwrap();
    assert_eq!(doctor_json["supported"], true);
    assert_eq!(doctor_json["platform"], "macos");
    assert_eq!(doctor_json["screenRecordingGranted"], true);
    assert_eq!(doctor_json["accessibilityGranted"], false);
    assert_eq!(doctor_json["needsRestartAfterGrant"], true);
    assert_eq!(doctor_json["displays"].as_array().unwrap().len(), 2);
    assert_eq!(doctor_json["screenshotCount"], 14);
    assert_eq!(doctor_json["screenshotBytes"], 2_457_600);
    assert_eq!(
        doctor_json["screenshotsDir"],
        "/Users/test/.ollie/computer/screenshots"
    );
    assert_eq!(
        doctor_json["emergencyStopShortcut"],
        "CommandOrControl+Shift+Escape"
    );
    assert_eq!(doctor_json["shortcutRegistered"], true);
    assert!(doctor_json["error"].is_null());
    let doctor_roundtrip: ComputerDoctorStatus = serde_json::from_value(doctor_json).unwrap();
    assert_eq!(doctor_roundtrip, doctor);
}

#[test]
fn thread_computer_scope_control_status_and_events_ipc_contract() {
    assert_eq!(
        ThreadComputerScope::default(),
        ThreadComputerScope::FullDesktop
    );

    let full = ThreadComputerScope::FullDesktop;
    let full_json = serde_json::to_value(&full).unwrap();
    assert_eq!(full_json, serde_json::json!({ "mode": "full_desktop" }));
    assert_eq!(
        serde_json::from_value::<ThreadComputerScope>(full_json).unwrap(),
        full
    );

    let locked_window = ThreadComputerScope::LockedWindow {
        window_id: 77,
        pid: 1234,
        app_name: "Figma".into(),
        title: "Design System".into(),
    };
    let locked_window_json = serde_json::to_value(&locked_window).unwrap();
    assert_eq!(
        locked_window_json,
        serde_json::json!({
            "mode": "locked_window",
            "windowId": 77,
            "pid": 1234,
            "appName": "Figma",
            "title": "Design System",
        })
    );
    assert_eq!(
        serde_json::from_value::<ThreadComputerScope>(locked_window_json).unwrap(),
        locked_window
    );

    let locked_app = ThreadComputerScope::LockedApp {
        app_name: "Xcode".into(),
    };
    let locked_app_json = serde_json::to_value(&locked_app).unwrap();
    assert_eq!(
        locked_app_json,
        serde_json::json!({
            "mode": "locked_app",
            "appName": "Xcode",
        })
    );
    assert_eq!(
        serde_json::from_value::<ThreadComputerScope>(locked_app_json).unwrap(),
        locked_app
    );

    let paused = ThreadComputerScope::Paused;
    let paused_json = serde_json::to_value(&paused).unwrap();
    assert_eq!(paused_json, serde_json::json!({ "mode": "paused" }));
    assert_eq!(
        serde_json::from_value::<ThreadComputerScope>(paused_json).unwrap(),
        paused
    );

    let default_status = ComputerControlStatus::default();
    assert!(!default_status.active);
    assert_eq!(default_status.thread_id, None);
    assert_eq!(default_status.target_app, None);
    assert_eq!(default_status.target_window_title, None);
    assert_eq!(default_status.queued_count, 0);
    assert!(default_status.emergency_stop_shortcut.is_empty());

    let active_status = ComputerControlStatus {
        active: true,
        thread_id: Some("thr_42".into()),
        target_app: Some("Figma".into()),
        target_window_title: Some("Design System".into()),
        queued_count: 2,
        emergency_stop_shortcut: "CommandOrControl+Shift+Escape".into(),
        latest_screenshot_path: None,
    };
    let status_json = serde_json::to_value(&active_status).unwrap();
    assert_eq!(
        status_json,
        serde_json::json!({
            "active": true,
            "threadId": "thr_42",
            "targetApp": "Figma",
            "targetWindowTitle": "Design System",
            "queuedCount": 2,
            "emergencyStopShortcut": "CommandOrControl+Shift+Escape",
        })
    );
    assert_eq!(
        serde_json::from_value::<ComputerControlStatus>(status_json).unwrap(),
        active_status
    );

    let control_event = EngineEvent::ComputerControlChanged {
        status: active_status.clone(),
    };
    let control_event_json = serde_json::to_value(&control_event).unwrap();
    assert_eq!(
        control_event_json,
        serde_json::json!({
            "type": "computer_control_changed",
            "status": {
                "active": true,
                "threadId": "thr_42",
                "targetApp": "Figma",
                "targetWindowTitle": "Design System",
                "queuedCount": 2,
                "emergencyStopShortcut": "CommandOrControl+Shift+Escape",
            },
        })
    );
    let control_roundtrip: EngineEvent = serde_json::from_value(control_event_json).unwrap();
    assert!(matches!(
        control_roundtrip,
        EngineEvent::ComputerControlChanged { status } if status == active_status
    ));

    let scope_event = EngineEvent::ThreadComputerScopeChanged {
        thread_id: "thr_42".into(),
        scope: locked_window.clone(),
    };
    let scope_event_json = serde_json::to_value(&scope_event).unwrap();
    assert_eq!(
        scope_event_json,
        serde_json::json!({
            "type": "thread_computer_scope_changed",
            "threadId": "thr_42",
            "scope": {
                "mode": "locked_window",
                "windowId": 77,
                "pid": 1234,
                "appName": "Figma",
                "title": "Design System",
            },
        })
    );
    let scope_roundtrip: EngineEvent = serde_json::from_value(scope_event_json).unwrap();
    assert!(matches!(
        scope_roundtrip,
        EngineEvent::ThreadComputerScopeChanged { thread_id, scope }
            if thread_id == "thr_42" && scope == locked_window
    ));
}

#[test]
fn ssh_mcp_server_rejects_all_builtin_servers_and_non_stdio_transports() {
    for builtin in [
        "ollie_browser",
        "ollie_computer",
        "ollie_prototype",
        "OLLIE_PROTOTYPE",
    ] {
        let grant = SshMcpServer {
            id: builtin.into(),
            command: "tool".into(),
            args: vec![],
        };
        assert!(!grant.portable(), "builtin server {builtin} must not be portable");
    }

    let valid = SshMcpServer {
        id: "docs".into(),
        command: "docs-cli".into(),
        args: vec!["--stdio".into()],
    };
    assert!(valid.portable());

    let stdio_cfg = McpServerConfig {
        id: "docs".into(),
        transport: McpTransport::Stdio,
        command: "docs-cli".into(),
        args: vec!["--stdio".into()],
        enabled: true,
        ..Default::default()
    };
    assert!(valid.matches(&stdio_cfg));

    let http_cfg = McpServerConfig {
        transport: McpTransport::StreamableHttp,
        ..stdio_cfg
    };
    assert!(!valid.matches(&http_cfg));
}
