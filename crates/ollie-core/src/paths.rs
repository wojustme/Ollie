//! Cross-platform Ollie home and data directory paths plus SHA-256 hashing helpers.

use crate::error::{OllieError, OllieResult};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

/// Resolved filesystem layout for Ollie Desktop state, worktrees, BYOS accounts, and logs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OlliePaths {
    root: PathBuf,
}

impl OlliePaths {
    /// Construct an [`OlliePaths`] anchored at a specific root directory.
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    /// Resolve Ollie's root directory from environment and OS conventions:
    /// - `OLLIE_HOME` env override if set and non-empty
    /// - On Windows: `%LOCALAPPDATA%\Ollie`, falling back to `dirs::data_local_dir()/Ollie` or `~/.ollie`
    /// - On macOS/Unix: `~/.ollie`
    pub fn resolve() -> OllieResult<Self> {
        let ollie_home = std::env::var("OLLIE_HOME").ok();
        let local_app_data = std::env::var("LOCALAPPDATA").ok();
        let root = resolve_root_with(
            ollie_home.as_deref(),
            local_app_data.as_deref(),
            dirs::data_local_dir(),
            dirs::home_dir(),
            cfg!(windows),
        )?;
        Ok(Self { root })
    }

    /// Root Ollie directory.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Directory containing embedded SQLite state and content-addressed blobs (`state/`).
    pub fn state_dir(&self) -> PathBuf {
        self.root.join("state")
    }

    /// Embedded SQLite database path (`state/ollie.db`).
    pub fn db_path(&self) -> PathBuf {
        self.state_dir().join("ollie.db")
    }

    /// Content-addressed attachment blob directory (`state/blobs`).
    pub fn blobs_dir(&self) -> PathBuf {
        self.state_dir().join("blobs")
    }

    /// Isolated Git worktrees directory (`worktrees`).
    pub fn worktrees_dir(&self) -> PathBuf {
        self.root.join("worktrees")
    }

    /// Isolated scratch workspaces for standalone (project-less) direct chats (`chats`).
    pub fn chats_dir(&self) -> PathBuf {
        self.root.join("chats")
    }

    /// Isolated scratch workspace for a specific standalone direct chat (`chats/<thread_id>`).
    pub fn chat_workspace_dir(&self, thread_id: &str) -> PathBuf {
        self.chats_dir().join(sanitize_path_segment(thread_id))
    }

    /// Isolated BYOS account home directories (`accounts`).
    pub fn accounts_dir(&self) -> PathBuf {
        self.root.join("accounts")
    }

    /// Isolated home directory for a specific BYOS account (`accounts/<agent_id>/<account_id>`).
    pub fn account_home_dir(&self, agent_id: &str, account_id: &str) -> PathBuf {
        self.accounts_dir()
            .join(sanitize_path_segment(agent_id))
            .join(sanitize_path_segment(account_id))
    }

    /// Application and diagnostics log directory (`logs`).
    pub fn logs_dir(&self) -> PathBuf {
        self.root.join("logs")
    }

    /// Optional TOML configuration file path (`config.toml`).
    pub fn config_path(&self) -> PathBuf {
        self.root.join("config.toml")
    }

    /// Managed browser root directory (`browser`).
    pub fn browser_dir(&self) -> PathBuf {
        self.root.join("browser")
    }

    /// Persistent managed browser profile directory (`browser/profile`).
    pub fn browser_profile_dir(&self) -> PathBuf {
        self.browser_dir().join("profile")
    }

    /// Active managed browser CDP endpoint descriptor file (`browser/endpoint.json`).
    pub fn browser_endpoint_path(&self) -> PathBuf {
        self.browser_dir().join("endpoint.json")
    }

    /// Captured browser screenshots directory (`browser/screenshots`).
    pub fn browser_screenshots_dir(&self) -> PathBuf {
        self.browser_dir().join("screenshots")
    }

