//! Command-line entry point for Ollie's self-hosted stdio MCP server.
//!
//! Used both by the standalone `ollie-mcp` binary and by `ollie-desktop mcp-stdio ...`
//! when invoked as a headless child process by Codex, Claude Code, Antigravity, or DSH.

use crate::registry::ToolRegistry;
use crate::server::StdioMcpServer;
use crate::suites::{BrowserToolSuite, ComputerToolSuite};
use ollie_browser::{BrowserConfig, BrowserManager};
use ollie_computer::{ComputerConfig, ComputerManager};
use ollie_core::{AgentExecutionMode, OlliePaths};
use std::path::PathBuf;
use std::sync::Arc;
use tracing::{debug, error};
use tracing_subscriber::EnvFilter;

/// Parsed CLI options for running [`StdioMcpServer`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StdioCliOptions {
    pub ollie_home: Option<PathBuf>,
    pub execution_mode: AgentExecutionMode,
    pub headless: bool,
    pub browser_binary: Option<PathBuf>,
    pub cdp_endpoint: Option<String>,
    pub viewport_width: u32,
    pub viewport_height: u32,
    pub suites: Vec<String>,
}

impl Default for StdioCliOptions {
    fn default() -> Self {
        Self {
            ollie_home: None,
            execution_mode: AgentExecutionMode::Supervised,
            headless: false,
            browser_binary: None,
            cdp_endpoint: None,
            viewport_width: 1280,
            viewport_height: 800,
            suites: Vec::new(),
        }
    }
}

/// Parse CLI flags for the stdio MCP server.
///
/// Supported flags:
/// - `--ollie-home <path>`
/// - `--execution-mode <plan|supervised|accept_edits|auto>`
/// - `--headless` / `--headed`
/// - `--browser-binary <path>`
/// - `--cdp-endpoint <url>`
/// - `--viewport <WxH>`
/// - `--suite <browser|computer>` (repeatable or comma-separated; defaults to `browser`)
pub fn parse_stdio_args(args: &[String]) -> Result<StdioCliOptions, String> {
    let mut opts = StdioCliOptions::default();
    let mut i = 0;

    // Gracefully accept an optional leading `mcp-stdio` / `--mcp-stdio` subcommand token.
    if matches!(
        args.first().map(String::as_str),
        Some("mcp-stdio" | "--mcp-stdio")
    ) {
        i = 1;
    }

    while i < args.len() {
        let raw = args[i].as_str();
        let (flag, inline_val) = match raw.split_once('=') {
            Some((k, v)) => (k, Some(v)),
            None => (raw, None),
        };

        let next_value = |idx: &mut usize, inline: Option<&str>, name: &str| -> Result<String, String> {
            if let Some(v) = inline {
                return Ok(v.to_string());
            }
            *idx += 1;
            args.get(*idx)
                .cloned()
                .ok_or_else(|| format!("missing value for {name}"))
        };

        match flag {
            "--ollie-home" => {
                let val = next_value(&mut i, inline_val, "--ollie-home")?;
                let trimmed = val.trim();
                if trimmed.is_empty() {
                    return Err("--ollie-home must not be empty".to_string());
                }
                opts.ollie_home = Some(PathBuf::from(trimmed));
            }
            "--execution-mode" => {
                let val = next_value(&mut i, inline_val, "--execution-mode")?;
                opts.execution_mode = parse_execution_mode(&val)?;
            }
            "--headless" => {
                opts.headless = true;
            }
            "--headed" => {
                opts.headless = false;
            }
            "--browser-binary" => {
                let val = next_value(&mut i, inline_val, "--browser-binary")?;
                let trimmed = val.trim();
                opts.browser_binary = if trimmed.is_empty() {
                    None
                } else {
                    Some(PathBuf::from(trimmed))
                };
            }
            "--cdp-endpoint" => {
                let val = next_value(&mut i, inline_val, "--cdp-endpoint")?;
                let trimmed = val.trim();
                opts.cdp_endpoint = if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_string())
                };
            }
            "--viewport" => {
                let val = next_value(&mut i, inline_val, "--viewport")?;
                let (w, h) = parse_viewport(&val)?;
                opts.viewport_width = w;
                opts.viewport_height = h;
            }
            "--suite" => {
                let val = next_value(&mut i, inline_val, "--suite")?;
                for part in val.split(',') {
                    let suite = part.trim().to_ascii_lowercase();
                    if suite.is_empty() {
                        continue;
                    }
                    if !matches!(suite.as_str(), "browser" | "computer") {
                        return Err(format!(
                            "unknown MCP tool suite '{suite}' (supported: browser, computer)"
                        ));
                    }
                    if !opts.suites.contains(&suite) {
                        opts.suites.push(suite);
                    }
                }
            }
            other => {
                return Err(format!("unrecognized argument: {other}"));
            }
        }
        i += 1;
    }

    if opts.suites.is_empty() {
        opts.suites.push("browser".to_string());
    }

    Ok(opts)
}

