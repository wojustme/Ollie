//! Safety guardrails for desktop automation:
//! - Hard-locked protection for Ollie itself (anti-clickjacking) and OS security/UAC prompts
//! - Default denylist for password managers and desktop terminal emulators
//! - User-configurable custom blocked apps
//! - Per-session scope enforcement (`FullDesktop`, `LockedWindow`, `LockedApp`, `Paused`)
//! - Physical mouse takeover detector (`> 120px` deviation)

use std::fmt;

use serde::{Deserialize, Serialize};

use std::time::{Duration, Instant};

use crate::config::{ComputerConfig, ComputerScope, WindowInfo, DEFAULT_TAKEOVER_THRESHOLD_PX};

/// Maximum elapsed time after a synthetic mouse move during which cursor deviation
/// is treated as an active physical user takeover (5 seconds).
///
/// Prevents false positives when a model spends tens of seconds reading screenshots
/// or reasoning between steps while the user casually shifts the cursor.
pub const DEFAULT_TAKEOVER_WINDOW: Duration = Duration::from_secs(5);
use crate::error::{ComputerError, ComputerResult};

/// Reason a window or application is blocked by [`SafetyGuard`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockReason {
    /// Ollie Desktop's own process or window (hard-locked, never unlockable).
    OllieSelf,
    /// OS security, TCC, Keychain/auth, UAC, or login UI (hard-locked, never unlockable).
    SystemSecurity,
    /// Password manager application (default-blocked).
    PasswordManager,
    /// Desktop terminal emulator (default-blocked unless `allow_terminal_apps` is true).
    Terminal,
    /// Matched a user-configured entry in `custom_blocked_apps`.
    CustomBlocked(String),
}

impl BlockReason {
    /// Returns `true` for hard-locked rules that cannot be disabled by user settings.
    pub fn is_hard_locked(&self) -> bool {
        matches!(self, Self::OllieSelf | Self::SystemSecurity)
    }

    /// Stable machine-readable tag stored in `WindowInfo.blocked_reason`.
    pub fn code(&self) -> &'static str {
        match self {
            Self::OllieSelf => "ollie_self",
            Self::SystemSecurity => "system_security",
            Self::PasswordManager => "password_manager",
            Self::Terminal => "terminal",
            Self::CustomBlocked(_) => "custom_blocked",
        }
    }
}

impl fmt::Display for BlockReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::OllieSelf => write!(f, "ollie_self"),
            Self::SystemSecurity => write!(f, "system_security"),
            Self::PasswordManager => write!(f, "password_manager"),
            Self::Terminal => write!(f, "terminal"),
            Self::CustomBlocked(rule) => write!(f, "custom_blocked:{rule}"),
        }
    }
}

/// Always-blocked OS security / authentication / UAC / logon apps & processes.
const SYSTEM_SECURITY_EXACT: &[&str] = &[
    // macOS security & TCC agents
    "securityagent",
    "com.apple.securityagent",
    "universalaccessauthwarn",
    "com.apple.universalaccessauthwarn",
    "coreservicesuiagent",
    "com.apple.coreservicesuiagent",
    "authorizationhosthelper",
    "localauthenticationremoteui",
    "com.apple.localauthenticationremoteui",
    "usernotificationcenter",
    "com.apple.usernotificationcenter",
    // Windows UAC / Credential / Logon / Defender Security UI
    "consent",
    "credentialuibroker",
    "logonui",
    "windows security",
    "sechealthui",
    "useraccountcontrol",
];

/// macOS System Settings / System Preferences apps whose privacy/security panes are hard-locked.
const SYSTEM_SETTINGS_APPS: &[&str] = &[
    "system settings",
    "system preferences",
    "com.apple.systempreferences",
];

/// Privacy/security title keywords for System Settings / System Preferences prompts.
const SYSTEM_SETTINGS_PRIVACY_KEYWORDS: &[&str] = &[
    "privacy",
    "security",
    "accessibility",
    "screen recording",
    "screen & system audio",
    "password",
    "touch id",
    "filevault",
    "full disk access",
    "automation",
    "input monitoring",
    "隐私",
    "安全性",
    "辅助功能",
    "屏幕录制",
    "录屏",
    "密码",
];