    /// Bundled Chrome extension unpacked directory (`browser/chrome-extension`).
    pub fn browser_extension_dir(&self) -> PathBuf {
        self.browser_dir().join("chrome-extension")
    }

    /// Private Chrome extension bridge descriptor file (`browser/extension-bridge.json`).
    pub fn browser_extension_bridge_path(&self) -> PathBuf {
        self.browser_dir().join("extension-bridge.json")
    }

    /// Native Messaging Host manifest directory (`browser/native-messaging`).
    pub fn browser_native_messaging_dir(&self) -> PathBuf {
        self.browser_dir().join("native-messaging")
    }

    /// Built-in computer-use root directory (`computer`).
    pub fn computer_dir(&self) -> PathBuf {
        self.root.join("computer")
    }

    /// Captured computer-use screenshots directory (`computer/screenshots`).
    pub fn computer_screenshots_dir(&self) -> PathBuf {
        self.computer_dir().join("screenshots")
    }

    /// Create all required Ollie directories safely if they do not yet exist.
    pub fn ensure_dirs(&self) -> OllieResult<()> {
        for dir in [
            self.root.as_path(),
            self.state_dir().as_path(),
            self.blobs_dir().as_path(),
            self.worktrees_dir().as_path(),
            self.chats_dir().as_path(),
            self.accounts_dir().as_path(),
            self.logs_dir().as_path(),
            self.browser_dir().as_path(),
            self.computer_dir().as_path(),
        ] {
            fs::create_dir_all(dir)?;
        }
        Ok(())
    }
}

/// Pure, testable root-path resolution helper supporting both Unix and Windows semantics.
pub(crate) fn resolve_root_with(
    ollie_home: Option<&str>,
    local_app_data: Option<&str>,
    data_local_dir: Option<PathBuf>,
    home_dir: Option<PathBuf>,
    is_windows: bool,
) -> OllieResult<PathBuf> {
    if let Some(custom) = ollie_home.map(str::trim).filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(custom));
    }

    if is_windows {
        if let Some(local) = local_app_data.map(str::trim).filter(|v| !v.is_empty()) {
            return Ok(PathBuf::from(local).join("Ollie"));
        }
        if let Some(local) = data_local_dir {
            return Ok(local.join("Ollie"));
        }
        if let Some(home) = home_dir {
            return Ok(home.join(".ollie"));
        }
        return Err(OllieError::Config(
            "unable to determine Windows local data or home directory for Ollie".to_string(),
        ));
    }

    if let Some(home) = home_dir {
        return Ok(home.join(".ollie"));
    }

    Err(OllieError::Config(
        "unable to determine home directory for Ollie".to_string(),
    ))
}

