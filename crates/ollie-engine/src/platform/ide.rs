//! Cross-platform IDE detection, launching, and file manager reveal.

use ollie_agents::enrich_path;
use ollie_core::IdeDescriptor;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct IdeSpec {
    id: &'static str,
    name: &'static str,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    macos_app: Option<&'static str>,
    cli_names: &'static [&'static str],
    #[cfg_attr(not(windows), allow(dead_code))]
    win_local_paths: &'static [&'static str],
}

const IDE_SPECS: &[IdeSpec] = &[
    IdeSpec {
        id: "cursor",
        name: "Cursor",
        macos_app: Some("Cursor"),
        cli_names: &["cursor"],
        win_local_paths: &["Programs\\cursor\\Cursor.exe"],
    },
    IdeSpec {
        id: "vscode",
        name: "VS Code",
        macos_app: Some("Visual Studio Code"),
        cli_names: &["code"],
        win_local_paths: &["Programs\\Microsoft VS Code\\Code.exe"],
    },
    IdeSpec {
        id: "zed",
        name: "Zed",
        macos_app: Some("Zed"),
        cli_names: &["zed"],
        win_local_paths: &["Programs\\Zed\\Zed.exe"],
    },
    IdeSpec {
        id: "antigravity",
        name: "Antigravity",
        macos_app: Some("Antigravity"),
        cli_names: &["agy", "antigravity"],
        win_local_paths: &["Programs\\Antigravity\\Antigravity.exe"],
    },
    IdeSpec {
        id: "windsurf",
        name: "Windsurf",
        macos_app: Some("Windsurf"),
        cli_names: &["windsurf"],
        win_local_paths: &["Programs\\Windsurf\\Windsurf.exe"],
    },
];

/// Detect installed IDEs and native OS helpers (`finder` / `explorer`, `terminal`).
pub fn detect_available_ides() -> Vec<IdeDescriptor> {
    let enriched = enriched_path_string();
    let mut list = Vec::with_capacity(IDE_SPECS.len() + 2);

    for spec in IDE_SPECS {
        let installed = is_ide_installed(spec, &enriched);
        list.push(IdeDescriptor {
            id: spec.id.to_string(),
            name: spec.name.to_string(),
            installed,
        });
    }

    #[cfg(target_os = "macos")]
    list.push(IdeDescriptor {
        id: "finder".to_string(),
        name: "Finder".to_string(),
        installed: true,
    });

    #[cfg(windows)]
    list.push(IdeDescriptor {
        id: "explorer".to_string(),
        name: "Explorer".to_string(),
        installed: true,
    });

    #[cfg(not(any(target_os = "macos", windows)))]
    list.push(IdeDescriptor {
        id: "files".to_string(),
        name: "Files".to_string(),
        installed: true,
    });

    list.push(IdeDescriptor {
        id: "terminal".to_string(),
        name: "Terminal".to_string(),
        installed: true,
    });

    list
}

/// Open `path` in the requested IDE (`cursor`, `vscode`, `zed`, `antigravity`, `windsurf`,
/// `finder`, `explorer`, `terminal`).
pub fn open_in_ide(path: &Path, ide_id: &str) -> Result<(), String> {
    if !path.exists() {
        return Err(format!("path does not exist: {}", path.display()));
    }

    let normalized = ide_id.trim().to_ascii_lowercase();
    match normalized.as_str() {
        "finder" | "explorer" | "files" => return reveal_in_file_manager(path),
        "terminal" => return open_in_terminal(path),
        _ => {}
    }

    let spec = IDE_SPECS
        .iter()
        .find(|s| s.id == normalized)
        .ok_or_else(|| format!("unsupported IDE id: {ide_id}"))?;

    let enriched = enriched_path_string();

    #[cfg(target_os = "macos")]
    {
        if let Some(app_name) = spec.macos_app {
            if macos_app_exists(app_name) {
                Command::new("open")
                    .args(["-a", app_name])
                    .arg(path)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .map_err(|e| format!("failed to launch {app_name}: {e}"))?;
                return Ok(());
            }
        }
        if let Some(bin) = find_cli_in_path(spec.cli_names, &enriched) {
            Command::new(bin)
                .arg(path)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("failed to launch {}: {e}", spec.name))?;
            return Ok(());
        }
        Err(format!("{} is not installed on this Mac", spec.name))
    }

    #[cfg(windows)]
    {
        if let Some(bin) = find_windows_ide_binary(spec, &enriched) {
            spawn_windows_detached(&bin, &[path.to_string_lossy().as_ref()])
                .map_err(|e| format!("failed to launch {}: {e}", spec.name))?;
            return Ok(());
        }
        Err(format!("{} is not installed on this machine", spec.name))
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    {
        if let Some(bin) = find_cli_in_path(spec.cli_names, &enriched) {
            Command::new(bin)
                .arg(path)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("failed to launch {}: {e}", spec.name))?;
            return Ok(());
        }
        Err(format!("{} is not installed", spec.name))
    }
}

