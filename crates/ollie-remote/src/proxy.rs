//! Validate the SSH-assigned listener before sending any Codex traffic.
use super::Result;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use crate::ForwardedProxy;
use serde::{de::DeserializeOwned, Serialize};
use std::{collections::BTreeMap, io};

const LOOPBACK_IPV4_HEX: &str = "0100007F";
const LOOPBACK_IPV6_HEX: &str = "00000000000000000000000001000000";

fn parse_euid_from_proc_status(status: &str) -> Option<u32> {
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("Uid:") {
            // Format: Uid: <real> <effective> <saved> <fs>
            return rest.split_ascii_whitespace().nth(1)?.parse::<u32>().ok();
        }
    }
    None
}

fn check_listeners(
    port: u16,
    sockets: &str,
    is_v6: bool,
    expected_uid: Option<u32>,
) -> Result<bool> {
    let expected_loopback = if is_v6 {
        LOOPBACK_IPV6_HEX
    } else {
        LOOPBACK_IPV4_HEX
    };
    let mut found = false;
    for line in sockets.lines() {
        let fields: Vec<&str> = line.split_ascii_whitespace().collect();
        let Some((addr, hex)) = fields.get(1).and_then(|s| s.split_once(':')) else {
            continue;
        };
        if fields.get(3).copied() != Some("0A") || u16::from_str_radix(hex, 16).ok() != Some(port) {
            continue;
        }
        // Reject ANY listening socket on this port whose bind address is not strictly loopback
        // (covers GatewayPorts=yes wildcard 0.0.0.0 / :: AND explicit non-loopback interface binds).
        if !addr.eq_ignore_ascii_case(expected_loopback) {
            return Err("SSH proxy must be bound to loopback. Check sshd GatewayPorts.".into());
        }
        if let Some(want_uid) = expected_uid {
            let uid = fields.get(7).and_then(|u| u.parse::<u32>().ok());
            if uid != Some(want_uid) {
                return Err("SSH proxy listener is not owned by the current user.".into());
            }
        }
        found = true;
    }
    Ok(found)
}

pub fn validate(proxy: &ForwardedProxy) -> Result<()> {
    if proxy.port == 0
        || proxy.password.len() != 32
        || !proxy.password.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err("Invalid SSH proxy settings".into());
    }
    let expected_uid = if cfg!(target_os = "linux") {
        let status = std::fs::read_to_string("/proc/self/status")
            .map_err(|_| "Cannot verify current UID in /proc/self/status")?;
        Some(
            parse_euid_from_proc_status(&status)
                .ok_or("Cannot parse effective UID from /proc/self/status")?,
        )
    } else {
        None
    };
    let tcp = std::fs::read_to_string("/proc/net/tcp")
        .map_err(|_| "Cannot verify the remote SSH proxy listener in /proc/net/tcp")?;
    if !check_listeners(proxy.port, &tcp, false, expected_uid)? {
        return Err("Missing SSH reverse port on 127.0.0.1".into());
    }
    match std::fs::read_to_string("/proc/net/tcp6") {
        Ok(tcp6) => {
            check_listeners(proxy.port, &tcp6, true, expected_uid)?;
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    Ok(())
}

pub struct Redactor {
    password: String,
    basic: String,
}

impl Redactor {
    // Tool output and CLI diagnostics can echo a proxy URL or an HTTP
    // header. Filter complete values before streaming or writing a receipt.
    pub fn scrub<T: Serialize + DeserializeOwned>(&self, value: T) -> serde_json::Result<T> {
        let json = serde_json::to_string(&value)?;
        if !json.contains(&self.password) && !json.contains(&self.basic) {
            return Ok(value);
        }
        let clean = json
            .replace(&self.password, "[redacted]")
            .replace(&self.basic, "[redacted]");
        serde_json::from_str(&clean)
    }
}

pub fn apply(proxy: ForwardedProxy, env: &mut BTreeMap<String, String>) -> Redactor {
    let url = format!("http://ollie:{}@127.0.0.1:{}", proxy.password, proxy.port);
    for name in ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"] {
        env.insert(name.into(), url.clone());
    }
    for name in ["NO_PROXY", "no_proxy"] {
        env.insert(name.into(), "localhost,127.0.0.1,::1".into());
    }
    Redactor {
        basic: STANDARD.encode(format!("ollie:{}", proxy.password)),
        password: proxy.password,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_reverse_listener_and_reject_gateway_ports() {
        let row = |addr: &str, st: &str, uid: &str| {
            format!("0: {addr}:1F90 00000000:0000 {st} 00000000:00000000 00:00000000 00000000 {uid} 0 12345")
        };
        assert!(check_listeners(8080, &row("0100007F", "0A", "1000"), false, Some(1000)).unwrap());
        assert!(!check_listeners(8080, &row("0100007F", "01", "1000"), false, Some(1000)).unwrap());
        assert!(!check_listeners(8081, &row("0100007F", "0A", "1000"), false, Some(1000)).unwrap());
        // Reject wildcard AND explicit non-loopback IPv4 interface binds
        for non_loopback in ["00000000", "0200000A", "0101A8C0"] {
            assert!(
                check_listeners(8080, &row(non_loopback, "0A", "1000"), false, Some(1000)).is_err(),
                "must reject non-loopback IPv4 bind {non_loopback}"
            );
        }
        // Accept strict IPv6 loopback and reject wildcard / non-loopback IPv6 binds
        assert!(check_listeners(
            8080,
            &row("00000000000000000000000001000000", "0A", "1000"),
            true,
            Some(1000)
        )
        .unwrap());
        for bad_v6 in [
            "00000000000000000000000000000000",
            "000080FE000000000000000001000000",
        ] {
            assert!(
                check_listeners(8080, &row(bad_v6, "0A", "1000"), true, Some(1000)).is_err(),
                "must reject non-loopback IPv6 bind {bad_v6}"
            );
        }
        // Reject listener owned by a different UID
        assert!(check_listeners(8080, &row("0100007F", "0A", "0"), false, Some(1000)).is_err());
        assert!(check_listeners(8080, "0: 0100007F:1F90 00000000:0000 0A", false, Some(1000)).is_err());
        // Parse effective UID from /proc/self/status
        assert_eq!(
            parse_euid_from_proc_status("Name:\tollie-remote\nUid:\t1000\t1001\t1001\t1001\n"),
            Some(1001)
        );
    }

    #[test]
    fn proxy_environment_is_per_request_and_never_in_debug() {
        let p = ForwardedProxy {
            port: 40321,
            password: "a".repeat(32),
        };
        assert!(!format!("{p:?}").contains(&p.password));
        let mut env = BTreeMap::new();
        let redactor = apply(p, &mut env);
        assert_eq!(env["http_proxy"], env["HTTPS_PROXY"]);
        assert!(env["https_proxy"].ends_with("@127.0.0.1:40321"));
        assert_eq!(env["no_proxy"], "localhost,127.0.0.1,::1");
        let error = format!("{} Basic {}", env["HTTPS_PROXY"], redactor.basic);
        assert_eq!(
            redactor.scrub(error).unwrap(),
            "http://ollie:[redacted]@127.0.0.1:40321 Basic [redacted]"
        );
    }
}
