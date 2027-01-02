//! Core Desktop LAN `RemoteControlService`:
//! - Noise IK + RFC 6455 WebSocket listener
//! - Pairing invite lifecycle (QR 128-bit secret + 6-digit dynamic PIN with rate-limiting)
//! - Connection activation by generation & per-device bounded event streaming
//! - Compile-time whitelisted Remote API dispatcher with live scope/capability/idempotency checks

use crate::identity_store::HostIdentityStore;
use crate::lan::{default_host_display_name, enumerate_lan_endpoints, spawn_mdns_responder};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use ollie_control_protocol::mdns::{LanDiscoveryBeacon, OLLIE_MDNS_SERVICE_TYPE};
use ollie_control_protocol::ws::{accept_ws, EncryptedWsStream};
use ollie_control_protocol::{
    build_pairing_qr_uri, pubkey_fingerprint, pubkey_short_tag, random_pin_6, random_secret_b64,
    ControlEventPayload, ControlRequest, ControlResponse, DeviceCapabilities, DeviceScope,
    HandshakeClientPayload, HandshakeServerPayload, NoiseResponder, OllieHostRef,
    PairingInvite, PendingPairingRequest, RemoteAgentModelsResult, RemoteAgentsCatalog,
    RemoteBootstrapSnapshot, RemoteControlSettings, RemoteControlStatus, RemoteDeviceRecord,
    RemoteDiffResult, RemoteError, RemoteErrorCode, RemoteLandResult, RemoteRequestPayload,
    SequencedControlEvent, StaticKeypair, WireFrame, PROTOCOL_VERSION,
};
use ollie_core::{
    new_id, now_rfc3339, CreateThreadInput, EngineEvent, OllieError, OllieResult, ProjectRecord,
    ThreadRecord, UpdateThreadInput,
};
use ollie_engine::{OllieEngine, RecoveryStamp, RecoveryTarget};
use ollie_storage::RemoteRequestRegistration;
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Instant;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot, watch, Mutex as AsyncMutex, Semaphore};
use tracing::{debug, info, warn};

const PAIRING_INVITE_TTL_SECS: i64 = 120;
const PIN_RATE_LIMIT_MAX_FAILURES: usize = 5;
const PIN_RATE_LIMIT_WINDOW_SECS: u64 = 60;
const INVITE_MAX_TOTAL_FAILURES: usize = 10;
const MAX_PENDING_PAIRING_REQUESTS: usize = 4;
const MAX_PAIRED_DEVICES: usize = 8;
const MAX_CONCURRENT_TCP_CONNECTIONS: usize = 64;
const MAX_INFLIGHT_RPCS_PER_DEVICE: usize = 16;
const MAX_PREAUTH_NOISE_MSG_BYTES: usize = 8 * 1024;
const HANDSHAKE_STEP_TIMEOUT_SECS: u64 = 5;
const OUTBOUND_EVENT_CHANNEL_CAP: usize = 1024;
const WS_WRITE_TIMEOUT_SECS: u64 = 15;
const SERVER_IDLE_PING_SECS: u64 = 30;
const SERVER_IDLE_DISCONNECT_SECS: u64 = 90;
const EVENT_CACHE_MAX_THREADS: usize = 4096;

/// Optional async guard wired by Desktop host so mobile `ThreadsDelete` acquires
/// `WORKBENCH_LIFECYCLE`, checks active desktop terminals/tasks, and cleans up records.
pub type ThreadDeleteGuard = Arc<
    dyn Fn(String, bool) -> Pin<Box<dyn Future<Output = OllieResult<()>> + Send>> + Send + Sync,
>;

struct ActiveInvite {
    invite: PairingInvite,
    secret_b64: String,
    expires_at: DateTime<Utc>,
    failed_attempts: usize,
}

#[derive(Default)]
struct EventRoutingCache {
    devices: HashMap<String, RemoteDeviceRecord>,
    thread_projects: HashMap<String, Option<String>>,
    projects: HashMap<String, ProjectRecord>,
    projects_seeded: bool,
}

impl EventRoutingCache {
    fn clear(&mut self) {
        self.devices.clear();
        self.thread_projects.clear();
        self.projects.clear();
        self.projects_seeded = false;
    }

    fn insert_thread_project(&mut self, thread_id: String, project_id: Option<String>) {
        if self.thread_projects.len() >= EVENT_CACHE_MAX_THREADS
            && !self.thread_projects.contains_key(&thread_id)
        {
            self.thread_projects.clear();
        }
        self.thread_projects.insert(thread_id, project_id);
    }
}

#[allow(deprecated)]
fn ct_eq(a: &str, b: &str) -> bool {
    ring::constant_time::verify_slices_are_equal(a.as_bytes(), b.as_bytes()).is_ok()
}

fn parse_recorded_error_code(raw: Option<&str>) -> RemoteErrorCode {
    match raw.unwrap_or_default() {
        "Unauthorized" | "unauthorized" => RemoteErrorCode::Unauthorized,
        "Forbidden" | "forbidden" => RemoteErrorCode::Forbidden,
        "ModeElevationDenied" | "mode_elevation_denied" => RemoteErrorCode::ModeElevationDenied,
        "ComputerUseDisabled" | "computer_use_disabled" => RemoteErrorCode::ComputerUseDisabled,
        "SshDisconnected" | "ssh_disconnected" => RemoteErrorCode::SshDisconnected,
        "StaleState" | "stale_state" => RemoteErrorCode::StaleState,
        "AlreadyResolved" | "already_resolved" => RemoteErrorCode::AlreadyResolved,
        "ResyncRequired" | "resync_required" => RemoteErrorCode::ResyncRequired,
        "UpgradeRequired" | "upgrade_required" => RemoteErrorCode::UpgradeRequired,
        "RateLimited" | "rate_limited" => RemoteErrorCode::RateLimited,
        "Conflict" | "conflict" => RemoteErrorCode::Conflict,
        "InvalidInput" | "invalid_input" => RemoteErrorCode::InvalidInput,
        "NotFound" | "not_found" => RemoteErrorCode::NotFound,
        "SaveFailed" | "save_failed" => RemoteErrorCode::SaveFailed,
        "HostOffline" | "host_offline" => RemoteErrorCode::HostOffline,
        "IdentityChanged" | "identity_changed" => RemoteErrorCode::IdentityChanged,
        "PairingExpired" | "pairing_expired" => RemoteErrorCode::PairingExpired,
        "ConnectionReplaced" | "connection_replaced" => RemoteErrorCode::ConnectionReplaced,
        "DeliveryUnknown" | "delivery_unknown" => RemoteErrorCode::DeliveryUnknown,
        _ => RemoteErrorCode::Internal,
    }
}

struct PendingPairingHandle {
    info: PendingPairingRequest,
    decision_tx: oneshot::Sender<Result<RemoteDeviceRecord, RemoteError>>,
}

struct ActiveDeviceConnection {
    connection_id: u64,
    peer_addr: String,
    outbound_tx: mpsc::Sender<WireFrame>,
    resync_tx: watch::Sender<bool>,
    close_tx: watch::Sender<bool>,
}

struct BroadcastTarget {
    device_id: String,
    outbound_tx: mpsc::Sender<WireFrame>,
    resync_tx: watch::Sender<bool>,
    close_tx: watch::Sender<bool>,
}

struct ServiceInner {
    listening: bool,
    bound_port: Option<u16>,
    mdns_active: bool,
    lan_endpoints: Vec<String>,
    shutdown_tx: Option<watch::Sender<bool>>,
    active_invite: Option<ActiveInvite>,
    pending_requests: HashMap<String, PendingPairingHandle>,
    active_connections: HashMap<String, ActiveDeviceConnection>,
    pin_failures: HashMap<String, VecDeque<Instant>>,
    next_conn_id: u64,
}

impl Default for ServiceInner {
    fn default() -> Self {
        Self {
            listening: false,
            bound_port: None,
            mdns_active: false,
            lan_endpoints: Vec::new(),
            shutdown_tx: None,
            active_invite: None,
            pending_requests: HashMap::new(),
            active_connections: HashMap::new(),
            pin_failures: HashMap::new(),
            next_conn_id: 1,
        }
    }
}

/// Desktop-side LAN remote control server sharing `Arc<OllieEngine>`.
pub struct RemoteControlService {
    engine: Arc<OllieEngine>,
    host_keypair: StaticKeypair,
    host_name: String,
    inner: Mutex<ServiceInner>,
    /// Serializes `start_on` / `start_from_settings` so concurrent starts never bind
    /// duplicate sockets or drop an active `shutdown_tx`.
    start_lock: AsyncMutex<()>,
    /// Bounds concurrent accepted TCP sockets to mitigate pre-auth FD / memory exhaustion.
    conn_semaphore: Arc<Semaphore>,
    /// In-memory cache of device auth records, thread->project mappings, and projects so
    /// high-frequency `TurnDelta` broadcasts never hit synchronous SQLite on every token.
    event_cache: Mutex<EventRoutingCache>,
    /// Optional desktop workbench guard for `ThreadsDelete`.
    thread_delete_guard: Mutex<Option<ThreadDeleteGuard>>,
    /// Tracks the highest `EngineEventHub` cursor that `broadcast_engine_event` has already
    /// pushed into active device outbound channels, allowing `TurnsPage` live-turn overlays
    /// to establish a strict FIFO barrier before sending the RPC response.
    broadcast_cursor: watch::Sender<u64>,
}

