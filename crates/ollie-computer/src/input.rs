//! Keyboard shortcut parsing, smooth drag interpolation, and RAII input release guard.

use serde::{Deserialize, Serialize};

use crate::config::{KeyModifier, MouseButton};
use crate::error::{ComputerError, ComputerResult};
use crate::platform::PlatformBackend;

/// Cross-platform key identifier independent of OS-specific `enigo` key enums.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeySpec {
    Enter,
    Escape,
    Tab,
    Backspace,
    Delete,
    Space,
    CapsLock,
    ArrowUp,
    ArrowDown,
    ArrowLeft,
    ArrowRight,
    Home,
    End,
    PageUp,
    PageDown,
    Function(u8),
    Modifier(KeyModifier),
    Char(char),
    VolumeUp,
    VolumeDown,
    VolumeMute,
    MediaPlayPause,
    MediaNextTrack,
    MediaPrevTrack,
}

/// Parsed keyboard chord: zero or more modifiers plus a primary key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyChord {
    pub modifiers: Vec<KeyModifier>,
    pub key: KeySpec,
}

/// Parse a key or shortcut chord string such as `"Enter"`, `"Escape"`, `"Tab"`, `"Meta+s"`,
/// `"Control+Shift+p"`, `"Alt+F4"`, `"Cmd+Shift+Escape"`, or `"Meta++"`.
pub fn parse_key_chord(raw: &str) -> ComputerResult<KeyChord> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ComputerError::InvalidArgument(
            "Key specification cannot be empty".to_string(),
        ));
    }

    // Handle literal single "+"
    if trimmed == "+" {
        return Ok(KeyChord {
            modifiers: Vec::new(),
            key: KeySpec::Char('+'),
        });
    }

    // Split on '+' while preserving a trailing literal '+' (e.g. "Meta++" -> ["Meta", "+"])
    let mut parts: Vec<&str> = Vec::new();
    let mut start = 0usize;
    let bytes = trimmed.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'+' {
            if i == bytes.len() - 1 && start == i {
                // Trailing '+' after a '+' separator -> literal '+' key
                parts.push("+");
                start = bytes.len();
                break;
            }
            if i > start {
                parts.push(trimmed[start..i].trim());
            }
            start = i + 1;
        }
        i += 1;
    }
    if start < bytes.len() {
        parts.push(trimmed[start..].trim());
    }

    parts.retain(|p| !p.is_empty());
    if parts.is_empty() {
        return Err(ComputerError::InvalidArgument(format!(
            "Invalid key specification '{raw}'"
        )));
    }

    let (mod_parts, key_part) = parts.split_at(parts.len() - 1);
    let mut modifiers = Vec::with_capacity(mod_parts.len());
    for m in mod_parts {
        let modifier = parse_modifier_token(m).ok_or_else(|| {
            ComputerError::InvalidArgument(format!(
                "Unknown modifier '{m}' in key chord '{raw}'. Expected Meta/Cmd, Control/Ctrl, Alt/Option, or Shift."
            ))
        })?;
        if !modifiers.contains(&modifier) {
            modifiers.push(modifier);
        }
    }

    let key = parse_single_key(key_part[0]).ok_or_else(|| {
        ComputerError::InvalidArgument(format!(
            "Unrecognized key '{}' in key specification '{raw}'",
            key_part[0]
        ))
    })?;

    Ok(KeyChord { modifiers, key })
}

fn parse_modifier_token(token: &str) -> Option<KeyModifier> {
    match token.trim().to_ascii_lowercase().as_str() {
        "meta" | "cmd" | "command" | "super" | "win" | "windows" | "commandorcontrol" => {
            #[cfg(target_os = "macos")]
            if token.trim().eq_ignore_ascii_case("commandorcontrol") {
                return Some(KeyModifier::Meta);
            }
            #[cfg(not(target_os = "macos"))]
            if token.trim().eq_ignore_ascii_case("commandorcontrol") {
                return Some(KeyModifier::Ctrl);
            }
            Some(KeyModifier::Meta)
        }
        "ctrl" | "control" => Some(KeyModifier::Ctrl),
        "alt" | "option" | "opt" => Some(KeyModifier::Alt),
        "shift" => Some(KeyModifier::Shift),
        _ => None,
    }
}

