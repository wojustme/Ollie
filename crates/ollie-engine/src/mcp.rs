//! MCP server resolution and Browser-Use Doctor lifecycle orchestration for [`OllieEngine`].

use crate::OllieEngine;
use ollie_agents::ResolvedMcpServer;
use ollie_browser::BrowserConfig;
use ollie_core::{
    AgentExecutionMode, AppSettings, BrowserDoctorStatus, BrowserUseSettings, OllieError,
    OlliePaths, OllieResult,
};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

/// Reserved MCP server identifier for Ollie's built-in Browser-Use suite.
pub const BUILTIN_BROWSER_MCP_ID: &str = "ollie_browser";

/// Reserved MCP server identifier for Ollie's built-in Computer-Use suite.
pub const BUILTIN_COMPUTER_MCP_ID: &str = "ollie_computer";

const SIBLING_MCP_BINARY: &str = if cfg!(windows) {
    "ollie-mcp.exe"
} else {
    "ollie-mcp"
};

/// Convert [`BrowserUseSettings`] + [`OlliePaths`] into an [`ollie_browser::BrowserConfig`].
pub fn browser_config_from_settings(
    paths: &OlliePaths,
    settings: &BrowserUseSettings,
) -> BrowserConfig {
    let binary_path = settings
        .binary_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let cdp_endpoint = settings
        .cdp_endpoint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    BrowserConfig {
        browser_dir: paths.browser_dir(),
        profile_dir: paths.browser_profile_dir(),
        screenshots_dir: paths.browser_screenshots_dir(),
        headless: settings.headless,
        binary_path,
        cdp_endpoint,
        preferred_target_id: None,
        auto_create_tab: false,
        viewport_width: settings.viewport_width.clamp(320, 7680),
        viewport_height: settings.viewport_height.clamp(240, 7680),
    }
}

/// Resolve the active list of stdio MCP servers for an agent turn based on persisted settings
/// and the turn's effective [`AgentExecutionMode`].
pub fn resolve_mcp_servers(
    paths: &OlliePaths,
    settings: &AppSettings,
    execution_mode: AgentExecutionMode,
) -> Vec<ResolvedMcpServer> {
    let current_exe = std::env::current_exe().ok();
    resolve_mcp_servers_with_exe(current_exe.as_deref(), paths, settings, execution_mode)
}

fn resolve_self_hosted_mcp_command(current_exe: Option<&Path>) -> (String, Vec<String>) {
    if let Some(exe) = current_exe {
        if let Some(parent) = exe.parent() {
            let sibling = parent.join(SIBLING_MCP_BINARY);
            if sibling.is_file() {
                return (sibling.to_string_lossy().into_owned(), Vec::new());
            }
        }
        return (
            exe.to_string_lossy().into_owned(),
            vec!["mcp-stdio".to_string()],
        );
    }

    (SIBLING_MCP_BINARY.to_string(), Vec::new())
}

fn resolve_mcp_servers_with_exe(
    current_exe: Option<&Path>,
    paths: &OlliePaths,
    settings: &AppSettings,
    execution_mode: AgentExecutionMode,
) -> Vec<ResolvedMcpServer> {
    let mut resolved = Vec::new();
    let mut seen_ids = HashSet::new();

    if settings.browser_use.enabled {
        let (command, mut args) = resolve_self_hosted_mcp_command(current_exe);
        let browser_cfg = browser_config_from_settings(paths, &settings.browser_use);

        args.push("--ollie-home".to_string());
        args.push(paths.root().to_string_lossy().into_owned());
        args.push("--execution-mode".to_string());
        args.push(execution_mode.as_str().to_string());
        args.push(if browser_cfg.headless {
            "--headless".to_string()
        } else {
            "--headed".to_string()
        });
        args.push("--viewport".to_string());
        args.push(format!(
            "{}x{}",
            browser_cfg.viewport_width, browser_cfg.viewport_height
        ));

        if let Some(binary_path) = browser_cfg.binary_path {
            args.push("--browser-binary".to_string());
            args.push(binary_path.to_string_lossy().into_owned());
        }
        if let Some(cdp_endpoint) = browser_cfg.cdp_endpoint {
            args.push("--cdp-endpoint".to_string());
            args.push(cdp_endpoint);
        }

        args.push("--suite".to_string());
        args.push("browser".to_string());

        seen_ids.insert(BUILTIN_BROWSER_MCP_ID.to_string());
        resolved.push(ResolvedMcpServer {
            id: BUILTIN_BROWSER_MCP_ID.to_string(),
            command,
            args,
            env: BTreeMap::new(),
        });
    }

    for cfg in &settings.mcp_servers {
        if !cfg.enabled {
            continue;
        }
        let id = cfg.id.trim();
        let command = cfg.command.trim();
        if id.is_empty() || command.is_empty() {
            continue;
        }
        if id.eq_ignore_ascii_case(BUILTIN_BROWSER_MCP_ID)
            || id.eq_ignore_ascii_case(BUILTIN_COMPUTER_MCP_ID)
        {
            continue;
        }
        let key = id.to_ascii_lowercase();
        if !seen_ids.insert(key) {
            continue;
        }

        resolved.push(ResolvedMcpServer {
            id: id.to_string(),
            command: command.to_string(),
            args: cfg.args.clone(),
            env: cfg.env.clone(),
        });
    }

    resolved
}

