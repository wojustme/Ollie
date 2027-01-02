//! Rust LAN Remote Control Client for Ollie Mobile (iOS & Android).
//!
//! Responsibilities:
//! - Multi-NIC LAN endpoint probing from scanned QR codes
//! - Noise IK E2EE handshake against a pinned Desktop `OllieHostRef` public key (zero CA certs)
//! - Connection generation tracking + two-layer `linkReady` / `controlReady` state machine
//! - Single-instance exponential-backoff reconnect supervisor with DHCP/mDNS endpoint rebinding
//! - Encrypted Ping/Pong zombie-socket detection + instant foreground wake (`resume_connection`)
//! - Multiplexed RPC requests and live `SequencedControlEvent` forwarding

use ollie_control_protocol::mdns::{
    discover_lan_hosts, is_valid_lan_endpoint, DiscoveredLanHost, MAX_DISCOVERY_ENDPOINTS,
};
use ollie_control_protocol::ws::{connect_ws, EncryptedWsStream};
use ollie_control_protocol::{
    decode_pubkey_b64, parse_pairing_qr_uri, pubkey_short_tag, ControlRequest, ControlResponse,
    HandshakeClientPayload, HandshakeServerPayload, MobilePlatform, NoiseInitiator, OllieHostRef,
    RemoteError, RemoteErrorCode, RemoteRequestPayload, SequencedControlEvent, StaticKeypair,
    WireFrame, PROTOCOL_VERSION,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, watch, Notify};

pub type EventSink = Arc<dyn Fn(SequencedControlEvent) + Send + Sync>;
pub type StateSink = Arc<dyn Fn(MobileConnectionState) + Send + Sync>;
pub type PinnedHostStoreSink = Arc<dyn Fn(Option<PinnedHostTarget>) + Send + Sync>;

const MAX_SAVED_ENDPOINTS: usize = MAX_DISCOVERY_ENDPOINTS;
const MAX_HANDSHAKE_REPLY_BYTES: usize = 8 * 1024;

/// Persisted Desktop host identity + candidate LAN endpoints for automatic reconnects across
/// iOS background drops and cold app restarts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedHostTarget {
    pub host: OllieHostRef,
    pub endpoints: Vec<String>,
}

/// Tunable heartbeat, probe, and reconnect backoff timings (overridable in unit tests).
#[derive(Debug, Clone, Copy)]
pub struct ClientResilienceConfig {
    pub ping_interval: Duration,
    pub pong_deadline: Duration,
    pub resume_probe_deadline: Duration,
    pub write_timeout: Duration,
    pub initial_backoff: Duration,
    pub max_backoff: Duration,
    pub max_auto_reconnect_attempts: u32,
}