/// Default-blocked password manager apps / processes / bundle prefixes.
const PASSWORD_MANAGER_EXACT: &[&str] = &[
    "1password",
    "1password 7",
    "1password 8",
    "bitwarden",
    "keychain access",
    "com.apple.keychainaccess",
    "passwords",
    "com.apple.passwords",
    "keepassxc",
    "keepass",
    "dashlane",
    "lastpass",
    "enpass",
    "proton pass",
    "nordpass",
    "roboform",
];

const PASSWORD_MANAGER_PREFIXES: &[&str] = &[
    "1password",
    "com.1password.",
    "com.agilebits.",
    "com.bitwarden.",
    "org.keepassxc.",
    "com.dashlane.",
    "com.lastpass.",
];

/// Default-blocked desktop terminal emulators (prevents GUI shell sandbox escape).
const TERMINAL_EXACT: &[&str] = &[
    "terminal",
    "com.apple.terminal",
    "iterm2",
    "iterm",
    "com.googlecode.iterm2",
    "warp",
    "dev.warp.warp-stable",
    "dev.warp.warp",
    "alacritty",
    "org.alacritty",
    "ghostty",
    "com.mitchellh.ghostty",
    "kitty",
    "net.kovidgoyal.kitty",
    "wezterm",
    "wezterm-gui",
    "com.github.wez.wezterm",
    "hyper",
    "co.zeit.hyper",
    "windows terminal",
    "windowsterminal",
    "wt",
    "cmd",
    "command prompt",
    "powershell",
    "windows powershell",
    "pwsh",
    "tabby",
    "cmder",
    "conemu",
    "conemu64",
    "mintty",
];

/// Normalize an app or process identifier for case-insensitive matching, stripping `.exe` / `.app`.
pub fn normalize_app_identifier(raw: &str) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    let stripped = trimmed
        .strip_suffix(".exe")
        .or_else(|| trimmed.strip_suffix(".app"))
        .unwrap_or(&trimmed);
    stripped.trim().to_string()
}

/// Evaluates hard-locked safety rules, denylists, and session scopes for desktop targets.
#[derive(Debug, Clone)]
pub struct SafetyGuard {
    self_pid: u32,
    self_app_names: Vec<String>,
    allow_terminal_apps: bool,
    allow_password_managers: bool,
    custom_blocked_apps: Vec<String>,
}

impl SafetyGuard {
    /// Build a `SafetyGuard` from a [`ComputerConfig`].
    pub fn from_config(config: &ComputerConfig) -> Self {
        Self {
            self_pid: config.self_pid,
            self_app_names: config
                .self_app_names
                .iter()
                .map(|s| normalize_app_identifier(s))
                .filter(|s| !s.is_empty())
                .collect(),
            allow_terminal_apps: config.allow_terminal_apps,
            allow_password_managers: config.allow_password_managers,
            custom_blocked_apps: config
                .custom_blocked_apps
                .iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect(),
        }
    }

    /// Classify a window against all safety rules.
    ///
    /// Hard-locked rules (`OllieSelf`, `SystemSecurity`) always take priority and cannot be disabled.
    pub fn classify_window(&self, window: &WindowInfo) -> Option<BlockReason> {
        self.classify_app(window.pid, &window.app_name, &window.process_name, &window.title)
    }

    /// Check an installed application before launch, including when it has no visible window.
    pub fn classify_app(&self, pid: u32, app: &str, process: &str, title: &str) -> Option<BlockReason> {
        let app_norm = normalize_app_identifier(app);
        let proc_norm = normalize_app_identifier(process);
        let title_lower = title.trim().to_ascii_lowercase();

        // 1. Hard-locked: Ollie itself (PID or bundle/app/process name)
        if self.is_ollie_self(pid, &app_norm, &proc_norm) {
            return Some(BlockReason::OllieSelf);
        }

        // 2. Hard-locked: OS security, TCC, UAC, logon, System Settings privacy prompts
        if self.is_system_security(&app_norm, &proc_norm, &title_lower) {
            return Some(BlockReason::SystemSecurity);
        }

        // 3. Default-blocked: Password managers
        if !self.allow_password_managers && is_password_manager(&app_norm, &proc_norm) {
            return Some(BlockReason::PasswordManager);
        }

        // 4. Default-blocked: Desktop terminal emulators
        if !self.allow_terminal_apps && is_terminal(&app_norm, &proc_norm) {
            return Some(BlockReason::Terminal);
        }

        // 5. User-configured custom blocked apps (case-insensitive substring or exact match)
        if let Some(matched) = self.match_custom_blocked(app, process) {
            return Some(BlockReason::CustomBlocked(matched));
        }

        None
    }