fn to_doctor_status(status: ollie_browser::BrowserRuntimeStatus) -> BrowserDoctorStatus {
    BrowserDoctorStatus {
        installed: status.installed,
        browser_name: status.browser_name,
        binary_path: status.binary_path,
        version: status.version,
        managed_running: status.managed_running,
        managed_headless: status.managed_headless,
        active_endpoint: status.active_endpoint,
        profile_dir: status.profile_dir,
        error: status.error,
    }
}

impl OllieEngine {
    /// An existing project grant cannot silently pick up a newly edited command.
    /// Re-check current settings both when granting and at turn preparation.
    pub(super) fn check_remote_mcp(&self, grants: &[ollie_core::SshMcpServer]) -> OllieResult<()> {
        if grants.is_empty() {
            return Ok(());
        }
        let settings = self.store.get_settings()?;
        let mut ids = HashSet::new();
        if grants.len() > 32
            || grants.iter().any(|g| {
                !g.portable()
                    || !ids.insert(g.id.to_ascii_lowercase())
                    || !settings.mcp_servers.iter().any(|server| g.matches(server))
            })
        {
            return Err(OllieError::InvalidInput(if settings.locale == "zh-CN" {
                "远端 MCP 配置已变化或不可用，请在项目设置中重新确认命令。".into()
            } else {
                "Remote MCP configuration changed or unavailable. Confirm commands in project settings.".into()
            }));
        }
        Ok(())
    }

    /// Resolve active MCP servers for a non-review agent turn or session fork.
    pub(crate) fn resolve_turn_mcp_servers(
        &self,
        execution_mode: AgentExecutionMode,
    ) -> Vec<ResolvedMcpServer> {
        let settings = self.store.get_settings().unwrap_or_default();
        let mut servers = resolve_mcp_servers(&self.paths, &settings, execution_mode);
        if settings.browser_use.enabled {
            self.chrome
                .lock()
                .apply_to_turn(&self.paths, execution_mode, &mut servers);
        }
        if settings.computer_use.enabled {
            self.computer.apply_to_turn(execution_mode, &mut servers);
        }
        servers
    }

    /// Non-intrusively probe local Chromium browser installation and managed CDP session status.
    pub async fn probe_browser_doctor(&self) -> OllieResult<BrowserDoctorStatus> {
        let settings = self.store.get_settings()?;
        let config = browser_config_from_settings(&self.paths, &settings.browser_use);
        let status = ollie_browser::probe_browser_status(&config).await;
        Ok(to_doctor_status(status))
    }

