//! Canonical naming and registration helpers for Ollie's built-in tools and external MCP bridge.
//!
//! Naming contract across Ollie's LLM runner, built-in MCP suites, CLI injection, and trajectories:
//! - Every Ollie built-in tool starts with [`OLLIE_TOOL_PREFIX`] (`ollie_tool_`).
//! - Every Ollie external MCP tool / injected external MCP server starts with
//!   [`OLLIE_MCP_PREFIX`] (`ollie_mcp_`).
//! - Native tools of third-party CLI agents (Codex, Claude Code, Antigravity, DSH, etc.)
//!   are never renamed.

/// Mandatory prefix for all Ollie built-in tools.
pub const OLLIE_TOOL_PREFIX: &str = "ollie_tool_";

/// Mandatory prefix for all Ollie external MCP tools and injected external MCP servers.
pub const OLLIE_MCP_PREFIX: &str = "ollie_mcp_";

/// Reserved internal MCP server identifier for Ollie's built-in Browser-Use suite.
pub const BUILTIN_BROWSER_MCP_ID: &str = "ollie_browser";

/// Reserved internal MCP server identifier for Ollie's built-in Computer-Use suite.
pub const BUILTIN_COMPUTER_MCP_ID: &str = "ollie_computer";

/// Reserved internal MCP server identifier for Ollie's built-in Interactive Prototype suite.
pub const BUILTIN_PROTOTYPE_MCP_ID: &str = "ollie_prototype";

// --- Workspace read tools ---
pub const TOOL_LIST_FILES: &str = "ollie_tool_list_files";
pub const TOOL_READ_FILE: &str = "ollie_tool_read_file";
pub const TOOL_SEARCH_TEXT: &str = "ollie_tool_search_text";
pub const TOOL_GIT_STATUS: &str = "ollie_tool_git_status";
pub const TOOL_GIT_DIFF: &str = "ollie_tool_git_diff";

// --- Workspace mutating / shell tools ---
pub const TOOL_CREATE_FILE: &str = "ollie_tool_create_file";
pub const TOOL_EDIT_FILE: &str = "ollie_tool_edit_file";
pub const TOOL_DELETE_FILE: &str = "ollie_tool_delete_file";
pub const TOOL_RUN_COMMAND: &str = "ollie_tool_run_command";

// --- Planning & parallel tools ---
pub const TOOL_UPDATE_PLAN: &str = "ollie_tool_update_plan";
pub const TOOL_PARALLEL_TASKS: &str = "ollie_tool_parallel_tasks";

// --- Web tools ---
pub const TOOL_WEB_SEARCH: &str = "ollie_tool_web_search";
pub const TOOL_WEB_FETCH: &str = "ollie_tool_web_fetch";

// --- Interactive prototype tools ---
pub const TOOL_LIST_PROTOTYPES: &str = "ollie_tool_list_prototypes";
pub const TOOL_READ_PROTOTYPE: &str = "ollie_tool_read_prototype";
pub const TOOL_PUBLISH_PROTOTYPE: &str = "ollie_tool_publish_prototype";
pub const TOOL_PATCH_PROTOTYPE: &str = "ollie_tool_patch_prototype";

