//! Lightweight zero-dependency LAN mDNS/UDP discovery helper for `_ollie._tcp.local.`.
//!
//! Advertises ONLY non-sensitive discovery metadata (`protocol_version`, `pubkey_tag`,
//! `host_pubkey_b64`, `host_name`, `port`) and NEVER leaks project names, paths, or pairing secrets.

use serde::{Deserialize, Serialize};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::time::Duration;
use tokio::net::UdpSocket;

pub const OLLIE_LAN_DISCOVERY_GROUP: Ipv4Addr = Ipv4Addr::new(224, 0, 0, 251);
/// Dedicated Ollie LAN discovery UDP port (avoids conflicting with OS Bonjour daemon on 5353
/// while staying multicast-capable on standard Wi-Fi networks).
pub const OLLIE_LAN_DISCOVERY_PORT: u16 = 5354;
pub const OLLIE_MDNS_SERVICE_TYPE: &str = "_ollie._tcp.local.";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanDiscoveryBeacon {
    pub service: String,
    pub protocol_version: u32,
    pub host_pubkey_b64: String,
    pub host_fingerprint: String,
    pub host_tag: String,
    pub host_name: String,
    pub port: u16,
    pub lan_endpoints: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DiscoveryDatagram {
    Query {
        service: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        filter_host_tag: Option<String>,
    },
    Announce(LanDiscoveryBeacon),
}

/// Discovered Desktop Ollie host on the local network.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredLanHost {
    pub host_pubkey_b64: String,
    pub host_fingerprint: String,
    pub host_tag: String,
    pub host_name: String,
    pub endpoints: Vec<String>,
    pub source_ip: String,
}

/// Actively probe the LAN for Ollie Desktop hosts (used on Mobile discovery screen and DHCP IP rebind).
pub async fn discover_lan_hosts(
    timeout: Duration,
    filter_host_tag: Option<String>,
) -> Vec<DiscoveredLanHost> {
    let Ok(sock) = UdpSocket::bind("0.0.0.0:0").await else {
        return Vec::new();
    };
    let _ = sock.set_broadcast(true);
    let _ = sock.set_multicast_loop_v4(true);

    let query = DiscoveryDatagram::Query {
        service: OLLIE_MDNS_SERVICE_TYPE.to_owned(),
        filter_host_tag: filter_host_tag.clone(),
    };
    let Ok(payload) = serde_json::to_vec(&query) else {
        return Vec::new();
    };

    let mcast_target = SocketAddr::V4(SocketAddrV4::new(
        OLLIE_LAN_DISCOVERY_GROUP,
        OLLIE_LAN_DISCOVERY_PORT,
    ));
    let bcast_target = SocketAddr::V4(SocketAddrV4::new(
        Ipv4Addr::BROADCAST,
        OLLIE_LAN_DISCOVERY_PORT,
    ));
    let _ = sock.send_to(&payload, mcast_target).await;
    let _ = sock.send_to(&payload, bcast_target).await;

    let mut found = Vec::<DiscoveredLanHost>::new();
    let deadline = tokio::time::Instant::now() + timeout;
    let mut buf = [0u8; 4096];

    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            break;
        }
        let rem = deadline - now;
        match tokio::time::timeout(rem, sock.recv_from(&mut buf)).await {
            Ok(Ok((n, src))) => {
                if let Ok(DiscoveryDatagram::Announce(beacon)) =
                    serde_json::from_slice::<DiscoveryDatagram>(&buf[..n])
                {
                    if beacon.service != OLLIE_MDNS_SERVICE_TYPE {
                        continue;
                    }
                    if let Some(ref want_tag) = filter_host_tag {
                        if &beacon.host_tag != want_tag {
                            continue;
                        }
                    }
                    let mut endpoints = beacon.lan_endpoints;
                    let src_ep = format!("{}:{}", src.ip(), beacon.port);
                    if !endpoints.contains(&src_ep) {
                        endpoints.insert(0, src_ep);
                    }
                    if let Some(existing) = found
                        .iter_mut()
                        .find(|h| h.host_pubkey_b64 == beacon.host_pubkey_b64)
                    {
                        for ep in endpoints {
                            if !existing.endpoints.contains(&ep) {
                                existing.endpoints.push(ep);
                            }
                        }
                    } else {
                        found.push(DiscoveredLanHost {
                            host_pubkey_b64: beacon.host_pubkey_b64,
                            host_fingerprint: beacon.host_fingerprint,
                            host_tag: beacon.host_tag,
                            host_name: beacon.host_name,
                            endpoints,
                            source_ip: src.ip().to_string(),
                        });
                    }
                }
            }
            _ => break,
        }
    }
    found
}
