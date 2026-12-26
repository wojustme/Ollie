//! Validate the SSH-assigned listener before sending any Codex traffic.
use crate::Result;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use ollie_remote::ForwardedProxy;
use serde::{de::DeserializeOwned, Serialize};
use std::{collections::BTreeMap, io};

fn check_listeners(port: u16, sockets: &str) -> Result<bool> {
    let mut found = false;
    for line in sockets.lines() {
        let mut fields = line.split_ascii_whitespace();
        let Some((addr, hex)) = fields.nth(1).and_then(|s| s.split_once(':')) else {
            continue;
        };
        if fields.nth(1) != Some("0A") || u16::from_str_radix(hex, 16).ok() != Some(port) {
            continue;
        }
        // An sshd configured with GatewayPorts=yes can override -R's bind
        // address. Never send the proxy URL to a non-loopback listener.
        if addr.bytes().all(|b| b == b'0') {
            return Err("SSH proxy must be bound to loopback. Check sshd GatewayPorts.".into());
        }
        found |= addr == "0100007F";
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
    let tcp = std::fs::read_to_string("/proc/net/tcp")
        .map_err(|_| "Cannot verify the remote SSH proxy listener in /proc/net/tcp")?;
    if !check_listeners(proxy.port, &tcp)? {
        return Err("Missing SSH reverse port on 127.0.0.1".into());
    }
    match std::fs::read_to_string("/proc/net/tcp6") {
        Ok(tcp6) => {
            check_listeners(proxy.port, &tcp6)?;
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
        assert!(check_listeners(8080, "0: 0100007F:1F90 00000000:0000 0A").unwrap());
        assert!(!check_listeners(8080, "0: 0100007F:1F90 00000000:0000 01").unwrap());
        assert!(!check_listeners(8081, "0: 0100007F:1F90 00000000:0000 0A").unwrap());
        for wildcard in ["00000000", "00000000000000000000000000000000"] {
            assert!(
                check_listeners(8080, &format!("0: {wildcard}:1F90 00000000:0000 0A")).is_err()
            );
        }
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
