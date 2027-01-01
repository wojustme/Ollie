//! Model Context Protocol (MCP) wire types for JSON-RPC 2.0 over newline-delimited stdio.
//!
//! Supports MCP protocol versions `2024-11-05` and `2025-03-26`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// MCP protocol version `2024-11-05`.
pub const MCP_PROTOCOL_VERSION_2024_11_05: &str = "2024-11-05";

/// MCP protocol version `2025-03-26`.
pub const MCP_PROTOCOL_VERSION_2025_03_26: &str = "2025-03-26";

/// MCP protocol version `2025-06-18`.
pub const MCP_PROTOCOL_VERSION_2025_06_18: &str = "2025-06-18";

/// MCP protocol version `2025-11-25`.
pub const MCP_PROTOCOL_VERSION_2025_11_25: &str = "2025-11-25";

/// Default MCP protocol version used when a client requests an unsupported or omitted version.
pub const DEFAULT_PROTOCOL_VERSION: &str = MCP_PROTOCOL_VERSION_2024_11_05;

/// All supported MCP protocol versions in ascending order.
pub const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &[
    MCP_PROTOCOL_VERSION_2024_11_05,
    MCP_PROTOCOL_VERSION_2025_03_26,
    MCP_PROTOCOL_VERSION_2025_06_18,
    MCP_PROTOCOL_VERSION_2025_11_25,
];

/// Standard JSON-RPC 2.0 error codes.
pub const JSONRPC_PARSE_ERROR: i64 = -32700;
pub const JSONRPC_INVALID_REQUEST: i64 = -32600;
pub const JSONRPC_METHOD_NOT_FOUND: i64 = -32601;
pub const JSONRPC_INVALID_PARAMS: i64 = -32602;
pub const JSONRPC_INTERNAL_ERROR: i64 = -32603;

/// Negotiates an MCP protocol version against the client's requested version.
///
/// Echoes any supported version when requested; falls back to `"2024-11-05"`.
pub fn negotiate_protocol_version(requested: Option<&str>) -> &'static str {
    match requested.map(str::trim) {
        Some(MCP_PROTOCOL_VERSION_2025_11_25) => MCP_PROTOCOL_VERSION_2025_11_25,
        Some(MCP_PROTOCOL_VERSION_2025_06_18) => MCP_PROTOCOL_VERSION_2025_06_18,
        Some(MCP_PROTOCOL_VERSION_2025_03_26) => MCP_PROTOCOL_VERSION_2025_03_26,
        Some(MCP_PROTOCOL_VERSION_2024_11_05) => MCP_PROTOCOL_VERSION_2024_11_05,
        _ => DEFAULT_PROTOCOL_VERSION,
    }
}

/// Optional MCP tool behavior annotations (`ToolAnnotations`).
///
/// Used both for client presentation and for server-side Plan mode defense-in-depth:
/// only tools explicitly marked `read_only_hint: Some(true)` are permitted in Plan mode.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolAnnotations {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only_hint: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destructive_hint: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotent_hint: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_world_hint: Option<bool>,
}

impl ToolAnnotations {
    /// Returns `true` when none of the annotation hint fields are set.
    pub fn is_empty(&self) -> bool {
        self.read_only_hint.is_none()
            && self.destructive_hint.is_none()
            && self.idempotent_hint.is_none()
            && self.open_world_hint.is_none()
    }

    /// Convenience preset for read-only observation tools allowed in Plan mode.
    pub fn read_only() -> Self {
        Self {
            read_only_hint: Some(true),
            destructive_hint: Some(false),
            idempotent_hint: Some(true),
            open_world_hint: Some(false),
        }
    }

    /// Convenience preset for interactive/mutating tools blocked in Plan mode.
    pub fn interactive() -> Self {
        Self {
            read_only_hint: Some(false),
            destructive_hint: Some(false),
            idempotent_hint: Some(false),
            open_world_hint: Some(true),
        }
    }

