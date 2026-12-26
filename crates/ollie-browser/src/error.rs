//! Error types for the `ollie-browser` CDP engine.

use thiserror::Error;

/// Unified error type returned by `ollie-browser` operations.
#[derive(Debug, Error)]
pub enum BrowserError {
    #[error("No supported Chromium-based browser (Chrome, Edge, Brave, Chromium) was found on this machine")]
    BrowserNotFound,

    #[error("Configured browser binary path does not exist or is not executable: {0}")]
    InvalidBinaryPath(String),

    #[error("Invalid URL or endpoint '{url}': {reason}")]
    InvalidUrl { url: String, reason: String },

    #[error("Failed to launch managed browser: {0}")]
    LaunchFailed(String),

    #[error("HTTP request failed: {0}")]
    Http(String),

    #[error("HTTP GET {path} returned status {status}")]
    HttpStatus { path: String, status: u16 },

    #[error("WebSocket error: {0}")]
    WebSocket(String),

    #[error("CDP protocol error ({code}): {message}")]
    Cdp { code: i64, message: String },

    #[error("Operation timed out after {timeout_ms}ms: {context}")]
    Timeout { context: String, timeout_ms: u64 },

    #[error("Element not found: {0}")]
    ElementNotFound(String),

    #[error("Tab not found: {0}")]
    TabNotFound(String),

    #[error("Invalid argument: {0}")]
    InvalidArgument(String),

    #[error("JavaScript evaluation error: {0}")]
    JsEvaluation(String),

    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}

/// Convenience result alias for `ollie-browser`.
pub type BrowserResult<T> = Result<T, BrowserError>;
