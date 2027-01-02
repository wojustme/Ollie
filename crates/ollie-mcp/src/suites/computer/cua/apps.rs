use super::*;
use ollie_computer::{normalize_app_identifier, SafetyGuard};

// Native compatibility can select an existing window. Only the embedded Cua
// transport has access to the installed-app inventory and launch operation.
pub(in crate::suites::computer) struct OpenApp {
    pub(in crate::suites::computer) manager: Arc<ComputerManager>,
    pub(in crate::suites::computer) provider: Arc<dyn ComputerLeaseProvider>,
}

#[async_trait]
impl McpTool for OpenApp {
    fn spec(&self) -> ToolSpec {
        let mut props = serde_json::Map::new();
        props.insert("app".into(), json!({"type":"string","minLength":1,"maxLength":128,"description":"Exact application name. No path, URL or arguments."}));
        ToolSpec {
            name: TOOL_COMPUTER_OPEN_APP.into(),
            description: "Launch, restore, or activate an installed application by exact application name (e.g. 飞书).".into(),
            input_schema: json!({"type":"object","properties":merge_post_capture_props(props),"required":["app"],"additionalProperties":false}),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let post = match parse_post_capture(&args) {
            Ok(p) => p,
            Err(e) => return e,
        };
        let run = async {
            let (ctx, lease) = self
                .provider
                .acquire_interactive(TOOL_COMPUTER_OPEN_APP)
                .await?;
            let prev_pid = read_frontmost_pid(&self.manager).await;
            let raw_name = args["app"].as_str().unwrap_or("").trim().to_string();
            let app = requested(&args, &self.manager, &ctx.scope)?;
            let mut target = find(&self.manager, &ctx.scope, &app, None).await?;
            let mut launched = false;
            if target.is_none() {
                if matches!(ctx.scope, ComputerScope::LockedWindow { .. }) {
                    return Err("No visible window in locked scope.".into());
                }
                let guard = SafetyGuard::from_config(&self.manager.config());
                let candidates = native_launch_candidates(&raw_name);
                let mut last_err = None;
                for candidate in candidates {
                    if guard.classify_app(0, &candidate, &candidate, "").is_some() {
                        return Err("Application denied by scope or safety settings.".into());
                    }
                    let m = self.manager.clone();
                    let arg = candidate.clone();
                    match tokio::task::spawn_blocking(move || m.backend().launch_app(&arg))
                        .await
                        .map_err(|_| STALE.to_string())?
                    {
                        Ok(()) => {
                            last_err = None;
                            break;
                        }
                        Err(e) => {
                            last_err = Some(e.to_string());
                        }
                    }
                }
                if let Some(err) = last_err {
                    return Err(err);
                }
                launched = true;
                for _ in 0..16 {
                    target = find(&self.manager, &ctx.scope, &app, None).await?;
                    if target.is_some() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(125)).await;
                }
            }
            let target = target.ok_or(
                "Launch requested, but no visible window appeared yet. Wait briefly or check ollie_tool_computer_windows.",
            )?;
            let m = self.manager.clone();
            let (id, scope) = (ctx.session_id.clone(), ctx.scope.clone());
            let win = tokio::task::spawn_blocking(move || {
                m.focus_window(&id, &scope, Some(target.window_id), None)
            })
            .await
            .map_err(|_| STALE)?
            .map_err(|e| e.to_string())?;
            if win.pid != target.pid || !win.is_focused {
                return Err("focus_not_confirmed".to_string());
            }
            maybe_record_focus_preempted(&*lease, prev_pid, Some(win.pid), false, &self.manager)
                .await;
            lease.update_target(Some(&win.app_name), Some(&win.title));
            let displays = {
                let m = self.manager.clone();
                tokio::task::spawn_blocking(move || m.backend().list_displays().unwrap_or_default())
                    .await
                    .unwrap_or_default()
            };
            let payload = json!({
                "driver": "native",
                "window": enrich_window_json(&win, &displays),
                "selected": true,
                "raised": true,
                "verified": true,
                "launchRequested": launched,
                "windowReady": true,
            });
            Ok::<_, String>(
                finalize_interactive_result_with_provider(
                    &self.manager,
                    &ctx,
                    Some(&*self.provider),
                    &payload,
                    Some(win.window_id),
                    post,
                )
                .await,
            )
        };
        run.await.unwrap_or_else(ToolCallOutput::error)
    }
}

fn identity(name: &str) -> String {
    let name = normalize_app_identifier(name);
    match name.as_str() {
        "飞书" | "feishu" | "lark" | "com.electron.lark" | "com.bytedance.lark" => {
            "lark_suite".into()
        }
        _ => name,
    }
}

/// Ordered launch arguments for Native mode `open_app`.
///
/// Prefers the caller's exact application name (e.g. `"Lark"` so international Lark
/// `com.bytedance.lark` is not hijacked to China Feishu `com.electron.lark`), falling
/// back to known bundle IDs only if the display name fails to launch.
pub(super) fn native_launch_candidates(raw_name: &str) -> Vec<String> {
    let trimmed = raw_name.trim();
    match normalize_app_identifier(trimmed).as_str() {
        "lark" => vec![
            trimmed.to_string(),
            "com.bytedance.lark".to_string(),
            "com.electron.lark".to_string(),
        ],
        "飞书" | "feishu" => vec![trimmed.to_string(), "com.electron.lark".to_string()],
        _ => vec![trimmed.to_string()],
    }
}

fn valid_name(app: &str) -> bool {
    !app.is_empty()
        && app.chars().count() <= 128
        && !app.starts_with(['-', '.'])
        && app
            .chars()
            .all(|c| c.is_alphanumeric() || " ._-()".contains(c))
}

