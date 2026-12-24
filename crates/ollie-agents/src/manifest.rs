//! Declarative CLI agent manifests, fallback model catalogs, and cross-platform
//! sanitized environment construction with BYOS account isolation.

use ollie_core::{
    AgentModelDescriptor, AgentOverrideConfig, AgentProtocolKind, ByosAccount, CustomAgentConfig,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

/// Strict baseline environment allowlist shared by all spawned CLI agents.
///
/// Covers POSIX essentials, Windows 11 system roots/profile dirs, and HTTP proxy variables.
/// Unrelated host secrets (cloud credentials, other model provider API keys, bot tokens, etc.)
/// are stripped before spawning any child process.
pub const BASE_ENV_ALLOWLIST: &[&str] = &[
    // Unix / macOS essentials
    "PATH",
    "HOME",
    "USER",
    "SHELL",
    "XDG_CONFIG_HOME",
    "LANG",
    "LC_ALL",
    "TERM",
    "TMPDIR",
    "SSH_AUTH_SOCK",
    // Windows 11 essentials
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "COMSPEC",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "PATHEXT",
    "NUMBER_OF_PROCESSORS",
    "OS",
    // Network proxy settings
    "http_proxy",
    "https_proxy",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "no_proxy",
    "NO_PROXY",
];

/// Capability flags describing what a CLI agent natively supports.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCapabilities {
    pub resume: bool,
    pub steer: bool,
    pub fork: bool,
    pub revert: bool,
    pub models: bool,
    pub usage: bool,
    pub structured_events: bool,
    pub multimodal_attachments: bool,
}

/// Declarative runtime specification for a builtin or user-registered CLI agent.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentManifest {
    pub id: String,
    pub display_name: String,
    pub command: Vec<String>,
    pub protocol: AgentProtocolKind,
    pub dialect_id: Option<String>,
    pub custom: bool,
    pub max_concurrency: usize,
    pub env_allowlist: Vec<String>,
    pub account_home_env_keys: Vec<String>,
    pub api_key_env_key: Option<String>,
    pub capabilities: AgentCapabilities,
    pub fallback_models: Vec<AgentModelDescriptor>,
    pub supported_efforts: Vec<String>,
    pub supported_speeds: Vec<String>,
}

impl AgentManifest {
    /// Returns the executable name/path (`command[0]`), if present.
    pub fn binary(&self) -> Option<&str> {
        self.command.first().map(String::as_str)
    }

    /// Applies user overrides (`binary_path` override and `custom_models` injection).
    pub fn apply_override(&mut self, cfg: &AgentOverrideConfig) {
        if let Some(bin) = cfg
            .binary_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if self.command.is_empty() {
                self.command.push(bin.to_string());
            } else {
                self.command[0] = bin.to_string();
            }
        }
        if !cfg.custom_models.is_empty() {
            let mut seen: HashSet<String> = self
                .fallback_models
                .iter()
                .map(|m| m.id.clone())
                .collect();
            for custom in &cfg.custom_models {
                let id = custom.id.trim();
                if !id.is_empty() && seen.insert(id.to_string()) {
                    self.fallback_models.push(custom.clone());
                }
            }
        }
    }
}

fn extend_allowlist(extra: &[&str]) -> Vec<String> {
    let mut out = Vec::with_capacity(BASE_ENV_ALLOWLIST.len() + extra.len());
    let mut seen = HashSet::new();
    for key in BASE_ENV_ALLOWLIST.iter().chain(extra.iter()) {
        if seen.insert(*key) {
            out.push((*key).to_string());
        }
    }
    out
}

fn model_desc(
    id: &str,
    display_name: &str,
    context_window: Option<u64>,
    is_default: bool,
    supported_efforts: &[&str],
    default_effort: Option<&str>,
) -> AgentModelDescriptor {
    AgentModelDescriptor {
        id: id.to_string(),
        display_name: display_name.to_string(),
        context_window,
        is_default,
        supported_efforts: Some(supported_efforts.iter().map(|s| (*s).to_string()).collect()),
        default_effort: default_effort.map(str::to_string),
    }
}

