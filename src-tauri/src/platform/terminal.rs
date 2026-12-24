//! Cross-platform interactive login terminal launcher for BYOS isolated accounts.
//!
//! Launches a native OS terminal with the agent's isolated home environment variables
//! pre-exported (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `TRAE_HOME`, `GEMINI_CLI_HOME`, `DSH_HOME`)
//! so the user can authenticate cleanly without polluting their default CLI profile.

use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};

/// Launch a native OS terminal session configured for signing into an isolated BYOS account.
pub fn launch_account_login_terminal(
    agent_id: &str,
    home_env_keys: &[String],
    home_dir: &Path,
) -> Result<(), String> {
    fs::create_dir_all(home_dir)
        .map_err(|e| format!("failed to prepare account home directory: {e}"))?;

    let login_hint = suggested_login_command(agent_id);

    #[cfg(target_os = "macos")]
    {
        let shell_cmd = build_posix_login_script(agent_id, home_env_keys, home_dir, login_hint);
        let applescript = format!(
            "tell application \"Terminal\"\n  activate\n  do script \"{}\"\nend tell",
            escape_applescript_string(&shell_cmd)
        );
        Command::new("osascript")
            .args(["-e", &applescript])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to open macOS Terminal.app: {e}"))?;
        Ok(())
    }

    #[cfg(windows)]
    {
        let ps_cmd = build_powershell_login_script(agent_id, home_env_keys, home_dir, login_hint);
        if which::which("wt.exe").is_ok() {
            Command::new("wt.exe")
                .args(["new-tab", "--", "powershell.exe", "-NoExit", "-Command", &ps_cmd])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("failed to launch Windows Terminal: {e}"))?;
            return Ok(());
        }
        Command::new("powershell.exe")
            .args(["-NoExit", "-Command", &ps_cmd])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to launch PowerShell: {e}"))?;
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let shell_cmd = build_posix_login_script(agent_id, home_env_keys, home_dir, login_hint);
        let wrapped = format!("{shell_cmd}; exec ${{SHELL:-/bin/sh}}");
        for (term, flag) in [
            ("x-terminal-emulator", "-e"),
            ("gnome-terminal", "--"),
            ("konsole", "-e"),
            ("xterm", "-e"),
        ] {
            if let Ok(bin) = which::which(term) {
                Command::new(bin)
                    .args([flag, "sh", "-lc", &wrapped])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .map_err(|e| format!("failed to launch {term}: {e}"))?;
                return Ok(());
            }
        }
        Err("no supported terminal emulator found".to_string())
    }
}

/// Suggested CLI command displayed to the user inside the isolated login shell.
pub fn suggested_login_command(agent_id: &str) -> &'static str {
    match agent_id {
        "codex" => "codex login",
        "claude" => "claude",
        "traex" => "traex login",
        "antigravity" => "agy login",
        "dsh" => "dsh login",
        _ => "login",
    }
}

/// Build a safe POSIX shell command that exports the isolated home variables and displays guidance.
pub fn build_posix_login_script(
    agent_id: &str,
    home_env_keys: &[String],
    home_dir: &Path,
    login_hint: &str,
) -> String {
    let dir_str = home_dir.to_string_lossy();
    let quoted_dir = posix_single_quote(&dir_str);
    let mut parts: Vec<String> = Vec::new();
    for key in home_env_keys {
        if is_valid_env_key(key) {
            parts.push(format!("export {key}={quoted_dir}"));
        }
    }
    let env_summary = if home_env_keys.is_empty() {
        format!("HOME_DIR={dir_str}")
    } else {
        home_env_keys
            .iter()
            .map(|k| format!("{k}={dir_str}"))
            .collect::<Vec<_>>()
            .join(" ")
    };
    let banner = posix_single_quote(&format!(
        "[Ollie BYOS] Isolated login shell for {agent_id} ({env_summary}). Run `{login_hint}` to sign in."
    ));
    parts.push(format!("echo {banner}"));
    parts.join(" && ")
}

/// Build a safe PowerShell command that sets `$env:<KEY>` and displays guidance.
pub fn build_powershell_login_script(
    agent_id: &str,
    home_env_keys: &[String],
    home_dir: &Path,
    login_hint: &str,
) -> String {
    let dir_str = home_dir.to_string_lossy();
    let escaped_dir = dir_str.replace('\'', "''");
    let mut parts: Vec<String> = Vec::new();
    for key in home_env_keys {
        if is_valid_env_key(key) {
            parts.push(format!("$env:{key} = '{escaped_dir}'"));
        }
    }
    let banner = format!(
        "[Ollie BYOS] Isolated login shell for {agent_id} ({escaped_dir}). Run `{login_hint}` to sign in."
    )
    .replace('\'', "''");
    parts.push(format!("Write-Host '{banner}' -ForegroundColor Cyan"));
    parts.join("; ")
}

fn is_valid_env_key(key: &str) -> bool {
    !key.is_empty() && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn posix_single_quote(raw: &str) -> String {
    format!("'{}'", raw.replace('\'', "'\\''"))
}

#[cfg(target_os = "macos")]
fn escape_applescript_string(raw: &str) -> String {
    raw.replace('\\', "\\\\").replace('"', "\\\"")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn posix_login_script_exports_isolated_keys() {
        let script = build_posix_login_script(
            "codex",
            &["CODEX_HOME".to_string()],
            &PathBuf::from("/Users/alice/.ollie/accounts/codex/acc_1"),
            "codex login",
        );
        assert!(script.contains("export CODEX_HOME='/Users/alice/.ollie/accounts/codex/acc_1'"));
        assert!(script.contains("codex login"));
    }

    #[test]
    fn powershell_login_script_sets_env_vars() {
        let script = build_powershell_login_script(
            "claude",
            &["CLAUDE_CONFIG_DIR".to_string()],
            &PathBuf::from("C:\\Users\\Alice\\Ollie\\accounts\\claude\\acc_1"),
            "claude",
        );
        assert!(script.contains("$env:CLAUDE_CONFIG_DIR = 'C:\\Users\\Alice\\Ollie\\accounts\\claude\\acc_1'"));
        assert!(script.contains("Write-Host"));
    }
}