    /// Returns `true` if `window` belongs to Ollie itself.
    pub fn is_ollie_window(&self, window: &WindowInfo) -> bool {
        let app_norm = normalize_app_identifier(&window.app_name);
        let proc_norm = normalize_app_identifier(&window.process_name);
        self.is_ollie_self(window.pid, &app_norm, &proc_norm)
    }

    fn is_ollie_self(&self, pid: u32, app_norm: &str, proc_norm: &str) -> bool {
        if self.self_pid != 0 && pid == self.self_pid {
            return true;
        }
        self.self_app_names
            .iter()
            .any(|self_name| app_norm == self_name || proc_norm == self_name)
    }

    fn is_system_security(&self, app_norm: &str, proc_norm: &str, title_lower: &str) -> bool {
        if SYSTEM_SECURITY_EXACT
            .iter()
            .any(|entry| app_norm == *entry || proc_norm == *entry)
        {
            return true;
        }

        // System Settings / System Preferences privacy/security prompts
        if SYSTEM_SETTINGS_APPS
            .iter()
            .any(|entry| app_norm == *entry || proc_norm == *entry)
            && (title_lower.is_empty()
                || SYSTEM_SETTINGS_PRIVACY_KEYWORDS
                    .iter()
                    .any(|kw| title_lower.contains(kw)))
        {
            return true;
        }

        false
    }

    fn match_custom_blocked(&self, app_name: &str, process_name: &str) -> Option<String> {
        let app_lower = app_name.trim().to_ascii_lowercase();
        let proc_lower = process_name.trim().to_ascii_lowercase();
        let app_norm = normalize_app_identifier(app_name);
        let proc_norm = normalize_app_identifier(process_name);

        for rule in &self.custom_blocked_apps {
            let rule_lower = rule.to_ascii_lowercase();
            let rule_norm = normalize_app_identifier(rule);
            if rule_norm.is_empty() {
                continue;
            }
            if app_lower.contains(&rule_lower)
                || proc_lower.contains(&rule_lower)
                || app_norm == rule_norm
                || proc_norm == rule_norm
            {
                return Some(rule.clone());
            }
        }
        None
    }

    /// Enforce safety classification on `window`, returning [`ComputerError::BlockedTarget`] if blocked.
    pub fn check_window(&self, window: &WindowInfo) -> ComputerResult<()> {
        if let Some(reason) = self.classify_window(window) {
            let detail = match &reason {
                BlockReason::OllieSelf => {
                    "Controlling Ollie Desktop's own window is permanently blocked for safety."
                        .to_string()
                }
                BlockReason::SystemSecurity => {
                    "Controlling OS security, authentication, TCC, or UAC dialogs is permanently blocked."
                        .to_string()
                }
                BlockReason::PasswordManager => {
                    "Controlling password manager windows is blocked by default to protect credentials."
                        .to_string()
                }
                BlockReason::Terminal => {
                    "Controlling desktop terminal emulators is blocked by default (enable 'Allow Terminal Apps' in Computer-Use settings to unlock)."
                        .to_string()
                }
                BlockReason::CustomBlocked(rule) => {
                    format!("Matched custom blocked app rule '{rule}'.")
                }
            };
            return Err(ComputerError::BlockedTarget {
                reason,
                app_name: if !window.app_name.is_empty() {
                    window.app_name.clone()
                } else {
                    window.process_name.clone()
                },
                detail,
            });
        }
        Ok(())
    }

    /// Returns `true` if `window` is permitted under `scope`.
    pub fn window_matches_scope(&self, window: &WindowInfo, scope: &ComputerScope) -> bool {
        match scope {
            ComputerScope::FullDesktop => true,
            ComputerScope::Paused => false,
            ComputerScope::LockedWindow {
                window_id,
                pid,
                app_name,
                ..
            } => {
                let target = normalize_app_identifier(app_name);
                if *window_id == 0 || *pid == 0 || target.is_empty() {
                    return false;
                }
                if window.window_id != *window_id || window.pid != *pid {
                    return false;
                }
                app_identifier_matches_window(&target, window)
            }
            ComputerScope::LockedApp { app_name } => {
                let target = normalize_app_identifier(app_name);
                if target.is_empty() {
                    return false;
                }
                let w_app = normalize_app_identifier(&window.app_name);
                let w_proc = normalize_app_identifier(&window.process_name);
                w_app == target || w_proc == target
            }
        }
    }