/// Returns the static fallback model catalog for a builtin agent ID.
pub fn builtin_fallback_models(agent_id: &str) -> Vec<AgentModelDescriptor> {
    match agent_id {
        "codex" => vec![
            model_desc(
                "gpt-6.1-sol",
                "GPT-6.1-Sol",
                Some(256_000),
                true,
                &["low", "medium", "high", "xhigh", "max", "ultra"],
                Some("low"),
            ),
            model_desc(
                "gpt-6-astra",
                "GPT-6-Astra",
                Some(256_000),
                false,
                &["low", "medium", "high", "xhigh", "max", "ultra"],
                Some("medium"),
            ),
            model_desc(
                "gpt-6-sol",
                "GPT-6-Sol",
                Some(256_000),
                false,
                &["low", "medium", "high", "xhigh", "max", "ultra"],
                Some("medium"),
            ),
            model_desc(
                "gpt-6-luna",
                "GPT-6-Luna",
                Some(256_000),
                false,
                &["low", "medium", "high", "xhigh", "max"],
                Some("medium"),
            ),
            model_desc(
                "gpt-5.6-sol",
                "GPT-5.6-Sol",
                Some(256_000),
                false,
                &["low", "medium", "high", "xhigh", "max"],
                Some("low"),
            ),
            model_desc(
                "gpt-5.6-terra",
                "GPT-5.6-Terra",
                Some(256_000),
                false,
                &["low", "medium", "high", "xhigh", "max"],
                Some("medium"),
            ),
            model_desc(
                "gpt-5.6-luna",
                "GPT-5.6-Luna",
                Some(256_000),
                false,
                &["low", "medium", "high", "xhigh", "max"],
                Some("medium"),
            ),
            model_desc(
                "gpt-5.5",
                "GPT-5.5",
                Some(256_000),
                false,
                &["low", "medium", "high"],
                Some("medium"),
            ),
        ],
        "claude" => vec![
            model_desc(
                "claude-sonnet-4-6",
                "Claude Sonnet 4.6",
                Some(200_000),
                true,
                &["low", "medium", "high", "xhigh", "max"],
                Some("medium"),
            ),
            model_desc(
                "claude-opus-4-6",
                "Claude Opus 4.6",
                Some(200_000),
                false,
                &["low", "medium", "high", "xhigh", "max"],
                Some("high"),
            ),
            model_desc(
                "claude-haiku-4-5",
                "Claude Haiku 4.5",
                Some(200_000),
                false,
                &["low", "medium", "high"],
                Some("low"),
            ),
            model_desc(
                "claude-sonnet-4-5",
                "Claude Sonnet 4.5",
                Some(200_000),
                false,
                &["low", "medium", "high", "max"],
                Some("medium"),
            ),
        ],
        "traex" => vec![
            model_desc(
                "Doubao-Seed-2.2-turbo",
                "Doubao Seed 2.2 Turbo",
                Some(256_000),
                true,
                &["low", "medium", "high"],
                Some("medium"),
            ),
            model_desc(
                "Seed-Code-UltraFast",
                "Seed Code UltraFast",
                Some(256_000),
                false,
                &["low", "medium", "high"],
                Some("medium"),
            ),
            model_desc(
                "Doubao-Seed-Evolving",
                "Doubao Seed Evolving",
                Some(256_000),
                false,
                &["low", "medium", "high"],
                Some("high"),
            ),
            model_desc(
                "DeepSeek-V4.1-Flash-1214",
                "DeepSeek V4.1 Flash",
                Some(128_000),
                false,
                &["low", "medium", "high"],
                Some("medium"),
            ),
            model_desc(
                "GPT-6.2-Astra",
                "GPT-6.2-Astra",
                Some(256_000),
                false,
                &["low", "medium", "high", "xhigh"],
                Some("medium"),
            ),
            model_desc(
                "Kimi-K3.1-Pro",
                "Kimi K3.1 Pro",
                Some(256_000),
                false,
                &["low", "medium", "high"],
                Some("medium"),
            ),
        ],
        "antigravity" => vec![
            model_desc(
                "gemini-4-neon",
                "Gemini Neon",
                Some(1_048_576),
                true,
                &["low", "medium", "high", "xhigh"],
                Some("high"),
            ),
            model_desc(
                "gemini-4-carbon",
                "Gemini Carbon",
                Some(1_048_576),
                false,
                &["low", "medium", "high"],
                Some("high"),
            ),
            model_desc(
                "gemini-helium",
                "Gemini Helium",
                Some(1_048_576),
                false,
                &["low", "medium", "high", "xhigh"],
                Some("high"),
            ),
            model_desc(
                "gemini-4-hydrogen",
                "Gemini Hydrogen",
                Some(1_048_576),
                false,
                &["low", "medium", "high", "xhigh"],
                Some("medium"),
            ),
            model_desc(
                "gemini-pro-orchestrator-neon",
                "Orchestrator (Neon)",
                Some(1_048_576),
                false,
                &[],
                None,
            ),
            model_desc(
                "gemini-pro-orchestrator",
                "Orchestrator (Carbon)",
                Some(1_048_576),
                false,
                &[],
                None,
            ),
            model_desc(
                "claude-opus-5-5",
                "Claude Opus 5.5",
                Some(200_000),
                false,
                &["low", "medium", "high"],
                Some("high"),
            ),
            model_desc(
                "claude-sonnet-5-5",
                "Claude Sonnet 5.5",
                Some(200_000),
                false,
                &["low", "medium", "high"],
                Some("high"),
            ),
        ],
        "dsh" => vec![
            model_desc(
                "deepseek-flash",
                "DeepSeek Flash",
                Some(128_000),
                true,
                &["low", "medium", "high"],
                Some("medium"),
            ),
            model_desc(
                "deepseek-reasoner",
                "DeepSeek Reasoner",
                Some(128_000),
                false,
                &["low", "medium", "high", "max"],
                Some("high"),
            ),
            model_desc(
                "deepseek-chat",
                "DeepSeek Chat",
                Some(128_000),
                false,
                &["low", "medium", "high"],
                Some("medium"),
            ),
        ],
        _ => Vec::new(),
    }
}

