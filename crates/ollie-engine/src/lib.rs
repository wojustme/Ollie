//! In-process `OllieEngine`: coordinates SQLite storage, Git worktrees & hidden-ref snapshots,
//! dual-mode context compaction, BYOS accounts + Keychain, multi-CLI `AgentRuntime`,
//! Fail-Closed `PermissionGate` / `QuestionGate`, Keep-Awake, OS notifications, and System Tray.

mod attachments;
mod chrome;
pub mod chrome_extension;
mod codex_proxy;
mod collaboration;
mod computer;
mod deletion;
pub use deletion::{DeletionEntry, DeletionState};
mod events;
mod lifecycle;
mod fork;
mod llm;
mod mcp;
mod move_thread;
mod permissions;
pub mod platform;
mod prototype_mcp;
mod remote;
mod remote_control;
pub use remote_control::{approval_preview_hash, EngineEventHub, RequestOrigin};
mod scheduler;
pub use scheduler::ScheduledTask;
mod session_manager;
mod ssh_transport;
pub use chrome_extension::{
    run_chrome_native_host, sync_bundled_extension, sync_native_messaging_manifests,
    BUILTIN_EXTENSION_ID, NATIVE_MESSAGING_HOST_NAME,
};
pub use ollie_remote::Directories as RemoteDirectories;
pub use ssh_transport::ssh_auth_main;
#[cfg(test)]
mod tests;
mod turns;
mod workspace;
pub use workspace::recovery::{RecoveryPreview, RecoveryStamp, RecoveryTarget, Rescue};

pub use computer::computer_config_from_settings;
pub use mcp::{
    browser_config_from_settings, resolve_mcp_servers, BUILTIN_BROWSER_MCP_ID,
    BUILTIN_COMPUTER_MCP_ID, BUILTIN_PROTOTYPE_MCP_ID,
};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use ollie_agents::protocol::{
    is_rate_limit_message, AgentRuntimeEvent, AgentTurnRequest, ApprovalPrompt, ContextBlock,
    PermissionGate, QuestionGate, QuestionPrompt, TurnOutcomeStatus, DEFAULT_IDLE_TIMEOUT,
};
use ollie_agents::{AgentModelProbeResult, AgentRuntime};
use ollie_core::{
    build_heuristic_title, compile_context_plan, compute_cooldown_until, extract_footprint, new_id,
    now_rfc3339, sanitize_path_segment, select_best_account, AgentDoctorItem, AgentExecutionMode,
    AppSettings, ApprovalDecision, ApprovalRequest, ApprovalStatus, AttachmentRef, BootstrapState,
    ByosAccount, ContextCompileOptions, CreateAccountInput, CreateProjectInput, CreateThreadInput,
    CustomAgentConfig, EngineEvent, KeepAwakeMode, LandWorktreeResult, OllieError, OlliePaths,
    OllieResult, ProjectRecord, QuestionRequest, QuestionStatus, SearchHit, SendMessageInput,
    ThreadRecord, ThreadStatus, ToolCallRecord, TurnArtifactFootprint, TurnRecord, TurnStatus,
    UpdateProjectInput, UpdateThreadInput, WorktreeDiffResponse,
};
use ollie_storage::{OllieStore, ThreadRuntimeUpdate};
#[cfg(test)]
use ollie_workspace::capture_snapshot;
use ollie_workspace::{
    delete_thread_snapshots, detect_default_branch, is_git_repo, land_worktree as ws_land_worktree,
    SnapshotPhase, WorktreeEngine,
};
use parking_lot::Mutex;
use permissions::{EnginePermissionGate, EngineQuestionGate, TurnGrant};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::{mpsc, oneshot};
use tracing::{info, warn};

use crate::platform::keep_awake::KeepAwakeController;
use crate::platform::{ide, keychain, terminal};

/// Host UI bridge decoupling `OllieEngine` from Tauri windowing for deterministic unit testing.
pub trait HostBridge: Send + Sync {
    fn emit_event(&self, event: &EngineEvent);
    fn notify(&self, title: &str, body: &str);
    fn update_tray(
        &self,
        running_turns: usize,
        pending_approvals: usize,
        mode: KeepAwakeMode,
        active: bool,
    );
    fn set_computer_hud(&self, _status: &ollie_core::ComputerControlStatus) {}
    fn set_computer_hud_hidden_for_capture(&self, _hidden: bool) {}
    fn show_computer_click_ripple(
        &self,
        _logical_x: i32,
        _logical_y: i32,
        _button: &str,
        _clicks: u8,
    ) {
    }
    fn sync_computer_emergency_shortcut(&self, _shortcut: &str, _enabled: bool) -> bool {
        false
    }
    fn is_computer_shortcut_registered(&self) -> bool {
        false
    }
}

struct PendingApprovalEntry {
    // Built-in patches and command lines are visible to the user while
    // pending. Never make the approval database a copy of project contents.
    preview: Option<serde_json::Value>,
    options: Vec<ollie_agents::ApprovalOptionHint>,
    thread_id: String,
    turn_id: String,
    grant: Arc<Mutex<TurnGrant>>,
    tool: bool,
    tx: oneshot::Sender<ApprovalDecision>,
}

struct PendingQuestionEntry {
    thread_id: String,
    tx: oneshot::Sender<Option<String>>,
}