// --- Browser-Use suite tools (17) ---
pub const TOOL_BROWSER_PREFIX: &str = "ollie_tool_browser_";
pub const TOOL_BROWSER_STATUS: &str = "ollie_tool_browser_status";
pub const TOOL_BROWSER_TABS: &str = "ollie_tool_browser_tabs";
pub const TOOL_BROWSER_SNAPSHOT: &str = "ollie_tool_browser_snapshot";
pub const TOOL_BROWSER_SCREENSHOT: &str = "ollie_tool_browser_screenshot";
pub const TOOL_BROWSER_CONSOLE_MESSAGES: &str = "ollie_tool_browser_console_messages";
pub const TOOL_BROWSER_NAVIGATE: &str = "ollie_tool_browser_navigate";
pub const TOOL_BROWSER_TAB_NEW: &str = "ollie_tool_browser_tab_new";
pub const TOOL_BROWSER_TAB_SELECT: &str = "ollie_tool_browser_tab_select";
pub const TOOL_BROWSER_TAB_CLOSE: &str = "ollie_tool_browser_tab_close";
pub const TOOL_BROWSER_CLOSE: &str = "ollie_tool_browser_close";
pub const TOOL_BROWSER_CLICK: &str = "ollie_tool_browser_click";
pub const TOOL_BROWSER_FILL: &str = "ollie_tool_browser_fill";
pub const TOOL_BROWSER_PRESS_KEY: &str = "ollie_tool_browser_press_key";
pub const TOOL_BROWSER_SELECT_OPTION: &str = "ollie_tool_browser_select_option";
pub const TOOL_BROWSER_SCROLL: &str = "ollie_tool_browser_scroll";
pub const TOOL_BROWSER_WAIT_FOR: &str = "ollie_tool_browser_wait_for";
pub const TOOL_BROWSER_EVALUATE: &str = "ollie_tool_browser_evaluate";

// --- Computer-Use suite tools (14) ---
pub const TOOL_COMPUTER_PREFIX: &str = "ollie_tool_computer_";
pub const TOOL_COMPUTER_STATUS: &str = "ollie_tool_computer_status";
pub const TOOL_COMPUTER_WINDOWS: &str = "ollie_tool_computer_windows";
pub const TOOL_COMPUTER_SCREENSHOT: &str = "ollie_tool_computer_screenshot";
pub const TOOL_COMPUTER_CURSOR: &str = "ollie_tool_computer_cursor";
pub const TOOL_COMPUTER_SNAPSHOT: &str = "ollie_tool_computer_snapshot";
pub const TOOL_COMPUTER_OPEN_APP: &str = "ollie_tool_computer_open_app";
pub const TOOL_COMPUTER_FOCUS_WINDOW: &str = "ollie_tool_computer_focus_window";
pub const TOOL_COMPUTER_CLICK: &str = "ollie_tool_computer_click";
pub const TOOL_COMPUTER_MOVE_DRAG: &str = "ollie_tool_computer_move_drag";
pub const TOOL_COMPUTER_SCROLL: &str = "ollie_tool_computer_scroll";
pub const TOOL_COMPUTER_TYPE: &str = "ollie_tool_computer_type";
pub const TOOL_COMPUTER_KEY: &str = "ollie_tool_computer_key";
pub const TOOL_COMPUTER_WAIT: &str = "ollie_tool_computer_wait";
pub const TOOL_COMPUTER_BATCH: &str = "ollie_tool_computer_batch";

// --- External MCP tools ---
pub const MCP_LIST_TOOLS: &str = "ollie_mcp_list_tools";
pub const MCP_CALL_TOOL: &str = "ollie_mcp_call_tool";

