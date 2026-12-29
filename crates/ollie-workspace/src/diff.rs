//! Git diff views. Count and Summary never request patch bytes.
use crate::git::{is_git_repo, read_patch, run_git_allow_failure, run_git_readonly};
use crate::index::{is_object_id, working_tree, working_tree_in_git_dir};
use crate::{WorkspaceError, WorkspaceResult};
use ollie_core::{DiffFileEntry, DiffFileStatus, WorktreeDiffResponse};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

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
    /// Two-stage summary/preview with explicit stats and pinned live tree control.
    /// - `preview`: `None` omits patches; `Some(None)` previews the first file;
    ///   `Some(Some(path))` previews `path` (falling back to the first file).
    /// - `include_stats`: when `false`, runs `--raw -z` only (skipping `--numstat`).
    /// - `head_ref`: when `Some(oid)` on a live diff, validates `is_object_id(oid)`
    ///   and reuses that pinned tree OID without rescanning the working tree.
    SummaryWithOptions {
        preview: Option<Option<&'a str>>,
        include_stats: bool,
        head_ref: Option<&'a str>,
    },
    /// A live summary's immutable tree ID keeps file selection consistent.
    File {
        path: &'a str,
        old_path: Option<&'a str>,
        head_ref: Option<&'a str>,
    },
}