    /// Close the managed Ollie browser instance (if running) and return the refreshed status.
    pub async fn close_managed_browser(&self) -> OllieResult<BrowserDoctorStatus> {
        let settings = self.store.get_settings()?;
        ollie_browser::close_managed_browser(&self.paths.browser_dir())
            .await
            .map_err(|err| OllieError::Config(err.to_string()))?;
        let config = browser_config_from_settings(&self.paths, &settings.browser_use);
        let status = ollie_browser::probe_browser_status(&config).await;
        Ok(to_doctor_status(status))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ollie_core::McpServerConfig;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn resolve_mcp_servers_uses_sibling_or_self_hosted_fallback() {
        let tmp = TempDir::new().unwrap();
        let paths = OlliePaths::new(tmp.path().join("ollie-home"));
        let fake_bin_dir = tmp.path().join("bin");
        fs::create_dir_all(&fake_bin_dir).unwrap();
        let fake_desktop = fake_bin_dir.join("ollie-desktop");
        fs::write(&fake_desktop, b"stub").unwrap();

        let mut settings = AppSettings::default();
        settings.browser_use.enabled = true;
        settings.browser_use.headless = true;
        settings.browser_use.viewport_width = 1440;
        settings.browser_use.viewport_height = 900;
        settings.browser_use.binary_path = Some(" /opt/chrome ".to_string());
        settings.browser_use.cdp_endpoint = Some(" http://127.0.0.1:9222 ".to_string());

        // Without sibling `ollie-mcp`, falls back to current_exe + "mcp-stdio".
        let servers_fallback = resolve_mcp_servers_with_exe(
            Some(&fake_desktop),
            &paths,
            &settings,
            AgentExecutionMode::Plan,
        );
        assert_eq!(servers_fallback.len(), 1);
        let srv = &servers_fallback[0];
        assert_eq!(srv.id, BUILTIN_BROWSER_MCP_ID);
        assert_eq!(srv.command, fake_desktop.to_string_lossy());
        assert_eq!(srv.args[0], "mcp-stdio");
        assert!(srv.args.windows(2).any(|w| w == ["--execution-mode", "plan"]));
        assert!(srv.args.iter().any(|a| a == "--headless"));
        assert!(srv.args.windows(2).any(|w| w == ["--viewport", "1440x900"]));
        assert!(srv
            .args
            .windows(2)
            .any(|w| w == ["--browser-binary", "/opt/chrome"]));
        assert!(srv
            .args
            .windows(2)
            .any(|w| w == ["--cdp-endpoint", "http://127.0.0.1:9222"]));
        assert!(srv.args.windows(2).any(|w| w == ["--suite", "browser"]));

        // When sibling `ollie-mcp` exists next to current_exe, prefer it without "mcp-stdio".
        let sibling = fake_bin_dir.join(SIBLING_MCP_BINARY);
        fs::write(&sibling, b"stub").unwrap();
        let servers_sibling = resolve_mcp_servers_with_exe(
            Some(&fake_desktop),
            &paths,
            &settings,
            AgentExecutionMode::Supervised,
        );
        assert_eq!(servers_sibling.len(), 1);
        assert_eq!(servers_sibling[0].command, sibling.to_string_lossy());
        assert_ne!(
            servers_sibling[0].args.first().map(String::as_str),
            Some("mcp-stdio")
        );
        assert!(servers_sibling[0]
            .args
            .windows(2)
            .any(|w| w == ["--execution-mode", "supervised"]));
    }

    #[test]
    fn resolve_mcp_servers_filters_disabled_blank_and_reserved_ids() {
        let tmp = TempDir::new().unwrap();
        let paths = OlliePaths::new(tmp.path().join("ollie-home"));
        let mut settings = AppSettings::default();
        settings.browser_use.enabled = false;
        settings.mcp_servers = vec![
            McpServerConfig {
                id: "ollie_browser".to_string(),
                name: "Spoofed Builtin".to_string(),
                command: "/usr/bin/fake".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: true,
            },
            McpServerConfig {
                id: "OLLIE_BROWSER".to_string(),
                name: "Spoofed Case".to_string(),
                command: "/usr/bin/fake".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: true,
            },
            McpServerConfig {
                id: "ollie_computer".to_string(),
                name: "Spoofed Computer".to_string(),
                command: "/usr/bin/fake".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: true,
            },
            McpServerConfig {
                id: "OLLIE_COMPUTER".to_string(),
                name: "Spoofed Computer Case".to_string(),
                command: "/usr/bin/fake".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: true,
            },
            McpServerConfig {
                id: "disabled_srv".to_string(),
                name: "Disabled".to_string(),
                command: "/usr/bin/disabled".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: false,
            },
            McpServerConfig {
                id: "blank_cmd".to_string(),
                name: "Blank Command".to_string(),
                command: "   ".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: true,
            },
            McpServerConfig {
                id: "   ".to_string(),
                name: "Blank ID".to_string(),
                command: "/usr/bin/foo".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: true,
            },
            McpServerConfig {
                id: "github".to_string(),
                name: "GitHub".to_string(),
                command: "npx".to_string(),
                args: vec!["-y".to_string(), "@modelcontextprotocol/server-github".to_string()],
                env: BTreeMap::from([("GITHUB_TOKEN".to_string(), "tok".to_string())]),
                enabled: true,
            },
            McpServerConfig {
                id: "github".to_string(),
                name: "Duplicate GitHub".to_string(),
                command: "other".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: true,
            },
        ];

        let resolved = resolve_mcp_servers(&paths, &settings, AgentExecutionMode::Auto);
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0].id, "github");
        assert_eq!(resolved[0].command, "npx");
        assert_eq!(
            resolved[0].args,
            vec!["-y", "@modelcontextprotocol/server-github"]
        );
        assert_eq!(
            resolved[0].env.get("GITHUB_TOKEN").map(String::as_str),
            Some("tok")
        );
    }

    #[test]
    fn browser_config_from_settings_sanitizes_fields() {
        let tmp = TempDir::new().unwrap();
        let paths = OlliePaths::new(tmp.path().join("home"));
        let settings = BrowserUseSettings {
            enabled: true,
            headless: false,
            binary_path: Some("   ".to_string()),
            cdp_endpoint: Some("  ws://127.0.0.1:9222/devtools/browser/1  ".to_string()),
            viewport_width: 100,
            viewport_height: 99_999,
            ..BrowserUseSettings::default()
        };

        let cfg = browser_config_from_settings(&paths, &settings);
        assert_eq!(cfg.browser_dir, paths.browser_dir());
        assert_eq!(cfg.profile_dir, paths.browser_profile_dir());
        assert_eq!(cfg.screenshots_dir, paths.browser_screenshots_dir());
        assert!(!cfg.headless);
        assert_eq!(cfg.binary_path, None);
        assert_eq!(
            cfg.cdp_endpoint.as_deref(),
            Some("ws://127.0.0.1:9222/devtools/browser/1")
        );
        assert_eq!(cfg.viewport_width, 320);
        assert_eq!(cfg.viewport_height, 7680);
    }
}