/// Sanitize a single path segment to prevent directory traversal or invalid Windows characters.
pub fn sanitize_path_segment(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('.');
    if trimmed.is_empty() {
        "default".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Compute lowercase hex-encoded SHA-256 digest of a byte slice.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Compute lowercase hex-encoded SHA-256 digest of a file on disk using streaming I/O.
pub fn sha256_file_hex(path: &Path) -> OllieResult<(String, u64)> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total_bytes = 0u64;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total_bytes += n as u64;
    }
    Ok((hex::encode(hasher.finalize()), total_bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_respects_ollie_home_override() {
        let p = resolve_root_with(
            Some("  /custom/ollie-dir  "),
            Some("C:\\Users\\Alice\\AppData\\Local"),
            Some(PathBuf::from("/fallback")),
            Some(PathBuf::from("/home/alice")),
            true,
        )
        .unwrap();
        assert_eq!(p, PathBuf::from("/custom/ollie-dir"));
    }

    #[test]
    fn resolve_unix_uses_dot_ollie_in_home() {
        let p = resolve_root_with(
            None,
            None,
            Some(PathBuf::from("/home/alice/.local/share")),
            Some(PathBuf::from("/home/alice")),
            false,
        )
        .unwrap();
        assert_eq!(p, PathBuf::from("/home/alice/.ollie"));
    }

    #[test]
    fn resolve_windows_prefers_localappdata_then_fallbacks() {
        let p1 = resolve_root_with(
            None,
            Some("C:\\Users\\Alice\\AppData\\Local"),
            Some(PathBuf::from("C:\\Fallback")),
            Some(PathBuf::from("C:\\Users\\Alice")),
            true,
        )
        .unwrap();
        assert_eq!(p1, PathBuf::from("C:\\Users\\Alice\\AppData\\Local").join("Ollie"));

        let p2 = resolve_root_with(
            None,
            Some("   "),
            Some(PathBuf::from("C:\\DataLocal")),
            Some(PathBuf::from("C:\\Users\\Alice")),
            true,
        )
        .unwrap();
        assert_eq!(p2, PathBuf::from("C:\\DataLocal").join("Ollie"));

        let p3 = resolve_root_with(
            None,
            None,
            None,
            Some(PathBuf::from("C:\\Users\\Alice")),
            true,
        )
        .unwrap();
        assert_eq!(p3, PathBuf::from("C:\\Users\\Alice").join(".ollie"));
    }

    #[test]
    fn subpaths_and_ensure_dirs_work() {
        let tmp = std::env::temp_dir().join(format!("ollie-paths-test-{}", uuid::Uuid::new_v4()));
        let paths = OlliePaths::new(&tmp);
        assert_eq!(paths.db_path(), tmp.join("state").join("ollie.db"));
        assert_eq!(paths.blobs_dir(), tmp.join("state").join("blobs"));
        assert_eq!(paths.worktrees_dir(), tmp.join("worktrees"));
        assert_eq!(paths.chats_dir(), tmp.join("chats"));
        assert_eq!(
            paths.chat_workspace_dir("thr_abc"),
            tmp.join("chats").join("thr_abc")
        );
        assert_eq!(paths.accounts_dir(), tmp.join("accounts"));
        assert_eq!(paths.logs_dir(), tmp.join("logs"));
        assert_eq!(paths.config_path(), tmp.join("config.toml"));
        assert_eq!(paths.browser_dir(), tmp.join("browser"));
        assert_eq!(
            paths.browser_profile_dir(),
            tmp.join("browser").join("profile")
        );
        assert_eq!(
            paths.browser_endpoint_path(),
            tmp.join("browser").join("endpoint.json")
        );
        assert_eq!(
            paths.browser_screenshots_dir(),
            tmp.join("browser").join("screenshots")
        );
        assert_eq!(
            paths.browser_extension_dir(),
            tmp.join("browser").join("chrome-extension")
        );
        assert_eq!(
            paths.browser_extension_bridge_path(),
            tmp.join("browser").join("extension-bridge.json")
        );
        assert_eq!(
            paths.browser_native_messaging_dir(),
            tmp.join("browser").join("native-messaging")
        );
        assert_eq!(paths.computer_dir(), tmp.join("computer"));
        assert_eq!(
            paths.computer_screenshots_dir(),
            tmp.join("computer").join("screenshots")
        );

        paths.ensure_dirs().unwrap();
        assert!(paths.state_dir().is_dir());
        assert!(paths.blobs_dir().is_dir());
        assert!(paths.worktrees_dir().is_dir());
        assert!(paths.chats_dir().is_dir());
        assert!(paths.accounts_dir().is_dir());
        assert!(paths.logs_dir().is_dir());
        assert!(paths.browser_dir().is_dir());
        assert!(paths.computer_dir().is_dir());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn sanitize_segment_prevents_traversal() {
        assert_eq!(sanitize_path_segment("../bad/seg"), "_bad_seg");
        assert_eq!(sanitize_path_segment("..."), "default");
        assert_eq!(sanitize_path_segment("codex-acc_1"), "codex-acc_1");
    }
}
