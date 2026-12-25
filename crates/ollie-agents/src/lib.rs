//! Async multi-CLI agent runtime for Ollie Desktop.
//!
//! Pure Rust implementation supporting OpenAI Codex (`codex app-server`),
//! Claude Code (`claude -p --output-format stream-json`), ACP v1 agents
//! (`agy acp`, `dsh --profile acp`, custom ACP), and
//! generic/DSH headless stdio CLIs on macOS (Intel + Apple Silicon) and Windows 11.

mod adapter;
pub mod doctor;
pub mod manifest;
pub mod process;
pub mod protocol;
pub mod runtime;

pub use doctor::{probe_manifest, run_doctor, run_doctor_for_manifests, DEFAULT_DOCTOR_PROBE_TIMEOUT};
pub use manifest::{
    build_sanitized_env, builtin_fallback_models, builtin_manifest, builtin_manifests,
    builtin_supported_efforts, current_host_env, enrich_path, enrich_path_for_dirs,
    manifest_from_custom, AgentCapabilities, AgentManifest, BASE_ENV_ALLOWLIST,
};
pub use process::{
    resolve_executable, spawn_agent_process, spawn_probe_process, terminate_child, ProcessError,
    CREATE_NO_WINDOW,
};
pub use protocol::{
    compute_mcp_signature, ActivityWatchdog, AgentError, AgentEventCallback, AgentRuntimeEvent,
    AgentTurnOutcome, AgentTurnRequest, ApprovalOptionHint, ApprovalOptionKind, ApprovalPrompt,
    AutoAllowPermissionGate, CancelQuestionGate, CancellationToken, ContextBlock,
    FailClosedPermissionGate, PermissionGate, QuestionGate, QuestionPrompt, ResolvedMcpServer,
    TurnOutcomeStatus, DEFAULT_IDLE_TIMEOUT, DEFAULT_WARM_POOL_TTL,
};
pub use runtime::{AgentModelProbeResult, AgentRuntime};
