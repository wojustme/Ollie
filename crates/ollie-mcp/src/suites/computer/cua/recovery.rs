use super::*;

// spawn_blocking can outlive the future when the caller cancels or times out.
struct CancelOnDrop(CancelFlag);
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

impl Call<'_> {
    pub(super) async fn activate(&self, state: &mut State, target: &WindowInfo) -> Result<Value> {
        let live = self.check(Some(target.window_id), Some(target)).await?;
        state.refs.clear();
        state.capture = None;
        state.window = None;
        let m = self.tool.manager.clone();
        let (id, scope) = (self.ctx.session_id.clone(), self.ctx.scope.clone());
        let stop = self.stop.clone();
        let cancel = self.ctx.cancel.clone().unwrap_or_default();
        let guard = CancelOnDrop(CancelFlag::new());
        let dropped = guard.0.clone();
        tokio::task::spawn_blocking(move || {
            let checked = m
                .driver_window(&id, &scope, Some(live.window_id))
                .map_err(|e| e.to_string())?;
            if checked.pid != live.pid || checked.app_name != live.app_name {
                return Err(STALE.into());
            }
            if stop.is_cancelled() || cancel.is_cancelled() || dropped.is_cancelled() {
                return Err(STOPPED.into());
            }
            m.backend()
                .focus_window(&checked)
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|_| STALE)??;
        for _ in 0..6 {
            let win = self.check(Some(target.window_id), Some(target)).await?;
            if win.is_focused {
                self.tool
                    .manager
                    .set_last_target_window(&self.ctx.session_id, Some(win.clone()));
                state.window = Some(win.clone());
                let win_json = self.window_json(&win).await;
                return Ok(json!({"window":win_json,"selected":true,"raised":true,"verified":true}));
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        Err("focus_not_confirmed: the requested window did not become active.".into())
    }

    // Only invoked for a proven refusal of a single, unmodified left click.
    // Reobserve rather than translating a stale screenshot into global input.
    pub(super) async fn recover(
        &self,
        state: &mut State,
        old: &WindowInfo,
        frame: Capture,
        x: f64,
        y: f64,
        reason: &str,
    ) -> Result<Value> {
        let result = self.recover_point(state, old, frame, x, y).await;
        if let Err(e) = result {
            if state.client.healthy {
                state.client.code = Some(reason.to_string());
            }
            return Err(format!("{reason}: {e} Inspect again before acting."));
        }
        Ok(json!({
            "executed":true,"delivery":"foreground","route":"native_click",
            "recoveredFrom":reason,"effect":"unverifiable","verified":false,"safeToRetry":false,
            "targetWindowId":old.window_id,
            "hint":"One native click dispatched. Check the new state before proceeding."
        }))
    }

    async fn recover_point(
        &self,
        state: &mut State,
        old: &WindowInfo,
        frame: Capture,
        x: f64,
        y: f64,
    ) -> Result<()> {
        if !self.check(Some(old.window_id), Some(old)).await?.is_focused {
            self.activate(state, old).await?;
        }
        let opts = SnapshotOptions {
            window_id: Some(old.window_id),
            ..Default::default()
        };
        self.observe(state, opts, CaptureAfter::Screenshot, Some(old))
            .await?;
        let fresh = state.capture.take().ok_or(STALE)?;
        let window = state.window.clone().ok_or(STALE)?;
        if !window.is_focused
            || window.title != old.title
            || (window.x, window.y, window.width, window.height)
                != (old.x, old.y, old.width, old.height)
            || (fresh.width, fresh.height, fresh.fingerprint)
                != (frame.width, frame.height, frame.fingerprint)
        {
            return Err("Window or screenshot changed after activation. Click withheld.".into());
        }
        let point =
            (
                window.x.saturating_add(
                    (x * f64::from(window.width) / frame.width as f64).floor() as i32
                ),
                window.y.saturating_add(
                    (y * f64::from(window.height) / frame.height as f64).floor() as i32,
                ),
            );
        self.check(Some(window.window_id), Some(&window)).await?;
        let m = self.tool.manager.clone();
        let (id, scope) = (self.ctx.session_id.clone(), self.ctx.scope.clone());
        let stop = self.stop.clone();
        let cancel = self.ctx.cancel.clone().unwrap_or_default();
        let guard = CancelOnDrop(CancelFlag::new());
        let dropped = guard.0.clone();
        tokio::task::spawn_blocking(move || {
            m.recover_driver_click(&id, &scope, &window, point, || {
                stop.is_cancelled() || cancel.is_cancelled() || dropped.is_cancelled()
            })
        })
        .await
        .map_err(|_| STALE)?
        .map_err(|e| e.to_string())
    }
}
