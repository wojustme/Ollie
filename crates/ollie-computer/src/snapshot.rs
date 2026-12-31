//! Native OS Accessibility Tree (macOS `AXUIElement` / Windows `UIAutomation`) snapshot
//! types, strict password-field redaction, and compact LLM-readable tree formatting.

use serde::{Deserialize, Serialize};

use crate::config::WindowInfo;

/// Default maximum number of interactive elements included in a single accessibility snapshot.
pub const DEFAULT_SNAPSHOT_MAX_ELEMENTS: usize = 200;
/// Minimum allowed `max_elements` for accessibility snapshots.
pub const MIN_SNAPSHOT_MAX_ELEMENTS: usize = 1;
/// Maximum allowed `max_elements` for accessibility snapshots.
pub const MAX_SNAPSHOT_MAX_ELEMENTS: usize = 500;

/// Default maximum tree traversal depth from the target window root.
pub const DEFAULT_SNAPSHOT_MAX_DEPTH: usize = 16;
/// Minimum allowed `max_depth`.
pub const MIN_SNAPSHOT_MAX_DEPTH: usize = 1;
/// Maximum allowed `max_depth`.
pub const MAX_SNAPSHOT_MAX_DEPTH: usize = 24;

/// Default accessibility tree traversal timeout in milliseconds.
pub const DEFAULT_SNAPSHOT_TIMEOUT_MS: u64 = 1_500;
/// Minimum allowed `timeout_ms`.
pub const MIN_SNAPSHOT_TIMEOUT_MS: u64 = 200;
/// Maximum allowed `timeout_ms`.
pub const MAX_SNAPSHOT_TIMEOUT_MS: u64 = 5_000;

/// Maximum formatted tree string size in bytes before clean truncation.
pub const MAX_SNAPSHOT_TREE_BYTES: usize = 24 * 1024;

const MAX_INLINE_TEXT_CHARS: usize = 120;

/// Options controlling native accessibility tree snapshot extraction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotOptions {
    #[serde(default, alias = "window_id")]
    pub window_id: Option<u32>,
    #[serde(default = "default_max_elements", alias = "max_elements")]
    pub max_elements: usize,
    #[serde(default = "default_max_depth", alias = "max_depth")]
    pub max_depth: usize,
    #[serde(default = "default_timeout_ms", alias = "timeout_ms")]
    pub timeout_ms: u64,
}

fn default_max_elements() -> usize {
    DEFAULT_SNAPSHOT_MAX_ELEMENTS
}

fn default_max_depth() -> usize {
    DEFAULT_SNAPSHOT_MAX_DEPTH
}

fn default_timeout_ms() -> u64 {
    DEFAULT_SNAPSHOT_TIMEOUT_MS
}

impl Default for SnapshotOptions {
    fn default() -> Self {
        Self {
            window_id: None,
            max_elements: DEFAULT_SNAPSHOT_MAX_ELEMENTS,
            max_depth: DEFAULT_SNAPSHOT_MAX_DEPTH,
            timeout_ms: DEFAULT_SNAPSHOT_TIMEOUT_MS,
        }
    }
}

impl SnapshotOptions {
    /// Returns `max_elements` clamped to `1..=500`.
    pub fn clamped_max_elements(&self) -> usize {
        self.max_elements
            .clamp(MIN_SNAPSHOT_MAX_ELEMENTS, MAX_SNAPSHOT_MAX_ELEMENTS)
    }

    /// Returns `max_depth` clamped to `1..=24`.
    pub fn clamped_max_depth(&self) -> usize {
        self.max_depth
            .clamp(MIN_SNAPSHOT_MAX_DEPTH, MAX_SNAPSHOT_MAX_DEPTH)
    }

    /// Returns `timeout_ms` clamped to `200..=5000`.
    pub fn clamped_timeout_ms(&self) -> u64 {
        self.timeout_ms
            .clamp(MIN_SNAPSHOT_TIMEOUT_MS, MAX_SNAPSHOT_TIMEOUT_MS)
    }
}

