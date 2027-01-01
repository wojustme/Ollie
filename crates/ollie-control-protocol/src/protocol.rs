//! Versioned Remote Control API DTOs and compile-time method whitelist.

use std::collections::BTreeMap;

use ollie_core::{
    AgentDoctorItem, AgentExecutionMode, AgentModelDescriptor, AgentOverrideConfig,
    ApprovalRequest, AttachmentRef, CustomAgentConfig, LandWorktreeResult, LandingRequest,
    LlmConfig, ProjectRecord, PrototypeSummary, QuestionRequest, QueueEntry, SendMessageInput,
    ThreadRecord, TurnRecord, WorktreeDiffResponse,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::identity::{OllieHostRef, PairingInvite, PROTOCOL_VERSION};

/// Desktop settings governing the LAN remote control service and power policy.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteControlSettings {
    #[serde(default)]
    pub enabled: bool,
    /// Prevent idle sleep on AC power while remote control is enabled.
    #[serde(default = "default_true")]
    pub keep_awake_on_ac: bool,
    /// Keep awake on battery only while a turn is running or approval/question gates are pending.
    #[serde(default = "default_true")]
    pub keep_awake_on_battery_when_busy: bool,
    /// Newly created local/SSH projects are automatically visible to devices with `all_*` scope.
    #[serde(default = "default_true")]
    pub auto_include_new_projects: bool,
    /// Preferred LAN listen port (0 = ephemeral; default 51820).
    #[serde(default = "default_port")]
    pub listen_port: u16,
}

fn default_true() -> bool {
    true
}

fn default_port() -> u16 {
    51820
}

impl Default for RemoteControlSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            keep_awake_on_ac: true,
            keep_awake_on_battery_when_busy: true,
            auto_include_new_projects: true,
            listen_port: default_port(),
        }
    }
}

/// Authorized project & direct-chat visibility scope for a paired mobile device.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceScope {
    /// When true, all local projects except those in `excluded_project_ids` are visible.
    #[serde(default = "default_true")]
    pub all_local_projects: bool,
    /// When true, all SSH projects currently connected on desktop are visible (minus exclusions).
    #[serde(default = "default_true")]
    pub all_online_ssh_projects: bool,
    /// Explicit allowlist used when `all_local_projects` / `all_online_ssh_projects` is false.
    #[serde(default)]
    pub project_ids: Vec<String>,
    /// Explicit exclusions when wildcard project access is enabled.
    #[serde(default)]
    pub excluded_project_ids: Vec<String>,
    /// Allow project-less direct chats (`thread.project_id == None`).
    #[serde(default = "default_true")]
    pub allow_direct_chats: bool,
}

impl Default for DeviceScope {
    fn default() -> Self {
        Self {
            all_local_projects: true,
            all_online_ssh_projects: true,
            project_ids: Vec::new(),
            excluded_project_ids: Vec::new(),
            allow_direct_chats: true,
        }
    }
}

impl DeviceScope {
    pub fn allows_project(&self, project: &ProjectRecord) -> bool {
        if self
            .excluded_project_ids
            .iter()
            .any(|id| id == &project.project_id)
        {
            return false;
        }
        if self.project_ids.iter().any(|id| id == &project.project_id) {
            return true;
        }
        if project.ssh.is_some() {
            self.all_online_ssh_projects
        } else {
            self.all_local_projects
        }
    }

    pub fn allows_direct_chat(&self) -> bool {
        self.allow_direct_chats
    }
}

/// Per-device operational capabilities granted on Desktop.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCapabilities {
    #[serde(default = "default_true")]
    pub read: bool,
    #[serde(default = "default_true")]
    pub send: bool,
    #[serde(default = "default_true")]
    pub approve_once: bool,
    /// Allow bidirectional execution mode elevation (up to project ceiling / SSH rules)
    /// and multi-scope approvals (`allow_turn`, `allow_session`, `allow_always`).
    #[serde(default = "default_true")]
    pub elevate_permissions: bool,
    #[serde(default = "default_true")]
    pub answer: bool,
    #[serde(default = "default_true")]
    pub control: bool,
    #[serde(default = "default_true")]
    pub manage_threads: bool,
    #[serde(default = "default_true")]
    pub workspace_actions: bool,
    #[serde(default = "default_true")]
    pub upload_attachments: bool,
}

