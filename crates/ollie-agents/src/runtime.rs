//! High-level `AgentRuntime` facade managing manifests, warm process pools,
//! active turn steering & cancellation, discovered model catalogs, doctor probes,
//! and graceful shutdown.

use ollie_core::{
    AgentDoctorItem, AgentModelDescriptor, AgentOverrideConfig, AgentProtocolKind,
    CustomAgentConfig,
};
use parking_lot::{Mutex, RwLock};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tracing::{debug, info};

use crate::doctor::run_doctor_with_overrides;
use crate::manifest::{builtin_manifest, builtin_manifests, manifest_from_custom, AgentManifest};
use crate::protocol::acp::{run_acp_turn, AcpWarmPool};
use crate::protocol::claude::{run_claude_turn, ClaudeWarmPool};
use crate::protocol::codex::{run_codex_turn, CodexWarmPool};
use crate::protocol::stdio::run_stdio_turn;
use crate::protocol::{
    AgentError, AgentEventCallback, AgentRuntimeEvent, AgentTurnOutcome, AgentTurnRequest,
    CancellationToken, PermissionGate, QuestionGate, DEFAULT_WARM_POOL_TTL,
};

struct ActiveTurnControl {
    cancel: CancellationToken,
    steer_tx: mpsc::UnboundedSender<String>,
}

/// High-level multi-CLI agent runtime shared across the desktop application.
pub struct AgentRuntime {
    codex_pool: Arc<CodexWarmPool>,
    acp_pool: Arc<AcpWarmPool>,
    claude_pool: Arc<ClaudeWarmPool>,
    custom_agents: RwLock<Vec<CustomAgentConfig>>,
    agent_overrides: RwLock<BTreeMap<String, AgentOverrideConfig>>,
    active_turns: Mutex<HashMap<String, ActiveTurnControl>>,
    discovered_models: RwLock<HashMap<String, Vec<AgentModelDescriptor>>>,
}

impl Default for AgentRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl AgentRuntime {
    /// Creates a new runtime with default 10-minute warm process pool idle TTLs.
    pub fn new() -> Self {
        Self::with_warm_ttl(DEFAULT_WARM_POOL_TTL)
    }

    /// Creates a new runtime with a custom warm pool idle TTL (useful for tests).
    pub fn with_warm_ttl(warm_ttl: Duration) -> Self {
        Self {
            codex_pool: Arc::new(CodexWarmPool::new(warm_ttl)),
            acp_pool: Arc::new(AcpWarmPool::new(warm_ttl)),
            claude_pool: Arc::new(ClaudeWarmPool::new(warm_ttl)),
            custom_agents: RwLock::new(Vec::new()),
            agent_overrides: RwLock::new(BTreeMap::new()),
            active_turns: Mutex::new(HashMap::new()),
            discovered_models: RwLock::new(HashMap::new()),
        }
    }

    /// Replaces the entire list of user-registered custom CLI agents.
    pub fn set_custom_agents(&self, configs: Vec<CustomAgentConfig>) {
        *self.custom_agents.write() = configs;
    }

    /// Replaces per-agent user overrides (`binary_path`, `enabled`, `custom_models`).
    pub fn set_agent_overrides(&self, overrides: BTreeMap<String, AgentOverrideConfig>) {
        *self.agent_overrides.write() = overrides;
    }

    /// Inserts or updates a single custom CLI agent configuration.
    pub fn upsert_custom_agent(&self, config: CustomAgentConfig) {
        let mut guard = self.custom_agents.write();
        if let Some(existing) = guard.iter_mut().find(|c| c.agent_id == config.agent_id) {
            *existing = config;
        } else {
            guard.push(config);
        }
    }

    /// Removes a custom CLI agent configuration by ID.
    pub fn remove_custom_agent(&self, agent_id: &str) {
        self.custom_agents
            .write()
            .retain(|c| c.agent_id != agent_id);
    }

