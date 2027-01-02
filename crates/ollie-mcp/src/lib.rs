//! Pure-Rust Model Context Protocol (MCP) framework and built-in suites for Ollie Desktop.
//!
//! Provides transport-agnostic tool and tool-suite traits, Plan-mode defense-in-depth
//! enforcement, a newline-delimited JSON-RPC 2.0 stdio server supporting MCP `2024-11-05`
//! and `2025-03-26`, the built-in `BrowserToolSuite` & `ComputerToolSuite`, local IPC bridges,
//! and the CLI stdio server entrypoint.

mod bridge;
pub mod cli;
pub mod protocol;
pub mod registry;
pub mod server;
pub mod suites;

pub use bridge::{
    write_bridge_token_file, BrowserBridge, ComputerBridge, PrototypeBridge,
    BROWSER_BRIDGE_SESSION_ENV, BROWSER_BRIDGE_TOKEN_FILE_ENV, COMPUTER_BRIDGE_SESSION_ENV,
    COMPUTER_BRIDGE_TOKEN_FILE_ENV, MAX_MCP_LINE_BYTES, PROTOTYPE_BRIDGE_SESSION_ENV,
    PROTOTYPE_BRIDGE_TOKEN_FILE_ENV,
};
pub use cli::{build_registry, parse_stdio_args, run_stdio_from_args, StdioCliOptions};
pub use protocol::{
    negotiate_protocol_version, ContentBlock, JsonRpcError, JsonRpcResponse, ToolAnnotations,
    ToolCallOutput, ToolSpec, DEFAULT_PROTOCOL_VERSION, JSONRPC_INTERNAL_ERROR,
    JSONRPC_INVALID_PARAMS, JSONRPC_INVALID_REQUEST, JSONRPC_METHOD_NOT_FOUND,
    JSONRPC_PARSE_ERROR, MCP_PROTOCOL_VERSION_2024_11_05, MCP_PROTOCOL_VERSION_2025_03_26,
    MCP_PROTOCOL_VERSION_2025_06_18, MCP_PROTOCOL_VERSION_2025_11_25,
    SUPPORTED_PROTOCOL_VERSIONS,
};
pub use registry::{McpError, McpTool, McpToolSuite, ToolRegistry};
pub use server::StdioMcpServer;
pub use suites::{
    format_prototype_read_slice, BrowserToolSuite, ComputerLeaseGuard, ComputerLeaseProvider,
    ComputerToolContext, ComputerToolSuite, DefaultComputerLeaseProvider, PrototypeProvider,
    PrototypeToolSuite, BROWSER_TOOL_COUNT, COMPUTER_MCP_SERVER_ID, COMPUTER_TOOL_COUNT,
    PROTOTYPE_MCP_SERVER_ID, PROTOTYPE_TOOL_COUNT,
};

pub use suites::computer::CuaDriver;