impl Default for DeviceCapabilities {
    fn default() -> Self {
        Self {
            read: true,
            send: true,
            approve_once: true,
            elevate_permissions: true,
            answer: true,
            control: true,
            manage_threads: true,
            workspace_actions: true,
            upload_attachments: true,
        }
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MobilePlatform {
    Ios,
    Android,
    Unknown,
}

/// Persisted metadata for a paired mobile device.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDeviceRecord {
    pub device_id: String,
    pub device_pubkey_b64: String,
    pub device_fingerprint: String,
    pub display_name: String,
    pub platform: MobilePlatform,
    pub scope: DeviceScope,
    pub capabilities: DeviceCapabilities,
    pub auth_version: i64,
    pub created_at: String,
    pub last_seen_at: Option<String>,
    pub revoked_at: Option<String>,
    #[serde(default)]
    pub online: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_addr: Option<String>,
}

/// Incoming pairing request awaiting local confirmation on Desktop.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPairingRequest {
    pub request_id: String,
    pub invite_id: String,
    pub device_pubkey_b64: String,
    pub device_fingerprint: String,
    pub display_name: String,
    pub platform: MobilePlatform,
    pub sas_code: String,
    pub peer_addr: String,
    pub created_at: String,
}

/// Live Desktop Remote Control overview shown in Settings -> Remote Control.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteControlStatus {
    pub enabled: bool,
    pub listening: bool,
    pub host: OllieHostRef,
    pub lan_endpoints: Vec<String>,
    pub mdns_active: bool,
    pub settings: RemoteControlSettings,
    pub active_invite: Option<PairingInvite>,
    pub pending_requests: Vec<PendingPairingRequest>,
    pub devices: Vec<RemoteDeviceRecord>,
    pub on_battery: bool,
    pub keep_awake_active: bool,
    pub minimize_to_tray_enforced: bool,
}

/// Structured error codes returned across the remote wire protocol.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteErrorCode {
    Unauthorized,
    Forbidden,
    ModeElevationDenied,
    ComputerUseDisabled,
    SshDisconnected,
    StaleState,
    AlreadyResolved,
    ResyncRequired,
    UpgradeRequired,
    RateLimited,
    Conflict,
    InvalidInput,
    NotFound,
    SaveFailed,
    DeliveryUnknown,
    HostOffline,
    IdentityChanged,
    PairingExpired,
    ConnectionReplaced,
    Internal,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteError {
    pub code: RemoteErrorCode,
    pub message: String,
}

/// Mobile approval decision: supports full desktop-parity scopes when the device has
/// `elevate_permissions` enabled, and falls back to strict `AllowOnce` / `Deny` otherwise.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteApprovalDecision {
    #[serde(alias = "allow")]
    AllowOnce,
    AllowTurn,
    AllowSession,
    AllowAlways,
    Deny,
}

impl RemoteApprovalDecision {
    pub fn requires_elevation(self) -> bool {
        matches!(self, Self::AllowTurn | Self::AllowSession | Self::AllowAlways)
    }
}

/// Authoritative per-thread queue control state managed by `OllieEngine`.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadQueueState {
    pub thread_id: String,
    pub paused: bool,
    pub editing_by: Option<String>,
    pub revision: i64,
    pub entries: Vec<QueueEntry>,
}

/// Initial encrypted handshake payload sent inside Noise IK message 1 by the mobile client.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum HandshakeClientPayload {
    /// Pair a new mobile device using either QR one-time secret or mDNS/manual 6-digit dynamic PIN.
    Pair {
        protocol_version: u32,
        #[serde(default)]
        invite_id: Option<String>,
        #[serde(default)]
        secret_b64: Option<String>,
        #[serde(default)]
        dynamic_pin: Option<String>,
        display_name: String,
        platform: MobilePlatform,
    },
    /// Authenticate an already paired mobile device.
    Connect {
        protocol_version: u32,
        display_name: String,
        platform: MobilePlatform,
        connection_generation: u64,
    },
}

