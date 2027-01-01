//! Per-message external capabilities. Constructing a catalog is side-effect free:
//! no sockets, page queries, desktop input or subprocesses until the gate allows the call.
use super::{mcp, web, Call, INVALID, MAX_RESULT, TRUNCATED};
use crate::{
    chrome::BrowserBinding, OllieEngine, BUILTIN_BROWSER_MCP_ID, BUILTIN_COMPUTER_MCP_ID,
    BUILTIN_PROTOTYPE_MCP_ID,
};
use ollie_agents::{protocol::ApprovalPrompt, ResolvedMcpServer};
use ollie_core::{
    is_browser_tool, is_computer_tool, AgentExecutionMode as Mode, BrowserUseSettings,
    BuiltinToolGrant as Grant, ComputerUseSettings, LlmModel, OllieError, OllieResult,
    ThreadComputerScope, MCP_CALL_TOOL, MCP_LIST_TOOLS, TOOL_BROWSER_CLOSE, TOOL_BROWSER_EVALUATE,
    TOOL_BROWSER_NAVIGATE, TOOL_BROWSER_STATUS, TOOL_BROWSER_TAB_CLOSE, TOOL_BROWSER_TAB_NEW,
    TOOL_BROWSER_TAB_SELECT, TOOL_COMPUTER_BATCH, TOOL_COMPUTER_SNAPSHOT, TOOL_COMPUTER_WINDOWS,
    TOOL_PARALLEL_TASKS, TOOL_WEB_FETCH, TOOL_WEB_SEARCH,
};
use ollie_mcp::{BrowserToolSuite, ContentBlock, ToolCallOutput, ToolRegistry};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

const CHANGED: &str =
    "工具配置或目标已变更，请重新授权。 / Tool or target changed. Review access again.";
const MAX_SCREEN: usize = 4 * 1024 * 1024;

pub(crate) struct External {
    engine: Arc<OllieEngine>,
    registry: ToolRegistry,
    last_windows: parking_lot::Mutex<Option<u64>>,
    definitions: Vec<Value>,
    pub(super) web: web::Web,
    browser: Option<Browser>,
    computer: Option<(ComputerUseSettings, ThreadComputerScope)>,
    servers: Vec<ResolvedMcpServer>,
    remote_ssh: Option<ollie_core::SshBinding>,
    mode: Mode,
    vision: bool,
}

struct Browser {
    config: BrowserUseSettings,
    binding: BrowserBinding,
    target: String,
    manager: Arc<ollie_browser::BrowserManager>,
}

fn validate_schema_args<'a>(
    name: &str,
    schema: &Value,
    args: &'a Value,
) -> Result<&'a serde_json::Map<String, Value>, String> {
    let mut allowed: Vec<&str> = schema["properties"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(k, _)| k.as_str())
        .collect();
    allowed.sort_unstable();
    let allowed_hint = if allowed.is_empty() {
        String::new()
    } else {
        format!(" Allowed keys: {}.", allowed.join(", "))
    };
    let Some(fields) = args.as_object() else {
        return Err(format!(
            "{INVALID} Arguments for {name} must be a JSON object.{allowed_hint}"
        ));
    };
    let missing: Vec<&str> = schema["required"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|k| !fields.contains_key(*k))
        .collect();
    if !missing.is_empty() {
        return Err(format!(
            "{INVALID} Missing required argument(s) for {name}: {}.{allowed_hint}",
            missing.join(", ")
        ));
    }
    if schema["additionalProperties"] == false {
        let mut unexpected: Vec<String> = fields
            .keys()
            .filter(|k| schema["properties"].get(*k).is_none())
            .take(4)
            .map(|k| {
                if !k.is_empty()
                    && k.len() <= 40
                    && k.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                {
                    k.clone()
                } else {
                    "<invalid-key>".to_string()
                }
            })
            .collect();
        if !unexpected.is_empty() {
            unexpected.sort();
            return Err(format!(
                "{INVALID} Unexpected argument(s) for {name}: {}.{allowed_hint}",
                unexpected.join(", ")
            ));
        }
    }
    Ok(fields)
}