impl Default for ClientResilienceConfig {
    fn default() -> Self {
        Self {
            ping_interval: Duration::from_secs(10),
            pong_deadline: Duration::from_secs(5),
            resume_probe_deadline: Duration::from_millis(3000),
            write_timeout: Duration::from_secs(10),
            initial_backoff: Duration::from_millis(250),
            max_backoff: Duration::from_secs(5),
            max_auto_reconnect_attempts: 2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MobileLinkPhase {
    Unpaired,
    PairingPending,
    Connecting,
    Resyncing,
    Ready,
    Offline,
    Revoked,
}

/// Observable two-layer connection state mirrored into the Mobile WebView.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileConnectionState {
    pub phase: MobileLinkPhase,
    pub link_ready: bool,
    pub control_ready: bool,
    pub connection_generation: u64,
    pub host: Option<OllieHostRef>,
    pub device_id: Option<String>,
    pub active_endpoint: Option<String>,
    pub server_epoch: Option<String>,
    pub last_cursor: u64,
    #[serde(default)]
    pub latency_ms: Option<u32>,
    #[serde(default)]
    pub reconnecting: bool,
    #[serde(default)]
    pub reconnect_attempt: u32,
    pub sas_code: Option<String>,
    pub last_error: Option<RemoteError>,
}

impl Default for MobileConnectionState {
    fn default() -> Self {
        Self {
            phase: MobileLinkPhase::Unpaired,
            link_ready: false,
            control_ready: false,
            connection_generation: 0,
            host: None,
            device_id: None,
            active_endpoint: None,
            server_epoch: None,
            last_cursor: 0,
            latency_ms: None,
            reconnecting: false,
            reconnect_attempt: 0,
            sas_code: None,
            last_error: None,
        }
    }
}

struct ActiveTransport {
    generation: u64,
    outbound_tx: mpsc::Sender<WireFrame>,
    probe_tx: mpsc::Sender<oneshot::Sender<bool>>,
    pending_rpcs: Arc<Mutex<HashMap<String, oneshot::Sender<ControlResponse>>>>,
    close_tx: watch::Sender<bool>,
}

#[derive(Default)]
struct ReconnectControl {
    pinned: Option<PinnedHostTarget>,
    user_disconnected: bool,
    supervisor_running: bool,
    supervisor_epoch: u64,
}

fn merge_endpoints(
    active: Option<&str>,
    primary: &[String],
    secondary: &[String],
) -> Vec<String> {
    let mut out = Vec::new();
    let mut push_unique = |raw: &str| {
        let trimmed = raw.trim();
        if !trimmed.is_empty()
            && is_valid_lan_endpoint(trimmed)
            && out.len() < MAX_SAVED_ENDPOINTS
            && !out.iter().any(|e| e == trimmed)
        {
            out.push(trimmed.to_owned());
        }
    };
    if let Some(ep) = active {
        push_unique(ep);
    }
    for ep in primary {
        push_unique(ep);
    }
    for ep in secondary {
        push_unique(ep);
    }
    out
}

async fn wait_for_gen_superseded(gen_rx: &mut watch::Receiver<u64>, gen: u64) {
    let _ = gen_rx.wait_for(|&current| current != gen).await;
}

fn backoff_delay(attempt: u32, initial: Duration, max: Duration) -> Duration {
    let shift = attempt.min(5);
    let factor = 1u32 << shift;
    let base = initial.saturating_mul(factor).min(max);
    let base_ms = base.as_millis() as u64;
    if base_ms <= 20 {
        return base;
    }
    // Lightweight +-12% jitter without requiring extra RNG crates.
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let pct = 88u64 + u64::from(nanos % 25); // 88%..=112%
    let jittered = (base_ms.saturating_mul(pct) / 100).clamp(20, max.as_millis().max(20) as u64);
    Duration::from_millis(jittered)
}

/// Thread-safe mobile LAN control client managed by the thin Tauri v2 shell.
pub struct LanControlClient {
    device_keypair: StaticKeypair,
    platform: MobilePlatform,
    display_name: String,
    config: ClientResilienceConfig,
    state: Mutex<MobileConnectionState>,
    active: Mutex<Option<ActiveTransport>>,
    reconnect: Mutex<ReconnectControl>,
    generation_tx: watch::Sender<u64>,
    resync_nonce: AtomicU64,
    reconnect_wake: Arc<Notify>,
    immediate_reconnect: AtomicBool,
    on_event: EventSink,
    on_state: StateSink,
    on_pinned_change: PinnedHostStoreSink,
}

impl LanControlClient {
    pub fn new(
        device_keypair: StaticKeypair,
        platform: MobilePlatform,
        display_name: String,
        on_event: EventSink,
        on_state: StateSink,
    ) -> Arc<Self> {
        Self::with_options(
            device_keypair,
            platform,
            display_name,
            ClientResilienceConfig::default(),
            on_event,
            on_state,
            Arc::new(|_| {}),
        )
    }

    pub fn with_pinned_store(
        device_keypair: StaticKeypair,
        platform: MobilePlatform,
        display_name: String,
        on_event: EventSink,
        on_state: StateSink,
        on_pinned_change: PinnedHostStoreSink,
    ) -> Arc<Self> {
        Self::with_options(
            device_keypair,
            platform,
            display_name,
            ClientResilienceConfig::default(),
            on_event,
            on_state,
            on_pinned_change,
        )
    }

    pub fn with_options(
        device_keypair: StaticKeypair,
        platform: MobilePlatform,
        display_name: String,
        config: ClientResilienceConfig,
        on_event: EventSink,
        on_state: StateSink,
        on_pinned_change: PinnedHostStoreSink,
    ) -> Arc<Self> {
        let (generation_tx, _) = watch::channel(0u64);
        Arc::new(Self {
            device_keypair,
            platform,
            display_name,
            config,
            state: Mutex::new(MobileConnectionState::default()),
            active: Mutex::new(None),
            reconnect: Mutex::new(ReconnectControl::default()),
            generation_tx,
            resync_nonce: AtomicU64::new(0),
            reconnect_wake: Arc::new(Notify::new()),
            immediate_reconnect: AtomicBool::new(false),
            on_event,
            on_state,
            on_pinned_change,
        })
    }

    fn is_gen_still_active(&self, gen: u64) -> bool {
        let rc = self.reconnect.lock();
        let st = self.state.lock();
        !rc.user_disconnected && st.connection_generation == gen
    }

    pub fn device_fingerprint(&self) -> String {
        self.device_keypair.fingerprint()
    }

    pub fn state(&self) -> MobileConnectionState {
        self.state.lock().clone()
    }

    fn update_state(&self, mutate: impl FnOnce(&mut MobileConnectionState)) {
        let snap = {
            let mut st = self.state.lock();
            mutate(&mut st);
            st.clone()
        };
        (self.on_state)(snap);
    }

    fn save_pinned_target(
        &self,
        host: OllieHostRef,
        active_endpoint: Option<&str>,
        extra_endpoints: &[String],
    ) {
        let target = {
            let mut rc = self.reconnect.lock();
            let existing = rc
                .pinned
                .as_ref()
                .filter(|p| p.host.host_pubkey_b64 == host.host_pubkey_b64)
                .map(|p| p.endpoints.as_slice())
                .unwrap_or(&[]);
            let endpoints = merge_endpoints(active_endpoint, extra_endpoints, existing);
            let target = PinnedHostTarget { host, endpoints };
            rc.pinned = Some(target.clone());
            target
        };
        (self.on_pinned_change)(Some(target));
    }

    fn clear_pinned_target_on_revoke(&self) {
        {
            let mut rc = self.reconnect.lock();
            rc.pinned = None;
            rc.supervisor_epoch = rc.supervisor_epoch.wrapping_add(1);
            rc.supervisor_running = false;
        }
        self.reconnect_wake.notify_waiters();
        (self.on_pinned_change)(None);
    }

    fn stop_supervisor_only(&self) {
        {
            let mut rc = self.reconnect.lock();
            rc.supervisor_epoch = rc.supervisor_epoch.wrapping_add(1);
            rc.supervisor_running = false;
        }
        self.immediate_reconnect.store(false, Ordering::SeqCst);
        self.reconnect_wake.notify_waiters();
    }

    fn close_active_transport(&self) {
        if let Some(active) = self.active.lock().take() {
            let _ = active.close_tx.send(true);
        }
    }

    /// Restore a previously persisted paired host on cold app launch and immediately kick off
    /// the background auto-reconnect supervisor.
    pub fn restore_pinned_host(self: &Arc<Self>, target: PinnedHostTarget) {
        if target.endpoints.is_empty() {
            return;
        }
        {
            let mut rc = self.reconnect.lock();
            if rc.user_disconnected {
                return;
            }
            rc.pinned = Some(target.clone());
        }
        let should_start = {
            let mut st = self.state.lock();
            if matches!(
                st.phase,
                MobileLinkPhase::Unpaired | MobileLinkPhase::Offline
            ) && !st.link_ready
            {
                st.phase = MobileLinkPhase::Offline;
                st.host = Some(target.host);
                st.active_endpoint = target.endpoints.first().cloned();
                st.reconnecting = true;
                st.reconnect_attempt = 0;
                true
            } else {
                false
            }
        };
        if should_start {
            (self.on_state)(self.state());
            self.immediate_reconnect.store(true, Ordering::SeqCst);
            self.ensure_supervisor_running();
            self.reconnect_wake.notify_waiters();
        }
    }

    /// Single-instance automatic reconnect supervisor with exponential backoff (`250ms -> 500ms
    /// -> 1s -> 2s -> 4s`, capped at `5s`) and automatic mDNS endpoint rediscovery on DHCP/port drift.
    fn ensure_supervisor_running(self: &Arc<Self>) {
        let epoch = {
            let mut rc = self.reconnect.lock();
            if rc.user_disconnected || rc.pinned.is_none() || rc.supervisor_running {
                return;
            }
            let st = self.state.lock();
            if st.link_ready
                || matches!(
                    st.phase,
                    MobileLinkPhase::Revoked
                        | MobileLinkPhase::Unpaired
                        | MobileLinkPhase::PairingPending
                )
            {
                return;
            }
            drop(st);
            rc.supervisor_running = true;
            rc.supervisor_epoch = rc.supervisor_epoch.wrapping_add(1);
            rc.supervisor_epoch
        };

        let client = Arc::clone(self);
        tokio::spawn(async move {
            let mut attempt: u32 = 0;
            loop {
                if attempt >= client.config.max_auto_reconnect_attempts {
                    break;
                }
                // Verify stop conditions before sleeping.
                {
                    let rc = client.reconnect.lock();
                    let st = client.state.lock();
                    if rc.user_disconnected
                        || rc.pinned.is_none()
                        || rc.supervisor_epoch != epoch
                        || st.link_ready
                        || matches!(
                            st.phase,
                            MobileLinkPhase::Revoked
                                | MobileLinkPhase::Unpaired
                                | MobileLinkPhase::PairingPending
                        )
                    {
                        break;
                    }
                }

                client.update_state(|st| {
                    if !st.link_ready
                        && !matches!(
                            st.phase,
                            MobileLinkPhase::Revoked
                                | MobileLinkPhase::Unpaired
                                | MobileLinkPhase::PairingPending
                        )
                    {
                        st.reconnecting = true;
                        st.reconnect_attempt = attempt.saturating_add(1);
                    }
                });

                if !client.immediate_reconnect.swap(false, Ordering::SeqCst) {
                    let delay = backoff_delay(
                        attempt,
                        client.config.initial_backoff,
                        client.config.max_backoff,
                    );
                    tokio::select! {
                        _ = tokio::time::sleep(delay) => {}
                        _ = client.reconnect_wake.notified() => {
                            client.immediate_reconnect.store(false, Ordering::SeqCst);
                        }
                    }
                }

                // Re-check stop conditions after waking from backoff.
                let target = {
                    let rc = client.reconnect.lock();
                    let st = client.state.lock();
                    if rc.user_disconnected
                        || rc.supervisor_epoch != epoch
                        || st.link_ready
                        || matches!(
                            st.phase,
                            MobileLinkPhase::Revoked
                                | MobileLinkPhase::Unpaired
                                | MobileLinkPhase::PairingPending
                        )
                    {
                        break;
                    }
                    match rc.pinned.clone() {
                        Some(t) => t,
                        None => break,
                    }
                };

                // Run targeted mDNS discovery starting on the second attempt (index 1)
                // to recover quickly from DHCP IP drift or Desktop port change without looping.
                let allow_mdns = attempt >= 1;
                match client
                    .connect_pinned_internal(
                        target.host,
                        &target.endpoints,
                        allow_mdns,
                        true,
                        attempt.saturating_add(1),
                    )
                    .await
                {
                    Ok(_) => {
                        break;
                    }
                    Err(err)
                        if matches!(
                            err.code,
                            RemoteErrorCode::Unauthorized
                                | RemoteErrorCode::IdentityChanged
                                | RemoteErrorCode::Forbidden
                                | RemoteErrorCode::InvalidInput
                        ) =>
                    {
                        // Non-retryable auth/identity failure: never retry.
                        break;
                    }
                    Err(_) => {
                        attempt = attempt.saturating_add(1);
                    }
                }
            }

            let mut rc = client.reconnect.lock();
            if rc.supervisor_epoch == epoch {
                rc.supervisor_running = false;
            }
            let still_reconnecting = rc.supervisor_running;
            drop(rc);
            if !still_reconnecting {
                client.update_state(|st| {
                    if st.reconnecting {
                        st.reconnecting = false;
                        if st.link_ready || st.phase == MobileLinkPhase::Revoked {
                            st.reconnect_attempt = 0;
                        }
                    }
                });
            }
        });
    }

    /// Wake a sleeping reconnect backoff immediately OR probe an active socket with a tight
    /// `<=1.5s` Pong deadline to catch iOS sleep-frozen zombie sockets right on app foreground.
    pub async fn resume_connection(self: &Arc<Self>) -> MobileConnectionState {
        {
            let rc = self.reconnect.lock();
            let st = self.state.lock();
            if rc.user_disconnected
                || matches!(
                    st.phase,
                    MobileLinkPhase::Revoked
                        | MobileLinkPhase::Unpaired
                        | MobileLinkPhase::PairingPending
                )
            {
                return st.clone();
            }
        }

        let probe_tx = self.active.lock().as_ref().map(|a| a.probe_tx.clone());
        if let Some(tx) = probe_tx {
            let (reply_tx, reply_rx) = oneshot::channel();
            if tx.send(reply_tx).await.is_ok() {
                let wait = self.config.resume_probe_deadline + Duration::from_millis(500);
                if matches!(tokio::time::timeout(wait, reply_rx).await, Ok(Ok(true))) {
                    return self.state();
                }
            }
            // Probe failed or timed out: the session loop has already broken out (or is closing).
        }

        // Not connected or zombie just closed -> wake supervisor with zero backoff delay!
        let has_pinned = {
            let rc = self.reconnect.lock();
            !rc.user_disconnected && rc.pinned.is_some()
        };
        if has_pinned {
            self.immediate_reconnect.store(true, Ordering::SeqCst);
            self.ensure_supervisor_running();
            self.reconnect_wake.notify_waiters();
        }
        self.state()
    }

    /// Concurrently connect to candidate LAN `IP:Port` endpoints and return the first live stream
    /// without wasting a second TCP round-trip or creating spurious probe connections on Desktop.
    pub async fn connect_best_endpoint(endpoints: &[String]) -> Option<(String, TcpStream)> {
        Self::connect_best_endpoint_with_timeout(endpoints, Duration::from_millis(3000))
            .await
            .ok()
    }

    async fn connect_best_endpoint_with_timeout(
        endpoints: &[String],
        per_attempt_timeout: Duration,
    ) -> Result<(String, TcpStream), String> {
        let validated = merge_endpoints(None, endpoints, &[]);
        if validated.is_empty() {
            return Err("No valid private LAN endpoints to connect".to_owned());
        }
        let mut set = tokio::task::JoinSet::new();
        for ep in validated {
            set.spawn(async move {
                match tokio::time::timeout(per_attempt_timeout, TcpStream::connect(&ep)).await
                {
                    Ok(Ok(stream)) => {
                        let _ = stream.set_nodelay(true);
                        Ok((ep, stream))
                    }
                    Ok(Err(e)) => Err(format!("{ep} ({e})")),
                    Err(_) => Err(format!("{ep} (timeout)")),
                }
            });
        }
        let mut failures = Vec::new();
        while let Some(res) = set.join_next().await {
            match res {
                Ok(Ok(found)) => {
                    set.abort_all();
                    return Ok(found);
                }
                Ok(Err(msg)) => failures.push(msg),
                Err(join_err) => failures.push(join_err.to_string()),
            }
        }
        Err(failures.join(", "))
    }

    pub async fn discover_hosts(&self, timeout_ms: u64) -> Vec<DiscoveredLanHost> {
        discover_lan_hosts(Duration::from_millis(timeout_ms.clamp(300, 5000)), None).await
    }

    /// Pair via scanned `ollie://pair?...#s=...` QR URI (multi-NIC probe + Noise IK + SAS code).
    pub async fn pair_with_qr(
        self: &Arc<Self>,
        qr_uri: &str,
    ) -> Result<MobileConnectionState, RemoteError> {
        let normalized = crate::qr_scanner::extract_pairing_deep_link(qr_uri)
            .unwrap_or_else(|| qr_uri.trim().to_owned());
        let parsed = parse_pairing_qr_uri(&normalized).map_err(|e| RemoteError {
            code: RemoteErrorCode::InvalidInput,
            message: e.to_string(),
        })?;
        let host_pk = decode_pubkey_b64(&parsed.host_pubkey_b64).map_err(|e| RemoteError {
            code: RemoteErrorCode::InvalidInput,
            message: e.to_string(),
        })?;

        self.stop_supervisor_only();
        self.reconnect.lock().user_disconnected = false;

        self.update_state(|st| {
            st.phase = MobileLinkPhase::Connecting;
            st.reconnecting = false;
            st.reconnect_attempt = 0;
            st.last_error = None;
        });

        let mut candidate_endpoints = merge_endpoints(None, &parsed.lan_endpoints, &[]);

        // Give iOS enough headroom for the first-launch Local Network permission dialog while
        // still succeeding in ~10ms when the LAN route is already permitted.
        let mut connected = Self::connect_best_endpoint_with_timeout(
            &candidate_endpoints,
            Duration::from_millis(8000),
        )
        .await;

        // On iOS, the very first TCP connect can fail immediately with EHOSTUNREACH/EPERM
        // while the system Local Network alert is being presented; retry once after a brief pause
        // and also attempt targeted mDNS discovery in case the desktop IP changed.
        if connected.is_err() {
            tokio::time::sleep(Duration::from_millis(900)).await;
            let retry = Self::connect_best_endpoint_with_timeout(
                &candidate_endpoints,
                Duration::from_millis(4000),
            )
            .await;
            if retry.is_ok() {
                connected = retry;
            } else {
                let tag = pubkey_short_tag(&host_pk);
                let discovered =
                    discover_lan_hosts(Duration::from_millis(1200), Some(tag)).await;
                if let Some(matched) = discovered
                    .into_iter()
                    .find(|h| h.host_pubkey_b64 == parsed.host_pubkey_b64)
                {
                    let valid_mdns = merge_endpoints(None, &matched.endpoints, &[]);
                    candidate_endpoints = merge_endpoints(None, &valid_mdns, &candidate_endpoints);
                    if let Ok(found) = Self::connect_best_endpoint_with_timeout(
                        &valid_mdns,
                        Duration::from_millis(4000),
                    )
                    .await
                    {
                        connected = Ok(found);
                    }
                }
            }
        }

        let (endpoint, sock) = match connected {
            Ok(pair) => pair,
            Err(details) => {
                let err = RemoteError {
                    code: RemoteErrorCode::HostOffline,
                    message: format!(
                        "无法连接桌面局域网端点 ({details})。请确认手机与电脑在同一 Wi-Fi，且在 iPhone「设置 → 隐私与安全性 → 本地网络」中允许 OllieMobile。"
                    ),
                };
                self.update_state(|st| {
                    st.phase = MobileLinkPhase::Offline;
                    st.last_error = Some(err.clone());
                });
                return Err(err);
            }
        };

        self.start_pairing_on_stream(
            &endpoint,
            candidate_endpoints,
            sock,
            &parsed.host_pubkey_b64,
            Some(parsed.invite_id),
            Some(parsed.secret_b64),
            None,
        )
        .await
    }

    /// Pair via mDNS discovered host or manual `IP:Port` + Desktop's 6-digit dynamic PIN.
    pub async fn pair_with_pin(
        self: &Arc<Self>,
        endpoint: &str,
        host_pubkey_b64: &str,
        dynamic_pin: &str,
    ) -> Result<MobileConnectionState, RemoteError> {
        let trimmed = endpoint.trim();
        if !is_valid_lan_endpoint(trimmed) {
            return Err(RemoteError {
                code: RemoteErrorCode::InvalidInput,
                message: "Endpoint must be a valid private LAN IP:Port address".into(),
            });
        }
        self.stop_supervisor_only();
        self.reconnect.lock().user_disconnected = false;
        let sock = tokio::time::timeout(Duration::from_secs(5), TcpStream::connect(trimmed))
            .await
            .map_err(|_| RemoteError {
                code: RemoteErrorCode::HostOffline,
                message: format!("Timed out connecting to LAN host {trimmed}"),
            })?
            .map_err(|e| RemoteError {
                code: RemoteErrorCode::HostOffline,
                message: format!("Failed to reach LAN host {trimmed}: {e}"),
            })?;
        let _ = sock.set_nodelay(true);
        self.start_pairing_on_stream(
            trimmed,
            vec![trimmed.to_owned()],
            sock,
            host_pubkey_b64,
            None,
            None,
            Some(dynamic_pin.trim().to_owned()),
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn start_pairing_on_stream(
        self: &Arc<Self>,
        endpoint: &str,
        candidate_endpoints: Vec<String>,
        sock: TcpStream,
        host_pubkey_b64: &str,
        invite_id: Option<String>,
        secret_b64: Option<String>,
        dynamic_pin: Option<String>,
    ) -> Result<MobileConnectionState, RemoteError> {
        self.stop_supervisor_only();
        self.close_active_transport();
        self.reconnect.lock().user_disconnected = false;

        let host_pk = decode_pubkey_b64(host_pubkey_b64).map_err(|e| RemoteError {
            code: RemoteErrorCode::InvalidInput,
            message: e.to_string(),
        })?;

        let gen = {
            let mut st = self.state.lock();
            st.connection_generation += 1;
            st.phase = MobileLinkPhase::Connecting;
            st.link_ready = false;
            st.control_ready = false;
            st.latency_ms = None;
            st.reconnecting = false;
            st.reconnect_attempt = 0;
            st.last_error = None;
            st.connection_generation
        };
        self.generation_tx.send_replace(gen);
        let mut gen_rx = self.generation_tx.subscribe();
        (self.on_state)(self.state());

        let fail_connecting = |err: RemoteError| -> RemoteError {
            self.update_state(|st| {
                if st.connection_generation == gen {
                    st.phase = MobileLinkPhase::Offline;
                    st.last_error = Some(err.clone());
                }
            });
            err
        };

        let cancelled_err = || RemoteError {
            code: RemoteErrorCode::ConnectionReplaced,
            message: "Pairing cancelled".into(),
        };

        let mut ws = tokio::select! {
            _ = wait_for_gen_superseded(&mut gen_rx, gen) => return Err(cancelled_err()),
            res = tokio::time::timeout(self.config.write_timeout, connect_ws(sock, endpoint)) => {
                match res {
                    Ok(Ok(ws)) => ws,
                    Ok(Err(e)) => return Err(fail_connecting(RemoteError {
                        code: RemoteErrorCode::HostOffline,
                        message: e.to_string(),
                    })),
                    Err(_) => return Err(fail_connecting(RemoteError {
                        code: RemoteErrorCode::HostOffline,
                        message: "Timed out during WebSocket upgrade".into(),
                    })),
                }
            }
        };

        let hello_bytes = serde_json::to_vec(&HandshakeClientPayload::Pair {
            protocol_version: PROTOCOL_VERSION,
            invite_id,
            secret_b64,
            dynamic_pin,
            display_name: self.display_name.clone(),
            platform: self.platform,
        })
        .map_err(|e| {
            fail_connecting(RemoteError {
                code: RemoteErrorCode::Internal,
                message: e.to_string(),
            })
        })?;

        let mut init = NoiseInitiator::new(&self.device_keypair, host_pk).map_err(|e| {
            fail_connecting(RemoteError {
                code: RemoteErrorCode::Internal,
                message: e.to_string(),
            })
        })?;
        let msg1 = init.write_initial(&hello_bytes).map_err(|e| {
            fail_connecting(RemoteError {
                code: RemoteErrorCode::Internal,
                message: e.to_string(),
            })
        })?;
        tokio::select! {
            _ = wait_for_gen_superseded(&mut gen_rx, gen) => return Err(cancelled_err()),
            res = tokio::time::timeout(self.config.write_timeout, ws.write_binary(&msg1)) => {
                match res {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => return Err(fail_connecting(RemoteError {
                        code: RemoteErrorCode::HostOffline,
                        message: e.to_string(),
                    })),
                    Err(_) => return Err(fail_connecting(RemoteError {
                        code: RemoteErrorCode::HostOffline,
                        message: "Timed out writing Noise IK handshake message".into(),
                    })),
                }
            }
        }
        let msg2 = tokio::select! {
            _ = wait_for_gen_superseded(&mut gen_rx, gen) => return Err(cancelled_err()),
            res = tokio::time::timeout(self.config.write_timeout, ws.read_binary_limited(MAX_HANDSHAKE_REPLY_BYTES)) => {
                match res {
                    Ok(Ok(m)) => m,
                    Ok(Err(e)) => return Err(fail_connecting(RemoteError {
                        code: RemoteErrorCode::HostOffline,
                        message: e.to_string(),
                    })),
                    Err(_) => return Err(fail_connecting(RemoteError {
                        code: RemoteErrorCode::HostOffline,
                        message: "Timed out reading Desktop Noise IK reply".into(),
                    })),
                }
            }
        };
        let (transport, _) = init.finish(&msg2).map_err(|e| {
            fail_connecting(RemoteError {
                code: RemoteErrorCode::IdentityChanged,
                message: format!("Noise IK authentication failed (host key mismatch): {e}"),
            })
        })?;

        let sas_code = transport.sas_code().to_owned();
        let mut enc = EncryptedWsStream {
            ws,
            noise: transport,
        };

        let server_hello: HandshakeServerPayload = tokio::select! {
            _ = wait_for_gen_superseded(&mut gen_rx, gen) => return Err(cancelled_err()),
            res = tokio::time::timeout(self.config.write_timeout, enc.recv_json()) => {
                match res {
                    Ok(Ok(h)) => h,
                    Ok(Err(e)) => return Err(fail_connecting(RemoteError {
                        code: RemoteErrorCode::HostOffline,
                        message: e.to_string(),
                    })),
                    Err(_) => return Err(fail_connecting(RemoteError {
                        code: RemoteErrorCode::HostOffline,
                        message: "Timed out waiting for Desktop pairing status".into(),
                    })),
                }
            }
        };

        if !self.is_gen_still_active(gen) {
            return Err(cancelled_err());
        }

        let host_ref = match server_hello {
            HandshakeServerPayload::PairingPending { host, .. } => host,
            HandshakeServerPayload::Rejected { error } => {
                self.update_state(|st| {
                    if st.connection_generation == gen {
                        st.phase = MobileLinkPhase::Offline;
                        st.last_error = Some(error.clone());
                    }
                });
                return Err(error);
            }
            _ => {
                return Err(fail_connecting(RemoteError {
                    code: RemoteErrorCode::Internal,
                    message: "unexpected server handshake state".into(),
                }));
            }
        };

        self.update_state(|st| {
            if st.connection_generation == gen {
                st.phase = MobileLinkPhase::PairingPending;
                st.host = Some(host_ref.clone());
                st.active_endpoint = Some(endpoint.to_owned());
                st.sas_code = Some(sas_code.clone());
            }
        });

        // Wait asynchronously for Desktop confirmation while returning SAS state immediately!
        let client = Arc::clone(self);
        let endpoint_owned = endpoint.to_owned();
        let safe_candidates = merge_endpoints(Some(&endpoint_owned), &candidate_endpoints, &[]);
        tokio::spawn(async move {
            let decision = tokio::select! {
                _ = wait_for_gen_superseded(&mut gen_rx, gen) => {
                    let _ = tokio::time::timeout(Duration::from_millis(200), enc.ws.write_close()).await;
                    return;
                }
                frame = enc.recv_json::<WireFrame>() => frame,
            };
            if !client.is_gen_still_active(gen) {
                return;
            }
            match decision {
                Ok(WireFrame::PairingDecision {
                    approved: true,
                    device_id: Some(device_id),
                    server_epoch,
                    ..
                }) => {
                    client
                        .activate_and_spawn(
                            enc,
                            gen,
                            device_id,
                            host_ref,
                            endpoint_owned,
                            safe_candidates,
                            server_epoch,
                        )
                        .await;
                }
                Ok(WireFrame::PairingDecision { error, .. }) => {
                    client.update_state(|st| {
                        if st.connection_generation == gen {
                            st.phase = MobileLinkPhase::Unpaired;
                            st.sas_code = None;
                            st.last_error = error;
                        }
                    });
                }
                _ => {
                    // Socket dropped while awaiting Desktop confirmation (e.g. brief iOS backgrounding).
                    // If Desktop already confirmed our device, a pinned `Connect` handshake will succeed!
                    if client.is_gen_still_active(gen) {
                        tokio::select! {
                            _ = wait_for_gen_superseded(&mut gen_rx, gen) => return,
                            _ = tokio::time::sleep(Duration::from_millis(250)) => {}
                        }
                        if client.is_gen_still_active(gen)
                            && client
                                .connect_pinned(host_ref, &safe_candidates)
                                .await
                                .is_ok()
                        {
                            return;
                        }
                    }
                    client.update_state(|st| {
                        if st.connection_generation == gen {
                            st.phase = MobileLinkPhase::Offline;
                            st.sas_code = None;
                            st.last_error = Some(RemoteError {
                                code: RemoteErrorCode::HostOffline,
                                message: "等待桌面确认期间连接中断，若桌面端已确认绑定可点击重新连接".into(),
                            });
                        }
                    });
                }
            }
        });

        Ok(self.state())
    }

    /// Reconnect to an already paired Desktop host using its pinned public key.
    /// If cached LAN endpoints fail (e.g. DHCP IP drift), automatically runs a targeted mDNS
    /// lookup matching `pubkey_short_tag` and verifies the Noise IK handshake against the pinned key.
    pub async fn connect_pinned(
        self: &Arc<Self>,
        host: OllieHostRef,
        cached_endpoints: &[String],
    ) -> Result<MobileConnectionState, RemoteError> {
        self.stop_supervisor_only();
        self.reconnect.lock().user_disconnected = false;
        let res = self
            .connect_pinned_internal(host.clone(), cached_endpoints, true, false, 0)
            .await;
        if let Err(ref err) = res {
            if !matches!(
                err.code,
                RemoteErrorCode::Unauthorized
                    | RemoteErrorCode::IdentityChanged
                    | RemoteErrorCode::InvalidInput
            ) && !cached_endpoints.is_empty()
            {
                // Persist pinned target so manual retry / future foreground resume knows the host,
                // but do NOT spin an immediate background reconnect loop right after a direct+mDNS failure.
                self.save_pinned_target(host, None, cached_endpoints);
            }
        }
        res
    }

    async fn connect_pinned_internal(
        self: &Arc<Self>,
        host: OllieHostRef,
        cached_endpoints: &[String],
        allow_mdns_fallback: bool,
        from_supervisor: bool,
        attempt: u32,
    ) -> Result<MobileConnectionState, RemoteError> {
        self.close_active_transport();
        let host_pk = decode_pubkey_b64(&host.host_pubkey_b64).map_err(|e| RemoteError {
            code: RemoteErrorCode::InvalidInput,
            message: e.to_string(),
        })?;

        let gen = {
            let mut st = self.state.lock();
            st.connection_generation += 1;
            st.phase = MobileLinkPhase::Connecting;
            st.link_ready = false;
            st.control_ready = false;
            st.latency_ms = None;
            st.reconnecting = from_supervisor;
            st.reconnect_attempt = attempt;
            st.host = Some(host.clone());
            if !from_supervisor {
                st.last_error = None;
            }
            st.connection_generation
        };
        self.generation_tx.send_replace(gen);
        let mut gen_rx = self.generation_tx.subscribe();
        (self.on_state)(self.state());

        let cancelled_err = || RemoteError {
            code: RemoteErrorCode::ConnectionReplaced,
            message: "Connection attempt cancelled".into(),
        };

        let mut known_endpoints = merge_endpoints(None, cached_endpoints, &[]);
        let connect_timeout = if from_supervisor {
            Duration::from_millis(2500)
        } else {
            Duration::from_millis(3000)
        };
        let mut connected = tokio::select! {
            _ = wait_for_gen_superseded(&mut gen_rx, gen) => return Err(cancelled_err()),
            res = Self::connect_best_endpoint_with_timeout(&known_endpoints, connect_timeout) => res.ok(),
        };
        if connected.is_none() && allow_mdns_fallback {
            // DHCP IP drift / Desktop port change auto-recovery: targeted mDNS filtered by host key tag.
            let tag = pubkey_short_tag(&host_pk);
            let discovered = tokio::select! {
                _ = wait_for_gen_superseded(&mut gen_rx, gen) => return Err(cancelled_err()),
                res = discover_lan_hosts(Duration::from_millis(1200), Some(tag)) => res,
            };
            if let Some(matched) = discovered
                .into_iter()
                .find(|h| h.host_pubkey_b64 == host.host_pubkey_b64)
            {
                let valid_mdns = merge_endpoints(None, &matched.endpoints, &[]);
                known_endpoints = merge_endpoints(None, &valid_mdns, &known_endpoints);
                connected = tokio::select! {
                    _ = wait_for_gen_superseded(&mut gen_rx, gen) => return Err(cancelled_err()),
                    res = Self::connect_best_endpoint_with_timeout(&valid_mdns, connect_timeout) => res.ok(),
                };
            }
        }

        let fail_attempt = |err: RemoteError, revoked: bool| -> RemoteError {
            if revoked {
                self.clear_pinned_target_on_revoke();
            }
            self.update_state(|st| {
                if st.connection_generation == gen {
                    st.phase = if revoked {
                        MobileLinkPhase::Revoked
                    } else {
                        MobileLinkPhase::Offline
                    };
                    st.link_ready = false;
                    st.control_ready = false;
                    st.latency_ms = None;
                    if revoked {
                        st.reconnecting = false;
                        st.reconnect_attempt = 0;
                    }
                    st.last_error = Some(err.clone());
                }
            });
            err
        };

        let (endpoint, sock) = match connected {
            Some(pair) => pair,
            None => {
                return Err(fail_attempt(
                    RemoteError {
                        code: RemoteErrorCode::HostOffline,
                        message: "Desktop unreachable on LAN (check Wi-Fi or AP isolation)".into(),
                    },
                    false,
                ));
            }
        };

        let mut ws = tokio::select! {
            _ = wait_for_gen_superseded(&mut gen_rx, gen) => return Err(cancelled_err()),
            res = tokio::time::timeout(self.config.write_timeout, connect_ws(sock, &endpoint)) => {
                match res {
                    Ok(Ok(ws)) => ws,
                    Ok(Err(e)) => {
                        return Err(fail_attempt(
                            RemoteError {
                                code: RemoteErrorCode::HostOffline,
                                message: e.to_string(),
                            },
                            false,
                        ));
                    }
                    Err(_) => {
                        return Err(fail_attempt(
                            RemoteError {
                                code: RemoteErrorCode::HostOffline,
                                message: "Timed out during WebSocket upgrade".into(),
                            },
                            false,
                        ));
                    }
                }
            }
        };

        let hello_bytes = serde_json::to_vec(&HandshakeClientPayload::Connect {
            protocol_version: PROTOCOL_VERSION,
            display_name: self.display_name.clone(),
            platform: self.platform,
            connection_generation: gen,
        })
        .map_err(|e| {
            fail_attempt(
                RemoteError {
                    code: RemoteErrorCode::Internal,
                    message: e.to_string(),
                },
                false,
            )
        })?;

        let mut init = NoiseInitiator::new(&self.device_keypair, host_pk).map_err(|e| {
            fail_attempt(
                RemoteError {
                    code: RemoteErrorCode::Internal,
                    message: e.to_string(),
                },
                false,
            )
        })?;
        let msg1 = init.write_initial(&hello_bytes).map_err(|e| {
            fail_attempt(
                RemoteError {
                    code: RemoteErrorCode::Internal,
                    message: e.to_string(),
                },
                false,
            )
        })?;
        let write_ok = tokio::select! {
            _ = wait_for_gen_superseded(&mut gen_rx, gen) => return Err(cancelled_err()),
            res = tokio::time::timeout(self.config.write_timeout, ws.write_binary(&msg1)) => res,
        };
        if !matches!(write_ok, Ok(Ok(()))) {
            return Err(fail_attempt(
                RemoteError {
                    code: RemoteErrorCode::HostOffline,
                    message: "Failed writing Noise IK handshake message".into(),
                },
                false,
            ));
        }
        let msg2 = tokio::select! {
            _ = wait_for_gen_superseded(&mut gen_rx, gen) => return Err(cancelled_err()),
            res = tokio::time::timeout(self.config.write_timeout, ws.read_binary_limited(MAX_HANDSHAKE_REPLY_BYTES)) => {
                match res {
                    Ok(Ok(m)) => m,
                    Ok(Err(e)) => {
                        return Err(fail_attempt(
                            RemoteError {
                                code: RemoteErrorCode::HostOffline,
                                message: e.to_string(),
                            },
                            false,
                        ));
                    }
                    Err(_) => {
                        return Err(fail_attempt(
                            RemoteError {
                                code: RemoteErrorCode::HostOffline,
                                message: "Timed out waiting for Desktop Noise IK reply".into(),
                            },
                            false,
                        ));
                    }
                }
            }
        };
        let (transport, _) = init.finish(&msg2).map_err(|e| {
            fail_attempt(
                RemoteError {
                    code: RemoteErrorCode::IdentityChanged,
                    message: format!("Host identity verification failed: {e}"),
                },
                false,
            )
        })?;

        let mut enc = EncryptedWsStream {
            ws,
            noise: transport,
        };
        let server_hello = tokio::select! {
            _ = wait_for_gen_superseded(&mut gen_rx, gen) => return Err(cancelled_err()),
            res = tokio::time::timeout(self.config.write_timeout, enc.recv_json::<HandshakeServerPayload>()) => {
                match res {
                    Ok(Ok(h)) => h,
                    Ok(Err(e)) => {
                        return Err(fail_attempt(
                            RemoteError {
                                code: RemoteErrorCode::HostOffline,
                                message: e.to_string(),
                            },
                            false,
                        ));
                    }
                    Err(_) => {
                        return Err(fail_attempt(
                            RemoteError {
                                code: RemoteErrorCode::HostOffline,
                                message: "Timed out awaiting Desktop authentication status".into(),
                            },
                            false,
                        ));
                    }
                }
            }
        };

        match server_hello {
            HandshakeServerPayload::Authenticated {
                device_id,
                server_epoch,
                host: verified_host,
                ..
            } => {
                let activated = self
                    .activate_and_spawn(
                        enc,
                        gen,
                        device_id,
                        verified_host,
                        endpoint,
                        known_endpoints,
                        Some(server_epoch),
                    )
                    .await;
                if activated {
                    Ok(self.state())
                } else {
                    Err(self.state().last_error.unwrap_or(RemoteError {
                        code: RemoteErrorCode::HostOffline,
                        message: "LAN session activation failed".into(),
                    }))
                }
            }
            HandshakeServerPayload::Rejected { error } => {
                let revoked = error.code == RemoteErrorCode::Unauthorized;
                Err(fail_attempt(error, revoked))
            }
            _ => Err(fail_attempt(
                RemoteError {
                    code: RemoteErrorCode::Internal,
                    message: "unexpected server handshake state".into(),
                },
                false,
            )),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn activate_and_spawn(
        self: &Arc<Self>,
        mut enc: EncryptedWsStream<TcpStream>,
        gen: u64,
        device_id: String,
        host: OllieHostRef,
        endpoint: String,
        known_endpoints: Vec<String>,
        server_epoch: Option<String>,
    ) -> bool {
        if !self.is_gen_still_active(gen) {
            return false;
        }
        let mut gen_rx = self.generation_tx.subscribe();
        let activate_started = Instant::now();
        let activate_frame = WireFrame::Activate {
            protocol_version: PROTOCOL_VERSION,
            connection_generation: gen,
        };
        let send_res = tokio::select! {
            _ = wait_for_gen_superseded(&mut gen_rx, gen) => return false,
            res = tokio::time::timeout(
                self.config.write_timeout,
                enc.send_json(&activate_frame),
            ) => res,
        };
        if !matches!(send_res, Ok(Ok(()))) {
            self.update_state(|st| {
                if st.connection_generation == gen {
                    st.phase = MobileLinkPhase::Offline;
                    st.link_ready = false;
                    st.control_ready = false;
                    st.latency_ms = None;
                    st.sas_code = None;
                    st.last_error = Some(RemoteError {
                        code: RemoteErrorCode::HostOffline,
                        message: "Failed to activate encrypted LAN session".into(),
                    });
                }
            });
            return false;
        }
        let activated_cursor = tokio::select! {
            _ = wait_for_gen_superseded(&mut gen_rx, gen) => return false,
            res = tokio::time::timeout(self.config.write_timeout, enc.recv_json::<WireFrame>()) => {
                match res {
                    Ok(Ok(WireFrame::Activated { cursor, .. })) => cursor,
                    Ok(Ok(_)) => {
                        self.update_state(|st| {
                            if st.connection_generation == gen {
                                st.phase = MobileLinkPhase::Offline;
                                st.link_ready = false;
                                st.control_ready = false;
                                st.latency_ms = None;
                                st.sas_code = None;
                                st.last_error = Some(RemoteError {
                                    code: RemoteErrorCode::Internal,
                                    message: "Unexpected wire frame while activating LAN session".into(),
                                });
                            }
                        });
                        return false;
                    }
                    _ => {
                        self.update_state(|st| {
                            if st.connection_generation == gen {
                                st.phase = MobileLinkPhase::Offline;
                                st.link_ready = false;
                                st.control_ready = false;
                                st.latency_ms = None;
                                st.sas_code = None;
                                st.last_error = Some(RemoteError {
                                    code: RemoteErrorCode::HostOffline,
                                    message: "LAN session activation failed".into(),
                                });
                            }
                        });
                        return false;
                    }
                }
            }
        };
        let initial_rtt_ms = u32::try_from(activate_started.elapsed().as_millis().max(1))
            .unwrap_or(u32::MAX);

        let (outbound_tx, mut outbound_rx) = mpsc::channel::<WireFrame>(256);
        let (probe_tx, mut probe_rx) = mpsc::channel::<oneshot::Sender<bool>>(16);
        let (close_tx, mut close_rx) = watch::channel(false);
        let pending_rpcs: Arc<Mutex<HashMap<String, oneshot::Sender<ControlResponse>>>> =
            Arc::new(Mutex::new(HashMap::new()));

        // Atomically verify generation & user_disconnected under strict lock order
        // (`reconnect -> state -> active`) BEFORE installing transport or persisting pinned host!
        let installed = {
            let mut rc = self.reconnect.lock();
            let mut st = self.state.lock();
            if rc.user_disconnected || st.connection_generation != gen {
                None
            } else {
                {
                    let mut active = self.active.lock();
                    if let Some(old) = active.replace(ActiveTransport {
                        generation: gen,
                        outbound_tx,
                        probe_tx,
                        pending_rpcs: Arc::clone(&pending_rpcs),
                        close_tx,
                    }) {
                        let _ = old.close_tx.send(true);
                    }
                }
                let existing = rc
                    .pinned
                    .as_ref()
                    .filter(|p| p.host.host_pubkey_b64 == host.host_pubkey_b64)
                    .map(|p| p.endpoints.as_slice())
                    .unwrap_or(&[]);
                let endpoints = merge_endpoints(Some(&endpoint), &known_endpoints, existing);
                let target = PinnedHostTarget {
                    host: host.clone(),
                    endpoints,
                };
                rc.pinned = Some(target.clone());

                // Link is ready; keep `control_ready = false` (Resyncing) until `session.bootstrap`
                // or `session.resume` converges!
                st.phase = MobileLinkPhase::Resyncing;
                st.link_ready = true;
                st.control_ready = false;
                st.device_id = Some(device_id);
                st.host = Some(host);
                st.active_endpoint = Some(endpoint);
                st.server_epoch = server_epoch;
                st.last_cursor = activated_cursor;
                st.latency_ms = Some(initial_rtt_ms);
                st.reconnecting = false;
                st.reconnect_attempt = 0;
                st.sas_code = None;
                st.last_error = None;
                Some((target, st.clone()))
            }
        };
        let Some((pinned_target, state_snap)) = installed else {
            let _ = tokio::time::timeout(Duration::from_millis(200), enc.ws.write_close()).await;
            return false;
        };

        (self.on_pinned_change)(Some(pinned_target));
        (self.on_state)(state_snap);

        let client = Arc::clone(self);
        let config = self.config;
        tokio::spawn(async move {
            let mut ping_interval = tokio::time::interval(config.ping_interval);
            ping_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            // Skip immediate first tick at t=0.
            ping_interval.tick().await;
            let mut pending_ping: Option<(i64, Instant, tokio::time::Instant)> = None;
            let mut probe_waiters: Vec<oneshot::Sender<bool>> = Vec::new();
            let mut explicit_close = false;

            loop {
                tokio::select! {
                    res = close_rx.changed() => {
                        if res.is_err() || *close_rx.borrow() {
                            explicit_close = true;
                            let _ = tokio::time::timeout(
                                Duration::from_millis(500),
                                enc.ws.write_close(),
                            )
                            .await;
                            break;
                        }
                    }
                    probe = probe_rx.recv() => {
                        if let Some(reply_tx) = probe {
                            probe_waiters.push(reply_tx);
                            let ts_ms = chrono::Utc::now().timestamp_millis();
                            let sent_at = Instant::now();
                            let probe_deadline = tokio::time::Instant::now() + config.resume_probe_deadline;
                            let send_ok = tokio::time::timeout(
                                config.resume_probe_deadline,
                                enc.send_json(&WireFrame::Ping { ts_ms }),
                            )
                            .await;
                            if !matches!(send_ok, Ok(Ok(()))) {
                                break;
                            }
                            pending_ping = Some((
                                ts_ms,
                                sent_at,
                                match pending_ping {
                                    Some((_, _, existing)) => existing.min(probe_deadline),
                                    None => probe_deadline,
                                },
                            ));
                        }
                    }
                    _ = ping_interval.tick() => {
                        if pending_ping.is_none() {
                            let ts_ms = chrono::Utc::now().timestamp_millis();
                            let sent_at = Instant::now();
                            let send_ok = tokio::time::timeout(
                                config.write_timeout,
                                enc.send_json(&WireFrame::Ping { ts_ms }),
                            )
                            .await;
                            if !matches!(send_ok, Ok(Ok(()))) {
                                break;
                            }
                            pending_ping = Some((
                                ts_ms,
                                sent_at,
                                tokio::time::Instant::now() + config.pong_deadline,
                            ));
                        }
                    }
                    _ = async {
                        match pending_ping {
                            Some((_, _, deadline)) => tokio::time::sleep_until(deadline).await,
                            None => std::future::pending::<()>().await,
                        }
                    } => {
                        // Zombie / half-open socket detected: Ping went unacknowledged past deadline.
                        break;
                    }
                    outgoing = outbound_rx.recv() => {
                        let Some(frame) = outgoing else { break };
                        let send_ok = tokio::time::timeout(
                            config.write_timeout,
                            enc.send_json(&frame),
                        )
                        .await;
                        if !matches!(send_ok, Ok(Ok(()))) {
                            break;
                        }
                    }
                    incoming = enc.recv_json::<WireFrame>() => {
                        let frame = match incoming {
                            Ok(f) => f,
                            Err(_) => break,
                        };
                        // Any inbound frame proves the LAN socket is alive: satisfy probes and
                        // push out any active ping deadline so active streaming never false-triggers.
                        for tx in probe_waiters.drain(..) {
                            let _ = tx.send(true);
                        }
                        match frame {
                            WireFrame::Ping { ts_ms } => {
                                if let Some((_, _, ref mut deadline)) = pending_ping {
                                    *deadline = tokio::time::Instant::now() + config.pong_deadline;
                                }
                                let send_ok = tokio::time::timeout(
                                    config.write_timeout,
                                    enc.send_json(&WireFrame::Pong { ts_ms }),
                                )
                                .await;
                                if !matches!(send_ok, Ok(Ok(()))) {
                                    break;
                                }
                            }
                            WireFrame::Pong { ts_ms } => {
                                if let Some((sent_ts, sent_at, _)) = pending_ping {
                                    if sent_ts == ts_ms {
                                        pending_ping = None;
                                        let rtt_ms = u32::try_from(sent_at.elapsed().as_millis().max(1))
                                            .unwrap_or(u32::MAX);
                                        let changed_snap = {
                                            let mut st = client.state.lock();
                                            if st.connection_generation == gen && st.latency_ms != Some(rtt_ms) {
                                                st.latency_ms = Some(rtt_ms);
                                                Some(st.clone())
                                            } else {
                                                None
                                            }
                                        };
                                        if let Some(snap) = changed_snap {
                                            (client.on_state)(snap);
                                        }
                                    } else {
                                        // Stale pong from an earlier probe still proves link liveness.
                                        pending_ping = None;
                                    }
                                }
                            }
                            WireFrame::Response(resp) => {
                                if let Some((_, _, ref mut deadline)) = pending_ping {
                                    *deadline = tokio::time::Instant::now() + config.pong_deadline;
                                }
                                if let Some(tx) = pending_rpcs.lock().remove(&resp.request_id) {
                                    let _ = tx.send(resp);
                                }
                            }
                            WireFrame::Event(ev) => {
                                if let Some((_, _, ref mut deadline)) = pending_ping {
                                    *deadline = tokio::time::Instant::now() + config.pong_deadline;
                                }
                                let is_revoked = matches!(
                                    ev.payload,
                                    ollie_control_protocol::ControlEventPayload::DeviceRevoked { .. }
                                );
                                let needs_resync = matches!(
                                    ev.payload,
                                    ollie_control_protocol::ControlEventPayload::ScopeChanged {
                                        resync_required: true,
                                        ..
                                    }
                                );
                                if is_revoked {
                                    client.clear_pinned_target_on_revoke();
                                }
                                if needs_resync {
                                    client.resync_nonce.fetch_add(1, Ordering::SeqCst);
                                }
                                // Keep `last_cursor` strictly monotonic without spamming `ollie-mobile://state`
                                // on every streaming `TurnDelta` frame (emit state transitions on revoke
                                // or ScopeChanged { resync_required: true }!).
                                let state_transition = {
                                    let mut st = client.state.lock();
                                    if st.connection_generation == gen {
                                        if ev.cursor > st.last_cursor {
                                            st.last_cursor = ev.cursor;
                                        }
                                        if is_revoked {
                                            st.phase = MobileLinkPhase::Revoked;
                                            st.link_ready = false;
                                            st.control_ready = false;
                                            st.latency_ms = None;
                                            st.reconnecting = false;
                                            st.reconnect_attempt = 0;
                                            Some(st.clone())
                                        } else if needs_resync {
                                            st.control_ready = false;
                                            st.phase = MobileLinkPhase::Resyncing;
                                            Some(st.clone())
                                        } else {
                                            None
                                        }
                                    } else {
                                        None
                                    }
                                };
                                (client.on_event)(*ev);
                                if let Some(snap) = state_transition {
                                    (client.on_state)(snap);
                                }
                                if is_revoked {
                                    break;
                                }
                            }
                            _ => {
                                if let Some((_, _, ref mut deadline)) = pending_ping {
                                    *deadline = tokio::time::Instant::now() + config.pong_deadline;
                                }
                            }
                        }
                    }
                }
            }

            // Fail any in-flight RPCs for this generation without touching newer generations.
            for (req_id, tx) in pending_rpcs.lock().drain() {
                let _ = tx.send(ControlResponse::err(
                    req_id,
                    RemoteErrorCode::DeliveryUnknown,
                    "connection closed before reply arrived",
                ));
            }
            {
                let mut active = client.active.lock();
                if active.as_ref().is_some_and(|a| a.generation == gen) {
                    *active = None;
                }
            }

            let should_auto_reconnect = !explicit_close && {
                let rc = client.reconnect.lock();
                !rc.user_disconnected && rc.pinned.is_some()
            };
            let mut kick_supervisor = false;
            client.update_state(|st| {
                if st.connection_generation == gen && st.phase != MobileLinkPhase::Revoked {
                    st.phase = MobileLinkPhase::Offline;
                    st.link_ready = false;
                    st.control_ready = false;
                    st.latency_ms = None;
                    st.reconnecting = should_auto_reconnect;
                    if should_auto_reconnect {
                        st.reconnect_attempt = 0;
                        kick_supervisor = true;
                    }
                }
            });
            // Signal any waiting liveness probes AFTER state & active slot are cleaned up so
            // `resume_connection()` observes the exact post-drop state immediately.
            for tx in probe_waiters.drain(..) {
                let _ = tx.send(false);
            }
            if kick_supervisor {
                client.ensure_supervisor_running();
            }
        });
        true
    }

    /// Explicitly disconnect by user action and stop the automatic reconnect supervisor.
    pub fn disconnect(&self) {
        let (new_gen, snap) = {
            let mut rc = self.reconnect.lock();
            rc.user_disconnected = true;
            rc.supervisor_epoch = rc.supervisor_epoch.wrapping_add(1);
            rc.supervisor_running = false;
            let mut st = self.state.lock();
            st.connection_generation += 1;
            st.link_ready = false;
            st.control_ready = false;
            st.latency_ms = None;
            st.reconnecting = false;
            st.reconnect_attempt = 0;
            st.sas_code = None;
            if st.phase != MobileLinkPhase::Unpaired && st.phase != MobileLinkPhase::Revoked {
                st.phase = MobileLinkPhase::Offline;
            }
            (st.connection_generation, st.clone())
        };
        self.generation_tx.send_replace(new_gen);
        self.immediate_reconnect.store(false, Ordering::SeqCst);
        self.reconnect_wake.notify_waiters();
        self.close_active_transport();
        (self.on_state)(snap);
    }

    /// Forget the saved pinned Desktop host on disk, stop any reconnect supervisor, and return to `Unpaired`.
    pub fn forget_pinned_host(&self) {
        let (new_gen, snap) = {
            let mut rc = self.reconnect.lock();
            rc.user_disconnected = true;
            rc.pinned = None;
            rc.supervisor_epoch = rc.supervisor_epoch.wrapping_add(1);
            rc.supervisor_running = false;
            let mut st = self.state.lock();
            st.connection_generation += 1;
            st.phase = MobileLinkPhase::Unpaired;
            st.link_ready = false;
            st.control_ready = false;
            st.host = None;
            st.device_id = None;
            st.active_endpoint = None;
            st.server_epoch = None;
            st.latency_ms = None;
            st.reconnecting = false;
            st.reconnect_attempt = 0;
            st.sas_code = None;
            st.last_error = None;
            (st.connection_generation, st.clone())
        };
        self.generation_tx.send_replace(new_gen);
        self.immediate_reconnect.store(false, Ordering::SeqCst);
        self.reconnect_wake.notify_waiters();
        self.close_active_transport();
        (self.on_pinned_change)(None);
        (self.on_state)(snap);
    }

    /// Execute a whitelisted Remote API call.
    /// Write commands are rejected locally if `control_ready == false` (two-layer readiness gate!).
    pub async fn call(
        &self,
        request_id: String,
        payload: RemoteRequestPayload,
    ) -> Result<ControlResponse, RemoteError> {
        // Strictly ONLY `SessionBootstrap` and `SessionResume` satisfy resync and unlock
        // `control_ready = true` / `MobileLinkPhase::Ready`.
        let is_sync_read = matches!(
            payload,
            RemoteRequestPayload::SessionBootstrap | RemoteRequestPayload::SessionResume { .. }
        );
        {
            let st = self.state.lock();
            if !st.link_ready {
                return Err(RemoteError {
                    code: RemoteErrorCode::HostOffline,
                    message: "Not connected to Desktop Ollie.app".into(),
                });
            }
            if !is_sync_read && !st.control_ready {
                return Err(RemoteError {
                    code: RemoteErrorCode::ResyncRequired,
                    message: "Write actions are locked until session state finishes resyncing".into(),
                });
            }
        }

        let sync_nonce_before = if is_sync_read {
            self.resync_nonce.load(Ordering::SeqCst)
        } else {
            0
        };

        let (outbound_tx, pending_rpcs, gen) = {
            let active = self.active.lock();
            let Some(ref a) = *active else {
                return Err(RemoteError {
                    code: RemoteErrorCode::HostOffline,
                    message: "No active LAN transport".into(),
                });
            };
            (a.outbound_tx.clone(), Arc::clone(&a.pending_rpcs), a.generation)
        };

        let (tx, rx) = oneshot::channel();
        pending_rpcs.lock().insert(request_id.clone(), tx);

        if outbound_tx
            .send(WireFrame::Request(ControlRequest::new(
                request_id.clone(),
                payload,
            )))
            .await
            .is_err()
        {
            pending_rpcs.lock().remove(&request_id);
            return Err(RemoteError {
                code: RemoteErrorCode::HostOffline,
                message: "Failed to enqueue request on LAN socket".into(),
            });
        }

        let resp = tokio::time::timeout(Duration::from_secs(20), rx)
            .await
            .map_err(|_| {
                pending_rpcs.lock().remove(&request_id);
                RemoteError {
                    code: RemoteErrorCode::DeliveryUnknown,
                    message: "Timed out waiting for Desktop reply".into(),
                }
            })?
            .map_err(|_| RemoteError {
                code: RemoteErrorCode::DeliveryUnknown,
                message: "Request cancelled by link drop".into(),
            })?;

        // Converged bootstrap/resume unlocks the `control_ready` write gate for this generation,
        // unless a `ScopeChanged { resync_required: true }` invalidated the snapshot in flight!
        if is_sync_read && resp.ok {
            let resp_cursor = resp
                .result
                .as_ref()
                .and_then(|v| v.get("cursor"))
                .and_then(|c| c.as_u64());
            self.update_state(|st| {
                if st.connection_generation == gen
                    && st.link_ready
                    && self.resync_nonce.load(Ordering::SeqCst) == sync_nonce_before
                {
                    st.control_ready = true;
                    st.phase = MobileLinkPhase::Ready;
                    st.reconnecting = false;
                    st.reconnect_attempt = 0;
                    if let Some(c) = resp_cursor {
                        if c > st.last_cursor {
                            st.last_cursor = c;
                        }
                    }
                }
            });
        }

        Ok(resp)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ollie_control_protocol::ws::accept_ws;
    use ollie_control_protocol::NoiseResponder;
    use tokio::net::TcpListener;

    async fn accept_authenticated_mock(
        sock: TcpStream,
        host_kp: &StaticKeypair,
        host_ref: OllieHostRef,
        cursor: u64,
    ) -> EncryptedWsStream<TcpStream> {
        let _ = sock.set_nodelay(true);
        let mut ws = accept_ws(sock).await.unwrap();
        let m1 = ws.read_binary().await.unwrap();
        let accepted = NoiseResponder::new(host_kp)
            .unwrap()
            .accept(&m1, b"ollie-v1")
            .unwrap();
        ws.write_binary(&accepted.reply_msg).await.unwrap();
        let mut enc = EncryptedWsStream {
            ws,
            noise: accepted.transport,
        };
        enc.send_json(&HandshakeServerPayload::Authenticated {
            protocol_version: PROTOCOL_VERSION,
            server_epoch: "epoch-1".into(),
            device_id: "mdev-1".into(),
            auth_version: 1,
            host: host_ref,
        })
        .await
        .unwrap();
        match enc.recv_json::<WireFrame>().await.unwrap() {
            WireFrame::Activate {
                connection_generation,
                ..
            } => {
                enc.send_json(&WireFrame::Activated {
                    server_epoch: "epoch-1".into(),
                    cursor,
                    connection_generation,
                })
                .await
                .unwrap();
            }
            other => panic!("expected Activate, got {other:?}"),
        }
        enc
    }

    #[tokio::test]
    async fn client_enforces_control_ready_write_gate_until_bootstrap_converges() {
        let host_kp = StaticKeypair::generate().unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let host_ref = OllieHostRef {
            host_pubkey_b64: host_kp.public_key_b64(),
            fingerprint: host_kp.fingerprint(),
            display_name: "Mock Mac".into(),
        };

        let host_for_srv = host_kp.clone();
        let ref_for_srv = host_ref.clone();
        let srv = tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            let mut enc = accept_authenticated_mock(sock, &host_for_srv, ref_for_srv, 5).await;
            if let WireFrame::Request(req) = enc.recv_json::<WireFrame>().await.unwrap() {
                enc.send_json(&WireFrame::Response(ControlResponse::ok(
                    req.request_id,
                    serde_json::json!({ "cursor": 5 }),
                )))
                .await
                .unwrap();
            }
            // Keep socket open until client explicitly disconnects.
            let _ = enc.recv_json::<WireFrame>().await;
        });

        let client = LanControlClient::new(
            phone_kp,
            MobilePlatform::Ios,
            "Test iPhone".into(),
            Arc::new(|_| {}),
            Arc::new(|_| {}),
        );
        let st = client
            .connect_pinned(host_ref, &[addr.to_string()])
            .await
            .unwrap();
        assert!(st.link_ready);
        assert!(!st.control_ready);
        assert_eq!(st.phase, MobileLinkPhase::Resyncing);

        // Write call before bootstrap MUST be rejected locally by the controlReady write gate!
        let err = client
            .call(
                "req-write-early".into(),
                RemoteRequestPayload::MessagesSend {
                    thread_id: "t1".into(),
                    prompt: "hi".into(),
                    attachments: vec![],
                    expected_history_epoch: None,
                    expected_queue_revision: None,
                    execution_mode: None,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, RemoteErrorCode::ResyncRequired);

        // Bootstrap converges -> unlocks control_ready!
        let boot = client
            .call("req-boot".into(), RemoteRequestPayload::SessionBootstrap)
            .await
            .unwrap();
        assert!(boot.ok);
        let ready = client.state();
        assert!(ready.control_ready);
        assert_eq!(ready.phase, MobileLinkPhase::Ready);

        client.disconnect();
        srv.await.unwrap();
    }

    #[tokio::test]
    async fn pair_with_qr_multi_endpoint_reaches_resyncing_after_desktop_approval() {
        use ollie_control_protocol::build_pairing_qr_uri;

        let host_kp = StaticKeypair::generate().unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let host_ref = OllieHostRef {
            host_pubkey_b64: host_kp.public_key_b64(),
            fingerprint: host_kp.fingerprint(),
            display_name: "Mock Mac".into(),
        };

        let invite_id = "inv-qr-1";
        let secret = "secret_128bit_token_value";
        // Include an immediately-closed decoy port alongside the live Desktop port.
        let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = closed.local_addr().unwrap();
        drop(closed);

        let qr_uri = build_pairing_qr_uri(
            invite_id,
            &host_kp.public_key_b64(),
            "Mock Mac",
            &[closed_addr.to_string(), addr.to_string()],
            secret,
        );
        // Also verify slash-normalized deep-link variant (`ollie://pair/?...`) works.
        let slash_qr_uri = qr_uri.replacen("ollie://pair?", "ollie://pair/?", 1);

        let host_for_srv = host_kp.clone();
        let ref_for_srv = host_ref.clone();
        let srv = tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            let mut ws = accept_ws(sock).await.unwrap();
            let m1 = ws.read_binary().await.unwrap();
            let accepted = NoiseResponder::new(&host_for_srv)
                .unwrap()
                .accept(&m1, b"ollie-v1")
                .unwrap();
            ws.write_binary(&accepted.reply_msg).await.unwrap();

            let hello: HandshakeClientPayload =
                serde_json::from_slice(&accepted.client_payload).unwrap();
            match hello {
                HandshakeClientPayload::Pair {
                    invite_id: got_id,
                    secret_b64: got_secret,
                    ..
                } => {
                    assert_eq!(got_id.as_deref(), Some(invite_id));
                    assert_eq!(got_secret.as_deref(), Some(secret));
                }
                other => panic!("expected Pair handshake, got {other:?}"),
            }

            let mut enc = EncryptedWsStream {
                ws,
                noise: accepted.transport,
            };
            enc.send_json(&HandshakeServerPayload::PairingPending {
                protocol_version: PROTOCOL_VERSION,
                request_id: "preq-1".into(),
                host: ref_for_srv,
            })
            .await
            .unwrap();

            // Simulate Desktop user confirming SAS code.
            enc.send_json(&WireFrame::PairingDecision {
                approved: true,
                device_id: Some("mdev-qr-1".into()),
                auth_version: Some(1),
                server_epoch: Some("epoch-qr".into()),
                error: None,
            })
            .await
            .unwrap();

            match enc.recv_json::<WireFrame>().await.unwrap() {
                WireFrame::Activate {
                    connection_generation,
                    ..
                } => {
                    enc.send_json(&WireFrame::Activated {
                        server_epoch: "epoch-qr".into(),
                        cursor: 9,
                        connection_generation,
                    })
                    .await
                    .unwrap();
                }
                other => panic!("expected Activate, got {other:?}"),
            }

            if let WireFrame::Request(req) = enc.recv_json::<WireFrame>().await.unwrap() {
                assert!(matches!(req.payload, RemoteRequestPayload::SessionBootstrap));
                enc.send_json(&WireFrame::Response(ControlResponse::ok(
                    req.request_id,
                    serde_json::json!({ "cursor": 9 }),
                )))
                .await
                .unwrap();
            }

            let _ = enc.recv_json::<WireFrame>().await;
        });

        let (resync_tx, resync_rx) = oneshot::channel::<MobileConnectionState>();
        let resync_tx = Arc::new(Mutex::new(Some(resync_tx)));
        let resync_tx_cb = Arc::clone(&resync_tx);

        let client = LanControlClient::new(
            phone_kp,
            MobilePlatform::Ios,
            "Test iPhone".into(),
            Arc::new(|_| {}),
            Arc::new(move |st| {
                if st.phase == MobileLinkPhase::Resyncing {
                    if let Some(tx) = resync_tx_cb.lock().take() {
                        let _ = tx.send(st);
                    }
                }
            }),
        );

        let pending_st = client.pair_with_qr(&slash_qr_uri).await.unwrap();
        assert_eq!(pending_st.phase, MobileLinkPhase::PairingPending);
        assert!(pending_st.sas_code.is_some());
        assert_eq!(pending_st.active_endpoint.as_deref(), Some(addr.to_string().as_str()));

        let resync_st = tokio::time::timeout(Duration::from_secs(3), resync_rx)
            .await
            .expect("timed out waiting for resyncing state after approval")
            .unwrap();
        assert_eq!(resync_st.phase, MobileLinkPhase::Resyncing);
        assert!(resync_st.link_ready);
        assert_eq!(resync_st.device_id.as_deref(), Some("mdev-qr-1"));

        let boot = client
            .call("req-qr-boot".into(), RemoteRequestPayload::SessionBootstrap)
            .await
            .unwrap();
        assert!(boot.ok);
        let ready = client.state();
        assert_eq!(ready.phase, MobileLinkPhase::Ready);
        assert!(ready.link_ready);
        assert!(ready.control_ready);

        client.disconnect();
        srv.await.unwrap();
    }

    #[test]
    fn mobile_capability_grants_core_event_listen_for_ios_and_android() {
        let cap_raw = include_str!("../capabilities/default.json");
        let cap: serde_json::Value = serde_json::from_str(cap_raw).expect("valid capability json");
        let windows = cap["windows"].as_array().expect("windows array");
        assert!(windows.iter().any(|w| w.as_str() == Some("main")));
        let platforms = cap["platforms"].as_array().expect("platforms array");
        assert!(platforms.iter().any(|p| p.as_str() == Some("iOS")));
        assert!(platforms.iter().any(|p| p.as_str() == Some("android")));
        let perms = cap["permissions"].as_array().expect("permissions array");
        assert!(
            perms
                .iter()
                .any(|p| matches!(p.as_str(), Some("core:event:default" | "core:default"))),
            "capability must grant core:event:default so ollie-mobile://state listeners work"
        );
    }

    #[tokio::test]
    async fn streaming_deltas_arrive_immediately_without_state_spam_and_measure_latency() {
        use ollie_control_protocol::ControlEventPayload;
        use std::sync::atomic::AtomicUsize;

        let host_kp = StaticKeypair::generate().unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let host_ref = OllieHostRef {
            host_pubkey_b64: host_kp.public_key_b64(),
            fingerprint: host_kp.fingerprint(),
            display_name: "Mock Mac".into(),
        };

        let host_for_srv = host_kp.clone();
        let ref_for_srv = host_ref.clone();
        let srv = tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            let mut enc = accept_authenticated_mock(sock, &host_for_srv, ref_for_srv, 10).await;

            // Handle bootstrap request first
            if let WireFrame::Request(req) = enc.recv_json::<WireFrame>().await.unwrap() {
                enc.send_json(&WireFrame::Response(ControlResponse::ok(
                    req.request_id,
                    serde_json::json!({ "cursor": 10 }),
                )))
                .await
                .unwrap();
            }

            // Stream 30 delta events rapidly
            for i in 1..=30u64 {
                enc.send_json(&WireFrame::Event(Box::new(SequencedControlEvent {
                    server_epoch: "epoch-1".into(),
                    cursor: 10 + i,
                    auth_version: 1,
                    payload: ControlEventPayload::TurnDelta {
                        thread_id: "th-1".into(),
                        turn_id: "turn-1".into(),
                        text_delta: Some(format!("c{i} ")),
                        reasoning_delta: None,
                    },
                })))
                .await
                .unwrap();
            }

            // Also answer a concurrent RPC request sent right after deltas
            if let WireFrame::Request(req) = enc.recv_json::<WireFrame>().await.unwrap() {
                enc.send_json(&WireFrame::Response(ControlResponse::ok(
                    req.request_id,
                    serde_json::json!({ "ok": true }),
                )))
                .await
                .unwrap();
            }
            let _ = enc.recv_json::<WireFrame>().await;
        });

        let (done_tx, done_rx) = oneshot::channel::<String>();
        let done_tx = Arc::new(Mutex::new(Some(done_tx)));
        let collected = Arc::new(Mutex::new(String::new()));
        let event_count = Arc::new(AtomicUsize::new(0));
        let state_emits_after_ready = Arc::new(AtomicUsize::new(0));
        let is_ready = Arc::new(AtomicBool::new(false));

        let collected_cb = Arc::clone(&collected);
        let event_count_cb = Arc::clone(&event_count);
        let done_tx_cb = Arc::clone(&done_tx);
        let is_ready_cb = Arc::clone(&is_ready);
        let state_emits_cb = Arc::clone(&state_emits_after_ready);

        let client = LanControlClient::new(
            phone_kp,
            MobilePlatform::Ios,
            "Test iPhone".into(),
            Arc::new(move |ev| {
                if let ControlEventPayload::TurnDelta {
                    text_delta: Some(txt),
                    ..
                } = ev.payload
                {
                    let mut buf = collected_cb.lock();
                    buf.push_str(&txt);
                    if event_count_cb.fetch_add(1, Ordering::SeqCst) + 1 == 30 {
                        if let Some(tx) = done_tx_cb.lock().take() {
                            let _ = tx.send(buf.clone());
                        }
                    }
                }
            }),
            Arc::new(move |_st| {
                if is_ready_cb.load(Ordering::SeqCst) {
                    state_emits_cb.fetch_add(1, Ordering::SeqCst);
                }
            }),
        );

        let connected = client
            .connect_pinned(host_ref, &[addr.to_string()])
            .await
            .unwrap();
        assert!(
            connected.latency_ms.is_some(),
            "latency_ms must be measured immediately on activation"
        );

        client
            .call("req-boot".into(), RemoteRequestPayload::SessionBootstrap)
            .await
            .unwrap();
        is_ready.store(true, Ordering::SeqCst);

        let streamed = tokio::time::timeout(Duration::from_secs(3), done_rx)
            .await
            .expect("timed out waiting for 30 streaming deltas")
            .unwrap();
        let expected: String = (1..=30).map(|i| format!("c{i} ")).collect();
        assert_eq!(streamed, expected);
        assert_eq!(client.state().last_cursor, 40);
        assert_eq!(
            state_emits_after_ready.load(Ordering::SeqCst),
            0,
            "streaming TurnDelta frames must NOT spam ollie-mobile://state re-renders"
        );

        // Concurrent RPC works cleanly on the same socket after burst
        let rpc = client
            .call("req-status".into(), RemoteRequestPayload::DevicesSelfStatus)
            .await
            .unwrap();
        assert!(rpc.ok);

        client.disconnect();
        srv.await.unwrap();
    }

    #[tokio::test]
    async fn supervisor_automatically_reconnects_after_unexpected_socket_drop() {
        let host_kp = StaticKeypair::generate().unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let host_ref = OllieHostRef {
            host_pubkey_b64: host_kp.public_key_b64(),
            fingerprint: host_kp.fingerprint(),
            display_name: "Mock Mac".into(),
        };

        let host_for_srv = host_kp.clone();
        let ref_for_srv = host_ref.clone();
        let srv = tokio::spawn(async move {
            // Connection 1: authenticate, then abruptly drop socket!
            let (sock1, _) = listener.accept().await.unwrap();
            let enc1 = accept_authenticated_mock(sock1, &host_for_srv, ref_for_srv.clone(), 1).await;
            drop(enc1);

            // Connection 2: accept automatic supervisor reconnect and serve RPC!
            let (sock2, _) = listener.accept().await.unwrap();
            let mut enc2 = accept_authenticated_mock(sock2, &host_for_srv, ref_for_srv, 2).await;
            if let WireFrame::Request(req) = enc2.recv_json::<WireFrame>().await.unwrap() {
                enc2.send_json(&WireFrame::Response(ControlResponse::ok(
                    req.request_id,
                    serde_json::json!({ "cursor": 2 }),
                )))
                .await
                .unwrap();
            }
            let _ = enc2.recv_json::<WireFrame>().await;
        });

        let (reconnected_tx, reconnected_rx) = oneshot::channel::<MobileConnectionState>();
        let reconnected_tx = Arc::new(Mutex::new(Some(reconnected_tx)));
        let reconnected_cb = Arc::clone(&reconnected_tx);

        let cfg = ClientResilienceConfig {
            initial_backoff: Duration::from_millis(40),
            max_backoff: Duration::from_millis(120),
            ..ClientResilienceConfig::default()
        };
        let client = LanControlClient::with_options(
            phone_kp,
            MobilePlatform::Ios,
            "Test iPhone".into(),
            cfg,
            Arc::new(|_| {}),
            Arc::new(move |st| {
                // Generation >= 2 reaching Resyncing proves automatic supervisor reconnection!
                if st.connection_generation >= 2 && st.phase == MobileLinkPhase::Resyncing {
                    if let Some(tx) = reconnected_cb.lock().take() {
                        let _ = tx.send(st);
                    }
                }
            }),
            Arc::new(|_| {}),
        );

        let first = client
            .connect_pinned(host_ref, &[addr.to_string()])
            .await
            .unwrap();
        assert_eq!(first.connection_generation, 1);

        // Zero user action: supervisor must detect the drop and reconnect automatically.
        let recovered = tokio::time::timeout(Duration::from_secs(3), reconnected_rx)
            .await
            .expect("supervisor failed to auto-reconnect after unexpected socket drop")
            .unwrap();
        assert!(recovered.link_ready);
        assert!(!recovered.reconnecting);
        assert_eq!(recovered.last_cursor, 2);

        let boot = client
            .call("req-reconn-boot".into(), RemoteRequestPayload::SessionBootstrap)
            .await
            .unwrap();
        assert!(boot.ok);
        assert_eq!(client.state().phase, MobileLinkPhase::Ready);

        client.disconnect();
        srv.await.unwrap();
    }

    #[tokio::test]
    async fn resume_connection_wakes_backed_off_supervisor_immediately() {
        let host_kp = StaticKeypair::generate().unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let host_ref = OllieHostRef {
            host_pubkey_b64: host_kp.public_key_b64(),
            fingerprint: host_kp.fingerprint(),
            display_name: "Mock Mac".into(),
        };

        let host_for_srv = host_kp.clone();
        let ref_for_srv = host_ref.clone();
        let srv = tokio::spawn(async move {
            let (sock1, _) = listener.accept().await.unwrap();
            let enc1 = accept_authenticated_mock(sock1, &host_for_srv, ref_for_srv.clone(), 1).await;
            drop(enc1);

            let (sock2, _) = listener.accept().await.unwrap();
            let mut enc2 = accept_authenticated_mock(sock2, &host_for_srv, ref_for_srv, 2).await;
            let _ = enc2.recv_json::<WireFrame>().await;
        });

        let (offline_tx, offline_rx) = oneshot::channel::<()>();
        let offline_tx = Arc::new(Mutex::new(Some(offline_tx)));
        let (reconn_tx, reconn_rx) = oneshot::channel::<MobileConnectionState>();
        let reconn_tx = Arc::new(Mutex::new(Some(reconn_tx)));

        // Very long initial backoff (30s) so the ONLY way reconnect succeeds within 1s is if
        // `resume_connection()` wakes the supervisor immediately!
        let cfg = ClientResilienceConfig {
            initial_backoff: Duration::from_secs(30),
            max_backoff: Duration::from_secs(30),
            ..ClientResilienceConfig::default()
        };
        let offline_cb = Arc::clone(&offline_tx);
        let reconn_cb = Arc::clone(&reconn_tx);
        let client = LanControlClient::with_options(
            phone_kp,
            MobilePlatform::Ios,
            "Test iPhone".into(),
            cfg,
            Arc::new(|_| {}),
            Arc::new(move |st| {
                if st.phase == MobileLinkPhase::Offline && st.reconnecting {
                    if let Some(tx) = offline_cb.lock().take() {
                        let _ = tx.send(());
                    }
                }
                if st.connection_generation >= 2 && st.phase == MobileLinkPhase::Resyncing {
                    if let Some(tx) = reconn_cb.lock().take() {
                        let _ = tx.send(st);
                    }
                }
            }),
            Arc::new(|_| {}),
        );

        client
            .connect_pinned(host_ref, &[addr.to_string()])
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), offline_rx)
            .await
            .expect("client should enter offline reconnecting state after drop")
            .unwrap();

        // Simulate iOS foreground wake -> must cancel the 30s backoff immediately!
        let started = Instant::now();
        let _ = client.resume_connection().await;
        let recovered = tokio::time::timeout(Duration::from_secs(2), reconn_rx)
            .await
            .expect("resume_connection must immediately wake backed-off supervisor")
            .unwrap();
        assert!(recovered.link_ready);
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "expected immediate wake, took {:?}",
            started.elapsed()
        );