/// Responder payload returned inside Noise IK message 2 by Desktop.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum HandshakeServerPayload {
    PairingPending {
        protocol_version: u32,
        request_id: String,
        host: OllieHostRef,
    },
    Authenticated {
        protocol_version: u32,
        server_epoch: String,
        device_id: String,
        auth_version: i64,
        host: OllieHostRef,
    },
    Rejected {
        error: RemoteError,
    },
}

/// Top-level encrypted WebSocket frame after Noise IK transport mode begins.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WireFrame {
    /// First authenticated activation frame proving liveness before replacing an older connection.
    Activate {
        protocol_version: u32,
        connection_generation: u64,
    },
    Activated {
        server_epoch: String,
        cursor: u64,
        connection_generation: u64,
    },
    PairingDecision {
        approved: bool,
        #[serde(default)]
        device_id: Option<String>,
        #[serde(default)]
        auth_version: Option<i64>,
        #[serde(default)]
        server_epoch: Option<String>,
        #[serde(default)]
        error: Option<RemoteError>,
    },
    Request(ControlRequest),
    Response(ControlResponse),
    Event(Box<SequencedControlEvent>),
    Ping {
        ts_ms: i64,
    },
    Pong {
        ts_ms: i64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlRequest {
    pub protocol_version: u32,
    pub request_id: String,
    pub payload: RemoteRequestPayload,
}

impl ControlRequest {
    pub fn new(request_id: impl Into<String>, payload: RemoteRequestPayload) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            request_id: request_id.into(),
            payload,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlResponse {
    pub request_id: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RemoteError>,
}

impl ControlResponse {
    pub fn ok(request_id: String, value: impl Serialize) -> Self {
        Self {
            request_id,
            ok: true,
            result: serde_json::to_value(value).ok(),
            error: None,
        }
    }

    pub fn err(request_id: String, code: RemoteErrorCode, message: impl Into<String>) -> Self {
        Self {
            request_id,
            ok: false,
            result: None,
            error: Some(RemoteError {
                code,
                message: message.into(),
            }),
        }
    }
}

/// Compile-time whitelisted Remote Control API methods.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "method", content = "params", rename_all = "snake_case")]
pub enum RemoteRequestPayload {
    SessionBootstrap,
    SessionResume {
        server_epoch: String,
        last_cursor: u64,
        auth_version: i64,
    },
    ProjectsList,
    ThreadsList {
        #[serde(default)]
        project_id: Option<String>,
        #[serde(default)]
        include_archived: bool,
    },
    TurnsPage {
        thread_id: String,
        #[serde(default)]
        before_seq: Option<i64>,
        #[serde(default)]
        limit: Option<usize>,
    },
    ThreadsCreate {
        #[serde(default)]
        project_id: Option<String>,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        agent_id: Option<String>,
        #[serde(default)]
        model_id: Option<String>,
    },
    ThreadsUpdateMeta {
        thread_id: String,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        pinned: Option<bool>,
        #[serde(default)]
        archived: Option<bool>,
    },
    /// Inspect local git worktree / chat file state before deleting a thread.
    ThreadsPreviewDelete {
        thread_id: String,
    },
    /// Permanently delete a thread's conversation history, optionally removing a clean local worktree.
    ThreadsDelete {
        thread_id: String,
        #[serde(default = "default_true")]
        keep_workspaces: bool,
    },
    /// Switch ready Agent/model/reasoning effort/inference speed or update `execution_mode`.
    ThreadsUpdateConfig {
        thread_id: String,
        #[serde(default)]
        agent_id: Option<String>,
        #[serde(default)]
        model_id: Option<Option<String>>,
        #[serde(default)]
        reasoning_effort: Option<Option<String>>,
        #[serde(default)]
        inference_speed: Option<Option<String>>,
        #[serde(default)]
        execution_mode: Option<AgentExecutionMode>,
    },
    /// Fetch live desktop & connected SSH Agent doctor items, custom agents, overrides, and sanitized built-in LLM catalog.
    AgentsCatalog,
    /// Dynamically probe/refresh discovered models for a specific Agent on Desktop.
    AgentsRefreshModels {
        agent_id: String,
        #[serde(default)]
        force: bool,
    },
    AttachmentsUploadImage {
        filename: String,
        data_b64: String,
    },
    MessagesSend {
        thread_id: String,
        prompt: String,
        #[serde(default)]
        attachments: Vec<AttachmentRef>,
        #[serde(default)]
        expected_history_epoch: Option<i64>,
        #[serde(default)]
        expected_queue_revision: Option<i64>,
        #[serde(default)]
        execution_mode: Option<AgentExecutionMode>,
    },
    QueueList {
        thread_id: String,
    },
    QueuePause {
        thread_id: String,
        expected_revision: i64,
    },
    QueueResume {
        thread_id: String,
        expected_revision: i64,
    },
    QueueRemove {
        thread_id: String,
        target_request_id: String,
        expected_revision: i64,
    },
    QueueReorder {
        thread_id: String,
        request_ids: Vec<String>,
        expected_revision: i64,
    },
    QueueSteer {
        thread_id: String,
        target_request_id: String,
        expected_turn_id: String,
        expected_revision: i64,
    },
    QueueReplace {
        thread_id: String,
        target_request_id: String,
        prompt: String,
        #[serde(default)]
        attachments: Vec<AttachmentRef>,
        expected_revision: i64,
    },
    QueueApplySettings {
        thread_id: String,
        target_request_id: String,
        expected_revision: i64,
    },
    ApprovalsResolve {
        approval_id: String,
        #[serde(default)]
        expected_turn_id: Option<String>,
        #[serde(default)]
        preview_hash: Option<String>,
        decision: RemoteApprovalDecision,
    },
    QuestionsAnswer {
        question_id: String,
        answer: String,
    },
    TurnsCancel {
        thread_id: String,
        expected_turn_id: String,
    },
    TurnsSteer {
        thread_id: String,
        expected_turn_id: String,
        note: String,
    },
    TurnsSetOlliePaused {
        thread_id: String,
        expected_turn_id: String,
        paused: bool,
    },
    WorkspaceDiff {
        thread_id: String,
    },
    WorkspacePreviewLandWorktree {
        thread_id: String,
        target_branch: String,
    },
    WorkspaceLandWorktree {
        thread_id: String,
        request: LandingRequest,
    },
    WorkspacePreviewRecovery {
        thread_id: String,
        target_seq: i64,
    },
    WorkspaceApplyRecovery {
        thread_id: String,
        stamp: Value,
    },
    PrototypesList {
        thread_id: String,
    },
    PrototypesGet {
        thread_id: String,
        prototype_id: String,
        version: u32,
    },
    DevicesSelfStatus,
    DevicesDisconnectSelf,
}

impl RemoteRequestPayload {
    pub fn method_name(&self) -> &'static str {
        match self {
            Self::SessionBootstrap => "session.bootstrap",
            Self::SessionResume { .. } => "session.resume",
            Self::ProjectsList => "projects.list",
            Self::ThreadsList { .. } => "threads.list",
            Self::TurnsPage { .. } => "turns.page",
            Self::ThreadsCreate { .. } => "threads.create",
            Self::ThreadsUpdateMeta { .. } => "threads.update_meta",
            Self::ThreadsPreviewDelete { .. } => "threads.preview_delete",
            Self::ThreadsDelete { .. } => "threads.delete",
            Self::ThreadsUpdateConfig { .. } => "threads.update_config",
            Self::AgentsCatalog => "agents.catalog",
            Self::AgentsRefreshModels { .. } => "agents.refresh_models",
            Self::AttachmentsUploadImage { .. } => "attachments.upload_image",
            Self::MessagesSend { .. } => "messages.send",
            Self::QueueList { .. } => "queue.list",
            Self::QueuePause { .. } => "queue.pause",
            Self::QueueResume { .. } => "queue.resume",
            Self::QueueRemove { .. } => "queue.remove",
            Self::QueueReorder { .. } => "queue.reorder",
            Self::QueueSteer { .. } => "queue.steer",
            Self::QueueReplace { .. } => "queue.replace",
            Self::QueueApplySettings { .. } => "queue.apply_settings",
            Self::ApprovalsResolve { .. } => "approvals.resolve",
            Self::QuestionsAnswer { .. } => "questions.answer",
            Self::TurnsCancel { .. } => "turns.cancel",
            Self::TurnsSteer { .. } => "turns.steer",
            Self::TurnsSetOlliePaused { .. } => "turns.set_ollie_paused",
            Self::WorkspaceDiff { .. } => "workspace.diff",
            Self::WorkspacePreviewLandWorktree { .. } => "workspace.preview_land_worktree",
            Self::WorkspaceLandWorktree { .. } => "workspace.land_worktree",
            Self::WorkspacePreviewRecovery { .. } => "workspace.preview_recovery",
            Self::WorkspaceApplyRecovery { .. } => "workspace.apply_recovery",
            Self::PrototypesList { .. } => "prototypes.list",
            Self::PrototypesGet { .. } => "prototypes.get",
            Self::DevicesSelfStatus => "devices.self_status",
            Self::DevicesDisconnectSelf => "devices.disconnect_self",
        }
    }
}

/// Authorized bootstrap snapshot returned by `session.bootstrap`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBootstrapSnapshot {
    pub server_epoch: String,
    pub cursor: u64,
    pub auth_version: i64,
    pub host: OllieHostRef,
    pub device: RemoteDeviceRecord,
    pub projects: Vec<ProjectRecord>,
    pub connected_ssh_identities: Vec<String>,
    pub threads: Vec<ThreadRecord>,
    pub pending_approvals: Vec<ApprovalRequest>,
    pub pending_questions: Vec<QuestionRequest>,
    pub queues: Vec<ThreadQueueState>,
    pub running_turns: Vec<ActiveTurnSummary>,
    pub desktop_on_battery: bool,
    pub desktop_keep_awake_active: bool,
    #[serde(default)]
    pub custom_agents: Vec<CustomAgentConfig>,
    #[serde(default)]
    pub agent_overrides: BTreeMap<String, AgentOverrideConfig>,
    #[serde(default)]
    pub llm_config: LlmConfig,
    #[serde(default)]
    pub ssh_agents: BTreeMap<String, Vec<AgentDoctorItem>>,
}