fn parse_execution_mode(raw: &str) -> Result<AgentExecutionMode, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "plan" | "read-only" | "readonly" | "read_only" => Ok(AgentExecutionMode::Plan),
        "supervised" => Ok(AgentExecutionMode::Supervised),
        "accept_edits" | "acceptedits" | "accept-edits" | "workspace-write" => {
            Ok(AgentExecutionMode::AcceptEdits)
        }
        "auto" | "workspace_auto" | "full-access" | "full_access" | "full_auto" => {
            Ok(AgentExecutionMode::Auto)
        }
        other => Err(format!(
            "invalid --execution-mode '{other}' (expected plan, supervised, accept_edits, or auto)"
        )),
    }
}

fn parse_viewport(raw: &str) -> Result<(u32, u32), String> {
    let trimmed = raw.trim();
    let (w_str, h_str) = trimmed
        .split_once('x')
        .or_else(|| trimmed.split_once('X'))
        .ok_or_else(|| format!("invalid --viewport '{trimmed}' (expected WxH, e.g. 1280x800)"))?;
    let width: u32 = w_str
        .trim()
        .parse()
        .map_err(|_| format!("invalid viewport width in '{trimmed}'"))?;
    let height: u32 = h_str
        .trim()
        .parse()
        .map_err(|_| format!("invalid viewport height in '{trimmed}'"))?;
    if width == 0 || height == 0 {
        return Err(format!("viewport dimensions must be positive: '{trimmed}'"));
    }
    Ok((width.clamp(320, 7680), height.clamp(240, 7680)))
}

fn init_stderr_tracing() {
    // CRITICAL: stdout is exclusively reserved for JSON-RPC 2.0 frames.
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("warn,ollie_mcp=info,ollie_browser=info,ollie_computer=info"));
    let _ = tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(filter)
        .with_ansi(false)
        .try_init();
}

/// Build the configured [`ToolRegistry`] from parsed [`StdioCliOptions`].
pub fn build_registry(opts: &StdioCliOptions) -> Result<ToolRegistry, String> {
    let paths = match opts.ollie_home.as_ref() {
        Some(root) => OlliePaths::new(root),
        None => OlliePaths::resolve().map_err(|err| format!("failed to resolve Ollie home: {err}"))?,
    };

    let browser_config = BrowserConfig {
        browser_dir: paths.browser_dir(),
        profile_dir: paths.browser_profile_dir(),
        screenshots_dir: paths.browser_screenshots_dir(),
        headless: opts.headless,
        binary_path: opts.browser_binary.clone(),
        cdp_endpoint: opts.cdp_endpoint.clone(),
        preferred_target_id: None,
        auto_create_tab: false,
        viewport_width: opts.viewport_width,
        viewport_height: opts.viewport_height,
    };

    let mut registry = ToolRegistry::new();
    for suite in &opts.suites {
        match suite.as_str() {
            "browser" => {
                let manager = Arc::new(BrowserManager::new(browser_config.clone()));
                registry.register_suite(Box::new(BrowserToolSuite::new(manager)));
            }
            "computer" => {
                let computer_config = ComputerConfig::new(paths.computer_screenshots_dir());
                let manager = Arc::new(ComputerManager::new(computer_config));
                registry.register_suite(Box::new(ComputerToolSuite::new(manager)));
            }
            _ => {}
        }
    }
    Ok(registry)
}