/// All canonical built-in Ollie tools.
pub const ALL_BUILTIN_TOOLS: &[&str] = &[
    TOOL_LIST_FILES,
    TOOL_READ_FILE,
    TOOL_SEARCH_TEXT,
    TOOL_GIT_STATUS,
    TOOL_GIT_DIFF,
    TOOL_CREATE_FILE,
    TOOL_EDIT_FILE,
    TOOL_DELETE_FILE,
    TOOL_RUN_COMMAND,
    TOOL_UPDATE_PLAN,
    TOOL_PARALLEL_TASKS,
    TOOL_WEB_SEARCH,
    TOOL_WEB_FETCH,
    TOOL_LIST_PROTOTYPES,
    TOOL_READ_PROTOTYPE,
    TOOL_PUBLISH_PROTOTYPE,
    TOOL_PATCH_PROTOTYPE,
    TOOL_BROWSER_STATUS,
    TOOL_BROWSER_TABS,
    TOOL_BROWSER_SNAPSHOT,
    TOOL_BROWSER_SCREENSHOT,
    TOOL_BROWSER_CONSOLE_MESSAGES,
    TOOL_BROWSER_NAVIGATE,
    TOOL_BROWSER_TAB_NEW,
    TOOL_BROWSER_TAB_SELECT,
    TOOL_BROWSER_TAB_CLOSE,
    TOOL_BROWSER_CLOSE,
    TOOL_BROWSER_CLICK,
    TOOL_BROWSER_FILL,
    TOOL_BROWSER_PRESS_KEY,
    TOOL_BROWSER_SELECT_OPTION,
    TOOL_BROWSER_SCROLL,
    TOOL_BROWSER_WAIT_FOR,
    TOOL_BROWSER_EVALUATE,
    TOOL_COMPUTER_STATUS,
    TOOL_COMPUTER_WINDOWS,
    TOOL_COMPUTER_SCREENSHOT,
    TOOL_COMPUTER_CURSOR,
    TOOL_COMPUTER_SNAPSHOT,
    TOOL_COMPUTER_OPEN_APP,
    TOOL_COMPUTER_FOCUS_WINDOW,
    TOOL_COMPUTER_CLICK,
    TOOL_COMPUTER_MOVE_DRAG,
    TOOL_COMPUTER_SCROLL,
    TOOL_COMPUTER_TYPE,
    TOOL_COMPUTER_KEY,
    TOOL_COMPUTER_WAIT,
    TOOL_COMPUTER_BATCH,
];

/// All canonical external MCP meta-tools exposed to Ollie's built-in agent.
pub const ALL_EXTERNAL_MCP_TOOLS: &[&str] = &[MCP_LIST_TOOLS, MCP_CALL_TOOL];

pub fn is_builtin_mcp_server_id(id: &str) -> bool {
    id.eq_ignore_ascii_case(BUILTIN_BROWSER_MCP_ID)
        || id.eq_ignore_ascii_case(BUILTIN_COMPUTER_MCP_ID)
        || id.eq_ignore_ascii_case(BUILTIN_PROTOTYPE_MCP_ID)
}

fn strip_prefix_ignore_ascii_case<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let prefix_bytes = prefix.as_bytes();
    if s.len() >= prefix_bytes.len()
        && s.is_char_boundary(prefix_bytes.len())
        && s.as_bytes()[..prefix_bytes.len()].eq_ignore_ascii_case(prefix_bytes)
    {
        Some(&s[prefix_bytes.len()..])
    } else {
        None
    }
}

/// Prefix a user-configured external MCP server ID with `ollie_mcp_` for external CLI injection
/// (idempotent when the ID already begins with `ollie_mcp_`).
pub fn format_external_mcp_server_id(raw_id: &str) -> String {
    let trimmed = raw_id.trim();
    if let Some(rest) = strip_prefix_ignore_ascii_case(trimmed, OLLIE_MCP_PREFIX) {
        format!("{OLLIE_MCP_PREFIX}{rest}")
    } else {
        format!("{OLLIE_MCP_PREFIX}{trimmed}")
    }
}

pub fn is_ollie_builtin_tool(name: &str) -> bool {
    name.starts_with(OLLIE_TOOL_PREFIX)
}

pub fn is_ollie_mcp_tool(name: &str) -> bool {
    name.starts_with(OLLIE_MCP_PREFIX)
}

pub fn is_legacy_read_tool(name: &str) -> bool {
    matches!(name, TOOL_LIST_FILES | TOOL_READ_FILE)
}

pub fn is_workspace_read_tool(name: &str) -> bool {
    matches!(
        name,
        TOOL_LIST_FILES | TOOL_READ_FILE | TOOL_SEARCH_TEXT | TOOL_GIT_STATUS | TOOL_GIT_DIFF
    )
}

