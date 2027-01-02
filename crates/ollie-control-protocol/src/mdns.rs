//! Lightweight zero-dependency LAN mDNS/UDP discovery helper for `_ollie._tcp.local.`.
//!
//! Advertises ONLY non-sensitive discovery metadata (`protocol_version`, `pubkey_tag`,
//! `host_pubkey_b64`, `host_name`, `port`) and NEVER leaks project names, paths, or pairing secrets.

use crate::identity::{decode_pubkey_b64, pubkey_fingerprint, pubkey_short_tag};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4};
use std::time::Duration;
use tokio::net::UdpSocket;

pub const OLLIE_LAN_DISCOVERY_GROUP: Ipv4Addr = Ipv4Addr::new(224, 0, 0, 251);
/// Dedicated Ollie LAN discovery UDP port (avoids conflicting with OS Bonjour daemon on 5353
/// while staying multicast-capable on standard Wi-Fi networks).
pub const OLLIE_LAN_DISCOVERY_PORT: u16 = 5354;
pub const OLLIE_MDNS_SERVICE_TYPE: &str = "_ollie._tcp.local.";
pub const MAX_DISCOVERY_ENDPOINTS: usize = 8;
pub const MAX_DISCOVERY_HOSTS: usize = 32;

/// Return true if `ip` is strictly a private LAN, link-local, CGNAT, or loopback address.
/// Rejects public Internet IPs, unspecified (`0.0.0.0`/`::`), multicast, and broadcast addresses.
pub fn is_valid_lan_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            if v4.is_unspecified() || v4.is_multicast() || v4.is_broadcast() {
                return false;
            }
            let octets = v4.octets();
            let is_cgnat = octets[0] == 100 && (64..=127).contains(&octets[1]);
            v4.is_private() || v4.is_loopback() || v4.is_link_local() || is_cgnat
        }
        IpAddr::V6(v6) => {
            if v6.is_unspecified() || v6.is_multicast() {
                return false;
            }
            let seg0 = v6.segments()[0];
            let is_ula = (seg0 & 0xfe00) == 0xfc00;
            let is_link_local = (seg0 & 0xffc0) == 0xfe80;
            v6.is_loopback() || is_ula || is_link_local
        }
    }
}

/// Return true if `addr` is a non-zero port on a valid LAN/loopback IP address.
pub fn is_valid_lan_socket_addr(addr: SocketAddr) -> bool {
    addr.port() != 0 && is_valid_lan_ip(addr.ip())
}

/// Parse and validate an `IP:port` string as a private LAN or loopback socket address.
pub fn is_valid_lan_endpoint(raw: &str) -> bool {
    raw.trim()
        .parse::<SocketAddr>()
        .is_ok_and(is_valid_lan_socket_addr)
}