/// Returns supported reasoning effort levels for a builtin agent ID.
pub fn builtin_supported_efforts(agent_id: &str) -> Vec<String> {
    let list: &[&str] = match agent_id {
        "codex" => &["low", "medium", "high", "xhigh", "max", "ultra"],
        "claude" => &["low", "medium", "high", "xhigh", "max"],
        "traex" => &["low", "medium", "high"],
        "antigravity" => &["none", "low", "medium", "high", "xhigh", "max"],
        "dsh" => &["low", "medium", "high", "max"],
        _ => &["low", "medium", "high"],
    };
    list.iter().map(|s| (*s).to_string()).collect()
}

/// Returns supported inference speed / service tiers for a builtin agent ID.
///
/// Only agents whose underlying CLI natively supports speed tiers expose options here;
/// agents without speed tiers return an empty list so the UI hides the selector.
pub fn builtin_supported_speeds(agent_id: &str) -> Vec<String> {
    let list: &[&str] = match agent_id {
        "codex" => &["standard", "fast", "flex"],
        _ => &[],
    };
    list.iter().map(|s| (*s).to_string()).collect()
}

/// Returns the builtin manifest for a specific agent ID (`codex`, `claude`, `traex`, `antigravity`, `dsh`).
pub fn builtin_manifest(agent_id: &str) -> Option<AgentManifest> {
    match agent_id {
        "codex" => Some(AgentManifest {
            id: "codex".to_string(),
            display_name: "Codex".to_string(),
            command: vec!["codex".to_string(), "app-server".to_string()],
            protocol: AgentProtocolKind::CodexAppServer,
            dialect_id: None,
            custom: false,
            max_concurrency: 8,
            env_allowlist: extend_allowlist(&["CODEX_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL"]),
            account_home_env_keys: vec!["CODEX_HOME".to_string()],
            api_key_env_key: Some("OPENAI_API_KEY".to_string()),
            capabilities: AgentCapabilities {
                resume: true,
                steer: true,
                fork: true,
                revert: true,
                models: true,
                usage: true,
                structured_events: true,
                multimodal_attachments: true,
            },
            fallback_models: builtin_fallback_models("codex"),
            supported_efforts: builtin_supported_efforts("codex"),
            supported_speeds: builtin_supported_speeds("codex"),
        }),
        "claude" => Some(AgentManifest {
            id: "claude".to_string(),
            display_name: "Claude Code".to_string(),
            command: vec![
                "claude".to_string(),
                "-p".to_string(),
                "--output-format".to_string(),
                "stream-json".to_string(),
                "--verbose".to_string(),
            ],
            protocol: AgentProtocolKind::ClaudeStreamJson,
            dialect_id: None,
            custom: false,
            max_concurrency: 6,
            env_allowlist: extend_allowlist(&[
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_BASE_URL",
                "ANTHROPIC_AUTH_TOKEN",
                "CLAUDE_CONFIG_DIR",
                "CLAUDE_CODE_USE_BEDROCK",
                "CLAUDE_CODE_USE_VERTEX",
            ]),
            account_home_env_keys: vec!["CLAUDE_CONFIG_DIR".to_string()],
            api_key_env_key: Some("ANTHROPIC_API_KEY".to_string()),
            capabilities: AgentCapabilities {
                resume: true,
                steer: false,
                fork: true,
                revert: false,
                models: true,
                usage: true,
                structured_events: true,
                multimodal_attachments: true,
            },
            fallback_models: builtin_fallback_models("claude"),
            supported_efforts: builtin_supported_efforts("claude"),
            supported_speeds: builtin_supported_speeds("claude"),
        }),
        "traex" => Some(AgentManifest {
            id: "traex".to_string(),
            display_name: "Traex".to_string(),
            command: vec!["traex".to_string(), "acp".to_string(), "serve".to_string()],
            protocol: AgentProtocolKind::Acp,
            dialect_id: Some("traex".to_string()),
            custom: false,
            max_concurrency: 6,
            env_allowlist: extend_allowlist(&[
                "TRAE_HOME",
                "TRAE_API_KEY",
                "TRAE_BASE_URL",
                "OPENAI_API_KEY",
                "OPENAI_BASE_URL",
            ]),
            account_home_env_keys: vec!["TRAE_HOME".to_string()],
            api_key_env_key: Some("TRAE_API_KEY".to_string()),
            capabilities: AgentCapabilities {
                resume: true,
                steer: true,
                fork: false,
                revert: false,
                models: true,
                usage: true,
                structured_events: true,
                multimodal_attachments: true,
            },
            fallback_models: builtin_fallback_models("traex"),
            supported_efforts: builtin_supported_efforts("traex"),
            supported_speeds: builtin_supported_speeds("traex"),
        }),
        "antigravity" => Some(AgentManifest {
            id: "antigravity".to_string(),
            display_name: "Antigravity".to_string(),
            command: vec!["agy".to_string(), "acp".to_string()],
            protocol: AgentProtocolKind::Acp,
            dialect_id: Some("antigravity".to_string()),
            custom: false,
            max_concurrency: 6,
            env_allowlist: extend_allowlist(&[
                "GOOGLE_APPLICATION_CREDENTIALS",
                "GEMINI_API_KEY",
                "GEMINI_CLI_HOME",
                "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
            ]),
            account_home_env_keys: vec!["GEMINI_CLI_HOME".to_string()],
            api_key_env_key: Some("GEMINI_API_KEY".to_string()),
            capabilities: AgentCapabilities {
                resume: true,
                steer: true,
                fork: false,
                revert: false,
                models: true,
                usage: true,
                structured_events: true,
                multimodal_attachments: true,
            },
            fallback_models: builtin_fallback_models("antigravity"),
            supported_efforts: builtin_supported_efforts("antigravity"),
            supported_speeds: builtin_supported_speeds("antigravity"),
        }),
        "dsh" => Some(AgentManifest {
            id: "dsh".to_string(),
            display_name: "DeepSeek Harness".to_string(),
            command: vec![
                "dsh".to_string(),
                "--profile".to_string(),
                "acp".to_string(),
            ],
            protocol: AgentProtocolKind::Acp,
            dialect_id: Some("dsh".to_string()),
            custom: false,
            max_concurrency: 6,
            env_allowlist: extend_allowlist(&["DSH_HOME", "DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL"]),
            account_home_env_keys: vec!["DSH_HOME".to_string()],
            api_key_env_key: Some("DEEPSEEK_API_KEY".to_string()),
            capabilities: AgentCapabilities {
                resume: true,
                steer: true,
                fork: false,
                revert: false,
                models: true,
                usage: true,
                structured_events: true,
                multimodal_attachments: true,
            },
            fallback_models: builtin_fallback_models("dsh"),
            supported_efforts: builtin_supported_efforts("dsh"),
            supported_speeds: builtin_supported_speeds("dsh"),
        }),
        _ => None,
    }
}

