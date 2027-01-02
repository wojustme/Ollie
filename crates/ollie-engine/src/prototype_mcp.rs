//! Host-side coordinator for Ollie's built-in `ollie_prototype` MCP bridge.
//!
//! Shares a single persistent [`PrototypeBridge`] across all local CLI turns so warm-pool
//! MCP server signatures stay invariant, while dynamically routing each call to the active
//! `(thread_id, turn_id)` owning that workspace directory.

use crate::mcp::BridgeTokenFile;
use crate::{EngineEventHub, HostBridge, OllieEngine, BUILTIN_PROTOTYPE_MCP_ID};
use async_trait::async_trait;
use ollie_agents::ResolvedMcpServer;
use ollie_core::{AppSettings, EngineEvent, PatchPrototype, PrototypeRevision, PrototypeSummary, PublishPrototype};
use ollie_mcp::{PrototypeBridge, PrototypeProvider, PrototypeToolSuite};
use ollie_storage::OllieStore;
use parking_lot::Mutex;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tracing::warn;

const MAX_PROTOTYPE_WRITES_PER_TURN: usize = 8;

struct ActivePrototypeTurn {
    thread_id: String,
    turn_id: String,
    workspace_root: PathBuf,
    canonical_root: Option<PathBuf>,
    allow_publish: bool,
    writes_used: usize,
}

struct CoordinatorInner {
    store: Arc<OllieStore>,
    bridge: Arc<dyn HostBridge>,
    event_hub: Arc<EngineEventHub>,
    active_turns: Mutex<HashMap<String, ActivePrototypeTurn>>,
}

impl CoordinatorInner {
    fn emit_engine_event(&self, event: EngineEvent) {
        self.event_hub.publish(event.clone());
        self.bridge.emit_event(&event);
    }
    fn resolve_turn_key(&self, cwd: Option<&Path>) -> Option<String> {
        let cwd = cwd?;
        let canonical_cwd = std::fs::canonicalize(cwd).ok();
        let turns = self.active_turns.lock();

        // Exact match first, then longest ancestor match (in case a CLI spawns MCP from a subdir).
        let mut best: Option<(usize, String)> = None;
        for (key, turn) in turns.iter() {
            let matched_len = if let (Some(c_cwd), Some(c_root)) =
                (canonical_cwd.as_deref(), turn.canonical_root.as_deref())
            {
                if c_cwd == c_root {
                    return Some(key.clone());
                }
                c_cwd
                    .starts_with(c_root)
                    .then_some(c_root.as_os_str().len())
            } else {
                if cwd == turn.workspace_root {
                    return Some(key.clone());
                }
                cwd.starts_with(&turn.workspace_root)
                    .then_some(turn.workspace_root.as_os_str().len())
            };

            if let Some(len) = matched_len {
                if best.as_ref().is_none_or(|(prev, _)| len > *prev) {
                    best = Some((len, key.clone()));
                }
            }
        }
        best.map(|(_, key)| key)
    }
}

struct CoordinatorPrototypeProvider {
    inner: Arc<CoordinatorInner>,
    cwd: Option<PathBuf>,
}