fn parse_single_key(token: &str) -> Option<KeySpec> {
    let t = token.trim();
    if t.is_empty() {
        return None;
    }

    // Named keys (case-insensitive)
    match t.to_ascii_lowercase().as_str() {
        "enter" | "return" | "ret" => return Some(KeySpec::Enter),
        "escape" | "esc" => return Some(KeySpec::Escape),
        "tab" => return Some(KeySpec::Tab),
        "backspace" | "bksp" => return Some(KeySpec::Backspace),
        "delete" | "del" | "forwarddelete" => return Some(KeySpec::Delete),
        "space" | "spacebar" => return Some(KeySpec::Space),
        "capslock" | "caps_lock" | "caps" => return Some(KeySpec::CapsLock),
        "arrowup" | "up" | "uparrow" => return Some(KeySpec::ArrowUp),
        "arrowdown" | "down" | "downarrow" => return Some(KeySpec::ArrowDown),
        "arrowleft" | "left" | "leftarrow" => return Some(KeySpec::ArrowLeft),
        "arrowright" | "right" | "rightarrow" => return Some(KeySpec::ArrowRight),
        "home" => return Some(KeySpec::Home),
        "end" => return Some(KeySpec::End),
        "pageup" | "page_up" | "pgup" => return Some(KeySpec::PageUp),
        "pagedown" | "page_down" | "pgdn" => return Some(KeySpec::PageDown),
        "plus" => return Some(KeySpec::Char('+')),
        "minus" => return Some(KeySpec::Char('-')),
        "volumeup" | "volume_up" => return Some(KeySpec::VolumeUp),
        "volumedown" | "volume_down" => return Some(KeySpec::VolumeDown),
        "volumemute" | "volume_mute" | "mute" => return Some(KeySpec::VolumeMute),
        "mediaplaypause" | "playpause" => return Some(KeySpec::MediaPlayPause),
        "medianexttrack" | "nexttrack" => return Some(KeySpec::MediaNextTrack),
        "mediaprevtrack" | "prevtrack" => return Some(KeySpec::MediaPrevTrack),
        other => {
            // Standalone modifier key
            if let Some(m) = parse_modifier_token(other) {
                return Some(KeySpec::Modifier(m));
            }
            // Function keys F1..=F20
            if let Some(num_str) = other.strip_prefix('f') {
                if let Ok(n) = num_str.parse::<u8>() {
                    if (1..=20).contains(&n) {
                        return Some(KeySpec::Function(n));
                    }
                }
            }
        }
    }

    // Single character (ASCII letter, digit, punctuation, or Unicode char)
    let mut chars = t.chars();
    let first = chars.next()?;
    if chars.next().is_none() {
        return Some(KeySpec::Char(first));
    }

    None
}

/// Platform-appropriate Select-All shortcut (`Meta+a` on macOS, `Ctrl+a` elsewhere).
pub fn select_all_chord() -> KeyChord {
    #[cfg(target_os = "macos")]
    let modifier = KeyModifier::Meta;
    #[cfg(not(target_os = "macos"))]
    let modifier = KeyModifier::Ctrl;

    KeyChord {
        modifiers: vec![modifier],
        key: KeySpec::Char('a'),
    }
}

/// Compute `steps` linearly interpolated integer points from `from` to `to` (inclusive of `to`).
pub fn interpolate_points(from: (i32, i32), to: (i32, i32), steps: u32) -> Vec<(i32, i32)> {
    let steps = steps.clamp(1, 200);
    let mut points = Vec::with_capacity(steps as usize);
    let dx = f64::from(to.0) - f64::from(from.0);
    let dy = f64::from(to.1) - f64::from(from.1);

    for step in 1..=steps {
        if step == steps {
            points.push(to);
        } else {
            let t = f64::from(step) / f64::from(steps);
            let x = (f64::from(from.0) + dx * t).round() as i32;
            let y = (f64::from(from.1) + dy * t).round() as i32;
            points.push((x, y));
        }
    }
    points
}

/// RAII guard guaranteeing that all held keyboard modifiers, keys, and mouse buttons
/// are released in reverse order even if an action returns an error, detects user takeover,
/// is cancelled, or panics.
pub struct PressedInputGuard<'a> {
    backend: &'a dyn PlatformBackend,
    held_modifiers: Vec<KeyModifier>,
    held_keys: Vec<KeySpec>,
    held_buttons: Vec<MouseButton>,
}

impl<'a> PressedInputGuard<'a> {
    pub fn new(backend: &'a dyn PlatformBackend) -> Self {
        Self {
            backend,
            held_modifiers: Vec::new(),
            held_keys: Vec::new(),
            held_buttons: Vec::new(),
        }
    }