/// Core in-process orchestration engine for Ollie Desktop.
pub struct OllieEngine {
    paths: OlliePaths,
    store: Arc<OllieStore>,
    agents: Arc<AgentRuntime>,
    llm: llm::State,
    chrome: Mutex<chrome::ChromeSession>,
    chrome_ext: chrome_extension::ChromeExtensionRuntime,
    computer: Arc<computer::ComputerCoordinator>,
    prototypes: Arc<prototype_mcp::PrototypeCoordinator>,
    ssh: Mutex<HashMap<String, Arc<remote::Session>>>,
    keep_awake: Arc<KeepAwakeController>,
    bridge: Arc<dyn HostBridge>,
    scheduler: Arc<scheduler::TurnScheduler>,
    running_turns: Mutex<HashMap<String, String>>,
    dispatching_queue_threads: Mutex<std::collections::HashSet<String>>,
    turn_tasks: Mutex<tokio::task::JoinSet<()>>,
    pending_turn_saves: Mutex<HashMap<String, lifecycle::PendingSave>>,
    live_trajectory_senders: Mutex<HashMap<String, mpsc::Sender<AgentRuntimeEvent>>>,
    pending_approvals: Mutex<HashMap<String, PendingApprovalEntry>>,
    pending_questions: Mutex<HashMap<String, PendingQuestionEntry>>,
    event_hub: Arc<EngineEventHub>,
    remote_control_enabled: AtomicBool,
    quitting: AtomicBool,
}

impl OllieEngine {
    pub fn new(
        paths: OlliePaths,
        store: Arc<OllieStore>,
        agents: Arc<AgentRuntime>,
        keep_awake: Arc<KeepAwakeController>,
        bridge: Arc<dyn HostBridge>,
    ) -> Arc<Self> {
        mcp::migrate_legacy_mcp_env_secrets(&store);
        let scheduler = Arc::new(scheduler::TurnScheduler::default());
        let initial_computer_settings = if let Ok(settings) = store.get_settings() {
            scheduler.set_mode(settings.performance_mode);
            agents.set_agent_overrides(settings.agent_overrides);
            settings.computer_use
        } else {
            ollie_core::ComputerUseSettings::default()
        };
        let event_hub = Arc::new(EngineEventHub::new());
        let computer = Arc::new(computer::ComputerCoordinator::new(
            &paths,
            &initial_computer_settings,
            Arc::clone(&bridge),
            Arc::clone(&event_hub),
        ));
        let prototypes = Arc::new(prototype_mcp::PrototypeCoordinator::new(
            Arc::clone(&store),
            Arc::clone(&bridge),
            Arc::clone(&event_hub),
        ));
        let engine = Arc::new(Self {
            paths,
            store,
            agents,
            llm: llm::State::default(),
            chrome: Mutex::default(),
            chrome_ext: chrome_extension::ChromeExtensionRuntime::default(),
            computer,
            prototypes,
            ssh: Mutex::default(),
            keep_awake,
            bridge,
            scheduler,
            running_turns: Mutex::new(HashMap::new()),
            dispatching_queue_threads: Mutex::default(),
            turn_tasks: Mutex::default(),
            pending_turn_saves: Mutex::default(),
            live_trajectory_senders: Mutex::new(HashMap::new()),
            pending_approvals: Mutex::new(HashMap::new()),
            pending_questions: Mutex::new(HashMap::new()),
            event_hub,
            remote_control_enabled: AtomicBool::new(false),
            quitting: AtomicBool::new(false),
        });
        engine.chrome_ext.attach_engine(Arc::downgrade(&engine));
        engine
    }

    #[cfg(test)]
    pub(crate) fn new_with_computer_backend(
        paths: OlliePaths,
        store: Arc<OllieStore>,
        agents: Arc<AgentRuntime>,
        keep_awake: Arc<KeepAwakeController>,
        bridge: Arc<dyn HostBridge>,
        backend: Arc<dyn ollie_computer::PlatformBackend>,
    ) -> Arc<Self> {
        mcp::migrate_legacy_mcp_env_secrets(&store);
        let scheduler = Arc::new(scheduler::TurnScheduler::default());
        let initial_computer_settings = if let Ok(settings) = store.get_settings() {
            scheduler.set_mode(settings.performance_mode);
            agents.set_agent_overrides(settings.agent_overrides);
            settings.computer_use
        } else {
            ollie_core::ComputerUseSettings::default()
        };
        let event_hub = Arc::new(EngineEventHub::new());
        let computer = Arc::new(computer::ComputerCoordinator::with_backend(
            &paths,
            &initial_computer_settings,
            Arc::clone(&bridge),
            Arc::clone(&event_hub),
            backend,
            std::time::Duration::from_millis(0),
        ));
        let prototypes = Arc::new(prototype_mcp::PrototypeCoordinator::new(
            Arc::clone(&store),
            Arc::clone(&bridge),
            Arc::clone(&event_hub),
        ));
        let engine = Arc::new(Self {
            paths,
            store,
            agents,
            llm: llm::State::default(),
            chrome: Mutex::default(),
            chrome_ext: chrome_extension::ChromeExtensionRuntime::default(),
            computer,
            prototypes,
            ssh: Mutex::default(),
            keep_awake,
            bridge,
            scheduler,
            running_turns: Mutex::new(HashMap::new()),
            dispatching_queue_threads: Mutex::default(),
            turn_tasks: Mutex::default(),
            pending_turn_saves: Mutex::default(),
            live_trajectory_senders: Mutex::new(HashMap::new()),
            pending_approvals: Mutex::new(HashMap::new()),
            pending_questions: Mutex::new(HashMap::new()),
            event_hub,
            remote_control_enabled: AtomicBool::new(false),
            quitting: AtomicBool::new(false),
        });
        engine.chrome_ext.attach_engine(Arc::downgrade(&engine));
        engine
    }

    /// Cleanly reset any threads/approvals/questions left mid-flight from a prior crash.
    pub fn recover_interrupted_state(&self) -> OllieResult<()> {
        self.store.recover_interrupted_state(remote::UNCONFIRMED)?;
        self.refresh_tray();
        Ok(())
    }