/// Entry point running Ollie's stdio MCP server on a dedicated Tokio runtime.
///
/// Writes diagnostics solely to `stderr` and returns a process exit code (`0` on clean EOF).
pub fn run_stdio_from_args(args: &[String]) -> i32 {
    init_stderr_tracing();

    let relay_args = match args.first().map(String::as_str) {
        Some("mcp-stdio" | "--mcp-stdio") => &args[1..],
        _ => args,
    };
    if let [flag, address] = relay_args {
        if flag == "--browser-bridge" {
            return crate::bridge::run_stdio_relay(address);
        }
        if flag == "--computer-bridge" {
            return crate::bridge::run_computer_stdio_relay(address);
        }
        if flag == "--prototype-bridge" {
            return crate::bridge::run_prototype_stdio_relay(address);
        }
    }

    let opts = match parse_stdio_args(args) {
        Ok(o) => o,
        Err(err) => {
            eprintln!("ollie-mcp: {err}");
            return 2;
        }
    };

    let registry = match build_registry(&opts) {
        Ok(reg) => reg,
        Err(err) => {
            eprintln!("ollie-mcp: {err}");
            return 1;
        }
    };

    debug!(
        execution_mode = opts.execution_mode.as_str(),
        headless = opts.headless,
        viewport = %format!("{}x{}", opts.viewport_width, opts.viewport_height),
        tools = registry.len(),
        "starting Ollie stdio MCP server"
    );

    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("ollie-mcp: failed to build Tokio runtime: {err}");
            return 1;
        }
    };

    let server = StdioMcpServer::new(
        "ollie-mcp",
        env!("CARGO_PKG_VERSION"),
        registry,
        opts.execution_mode,
    );

    match rt.block_on(server.serve_stdio()) {
        Ok(()) => 0,
        Err(err) => {
            error!(error = %err, "stdio MCP server exited with error");
            eprintln!("ollie-mcp: {err}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|v| (*v).to_string()).collect()
    }

    #[test]
    fn parses_all_supported_flags_and_defaults() {
        let defaults = parse_stdio_args(&[]).unwrap();
        assert_eq!(defaults.ollie_home, None);
        assert_eq!(defaults.execution_mode, AgentExecutionMode::Supervised);
        assert!(!defaults.headless);
        assert_eq!(defaults.viewport_width, 1280);
        assert_eq!(defaults.viewport_height, 800);
        assert_eq!(defaults.suites, vec!["browser"]);

        let custom = parse_stdio_args(&s(&[
            "mcp-stdio",
            "--ollie-home",
            "/tmp/ollie-test",
            "--execution-mode",
            "plan",
            "--headless",
            "--browser-binary=/usr/bin/chromium",
            "--cdp-endpoint",
            "http://127.0.0.1:9222",
            "--viewport",
            "1440x900",
            "--suite",
            "browser",
        ]))
        .unwrap();
        assert_eq!(custom.ollie_home, Some(PathBuf::from("/tmp/ollie-test")));
        assert_eq!(custom.execution_mode, AgentExecutionMode::Plan);
        assert!(custom.headless);
        assert_eq!(custom.browser_binary, Some(PathBuf::from("/usr/bin/chromium")));
        assert_eq!(
            custom.cdp_endpoint,
            Some("http://127.0.0.1:9222".to_string())
        );
        assert_eq!(custom.viewport_width, 1440);
        assert_eq!(custom.viewport_height, 900);
        assert_eq!(custom.suites, vec!["browser"]);

        let headed = parse_stdio_args(&s(&["--headless", "--headed"])).unwrap();
        assert!(!headed.headless);
    }

    #[test]
    fn rejects_invalid_flags_viewport_and_unknown_suite() {
        assert!(parse_stdio_args(&s(&["--viewport", "not-a-size"])).is_err());
        assert!(parse_stdio_args(&s(&["--execution-mode", "bogus"])).is_err());
        assert!(parse_stdio_args(&s(&["--suite", "unknown_suite"])).is_err());
        assert!(parse_stdio_args(&s(&["--unknown-flag"])).is_err());
    }

    #[test]
    fn parses_computer_and_combined_suites_and_builds_registry() {
        let computer_only = parse_stdio_args(&s(&["--suite", "computer"])).unwrap();
        assert_eq!(computer_only.suites, vec!["computer"]);

        let combined = parse_stdio_args(&s(&["--suite", "browser,computer"])).unwrap();
        assert_eq!(combined.suites, vec!["browser", "computer"]);

        let repeated = parse_stdio_args(&s(&[
            "--suite",
            "computer",
            "--suite",
            "browser",
            "--suite",
            "computer",
        ]))
        .unwrap();
        assert_eq!(repeated.suites, vec!["computer", "browser"]);

        let tmp = tempfile::TempDir::new().unwrap();
        let mut opts = combined;
        opts.ollie_home = Some(tmp.path().to_path_buf());
        let reg = build_registry(&opts).unwrap();
        assert_eq!(
            reg.len(),
            crate::BROWSER_TOOL_COUNT + crate::COMPUTER_TOOL_COUNT
        );
    }
}
