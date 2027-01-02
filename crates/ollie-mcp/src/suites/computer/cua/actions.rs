use super::*;
use ollie_computer::{normalize_element_ref, parse_key_chord, KeySpec};

fn modifier(key: KeyModifier) -> &'static str {
    match key {
        KeyModifier::Meta => "cmd",
        KeyModifier::Ctrl => "ctrl",
        KeyModifier::Alt => "alt",
        KeyModifier::Shift => "shift",
    }
}

fn key_args(key: &str) -> Result<Value> {
    let chord = parse_key_chord(key).map_err(|e| e.to_string())?;
    let key = match chord.key {
        KeySpec::Char(c) => c.to_string(),
        KeySpec::Function(n) => format!("f{n}"),
        KeySpec::ArrowDown => "down".into(),
        KeySpec::ArrowLeft => "left".into(),
        KeySpec::ArrowRight => "right".into(),
        KeySpec::ArrowUp => "up".into(),
        KeySpec::Enter => "return".into(),
        KeySpec::Modifier(_) => return Err("A shortcut needs a primary key.".into()),
        other => format!("{other:?}").to_ascii_lowercase(),
    };
    Ok(
        json!({"key":key,"modifiers":chord.modifiers.into_iter().map(modifier).collect::<Vec<_>>() }),
    )
}

fn output(value: &Value, image: Option<WindowImage>) -> ToolCallOutput {
    match image {
        Some(image) => ToolCallOutput::with_image(value.to_string(), image.data, image.mime),
        None => ToolCallOutput::text(value.to_string()),
    }
}

fn batch_step_label(action: &BatchStep) -> &'static str {
    match action {
        BatchStep::FocusWindow { .. } => "focus_window",
        BatchStep::Click { .. } => "click",
        BatchStep::MoveDrag { mode, .. } => {
            if *mode == MoveDragAction::Move {
                "move"
            } else {
                "drag"
            }
        }
        BatchStep::Scroll { .. } => "scroll",
        BatchStep::TypeText { .. } => "type",
        BatchStep::PressKey { .. } => "key",
        BatchStep::Wait { .. } => "wait",
    }
}

fn steps(name: &str, args: &Value) -> std::result::Result<Vec<BatchStep>, ToolCallOutput> {
    if name == TOOL_COMPUTER_BATCH {
        let list = args
            .get("actions")
            .or_else(|| args.get("steps"))
            .and_then(Value::as_array)
            .filter(|a| (1..=MAX_BATCH_STEPS).contains(&a.len()))
            .ok_or_else(|| ToolCallOutput::error("Invalid batch length."))?;
        return list
            .iter()
            .enumerate()
            .map(|(i, a)| parse_batch_step(a, i))
            .collect();
    }
    let mut step = args.clone();
    if !step.is_object() {
        return Err(ToolCallOutput::error("Expected object arguments."));
    }
    if name == TOOL_COMPUTER_MOVE_DRAG {
        if !matches!(args["action"].as_str(), Some("move" | "drag")) {
            return Err(ToolCallOutput::error("Missing move/drag action."));
        }
        step["mode"] = args["action"].clone();
    }
    step["action"] = json!(name
        .strip_prefix(ollie_core::TOOL_COMPUTER_PREFIX)
        .unwrap_or(name));
    Ok(vec![parse_batch_step(&step, 0)?])
}

