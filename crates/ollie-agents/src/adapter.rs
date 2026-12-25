//! One transport-neutral invocation. Keep protocol-specific control messages and
//! wire formats inside their adapters rather than exposing them to the host.
use crate::{
    protocol::{
        acp::{run_acp_turn, AcpWarmPool},
        claude::run_claude_turn,
        codex::{run_codex_turn, CodexWarmPool},
        stdio::run_stdio_turn,
        SteerRequest,
    },
    AgentError, AgentEventCallback, AgentManifest, AgentRuntime, AgentTurnOutcome,
    AgentTurnRequest, CancellationToken, PermissionGate, QuestionGate,
};
use async_trait::async_trait;
use ollie_core::AgentProtocolKind;
use std::sync::Arc;
use tokio::sync::mpsc;

pub(crate) struct Invocation<'a> {
    pub runtime: &'a AgentRuntime,
    pub manifest: &'a AgentManifest,
    pub request: &'a AgentTurnRequest,
    pub events: &'a AgentEventCallback,
    pub permissions: Arc<dyn PermissionGate>,
    pub questions: Arc<dyn QuestionGate>,
    pub cancel: CancellationToken,
}
#[async_trait]
pub(crate) trait AgentAdapter: Sync {
    async fn run(
        invocation: Invocation<'_>,
        controls: mpsc::Receiver<SteerRequest>,
    ) -> Result<AgentTurnOutcome, AgentError>;
}
pub(crate) struct Codex;
pub(crate) struct Acp;
pub(crate) struct Legacy;
#[async_trait]
impl AgentAdapter for Codex {
    async fn run(
        i: Invocation<'_>,
        rx: mpsc::Receiver<SteerRequest>,
    ) -> Result<AgentTurnOutcome, AgentError> {
        // A review workspace is temporary. No ordinary turn may inherit its CLI process
        // or share an existing app-server with another working directory.
        let isolated = i
            .request
            .is_peer_review()
            .then(|| Arc::new(CodexWarmPool::default()));
        let result = run_codex_turn(
            isolated.as_ref().unwrap_or(&i.runtime.codex_pool),
            i.manifest,
            i.request,
            i.events,
            i.permissions,
            i.questions,
            i.cancel,
            rx,
        )
        .await;
        if let Some(pool) = isolated {
            pool.shutdown_all().await;
        }
        result
    }
}
#[async_trait]
impl AgentAdapter for Acp {
    async fn run(
        i: Invocation<'_>,
        rx: mpsc::Receiver<SteerRequest>,
    ) -> Result<AgentTurnOutcome, AgentError> {
        let isolated = i
            .request
            .is_peer_review()
            .then(|| Arc::new(AcpWarmPool::default()));
        let result = run_acp_turn(
            isolated.as_ref().unwrap_or(&i.runtime.acp_pool),
            i.manifest,
            i.request,
            i.events,
            i.permissions,
            i.questions,
            i.cancel,
            rx,
        )
        .await;
        if let Some(pool) = isolated {
            pool.shutdown_all().await;
        }
        result
    }
}
#[async_trait]
impl AgentAdapter for Legacy {
    async fn run(
        i: Invocation<'_>,
        rx: mpsc::Receiver<SteerRequest>,
    ) -> Result<AgentTurnOutcome, AgentError> {
        match i.manifest.protocol {
            AgentProtocolKind::ClaudeStreamJson => {
                run_claude_turn(
                    &i.runtime.claude_pool,
                    i.manifest,
                    i.request,
                    i.events,
                    i.permissions,
                    i.questions,
                    i.cancel,
                    rx,
                )
                .await
            }
            _ => {
                run_stdio_turn(
                    i.manifest,
                    i.request,
                    i.events,
                    i.permissions,
                    i.questions,
                    i.cancel,
                    rx,
                )
                .await
            }
        }
    }
}
