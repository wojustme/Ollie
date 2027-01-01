//! Built-in MCP tool suites shipped with Ollie Desktop.
//!
//! Each suite plugs into [`crate::ToolRegistry`] via the [`crate::McpToolSuite`] trait.

pub mod browser;
pub mod computer;
pub mod prototype;

pub use browser::{BrowserToolSuite, BROWSER_TOOL_COUNT};
pub use computer::{
    ComputerLeaseGuard, ComputerLeaseProvider, ComputerToolContext, ComputerToolSuite,
    DefaultComputerLeaseProvider, COMPUTER_MCP_SERVER_ID, COMPUTER_TOOL_COUNT,
};
pub use prototype::{
    format_prototype_read_slice, PrototypeProvider, PrototypeToolSuite, PROTOTYPE_MCP_SERVER_ID,
    PROTOTYPE_TOOL_COUNT,
};
