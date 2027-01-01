//! Bind one exact text change to its preview. Preparing an approval never
//! writes to disk. Applying it never reparses a model-provided patch.
mod disk;
#[cfg(test)]
mod tests;

use super::{allowed, Call, CancellationToken, INVALID, UNAVAILABLE};
use ollie_core::{TOOL_CREATE_FILE, TOOL_DELETE_FILE, TOOL_EDIT_FILE};
use ollie_workspace::files::{check_path, open_filtered, pin_directory, PinnedDirectory};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs::Metadata,
    io::Read,
    path::{Path, PathBuf},
};

const MAX_FILE: usize = 1024 * 1024;
const MAX_DIFF: usize = 64 * 1024;
const TOO_LARGE: &str = "File exceeds the 1 MiB text editing limit.";
const CHANGED: &str = "File or folder changed. Read the current file and propose a new edit.";
const EXISTS: &str = "Path already exists. Use ollie_tool_edit_file to modify an existing text file.";

pub(super) fn definitions() -> Value {
    json!([
        {"type":"function","function":{
            "name":TOOL_CREATE_FILE,
            "description":"Create one new UTF-8 file in an existing directory. Use a visible project-relative path. Never overwrites.",
            "parameters":{"type":"object","properties":{
                "path":{"type":"string","minLength":1},"content":{"type":"string"}
            },"required":["path","content"],"additionalProperties":false}
        }},
        {"type":"function","function":{
            "name":TOOL_EDIT_FILE,
            "description":"Replace one exact, unique occurrence of oldText with newText in a visible project-relative UTF-8 file. Include enough context to match once. Do not include line numbers. Use empty oldText only for an empty file.",
            "parameters":{"type":"object","properties":{
                "path":{"type":"string","minLength":1},"oldText":{"type":"string"},"newText":{"type":"string"}
            },"required":["path","oldText","newText"],"additionalProperties":false}
        }},
        {"type":"function","function":{
            "name":TOOL_DELETE_FILE,
            "description":"Delete one existing, visible project-relative UTF-8 text file. Directories and links are not supported.",
            "parameters":{"type":"object","properties":{"path":{"type":"string","minLength":1}},"required":["path"],"additionalProperties":false}
        }}
    ])
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Create {
    path: String,
    content: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Replace {
    path: String,
    old_text: String,
    new_text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Delete {
    path: String,
}

enum Change {
    Create(String),
    Replace(String, String),
    Delete,
}

struct Original {
    text: String,
    meta: Metadata,
}

pub(super) struct Edit {
    root: PathBuf,
    path: String,
    directory: PinnedDirectory,
    before: Option<Original>,
    after: Option<String>,
    diff: String,
}

fn editable(name: &str) -> bool {
    // Hidden files include shell startup scripts, Git attributes and editor
    // task definitions. Reject device names and ambiguous Win32 suffixes too.
    if name.starts_with('.') || name.ends_with(['.', ' ']) || !allowed(name) {
        return false;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_lowercase();
    !matches!(
        stem.as_str(),
        "con" | "prn" | "aux" | "nul" | "conin$" | "conout$"
    ) && !matches!(
        stem.strip_prefix("com")
            .or_else(|| stem.strip_prefix("lpt")),
        Some("0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
    )
}

fn check_text(text: &str) -> Result<(), &'static str> {
    if text.len() > MAX_FILE {
        return Err(TOO_LARGE);
    }
    if text.chars().any(|c| {
        (c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
            || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    }) {
        return Err("Binary content or unsafe control characters in file.");
    }
    Ok(())
}

fn original(root: &Path, path: &str) -> Result<Original, &'static str> {
    let file = open_filtered(root, path, editable).map_err(|_| UNAVAILABLE)?;
    let meta = file.metadata().map_err(|_| UNAVAILABLE)?;
    if meta.len() > MAX_FILE as u64 {
        return Err(TOO_LARGE);
    }
    if meta.permissions().readonly() {
        return Err("File is read-only.");
    }
    let mut text = String::new();
    file.take(MAX_FILE as u64 + 1)
        .read_to_string(&mut text)
        .map_err(|_| "Cannot read as UTF-8 text.")?;
    check_text(&text)?;
    Ok(Original { text, meta })
}

fn replace_once(text: &str, old: &str, new: &str) -> Result<String, &'static str> {
    if old == new {
        return Err("Replacement does not change the file.");
    }
    let Some(start) = text.find(old) else {
        return Err("oldText was not found. Read the file and use exact text.");
    };
    // Count overlapping matches as ambiguous, e.g. "aa" inside "aaa".
    if !text.is_empty()
        && (old.is_empty() || text[text.ceil_char_boundary(start + 1)..].contains(old))
    {
        return Err("oldText is ambiguous. Include more surrounding text.");
    }
    Ok(text.replacen(old, new, 1))
}

fn split(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}

pub(super) fn prepare(root: &Path, call: &Call) -> Result<Edit, String> {
    if !call.arguments.trim_start().starts_with('{') {
        return Err(INVALID.into());
    }
    let (path, change) = match call.name.as_str() {
        TOOL_CREATE_FILE => {
            let Create { path, content } =
                serde_json::from_str(&call.arguments).map_err(|_| INVALID)?;
            (path, Change::Create(content))
        }
        TOOL_EDIT_FILE => {
            let Replace {
                path,
                old_text,
                new_text,
            } = serde_json::from_str(&call.arguments).map_err(|_| INVALID)?;
            (path, Change::Replace(old_text, new_text))
        }
        TOOL_DELETE_FILE => {
            let Delete { path } = serde_json::from_str(&call.arguments).map_err(|_| INVALID)?;
            (path, Change::Delete)
        }
        _ => return Err(INVALID.into()),
    };
    check_path(&path, false).map_err(|_| UNAVAILABLE)?;
    if !path.split('/').all(editable) {
        return Err(UNAVAILABLE.into());
    }
    let directory = pin_directory(root, split(&path).0).map_err(|_| {
        "Parent directory must already exist inside the project and cannot be a link."
    })?;
    let (before, after) = match change {
        Change::Create(content) => {
            disk::require_absent(&directory, root, &path)?;
            (None, Some(content))
        }
        Change::Replace(old, new) => {
            let before = original(root, &path)?;
            let after = replace_once(&before.text, &old, &new)?;
            (Some(before), Some(after))
        }
        Change::Delete => (Some(original(root, &path)?), None),
    };
    if let Some(text) = &after {
        check_text(text)?;
    }
    let diff = patch(&path, before.as_ref(), after.as_deref());
    if diff.len() > MAX_DIFF {
        return Err("Full change preview exceeds 64 KiB. Propose a smaller change.".into());
    }
    Ok(Edit {
        root: root.into(),
        path,
        directory,
        before,
        after,
        diff,
    })
}

impl Edit {
    pub(super) fn path(&self) -> &str {
        &self.path
    }

    pub(super) fn diff(&self) -> &str {
        &self.diff
    }

    fn recheck(&self, cancel: &CancellationToken) -> Result<(), &'static str> {
        if let Some(before) = &self.before {
            let current = original(&self.root, &self.path).map_err(|_| CHANGED)?;
            if before.text != current.text || !disk::same_file(&before.meta, &current.meta) {
                return Err(CHANGED);
            }
        }
        let current = pin_directory(&self.root, split(&self.path).0).map_err(|_| CHANGED)?;
        let previous = self.directory.handle().metadata().map_err(|_| CHANGED)?;
        if !disk::same_file(
            &previous,
            &current.handle().metadata().map_err(|_| CHANGED)?,
        ) {
            return Err(CHANGED);
        }
        if cancel.is_cancelled() {
            return Err("Cancelled");
        }
        Ok(())
    }

    pub(super) fn apply(self, cancel: &CancellationToken) -> Result<String, String> {
        self.recheck(cancel)?;
        disk::commit(&self, cancel)?;
        let action = if self.before.is_none() {
            "Created"
        } else if self.after.is_none() {
            "Deleted"
        } else {
            "Edited"
        };
        Ok(format!("{action} {}", self.path))
    }
}

// One exact replacement produces one hunk. Trim the common line prefix and
// suffix but retain three lines of context on each side. Keep line endings.
fn patch(path: &str, original: Option<&Original>, after: Option<&str>) -> String {
    let mut result = format!("diff --git a/{path} b/{path}\n");
    let before = original.map(|v| v.text.as_str());
    if before.is_none() {
        result.push_str("new file mode 100644\n");
    } else if after.is_none() {
        #[cfg(unix)]
        let executable = {
            use std::os::unix::fs::PermissionsExt;
            original.is_some_and(|v| v.meta.permissions().mode() & 0o100 != 0)
        };
        #[cfg(windows)]
        let executable = false;
        result.push_str(if executable {
            "deleted file mode 100755\n"
        } else {
            "deleted file mode 100644\n"
        });
    }
    // Empty-file creation/deletion is represented by the mode line only.
    if before.unwrap_or_default().is_empty() && after.unwrap_or_default().is_empty() {
        return result;
    }
    let a = before.map_or_else(|| "/dev/null".to_owned(), |_| format!("a/{path}"));
    let b = after.map_or_else(|| "/dev/null".to_owned(), |_| format!("b/{path}"));
    result.push_str(&format!("--- {a}\n+++ {b}\n"));
    let old = before.unwrap_or_default().split_inclusive('\n');
    let new = after.unwrap_or_default().split_inclusive('\n');
    let prefix = old
        .clone()
        .zip(new.clone())
        .take_while(|(a, b)| a == b)
        .count();
    let (n, m) = (old.clone().count(), new.clone().count());
    let suffix = old
        .clone()
        .rev()
        .zip(new.clone().rev())
        .take(n.min(m) - prefix)
        .take_while(|(a, b)| a == b)
        .count();
    let skip = prefix.saturating_sub(3);
    let trim = suffix.saturating_sub(3);
    let range = |size: usize| {
        format!(
            "{},{}",
            if size == 0 { 0 } else { skip + 1 },
            size - skip - trim
        )
    };
    result.push_str(&format!("@@ -{} +{} @@\n", range(n), range(m)));
    for (kind, line) in old
        .clone()
        .skip(skip)
        .take(prefix - skip)
        .map(|s| (' ', s))
        .chain(old.skip(prefix).take(n - prefix - suffix).map(|s| ('-', s)))
        .chain(
            new.clone()
                .skip(prefix)
                .take(m - prefix - suffix)
                .map(|s| ('+', s)),
        )
        .chain(new.skip(m - suffix).take(suffix - trim).map(|s| (' ', s)))
    {
        result.push(kind);
        result.push_str(line);
        if !line.ends_with('\n') {
            result.push_str("\n\\ No newline at end of file\n");
        }
    }
    result
}