/// Reveal `path` in the native OS file manager (Finder on macOS, Explorer on Windows).
pub fn reveal_in_file_manager(path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Err(format!("path does not exist: {}", path.display()));
    }

    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("open");
        if path.is_file() {
            cmd.arg("-R");
        }
        cmd.arg(path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to open Finder: {e}"))?;
        Ok(())
    }

    #[cfg(windows)]
    {
        let mut cmd = Command::new("explorer.exe");
        if path.is_file() {
            cmd.arg(format!("/select,{}", path.display()));
        } else {
            cmd.arg(path);
        }
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to open Explorer: {e}"))?;
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let target = if path.is_file() {
            path.parent().unwrap_or(path)
        } else {
            path
        };
        Command::new("xdg-open")
            .arg(target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to open file manager: {e}"))?;
        Ok(())
    }
}

fn open_in_terminal(path: &Path) -> Result<(), String> {
    let dir = if path.is_file() {
        path.parent().unwrap_or(path)
    } else {
        path
    };

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .args(["-a", "Terminal"])
            .arg(dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to open Terminal.app: {e}"))?;
        Ok(())
    }

    #[cfg(windows)]
    {
        if which::which("wt.exe").is_ok() {
            Command::new("wt.exe")
                .args(["-d", &dir.to_string_lossy()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("failed to open Windows Terminal: {e}"))?;
            return Ok(());
        }
        let escaped = dir.to_string_lossy().replace('\'', "''");
        Command::new("powershell.exe")
            .args([
                "-NoExit",
                "-Command",
                &format!("Set-Location -LiteralPath '{escaped}'"),
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to open PowerShell: {e}"))?;
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    {
        for term in ["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"] {
            if let Ok(bin) = which::which(term) {
                Command::new(bin)
                    .current_dir(dir)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .map_err(|e| format!("failed to open terminal {term}: {e}"))?;
                return Ok(());
            }
        }
        Err("no supported terminal emulator found".to_string())
    }
}

fn enriched_path_string() -> String {
    let raw = std::env::var("PATH").ok();
    enrich_path(raw.as_deref())
}

fn is_ide_installed(spec: &IdeSpec, enriched_path: &str) -> bool {
    #[cfg(target_os = "macos")]
    {
        if let Some(app_name) = spec.macos_app {
            if macos_app_exists(app_name) {
                return true;
            }
        }
        find_cli_in_path(spec.cli_names, enriched_path).is_some()
    }

    #[cfg(windows)]
    {
        find_windows_ide_binary(spec, enriched_path).is_some()
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = spec.macos_app;
        let _ = spec.win_local_paths;
        find_cli_in_path(spec.cli_names, enriched_path).is_some()
    }
}

#[cfg(target_os = "macos")]
fn macos_app_exists(app_name: &str) -> bool {
    let bundle = format!("{app_name}.app");
    if Path::new("/Applications").join(&bundle).exists() {
        return true;
    }
    if let Some(home) = dirs::home_dir() {
        if home.join("Applications").join(&bundle).exists() {
            return true;
        }
    }
    false
}

#[cfg(not(windows))]
fn find_cli_in_path(cli_names: &[&str], enriched_path: &str) -> Option<PathBuf> {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    for name in cli_names {
        if let Ok(found) = which::which_in(name, Some(enriched_path), &cwd) {
            return Some(found);
        }
    }
    None
}

#[cfg(windows)]
fn find_windows_ide_binary(spec: &IdeSpec, enriched_path: &str) -> Option<PathBuf> {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    for name in spec.cli_names {
        for candidate in [
            format!("{name}.cmd"),
            format!("{name}.exe"),
            (*name).to_string(),
        ] {
            if let Ok(found) = which::which_in(&candidate, Some(enriched_path), &cwd) {
                return Some(found);
            }
        }
    }
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let base = PathBuf::from(local_app_data);
        for rel in spec.win_local_paths {
            let full = base.join(rel);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

#[cfg(windows)]
fn spawn_windows_detached(bin: &Path, args: &[&str]) -> std::io::Result<()> {
    let ext = bin
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    let mut cmd = if matches!(ext.as_deref(), Some("cmd" | "bat")) {
        let mut c = Command::new("cmd.exe");
        c.arg("/C").arg(bin);
        c
    } else {
        Command::new(bin)
    };
    cmd.args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detect_available_ides_includes_core_entries() {
        let ides = detect_available_ides();
        let ids: Vec<&str> = ides.iter().map(|i| i.id.as_str()).collect();
        assert!(ids.contains(&"cursor"));
        assert!(ids.contains(&"vscode"));
        assert!(ids.contains(&"zed"));
        assert!(ids.contains(&"antigravity"));
        assert!(ids.contains(&"windsurf"));
        assert!(ids.contains(&"terminal"));
        assert!(ides.iter().any(|i| i.id == "terminal" && i.installed));
    }

    #[test]
    fn open_in_ide_rejects_missing_path() {
        let missing = PathBuf::from("/nonexistent-ollie-path-123456");
        let err = open_in_ide(&missing, "cursor").unwrap_err();
        assert!(err.contains("does not exist"));
    }
}