    /// Convenience preset for destructive actions (e.g. closing tabs/browser or deleting state).
    pub fn destructive() -> Self {
        Self {
            read_only_hint: Some(false),
            destructive_hint: Some(true),
            idempotent_hint: Some(false),
            open_world_hint: Some(true),
        }
    }
}

/// Declarative MCP tool metadata returned by `tools/list`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    #[serde(default, skip_serializing_if = "ToolAnnotations::is_empty")]
    pub annotations: ToolAnnotations,
}

/// Multimodal content item inside an MCP `tools/call` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ContentBlock {
    Text {
        text: String,
    },
    #[serde(rename_all = "camelCase")]
    Image {
        data: String,
        mime_type: String,
    },
}

/// Normalized result returned by an [`crate::McpTool`] implementation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallOutput {
    pub content: Vec<ContentBlock>,
    #[serde(default)]
    pub is_error: bool,
}

impl ToolCallOutput {
    /// Creates a successful single-block text output.
    pub fn text(text: impl Into<String>) -> Self {
        Self {
            content: vec![ContentBlock::Text { text: text.into() }],
            is_error: false,
        }
    }

    /// Creates a successful text output serialized as pretty JSON.
    pub fn json(value: &Value) -> Self {
        let rendered = serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string());
        Self::text(rendered)
    }

    /// Creates an error tool result (`isError: true`) with a human-readable message.
    pub fn error(message: impl Into<String>) -> Self {
        Self {
            content: vec![ContentBlock::Text {
                text: message.into(),
            }],
            is_error: true,
        }
    }

    /// Creates a successful multimodal output containing both a text summary and a base64 image.
    pub fn with_image(
        text: impl Into<String>,
        data_base64: impl Into<String>,
        mime_type: impl Into<String>,
    ) -> Self {
        Self {
            content: vec![
                ContentBlock::Text { text: text.into() },
                ContentBlock::Image {
                    data: data_base64.into(),
                    mime_type: mime_type.into(),
                },
            ],
            is_error: false,
        }
    }
}

/// JSON-RPC 2.0 error object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// JSON-RPC 2.0 response envelope.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: String,
    pub id: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

impl JsonRpcResponse {
    pub fn success(id: Value, result: Value) -> Self {
        Self {
            jsonrpc: "2.0".to_string(),
            id,
            result: Some(result),
            error: None,
        }
    }

    pub fn error(id: Value, code: i64, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: "2.0".to_string(),
            id,
            result: None,
            error: Some(JsonRpcError {
                code,
                message: message.into(),
                data: None,
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn protocol_version_negotiation_handles_supported_and_fallback() {
        assert_eq!(negotiate_protocol_version(Some("2024-11-05")), "2024-11-05");
        assert_eq!(negotiate_protocol_version(Some("2025-03-26")), "2025-03-26");
        assert_eq!(negotiate_protocol_version(Some("2099-01-01")), "2024-11-05");
        assert_eq!(negotiate_protocol_version(None), "2024-11-05");
    }

    #[test]
    fn content_blocks_and_tool_spec_serialize_per_mcp_schema() {
        let out = ToolCallOutput::with_image("Captured viewport", "iVBORw0=", "image/png");
        let val = serde_json::to_value(&out).unwrap();
        assert_eq!(val["isError"], false);
        assert_eq!(val["content"][0], json!({"type": "text", "text": "Captured viewport"}));
        assert_eq!(
            val["content"][1],
            json!({"type": "image", "data": "iVBORw0=", "mimeType": "image/png"})
        );

        let spec = ToolSpec {
            name: "ollie_tool_browser_snapshot".to_string(),
            description: "Inspect page".to_string(),
            input_schema: json!({"type": "object", "properties": {}}),
            annotations: ToolAnnotations::read_only(),
        };
        let spec_val = serde_json::to_value(&spec).unwrap();
        assert_eq!(spec_val["name"], "ollie_tool_browser_snapshot");
        assert_eq!(spec_val["inputSchema"]["type"], "object");
        assert_eq!(spec_val["annotations"]["readOnlyHint"], true);
    }
}
