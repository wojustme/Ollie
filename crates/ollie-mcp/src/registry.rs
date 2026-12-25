//! Pluggable MCP tool & suite traits plus [`ToolRegistry`] with Plan-mode defense-in-depth.

use crate::protocol::{ToolCallOutput, ToolSpec};
use async_trait::async_trait;
use ollie_core::AgentExecutionMode;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use thiserror::Error;
use tracing::debug;

/// Errors produced by the MCP registry or stdio server.
#[derive(Debug, Error)]
pub enum McpError {
    #[error("unknown tool '{0}'")]
    UnknownTool(String),
    #[error("invalid params: {0}")]
    InvalidParams(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),
}

/// A single executable MCP tool exposed through [`ToolRegistry`].
#[async_trait]
pub trait McpTool: Send + Sync {
    /// Returns the MCP metadata, JSON input schema, and safety annotations for this tool.
    fn spec(&self) -> ToolSpec;

    /// Executes the tool with validated JSON object arguments.
    async fn call(&self, args: Value) -> ToolCallOutput;
}

/// A composable suite of related MCP tools (e.g. `BrowserToolSuite`, future `ComputerToolSuite`).
pub trait McpToolSuite: Send + Sync {
    /// Stable identifier for logging and diagnostics.
    fn suite_name(&self) -> &'static str;

    /// Consumes the suite and returns all tools it provides.
    fn tools(self: Box<Self>) -> Vec<Arc<dyn McpTool>>;
}

/// Ordered registry of MCP tools with server-side Plan-mode enforcement.
#[derive(Default)]
pub struct ToolRegistry {
    order: Vec<String>,
    tools: HashMap<String, Arc<dyn McpTool>>,
}

impl ToolRegistry {
    /// Creates an empty tool registry.
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a single tool. If a tool with the same name already exists, it is replaced
    /// while preserving its original listing position.
    pub fn register_tool(&mut self, tool: Arc<dyn McpTool>) {
        let name = tool.spec().name;
        if !self.tools.contains_key(&name) {
            self.order.push(name.clone());
        }
        self.tools.insert(name, tool);
    }

    /// Registers every tool provided by a [`McpToolSuite`].
    pub fn register_suite(&mut self, suite: Box<dyn McpToolSuite>) {
        let suite_name = suite.suite_name();
        let tools = suite.tools();
        debug!(suite = suite_name, count = tools.len(), "registering MCP tool suite");
        for tool in tools {
            self.register_tool(tool);
        }
    }

    /// Returns the number of registered tools.
    pub fn len(&self) -> usize {
        self.tools.len()
    }

    /// Returns `true` when no tools are registered.
    pub fn is_empty(&self) -> bool {
        self.tools.is_empty()
    }

    /// Returns `true` if a tool with `name` is registered.
    pub fn contains(&self, name: &str) -> bool {
        self.tools.contains_key(name)
    }

    /// Lists all registered tool specifications in deterministic registration order.
    pub fn list_specs(&self) -> Vec<ToolSpec> {
        self.order
            .iter()
            .filter_map(|name| self.tools.get(name).map(|t| t.spec()))
            .collect()
    }

