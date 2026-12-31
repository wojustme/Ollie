//! Bounded, cancellable text access for the built-in assistant. Only handles
//! opened by open_filtered are used, including for individual search hits.
use super::{invalid, open_filtered, walk_filtered, File, Path, Preview, MAX_PREVIEW};
use serde::Serialize;
use std::io::{self, Read};

const MAX_SCAN: usize = 32 * 1024 * 1024;
const MAX_SEARCH_FILE: usize = 8 * 1024 * 1024;
const MAX_SEARCH_FILES: usize = 4_096;
const MAX_HITS: usize = 100;
const CHUNK: usize = 64 * 1024;
pub const MAX_QUERY_BYTES: usize = 256;

/// Invoke the consumer only on complete UTF-8 chunks. Carry at most three bytes
/// forward instead of treating a split character as a binary file. Report a
/// scan limit separately from EOF or the consumer having enough data.
fn scan(
    mut file: File,
    budget: &mut usize,
    cancelled: &impl Fn() -> bool,
    mut consume: impl FnMut(&str) -> bool,
) -> io::Result<bool> {
    let limit = *budget;
    let mut buffer = [0; CHUNK + 3];
    let mut carry = 0;
    while *budget > 0 {
        if cancelled() {
            return Err(io::ErrorKind::Interrupted.into());
        }
        let bytes = file.read(&mut buffer[carry..carry + CHUNK.min(*budget)])?;
        if bytes == 0 {
            return if carry == 0 {
                Ok(false)
            } else {
                Err(io::ErrorKind::InvalidData.into())
            };
        }
        *budget -= bytes;
        let block = &buffer[..carry + bytes];
        if block.contains(&0) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let text = match std::str::from_utf8(block) {
            Ok(text) => text,
            Err(e) if e.error_len().is_none() => {
                std::str::from_utf8(&block[..e.valid_up_to()]).expect("valid UTF-8 prefix")
            }
            Err(_) => return Err(io::ErrorKind::InvalidData.into()),
        };
        if !consume(text) {
            return Ok(false);
        }
        let end = block.len();
        let start = text.len();
        carry = end - start;
        buffer.copy_within(start..end, 0);
    }
    let truncated = file.metadata()?.len() > limit as u64;
    if !truncated && carry > 0 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(truncated)
}

