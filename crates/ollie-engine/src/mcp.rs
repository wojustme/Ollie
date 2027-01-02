//! MCP server resolution and Browser-Use Doctor lifecycle orchestration for [`OllieEngine`].

use crate::platform::keychain;
use crate::OllieEngine;
use ollie_agents::ResolvedMcpServer;
use ollie_browser::BrowserConfig;
use ollie_core::{
    AgentExecutionMode, AppSettings, BrowserDoctorStatus, BrowserUseSettings, OllieError,
    OlliePaths, OllieResult,
};
use ollie_storage::OllieStore;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use tracing::warn;
use uuid::Uuid;

const MCP_KEYCHAIN_ERROR: &str = "无法访问系统凭据库，未能保存 MCP 环境变量。 / System credential store unavailable; MCP environment variables were not saved.";

pub(crate) struct McpEnvCommit {
    created_secret_ids: Vec<String>,
    obsolete_secret_ids: Vec<String>,
}

impl McpEnvCommit {
    pub(crate) fn commit(self) {
        for secret_id in self.obsolete_secret_ids {
            keychain::delete_mcp_env_secret(&secret_id);
        }
    }

    pub(crate) fn rollback(self) {
        for secret_id in self.created_secret_ids {
            keychain::delete_mcp_env_secret(&secret_id);
        }
    }
}

/// Migrate any legacy plaintext `McpServerConfig.env` entries in SQLite into the OS keychain.
///
/// Fast-paths with zero keychain calls when no server contains inline plaintext `env`.
pub(crate) fn migrate_legacy_mcp_env_secrets(store: &OllieStore) {
    let Ok(mut settings) = store.get_settings() else {
        return;
    };
    if !settings.mcp_servers.iter().any(|s| !s.env.is_empty()) {
        return;
    }

    let mut created_secret_ids = Vec::new();
    let mut migrated_any = false;
    for server in &mut settings.mcp_servers {
        if server.env.is_empty() {
            continue;
        }
        let secret_id = Uuid::new_v4().to_string();
        match keychain::store_mcp_env_secret(&secret_id, &server.env) {
            Ok(()) => {
                created_secret_ids.push(secret_id.clone());
                server.env_keys = server.env.keys().cloned().collect();
                server.env_secret_id = Some(secret_id);
                server.env.clear();
                server.env_replace = false;
                migrated_any = true;
            }
            Err(err) => {
                warn!(
                    server_id = %server.id,
                    error = %err,
                    "failed to migrate legacy MCP env secrets to OS keychain; retaining existing record"
                );
            }
        }
    }

    if migrated_any {
        if let Err(err) = store.save_settings(&settings) {
            warn!(error = %err, "failed to save migrated MCP settings; rolling back keychain entries");
            for secret_id in created_secret_ids {
                keychain::delete_mcp_env_secret(&secret_id);
            }
        }
    }
}