fn check_navigation(name: &str, args: &Value) -> Result<(), String> {
    if name != TOOL_BROWSER_NAVIGATE && name != TOOL_BROWSER_TAB_NEW {
        return Ok(());
    }
    let fields = args.as_object().ok_or(INVALID)?;
    if fields.is_empty() && name == TOOL_BROWSER_TAB_NEW {
        return Ok(());
    }
    if fields.len() != 1 {
        return Err(INVALID.into());
    }
    if name == TOOL_BROWSER_NAVIGATE
        && matches!(args["action"].as_str(), Some("back" | "forward" | "reload"))
    {
        return Ok(());
    }
    let raw = args["url"].as_str().ok_or(INVALID)?;
    if raw == "about:blank" {
        return Ok(());
    }
    let url = url::Url::parse(raw).map_err(|_| INVALID)?;
    if !(raw.starts_with("https://") || raw.starts_with("http://"))
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || raw.chars().any(char::is_control)
    {
        return Err("Use an HTTP or HTTPS page without embedded credentials.".into());
    }
    Ok(())
}

pub(super) struct Action {
    pub category: Grant,
    pub name: String,
    pub arguments: Value,
    pub target: String,
}

pub(super) struct ResultData {
    pub text: String,
    pub ok: bool,
    pub receipt: Option<String>,
    pub image: Option<String>,
}

fn servers(
    paths: &ollie_core::OlliePaths,
    settings: &ollie_core::AppSettings,
    mode: Mode,
) -> Vec<ResolvedMcpServer> {
    crate::resolve_mcp_servers(paths, settings, mode)
        .into_iter()
        .filter(|s| {
            !s.id.eq_ignore_ascii_case(BUILTIN_BROWSER_MCP_ID)
                && !s.id.eq_ignore_ascii_case(BUILTIN_COMPUTER_MCP_ID)
                && !s.id.eq_ignore_ascii_case(BUILTIN_PROTOTYPE_MCP_ID)
                && s.id.len() <= 128
                && s.id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        })
        .collect()
}

fn mcp_definitions(servers: &[ResolvedMcpServer]) -> Vec<Value> {
    let ids: Vec<_> = servers.iter().map(|s| s.id.as_str()).collect();
    let id = json!({"type":"string","enum":ids});
    vec![
        json!({"type":"function","function":{
            "name":MCP_LIST_TOOLS,
            "description":"Start an enabled MCP server and list the names, descriptions and input schemas of its tools. Inspect them before calling one.",
            "parameters":{"type":"object","properties":{"server":id},"required":["server"],"additionalProperties":false}
        }}),
        json!({"type":"function","function":{
            "name":MCP_CALL_TOOL,
            "description":"Call one tool by its exact name on an enabled MCP server. Use arguments matching its listed input schema. Each call starts a fresh session.",
            "parameters":{"type":"object","properties":{"server":id,"tool":{"type":"string"},"arguments":{"type":"object","additionalProperties":true}},
                "required":["server","tool","arguments"],"additionalProperties":false}
        }}),
    ]
}

