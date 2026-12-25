//! Built-in MCP tool suites shipped with Ollie Desktop.
//!
//! Additional suites (such as a future `ComputerToolSuite`) plug into [`crate::ToolRegistry`]
//! via the [`crate::McpToolSuite`] trait alongside [`BrowserToolSuite`].

pub mod browser;

pub use browser::{BrowserToolSuite, BROWSER_TOOL_COUNT};