/// Persist any new or replaced MCP server environment variables into the OS keychain and clear
/// plaintext values before writing `AppSettings` to SQLite.
pub(crate) fn persist_mcp_env_secrets(
    previous: Option<&AppSettings>,
    next: &mut AppSettings,
) -> OllieResult<McpEnvCommit> {
    let mut prev_by_secret_id: HashMap<&str, &Vec<String>> = HashMap::new();
    let mut prev_legacy_by_id: HashMap<String, &BTreeMap<String, String>> = HashMap::new();
    if let Some(prev) = previous {
        for srv in &prev.mcp_servers {
            if let Some(sid) = srv.env_secret_id.as_deref().filter(|s| !s.is_empty()) {
                prev_by_secret_id.insert(sid, &srv.env_keys);
            } else if !srv.env.is_empty() {
                prev_legacy_by_id.insert(srv.id.trim().to_ascii_lowercase(), &srv.env);
            }
        }
    }

    let mut created_secret_ids: Vec<String> = Vec::new();
    let mut retained_secret_ids: HashSet<String> = HashSet::new();

    for server in &mut next.mcp_servers {
        if !server.env.is_empty() || server.env_replace {
            if server.env.is_empty() {
                server.env_keys.clear();
                server.env_secret_id = None;
                server.env_replace = false;
            } else {
                let secret_id = Uuid::new_v4().to_string();
                if let Err(err) = keychain::store_mcp_env_secret(&secret_id, &server.env) {
                    warn!(server_id = %server.id, error = %err, "MCP keychain write failed");
                    for created in created_secret_ids {
                        keychain::delete_mcp_env_secret(&created);
                    }
                    return Err(OllieError::Config(MCP_KEYCHAIN_ERROR.to_string()));
                }
                created_secret_ids.push(secret_id.clone());
                server.env_keys = server.env.keys().cloned().collect();
                server.env_secret_id = Some(secret_id);
                server.env.clear();
                server.env_replace = false;
            }
            continue;
        }

        if let Some(sid) = server.env_secret_id.clone() {
            if let Some(prev_keys) = prev_by_secret_id.get(sid.as_str()) {
                if retained_secret_ids.insert(sid.clone()) {
                    server.env_keys = (*prev_keys).clone();
                    server.env_replace = false;
                    continue;
                }
            }
            // Reject forged or duplicated secret IDs that were not present in previous settings.
            server.env_secret_id = None;
            server.env_keys.clear();
            server.env_replace = false;
            continue;
        }

        let id_key = server.id.trim().to_ascii_lowercase();
        if let Some(legacy_env) = prev_legacy_by_id.remove(&id_key) {
            let secret_id = Uuid::new_v4().to_string();
            match keychain::store_mcp_env_secret(&secret_id, legacy_env) {
                Ok(()) => {
                    created_secret_ids.push(secret_id.clone());
                    server.env_keys = legacy_env.keys().cloned().collect();
                    server.env_secret_id = Some(secret_id);
                    server.env.clear();
                }
                Err(err) => {
                    warn!(
                        server_id = %server.id,
                        error = %err,
                        "keychain unavailable while preserving legacy MCP env; retaining inline fallback"
                    );
                    server.env = (*legacy_env).clone();
                    server.env_keys = legacy_env.keys().cloned().collect();
                }
            }
            server.env_replace = false;
            continue;
        }

        server.env_keys.clear();
        server.env_secret_id = None;
        server.env_replace = false;
    }

    let obsolete_secret_ids = prev_by_secret_id
        .keys()
        .filter(|sid| !retained_secret_ids.contains(**sid))
        .map(|sid| (*sid).to_string())
        .collect();

    Ok(McpEnvCommit {
        created_secret_ids,
        obsolete_secret_ids,
    })
}

/// Ensure no MCP server environment secret values cross the IPC boundary into the WebView.
pub(crate) fn redact_settings_for_ipc(settings: &mut AppSettings) {
    for server in &mut settings.mcp_servers {
        if !server.env.is_empty() && server.env_keys.is_empty() {
            server.env_keys = server.env.keys().cloned().collect();
        }
        server.env.clear();
        server.env_replace = false;
    }
}

pub use ollie_core::{
    BUILTIN_BROWSER_MCP_ID, BUILTIN_COMPUTER_MCP_ID, BUILTIN_PROTOTYPE_MCP_ID,
};

/// RAII owner of a `0600` temporary credential file holding an internal MCP bridge token.
///
/// Automatically deletes the token file and its private `0700` parent directory on drop so
/// bridge auth tokens never appear on child CLI process `argv`.
pub(crate) struct BridgeTokenFile {
    _dir: tempfile::TempDir,
    path: PathBuf,
}

impl BridgeTokenFile {
    pub(crate) fn create(prefix: &str, token: &str) -> std::io::Result<Self> {
        let mut builder = tempfile::Builder::new();
        builder.prefix(prefix);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let dir = builder.tempdir()?;
        let path = dir.path().join("token");
        ollie_mcp::write_bridge_token_file(&path, token)?;
        Ok(Self { _dir: dir, path })
    }

    pub(crate) fn path_str(&self) -> String {
        self.path.to_string_lossy().into_owned()
    }
}