impl External {
    pub(crate) fn prepare(
        engine: &Arc<OllieEngine>,
        thread: &str,
        grants: &[Grant],
        auto_tools: bool,
        mode: Mode,
        model: &LlmModel,
        remote_ssh: Option<&ollie_core::SshBinding>,
    ) -> OllieResult<Option<Self>> {
        let unavailable = || {
            OllieError::PermissionDenied(
            "所选工具不可用，请检查模型、桌面工具开关和执行权限。 / Check the model, tool settings and execution mode.".into())
        };
        if remote_ssh.is_some()
            && (grants.contains(&Grant::Browser) || grants.contains(&Grant::Computer))
        {
            return Err(OllieError::PermissionDenied(
                "SSH 项目不支持本机浏览器与电脑控制工具。 / Browser and computer control are unavailable for SSH projects.".into(),
            ));
        }
        let auto_web = auto_tools && model.tools;
        let auto_browser = auto_tools && remote_ssh.is_none();
        let auto_computer = auto_tools && remote_ssh.is_none();
        if !grants.is_empty()
            && (!model.tools || (mode == Mode::Plan && grants.iter().any(|g| *g != Grant::Web)))
        {
            return Err(unavailable());
        }
        let settings = engine.store.get_settings()?;
        let web_enabled = grants.contains(&Grant::Web) || auto_web;
        let explicit_browser = grants.contains(&Grant::Browser);
        let explicit_computer = grants.contains(&Grant::Computer);
        let computer = if explicit_computer {
            if !settings.computer_use.enabled {
                return Err(unavailable());
            }
            let scope = engine.get_thread_computer_scope(thread);
            if scope == ThreadComputerScope::Paused {
                return Err(unavailable());
            }
            Some((settings.computer_use.clone(), scope))
        } else if auto_computer
            && model.tools
            && mode != Mode::Plan
            && settings.computer_use.enabled
        {
            let scope = engine.get_thread_computer_scope(thread);
            (scope != ThreadComputerScope::Paused).then(|| (settings.computer_use.clone(), scope))
        } else {
            None
        };
        let browser_spec = if explicit_browser {
            if !settings.browser_use.enabled {
                return Err(unavailable());
            }
            Some(
                engine
                    .chrome
                    .lock()
                    .builtin_browser(&engine.paths, &settings.browser_use)
                    .ok_or_else(|| {
                        OllieError::PermissionDenied(
                    "请先重新连接 Chrome 或选择标签页。 / Reconnect Chrome or choose a tab.".into())
                    })?,
            )
        } else if auto_browser
            && model.tools
            && mode != Mode::Plan
            && settings.browser_use.enabled
        {
            engine
                .chrome
                .lock()
                .builtin_browser(&engine.paths, &settings.browser_use)
        } else {
            None
        };
        if grants.is_empty() && !web_enabled && browser_spec.is_none() && computer.is_none() {
            return Ok(None);
        }
        let mut registry = ToolRegistry::new();
        let mut definitions = Vec::new();
        if grants.contains(&Grant::Parallel) {
            definitions.push(super::parallel::definition());
        }
        let web = if web_enabled {
            definitions.extend(web::definitions());
            web::Web::new(engine.get_llm_config()?.search_fallback)
        } else {
            web::Web::default()
        };
        let browser = if let Some((binding, manager, target)) = browser_spec {
            let manager = Arc::new(manager.web_only());
            registry.register_suite(Box::new(BrowserToolSuite::new(manager.clone())));
            Some(Browser {
                config: settings.browser_use.clone(),
                binding,
                target,
                manager,
            })
        } else {
            None
        };
        if let Some((_, ref scope)) = computer {
            registry.register_suite(Box::new(
                engine.computer.builtin_suite(thread, scope.clone()),
            ));
        }
        for spec in registry.list_specs() {
            // No unbounded script execution or batches behind a single confirmation.
            if matches!(
                spec.name.as_str(),
                TOOL_BROWSER_EVALUATE
                    | TOOL_COMPUTER_BATCH
                    | TOOL_BROWSER_CLOSE
                    | TOOL_BROWSER_TAB_CLOSE
                    | TOOL_BROWSER_STATUS
            ) || (!model.vision && spec.name.ends_with("_screenshot"))
            {
                continue;
            }
            let mut schema = spec.input_schema;
            schema["additionalProperties"] = json!(false);
            if !model.vision && schema["properties"]["capture_after"].is_object() {
                schema["properties"]["capture_after"]["enum"] = json!(["none", "snapshot"]);
            }
            let description = if spec.name == TOOL_BROWSER_TAB_SELECT {
                schema = json!({"type":"object","properties":{"target_id":{"type":"string","minLength":1}},"required":["target_id"],"additionalProperties":false});
                "Select a web page using the complete target_id from ollie_tool_browser_tabs. Never guess an index or prefix."
            } else if spec.name == TOOL_COMPUTER_WINDOWS {
                "List visible windows once, preferably filtered by app. If the app is known, call ollie_tool_computer_open_app directly. After a failed action read the target window, not the whole desktop."
            } else if spec.name == TOOL_COMPUTER_SNAPSHOT {
                "Inspect the target window's accessibility tree. Pass complete, fresh element refs to ollie_tool_computer_click, ollie_tool_computer_type or ollie_tool_computer_scroll, one action at a time."
            } else {
                &spec.description
            };
            definitions.push(json!({"type":"function","function":{
                "name":spec.name,"description":description,"parameters":schema
            }}));
        }
        let servers = if grants.contains(&Grant::Mcp) {
            let servers = if let Some(ssh) = remote_ssh {
                engine.check_remote_mcp(&ssh.mcp_servers)?;
                ssh.mcp_servers
                    .iter()
                    .map(|server| ResolvedMcpServer {
                        id: server.id.clone(),
                        command: server.command.clone(),
                        url: None,
                        args: server.args.clone(),
                        env: Default::default(),
                    })
                    .collect()
            } else {
                servers(&engine.paths, &settings, mode)
            };
            if servers.is_empty() {
                return Err(unavailable());
            }
            definitions.extend(mcp_definitions(&servers));
            servers
        } else {
            Vec::new()
        };
        Ok(Some(Self {
            engine: Arc::clone(engine),
            registry,
            definitions,
            web,
            browser,
            computer,
            servers,
            remote_ssh: remote_ssh.cloned(),
            mode,
            vision: model.vision,
            last_windows: Default::default(),
        }))
    }