fn requested(args: &Value, manager: &ComputerManager, scope: &ComputerScope) -> Result<String> {
    let name = args["app"].as_str().unwrap_or("").trim();
    if !valid_name(name)
        || args.as_object().is_none_or(|fields| {
            fields.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "app" | "capture_after" | "capture_scope" | "settle_ms"
                )
            })
        })
    {
        return Err("An exact installed application name is required.".into());
    }
    let app = identity(name);
    if matches!(scope, ComputerScope::Paused)
        || matches!(scope,ComputerScope::LockedApp{app_name} | ComputerScope::LockedWindow{app_name,..} if identity(app_name)!=app)
        || SafetyGuard::from_config(&manager.config())
            .classify_app(0, name, &app, "")
            .is_some()
    {
        return Err("Application denied by scope or safety settings.".into());
    }
    Ok(app)
}

async fn find(
    manager: &Arc<ComputerManager>,
    scope: &ComputerScope,
    app: &str,
    pid: Option<u32>,
) -> Result<Option<WindowInfo>> {
    let (m, s) = (manager.clone(), scope.clone());
    let windows = tokio::task::spawn_blocking(move || m.list_windows(&s, None, false))
        .await
        .map_err(|_| STALE)?
        .map_err(|e| e.to_string())?;
    Ok(windows
        .into_iter()
        .filter(|w| {
            pid.is_none_or(|p| p == w.pid)
                && (identity(&w.app_name) == app || identity(&w.process_name) == app)
        })
        .max_by_key(|w| {
            (
                !w.title.trim().is_empty(),
                w.is_focused,
                u64::from(w.width) * u64::from(w.height),
            )
        }))
}

impl Call<'_> {
    pub(super) async fn open(&self, state: &mut State, args: &Value) -> Result<Value> {
        let m = &self.tool.manager;
        let scope = &self.ctx.scope;
        let raw_name = args["app"].as_str().unwrap_or("").trim();
        let app = requested(args, m, scope)?;
        let mut target = find(m, scope, &app, None).await?;
        let launched = target.is_none();
        if launched {
            if matches!(scope, ComputerScope::LockedWindow { .. }) {
                return Err(STALE.into());
            }
            let apps = state.client.call("list_apps", json!({})).await?;
            let all_matches: Vec<&Value> = apps["apps"]
                .as_array()
                .ok_or("No application inventory.")?
                .iter()
                .filter(|a| {
                    ["name", "bundle_id"]
                        .iter()
                        .any(|key| a[*key].as_str().is_some_and(|s| identity(s) == app))
                })
                .collect();
            let raw_norm = normalize_app_identifier(raw_name);
            let preferred: Vec<&Value> = if all_matches.len() > 1 {
                all_matches
                    .iter()
                    .copied()
                    .filter(|a| {
                        let n = a["name"]
                            .as_str()
                            .map(normalize_app_identifier)
                            .unwrap_or_default();
                        let b = a["bundle_id"]
                            .as_str()
                            .map(normalize_app_identifier)
                            .unwrap_or_default();
                        n == raw_norm
                            || b == raw_norm
                            || (raw_norm == "lark" && b == "com.bytedance.lark")
                            || (matches!(raw_norm.as_str(), "飞书" | "feishu")
                                && b == "com.electron.lark")
                    })
                    .collect()
            } else {
                Vec::new()
            };
            let candidates = if !preferred.is_empty() {
                preferred
            } else {
                all_matches
            };
            let mut matches = candidates.into_iter();
            let selected = matches
                .next()
                .ok_or("No exact installed app. Check its name.")?;
            let name = selected["name"].as_str().ok_or(STALE)?;
            let bundle = selected["bundle_id"].as_str().unwrap_or("");
            let pid = selected["pid"].as_u64().unwrap_or(0) as u32;
            let guard = SafetyGuard::from_config(&m.config());
            if matches.next().is_some()
                || !valid_name(name)
                || guard.classify_app(pid, name, bundle, "").is_some()
                || (!bundle.is_empty() && !valid_name(bundle))
            {
                return Err(
                    "Application blocked or ambiguous. Select an exact allowed window.".into(),
                );
            }
            // Never forward agent-supplied executable paths, arguments or URLs.
            let selector = if cfg!(target_os = "macos") && !bundle.is_empty() {
                json!({"bundle_id":bundle})
            } else {
                json!({"name":name})
            };
            self.check_context().await?;
            state.window = None;
            state.refs.clear();
            state.capture = None;
            let launched = state.client.call("launch_app", selector).await?;
            let pid = launched["app_pid"]
                .as_u64()
                .or_else(|| launched["pid"].as_u64())
                .and_then(|n| u32::try_from(n).ok())
                .filter(|n| *n > 0);
            for _ in 0..16 {
                target = find(m, scope, &identity(name), pid).await?;
                if target.is_some() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(125)).await;
            }
            if target.is_none() {
                return Ok(
                    json!({"driver":"cua","launchRequested":true,"windowReady":false,"verified":false,"safeToRetry":false,"hint":"Launch requested. Wait for a window and use ollie_tool_computer_windows with the app filter. Do not launch again."}),
                );
            }
        }
        // Selecting a Cua target must not take keyboard focus from the user.
        let target = target.ok_or(STALE)?;
        let win = self.check(Some(target.window_id), Some(&target)).await?;
        state.refs.clear();
        state.capture = None;
        state.window = Some(win.clone());
        m.set_last_target_window(&self.ctx.session_id, Some(win.clone()));
        let win_json = self.window_json(&win).await;
        Ok(json!({
            "window":win_json, "selected":true, "raised":false, "verified":true,
            "launchRequested":launched, "windowReady":true
        }))
    }
}