/// Returns all 5 builtin agent manifests in standard display order.
pub fn builtin_manifests() -> Vec<AgentManifest> {
    ollie_core::BUILTIN_AGENT_IDS
        .iter()
        .filter_map(|id| builtin_manifest(id))
        .collect()
}

/// Builds a standard `AgentManifest` from a user-registered `CustomAgentConfig`.
pub fn manifest_from_custom(config: &CustomAgentConfig) -> AgentManifest {
    let mut env_allowlist: Vec<String> = BASE_ENV_ALLOWLIST
        .iter()
        .map(|s| (*s).to_string())
        .collect();
    let mut seen: HashSet<String> = env_allowlist.iter().cloned().collect();
    for key in &config.env_allowlist {
        let trimmed = key.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            env_allowlist.push(trimmed.to_string());
        }
    }

    let dialect_id = if config.protocol == AgentProtocolKind::Acp {
        Some("generic".to_string())
    } else {
        Some(config.agent_id.clone())
    };

    let supports_steer = matches!(
        config.protocol,
        AgentProtocolKind::Acp | AgentProtocolKind::CodexAppServer
    );

    AgentManifest {
        id: config.agent_id.clone(),
        display_name: config.display_name.clone(),
        command: config.command.clone(),
        protocol: config.protocol,
        dialect_id,
        custom: true,
        max_concurrency: 4,
        env_allowlist,
        account_home_env_keys: Vec::new(),
        api_key_env_key: None,
        capabilities: AgentCapabilities {
            resume: true,
            steer: supports_steer,
            fork: false,
            revert: false,
            models: true,
            usage: true,
            structured_events: true,
            multimodal_attachments: true,
        },
        fallback_models: Vec::new(),
        supported_efforts: builtin_supported_efforts(&config.agent_id),
        supported_speeds: builtin_supported_speeds(&config.agent_id),
    }
}