    pub fn emit(&self, event: EngineEvent) {
        self.event_hub.publish(event.clone());
        self.bridge.emit_event(&event);
    }

    pub fn keep_awake_mode(&self) -> KeepAwakeMode {
        self.keep_awake.mode()
    }

    pub fn keep_awake_active(&self) -> bool {
        self.keep_awake.is_active()
    }

    pub fn mark_quitting(&self) {
        self.quitting.store(true, Ordering::SeqCst);
    }

    pub fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    pub fn should_minimize_to_tray(&self) -> bool {
        if self.remote_control_enabled.load(Ordering::SeqCst) {
            return true;
        }
        self.store
            .get_settings()
            .map(|s| s.minimize_to_tray)
            .unwrap_or(true)
    }

    fn refresh_keep_awake_and_tray(&self) {
        let running = self.running_turns.lock().len();
        let pending_gates =
            self.pending_approvals.lock().len() + self.pending_questions.lock().len();
        let on_battery = platform::power::on_battery();
        let (changed, active) =
            self.keep_awake
                .update_activity_and_power(running, pending_gates, on_battery);
        if changed {
            self.emit(EngineEvent::KeepAwakeChanged {
                active,
                mode: self.keep_awake.mode(),
            });
        }
        self.refresh_tray();
    }

    pub fn refresh_tray(&self) {
        let running = self.running_turns.lock().len();
        let pending_gates =
            self.pending_approvals.lock().len() + self.pending_questions.lock().len();
        self.bridge.update_tray(
            running,
            pending_gates,
            self.keep_awake.mode(),
            self.keep_awake.is_active(),
        );
    }

    // =========================================================================
    // Bootstrap & Settings
    // =========================================================================

    pub fn bootstrap_state(&self) -> OllieResult<BootstrapState> {
        mcp::migrate_legacy_mcp_env_secrets(&self.store);
        let mut settings = self.store.get_settings()?;
        mcp::redact_settings_for_ipc(&mut settings);
        let projects = self.store.list_projects()?;
        let threads = self.store.list_threads(None, true)?;
        let mut pending_approvals = self.store.list_pending_approvals(None)?;
        {
            let pending = self.pending_approvals.lock();
            for approval in &mut pending_approvals {
                if let Some(preview) = pending
                    .get(&approval.approval_id)
                    .and_then(|p| p.preview.as_ref())
                {
                    approval.detail.clone_from(preview);
                }
            }
        }
        let pending_questions = self.store.list_pending_questions(None)?;
        let accounts = self.store.list_accounts(None)?;
        let custom_agents = self.store.list_custom_agents()?;

        Ok(BootstrapState {
            platform: platform::platform_name().to_string(),
            arch: platform::arch_name().to_string(),
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            settings,
            projects,
            threads,
            pending_approvals,
            pending_questions,
            accounts,
            custom_agents,
            keep_awake_active: self.keep_awake.is_active(),
            on_battery: self.refresh_power(),
            available_ides: ide::detect_available_ides(),
            unsaved_turns: self.pending_turn_saves.lock().values().map(|save| save.failure()).collect(),
        })
    }

    pub fn update_settings(&self, mut settings: AppSettings) -> OllieResult<AppSettings> {
        let previous = self.store.get_settings().ok();
        let env_commit = mcp::persist_mcp_env_secrets(previous.as_ref(), &mut settings)?;
        let mut saved = match self.store.save_settings(&settings) {
            Ok(saved) => {
                env_commit.commit();
                saved
            }
            Err(err) => {
                env_commit.rollback();
                return Err(err);
            }
        };
        mcp::redact_settings_for_ipc(&mut saved);
        self.apply_chrome_settings_update(previous.as_ref(), &saved);
        self.apply_computer_settings_update(previous.as_ref(), &saved);
        self.apply_prototype_settings_update(previous.as_ref(), &saved);
        self.scheduler.set_mode(saved.performance_mode);
        self.agents
            .set_agent_overrides(saved.agent_overrides.clone());
        let (ka_changed, active) = self.keep_awake.set_mode(saved.keep_awake_mode);
        if ka_changed {
            self.emit(EngineEvent::KeepAwakeChanged {
                active,
                mode: saved.keep_awake_mode,
            });
        }
        self.emit(EngineEvent::SettingsUpdated {
            settings: saved.clone(),
        });
        self.refresh_tray();
        Ok(saved)
    }

    pub fn set_keep_awake_mode(&self, mode: KeepAwakeMode) -> OllieResult<(bool, KeepAwakeMode)> {
        let mut settings = self.store.get_settings()?;
        settings.keep_awake_mode = mode;
        let mut saved = self.store.save_settings(&settings)?;
        mcp::redact_settings_for_ipc(&mut saved);
        let (_, active) = self.keep_awake.set_mode(mode);
        self.emit(EngineEvent::KeepAwakeChanged { active, mode });
        self.emit(EngineEvent::SettingsUpdated { settings: saved });
        self.refresh_tray();
        Ok((active, mode))
    }

    // =========================================================================
    // Projects
    // =========================================================================