/// Live Agent & model catalog synced from Desktop to power desktop-parity Composer configuration on Mobile.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAgentsCatalog {
    #[serde(default)]
    pub doctor_items: Vec<AgentDoctorItem>,
    #[serde(default)]
    pub ssh_agents: BTreeMap<String, Vec<AgentDoctorItem>>,
    #[serde(default)]
    pub custom_agents: Vec<CustomAgentConfig>,
    #[serde(default)]
    pub agent_overrides: BTreeMap<String, AgentOverrideConfig>,
    #[serde(default)]
    pub llm_config: LlmConfig,
}

/// Response payload for `agents.refresh_models`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAgentModelsResult {
    pub agent_id: String,
    #[serde(default)]
    pub models: Vec<AgentModelDescriptor>,
    #[serde(default)]
    pub supported_efforts: Vec<String>,
    #[serde(default)]
    pub supported_speeds: Vec<String>,
    #[serde(default)]
    pub live: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveTurnSummary {
    pub thread_id: String,
    pub turn_id: String,
}

/// Receipt returned immediately when a remote message is durably persisted on Desktop.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSendReceipt {
    pub request_id: String,
    pub thread_id: String,
    pub stage: MessageDeliveryStage,
    pub queue_revision: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageDeliveryStage {
    Persisted,
    Queued,
    Running,
    Completed,
}