    pub(crate) fn is_remote_mcp(&self) -> bool {
        self.remote_ssh.is_some() && !self.servers.is_empty()
    }

    pub(crate) fn uses_computer(&self) -> bool {
        self.computer.is_some()
    }

    pub(in crate::llm::runner) async fn release(&self) {
        if let Some(browser) = &self.browser {
            let manager = Arc::clone(&browser.manager);
            // A pending attach must finish to recover the session id. If Chrome
            // is slow, finish detaching in the background even after Stop.
            let cleanup = tokio::spawn(async move { manager.release_session().await });
            let _ = tokio::time::timeout(Duration::from_secs(3), cleanup).await;
        }
    }

    pub(in crate::llm::runner) fn definitions(&self) -> impl Iterator<Item = &Value> {
        let paused = self.web.paused();
        self.definitions
            .iter()
            .filter(move |d| !paused || d["function"]["name"] != TOOL_WEB_SEARCH)
    }

    pub(in crate::llm::runner) fn permits(&self, name: &str) -> bool {
        self.definitions
            .iter()
            .any(|d| d["function"]["name"] == name)
    }

    fn server(&self, args: &Value) -> Result<&ResolvedMcpServer, String> {
        self.servers
            .iter()
            .find(|s| args["server"].as_str() == Some(&s.id))
            .ok_or_else(|| INVALID.into())
    }