    /// Invokes a registered tool by name while enforcing Plan-mode defense-in-depth.
    ///
    /// When `execution_mode == AgentExecutionMode::Plan`, any tool whose
    /// `annotations.read_only_hint != Some(true)` is refused before `tool.call(...)` is invoked.
    pub async fn call_tool(
        &self,
        name: &str,
        args: Value,
        execution_mode: AgentExecutionMode,
    ) -> Result<ToolCallOutput, McpError> {
        let tool = self
            .tools
            .get(name)
            .ok_or_else(|| McpError::UnknownTool(name.to_string()))?;

        if execution_mode == AgentExecutionMode::Plan
            && tool.spec().annotations.read_only_hint != Some(true)
        {
            return Ok(ToolCallOutput::error(format!(
                "Denied in Plan mode: tool '{name}' performs interactive or mutating actions. Switch to Supervised, Accept Edits, or Auto mode to run it."
            )));
        }

        Ok(tool.call(args).await)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{ContentBlock, ToolAnnotations};
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct DummyReadTool {
        calls: Arc<AtomicUsize>,
    }

    #[async_trait]
    impl McpTool for DummyReadTool {
        fn spec(&self) -> ToolSpec {
            ToolSpec {
                name: "dummy_read".to_string(),
                description: "Read-only probe".to_string(),
                input_schema: json!({"type": "object", "properties": {}}),
                annotations: ToolAnnotations::read_only(),
            }
        }

        async fn call(&self, _args: Value) -> ToolCallOutput {
            self.calls.fetch_add(1, Ordering::SeqCst);
            ToolCallOutput::text("ok-read")
        }
    }

    struct DummyWriteTool {
        name: &'static str,
        annotations: ToolAnnotations,
        calls: Arc<AtomicUsize>,
    }

    #[async_trait]
    impl McpTool for DummyWriteTool {
        fn spec(&self) -> ToolSpec {
            ToolSpec {
                name: self.name.to_string(),
                description: "Mutating tool".to_string(),
                input_schema: json!({"type": "object", "properties": {}}),
                annotations: self.annotations.clone(),
            }
        }

        async fn call(&self, _args: Value) -> ToolCallOutput {
            self.calls.fetch_add(1, Ordering::SeqCst);
            ToolCallOutput::text("mutated")
        }
    }

    struct DummySuite {
        read_calls: Arc<AtomicUsize>,
        write_calls: Arc<AtomicUsize>,
    }

    impl McpToolSuite for DummySuite {
        fn suite_name(&self) -> &'static str {
            "dummy"
        }

        fn tools(self: Box<Self>) -> Vec<Arc<dyn McpTool>> {
            vec![
                Arc::new(DummyReadTool {
                    calls: self.read_calls,
                }),
                Arc::new(DummyWriteTool {
                    name: "dummy_write",
                    annotations: ToolAnnotations::interactive(),
                    calls: self.write_calls.clone(),
                }),
                Arc::new(DummyWriteTool {
                    name: "dummy_unannotated",
                    annotations: ToolAnnotations::default(),
                    calls: self.write_calls,
                }),
            ]
        }
    }

    #[tokio::test]
    async fn registry_enforces_plan_mode_guard_and_allows_read_only_tools() {
        let read_calls = Arc::new(AtomicUsize::new(0));
        let write_calls = Arc::new(AtomicUsize::new(0));
        let mut registry = ToolRegistry::new();
        registry.register_suite(Box::new(DummySuite {
            read_calls: read_calls.clone(),
            write_calls: write_calls.clone(),
        }));

        let names: Vec<String> = registry.list_specs().into_iter().map(|s| s.name).collect();
        assert_eq!(names, vec!["dummy_read", "dummy_write", "dummy_unannotated"]);

        // Plan mode allows readOnlyHint == Some(true)
        let read_res = registry
            .call_tool("dummy_read", json!({}), AgentExecutionMode::Plan)
            .await
            .unwrap();
        assert!(!read_res.is_error);
        assert_eq!(read_calls.load(Ordering::SeqCst), 1);

        // Plan mode refuses explicit mutating tool AND unannotated tool (fail-closed)
        for blocked in ["dummy_write", "dummy_unannotated"] {
            let res = registry
                .call_tool(blocked, json!({}), AgentExecutionMode::Plan)
                .await
                .unwrap();
            assert!(res.is_error);
            let expected = format!(
                "Denied in Plan mode: tool '{blocked}' performs interactive or mutating actions. Switch to Supervised, Accept Edits, or Auto mode to run it."
            );
            assert_eq!(res.content, vec![ContentBlock::Text { text: expected }]);
        }
        assert_eq!(
            write_calls.load(Ordering::SeqCst),
            0,
            "blocked tools must never execute in Plan mode"
        );

        // Supervised/AcceptEdits/Auto modes allow interactive tools
        for mode in [
            AgentExecutionMode::Supervised,
            AgentExecutionMode::AcceptEdits,
            AgentExecutionMode::Auto,
        ] {
            let res = registry
                .call_tool("dummy_write", json!({}), mode)
                .await
                .unwrap();
            assert!(!res.is_error);
        }
        assert_eq!(write_calls.load(Ordering::SeqCst), 3);

        // Unknown tool returns UnknownTool error
        assert!(matches!(
            registry
                .call_tool("no_such_tool", json!({}), AgentExecutionMode::Supervised)
                .await,
            Err(McpError::UnknownTool(name)) if name == "no_such_tool"
        ));
    }
}