    pub async fn create_project(
        &self,
        mut input: CreateProjectInput,
    ) -> OllieResult<ProjectRecord> {
        if let Some(ssh) = &input.ssh {
            self.check_ssh_agent(ssh, input.default_agent_id.as_deref())?;
            self.check_remote_mcp(&ssh.mcp_servers)?;
            if input.default_agent_id.is_none() {
                input.default_agent_id = Some(self.default_ssh_agent(ssh)?);
            }
            let (binding, repo) = self.inspect_remote(ssh, &input.repo_root_path).await?;
            input.ssh = Some(binding);
            input.repo_root_path = repo.path;
            input.worktree_policy = Some(ollie_core::WorktreePolicy::IsolatedWorktree);
            input.max_execution_mode = Some(
                input
                    .max_execution_mode
                    .unwrap_or_default()
                    .min(AgentExecutionMode::Supervised),
            );
            let project = self
                .store
                .create_project(input, true, repo.default_branch)?;
            self.emit(EngineEvent::ProjectUpdated {
                project: project.clone(),
            });
            return Ok(project);
        }
        let root_path = PathBuf::from(input.repo_root_path.trim());
        if !root_path.exists() {
            return Err(OllieError::InvalidInput(format!(
                "project directory does not exist: {}",
                root_path.display()
            )));
        }

        let is_git = is_git_repo(&root_path).await;
        let default_branch = if is_git {
            detect_default_branch(&root_path).await.ok().flatten()
        } else {
            None
        };

        let project = self.store.create_project(input, is_git, default_branch)?;
        self.emit(EngineEvent::ProjectUpdated {
            project: project.clone(),
        });
        Ok(project)
    }

    pub fn update_project(&self, mut input: UpdateProjectInput) -> OllieResult<ProjectRecord> {
        if let Some(ssh) = self.store.get_project(&input.project_id)?.ssh {
            self.check_ssh_agent(&ssh, input.default_agent_id.as_deref())?;
            if let Some(servers) = &input.ssh_mcp_servers {
                self.check_remote_mcp(servers)?;
            }
            input.worktree_policy = Some(ollie_core::WorktreePolicy::IsolatedWorktree);
            if let Some(mode) = input.max_execution_mode.as_mut() {
                *mode = Some(mode.unwrap_or_default().min(AgentExecutionMode::Supervised));
            }
        }
        let project = self.store.update_project(input)?;
        self.emit(EngineEvent::ProjectUpdated {
            project: project.clone(),
        });
        Ok(project)
    }

    // =========================================================================
    // Threads & Turns
    // =========================================================================

    pub fn create_thread(&self, input: CreateThreadInput) -> OllieResult<ThreadRecord> {
        self.create_thread_with_scope(input, ollie_core::ThreadComputerScope::FullDesktop)
    }

    pub fn create_thread_with_scope(
        &self,
        input: CreateThreadInput,
        scope: ollie_core::ThreadComputerScope,
    ) -> OllieResult<ThreadRecord> {
        self.create_thread_with_pending(input, scope, None)
    }