/// Sequenced control event streamed to an authorized mobile device.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SequencedControlEvent {
    pub server_epoch: String,
    pub cursor: u64,
    pub auth_version: i64,
    pub payload: ControlEventPayload,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ControlEventPayload {
    ProjectUpdated {
        project: ProjectRecord,
    },
    ProjectDeleted {
        project_id: String,
    },
    ThreadUpdated {
        thread: ThreadRecord,
    },
    ThreadDeleted {
        thread_id: String,
    },
    TurnStarted {
        turn: TurnRecord,
    },
    TurnDelta {
        thread_id: String,
        turn_id: String,
        text_delta: Option<String>,
        reasoning_delta: Option<String>,
    },
    TurnFinished {
        turn: TurnRecord,
    },
    ApprovalRequested {
        approval: ApprovalRequest,
    },
    ApprovalResolved {
        approval: ApprovalRequest,
    },
    QuestionRequested {
        question: QuestionRequest,
    },
    QuestionResolved {
        question: QuestionRequest,
    },
    QueueUpdated {
        queue: ThreadQueueState,
    },
    PrototypeChanged {
        thread_id: String,
        prototype: PrototypeSummary,
    },
    SshStatusChanged {
        identity: String,
        connected: bool,
        #[serde(default)]
        agents: Vec<AgentDoctorItem>,
    },
    PowerStatusChanged {
        on_battery: bool,
        keep_awake_active: bool,
    },
    ScopeChanged {
        auth_version: i64,
        resync_required: bool,
    },
    DeviceRevoked {
        reason: String,
    },
    /// Generic pass-through for filtered engine events (e.g. ToolCallUpdated, PlanUpdated).
    EngineEvent {
        thread_id: Option<String>,
        event: Value,
    },
}