    /// Enforce `scope` on an optional target `window`, returning [`ComputerError::ScopeViolation`]
    /// when the session is paused or the target falls outside the locked window/app.
    pub fn check_scope(
        &self,
        window: Option<&WindowInfo>,
        scope: &ComputerScope,
    ) -> ComputerResult<()> {
        match scope {
            ComputerScope::Paused => Err(ComputerError::ScopeViolation {
                detail: "Computer-Use is paused for this conversation. Resume or change the target scope before interacting with the desktop.".to_string(),
            }),
            ComputerScope::FullDesktop => Ok(()),
            ComputerScope::LockedWindow {
                window_id,
                app_name,
                title,
                ..
            } => match window {
                Some(w) if self.window_matches_scope(w, scope) => Ok(()),
                Some(w) => Err(ComputerError::ScopeViolation {
                    detail: format!(
                        "Session is locked to window #{window_id} ('{app_name}' - '{title}'), cannot target window #{} ('{}' - '{}').",
                        w.window_id, w.app_name, w.title
                    ),
                }),
                None => Err(ComputerError::ScopeViolation {
                    detail: format!(
                        "Session is locked to window #{window_id} ('{app_name}' - '{title}'), but no matching window was found at the target location."
                    ),
                }),
            },
            ComputerScope::LockedApp { app_name } => match window {
                Some(w) if self.window_matches_scope(w, scope) => Ok(()),
                Some(w) => Err(ComputerError::ScopeViolation {
                    detail: format!(
                        "Session is locked to application '{app_name}', cannot target '{}'.",
                        w.app_name
                    ),
                }),
                None => Err(ComputerError::ScopeViolation {
                    detail: format!(
                        "Session is locked to application '{app_name}', but no window of that app was found at the target location."
                    ),
                }),
            },
        }
    }
}

fn has_whole_identifier_token(haystack: &str, needle: &str) -> bool {
    if needle.len() < 3 || haystack.len() <= needle.len() {
        return false;
    }
    haystack
        .split(|c: char| !c.is_alphanumeric())
        .any(|token| token == needle)
}

/// Match a normalized target app identifier against a window's `app_name` / `process_name`.
///
/// Supports case-insensitive `.exe`/`.app` normalization and Windows PE FileDescription vs
/// executable stem differences (e.g., `"Google Chrome"` vs `"chrome.exe"` or `"Notepad"` vs
/// `"notepad.exe"`) when `window_id` and `pid` have already matched.
pub(crate) fn app_identifier_matches_window(normalized_target: &str, window: &WindowInfo) -> bool {
    if normalized_target.is_empty() {
        return false;
    }
    let w_app = normalize_app_identifier(&window.app_name);
    let w_proc = normalize_app_identifier(&window.process_name);
    if w_app == normalized_target || w_proc == normalized_target {
        return true;
    }
    // Windows FileDescription (multi-word display name) vs exe stem token match
    (!w_app.is_empty()
        && (has_whole_identifier_token(normalized_target, &w_app)
            || has_whole_identifier_token(&w_app, normalized_target)))
        || (!w_proc.is_empty()
            && (has_whole_identifier_token(normalized_target, &w_proc)
                || has_whole_identifier_token(&w_proc, normalized_target)))
}

/// Compare two `WindowInfo` snapshots by durable OS window identity (`window_id`, `pid`,
/// and normalized `app_name` / `process_name`), tolerating platform metadata differences
/// such as `display_id` or Windows DWM extended frame rect borders.
pub(crate) fn windows_have_same_identity(a: &WindowInfo, b: &WindowInfo) -> bool {
    if a.window_id == 0 || a.pid == 0 || a.window_id != b.window_id || a.pid != b.pid {
        return false;
    }
    let a_app = normalize_app_identifier(&a.app_name);
    let a_proc = normalize_app_identifier(&a.process_name);
    let b_app = normalize_app_identifier(&b.app_name);
    let b_proc = normalize_app_identifier(&b.process_name);

    (!a_proc.is_empty() && a_proc == b_proc)
        || (!a_app.is_empty() && app_identifier_matches_window(&a_app, b))
        || (!b_app.is_empty() && app_identifier_matches_window(&b_app, a))
}