impl RemoteControlService {
    pub fn new(
        engine: Arc<OllieEngine>,
        identity_store: &dyn HostIdentityStore,
        host_name: Option<String>,
    ) -> OllieResult<Arc<Self>> {
        let host_keypair = identity_store.load_or_create()?;
        let host_name = host_name.unwrap_or_else(default_host_display_name);
        let (broadcast_cursor, _) = watch::channel(engine.event_hub().current_cursor());
        let svc = Arc::new(Self {
            engine,
            host_keypair,
            host_name,
            inner: Mutex::new(ServiceInner::default()),
            start_lock: AsyncMutex::new(()),
            conn_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_TCP_CONNECTIONS)),
            event_cache: Mutex::new(EventRoutingCache::default()),
            thread_delete_guard: Mutex::new(None),
            broadcast_cursor,
        });
        Ok(svc)
    }

    pub fn set_thread_delete_guard(&self, guard: ThreadDeleteGuard) {
        *self.thread_delete_guard.lock() = Some(guard);
    }

    pub fn host_ref(&self) -> OllieHostRef {
        OllieHostRef {
            host_pubkey_b64: self.host_keypair.public_key_b64(),
            fingerprint: self.host_keypair.fingerprint(),
            display_name: self.host_name.clone(),
        }
    }

    pub fn bound_port(&self) -> Option<u16> {
        self.inner.lock().bound_port
    }

    /// Start the LAN listener (binding to `bind_addr`, e.g. `"0.0.0.0:51820"` or `"127.0.0.1:0"` in tests).
    pub async fn start_on(
        self: &Arc<Self>,
        bind_addr: &str,
        enable_mdns: bool,
    ) -> OllieResult<RemoteControlStatus> {
        let _start_guard = self.start_lock.lock().await;
        if self.inner.lock().listening {
            return self.status();
        }
        let listener = TcpListener::bind(bind_addr).await.map_err(|e| {
            OllieError::Config(format!("failed to bind LAN listener on {bind_addr}: {e}"))
        })?;
        let local_addr = listener.local_addr()?;
        let port = local_addr.port();
        let lan_endpoints = if local_addr.ip().is_loopback() {
            vec![format!("127.0.0.1:{port}")]
        } else {
            enumerate_lan_endpoints(port)
        };

        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let mdns_active = if enable_mdns {
            let beacon = LanDiscoveryBeacon {
                service: OLLIE_MDNS_SERVICE_TYPE.to_owned(),
                protocol_version: PROTOCOL_VERSION,
                host_pubkey_b64: self.host_keypair.public_key_b64(),
                host_fingerprint: self.host_keypair.fingerprint(),
                host_tag: pubkey_short_tag(&self.host_keypair.public_key),
                host_name: self.host_name.clone(),
                port,
                lan_endpoints: lan_endpoints.clone(),
            };
            spawn_mdns_responder(beacon, shutdown_rx.clone()).await
        } else {
            false
        };

        {
            let mut inner = self.inner.lock();
            inner.listening = true;
            inner.bound_port = Some(port);
            inner.mdns_active = mdns_active;
            inner.lan_endpoints = lan_endpoints;
            inner.shutdown_tx = Some(shutdown_tx);
        }

        // Persist enabled state and reconcile Desktop tray & AC/battery keep-awake policy.
        let store = self.engine.store_arc();
        let mut settings = store.get_remote_control_settings().unwrap_or_default();
        settings.enabled = true;
        let _ = store.save_remote_control_settings(&settings);
        self.engine.sync_remote_control_power(&settings);

        let svc = Arc::clone(self);
        let mut accept_shutdown = shutdown_rx.clone();
        tokio::spawn(async move {
            info!(port, "Ollie LAN RemoteControlService listening");
            loop {
                tokio::select! {
                    res = accept_shutdown.changed() => {
                        if res.is_err() || *accept_shutdown.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((stream, peer)) => {
                                let Ok(permit) = svc.conn_semaphore.clone().try_acquire_owned() else {
                                    debug!(%peer, "LAN connection limit reached; rejecting socket");
                                    drop(stream);
                                    continue;
                                };
                                let svc_conn = Arc::clone(&svc);
                                tokio::spawn(async move {
                                    let _permit = permit;
                                    svc_conn.handle_tcp_connection(stream, peer).await;
                                });
                            }
                            Err(err) => {
                                warn!(error = %err, "LAN accept error");
                            }
                        }
                    }
                }
            }
            info!(port, "Ollie LAN RemoteControlService stopped");
        });

        // Forward engine events to all currently authenticated mobile devices.
        let svc_events = Arc::clone(self);
        let mut events_shutdown = shutdown_rx;
        let mut rx = self.engine.event_hub().subscribe();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    res = events_shutdown.changed() => {
                        if res.is_err() || *events_shutdown.borrow() {
                            break;
                        }
                    }
                    ev = rx.recv() => {
                        match ev {
                            Ok((cursor, event)) => {
                                svc_events.broadcast_engine_event(cursor, event);
                                let _ = svc_events.broadcast_cursor.send(cursor);
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                                warn!(skipped, "remote control hub lagged; notifying connected devices to resync");
                                svc_events.notify_all_resync();
                                let _ = svc_events
                                    .broadcast_cursor
                                    .send(svc_events.engine.event_hub().current_cursor());
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }
            }
        });

        self.status()
    }

    /// Start using configured settings (falls back to ephemeral port if preferred port is busy).
    pub async fn start_from_settings(self: &Arc<Self>) -> OllieResult<RemoteControlStatus> {
        let settings = self
            .engine
            .store_arc()
            .get_remote_control_settings()
            .unwrap_or_default();
        let primary_bind = format!("0.0.0.0:{}", settings.listen_port);
        match self.start_on(&primary_bind, true).await {
            Ok(status) => Ok(status),
            Err(_) => self.start_on("0.0.0.0:0", true).await,
        }
    }

    fn shutdown_runtime(&self) {
        let (shutdown_tx, pending, conns) = {
            let mut inner = self.inner.lock();
            inner.listening = false;
            inner.bound_port = None;
            inner.mdns_active = false;
            inner.lan_endpoints.clear();
            inner.active_invite = None;
            let shutdown_tx = inner.shutdown_tx.take();
            let pending: Vec<PendingPairingHandle> =
                inner.pending_requests.drain().map(|(_, v)| v).collect();
            let conns: Vec<ActiveDeviceConnection> =
                inner.active_connections.drain().map(|(_, v)| v).collect();
            (shutdown_tx, pending, conns)
        };
        self.event_cache.lock().clear();

        if let Some(tx) = shutdown_tx {
            let _ = tx.send(true);
        }
        for p in pending {
            let _ = p.decision_tx.send(Err(RemoteError {
                code: RemoteErrorCode::HostOffline,
                message: "Desktop remote control was disabled".into(),
            }));
        }
        for c in conns {
            let _ = c.close_tx.send(true);
        }
    }

    /// Gracefully shut down the LAN listener, mDNS responder, pending pairing requests,
    /// active connections, and keep-awake policy WITHOUT modifying persisted `settings.enabled`.
    /// Called on Desktop app exit so the user's enabled preference survives restarts.
    pub fn shutdown(&self) -> OllieResult<RemoteControlStatus> {
        self.shutdown_runtime();
        let store = self.engine.store_arc();
        let mut runtime_power = store.get_remote_control_settings().unwrap_or_default();
        runtime_power.enabled = false;
        self.engine.sync_remote_control_power(&runtime_power);
        self.status()
    }

    /// Explicitly disable LAN remote control (stops listener, disconnects mobile clients,
    /// releases keep-awake, and persists `settings.enabled = false`).
    pub fn stop(&self) -> OllieResult<RemoteControlStatus> {
        self.shutdown_runtime();

        let store = self.engine.store_arc();
        let mut settings = store.get_remote_control_settings().unwrap_or_default();
        settings.enabled = false;
        let _ = store.save_remote_control_settings(&settings);
        self.engine.sync_remote_control_power(&settings);

        self.status()
    }

    pub fn update_settings(
        &self,
        next: RemoteControlSettings,
    ) -> OllieResult<RemoteControlStatus> {
        let store = self.engine.store_arc();
        store.save_remote_control_settings(&next)?;
        self.engine.sync_remote_control_power(&next);
        self.status()
    }

    pub fn status(&self) -> OllieResult<RemoteControlStatus> {
        let store = self.engine.store_arc();
        let settings = store.get_remote_control_settings().unwrap_or_default();
        let mut devices = store.list_remote_devices(false)?;

        let (listening, lan_endpoints, mdns_active, active_invite, pending_requests) = {
            let mut inner = self.inner.lock();
            if let Some(ref inv) = inner.active_invite {
                if Utc::now() >= inv.expires_at {
                    inner.active_invite = None;
                }
            }
            for dev in &mut devices {
                if let Some(conn) = inner.active_connections.get(&dev.device_id) {
                    dev.online = true;
                    dev.peer_addr = Some(conn.peer_addr.clone());
                }
            }
            (
                inner.listening,
                inner.lan_endpoints.clone(),
                inner.mdns_active,
                inner.active_invite.as_ref().map(|a| a.invite.clone()),
                inner
                    .pending_requests
                    .values()
                    .map(|p| p.info.clone())
                    .collect::<Vec<_>>(),
            )
        };

        Ok(RemoteControlStatus {
            enabled: settings.enabled || listening,
            listening,
            host: self.host_ref(),
            lan_endpoints,
            mdns_active,
            settings,
            active_invite,
            pending_requests,
            devices,
            on_battery: ollie_engine::platform::power::on_battery(),
            keep_awake_active: self.engine.keep_awake_active(),
            minimize_to_tray_enforced: self.engine.should_minimize_to_tray(),
        })
    }

    /// Create a fresh 120-second one-time pairing invitation (QR URI with `#s=` + 6-digit dynamic PIN).
    pub fn create_pairing_invite(&self) -> OllieResult<PairingInvite> {
        let store = self.engine.store_arc();
        let existing = store.list_remote_devices(false)?;
        if existing.len() >= MAX_PAIRED_DEVICES {
            return Err(OllieError::InvalidInput(format!(
                "Maximum paired devices ({MAX_PAIRED_DEVICES}) reached. Revoke an unused phone first."
            )));
        }

        let mut inner = self.inner.lock();
        if !inner.listening {
            return Err(OllieError::InvalidInput(
                "Enable LAN remote control before generating a pairing code.".into(),
            ));
        }

        let invite_id = new_id("inv");
        let secret_b64 = random_secret_b64(16)
            .map_err(|e| OllieError::Config(format!("secret gen failed: {e}")))?;
        let dynamic_pin = random_pin_6()
            .map_err(|e| OllieError::Config(format!("pin gen failed: {e}")))?;
        let expires_at = Utc::now() + ChronoDuration::seconds(PAIRING_INVITE_TTL_SECS);
        let qr_uri = build_pairing_qr_uri(
            &invite_id,
            &self.host_keypair.public_key_b64(),
            &self.host_name,
            &inner.lan_endpoints,
            &secret_b64,
        );

        let invite = PairingInvite {
            protocol_version: PROTOCOL_VERSION,
            invite_id,
            host_pubkey_b64: self.host_keypair.public_key_b64(),
            host_fingerprint: self.host_keypair.fingerprint(),
            host_name: self.host_name.clone(),
            lan_endpoints: inner.lan_endpoints.clone(),
            qr_uri,
            dynamic_pin,
            expires_at: expires_at.to_rfc3339(),
        };

        inner.active_invite = Some(ActiveInvite {
            invite: invite.clone(),
            secret_b64,
            expires_at,
            failed_attempts: 0,
        });
        Ok(invite)
    }

    pub fn cancel_pairing_invite(&self) {
        let mut inner = self.inner.lock();
        inner.active_invite = None;
        for (_, pending) in inner.pending_requests.drain() {
            let _ = pending.decision_tx.send(Err(RemoteError {
                code: RemoteErrorCode::PairingExpired,
                message: "Pairing invite was cancelled on Desktop".into(),
            }));
        }
    }

    /// Confirm an incoming pairing request on Desktop, atomically consuming the active invite
    /// and persisting the newly authorized mobile device.
    pub fn confirm_pairing_request(
        &self,
        request_id: &str,
        scope: Option<DeviceScope>,
        capabilities: Option<DeviceCapabilities>,
    ) -> OllieResult<RemoteDeviceRecord> {
        let (handle, other_pending) = {
            let mut inner = self.inner.lock();
            let handle = inner.pending_requests.remove(request_id).ok_or_else(|| {
                OllieError::NotFound("pairing request expired or already handled".into())
            })?;
            // Atomically consume the invite so concurrent requests on the same invite cannot succeed.
            if inner
                .active_invite
                .as_ref()
                .is_some_and(|inv| inv.invite.invite_id == handle.info.invite_id)
            {
                inner.active_invite = None;
            }
            let same_invite_ids: Vec<String> = inner
                .pending_requests
                .iter()
                .filter(|(_, p)| p.info.invite_id == handle.info.invite_id)
                .map(|(k, _)| k.clone())
                .collect();
            let mut others = Vec::new();
            for id in same_invite_ids {
                if let Some(p) = inner.pending_requests.remove(&id) {
                    others.push(p);
                }
            }
            (handle, others)
        };

        for other in other_pending {
            let _ = other.decision_tx.send(Err(RemoteError {
                code: RemoteErrorCode::PairingExpired,
                message: "Invite was already consumed by another confirmed device".into(),
            }));
        }

        let scope = scope.unwrap_or_default();
        let capabilities = capabilities.unwrap_or_default();
        let record = self.engine.store_arc().upsert_remote_device(
            None,
            &handle.info.device_pubkey_b64,
            &handle.info.device_fingerprint,
            &handle.info.display_name,
            handle.info.platform,
            &scope,
            &capabilities,
        )?;
        self.event_cache
            .lock()
            .devices
            .insert(record.device_id.clone(), record.clone());
        let _ = handle.decision_tx.send(Ok(record.clone()));
        Ok(record)
    }

    pub fn reject_pairing_request(&self, request_id: &str) -> OllieResult<()> {
        let handle = self
            .inner
            .lock()
            .pending_requests
            .remove(request_id)
            .ok_or_else(|| OllieError::NotFound("pairing request not found".into()))?;
        let _ = handle.decision_tx.send(Err(RemoteError {
            code: RemoteErrorCode::Forbidden,
            message: "Pairing request rejected on Desktop".into(),
        }));
        Ok(())
    }

    pub fn update_device(
        &self,
        device_id: &str,
        display_name: Option<String>,
        scope: Option<DeviceScope>,
        capabilities: Option<DeviceCapabilities>,
    ) -> OllieResult<RemoteDeviceRecord> {
        let updated = self.engine.store_arc().update_remote_device_auth(
            device_id,
            display_name.as_deref(),
            scope.as_ref(),
            capabilities.as_ref(),
        )?;
        self.event_cache
            .lock()
            .devices
            .insert(updated.device_id.clone(), updated.clone());

        if let Some(conn) = self.inner.lock().active_connections.get(device_id) {
            let ev = SequencedControlEvent {
                server_epoch: self.engine.event_hub().server_epoch().to_owned(),
                cursor: self.engine.event_hub().current_cursor(),
                auth_version: updated.auth_version,
                payload: ControlEventPayload::ScopeChanged {
                    auth_version: updated.auth_version,
                    resync_required: true,
                },
            };
            let _ = conn.outbound_tx.try_send(WireFrame::Event(Box::new(ev)));
        }
        Ok(updated)
    }

    /// Revoke a paired mobile device immediately: invalidates credentials, notifies & closes
    /// any live socket, and prevents further requests.
    pub fn revoke_device(&self, device_id: &str) -> OllieResult<RemoteDeviceRecord> {
        let revoked = self.engine.store_arc().revoke_remote_device(device_id)?;
        self.event_cache.lock().devices.remove(device_id);
        let active = self.inner.lock().active_connections.remove(device_id);
        if let Some(conn) = active {
            let ev = SequencedControlEvent {
                server_epoch: self.engine.event_hub().server_epoch().to_owned(),
                cursor: self.engine.event_hub().current_cursor(),
                auth_version: revoked.auth_version,
                payload: ControlEventPayload::DeviceRevoked {
                    reason: "Device authorization revoked on Desktop".into(),
                },
            };
            let _ = conn.outbound_tx.try_send(WireFrame::Event(Box::new(ev)));
            let _ = conn.close_tx.send(true);
        }
        Ok(revoked)
    }

    fn prune_pin_failures(pin_failures: &mut HashMap<String, VecDeque<Instant>>, now: Instant) {
        let window = std::time::Duration::from_secs(PIN_RATE_LIMIT_WINDOW_SECS);
        pin_failures.retain(|_, q| {
            while q.front().is_some_and(|t| now.duration_since(*t) > window) {
                q.pop_front();
            }
            !q.is_empty()
        });
    }

    fn record_pin_failure(&self, peer_ip: &str) -> bool {
        let mut inner = self.inner.lock();
        let now = Instant::now();
        Self::prune_pin_failures(&mut inner.pin_failures, now);
        if let Some(ref mut active) = inner.active_invite {
            active.failed_attempts = active.failed_attempts.saturating_add(1);
            if active.failed_attempts >= INVITE_MAX_TOTAL_FAILURES {
                inner.active_invite = None;
            }
        }
        let q = inner.pin_failures.entry(peer_ip.to_owned()).or_default();
        q.push_back(now);
        q.len() >= PIN_RATE_LIMIT_MAX_FAILURES
    }

    fn is_pin_rate_limited(&self, peer_ip: &str) -> bool {
        let mut inner = self.inner.lock();
        let now = Instant::now();
        Self::prune_pin_failures(&mut inner.pin_failures, now);
        inner
            .pin_failures
            .get(peer_ip)
            .is_some_and(|q| q.len() >= PIN_RATE_LIMIT_MAX_FAILURES)
    }

    async fn handle_tcp_connection(self: Arc<Self>, stream: TcpStream, peer: SocketAddr) {
        // Disable Nagle's algorithm so individual streaming token deltas go out immediately (<5ms LAN)
        // instead of stalling 40–200ms waiting on Delayed-ACK.
        let _ = stream.set_nodelay(true);
        let step_timeout = std::time::Duration::from_secs(HANDSHAKE_STEP_TIMEOUT_SECS);

        let mut ws = match tokio::time::timeout(step_timeout, accept_ws(stream)).await {
            Ok(Ok(w)) => w,
            Ok(Err(err)) => {
                debug!(%peer, error = %err, "LAN WebSocket upgrade failed");
                return;
            }
            Err(_) => {
                debug!(%peer, "LAN WebSocket upgrade timed out");
                return;
            }
        };

        let msg1 = match tokio::time::timeout(
            step_timeout,
            ws.read_binary_limited(MAX_PREAUTH_NOISE_MSG_BYTES),
        )
        .await
        {
            Ok(Ok(m)) => m,
            _ => return,
        };

        let responder = match NoiseResponder::new(&self.host_keypair) {
            Ok(r) => r,
            Err(_) => return,
        };

        let accepted = match responder.accept(&msg1, b"ollie-v1") {
            Ok(a) => a,
            Err(err) => {
                debug!(%peer, error = %err, "Noise IK handshake rejected");
                return;
            }
        };
        if !matches!(
            tokio::time::timeout(step_timeout, ws.write_binary(&accepted.reply_msg)).await,
            Ok(Ok(()))
        ) {
            return;
        }

        let peer_pubkey_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(accepted.remote_static_pubkey);
        let peer_fingerprint = pubkey_fingerprint(&accepted.remote_static_pubkey);
        let sas_code = accepted.transport.sas_code().to_owned();

        let mut enc = EncryptedWsStream {
            ws,
            noise: accepted.transport,
        };

        let client_hello: HandshakeClientPayload = match serde_json::from_slice(&accepted.client_payload)
        {
            Ok(h) => h,
            Err(_) => {
                let _ = tokio::time::timeout(
                    step_timeout,
                    enc.send_json(&HandshakeServerPayload::Rejected {
                        error: RemoteError {
                            code: RemoteErrorCode::InvalidInput,
                            message: "invalid handshake payload".into(),
                        },
                    }),
                )
                .await;
                return;
            }
        };

        match client_hello {
            HandshakeClientPayload::Pair {
                protocol_version,
                invite_id,
                secret_b64,
                dynamic_pin,
                display_name,
                platform,
            } => {
                if protocol_version != PROTOCOL_VERSION {
                    let _ = tokio::time::timeout(
                        step_timeout,
                        enc.send_json(&HandshakeServerPayload::Rejected {
                            error: RemoteError {
                                code: RemoteErrorCode::UpgradeRequired,
                                message: format!("protocol v{PROTOCOL_VERSION} required"),
                            },
                        }),
                    )
                    .await;
                    return;
                }
                let peer_ip = peer.ip().to_string();
                if self.is_pin_rate_limited(&peer_ip) {
                    let _ = tokio::time::timeout(
                        step_timeout,
                        enc.send_json(&HandshakeServerPayload::Rejected {
                            error: RemoteError {
                                code: RemoteErrorCode::RateLimited,
                                message: "Too many failed pairing attempts. Try again later.".into(),
                            },
                        }),
                    )
                    .await;
                    return;
                }

                let valid_invite_id = {
                    let mut inner = self.inner.lock();
                    if let Some(ref inv) = inner.active_invite {
                        if Utc::now() >= inv.expires_at {
                            inner.active_invite = None;
                        }
                    }
                    match inner.active_invite.as_ref() {
                        Some(active) => {
                            let qr_ok = secret_b64
                                .as_deref()
                                .is_some_and(|s| ct_eq(s, active.secret_b64.as_str()))
                                && invite_id
                                    .as_deref()
                                    .is_none_or(|id| ct_eq(id, &active.invite.invite_id));
                            let pin_ok = dynamic_pin
                                .as_deref()
                                .map(str::trim)
                                .is_some_and(|p| ct_eq(p, &active.invite.dynamic_pin));
                            if qr_ok || pin_ok {
                                Some(active.invite.invite_id.clone())
                            } else {
                                None
                            }
                        }
                        None => None,
                    }
                };

                let Some(matched_invite_id) = valid_invite_id else {
                    let limited = self.record_pin_failure(&peer_ip);
                    let _ = tokio::time::timeout(
                        step_timeout,
                        enc.send_json(&HandshakeServerPayload::Rejected {
                            error: RemoteError {
                                code: if limited {
                                    RemoteErrorCode::RateLimited
                                } else {
                                    RemoteErrorCode::PairingExpired
                                },
                                message: "Invalid or expired pairing code".into(),
                            },
                        }),
                    )
                    .await;
                    return;
                };

                let req_id = new_id("preq");
                let (tx, rx) = oneshot::channel();
                let sanitized_name = {
                    let cleaned: String = display_name
                        .chars()
                        .filter(|c| !c.is_control())
                        .take(64)
                        .collect();
                    if cleaned.trim().is_empty() {
                        "Mobile Device".into()
                    } else {
                        cleaned.trim().to_owned()
                    }
                };
                let pending_info = PendingPairingRequest {
                    request_id: req_id.clone(),
                    invite_id: matched_invite_id,
                    device_pubkey_b64: peer_pubkey_b64.clone(),
                    device_fingerprint: peer_fingerprint,
                    display_name: sanitized_name,
                    platform,
                    sas_code,
                    peer_addr: peer.to_string(),
                    created_at: now_rfc3339(),
                };
                let accepted_pending = {
                    let mut inner = self.inner.lock();
                    let duplicate_device = inner
                        .pending_requests
                        .values()
                        .any(|p| p.info.device_pubkey_b64 == peer_pubkey_b64);
                    if duplicate_device
                        || inner.pending_requests.len() >= MAX_PENDING_PAIRING_REQUESTS
                    {
                        false
                    } else {
                        inner.pending_requests.insert(
                            req_id.clone(),
                            PendingPairingHandle {
                                info: pending_info,
                                decision_tx: tx,
                            },
                        );
                        true
                    }
                };
                if !accepted_pending {
                    let _ = tokio::time::timeout(
                        step_timeout,
                        enc.send_json(&HandshakeServerPayload::Rejected {
                            error: RemoteError {
                                code: RemoteErrorCode::RateLimited,
                                message: "Too many pending pairing requests on Desktop".into(),
                            },
                        }),
                    )
                    .await;
                    return;
                }

                if !matches!(
                    tokio::time::timeout(
                        step_timeout,
                        enc.send_json(&HandshakeServerPayload::PairingPending {
                            protocol_version: PROTOCOL_VERSION,
                            request_id: req_id.clone(),
                            host: self.host_ref(),
                        }),
                    )
                    .await,
                    Ok(Ok(()))
                ) {
                    self.inner.lock().pending_requests.remove(&req_id);
                    return;
                }

                // Wait up to 120s for Desktop local confirmation.
                let decision =
                    tokio::time::timeout(std::time::Duration::from_secs(120), rx).await;
                match decision {
                    Ok(Ok(Ok(device))) => {
                        if !matches!(
                            tokio::time::timeout(
                                step_timeout,
                                enc.send_json(&WireFrame::PairingDecision {
                                    approved: true,
                                    device_id: Some(device.device_id.clone()),
                                    auth_version: Some(device.auth_version),
                                    server_epoch: Some(
                                        self.engine.event_hub().server_epoch().to_owned(),
                                    ),
                                    error: None,
                                }),
                            )
                            .await,
                            Ok(Ok(()))
                        ) {
                            return;
                        }
                        self.run_authenticated_session(enc, device, peer).await;
                    }
                    Ok(Ok(Err(err))) => {
                        let _ = tokio::time::timeout(
                            step_timeout,
                            enc.send_json(&WireFrame::PairingDecision {
                                approved: false,
                                device_id: None,
                                auth_version: None,
                                server_epoch: None,
                                error: Some(err),
                            }),
                        )
                        .await;
                    }
                    _ => {
                        self.inner.lock().pending_requests.remove(&req_id);
                        let _ = tokio::time::timeout(
                            step_timeout,
                            enc.send_json(&WireFrame::PairingDecision {
                                approved: false,
                                device_id: None,
                                auth_version: None,
                                server_epoch: None,
                                error: Some(RemoteError {
                                    code: RemoteErrorCode::PairingExpired,
                                    message: "Pairing confirmation timed out".into(),
                                }),
                            }),
                        )
                        .await;
                    }
                }
            }
            HandshakeClientPayload::Connect {
                protocol_version,
                ..
            } => {
                if protocol_version != PROTOCOL_VERSION {
                    let _ = tokio::time::timeout(
                        step_timeout,
                        enc.send_json(&HandshakeServerPayload::Rejected {
                            error: RemoteError {
                                code: RemoteErrorCode::UpgradeRequired,
                                message: format!("protocol v{PROTOCOL_VERSION} required"),
                            },
                        }),
                    )
                    .await;
                    return;
                }
                let store = self.engine.store_arc();
                let device = match store.get_remote_device_by_pubkey(&peer_pubkey_b64) {
                    Ok(Some(dev)) if dev.revoked_at.is_none() => dev,
                    _ => {
                        let _ = tokio::time::timeout(
                            step_timeout,
                            enc.send_json(&HandshakeServerPayload::Rejected {
                                error: RemoteError {
                                    code: RemoteErrorCode::Unauthorized,
                                    message: "Device is not paired or has been revoked".into(),
                                },
                            }),
                        )
                        .await;
                        return;
                    }
                };
                if !matches!(
                    tokio::time::timeout(
                        step_timeout,
                        enc.send_json(&HandshakeServerPayload::Authenticated {
                            protocol_version: PROTOCOL_VERSION,
                            server_epoch: self.engine.event_hub().server_epoch().to_owned(),
                            device_id: device.device_id.clone(),
                            auth_version: device.auth_version,
                            host: self.host_ref(),
                        }),
                    )
                    .await,
                    Ok(Ok(()))
                ) {
                    return;
                }
                self.run_authenticated_session(enc, device, peer).await;
            }
        }
    }

    /// Wait for the first authenticated `WireFrame::Activate` frame before replacing any older
    /// active mapping for `device.device_id`, then serve requests and bounded events.
    async fn run_authenticated_session(
        self: Arc<Self>,
        mut enc: EncryptedWsStream<TcpStream>,
        device: RemoteDeviceRecord,
        peer: SocketAddr,
    ) {
        let first_frame = match tokio::time::timeout(
            std::time::Duration::from_secs(10),
            enc.recv_json::<WireFrame>(),
        )
        .await
        {
            Ok(Ok(f)) => f,
            _ => return,
        };

        let connection_generation = match first_frame {
            WireFrame::Activate {
                protocol_version,
                connection_generation,
            } if protocol_version == PROTOCOL_VERSION => connection_generation,
            _ => return,
        };

        let (outbound_tx, mut outbound_rx) = mpsc::channel::<WireFrame>(OUTBOUND_EVENT_CHANNEL_CAP);
        let (resync_tx, mut resync_rx) = watch::channel(false);
        let (close_tx, mut close_rx) = watch::channel(false);
        let rpc_semaphore = Arc::new(Semaphore::new(MAX_INFLIGHT_RPCS_PER_DEVICE));

        let (conn_id, replaced_old) = {
            let mut inner = self.inner.lock();
            // M16: re-check both `inner.listening` and live non-revoked status in SQLite
            // atomically right before installing into `active_connections`.
            if !inner.listening {
                return;
            }
            let live_device = match self
                .engine
                .store_arc()
                .get_remote_device(&device.device_id)
            {
                Ok(Some(dev)) if dev.revoked_at.is_none() => dev,
                _ => return,
            };
            self.event_cache
                .lock()
                .devices
                .insert(live_device.device_id.clone(), live_device);
            let conn_id = inner.next_conn_id;
            inner.next_conn_id += 1;
            let old = inner.active_connections.insert(
                device.device_id.clone(),
                ActiveDeviceConnection {
                    connection_id: conn_id,
                    peer_addr: peer.to_string(),
                    outbound_tx: outbound_tx.clone(),
                    resync_tx,
                    close_tx,
                },
            );
            (conn_id, old)
        };
        // Update mapping first, then terminate superseded older socket.
        if let Some(old) = replaced_old {
            let _ = old.close_tx.send(true);
        }
        let _ = self
            .engine
            .store_arc()
            .touch_remote_device_seen(&device.device_id);
        // Ensure active mobile streaming isn't throttled to 250ms when Desktop is unfocused.
        self.engine.set_window_focused(true);

        let write_timeout = std::time::Duration::from_secs(WS_WRITE_TIMEOUT_SECS);
        let activated_ok = tokio::time::timeout(
            write_timeout,
            enc.send_json(&WireFrame::Activated {
                server_epoch: self.engine.event_hub().server_epoch().to_owned(),
                cursor: self.engine.event_hub().current_cursor(),
                connection_generation,
            }),
        )
        .await;
        if !matches!(activated_ok, Ok(Ok(()))) {
            self.remove_connection_if_matches(&device.device_id, conn_id);
            return;
        }

        let mut last_inbound_at = Instant::now();
        let mut idle_tick = tokio::time::interval(std::time::Duration::from_secs(SERVER_IDLE_PING_SECS));
        idle_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        idle_tick.tick().await;

        loop {
            tokio::select! {
                res = close_rx.changed() => {
                    if res.is_err() || *close_rx.borrow() {
                        // Deliver any pending `DeviceRevoked` notice with a tight deadline so a
                        // half-open superseded iOS socket never hangs cleanup.
                        let drain_deadline = std::time::Duration::from_millis(500);
                        while let Ok(frame) = outbound_rx.try_recv() {
                            if matches!(
                                frame,
                                WireFrame::Event(ref ev)
                                    if matches!(ev.payload, ControlEventPayload::DeviceRevoked { .. })
                            ) {
                                let _ = tokio::time::timeout(drain_deadline, enc.send_json(&frame)).await;
                                break;
                            }
                        }
                        let _ = tokio::time::timeout(drain_deadline, enc.ws.write_close()).await;
                        break;
                    }
                }
                Ok(()) = resync_rx.changed() => {
                    if *resync_rx.borrow_and_update() {
                        // Graceful lag recovery: drop stale buffered events while preserving any
                        // in-flight RPC responses, then send one `resync_required` event over the
                        // live socket instead of abruptly disconnecting the phone.
                        let mut preserved_responses = Vec::new();
                        while let Ok(frame) = outbound_rx.try_recv() {
                            match frame {
                                WireFrame::Response(_) | WireFrame::Pong { .. } => {
                                    preserved_responses.push(frame);
                                }
                                WireFrame::Event(ref ev)
                                    if matches!(ev.payload, ControlEventPayload::DeviceRevoked { .. }) =>
                                {
                                    preserved_responses.push(frame);
                                }
                                _ => {}
                            }
                        }
                        let mut write_failed = false;
                        for frame in preserved_responses {
                            if !matches!(
                                tokio::time::timeout(write_timeout, enc.send_json(&frame)).await,
                                Ok(Ok(()))
                            ) {
                                write_failed = true;
                                break;
                            }
                        }
                        if write_failed {
                            break;
                        }
                        let auth_version = self
                            .engine
                            .store_arc()
                            .get_remote_device(&device.device_id)
                            .ok()
                            .flatten()
                            .map(|d| d.auth_version)
                            .unwrap_or(device.auth_version);
                        let resync_frame = WireFrame::Event(Box::new(SequencedControlEvent {
                            server_epoch: self.engine.event_hub().server_epoch().to_owned(),
                            cursor: self.engine.event_hub().current_cursor(),
                            auth_version,
                            payload: ControlEventPayload::ScopeChanged {
                                auth_version,
                                resync_required: true,
                            },
                        }));
                        if !matches!(
                            tokio::time::timeout(write_timeout, enc.send_json(&resync_frame)).await,
                            Ok(Ok(()))
                        ) {
                            break;
                        }
                    }
                }
                _ = idle_tick.tick() => {
                    let idle = last_inbound_at.elapsed();
                    if idle >= std::time::Duration::from_secs(SERVER_IDLE_DISCONNECT_SECS) {
                        debug!(device_id = %device.device_id, ?idle, "closing stale silent mobile socket");
                        let _ = tokio::time::timeout(
                            std::time::Duration::from_millis(500),
                            enc.ws.write_close(),
                        )
                        .await;
                        break;
                    }
                    if idle >= std::time::Duration::from_secs(SERVER_IDLE_PING_SECS) {
                        let ts_ms = Utc::now().timestamp_millis();
                        if !matches!(
                            tokio::time::timeout(write_timeout, enc.send_json(&WireFrame::Ping { ts_ms })).await,
                            Ok(Ok(()))
                        ) {
                            break;
                        }
                    }
                }
                outbound = outbound_rx.recv() => {
                    let Some(frame) = outbound else { break };
                    if !matches!(
                        tokio::time::timeout(write_timeout, enc.send_json(&frame)).await,
                        Ok(Ok(()))
                    ) {
                        break;
                    }
                }
                incoming = enc.recv_json::<WireFrame>() => {
                    let frame = match incoming {
                        Ok(f) => f,
                        Err(_) => break,
                    };
                    last_inbound_at = Instant::now();
                    match frame {
                        WireFrame::Ping { ts_ms } => {
                            if !matches!(
                                tokio::time::timeout(write_timeout, enc.send_json(&WireFrame::Pong { ts_ms })).await,
                                Ok(Ok(()))
                            ) {
                                break;
                            }
                        }
                        WireFrame::Pong { .. } => {}
                        WireFrame::Request(req) => {
                            if matches!(req.payload, RemoteRequestPayload::DevicesDisconnectSelf) {
                                let resp = self.dispatch_request(&device.device_id, req).await;
                                let _ = tokio::time::timeout(
                                    std::time::Duration::from_secs(2),
                                    enc.send_json(&WireFrame::Response(resp)),
                                )
                                .await;
                                break;
                            }
                            let Ok(permit) = rpc_semaphore.clone().try_acquire_owned() else {
                                let busy = ControlResponse::err(
                                    req.request_id,
                                    RemoteErrorCode::RateLimited,
                                    "too many concurrent in-flight requests",
                                );
                                let _ = outbound_tx.try_send(WireFrame::Response(busy));
                                continue;
                            };
                            // Run RPCs off the WebSocket I/O loop so slow operations (e.g. `git diff`,
                            // worktree landing, turns page) never head-of-line block streaming `TurnDelta` frames.
                            let svc_req = Arc::clone(&self);
                            let dev_id = device.device_id.clone();
                            let reply_tx = outbound_tx.clone();
                            tokio::spawn(async move {
                                let _permit = permit;
                                let resp = svc_req.dispatch_request(&dev_id, req).await;
                                let _ = reply_tx.send(WireFrame::Response(resp)).await;
                            });
                        }
                        _ => {}
                    }
                }
            }
        }

        // Only remove our own connection_id — never let a late close wipe a newer replacement!
        self.remove_connection_if_matches(&device.device_id, conn_id);
    }

    fn remove_connection_if_matches(&self, device_id: &str, conn_id: u64) {
        let mut inner = self.inner.lock();
        if inner
            .active_connections
            .get(device_id)
            .is_some_and(|c| c.connection_id == conn_id)
        {
            inner.active_connections.remove(device_id);
        }
    }

    fn notify_all_resync(&self) {
        let targets: Vec<watch::Sender<bool>> = {
            let inner = self.inner.lock();
            inner
                .active_connections
                .values()
                .map(|c| c.resync_tx.clone())
                .collect()
        };
        for resync_tx in targets {
            let _ = resync_tx.send(true);
        }
    }

    fn snapshot_broadcast_targets(&self) -> Vec<BroadcastTarget> {
        let inner = self.inner.lock();
        if inner.active_connections.is_empty() {
            return Vec::new();
        }
        inner
            .active_connections
            .iter()
            .map(|(id, c)| BroadcastTarget {
                device_id: id.clone(),
                outbound_tx: c.outbound_tx.clone(),
                resync_tx: c.resync_tx.clone(),
                close_tx: c.close_tx.clone(),
            })
            .collect()
    }

    /// Ensure every `EngineEvent` published up through `target_cursor` has been pushed into
    /// active device outbound channels strictly BEFORE sending an RPC response over the FIFO WS.
    async fn wait_for_broadcast_cursor(&self, target_cursor: u64) {
        let mut rx = self.broadcast_cursor.subscribe();
        let _ = tokio::time::timeout(
            std::time::Duration::from_millis(100),
            rx.wait_for(|&c| c >= target_cursor),
        )
        .await;
    }

    fn cached_or_load_device(&self, device_id: &str) -> Option<RemoteDeviceRecord> {
        if let Some(dev) = self.event_cache.lock().devices.get(device_id).cloned() {
            return Some(dev);
        }
        let dev = self
            .engine
            .store_arc()
            .get_remote_device(device_id)
            .ok()
            .flatten()?;
        self.event_cache
            .lock()
            .devices
            .insert(device_id.to_owned(), dev.clone());
        Some(dev)
    }

    fn cached_or_load_thread_project_id(&self, thread_id: &str) -> Option<Option<String>> {
        if let Some(pid) = self
            .event_cache
            .lock()
            .thread_projects
            .get(thread_id)
            .cloned()
        {
            return Some(pid);
        }
        let thread = self.engine.store_arc().get_thread(thread_id).ok()?;
        self.event_cache
            .lock()
            .insert_thread_project(thread_id.to_owned(), thread.project_id.clone());
        Some(thread.project_id)
    }

    fn cached_or_load_project(&self, project_id: &str) -> Option<ProjectRecord> {
        if let Some(proj) = self.event_cache.lock().projects.get(project_id).cloned() {
            return Some(proj);
        }
        let proj = self.engine.store_arc().get_project(project_id).ok()?;
        self.event_cache
            .lock()
            .projects
            .insert(project_id.to_owned(), proj.clone());
        Some(proj)
    }

    fn cached_all_projects(&self) -> Vec<ProjectRecord> {
        let seeded = self.event_cache.lock().projects_seeded;
        if !seeded {
            let all = self.engine.store_arc().list_projects().unwrap_or_default();
            let mut cache = self.event_cache.lock();
            for p in &all {
                cache.projects.insert(p.project_id.clone(), p.clone());
            }
            cache.projects_seeded = true;
            return all;
        }
        self.event_cache.lock().projects.values().cloned().collect()
    }

    fn authorized_ssh_identities(
        &self,
        authorized_projects: &[ProjectRecord],
    ) -> Vec<String> {
        let allowed_ids: HashSet<&str> = authorized_projects
            .iter()
            .filter_map(|p| p.ssh.as_ref().map(|s| s.identity.as_str()))
            .collect();
        if allowed_ids.is_empty() {
            return Vec::new();
        }
        self.engine
            .connected_ssh_identities()
            .into_iter()
            .filter(|id| allowed_ids.contains(id.as_str()))
            .collect()
    }

    fn broadcast_engine_event(&self, cursor: u64, event: EngineEvent) {
        // Keep the routing cache synchronized on lifecycle events even when no mobile device is
        // currently connected, and capture prior mappings BEFORE invalidation for M18 filtering.
        let (deleted_project_record, deleted_thread_project_id) = match &event {
            EngineEvent::ProjectUpdated { project } => {
                self.event_cache
                    .lock()
                    .projects
                    .insert(project.project_id.clone(), project.clone());
                (None, None)
            }
            EngineEvent::ThreadUpdated { thread } => {
                self.event_cache
                    .lock()
                    .insert_thread_project(thread.thread_id.clone(), thread.project_id.clone());
                (None, None)
            }
            EngineEvent::ProjectDeleted { project_id } => {
                let mut cache = self.event_cache.lock();
                let removed = cache.projects.remove(project_id);
                cache
                    .thread_projects
                    .retain(|_, pid| pid.as_deref() != Some(project_id.as_str()));
                (removed, None)
            }
            EngineEvent::ThreadDeleted { thread_id } => {
                let removed_pid = self.event_cache.lock().thread_projects.remove(thread_id);
                (None, removed_pid)
            }
            _ => (None, None),
        };

        let targets = self.snapshot_broadcast_targets();
        if targets.is_empty() {
            return;
        }

        let server_epoch = self.engine.event_hub().server_epoch().to_owned();

        // Pre-resolve the event's thread->project and ProjectRecord ONCE using the in-memory
        // cache so high-frequency `TurnDelta` broadcasts avoid hitting SQLite per token.
        let resolved_thread_project_id: Option<Option<String>> = match &event {
            EngineEvent::ThreadUpdated { thread } => Some(thread.project_id.clone()),
            EngineEvent::ThreadDeleted { .. } => deleted_thread_project_id,
            _ => Self::event_thread_id(&event)
                .and_then(|tid| self.cached_or_load_thread_project_id(tid)),
        };
        let resolved_project: Option<ProjectRecord> = match &event {
            EngineEvent::ProjectDeleted { .. } => deleted_project_record,
            _ => resolved_thread_project_id
                .as_ref()
                .and_then(|pid| pid.as_deref())
                .and_then(|pid| self.cached_or_load_project(pid)),
        };
        let pre_serialized_engine_event = if Self::is_passthrough_engine_event(&event) {
            serde_json::to_value(&event).ok()
        } else {
            None
        };
        let ssh_projects_snapshot = if matches!(event, EngineEvent::SshStatusChanged { .. }) {
            Some(self.cached_all_projects())
        } else {
            None
        };

        for target in targets {
            let BroadcastTarget {
                device_id,
                outbound_tx: tx,
                resync_tx,
                close_tx,
            } = target;
            let Some(dev) = self.cached_or_load_device(&device_id) else {
                continue;
            };
            if dev.revoked_at.is_some() {
                let _ = close_tx.send(true);
                continue;
            }
            if let Some(payload) = Self::project_event_with_context(
                &dev,
                &event,
                resolved_thread_project_id.as_ref(),
                resolved_project.as_ref(),
                ssh_projects_snapshot.as_deref(),
                pre_serialized_engine_event.as_ref(),
                self.engine.keep_awake_active(),
            ) {
                let frame = WireFrame::Event(Box::new(SequencedControlEvent {
                    server_epoch: server_epoch.clone(),
                    cursor,
                    auth_version: dev.auth_version,
                    payload,
                }));
                if let Err(mpsc::error::TrySendError::Full(_)) = tx.try_send(frame) {
                    warn!(%device_id, cursor, "mobile outbound event buffer full; signaling in-band resync");
                    let _ = resync_tx.send(true);
                }
            }
        }
    }

    fn event_thread_id(event: &EngineEvent) -> Option<&str> {
        match event {
            EngineEvent::TurnStarted { turn } | EngineEvent::TurnFinished { turn } => {
                Some(turn.thread_id.as_str())
            }
            EngineEvent::TurnDelta { thread_id, .. }
            | EngineEvent::TurnMetadataUpdated { thread_id, .. }
            | EngineEvent::ToolCallUpdated { thread_id, .. }
            | EngineEvent::PlanUpdated { thread_id, .. }
            | EngineEvent::TrajectoryStepAdded { thread_id, .. }
            | EngineEvent::OlliePauseChanged { thread_id, .. }
            | EngineEvent::TurnSteered { thread_id, .. }
            | EngineEvent::QueueUpdated { thread_id, .. }
            | EngineEvent::ReviewQueued { thread_id, .. }
            | EngineEvent::ReviewSkipped { thread_id, .. }
            | EngineEvent::PrototypeChanged { thread_id, .. } => Some(thread_id.as_str()),
            EngineEvent::ApprovalRequested { approval }
            | EngineEvent::ApprovalResolved { approval } => Some(approval.thread_id.as_str()),
            EngineEvent::QuestionRequested { question }
            | EngineEvent::QuestionResolved { question } => Some(question.thread_id.as_str()),
            EngineEvent::TurnSaveFailed { failure } => Some(failure.turn.thread_id.as_str()),
            _ => None,
        }
    }

    fn is_passthrough_engine_event(event: &EngineEvent) -> bool {
        matches!(
            event,
            EngineEvent::ToolCallUpdated { .. }
                | EngineEvent::PlanUpdated { .. }
                | EngineEvent::TrajectoryStepAdded { .. }
                | EngineEvent::TurnMetadataUpdated { .. }
                | EngineEvent::OlliePauseChanged { .. }
                | EngineEvent::TurnSteered { .. }
                | EngineEvent::TurnSaveFailed { .. }
                | EngineEvent::ReviewQueued { .. }
                | EngineEvent::ReviewSkipped { .. }
        )
    }

    fn device_allows_thread_project(
        dev: &RemoteDeviceRecord,
        thread_project_id: Option<&str>,
        project: Option<&ProjectRecord>,
    ) -> bool {
        match thread_project_id {
            None => dev.scope.allows_direct_chat(),
            Some(_) => project.is_some_and(|p| dev.scope.allows_project(p)),
        }
    }

    fn device_allows_deleted_project(
        dev: &RemoteDeviceRecord,
        project_id: &str,
        cached_project: Option<&ProjectRecord>,
    ) -> bool {
        if let Some(p) = cached_project {
            return dev.scope.allows_project(p);
        }
        if dev
            .scope
            .excluded_project_ids
            .iter()
            .any(|id| id == project_id)
        {
            return false;
        }
        if dev.scope.project_ids.iter().any(|id| id == project_id) {
            return true;
        }
        dev.scope.all_local_projects || dev.scope.all_online_ssh_projects
    }

    fn project_event_for_device(
        &self,
        dev: &RemoteDeviceRecord,
        event: &EngineEvent,
    ) -> Option<ControlEventPayload> {
        let resolved_thread_project_id = match event {
            EngineEvent::ThreadUpdated { thread } => Some(thread.project_id.clone()),
            EngineEvent::ThreadDeleted { thread_id } => {
                self.cached_or_load_thread_project_id(thread_id)
            }
            _ => Self::event_thread_id(event)
                .and_then(|tid| self.cached_or_load_thread_project_id(tid)),
        };
        let resolved_project = match event {
            EngineEvent::ProjectDeleted { project_id } => self.cached_or_load_project(project_id),
            _ => resolved_thread_project_id
                .as_ref()
                .and_then(|pid| pid.as_deref())
                .and_then(|pid| self.cached_or_load_project(pid)),
        };
        let pre_serialized = if Self::is_passthrough_engine_event(event) {
            serde_json::to_value(event).ok()
        } else {
            None
        };
        let ssh_projects = if matches!(event, EngineEvent::SshStatusChanged { .. }) {
            Some(self.cached_all_projects())
        } else {
            None
        };
        Self::project_event_with_context(
            dev,
            event,
            resolved_thread_project_id.as_ref(),
            resolved_project.as_ref(),
            ssh_projects.as_deref(),
            pre_serialized.as_ref(),
            self.engine.keep_awake_active(),
        )
    }

    fn project_event_with_context(
        dev: &RemoteDeviceRecord,
        event: &EngineEvent,
        resolved_thread_project_id: Option<&Option<String>>,
        resolved_project: Option<&ProjectRecord>,
        ssh_projects: Option<&[ProjectRecord]>,
        pre_serialized_engine_event: Option<&serde_json::Value>,
        keep_awake_active: bool,
    ) -> Option<ControlEventPayload> {
        let can_read = dev.capabilities.read;
        let thread_allowed = || {
            resolved_thread_project_id.is_some_and(|pid| {
                Self::device_allows_thread_project(dev, pid.as_deref(), resolved_project)
            })
        };
        match event {
            EngineEvent::ProjectUpdated { project } => (can_read && dev.scope.allows_project(project))
                .then(|| ControlEventPayload::ProjectUpdated {
                    project: project.clone(),
                }),
            EngineEvent::ProjectDeleted { project_id } => (can_read
                && Self::device_allows_deleted_project(dev, project_id, resolved_project))
            .then(|| ControlEventPayload::ProjectDeleted {
                project_id: project_id.clone(),
            }),
            EngineEvent::ThreadUpdated { thread } => (can_read
                && Self::device_allows_thread_project(
                    dev,
                    thread.project_id.as_deref(),
                    resolved_project,
                ))
            .then(|| ControlEventPayload::ThreadUpdated {
                thread: thread.clone(),
            }),
            EngineEvent::ThreadDeleted { thread_id } => {
                if !can_read {
                    return None;
                }
                let allowed = match resolved_thread_project_id {
                    Some(None) => dev.scope.allows_direct_chat(),
                    Some(Some(pid)) => {
                        Self::device_allows_deleted_project(dev, pid, resolved_project)
                    }
                    // When thread metadata was never cached and row is already gone, fall back
                    // conservatively: allow only if the device has wildcard project or direct scope.
                    None => {
                        dev.scope.allows_direct_chat()
                            || dev.scope.all_local_projects
                            || dev.scope.all_online_ssh_projects
                    }
                };
                allowed.then(|| ControlEventPayload::ThreadDeleted {
                    thread_id: thread_id.clone(),
                })
            }
            EngineEvent::TurnStarted { turn } => (can_read && thread_allowed())
                .then(|| ControlEventPayload::TurnStarted { turn: turn.clone() }),
            EngineEvent::TurnDelta {
                thread_id,
                turn_id,
                text_delta,
                reasoning_delta,
            } => (can_read && thread_allowed()).then(|| ControlEventPayload::TurnDelta {
                thread_id: thread_id.clone(),
                turn_id: turn_id.clone(),
                text_delta: text_delta.clone(),
                reasoning_delta: reasoning_delta.clone(),
            }),
            EngineEvent::TurnFinished { turn } => (can_read && thread_allowed())
                .then(|| ControlEventPayload::TurnFinished { turn: turn.clone() }),
            EngineEvent::QueueUpdated {
                thread_id,
                paused,
                editing_by,
                revision,
                entries,
            } => (can_read && thread_allowed()).then(|| ControlEventPayload::QueueUpdated {
                queue: ollie_control_protocol::ThreadQueueState {
                    thread_id: thread_id.clone(),
                    paused: *paused,
                    editing_by: editing_by.clone(),
                    revision: *revision,
                    entries: entries.clone(),
                },
            }),
            EngineEvent::ApprovalRequested { approval } => {
                ((can_read || dev.capabilities.approve_once) && thread_allowed()).then(|| {
                    ControlEventPayload::ApprovalRequested {
                        approval: approval.clone(),
                    }
                })
            }
            EngineEvent::ApprovalResolved { approval } => {
                ((can_read || dev.capabilities.approve_once) && thread_allowed()).then(|| {
                    ControlEventPayload::ApprovalResolved {
                        approval: approval.clone(),
                    }
                })
            }
            EngineEvent::QuestionRequested { question } => {
                ((can_read || dev.capabilities.answer) && thread_allowed()).then(|| {
                    ControlEventPayload::QuestionRequested {
                        question: question.clone(),
                    }
                })
            }
            EngineEvent::QuestionResolved { question } => {
                ((can_read || dev.capabilities.answer) && thread_allowed()).then(|| {
                    ControlEventPayload::QuestionResolved {
                        question: question.clone(),
                    }
                })
            }
            EngineEvent::PrototypeChanged {
                thread_id,
                prototype,
            } => (can_read && thread_allowed()).then(|| ControlEventPayload::PrototypeChanged {
                thread_id: thread_id.clone(),
                prototype: prototype.clone(),
            }),
            EngineEvent::SshStatusChanged {
                identity,
                connected,
                agents,
            } => {
                if !can_read {
                    return None;
                }
                let allowed = ssh_projects.is_some_and(|projects| {
                    projects.iter().any(|p| {
                        p.ssh
                            .as_ref()
                            .is_some_and(|s| s.identity == *identity && dev.scope.allows_project(p))
                    })
                });
                allowed.then(|| ControlEventPayload::SshStatusChanged {
                    identity: identity.clone(),
                    connected: *connected,
                    agents: agents.clone(),
                })
            }
            EngineEvent::KeepAwakeChanged { active, .. } => {
                Some(ControlEventPayload::PowerStatusChanged {
                    on_battery: ollie_engine::platform::power::on_battery(),
                    keep_awake_active: *active,
                })
            }
            EngineEvent::PowerChanged { on_battery } => {
                Some(ControlEventPayload::PowerStatusChanged {
                    on_battery: *on_battery,
                    keep_awake_active,
                })
            }
            EngineEvent::ToolCallUpdated { thread_id, .. }
            | EngineEvent::PlanUpdated { thread_id, .. }
            | EngineEvent::TrajectoryStepAdded { thread_id, .. }
            | EngineEvent::TurnMetadataUpdated { thread_id, .. }
            | EngineEvent::OlliePauseChanged { thread_id, .. }
            | EngineEvent::TurnSteered { thread_id, .. }
            | EngineEvent::ReviewQueued { thread_id, .. }
            | EngineEvent::ReviewSkipped { thread_id, .. } => {
                if !can_read || !thread_allowed() {
                    return None;
                }
                let val = pre_serialized_engine_event
                    .cloned()
                    .or_else(|| serde_json::to_value(event).ok())?;
                Some(ControlEventPayload::EngineEvent {
                    thread_id: Some(thread_id.clone()),
                    event: val,
                })
            }
            EngineEvent::TurnSaveFailed { failure } => {
                if !can_read || !thread_allowed() {
                    return None;
                }
                let val = pre_serialized_engine_event
                    .cloned()
                    .or_else(|| serde_json::to_value(event).ok())?;
                Some(ControlEventPayload::EngineEvent {
                    thread_id: Some(failure.turn.thread_id.clone()),
                    event: val,
                })
            }
            _ => None,
        }
    }

    fn device_allows_thread(&self, dev: &RemoteDeviceRecord, thread: &ThreadRecord) -> bool {
        match thread.project_id.as_deref() {
            None => dev.scope.allows_direct_chat(),
            Some(pid) => self
                .engine
                .store_arc()
                .get_project(pid)
                .ok()
                .is_some_and(|p| dev.scope.allows_project(&p)),
        }
    }

    fn authorize_thread(
        &self,
        dev: &RemoteDeviceRecord,
        thread_id: &str,
    ) -> Result<(ThreadRecord, Option<ProjectRecord>), RemoteError> {
        let store = self.engine.store_arc();
        let thread = store.get_thread(thread_id).map_err(|_| RemoteError {
            code: RemoteErrorCode::NotFound,
            message: "thread not found".into(),
        })?;
        let project = match thread.project_id.as_deref() {
            Some(pid) => {
                let p = store.get_project(pid).map_err(|_| RemoteError {
                    code: RemoteErrorCode::NotFound,
                    message: "project not found".into(),
                })?;
                if !dev.scope.allows_project(&p) {
                    return Err(RemoteError {
                        code: RemoteErrorCode::Forbidden,
                        message: "project is outside this device's authorized scope".into(),
                    });
                }
                Some(p)
            }
            None => {
                if !dev.scope.allows_direct_chat() {
                    return Err(RemoteError {
                        code: RemoteErrorCode::Forbidden,
                        message: "direct chats are not authorized for this device".into(),
                    });
                }
                None
            }
        };
        Ok((thread, project))
    }

    fn map_engine_err(err: OllieError) -> (RemoteErrorCode, String) {
        let msg = err.to_string();
        let code = match err {
            OllieError::PermissionDenied(_) => {
                if msg.contains("elevate execution mode") {
                    RemoteErrorCode::ModeElevationDenied
                } else if msg.contains("ollie_computer") {
                    RemoteErrorCode::ComputerUseDisabled
                } else if msg.contains("SSH") {
                    RemoteErrorCode::SshDisconnected
                } else {
                    RemoteErrorCode::Forbidden
                }
            }
            OllieError::NotFound(_) => RemoteErrorCode::NotFound,
            OllieError::InvalidInput(_) => {
                if msg.contains("revision") || msg.contains("stale") || msg.contains("epoch") {
                    RemoteErrorCode::StaleState
                } else if msg.contains("already resolved") || msg.contains("no longer active") {
                    RemoteErrorCode::AlreadyResolved
                } else {
                    RemoteErrorCode::InvalidInput
                }
            }
            _ => RemoteErrorCode::Internal,
        };
        (code, msg)
    }

    async fn dispatch_request(&self, device_id: &str, req: ControlRequest) -> ControlResponse {
        if req.protocol_version != PROTOCOL_VERSION {
            return ControlResponse::err(
                req.request_id,
                RemoteErrorCode::UpgradeRequired,
                format!("protocol v{PROTOCOL_VERSION} required"),
            );
        }
        let store = self.engine.store_arc();
        let device = match store.get_remote_device(device_id) {
            Ok(Some(dev)) if dev.revoked_at.is_none() => {
                self.event_cache
                    .lock()
                    .devices
                    .insert(dev.device_id.clone(), dev.clone());
                dev
            }
            _ => {
                self.event_cache.lock().devices.remove(device_id);
                return ControlResponse::err(
                    req.request_id,
                    RemoteErrorCode::Unauthorized,
                    "device authorization revoked",
                );
            }
        };

        let method = req.payload.method_name();
        let input_hash = hex::encode(Sha256::digest(
            serde_json::to_vec(&req.payload).unwrap_or_default(),
        ));

        // Idempotent receipt guard for mutating RPCs.
        let is_idempotent_write = matches!(
            req.payload,
            RemoteRequestPayload::ThreadsCreate { .. }
                | RemoteRequestPayload::ThreadsDelete { .. }
                | RemoteRequestPayload::MessagesSend { .. }
                | RemoteRequestPayload::ApprovalsResolve { .. }
                | RemoteRequestPayload::QuestionsAnswer { .. }
                | RemoteRequestPayload::WorkspaceLandWorktree { .. }
                | RemoteRequestPayload::WorkspaceApplyRecovery { .. }
        );
        if is_idempotent_write {
            match store.register_remote_request(&req.request_id, device_id, method, None, &input_hash)
            {
                Ok(RemoteRequestRegistration::New) => {}
                Ok(RemoteRequestRegistration::Duplicate(receipt)) => {
                    if receipt.status == "completed" {
                        if let Some(raw) = receipt.result_json {
                            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                                return ControlResponse::ok(req.request_id, val);
                            }
                        }
                    } else if receipt.status == "failed" {
                        if let Some(raw) = receipt.result_json {
                            if let Ok(err) = serde_json::from_str::<RemoteError>(&raw) {
                                return ControlResponse::err(req.request_id, err.code, err.message);
                            }
                        }
                        let code = parse_recorded_error_code(receipt.error_code.as_deref());
                        return ControlResponse::err(
                            req.request_id,
                            code,
                            "request previously failed",
                        );
                    }
                    return ControlResponse::err(
                        req.request_id,
                        RemoteErrorCode::DeliveryUnknown,
                        "request already accepted; check latest thread state",
                    );
                }
                Ok(RemoteRequestRegistration::Conflict { existing_method }) => {
                    return ControlResponse::err(
                        req.request_id,
                        RemoteErrorCode::Conflict,
                        format!(
                            "requestId reused with different payload (existing method: {existing_method})"
                        ),
                    );
                }
                Err(err) => {
                    return ControlResponse::err(
                        req.request_id,
                        RemoteErrorCode::Internal,
                        err.to_string(),
                    );
                }
            }
        }

        let resp = self
            .execute_authorized(&device, &req.request_id, req.payload)
            .await;

        if is_idempotent_write {
            if resp.ok {
                let json = resp
                    .result
                    .as_ref()
                    .and_then(|v| serde_json::to_string(v).ok());
                let _ = store.complete_remote_request(
                    &req.request_id,
                    "completed",
                    json.as_deref(),
                    None,
                );
            } else {
                let err_code = resp.error.as_ref().map(|e| format!("{:?}", e.code));
                let err_json = resp
                    .error
                    .as_ref()
                    .and_then(|e| serde_json::to_string(e).ok());
                let _ = store.complete_remote_request(
                    &req.request_id,
                    "failed",
                    err_json.as_deref(),
                    err_code.as_deref(),
                );
            }
        }

        resp
    }

    async fn execute_authorized(
        &self,
        dev: &RemoteDeviceRecord,
        request_id: &str,
        payload: RemoteRequestPayload,
    ) -> ControlResponse {
        let store = self.engine.store_arc();
        let req_id = request_id.to_owned();

        match payload {
            RemoteRequestPayload::SessionBootstrap => {
                if !dev.capabilities.read {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "read denied");
                }
                // Capture cursor BEFORE reading DB so any concurrent mutation lands strictly > cursor.
                let cursor = self.engine.event_hub().current_cursor();
                let all_projects = store.list_projects().unwrap_or_default();
                let projects: Vec<ProjectRecord> = all_projects
                    .into_iter()
                    .filter(|p| dev.scope.allows_project(p))
                    .collect();
                let all_threads = store.list_threads(None, false).unwrap_or_default();
                let threads: Vec<ThreadRecord> = all_threads
                    .into_iter()
                    .filter(|th| self.device_allows_thread(dev, th))
                    .collect();
                let thread_ids: Vec<String> =
                    threads.iter().map(|t| t.thread_id.clone()).collect();
                let pending_approvals = self
                    .engine
                    .list_pending_approvals_with_previews()
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|a| thread_ids.contains(&a.thread_id))
                    .collect();
                let pending_questions = store
                    .list_pending_questions(None)
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|q| thread_ids.contains(&q.thread_id))
                    .collect();
                let queues = store
                    .list_thread_queue_states(&thread_ids)
                    .unwrap_or_default();
                let running_turns = self
                    .engine
                    .running_turn_summaries()
                    .into_iter()
                    .filter(|rt| thread_ids.contains(&rt.thread_id))
                    .collect();
                let custom_agents = store.list_custom_agents().unwrap_or_default();
                let agent_overrides: BTreeMap<_, _> = store
                    .get_settings()
                    .ok()
                    .map(|s| s.agent_overrides.into_iter().collect())
                    .unwrap_or_default();
                let llm_config = self.engine.get_llm_config().unwrap_or_default();
                let mut ssh_agents = BTreeMap::new();
                for project in &projects {
                    if let Some(ref ssh) = project.ssh {
                        if self.engine.ssh_status(ssh)
                            && !ssh_agents.contains_key(&ssh.identity)
                        {
                            ssh_agents
                                .insert(ssh.identity.clone(), self.engine.ssh_agents(ssh));
                        }
                    }
                }

                let connected_ssh_identities = self.authorized_ssh_identities(&projects);

                let snap = RemoteBootstrapSnapshot {
                    server_epoch: self.engine.event_hub().server_epoch().to_owned(),
                    cursor,
                    auth_version: dev.auth_version,
                    host: self.host_ref(),
                    device: dev.clone(),
                    projects,
                    connected_ssh_identities,
                    threads,
                    pending_approvals,
                    pending_questions,
                    queues,
                    running_turns,
                    desktop_on_battery: ollie_engine::platform::power::on_battery(),
                    desktop_keep_awake_active: self.engine.keep_awake_active(),
                    custom_agents,
                    agent_overrides,
                    llm_config,
                    ssh_agents,
                };
                ControlResponse::ok(req_id, snap)
            }

            RemoteRequestPayload::SessionResume {
                server_epoch,
                last_cursor,
                auth_version,
            } => {
                if !dev.capabilities.read {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "read denied");
                }
                if server_epoch != self.engine.event_hub().server_epoch()
                    || auth_version != dev.auth_version
                {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::ResyncRequired,
                        "server epoch or device authorization changed; perform session.bootstrap",
                    );
                }
                let Some(raw_events) = self.engine.event_hub().replay_since(last_cursor) else {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::ResyncRequired,
                        "event cursor expired from ring buffer; perform session.bootstrap",
                    );
                };
                let events: Vec<SequencedControlEvent> = raw_events
                    .into_iter()
                    .filter_map(|(seq, ev)| {
                        self.project_event_for_device(dev, &ev).map(|payload| {
                            SequencedControlEvent {
                                server_epoch: server_epoch.clone(),
                                cursor: seq,
                                auth_version: dev.auth_version,
                                payload,
                            }
                        })
                    })
                    .collect();
                ControlResponse::ok(
                    req_id,
                    serde_json::json!({
                        "serverEpoch": server_epoch,
                        "cursor": self.engine.event_hub().current_cursor(),
                        "events": events,
                    }),
                )
            }

            RemoteRequestPayload::ProjectsList => {
                if !dev.capabilities.read {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "read denied");
                }
                let projects: Vec<ProjectRecord> = store
                    .list_projects()
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|p| dev.scope.allows_project(p))
                    .collect();
                ControlResponse::ok(req_id, projects)
            }

            RemoteRequestPayload::ThreadsList {
                project_id,
                include_archived,
            } => {
                if !dev.capabilities.read {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "read denied");
                }
                let threads: Vec<ThreadRecord> = store
                    .list_threads(project_id.as_deref(), include_archived)
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|th| self.device_allows_thread(dev, th))
                    .collect();
                ControlResponse::ok(req_id, threads)
            }

            RemoteRequestPayload::TurnsPage {
                thread_id,
                before_seq,
                limit,
            } => {
                if !dev.capabilities.read {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "read denied");
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self
                    .engine
                    .list_turns_page(&thread_id, before_seq, limit.unwrap_or(30).min(100))
                {
                    Ok(turns) => {
                        let (turns, overlaid_cursor) = self
                            .engine
                            .event_hub()
                            .overlay_live_turns_with_cursor(turns);
                        if let Some(target_cursor) = overlaid_cursor {
                            // Ensure every `TurnDelta`/`ToolCallUpdated` already folded into the
                            // overlaid live turn is enqueued on the FIFO WebSocket strictly BEFORE
                            // this `TurnsPage` response, preventing duplicate deltas on mid-turn join.
                            let mut rx = self.broadcast_cursor.subscribe();
                            let _ = tokio::time::timeout(
                                std::time::Duration::from_millis(100),
                                rx.wait_for(|&c| c >= target_cursor),
                            )
                            .await;
                        }
                        ControlResponse::ok(req_id, turns)
                    }
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::ThreadsCreate {
                project_id,
                title,
                agent_id,
                model_id,
            } => {
                if !dev.capabilities.manage_threads {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Forbidden,
                        "device is not permitted to create threads",
                    );
                }
                let inherited_mode = match project_id.as_deref() {
                    Some(pid) => match store.get_project(pid) {
                        Ok(p) => {
                            if !dev.scope.allows_project(&p) {
                                return ControlResponse::err(
                                    req_id,
                                    RemoteErrorCode::Forbidden,
                                    "project outside device scope",
                                );
                            }
                            if let Some(ref ssh) = p.ssh {
                                if !self.engine.ssh_status(ssh) {
                                    return ControlResponse::err(
                                        req_id,
                                        RemoteErrorCode::SshDisconnected,
                                        "SSH project is disconnected on Desktop",
                                    );
                                }
                            }
                            Some(p.default_execution_mode)
                        }
                        Err(_) => {
                            return ControlResponse::err(
                                req_id,
                                RemoteErrorCode::NotFound,
                                "project not found",
                            );
                        }
                    },
                    None => {
                        if !dev.scope.allows_direct_chat() {
                            return ControlResponse::err(
                                req_id,
                                RemoteErrorCode::Forbidden,
                                "direct chats not authorized",
                            );
                        }
                        None
                    }
                };
                match self.engine.create_thread(CreateThreadInput {
                    project_id,
                    title,
                    agent_id,
                    model_id,
                    reasoning_effort: None,
                    inference_speed: None,
                    execution_mode: inherited_mode,
                }) {
                    Ok(th) => {
                        let target_cursor = self.engine.event_hub().current_cursor();
                        self.wait_for_broadcast_cursor(target_cursor).await;
                        ControlResponse::ok(req_id, th)
                    }
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::ThreadsUpdateMeta {
                thread_id,
                title,
                pinned,
                archived,
            } => {
                if !dev.capabilities.manage_threads {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Forbidden,
                        "thread management disabled",
                    );
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                if archived == Some(true)
                    && self
                        .engine
                        .running_turn_summaries()
                        .iter()
                        .any(|r| r.thread_id == thread_id)
                {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Conflict,
                        "cannot archive a running thread",
                    );
                }
                match self.engine.update_thread(UpdateThreadInput {
                    thread_id,
                    title,
                    pinned,
                    archived,
                    active_agent_id: None,
                    active_model_id: None,
                    reasoning_effort: None,
                    inference_speed: None,
                    execution_mode: None,
                }) {
                    Ok(th) => ControlResponse::ok(req_id, th),
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::ThreadsPreviewDelete { thread_id } => {
                if !dev.capabilities.manage_threads {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Forbidden,
                        "thread management disabled",
                    );
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self.engine.preview_deletion(None, Some(&thread_id)).await {
                    Ok(entries) => ControlResponse::ok(req_id, entries),
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::ThreadsDelete {
                thread_id,
                keep_workspaces,
            } => {
                if !dev.capabilities.manage_threads {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Forbidden,
                        "thread management disabled",
                    );
                }
                if !keep_workspaces && !dev.capabilities.workspace_actions {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Forbidden,
                        "workspace actions disabled; keep workspaces to delete history only",
                    );
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                if self
                    .engine
                    .running_turn_summaries()
                    .iter()
                    .any(|r| r.thread_id == thread_id)
                {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Conflict,
                        "cannot delete a running thread",
                    );
                }
                let delete_res = {
                    let guard = self.thread_delete_guard.lock().clone();
                    match guard {
                        Some(run_guarded) => (run_guarded)(thread_id.clone(), keep_workspaces).await,
                        None => {
                            self.engine
                                .delete_thread_checked(&thread_id, keep_workspaces)
                                .await
                        }
                    }
                };
                match delete_res {
                    Ok(()) => ControlResponse::ok(
                        req_id,
                        serde_json::json!({ "threadId": thread_id, "deleted": true }),
                    ),
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::ThreadsUpdateConfig {
                thread_id,
                agent_id,
                model_id,
                reasoning_effort,
                inference_speed,
                execution_mode,
            } => {
                if !dev.capabilities.manage_threads {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Forbidden,
                        "config changes disabled",
                    );
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self.engine.update_thread_config_from_remote(
                    &thread_id,
                    agent_id,
                    model_id,
                    reasoning_effort,
                    inference_speed,
                    execution_mode,
                    dev.capabilities.elevate_permissions,
                ) {
                    Ok(th) => {
                        let target_cursor = self.engine.event_hub().current_cursor();
                        self.wait_for_broadcast_cursor(target_cursor).await;
                        ControlResponse::ok(req_id, th)
                    }
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::AgentsCatalog => {
                if !dev.capabilities.read {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "read denied");
                }
                let doctor_items = self.engine.run_agent_doctor().await;
                let projects: Vec<ProjectRecord> = store
                    .list_projects()
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|p| dev.scope.allows_project(p))
                    .collect();
                let mut ssh_agents = BTreeMap::new();
                for project in &projects {
                    if let Some(ref ssh) = project.ssh {
                        if self.engine.ssh_status(ssh)
                            && !ssh_agents.contains_key(&ssh.identity)
                        {
                            ssh_agents
                                .insert(ssh.identity.clone(), self.engine.ssh_agents(ssh));
                        }
                    }
                }
                let custom_agents = store.list_custom_agents().unwrap_or_default();
                let agent_overrides: BTreeMap<_, _> = store
                    .get_settings()
                    .ok()
                    .map(|s| s.agent_overrides.into_iter().collect())
                    .unwrap_or_default();
                let llm_config = self.engine.get_llm_config().unwrap_or_default();
                ControlResponse::ok(
                    req_id,
                    RemoteAgentsCatalog {
                        doctor_items,
                        ssh_agents,
                        custom_agents,
                        agent_overrides,
                        llm_config,
                    },
                )
            }

            RemoteRequestPayload::AgentsRefreshModels { agent_id, force } => {
                if !dev.capabilities.read {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "read denied");
                }
                match self.engine.refresh_agent_models(&agent_id, force).await {
                    Ok(res) => ControlResponse::ok(
                        req_id,
                        RemoteAgentModelsResult {
                            agent_id,
                            models: res.models,
                            supported_efforts: res.supported_efforts,
                            supported_speeds: res.supported_speeds,
                            live: res.live,
                        },
                    ),
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::AttachmentsUploadImage { filename, data_b64 } => {
                if !dev.capabilities.upload_attachments {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Forbidden,
                        "image upload disabled for this device",
                    );
                }
                let engine = Arc::clone(&self.engine);
                match tokio::task::spawn_blocking(move || {
                    let bytes = STANDARD.decode(data_b64.trim()).map_err(|_| {
                        (
                            RemoteErrorCode::InvalidInput,
                            "invalid base64 image payload".to_owned(),
                        )
                    })?;
                    engine
                        .stage_remote_image(&filename, &bytes)
                        .map_err(Self::map_engine_err)
                })
                .await
                {
                    Ok(Ok(att)) => ControlResponse::ok(req_id, att),
                    Ok(Err((c, m))) => ControlResponse::err(req_id, c, m),
                    Err(e) => {
                        ControlResponse::err(req_id, RemoteErrorCode::Internal, e.to_string())
                    }
                }
            }

            RemoteRequestPayload::MessagesSend {
                thread_id,
                prompt,
                attachments,
                expected_history_epoch,
                expected_queue_revision,
                execution_mode,
            } => {
                if !dev.capabilities.send {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Forbidden,
                        "sending messages disabled for this device",
                    );
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self.engine.enqueue_remote_message(
                    &dev.device_id,
                    req_id.clone(),
                    thread_id.clone(),
                    prompt,
                    attachments,
                    expected_history_epoch,
                    expected_queue_revision,
                    execution_mode,
                    dev.capabilities.elevate_permissions,
                ) {
                    Ok(receipt) => {
                        let target_cursor = self.engine.event_hub().current_cursor();
                        self.wait_for_broadcast_cursor(target_cursor).await;
                        ControlResponse::ok(req_id, receipt)
                    }
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::QueueList { thread_id } => {
                if !dev.capabilities.read {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "read denied");
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self.engine.thread_queue_state(&thread_id) {
                    Ok(q) => ControlResponse::ok(req_id, q),
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::QueuePause {
                thread_id,
                expected_revision,
            } => {
                if !dev.capabilities.send {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "send denied");
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self
                    .engine
                    .pause_thread_queue(&thread_id, Some(expected_revision))
                {
                    Ok(q) => {
                        let target_cursor = self.engine.event_hub().current_cursor();
                        self.wait_for_broadcast_cursor(target_cursor).await;
                        ControlResponse::ok(req_id, q)
                    }
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::QueueResume {
                thread_id,
                expected_revision,
            } => {
                if !dev.capabilities.send {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "send denied");
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self
                    .engine
                    .resume_thread_queue(&thread_id, Some(expected_revision))
                {
                    Ok(q) => {
                        let target_cursor = self.engine.event_hub().current_cursor();
                        self.wait_for_broadcast_cursor(target_cursor).await;
                        ControlResponse::ok(req_id, q)
                    }
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::QueueRemove {
                thread_id,
                target_request_id,
                expected_revision,
            } => {
                if !dev.capabilities.send {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "send denied");
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self.engine.remove_queued_message_checked(
                    &thread_id,
                    &target_request_id,
                    expected_revision,
                ) {
                    Ok(q) => {
                        let target_cursor = self.engine.event_hub().current_cursor();
                        self.wait_for_broadcast_cursor(target_cursor).await;
                        ControlResponse::ok(req_id, q)
                    }
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::QueueReorder {
                thread_id,
                request_ids,
                expected_revision,
            } => {
                if !dev.capabilities.send {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "send denied");
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self.engine.reorder_queued_messages_checked(
                    &thread_id,
                    request_ids,
                    expected_revision,
                ) {
                    Ok(q) => {
                        let target_cursor = self.engine.event_hub().current_cursor();
                        self.wait_for_broadcast_cursor(target_cursor).await;
                        ControlResponse::ok(req_id, q)
                    }
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::QueueSteer {
                thread_id,
                target_request_id,
                expected_turn_id,
                expected_revision,
            } => {
                if !dev.capabilities.send {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "send denied");
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self
                    .engine
                    .steer_queued_message_checked(
                        &thread_id,
                        &target_request_id,
                        &expected_turn_id,
                        expected_revision,
                    )
                    .await
                {
                    Ok((note, q)) => {
                        let target_cursor = self.engine.event_hub().current_cursor();
                        self.wait_for_broadcast_cursor(target_cursor).await;
                        ControlResponse::ok(
                            req_id,
                            serde_json::json!({ "steered": true, "note": note, "queue": q }),
                        )
                    }
                    Err(e) => {
                        let target_cursor = self.engine.event_hub().current_cursor();
                        self.wait_for_broadcast_cursor(target_cursor).await;
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::QueueReplace {
                thread_id,
                target_request_id,
                prompt,
                attachments,
                expected_revision,
            } => {
                if !dev.capabilities.send {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "send denied");
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self.engine.replace_queued_message_checked(
                    &thread_id,
                    &target_request_id,
                    prompt,
                    attachments,
                    expected_revision,
                ) {
                    Ok(q) => {
                        let target_cursor = self.engine.event_hub().current_cursor();
                        self.wait_for_broadcast_cursor(target_cursor).await;
                        ControlResponse::ok(req_id, q)
                    }
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::QueueApplySettings {
                thread_id,
                target_request_id,
                expected_revision,
            } => {
                if !dev.capabilities.send {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "send denied");
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self.engine.apply_current_queue_settings_checked(
                    &thread_id,
                    &target_request_id,
                    expected_revision,
                ) {
                    Ok(q) => {
                        let target_cursor = self.engine.event_hub().current_cursor();
                        self.wait_for_broadcast_cursor(target_cursor).await;
                        ControlResponse::ok(req_id, q)
                    }
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::ApprovalsResolve {
                approval_id,
                expected_turn_id,
                preview_hash,
                decision,
            } => {
                if !dev.capabilities.approve_once {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Forbidden,
                        "approval capability disabled for this device",
                    );
                }
                let pending = store
                    .list_pending_approvals(None)
                    .unwrap_or_default()
                    .into_iter()
                    .find(|a| a.approval_id == approval_id);
                let Some(ap) = pending else {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::AlreadyResolved,
                        "approval already resolved or expired",
                    );
                };
                if let Err(err) = self.authorize_thread(dev, &ap.thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self.engine.resolve_approval_from_remote(
                    &dev.device_id,
                    &approval_id,
                    expected_turn_id.as_deref(),
                    preview_hash.as_deref(),
                    decision,
                    dev.capabilities.elevate_permissions,
                ) {
                    Ok(resolved) => ControlResponse::ok(req_id, resolved),
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::QuestionsAnswer {
                question_id,
                answer,
            } => {
                if !dev.capabilities.answer {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Forbidden,
                        "question answering disabled",
                    );
                }
                let pending = store
                    .list_pending_questions(None)
                    .unwrap_or_default()
                    .into_iter()
                    .find(|q| q.question_id == question_id);
                let Some(q) = pending else {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::AlreadyResolved,
                        "question already answered or expired",
                    );
                };
                if let Err(err) = self.authorize_thread(dev, &q.thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self.engine.answer_question(&question_id, answer) {
                    Ok(resolved) => ControlResponse::ok(req_id, resolved),
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::TurnsCancel {
                thread_id,
                expected_turn_id,
            } => {
                if !dev.capabilities.control {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Forbidden,
                        "turn control disabled",
                    );
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self.engine.cancel_turn_exact(&thread_id, &expected_turn_id) {
                    Ok(()) => {
                        let target_cursor = self.engine.event_hub().current_cursor();
                        self.wait_for_broadcast_cursor(target_cursor).await;
                        ControlResponse::ok(
                            req_id,
                            serde_json::json!({ "stopping": true, "turnId": expected_turn_id }),
                        )
                    }
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::TurnsSteer {
                thread_id,
                expected_turn_id,
                note,
            } => {
                if !dev.capabilities.send {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "send denied");
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self
                    .engine
                    .steer_turn_exact(&thread_id, &expected_turn_id, note)
                    .await
                {
                    Ok(()) => {
                        let target_cursor = self.engine.event_hub().current_cursor();
                        self.wait_for_broadcast_cursor(target_cursor).await;
                        ControlResponse::ok(req_id, serde_json::json!({ "steered": true }))
                    }
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::TurnsSetOlliePaused {
                thread_id,
                expected_turn_id,
                paused,
            } => {
                if !dev.capabilities.control {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Forbidden,
                        "turn control disabled",
                    );
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self
                    .engine
                    .set_ollie_paused(&thread_id, &expected_turn_id, paused)
                {
                    Ok(()) => ControlResponse::ok(
                        req_id,
                        serde_json::json!({ "turnId": expected_turn_id, "paused": paused }),
                    ),
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::WorkspaceDiff { thread_id } => {
                if !dev.capabilities.read {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "read denied");
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self.engine.get_thread_diff(&thread_id, None).await {
                    Ok(diff) => ControlResponse::ok(req_id, RemoteDiffResult { thread_id, diff }),
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::WorkspacePreviewLandWorktree {
                thread_id,
                target_branch,
            } => {
                if !dev.capabilities.workspace_actions {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Forbidden,
                        "workspace actions disabled",
                    );
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self
                    .engine
                    .preview_land_worktree(&thread_id, &target_branch)
                    .await
                {
                    Ok(preview) => ControlResponse::ok(req_id, preview),
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::WorkspaceLandWorktree { thread_id, request } => {
                if !dev.capabilities.workspace_actions {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Forbidden,
                        "workspace actions disabled",
                    );
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self.engine.land_worktree(&thread_id, &request).await {
                    Ok(result) => {
                        ControlResponse::ok(req_id, RemoteLandResult { thread_id, result })
                    }
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::WorkspacePreviewRecovery {
                thread_id,
                target_seq,
            } => {
                if !dev.capabilities.workspace_actions {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Forbidden,
                        "workspace actions disabled",
                    );
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self
                    .engine
                    .preview_recovery(&thread_id, RecoveryTarget::Turn { seq: target_seq })
                    .await
                {
                    Ok(plan) => ControlResponse::ok(req_id, plan),
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::WorkspaceApplyRecovery { thread_id, stamp } => {
                if !dev.capabilities.workspace_actions {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::Forbidden,
                        "workspace actions disabled",
                    );
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                let parsed_stamp: RecoveryStamp = match serde_json::from_value(stamp) {
                    Ok(s) => s,
                    Err(_) => {
                        return ControlResponse::err(
                            req_id,
                            RemoteErrorCode::InvalidInput,
                            "invalid RecoveryStamp payload",
                        );
                    }
                };
                if parsed_stamp.thread_id != thread_id {
                    return ControlResponse::err(
                        req_id,
                        RemoteErrorCode::InvalidInput,
                        "recovery stamp thread_id mismatch",
                    );
                }
                match self.engine.apply_recovery(parsed_stamp).await {
                    Ok(updated) => ControlResponse::ok(req_id, updated),
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::PrototypesList { thread_id } => {
                if !dev.capabilities.read {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "read denied");
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match store.list_prototypes(&thread_id, None) {
                    Ok(list) => ControlResponse::ok(req_id, list),
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::PrototypesGet {
                thread_id,
                prototype_id,
                version,
            } => {
                if !dev.capabilities.read {
                    return ControlResponse::err(req_id, RemoteErrorCode::Forbidden, "read denied");
                }
                if let Err(err) = self.authorize_thread(dev, &thread_id) {
                    return ControlResponse::err(req_id, err.code, err.message);
                }
                match self.engine.get_prototype(&thread_id, &prototype_id, version) {
                    Ok(rev) => ControlResponse::ok(req_id, rev),
                    Err(e) => {
                        let (c, m) = Self::map_engine_err(e);
                        ControlResponse::err(req_id, c, m)
                    }
                }
            }

            RemoteRequestPayload::DevicesSelfStatus => {
                let authorized_projects: Vec<ProjectRecord> = store
                    .list_projects()
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|p| dev.scope.allows_project(p))
                    .collect();
                let connected_ssh_identities =
                    self.authorized_ssh_identities(&authorized_projects);
                ControlResponse::ok(
                    req_id,
                    serde_json::json!({
                        "device": dev,
                        "host": self.host_ref(),
                        "desktopOnBattery": ollie_engine::platform::power::on_battery(),
                        "desktopKeepAwakeActive": self.engine.keep_awake_active(),
                        "connectedSshIdentities": connected_ssh_identities,
                    }),
                )
            }

            RemoteRequestPayload::DevicesDisconnectSelf => {
                ControlResponse::ok(req_id, serde_json::json!({ "disconnected": true }))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity_store::MemoryHostIdentityStore;
    use ollie_agents::AgentRuntime;
    use ollie_control_protocol::ws::connect_ws;
    use ollie_control_protocol::{
        decode_pubkey_b64, parse_pairing_qr_uri, MobilePlatform, NoiseInitiator,
        RemoteBootstrapSnapshot,
    };
    use ollie_core::{
        AgentExecutionMode, CreateProjectInput, KeepAwakeMode, OlliePaths, WorktreePolicy,
    };
    use ollie_engine::platform::keep_awake::KeepAwakeController;
    use ollie_engine::HostBridge;
    use ollie_storage::OllieStore;
    use tempfile::TempDir;

    struct NoopBridge;
    impl HostBridge for NoopBridge {
        fn emit_event(&self, _event: &EngineEvent) {}
        fn notify(&self, _title: &str, _body: &str) {}
        fn update_tray(&self, _: usize, _: usize, _: KeepAwakeMode, _: bool) {}
    }

    fn setup_service() -> (TempDir, Arc<OllieEngine>, Arc<RemoteControlService>) {
        let tmp = TempDir::new().unwrap();
        let paths = OlliePaths::new(tmp.path().join("ollie-home"));
        paths.ensure_dirs().unwrap();
        let store = Arc::new(OllieStore::open_in_memory().unwrap());
        let agents = Arc::new(AgentRuntime::new());
        let keep_awake = Arc::new(KeepAwakeController::new(KeepAwakeMode::Off));
        let engine = OllieEngine::new(paths, store, agents, keep_awake, Arc::new(NoopBridge));
        let id_store = MemoryHostIdentityStore::new();
        let svc =
            RemoteControlService::new(Arc::clone(&engine), &id_store, Some("Test Mac".into()))
                .unwrap();
        (tmp, engine, svc)
    }

    async fn pair_phone_with_caps(
        svc: &Arc<RemoteControlService>,
        phone_kp: &StaticKeypair,
        scope: Option<DeviceScope>,
        capabilities: Option<DeviceCapabilities>,
    ) -> (EncryptedWsStream<TcpStream>, String) {
        let invite = svc.create_pairing_invite().unwrap();
        let parsed = parse_pairing_qr_uri(&invite.qr_uri).unwrap();
        let host_pk = decode_pubkey_b64(&parsed.host_pubkey_b64).unwrap();
        let addr = &parsed.lan_endpoints[0];

        let sock = TcpStream::connect(addr).await.unwrap();
        let mut ws = connect_ws(sock, addr).await.unwrap();
        let hello = serde_json::to_vec(&HandshakeClientPayload::Pair {
            protocol_version: PROTOCOL_VERSION,
            invite_id: Some(parsed.invite_id),
            secret_b64: Some(parsed.secret_b64),
            dynamic_pin: None,
            display_name: "iPhone 16 Pro".into(),
            platform: MobilePlatform::Ios,
        })
        .unwrap();
        let mut init = NoiseInitiator::new(phone_kp, host_pk).unwrap();
        let msg1 = init.write_initial(&hello).unwrap();
        ws.write_binary(&msg1).await.unwrap();
        let msg2 = ws.read_binary().await.unwrap();
        let (transport, _) = init.finish(&msg2).unwrap();
        let mut enc = EncryptedWsStream {
            ws,
            noise: transport,
        };

        let pending_msg: HandshakeServerPayload = enc.recv_json().await.unwrap();
        let req_id = match pending_msg {
            HandshakeServerPayload::PairingPending { request_id, .. } => request_id,
            other => panic!("expected PairingPending, got {other:?}"),
        };

        // Verify matching SAS code on desktop before confirming
        let status = svc.status().unwrap();
        assert_eq!(status.pending_requests.len(), 1);
        assert_eq!(status.pending_requests[0].sas_code, enc.noise.sas_code());

        let device = svc
            .confirm_pairing_request(&req_id, scope, capabilities)
            .unwrap();

        match enc.recv_json::<WireFrame>().await.unwrap() {
            WireFrame::PairingDecision {
                approved: true,
                device_id,
                ..
            } => assert_eq!(device_id.as_deref(), Some(device.device_id.as_str())),
            other => panic!("expected approved PairingDecision, got {other:?}"),
        }

        // Activate link before sending API requests
        enc.send_json(&WireFrame::Activate {
            protocol_version: PROTOCOL_VERSION,
            connection_generation: 1,
        })
        .await
        .unwrap();
        match enc.recv_json::<WireFrame>().await.unwrap() {
            WireFrame::Activated {
                connection_generation,
                ..
            } => assert_eq!(connection_generation, 1),
            other => panic!("expected Activated, got {other:?}"),
        }

        (enc, device.device_id)
    }

    async fn pair_phone(
        svc: &Arc<RemoteControlService>,
        phone_kp: &StaticKeypair,
        scope: Option<DeviceScope>,
    ) -> (EncryptedWsStream<TcpStream>, String) {
        pair_phone_with_caps(svc, phone_kp, scope, None).await
    }

    #[tokio::test]
    async fn full_lan_qr_pairing_bootstrap_lower_only_ratchet_and_revocation() {
        let (tmp, engine, svc) = setup_service();
        let repo_dir = tmp.path().join("repo-a");
        std::fs::create_dir_all(&repo_dir).unwrap();
        let proj = engine
            .store_arc()
            .create_project(
                CreateProjectInput {
                    ssh: None,
                    name: "Ollie".into(),
                    repo_root_path: repo_dir.to_string_lossy().into_owned(),
                    default_agent_id: Some("codex".into()),
                    default_model_id: Some("gpt-5".into()),
                    default_reasoning_effort: None,
                    default_inference_speed: None,
                    default_execution_mode: Some(AgentExecutionMode::Auto),
                    max_execution_mode: None,
                    worktree_policy: Some(WorktreePolicy::default()),
                    system_prompt: None,
                },
                false,
                None,
            )
            .unwrap();
        let thread = engine
            .create_thread(CreateThreadInput {
                project_id: Some(proj.project_id.clone()),
                title: Some("LAN Test Thread".into()),
                agent_id: Some("codex".into()),
                model_id: Some("gpt-5".into()),
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Auto),
            })
            .unwrap();

        svc.start_on("127.0.0.1:0", false).await.unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        let (mut enc, device_id) = pair_phone(&svc, &phone_kp, None).await;

        // 1. Bootstrap sees authorized local project and Auto thread
        enc.send_json(&WireFrame::Request(ControlRequest::new(
            "req-boot",
            RemoteRequestPayload::SessionBootstrap,
        )))
        .await
        .unwrap();
        let boot_resp = match enc.recv_json::<WireFrame>().await.unwrap() {
            WireFrame::Response(r) => r,
            other => panic!("expected Response, got {other:?}"),
        };
        assert!(boot_resp.ok);
        let snap: RemoteBootstrapSnapshot =
            serde_json::from_value(boot_resp.result.unwrap()).unwrap();
        assert_eq!(snap.projects.len(), 1);
        assert_eq!(snap.threads.len(), 1);
        assert_eq!(snap.threads[0].execution_mode, AgentExecutionMode::Auto);

        // 2. Lower mode Auto -> Supervised + set inferenceSpeed succeeds
        enc.send_json(&WireFrame::Request(ControlRequest::new(
            "req-lower",
            RemoteRequestPayload::ThreadsUpdateConfig {
                thread_id: thread.thread_id.clone(),
                agent_id: None,
                model_id: None,
                reasoning_effort: None,
                inference_speed: Some(Some("fast".into())),
                execution_mode: Some(AgentExecutionMode::Supervised),
            },
        )))
        .await
        .unwrap();
        let lower_resp = loop {
            if let WireFrame::Response(r) = enc.recv_json::<WireFrame>().await.unwrap() {
                break r;
            }
        };
        assert!(lower_resp.ok);

        // 3a. With default elevate_permissions = true, raising Supervised -> Auto succeeds
        enc.send_json(&WireFrame::Request(ControlRequest::new(
            "req-raise-allowed",
            RemoteRequestPayload::ThreadsUpdateConfig {
                thread_id: thread.thread_id.clone(),
                agent_id: None,
                model_id: None,
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Auto),
            },
        )))
        .await
        .unwrap();
        let raise_allowed_resp = loop {
            if let WireFrame::Response(r) = enc.recv_json::<WireFrame>().await.unwrap() {
                break r;
            }
        };
        assert!(raise_allowed_resp.ok);

        // 3b. A device paired with elevate_permissions = false cannot raise Supervised -> Auto
        let restricted_kp = StaticKeypair::generate().unwrap();
        let restricted_caps = DeviceCapabilities {
            elevate_permissions: false,
            ..DeviceCapabilities::default()
        };
        let (mut restricted_enc, _restricted_id) =
            pair_phone_with_caps(&svc, &restricted_kp, None, Some(restricted_caps)).await;
        restricted_enc
            .send_json(&WireFrame::Request(ControlRequest::new(
                "req-lower-restricted",
                RemoteRequestPayload::ThreadsUpdateConfig {
                    thread_id: thread.thread_id.clone(),
                    agent_id: None,
                    model_id: None,
                    reasoning_effort: None,
                    inference_speed: None,
                    execution_mode: Some(AgentExecutionMode::Supervised),
                },
            )))
            .await
            .unwrap();
        let r_lower = loop {
            if let WireFrame::Response(r) = restricted_enc.recv_json::<WireFrame>().await.unwrap() {
                break r;
            }
        };
        assert!(r_lower.ok);

        restricted_enc
            .send_json(&WireFrame::Request(ControlRequest::new(
                "req-raise-denied",
                RemoteRequestPayload::ThreadsUpdateConfig {
                    thread_id: thread.thread_id.clone(),
                    agent_id: None,
                    model_id: None,
                    reasoning_effort: None,
                    inference_speed: None,
                    execution_mode: Some(AgentExecutionMode::Auto),
                },
            )))
            .await
            .unwrap();
        let raise_resp = loop {
            if let WireFrame::Response(r) = restricted_enc.recv_json::<WireFrame>().await.unwrap() {
                break r;
            }
        };
        assert!(!raise_resp.ok);
        assert_eq!(
            raise_resp.error.unwrap().code,
            RemoteErrorCode::ModeElevationDenied
        );

        // 4. Revoke device immediately terminates session & blocks reconnection
        svc.revoke_device(&device_id).unwrap();
        let port = svc.bound_port().unwrap();
        let addr = format!("127.0.0.1:{port}");
        let sock = TcpStream::connect(&addr).await.unwrap();
        let mut ws = connect_ws(sock, &addr).await.unwrap();
        let reconn_hello = serde_json::to_vec(&HandshakeClientPayload::Connect {
            protocol_version: PROTOCOL_VERSION,
            display_name: "iPhone 16 Pro".into(),
            platform: MobilePlatform::Ios,
            connection_generation: 2,
        })
        .unwrap();
        let host_pk = decode_pubkey_b64(&svc.host_ref().host_pubkey_b64).unwrap();
        let mut init = NoiseInitiator::new(&phone_kp, host_pk).unwrap();
        let m1 = init.write_initial(&reconn_hello).unwrap();
        ws.write_binary(&m1).await.unwrap();
        let m2 = ws.read_binary().await.unwrap();
        let (tr, _) = init.finish(&m2).unwrap();
        let mut enc2 = EncryptedWsStream { ws, noise: tr };
        match enc2.recv_json::<HandshakeServerPayload>().await.unwrap() {
            HandshakeServerPayload::Rejected { error } => {
                assert_eq!(error.code, RemoteErrorCode::Unauthorized);
            }
            other => panic!("expected Unauthorized after revoke, got {other:?}"),
        }

        svc.stop().unwrap();
    }

    #[tokio::test]
    async fn wrong_dynamic_pin_is_rate_limited_without_popping_desktop_request() {
        let (_tmp, _engine, svc) = setup_service();
        svc.start_on("127.0.0.1:0", false).await.unwrap();
        let _invite = svc.create_pairing_invite().unwrap();
        let port = svc.bound_port().unwrap();
        let addr = format!("127.0.0.1:{port}");
        let host_pk = decode_pubkey_b64(&svc.host_ref().host_pubkey_b64).unwrap();

        let mut saw_rate_limit = false;
        for _ in 0..PIN_RATE_LIMIT_MAX_FAILURES {
            let phone_kp = StaticKeypair::generate().unwrap();
            let sock = TcpStream::connect(&addr).await.unwrap();
            let mut ws = connect_ws(sock, &addr).await.unwrap();
            let hello = serde_json::to_vec(&HandshakeClientPayload::Pair {
                protocol_version: PROTOCOL_VERSION,
                invite_id: None,
                secret_b64: None,
                dynamic_pin: Some("000000".into()),
                display_name: "Stranger".into(),
                platform: MobilePlatform::Android,
            })
            .unwrap();
            let mut init = NoiseInitiator::new(&phone_kp, host_pk).unwrap();
            ws.write_binary(&init.write_initial(&hello).unwrap())
                .await
                .unwrap();
            let m2 = ws.read_binary().await.unwrap();
            let (tr, _) = init.finish(&m2).unwrap();
            let mut enc = EncryptedWsStream { ws, noise: tr };
            if let HandshakeServerPayload::Rejected { error } =
                enc.recv_json::<HandshakeServerPayload>().await.unwrap()
            {
                if error.code == RemoteErrorCode::RateLimited {
                    saw_rate_limit = true;
                }
            }
        }
        assert!(saw_rate_limit);
        assert!(svc.status().unwrap().pending_requests.is_empty());
        svc.stop().unwrap();
    }

    #[tokio::test]
    async fn realtime_streaming_forwards_all_turn_events_direct_chats_live_overlay_and_filters_excluded() {
        use ollie_core::{
            ApprovalRequest, ApprovalStatus, ContextExecutionMode, PlanItem, PlanItemStatus,
            RiskLevel, ToolCallKind, ToolCallRecord, ToolCallStatus, TurnRecord, TurnStatus,
        };

        let (tmp, engine, svc) = setup_service();
        let allowed_dir = tmp.path().join("repo-allowed");
        let excluded_dir = tmp.path().join("repo-excluded");
        std::fs::create_dir_all(&allowed_dir).unwrap();
        std::fs::create_dir_all(&excluded_dir).unwrap();

        let allowed_proj = engine
            .store_arc()
            .create_project(
                CreateProjectInput {
                    ssh: None,
                    name: "Allowed".into(),
                    repo_root_path: allowed_dir.to_string_lossy().into_owned(),
                    default_agent_id: Some("codex".into()),
                    default_model_id: Some("gpt-5".into()),
                    default_reasoning_effort: None,
                    default_inference_speed: None,
                    default_execution_mode: Some(AgentExecutionMode::Supervised),
                    max_execution_mode: None,
                    worktree_policy: Some(WorktreePolicy::default()),
                    system_prompt: None,
                },
                false,
                None,
            )
            .unwrap();
        let excluded_proj = engine
            .store_arc()
            .create_project(
                CreateProjectInput {
                    ssh: None,
                    name: "Excluded".into(),
                    repo_root_path: excluded_dir.to_string_lossy().into_owned(),
                    default_agent_id: Some("codex".into()),
                    default_model_id: Some("gpt-5".into()),
                    default_reasoning_effort: None,
                    default_inference_speed: None,
                    default_execution_mode: Some(AgentExecutionMode::Supervised),
                    max_execution_mode: None,
                    worktree_policy: Some(WorktreePolicy::default()),
                    system_prompt: None,
                },
                false,
                None,
            )
            .unwrap();

        let allowed_thread = engine
            .create_thread(CreateThreadInput {
                project_id: Some(allowed_proj.project_id.clone()),
                title: Some("Project Stream".into()),
                agent_id: Some("codex".into()),
                model_id: Some("gpt-5".into()),
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Supervised),
            })
            .unwrap();
        let direct_thread = engine
            .create_thread(CreateThreadInput {
                project_id: None,
                title: Some("Direct Chat Stream".into()),
                agent_id: Some("codex".into()),
                model_id: Some("gpt-5".into()),
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Supervised),
            })
            .unwrap();
        let excluded_thread = engine
            .create_thread(CreateThreadInput {
                project_id: Some(excluded_proj.project_id.clone()),
                title: Some("Excluded Stream".into()),
                agent_id: Some("codex".into()),
                model_id: Some("gpt-5".into()),
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Supervised),
            })
            .unwrap();

        svc.start_on("127.0.0.1:0", false).await.unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        let scope = DeviceScope {
            all_local_projects: true,
            all_online_ssh_projects: true,
            project_ids: vec![],
            excluded_project_ids: vec![excluded_proj.project_id.clone()],
            allow_direct_chats: true,
        };
        let (mut enc, _device_id) = pair_phone(&svc, &phone_kp, Some(scope)).await;

        let make_turn = |thread_id: &str, turn_id: &str| TurnRecord {
            review_of_seq: None,
            handoff_from_agent_id: None,
            turn_id: turn_id.into(),
            thread_id: thread_id.into(),
            seq: 1,
            agent_id: "codex".into(),
            model_id: None,
            requested_model_id: None,
            reasoning_effort: None,
            inference_speed: None,
            execution_mode: AgentExecutionMode::Supervised,
            prompt: "stream test".into(),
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
            context_mode: ContextExecutionMode::default(),
            started_at: now_rfc3339(),
            completed_at: None,
        };

        let proj_turn = make_turn(&allowed_thread.thread_id, "turn-proj-1");
        engine.store_arc().create_turn(&proj_turn).unwrap();
        let direct_turn = make_turn(&direct_thread.thread_id, "turn-direct-1");
        engine.store_arc().create_turn(&direct_turn).unwrap();

        // Emit excluded-project events (MUST be filtered out!)
        engine.emit(EngineEvent::TurnDelta {
            thread_id: excluded_thread.thread_id.clone(),
            turn_id: "turn-secret".into(),
            text_delta: Some("TOP SECRET".into()),
            reasoning_delta: None,
        });

        // Emit full streaming sequence on project thread
        engine.emit(EngineEvent::TurnStarted {
            turn: proj_turn.clone(),
        });
        for i in 0..25 {
            engine.emit(EngineEvent::TurnDelta {
                thread_id: allowed_thread.thread_id.clone(),
                turn_id: proj_turn.turn_id.clone(),
                text_delta: Some(format!("tok{i} ")),
                reasoning_delta: (i == 0).then(|| "thinking...".into()),
            });
        }
        engine.emit(EngineEvent::ToolCallUpdated {
            thread_id: allowed_thread.thread_id.clone(),
            turn_id: proj_turn.turn_id.clone(),
            tool_call: ToolCallRecord {
                parent_call_id: None,
                call_id: "call-1".into(),
                name: "read_file".into(),
                kind: ToolCallKind::Read,
                input_summary: "src-tauri/src/engine.rs".into(),
                output_preview: "ok".into(),
                status: ToolCallStatus::Completed,
                started_at: now_rfc3339(),
                completed_at: Some(now_rfc3339()),
            },
        });
        engine.emit(EngineEvent::PlanUpdated {
            thread_id: allowed_thread.thread_id.clone(),
            turn_id: proj_turn.turn_id.clone(),
            plan_items: vec![PlanItem {
                id: "p1".into(),
                title: "Run tests".into(),
                status: PlanItemStatus::InProgress,
            }],
        });
        engine.emit(EngineEvent::TurnMetadataUpdated {
            thread_id: allowed_thread.thread_id.clone(),
            turn_id: proj_turn.turn_id.clone(),
            model_id: Some("gpt-5".into()),
            reasoning_effort: Some("high".into()),
            inference_speed: None,
        });
        engine.emit(EngineEvent::ApprovalRequested {
            approval: ApprovalRequest {
                approval_id: "apr-1".into(),
                short_code: "AP-01".into(),
                thread_id: allowed_thread.thread_id.clone(),
                turn_id: proj_turn.turn_id.clone(),
                agent_id: "codex".into(),
                tool_name: "shell".into(),
                target_summary: "cargo test".into(),
                risk_level: RiskLevel::Medium,
                detail: serde_json::json!({ "command": "cargo test" }),
                status: ApprovalStatus::Pending,
                created_at: now_rfc3339(),
                decided_at: None,
            },
        });

        // Also test direct-chat (`project_id: None`) streaming is NEVER dropped!
        engine.emit(EngineEvent::TurnStarted {
            turn: direct_turn.clone(),
        });
        engine.emit(EngineEvent::TurnDelta {
            thread_id: direct_thread.thread_id.clone(),
            turn_id: direct_turn.turn_id.clone(),
            text_delta: Some("direct-ok".into()),
            reasoning_delta: None,
        });

        // Request TurnsPage mid-turn -> must return overlaid live assistant_text + tool_calls
        // AND arrive strictly after events folded into that snapshot.
        enc.send_json(&WireFrame::Request(ControlRequest::new(
            "req-midturn-page",
            RemoteRequestPayload::TurnsPage {
                thread_id: allowed_thread.thread_id.clone(),
                before_seq: None,
                limit: Some(10),
            },
        )))
        .await
        .unwrap();

        let mut saw_started = 0usize;
        let mut proj_text = String::new();
        let mut direct_text = String::new();
        let mut saw_tool = false;
        let mut saw_plan = false;
        let mut saw_meta = false;
        let mut saw_approval = false;
        let mut last_cursor = 0u64;
        let mut overlaid_turns: Option<Vec<TurnRecord>> = None;

        while overlaid_turns.is_none() {
            let frame = tokio::time::timeout(
                std::time::Duration::from_secs(3),
                enc.recv_json::<WireFrame>(),
            )
            .await
            .expect("timed out reading streaming frames")
            .unwrap();
            match frame {
                WireFrame::Event(ev) => {
                    assert!(ev.cursor > last_cursor, "cursors must be strictly monotonic");
                    last_cursor = ev.cursor;
                    match ev.payload {
                        ControlEventPayload::TurnStarted { .. } => saw_started += 1,
                        ControlEventPayload::TurnDelta {
                            thread_id,
                            text_delta,
                            ..
                        } => {
                            assert_ne!(
                                thread_id, excluded_thread.thread_id,
                                "excluded project delta must never be forwarded"
                            );
                            if thread_id == allowed_thread.thread_id {
                                if let Some(t) = text_delta {
                                    proj_text.push_str(&t);
                                }
                            } else if thread_id == direct_thread.thread_id {
                                if let Some(t) = text_delta {
                                    direct_text.push_str(&t);
                                }
                            }
                        }
                        ControlEventPayload::ApprovalRequested { approval } => {
                            assert_eq!(approval.approval_id, "apr-1");
                            saw_approval = true;
                        }
                        ControlEventPayload::EngineEvent { event, .. } => {
                            match event.get("type").and_then(|v| v.as_str()) {
                                Some("tool_call_updated") => saw_tool = true,
                                Some("plan_updated") => saw_plan = true,
                                Some("turn_metadata_updated") => saw_meta = true,
                                _ => {}
                            }
                        }
                        _ => {}
                    }
                }
                WireFrame::Response(resp) => {
                    assert_eq!(resp.request_id, "req-midturn-page");
                    assert!(resp.ok);
                    overlaid_turns = Some(serde_json::from_value(resp.result.unwrap()).unwrap());
                }
                _ => {}
            }
        }

        let expected_proj_text: String = (0..25).map(|i| format!("tok{i} ")).collect();
        assert_eq!(saw_started, 2);
        assert_eq!(proj_text, expected_proj_text);
        assert_eq!(direct_text, "direct-ok");
        assert!(saw_tool);
        assert!(saw_plan);
        assert!(saw_meta);
        assert!(saw_approval);

        let turns = overlaid_turns.unwrap();
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].assistant_text, expected_proj_text);
        assert_eq!(turns[0].reasoning_text, "thinking...");
        assert_eq!(turns[0].tool_calls.len(), 1);
        assert_eq!(turns[0].plan_items.len(), 1);
        assert_eq!(turns[0].model_id.as_deref(), Some("gpt-5"));

        svc.stop().unwrap();
    }

    #[tokio::test]
    async fn same_device_rapid_reconnect_never_evicts_new_live_socket_when_old_closes() {
        let (_tmp, engine, svc) = setup_service();
        svc.start_on("127.0.0.1:0", false).await.unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        let (mut old_enc, device_id) = pair_phone(&svc, &phone_kp, None).await;

        // Open a second authenticated connection for the SAME paired phone BEFORE closing `old_enc`
        let port = svc.bound_port().unwrap();
        let addr = format!("127.0.0.1:{port}");
        let host_pk = decode_pubkey_b64(&svc.host_ref().host_pubkey_b64).unwrap();
        let sock = TcpStream::connect(&addr).await.unwrap();
        let _ = sock.set_nodelay(true);
        let mut ws = connect_ws(sock, &addr).await.unwrap();
        let reconn_hello = serde_json::to_vec(&HandshakeClientPayload::Connect {
            protocol_version: PROTOCOL_VERSION,
            display_name: "iPhone 14 Pro".into(),
            platform: MobilePlatform::Ios,
            connection_generation: 2,
        })
        .unwrap();
        let mut init = NoiseInitiator::new(&phone_kp, host_pk).unwrap();
        ws.write_binary(&init.write_initial(&reconn_hello).unwrap())
            .await
            .unwrap();
        let m2 = ws.read_binary().await.unwrap();
        let (tr, _) = init.finish(&m2).unwrap();
        let mut new_enc = EncryptedWsStream { ws, noise: tr };
        match new_enc.recv_json::<HandshakeServerPayload>().await.unwrap() {
            HandshakeServerPayload::Authenticated {
                device_id: got_id, ..
            } => assert_eq!(got_id, device_id),
            other => panic!("expected Authenticated, got {other:?}"),
        }
        new_enc
            .send_json(&WireFrame::Activate {
                protocol_version: PROTOCOL_VERSION,
                connection_generation: 2,
            })
            .await
            .unwrap();
        match new_enc.recv_json::<WireFrame>().await.unwrap() {
            WireFrame::Activated {
                connection_generation,
                ..
            } => assert_eq!(connection_generation, 2),
            other => panic!("expected Activated, got {other:?}"),
        }

        // Now explicitly drop the old connection AFTER the new one activated.
        let _ = old_enc.ws.write_close().await;
        drop(old_enc);
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;

        // The device must STILL be marked online, serve RPCs, and receive live events on `new_enc`.
        let st = svc.status().unwrap();
        assert!(
            st.devices.iter().any(|d| d.device_id == device_id && d.online),
            "closing superseded socket must never evict active replacement connection"
        );

        engine.emit(EngineEvent::PowerChanged { on_battery: true });
        new_enc
            .send_json(&WireFrame::Request(ControlRequest::new(
                "req-after-replace",
                RemoteRequestPayload::DevicesSelfStatus,
            )))
            .await
            .unwrap();

        let mut saw_resp = false;
        let mut saw_event = false;
        while !saw_resp || !saw_event {
            let frame = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                new_enc.recv_json::<WireFrame>(),
            )
            .await
            .expect("new socket must stay alive after old socket closes")
            .unwrap();
            match frame {
                WireFrame::Response(r) if r.request_id == "req-after-replace" => {
                    assert!(r.ok);
                    saw_resp = true;
                }
                WireFrame::Event(ev)
                    if matches!(ev.payload, ControlEventPayload::PowerStatusChanged { .. }) =>
                {
                    saw_event = true;
                }
                _ => {}
            }
        }

        svc.stop().unwrap();
    }

    #[tokio::test]
    async fn remote_preview_and_delete_thread_enforces_scope_caps_and_emits_event() {
        let (tmp, engine, svc) = setup_service();
        let allowed_dir = tmp.path().join("allowed");
        let blocked_dir = tmp.path().join("blocked");
        std::fs::create_dir_all(&allowed_dir).unwrap();
        std::fs::create_dir_all(&blocked_dir).unwrap();

        let allowed_proj = engine
            .store_arc()
            .create_project(
                CreateProjectInput {
                    name: "Allowed".into(),
                    repo_root_path: allowed_dir.to_string_lossy().into_owned(),
                    default_agent_id: Some("codex".into()),
                    default_model_id: None,
                    default_reasoning_effort: None,
                    default_inference_speed: None,
                    default_execution_mode: Some(AgentExecutionMode::Supervised),
                    max_execution_mode: None,
                    worktree_policy: Some(WorktreePolicy::default()),
                    ssh: None,
                    system_prompt: None,
                },
                false,
                None,
            )
            .unwrap();
        let blocked_proj = engine
            .store_arc()
            .create_project(
                CreateProjectInput {
                    name: "Blocked".into(),
                    repo_root_path: blocked_dir.to_string_lossy().into_owned(),
                    default_agent_id: Some("codex".into()),
                    default_model_id: None,
                    default_reasoning_effort: None,
                    default_inference_speed: None,
                    default_execution_mode: Some(AgentExecutionMode::Supervised),
                    max_execution_mode: None,
                    worktree_policy: Some(WorktreePolicy::default()),
                    ssh: None,
                    system_prompt: None,
                },
                false,
                None,
            )
            .unwrap();

        let allowed_thread = engine
            .create_thread(CreateThreadInput {
                project_id: Some(allowed_proj.project_id.clone()),
                title: Some("Delete me".into()),
                agent_id: Some("codex".into()),
                model_id: None,
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: None,
            })
            .unwrap();
        let blocked_thread = engine
            .create_thread(CreateThreadInput {
                project_id: Some(blocked_proj.project_id.clone()),
                title: Some("Out of scope".into()),
                agent_id: Some("codex".into()),
                model_id: None,
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: None,
            })
            .unwrap();

        svc.start_on("127.0.0.1:0", false).await.unwrap();

        // Device 1: allowed_proj only, manage_threads = true, workspace_actions = false
        let scope = DeviceScope {
            all_local_projects: false,
            all_online_ssh_projects: false,
            project_ids: vec![allowed_proj.project_id.clone()],
            excluded_project_ids: Vec::new(),
            allow_direct_chats: true,
        };
        let caps_no_ws = DeviceCapabilities {
            workspace_actions: false,
            ..DeviceCapabilities::default()
        };
        let phone_kp = StaticKeypair::generate().unwrap();
        let (mut enc, _) =
            pair_phone_with_caps(&svc, &phone_kp, Some(scope.clone()), Some(caps_no_ws)).await;

        async fn rpc(
            enc: &mut EncryptedWsStream<TcpStream>,
            req_id: &str,
            payload: RemoteRequestPayload,
        ) -> (ControlResponse, Vec<ControlEventPayload>) {
            enc.send_json(&WireFrame::Request(ControlRequest::new(req_id, payload)))
                .await
                .unwrap();
            let mut events = Vec::new();
            loop {
                let frame = tokio::time::timeout(
                    std::time::Duration::from_secs(3),
                    enc.recv_json::<WireFrame>(),
                )
                .await
                .expect("timed out waiting for rpc response")
                .unwrap();
                match frame {
                    WireFrame::Response(r) if r.request_id == req_id => return (r, events),
                    WireFrame::Event(ev) => events.push(ev.payload),
                    _ => {}
                }
            }
        }

        // Out-of-scope preview and delete must be rejected
        let (resp, _) = rpc(
            &mut enc,
            "req-prev-blocked",
            RemoteRequestPayload::ThreadsPreviewDelete {
                thread_id: blocked_thread.thread_id.clone(),
            },
        )
        .await;
        assert!(!resp.ok);
        assert_eq!(resp.error.unwrap().code, RemoteErrorCode::Forbidden);

        let (resp, _) = rpc(
            &mut enc,
            "req-del-blocked",
            RemoteRequestPayload::ThreadsDelete {
                thread_id: blocked_thread.thread_id.clone(),
                keep_workspaces: true,
            },
        )
        .await;
        assert!(!resp.ok);
        assert_eq!(resp.error.unwrap().code, RemoteErrorCode::Forbidden);

        // Removing local workspace without `workspace_actions` capability must be forbidden
        let (resp, _) = rpc(
            &mut enc,
            "req-del-no-ws",
            RemoteRequestPayload::ThreadsDelete {
                thread_id: allowed_thread.thread_id.clone(),
                keep_workspaces: false,
            },
        )
        .await;
        assert!(!resp.ok);
        assert_eq!(resp.error.unwrap().code, RemoteErrorCode::Forbidden);

        // Preview in-scope thread succeeds and returns DeletionEntry
        let (resp, _) = rpc(
            &mut enc,
            "req-prev-ok",
            RemoteRequestPayload::ThreadsPreviewDelete {
                thread_id: allowed_thread.thread_id.clone(),
            },
        )
        .await;
        assert!(resp.ok);
        let entries = resp.result.unwrap();
        assert_eq!(entries.as_array().unwrap().len(), 1);
        assert_eq!(entries[0]["threadId"], allowed_thread.thread_id);
        assert_eq!(entries[0]["state"], "shared");

        // Deleting in-scope thread with keep_workspaces=true succeeds, removes from store, and emits ThreadDeleted
        let (resp, mut events) = rpc(
            &mut enc,
            "req-del-ok",
            RemoteRequestPayload::ThreadsDelete {
                thread_id: allowed_thread.thread_id.clone(),
                keep_workspaces: true,
            },
        )
        .await;
        assert!(resp.ok);
        assert!(engine.store_arc().get_thread(&allowed_thread.thread_id).is_err());

        // Wait briefly for ThreadDeleted event if it arrived right after the RPC response
        let mut saw_deleted = events.iter().any(|ev| {
            matches!(
                ev,
                ControlEventPayload::ThreadDeleted { thread_id } if thread_id == &allowed_thread.thread_id
            )
        });
        while !saw_deleted {
            let frame = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                enc.recv_json::<WireFrame>(),
            )
            .await
            .expect("expected ThreadDeleted control event")
            .unwrap();
            if let WireFrame::Event(ev) = frame {
                events.push(ev.payload);
                saw_deleted = events.iter().any(|e| {
                    matches!(
                        e,
                        ControlEventPayload::ThreadDeleted { thread_id } if thread_id == &allowed_thread.thread_id
                    )
                });
            }
        }
        assert!(saw_deleted);

        // Idempotent retry with the same requestId returns the cached OK receipt instead of NotFound
        let (retry_resp, _) = rpc(
            &mut enc,
            "req-del-ok",
            RemoteRequestPayload::ThreadsDelete {
                thread_id: allowed_thread.thread_id.clone(),
                keep_workspaces: true,
            },
        )
        .await;
        assert!(retry_resp.ok);

        // Device 2: manage_threads = false must be denied
        let phone2_kp = StaticKeypair::generate().unwrap();
        let caps_no_manage = DeviceCapabilities {
            manage_threads: false,
            ..DeviceCapabilities::default()
        };
        let (mut enc2, _) =
            pair_phone_with_caps(&svc, &phone2_kp, None, Some(caps_no_manage)).await;
        let (resp, _) = rpc(
            &mut enc2,
            "req-del-no-manage",
            RemoteRequestPayload::ThreadsDelete {
                thread_id: blocked_thread.thread_id.clone(),
                keep_workspaces: true,
            },
        )
        .await;
        assert!(!resp.ok);
        assert_eq!(resp.error.unwrap().code, RemoteErrorCode::Forbidden);

        svc.stop().unwrap();
    }

    #[tokio::test]
    async fn lan_queue_reorder_replace_and_apply_settings_match_desktop() {
        let (_tmp, engine, svc) = setup_service();
        let thread = engine
            .create_thread(CreateThreadInput {
                project_id: None,
                title: Some("Queue Parity Thread".into()),
                agent_id: Some("codex".into()),
                model_id: Some("gpt-5".into()),
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Auto),
            })
            .unwrap();

        // Pause queue before seeding so queued items stay pending for reorder/replace/apply tests.
        engine
            .pause_thread_queue(&thread.thread_id, Some(0))
            .unwrap();

        svc.start_on("127.0.0.1:0", false).await.unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        let (mut enc, _) = pair_phone(&svc, &phone_kp, None).await;

        async fn rpc(
            enc: &mut EncryptedWsStream<TcpStream>,
            req_id: &str,
            payload: RemoteRequestPayload,
        ) -> (ControlResponse, Vec<ControlEventPayload>) {
            enc.send_json(&WireFrame::Request(ControlRequest::new(req_id, payload)))
                .await
                .unwrap();
            let mut events = Vec::new();
            loop {
                let frame = tokio::time::timeout(
                    std::time::Duration::from_secs(3),
                    enc.recv_json::<WireFrame>(),
                )
                .await
                .expect("timed out waiting for rpc response")
                .unwrap();
                match frame {
                    WireFrame::Response(r) if r.request_id == req_id => return (r, events),
                    WireFrame::Event(ev) => events.push(ev.payload),
                    _ => {}
                }
            }
        }

        // Rapid consecutive sends queue cleanly without passing expected_queue_revision
        for (id, text) in [("m1", "first"), ("m2", "second"), ("m3", "third")] {
            let (resp, _) = rpc(
                &mut enc,
                id,
                RemoteRequestPayload::MessagesSend {
                    thread_id: thread.thread_id.clone(),
                    prompt: text.into(),
                    attachments: Vec::new(),
                    expected_history_epoch: Some(thread.history_epoch),
                    expected_queue_revision: None,
                    execution_mode: Some(AgentExecutionMode::Auto),
                },
            )
            .await;
            assert!(resp.ok, "send {id} failed: {:?}", resp.error);
        }

        let (list_resp, _) = rpc(
            &mut enc,
            "q-list",
            RemoteRequestPayload::QueueList {
                thread_id: thread.thread_id.clone(),
            },
        )
        .await;
        assert!(list_resp.ok);
        let q: ollie_control_protocol::ThreadQueueState =
            serde_json::from_value(list_resp.result.unwrap()).unwrap();
        assert_eq!(
            q.entries
                .iter()
                .map(|e| e.request_id.as_str())
                .collect::<Vec<_>>(),
            vec!["m1", "m2", "m3"]
        );

        // Reorder: move m3 to the front -> [m3, m1, m2]
        let (re_resp, re_events) = rpc(
            &mut enc,
            "q-reorder",
            RemoteRequestPayload::QueueReorder {
                thread_id: thread.thread_id.clone(),
                request_ids: vec!["m3".into(), "m1".into(), "m2".into()],
                expected_revision: q.revision,
            },
        )
        .await;
        assert!(re_resp.ok, "reorder failed: {:?}", re_resp.error);
        let q2: ollie_control_protocol::ThreadQueueState =
            serde_json::from_value(re_resp.result.unwrap()).unwrap();
        assert_eq!(
            q2.entries
                .iter()
                .map(|e| e.request_id.as_str())
                .collect::<Vec<_>>(),
            vec!["m3", "m1", "m2"]
        );
        assert!(re_events
            .iter()
            .any(|ev| matches!(ev, ControlEventPayload::QueueUpdated { .. })));

        // Replace m1's prompt
        let (rep_resp, _) = rpc(
            &mut enc,
            "q-replace",
            RemoteRequestPayload::QueueReplace {
                thread_id: thread.thread_id.clone(),
                target_request_id: "m1".into(),
                prompt: "first updated".into(),
                attachments: Vec::new(),
                expected_revision: q2.revision,
            },
        )
        .await;
        assert!(rep_resp.ok, "replace failed: {:?}", rep_resp.error);
        let q3: ollie_control_protocol::ThreadQueueState =
            serde_json::from_value(rep_resp.result.unwrap()).unwrap();
        assert_eq!(q3.entries[1].input.prompt, "first updated");

        // Lower thread mode Auto -> Supervised, then apply current settings to head (m3)
        let (cfg_resp, _) = rpc(
            &mut enc,
            "cfg-lower",
            RemoteRequestPayload::ThreadsUpdateConfig {
                thread_id: thread.thread_id.clone(),
                agent_id: None,
                model_id: None,
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Supervised),
            },
        )
        .await;
        assert!(cfg_resp.ok);

        let (apply_resp, _) = rpc(
            &mut enc,
            "q-apply",
            RemoteRequestPayload::QueueApplySettings {
                thread_id: thread.thread_id.clone(),
                target_request_id: "m3".into(),
                expected_revision: q3.revision,
            },
        )
        .await;
        assert!(apply_resp.ok, "apply settings failed: {:?}", apply_resp.error);
        let q4: ollie_control_protocol::ThreadQueueState =
            serde_json::from_value(apply_resp.result.unwrap()).unwrap();
        assert_eq!(
            q4.entries[0].input.execution_mode,
            Some(AgentExecutionMode::Supervised)
        );

        // QueueSteer on idle thread (no running turn) returns clean InvalidInput
        let (steer_err, _) = rpc(
            &mut enc,
            "q-steer-idle",
            RemoteRequestPayload::QueueSteer {
                thread_id: thread.thread_id.clone(),
                target_request_id: "m3".into(),
                expected_turn_id: "turn-nonexistent".into(),
                expected_revision: q4.revision,
            },
        )
        .await;
        assert!(!steer_err.ok);

        // Desktop mutation (Add / Order / Remove) pushes real-time QueueUpdated to Mobile over WS
        let desktop_entry = ollie_core::QueueEntry {
            request_id: "desk-1".into(),
            input: ollie_core::SendMessageInput {
                thread_id: thread.thread_id.clone(),
                prompt: "queued from desktop".into(),
                attachments: Vec::new(),
                agent_id: Some("codex".into()),
                model_id: Some(Some("gpt-5".into())),
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Supervised),
                allow_project_read: false,
                project_read_version: None,
                tool_grants: Vec::new(),
                ollie_skill: None,
                auto_review: false,
                edit_from_seq: None,
            },
            history_epoch: thread.history_epoch,
            project_id: None,
            worktree_path: None,
            worktree_branch: None,
            repo_root_path: None,
            worktree_policy: None,
            default_branch: None,
            ssh_identity: None,
            uncertain: false,
        };
        engine
            .mutate_message_queue(
                &thread.thread_id,
                ollie_core::QueueMutation::Add {
                    entry: desktop_entry,
                    front: false,
                },
            )
            .unwrap();

        let pushed_queue = loop {
            let frame = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                enc.recv_json::<WireFrame>(),
            )
            .await
            .expect("expected real-time QueueUpdated pushed from Desktop mutation")
            .unwrap();
            if let WireFrame::Event(ev) = frame {
                if let ControlEventPayload::QueueUpdated { queue } = ev.payload {
                    if queue.entries.iter().any(|e| e.request_id == "desk-1") {
                        break queue;
                    }
                }
            }
        };
        assert_eq!(pushed_queue.entries.last().unwrap().input.prompt, "queued from desktop");

        // Mobile mutation emits EngineEvent::QueueUpdated to Desktop event hub in real time
        let mut hub_rx = engine.event_hub().subscribe();
        let (rm_resp, _) = rpc(
            &mut enc,
            "q-rm-desk",
            RemoteRequestPayload::QueueRemove {
                thread_id: thread.thread_id.clone(),
                target_request_id: "desk-1".into(),
                expected_revision: pushed_queue.revision,
            },
        )
        .await;
        assert!(rm_resp.ok, "remove desk-1 failed: {:?}", rm_resp.error);

        let mut desktop_saw_sync = false;
        while let Ok(Ok((_, ev))) = tokio::time::timeout(
            std::time::Duration::from_millis(500),
            hub_rx.recv(),
        )
        .await
        {
            if let EngineEvent::QueueUpdated {
                thread_id, entries, ..
            } = ev
            {
                if thread_id == thread.thread_id
                    && !entries.iter().any(|e| e.request_id == "desk-1")
                {
                    desktop_saw_sync = true;
                    break;
                }
            }
        }
        assert!(desktop_saw_sync, "Desktop event hub must receive QueueUpdated from Mobile");

        svc.stop().unwrap();
    }

    #[tokio::test]
    async fn mobile_new_thread_first_message_updates_title_with_monotonic_cursors() {
        let Some(py) = ["python3", "python"].into_iter().find(|c| {
            std::process::Command::new(c)
                .arg("--version")
                .output()
                .is_ok_and(|o| o.status.success())
        }) else {
            return;
        };

        let (tmp, engine, svc) = setup_service();
        let script = tmp.path().join("mock_mobile_title_acp.py");
        std::fs::write(
            &script,
            r#"
import json, sys

def send(**obj):
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", **obj}) + "\n")
    sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    m = json.loads(line)
    mid = m.get("id")
    method = m.get("method")
    if method == "initialize":
        send(id=mid, result={"protocolVersion": 1, "agentCapabilities": {}})
    elif method == "session/new":
        send(id=mid, result={"sessionId": "mobile-title-sess"})
    elif method == "session/prompt":
        send(method="session/update", params={"sessionId": "mobile-title-sess", "update": {"sessionUpdate": "agent_message_chunk", "content": {"text": "收到"}}})
        send(id=mid, result={"stopReason": "end_turn"})
"#,
        )
        .unwrap();

        engine
            .upsert_custom_agent(ollie_core::CustomAgentConfig {
                agent_id: "mock-mobile-title".into(),
                display_name: "Mock Mobile Title".into(),
                command: vec![py.into(), script.to_string_lossy().into_owned()],
                protocol: ollie_core::AgentProtocolKind::Acp,
                env_allowlist: vec![],
                enabled: true,
                created_at: ollie_core::now_rfc3339(),
            })
            .unwrap();

        svc.start_on("127.0.0.1:0", false).await.unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        let (mut enc, _) = pair_phone(&svc, &phone_kp, None).await;

        async fn rpc_checked(
            enc: &mut EncryptedWsStream<TcpStream>,
            req_id: &str,
            payload: RemoteRequestPayload,
            last_cursor: &mut u64,
        ) -> (ControlResponse, Vec<ControlEventPayload>) {
            enc.send_json(&WireFrame::Request(ControlRequest::new(req_id, payload)))
                .await
                .unwrap();
            let mut events = Vec::new();
            loop {
                let frame = tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    enc.recv_json::<WireFrame>(),
                )
                .await
                .expect("timed out waiting for rpc response")
                .unwrap();
                match frame {
                    WireFrame::Response(r) if r.request_id == req_id => return (r, events),
                    WireFrame::Event(ev) => {
                        assert!(
                            ev.cursor > *last_cursor,
                            "event cursor must stay strictly monotonic (prev={}, got={}, payload={:?})",
                            *last_cursor,
                            ev.cursor,
                            ev.payload
                        );
                        *last_cursor = ev.cursor;
                        events.push(ev.payload);
                    }
                    _ => {}
                }
            }
        }

        let mut last_cursor = 0u64;

        // 1) Text first message on a newly created mobile direct chat updates title
        let (create_resp, _) = rpc_checked(
            &mut enc,
            "create-text-thread",
            RemoteRequestPayload::ThreadsCreate {
                project_id: None,
                title: None,
                agent_id: Some("mock-mobile-title".into()),
                model_id: None,
            },
            &mut last_cursor,
        )
        .await;
        assert!(create_resp.ok, "{:?}", create_resp.error);
        let created: ThreadRecord = serde_json::from_value(create_resp.result.unwrap()).unwrap();
        assert_eq!(created.title, "New Chat");

        let (send_resp, mut events) = rpc_checked(
            &mut enc,
            "send-first-text",
            RemoteRequestPayload::MessagesSend {
                thread_id: created.thread_id.clone(),
                prompt: "帮我排查手机端新建会话标题不更新的问题。更多细节".into(),
                attachments: Vec::new(),
                expected_history_epoch: Some(created.history_epoch),
                expected_queue_revision: None,
                execution_mode: Some(created.execution_mode),
            },
            &mut last_cursor,
        )
        .await;
        assert!(send_resp.ok, "{:?}", send_resp.error);

        let expected_title = "帮我排查手机端新建会话标题不更新的问题";
        let mut saw_title_update = false;
        let mut saw_finished = false;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
        for ev in events.drain(..) {
            match ev {
                ControlEventPayload::ThreadUpdated { thread }
                    if thread.thread_id == created.thread_id && thread.title == expected_title =>
                {
                    saw_title_update = true;
                }
                ControlEventPayload::TurnFinished { turn }
                    if turn.thread_id == created.thread_id =>
                {
                    saw_finished = true;
                }
                _ => {}
            }
        }
        while !(saw_title_update && saw_finished) {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let frame = tokio::time::timeout(remaining, enc.recv_json::<WireFrame>())
                .await
                .expect("timed out waiting for auto-title ThreadUpdated and TurnFinished")
                .unwrap();
            if let WireFrame::Event(ev) = frame {
                assert!(
                    ev.cursor > last_cursor,
                    "event cursor must stay strictly monotonic (prev={last_cursor}, got={}, payload={:?})",
                    ev.cursor,
                    ev.payload
                );
                last_cursor = ev.cursor;
                match ev.payload {
                    ControlEventPayload::ThreadUpdated { thread }
                        if thread.thread_id == created.thread_id
                            && thread.title == expected_title =>
                    {
                        saw_title_update = true;
                    }
                    ControlEventPayload::TurnFinished { turn }
                        if turn.thread_id == created.thread_id =>
                    {
                        saw_finished = true;
                    }
                    _ => {}
                }
            }
        }
        assert_eq!(
            engine.store_arc().get_thread(&created.thread_id).unwrap().title,
            expected_title
        );

        // 2) Image-only first message falls back to attachment filename instead of staying New Chat/New Thread
        let (create_img_resp, _) = rpc_checked(
            &mut enc,
            "create-img-thread",
            RemoteRequestPayload::ThreadsCreate {
                project_id: None,
                title: None,
                agent_id: Some("mock-mobile-title".into()),
                model_id: None,
            },
            &mut last_cursor,
        )
        .await;
        assert!(create_img_resp.ok, "{:?}", create_img_resp.error);
        let img_thread: ThreadRecord =
            serde_json::from_value(create_img_resp.result.unwrap()).unwrap();

        let valid_png: [u8; 24] = [
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H',
            b'D', b'R', 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        ];
        let (upload_resp, _) = rpc_checked(
            &mut enc,
            "upload-first-img",
            RemoteRequestPayload::AttachmentsUploadImage {
                filename: "mobile_shot.png".into(),
                data_b64: STANDARD.encode(valid_png),
            },
            &mut last_cursor,
        )
        .await;
        assert!(upload_resp.ok, "{:?}", upload_resp.error);
        let att: ollie_core::AttachmentRef =
            serde_json::from_value(upload_resp.result.unwrap()).unwrap();

        let (send_img_resp, mut img_events) = rpc_checked(
            &mut enc,
            "send-first-img",
            RemoteRequestPayload::MessagesSend {
                thread_id: img_thread.thread_id.clone(),
                prompt: String::new(),
                attachments: vec![att],
                expected_history_epoch: Some(img_thread.history_epoch),
                expected_queue_revision: None,
                execution_mode: Some(img_thread.execution_mode),
            },
            &mut last_cursor,
        )
        .await;
        assert!(send_img_resp.ok, "{:?}", send_img_resp.error);

        let mut saw_img_title = false;
        let mut saw_img_finished = false;
        let img_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
        for ev in img_events.drain(..) {
            match ev {
                ControlEventPayload::ThreadUpdated { thread }
                    if thread.thread_id == img_thread.thread_id
                        && thread.title == "mobile_shot.png" =>
                {
                    saw_img_title = true;
                }
                ControlEventPayload::TurnFinished { turn }
                    if turn.thread_id == img_thread.thread_id =>
                {
                    saw_img_finished = true;
                }
                _ => {}
            }
        }
        while !(saw_img_title && saw_img_finished) {
            let remaining = img_deadline.saturating_duration_since(tokio::time::Instant::now());
            let frame = tokio::time::timeout(remaining, enc.recv_json::<WireFrame>())
                .await
                .expect("timed out waiting for image-only auto-title ThreadUpdated")
                .unwrap();
            if let WireFrame::Event(ev) = frame {
                assert!(
                    ev.cursor > last_cursor,
                    "event cursor must stay strictly monotonic (prev={last_cursor}, got={}, payload={:?})",
                    ev.cursor,
                    ev.payload
                );
                last_cursor = ev.cursor;
                match ev.payload {
                    ControlEventPayload::ThreadUpdated { thread }
                        if thread.thread_id == img_thread.thread_id
                            && thread.title == "mobile_shot.png" =>
                    {
                        saw_img_title = true;
                    }
                    ControlEventPayload::TurnFinished { turn }
                        if turn.thread_id == img_thread.thread_id =>
                    {
                        saw_img_finished = true;
                    }
                    _ => {}
                }
            }
        }
        assert_eq!(
            engine
                .store_arc()
                .get_thread(&img_thread.thread_id)
                .unwrap()
                .title,
            "mobile_shot.png"
        );

        svc.stop().unwrap();
    }

    #[tokio::test]
    async fn apply_recovery_rejects_mismatched_stamp_thread_id() {
        let (_tmp, engine, svc) = setup_service();
        let thread_a = engine
            .create_thread(CreateThreadInput {
                project_id: None,
                title: Some("Thread A".into()),
                agent_id: Some("codex".into()),
                model_id: None,
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: None,
            })
            .unwrap();
        let thread_b = engine
            .create_thread(CreateThreadInput {
                project_id: None,
                title: Some("Thread B".into()),
                agent_id: Some("codex".into()),
                model_id: None,
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: None,
            })
            .unwrap();

        svc.start_on("127.0.0.1:0", false).await.unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        let (mut enc, _) = pair_phone(&svc, &phone_kp, None).await;

        let mismatched_stamp = serde_json::to_value(RecoveryStamp {
            thread_id: thread_b.thread_id.clone(),
            target: RecoveryTarget::Turn { seq: 1 },
            trees: None,
            revision: "rev-1".into(),
        })
        .unwrap();

        enc.send_json(&WireFrame::Request(ControlRequest::new(
            "req-recovery-mismatch",
            RemoteRequestPayload::WorkspaceApplyRecovery {
                thread_id: thread_a.thread_id.clone(),
                stamp: mismatched_stamp,
            },
        )))
        .await
        .unwrap();

        let resp = loop {
            if let WireFrame::Response(r) = enc.recv_json::<WireFrame>().await.unwrap() {
                break r;
            }
        };
        assert!(!resp.ok);
        let err = resp.error.unwrap();
        assert_eq!(err.code, RemoteErrorCode::InvalidInput);
        assert!(err.message.contains("thread_id mismatch"));

        // Low #6: duplicate idempotent retry of a failed request replays the recorded failure
        // error instead of returning DeliveryUnknown.
        let mismatched_stamp_retry = serde_json::to_value(RecoveryStamp {
            thread_id: thread_b.thread_id.clone(),
            target: RecoveryTarget::Turn { seq: 1 },
            trees: None,
            revision: "rev-1".into(),
        })
        .unwrap();
        enc.send_json(&WireFrame::Request(ControlRequest::new(
            "req-recovery-mismatch",
            RemoteRequestPayload::WorkspaceApplyRecovery {
                thread_id: thread_a.thread_id.clone(),
                stamp: mismatched_stamp_retry,
            },
        )))
        .await
        .unwrap();
        let retry_resp = loop {
            if let WireFrame::Response(r) = enc.recv_json::<WireFrame>().await.unwrap() {
                break r;
            }
        };
        assert!(!retry_resp.ok);
        let retry_err = retry_resp.error.unwrap();
        assert_eq!(retry_err.code, RemoteErrorCode::InvalidInput);
        assert!(retry_err.message.contains("thread_id mismatch"));

        svc.stop().unwrap();
    }

    #[tokio::test]
    async fn read_capability_false_denies_all_read_rpcs_and_suppresses_read_events() {
        use ollie_core::{ApprovalRequest, ApprovalStatus, RiskLevel};

        let (_tmp, engine, svc) = setup_service();
        let thread = engine
            .create_thread(CreateThreadInput {
                project_id: None,
                title: Some("Read Gate Thread".into()),
                agent_id: Some("codex".into()),
                model_id: None,
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: None,
            })
            .unwrap();

        svc.start_on("127.0.0.1:0", false).await.unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        let no_read_caps = DeviceCapabilities {
            read: false,
            approve_once: true,
            ..DeviceCapabilities::default()
        };
        let (mut enc, _) =
            pair_phone_with_caps(&svc, &phone_kp, None, Some(no_read_caps)).await;

        let epoch = engine.event_hub().server_epoch().to_owned();
        let read_rpcs = [
            ("r-proj", RemoteRequestPayload::ProjectsList),
            (
                "r-threads",
                RemoteRequestPayload::ThreadsList {
                    project_id: None,
                    include_archived: false,
                },
            ),
            (
                "r-turns",
                RemoteRequestPayload::TurnsPage {
                    thread_id: thread.thread_id.clone(),
                    before_seq: None,
                    limit: Some(10),
                },
            ),
            (
                "r-queue",
                RemoteRequestPayload::QueueList {
                    thread_id: thread.thread_id.clone(),
                },
            ),
            (
                "r-diff",
                RemoteRequestPayload::WorkspaceDiff {
                    thread_id: thread.thread_id.clone(),
                },
            ),
            (
                "r-resume",
                RemoteRequestPayload::SessionResume {
                    server_epoch: epoch,
                    last_cursor: 0,
                    auth_version: 1,
                },
            ),
            (
                "r-proto-list",
                RemoteRequestPayload::PrototypesList {
                    thread_id: thread.thread_id.clone(),
                },
            ),
            (
                "r-proto-get",
                RemoteRequestPayload::PrototypesGet {
                    thread_id: thread.thread_id.clone(),
                    prototype_id: "proto-1".into(),
                    version: 1,
                },
            ),
        ];

        for (id, payload) in read_rpcs {
            enc.send_json(&WireFrame::Request(ControlRequest::new(id, payload)))
                .await
                .unwrap();
            let resp = loop {
                if let WireFrame::Response(r) = enc.recv_json::<WireFrame>().await.unwrap() {
                    break r;
                }
            };
            assert!(!resp.ok, "{id} must be rejected when read=false");
            assert_eq!(resp.error.unwrap().code, RemoteErrorCode::Forbidden);
        }

        // Emit read-gated TurnDelta followed by approval-gated ApprovalRequested.
        // Only ApprovalRequested must arrive on the socket!
        engine.emit(EngineEvent::TurnDelta {
            thread_id: thread.thread_id.clone(),
            turn_id: "turn-hidden".into(),
            text_delta: Some("secret delta".into()),
            reasoning_delta: None,
        });
        engine.emit(EngineEvent::ApprovalRequested {
            approval: ApprovalRequest {
                approval_id: "apr-no-read".into(),
                short_code: "AP-99".into(),
                thread_id: thread.thread_id.clone(),
                turn_id: "turn-hidden".into(),
                agent_id: "codex".into(),
                tool_name: "shell".into(),
                target_summary: "echo hi".into(),
                risk_level: RiskLevel::Low,
                detail: serde_json::json!({}),
                status: ApprovalStatus::Pending,
                created_at: now_rfc3339(),
                decided_at: None,
            },
        });

        let frame = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            enc.recv_json::<WireFrame>(),
        )
        .await
        .expect("expected ApprovalRequested event")
        .unwrap();
        match frame {
            WireFrame::Event(ev) => match ev.payload {
                ControlEventPayload::ApprovalRequested { approval } => {
                    assert_eq!(approval.approval_id, "apr-no-read");
                }
                other => panic!("read-gated event leaked to read=false device: {other:?}"),
            },
            other => panic!("unexpected frame: {other:?}"),
        }

        svc.stop().unwrap();
    }

    #[tokio::test]
    async fn shutdown_preserves_persisted_enabled_while_stop_disables_it() {
        let (_tmp, engine, svc) = setup_service();
        svc.start_on("127.0.0.1:0", false).await.unwrap();
        assert!(svc.status().unwrap().listening);
        assert!(engine
            .store_arc()
            .get_remote_control_settings()
            .unwrap()
            .enabled);

        // App exit shutdown() stops listener WITHOUT disabling persisted settings.enabled.
        svc.shutdown().unwrap();
        assert!(!svc.status().unwrap().listening);
        assert!(
            engine
                .store_arc()
                .get_remote_control_settings()
                .unwrap()
                .enabled,
            "shutdown() must preserve settings.enabled = true across desktop restarts"
        );

        // Explicit user stop() disables persisted settings.enabled.
        svc.start_on("127.0.0.1:0", false).await.unwrap();
        svc.stop().unwrap();
        assert!(!svc.status().unwrap().listening);
        assert!(
            !engine
                .store_arc()
                .get_remote_control_settings()
                .unwrap()
                .enabled,
            "stop() must persist settings.enabled = false"
        );
    }

    #[tokio::test]
    async fn concurrent_start_on_serializes_cleanly_without_duplicate_bind() {
        let (_tmp, _engine, svc) = setup_service();
        let svc_a = Arc::clone(&svc);
        let svc_b = Arc::clone(&svc);
        let (res_a, res_b) = tokio::join!(
            svc_a.start_on("127.0.0.1:0", false),
            svc_b.start_on("127.0.0.1:0", false)
        );
        let st_a = res_a.unwrap();
        let st_b = res_b.unwrap();
        assert!(st_a.listening && st_b.listening);
        assert_eq!(st_a.lan_endpoints, st_b.lan_endpoints);
        svc.stop().unwrap();
    }

    #[tokio::test]
    async fn thread_delete_guard_blocks_remote_delete_when_workbench_busy() {
        let (_tmp, engine, svc) = setup_service();
        let thread = engine
            .create_thread(CreateThreadInput {
                project_id: None,
                title: Some("Busy Workbench Thread".into()),
                agent_id: Some("codex".into()),
                model_id: None,
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: None,
            })
            .unwrap();

        svc.set_thread_delete_guard(Arc::new(|_tid, _keep| {
            Box::pin(async {
                Err(OllieError::InvalidInput(
                    "Close active terminals and stop workbench tasks before deleting.".into(),
                ))
            })
        }));

        svc.start_on("127.0.0.1:0", false).await.unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        let (mut enc, _) = pair_phone(&svc, &phone_kp, None).await;

        enc.send_json(&WireFrame::Request(ControlRequest::new(
            "req-del-busy",
            RemoteRequestPayload::ThreadsDelete {
                thread_id: thread.thread_id.clone(),
                keep_workspaces: true,
            },
        )))
        .await
        .unwrap();
        let resp = loop {
            if let WireFrame::Response(r) = enc.recv_json::<WireFrame>().await.unwrap() {
                break r;
            }
        };
        assert!(!resp.ok);
        assert_eq!(resp.error.unwrap().code, RemoteErrorCode::InvalidInput);
        // Thread must still exist in SQLite!
        assert!(engine.store_arc().get_thread(&thread.thread_id).is_ok());

        svc.stop().unwrap();
    }

    #[tokio::test]
    async fn global_invite_failure_cap_invalidates_invite_and_caps_pending_requests() {
        let (_tmp, _engine, svc) = setup_service();
        svc.start_on("127.0.0.1:0", false).await.unwrap();
        let _invite = svc.create_pairing_invite().unwrap();
        assert!(svc.status().unwrap().active_invite.is_some());

        // Simulate failures across multiple IPs hitting INVITE_MAX_TOTAL_FAILURES (10).
        for i in 0..INVITE_MAX_TOTAL_FAILURES {
            svc.record_pin_failure(&format!("192.168.1.{}", 10 + i));
        }
        assert!(
            svc.status().unwrap().active_invite.is_none(),
            "active invite must be invalidated after INVITE_MAX_TOTAL_FAILURES across IPs"
        );
        svc.stop().unwrap();
    }

    #[tokio::test]
    async fn ssh_status_and_deleted_project_events_are_scoped_to_authorized_projects() {
        let (tmp, engine, svc) = setup_service();
        let dir_a = tmp.path().join("ssh-a");
        let dir_b = tmp.path().join("ssh-b");
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();

        let proj_a = engine
            .store_arc()
            .create_project(
                CreateProjectInput {
                    name: "SSH-Allowed".into(),
                    repo_root_path: dir_a.to_string_lossy().into_owned(),
                    default_agent_id: Some("codex".into()),
                    default_model_id: None,
                    default_reasoning_effort: None,
                    default_inference_speed: None,
                    default_execution_mode: Some(AgentExecutionMode::Supervised),
                    max_execution_mode: None,
                    worktree_policy: Some(WorktreePolicy::default()),
                    ssh: Some(ollie_core::SshBinding {
                        mcp_servers: vec![],
                        proxy: None,
                        target: ollie_core::SshTarget {
                            host: "allowed-box".into(),
                            user: Some("user".into()),
                            port: None,
                        },
                        identity: "user@allowed-box".into(),
                        address: "user@allowed-box".into(),
                    }),
                    system_prompt: None,
                },
                false,
                None,
            )
            .unwrap();
        let proj_b = engine
            .store_arc()
            .create_project(
                CreateProjectInput {
                    name: "SSH-Blocked".into(),
                    repo_root_path: dir_b.to_string_lossy().into_owned(),
                    default_agent_id: Some("codex".into()),
                    default_model_id: None,
                    default_reasoning_effort: None,
                    default_inference_speed: None,
                    default_execution_mode: Some(AgentExecutionMode::Supervised),
                    max_execution_mode: None,
                    worktree_policy: Some(WorktreePolicy::default()),
                    ssh: Some(ollie_core::SshBinding {
                        mcp_servers: vec![],
                        proxy: None,
                        target: ollie_core::SshTarget {
                            host: "secret-box".into(),
                            user: Some("user".into()),
                            port: None,
                        },
                        identity: "user@secret-box".into(),
                        address: "user@secret-box".into(),
                    }),
                    system_prompt: None,
                },
                false,
                None,
            )
            .unwrap();

        svc.start_on("127.0.0.1:0", false).await.unwrap();
        let scope = DeviceScope {
            all_local_projects: false,
            all_online_ssh_projects: false,
            project_ids: vec![proj_a.project_id.clone()],
            excluded_project_ids: vec![proj_b.project_id.clone()],
            allow_direct_chats: false,
        };
        let phone_kp = StaticKeypair::generate().unwrap();
        let (mut enc, _) = pair_phone(&svc, &phone_kp, Some(scope)).await;

        // Emit out-of-scope SshStatusChanged & ProjectDeleted, followed by in-scope SshStatusChanged.
        engine.emit(EngineEvent::SshStatusChanged {
            identity: "user@secret-box".into(),
            connected: true,
            agents: vec![],
        });
        engine.emit(EngineEvent::ProjectDeleted {
            project_id: proj_b.project_id.clone(),
        });
        engine.emit(EngineEvent::SshStatusChanged {
            identity: "user@allowed-box".into(),
            connected: true,
            agents: vec![],
        });

        let frame = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            enc.recv_json::<WireFrame>(),
        )
        .await
        .expect("expected in-scope SshStatusChanged")
        .unwrap();
        match frame {
            WireFrame::Event(ev) => match ev.payload {
                ControlEventPayload::SshStatusChanged { identity, .. } => {
                    assert_eq!(identity, "user@allowed-box");
                }
                other => panic!("unexpected out-of-scope event leaked: {other:?}"),
            },
            other => panic!("unexpected frame: {other:?}"),
        }

        svc.stop().unwrap();
    }
}