/// Helper response payload for `workspace.land_worktree` & `workspace.diff`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDiffResult {
    pub thread_id: String,
    pub diff: WorktreeDiffResponse,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteLandResult {
    pub thread_id: String,
    pub result: LandWorktreeResult,
}

/// Validate that a remote client never elevates `execution_mode` above the current thread mode.
pub fn validate_lower_only_mode(
    current: AgentExecutionMode,
    requested: AgentExecutionMode,
) -> Result<AgentExecutionMode, RemoteError> {
    if requested > current {
        return Err(RemoteError {
            code: RemoteErrorCode::ModeElevationDenied,
            message: format!(
                "Remote devices cannot elevate execution mode from {:?} to {:?}. Lower or keep the current mode, or change it on Desktop.",
                current, requested
            ),
        });
    }
    Ok(requested)
}

/// Helper to build a `SendMessageInput` from a validated mobile request.
pub fn build_remote_send_input(
    thread_id: String,
    prompt: String,
    attachments: Vec<AttachmentRef>,
    execution_mode: Option<AgentExecutionMode>,
) -> SendMessageInput {
    SendMessageInput {
        thread_id,
        prompt,
        attachments,
        agent_id: None,
        model_id: None,
        reasoning_effort: None,
        inference_speed: None,
        execution_mode,
        allow_project_read: false,
        project_read_version: None,
        tool_grants: Vec::new(),
        ollie_skill: None,
        auto_review: false,
        edit_from_seq: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lower_only_ratchet_allows_same_or_lower_and_blocks_elevation() {
        assert_eq!(
            validate_lower_only_mode(AgentExecutionMode::Auto, AgentExecutionMode::Auto).unwrap(),
            AgentExecutionMode::Auto
        );
        assert_eq!(
            validate_lower_only_mode(AgentExecutionMode::Auto, AgentExecutionMode::Supervised)
                .unwrap(),
            AgentExecutionMode::Supervised
        );
        assert_eq!(
            validate_lower_only_mode(AgentExecutionMode::Supervised, AgentExecutionMode::Plan)
                .unwrap(),
            AgentExecutionMode::Plan
        );

        let err = validate_lower_only_mode(
            AgentExecutionMode::Supervised,
            AgentExecutionMode::AcceptEdits,
        )
        .unwrap_err();
        assert_eq!(err.code, RemoteErrorCode::ModeElevationDenied);

        let err2 =
            validate_lower_only_mode(AgentExecutionMode::AcceptEdits, AgentExecutionMode::Auto)
                .unwrap_err();
        assert_eq!(err2.code, RemoteErrorCode::ModeElevationDenied);
    }

    #[test]
    fn default_device_scope_includes_local_online_ssh_and_direct_chats() {
        let scope = DeviceScope::default();
        assert!(scope.all_local_projects);
        assert!(scope.all_online_ssh_projects);
        assert!(scope.allow_direct_chats);
    }
}
