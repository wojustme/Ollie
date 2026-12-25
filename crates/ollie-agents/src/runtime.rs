//! High-level `AgentRuntime` facade managing manifests, warm process pools,
//! active turn steering & cancellation, discovered model catalogs, doctor probes,
//! and graceful shutdown.

use ollie_core::{
    AgentDoctorItem, AgentModelDescriptor, AgentOverrideConfig, AgentProtocolKind,
    CustomAgentConfig,
};
use parking_lot::{Mutex, RwLock};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tracing::{debug, info, warn};

use crate::doctor::run_doctor_with_overrides;
use crate::manifest::{
    build_sanitized_env, builtin_manifest, builtin_manifests, current_host_env,
    manifest_from_custom, AgentManifest,
};
use crate::process::resolve_executable;
use crate::protocol::acp::{probe_acp_models, run_acp_turn, AcpWarmPool};
use crate::protocol::claude::{probe_claude_models, run_claude_turn, ClaudeWarmPool};
use crate::protocol::codex::{probe_codex_models, run_codex_turn, CodexWarmPool};
use crate::protocol::stdio::run_stdio_turn;
use crate::protocol::{
    AgentError, AgentEventCallback, AgentRuntimeEvent, AgentTurnOutcome, AgentTurnRequest,
    CancellationToken, PermissionGate, QuestionGate, DEFAULT_WARM_POOL_TTL,
};

struct ActiveTurnControl {
    cancel: CancellationToken,
    steer_tx: mpsc::UnboundedSender<String>,
}

/// Result of probing live models from an installed CLI agent.
#[derive(Debug, Clone)]
pub struct AgentModelProbeResult {
    pub models: Vec<AgentModelDescriptor>,
    pub supported_efforts: Vec<String>,
    pub supported_speeds: Vec<String>,
    pub live: bool,
}

const MODEL_PROBE_CACHE_TTL: Duration = Duration::from_secs(60);
const MODEL_PROBE_TIMEOUT: Duration = Duration::from_secs(12);

struct ModelProbeCache {
    discovered_models: RwLock<HashMap<String, Vec<AgentModelDescriptor>>>,
    discovered_efforts: RwLock<HashMap<String, Vec<String>>>,
    discovered_speeds: RwLock<HashMap<String, Vec<String>>>,
    discovered_at: RwLock<HashMap<String, Instant>>,
    probe_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    last_probe_finished_at: RwLock<HashMap<String, Instant>>,
}

impl ModelProbeCache {
    fn new() -> Self {
        Self {
            discovered_models: RwLock::new(HashMap::new()),
            discovered_efforts: RwLock::new(HashMap::new()),
            discovered_speeds: RwLock::new(HashMap::new()),
            discovered_at: RwLock::new(HashMap::new()),
            probe_locks: Mutex::new(HashMap::new()),
            last_probe_finished_at: RwLock::new(HashMap::new()),
        }
    }