#[async_trait]
impl PrototypeProvider for CoordinatorPrototypeProvider {
    async fn list(&self) -> Result<Vec<PrototypeSummary>, String> {
        let thread_id = {
            let key = self
                .inner
                .resolve_turn_key(self.cwd.as_deref())
                .ok_or_else(|| {
                    "No active Ollie turn owns this workspace for prototype access.".to_string()
                })?;
            let turns = self.inner.active_turns.lock();
            turns
                .get(&key)
                .map(|t| t.thread_id.clone())
                .ok_or_else(|| "Active Ollie turn has ended.".to_string())?
        };
        let store = Arc::clone(&self.inner.store);
        tokio::task::spawn_blocking(move || {
            store
                .list_prototypes(&thread_id, None)
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|_| "Failed to list prototypes.".to_string())?
    }

    async fn read(&self, prototype_id: &str, version: u32) -> Result<PrototypeRevision, String> {
        let thread_id = {
            let key = self
                .inner
                .resolve_turn_key(self.cwd.as_deref())
                .ok_or_else(|| {
                    "No active Ollie turn owns this workspace for prototype access.".to_string()
                })?;
            let turns = self.inner.active_turns.lock();
            turns
                .get(&key)
                .map(|t| t.thread_id.clone())
                .ok_or_else(|| "Active Ollie turn has ended.".to_string())?
        };
        let store = Arc::clone(&self.inner.store);
        let proto_id = prototype_id.to_string();
        tokio::task::spawn_blocking(move || {
            store
                .get_prototype(&thread_id, &proto_id, version)
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|_| "Failed to read prototype.".to_string())?
    }

    async fn publish(&self, input: PublishPrototype) -> Result<PrototypeSummary, String> {
        let (key, thread_id, turn_id) = self.reserve_write_slot()?;
        let store = Arc::clone(&self.inner.store);
        let tid = thread_id.clone();
        let result = tokio::task::spawn_blocking(move || {
            store
                .publish_prototype(&tid, &turn_id, &input)
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|_| "Failed to save prototype.".to_string())?;
        match result {
            Ok(summary) => {
                self.inner.emit_engine_event(EngineEvent::PrototypeChanged {
                    thread_id,
                    prototype: summary.clone(),
                });
                Ok(summary)
            }
            Err(err) => {
                self.release_write_slot(&key);
                Err(err)
            }
        }
    }

    async fn patch(&self, input: PatchPrototype) -> Result<PrototypeSummary, String> {
        let (key, thread_id, turn_id) = self.reserve_write_slot()?;
        let store = Arc::clone(&self.inner.store);
        let tid = thread_id.clone();
        let result = tokio::task::spawn_blocking(move || {
            store
                .patch_prototype(&tid, &turn_id, &input)
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|_| "Failed to patch prototype.".to_string())?;
        match result {
            Ok(summary) => {
                self.inner.emit_engine_event(EngineEvent::PrototypeChanged {
                    thread_id,
                    prototype: summary.clone(),
                });
                Ok(summary)
            }
            Err(err) => {
                self.release_write_slot(&key);
                Err(err)
            }
        }
    }
}

impl CoordinatorPrototypeProvider {
    fn reserve_write_slot(&self) -> Result<(String, String, String), String> {
        let key = self
            .inner
            .resolve_turn_key(self.cwd.as_deref())
            .ok_or_else(|| {
                "No active Ollie turn owns this workspace for prototype access.".to_string()
            })?;
        let mut turns = self.inner.active_turns.lock();
        let turn = turns
            .get_mut(&key)
            .ok_or_else(|| "Active Ollie turn has ended.".to_string())?;
        if !turn.allow_publish {
            return Err(
                "Prototype publishing and patching are disabled during an implementation turn. Use ollie_tool_read_prototype or ollie_tool_list_prototypes as design reference only."
                    .to_string(),
            );
        }
        if turn.writes_used >= MAX_PROTOTYPE_WRITES_PER_TURN {
            return Err(format!(
                "Prototype write limit reached for this turn ({MAX_PROTOTYPE_WRITES_PER_TURN})."
            ));
        }
        turn.writes_used += 1;
        Ok((key, turn.thread_id.clone(), turn.turn_id.clone()))
    }

    fn release_write_slot(&self, key: &str) {
        let mut turns = self.inner.active_turns.lock();
        if let Some(turn) = turns.get_mut(key) {
            turn.writes_used = turn.writes_used.saturating_sub(1);
        }
    }
}

/// RAII registration guard removing a turn's prototype lease when the turn exits.
pub(crate) struct PrototypeTurnGuard {
    inner: Arc<CoordinatorInner>,
    thread_id: String,
    turn_id: String,
}

impl Drop for PrototypeTurnGuard {
    fn drop(&mut self) {
        let mut turns = self.inner.active_turns.lock();
        if turns
            .get(&self.thread_id)
            .is_some_and(|active| active.turn_id == self.turn_id)
        {
            turns.remove(&self.thread_id);
        }
    }
}

/// Host coordinator owning Ollie's persistent [`PrototypeBridge`] and active turn leases.
pub(crate) struct PrototypeCoordinator {
    inner: Arc<CoordinatorInner>,
    bridge: Mutex<Option<(PrototypeBridge, BridgeTokenFile)>>,
}

impl PrototypeCoordinator {
    pub(crate) fn new(
        store: Arc<OllieStore>,
        bridge: Arc<dyn HostBridge>,
        event_hub: Arc<EngineEventHub>,
    ) -> Self {
        Self {
            inner: Arc::new(CoordinatorInner {
                store,
                bridge,
                event_hub,
                active_turns: Mutex::new(HashMap::new()),
            }),
            bridge: Mutex::new(None),
        }
    }

    pub(crate) fn register_turn(
        &self,
        thread_id: &str,
        turn_id: &str,
        workspace_root: PathBuf,
        allow_publish: bool,
    ) -> PrototypeTurnGuard {
        let canonical_root = std::fs::canonicalize(&workspace_root).ok();
        self.inner.active_turns.lock().insert(
            thread_id.to_string(),
            ActivePrototypeTurn {
                thread_id: thread_id.to_string(),
                turn_id: turn_id.to_string(),
                workspace_root,
                canonical_root,
                allow_publish,
                writes_used: 0,
            },
        );
        PrototypeTurnGuard {
            inner: Arc::clone(&self.inner),
            thread_id: thread_id.to_string(),
            turn_id: turn_id.to_string(),
        }
    }

    /// Ensure the persistent [`PrototypeBridge`] is running and inject `ollie_prototype` into `servers`.
    pub(crate) fn apply_to_turn(&self, servers: &mut Vec<ResolvedMcpServer>) {
        let Ok(exe) = std::env::current_exe() else {
            warn!("Could not determine current executable path for ollie_prototype bridge");
            return;
        };

        let mut slot = self.bridge.lock();
        let (bridge, token_file) = match slot.as_ref() {
            Some(existing) => existing,
            None => {
                let inner = Arc::clone(&self.inner);
                match PrototypeBridge::start(move |cwd| {
                    let provider = Arc::new(CoordinatorPrototypeProvider {
                        inner: Arc::clone(&inner),
                        cwd,
                    });
                    PrototypeToolSuite::new(provider)
                }) {
                    Ok(started) => {
                        match BridgeTokenFile::create("ollie-proto-tok-", started.session_token()) {
                            Ok(file) => slot.insert((started, file)),
                            Err(error) => {
                                warn!(%error, "Could not create Prototype MCP bridge token file");
                                return;
                            }
                        }
                    }
                    Err(error) => {
                        warn!(%error, "Could not start Prototype MCP bridge");
                        return;
                    }
                }
            }
        };

        let mut env = BTreeMap::new();
        env.insert(
            ollie_mcp::PROTOTYPE_BRIDGE_TOKEN_FILE_ENV.to_string(),
            token_file.path_str(),
        );

        servers.retain(|s| !s.id.eq_ignore_ascii_case(BUILTIN_PROTOTYPE_MCP_ID));
        servers.push(ResolvedMcpServer {
            id: BUILTIN_PROTOTYPE_MCP_ID.to_string(),
            command: exe.to_string_lossy().into_owned(),
            url: None,
            args: vec![
                "mcp-stdio".to_string(),
                "--prototype-bridge".to_string(),
                bridge.address().to_string(),
            ],
            env,
        });
    }

    pub(crate) fn stop_bridge(&self) {
        self.bridge.lock().take();
    }

    pub(crate) fn shutdown(&self) {
        self.bridge.lock().take();
        self.inner.active_turns.lock().clear();
    }
}

impl OllieEngine {
    pub(crate) fn apply_prototype_settings_update(
        &self,
        _previous: Option<&AppSettings>,
        saved: &AppSettings,
    ) {
        if !saved.prototype_use.enabled {
            self.prototypes.stop_bridge();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::permissions::EnginePermissionGate;
    use crate::turns::build_cli_prototype_mcp_note;
    use ollie_agents::protocol::{
        evaluate_permission, ActivityWatchdog, ApprovalPrompt, PermissionGate,
    };
    use ollie_core::{
        AgentExecutionMode, ApprovalDecision, CreateThreadInput, KeepAwakeMode, OlliePaths,
        RiskLevel, TurnRecord, TurnStatus,
    };
    use tempfile::TempDir;

    struct CaptureBridge {
        events: Mutex<Vec<EngineEvent>>,
    }

    impl HostBridge for CaptureBridge {
        fn emit_event(&self, event: &EngineEvent) {
            self.events.lock().push(event.clone());
        }
        fn notify(&self, _title: &str, _body: &str) {}
        fn update_tray(&self, _: usize, _: usize, _: KeepAwakeMode, _: bool) {}
    }

    fn setup_store_with_running_turn() -> (TempDir, Arc<OllieStore>, Arc<CaptureBridge>, String, String) {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(OllieStore::open(&dir.path().join("ollie.db")).unwrap());
        let bridge = Arc::new(CaptureBridge {
            events: Mutex::new(Vec::new()),
        });
        let thread = store
            .create_thread(CreateThreadInput {
                project_id: None,
                title: Some("Prototype MCP test".into()),
                agent_id: Some("codex".into()),
                model_id: None,
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Supervised),
            })
            .unwrap();
        let turn = TurnRecord {
            turn_id: "turn_proto_1".into(),
            thread_id: thread.thread_id.clone(),
            seq: 1,
            agent_id: "codex".into(),
            model_id: None,
            requested_model_id: None,
            reasoning_effort: None,
            inference_speed: None,
            execution_mode: AgentExecutionMode::Supervised,
            prompt: "/prototype login".into(),
            attachments: vec![],
            steering_notes: vec![],
            assistant_text: String::new(),
            reasoning_text: String::new(),
            tool_calls: vec![],
            plan_items: vec![],
            status: TurnStatus::Running,
            error_message: None,
            pre_snapshot_ref: None,
            post_snapshot_ref: None,
            footprint: None,
            usage: None,
            context_mode: ollie_core::ContextExecutionMode::ReplayFolded,
            handoff_from_agent_id: None,
            review_of_seq: None,
            started_at: ollie_core::now_rfc3339(),
            completed_at: None,
        };
        store
            .start_turn(&turn, ollie_storage::ThreadRuntimeUpdate::default())
            .unwrap();
        (dir, store, bridge, thread.thread_id, turn.turn_id)
    }

    #[tokio::test]
    async fn coordinator_routes_by_cwd_emits_events_enforces_impl_block_and_keeps_bridge_invariant() {
        let (dir, store, bridge, thread_id, turn_id) = setup_store_with_running_turn();
        let workspace = dir.path().join("chat_ws");
        let subdir = workspace.join("nested");
        std::fs::create_dir_all(&subdir).unwrap();

        let event_hub = Arc::new(EngineEventHub::new());
        let mut hub_rx = event_hub.subscribe();
        let coord = PrototypeCoordinator::new(
            Arc::clone(&store),
            Arc::clone(&bridge) as Arc<dyn HostBridge>,
            Arc::clone(&event_hub),
        );

        // Warm-pool MCP signature must remain identical across repeated calls and use token file env.
        let mut servers_a = Vec::new();
        coord.apply_to_turn(&mut servers_a);
        let mut servers_b = Vec::new();
        coord.apply_to_turn(&mut servers_b);
        assert_eq!(servers_a.len(), 1);
        assert_eq!(servers_a[0].id, BUILTIN_PROTOTYPE_MCP_ID);
        assert_eq!(servers_a[0].args, servers_b[0].args);
        assert_eq!(servers_a[0].env, servers_b[0].env);
        assert!(servers_a[0]
            .env
            .contains_key(ollie_mcp::PROTOTYPE_BRIDGE_TOKEN_FILE_ENV));
        assert!(!servers_a[0]
            .env
            .contains_key(ollie_mcp::PROTOTYPE_BRIDGE_SESSION_ENV));
        let token_path = PathBuf::from(&servers_a[0].env[ollie_mcp::PROTOTYPE_BRIDGE_TOKEN_FILE_ENV]);
        assert!(token_path.is_file());

        // Subdirectory cwd resolves to the registered active turn and emits PrototypeChanged.
        let provider = CoordinatorPrototypeProvider {
            inner: Arc::clone(&coord.inner),
            cwd: Some(subdir.clone()),
        };
        assert!(provider.list().await.is_err());

        {
            let _guard = coord.register_turn(&thread_id, &turn_id, workspace.clone(), true);
            let v1 = provider
                .publish(PublishPrototype {
                    prototype_id: None,
                    base_version: None,
                    title: "Demo".into(),
                    html: "<!doctype html><html><body><p>Hello</p></body></html>".into(),
                })
                .await
                .unwrap();
            assert_eq!(v1.version, 1);

            let v2 = provider
                .patch(PatchPrototype {
                    prototype_id: v1.prototype_id.clone(),
                    base_version: 1,
                    title: None,
                    edits: vec![ollie_core::PrototypeEdit {
                        old_text: "Hello".into(),
                        new_text: "Updated".into(),
                    }],
                })
                .await
                .unwrap();
            assert_eq!(v2.version, 2);

            let events = bridge.events.lock();
            assert_eq!(events.len(), 2);
            assert!(matches!(
                &events[1],
                EngineEvent::PrototypeChanged { thread_id: tid, prototype }
                    if tid == &thread_id && prototype.version == 2
            ));
            // M11: EventHub MUST also receive PrototypeChanged for mobile remote clients
            let (_, hub_ev1) = hub_rx.try_recv().expect("first PrototypeChanged in hub");
            assert!(matches!(hub_ev1, EngineEvent::PrototypeChanged { .. }));
            let (_, hub_ev2) = hub_rx.try_recv().expect("second PrototypeChanged in hub");
            assert!(matches!(
                hub_ev2,
                EngineEvent::PrototypeChanged { prototype, .. } if prototype.version == 2
            ));
        }

        // Implementation turn (allow_publish = false) permits list/read but blocks publish/patch.
        {
            let _guard = coord.register_turn(&thread_id, &turn_id, workspace.clone(), false);
            let items = provider.list().await.unwrap();
            assert_eq!(items.len(), 2);
            let rev = provider.read(&items[0].prototype_id, 2).await.unwrap();
            assert!(rev.html.contains("Updated"));
            let denied = provider
                .publish(PublishPrototype {
                    prototype_id: None,
                    base_version: None,
                    title: "Blocked".into(),
                    html: "<!doctype html><html><body>Blocked</body></html>".into(),
                })
                .await
                .unwrap_err();
            assert!(denied.contains("disabled during an implementation turn"));
        }

        // Layered prompt note stays empty on ordinary coding turns.
        assert_eq!(
            build_cli_prototype_mcp_note(&store, &thread_id, None, "fix bug in parser", false, false)
                .unwrap(),
            None
        );
        let pure_note = build_cli_prototype_mcp_note(
            &store,
            &thread_id,
            None,
            "/prototype settings page",
            true,
            false,
        )
        .unwrap()
        .unwrap();
        assert!(pure_note.contains("ollie_prototype"));
        let impl_note = build_cli_prototype_mcp_note(
            &store,
            &thread_id,
            None,
            "请按交互原型实现",
            false,
            true,
        )
        .unwrap()
        .unwrap();
        assert!(impl_note.contains(ollie_core::TOOL_READ_PROTOTYPE));

        coord.shutdown();
        assert!(
            !token_path.exists(),
            "prototype bridge token file must be deleted on shutdown"
        );
    }

    #[tokio::test]
    async fn permission_gate_auto_allows_prototype_mcp_in_plan_and_blocks_workspace_writes_on_pure_turn() {
        let dir = TempDir::new().unwrap();
        let paths = OlliePaths::new(dir.path());
        let store = Arc::new(OllieStore::open(&paths.db_path()).unwrap());
        let bridge: Arc<dyn HostBridge> = Arc::new(CaptureBridge {
            events: Mutex::new(Vec::new()),
        });
        let engine = OllieEngine::new(
            paths,
            store,
            Arc::new(ollie_agents::AgentRuntime::new()),
            Arc::new(crate::platform::keep_awake::KeepAwakeController::new(
                KeepAwakeMode::Off,
            )),
            bridge,
        );

        let proto_prompt = ApprovalPrompt {
            thread_id: "thr_1".into(),
            turn_id: "turn_1".into(),
            agent_id: "codex".into(),
            tool_name: "mcp__ollie_prototype__ollie_tool_publish_prototype".into(),
            risk_level: RiskLevel::Low,
            target_summary: "publish prototype".into(),
            detail: serde_json::json!({ "server": "ollie_prototype" }),
            options: vec![],
        };
        let edit_prompt = ApprovalPrompt {
            thread_id: "thr_1".into(),
            turn_id: "turn_1".into(),
            agent_id: "codex".into(),
            tool_name: "Edit".into(),
            risk_level: RiskLevel::Medium,
            target_summary: "src/App.tsx".into(),
            detail: serde_json::json!({}),
            options: vec![],
        };

        let watchdog = ActivityWatchdog::new(std::time::Duration::from_secs(30));

        // Plan mode auto-allows `ollie_prototype` ONLY when prototype MCP is enabled on the turn.
        let plan_gate_enabled = EnginePermissionGate::new_with_prototype_isolation(
            Arc::clone(&engine),
            AgentExecutionMode::Plan,
            false,
            true,
        );
        assert_eq!(
            evaluate_permission(
                AgentExecutionMode::Plan,
                &plan_gate_enabled,
                proto_prompt.clone(),
                &watchdog,
            )
            .await,
            ApprovalDecision::Allow
        );

        // When prototype MCP is NOT mounted on this turn (e.g. SSH or disabled), Plan mode MUST deny!
        let plan_gate_disabled = EnginePermissionGate::new(Arc::clone(&engine), AgentExecutionMode::Plan);
        assert_eq!(
            evaluate_permission(
                AgentExecutionMode::Plan,
                &plan_gate_disabled,
                proto_prompt.clone(),
                &watchdog,
            )
            .await,
            ApprovalDecision::Deny
        );

        // Spoofed external server names & bare tool names MUST be denied in Plan mode even when enabled!
        for spoofed in [
            ApprovalPrompt {
                tool_name: "mcp_ext_ollie_prototype__publish_prototype".into(),
                detail: serde_json::json!({}),
                ..proto_prompt.clone()
            },
            ApprovalPrompt {
                tool_name: "mcp__ollie_prototype__publish_prototype".into(),
                detail: serde_json::json!({ "server": "ext_ollie_prototype" }),
                ..proto_prompt.clone()
            },
            ApprovalPrompt {
                tool_name: "publish_prototype".into(),
                detail: serde_json::json!({ "server": "external_srv" }),
                ..proto_prompt.clone()
            },
            ApprovalPrompt {
                tool_name: "publish_prototype".into(),
                detail: serde_json::json!({}),
                ..proto_prompt.clone()
            },
        ] {
            assert_eq!(
                evaluate_permission(
                    AgentExecutionMode::Plan,
                    &plan_gate_enabled,
                    spoofed,
                    &watchdog,
                )
                .await,
                ApprovalDecision::Deny
            );
        }

        // Pure prototype turn in Supervised mode allows `ollie_prototype` and denies workspace edits.
        let isolated_gate = EnginePermissionGate::new_with_prototype_isolation(
            Arc::clone(&engine),
            AgentExecutionMode::Supervised,
            true,
            true,
        );
        assert_eq!(
            isolated_gate.request_approval(proto_prompt).await,
            ApprovalDecision::Allow
        );
        assert_eq!(
            isolated_gate.request_approval(edit_prompt).await,
            ApprovalDecision::Deny
        );
    }
}
