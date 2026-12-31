//! Conversation-owned, immutable mock UI prototypes. Never project files.
use serde::{Deserialize, Serialize};

pub const MAX_PROTOTYPE_BYTES: usize = 256 * 1024;
pub const MAX_PROTOTYPE_REVISIONS: usize = 512;
pub const MAX_PROTOTYPES_PER_TURN: usize = 8;

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrototypeSummary {
    pub prototype_id: String,
    pub thread_id: String,
    pub turn_id: String,
    pub version: u32,
    pub title: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional))]
    pub restored_from: Option<u32>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrototypeRevision {
    pub summary: PrototypeSummary,
    pub html: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PublishPrototype {
    pub prototype_id: Option<String>,
    pub base_version: Option<u32>,
    pub title: String,
    pub html: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PrototypeEdit {
    pub old_text: String,
    pub new_text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchPrototype {
    pub prototype_id: String,
    pub base_version: u32,
    #[serde(default)]
    pub title: Option<String>,
    pub edits: Vec<PrototypeEdit>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromotePrototypeResult {
    pub thread: crate::ThreadRecord,
    pub prototype: PrototypeSummary,
}

/// This selects an output capability, not a project/file/network grant.
pub fn requests_prototype(prompt: &str) -> bool {
    let text = prompt.to_lowercase();
    [
        "效果图",
        "原型",
        "prototype",
        "交互原型",
        "界面原型",
        "页面原型",
        "可点击",
        "能点的",
        "可交互",
        "/prototype",
        "interactive prototype",
        "ui prototype",
        "mockup",
        "mock-up",
        "wireframe",
        "interactive preview",
    ]
    .iter()
    .any(|term| text.contains(term))
}

/// Matches Ollie's explicit implementation draft ("按原型实现") and safe natural
/// phrases asking to implement a saved prototype in the project. Never matches
/// a `<prototype-selection>` scoped edit prompt.
pub fn is_prototype_implementation_request(prompt: &str) -> bool {
    if is_prototype_selection_prompt(prompt) {
        return false;
    }
    let explicit = prompt.lines().any(|line| {
        let trimmed = line.trim_start();
        trimmed.starts_with("请按交互原型")
            || trimmed
                .to_ascii_lowercase()
                .starts_with("implement interactive prototype ")
    });
    if explicit {
        return true;
    }
    let lower = prompt.to_ascii_lowercase();
    if [
        "按此原型实现",
        "按这个原型实现",
        "按该原型实现",
        "按照此原型实现",
        "按照这个原型实现",
        "把原型实现到项目",
        "把这个原型实现",
        "implement this prototype",
        "implement the prototype",
        "build this prototype into",
    ]
    .iter()
    .any(|term| lower.contains(term))
    {
        return true;
    }
    for prefix in [
        "按刚才的原型",
        "按照刚才的原型",
        "根据刚才的原型",
        "根据这个原型",
    ] {
        if let Some(pos) = prompt.find(prefix) {
            if prompt[pos + prefix.len()..].contains("实现") {
                return true;
            }
        }
    }
    false
}

/// Identifies a `<prototype-selection>...</prototype-selection>` scoped edit block.
pub fn is_prototype_selection_prompt(prompt: &str) -> bool {
    let Some(start) = prompt.find("<prototype-selection>") else {
        return false;
    };
    prompt[start + "<prototype-selection>".len()..].contains("</prototype-selection>")
}

/// True ONLY for deterministic prototype triggers (`<prototype-selection>`,
/// leading `/prototype`, or Ollie's explicit prototype draft headers).
/// Normal coding prompts mentioning "prototype", "原型", "Array.prototype",
/// or "prototypes.rs" return `false`.
pub fn is_deterministic_prototype_turn(prompt: &str) -> bool {
    if is_prototype_selection_prompt(prompt) {
        return true;
    }
    let trimmed = prompt.trim_start();
    if trimmed.is_empty() {
        return false;
    }
    let first_line = trimmed.lines().next().unwrap_or("");
    let lower_first = first_line.to_ascii_lowercase();
    if let Some(rest) = lower_first.strip_prefix("/prototype") {
        if rest.is_empty() || rest.starts_with(char::is_whitespace) {
            return true;
        }
    }
    let zh_prefixes = [
        "创建交互原型",
        "生成可交互的界面原型",
        "继续修改交互原型",
        "修改交互原型",
        "局部修改交互原型",
        "修复交互原型",
    ];
    if zh_prefixes
        .iter()
        .any(|prefix| first_line.starts_with(prefix))
    {
        return true;
    }
    if first_line.starts_with("根据第 #")
        && first_line.contains("轮的方案，生成可交互的界面原型")
    {
        return true;
    }
    let en_prefixes = [
        "create an interactive prototype",
        "create an interactive ui prototype",
        "update interactive prototype",
        "edit the selected region of this interactive prototype",
        "edit the selected regions of this interactive prototype",
        "fix interactive prototype",
    ];
    if en_prefixes
        .iter()
        .any(|prefix| lower_first.starts_with(prefix))
    {
        return true;
    }
    if lower_first.starts_with("based on the proposal in turn #")
        && lower_first.contains(", create an interactive ui prototype")
    {
        return true;
    }
    false
}

/// True when the prompt deterministically asks to generate or edit an
/// interactive mock prototype rather than implement code in a project.
pub fn is_prototype_only_turn(prompt: &str) -> bool {
    is_deterministic_prototype_turn(prompt) && !is_prototype_implementation_request(prompt)
}

fn is_windows_reserved_stem(stem: &str) -> bool {
    matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// Build a safe, length-bounded export filename from a prototype title,
/// falling back to `Ollie-v{version}.{ext}`.
pub fn slugify_prototype_filename(title: &str, version: u32, ext: &str) -> String {
    const MAX_SLUG_CHARS: usize = 48;
    const MAX_SLUG_BYTES: usize = 96;

    let clean_ext: String = ext
        .trim()
        .trim_start_matches('.')
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(16)
        .map(|c| c.to_ascii_lowercase())
        .collect();
    let clean_ext = if clean_ext.is_empty() {
        "html"
    } else {
        clean_ext.as_str()
    };

    let mut slug = String::new();
    let mut chars_written = 0usize;
    let mut prev_sep = true;
    for ch in title.chars() {
        if ch.is_control()
            || matches!(
                ch,
                '\u{2028}' | '\u{2029}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
            )
        {
            if !prev_sep && !slug.is_empty() && chars_written < MAX_SLUG_CHARS && slug.len() < MAX_SLUG_BYTES {
                slug.push('-');
                chars_written += 1;
                prev_sep = true;
            }
            continue;
        }
        if ch.is_alphanumeric() {
            if chars_written + 1 > MAX_SLUG_CHARS || slug.len() + ch.len_utf8() > MAX_SLUG_BYTES {
                break;
            }
            slug.push(ch);
            chars_written += 1;
            prev_sep = false;
        } else if !prev_sep && !slug.is_empty() {
            if chars_written + 1 > MAX_SLUG_CHARS || slug.len() + 1 > MAX_SLUG_BYTES {
                break;
            }
            slug.push('-');
            chars_written += 1;
            prev_sep = true;
        }
    }
    let trimmed = slug.trim_matches('-');
    let stem = if trimmed.is_empty() || is_windows_reserved_stem(trimmed) {
        "Ollie"
    } else {
        trimmed
    };
    format!("{stem}-v{version}.{clean_ext}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn broad_vs_deterministic_prototype_intent() {
        // Broad natural language triggers requests_prototype, NOT is_prototype_only_turn.
        for text in [
            "先给出效果图",
            "做一个可交互的页面",
            "UI prototype",
            "修复 crates/ollie-core/src/prototypes.rs",
            "解释一下 Array.prototype.map 和原型链",
            "检查 prototypes.rs 中的逻辑",
        ] {
            assert!(requests_prototype(text), "{text}");
            assert!(!is_deterministic_prototype_turn(text), "{text}");
            assert!(!is_prototype_only_turn(text), "{text}");
            assert!(!is_prototype_implementation_request(text), "{text}");
        }

        // Deterministic triggers activate both is_deterministic_prototype_turn and is_prototype_only_turn.
        for text in [
            "/prototype 登录页面",
            "  /PROTOTYPE\n登录页面",
            "创建交互原型：设备配对页面",
            "生成可交互的界面原型，直接展示预览，不要用字符线框图或源码代替。",
            "根据第 #2 轮的方案，生成可交互的界面原型，直接展示预览。",
            "继续修改交互原型 proto_1，参考版本 V1。",
            "修改交互原型 proto_1：把按钮改成绿色",
            "修复交互原型 proto_1 运行时错误",
            "Create an interactive prototype for onboarding",
            "Create an interactive UI prototype and show its preview",
            "Based on the proposal in turn #3, create an interactive UI prototype",
            "Update interactive prototype proto_1, using V2 as the starting point.",
            "Fix interactive prototype proto_1 error",
        ] {
            assert!(is_deterministic_prototype_turn(text), "{text}");
            assert!(is_prototype_only_turn(text), "{text}");
            assert!(!is_prototype_implementation_request(text), "{text}");
        }

        // Non-prototype prompts return false everywhere.
        for text in [
            "你好",
            "修改项目并运行测试",
            "只解释这段代码",
            "/prototypes.rs",
            "/prototype-helper",
        ] {
            assert!(!is_deterministic_prototype_turn(text), "{text}");
            assert!(!is_prototype_only_turn(text), "{text}");
            assert!(!is_prototype_implementation_request(text), "{text}");
        }
    }

    #[test]
    fn selection_and_implementation_prompts_are_distinguished() {
        let scoped = "局部修改交互原型。\n<prototype-selection>{\"prototypeId\":\"proto_1\",\"version\":1,\"device\":\"desktop\",\"selector\":\"button#pair\"}</prototype-selection>\n把按钮改成绿色";
        assert!(is_prototype_selection_prompt(scoped));
        assert!(is_deterministic_prototype_turn(scoped));
        assert!(is_prototype_only_turn(scoped));
        assert!(!is_prototype_implementation_request(scoped));

        // Even if user text inside a selection mentions "按此原型实现", selection wins.
        let scoped_with_phrase = format!("{scoped}（不要按此原型实现）");
        assert!(!is_prototype_implementation_request(&scoped_with_phrase));
        assert!(is_prototype_only_turn(&scoped_with_phrase));

        for impl_prompt in [
            "请按交互原型 proto_1 的 V2 实现项目功能。先用 read_prototype 读取该版本作为设计参考。",
            "请按交互原型「配对演示」（proto_1 V2）实现项目功能。请先阅读已导出或随消息提供的原型 HTML 参考文件。",
            "先核对现有目录\n\n请按交互原型 proto_1 的 V2 实现项目功能。",
            "Implement interactive prototype proto_1 V2 in the project. Use read_prototype for this version.",
            "Implement interactive prototype \"Pairing Demo\" (proto_1 V2) in the project.",
            "Existing notes\nImplement interactive prototype proto_1 V2 in the project.",
            "按此原型实现登录页组件",
            "请按这个原型实现到 src/pages/Login.tsx",
            "按刚才的原型在项目里实现这个面板",
            "Please implement this prototype in our React app",
        ] {
            assert!(is_prototype_implementation_request(impl_prompt), "{impl_prompt}");
            assert!(!is_prototype_only_turn(impl_prompt), "{impl_prompt}");
        }
    }

    #[test]
    fn patch_prototype_serde_enforces_camel_case_and_denies_unknown_fields() {
        let patch: PatchPrototype = serde_json::from_str(
            r#"{"prototypeId":"proto_1","baseVersion":2,"title":"新标题","edits":[{"oldText":"a","newText":"b"}]}"#,
        )
        .unwrap();
        assert_eq!(patch.prototype_id, "proto_1");
        assert_eq!(patch.base_version, 2);
        assert_eq!(patch.title.as_deref(), Some("新标题"));
        assert_eq!(
            patch.edits,
            vec![PrototypeEdit {
                old_text: "a".into(),
                new_text: "b".into()
            }]
        );
        assert!(serde_json::from_str::<PatchPrototype>(
            r#"{"prototypeId":"proto_1","baseVersion":2,"edits":[],"extra":1}"#
        )
        .is_err());
    }

    #[test]
    fn slugify_prototype_filename_is_safe_and_bounded() {
        assert_eq!(
            slugify_prototype_filename("设备配对演示", 2, "html"),
            "设备配对演示-v2.html"
        );
        assert_eq!(
            slugify_prototype_filename("Login / Sign Up: Form?!", 3, ".PNG"),
            "Login-Sign-Up-Form-v3.png"
        );
        assert_eq!(
            slugify_prototype_filename("../../../etc/passwd", 1, "html"),
            "etc-passwd-v1.html"
        );
        assert_eq!(
            slugify_prototype_filename("   /// \n\0  ", 4, "png"),
            "Ollie-v4.png"
        );
        assert_eq!(slugify_prototype_filename("CON", 1, "html"), "Ollie-v1.html");
        let long = slugify_prototype_filename(&"a".repeat(200), 5, "html");
        assert_eq!(long, format!("{}-v5.html", "a".repeat(48)));
        assert!(!long.contains('/') && !long.contains('\\'));
    }
}
