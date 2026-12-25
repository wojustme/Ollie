//! Cross-platform native OS integrations for Ollie Desktop (macOS Intel/Apple Silicon & Windows 11).

pub mod power;
pub mod ide;
pub mod keep_awake;
pub mod keychain;
pub mod terminal;

/// Canonical OS platform identifier reported in `BootstrapState`.
pub fn platform_name() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "macos"
    }
    #[cfg(target_os = "windows")]
    {
        "windows"
    }
    #[cfg(target_os = "linux")]
    {
        "linux"
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        std::env::consts::OS
    }
}

/// Canonical CPU architecture identifier reported in `BootstrapState` (`"aarch64"` / `"x86_64"`).
pub fn arch_name() -> &'static str {
    std::env::consts::ARCH
}