    pub(super) fn action(&self, call: &Call, model_id: &str) -> Result<Action, String> {
        let name = call.name.as_str();
        let spec = self
            .definitions
            .iter()
            .find(|s| s["function"]["name"] == name)
            .ok_or(INVALID)?;
        let schema = &spec["function"]["parameters"];
        let args: Value = serde_json::from_str(&call.arguments)
            .map_err(|_| format!("{INVALID} Arguments for {name} must be valid JSON."))?;
        let _fields = validate_schema_args(name, schema, &args)?;
        let (category, target) = match name {
            TOOL_PARALLEL_TASKS => {
                let count = super::parallel::tasks(&args)?.len();
                (Grant::Parallel, format!("{model_id} × {count}"))
            }
            TOOL_WEB_SEARCH | TOOL_WEB_FETCH => (Grant::Web, self.web.target(name, &args)?),
            MCP_LIST_TOOLS | MCP_CALL_TOOL => {
                let server = self.server(&args)?;
                if name == MCP_CALL_TOOL
                    && (!args["arguments"].is_object()
                        || args["tool"].as_str().is_none_or(|t| {
                            t.is_empty() || t.len() > 128 || t.chars().any(char::is_control)
                        }))
                {
                    return Err(INVALID.into());
                }
                (Grant::Mcp, format!("MCP · {}", server.id))
            }
            s if is_browser_tool(s) => {
                check_navigation(s, &args)?;
                if s == TOOL_BROWSER_TAB_SELECT
                    && args["target_id"].as_str().is_none_or(|id| {
                        id.is_empty() || id.trim() != id || id.chars().any(char::is_control)
                    })
                {
                    return Err(INVALID.into());
                }
                (
                    Grant::Browser,
                    self.browser.as_ref().ok_or(INVALID)?.target.clone(),
                )
            }
            s if is_computer_tool(s) => {
                if !self.vision
                    && ["capture_after", "captureAfter"].iter().any(|k| {
                        args[*k]
                            .as_str()
                            .is_some_and(|v| !matches!(v.trim(), "none" | "snapshot"))
                    })
                {
                    return Err(format!(
                        "{INVALID} This model does not support images; set capture_after to \"none\" or \"snapshot\"."
                    ));
                }
                let scope = &self.computer.as_ref().ok_or(INVALID)?.1;
                let target = match scope {
                    ThreadComputerScope::FullDesktop => "Full desktop".into(),
                    ThreadComputerScope::LockedWindow {
                        app_name,
                        title,
                        window_id,
                        ..
                    } => format!("{app_name} · {title} (#{window_id})"),
                    ThreadComputerScope::LockedApp { app_name } => app_name.clone(),
                    ThreadComputerScope::Paused => return Err(CHANGED.into()),
                };
                (Grant::Computer, target)
            }
            _ => return Err(INVALID.into()),
        };
        Ok(Action {
            category,
            name: name.to_owned(),
            arguments: args,
            target,
        })
    }

    fn recheck(&self, action: &Action, thread: &str) -> Result<(), String> {
        let settings = self.engine.store.get_settings().map_err(|_| CHANGED)?;
        let current = match action.category {
            Grant::Web | Grant::Parallel => true,
            Grant::Browser => self.browser.as_ref().is_some_and(|b| {
                settings.browser_use == b.config && b.binding.current(&self.engine.chrome.lock())
            }),
            Grant::Computer => self.computer.as_ref().is_some_and(|(cfg, scope)| {
                settings.computer_use == *cfg
                    && self.engine.get_thread_computer_scope(thread) == *scope
            }),
            Grant::Mcp => {
                let target_server = self.server(&action.arguments)?;
                if let Some(ssh) = &self.remote_ssh {
                    self.engine.check_remote_mcp(&ssh.mcp_servers).is_ok()
                        && ssh.mcp_servers.iter().any(|s| s.id == target_server.id)
                } else {
                    servers(&self.engine.paths, &settings, self.mode).contains(target_server)
                }
            }
        };
        if !current {
            return Err(CHANGED.into());
        }
        Ok(())
    }