fn is_spoofed_builtin_mcp_id(id: &str) -> bool {
    if ollie_core::is_builtin_mcp_server_id(id) {
        return true;
    }
    let sanitized: String = id
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect();
    ollie_core::is_builtin_mcp_server_id(&sanitized)
}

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
            url: None,
            args,
            env: BTreeMap::new(),
        });
    }

    for cfg in &settings.mcp_servers {
        if !cfg.enabled {
            continue;
        }
        let id = cfg.id.trim();
        let is_http = cfg.transport == ollie_core::McpTransport::StreamableHttp;
        let command = cfg.command.trim();
        let url = cfg
            .url
            .as_deref()
            .map(str::trim)
            .filter(|u| !u.is_empty());
        if id.is_empty() || (!is_http && command.is_empty()) || (is_http && url.is_none()) {
            continue;
        }
        if is_spoofed_builtin_mcp_id(id) {
            continue;
        }
        let key = id.to_ascii_lowercase();
        if !seen_ids.insert(key) {
            continue;
        }

        let env = if !cfg.env.is_empty() {
            cfg.env.clone()
        } else if let Some(secret_id) = cfg.env_secret_id.as_deref().filter(|s| !s.is_empty()) {
            match keychain::load_mcp_env_secret(secret_id) {
                Ok(Some(map)) => map,
                Ok(None) => BTreeMap::new(),
                Err(err) => {
                    warn!(
                        server_id = id,
                        error = %err,
                        "failed to load MCP server env secrets from OS keychain"
                    );
                    BTreeMap::new()
                }
            }
        } else {
            BTreeMap::new()
        };

        resolved.push(ResolvedMcpServer {
            id: id.to_string(),
            command: if is_http { String::new() } else { command.to_string() },
            url: if is_http { url.map(ToString::to_string) } else { None },
            args: if is_http { Vec::new() } else { cfg.args.clone() },
            env,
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
        let settings = match self.store.get_settings() {
            Ok(settings) => settings,
            Err(err) => {
                warn!(
                    error = %err,
                    "failed to load app settings while resolving turn MCP servers; using defaults"
                );
                AppSettings::default()
            }
        };
        let mut servers = resolve_mcp_servers(&self.paths, &settings, execution_mode);
        let mut seen_external = HashSet::new();
        servers.retain_mut(|server| {
            if ollie_core::is_builtin_mcp_server_id(&server.id) {
                return true;
            }
            server.id = ollie_core::format_external_mcp_server_id(&server.id);
            seen_external.insert(server.id.to_ascii_lowercase())
        });
        if settings.browser_use.enabled {
            self.chrome
                .lock()
                .apply_to_turn(&self.paths, execution_mode, &mut servers);
        }
        if settings.computer_use.enabled {
            self.computer.apply_to_turn(execution_mode, &mut servers);
        }
        if settings.prototype_use.enabled {
            self.prototypes.apply_to_turn(&mut servers);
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
                ..Default::default()
            },
            McpServerConfig {
                id: "OLLIE_BROWSER".to_string(),
                name: "Spoofed Case".to_string(),
                command: "/usr/bin/fake".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: true,
                ..Default::default()
            },
            McpServerConfig {
                id: "ollie_computer".to_string(),
                name: "Spoofed Computer".to_string(),
                command: "/usr/bin/fake".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: true,
                ..Default::default()
            },
            McpServerConfig {
                id: "OLLIE_COMPUTER".to_string(),
                name: "Spoofed Computer Case".to_string(),
                command: "/usr/bin/fake".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: true,
                ..Default::default()
            },
            McpServerConfig {
                id: "ollie_prototype".to_string(),
                name: "Spoofed Prototype".to_string(),
                command: "/usr/bin/fake".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: true,
                ..Default::default()
            },
            McpServerConfig {
                id: "ollie.prototype".to_string(),
                name: "Spoofed Dotted Prototype".to_string(),
                command: "/usr/bin/fake".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: true,
                ..Default::default()
            },
            McpServerConfig {
                id: "ollie-prototype".to_string(),
                name: "Spoofed Hyphen Prototype".to_string(),
                command: "/usr/bin/fake".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: true,
                ..Default::default()
            },
            McpServerConfig {
                id: "disabled_srv".to_string(),
                name: "Disabled".to_string(),
                command: "/usr/bin/disabled".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: false,
                ..Default::default()
            },
            McpServerConfig {
                id: "blank_cmd".to_string(),
                name: "Blank Command".to_string(),
                command: "   ".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: true,
                ..Default::default()
            },
            McpServerConfig {
                id: "   ".to_string(),
                name: "Blank ID".to_string(),
                command: "/usr/bin/foo".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: true,
                ..Default::default()
            },
            McpServerConfig {
                id: "github".to_string(),
                name: "GitHub".to_string(),
                command: "npx".to_string(),
                args: vec!["-y".to_string(), "@modelcontextprotocol/server-github".to_string()],
                env: BTreeMap::from([("GITHUB_TOKEN".to_string(), "tok".to_string())]),
                enabled: true,
                ..Default::default()
            },
            McpServerConfig {
                id: "github".to_string(),
                name: "Duplicate GitHub".to_string(),
                command: "other".to_string(),
                args: vec![],
                env: BTreeMap::new(),
                enabled: true,
                ..Default::default()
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

    #[test]
    fn mcp_env_secrets_are_stored_in_keychain_redacted_in_sqlite_and_cleaned_up() {
        let tmp = TempDir::new().unwrap();
        let paths = OlliePaths::new(tmp.path().join("ollie-home"));
        let store = OllieStore::open(&paths.db_path()).unwrap();

        // 1. Legacy plaintext env in SQLite migrates cleanly to keychain.
        let mut legacy = AppSettings::default();
        legacy.mcp_servers.push(McpServerConfig {
            id: "github".into(),
            name: "GitHub".into(),
            command: "npx".into(),
            args: vec!["-y".into(), "server-github".into()],
            env: BTreeMap::from([
                ("GITHUB_TOKEN".into(), "fixture-ghp-123".into()),
                ("LOG_LEVEL".into(), "info".into()),
            ]),
            enabled: true,
            ..Default::default()
        });
        store.save_settings(&legacy).unwrap();
        migrate_legacy_mcp_env_secrets(&store);

        let stored = store.get_settings().unwrap();
        let srv = &stored.mcp_servers[0];
        assert!(srv.env.is_empty(), "plaintext env must not remain in SQLite");
        assert_eq!(srv.env_keys, vec!["GITHUB_TOKEN", "LOG_LEVEL"]);
        let original_sid = srv.env_secret_id.clone().expect("secret id assigned");

        // Runtime resolution loads secrets from the keychain.
        let resolved = resolve_mcp_servers(&paths, &stored, AgentExecutionMode::Auto);
        let gh = resolved.iter().find(|s| s.id == "github").unwrap();
        assert_eq!(
            gh.env.get("GITHUB_TOKEN").map(String::as_str),
            Some("fixture-ghp-123")
        );

        // 2. Editing non-env fields / renaming ID preserves keychain secret without re-submitting env.
        let mut renamed = stored.clone();
        renamed.mcp_servers[0].id = "github_work".into();
        renamed.mcp_servers[0].name = "GitHub Work".into();
        let commit = persist_mcp_env_secrets(Some(&stored), &mut renamed).unwrap();
        store.save_settings(&renamed).unwrap();
        commit.commit();
        assert_eq!(
            renamed.mcp_servers[0].env_secret_id.as_deref(),
            Some(original_sid.as_str())
        );
        assert_eq!(
            renamed.mcp_servers[0].env_keys,
            vec!["GITHUB_TOKEN", "LOG_LEVEL"]
        );
        assert_eq!(
            keychain::load_mcp_env_secret(&original_sid)
                .unwrap()
                .unwrap()
                .get("GITHUB_TOKEN")
                .map(String::as_str),
            Some("fixture-ghp-123")
        );

        // 3. Forged env_secret_id from caller is rejected/cleared.
        let mut forged = renamed.clone();
        forged.mcp_servers.push(McpServerConfig {
            id: "spoof".into(),
            name: "Spoof".into(),
            command: "echo".into(),
            env_secret_id: Some(original_sid.clone()),
            ..Default::default()
        });
        let commit = persist_mcp_env_secrets(Some(&renamed), &mut forged).unwrap();
        commit.commit();
        assert!(forged.mcp_servers[1].env_secret_id.is_none());
        assert!(forged.mcp_servers[1].env_keys.is_empty());

        // 4. Clearing env via env_replace deletes the old keychain entry.
        let mut cleared = renamed.clone();
        cleared.mcp_servers[0].env_replace = true;
        let commit = persist_mcp_env_secrets(Some(&renamed), &mut cleared).unwrap();
        store.save_settings(&cleared).unwrap();
        commit.commit();
        assert!(cleared.mcp_servers[0].env_secret_id.is_none());
        assert!(cleared.mcp_servers[0].env_keys.is_empty());
        assert_eq!(keychain::load_mcp_env_secret(&original_sid).unwrap(), None);
    }

    #[tokio::test]
    async fn resolve_turn_mcp_servers_prefixes_external_servers_with_ollie_mcp() {
        let (_tmp, engine, _bridge) = crate::tests::make_test_engine();
        let mut settings = engine.store.get_settings().unwrap();
        settings.browser_use.enabled = false;
        settings.computer_use.enabled = false;
        settings.prototype_use.enabled = true;
        settings.mcp_servers = vec![
            McpServerConfig {
                id: "github".into(),
                name: "GitHub".into(),
                command: "npx".into(),
                args: vec!["-y".into(), "server-github".into()],
                enabled: true,
                ..Default::default()
            },
            McpServerConfig {
                id: "ollie_mcp_linear".into(),
                name: "Linear".into(),
                command: "npx".into(),
                args: vec!["-y".into(), "server-linear".into()],
                enabled: true,
                ..Default::default()
            },
        ];
        engine.store.save_settings(&settings).unwrap();

        let servers = engine.resolve_turn_mcp_servers(AgentExecutionMode::Supervised);
        let ids: Vec<&str> = servers.iter().map(|s| s.id.as_str()).collect();
        assert!(ids.contains(&"ollie_mcp_github"), "got {ids:?}");
        assert!(ids.contains(&"ollie_mcp_linear"), "got {ids:?}");
        assert!(ids.contains(&BUILTIN_PROTOTYPE_MCP_ID), "got {ids:?}");
        assert!(!ids.contains(&"github"), "got {ids:?}");
    }
}