fn is_password_manager(app_norm: &str, proc_norm: &str) -> bool {
    let matches_exact = |s: &str| !s.is_empty() && PASSWORD_MANAGER_EXACT.contains(&s);
    let matches_prefix = |s: &str| {
        !s.is_empty()
            && PASSWORD_MANAGER_PREFIXES
                .iter()
                .any(|prefix| s.starts_with(prefix))
    };

    matches_exact(app_norm)
        || matches_exact(proc_norm)
        || matches_prefix(app_norm)
        || matches_prefix(proc_norm)
}

fn is_terminal(app_norm: &str, proc_norm: &str) -> bool {
    let matches_exact = |s: &str| !s.is_empty() && TERMINAL_EXACT.contains(&s);
    matches_exact(app_norm) || matches_exact(proc_norm)
}

/// Detects physical mouse takeover by comparing the real OS cursor position against
/// the last synthetic cursor destination placed by Ollie within a short recency window.
#[derive(Debug, Clone)]
pub struct MouseTakeoverDetector {
    threshold_px: f64,
    window: Duration,
    last_synthetic: Option<((i32, i32), Instant)>,
}

impl Default for MouseTakeoverDetector {
    fn default() -> Self {
        Self::new(DEFAULT_TAKEOVER_THRESHOLD_PX)
    }
}

impl MouseTakeoverDetector {
    /// Create a detector with the given deviation threshold in logical pixels (default `120.0`)
    /// and the default recency window (`5s`).
    pub fn new(threshold_px: f64) -> Self {
        Self::with_window(threshold_px, DEFAULT_TAKEOVER_WINDOW)
    }

    /// Create a detector with explicit deviation threshold and recency window.
    pub fn with_window(threshold_px: f64, window: Duration) -> Self {
        let threshold_px = if threshold_px.is_finite() && threshold_px > 0.0 {
            threshold_px
        } else {
            DEFAULT_TAKEOVER_THRESHOLD_PX
        };
        Self {
            threshold_px,
            window,
            last_synthetic: None,
        }
    }

    /// Record the logical coordinate that Ollie just moved the mouse to.
    pub fn record_synthetic(&mut self, x: i32, y: i32) {
        self.record_synthetic_at(x, y, Instant::now());
    }

    /// Record a synthetic cursor coordinate at an explicit timestamp (for deterministic tests).
    pub fn record_synthetic_at(&mut self, x: i32, y: i32, now: Instant) {
        self.last_synthetic = Some(((x, y), now));
    }

    /// Clear tracked synthetic coordinates (e.g., on new turn or user resumption).
    pub fn reset(&mut self) {
        self.last_synthetic = None;
    }

    /// Update the deviation threshold.
    pub fn set_threshold(&mut self, threshold_px: f64) {
        if threshold_px.is_finite() && threshold_px > 0.0 {
            self.threshold_px = threshold_px;
        }
    }

    /// Returns the last recorded synthetic cursor position, if any.
    pub fn last_synthetic(&self) -> Option<(i32, i32)> {
        self.last_synthetic.map(|(pos, _)| pos)
    }

    /// Compare the real cursor position `actual` against `last_synthetic`.
    ///
    /// Returns [`ComputerError::UserTakeover`] if Euclidean distance strictly exceeds `threshold_px`
    /// while the baseline is still within `self.window`. Stale baselines older than `self.window`
    /// do not trigger false takeovers.
    pub fn check(&self, actual: (i32, i32)) -> ComputerResult<()> {
        self.check_at(actual, Instant::now())
    }