fn sanitize_host_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .take(64)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "Ollie Desktop".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn process_announcement(
    beacon: LanDiscoveryBeacon,
    src: SocketAddr,
    filter_host_tag: Option<&str>,
    found: &mut Vec<DiscoveredLanHost>,
) {
    if beacon.service != OLLIE_MDNS_SERVICE_TYPE || beacon.port == 0 {
        return;
    }
    let Ok(pubkey) = decode_pubkey_b64(&beacon.host_pubkey_b64) else {
        return;
    };
    let derived_fingerprint = pubkey_fingerprint(&pubkey);
    let derived_tag = pubkey_short_tag(&pubkey);
    if let Some(want_tag) = filter_host_tag {
        if derived_tag != want_tag {
            return;
        }
    }

    let mut endpoints = Vec::<String>::new();
    let src_addr = SocketAddr::new(src.ip(), beacon.port);
    if is_valid_lan_socket_addr(src_addr) {
        endpoints.push(src_addr.to_string());
    }
    for raw_ep in beacon.lan_endpoints {
        if endpoints.len() >= MAX_DISCOVERY_ENDPOINTS {
            break;
        }
        if let Ok(addr) = raw_ep.trim().parse::<SocketAddr>() {
            if is_valid_lan_socket_addr(addr) {
                let normalized = addr.to_string();
                if !endpoints.contains(&normalized) {
                    endpoints.push(normalized);
                }
            }
        }
    }
    if endpoints.is_empty() {
        return;
    }

    let canonical_pubkey_b64 = URL_SAFE_NO_PAD.encode(pubkey);
    if let Some(existing) = found
        .iter_mut()
        .find(|h| h.host_pubkey_b64 == canonical_pubkey_b64)
    {
        for ep in endpoints {
            if existing.endpoints.len() >= MAX_DISCOVERY_ENDPOINTS {
                break;
            }
            if !existing.endpoints.contains(&ep) {
                existing.endpoints.push(ep);
            }
        }
    } else if found.len() < MAX_DISCOVERY_HOSTS {
        found.push(DiscoveredLanHost {
            host_pubkey_b64: canonical_pubkey_b64,
            host_fingerprint: derived_fingerprint,
            host_tag: derived_tag,
            host_name: sanitize_host_name(&beacon.host_name),
            endpoints,
            source_ip: src.ip().to_string(),
        });
    }
}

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
                    process_announcement(beacon, src, filter_host_tag.as_deref(), &mut found);
                }
            }
            _ => break,
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::StaticKeypair;

    #[test]
    fn process_announcement_derives_fingerprint_and_tag_locally_and_filters_endpoints() {
        let kp = StaticKeypair::generate().unwrap();
        let expected_fp = kp.fingerprint();
        let expected_tag = pubkey_short_tag(&kp.public_key);
        let src: SocketAddr = "192.168.1.10:5354".parse().unwrap();

        let mut lan_endpoints = vec![
            "8.8.8.8:51820".to_owned(),      // public IP -> rejected
            "0.0.0.0:51820".to_owned(),      // unspecified -> rejected
            "192.168.1.11:0".to_owned(),     // port 0 -> rejected
            "evil.example:51820".to_owned(), // hostname -> rejected
            "10.0.0.5:51820".to_owned(),     // valid RFC1918
            "172.16.0.2:51820".to_owned(),   // valid RFC1918
            "127.0.0.1:51820".to_owned(),    // valid loopback
            "100.64.1.2:51820".to_owned(),   // valid CGNAT
        ];
        // Add extra valid private endpoints to exceed MAX_DISCOVERY_ENDPOINTS (8).
        for i in 20..35u8 {
            lan_endpoints.push(format!("192.168.1.{i}:51820"));
        }

        let beacon = LanDiscoveryBeacon {
            service: OLLIE_MDNS_SERVICE_TYPE.to_owned(),
            protocol_version: 1,
            host_pubkey_b64: kp.public_key_b64(),
            // Deliberately spoofed fingerprint and tag!
            host_fingerprint: "ollie:0000:0000:0000:0000".to_owned(),
            host_tag: "deadbeef".to_owned(),
            host_name: "Desktop\x07Test".to_owned(),
            port: 51820,
            lan_endpoints,
        };

        // Filter by spoofed tag must NOT match; filter by derived tag MUST match.
        let mut wrong_filter = Vec::new();
        process_announcement(beacon.clone(), src, Some("deadbeef"), &mut wrong_filter);
        assert!(wrong_filter.is_empty());

        let mut found = Vec::new();
        process_announcement(beacon, src, Some(&expected_tag), &mut found);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].host_fingerprint, expected_fp);
        assert_eq!(found[0].host_tag, expected_tag);
        assert_eq!(found[0].host_name, "DesktopTest");
        assert_eq!(found[0].endpoints.len(), MAX_DISCOVERY_ENDPOINTS);
        assert_eq!(found[0].endpoints[0], "192.168.1.10:51820");
        assert!(!found[0].endpoints.iter().any(|e| e.starts_with("8.8.8.8")));
        assert!(!found[0].endpoints.iter().any(|e| e.starts_with("0.0.0.0")));
        assert!(!found[0].endpoints.iter().any(|e| e.ends_with(":0")));
        assert!(!found[0].endpoints.iter().any(|e| e.contains("evil.example")));
    }

    #[test]
    fn process_announcement_rejects_port_zero_invalid_key_and_caps_hosts() {
        let kp = StaticKeypair::generate().unwrap();
        let src: SocketAddr = "192.168.1.5:5354".parse().unwrap();
        let mut found = Vec::new();

        // Port 0 rejected
        process_announcement(
            LanDiscoveryBeacon {
                service: OLLIE_MDNS_SERVICE_TYPE.to_owned(),
                protocol_version: 1,
                host_pubkey_b64: kp.public_key_b64(),
                host_fingerprint: String::new(),
                host_tag: String::new(),
                host_name: "ZeroPort".to_owned(),
                port: 0,
                lan_endpoints: vec!["192.168.1.5:51820".to_owned()],
            },
            src,
            None,
            &mut found,
        );
        assert!(found.is_empty());

        // Invalid public key rejected
        process_announcement(
            LanDiscoveryBeacon {
                service: OLLIE_MDNS_SERVICE_TYPE.to_owned(),
                protocol_version: 1,
                host_pubkey_b64: "not-a-valid-32-byte-key".to_owned(),
                host_fingerprint: String::new(),
                host_tag: String::new(),
                host_name: "BadKey".to_owned(),
                port: 51820,
                lan_endpoints: vec!["192.168.1.5:51820".to_owned()],
            },
            src,
            None,
            &mut found,
        );
        assert!(found.is_empty());

        // Host cap at MAX_DISCOVERY_HOSTS (32)
        for i in 0..(MAX_DISCOVERY_HOSTS + 10) {
            let k = StaticKeypair::generate().unwrap();
            process_announcement(
                LanDiscoveryBeacon {
                    service: OLLIE_MDNS_SERVICE_TYPE.to_owned(),
                    protocol_version: 1,
                    host_pubkey_b64: k.public_key_b64(),
                    host_fingerprint: String::new(),
                    host_tag: String::new(),
                    host_name: format!("Host-{i}"),
                    port: 51820,
                    lan_endpoints: vec![],
                },
                src,
                None,
                &mut found,
            );
        }
        assert_eq!(found.len(), MAX_DISCOVERY_HOSTS);
    }
}
