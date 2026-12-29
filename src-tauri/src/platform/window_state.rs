//! Persist and safely restore the primary desktop window's bounds across launches
//! without leaving the window stranded off-screen after display changes.

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::{PhysicalPosition, PhysicalSize, WebviewWindow, Window, Wry};
use tracing::debug;

const MIN_WIDTH: u32 = 900;
const MIN_HEIGHT: u32 = 600;
const MAX_DIMENSION: u32 = 10_000;
const SAVE_DEBOUNCE: Duration = Duration::from_millis(400);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedWindowState {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub maximized: bool,
}

#[derive(Debug, Clone, Copy)]
struct MonitorRect {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

/// Managed Tauri state that persists the `"main"` window's geometry to `<OLLIE_HOME>/state/window-state.json`.
pub struct WindowStateStore {
    path: PathBuf,
    last_saved: Mutex<Option<SavedWindowState>>,
    last_write: Mutex<Option<Instant>>,
}

impl WindowStateStore {
    pub fn new(state_dir: &Path) -> Self {
        let path = state_dir.join("window-state.json");
        let existing = load_state(&path);
        Self {
            path,
            last_saved: Mutex::new(existing),
            last_write: Mutex::new(None),
        }
    }

    pub fn restore(&self, window: &WebviewWindow<Wry>) {
        let Some(saved) = *self.last_saved.lock() else {
            return;
        };
        if !is_valid_dimensions(saved.width, saved.height) {
            return;
        }
        let monitors: Vec<MonitorRect> = window
            .available_monitors()
            .unwrap_or_default()
            .into_iter()
            .map(|m| {
                let pos = m.position();
                let size = m.size();
                MonitorRect {
                    x: pos.x,
                    y: pos.y,
                    width: size.width,
                    height: size.height,
                }
            })
            .collect();
        if !monitors.is_empty() && !intersects_any_monitor(saved, &monitors) {
            debug!(?saved, "saved window position is off-screen; skipping restore");
            return;
        }
        let _ = window.set_size(PhysicalSize::new(saved.width, saved.height));
        let _ = window.set_position(PhysicalPosition::new(saved.x, saved.y));
        if saved.maximized {
            let _ = window.maximize();
        }
    }

    pub fn record(&self, window: &Window<Wry>, immediate: bool) {
        if window.is_minimized().unwrap_or(false) {
            return;
        }
        if !immediate {
            let mut last = self.last_write.lock();
            if last.is_some_and(|t| t.elapsed() < SAVE_DEBOUNCE) {
                return;
            }
            *last = Some(Instant::now());
        } else {
            *self.last_write.lock() = Some(Instant::now());
        }

        let maximized = window.is_maximized().unwrap_or(false);
        let next = if maximized {
            // Preserve the last un-maximized bounds so un-maximizing restores cleanly.
            let prev = *self.last_saved.lock();
            if let Some(mut base) = prev {
                base.maximized = true;
                base
            } else {
                let Ok(size) = window.inner_size() else {
                    return;
                };
                let Ok(pos) = window.outer_position() else {
                    return;
                };
                SavedWindowState {
                    x: pos.x,
                    y: pos.y,
                    width: size.width,
                    height: size.height,
                    maximized: true,
                }
            }
        } else {
            let Ok(size) = window.inner_size() else {
                return;
            };
            let Ok(pos) = window.outer_position() else {
                return;
            };
            if !is_valid_dimensions(size.width, size.height) {
                return;
            }
            SavedWindowState {
                x: pos.x,
                y: pos.y,
                width: size.width,
                height: size.height,
                maximized: false,
            }
        };

        {
            let mut guard = self.last_saved.lock();
            if *guard == Some(next) {
                return;
            }
            *guard = Some(next);
        }
        if let Err(err) = save_state(&self.path, &next) {
            debug!(error = %err, "failed to persist window state");
        }
    }
}

fn is_valid_dimensions(width: u32, height: u32) -> bool {
    (MIN_WIDTH..=MAX_DIMENSION).contains(&width) && (MIN_HEIGHT..=MAX_DIMENSION).contains(&height)
}

fn intersects_any_monitor(state: SavedWindowState, monitors: &[MonitorRect]) -> bool {
    let win_right = i64::from(state.x) + i64::from(state.width);
    let win_bottom = i64::from(state.y) + i64::from(state.height);
    monitors.iter().any(|m| {
        let m_left = i64::from(m.x);
        let m_top = i64::from(m.y);
        let m_right = m_left + i64::from(m.width);
        let m_bottom = m_top + i64::from(m.height);
        let overlap_w = win_right.min(m_right) - i64::from(state.x).max(m_left);
        let overlap_h = win_bottom.min(m_bottom) - i64::from(state.y).max(m_top);
        overlap_w >= 120 && overlap_h >= 100
    })
}

fn load_state(path: &Path) -> Option<SavedWindowState> {
    let raw = fs::read_to_string(path).ok()?;
    let parsed: SavedWindowState = serde_json::from_str(&raw).ok()?;
    is_valid_dimensions(parsed.width, parsed.height).then_some(parsed)
}

fn save_state(path: &Path, state: &SavedWindowState) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec_pretty(state)
        .map_err(|err| std::io::Error::other(err.to_string()))?;
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_and_monitor_bounds_validation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("window-state.json");
        let state = SavedWindowState {
            x: 120,
            y: 80,
            width: 1440,
            height: 920,
            maximized: false,
        };
        save_state(&path, &state).unwrap();
        assert_eq!(load_state(&path), Some(state));

        let monitor = [MonitorRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        }];
        assert!(intersects_any_monitor(state, &monitor));
        let offscreen = SavedWindowState {
            x: 3200,
            y: 80,
            ..state
        };
        assert!(!intersects_any_monitor(offscreen, &monitor));
        assert!(!is_valid_dimensions(400, 300));
    }
}
