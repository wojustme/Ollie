//! Cross-platform discovery of locally installed Chromium-based browsers.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// Windows process creation flag preventing a console window from flashing.
#[cfg(windows)]
pub(crate) const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// Information about a discovered Chromium-based browser executable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredBrowser {
    pub name: String,
    pub binary_path: PathBuf,
    pub version: Option<String>,
}

/// Discover a Chromium-based browser on the current machine.
///
/// Resolution order:
/// 1. `custom_path` (if provided and resolves to an existing executable or macOS `.app` bundle).
/// 2. Standard macOS (`/Applications`, `~/Applications`) or Windows (`PROGRAMFILES`,
///    `PROGRAMFILES(X86)`, `LOCALAPPDATA`) or Linux install locations for Google Chrome,
///    Microsoft Edge, Brave Browser, and Chromium.
/// 3. `PATH` fallback via `which`.
pub fn discover_browser(custom_path: Option<&Path>) -> Option<DiscoveredBrowser> {
    if let Some(custom) = custom_path.filter(|p| !p.as_os_str().is_empty()) {
        if let Some(found) = discover_custom_browser(custom) {
            return Some(found);
        }
    }

    let home_dir = dirs::home_dir();
    let program_files = std::env::var_os("PROGRAMFILES").map(PathBuf::from);
    let program_files_x86 = std::env::var_os("PROGRAMFILES(X86)").map(PathBuf::from);
    let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);

    let candidates = platform_browser_candidates(
        cfg!(target_os = "macos"),
        cfg!(windows),
        home_dir.as_deref(),
        program_files.as_deref(),
        program_files_x86.as_deref(),
        local_app_data.as_deref(),
    );

    for (name, path) in candidates {
        if path.is_file() {
            let version = probe_browser_version(&path);
            return Some(DiscoveredBrowser {
                name,
                binary_path: path,
                version,
            });
        }
    }

    for (name, cmd) in path_fallback_commands() {
        if let Ok(path) = which::which(cmd) {
            if path.is_file() {
                let version = probe_browser_version(&path);
                return Some(DiscoveredBrowser {
                    name: name.to_string(),
                    binary_path: path,
                    version,
                });
            }
        }
    }

    None
}

/// Resolve an explicitly configured custom browser binary path (or macOS `.app` bundle / command name).
pub fn discover_custom_browser(custom: &Path) -> Option<DiscoveredBrowser> {
    let resolved = resolve_custom_binary(custom)?;
    let name = infer_browser_name(&resolved);
    let version = probe_browser_version(&resolved);
    Some(DiscoveredBrowser {
        name,
        binary_path: resolved,
        version,
    })
}