    pub(super) async fn run(
        &self,
        action: Action,
        session: &super::Session<'_>,
        prompt: &ApprovalPrompt,
    ) -> Result<ResultData, String> {
        let cancel = session.cancel;
        self.recheck(&action, &session.request.thread_id)?;
        if cancel.is_cancelled() {
            return Err(super::CANCELLED.into());
        }
        let args = &action.arguments;
        let (text, ok) = match action.category {
            Grant::Parallel => return Err(INVALID.into()), // Handled by the turn runner.
            Grant::Web => {
                return self
                    .web
                    .run(&action.name, args, cancel, |fallback| async move {
                        // A search can take 20s or need a keychain prompt. Recheck
                        // steering, the grant and the exact approved generation.
                        session.check_approval(prompt).await?;
                        let key = self
                            .engine
                            .search_fallback_key(fallback.clone())
                            .await
                            .map_err(|e| e.to_string())?;
                        session.check_approval(prompt).await?;
                        if self
                            .engine
                            .get_llm_config()
                            .map_err(|_| CHANGED)?
                            .search_fallback
                            != Some(fallback)
                        {
                            return Err(CHANGED.into());
                        }
                        Ok(key)
                    })
                    .await;
            }
            Grant::Mcp => {
                let empty = json!({});
                mcp::run(
                    self.server(args)?,
                    &session.request.workspace_root,
                    args["tool"].as_str(),
                    args.get("arguments").unwrap_or(&empty),
                    cancel,
                )
                .await?
            }
            Grant::Browser | Grant::Computer => {
                let future = async {
                    if action.name == TOOL_BROWSER_TAB_SELECT {
                        let browser = self.browser.as_ref().ok_or(INVALID)?;
                        let id = action.arguments["target_id"].as_str().ok_or(INVALID)?;
                        return Ok(match browser.manager.tab_select_exact(id).await {
                            Ok(tab) => ToolCallOutput::json(&json!(tab)),
                            Err(_) => ToolCallOutput::error(
                                "Tab unavailable. Use ollie_tool_browser_tabs and select an exact target ID.",
                            ),
                        });
                    }
                    self.registry
                        .call_tool(&action.name, action.arguments, self.mode)
                        .await
                        .map_err(|_| INVALID)
                };
                let result = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return Err(super::CANCELLED.into()),
                    result = tokio::time::timeout(Duration::from_secs(60),future) =>
                        result.map_err(|_|"Tool timeout. Verify current state before retrying.")?.map_err(|_| INVALID)?,
                };
                if action.category == Grant::Computer {
                    let mut result = result;
                    let receipt = computer_receipt(&action.name, &mut result, &self.last_windows);
                    let mut data = suite_result(result, self.vision);
                    data.receipt = Some(receipt);
                    return Ok(data);
                }
                return Ok(suite_result(result, self.vision));
            }
        };
        Ok(ResultData {
            text,
            ok,
            receipt: None,
            image: None,
        })
    }
}

// Only stable action metadata goes into the persisted tool card. In
// particular, never copy the target title, typed text, tree, or raw error.
fn computer_receipt(
    name: &str,
    result: &mut ToolCallOutput,
    previous: &parking_lot::Mutex<Option<u64>>,
) -> String {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut fields = vec![if result.is_error { "failed" } else { "completed" }.to_owned()];
    let Some(ContentBlock::Text { text }) = result.content.first_mut() else {
        return fields.remove(0);
    };
    let Ok(mut data) = serde_json::from_str::<Value>(text) else {
        return fields.remove(0);
    };

    if name == TOOL_COMPUTER_WINDOWS {
        if let Some(windows) = data["windows"].as_array_mut() {
            // Always use fresh, authorized OS data. Compress identical lists
            // only after re-enumerating, never cache the authorization decision.
            let mut hash = DefaultHasher::new();
            text.hash(&mut hash);
            let digest = hash.finish();
            let repeat = previous.lock().replace(digest) == Some(digest);
            fields.push(format!("windows={}", windows.len()));
            for window in windows {
                if let Some(obj) = window.as_object_mut() {
                    obj.retain(|k, _| matches!(k.as_str(),
                        "windowId" | "appName" | "pid" | "isFocused" | "blockedReason")
                        || (!repeat && k == "title"));
                }
            }
            if repeat {
                data["hint"] = json!("Window list unchanged. Use ollie_tool_computer_open_app by name, or inspect a listed window by ID.");
            }
            *text = data.to_string();
        }
    } else {
        *previous.lock() = None;
    }

    if let Some(id) = [&data["targetWindowId"], &data["window"]["windowId"], &data["windowId"]]
        .into_iter().find_map(Value::as_u64)
    {
        fields.push(format!("window={id}"));
    }
    for key in ["driver", "code", "effect", "delivery", "route", "recoveredFrom", "captureCode", "committed", "axQuality"] {
        if let Some(value) = data[key].as_str().filter(|s| {
            !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
        }) {
            fields.push(format!("{key}={value}"));
        }
    }
    if let Some(focused) = data["isFocused"]
        .as_bool()
        .or_else(|| data["window"]["isFocused"].as_bool())
    {
        fields.push(format!("focused={focused}"));
    }
    for key in ["executed", "verified", "submitted", "raised", "windowReady", "treeChanged", "imageChanged", "appshot", "sessionReset", "safeToRetry"] {
        if let Some(value) = data[key].as_bool() {
            fields.push(format!("{key}={value}"));
        }
    }
    if let Some(streak) = data["unchangedStreak"].as_u64().filter(|n| *n >= 2) {
        fields.push(format!("unchangedStreak={streak}"));
    }
    if let Some(path) = data["screenshot"]["path"]
        .as_str()
        .or_else(|| data["path"].as_str())
        .and_then(safe_screenshot_receipt_path)
    {
        fields.push(format!("screenshot=\"{path}\""));
    }
    fields.join(" ")
}