/// Raw accessibility node returned by a [`crate::platform::PlatformBackend`] traversal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessibilityNode {
    pub role: String,
    pub title: String,
    pub value: Option<String>,
    pub enabled: bool,
    pub focused: bool,
    pub is_secure: bool,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub depth: usize,
    /// Child index path from the target window root for silent OS AX/UIA re-lookup.
    #[serde(default)]
    pub ax_path: Vec<usize>,
}

impl AccessibilityNode {
    /// Horizontal center of this element in OS logical coordinates.
    pub fn center_x(&self) -> i32 {
        self.x.saturating_add((self.width / 2) as i32)
    }

    /// Vertical center of this element in OS logical coordinates.
    pub fn center_y(&self) -> i32 {
        self.y.saturating_add((self.height / 2) as i32)
    }

    /// Center point `(x, y)` of this element in OS logical coordinates.
    pub fn center_point(&self) -> (i32, i32) {
        (self.center_x(), self.center_y())
    }

    /// Enforce strict password-field redaction: secure fields NEVER retain a value.
    pub fn sanitize_security(&mut self) {
        if self.is_secure || self.role.eq_ignore_ascii_case("secure_textfield") {
            self.is_secure = true;
            self.value = None;
        }
    }
}

/// Indexed interactive accessibility element assigned a stable per-snapshot ref (`"u1"`, `"u2"`, ...).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotElement {
    pub ref_id: String,
    pub role: String,
    pub title: String,
    pub value: Option<String>,
    pub enabled: bool,
    pub focused: bool,
    pub is_secure: bool,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub depth: usize,
    #[serde(default)]
    pub ax_path: Vec<usize>,
}

impl SnapshotElement {
    /// Construct a [`SnapshotElement`] from an [`AccessibilityNode`], enforcing password redaction.
    pub fn from_node(ref_id: String, mut node: AccessibilityNode) -> Self {
        node.sanitize_security();
        Self {
            ref_id,
            role: node.role,
            title: node.title,
            value: node.value,
            enabled: node.enabled,
            focused: node.focused,
            is_secure: node.is_secure,
            x: node.x,
            y: node.y,
            width: node.width,
            height: node.height,
            depth: node.depth,
            ax_path: node.ax_path,
        }
    }

    /// Horizontal center of this element in OS logical coordinates.
    pub fn center_x(&self) -> i32 {
        self.x.saturating_add((self.width / 2) as i32)
    }

    /// Vertical center of this element in OS logical coordinates.
    pub fn center_y(&self) -> i32 {
        self.y.saturating_add((self.height / 2) as i32)
    }

    /// Center point `(x, y)` of this element in OS logical coordinates.
    pub fn center_point(&self) -> (i32, i32) {
        (self.center_x(), self.center_y())
    }

    /// Convert back to an [`AccessibilityNode`] for backend AX/UIA direct actions.
    pub fn to_node(&self) -> AccessibilityNode {
        let mut node = AccessibilityNode {
            role: self.role.clone(),
            title: self.title.clone(),
            value: self.value.clone(),
            enabled: self.enabled,
            focused: self.focused,
            is_secure: self.is_secure,
            x: self.x,
            y: self.y,
            width: self.width,
            height: self.height,
            depth: self.depth,
            ax_path: self.ax_path.clone(),
        };
        node.sanitize_security();
        node
    }
}

/// Complete accessibility snapshot result returned by [`crate::ComputerManager::snapshot`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotOutput {
    pub tree: String,
    pub elements: Vec<SnapshotElement>,
    pub window: WindowInfo,
    pub truncated: bool,
    pub elapsed_ms: u64,
}