        client.disconnect();
        srv.await.unwrap();
    }

    #[tokio::test]
    async fn zombie_socket_without_pong_is_detected_and_auto_reconnected() {
        let host_kp = StaticKeypair::generate().unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let host_ref = OllieHostRef {
            host_pubkey_b64: host_kp.public_key_b64(),
            fingerprint: host_kp.fingerprint(),
            display_name: "Mock Mac".into(),
        };

        let host_for_srv = host_kp.clone();
        let ref_for_srv = host_ref.clone();
        let srv = tokio::spawn(async move {
            // Connection 1: stays open (half-open zombie) and deliberately NEVER replies to Ping!
            let (sock1, _) = listener.accept().await.unwrap();
            let _zombie_enc =
                accept_authenticated_mock(sock1, &host_for_srv, ref_for_srv.clone(), 1).await;

            // Connection 2: once client detects zombie Pong timeout and reconnects, answer cleanly!
            let (sock2, _) = listener.accept().await.unwrap();
            let mut enc2 = accept_authenticated_mock(sock2, &host_for_srv, ref_for_srv, 2).await;
            let _ = enc2.recv_json::<WireFrame>().await;
            drop(_zombie_enc);
        });

        let (reconn_tx, reconn_rx) = oneshot::channel::<MobileConnectionState>();
        let reconn_tx = Arc::new(Mutex::new(Some(reconn_tx)));
        let reconn_cb = Arc::clone(&reconn_tx);

        let cfg = ClientResilienceConfig {
            ping_interval: Duration::from_millis(80),
            pong_deadline: Duration::from_millis(120),
            resume_probe_deadline: Duration::from_millis(100),
            initial_backoff: Duration::from_millis(30),
            max_backoff: Duration::from_millis(100),
            ..ClientResilienceConfig::default()
        };
        let client = LanControlClient::with_options(
            phone_kp,
            MobilePlatform::Ios,
            "Test iPhone".into(),
            cfg,
            Arc::new(|_| {}),
            Arc::new(move |st| {
                if st.connection_generation >= 2 && st.phase == MobileLinkPhase::Resyncing {
                    if let Some(tx) = reconn_cb.lock().take() {
                        let _ = tx.send(st);
                    }
                }
            }),
            Arc::new(|_| {}),
        );

        let st1 = client
            .connect_pinned(host_ref, &[addr.to_string()])
            .await
            .unwrap();
        assert_eq!(st1.connection_generation, 1);

        // Zombie socket must be caught by Pong deadline and auto-reconnected on gen 2!
        let st2 = tokio::time::timeout(Duration::from_secs(3), reconn_rx)
            .await
            .expect("zombie socket was not detected and reconnected within deadline")
            .unwrap();
        assert_eq!(st2.connection_generation, 2);
        assert!(st2.link_ready);

        client.disconnect();
        srv.await.unwrap();
    }

    #[tokio::test]
    async fn resume_connection_detects_silent_zombie_socket_immediately_and_disconnect_stops_supervisor() {
        let host_kp = StaticKeypair::generate().unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let host_ref = OllieHostRef {
            host_pubkey_b64: host_kp.public_key_b64(),
            fingerprint: host_kp.fingerprint(),
            display_name: "Mock Mac".into(),
        };

        let host_for_srv = host_kp.clone();
        let ref_for_srv = host_ref.clone();
        let srv = tokio::spawn(async move {
            // Connection 1: half-open zombie (never responds to Ping).
            let (sock1, _) = listener.accept().await.unwrap();
            let _zombie = accept_authenticated_mock(sock1, &host_for_srv, ref_for_srv.clone(), 1).await;

            // Connection 2: healthy replacement socket after `resume_connection` probe fails.
            let (sock2, _) = listener.accept().await.unwrap();
            let mut enc2 = accept_authenticated_mock(sock2, &host_for_srv, ref_for_srv, 2).await;
            let _ = enc2.recv_json::<WireFrame>().await;
            drop(_zombie);
        });

        let (reconn_tx, reconn_rx) = oneshot::channel::<MobileConnectionState>();
        let reconn_tx = Arc::new(Mutex::new(Some(reconn_tx)));
        let reconn_cb = Arc::clone(&reconn_tx);

        // Long 60s ping interval so ONLY `resume_connection()`'s tight probe can detect the zombie!
        let cfg = ClientResilienceConfig {
            ping_interval: Duration::from_secs(60),
            pong_deadline: Duration::from_secs(60),
            resume_probe_deadline: Duration::from_millis(120),
            initial_backoff: Duration::from_secs(30),
            max_backoff: Duration::from_secs(30),
            ..ClientResilienceConfig::default()
        };
        let client = LanControlClient::with_options(
            phone_kp,
            MobilePlatform::Ios,
            "Test iPhone".into(),
            cfg,
            Arc::new(|_| {}),
            Arc::new(move |st| {
                if st.connection_generation >= 2 && st.phase == MobileLinkPhase::Resyncing {
                    if let Some(tx) = reconn_cb.lock().take() {
                        let _ = tx.send(st);
                    }
                }
            }),
            Arc::new(|_| {}),
        );

        client
            .connect_pinned(host_ref, &[addr.to_string()])
            .await
            .unwrap();

        // Foreground wake probes the zombie socket, closes it in ~120ms, and immediately reconnects!
        let _ = client.resume_connection().await;
        let st2 = tokio::time::timeout(Duration::from_secs(2), reconn_rx)
            .await
            .expect("resume_connection probe must detect zombie and auto-reconnect")
            .unwrap();
        assert_eq!(st2.connection_generation, 2);
        assert!(st2.link_ready);

        // Explicit disconnect must stop auto-reconnect and keep reconnecting=false.
        client.disconnect();
        let after_disc = client.state();
        assert_eq!(after_disc.phase, MobileLinkPhase::Offline);
        assert!(!after_disc.reconnecting);
        assert!(!after_disc.link_ready);
        srv.await.unwrap();
    }

    #[tokio::test]
    async fn restore_pinned_host_stops_after_max_auto_reconnect_attempts_and_forget_clears_host() {
        let host_kp = StaticKeypair::generate().unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        // Bind and immediately drop a loopback listener so the port refuses connections fast.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = listener.local_addr().unwrap().to_string();
        drop(listener);

        let host_ref = OllieHostRef {
            host_pubkey_b64: host_kp.public_key_b64(),
            fingerprint: host_kp.fingerprint(),
            display_name: "Offline Mac".into(),
        };

        let cleared = Arc::new(AtomicBool::new(false));
        let cleared_cb = Arc::clone(&cleared);
        let cfg = ClientResilienceConfig {
            initial_backoff: Duration::from_millis(20),
            max_backoff: Duration::from_millis(50),
            max_auto_reconnect_attempts: 1,
            ..ClientResilienceConfig::default()
        };
        let client = LanControlClient::with_options(
            phone_kp,
            MobilePlatform::Ios,
            "Test iPhone".into(),
            cfg,
            Arc::new(|_| {}),
            Arc::new(|_| {}),
            Arc::new(move |target| {
                if target.is_none() {
                    cleared_cb.store(true, Ordering::SeqCst);
                }
            }),
        );

        client.restore_pinned_host(PinnedHostTarget {
            host: host_ref,
            endpoints: vec![closed_addr],
        });

        // Supervisor must stop cleanly after max_auto_reconnect_attempts instead of looping forever.
        let stopped = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let st = client.state();
                if !st.reconnecting && st.phase == MobileLinkPhase::Offline && st.reconnect_attempt >= 1 {
                    return st;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("supervisor did not stop after reaching max_auto_reconnect_attempts");

        assert_eq!(stopped.phase, MobileLinkPhase::Offline);
        assert!(!stopped.reconnecting);
        assert_eq!(stopped.reconnect_attempt, 1);

        client.forget_pinned_host();
        assert!(cleared.load(Ordering::SeqCst));
        let after_forget = client.state();
        assert_eq!(after_forget.phase, MobileLinkPhase::Unpaired);
        assert!(after_forget.host.is_none());
    }

    #[tokio::test]
    async fn devices_self_status_does_not_unlock_control_ready_and_scope_changed_relocks_gate() {
        use ollie_control_protocol::ControlEventPayload;

        let host_kp = StaticKeypair::generate().unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let host_ref = OllieHostRef {
            host_pubkey_b64: host_kp.public_key_b64(),
            fingerprint: host_kp.fingerprint(),
            display_name: "Mock Mac".into(),
        };

        let (send_scope_tx, send_scope_rx) = oneshot::channel::<()>();
        let host_for_srv = host_kp.clone();
        let ref_for_srv = host_ref.clone();
        let srv = tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            let mut enc = accept_authenticated_mock(sock, &host_for_srv, ref_for_srv, 10).await;

            // 1. Answer SessionBootstrap
            if let WireFrame::Request(req) = enc.recv_json::<WireFrame>().await.unwrap() {
                assert!(matches!(req.payload, RemoteRequestPayload::SessionBootstrap));
                enc.send_json(&WireFrame::Response(ControlResponse::ok(
                    req.request_id,
                    serde_json::json!({ "cursor": 10 }),
                )))
                .await
                .unwrap();
            }

            // Wait until client has transitioned to Ready before pushing ScopeChanged
            let _ = send_scope_rx.await;

            // 2. Push ScopeChanged { resync_required: true }
            enc.send_json(&WireFrame::Event(Box::new(SequencedControlEvent {
                server_epoch: "epoch-1".into(),
                cursor: 11,
                auth_version: 2,
                payload: ControlEventPayload::ScopeChanged {
                    auth_version: 2,
                    resync_required: true,
                },
            })))
            .await
            .unwrap();

            // 3. Answer second SessionBootstrap after resync
            if let WireFrame::Request(req) = enc.recv_json::<WireFrame>().await.unwrap() {
                assert!(matches!(req.payload, RemoteRequestPayload::SessionBootstrap));
                enc.send_json(&WireFrame::Response(ControlResponse::ok(
                    req.request_id,
                    serde_json::json!({ "cursor": 11 }),
                )))
                .await
                .unwrap();
            }
            let _ = enc.recv_json::<WireFrame>().await;
        });

        let (resync_tx, resync_rx) = oneshot::channel::<MobileConnectionState>();
        let resync_tx = Arc::new(Mutex::new(Some(resync_tx)));
        let ready_once = Arc::new(AtomicBool::new(false));
        let resync_cb = Arc::clone(&resync_tx);
        let ready_cb = Arc::clone(&ready_once);

        let client = LanControlClient::new(
            phone_kp,
            MobilePlatform::Ios,
            "Test iPhone".into(),
            Arc::new(|_| {}),
            Arc::new(move |st| {
                if st.phase == MobileLinkPhase::Ready {
                    ready_cb.store(true, Ordering::SeqCst);
                } else if ready_cb.load(Ordering::SeqCst)
                    && st.phase == MobileLinkPhase::Resyncing
                    && !st.control_ready
                {
                    if let Some(tx) = resync_cb.lock().take() {
                        let _ = tx.send(st);
                    }
                }
            }),
        );

        client
            .connect_pinned(host_ref, &[addr.to_string()])
            .await
            .unwrap();

        // DevicesSelfStatus must NOT bypass or unlock the control_ready gate before bootstrap!
        let err = client
            .call(
                "req-status-early".into(),
                RemoteRequestPayload::DevicesSelfStatus,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, RemoteErrorCode::ResyncRequired);
        assert!(!client.state().control_ready);

        // SessionBootstrap unlocks control_ready
        client
            .call("req-boot-1".into(), RemoteRequestPayload::SessionBootstrap)
            .await
            .unwrap();
        assert!(client.state().control_ready);
        assert_eq!(client.state().phase, MobileLinkPhase::Ready);

        // Now trigger ScopeChanged { resync_required: true } from Desktop!
        let _ = send_scope_tx.send(());

        // Wait for ScopeChanged { resync_required: true } to re-lock control_ready!
        let relocked = tokio::time::timeout(Duration::from_secs(2), resync_rx)
            .await
            .expect("ScopeChanged { resync_required: true } must reset phase to Resyncing")
            .unwrap();
        assert!(!relocked.control_ready);
        assert_eq!(relocked.phase, MobileLinkPhase::Resyncing);

        // Writes must be blocked again until resync completes
        let err2 = client
            .call(
                "req-write-relocked".into(),
                RemoteRequestPayload::MessagesSend {
                    thread_id: "t1".into(),
                    prompt: "blocked".into(),
                    attachments: vec![],
                    expected_history_epoch: None,
                    expected_queue_revision: None,
                    execution_mode: None,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(err2.code, RemoteErrorCode::ResyncRequired);

        // Re-bootstrap unlocks Ready again
        client
            .call("req-boot-2".into(), RemoteRequestPayload::SessionBootstrap)
            .await
            .unwrap();
        assert!(client.state().control_ready);
        assert_eq!(client.state().phase, MobileLinkPhase::Ready);

        client.disconnect();
        srv.await.unwrap();
    }

    #[tokio::test]
    async fn forget_pinned_host_during_pairing_aborts_late_approval_without_persisting_host() {
        use ollie_control_protocol::build_pairing_qr_uri;

        let host_kp = StaticKeypair::generate().unwrap();
        let phone_kp = StaticKeypair::generate().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let host_ref = OllieHostRef {
            host_pubkey_b64: host_kp.public_key_b64(),
            fingerprint: host_kp.fingerprint(),
            display_name: "Mock Mac".into(),
        };
        let qr_uri = build_pairing_qr_uri(
            "inv-cancel-1",
            &host_kp.public_key_b64(),
            "Mock Mac",
            &[addr.to_string()],
            "secret_128bit_token_value",
        );

        let (approve_tx, approve_rx) = oneshot::channel::<()>();
        let host_for_srv = host_kp.clone();
        let ref_for_srv = host_ref.clone();
        let srv = tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            let mut ws = accept_ws(sock).await.unwrap();
            let m1 = ws.read_binary().await.unwrap();
            let accepted = NoiseResponder::new(&host_for_srv)
                .unwrap()
                .accept(&m1, b"ollie-v1")
                .unwrap();
            ws.write_binary(&accepted.reply_msg).await.unwrap();
            let mut enc = EncryptedWsStream {
                ws,
                noise: accepted.transport,
            };
            enc.send_json(&HandshakeServerPayload::PairingPending {
                protocol_version: PROTOCOL_VERSION,
                request_id: "preq-cancel".into(),
                host: ref_for_srv,
            })
            .await
            .unwrap();
            let _ = approve_rx.await;
            // Send a late approval after client already called forget_pinned_host()
            let _ = enc
                .send_json(&WireFrame::PairingDecision {
                    approved: true,
                    device_id: Some("mdev-late".into()),
                    auth_version: Some(1),
                    server_epoch: Some("epoch-late".into()),
                    error: None,
                })
                .await;
        });

        let saved_any = Arc::new(AtomicBool::new(false));
        let saved_cb = Arc::clone(&saved_any);
        let client = LanControlClient::with_pinned_store(
            phone_kp,
            MobilePlatform::Ios,
            "Test iPhone".into(),
            Arc::new(|_| {}),
            Arc::new(|_| {}),
            Arc::new(move |target| {
                if target.is_some() {
                    saved_cb.store(true, Ordering::SeqCst);
                }
            }),
        );

        let pending = client.pair_with_qr(&qr_uri).await.unwrap();
        assert_eq!(pending.phase, MobileLinkPhase::PairingPending);
        let gen_before = pending.connection_generation;

        // User cancels/forgets while pairing is pending!
        client.forget_pinned_host();
        assert!(client.state().connection_generation > gen_before);
        assert_eq!(client.state().phase, MobileLinkPhase::Unpaired);

        let _ = approve_tx.send(());
        let _ = srv.await;
        tokio::time::sleep(Duration::from_millis(80)).await;

        assert!(
            !saved_any.load(Ordering::SeqCst),
            "late approval after forget_pinned_host must NEVER persist pinned host"
        );
        assert_eq!(client.state().phase, MobileLinkPhase::Unpaired);
        assert!(!client.state().link_ready);
    }

    #[test]
    fn merge_endpoints_filters_public_ips_and_caps_at_max() {
        let mut raw = vec![
            "8.8.8.8:51820".to_owned(),
            "0.0.0.0:51820".to_owned(),
            "192.168.1.5:0".to_owned(),
            "example.com:51820".to_owned(),
        ];
        for i in 1..=20u8 {
            raw.push(format!("192.168.1.{i}:51820"));
        }
        let merged = merge_endpoints(Some("127.0.0.1:51820"), &raw, &[]);
        assert_eq!(merged.len(), MAX_SAVED_ENDPOINTS);
        assert_eq!(merged[0], "127.0.0.1:51820");
        assert!(!merged.iter().any(|e| e.starts_with("8.8.8.8")));
        assert!(!merged.iter().any(|e| e.starts_with("0.0.0.0")));
    }
}
