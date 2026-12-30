//! Standalone `ollie-agent` CLI configuration: CLI flags > environment variables > `~/.ollie/agent.toml`.
use ollie_core::{
    AgentExecutionMode, LlmProtocol, DEEPSEEK_ANTHROPIC_BASE_URL, DEEPSEEK_BASE_URL,
    OPENAI_BASE_URL,
};
use serde::Deserialize;
use std::{
    env, fs,
    path::{Path, PathBuf},
};

const ANTHROPIC_BASE_URL: &str = "https://api.anthropic.com/v1";
const GOOGLE_BASE_URL: &str = "https://generativelanguage.googleapis.com/v1beta";

#[derive(Debug, Clone)]
pub struct StandaloneConfig {
    pub protocol: LlmProtocol,
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub effort: Option<String>,
    pub mode: AgentExecutionMode,
    pub cwd: PathBuf,
    pub max_tokens: u32,
    pub deepseek: bool,
}

#[derive(Debug, Default, Deserialize)]
struct FileConfig {
    protocol: Option<String>,
    base_url: Option<String>,
    api_key: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    mode: Option<String>,
    max_tokens: Option<u32>,
}

#[derive(Debug, Default, Clone)]
pub struct CliOverrides {
    pub prompt: Option<String>,
    pub protocol: Option<String>,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub mode: Option<String>,
    pub cwd: Option<PathBuf>,
    pub config_path: Option<PathBuf>,
    pub json: bool,
    pub show_version: bool,
    pub show_help: bool,
}

pub fn parse_protocol(raw: &str) -> Result<LlmProtocol, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "openai" | "openai-completions" | "chat" | "chat-completions" => {
            Ok(LlmProtocol::OpenaiCompletions)
        }
        "responses" | "openai-responses" => Ok(LlmProtocol::OpenaiResponses),
        "anthropic" | "anthropic-messages" | "claude" => Ok(LlmProtocol::AnthropicMessages),
        "google" | "gemini" | "google-generative-ai" => Ok(LlmProtocol::GoogleGenerativeAi),
        other => Err(format!(
            "Unsupported protocol '{other}'. Expected openai-completions, openai-responses, anthropic-messages, or google-generative-ai."
        )),
    }
}

pub fn parse_cli_args(args: &[String]) -> Result<CliOverrides, String> {
    let mut out = CliOverrides::default();
    let mut i = 0;
    let mut positional = Vec::new();
    while i < args.len() {
        let arg = args[i].as_str();
        let next = |idx: &mut usize, flag: &str| -> Result<String, String> {
            *idx += 1;
            args.get(*idx)
                .cloned()
                .ok_or_else(|| format!("Missing value for {flag}"))
        };
        match arg {
            "-h" | "--help" => out.show_help = true,
            "-V" | "--version" => out.show_version = true,
            "--json" => out.json = true,
            "-p" | "--prompt" => out.prompt = Some(next(&mut i, arg)?),
            "-m" | "--model" => out.model = Some(next(&mut i, arg)?),
            "--protocol" => out.protocol = Some(next(&mut i, arg)?),
            "--base-url" => out.base_url = Some(next(&mut i, arg)?),
            "--api-key" => out.api_key = Some(next(&mut i, arg)?),
            "--effort" => out.effort = Some(next(&mut i, arg)?),
            "--mode" => out.mode = Some(next(&mut i, arg)?),
            "--cwd" | "-C" => out.cwd = Some(PathBuf::from(next(&mut i, arg)?)),
            "--config" => out.config_path = Some(PathBuf::from(next(&mut i, arg)?)),
            "--" => {
                positional.extend(args[i + 1..].iter().cloned());
                break;
            }
            s if s.starts_with('-') => {
                return Err(format!("Unknown option '{s}'. Run `ollie-agent --help` for usage."));
            }
            _ => positional.push(arg.to_owned()),
        }
        i += 1;
    }
    if out.prompt.is_none() && !positional.is_empty() {
        out.prompt = Some(positional.join(" "));
    }
    Ok(out)
}

fn default_config_path() -> Option<PathBuf> {
    if let Some(home) = env::var_os("OLLIE_HOME").filter(|s| !s.is_empty()) {
        return Some(PathBuf::from(home).join("agent.toml"));
    }
    dirs::home_dir().map(|h| h.join(".ollie/agent.toml"))
}