/// Skip to a one-based line without retaining the prefix. Long lines and
/// bounds beyond EOF must never cause an unbounded allocation.
pub fn read_lines_filtered(
    root: &Path,
    path: &str,
    start: usize,
    end: usize,
    allow: impl Fn(&str) -> bool,
    cancelled: impl Fn() -> bool,
) -> io::Result<Preview> {
    if start == 0 || end < start {
        return Err(invalid());
    }
    let file = open_filtered(root, path, allow)?;
    let size = file.metadata()?.len();
    let mut budget = MAX_SCAN;
    let mut text = String::new();
    let mut line = 1;
    let mut clipped = false;
    let mut inspected = 0;
    let scanned = scan(file, &mut budget, &cancelled, |block| {
        inspected += block.len();
        for piece in block.split_inclusive('\n') {
            if line > end || clipped {
                break;
            }
            if line >= start {
                let available = MAX_PREVIEW - text.len();
                if piece.len() > available {
                    text.push_str(&piece[..piece.floor_char_boundary(available)]);
                    clipped = true;
                    break;
                }
                text.push_str(piece);
            }
            if piece.ends_with('\n') {
                line += 1;
            }
        }
        // Preserve the original binary screening even for a short first line.
        inspected < MAX_PREVIEW || (!clipped && line <= end)
    });
    match scanned {
        Err(e) if e.kind() == io::ErrorKind::InvalidData => Ok(Preview {
            size,
            text: None,
            truncated: false,
        }),
        result => Ok(Preview {
            size,
            text: Some(text),
            truncated: result? || clipped,
        }),
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[cfg_attr(feature = "bindings", ts(rename = "ContentSearchHit"))]
#[derive(Debug, Serialize)]
pub struct SearchHit {
    pub path: String,
    pub line: usize,
    pub snippet: String,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Default, Serialize)]
pub struct TextSearch {
    pub hits: Vec<SearchHit>,
    pub truncated: bool,
}

/// Keep the entire match in view even if it occurs in a minified line.
fn snippet(line: &str, index: usize, length: usize) -> String {
    let start = line.ceil_char_boundary(index.saturating_sub(128));
    let end = line.floor_char_boundary((index + length + 128).min(line.len()));
    let left = if start > 0 { "…" } else { "" };
    let right = if end < line.len() { "…" } else { "" };
    format!("{left}{}{right}", &line[start..end])
}

/// Search a file or directory for a literal string (optionally case-insensitive), once per line.
pub fn search_text_options(
    root: &Path,
    path: &str,
    query: &str,
    case_sensitive: bool,
    allow: impl Fn(&str) -> bool,
    cancelled: impl Fn() -> bool,
) -> io::Result<TextSearch> {
    if query.trim().is_empty()
        || query.len() > MAX_QUERY_BYTES
        || query.contains(['\n', '\r', '\0'])
    {
        return Err(invalid());
    }
    let lower_query = (!case_sensitive).then(|| query.to_lowercase());
    let mut result = TextSearch::default();
    let mut remaining = MAX_SCAN;
    let mut count = 0;
    let mut text = String::new();
    let mut search = |path: &str, file: File| -> io::Result<bool> {
        if remaining == 0 {
            return Ok(false);
        }
        text.clear();
        let limit = remaining.min(MAX_SEARCH_FILE);
        let mut budget = limit;
        let scanned = scan(file, &mut budget, &cancelled, |block| {
            text.push_str(block);
            true
        });
        remaining -= limit - budget;
        result.truncated |= scanned?;
        for (index, line) in text.lines().enumerate() {
            if index % 512 == 0 && cancelled() {
                return Err(io::ErrorKind::Interrupted.into());
            }
            let hit = if let Some(ref lq) = lower_query {
                line.to_lowercase().find(lq.as_str()).map(|at| {
                    // Map lowercase byte offset back safely to line bounds.
                    let safe_at = line.floor_char_boundary(at.min(line.len()));
                    (safe_at, query.len().min(line.len().saturating_sub(safe_at)))
                })
            } else {
                line.find(query).map(|at| (at, query.len()))
            };
            if let Some((at, len)) = hit {
                if result.hits.len() == MAX_HITS {
                    result.truncated = true;
                    return Ok(false);
                }
                result.hits.push(SearchHit {
                    path: path.into(),
                    line: index + 1,
                    snippet: snippet(line, at, len),
                });
            }
        }
        Ok(true)
    };
    if let Ok(file) = open_filtered(root, path, &allow) {
        search(path, file)?;
    } else {
        let mut skipped = false;
        let incomplete = walk_filtered(root, path, true, &allow, &cancelled, |child, _| {
            if count >= MAX_SEARCH_FILES {
                return false;
            }
            count += 1;
            match open_filtered(root, &child, &allow).and_then(|file| search(&child, file)) {
                Ok(keep_going) => keep_going,
                Err(e) => {
                    if e.kind() != io::ErrorKind::InvalidData {
                        skipped = true;
                    }
                    !cancelled()
                }
            }
        })?;
        result.truncated |= incomplete || skipped;
    }
    result
        .hits
        .sort_by(|a, b| a.path.cmp(&b.path).then(a.line.cmp(&b.line)));
    Ok(result)
}

/// Search a file or directory for a case-sensitive literal, once per line.
/// No shell, regex engine, or user-supplied ignore/config files are involved.
pub fn search_text_filtered(
    root: &Path,
    path: &str,
    query: &str,
    allow: impl Fn(&str) -> bool,
    cancelled: impl Fn() -> bool,
) -> io::Result<TextSearch> {
    search_text_options(root, path, query, true, allow, cancelled)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, fs};

    #[test]
    fn utf8_split_across_chunks_and_lines_beyond_the_preview_are_read_by_number() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut input = "a".repeat(CHUNK - 1);
        input.push_str("汉字\r\n");
        input.push_str(&"β".repeat(MAX_PREVIEW));
        input.push_str("\r\n三行\r\n\r\n最后");
        fs::write(root.join("file"), input).unwrap();
        let read =
            |start, end| read_lines_filtered(root, "file", start, end, |_| true, || false).unwrap();
        let head = read(1, 1);
        assert!(head.text.unwrap().ends_with("汉字\r\n"));
        assert!(!head.truncated);
        let long = read(2, 2);
        assert!(long.truncated);
        assert_eq!(long.text.unwrap().len(), MAX_PREVIEW);
        let tail = read(3, 4);
        assert_eq!(tail.text.as_deref(), Some("三行\r\n\r\n"));
        assert!(!tail.truncated);
        assert_eq!(read(5, usize::MAX).text.as_deref(), Some("最后"));
        assert_eq!(read(6, usize::MAX).text.as_deref(), Some(""));
        for (query, line) in [("汉字", 1), ("三行", 3), ("最后", 5)] {
            let result = search_text_filtered(root, "file", query, |_| true, || false).unwrap();
            assert_eq!(result.hits.len(), 1);
            assert!(!result.truncated);
            assert_eq!(result.hits[0].line, line);
            assert!(result.hits[0].snippet.contains(query));
        }
    }

    #[test]
    fn literal_search_skips_binary_filtered_generated_and_linked_content() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for folder in ["src", ".git", "node_modules", "target", "private"] {
            fs::create_dir(root.join(folder)).unwrap();
            fs::write(root.join(folder).join("test.ts"), "Aa\na.*\nA.* A.*").unwrap();
        }
        let mut binary = b"A.*\n".to_vec();
        binary.extend(vec![b'a'; CHUNK]);
        binary.push(0);
        fs::write(root.join("binary"), binary).unwrap();
        fs::write(root.join("invalid"), b"A.*\n\xff").unwrap();
        fs::hard_link(root.join("private/test.ts"), root.join("alias")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("private/test.ts"), root.join("link")).unwrap();
        let allow = |name: &str| name != "private";
        let search = |path: &str| search_text_filtered(root, path, "A.*", allow, || false);
        for path in ["", "src", "src/test.ts"] {
            let result = search(path).unwrap();
            assert_eq!(result.hits.len(), 1);
            assert_eq!(result.hits[0].path, "src/test.ts");
            assert_eq!(result.hits[0].line, 3);
        }
        for path in ["binary", "invalid"] {
            assert!(read_lines_filtered(root, path, 1, 1, allow, || false)
                .unwrap()
                .text
                .is_none());
        }
        for path in [
            "../x",
            "/private",
            ".git",
            "private",
            "private/test.ts",
            "alias",
            "link",
        ] {
            assert!(search(path).is_err(), "{path}");
            assert!(read_lines_filtered(root, path, 1, 1, allow, || false).is_err());
        }
    }

    #[test]
    fn search_and_read_have_result_and_scan_limits_and_cancel_between_chunks() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let input = format!("{}needle{}\n", "这".repeat(250), "个".repeat(250));
        fs::write(root.join("input"), input.repeat(MAX_HITS + 2)).unwrap();
        let result = search_text_filtered(root, "", "needle", |_| true, || false).unwrap();
        assert_eq!(result.hits.len(), MAX_HITS);
        assert!(result.truncated);
        assert!(result
            .hits
            .iter()
            .all(|hit| hit.snippet.len() <= 280 && hit.snippet.contains("needle")));
        let calls = Cell::new(0);
        let cancel = || {
            calls.set(calls.get() + 1);
            calls.get() > 1
        };
        let interrupted =
            read_lines_filtered(root, "input", 1, usize::MAX, |_| true, cancel).unwrap_err();
        assert_eq!(interrupted.kind(), io::ErrorKind::Interrupted);
        calls.set(0);
        let interrupted =
            search_text_filtered(root, "input", "needle", |_| true, cancel).unwrap_err();
        assert_eq!(interrupted.kind(), io::ErrorKind::Interrupted);

        // Exercise a byte limit mid-codepoint without creating a 32 MiB file.
        let file = File::open(root.join("input")).unwrap();
        let mut bytes = 5;
        let mut prefix = String::new();
        assert!(scan(file, &mut bytes, &|| false, |text| {
            prefix.push_str(text);
            true
        })
        .unwrap());
        assert_eq!(bytes, 0);
        assert_eq!(prefix, "这");
    }
}