    /// Lists all active manifests (5 builtins + enabled custom agents) with overrides applied.
    pub fn list_manifests(&self) -> Vec<AgentManifest> {
        let mut manifests = builtin_manifests();
        let custom = self.custom_agents.read();
        for cfg in custom.iter() {
            if cfg.enabled {
                manifests.push(manifest_from_custom(cfg));
            }
        }
        let overrides = self.agent_overrides.read();
        for manifest in &mut manifests {
            if let Some(ov) = overrides.get(&manifest.id) {
                manifest.apply_override(ov);
            }
        }
        manifests
    }

    /// Resolves a manifest by agent ID (checking builtins first, then custom agents),
    /// applying any persisted per-agent overrides.
    pub fn resolve_manifest(&self, agent_id: &str) -> Option<AgentManifest> {
        let mut resolved = if let Some(m) = builtin_manifest(agent_id) {
            Some(m)
        } else {
            let custom = self.custom_agents.read();
            custom
                .iter()
                .find(|c| c.enabled && c.agent_id == agent_id)
                .map(manifest_from_custom)
        }?;
        if let Some(ov) = self.agent_overrides.read().get(agent_id) {
            resolved.apply_override(ov);
        }
        Some(resolved)
    }

    /// Returns any passively discovered models cached for the given agent ID.
    pub fn discovered_models(&self, agent_id: &str) -> Option<Vec<AgentModelDescriptor>> {
        self.discovered_models.read().get(agent_id).cloned()
    }

    /// Returns whether a turn is currently running for `thread_id`.
    pub fn is_turn_active(&self, thread_id: &str) -> bool {
        self.active_turns.lock().contains_key(thread_id)
    }

    /// Sends a live steering note to an in-flight turn for `thread_id`.
    /// Returns `true` if the thread had an active turn and accepted the note.
    pub fn steer_turn(&self, thread_id: &str, note: impl Into<String>) -> bool {
        let guard = self.active_turns.lock();
        if let Some(ctrl) = guard.get(thread_id) {
            ctrl.steer_tx.send(note.into()).is_ok()
        } else {
            false
        }
    }

    /// Requests cancellation of an in-flight turn for `thread_id`.
    /// Returns `true` if a running turn was found and signalled.
    pub fn cancel_turn(&self, thread_id: &str) -> bool {
        let guard = self.active_turns.lock();
        if let Some(ctrl) = guard.get(thread_id) {
            ctrl.cancel.cancel();
            true
        } else {
            false
        }
    }

