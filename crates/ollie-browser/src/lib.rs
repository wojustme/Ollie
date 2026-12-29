//! Pure-Rust Chrome DevTools Protocol (CDP) Browser-Use engine for Ollie Desktop.
//!
//! Provides cross-platform Chromium browser discovery, a zero-dependency async RFC 6455
//! WebSocket & HTTP/1.1 localhost client, multiplexed CDP RPC with console/exception
//! buffering, managed persistent-profile browser launching, AXTree + DOM interactive
//! snapshots with CAPTCHA/login-wall detection, and high-level browser automation actions.

pub mod actions;
pub mod cdp;
mod chrome_indicator;
mod current_chrome;
pub mod discovery;
pub mod error;
pub mod launcher;
pub mod session;
pub mod snapshot;
pub mod ws;

pub use actions::{
    prune_browser_screenshots, BrowserStatusInfo, ElementTarget, MouseButton, NavigateTarget,
    NavigationResult, ScreenshotResult, ScrollDirection, ScrollPosition, SelectedOption, TabInfo,
    DEFAULT_SCREENSHOT_MAX_AGE, DEFAULT_SCREENSHOT_MAX_COUNT,
};
pub use cdp::{CdpClient, CdpEvent, ConsoleMessage};
pub use current_chrome::discover_current_chrome;
pub use discovery::{discover_browser, discover_custom_browser, DiscoveredBrowser};
pub use error::{BrowserError, BrowserResult};
pub use launcher::{
    close_managed_browser, endpoint_state_path, probe_browser_status, read_endpoint_state,
    remove_endpoint_state, resolve_cdp_ws_url, shutdown_if_headless, write_endpoint_state_atomic,
    BrowserConfig, BrowserEndpointState, BrowserRuntimeStatus,
};
pub use session::BrowserManager;
pub use snapshot::{ElementRefInfo, PageSnapshot};
