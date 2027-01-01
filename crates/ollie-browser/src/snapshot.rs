//! Compact AXTree + live DOM interactive page snapshot collector and formatter.

use crate::cdp::CdpClient;
use crate::error::{BrowserError, BrowserResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Duration;
use tracing::debug;
use uuid::Uuid;

/// Default maximum number of interactive element references included in a single snapshot.
pub const DEFAULT_MAX_SNAPSHOT_ELEMENTS: usize = 200;
/// Maximum formatted text tree length in bytes before clean truncation.
pub const MAX_SNAPSHOT_TREE_BYTES: usize = 16 * 1024;

/// Metadata stored for each assigned interactive element reference (`e1`, `e2`, ...).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElementRefInfo {
    /// Local lookup guard. A different agent can snapshot the same document.
    #[serde(skip)]
    pub(crate) snapshot_id: Uuid,
    pub r#ref: String,
    pub role: String,
    pub name: String,
    pub tag: String,
    pub input_type: Option<String>,
    pub selector: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub interactive: bool,
    pub value: Option<String>,
    pub checked: Option<bool>,
    pub disabled: bool,
    pub expanded: Option<bool>,
    pub href: Option<String>,
    pub placeholder: Option<String>,
    #[serde(default)]
    pub options: Vec<String>,
}

