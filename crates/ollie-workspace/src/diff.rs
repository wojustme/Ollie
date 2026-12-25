//! Git diff views. Count and Summary never request patch bytes.
use crate::git::{is_git_repo, read_patch, run_git_allow_failure, run_git_readonly};
use crate::index::{is_object_id, working_tree};
use crate::{WorkspaceError, WorkspaceResult};
use ollie_core::{DiffFileEntry, DiffFileStatus, WorktreeDiffResponse};
use std::path::{Component, Path};

/// Git's built-in empty tree object SHA-1 (used when diffing an unborn repository).
const EMPTY_TREE_SHA: &str = "4b825dc642cb6eb9a060e54bf8d69288f1b904eb";

/// Cap per-file patch size to keep UI rendering at 60fps on giant generated/minified files.
pub const MAX_FILE_PATCH_BYTES: usize = 128 * 1024;
/// Cap per-file patch line count.
pub const MAX_FILE_PATCH_LINES: usize = 1_500;
/// Cap individual line length (protects against huge single-line minified bundles).
pub const MAX_PATCH_LINE_BYTES: usize = 2_000;
/// Cap total `raw_diff` string size.
pub const MAX_RAW_DIFF_BYTES: usize = 512 * 1024;

#[derive(Clone, Copy, Debug)]
pub enum DiffView<'a> {
    /// Compatibility API, bounded to MAX_RAW_DIFF_BYTES for all files.
    Full,
    /// Only file names. On completion the caller supplies the new post snapshot.
    Count { after_turn_seq: Option<i64> },
    /// File names, statuses and statistics, without generating patches.
    Summary,
    /// Summary with a bounded patch for the selected file (or the first entry).
    Preview { preferred_path: Option<&'a str> },
    /// A live summary's immutable tree ID keeps file selection consistent.
    File {
        path: &'a str,
        old_path: Option<&'a str>,
        head_ref: Option<&'a str>,
    },
}

pub async fn compute_diff(
    workspace_dir: impl AsRef<Path>,
    thread_id: &str,
    base_ref: Option<&str>,
    head_ref: Option<&str>,
) -> WorkspaceResult<WorktreeDiffResponse> {
    compute_diff_view(workspace_dir, thread_id, base_ref, head_ref, DiffView::Full).await
}

async fn tree_id(root: &Path, name: &str) -> WorkspaceResult<String> {
    let rev = format!("{name}^{{tree}}");
    let output = run_git_allow_failure(
        root,
        &["rev-parse", "--verify", "--quiet", "--end-of-options", &rev],
    )
    .await?;
    let id = output.stdout.trim();
    if !output.success || !is_object_id(id) {
        return Err(WorkspaceError::InvalidReference(name.into()));
    }
    Ok(id.into())
}

