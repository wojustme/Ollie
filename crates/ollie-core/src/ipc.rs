//! Desktop error envelope. Keep this separate from legacy CLI/SSH error strings.
use crate::OllieError;
use serde::{Deserialize, Serialize};

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IpcErrorCode {
    NotFound,
    InvalidInput,
    Storage,
    Git,
    Agent,
    Io,
    Config,
    PermissionDenied,
    Cancelled,
    Internal,
    InvalidResponse,
    Unknown,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[error("{message}")]
#[serde(rename_all = "camelCase")]
pub struct IpcError {
    pub code: IpcErrorCode,
    pub message: String,
    /// Advisory only; transports must never automatically replay a command.
    pub retryable: bool,
}

impl IpcError {
    pub fn new(code: IpcErrorCode, message: impl std::fmt::Display) -> Self {
        Self {
            code,
            message: message.to_string(),
            retryable: false,
        }
    }
    pub fn internal(error: impl std::fmt::Display) -> Self {
        Self::new(IpcErrorCode::Internal, error)
    }
    pub fn invalid_input(error: impl std::fmt::Display) -> Self {
        Self::new(IpcErrorCode::InvalidInput, error)
    }
    pub fn permission_denied(error: impl std::fmt::Display) -> Self {
        Self::new(IpcErrorCode::PermissionDenied, error)
    }
}

impl From<&OllieError> for IpcError {
    fn from(error: &OllieError) -> Self {
        let code = match error {
            OllieError::NotFound(_) => IpcErrorCode::NotFound,
            OllieError::InvalidInput(_) => IpcErrorCode::InvalidInput,
            OllieError::Storage(_) => IpcErrorCode::Storage,
            OllieError::Git(_) => IpcErrorCode::Git,
            OllieError::Agent(_) => IpcErrorCode::Agent,
            OllieError::Io(_) => IpcErrorCode::Io,
            OllieError::Config(_) => IpcErrorCode::Config,
            OllieError::PermissionDenied(_) => IpcErrorCode::PermissionDenied,
            OllieError::Cancelled(_) => IpcErrorCode::Cancelled,
        };
        let mut out = Self::new(code, error);
        if let OllieError::Io(error) = error {
            out.retryable = matches!(
                error.kind(),
                std::io::ErrorKind::Interrupted
                    | std::io::ErrorKind::WouldBlock
                    | std::io::ErrorKind::TimedOut
            );
        }
        out
    }
}
impl From<OllieError> for IpcError {
    fn from(error: OllieError) -> Self {
        Self::from(&error)
    }
}
impl From<String> for IpcError {
    fn from(message: String) -> Self {
        Self::new(IpcErrorCode::Unknown, message)
    }
}
impl From<&str> for IpcError {
    fn from(message: &str) -> Self {
        Self::new(IpcErrorCode::Unknown, message)
    }
}
impl From<std::io::Error> for IpcError {
    fn from(error: std::io::Error) -> Self {
        Self::from(OllieError::Io(error))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ipc_codes_do_not_depend_on_localized_messages_or_legacy_serialization() {
        for message in ["cancelled", "用户停止", "operation stopped"] {
            let original = OllieError::Cancelled(message.into());
            let envelope = IpcError::from(&original);
            assert_eq!(envelope.code, IpcErrorCode::Cancelled);
            assert!(!envelope.retryable);
            let json = serde_json::to_value(&envelope).unwrap();
            assert_eq!(json["code"], "cancelled");
            assert_eq!(serde_json::from_value::<IpcError>(json).unwrap(), envelope);
            assert!(
                serde_json::to_value(original).unwrap().is_string(),
                "SSH compatibility is unchanged"
            );
        }
        let opaque = IpcError::from("not cancelled: ambiguous third-party message");
        assert_eq!(opaque.code, IpcErrorCode::Unknown);
        assert!(!opaque.retryable);
    }
}
