//! Ollie built-in agent core: shared workspace & MCP tool execution,
//! pure-Rust 4-protocol model client, version contract, and standalone CLI/REPL.

pub mod cli;
pub mod client;
pub mod config;
pub mod tools;

use serde::{Deserialize, Serialize};

pub const AGENT_NAME: &str = "ollie-agent";
pub const AGENT_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const REMOTE_PROTOCOL_VERSION: u32 = 4;

pub const BUILTIN_BROWSER_MCP_ID: &str = "ollie_browser";
pub const BUILTIN_COMPUTER_MCP_ID: &str = "ollie_computer";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionInfo {
    pub name: String,
    pub version: String,
    pub protocol_version: u32,
    pub os: String,
    pub arch: String,
}

impl VersionInfo {
    pub fn current() -> Self {
        Self {
            name: AGENT_NAME.to_owned(),
            version: AGENT_VERSION.to_owned(),
            protocol_version: REMOTE_PROTOCOL_VERSION,
            os: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
        }
    }
}

pub fn format_version(as_json: bool) -> String {
    let info = VersionInfo::current();
    if as_json {
        serde_json::to_string(&info).unwrap_or_else(|_| {
            format!(
                r#"{{"name":"{}","version":"{}","protocolVersion":{},"os":"{}","arch":"{}"}}"#,
                info.name, info.version, info.protocol_version, info.os, info.arch
            )
        })
    } else {
        format!(
            "{} {} (protocol v{}, {}/{})",
            info.name, info.version, info.protocol_version, info.os, info.arch
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_contract_matches_workspace_version_and_protocol() {
        let raw = format_version(true);
        let parsed: VersionInfo = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed.name, "ollie-agent");
        assert_eq!(parsed.version, env!("CARGO_PKG_VERSION"));
        assert_eq!(parsed.protocol_version, REMOTE_PROTOCOL_VERSION);
        assert_eq!(parsed.os, std::env::consts::OS);
        assert_eq!(parsed.arch, std::env::consts::ARCH);

        let text = format_version(false);
        assert!(text.starts_with(&format!("ollie-agent {}", env!("CARGO_PKG_VERSION"))));
    }
}
