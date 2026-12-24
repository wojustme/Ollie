//! Error types for Ollie Desktop.

use serde::Serialize;
use thiserror::Error;

/// Canonical error enum shared across Ollie core, storage, workspace, and agent crates.
#[derive(Debug, Error)]
pub enum OllieError {
    #[error("not found: {0}")]
    NotFound(String),

    #[error("invalid input: {0}")]
    InvalidInput(String),

    #[error("storage error: {0}")]
    Storage(String),

    #[error("git error: {0}")]
    Git(String),

    #[error("agent error: {0}")]
    Agent(String),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("config error: {0}")]
    Config(String),

    #[error("permission denied: {0}")]
    PermissionDenied(String),

    #[error("cancelled: {0}")]
    Cancelled(String),
}

impl OllieError {
    /// Stable snake_case error code suitable for structured logging or IPC diagnostics.
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound(_) => "not_found",
            Self::InvalidInput(_) => "invalid_input",
            Self::Storage(_) => "storage",
            Self::Git(_) => "git",
            Self::Agent(_) => "agent",
            Self::Io(_) => "io",
            Self::Config(_) => "config",
            Self::PermissionDenied(_) => "permission_denied",
            Self::Cancelled(_) => "cancelled",
        }
    }
}

impl From<serde_json::Error> for OllieError {
    fn from(err: serde_json::Error) -> Self {
        Self::InvalidInput(err.to_string())
    }
}

impl Serialize for OllieError {
    fn serialize<S>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

/// Convenience result alias using [`OllieError`].
pub type OllieResult<T> = std::result::Result<T, OllieError>;