/// Build a [`SnapshotOutput`] from raw backend nodes: enforces password redaction,
/// assigns `u1..uN` refs, clamps to `opts.clamped_max_elements()`, and renders the compact tree.
pub fn build_snapshot_output(
    window: WindowInfo,
    raw_nodes: Vec<AccessibilityNode>,
    opts: &SnapshotOptions,
    elapsed_ms: u64,
) -> SnapshotOutput {
    let max_elements = opts.clamped_max_elements();
    let timeout_ms = opts.clamped_timeout_ms();
    let mut truncated = raw_nodes.len() > max_elements || elapsed_ms >= timeout_ms;

    let mut elements = Vec::with_capacity(raw_nodes.len().min(max_elements));
    for (idx, node) in raw_nodes.into_iter().take(max_elements).enumerate() {
        let ref_id = format!("u{}", idx + 1);
        elements.push(SnapshotElement::from_node(ref_id, node));
    }

    let (tree, tree_truncated) = format_snapshot_tree(&window, &elements, truncated);
    if tree_truncated {
        truncated = true;
    }

    SnapshotOutput {
        tree,
        elements,
        window,
        truncated,
        elapsed_ms,
    }
}

/// Normalize an element reference string (`"u1"`, `"[u1]"`, `" U1 "`) into canonical lowercase `"u1"`.
pub fn normalize_element_ref(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    stripped.trim().to_ascii_lowercase()
}

fn is_text_value_role(role: &str) -> bool {
    matches!(
        role.to_ascii_lowercase().as_str(),
        "textfield" | "textarea" | "combobox" | "searchfield" | "edit"
    )
}

fn sanitize_inline_text(input: &str) -> String {
    let mut out = String::new();
    let mut char_count = 0usize;
    let mut prev_ws = false;

    for ch in input.trim().chars() {
        let mapped = if ch.is_control() || ch.is_whitespace() {
            if prev_ws {
                continue;
            }
            prev_ws = true;
            ' '
        } else {
            prev_ws = false;
            ch
        };

        if char_count >= MAX_INLINE_TEXT_CHARS {
            out.push('…');
            break;
        }
        match mapped {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            other => out.push(other),
        }
        char_count += 1;
    }
    out
}