    pub fn create_thread_with_pending(
        &self,
        mut input: CreateThreadInput,
        scope: ollie_core::ThreadComputerScope,
        request_id: Option<&str>,
    ) -> OllieResult<ThreadRecord> {
        let mut project_default = None;
        if let Some(id) = input
            .project_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let project = self.store.get_project(id)?;
            project_default = Some((
                project.default_agent_id.clone(),
                project.default_model_id.clone(),
            ));
            if let Some(ssh) = project.ssh {
                // Offline drafts can use the saved project default. Sending a
                // turn always rechecks availability on the verified endpoint.
                if let Some(agent) = input.agent_id.as_deref() {
                    if agent != project.default_agent_id || self.ssh_status(&ssh) {
                        self.check_ssh_agent(&ssh, Some(agent))?;
                    }
                }
            }
        }
        if input
            .model_id
            .as_deref()
            .is_none_or(|id| id.trim().is_empty())
        {
            let selected = input
                .agent_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .or_else(|| project_default.as_ref().map(|p| p.0.as_str()));
            let use_builtin = match selected {
                Some(id) => self.is_llm_agent(id)?,
                None => {
                    // A direct chat without a selection inherits desktop defaults.
                    // An explicit CLI selection already carries the draft's
                    // choices, including a deliberate return to CLI defaults.
                    let settings = self.store.get_settings()?;
                    let id = settings.default_agent_id;
                    let builtin = self.is_llm_agent(&id)?;
                    if !builtin {
                        if let Some(defaults) = settings.agent_overrides.get(&id) {
                            input.model_id = defaults.default_model_id.clone();
                            if input.reasoning_effort.is_none() {
                                input.reasoning_effort = defaults.default_reasoning_effort.clone();
                            }
                        }
                    }
                    input.agent_id = Some(id);
                    builtin
                }
            };
            if use_builtin {
                input.model_id = project_default
                    .filter(|(agent, _)| agent == ollie_core::OLLIE_AGENT_ID)
                    .and_then(|(_, model)| model);
                if input.model_id.is_none() {
                    let config = self.get_llm_config()?;
                    input.model_id = (!config.primary.is_empty()).then_some(config.primary);
                    if input.reasoning_effort.is_none() {
                        input.reasoning_effort = config.reasoning_effort;
                    }
                }
            }
        }
        self.computer.validate_scope(&scope)?;
        let thread = self
            .store
            .create_thread_with_pending(input, &scope, request_id)?;
        self.computer.set_thread_scope(&thread.thread_id, scope);
        self.emit(EngineEvent::ThreadUpdated {
            thread: thread.clone(),
        });
        Ok(thread)
    }

    pub fn update_thread(&self, input: UpdateThreadInput) -> OllieResult<ThreadRecord> {
        if input.active_agent_id.is_some() {
            if let Some(ssh) = self.ssh_for_thread(&input.thread_id)? {
                self.check_ssh_agent(&ssh, input.active_agent_id.as_deref())?;
            }
        }
        let thread = self.store.update_thread(input)?;
        self.emit(EngineEvent::ThreadUpdated {
            thread: thread.clone(),
        });
        Ok(thread)
    }

    pub fn computer_activity(
        &self,
        before: Option<(i64, i64)>,
        limit: usize,
    ) -> OllieResult<Vec<ollie_core::ComputerActivity>> {
        self.store.computer_activity(before, limit)
    }

    pub fn list_snapshot_seqs(&self, thread_id: &str) -> OllieResult<Vec<i64>> {
        self.store.list_snapshot_seqs(thread_id)
    }

    pub fn builtin_usage(&self, days: u32) -> OllieResult<ollie_core::BuiltinUsage> {
        self.store.builtin_usage(days)
    }

    pub fn thread_usage(&self, thread_id: &str) -> OllieResult<ollie_core::ThreadUsage> {
        self.store.thread_usage(thread_id)
    }

    pub fn list_prototypes(&self, thread_id: &str) -> OllieResult<Vec<ollie_core::PrototypeSummary>> {
        self.store.get_thread(thread_id)?;
        self.store.list_prototypes(thread_id, None)
    }

    pub fn restore_prototype(
        &self, thread_id: &str, prototype_id: &str, version: u32, base_version: u32,
    ) -> OllieResult<ollie_core::PrototypeSummary> {
        let _lease = self.scheduler.exclusive(thread_id)?;
        self.store
            .restore_prototype(thread_id, prototype_id, version, base_version)
    }

    pub fn get_prototype(&self, thread_id: &str, prototype_id: &str, version: u32)
        -> OllieResult<ollie_core::PrototypeRevision>
    {
        self.store.get_prototype(thread_id, prototype_id, version)
    }

    pub fn rename_prototype(
        &self,
        thread_id: &str,
        prototype_id: &str,
        title: &str,
    ) -> OllieResult<ollie_core::PrototypeSummary> {
        let _lease = self.scheduler.exclusive(thread_id)?;
        self.store.rename_prototype(thread_id, prototype_id, title)
    }

    pub fn delete_prototype(
        &self,
        thread_id: &str,
        prototype_id: &str,
    ) -> OllieResult<usize> {
        let _lease = self.scheduler.exclusive(thread_id)?;
        self.store.delete_prototype(thread_id, prototype_id)
    }

    pub fn promote_prototype_to_project(
        &self,
        thread_id: &str,
        prototype_id: &str,
        version: u32,
        project_id: &str,
        thread_title: Option<&str>,
    ) -> OllieResult<ollie_core::PromotePrototypeResult> {
        let _lease = self.scheduler.exclusive(thread_id)?;
        let result = self.store.promote_prototype_to_project(
            thread_id,
            prototype_id,
            version,
            project_id,
            thread_title,
        )?;
        self.emit(EngineEvent::ThreadUpdated {
            thread: result.thread.clone(),
        });
        Ok(result)
    }

    pub fn list_turns(&self, thread_id: &str) -> OllieResult<Vec<TurnRecord>> {
        self.overlay_unsaved_turn(self.store.list_turns(thread_id)?)
    }

    pub fn list_turns_page(
        &self,
        thread_id: &str,
        before_seq: Option<i64>,
        limit: usize,
    ) -> OllieResult<Vec<TurnRecord>> {
        self.overlay_unsaved_turn(self.store.list_turns_page(thread_id, before_seq, limit)?)
    }

    pub fn get_thread_trajectory(
        &self,
        thread_id: &str,
    ) -> OllieResult<ollie_core::ThreadTrajectoryResponse> {
        self.store.get_thread_trajectory(thread_id)
    }

    pub fn get_thread_trajectory_page(
        &self, thread_id: &str, before_seq: Option<i64>, limit: usize, query: &str, only_errors: bool,
    ) -> OllieResult<ollie_core::ThreadTrajectoryPage> {
        self.store.get_thread_trajectory_page_filtered(thread_id, before_seq, limit, query, only_errors)
    }

    pub(crate) fn push_live_trajectory_step(&self, turn_id: &str, step: ollie_core::TrajectoryStep) {
        let sender = self.live_trajectory_senders.lock().get(turn_id).cloned();
        if let Some(tx) = sender {
            let _ = tx.try_send(AgentRuntimeEvent::TrajectoryStep { step });
        }
    }

    pub fn stage_attachment(&self, source_path: &str) -> OllieResult<AttachmentRef> {
        if source_path.trim().is_empty() {
            return Err(OllieError::InvalidInput(
                "attachment source_path cannot be empty".to_string(),
            ));
        }
        self.store
            .stage_attachment_blob(&self.paths.blobs_dir(), Path::new(source_path))
    }

    pub fn stage_attachment_bytes(&self, name: &str, data: &[u8]) -> OllieResult<AttachmentRef> {
        self.store
            .stage_attachment_bytes(&self.paths.blobs_dir(), name, data)
    }

    // =========================================================================
    // Approvals & QuestionGate
    // =========================================================================

    pub(crate) fn restore_running_status_if_no_pending_gates(&self, thread_id: &str) {
        if !self.running_turns.lock().contains_key(thread_id) {
            return;
        }
        let has_approvals = self
            .pending_approvals
            .lock()
            .values()
            .any(|entry| entry.thread_id == thread_id);
        let has_questions = self
            .pending_questions
            .lock()
            .values()
            .any(|entry| entry.thread_id == thread_id);
        let next_status = if has_approvals {
            ThreadStatus::AwaitingApproval
        } else if has_questions {
            ThreadStatus::AwaitingQuestion
        } else {
            ThreadStatus::Running
        };
        if let Ok(updated_thread) = self.store.update_thread_runtime_state(
            thread_id,
            ThreadRuntimeUpdate {
                status: Some(next_status),
                ..Default::default()
            },
        ) {
            self.emit(EngineEvent::ThreadUpdated {
                thread: updated_thread,
            });
        }
    }

    pub fn resolve_approval(
        &self,
        approval_id: &str,
        decision: ApprovalDecision,
        reason: Option<&str>,
    ) -> OllieResult<ApprovalRequest> {
        let grant = match decision {
            ApprovalDecision::AllowTurn => Some(TurnGrant::Tools),
            ApprovalDecision::AllowSession => Some(TurnGrant::FullAccess),
            _ => None,
        };
        // Pre-read thread_id / builtin flag and check SSH state outside `pending_approvals` lock.
        let (thread_id, is_builtin) = {
            let pending = self.pending_approvals.lock();
            let entry = pending
                .get(approval_id)
                .filter(|entry| !entry.tx.is_closed())
                .ok_or_else(|| OllieError::InvalidInput("approval is no longer active".into()))?;
            (entry.thread_id.clone(), entry.preview.is_some())
        };
        if let Some(ssh) = self.ssh_for_thread(&thread_id)? {
            if (!is_builtin && grant.is_some())
                || decision == ApprovalDecision::AllowAlways
                || !self.ssh_status(&ssh)
            {
                return Err(OllieError::PermissionDenied(
                    "SSH approvals apply only to the current connected request".into(),
                ));
            }
        }

        let (approval, auto_resolved, updated_thread) = {
            use ollie_agents::ApprovalOptionKind;
            let mut pending = self.pending_approvals.lock();
            let entry = pending
                .get(approval_id)
                .filter(|entry| !entry.tx.is_closed())
                .ok_or_else(|| OllieError::InvalidInput("approval is no longer active".into()))?;
            // Wider Ollie scopes still use the CLI's single-use option. Never
            // turn a native "remember" option into a conversation-wide grant.
            let supported = match decision {
                ApprovalDecision::AllowTurn | ApprovalDecision::AllowSession => {
                    entry.tool && permissions::can_allow_once(&entry.options)
                }
                ApprovalDecision::Allow => permissions::can_allow_once(&entry.options),
                ApprovalDecision::AllowAlways => {
                    !permissions::can_allow_once(&entry.options)
                        && entry
                            .options
                            .iter()
                            .any(|item| item.kind == ApprovalOptionKind::AllowAlways)
                }
                ApprovalDecision::Deny => true,
            };
            if !supported {
                return Err(OllieError::PermissionDenied(
                    "this request does not support that permission scope".into(),
                ));
            }
            let mut siblings = Vec::new();
            if let Some(scope) = grant {
                for (id, other) in pending.iter() {
                    if id != approval_id
                        && !other.tx.is_closed()
                        && other.thread_id == entry.thread_id
                        && other.turn_id == entry.turn_id
                        && Arc::ptr_eq(&other.grant, &entry.grant)
                        && (other.tool || scope == TurnGrant::FullAccess)
                        && permissions::can_allow_once(&other.options)
                    {
                        siblings.push(id.clone());
                    }
                }
            }
            let (approval, auto_resolved, updated_thread) =
                self.store
                    .resolve_approval_group(approval_id, &siblings, decision, reason)?;
            if let Some(scope) = grant {
                *entry.grant.lock() = scope;
            }
            let reply = if grant.is_some() {
                ApprovalDecision::Allow
            } else {
                decision
            };
            for id in std::iter::once(approval_id).chain(siblings.iter().map(String::as_str)) {
                if let Some(entry) = pending.remove(id) {
                    let _ = entry.tx.send(reply);
                }
            }
            (approval, auto_resolved, updated_thread)
        };

        if let Some(thread) = updated_thread {
            self.emit(EngineEvent::ThreadUpdated { thread });
        }
        if decision != ApprovalDecision::Deny {
            self.computer.reset_takeover(&approval.thread_id);
        }
        self.emit(EngineEvent::ApprovalResolved {
            approval: approval.clone(),
        });
        let decision_label = match decision {
            ApprovalDecision::Allow => "allowed",
            ApprovalDecision::AllowTurn => "allowed for turn",
            ApprovalDecision::AllowSession => "allowed for session (Auto)",
            ApprovalDecision::AllowAlways => "allowed always",
            ApprovalDecision::Deny => "denied",
        };
        self.push_live_trajectory_step(
            &approval.turn_id,
            ollie_core::TrajectoryStep::Context {
                id: ollie_core::new_id("tstep"),
                event: ollie_core::ContextStepKind::Approval,
                summary: format!(
                    "[approval {}] {}: {}",
                    decision_label, approval.tool_name, approval.target_summary
                ),
                detail: reason.map(str::to_string),
                timestamp: now_rfc3339(),
            },
        );
        for sibling in auto_resolved {
            self.emit(EngineEvent::ApprovalResolved { approval: sibling });
        }
        self.refresh_tray();
        Ok(approval)
    }

    pub fn answer_question(
        &self,
        question_id: &str,
        answer: String,
    ) -> OllieResult<QuestionRequest> {
        // Check SSH status outside `pending_questions` lock.
        let thread_id = {
            let pending = self.pending_questions.lock();
            let entry = pending
                .get(question_id)
                .filter(|entry| !entry.tx.is_closed())
                .ok_or_else(|| OllieError::InvalidInput("question is no longer active".into()))?;
            entry.thread_id.clone()
        };
        if let Some(ssh) = self.ssh_for_thread(&thread_id)? {
            if !self.ssh_status(&ssh) {
                return Err(OllieError::PermissionDenied("SSH disconnected".into()));
            }
        }
        let question = {
            let mut pending = self.pending_questions.lock();
            let _entry = pending
                .get(question_id)
                .filter(|entry| !entry.tx.is_closed())
                .ok_or_else(|| OllieError::InvalidInput("question is no longer active".into()))?;
            let question = self.store.answer_question(question_id, &answer)?;
            if let Some(entry) = pending.remove(question_id) {
                let _ = entry.tx.send(Some(answer));
            }
            question
        };

        self.emit(EngineEvent::QuestionResolved {
            question: question.clone(),
        });
        self.refresh_tray();
        Ok(question)
    }

    fn clear_pending_gates_for_thread(&self, thread_id: &str) {
        let expired_approvals = {
            let mut map = self.pending_approvals.lock();
            let keys: Vec<String> = map
                .iter()
                .filter(|(_, entry)| entry.thread_id == thread_id)
                .map(|(k, _)| k.clone())
                .collect();
            for key in &keys {
                if let Some(entry) = map.remove(key) {
                    let _ = entry.tx.send(ApprovalDecision::Deny);
                }
            }
            keys
        };

        let cancelled_questions = {
            let mut map = self.pending_questions.lock();
            let keys: Vec<String> = map
                .iter()
                .filter(|(_, entry)| entry.thread_id == thread_id)
                .map(|(k, _)| k.clone())
                .collect();
            for key in &keys {
                if let Some(entry) = map.remove(key) {
                    let _ = entry.tx.send(None);
                }
            }
            keys
        };

        if !expired_approvals.is_empty() {
            let pending = self
                .store
                .list_pending_approvals(Some(thread_id))
                .unwrap_or_default();
            let _ = self.store.expire_pending_for_thread(thread_id);
            for mut appr in pending {
                appr.status = ApprovalStatus::Expired;
                appr.decided_at = Some(now_rfc3339());
                self.emit(EngineEvent::ApprovalResolved { approval: appr });
            }
        }

        if !cancelled_questions.is_empty() {
            let pending = self
                .store
                .list_pending_questions(Some(thread_id))
                .unwrap_or_default();
            let _ = self.store.cancel_pending_for_thread(thread_id);
            for mut q in pending {
                q.status = QuestionStatus::Cancelled;
                q.answered_at = Some(now_rfc3339());
                self.emit(EngineEvent::QuestionResolved { question: q });
            }
        }
    }

    // =========================================================================
    // Search
    // =========================================================================

    pub fn search_threads(&self, query: &str, limit: Option<usize>) -> OllieResult<Vec<SearchHit>> {
        self.search_threads_filtered(query, limit, None, None, None)
    }

    pub fn search_threads_filtered(
        &self,
        query: &str,
        limit: Option<usize>,
        project_id: Option<&str>,
        agent_id: Option<&str>,
        archived: Option<bool>,
    ) -> OllieResult<Vec<SearchHit>> {
        self.store.search_threads_filtered(
            query,
            limit.unwrap_or(20),
            project_id,
            agent_id,
            archived,
        )
    }

    // =========================================================================
    // Agents & Doctor
    // =========================================================================

    pub async fn run_agent_doctor(&self) -> Vec<AgentDoctorItem> {
        self.agents.run_doctor_fast().await
    }

    pub async fn refresh_agent_models(
        &self,
        agent_id: &str,
        force: bool,
    ) -> OllieResult<AgentModelProbeResult> {
        let res = self
            .agents
            .refresh_agent_models(agent_id, force)
            .await
            .map_err(|e| OllieError::Agent(e.to_string()))?;
        if res.live && !res.models.is_empty() {
            self.emit(EngineEvent::ModelsDiscovered {
                agent_id: agent_id.to_string(),
                models: res.models.clone(),
            });
        }
        Ok(res)
    }

    pub fn upsert_custom_agent(&self, config: CustomAgentConfig) -> OllieResult<CustomAgentConfig> {
        if config.agent_id.trim() == ollie_core::OLLIE_AGENT_ID
            && (config.agent_id != ollie_core::OLLIE_AGENT_ID
                || self.is_llm_agent(&config.agent_id)?)
        {
            return Err(OllieError::InvalidInput(
                "The ID 'ollie' is reserved for the built-in agent.".into(),
            ));
        }
        let saved = self.store.upsert_custom_agent(&config)?;
        self.agents.upsert_custom_agent(saved.clone());
        Ok(saved)
    }

    pub fn delete_custom_agent(&self, agent_id: &str) -> OllieResult<()> {
        self.store.delete_custom_agent(agent_id)?;
        self.agents.remove_custom_agent(agent_id);
        Ok(())
    }

    // =========================================================================
    // BYOS Accounts & Keychain
    // =========================================================================

    pub fn create_account(&self, input: CreateAccountInput) -> OllieResult<ByosAccount> {
        let secret = input.api_key_secret.clone();
        let slug = format!(
            "{}-{}",
            sanitize_path_segment(&input.label),
            &new_id("home")[5..13]
        );
        let home_dir = self.paths.account_home_dir(&input.agent_id, &slug);
        fs::create_dir_all(&home_dir)?;

        let home_dir_str = home_dir.to_string_lossy().into_owned();
        let account = self.store.create_account(input, &home_dir_str)?;

        if let Some(raw_secret) = secret.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let _ = keychain::store_account_secret(&account.account_id, raw_secret);
        }

        self.emit(EngineEvent::AccountUpdated {
            account: account.clone(),
        });
        Ok(account)
    }

    pub fn update_account(
        &self,
        account_id: &str,
        label: Option<String>,
        priority: Option<i32>,
        enabled: Option<bool>,
    ) -> OllieResult<ByosAccount> {
        let account = self
            .store
            .update_account(account_id, label, priority, enabled)?;
        self.emit(EngineEvent::AccountUpdated {
            account: account.clone(),
        });
        Ok(account)
    }

    pub fn clear_account_cooldown(&self, account_id: &str) -> OllieResult<ByosAccount> {
        let account = self.store.clear_account_cooldown(account_id)?;
        self.emit(EngineEvent::AccountUpdated {
            account: account.clone(),
        });
        Ok(account)
    }

    pub fn delete_account(&self, account_id: &str) -> OllieResult<()> {
        let account = self.store.get_account(account_id)?;
        keychain::delete_account_secret(account_id);
        self.store.delete_account(account_id)?;

        // Clean up isolated account home directory if it resides under Ollie's accounts dir.
        let home_path = PathBuf::from(&account.home_dir);
        if home_path.starts_with(self.paths.accounts_dir()) && home_path.exists() {
            let _ = fs::remove_dir_all(&home_path);
        }

        self.emit(EngineEvent::AccountDeleted {
            account_id: account_id.to_string(),
        });
        Ok(())
    }

    pub fn launch_account_login_terminal(&self, account_id: &str) -> OllieResult<()> {
        let account = self.store.get_account(account_id)?;
        let home_env_keys = self
            .agents
            .resolve_manifest(&account.agent_id)
            .map(|m| m.account_home_env_keys)
            .unwrap_or_default();
        terminal::launch_account_login_terminal(
            &account.agent_id,
            &home_env_keys,
            Path::new(&account.home_dir),
        )
        .map_err(OllieError::Config)
    }

    // =========================================================================
    // Native OS Actions
    // =========================================================================

    pub fn open_in_ide(&self, path: &str, ide_id: Option<&str>) -> OllieResult<()> {
        let resolved_ide = match ide_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => id.to_string(),
            None => self.store.get_settings()?.preferred_ide,
        };
        ide::open_in_ide(Path::new(path), &resolved_ide).map_err(OllieError::Config)
    }

    pub fn reveal_in_file_manager(&self, path: &str) -> OllieResult<()> {
        ide::reveal_in_file_manager(Path::new(path)).map_err(OllieError::Config)
    }

    pub fn read_attachment_data_url(&self, path: &str) -> OllieResult<String> {
        attachments::read_staged_image_data_url(&self.paths, path)
    }

    // =========================================================================
    // Clean Shutdown
    // =========================================================================

    pub async fn shutdown(&self) -> OllieResult<()> {
        info!("shutting down OllieEngine");
        self.mark_quitting();
        self.chatgpt_cancel_sign_in();
        self.computer.shutdown();
        self.prototypes.shutdown();
        self.stop_chrome_extension_bridge();
        self.disconnect_current_chrome();
        self.scheduler.shutdown();

        let thread_ids: Vec<String> = self.running_turns.lock().keys().cloned().collect();
        for tid in thread_ids {
            self.clear_pending_gates_for_thread(&tid);
        }

        self.agents.shutdown().await;
        // Preparation owns a scheduler lease before its worker is spawned.
        // Wait for both preparations and tracked workers, not just CLIs.
        tokio::time::timeout(std::time::Duration::from_secs(20), async {
            self.scheduler.wait_idle().await;
            let mut tasks = std::mem::take(&mut *self.turn_tasks.lock());
            while let Some(result) = tasks.join_next().await {
                if let Err(error) = result {
                    warn!(%error, "turn worker failed during shutdown");
                }
            }
        }).await.map_err(|_| OllieError::Storage(
            "仍在保存当前任务，请稍后重试退出。 / Tasks are still finishing. Please try quitting again.".into()
        ))?;
        let pending: Vec<_> = self.pending_turn_saves.lock().values()
            .map(|save| (save.commit.turn.thread_id.clone(), save.commit.turn.turn_id.clone())).collect();
        for (thread, turn) in pending {
            self.retry_turn_save(&thread, &turn)?;
        }
        let _ = ollie_browser::shutdown_if_headless(&self.paths.browser_dir()).await;
        self.keep_awake.disable();
        Ok(())
    }
}