pub fn is_workspace_action_tool(name: &str) -> bool {
    matches!(
        name,
        TOOL_CREATE_FILE | TOOL_EDIT_FILE | TOOL_DELETE_FILE | TOOL_RUN_COMMAND
    )
}

pub fn is_workspace_tool(name: &str) -> bool {
    is_workspace_read_tool(name) || is_workspace_action_tool(name)
}

pub fn is_web_tool(name: &str) -> bool {
    matches!(name, TOOL_WEB_SEARCH | TOOL_WEB_FETCH)
}

pub fn is_browser_tool(name: &str) -> bool {
    name.starts_with(TOOL_BROWSER_PREFIX)
}

pub fn is_computer_tool(name: &str) -> bool {
    name.starts_with(TOOL_COMPUTER_PREFIX)
}

pub fn is_prototype_tool(name: &str) -> bool {
    matches!(
        name,
        TOOL_LIST_PROTOTYPES | TOOL_READ_PROTOTYPE | TOOL_PUBLISH_PROTOTYPE | TOOL_PATCH_PROTOTYPE
    )
}

pub fn is_prototype_write_tool(name: &str) -> bool {
    matches!(name, TOOL_PUBLISH_PROTOTYPE | TOOL_PATCH_PROTOTYPE)
}

pub fn is_mcp_meta_tool(name: &str) -> bool {
    matches!(name, MCP_LIST_TOOLS | MCP_CALL_TOOL)
}

pub fn is_visual_text_observation_tool(name: &str) -> bool {
    matches!(
        name,
        TOOL_COMPUTER_SNAPSHOT
            | TOOL_COMPUTER_WINDOWS
            | TOOL_COMPUTER_STATUS
            | TOOL_COMPUTER_CURSOR
            | TOOL_BROWSER_SNAPSHOT
            | TOOL_BROWSER_TABS
            | "ollie_tool_browser_elements"
    )
}

/// Canonicalize a computer tool name (supporting both current `ollie_tool_computer_*`
/// and legacy `computer_*` persisted in historical turns, with optional CLI server wrappers).
pub fn canonical_computer_tool_name(raw: &str) -> Option<&'static str> {
    let stripped = strip_builtin_server_wrapper(raw, BUILTIN_COMPUTER_MCP_ID).unwrap_or(raw);
    let bare = stripped
        .strip_prefix(OLLIE_TOOL_PREFIX)
        .unwrap_or(stripped);
    match bare {
        "computer_status" => Some(TOOL_COMPUTER_STATUS),
        "computer_windows" => Some(TOOL_COMPUTER_WINDOWS),
        "computer_screenshot" => Some(TOOL_COMPUTER_SCREENSHOT),
        "computer_cursor" => Some(TOOL_COMPUTER_CURSOR),
        "computer_snapshot" => Some(TOOL_COMPUTER_SNAPSHOT),
        "computer_open_app" => Some(TOOL_COMPUTER_OPEN_APP),
        "computer_focus_window" => Some(TOOL_COMPUTER_FOCUS_WINDOW),
        "computer_click" => Some(TOOL_COMPUTER_CLICK),
        "computer_move_drag" => Some(TOOL_COMPUTER_MOVE_DRAG),
        "computer_scroll" => Some(TOOL_COMPUTER_SCROLL),
        "computer_type" => Some(TOOL_COMPUTER_TYPE),
        "computer_key" => Some(TOOL_COMPUTER_KEY),
        "computer_wait" => Some(TOOL_COMPUTER_WAIT),
        "computer_batch" => Some(TOOL_COMPUTER_BATCH),
        _ => None,
    }
}

fn strip_builtin_server_wrapper<'a>(raw: &'a str, server_id: &str) -> Option<&'a str> {
    let without_mcp = raw.strip_prefix("mcp__").unwrap_or(raw);
    let rest = strip_prefix_ignore_ascii_case(without_mcp, server_id)?;
    if let Some(after) = rest.strip_prefix("__") {
        return (!after.is_empty()).then_some(after);
    }
    for sep in ['.', ':', '/'] {
        if let Some(after) = rest.strip_prefix(sep) {
            return (!after.is_empty()).then_some(after);
        }
    }
    None
}