/// Structured page snapshot returned to callers and MCP tools.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageSnapshot {
    pub url: String,
    pub title: String,
    pub ref_count: usize,
    pub total_interactive: usize,
    pub truncated: bool,
    pub captcha_detected: bool,
    pub captcha_hint: Option<String>,
    pub elements: Vec<ElementRefInfo>,
    pub tree: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSnapshotData {
    url: String,
    title: String,
    viewport_width: f64,
    viewport_height: f64,
    scroll_y: f64,
    scroll_height: f64,
    total_interactive: usize,
    truncated: bool,
    captcha_cues: Vec<String>,
    login_wall_cues: Vec<String>,
    elements: Vec<ElementRefInfo>,
    context_items: Vec<RawContextItem>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RawContextItem {
    kind: String,
    text: String,
}

/// Collect a compact DOM + AXTree snapshot from the active CDP target session,
/// updating `ref_map` with the newly assigned `"e1"`, `"e2"`, ... references.
pub async fn collect_page_snapshot(
    client: &CdpClient,
    session_id: &str,
    max_elements: Option<usize>,
) -> BrowserResult<(PageSnapshot, HashMap<String, ElementRefInfo>)> {
    let limit = max_elements
        .unwrap_or(DEFAULT_MAX_SNAPSHOT_ELEMENTS)
        .clamp(1, 1000);

    let snapshot_id = Uuid::new_v4();
    let expression = build_dom_collector_js(limit, snapshot_id);
    let eval_res = client
        .send(
            "Runtime.evaluate",
            json!({
                "expression": expression,
                "returnByValue": true,
                "awaitPromise": false,
            }),
            Some(session_id),
        )
        .await?;

    if let Some(exc) = eval_res.get("exceptionDetails") {
        let msg = exc
            .get("exception")
            .and_then(|e| e.get("description"))
            .and_then(Value::as_str)
            .or_else(|| exc.get("text").and_then(Value::as_str))
            .unwrap_or("Failed to evaluate DOM snapshot collector");
        return Err(BrowserError::JsEvaluation(msg.to_string()));
    }

    let raw_val = eval_res
        .get("result")
        .and_then(|r| r.get("value"))
        .cloned()
        .ok_or_else(|| BrowserError::JsEvaluation("Snapshot collector returned no value".into()))?;

    let mut raw: RawSnapshotData = serde_json::from_value(raw_val)?;

    // Optional, bounded CDP Accessibility.getFullAXTree enrichment for live alerts / AX-only names.
    if let Ok(ax_tree) = client
        .send_with_timeout(
            "Accessibility.getFullAXTree",
            json!({ "depth": 8 }),
            Some(session_id),
            Duration::from_millis(1500),
        )
        .await
    {
        enrich_from_ax_tree(&mut raw, &ax_tree);
    } else {
        debug!("Skipping optional Accessibility.getFullAXTree enrichment");
    }

    let ref_map: HashMap<String, ElementRefInfo> = raw
        .elements
        .iter()
        .map(|el| {
            let mut reference = el.clone();
            reference.snapshot_id = snapshot_id;
            (el.r#ref.clone(), reference)
        })
        .collect();

    let snapshot = build_page_snapshot(raw);
    Ok((snapshot, ref_map))
}

fn enrich_from_ax_tree(raw: &mut RawSnapshotData, ax_tree: &Value) {
    let Some(nodes) = ax_tree.get("nodes").and_then(Value::as_array) else {
        return;
    };

    let mut ax_alerts = Vec::new();
    for node in nodes {
        if node.get("ignored").and_then(Value::as_bool).unwrap_or(false) {
            continue;
        }
        let role = node
            .get("role")
            .and_then(|r| r.get("value"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let name = node
            .get("name")
            .and_then(|n| n.get("value"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if name.is_empty() {
            continue;
        }
        if matches!(role, "alert" | "alertdialog" | "status") {
            let trimmed = truncate_chars(name, 200);
            if !ax_alerts.contains(&trimmed)
                && !raw
                    .context_items
                    .iter()
                    .any(|item| item.text.contains(&trimmed))
            {
                ax_alerts.push(trimmed);
            }
        }
    }

    for alert in ax_alerts.into_iter().take(5) {
        raw.context_items.insert(
            0,
            RawContextItem {
                kind: "alert".to_string(),
                text: alert,
            },
        );
    }
}

fn build_page_snapshot(raw: RawSnapshotData) -> PageSnapshot {
    let captcha_detected = !raw.captcha_cues.is_empty();
    let captcha_hint = if captcha_detected {
        Some(format!(
            "CAPTCHA / anti-bot verification detected ({}). Do NOT attempt to solve or bypass it automatically; ask the user to complete it manually in the visible Ollie browser window, then re-run ollie_tool_browser_snapshot.",
            raw.captcha_cues.join(", ")
        ))
    } else {
        None
    };

    let (tree, tree_truncated) = format_snapshot_tree(
        &raw.title,
        &raw.url,
        (raw.viewport_width.round() as u32, raw.viewport_height.round() as u32),
        (raw.scroll_y.round() as i64, raw.scroll_height.round() as i64),
        captcha_hint.as_deref(),
        &raw.login_wall_cues,
        &raw.context_items,
        &raw.elements,
        raw.total_interactive,
        raw.truncated,
    );

    PageSnapshot {
        url: raw.url,
        title: raw.title,
        ref_count: raw.elements.len(),
        total_interactive: raw.total_interactive,
        truncated: raw.truncated || tree_truncated,
        captcha_detected,
        captcha_hint,
        elements: raw.elements,
        tree,
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn format_snapshot_tree(
    title: &str,
    url: &str,
    viewport: (u32, u32),
    scroll: (i64, i64),
    captcha_hint: Option<&str>,
    login_wall_cues: &[String],
    context_items: &[RawContextItem],
    elements: &[ElementRefInfo],
    total_interactive: usize,
    elements_truncated: bool,
) -> (String, bool) {
    let mut lines = Vec::new();
    let clean_title = if title.trim().is_empty() {
        "(untitled)"
    } else {
        title.trim()
    };
    lines.push(format!("Page: {clean_title}"));
    lines.push(format!("URL: {url}"));
    lines.push(format!(
        "Viewport: {}x{} (scrollY {}/{})",
        viewport.0, viewport.1, scroll.0, scroll.1
    ));

    if let Some(hint) = captcha_hint {
        lines.push(format!("[!] CAPTCHA DETECTED: {hint}"));
    } else if !login_wall_cues.is_empty() {
        lines.push(format!(
            "[i] Login cue detected ({}): if manual sign-in is required, ask the user to sign in inside the visible browser window.",
            login_wall_cues.join(", ")
        ));
    }

    if !context_items.is_empty() {
        lines.push(String::new());
        lines.push("Page Content & Landmarks:".to_string());
        for item in context_items.iter().take(40) {
            lines.push(format!("- {}: {}", item.kind, item.text));
        }
    }

    lines.push(String::new());
    lines.push(format!(
        "Interactive Elements (showing {} of {}):",
        elements.len(),
        total_interactive
    ));
    if elements.is_empty() {
        lines.push("- (no visible interactive elements)".to_string());
    } else {
        for el in elements {
            lines.push(format_element_line(el));
        }
    }

    if elements_truncated {
        lines.push(format!(
            "... (truncated interactive list: showing {} of {}; scroll or pass a higher max_elements)",
            elements.len(),
            total_interactive
        ));
    }

    let mut out = String::new();
    let mut truncated_by_size = false;
    for line in lines {
        if out.len() + line.len() + 1 > MAX_SNAPSHOT_TREE_BYTES {
            out.push_str("... (snapshot text truncated at size limit)");
            truncated_by_size = true;
            break;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(&line);
    }

    (out, truncated_by_size)
}

fn format_element_line(el: &ElementRefInfo) -> String {
    let mut parts = vec![format!("- [{}] {}", el.r#ref, el.role)];
    if !el.name.is_empty() {
        parts.push(format!("\"{}\"", escape_inline(&el.name)));
    }
    if let Some(ref input_type) = el.input_type {
        if !matches!(input_type.as_str(), "text" | "button" | "submit") {
            parts.push(format!("type={input_type}"));
        }
    }
    if let Some(ref value) = el.value {
        if !value.is_empty() {
            let display_val = if el.input_type.as_deref() == Some("password") {
                "***".to_string()
            } else {
                truncate_chars(value, 80)
            };
            parts.push(format!("value=\"{}\"", escape_inline(&display_val)));
        }
    }
    if let Some(ref placeholder) = el.placeholder {
        if !placeholder.is_empty() && placeholder != &el.name {
            parts.push(format!(
                "placeholder=\"{}\"",
                escape_inline(&truncate_chars(placeholder, 60))
            ));
        }
    }
    if let Some(checked) = el.checked {
        parts.push(format!("checked={checked}"));
    }
    if let Some(expanded) = el.expanded {
        parts.push(format!("expanded={expanded}"));
    }
    if el.disabled {
        parts.push("disabled".to_string());
    }
    if !el.options.is_empty() {
        let preview: Vec<String> = el
            .options
            .iter()
            .take(8)
            .map(|o| format!("\"{}\"", escape_inline(o)))
            .collect();
        let suffix = if el.options.len() > 8 { ", ..." } else { "" };
        parts.push(format!("options=[{}{suffix}]", preview.join(", ")));
    }
    if let Some(ref href) = el.href {
        if !href.is_empty() && !href.starts_with("javascript:") {
            parts.push(format!("href=\"{}\"", escape_inline(&truncate_chars(href, 80))));
        }
    }

    parts.join(" ")
}

fn escape_inline(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace(['\n', '\r', '\t'], " ")
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{collected}...")
    } else {
        collected
    }
}

fn build_dom_collector_js(max_elements: usize, snapshot_id: Uuid) -> String {
    format!(
        r#"(() => {{
  const MAX_ELEMENTS = {max_elements};
  const refs = Object.create(null);
  refs.snapshotId = '{snapshot_id}';
  try {{
    Object.defineProperty(window, '__ollieRefs', {{
      value: refs,
      writable: true,
      configurable: true,
      enumerable: false,
    }});
  }} catch (_) {{
    window.__ollieRefs = refs;
  }}

  const collapse = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const clip = (s, n) => {{
    const c = collapse(s);
    return c.length > n ? c.slice(0, n) + '...' : c;
  }};

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD', 'TITLE',
    'PATH', 'DEFS', 'CLIPPATH', 'LINEARGRADIENT', 'RADIALGRADIENT', 'SYMBOL', 'USE'
  ]);
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
    'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'slider', 'spinbutton', 'treeitem'
  ]);

  const isVisible = (el) => {{
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
    const style = window.getComputedStyle(el);
    if (!style) return false;
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) {{
      return false;
    }}
    const rect = el.getBoundingClientRect();
    return rect.width > 0.5 && rect.height > 0.5;
  }};

  const getRole = (el) => {{
    const explicit = (el.getAttribute('role') || '').trim().toLowerCase();
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'input') {{
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'submit' || t === 'button' || t === 'reset' || t === 'image') return 'button';
      if (t === 'search') return 'searchbox';
      if (t === 'range') return 'slider';
      if (t === 'number') return 'spinbutton';
      return 'textbox';
    }}
    if (el.isContentEditable) return 'textbox';
    return tag;
  }};

  const isInteractive = (el) => {{
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {{
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      return t !== 'hidden';
    }}
    if (tag === 'button' || tag === 'textarea' || tag === 'select' || tag === 'summary') return true;
    if (tag === 'a' && el.hasAttribute('href')) return true;
    if (el.isContentEditable) return true;
    const role = (el.getAttribute('role') || '').trim().toLowerCase();
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (el.hasAttribute('onclick')) return true;
    const tabIdx = el.getAttribute('tabindex');
    if (tabIdx !== null && tabIdx !== '' && parseInt(tabIdx, 10) >= 0) return true;
    return false;
  }};

  const getAccessibleName = (el) => {{
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {{
      const parts = labelledBy.split(/\s+/).map((id) => {{
        const target = document.getElementById(id);
        return target ? collapse(target.innerText || target.textContent || '') : '';
      }}).filter(Boolean);
      if (parts.length > 0) return clip(parts.join(' '), 120);
    }}
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel && collapse(ariaLabel)) return clip(ariaLabel, 120);

    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {{
      if (el.labels && el.labels.length > 0) {{
        const labelText = Array.from(el.labels).map((l) => collapse(l.innerText || l.textContent || '')).filter(Boolean).join(' ');
        if (labelText) return clip(labelText, 120);
      }}
      if (el.id) {{
        try {{
          const lbl = document.querySelector(`label[for="${{CSS.escape(el.id)}}"]`);
          if (lbl) {{
            const txt = collapse(lbl.innerText || lbl.textContent || '');
            if (txt) return clip(txt, 120);
          }}
        }} catch (_) {{}}
      }}
      const t = (el.getAttribute('type') || '').toLowerCase();
      if ((t === 'submit' || t === 'button' || t === 'reset') && el.value) {{
        return clip(el.value, 120);
      }}
      const ph = el.getAttribute('placeholder');
      if (ph && collapse(ph)) return clip(ph, 120);
      const nameAttr = el.getAttribute('name');
      if (nameAttr && collapse(nameAttr)) return clip(nameAttr, 120);
    }}

    const title = el.getAttribute('title');
    if (title && collapse(title)) return clip(title, 120);
    const alt = el.getAttribute('alt');
    if (alt && collapse(alt)) return clip(alt, 120);

    if (tag !== 'select') {{
      const text = collapse(el.innerText || el.textContent || '');
      if (text) return clip(text, 120);
    }}
    return '';
  }};

  const buildSelector = (el) => {{
    if (el.id) {{
      try {{
        const sel = '#' + CSS.escape(el.id);
        if (document.querySelectorAll(sel).length === 1) return sel;
      }} catch (_) {{}}
    }}
    const testId = el.getAttribute('data-testid');
    if (testId) {{
      try {{
        const sel = `[data-testid="${{CSS.escape(testId)}}"]`;
        if (document.querySelectorAll(sel).length === 1) return sel;
      }} catch (_) {{}}
    }}
    const nameAttr = el.getAttribute('name');
    if (nameAttr) {{
      try {{
        const sel = `${{el.tagName.toLowerCase()}}[name="${{CSS.escape(nameAttr)}}"]`;
        if (document.querySelectorAll(sel).length === 1) return sel;
      }} catch (_) {{}}
    }}
    const segments = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 6) {{
      const tag = cur.tagName.toLowerCase();
      if (cur.id) {{
        try {{
          segments.unshift('#' + CSS.escape(cur.id));
          break;
        }} catch (_) {{}}
      }}
      let idx = 1;
      let sib = cur.previousElementSibling;
      while (sib) {{
        if (sib.tagName === cur.tagName) idx++;
        sib = sib.previousElementSibling;
      }}
      segments.unshift(`${{tag}}:nth-of-type(${{idx}})`);
      cur = cur.parentElement;
      depth++;
    }}
    return segments.join(' > ');
  }};

  const elements = [];
  const contextItems = [];
  const seenContext = new Set();
  let totalInteractive = 0;
  let refCounter = 0;

  const pushContext = (kind, text) => {{
    const cleaned = clip(text, 220);
    if (!cleaned) return;
    const key = kind + '|' + cleaned;
    if (seenContext.has(key) || contextItems.length >= 40) return;
    seenContext.add(key);
    contextItems.push({{ kind, text: cleaned }});
  }};

  const visit = (root) => {{
    if (!root) return;
    const children = root.children || [];
    for (let i = 0; i < children.length; i++) {{
      const el = children[i];
      if (!el || SKIP_TAGS.has(el.tagName)) continue;

      const style = window.getComputedStyle(el);
      if (style && (style.display === 'none' || style.visibility === 'hidden')) continue;

      const tag = el.tagName.toLowerCase();
      const roleAttr = (el.getAttribute('role') || '').trim().toLowerCase();

      if (isVisible(el)) {{
        if (/^h[1-6]$/.test(tag) || roleAttr === 'heading') {{
          pushContext(tag, el.innerText || el.textContent || '');
        }} else if (roleAttr === 'alert' || roleAttr === 'status' || roleAttr === 'dialog' || roleAttr === 'alertdialog') {{
          pushContext(roleAttr, el.innerText || el.textContent || '');
        }}

        if (isInteractive(el)) {{
          totalInteractive++;
          if (elements.length < MAX_ELEMENTS) {{
            refCounter++;
            const ref = 'e' + refCounter;
            refs[ref] = el;
            const rect = el.getBoundingClientRect();
            const role = getRole(el);
            const inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : null;
            let value = null;
            let checked = null;
            let options = [];

            if (tag === 'input') {{
              if (inputType === 'checkbox' || inputType === 'radio') {{
                checked = Boolean(el.checked);
              }} else if (inputType !== 'submit' && inputType !== 'button' && inputType !== 'reset') {{
                value = typeof el.value === 'string' ? el.value : null;
              }}
            }} else if (tag === 'textarea') {{
              value = typeof el.value === 'string' ? el.value : null;
            }} else if (tag === 'select') {{
              const selOpt = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
              value = selOpt ? collapse(selOpt.text || selOpt.value) : (el.value || null);
              options = Array.from(el.options || []).slice(0, 20).map((o) => collapse(o.text || o.value));
            }} else if (el.isContentEditable) {{
              value = clip(el.innerText || el.textContent || '', 120);
            }}

            if (checked === null && el.hasAttribute('aria-checked')) {{
              checked = el.getAttribute('aria-checked') === 'true';
            }}
            const expanded = el.hasAttribute('aria-expanded')
              ? el.getAttribute('aria-expanded') === 'true'
              : null;
            const disabled = Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true';
            const href = tag === 'a' ? (el.getAttribute('href') || null) : null;
            const placeholder = el.getAttribute('placeholder') || null;

            elements.push({{
              ref,
              role,
              name: getAccessibleName(el),
              tag,
              inputType,
              selector: buildSelector(el),
              x: rect.left + rect.width / 2,
              y: rect.top + rect.height / 2,
              width: rect.width,
              height: rect.height,
              interactive: true,
              value,
              checked,
              disabled,
              expanded,
              href,
              placeholder,
              options,
            }});
          }}
        }} else if (
          contextItems.length < 30 &&
          (tag === 'p' || tag === 'div' || tag === 'span' || tag === 'li' || tag === 'td' || tag === 'th' || tag === 'pre' || tag === 'code') &&
          el.children.length === 0
        ) {{
          const leafText = collapse(el.innerText || el.textContent || '');
          if (leafText.length >= 2) {{
            pushContext('text', leafText);
          }}
        }}
      }}

      if (el.shadowRoot) {{
        visit(el.shadowRoot);
      }}
      visit(el);
    }}
  }};

  if (document.body) {{
    visit(document.body);
  }}

  // CAPTCHA / anti-bot / login-wall detection
  const captchaCues = [];
  const addCaptcha = (cue) => {{
    if (!captchaCues.includes(cue)) captchaCues.push(cue);
  }};

  const iframePatterns = [
    ['recaptcha', 'reCAPTCHA iframe'],
    ['hcaptcha', 'hCaptcha iframe'],
    ['challenges.cloudflare.com', 'Cloudflare Turnstile/Challenge'],
    ['turnstile', 'Cloudflare Turnstile'],
    ['arkoselabs', 'Arkose Labs FunCaptcha'],
    ['funcaptcha', 'FunCaptcha'],
    ['geetest', 'GeeTest CAPTCHA'],
    ['captcha', 'CAPTCHA iframe'],
  ];
  for (const frame of document.querySelectorAll('iframe')) {{
    const src = (frame.getAttribute('src') || '').toLowerCase();
    const title = (frame.getAttribute('title') || '').toLowerCase();
    for (const [needle, label] of iframePatterns) {{
      if (src.includes(needle) || title.includes(needle)) {{
        addCaptcha(label);
      }}
    }}
  }}

  const domCaptchaSelectors = [
    ['.g-recaptcha, [data-sitekey][class*="recaptcha"]', 'reCAPTCHA widget'],
    ['.h-captcha, [data-hcaptcha-sitekey]', 'hCaptcha widget'],
    ['.cf-turnstile, input[name="cf-turnstile-response"]', 'Cloudflare Turnstile widget'],
    ['altcha-widget', 'Altcha proof-of-work widget'],
    ['[id*="captcha" i], [class*="geetest" i]', 'CAPTCHA element'],
  ];
  for (const [sel, label] of domCaptchaSelectors) {{
    try {{
      const match = document.querySelector(sel);
      if (match && isVisible(match)) {{
        addCaptcha(label);
      }}
    }} catch (_) {{}}
  }}

  const bodyTextLower = ((document.title || '') + ' ' + ((document.body && document.body.innerText) || '').slice(0, 4000)).toLowerCase();
  const textCaptchaPatterns = [
    ['verify you are human', 'human verification prompt'],
    ['checking your browser', 'browser security check'],
    ['just a moment...', 'Cloudflare challenge page'],
    ['attention required! | cloudflare', 'Cloudflare block/challenge'],
    ['i am not a robot', 'robot verification challenge'],
    ['人机验证', '人机验证提示'],
    ['请完成安全验证', '安全验证提示'],
    ['滑动拼图', '滑块拼图验证'],
    ['滑块验证', '滑块验证提示'],
    ['图形验证码', '图形验证码'],
  ];
  for (const [needle, label] of textCaptchaPatterns) {{
    if (bodyTextLower.includes(needle)) {{
      addCaptcha(label);
    }}
  }}

  const loginWallCues = [];
  const hasVisiblePassword = Array.from(document.querySelectorAll('input[type="password"]')).some(isVisible);
  if (hasVisiblePassword) {{
    loginWallCues.push('password input visible');
  }}
  if (bodyTextLower.includes('扫码登录') || bodyTextLower.includes('scan qr')) {{
    loginWallCues.push('QR code sign-in');
  }}

  return {{
    url: window.location.href || '',
    title: document.title || '',
    viewportWidth: window.innerWidth || 0,
    viewportHeight: window.innerHeight || 0,
    scrollY: window.scrollY || 0,
    scrollHeight: (document.documentElement && document.documentElement.scrollHeight) || 0,
    totalInteractive,
    truncated: totalInteractive > elements.length,
    captchaCues,
    loginWallCues,
    elements,
    contextItems,
  }};
}})()"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_element(ref_id: &str, role: &str, name: &str) -> ElementRefInfo {
        ElementRefInfo {
            snapshot_id: Uuid::nil(),
            r#ref: ref_id.to_string(),
            role: role.to_string(),
            name: name.to_string(),
            tag: "button".to_string(),
            input_type: None,
            selector: format!("#{ref_id}"),
            x: 100.0,
            y: 50.0,
            width: 80.0,
            height: 30.0,
            interactive: true,
            value: None,
            checked: None,
            disabled: false,
            expanded: None,
            href: None,
            placeholder: None,
            options: Vec::new(),
        }
    }

    #[test]
    fn snapshot_formatting_masks_passwords_and_shows_captcha_warning() {
        let mut pwd = sample_element("e1", "textbox", "Password");
        pwd.tag = "input".to_string();
        pwd.input_type = Some("password".to_string());
        pwd.value = Some("super-secret".to_string());

        let mut btn = sample_element("e2", "button", "Submit");
        btn.disabled = true;

        let raw = RawSnapshotData {
            url: "https://example.com/login".to_string(),
            title: "Sign In".to_string(),
            viewport_width: 1280.0,
            viewport_height: 800.0,
            scroll_y: 0.0,
            scroll_height: 900.0,
            total_interactive: 2,
            truncated: false,
            captcha_cues: vec!["Cloudflare Turnstile".to_string()],
            login_wall_cues: vec!["password input visible".to_string()],
            elements: vec![pwd, btn],
            context_items: vec![RawContextItem {
                kind: "h1".to_string(),
                text: "Welcome back".to_string(),
            }],
        };

        let snap = build_page_snapshot(raw);
        assert!(snap.captcha_detected);
        assert!(snap
            .captcha_hint
            .as_deref()
            .unwrap()
            .contains("Cloudflare Turnstile"));
        assert!(snap.tree.contains("[!] CAPTCHA DETECTED"));
        assert!(snap.tree.contains("value=\"***\""));
        assert!(!snap.tree.contains("super-secret"));
        assert!(snap.tree.contains("[e2] button \"Submit\" disabled"));
    }

    #[test]
    fn snapshot_formatting_truncates_cleanly_for_huge_element_lists() {
        let elements: Vec<ElementRefInfo> = (1..=600)
            .map(|i| {
                sample_element(
                    &format!("e{i}"),
                    "link",
                    &format!("Very long link label number {i} for testing truncation"),
                )
            })
            .collect();

        let (tree, truncated) = format_snapshot_tree(
            "Huge Page",
            "https://example.com/huge",
            (1280, 800),
            (0, 10000),
            None,
            &[],
            &[],
            &elements,
            600,
            false,
        );
        assert!(truncated);
        assert!(tree.len() <= MAX_SNAPSHOT_TREE_BYTES + 128);
        assert!(tree.contains("snapshot text truncated"));
    }
}