pub async fn compute_diff_view(
    workspace_dir: impl AsRef<Path>,
    thread_id: &str,
    base_ref: Option<&str>,
    head_ref: Option<&str>,
    view: DiffView<'_>,
) -> WorkspaceResult<WorktreeDiffResponse> {
    let root = workspace_dir.as_ref();
    let mut result = WorktreeDiffResponse {
        thread_id: thread_id.into(),
        base_ref: base_ref.unwrap_or("HEAD").into(),
        head_ref: head_ref.unwrap_or("WORKING_TREE").into(),
        files: vec![],
        raw_diff: String::new(),
        total_additions: 0,
        total_deletions: 0,
    };
    if !is_git_repo(root).await {
        return Ok(result);
    }

    let base = match tree_id(root, &result.base_ref).await {
        Err(WorkspaceError::InvalidReference(_)) if base_ref.is_none() => {
            result.base_ref = "EMPTY".into();
            EMPTY_TREE_SHA.into()
        }
        other => other?,
    };
    let head = match (head_ref, view) {
        (Some(name), _) => tree_id(root, name).await?,
        (
            None,
            DiffView::File {
                head_ref: Some(oid),
                ..
            },
        ) => {
            if !is_object_id(oid) {
                return Err(WorkspaceError::InvalidReference(oid.into()));
            }
            oid.into()
        }
        (None, _) => working_tree(root).await?,
    };
    if head_ref.is_none() && !matches!(view, DiffView::Full) {
        result.head_ref.clone_from(&head);
    }
    if base == head {
        return Ok(result);
    }
    let mut args = vec![
        "--literal-pathspecs",
        "-c",
        "core.quotepath=false",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "-M",
        "-z",
    ];
    let prefix_len = args.len();
    let mut targets = vec![base.as_str(), head.as_str(), "--"];
    if let DiffView::File { path, old_path, .. } = view {
        for p in std::iter::once(path).chain(old_path) {
            if p.is_empty()
                || p.contains('\0')
                || Path::new(p)
                    .components()
                    .any(|c| !matches!(c, Component::Normal(_)))
            {
                return Err(WorkspaceError::Other("Invalid Git file path".into()));
            }
            targets.push(p);
        }
    }
    if matches!(view, DiffView::Count { .. }) {
        args.push("--name-status");
    } else {
        args.extend(["--raw", "--numstat"]);
    }
    args.extend(&targets);
    let stats = run_git_readonly(root, &args).await?;
    let mut files = parse_changes(&stats.stdout_bytes, matches!(view, DiffView::Count { .. }))?;
    if let DiffView::Preview { preferred_path } = view {
        // Reuse the resolved trees and status metadata. A separate File query
        // would re-resolve HEAD and run numstat again for the same file.
        let index = preferred_path
            .and_then(|p| files.iter().position(|f| f.path == p))
            .unwrap_or(0);
        if let Some(file) = files.get_mut(index) {
            let mut args = args[..prefix_len].to_vec();
            args.extend(["--patch", "--unified=3", &base, &head, "--", &file.path]);
            args.extend(file.old_path.as_deref());
            // A failed preview must not hide the file list. The viewer can
            // then request this file separately and surface any Git error.
            if let Ok((raw, cut)) = read_patch(root, &args, MAX_FILE_PATCH_BYTES).await {
                attach_patches(std::slice::from_mut(file), &raw, cut);
            }
        }
    }
    if !files.is_empty() && matches!(view, DiffView::File { .. } | DiffView::Full) {
        args.truncate(prefix_len);
        args.extend(["--patch", "--unified=3"]);
        args.extend(targets);
        let limit = if matches!(view, DiffView::Full) {
            MAX_RAW_DIFF_BYTES
        } else {
            MAX_FILE_PATCH_BYTES
        };
        let (raw, cut) = read_patch(root, &args, limit).await?;
        attach_patches(&mut files, &raw, cut);
    }
    if let DiffView::File { path, .. } = view {
        files.retain(|f| f.path == path);
    }
    for file in &files {
        result.total_additions = result.total_additions.saturating_add(file.additions);
        result.total_deletions = result.total_deletions.saturating_add(file.deletions);
    }
    if matches!(view, DiffView::Full | DiffView::File { .. }) {
        result.raw_diff = build_capped_raw_diff(&files);
    }
    result.files = files;
    Ok(result)
}

/// Git emits the entire --raw record set first, followed by all --numstat
/// records in the same order. Renames carry two NUL-separated paths in each.
fn parse_changes(bytes: &[u8], names_only: bool) -> WorkspaceResult<Vec<DiffFileEntry>> {
    let malformed = || WorkspaceError::Other("Malformed git diff output".into());
    let mut fields = bytes
        .split(|b| *b == 0)
        .filter(|s| !s.is_empty())
        .peekable();
    let mut files = Vec::new();
    while let Some(&first) = fields.peek() {
        if !names_only && !first.starts_with(b":") {
            break;
        }
        let code = fields
            .next()
            .ok_or_else(malformed)?
            .rsplit(|b| *b == b' ')
            .next()
            .and_then(|v| v.first())
            .ok_or_else(malformed)?;
        let (status, old_path) = match code {
            b'A' => (DiffFileStatus::Added, None),
            b'D' => (DiffFileStatus::Deleted, None),
            b'R' => (
                DiffFileStatus::Renamed,
                Some(String::from_utf8_lossy(fields.next().ok_or_else(malformed)?).into_owned()),
            ),
            _ => (DiffFileStatus::Modified, None),
        };
        let path = String::from_utf8_lossy(fields.next().ok_or_else(malformed)?).into_owned();
        files.push(DiffFileEntry {
            path,
            old_path,
            status,
            additions: 0,
            deletions: 0,
            patch: String::new(),
        });
    }
    if !names_only {
        for f in &mut files {
            let mut parts = fields
                .next()
                .ok_or_else(malformed)?
                .splitn(3, |b| *b == b'\t');
            let parse = |s: &[u8]| -> u32 {
                std::str::from_utf8(s)
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(0)
            };
            f.additions = parse(parts.next().ok_or_else(malformed)?);
            f.deletions = parse(parts.next().ok_or_else(malformed)?);
            if parts.next().ok_or_else(malformed)?.is_empty() {
                fields.next().ok_or_else(malformed)?;
                fields.next().ok_or_else(malformed)?;
            }
        }
    }
    Ok(files)
}