/// Normalize tool names emitted by external CLI agents ONLY when they belong to
/// Ollie's built-in suites (`ollie_browser`, `ollie_computer`, `ollie_prototype`)
/// or Ollie-injected external MCP servers (`ollie_mcp_*`).
///
/// Native built-in tools of Codex, Claude Code, Antigravity, DSH, and any non-Ollie
/// MCP servers are returned unchanged.
pub fn normalize_cli_ollie_tool_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return raw.to_string();
    }

    for builtin_server in [
        BUILTIN_BROWSER_MCP_ID,
        BUILTIN_COMPUTER_MCP_ID,
        BUILTIN_PROTOTYPE_MCP_ID,
    ] {
        if let Some(tool) = strip_builtin_server_wrapper(trimmed, builtin_server) {
            if tool.starts_with(OLLIE_TOOL_PREFIX) {
                return tool.to_string();
            }
            return format!("{OLLIE_TOOL_PREFIX}{tool}");
        }
    }

    let without_mcp = trimmed.strip_prefix("mcp__").unwrap_or(trimmed);
    if let Some(rest) = strip_prefix_ignore_ascii_case(without_mcp, OLLIE_MCP_PREFIX) {
        if !rest.is_empty() {
            let canonical_head = format!("{OLLIE_MCP_PREFIX}{rest}");
            if let Some((server, tool)) = canonical_head.split_once("__") {
                if !tool.is_empty() {
                    return format!("{server}__{tool}");
                }
            }
            for sep in ['.', ':', '/'] {
                if let Some((server, tool)) = canonical_head.split_once(sep) {
                    if !tool.is_empty() {
                        return format!("{server}__{tool}");
                    }
                }
            }
            return canonical_head;
        }
    }

    raw.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_builtin_and_external_mcp_tool_enforces_prefix_contract() {
        for name in ALL_BUILTIN_TOOLS {
            assert!(
                name.starts_with(OLLIE_TOOL_PREFIX),
                "built-in tool must start with {OLLIE_TOOL_PREFIX}: {name}"
            );
        }
        for name in ALL_EXTERNAL_MCP_TOOLS {
            assert!(
                name.starts_with(OLLIE_MCP_PREFIX),
                "external MCP tool must start with {OLLIE_MCP_PREFIX}: {name}"
            );
        }
    }

    #[test]
    fn format_external_mcp_server_id_is_idempotent() {
        assert_eq!(format_external_mcp_server_id("github"), "ollie_mcp_github");
        assert_eq!(
            format_external_mcp_server_id("ollie_mcp_github"),
            "ollie_mcp_github"
        );
        assert_eq!(
            format_external_mcp_server_id("OLLIE_MCP_linear"),
            "ollie_mcp_linear"
        );
    }

    #[test]
    fn normalize_cli_ollie_tool_name_normalizes_only_ollie_commands() {
        // Built-in Ollie suites across Claude, Codex, ACP formats -> ollie_tool_*
        assert_eq!(
            normalize_cli_ollie_tool_name("mcp__ollie_computer__ollie_tool_computer_click"),
            "ollie_tool_computer_click"
        );
        assert_eq!(
            normalize_cli_ollie_tool_name("ollie_computer.ollie_tool_computer_windows"),
            "ollie_tool_computer_windows"
        );
        assert_eq!(
            normalize_cli_ollie_tool_name("ollie_browser:ollie_tool_browser_navigate"),
            "ollie_tool_browser_navigate"
        );
        assert_eq!(
            normalize_cli_ollie_tool_name("ollie_prototype/ollie_tool_publish_prototype"),
            "ollie_tool_publish_prototype"
        );
        // Legacy unprefixed names from built-in Ollie suites also normalize cleanly
        assert_eq!(
            normalize_cli_ollie_tool_name("mcp__ollie_prototype__publish_prototype"),
            "ollie_tool_publish_prototype"
        );
        // External Ollie-injected MCP servers -> ollie_mcp_<server>__<tool>
        assert_eq!(
            normalize_cli_ollie_tool_name("mcp__ollie_mcp_github__list_issues"),
            "ollie_mcp_github__list_issues"
        );
        assert_eq!(
            normalize_cli_ollie_tool_name("ollie_mcp_github.list_issues"),
            "ollie_mcp_github__list_issues"
        );
        assert_eq!(
            normalize_cli_ollie_tool_name("ollie_mcp_github/list_issues"),
            "ollie_mcp_github__list_issues"
        );
        // Third-party CLI built-in tools remain completely untouched
        for native in [
            "Bash",
            "Read",
            "Edit",
            "commandExecution",
            "fileChange",
            "webSearch",
            "cua_run_code",
            "cua",
            "mcp__user_native_srv__query",
        ] {
            assert_eq!(normalize_cli_ollie_tool_name(native), native);
        }
    }

    #[test]
    fn canonical_computer_tool_name_supports_both_prefixed_and_legacy_records() {
        assert_eq!(
            canonical_computer_tool_name("ollie_tool_computer_click"),
            Some(TOOL_COMPUTER_CLICK)
        );
        assert_eq!(
            canonical_computer_tool_name("computer_click"),
            Some(TOOL_COMPUTER_CLICK)
        );
        assert_eq!(
            canonical_computer_tool_name("mcp__ollie_computer__ollie_tool_computer_type"),
            Some(TOOL_COMPUTER_TYPE)
        );
        assert_eq!(
            canonical_computer_tool_name("ollie_computer.computer_click"),
            Some(TOOL_COMPUTER_CLICK)
        );
        assert_eq!(canonical_computer_tool_name("external.computer_click"), None);
    }

    #[test]
    fn non_ascii_cjk_inputs_never_panic_on_utf8_boundaries() {
        assert_eq!(
            format_external_mcp_server_id("代码搜索工具"),
            "ollie_mcp_代码搜索工具"
        );
        assert_eq!(
            format_external_mcp_server_id("ollie_mcp_代码搜索工具"),
            "ollie_mcp_代码搜索工具"
        );
        assert_eq!(
            format_external_mcp_server_id("OLLIE_MCP_代码搜索工具"),
            "ollie_mcp_代码搜索工具"
        );
        assert_eq!(
            format_external_mcp_server_id("ollie_代码搜索工具"),
            "ollie_mcp_ollie_代码搜索工具"
        );

        assert_eq!(normalize_cli_ollie_tool_name("代码搜索工具"), "代码搜索工具");
        assert_eq!(
            normalize_cli_ollie_tool_name("mcp__代码搜索工具__run"),
            "mcp__代码搜索工具__run"
        );
        assert_eq!(
            normalize_cli_ollie_tool_name("ollie_代码搜索工具"),
            "ollie_代码搜索工具"
        );
        assert_eq!(
            normalize_cli_ollie_tool_name("mcp__ollie_代码搜索工具__查询"),
            "mcp__ollie_代码搜索工具__查询"
        );
        assert_eq!(
            normalize_cli_ollie_tool_name("mcp__ollie_mcp_代码搜索工具__查询"),
            "ollie_mcp_代码搜索工具__查询"
        );
        assert_eq!(
            normalize_cli_ollie_tool_name("OLLIE_MCP_代码工具.搜索"),
            "ollie_mcp_代码工具__搜索"
        );
        assert_eq!(canonical_computer_tool_name("代码搜索工具"), None);
        assert_eq!(canonical_computer_tool_name("mcp__代码搜索工具__run"), None);
        assert_eq!(canonical_computer_tool_name("ollie_代码搜索工具"), None);
    }
}