    /// Executes a full agent turn, dispatching automatically by manifest protocol
    /// and forwarding all streaming [`AgentRuntimeEvent`] frames to `event_tx`.
    pub async fn run_turn(
        &self,
        request: AgentTurnRequest,
        event_tx: AgentEventCallback,
        permission_gate: Arc<dyn PermissionGate>,
        question_gate: Arc<dyn QuestionGate>,
    ) -> Result<AgentTurnOutcome, AgentError> {
        let manifest = self
            .resolve_manifest(&request.agent_id)
            .ok_or_else(|| AgentError::UnknownAgent(request.agent_id.clone()))?;

        let cancel_token = CancellationToken::new();
        let (steer_tx, steer_rx) = mpsc::unbounded_channel::<String>();

        {
            let mut active = self.active_turns.lock();
            if let Some(prev) = active.insert(
                request.thread_id.clone(),
                ActiveTurnControl {
                    cancel: cancel_token.clone(),
                    steer_tx,
                },
            ) {
                prev.cancel.cancel();
            }
        }

        // Intercept ModelsDiscovered events so `AgentRuntime` caches them for future Doctor calls
        // while transparently forwarding every event to the caller's `event_tx`.
        let (inner_tx, mut inner_rx) = mpsc::unbounded_channel::<AgentRuntimeEvent>();
        let discovered_ref = Arc::new(Mutex::new(None::<(String, Vec<AgentModelDescriptor>)>));
        let discovered_capture = discovered_ref.clone();
        let forward_handle = tokio::spawn(async move {
            while let Some(ev) = inner_rx.recv().await {
                if let AgentRuntimeEvent::ModelsDiscovered {
                    ref agent_id,
                    ref models,
                } = ev
                {
                    if !models.is_empty() {
                        *discovered_capture.lock() = Some((agent_id.clone(), models.clone()));
                    }
                }
                if event_tx.send(ev).is_err() {
                    break;
                }
            }
        });

        debug!(
            thread_id = %request.thread_id,
            turn_id = %request.turn_id,
            agent_id = %manifest.id,
            protocol = ?manifest.protocol,
            "starting agent turn"
        );

        let outcome = match manifest.protocol {
            AgentProtocolKind::CodexAppServer => {
                run_codex_turn(
                    &self.codex_pool,
                    &manifest,
                    &request,
                    &inner_tx,
                    permission_gate,
                    question_gate,
                    cancel_token,
                    steer_rx,
                )
                .await
            }
            AgentProtocolKind::Acp => {
                run_acp_turn(
                    &self.acp_pool,
                    &manifest,
                    &request,
                    &inner_tx,
                    permission_gate,
                    question_gate,
                    cancel_token,
                    steer_rx,
                )
                .await
            }
            AgentProtocolKind::ClaudeStreamJson => {
                run_claude_turn(
                    &self.claude_pool,
                    &manifest,
                    &request,
                    &inner_tx,
                    permission_gate,
                    question_gate,
                    cancel_token,
                    steer_rx,
                )
                .await
            }
            AgentProtocolKind::DshHeadless | AgentProtocolKind::GenericStdio => {
                run_stdio_turn(
                    &manifest,
                    &request,
                    &inner_tx,
                    permission_gate,
                    question_gate,
                    cancel_token,
                    steer_rx,
                )
                .await
            }
        };

        drop(inner_tx);
        let _ = forward_handle.await;

        if let Some((agent_id, models)) = discovered_ref.lock().take() {
            self.discovered_models.write().insert(agent_id, models);
        }

        self.active_turns.lock().remove(&request.thread_id);
        outcome
    }

    /// Runs parallel Doctor diagnostics across all builtin + registered custom agents,
    /// applying persisted overrides and overlaying any passively discovered live model catalogs.
    pub async fn run_doctor(&self) -> Vec<AgentDoctorItem> {
        let custom_snapshot = self.custom_agents.read().clone();
        let overrides_snapshot = self.agent_overrides.read().clone();
        let mut items = run_doctor_with_overrides(&custom_snapshot, &overrides_snapshot).await;
        let discovered = self.discovered_models.read();
        for item in &mut items {
            if let Some(models) = discovered.get(&item.agent_id) {
                if !models.is_empty() {
                    item.models = models.clone();
                }
            }
            if let Some(ov) = overrides_snapshot.get(&item.agent_id) {
                if !ov.custom_models.is_empty() {
                    let mut seen: HashSet<String> =
                        item.models.iter().map(|m| m.id.clone()).collect();
                    for cm in &ov.custom_models {
                        let id = cm.id.trim();
                        if !id.is_empty() && seen.insert(id.to_string()) {
                            item.models.push(cm.clone());
                        }
                    }
                }
            }
        }
        items
    }

    /// Cancels all active turns and gracefully terminates every warm child process in all pools.
    pub async fn shutdown(&self) {
        info!("shutting down AgentRuntime and warm process pools");
        {
            let mut active = self.active_turns.lock();
            for (_, ctrl) in active.drain() {
                ctrl.cancel.cancel();
            }
        }
        tokio::join!(
            self.codex_pool.shutdown_all(),
            self.acp_pool.shutdown_all(),
            self.claude_pool.shutdown_all(),
        );
    }
}