fn load_file_config(path: Option<&Path>) -> Result<FileConfig, String> {
    let explicit = path.is_some();
    let Some(path) = path.map(Path::to_path_buf).or_else(default_config_path) else {
        return Ok(FileConfig::default());
    };
    match fs::read_to_string(&path) {
        Ok(text) => toml::from_str::<FileConfig>(&text)
            .map_err(|e| format!("Invalid config file {}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && !explicit => {
            Ok(FileConfig::default())
        }
        Err(e) => Err(format!("Cannot read config file {}: {e}", path.display())),
    }
}

fn non_empty_env(name: &str) -> Option<String> {
    env::var(name)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

fn detect_provider_defaults(
    protocol: Option<LlmProtocol>,
) -> (LlmProtocol, String, Option<String>, String, bool) {
    if let Some(key) = non_empty_env("OLLIE_AGENT_API_KEY") {
        let proto = protocol.unwrap_or(LlmProtocol::OpenaiCompletions);
        let (url, model, deepseek) = match proto {
            LlmProtocol::OpenaiCompletions => (DEEPSEEK_BASE_URL, "deepseek-flash", true),
            LlmProtocol::OpenaiResponses => (OPENAI_BASE_URL, "gpt-5.4", false),
            LlmProtocol::AnthropicMessages => (ANTHROPIC_BASE_URL, "claude-sonnet-4-6", false),
            LlmProtocol::GoogleGenerativeAi => (GOOGLE_BASE_URL, "gemini-2.5-pro", false),
        };
        return (proto, url.into(), Some(key), model.into(), deepseek);
    }
    if let Some(key) = non_empty_env("DEEPSEEK_API_KEY") {
        let proto = protocol.unwrap_or(LlmProtocol::OpenaiCompletions);
        let url = match proto {
            LlmProtocol::AnthropicMessages => DEEPSEEK_ANTHROPIC_BASE_URL,
            _ => DEEPSEEK_BASE_URL,
        };
        return (proto, url.into(), Some(key), "deepseek-flash".into(), true);
    }
    if let Some(key) = non_empty_env("OPENAI_API_KEY") {
        let proto = protocol.unwrap_or(LlmProtocol::OpenaiCompletions);
        return (proto, OPENAI_BASE_URL.into(), Some(key), "gpt-5.4".into(), false);
    }
    if let Some(key) = non_empty_env("ANTHROPIC_API_KEY") {
        let proto = protocol.unwrap_or(LlmProtocol::AnthropicMessages);
        return (
            proto,
            ANTHROPIC_BASE_URL.into(),
            Some(key),
            "claude-sonnet-4-6".into(),
            false,
        );
    }
    if let Some(key) = non_empty_env("GEMINI_API_KEY").or_else(|| non_empty_env("GOOGLE_API_KEY")) {
        let proto = protocol.unwrap_or(LlmProtocol::GoogleGenerativeAi);
        return (
            proto,
            GOOGLE_BASE_URL.into(),
            Some(key),
            "gemini-2.5-pro".into(),
            false,
        );
    }
    let proto = protocol.unwrap_or(LlmProtocol::OpenaiCompletions);
    let (url, model, deepseek) = match proto {
        LlmProtocol::OpenaiCompletions => (DEEPSEEK_BASE_URL, "deepseek-flash", true),
        LlmProtocol::OpenaiResponses => (OPENAI_BASE_URL, "gpt-5.4", false),
        LlmProtocol::AnthropicMessages => (ANTHROPIC_BASE_URL, "claude-sonnet-4-6", false),
        LlmProtocol::GoogleGenerativeAi => (GOOGLE_BASE_URL, "gemini-2.5-pro", false),
    };
    (proto, url.into(), None, model.into(), deepseek)
}

fn validate_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| format!("Invalid base URL '{trimmed}'. Expected http:// or https://."))?;
    if !matches!(parsed.scheme(), "https" | "http")
        || parsed.host().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(format!(
            "Unsupported base URL '{trimmed}'. Use http:// or https:// without credentials, query, or fragment."
        ));
    }
    Ok(trimmed.to_owned())
}

pub fn resolve_config(
    overrides: &CliOverrides,
    interactive_default: bool,
) -> Result<StandaloneConfig, String> {
    let file = load_file_config(overrides.config_path.as_deref())?;
    let raw_proto = overrides
        .protocol
        .clone()
        .or_else(|| non_empty_env("OLLIE_AGENT_PROTOCOL"))
        .or(file.protocol);
    let explicit_proto = match raw_proto {
        Some(raw) => Some(parse_protocol(&raw)?),
        None => None,
    };

    let (protocol, default_url, env_key, default_model, mut deepseek) =
        detect_provider_defaults(explicit_proto);

    let base_url = validate_base_url(
        &overrides
            .base_url
            .clone()
            .or_else(|| non_empty_env("OLLIE_AGENT_BASE_URL"))
            .or(file.base_url)
            .unwrap_or(default_url),
    )?;
    if let Ok(parsed) = url::Url::parse(&base_url) {
        if parsed.host_str() == Some("api.deepseek.com") {
            deepseek = true;
        } else if overrides.base_url.is_some() || non_empty_env("OLLIE_AGENT_BASE_URL").is_some() {
            deepseek = false;
        }
    }

    let api_key = overrides
        .api_key
        .clone()
        .or(env_key)
        .or(file.api_key)
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "No API key configured. Set OLLIE_AGENT_API_KEY / DEEPSEEK_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY, pass --api-key, or configure ~/.ollie/agent.toml.".to_owned()
        })?;

    let model = overrides
        .model
        .clone()
        .or_else(|| non_empty_env("OLLIE_AGENT_MODEL"))
        .or(file.model)
        .unwrap_or(default_model);

    let effort = overrides
        .effort
        .clone()
        .or_else(|| non_empty_env("OLLIE_AGENT_EFFORT"))
        .or(file.effort)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty() && s != "auto");

    let mode_raw = overrides
        .mode
        .clone()
        .or_else(|| non_empty_env("OLLIE_AGENT_MODE"))
        .or(file.mode);
    let mode = match mode_raw {
        Some(raw) => AgentExecutionMode::parse_flexible(&raw),
        None if interactive_default => AgentExecutionMode::Supervised,
        None => AgentExecutionMode::Plan,
    };

    let cwd = match &overrides.cwd {
        Some(p) => p
            .canonicalize()
            .map_err(|e| format!("Invalid --cwd {}: {e}", p.display()))?,
        None => env::current_dir()
            .and_then(|p| p.canonicalize())
            .map_err(|e| format!("Cannot resolve current directory: {e}"))?,
    };

    let max_tokens = file.max_tokens.unwrap_or(4096).clamp(256, 32768);

    Ok(StandaloneConfig {
        protocol,
        base_url,
        api_key,
        model,
        effort,
        mode,
        cwd,
        max_tokens,
        deepseek,
    })
}