/// Resolve a user-supplied binary path, handling direct files, macOS `.app` bundles,
/// and bare command names resolvable via `PATH`.
pub(crate) fn resolve_custom_binary(custom: &Path) -> Option<PathBuf> {
    if custom.as_os_str().is_empty() {
        return None;
    }
    if custom.is_file() {
        return Some(custom.to_path_buf());
    }

    // Handle macOS `.app` bundle paths (e.g., `/Applications/Google Chrome.app`).
    if custom.is_dir() && custom.extension().and_then(|e| e.to_str()) == Some("app") {
        if let Some(stem) = custom.file_stem().and_then(|s| s.to_str()) {
            let direct = custom.join("Contents").join("MacOS").join(stem);
            if direct.is_file() {
                return Some(direct);
            }
        }
        let macos_dir = custom.join("Contents").join("MacOS");
        if let Ok(entries) = std::fs::read_dir(macos_dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }

    // Bare executable name on PATH.
    if custom.components().count() == 1 {
        if let Ok(found) = which::which(custom) {
            if found.is_file() {
                return Some(found);
            }
        }
    }

    None
}

/// Pure candidate path builder for macOS, Windows, and Linux so cross-platform discovery
/// can be deterministically unit-tested on any host OS.
pub(crate) fn platform_browser_candidates(
    is_macos: bool,
    is_windows: bool,
    home_dir: Option<&Path>,
    program_files: Option<&Path>,
    program_files_x86: Option<&Path>,
    local_app_data: Option<&Path>,
) -> Vec<(String, PathBuf)> {
    let mut out = Vec::new();

    if is_macos {
        let mut app_roots = vec![PathBuf::from("/Applications")];
        if let Some(home) = home_dir {
            app_roots.push(home.join("Applications"));
        }
        let mac_browsers = [
            ("Google Chrome", "Google Chrome.app/Contents/MacOS/Google Chrome"),
            ("Microsoft Edge", "Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
            ("Brave Browser", "Brave Browser.app/Contents/MacOS/Brave Browser"),
            ("Chromium", "Chromium.app/Contents/MacOS/Chromium"),
            (
                "Google Chrome Canary",
                "Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
            ),
        ];
        for (name, rel) in mac_browsers {
            for root in &app_roots {
                out.push((name.to_string(), root.join(rel)));
            }
        }
        return out;
    }

    if is_windows {
        let mut roots = Vec::new();
        if let Some(pf) = program_files {
            roots.push(pf.to_path_buf());
        } else {
            roots.push(PathBuf::from(r"C:\Program Files"));
        }
        if let Some(pf86) = program_files_x86 {
            roots.push(pf86.to_path_buf());
        } else {
            roots.push(PathBuf::from(r"C:\Program Files (x86)"));
        }
        if let Some(local) = local_app_data {
            roots.push(local.to_path_buf());
        }

        let win_browsers = [
            ("Google Chrome", ["Google", "Chrome", "Application", "chrome.exe"].as_slice()),
            ("Microsoft Edge", ["Microsoft", "Edge", "Application", "msedge.exe"].as_slice()),
            (
                "Brave Browser",
                ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"].as_slice(),
            ),
            ("Chromium", ["Chromium", "Application", "chrome.exe"].as_slice()),
        ];

        for (name, parts) in win_browsers {
            for root in &roots {
                let mut candidate = root.clone();
                for part in parts {
                    candidate.push(part);
                }
                out.push((name.to_string(), candidate));
            }
        }
        return out;
    }

    // Linux and other Unix systems
    let linux_browsers = [
        ("Google Chrome", "/usr/bin/google-chrome"),
        ("Google Chrome", "/usr/bin/google-chrome-stable"),
        ("Microsoft Edge", "/usr/bin/microsoft-edge"),
        ("Microsoft Edge", "/usr/bin/microsoft-edge-stable"),
        ("Brave Browser", "/usr/bin/brave-browser"),
        ("Chromium", "/usr/bin/chromium"),
        ("Chromium", "/usr/bin/chromium-browser"),
    ];
    for (name, path) in linux_browsers {
        out.push((name.to_string(), PathBuf::from(path)));
    }

    out
}

fn path_fallback_commands() -> &'static [(&'static str, &'static str)] {
    &[
        ("Google Chrome", "google-chrome"),
        ("Google Chrome", "google-chrome-stable"),
        ("Google Chrome", "chrome"),
        ("Microsoft Edge", "msedge"),
        ("Microsoft Edge", "microsoft-edge"),
        ("Brave Browser", "brave-browser"),
        ("Brave Browser", "brave"),
        ("Chromium", "chromium"),
        ("Chromium", "chromium-browser"),
    ]
}

/// Infer a friendly browser name from its executable path.
pub(crate) fn infer_browser_name(path: &Path) -> String {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    if lower.contains("edge") || lower.contains("msedge") {
        "Microsoft Edge".to_string()
    } else if lower.contains("brave") {
        "Brave Browser".to_string()
    } else if lower.contains("chromium") {
        "Chromium".to_string()
    } else if lower.contains("canary") {
        "Google Chrome Canary".to_string()
    } else if lower.contains("chrome") {
        "Google Chrome".to_string()
    } else {
        path.file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("Chromium Browser")
            .to_string()
    }
}

/// Probe a browser executable's version string with a short timeout.
pub fn probe_browser_version(binary_path: &Path) -> Option<String> {
    if let Some(version) = run_version_command(binary_path, VERSION_PROBE_TIMEOUT) {
        return Some(version);
    }
    // Windows Chromium binaries (GUI subsystem) often emit empty stdout for `--version`;
    // fall back to scanning sibling version directory (e.g. `Application/131.0.6778.204`).
    probe_sibling_version_dir(binary_path)
}

fn run_version_command(binary_path: &Path, timeout: Duration) -> Option<String> {
    let mut cmd = Command::new(binary_path);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd.spawn().ok()?;
    let deadline = Instant::now() + timeout;

    loop {
        match child.try_wait() {
            Ok(Some(_status)) => {
                let output = child.wait_with_output().ok()?;
                let stdout = String::from_utf8_lossy(&output.stdout);
                if let Some(line) = first_non_empty_line(&stdout) {
                    return Some(line.to_string());
                }
                let stderr = String::from_utf8_lossy(&output.stderr);
                if let Some(line) = first_non_empty_line(&stderr) {
                    if looks_like_version(line) {
                        return Some(line.to_string());
                    }
                }
                return None;
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

fn first_non_empty_line(text: &str) -> Option<&str> {
    text.lines().map(str::trim).find(|line| !line.is_empty())
}

fn looks_like_version(text: &str) -> bool {
    text.split(|c: char| !c.is_ascii_digit() && c != '.')
        .any(|token| token.matches('.').count() >= 2 && token.chars().all(|c| c.is_ascii_digit() || c == '.'))
}

/// Check sibling directories next to a browser binary for a Chromium dotted version directory
/// (e.g., `131.0.6778.204` next to `chrome.exe` / `msedge.exe` on Windows).
pub(crate) fn probe_sibling_version_dir(binary_path: &Path) -> Option<String> {
    let parent = binary_path.parent()?;
    let mut versions: Vec<String> = std::fs::read_dir(parent)
        .ok()?
        .flatten()
        .filter(|entry| entry.path().is_dir())
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| {
            let parts: Vec<&str> = name.split('.').collect();
            parts.len() >= 3
                && parts
                    .iter()
                    .all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit()))
        })
        .collect();

    versions.sort_by(|a, b| compare_dotted_versions(a, b));
    versions.pop()
}

fn compare_dotted_versions(a: &str, b: &str) -> std::cmp::Ordering {
    let pa: Vec<u64> = a.split('.').filter_map(|p| p.parse().ok()).collect();
    let pb: Vec<u64> = b.split('.').filter_map(|p| p.parse().ok()).collect();
    pa.cmp(&pb)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn macos_candidates_prioritize_chrome_then_edge_then_brave() {
        let home = Path::new("/Users/tester");
        let list = platform_browser_candidates(true, false, Some(home), None, None, None);
        assert!(list.len() >= 8);
        assert_eq!(list[0].0, "Google Chrome");
        assert_eq!(
            list[0].1,
            PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
        );
        assert_eq!(list[1].0, "Google Chrome");
        assert_eq!(
            list[1].1,
            PathBuf::from("/Users/tester/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
        );
        assert_eq!(list[2].0, "Microsoft Edge");
        assert!(list.iter().any(|(n, _)| n == "Brave Browser"));
        assert!(list.iter().any(|(n, _)| n == "Chromium"));
    }

    #[test]
    fn windows_candidates_cover_program_files_and_local_app_data() {
        let pf = Path::new(r"C:\Program Files");
        let pf86 = Path::new(r"C:\Program Files (x86)");
        let local = Path::new(r"C:\Users\Alice\AppData\Local");
        let list = platform_browser_candidates(
            false,
            true,
            None,
            Some(pf),
            Some(pf86),
            Some(local),
        );
        assert!(list.iter().any(|(name, p)| {
            name == "Google Chrome"
                && p.to_string_lossy().contains("Chrome")
                && p.to_string_lossy().ends_with("chrome.exe")
        }));
        assert!(list.iter().any(|(name, p)| {
            name == "Microsoft Edge" && p.to_string_lossy().ends_with("msedge.exe")
        }));
        assert!(list.iter().any(|(name, p)| {
            name == "Brave Browser" && p.to_string_lossy().ends_with("brave.exe")
        }));
        assert!(list
            .iter()
            .any(|(_, p)| p.to_string_lossy().contains("Alice")));
    }

    #[test]
    fn infer_browser_name_identifies_known_browsers() {
        assert_eq!(
            infer_browser_name(Path::new("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")),
            "Google Chrome"
        );
        assert_eq!(
            infer_browser_name(Path::new(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe")),
            "Microsoft Edge"
        );
        assert_eq!(
            infer_browser_name(Path::new("/usr/bin/brave-browser")),
            "Brave Browser"
        );
        assert_eq!(
            infer_browser_name(Path::new("/usr/bin/chromium")),
            "Chromium"
        );
    }

    #[test]
    fn custom_app_bundle_and_sibling_version_resolution() {
        let tmp = TempDir::new().unwrap();
        let app_dir = tmp.path().join("Google Chrome.app");
        let bin = app_dir.join("Contents/MacOS/Google Chrome");
        fs::create_dir_all(bin.parent().unwrap()).unwrap();
        fs::write(&bin, b"#!/bin/sh\necho 'Google Chrome 132.0.1.2'\n").unwrap();

        let resolved = resolve_custom_binary(&app_dir).unwrap();
        assert_eq!(resolved, bin);

        // Test sibling version directory fallback (Windows layout)
        let win_app = tmp.path().join("Application");
        fs::create_dir_all(win_app.join("130.0.1000.1")).unwrap();
        fs::create_dir_all(win_app.join("131.0.6778.204")).unwrap();
        let exe = win_app.join("chrome.exe");
        fs::write(&exe, b"").unwrap();
        assert_eq!(
            probe_sibling_version_dir(&exe).as_deref(),
            Some("131.0.6778.204")
        );
    }
}