/// Captures the current host process environment into a deterministic map.
pub fn current_host_env() -> BTreeMap<String, String> {
    std::env::vars().collect()
}

/// Enriches a `PATH` string with common user CLI install directories for the active platform.
///
/// Desktop GUI apps launched from Finder (macOS) or Start Menu (Windows) often inherit a minimal
/// `PATH` that misses Homebrew, Cargo, Bun, npm global bins, or `~/.local/bin`.
pub fn enrich_path(current_path: Option<&str>) -> String {
    let home = dirs::home_dir();
    let appdata = std::env::var_os("APPDATA").map(PathBuf::from);
    let local_appdata = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    enrich_path_for_dirs(
        current_path,
        home.as_deref(),
        appdata.as_deref(),
        local_appdata.as_deref(),
    )
}

/// Pure, testable helper for enriching `PATH` with platform-standard CLI directories.
pub fn enrich_path_for_dirs(
    current_path: Option<&str>,
    home_dir: Option<&Path>,
    appdata_dir: Option<&Path>,
    local_appdata_dir: Option<&Path>,
) -> String {
    let mut entries: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let push_unique = |entries: &mut Vec<PathBuf>, seen: &mut HashSet<String>, dir: PathBuf| {
        let s = dir.to_string_lossy().to_string();
        if s.is_empty() {
            return;
        }
        #[cfg(windows)]
        let key = s.to_ascii_lowercase();
        #[cfg(not(windows))]
        let key = s;
        if seen.insert(key) {
            entries.push(dir);
        }
    };

    if let Some(raw) = current_path {
        for p in std::env::split_paths(raw) {
            push_unique(&mut entries, &mut seen, p);
        }
    }

    let mut extra_dirs: Vec<PathBuf> = Vec::new();

    #[cfg(not(windows))]
    {
        extra_dirs.push(PathBuf::from("/opt/homebrew/bin"));
        extra_dirs.push(PathBuf::from("/opt/homebrew/sbin"));
        extra_dirs.push(PathBuf::from("/usr/local/bin"));
        if let Some(home) = home_dir {
            extra_dirs.push(home.join(".local").join("bin"));
            extra_dirs.push(home.join(".cargo").join("bin"));
            extra_dirs.push(home.join(".bun").join("bin"));
            extra_dirs.push(home.join(".npm-global").join("bin"));

            // Include installed nvm node versions (newest lexical version first)
            let nvm_versions = home.join(".nvm").join("versions").join("node");
            if let Ok(read_dir) = std::fs::read_dir(&nvm_versions) {
                let mut versions: Vec<PathBuf> = read_dir
                    .flatten()
                    .map(|e| e.path().join("bin"))
                    .filter(|p| p.is_dir())
                    .collect();
                versions.sort();
                versions.reverse();
                extra_dirs.extend(versions);
            }
        }
        let _ = (appdata_dir, local_appdata_dir);
    }

    #[cfg(windows)]
    {
        if let Some(home) = home_dir {
            extra_dirs.push(home.join(".local").join("bin"));
            extra_dirs.push(home.join(".cargo").join("bin"));
            extra_dirs.push(home.join(".bun").join("bin"));
        }
        if let Some(appdata) = appdata_dir {
            extra_dirs.push(appdata.join("npm"));
        }
        if let Some(local_appdata) = local_appdata_dir {
            extra_dirs.push(local_appdata.join("Programs"));
        }
    }

    for dir in extra_dirs {
        push_unique(&mut entries, &mut seen, dir);
    }

    match std::env::join_paths(&entries) {
        Ok(joined) => joined.to_string_lossy().into_owned(),
        Err(_) => {
            #[cfg(windows)]
            let sep = ";";
            #[cfg(not(windows))]
            let sep = ":";
            entries
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join(sep)
        }
    }
}