/// Format window header + indented interactive elements into a compact tree string.
/// Returns `(formatted_tree, was_byte_truncated)`.
pub fn format_snapshot_tree(
    window: &WindowInfo,
    elements: &[SnapshotElement],
    truncated: bool,
) -> (String, bool) {
    let mut out = String::with_capacity(1024);
    let win_title = sanitize_inline_text(&window.title);
    let app_name = sanitize_inline_text(&window.app_name);

    out.push_str(&format!(
        "Window [w{}] \"{}\" (app=\"{}\", bounds={},{} {}x{}, focused={})",
        window.window_id,
        win_title,
        app_name,
        window.x,
        window.y,
        window.width,
        window.height,
        window.is_focused
    ));

    if elements.is_empty() {
        out.push_str("\n  (no interactive accessibility elements found)");
        return (out, false);
    }

    let mut byte_truncated = false;
    for elem in elements {
        let indent_levels = elem.depth.clamp(1, 8);
        let mut line = String::with_capacity(96);
        line.push('\n');
        for _ in 0..indent_levels {
            line.push_str("  ");
        }
        line.push('[');
        line.push_str(&elem.ref_id);
        line.push_str("] ");
        line.push_str(&elem.role);

        let clean_title = sanitize_inline_text(&elem.title);
        if !clean_title.is_empty() {
            line.push_str(" \"");
            line.push_str(&clean_title);
            line.push('"');
        }

        if elem.is_secure {
            line.push_str(" [redacted]");
        } else if is_text_value_role(&elem.role) {
            if let Some(ref val) = elem.value {
                let clean_val = sanitize_inline_text(val);
                if !clean_val.is_empty() {
                    line.push_str(" value=\"");
                    line.push_str(&clean_val);
                    line.push('"');
                }
            }
        }

        line.push_str(&format!(
            " ({},{} {}x{})",
            elem.x, elem.y, elem.width, elem.height
        ));

        if !elem.enabled {
            line.push_str(" disabled");
        }
        if elem.focused {
            line.push_str(" focused");
        }

        if out.len() + line.len() > MAX_SNAPSHOT_TREE_BYTES {
            byte_truncated = true;
            break;
        }
        out.push_str(&line);
    }

    if truncated || byte_truncated {
        out.push_str("\n  ... (truncated; narrow window or increase max_elements/max_depth)");
    }

    (out, byte_truncated)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_window() -> WindowInfo {
        WindowInfo {
            window_id: 42,
            app_name: "Messages".to_string(),
            process_name: "com.apple.MobileSMS".to_string(),
            pid: 512,
            title: "Team Chat".to_string(),
            display_id: Some(1),
            x: 100,
            y: 80,
            width: 900,
            height: 700,
            is_focused: true,
            is_minimized: false,
            blocked_reason: None,
        }
    }

    #[test]
    fn snapshot_options_clamp_bounds() {
        let low = SnapshotOptions {
            window_id: None,
            max_elements: 0,
            max_depth: 0,
            timeout_ms: 10,
        };
        assert_eq!(low.clamped_max_elements(), 1);
        assert_eq!(low.clamped_max_depth(), 1);
        assert_eq!(low.clamped_timeout_ms(), 200);

        let high = SnapshotOptions {
            window_id: Some(7),
            max_elements: 9999,
            max_depth: 100,
            timeout_ms: 99_999,
        };
        assert_eq!(high.clamped_max_elements(), 500);
        assert_eq!(high.clamped_max_depth(), 24);
        assert_eq!(high.clamped_timeout_ms(), 5_000);
    }

    #[test]
    fn secure_field_value_is_always_stripped_and_redacted() {
        let nodes = vec![
            AccessibilityNode {
                role: "button".to_string(),
                title: "Send".to_string(),
                value: Some("ignored on button".to_string()),
                enabled: true,
                focused: false,
                is_secure: false,
                x: 442,
                y: 290,
                width: 56,
                height: 28,
                depth: 1,
                ax_path: vec![0, 1],
            },
            AccessibilityNode {
                role: "textfield".to_string(),
                title: "Message".to_string(),
                value: Some("Hello world".to_string()),
                enabled: true,
                focused: true,
                is_secure: false,
                x: 200,
                y: 290,
                width: 230,
                height: 28,
                depth: 2,
                ax_path: vec![0, 2],
            },
            AccessibilityNode {
                role: "secure_textfield".to_string(),
                title: "Password".to_string(),
                // Adversarial: even if a raw node ever contained a secret, it MUST be stripped!
                value: Some("s3cr3t-passw0rd!".to_string()),
                enabled: true,
                focused: false,
                is_secure: true,
                x: 200,
                y: 330,
                width: 230,
                height: 28,
                depth: 2,
                ax_path: vec![0, 3],
            },
            AccessibilityNode {
                role: "button".to_string(),
                title: "Delete".to_string(),
                value: None,
                enabled: false,
                focused: false,
                is_secure: false,
                x: 510,
                y: 290,
                width: 60,
                height: 28,
                depth: 1,
                ax_path: vec![0, 4],
            },
        ];

        let out = build_snapshot_output(sample_window(), nodes, &SnapshotOptions::default(), 14);
        assert!(!out.truncated);
        assert_eq!(out.elements.len(), 4);
        assert_eq!(out.elements[0].ref_id, "u1");
        assert_eq!(out.elements[2].ref_id, "u3");
        assert!(out.elements[2].is_secure);
        assert_eq!(out.elements[2].value, None);

        assert!(out.tree.starts_with(
            "Window [w42] \"Team Chat\" (app=\"Messages\", bounds=100,80 900x700, focused=true)"
        ));
        assert!(out.tree.contains("  [u1] button \"Send\" (442,290 56x28)"));
        assert!(!out.tree.contains("ignored on button"));
        assert!(out
            .tree
            .contains("    [u2] textfield \"Message\" value=\"Hello world\" (200,290 230x28) focused"));
        assert!(out
            .tree
            .contains("    [u3] secure_textfield \"Password\" [redacted] (200,330 230x28)"));
        assert!(!out.tree.contains("s3cr3t-passw0rd!"));
        assert!(out
            .tree
            .contains("  [u4] button \"Delete\" (510,290 60x28) disabled"));
    }

    #[test]
    fn normalize_element_ref_handles_brackets_and_case() {
        assert_eq!(normalize_element_ref("u1"), "u1");
        assert_eq!(normalize_element_ref(" [U12] "), "u12");
    }
}