fn safe_screenshot_receipt_path(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 512
        || trimmed
            .chars()
            .any(|c| c.is_control() || matches!(c, '"' | '\'' | '`'))
    {
        return None;
    }
    let path = std::path::Path::new(trimmed);
    let file_name = path.file_name()?.to_str()?;
    let parent_name = path.parent()?.file_name()?.to_str()?;
    if !parent_name.eq_ignore_ascii_case("screenshots") {
        return None;
    }
    let (stem, ext) = file_name.rsplit_once('.')?;
    if !matches!(ext.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg") {
        return None;
    }
    let rest = stem.strip_prefix("shot-")?;
    if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return None;
    }
    Some(trimmed)
}

fn suite_result(result: ToolCallOutput, vision: bool) -> ResultData {
    let mut output = ResultData {
        text: String::new(),
        ok: !result.is_error,
        receipt: None,
        image: None,
    };
    for block in result.content {
        match block {
            ContentBlock::Text { text } => {
                if !output.text.is_empty() {
                    output.text.push('\n');
                }
                output.text.push_str(&text);
            }
            ContentBlock::Image { data, mime_type }
                if vision
                    && !result.is_error
                    && data.len() <= MAX_SCREEN
                    && matches!(
                        mime_type.as_str(),
                        "image/jpeg" | "image/png" | "image/webp"
                    ) =>
            {
                output.image = Some(format!("data:{mime_type};base64,{data}"));
            }
            _ => output
                .text
                .push_str("\n[Image unavailable. Use a text snapshot.]"),
        }
    }
    if output.text.len() > MAX_RESULT {
        output.text.truncate(
            output
                .text
                .floor_char_boundary(MAX_RESULT - TRUNCATED.len()),
        );
        output.text.push_str(TRUNCATED);
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;
    use ollie_core::{TOOL_COMPUTER_FOCUS_WINDOW, TOOL_COMPUTER_SCREENSHOT, TOOL_COMPUTER_TYPE};

    #[test]
    fn computer_receipt_redacts_private_content_and_compacts_only_unchanged_lists() {
        let previous = Default::default();
        let mut result = ToolCallOutput::error(json!({
            "driver":"cua","code":"target_occluded","error":"private",
            "targetWindowTitle":"private","targetWindowId":12,"text":"private",
            "sessionReset":false,"verified":false,"route":"bad: private"
        }).to_string());
        let receipt = computer_receipt(TOOL_COMPUTER_TYPE, &mut result, &previous);
        assert_eq!(receipt, "failed window=12 driver=cua code=target_occluded verified=false sessionReset=false");
        let list = ToolCallOutput::json(&json!({"windows":[{"windowId":12,"title":"private","appName":"Note"}]}));
        for repeated in [false,true] {
            let mut copy = list.clone();
            let receipt = computer_receipt(TOOL_COMPUTER_WINDOWS, &mut copy, &previous);
            assert_eq!(receipt, "completed windows=1");
            let text = suite_result(copy, false).text;
            assert_eq!(text.contains("private"), !repeated);
            assert!(text.contains("windowId"));
        }

        let mut shot = ToolCallOutput::text(
            json!({
                "driver": "cua",
                "targetWindowId": 42,
                "isFocused": false,
                "imageChanged": false,
                "unchangedStreak": 3,
                "screenshot": {
                    "width": 1280,
                    "height": 700,
                    "path": "/Users/test/.ollie/computer/screenshots/shot-1700000000000-abcd1234.png"
                }
            })
            .to_string(),
        );
        let receipt = computer_receipt(TOOL_COMPUTER_SCREENSHOT, &mut shot, &previous);
        assert!(receipt.contains("focused=false"), "receipt: {receipt}");
        assert!(receipt.contains("unchangedStreak=3"), "receipt: {receipt}");
        assert!(
            receipt.contains(
                "screenshot=\"/Users/test/.ollie/computer/screenshots/shot-1700000000000-abcd1234.png\""
            ),
            "receipt: {receipt}"
        );

        // Untrusted paths outside screenshots/shot-*.{png,jpg} are never leaked into receipts.
        let mut unsafe_shot = ToolCallOutput::text(
            json!({
                "driver": "cua",
                "targetWindowId": 42,
                "screenshot": { "path": "/Users/test/.ssh/id_rsa" }
            })
            .to_string(),
        );
        let receipt = computer_receipt(TOOL_COMPUTER_SCREENSHOT, &mut unsafe_shot, &previous);
        assert!(!receipt.contains("screenshot="), "receipt: {receipt}");
    }

    #[test]
    fn browser_destinations_require_explicit_page_or_history_action() {
        for url in [
            "file:///private/location",
            "javascript:void(0)",
            "data:text/plain,hello",
            "about:config",
            "https://user:pass@example.org/",
            "chrome://version",
        ] {
            for name in [TOOL_BROWSER_TAB_NEW, TOOL_BROWSER_NAVIGATE] {
                assert!(check_navigation(name, &json!({"url":url})).is_err());
            }
        }
        assert!(check_navigation(
            TOOL_BROWSER_NAVIGATE,
            &json!({"action":"back","url":"https://example.org/"})
        )
        .is_err());
        assert!(check_navigation(TOOL_BROWSER_TAB_NEW, &json!({})).is_ok());
        assert!(check_navigation(TOOL_BROWSER_NAVIGATE, &json!({"action":"reload"})).is_ok());
        assert!(check_navigation(
            TOOL_BROWSER_NAVIGATE,
            &json!({"url":"http://localhost:8080/docs"})
        )
        .is_ok());
    }

    #[test]
    fn screen_and_text_are_bounded_and_only_vision_models_receive_images() {
        let output = ToolCallOutput::with_image("screenshot", "cGl4ZWw=", "image/png");
        assert!(suite_result(output.clone(), false).image.is_none());
        let result = suite_result(output, true);
        assert_eq!(
            result.image.as_deref(),
            Some("data:image/png;base64,cGl4ZWw=")
        );
        assert!(!result.text.contains("cGl4ZWw="));
        let huge =
            ToolCallOutput::with_image("字".repeat(10000), "x".repeat(MAX_SCREEN + 1), "image/png");
        let result = suite_result(huge, true);
        assert!(result.image.is_none());
        assert!(result.text.len() <= MAX_RESULT && result.text.ends_with(TRUNCATED));
    }

    #[test]
    fn schema_validation_reports_missing_and_unexpected_keys_without_echoing_unsafe_names() {
        let schema = json!({
            "type": "object",
            "properties": {
                "window_id": {"type": "integer"},
                "app": {"type": "string"}
            },
            "required": ["app"],
            "additionalProperties": false
        });
        let missing = validate_schema_args(TOOL_COMPUTER_FOCUS_WINDOW, &schema, &json!({})).unwrap_err();
        assert!(missing.starts_with(INVALID));
        assert!(missing.contains("Missing required argument(s) for ollie_tool_computer_focus_window: app."));
        assert!(missing.contains("Allowed keys: app, window_id."));

        let unexpected = validate_schema_args(
            TOOL_COMPUTER_FOCUS_WINDOW,
            &schema,
            &json!({"app": "Feishu", "windowId": 12}),
        )
        .unwrap_err();
        assert!(unexpected.starts_with(INVALID));
        assert!(unexpected.contains("Unexpected argument(s) for ollie_tool_computer_focus_window: windowId."));
        assert!(unexpected.contains("Allowed keys: app, window_id."));

        let unsafe_key = validate_schema_args(
            TOOL_COMPUTER_FOCUS_WINDOW,
            &schema,
            &json!({"app": "Feishu", "secret token with spaces": 1}),
        )
        .unwrap_err();
        assert!(unsafe_key.contains("<invalid-key>"));
        assert!(!unsafe_key.contains("secret token"));
    }
}