    /// Compare `actual` against `last_synthetic` at an explicit timestamp `now`.
    pub fn check_at(&self, actual: (i32, i32), now: Instant) -> ComputerResult<()> {
        if let Some((expected, recorded_at)) = self.last_synthetic {
            if now.saturating_duration_since(recorded_at) > self.window {
                return Ok(());
            }
            let dx = f64::from(actual.0) - f64::from(expected.0);
            let dy = f64::from(actual.1) - f64::from(expected.1);
            let distance = dx.hypot(dy);
            if distance > self.threshold_px {
                return Err(ComputerError::UserTakeover {
                    expected,
                    actual,
                    distance,
                });
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    fn make_window(id: u32, pid: u32, app: &str, proc_name: &str, title: &str) -> WindowInfo {
        WindowInfo {
            window_id: id,
            app_name: app.to_string(),
            process_name: proc_name.to_string(),
            pid,
            title: title.to_string(),
            display_id: Some(1),
            x: 0,
            y: 0,
            width: 800,
            height: 600,
            is_focused: false,
            is_minimized: false,
            blocked_reason: None,
        }
    }

    fn base_config() -> ComputerConfig {
        let mut cfg = ComputerConfig::new(PathBuf::from("/tmp/shots"));
        cfg.self_pid = 9999;
        cfg
    }

    #[test]
    fn hard_locked_ollie_self_by_pid_and_name() {
        let mut cfg = base_config();
        cfg.allow_terminal_apps = true;
        cfg.allow_password_managers = true;
        let guard = SafetyGuard::from_config(&cfg);

        // Same PID regardless of app name
        let by_pid = make_window(1, 9999, "SomeWindow", "some-bin", "Approval");
        assert_eq!(guard.classify_window(&by_pid), Some(BlockReason::OllieSelf));
        assert!(guard.classify_window(&by_pid).unwrap().is_hard_locked());

        // Different PID but Ollie process/bundle name (including real Tauri bundle ID dev.ollie.desktop)
        let by_bundle = make_window(2, 1234, "SomeTitle", "dev.ollie.desktop", "Main");
        assert_eq!(
            guard.classify_window(&by_bundle),
            Some(BlockReason::OllieSelf)
        );
        let by_name = make_window(3, 1234, "Ollie Desktop", "com.ollie.desktop", "Main");
        assert_eq!(
            guard.classify_window(&by_name),
            Some(BlockReason::OllieSelf)
        );
        let by_exe = make_window(4, 1234, "Ollie", "ollie-desktop.exe", "HUD");
        assert_eq!(guard.classify_window(&by_exe), Some(BlockReason::OllieSelf));
    }

    #[test]
    fn hard_locked_system_security_windows() {
        let mut cfg = base_config();
        cfg.allow_terminal_apps = true;
        cfg.allow_password_managers = true;
        let guard = SafetyGuard::from_config(&cfg);

        for (app, proc_name, title) in [
            ("SecurityAgent", "com.apple.SecurityAgent", "Authenticate"),
            ("UniversalAccessAuthWarn", "UniversalAccessAuthWarn", ""),
            ("CoreServicesUIAgent", "com.apple.CoreServicesUIAgent", ""),
            (
                "System Settings",
                "com.apple.systempreferences",
                "Privacy & Security",
            ),
            (
                "System Preferences",
                "com.apple.systempreferences",
                "Security & Privacy",
            ),
            ("System Settings", "com.apple.systempreferences", "隐私与安全性"),
            ("Consent UI", "consent.exe", "User Account Control"),
            ("CredentialUIBroker", "CredentialUIBroker.exe", "Windows Security"),
            ("LogonUI", "LogonUI.exe", ""),
            ("Windows Security", "SecHealthUI.exe", "Virus & threat protection"),
        ] {
            let w = make_window(10, 42, app, proc_name, title);
            assert_eq!(
                guard.classify_window(&w),
                Some(BlockReason::SystemSecurity),
                "expected SystemSecurity for {app}/{proc_name}/{title}"
            );
        }

        // Non-privacy pane in System Settings (e.g. Appearance / Displays) is not hard-blocked
        let displays = make_window(11, 42, "System Settings", "com.apple.systempreferences", "Displays");
        assert_eq!(guard.classify_window(&displays), None);
    }

    #[test]
    fn password_managers_blocked_by_default() {
        let guard = SafetyGuard::from_config(&base_config());
        for (app, proc_name) in [
            ("1Password", "com.1password.1password"),
            ("1Password 8", "1Password.exe"),
            ("Bitwarden", "com.bitwarden.desktop"),
            ("Keychain Access", "com.apple.keychainaccess"),
            ("Passwords", "com.apple.Passwords"),
            ("KeePassXC", "keepassxc.exe"),
            ("Dashlane", "Dashlane"),
            ("LastPass", "LastPass"),
        ] {
            let w = make_window(20, 50, app, proc_name, "Vault");
            assert_eq!(
                guard.classify_window(&w),
                Some(BlockReason::PasswordManager),
                "expected PasswordManager for {app}/{proc_name}"
            );
        }
    }

    #[test]
    fn terminals_blocked_by_default_and_unlockable() {
        let mut cfg = base_config();
        let guard_locked = SafetyGuard::from_config(&cfg);

        for (app, proc_name) in [
            ("Terminal", "com.apple.Terminal"),
            ("iTerm2", "com.googlecode.iterm2"),
            ("iTerm", "iTerm"),
            ("Warp", "dev.warp.Warp-Stable"),
            ("Alacritty", "org.alacritty"),
            ("Ghostty", "com.mitchellh.ghostty"),
            ("Kitty", "net.kovidgoyal.kitty"),
            ("WezTerm", "wezterm-gui"),
            ("Hyper", "co.zeit.hyper"),
            ("Windows Terminal", "WindowsTerminal.exe"),
            ("Command Prompt", "cmd.exe"),
            ("Windows PowerShell", "powershell.exe"),
            ("PowerShell", "pwsh.exe"),
        ] {
            let w = make_window(30, 60, app, proc_name, "zsh");
            assert_eq!(
                guard_locked.classify_window(&w),
                Some(BlockReason::Terminal),
                "expected Terminal for {app}/{proc_name}"
            );
        }

        // Normal apps are NOT false-positived as terminals
        let notes = make_window(31, 61, "Notes", "com.apple.Notes", "Command Center");
        assert_eq!(guard_locked.classify_window(&notes), None);

        // Unlock terminals in config
        cfg.allow_terminal_apps = true;
        let guard_unlocked = SafetyGuard::from_config(&cfg);
        let term = make_window(32, 62, "Terminal", "com.apple.Terminal", "zsh");
        assert_eq!(guard_unlocked.classify_window(&term), None);
    }

    #[test]
    fn custom_blocked_apps_case_insensitive_matching() {
        let mut cfg = base_config();
        cfg.custom_blocked_apps = vec!["Slack".into(), "wechat.exe".into()];
        let guard = SafetyGuard::from_config(&cfg);

        let slack = make_window(40, 70, "Slack", "com.tinyspeck.slackmacgap", "General");
        assert_eq!(
            guard.classify_window(&slack),
            Some(BlockReason::CustomBlocked("Slack".into()))
        );

        let wechat = make_window(41, 71, "WeChat", "WeChat.exe", "Chat");
        assert_eq!(
            guard.classify_window(&wechat),
            Some(BlockReason::CustomBlocked("wechat.exe".into()))
        );

        let figma = make_window(42, 72, "Figma", "com.figma.Desktop", "Design");
        assert_eq!(guard.classify_window(&figma), None);
    }

    #[test]
    fn scope_enforcement_covers_all_modes() {
        let guard = SafetyGuard::from_config(&base_config());
        let safari = make_window(101, 10, "Safari", "com.apple.Safari", "Home");
        let finder = make_window(102, 11, "Finder", "com.apple.finder", "Desktop");

        // FullDesktop
        assert!(guard
            .check_scope(Some(&safari), &ComputerScope::FullDesktop)
            .is_ok());

        // Paused
        assert!(matches!(
            guard.check_scope(Some(&safari), &ComputerScope::Paused),
            Err(ComputerError::ScopeViolation { .. })
        ));

        // LockedWindow
        let locked_win = ComputerScope::LockedWindow {
            window_id: 101,
            pid: 10,
            app_name: "Safari".into(),
            title: "Home".into(),
        };
        assert!(guard.check_scope(Some(&safari), &locked_win).is_ok());
        let reused = make_window(101, 11, "Safari", "com.apple.Safari", "Home");
        assert!(!guard.window_matches_scope(&reused, &locked_win));
        assert!(guard.check_scope(Some(&reused), &locked_win).is_err());
        let renamed = make_window(101, 10, "Finder", "com.apple.finder", "Home");
        assert!(guard.check_scope(Some(&renamed), &locked_win).is_err());
        assert!(matches!(
            guard.check_scope(Some(&finder), &locked_win),
            Err(ComputerError::ScopeViolation { .. })
        ));
        assert!(matches!(
            guard.check_scope(None, &locked_win),
            Err(ComputerError::ScopeViolation { .. })
        ));

        // LockedApp
        let locked_app = ComputerScope::LockedApp {
            app_name: "safari".into(),
        };
        assert!(guard.check_scope(Some(&safari), &locked_app).is_ok());
        assert!(matches!(
            guard.check_scope(Some(&finder), &locked_app),
            Err(ComputerError::ScopeViolation { .. })
        ));
    }

    #[test]
    fn locked_window_scope_handles_windows_file_description_and_exe_stem_variants() {
        let guard = SafetyGuard::from_config(&base_config());

        // Locked from list_windows (PE FileDescription "Google Chrome"), checked against
        // window_info_from_hwnd (exe stem "chrome", process_name "chrome.exe", display_id None)
        let locked_chrome = ComputerScope::LockedWindow {
            window_id: 0x0012_3456,
            pid: 4242,
            app_name: "Google Chrome".into(),
            title: "Docs".into(),
        };
        let mut hwnd_chrome = make_window(0x0012_3456, 4242, "chrome", "chrome.exe", "Docs");
        hwnd_chrome.display_id = None;
        assert!(guard.window_matches_scope(&hwnd_chrome, &locked_chrome));
        assert!(guard.check_scope(Some(&hwnd_chrome), &locked_chrome).is_ok());

        // Reverse direction: locked with exe stem "notepad.exe", checked against PE FileDescription
        let locked_notepad = ComputerScope::LockedWindow {
            window_id: 777,
            pid: 888,
            app_name: "notepad.exe".into(),
            title: "Untitled".into(),
        };
        let listed_notepad = make_window(777, 888, "Notepad", "notepad.exe", "Untitled");
        assert!(guard.window_matches_scope(&listed_notepad, &locked_notepad));

        // Security must remain strict: different PID or unrelated app name still fails closed
        let wrong_pid = make_window(0x0012_3456, 9999, "chrome", "chrome.exe", "Docs");
        assert!(!guard.window_matches_scope(&wrong_pid, &locked_chrome));

        let wrong_app = make_window(0x0012_3456, 4242, "notepad", "notepad.exe", "Docs");
        assert!(!guard.window_matches_scope(&wrong_app, &locked_chrome));
    }

    #[test]
    fn mouse_takeover_detector_flags_deviation_above_120px() {
        let mut detector = MouseTakeoverDetector::default();

        // Before first synthetic move, any cursor location is allowed
        assert!(detector.check((500, 500)).is_ok());

        detector.record_synthetic(400, 300);
        // Small tremor / jitter <= 120px is fine
        assert!(detector.check((400, 300)).is_ok());
        assert!(detector.check((520, 300)).is_ok()); // exact 120.0 px
        assert!(detector.check((480, 380)).is_ok()); // hypot(80, 80) = 113.13 <= 120

        // Deviation > 120px triggers UserTakeover
        let err = detector.check((521, 300)).unwrap_err();
        assert!(err.is_user_takeover());
        assert!(err
            .to_string()
            .contains("detected physical mouse takeover by user"));

        // Diagonal deviation > 120px
        let err2 = detector.check((490, 390)).unwrap_err(); // hypot(90, 90) = 127.28
        assert!(err2.is_user_takeover());

        // Reset clears tracking
        detector.reset();
        assert!(detector.check((999, 999)).is_ok());
    }

    #[test]
    fn mouse_takeover_detector_expires_stale_baseline_after_window() {
        let mut detector = MouseTakeoverDetector::with_window(120.0, Duration::from_secs(5));
        let t0 = Instant::now();
        detector.record_synthetic_at(731, 664, t0);

        // Within 5s window: 178px move triggers takeover
        assert!(detector
            .check_at((672, 832), t0 + Duration::from_secs(2))
            .unwrap_err()
            .is_user_takeover());
        assert!(detector
            .check_at((672, 832), t0 + Duration::from_secs(5))
            .unwrap_err()
            .is_user_takeover());

        // Past 5s window (e.g. model spent 41s reasoning): stale baseline does not false-trigger
        assert!(detector
            .check_at((672, 832), t0 + Duration::from_secs(6))
            .is_ok());
        assert!(detector
            .check_at((672, 832), t0 + Duration::from_secs(41))
            .is_ok());
    }
}