fn is_protected_home_key(key: &str) -> bool {
    key.eq_ignore_ascii_case("HOME") || key.eq_ignore_ascii_case("USERPROFILE")
}

/// Builds a strictly sanitized environment map for spawning a CLI agent.
///
/// Guarantees:
/// 1. Only keys present in `manifest.env_allowlist` are copied from `base_env`;
/// 2. `PATH` is enriched with common macOS / Windows user CLI directories;
/// 3. BYOS account isolation sets only `manifest.account_home_env_keys` (e.g. `CODEX_HOME`,
///    `CLAUDE_CONFIG_DIR`, `TRAE_HOME`, `GEMINI_CLI_HOME`, `DSH_HOME`) and NEVER overrides
///    `HOME` or `USERPROFILE`;
/// 4. Optional `api_key_secret` is injected into `manifest.api_key_env_key` if configured.
pub fn build_sanitized_env(
    manifest: &AgentManifest,
    base_env: &BTreeMap<String, String>,
    account: Option<&ByosAccount>,
    api_key_secret: Option<&str>,
    extra_env: Option<&BTreeMap<String, String>>,
) -> BTreeMap<String, String> {
    let mut sanitized = BTreeMap::new();

    // Index base_env case-insensitively on Windows, exact-match (with fallback) on Unix.
    for allowed in &manifest.env_allowlist {
        if let Some(val) = base_env.get(allowed) {
            sanitized.insert(allowed.clone(), val.clone());
        } else {
            #[cfg(windows)]
            {
                if let Some((k, v)) = base_env
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case(allowed))
                {
                    sanitized.insert(k.clone(), v.clone());
                }
            }
        }
    }

    // Enrich PATH using host home/AppData context from base_env if available.
    let home_from_env = base_env
        .get("HOME")
        .or_else(|| base_env.get("USERPROFILE"))
        .map(PathBuf::from)
        .or_else(dirs::home_dir);
    let appdata_from_env = base_env
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("APPDATA"))
        .map(|(_, v)| PathBuf::from(v));
    let local_appdata_from_env = base_env
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("LOCALAPPDATA"))
        .map(|(_, v)| PathBuf::from(v));

    let current_path = sanitized
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
        .map(|(_, v)| v.clone());
    let enriched_path = enrich_path_for_dirs(
        current_path.as_deref(),
        home_from_env.as_deref(),
        appdata_from_env.as_deref(),
        local_appdata_from_env.as_deref(),
    );
    if !enriched_path.is_empty() {
        sanitized.insert("PATH".to_string(), enriched_path);
    }

    // BYOS account isolation: write vendor home env keys only; NEVER touch HOME / USERPROFILE.
    if let Some(acc) = account {
        let home_dir = acc.home_dir.trim();
        if !home_dir.is_empty() {
            for home_key in &manifest.account_home_env_keys {
                if !is_protected_home_key(home_key) {
                    sanitized.insert(home_key.clone(), home_dir.to_string());
                }
            }
            if manifest
                .account_home_env_keys
                .iter()
                .any(|k| k == "GEMINI_CLI_HOME")
            {
                sanitized.insert(
                    "AGY_CLI_FORCE_FILE_TOKEN_STORAGE".to_string(),
                    "1".to_string(),
                );
            }
        }
    }

    // Optional secret API key injection (from OS keychain) into the vendor's designated key.
    if let Some(secret) = api_key_secret.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(api_key_var) = &manifest.api_key_env_key {
            if !is_protected_home_key(api_key_var) {
                sanitized.insert(api_key_var.clone(), secret.to_string());
            }
        }
    }

    // Extra per-turn controlled env vars (still protecting HOME / USERPROFILE).
    if let Some(extra) = extra_env {
        for (k, v) in extra {
            if !is_protected_home_key(k) {
                sanitized.insert(k.clone(), v.clone());
            }
        }
    }

    sanitized
}
