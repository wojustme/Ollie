//! LAN IPv4 interface enumeration (filtering loopback & virtual tunnel adapters)
//! and lightweight mDNS/UDP multicast responder (`_ollie._tcp.local.`).

use ollie_control_protocol::mdns::{
    DiscoveryDatagram, LanDiscoveryBeacon, OLLIE_LAN_DISCOVERY_GROUP, OLLIE_LAN_DISCOVERY_PORT,
    OLLIE_MDNS_SERVICE_TYPE,
};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket as StdUdpSocket};
use tokio::net::UdpSocket;
use tokio::sync::watch;
use tracing::{debug, warn};

fn is_usable_lan_ipv4(ip: Ipv4Addr) -> bool {
    if ip.is_loopback() || ip.is_unspecified() || ip.is_link_local() || ip.is_multicast() {
        return false;
    }
    // Exclude RFC 2544 / common VPN virtual ranges like 198.18.0.0/15 (Surge/Clash fake-ip)
    let octets = ip.octets();
    if octets[0] == 198 && (octets[1] == 18 || octets[1] == 19) {
        return false;
    }
    // Prefer RFC 1918 private LAN ranges or CGNAT (100.64.0.0/10, e.g. Tailscale/office LAN)
    ip.is_private() || (octets[0] == 100 && (64..=127).contains(&octets[1]))
}

/// Enumerate candidate LAN `IP:port` endpoints for QR code embedding and mDNS announcements.
pub fn enumerate_lan_endpoints(port: u16) -> Vec<String> {
    let mut ips: Vec<Ipv4Addr> = Vec::new();

    // Primary route-selected outbound interface (fast, cross-platform, no syscalls/subprocess).
    for probe in ["192.168.1.1:80", "10.0.0.1:80", "1.1.1.1:80"] {
        if let Ok(sock) = StdUdpSocket::bind("0.0.0.0:0") {
            if sock.connect(probe).is_ok() {
                if let Ok(SocketAddr::V4(v4)) = sock.local_addr() {
                    let ip = *v4.ip();
                    if is_usable_lan_ipv4(ip) && !ips.contains(&ip) {
                        ips.push(ip);
                    }
                }
            }
        }
    }

    // Fallback to loopback when running on an isolated offline host or CI sandbox.
    if ips.is_empty() {
        ips.push(Ipv4Addr::LOCALHOST);
    }

    ips.into_iter()
        .map(|ip| format!("{ip}:{port}"))
        .collect()
}

/// Derive a clean human-friendly host display name for pairing screens and mDNS beacons.
pub fn default_host_display_name() -> String {
    for var in ["HOSTNAME", "COMPUTERNAME"] {
        if let Ok(val) = std::env::var(var) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return trimmed.to_owned();
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("scutil")
            .args(["--get", "ComputerName"])
            .output()
        {
            if out.status.success() {
                let name = String::from_utf8_lossy(&out.stdout).trim().to_owned();
                if !name.is_empty() {
                    return name;
                }
            }
        }
    }
    "Ollie Desktop".to_owned()
}

/// Spawn a lightweight LAN multicast discovery responder task that replies to
/// `DiscoveryDatagram::Query` packets for `_ollie._tcp.local.` until `shutdown` fires.
pub async fn spawn_mdns_responder(
    beacon: LanDiscoveryBeacon,
    mut shutdown: watch::Receiver<bool>,
) -> bool {
    let bind_addr = SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, OLLIE_LAN_DISCOVERY_PORT);
    let sock = match UdpSocket::bind(bind_addr).await {
        Ok(s) => s,
        Err(err) => {
            debug!(error = %err, "LAN discovery responder port unavailable; continuing with QR/manual IP");
            return false;
        }
    };
    if let Err(err) = sock.join_multicast_v4(OLLIE_LAN_DISCOVERY_GROUP, Ipv4Addr::UNSPECIFIED) {
        warn!(error = %err, "failed to join LAN discovery multicast group");
    }
    let _ = sock.set_multicast_loop_v4(true);

    let announce_bytes = match serde_json::to_vec(&DiscoveryDatagram::Announce(beacon.clone())) {
        Ok(b) => b,
        Err(_) => return false,
    };

    tokio::spawn(async move {
        let mut buf = [0u8; 2048];
        loop {
            tokio::select! {
                res = shutdown.changed() => {
                    if res.is_err() || *shutdown.borrow() {
                        break;
                    }
                }
                recv = sock.recv_from(&mut buf) => {
                    let Ok((n, peer)) = recv else { continue };
                    let Ok(DiscoveryDatagram::Query { service, filter_host_tag }) =
                        serde_json::from_slice::<DiscoveryDatagram>(&buf[..n])
                    else {
                        continue;
                    };
                    if service != OLLIE_MDNS_SERVICE_TYPE {
                        continue;
                    }
                    if let Some(ref want) = filter_host_tag {
                        if want != &beacon.host_tag {
                            continue;
                        }
                    }
                    // Only reply to private LAN or loopback peers.
                    let allowed_peer = match peer.ip() {
                        IpAddr::V4(v4) => v4.is_loopback() || is_usable_lan_ipv4(v4),
                        IpAddr::V6(v6) => v6.is_loopback(),
                    };
                    if allowed_peer {
                        let _ = sock.send_to(&announce_bytes, peer).await;
                    }
                }
            }
        }
    });
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn watch_shutdown_loop_exits_cleanly_when_sender_is_dropped() {
        let (tx, mut rx) = watch::channel(false);
        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    res = rx.changed() => {
                        if res.is_err() || *rx.borrow() {
                            break;
                        }
                    }
                }
            }
        });
        drop(tx);
        tokio::time::timeout(std::time::Duration::from_secs(1), task)
            .await
            .expect("dropping shutdown_tx must exit loop without spinning")
            .unwrap();
    }
}