fn is_default_thread_title(title: &str) -> bool {
    let trimmed = title.trim();
    trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("new thread")
        || trimmed.eq_ignore_ascii_case("new chat")
        || trimmed == "新对话"
        || trimmed == "新会话"
        || trimmed == "新建会话"
        || trimmed == "新单聊"
        || trimmed == "新建单聊"
}

fn build_turn_auto_title(prompt: &str, attachments: &[AttachmentRef]) -> Option<String> {
    let from_prompt = build_heuristic_title(prompt);
    if !is_default_thread_title(&from_prompt) {
        return Some(from_prompt);
    }
    for att in attachments {
        let name = att.name.trim();
        if !name.is_empty() {
            let from_att = build_heuristic_title(name);
            if !is_default_thread_title(&from_att) {
                return Some(from_att);
            }
        }
    }
    None
}

fn build_short_code(approval_id: &str) -> String {
    let suffix = approval_id.rsplit('_').next().unwrap_or(approval_id);
    suffix
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(6)
        .collect::<String>()
        .to_ascii_uppercase()
}

fn resolve_cooldown_timestamp(now: DateTime<Utc>, reset_at: Option<&str>) -> String {
    if let Some(raw) = reset_at.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(parsed) = DateTime::parse_from_rfc3339(raw) {
            let utc = parsed.with_timezone(&Utc);
            if utc > now {
                return utc.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            }
        }
    }
    compute_cooldown_until(now, None)
}

fn merge_footprints(
    primary: TurnArtifactFootprint,
    extracted: TurnArtifactFootprint,
) -> TurnArtifactFootprint {
    let mut files_read: BTreeSet<String> = primary.files_read.into_iter().collect();
    files_read.extend(extracted.files_read);

    let mut files_modified: BTreeSet<String> = primary.files_modified.into_iter().collect();
    files_modified.extend(extracted.files_modified);

    let mut commands_run = primary.commands_run;
    for cmd in extracted.commands_run {
        if !commands_run.contains(&cmd) {
            commands_run.push(cmd);
        }
    }

    let summary = if !extracted.summary.trim().is_empty() {
        extracted.summary
    } else {
        primary.summary
    };

    TurnArtifactFootprint {
        builtin_meter: None,
        builtin_context: None,
        files_read: files_read.into_iter().collect(),
        files_modified: files_modified.into_iter().collect(),
        commands_run,
        summary,
    }
}