impl Call<'_> {
    pub(super) async fn run(
        &self,
        state: &mut State,
        args: Value,
        read: bool,
    ) -> Result<ToolCallOutput> {
        let name = self.tool.name.as_str();
        if read {
            if ["display_id", "displayId", "region"]
                .iter()
                .any(|key| !args[*key].is_null())
                || args["show_cursor"] == true
            {
                return Err(
                    "Cua captures exact windows. Use Native for display capture or cursor marks."
                        .into(),
                );
            }
            let opts: SnapshotOptions =
                serde_json::from_value(args).map_err(|_| "Invalid observation options.")?;
            let mode = if name == TOOL_COMPUTER_SNAPSHOT {
                CaptureAfter::Snapshot
            } else {
                CaptureAfter::Screenshot
            };
            let (data, picture) = self.observe(state, opts, mode, None).await?;
            return Ok(output(&data, picture));
        }
        let mut post = match parse_post_capture(&args) {
            Ok(p) => p,
            Err(out) => return Ok(out),
        };
        if post.capture_scope == CaptureScope::Display {
            return Err("Cua captures the target window only.".into());
        }
        let before_tree = state.tree_fingerprint.take();
        let before_pixels = state.capture.as_ref().map(|c| c.fingerprint);
        let before_id = state.window.as_ref().map(|w| (w.pid, w.window_id));
        let open = name == TOOL_COMPUTER_OPEN_APP;
        let mut completed = Vec::new();
        let actions = if open {
            let result = self.open(state, &args).await?;
            if result["windowReady"] == false {
                return Ok(output(&result, None));
            }
            completed.push(result);
            Vec::new()
        } else {
            match steps(name, &args) {
                Ok(a) => a,
                Err(out) => return Ok(out),
            }
        };
        let delay = get_u64(&args, &["delay_ms", "delayMs"])
            .unwrap_or(DEFAULT_BATCH_DELAY_MS)
            .min(MAX_BATCH_DELAY_MS);
        let mut aborted = false;
        let total_actions = actions.len();
        for (i, action) in actions.into_iter().enumerate() {
            if i > 0 {
                tokio::time::sleep(Duration::from_millis(delay)).await;
            }
            let step_action = batch_step_label(&action);
            match self.step(state, action).await {
                Ok(mut r) => {
                    r["action"] = json!(step_action);
                    let unverifiable_non_submit = r["effect"] == "unverifiable"
                        && r["submitted"] != false
                        && r["checkOutcome"] != true;
                    let is_last = i + 1 >= total_actions;
                    aborted = r["submitted"] == false
                        || (r["checkOutcome"] == true && !is_last)
                        || (r["verified"] == false && !unverifiable_non_submit);
                    completed.push(r);
                    if aborted {
                        break;
                    }
                }
                Err(error) => {
                    return Err(json!({
                        "driver":"cua", "completedSteps":i, "steps":completed,
                        "aborted":true, "error":error, "safeToRetry":false
                    })
                    .to_string())
                }
            }
        }
        let mut value = if name == TOOL_COMPUTER_BATCH {
            json!({"completedSteps":completed.len(),"steps":completed,"aborted":aborted})
        } else {
            completed.remove(0)
        };
        value["driver"] = json!("cua");
        // One bounded observation replaces another model turn. A changed UI
        // is evidence for the caller, never proof a message reached a recipient.
        let inspect = aborted
            || value["submitted"] == true
            || value["checkOutcome"] == true
            || value["steps"].as_array().is_some_and(|steps| {
                steps
                    .iter()
                    .any(|step| step["checkOutcome"] == true || step["submitted"] == true)
            });
        let default_read = matches!(
            name,
            TOOL_COMPUTER_OPEN_APP
                | TOOL_COMPUTER_FOCUS_WINDOW
                | TOOL_COMPUTER_TYPE
                | TOOL_COMPUTER_CLICK
        ) && args.get("capture_after").is_none()
            && args.get("captureAfter").is_none();
        if post.capture_after == CaptureAfter::None && (inspect || default_read) {
            post.capture_after = CaptureAfter::Snapshot;
        }
        if inspect {
            value["safeToRetry"] = json!(false);
            value["hint"] = if value["wasFocusedAtDispatch"] == false {
                json!("Target window was unfocused during background keyboard input. Check the returned state for the expected result and focus the window before retrying if the input did not register. Do not repeat, submit, or claim delivery without confirmation.")
            } else {
                json!("Check the returned state for the expected result. Do not repeat, submit, or claim delivery without confirmation.")
            };
        } else if value["wasFocusedAtDispatch"] == false && value["hint"].is_null() {
            value["hint"] = json!("Target window was unfocused during background keyboard input. Focus the window with ollie_tool_computer_focus_window if the input did not register.");
        }
        let mut image = None;
        if post.capture_after != CaptureAfter::None {
            tokio::time::sleep(Duration::from_millis(post.settle_ms)).await;
            let expected = state.window.clone();
            let opts = SnapshotOptions {
                window_id: expected.as_ref().map(|w| w.window_id),
                ..Default::default()
            };
            match self
                .observe(state, opts, post.capture_after, expected.as_ref())
                .await
            {
                Ok((obs, picture)) => {
                    if let Some(win) = state.window.as_ref() {
                        value["isFocused"] = json!(win.is_focused);
                    }
                    if before_id == state.window.as_ref().map(|w| (w.pid, w.window_id)) {
                        if let Some((a, b)) = before_tree.zip(state.tree_fingerprint) {
                            value["treeChanged"] = json!(a != b);
                        }
                        if let Some((a, b)) =
                            before_pixels.zip(state.capture.as_ref().map(|c| c.fingerprint))
                        {
                            value["imageChanged"] = json!(a != b);
                        }
                    }
                    if obs["unchangedStreak"].is_u64() {
                        value["unchangedStreak"] = obs["unchangedStreak"].clone();
                    }
                    if obs["tree"].is_string() {
                        value["snapshot"] = obs.clone();
                    }
                    if obs["appshot"] == true {
                        value["appshot"] = json!(true);
                    }
                    if obs["axQuality"].is_string() {
                        value["axQuality"] = obs["axQuality"].clone();
                    }
                    if picture.is_some() {
                        value["screenshot"] = obs["screenshot"].clone();
                    }
                    image = picture;
                }
                Err(e) => {
                    // A failed read is not evidence that the preceding input failed.
                    value["captureError"] = json!(e);
                    value["captureCode"] =
                        json!(state.client.code.as_deref().unwrap_or("observation_failed"));
                    value["safeToRetry"] = json!(false);
                    state.window = None;
                    state.tree_fingerprint = None;
                    state.capture = None;
                    state.refs.clear();
                }
            }
        }
        Ok(output(&value, image))
    }

    async fn step(&self, state: &mut State, action: BatchStep) -> Result<Value> {
        match action {
            BatchStep::FocusWindow { window_id, app } => {
                let m = self.tool.manager.clone();
                let scope = self.ctx.scope.clone();
                let target = tokio::task::spawn_blocking(move || {
                    m.resolve_focus_target(&scope, window_id, app.as_deref())
                })
                .await
                .map_err(|_| STALE)?
                .map_err(|e| e.to_string())?;
                return self.activate(state, &target).await;
            }
            BatchStep::Wait {
                duration_ms,
                window_title,
                timeout_ms,
            } => {
                let res = self
                    .tool
                    .manager
                    .wait(
                        &self.ctx.scope,
                        WaitOptions {
                            duration_ms,
                            window_title,
                            timeout_ms,
                        },
                        self.ctx.cancel.as_ref(),
                    )
                    .await
                    .map_err(|e| e.to_string())?;
                return Ok(json!(res));
            }
            BatchStep::TypeText {
                text,
                x: Some(x),
                y: Some(y),
                element_ref: None,
                window_id,
                clear: false,
                submit,
            } => {
                let old = state.window.clone().ok_or(STALE)?;
                if window_id.is_some_and(|id| id != old.window_id) {
                    return Err("Type target window_id does not match the observed target window.".into());
                }
                return self
                    .click_then_type(state, &old, x, y, text, submit)
                    .await;
            }
            _ => {}
        }
        let old = state.window.clone().ok_or(STALE)?;
        let mut repeat = 1;
        let mut submit = false;
        let (name, mut args, element, x, y) = match action {
            BatchStep::Click {
                window_id,
                element_ref,
                x,
                y,
                button,
                clicks,
                modifiers,
            } => {
                if window_id.is_some_and(|id| id != old.window_id)
                    || !(1..=3).contains(&clicks)
                    || (element_ref.is_none() && x.is_none())
                {
                    return Err(
                        "Click requires the observed target and a ref or coordinates.".into(),
                    );
                }
                let mut args = json!({"count":clicks,"button":button});
                if !modifiers.is_empty() {
                    args["modifier"] =
                        json!(modifiers.into_iter().map(modifier).collect::<Vec<_>>());
                }
                ("click", args, element_ref, x, y)
            }
            BatchStep::Scroll {
                direction,
                amount,
                x,
                y,
                element_ref,
            } => {
                if !(1..=50).contains(&amount) {
                    return Err("Scroll amount must be 1..50.".into());
                }
                (
                    "scroll",
                    json!({"direction":direction,"amount":amount}),
                    element_ref,
                    x,
                    y,
                )
            }
            BatchStep::MoveDrag {
                mode,
                x,
                y,
                from_x,
                from_y,
                button,
                steps,
                step_interval_ms,
            } => {
                if mode == MoveDragAction::Move {
                    ("hover", json!({}), None, Some(x), Some(y))
                } else {
                    let steps = steps.unwrap_or(12).clamp(1, 200);
                    let ms = step_interval_ms
                        .unwrap_or(8)
                        .saturating_mul(steps as u64)
                        .min(10000);
                    if from_x.is_none() || from_y.is_none() {
                        return Err("Specify both drag start coordinates.".into());
                    }
                    (
                        "drag",
                        json!({"from_x":from_x,"from_y":from_y,"steps":steps,"duration_ms":ms,"button":button}),
                        None,
                        Some(x),
                        Some(y),
                    )
                }
            }
            BatchStep::TypeText {
                text,
                x,
                y,
                element_ref,
                window_id,
                clear,
                submit: enter,
            } => {
                if window_id.is_some_and(|id| id != old.window_id) {
                    return Err("Type target window_id does not match the observed target window.".into());
                }
                submit = enter;
                if clear {
                    if element_ref.is_none() {
                        return Err("To replace a field, provide its fresh ref.".into());
                    }
                    ("set_value", json!({"value":text}), element_ref, x, y)
                } else {
                    (
                        "type_text",
                        json!({"text":text,"literal":true}),
                        element_ref,
                        x,
                        y,
                    )
                }
            }
            BatchStep::PressKey { key, repeat: n } => {
                if !(1..=50).contains(&n) {
                    return Err("Invalid repeat count.".into());
                }
                repeat = n;
                ("press_key", key_args(&key)?, None, None, None)
            }
            _ => unreachable!(),
        };
        let target = json!({"kind":"window","pid":old.pid,"window_id":old.window_id});
        if name != "set_value" {
            args["delivery_mode"] = json!("background");
        }
        let mut recoverable = None;
        match (element, x, y) {
            (Some(id), None, None) => {
                let token = state.refs.get(&normalize_element_ref(&id)).ok_or(STALE)?;
                args["element_token"] = json!(token);
                args["pid"] = json!(old.pid);
            }
            (None, Some(x), Some(y)) => {
                let frame = state.capture.take().ok_or(STALE)?;
                let (width, height) = (frame.width, frame.height);
                let valid =
                    |a: f64, b: f64| a >= 0. && a < width as f64 && b >= 0. && b < height as f64;
                if !valid(x, y)
                    || (name == "drag"
                        && !valid(
                            args["from_x"].as_f64().unwrap_or(-1.),
                            args["from_y"].as_f64().unwrap_or(-1.),
                        ))
                {
                    return Err("Point outside the observed window.".into());
                }
                if let Some(capture) = &frame.id {
                    args["capture_id"] = json!(capture);
                }
                if name == "click"
                    && args["button"] == "left"
                    && args["count"] == 1
                    && args["modifier"].is_null()
                {
                    recoverable = Some((frame, x, y));
                }
                if name == "drag" {
                    args["to_x"] = json!(x);
                    args["to_y"] = json!(y);
                } else {
                    args["x"] = json!(x);
                    args["y"] = json!(y);
                }
                args["target"] = target.clone();
            }
            (None, None, None) => args["target"] = target.clone(),
            _ => return Err("Choose a ref or both x and y.".into()),
        }
        let mut receipt = json!({"targetApp":old.app_name,"targetWindowId":old.window_id,"targetWindowTitle":old.title,"delivery":"background","safeToRetry":false});
        state.capture = None;
        for i in 0..repeat {
            let live = self.check(Some(old.window_id), Some(&old)).await?;
            receipt["isFocused"] = json!(live.is_focused);
            if (live.x, live.y, live.width, live.height) != (old.x, old.y, old.width, old.height) {
                return Err(STALE.into());
            }
            let result = match state.client.call(name, args.clone()).await {
                Ok(result) => result,
                Err(error) => {
                    let reason = state.client.code.clone().unwrap_or_default();
                    if state.client.refused && reason == "target_occluded" {
                        if let Some((frame, x, y)) = recoverable.take() {
                            return self.recover(state, &old, frame, x, y, &reason).await;
                        }
                    }
                    return Err(format!("{error} Prior dispatches: {i}"));
                }
            };
            receipt["executed"] = json!(true);
            receipt["effect"] = result["effect"].clone();
            if let Some(committed) = result.get("committed") {
                receipt["committed"] = committed.clone();
            }
            receipt["verified"] = json!(
                result["effect"] == "confirmed"
                    && (result["committed"].is_null() || result["committed"] == "committed")
            );
            if let Some(route) = result["route"].as_str() {
                receipt["route"] = json!(route);
            }
            if receipt["verified"] == false {
                receipt["dispatchCount"] = json!(i + 1);
                if matches!(name, "type_text" | "press_key") && !live.is_focused {
                    receipt["wasFocusedAtDispatch"] = json!(false);
                }
                break;
            }
        }
        if name == "press_key" && args["key"] == "return" {
            receipt["checkOutcome"] = json!(true);
        }
        if submit {
            // Never submit text whose insertion the target did not confirm.
            if receipt["verified"] != true {
                receipt["submitted"] = json!(false);
                receipt["hint"] =
                    json!("Text dispatched, Enter withheld. Verify the field before submitting.");
                return Ok(receipt);
            }
            self.check(Some(old.window_id), Some(&old)).await?;
            let sent = state
                .client
                .call(
                    "press_key",
                    json!({"target":target,"key":"return","delivery_mode":"background"}),
                )
                .await
                .map_err(|e| format!("Text already entered. {e}"))?;
            receipt["submitted"] = json!(true);
            receipt["verified"] = json!(sent["effect"] == "confirmed");
            receipt["effect"] = sent["effect"].clone();
        }
        Ok(receipt)
    }

    /// Split coordinate-based `computer_type(x, y, text)` into a pixel click followed by
    /// coordinate-free `type_text`. Electron/WebArea windows frequently fail `operation_failed`
    /// when `cua-driver` combines hit-test click + background text injection in a single RPC.
    async fn click_then_type(
        &self,
        state: &mut State,
        old: &WindowInfo,
        x: f64,
        y: f64,
        text: String,
        submit: bool,
    ) -> Result<Value> {
        let frame = state.capture.take().ok_or(STALE)?;
        let (width, height) = (frame.width, frame.height);
        if !(x >= 0. && x < width as f64 && y >= 0. && y < height as f64) {
            return Err("Point outside the observed window.".into());
        }
        let target = json!({"kind":"window","pid":old.pid,"window_id":old.window_id});
        let mut click_args = json!({
            "count": 1,
            "button": "left",
            "delivery_mode": "background",
            "x": x,
            "y": y,
            "target": target.clone(),
        });
        if let Some(capture) = &frame.id {
            click_args["capture_id"] = json!(capture);
        }
        state.capture = None;
        let live_click = self.check(Some(old.window_id), Some(old)).await?;
        if (live_click.x, live_click.y, live_click.width, live_click.height)
            != (old.x, old.y, old.width, old.height)
        {
            return Err(STALE.into());
        }
        if let Err(error) = state.client.call("click", click_args).await {
            let reason = state.client.code.clone().unwrap_or_default();
            if state.client.refused && reason == "target_occluded" {
                self.recover(state, old, frame, x, y, &reason).await?;
            } else {
                return Err(format!("{error} Prior dispatches: 0"));
            }
        }
        tokio::time::sleep(Duration::from_millis(60)).await;
        let live = self.check(Some(old.window_id), Some(old)).await?;
        if (live.x, live.y, live.width, live.height) != (old.x, old.y, old.width, old.height) {
            return Err(STALE.into());
        }
        let type_args = json!({
            "text": text,
            "literal": true,
            "delivery_mode": "background",
            "target": target.clone(),
        });
        let result = state
            .client
            .call("type_text", type_args)
            .await
            .map_err(|error| format!("{error} Prior dispatches: 1"))?;
        let mut receipt = json!({
            "targetApp": old.app_name,
            "targetWindowId": old.window_id,
            "targetWindowTitle": old.title,
            "delivery": "background",
            "safeToRetry": false,
            "clickedBeforeType": true,
            "isFocused": live.is_focused,
            "executed": true,
            "effect": result["effect"].clone(),
        });
        if let Some(committed) = result.get("committed") {
            receipt["committed"] = committed.clone();
        }
        receipt["verified"] = json!(
            result["effect"] == "confirmed"
                && (result["committed"].is_null() || result["committed"] == "committed")
        );
        if let Some(route) = result["route"].as_str() {
            receipt["route"] = json!(route);
        }
        if receipt["verified"] == false {
            receipt["dispatchCount"] = json!(1);
            if !live.is_focused {
                receipt["wasFocusedAtDispatch"] = json!(false);
            }
        }
        if submit {
            if receipt["verified"] != true {
                receipt["submitted"] = json!(false);
                receipt["hint"] =
                    json!("Text dispatched, Enter withheld. Verify the field before submitting.");
                return Ok(receipt);
            }
            self.check(Some(old.window_id), Some(old)).await?;
            let sent = state
                .client
                .call(
                    "press_key",
                    json!({"target": target, "key": "return", "delivery_mode": "background"}),
                )
                .await
                .map_err(|e| format!("Text already entered. {e}"))?;
            receipt["submitted"] = json!(true);
            receipt["verified"] = json!(sent["effect"] == "confirmed");
            receipt["effect"] = sent["effect"].clone();
        }
        Ok(receipt)
    }
}