impl<'a> DiffView<'a> {
    fn pinned_head_ref(self) -> Option<&'a str> {
        match self {
            Self::File { head_ref, .. } | Self::SummaryWithOptions { head_ref, .. } => head_ref,
            _ => None,
        }
    }

    fn preview_preferred_path(self) -> Option<Option<&'a str>> {
        match self {
            Self::Preview { preferred_path } => Some(preferred_path),
            Self::SummaryWithOptions { preview, .. } => preview,
            _ => None,
        }
    }

    fn include_stats(self) -> bool {
        match self {
            Self::Count { .. } => false,
            Self::SummaryWithOptions { include_stats, .. } => include_stats,
            Self::Full | Self::Summary | Self::Preview { .. } | Self::File { .. } => true,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ChangeFormat {
    NameStatus,
    Raw,
    RawNumstat,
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

fn is_safe_batch_rev(rev: &str) -> bool {
    !rev.is_empty()
        && !rev.starts_with('-')
        && !rev.starts_with('^')
        && !rev.contains('\0')
        && !rev.contains('\n')
        && !rev.contains('\r')
        && !rev.contains("..")
        && !rev.contains("^@")
        && !rev.contains("^!")
        && !rev.contains("^-")
}

struct ResolvedDiffRefs {
    git_dir: Option<PathBuf>,
    base_tree: String,
    base_is_unborn_empty: bool,
    second_tree: Option<String>,
}

/// Resolve `is-inside-work-tree`, `--absolute-git-dir`, `base^{tree}`, and an optional
/// second tree ref (`head^{tree}` or `HEAD^{tree}`) in a single `git rev-parse` process.
///
/// Returns `Ok(None)` if `root` is not inside a Git working tree.
async fn resolve_diff_refs(
    root: &Path,
    base_ref: Option<&str>,
    second_ref: Option<(&str, bool)>,
) -> WorkspaceResult<Option<ResolvedDiffRefs>> {
    if !root.exists() {
        return Ok(None);
    }

    let base_name = base_ref.unwrap_or("HEAD");
    let can_batch = is_safe_batch_rev(base_name)
        && second_ref.is_none_or(|(name, _)| is_safe_batch_rev(name));

    if can_batch {
        let base_rev = format!("{base_name}^{{tree}}");
        let second_rev = second_ref.map(|(name, _)| format!("{name}^{{tree}}"));
        let mut args = vec![
            "rev-parse",
            "--is-inside-work-tree",
            "--absolute-git-dir",
            base_rev.as_str(),
        ];
        if let Some(ref sec) = second_rev {
            args.push(sec.as_str());
        }

        let out = run_git_allow_failure(root, &args).await?;
        let lines: Vec<&str> = out
            .stdout
            .lines()
            .map(|l| l.trim_end_matches('\r'))
            .collect();
        if lines.first().copied() != Some("true") {
            return Ok(None);
        }

        let git_dir = lines.get(1).map(PathBuf::from);
        let valid_git_dir = git_dir
            .as_ref()
            .is_some_and(|dir| dir.is_absolute() && dir.is_dir());

        if valid_git_dir {
            match second_ref {
                None => {
                    if out.success && lines.len() == 3 && is_object_id(lines[2]) {
                        return Ok(Some(ResolvedDiffRefs {
                            git_dir,
                            base_tree: lines[2].to_string(),
                            base_is_unborn_empty: false,
                            second_tree: None,
                        }));
                    }
                    if !out.success {
                        if base_ref.is_none() {
                            return Ok(Some(ResolvedDiffRefs {
                                git_dir,
                                base_tree: EMPTY_TREE_SHA.into(),
                                base_is_unborn_empty: true,
                                second_tree: None,
                            }));
                        }
                        return Err(WorkspaceError::InvalidReference(base_name.into()));
                    }
                }
                Some((sec_name, sec_required)) => {
                    if out.success
                        && lines.len() == 4
                        && is_object_id(lines[2])
                        && is_object_id(lines[3])
                    {
                        return Ok(Some(ResolvedDiffRefs {
                            git_dir,
                            base_tree: lines[2].to_string(),
                            base_is_unborn_empty: false,
                            second_tree: Some(lines[3].to_string()),
                        }));
                    }
                    if !out.success {
                        if lines.get(2).is_some_and(|s| is_object_id(s)) {
                            // base_rev resolved cleanly; second_rev failed.
                            if sec_required {
                                return Err(WorkspaceError::InvalidReference(sec_name.into()));
                            }
                            return Ok(Some(ResolvedDiffRefs {
                                git_dir,
                                base_tree: lines[2].to_string(),
                                base_is_unborn_empty: false,
                                second_tree: None,
                            }));
                        }
                        // base_rev failed before second_rev was evaluated.
                        if base_ref.is_none() {
                            let second_tree = if sec_required {
                                Some(tree_id(root, sec_name).await?)
                            } else {
                                None
                            };
                            return Ok(Some(ResolvedDiffRefs {
                                git_dir,
                                base_tree: EMPTY_TREE_SHA.into(),
                                base_is_unborn_empty: true,
                                second_tree,
                            }));
                        }
                        return Err(WorkspaceError::InvalidReference(base_name.into()));
                    }
                }
            }
        }
    }

    // Safe fallback for non-batchable refs (e.g., flag-like/range refs) or exotic paths.
    if !is_git_repo(root).await {
        return Ok(None);
    }
    let (base_tree, base_is_unborn_empty) = match tree_id(root, base_name).await {
        Err(WorkspaceError::InvalidReference(_)) if base_ref.is_none() => {
            (EMPTY_TREE_SHA.into(), true)
        }
        other => (other?, false),
    };
    let second_tree = match second_ref {
        Some((sec_name, true)) => Some(tree_id(root, sec_name).await?),
        Some((sec_name, false)) => tree_id(root, sec_name).await.ok(),
        None => None,
    };
    Ok(Some(ResolvedDiffRefs {
        git_dir: None,
        base_tree,
        base_is_unborn_empty,
        second_tree,
    }))
}

async fn fast_live_status_count(
    root: &Path,
    include_branch_header: bool,
) -> Option<(bool, Vec<DiffFileEntry>)> {
    let args: &[&str] = if include_branch_header {
        &[
            "-c",
            "core.quotepath=false",
            "-c",
            "status.renames=true",
            "status",
            "--porcelain=v1",
            "-b",
            "--no-ahead-behind",
            "-z",
            "-uall",
        ]
    } else {
        &[
            "-c",
            "core.quotepath=false",
            "-c",
            "status.renames=true",
            "status",
            "--porcelain=v1",
            "-z",
            "-uall",
        ]
    };
    let out = run_git_allow_failure(root, args).await.ok()?;
    if !out.success {
        return None;
    }
    parse_status_porcelain_z(&out.stdout_bytes, include_branch_header).ok()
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
    if !root.exists() {
        return Ok(result);
    }

    // Fast read-only path for live DiffView::Count against HEAD: single `git status`
    // subprocess without touching/creating `ollie-snapshot.index` or hashing blobs.
    if base_ref.is_none() && head_ref.is_none() && matches!(view, DiffView::Count { .. }) {
        if let Some((is_unborn, files)) = fast_live_status_count(root, true).await {
            if is_unborn {
                result.base_ref = "EMPTY".into();
            }
            result.files = files;
            return Ok(result);
        }
    }

    let check_head_for_fast_count = head_ref.is_none()
        && matches!(view, DiffView::Count { .. })
        && base_ref.is_some()
        && base_ref != Some("HEAD");
    let second_ref = if let Some(name) = head_ref {
        Some((name, true))
    } else if check_head_for_fast_count {
        Some(("HEAD", false))
    } else {
        None
    };

    let Some(resolved) = resolve_diff_refs(root, base_ref, second_ref).await? else {
        return Ok(result);
    };
    if resolved.base_is_unborn_empty {
        result.base_ref = "EMPTY".into();
    }
    let base = resolved.base_tree;

    // Fast read-only path when explicit `base_ref` (e.g., default branch in a worktree
    // or clean turn-1 pre snapshot) resolves to the same tree as `HEAD`.
    if head_ref.is_none() && matches!(view, DiffView::Count { .. }) {
        let base_matches_head = base_ref == Some("HEAD")
            || resolved
                .second_tree
                .as_deref()
                .is_some_and(|head_tree| head_tree == base);
        if base_matches_head {
            if let Some((_, files)) = fast_live_status_count(root, false).await {
                result.files = files;
                return Ok(result);
            }
        }
    }

    let head = match (head_ref, view.pinned_head_ref()) {
        (Some(_), _) => resolved
            .second_tree
            .ok_or_else(|| WorkspaceError::InvalidReference(head_ref.unwrap_or_default().into()))?,
        (None, Some(oid)) => {
            if !is_object_id(oid) {
                return Err(WorkspaceError::InvalidReference(oid.into()));
            }
            oid.into()
        }
        (None, None) => match resolved.git_dir.as_deref() {
            Some(git_dir) => working_tree_in_git_dir(root, git_dir).await?,
            None => working_tree(root).await?,
        },
    };
    if head_ref.is_none() && !matches!(view, DiffView::Full) {
        result.head_ref.clone_from(&head);
    }
    if base == head {
        return Ok(result);
    }
    let needs_rename = !matches!(view, DiffView::File { old_path: None, .. });
    let mut base_args = vec![
        "--literal-pathspecs",
        "-c",
        "core.quotepath=false",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=none",
        "--no-abbrev",
    ];
    if needs_rename {
        base_args.push("-M");
    }
    let patch_prefix_len = base_args.len();
    base_args.push("-z");
    let prefix_len = base_args.len();
    let mut args = base_args;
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
    let change_format = if matches!(view, DiffView::Count { .. }) {
        args.push("--name-status");
        ChangeFormat::NameStatus
    } else if view.include_stats() {
        args.extend(["--raw", "--numstat"]);
        ChangeFormat::RawNumstat
    } else {
        args.push("--raw");
        ChangeFormat::Raw
    };
    args.extend(&targets);

    let mut files = if matches!(view, DiffView::File { .. }) {
        // For single-file views, fetch metadata and patch concurrently against the same immutable trees.
        let mut patch_args = args[..patch_prefix_len].to_vec();
        patch_args.extend(["--patch", "--unified=3"]);
        patch_args.extend(&targets);
        let (stats, (raw, cut)) = tokio::try_join!(
            run_git_readonly(root, &args),
            read_patch(root, &patch_args, MAX_FILE_PATCH_BYTES),
        )?;
        let mut parsed = parse_changes(&stats.stdout_bytes, change_format)?;
        if !parsed.is_empty() {
            attach_patches(&mut parsed, &raw, cut);
        }
        parsed
    } else {
        let stats = run_git_readonly(root, &args).await?;
        let mut parsed = parse_changes(&stats.stdout_bytes, change_format)?;
        if let Some(preferred_path) = view.preview_preferred_path() {
            // Reuse the resolved trees and status metadata. A separate File query
            // would re-resolve HEAD and run numstat again for the same file.
            let index = preferred_path
                .and_then(|p| parsed.iter().position(|f| f.path == p))
                .unwrap_or(0);
            if let Some(file) = parsed.get_mut(index) {
                let mut patch_args = args[..patch_prefix_len].to_vec();
                if file.old_path.is_none() {
                    patch_args.retain(|&arg| arg != "-M");
                }
                patch_args.extend(["--patch", "--unified=3", &base, &head, "--", &file.path]);
                patch_args.extend(file.old_path.as_deref());
                // A failed preview must not hide the file list. The viewer can
                // then request this file separately and surface any Git error.
                if let Ok((raw, cut)) = read_patch(root, &patch_args, MAX_FILE_PATCH_BYTES).await {
                    attach_patches(std::slice::from_mut(file), &raw, cut);
                }
            }
        }
        if !parsed.is_empty() && matches!(view, DiffView::Full) {
            args.truncate(prefix_len);
            args.extend(["--patch", "--unified=3"]);
            args.extend(targets);
            let (raw, cut) = read_patch(root, &args, MAX_RAW_DIFF_BYTES).await?;
            attach_patches(&mut parsed, &raw, cut);
        }
        parsed
    };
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

/// Parse `git status --porcelain=v1 [-b] -z -uall` output into changed/untracked
/// non-ignored file entries without mutating any Git index or hashing blobs.
fn parse_status_porcelain_z(
    bytes: &[u8],
    has_branch_header: bool,
) -> WorkspaceResult<(bool, Vec<DiffFileEntry>)> {
    let malformed = || WorkspaceError::Other("Malformed git status output".into());
    let mut records = bytes.split(|&b| b == 0).filter(|s| !s.is_empty());
    let mut is_unborn = false;

    if has_branch_header {
        let Some(header) = records.next() else {
            return Err(malformed());
        };
        if !header.starts_with(b"## ") {
            return Err(malformed());
        }
        is_unborn = header.starts_with(b"## No commits yet on ")
            || header.starts_with(b"## Initial commit on ");
    }

    let mut files: Vec<DiffFileEntry> = Vec::new();
    let mut index_by_path: HashMap<String, usize> = HashMap::new();

    while let Some(rec) = records.next() {
        if rec.len() < 4 || rec[2] != b' ' {
            return Err(malformed());
        }
        let x = rec[0];
        let y = rec[1];
        let path_bytes = &rec[3..];
        let orig_bytes = if matches!(x, b'R' | b'C') || matches!(y, b'R' | b'C') {
            Some(records.next().ok_or_else(malformed)?)
        } else {
            None
        };

        if x == b'!' && y == b'!' {
            continue;
        }
        // Staged add/copy then deleted in worktree: absent from both HEAD and worktree.
        if matches!(x, b'A' | b'C') && y == b'D' {
            continue;
        }

        let (path, old_path, status) = match (x, y) {
            (b'?', b'?') => (
                String::from_utf8_lossy(path_bytes).into_owned(),
                None,
                DiffFileStatus::Added,
            ),
            (b'R', b'D') => {
                let orig = orig_bytes.ok_or_else(malformed)?;
                (
                    String::from_utf8_lossy(orig).into_owned(),
                    None,
                    DiffFileStatus::Deleted,
                )
            }
            (b'R', _) => {
                let orig = orig_bytes.ok_or_else(malformed)?;
                (
                    String::from_utf8_lossy(path_bytes).into_owned(),
                    Some(String::from_utf8_lossy(orig).into_owned()),
                    DiffFileStatus::Renamed,
                )
            }
            (b'C', _) | (b'A', _) => (
                String::from_utf8_lossy(path_bytes).into_owned(),
                None,
                DiffFileStatus::Added,
            ),
            (b'D', _) | (_, b'D') => (
                String::from_utf8_lossy(path_bytes).into_owned(),
                None,
                DiffFileStatus::Deleted,
            ),
            _ => (
                String::from_utf8_lossy(path_bytes).into_owned(),
                None,
                DiffFileStatus::Modified,
            ),
        };

        if let Some(&existing_idx) = index_by_path.get(&path) {
            files[existing_idx].status = DiffFileStatus::Modified;
            files[existing_idx].old_path = None;
            continue;
        }
        index_by_path.insert(path.clone(), files.len());
        files.push(DiffFileEntry {
            review_key: None,
            path,
            old_path,
            status,
            additions: 0,
            deletions: 0,
            patch: String::new(),
        });
    }

    Ok((is_unborn, files))
}

/// Git emits the entire --raw record set first, followed by all --numstat
/// records in the same order. Renames carry two NUL-separated paths in each.
fn parse_changes(bytes: &[u8], format: ChangeFormat) -> WorkspaceResult<Vec<DiffFileEntry>> {
    let malformed = || WorkspaceError::Other("Malformed git diff output".into());
    let mut fields = bytes
        .split(|b| *b == 0)
        .filter(|s| !s.is_empty())
        .peekable();
    let mut files = Vec::new();
    while let Some(&first) = fields.peek() {
        if format == ChangeFormat::RawNumstat && !first.starts_with(b":") {
            break;
        }
        if format == ChangeFormat::Raw && !first.starts_with(b":") {
            return Err(malformed());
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
            review_key: (format != ChangeFormat::NameStatus)
                .then(|| String::from_utf8_lossy(first).into_owned()),
            path,
            old_path,
            status,
            additions: 0,
            deletions: 0,
            patch: String::new(),
        });
    }
    if format == ChangeFormat::RawNumstat {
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