    fn probe_lock_for(&self, agent_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.probe_locks.lock();
        locks
            .entry(agent_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    fn record_discovered(
        &self,
        agent_id: &str,
        models: Vec<AgentModelDescriptor>,
        efforts: Vec<String>,
        speeds: Option<Vec<String>>,
        now: Instant,
    ) {
        self.discovered_models
            .write()
            .insert(agent_id.to_string(), models);
        if !efforts.is_empty() {
            self.discovered_efforts
                .write()
                .insert(agent_id.to_string(), efforts);
        }
        match speeds {
            Some(s) => {
                self.discovered_speeds
                    .write()
                    .insert(agent_id.to_string(), s);
            }
            None => {
                self.discovered_speeds.write().remove(agent_id);
            }
        }
        self.discovered_at
            .write()
            .insert(agent_id.to_string(), now);
    }

    fn cached_live_result(
        &self,
        agent_id: &str,
        manifest: &AgentManifest,
        override_cfg: Option<&AgentOverrideConfig>,
        require_fresh: bool,
    ) -> Option<AgentModelProbeResult> {
        if require_fresh {
            let is_fresh = self
                .discovered_at
                .read()
                .get(agent_id)
                .map(|ts| ts.elapsed() < MODEL_PROBE_CACHE_TTL)
                .unwrap_or(false);
            if !is_fresh {
                return None;
            }
        }
        let cached = self.discovered_models.read().get(agent_id).cloned()?;
        if cached.is_empty() {
            return None;
        }
        let efforts = self
            .discovered_efforts
            .read()
            .get(agent_id)
            .cloned()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| manifest.supported_efforts.clone());
        let speeds = self
            .discovered_speeds
            .read()
            .get(agent_id)
            .cloned()
            .unwrap_or_else(|| manifest.supported_speeds.clone());
        let merged = merge_custom_models(cached, override_cfg);
        Some(AgentModelProbeResult {
            models: merged,
            supported_efforts: efforts,
            supported_speeds: speeds,
            live: true,
        })
    }

    fn invalidate(&self, agent_id: &str) {
        self.discovered_models.write().remove(agent_id);
        self.discovered_efforts.write().remove(agent_id);
        self.discovered_speeds.write().remove(agent_id);
        self.discovered_at.write().remove(agent_id);
        self.last_probe_finished_at.write().remove(agent_id);
    }

    fn remove(&self, agent_id: &str) {
        self.invalidate(agent_id);
        self.probe_locks.lock().remove(agent_id);
    }
}

/// High-level multi-CLI agent runtime shared across the desktop application.
pub struct AgentRuntime {
    codex_pool: Arc<CodexWarmPool>,
    acp_pool: Arc<AcpWarmPool>,
    claude_pool: Arc<ClaudeWarmPool>,
    custom_agents: RwLock<Vec<CustomAgentConfig>>,
    agent_overrides: RwLock<BTreeMap<String, AgentOverrideConfig>>,
    active_turns: Mutex<HashMap<String, ActiveTurnControl>>,
    probe_cache: Arc<ModelProbeCache>,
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
            probe_cache: Arc::new(ModelProbeCache::new()),
        }
    }

    /// Replaces the entire list of user-registered custom CLI agents.
    pub fn set_custom_agents(&self, configs: Vec<CustomAgentConfig>) {
        let changed_ids: Vec<String> = {
            let mut guard = self.custom_agents.write();
            let old_by_id: HashMap<&str, (&[String], AgentProtocolKind)> = guard
                .iter()
                .map(|c| (c.agent_id.as_str(), (c.command.as_slice(), c.protocol)))
                .collect();
            let new_by_id: HashMap<&str, (&[String], AgentProtocolKind)> = configs
                .iter()
                .map(|c| (c.agent_id.as_str(), (c.command.as_slice(), c.protocol)))
                .collect();
            let mut changed = Vec::new();
            for (id, old_cfg) in &old_by_id {
                if new_by_id.get(id) != Some(old_cfg) {
                    changed.push((*id).to_string());
                }
            }
            for id in new_by_id.keys() {
                if !old_by_id.contains_key(id) {
                    changed.push((*id).to_string());
                }
            }
            *guard = configs;
            changed
        };
        for id in changed_ids {
            self.probe_cache.invalidate(&id);
        }
    }

    /// Replaces per-agent user overrides (`binary_path`, `enabled`, `custom_models`).
    pub fn set_agent_overrides(&self, overrides: BTreeMap<String, AgentOverrideConfig>) {
        let changed_binaries: Vec<String> = {
            let mut guard = self.agent_overrides.write();
            let mut all_keys: HashSet<String> = guard.keys().cloned().collect();
            all_keys.extend(overrides.keys().cloned());
            let changed = all_keys
                .into_iter()
                .filter(|id| {
                    let old_bin = guard
                        .get(id)
                        .and_then(|o| o.binary_path.as_deref())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let new_bin = overrides
                        .get(id)
                        .and_then(|o| o.binary_path.as_deref())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    old_bin != new_bin
                })
                .collect();
            *guard = overrides;
            changed
        };
        for id in changed_binaries {
            self.probe_cache.invalidate(&id);
        }
    }

    /// Inserts or updates a single custom CLI agent configuration.
    pub fn upsert_custom_agent(&self, config: CustomAgentConfig) {
        let should_invalidate = {
            let mut guard = self.custom_agents.write();
            if let Some(existing) = guard.iter_mut().find(|c| c.agent_id == config.agent_id) {
                let changed =
                    existing.command != config.command || existing.protocol != config.protocol;
                *existing = config.clone();
                changed
            } else {
                guard.push(config.clone());
                true
            }
        };
        if should_invalidate {
            self.probe_cache.invalidate(&config.agent_id);
        }
    }

    /// Removes a custom CLI agent configuration by ID.
    pub fn remove_custom_agent(&self, agent_id: &str) {
        self.custom_agents
            .write()
            .retain(|c| c.agent_id != agent_id);
        self.probe_cache.remove(agent_id);
    }

    /// Lists all active manifests (4 builtins + enabled custom agents) with overrides applied.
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
        self.probe_cache
            .discovered_models
            .read()
            .get(agent_id)
            .cloned()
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
            let derived_efforts = derive_supported_efforts(&models, &[]);
            let derived_speeds = derive_supported_speeds(&models);
            self.probe_cache.record_discovered(
                &agent_id,
                models,
                derived_efforts,
                derived_speeds,
                Instant::now(),
            );
        }

        self.active_turns.lock().remove(&request.thread_id);
        outcome
    }

    /// Probes live models directly from a single installed CLI agent (Codex `model/list`,
    /// ACP `session/new`, or Claude `initialize`).
    ///
    /// Concurrent probes for the same `agent_id` (such as background Doctor model probing
    /// alongside an explicit `refresh_agent_models` call) are serialized via a per-agent
    /// lock so duplicate CLI handshakes are avoided.
    pub async fn refresh_agent_models(
        &self,
        agent_id: &str,
        force_refresh: bool,
    ) -> Result<AgentModelProbeResult, AgentError> {
        let manifest = self
            .resolve_manifest(agent_id)
            .ok_or_else(|| AgentError::UnknownAgent(agent_id.to_string()))?;
        let override_cfg = self.agent_overrides.read().get(agent_id).cloned();

        Ok(probe_manifest_singleflight(
            &self.probe_cache,
            &self.codex_pool,
            &manifest,
            override_cfg.as_ref(),
            force_refresh,
        )
        .await)
    }

    /// Runs fast parallel binary + `--version` diagnostics across all builtin and enabled
    /// custom agents without waiting for live model protocol handshakes.
    ///
    /// Any previously discovered live models cached on this runtime are hydrated immediately
    /// (`models_live = true`), and per-agent `custom_models` overrides are merged.
    pub async fn run_doctor_fast(&self) -> Vec<AgentDoctorItem> {
        let custom_snapshot = self.custom_agents.read().clone();
        let overrides_snapshot = self.agent_overrides.read().clone();
        let mut items = run_doctor_with_overrides(&custom_snapshot, &overrides_snapshot).await;
        self.apply_cached_models_and_overrides(&mut items, &overrides_snapshot);
        items
    }

    /// Probes live model catalogs in parallel for all installed agents in `items`,
    /// updating the runtime's model cache and invoking `on_discovered(agent_id, models)`
    /// as each agent completes.
    ///
    /// Concurrent probes for the same agent (such as background Doctor probing alongside
    /// `refresh_agent_models`) are deduplicated via per-agent singleflight locks.
    pub async fn probe_installed_models_with_callback<F>(
        &self,
        items: &[AgentDoctorItem],
        on_discovered: F,
    ) where
        F: Fn(String, Vec<AgentModelDescriptor>) + Send + Sync + 'static,
    {
        self.probe_installed_models_inner(items, false, on_discovered)
            .await;
    }

    /// Runs parallel Doctor diagnostics across all builtin + registered custom agents,
    /// probing live model catalogs from every installed CLI agent in parallel.
    pub async fn run_doctor(&self) -> Vec<AgentDoctorItem> {
        self.run_doctor_with_callback(|_, _| {}).await
    }

    /// Same as [`Self::run_doctor`], invoking `on_discovered(agent_id, models)` as soon as
    /// each installed agent finishes its live model probe so UI state updates progressively.
    pub async fn run_doctor_with_callback<F>(&self, on_discovered: F) -> Vec<AgentDoctorItem>
    where
        F: Fn(String, Vec<AgentModelDescriptor>) + Send + Sync + 'static,
    {
        let mut items = self.run_doctor_fast().await;
        self.probe_installed_models_inner(&items, true, on_discovered)
            .await;
        let overrides_snapshot = self.agent_overrides.read().clone();
        self.apply_cached_models_and_overrides(&mut items, &overrides_snapshot);
        items
    }

    async fn probe_installed_models_inner<F>(
        &self,
        items: &[AgentDoctorItem],
        force_refresh: bool,
        on_discovered: F,
    ) where
        F: Fn(String, Vec<AgentModelDescriptor>) + Send + Sync + 'static,
    {
        let overrides_snapshot = self.agent_overrides.read().clone();
        let on_discovered = Arc::new(on_discovered);
        let mut manifests_by_id: HashMap<String, AgentManifest> = self
            .list_manifests()
            .into_iter()
            .map(|m| (m.id.clone(), m))
            .collect();

        let mut join_set: JoinSet<()> = JoinSet::new();
        for item in items {
            if !item.installed {
                continue;
            }
            let Some(manifest) = manifests_by_id.remove(&item.agent_id) else {
                continue;
            };
            let cache = self.probe_cache.clone();
            let pool = self.codex_pool.clone();
            let cb = on_discovered.clone();
            let ov = overrides_snapshot.get(&item.agent_id).cloned();
            let agent_id = item.agent_id.clone();

            join_set.spawn(async move {
                let res = probe_manifest_singleflight(
                    &cache,
                    &pool,
                    &manifest,
                    ov.as_ref(),
                    force_refresh,
                )
                .await;
                if res.live && !res.models.is_empty() {
                    cb(agent_id, res.models);
                }
            });
        }

        while join_set.join_next().await.is_some() {}
    }

    fn apply_cached_models_and_overrides(
        &self,
        items: &mut [AgentDoctorItem],
        overrides_snapshot: &BTreeMap<String, AgentOverrideConfig>,
    ) {
        let discovered = self.probe_cache.discovered_models.read();
        let discovered_efforts = self.probe_cache.discovered_efforts.read();
        let discovered_speeds = self.probe_cache.discovered_speeds.read();
        for item in items {
            if item.installed {
                if let Some(models) = discovered.get(&item.agent_id) {
                    if !models.is_empty() {
                        item.models = models.clone();
                        item.models_live = true;
                        if let Some(effs) = discovered_efforts.get(&item.agent_id) {
                            if !effs.is_empty() {
                                item.supported_efforts = effs.clone();
                            }
                        }
                        if let Some(speeds) = discovered_speeds.get(&item.agent_id) {
                            item.supported_speeds = speeds.clone();
                        }
                    }
                }
            }
            if let Some(ov) = overrides_snapshot.get(&item.agent_id) {
                item.models = merge_custom_models(std::mem::take(&mut item.models), Some(ov));
            }
        }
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

const EFFORT_SORT_ORDER: &[&str] = &[
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
    "persistent",
];

fn derive_supported_efforts(
    models: &[AgentModelDescriptor],
    extra_efforts: &[String],
) -> Vec<String> {
    let mut raw: Vec<String> = Vec::new();
    for m in models {
        if let Some(ref effs) = m.supported_efforts {
            for e in effs {
                let norm = e.trim().to_ascii_lowercase();
                if !norm.is_empty() && !raw.contains(&norm) {
                    raw.push(norm);
                }
            }
        }
    }
    for e in extra_efforts {
        let norm = e.trim().to_ascii_lowercase();
        if !norm.is_empty() && !raw.contains(&norm) {
            raw.push(norm);
        }
    }
    let mut ordered = Vec::with_capacity(raw.len());
    for &canon in EFFORT_SORT_ORDER {
        if raw.iter().any(|r| r == canon) {
            ordered.push(canon.to_string());
        }
    }
    for r in raw {
        if !ordered.contains(&r) {
            ordered.push(r);
        }
    }
    ordered
}

const SPEED_SORT_ORDER: &[&str] = &["standard", "fast"];

fn derive_supported_speeds(models: &[AgentModelDescriptor]) -> Option<Vec<String>> {
    let mut saw_any_speed_field = false;
    let mut raw: Vec<String> = Vec::new();
    for m in models {
        if let Some(ref speeds) = m.supported_speeds {
            saw_any_speed_field = true;
            for s in speeds {
                let trimmed = s.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let canonical = if trimmed.eq_ignore_ascii_case("standard") {
                    "standard".to_string()
                } else if trimmed.eq_ignore_ascii_case("fast") {
                    "fast".to_string()
                } else {
                    trimmed.to_string()
                };
                if !raw.contains(&canonical) {
                    raw.push(canonical);
                }
            }
        }
    }
    if !saw_any_speed_field {
        return None;
    }
    let mut ordered = Vec::with_capacity(raw.len());
    for &canon in SPEED_SORT_ORDER {
        if raw.iter().any(|r| r == canon) {
            ordered.push(canon.to_string());
        }
    }
    for r in raw {
        if !ordered.contains(&r) {
            ordered.push(r);
        }
    }
    Some(ordered)
}

fn merge_custom_models(
    mut base: Vec<AgentModelDescriptor>,
    ov: Option<&AgentOverrideConfig>,
) -> Vec<AgentModelDescriptor> {
    let Some(ov) = ov else {
        return base;
    };
    if ov.custom_models.is_empty() {
        return base;
    }
    let mut seen: HashSet<String> = base.iter().map(|m| m.id.clone()).collect();
    for cm in &ov.custom_models {
        let id = cm.id.trim();
        if !id.is_empty() && seen.insert(id.to_string()) {
            base.push(cm.clone());
        }
    }
    base
}

fn default_probe_cwd() -> PathBuf {
    std::env::current_dir()
        .ok()
        .filter(|p| p.is_dir())
        .or_else(dirs::home_dir)
        .unwrap_or_else(std::env::temp_dir)
}

async fn probe_manifest_singleflight(
    cache: &Arc<ModelProbeCache>,
    codex_pool: &Arc<CodexWarmPool>,
    manifest: &AgentManifest,
    override_cfg: Option<&AgentOverrideConfig>,
    force_refresh: bool,
) -> AgentModelProbeResult {
    let agent_id = manifest.id.as_str();

    if !force_refresh {
        if let Some(hit) = cache.cached_live_result(agent_id, manifest, override_cfg, true) {
            return hit;
        }
    }

    let request_started = Instant::now();
    let lock = cache.probe_lock_for(agent_id);
    let _guard = lock.lock().await;

    let finished_while_waiting = cache
        .last_probe_finished_at
        .read()
        .get(agent_id)
        .map(|ts| *ts >= request_started)
        .unwrap_or(false);

    if !force_refresh || finished_while_waiting {
        if let Some(hit) = cache.cached_live_result(agent_id, manifest, override_cfg, true) {
            return hit;
        }
        if finished_while_waiting {
            if let Some(stale) = cache.cached_live_result(agent_id, manifest, override_cfg, false) {
                return stale;
            }
            return AgentModelProbeResult {
                models: merge_custom_models(manifest.fallback_models.clone(), override_cfg),
                supported_efforts: manifest.supported_efforts.clone(),
                supported_speeds: manifest.supported_speeds.clone(),
                live: false,
            };
        }
    }

    let probe_res =
        probe_manifest_live_models(codex_pool, manifest, force_refresh, MODEL_PROBE_TIMEOUT).await;

    let now = Instant::now();
    cache
        .last_probe_finished_at
        .write()
        .insert(agent_id.to_string(), now);

    match probe_res {
        Ok((models, extra_efforts)) if !models.is_empty() => {
            let derived_efforts = derive_supported_efforts(&models, &extra_efforts);
            let final_efforts = if !derived_efforts.is_empty() {
                derived_efforts
            } else {
                manifest.supported_efforts.clone()
            };
            let derived_speeds = derive_supported_speeds(&models);
            let final_speeds = derived_speeds
                .clone()
                .unwrap_or_else(|| manifest.supported_speeds.clone());
            cache.record_discovered(
                agent_id,
                models.clone(),
                final_efforts.clone(),
                derived_speeds,
                now,
            );

            let merged = merge_custom_models(models, override_cfg);
            AgentModelProbeResult {
                models: merged,
                supported_efforts: final_efforts,
                supported_speeds: final_speeds,
                live: true,
            }
        }
        Ok(_) | Err(_) => {
            if let Err(err) = probe_res {
                warn!(
                    agent_id = %agent_id,
                    error = %err,
                    "live model probe fell back to cached/static models"
                );
            }
            if let Some(stale) = cache.cached_live_result(agent_id, manifest, override_cfg, false) {
                return stale;
            }
            AgentModelProbeResult {
                models: merge_custom_models(manifest.fallback_models.clone(), override_cfg),
                supported_efforts: manifest.supported_efforts.clone(),
                supported_speeds: manifest.supported_speeds.clone(),
                live: false,
            }
        }
    }
}

async fn probe_manifest_live_models(
    codex_pool: &Arc<CodexWarmPool>,
    manifest: &AgentManifest,
    force_refresh: bool,
    timeout: Duration,
) -> Result<(Vec<AgentModelDescriptor>, Vec<String>), AgentError> {
    let base_env = current_host_env();
    let env = build_sanitized_env(manifest, &base_env, None, None, None);
    let binary = manifest
        .binary()
        .ok_or_else(|| AgentError::Protocol("empty command".to_string()))?;
    // Ensure binary is installed before attempting a live protocol handshake.
    resolve_executable(binary, &env, None)?;
    let cwd = default_probe_cwd();

    match manifest.protocol {
        AgentProtocolKind::CodexAppServer => {
            let models = tokio::time::timeout(
                timeout,
                probe_codex_models(codex_pool, manifest, &cwd, &env, None, force_refresh),
            )
            .await
            .map_err(|_| AgentError::Protocol(format!("codex model probe timed out after {timeout:?}")))??;
            Ok((models, Vec::new()))
        }
        AgentProtocolKind::Acp => {
            let catalog = probe_acp_models(manifest, &cwd, &env, timeout).await?;
            Ok((catalog.models, catalog.thought_levels))
        }
        AgentProtocolKind::ClaudeStreamJson => {
            let models =
                probe_claude_models(manifest, &cwd, &env, timeout.min(Duration::from_secs(6)))
                    .await?;
            Ok((models, Vec::new()))
        }
        AgentProtocolKind::DshHeadless | AgentProtocolKind::GenericStdio => {
            Ok((Vec::new(), Vec::new()))
        }
    }
}