    /// Press and track a keyboard modifier.
    pub fn press_modifier(&mut self, modifier: KeyModifier) -> ComputerResult<()> {
        if self.held_modifiers.contains(&modifier) {
            return Ok(());
        }
        self.backend.key_down(KeySpec::Modifier(modifier))?;
        self.held_modifiers.push(modifier);
        Ok(())
    }

    /// Press and track an arbitrary key.
    pub fn press_key(&mut self, key: KeySpec) -> ComputerResult<()> {
        self.backend.key_down(key)?;
        self.held_keys.push(key);
        Ok(())
    }

    /// Press and track a mouse button.
    pub fn press_button(&mut self, button: MouseButton) -> ComputerResult<()> {
        if self.held_buttons.contains(&button) {
            return Ok(());
        }
        self.backend.mouse_down(button)?;
        self.held_buttons.push(button);
        Ok(())
    }

    /// Explicitly release a held mouse button early.
    pub fn release_button(&mut self, button: MouseButton) -> ComputerResult<()> {
        if let Some(pos) = self.held_buttons.iter().rposition(|b| *b == button) {
            self.held_buttons.remove(pos);
            self.backend.mouse_up(button)?;
        }
        Ok(())
    }

    /// Release all currently tracked mouse buttons, keys, and modifiers in LIFO order.
    pub fn release_all(&mut self) {
        while let Some(button) = self.held_buttons.pop() {
            if let Err(err) = self.backend.mouse_up(button) {
                tracing::warn!(?button, error = %err, "Failed to release mouse button in guard");
            }
        }
        while let Some(key) = self.held_keys.pop() {
            if let Err(err) = self.backend.key_up(key) {
                tracing::warn!(?key, error = %err, "Failed to release key in guard");
            }
        }
        while let Some(modifier) = self.held_modifiers.pop() {
            if let Err(err) = self.backend.key_up(KeySpec::Modifier(modifier)) {
                tracing::warn!(?modifier, error = %err, "Failed to release modifier in guard");
            }
        }
    }
}

impl Drop for PressedInputGuard<'_> {
    fn drop(&mut self) {
        self.release_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_single_and_chord_keys() {
        assert_eq!(
            parse_key_chord("Enter").unwrap(),
            KeyChord {
                modifiers: vec![],
                key: KeySpec::Enter
            }
        );
        assert_eq!(
            parse_key_chord("Escape").unwrap(),
            KeyChord {
                modifiers: vec![],
                key: KeySpec::Escape
            }
        );
        assert_eq!(
            parse_key_chord("Tab").unwrap(),
            KeyChord {
                modifiers: vec![],
                key: KeySpec::Tab
            }
        );
        assert_eq!(
            parse_key_chord("Meta+s").unwrap(),
            KeyChord {
                modifiers: vec![KeyModifier::Meta],
                key: KeySpec::Char('s')
            }
        );
        assert_eq!(
            parse_key_chord("Control+Shift+p").unwrap(),
            KeyChord {
                modifiers: vec![KeyModifier::Ctrl, KeyModifier::Shift],
                key: KeySpec::Char('p')
            }
        );
        assert_eq!(
            parse_key_chord("Alt+F4").unwrap(),
            KeyChord {
                modifiers: vec![KeyModifier::Alt],
                key: KeySpec::Function(4)
            }
        );
        assert_eq!(
            parse_key_chord("Cmd+Option+ArrowLeft").unwrap(),
            KeyChord {
                modifiers: vec![KeyModifier::Meta, KeyModifier::Alt],
                key: KeySpec::ArrowLeft
            }
        );
        assert_eq!(
            parse_key_chord("Meta++").unwrap(),
            KeyChord {
                modifiers: vec![KeyModifier::Meta],
                key: KeySpec::Char('+')
            }
        );
        assert_eq!(
            parse_key_chord("+").unwrap(),
            KeyChord {
                modifiers: vec![],
                key: KeySpec::Char('+')
            }
        );
        assert!(parse_key_chord("").is_err());
        assert!(parse_key_chord("UnknownKeyName").is_err());
        assert!(parse_key_chord("BogusMod+a").is_err());
        assert!(parse_key_chord("F25").is_err());
    }

    #[test]
    fn interpolate_points_ends_at_exact_destination() {
        let pts = interpolate_points((100, 200), (220, 320), 12);
        assert_eq!(pts.len(), 12);
        assert_eq!(pts[0], (110, 210));
        assert_eq!(pts[5], (160, 260));
        assert_eq!(*pts.last().unwrap(), (220, 320));

        // Negative offsets & single step
        let single = interpolate_points((-500, 100), (-100, -50), 1);
        assert_eq!(single, vec![(-100, -50)]);
    }
}