fn attach_patches(files: &mut [DiffFileEntry], raw: &str, cut: bool) {
    let mut blocks = split_diff_blocks(raw).into_iter().peekable();
    for file in files {
        let Some(block) = blocks.next() else {
            if cut {
                file.patch = "... [total diff truncated for performance]".into();
            }
            continue;
        };
        let mut truncated = cut && blocks.peek().is_none();
        for (number, line) in block.lines().enumerate() {
            let safe = cap_line(line, MAX_PATCH_LINE_BYTES);
            if number >= MAX_FILE_PATCH_LINES
                || file.patch.len() + safe.len() + 1 > MAX_FILE_PATCH_BYTES
            {
                truncated = true;
                break;
            }
            if number != 0 {
                file.patch.push('\n');
            }
            file.patch.push_str(&safe);
        }
        if truncated {
            let suffix = "\n... [diff truncated for performance]";
            file.patch.truncate(floor_char_boundary(
                &file.patch,
                MAX_FILE_PATCH_BYTES - suffix.len(),
            ));
            file.patch.push_str(suffix);
        }
    }
}
fn split_diff_blocks(raw: &str) -> Vec<&str> {
    let mut starts = Vec::new();
    let bytes = raw.as_bytes();
    let needle = b"diff --git ";

    if bytes.starts_with(needle) {
        starts.push(0);
    }
    let mut search_from = 0;
    while let Some(pos) = raw[search_from..].find("\ndiff --git ") {
        let abs = search_from + pos + 1;
        // A mode change (file to symlink, for example) produces two
        // adjacent patch sections for a single --raw T entry.
        let same_header = starts
            .last()
            .is_some_and(|&start| raw[start..].lines().next() == raw[abs..].lines().next());
        if !same_header {
            starts.push(abs);
        }
        search_from = abs + needle.len();
    }

    let mut blocks = Vec::with_capacity(starts.len());
    for (i, &start) in starts.iter().enumerate() {
        let end = starts.get(i + 1).copied().unwrap_or(raw.len());
        blocks.push(&raw[start..end]);
    }
    blocks
}

fn build_capped_raw_diff(files: &[DiffFileEntry]) -> String {
    let mut out = String::new();
    for file in files {
        if file.patch.is_empty() {
            continue;
        }
        let sep_len = usize::from(!out.is_empty());
        if out.len() + sep_len + file.patch.len() > MAX_RAW_DIFF_BYTES {
            let remaining = MAX_RAW_DIFF_BYTES.saturating_sub(out.len() + sep_len);
            if remaining > 64 {
                if !out.is_empty() {
                    out.push('\n');
                }
                let cut = floor_char_boundary(&file.patch, remaining);
                out.push_str(&file.patch[..cut]);
            }
            let suffix = "\n... [total diff truncated for performance]";
            out.truncate(floor_char_boundary(&out, MAX_RAW_DIFF_BYTES - suffix.len()));
            out.push_str(suffix);
            break;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(&file.patch);
    }
    out
}

fn cap_line(line: &str, max_bytes: usize) -> String {
    if line.len() <= max_bytes {
        return line.to_string();
    }
    let cut = floor_char_boundary(line, max_bytes);
    format!("{}... [line truncated]", &line[..cut])
}

fn floor_char_boundary(s: &str, mut index: usize) -> usize {
    if index >= s.len() {
        return s.len();
    }
    while index > 0 && !s.is_char_boundary(index) {
        index -= 1;
    }
    index
}
