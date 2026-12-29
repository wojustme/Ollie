use ollie_core::{DiffFileStatus, LandingPreview, LandingRequest, WorktreePolicy};
use ollie_workspace::{
    capture_snapshot, compute_diff, current_branch, current_head_sha, delete_thread_snapshots,
    detect_default_branch, git_version, is_git_repo, landing_file_patch, preview_land_worktree,
    revert_to_snapshot, run_git, run_git_allow_failure, snapshot_ref_name, SnapshotPhase,
    WorkspaceError, WorktreeEngine, MAX_PATCH_LINE_BYTES,
};
use std::path::Path;
use tempfile::TempDir;

async fn init_test_repo(dir: &Path) {
    run_git(dir, &["init", "-b", "main"]).await.unwrap();
    run_git(dir, &["config", "user.name", "Test User"])
        .await
        .unwrap();
    run_git(dir, &["config", "user.email", "test@example.com"])
        .await
        .unwrap();
    run_git(dir, &["config", "commit.gpgsign", "false"])
        .await
        .unwrap();
    run_git(dir, &["config", "core.autocrlf", "false"])
        .await
        .unwrap();
}

async fn commit_file(dir: &Path, rel_path: &str, content: &str, msg: &str) -> String {
    let full = dir.join(rel_path);
    if let Some(parent) = full.parent() {
        tokio::fs::create_dir_all(parent).await.unwrap();
    }
    tokio::fs::write(&full, content).await.unwrap();
    run_git(dir, &["add", rel_path]).await.unwrap();
    run_git(dir, &["commit", "-m", msg]).await.unwrap();
    current_head_sha(dir).await.unwrap().unwrap()
}

#[tokio::test]
async fn git_helpers_work_across_non_git_unborn_and_committed_repos() {
    let ver = git_version().await.unwrap();
    assert!(
        ver.to_ascii_lowercase().contains("git version"),
        "unexpected git version: {ver}"
    );

    let non_git = TempDir::new().unwrap();
    assert!(!is_git_repo(non_git.path()).await);
    assert_eq!(detect_default_branch(non_git.path()).await.unwrap(), None);
    assert_eq!(current_head_sha(non_git.path()).await.unwrap(), None);

    let repo = TempDir::new().unwrap();
    init_test_repo(repo.path()).await;
    assert!(is_git_repo(repo.path()).await);
    // Unborn HEAD still detects branch name, but HEAD sha is None.
    assert_eq!(
        detect_default_branch(repo.path()).await.unwrap().as_deref(),
        Some("main")
    );
    assert_eq!(current_head_sha(repo.path()).await.unwrap(), None);

    let sha = commit_file(repo.path(), "README.md", "# Ollie\n", "initial").await;
    assert_eq!(
        current_head_sha(repo.path()).await.unwrap().as_deref(),
        Some(sha.as_str())
    );
    assert_eq!(
        current_branch(repo.path()).await.unwrap().as_deref(),
        Some("main")
    );
}

#[tokio::test]
async fn worktree_lifecycle_isolation_idempotency_cleanup_and_gc() {
    let repo = TempDir::new().unwrap();
    let wt_base = TempDir::new().unwrap();

    // Non-git dir falls back to in-place.
    let non_git_ws = WorktreeEngine::ensure_thread_worktree(
        repo.path(),
        wt_base.path(),
        "proj-1",
        "thread-1",
        WorktreePolicy::IsolatedWorktree,
        None,
    )
    .await
    .unwrap();
    assert!(!non_git_ws.is_isolated);
    assert_eq!(non_git_ws.workspace_path, repo.path());

    // Unborn git repo falls back gracefully to in-place.
    init_test_repo(repo.path()).await;
    let unborn_ws = WorktreeEngine::ensure_thread_worktree(
        repo.path(),
        wt_base.path(),
        "proj-1",
        "thread-1",
        WorktreePolicy::IsolatedWorktree,
        Some("main"),
    )
    .await
    .unwrap();
    assert!(!unborn_ws.is_isolated);
    assert_eq!(unborn_ws.workspace_path, repo.path());

    // Commit initial file so worktrees can be created.
    commit_file(repo.path(), "hello.txt", "hello\n", "init").await;

    // SharedInPlace stays in repo_root even on a committed git repo.
    let shared_ws = WorktreeEngine::ensure_thread_worktree(
        repo.path(),
        wt_base.path(),
        "proj-1",
        "thread-shared",
        WorktreePolicy::SharedInPlace,
        Some("main"),
    )
    .await
    .unwrap();
    assert!(!shared_ws.is_isolated);
    assert_eq!(shared_ws.workspace_path, repo.path());

    // IsolatedWorktree creates a dedicated branch `ollie/<short_id>` and directory.
    let ws1 = WorktreeEngine::ensure_thread_worktree(
        repo.path(),
        wt_base.path(),
        "proj-1",
        "thread-alpha",
        WorktreePolicy::IsolatedWorktree,
        Some("main"),
    )
    .await
    .unwrap();
    assert!(ws1.is_isolated);
    assert!(ws1.workspace_path.exists());
    assert!(ws1.branch.as_deref().unwrap().starts_with("ollie/"));
    assert_eq!(ws1.base_branch.as_deref(), Some("main"));

    // Write a marker file inside the isolated worktree and verify idempotent reuse preserves it.
    let marker = ws1.workspace_path.join("marker.txt");
    tokio::fs::write(&marker, "persisted").await.unwrap();
    assert!(!repo.path().join("marker.txt").exists());

    let ws1_again = WorktreeEngine::ensure_thread_worktree(
        repo.path(),
        wt_base.path(),
        "proj-1",
        "thread-alpha",
        WorktreePolicy::IsolatedWorktree,
        Some("main"),
    )
    .await
    .unwrap();
    assert!(ws1_again.is_isolated);
    assert_eq!(
        std::fs::canonicalize(&ws1_again.workspace_path).unwrap(),
        std::fs::canonicalize(&ws1.workspace_path).unwrap()
    );
    assert_eq!(ws1_again.branch, ws1.branch);
    assert_eq!(
        tokio::fs::read_to_string(&marker).await.unwrap(),
        "persisted"
    );

    // Create a second worktree to test GC.
    let ws2 = WorktreeEngine::ensure_thread_worktree(
        repo.path(),
        wt_base.path(),
        "proj-1",
        "thread-beta",
        WorktreePolicy::IsolatedWorktree,
        Some("main"),
    )
    .await
    .unwrap();
    assert!(ws2.is_isolated);

    // Keep ws1 active, let GC reclaim ws2.
    let gc = WorktreeEngine::gc_orphaned_worktrees(
        repo.path(),
        std::slice::from_ref(&ws1.workspace_path),
    )
    .await
    .unwrap();
    assert!(gc.pruned);
    assert_eq!(gc.removed_worktrees.len(), 1);
    assert!(!ws2.workspace_path.exists());
    assert!(ws1.workspace_path.exists());

    // Even an explicit cleanup must not discard the untracked marker.
    assert!(
        WorktreeEngine::remove_thread_worktree(repo.path(), &ws1.workspace_path, ws1.branch.as_deref())
            .await
            .is_err()
    );
    assert_eq!(std::fs::read_to_string(&marker).unwrap(), "persisted");
    std::fs::remove_file(&marker).unwrap();

    // Explicitly remove a clean ws1 and verify the directory and branch are cleaned up.
    WorktreeEngine::remove_thread_worktree(repo.path(), &ws1.workspace_path, ws1.branch.as_deref())
        .await
        .unwrap();
    assert!(!ws1.workspace_path.exists());
    let branch_ref = format!("refs/heads/{}", ws1.branch.unwrap());
    let check = run_git_allow_failure(
        repo.path(),
        &["show-ref", "--verify", "--quiet", &branch_ref],
    )
    .await
    .unwrap();
    assert!(
        !check.success,
        "ollie branch should be deleted after cleanup"
    );
}

#[tokio::test]
async fn hidden_ref_snapshots_never_disturb_user_staged_index() {
    let repo = TempDir::new().unwrap();
    init_test_repo(repo.path()).await;
    commit_file(repo.path(), "staged.txt", "v1\n", "init staged").await;
    commit_file(repo.path(), "unstaged.txt", "u1\n", "init unstaged").await;

    // User stages a change in `.git/index`, leaves another file unstaged, and has an untracked file.
    tokio::fs::write(repo.path().join("staged.txt"), "v2-staged\n")
        .await
        .unwrap();
    run_git(repo.path(), &["add", "staged.txt"]).await.unwrap();
    tokio::fs::write(repo.path().join("unstaged.txt"), "u2-unstaged\n")
        .await
        .unwrap();
    tokio::fs::write(repo.path().join("untracked.txt"), "brand-new\n")
        .await
        .unwrap();

    let status_before = run_git(repo.path(), &["status", "--porcelain"])
        .await
        .unwrap()
        .stdout;
    let cached_before = run_git(repo.path(), &["diff", "--cached"])
        .await
        .unwrap()
        .stdout;
    let head_before = current_head_sha(repo.path()).await.unwrap();

    // Capture pre snapshot.
    let pre_ref = capture_snapshot(repo.path(), "thread-idx", 1, SnapshotPhase::Pre)
        .await
        .unwrap()
        .expect("should return snapshot ref");
    assert_eq!(
        pre_ref,
        snapshot_ref_name("thread-idx", 1, SnapshotPhase::Pre)
    );

    // Verify user's `.git/index`, `git status --porcelain`, and `HEAD` are completely untouched!
    assert_eq!(
        run_git(repo.path(), &["status", "--porcelain"])
            .await
            .unwrap()
            .stdout,
        status_before
    );
    assert_eq!(
        run_git(repo.path(), &["diff", "--cached"])
            .await
            .unwrap()
            .stdout,
        cached_before
    );
    assert_eq!(current_head_sha(repo.path()).await.unwrap(), head_before);

    // Mutate working tree for the turn and capture post snapshot.
    tokio::fs::write(repo.path().join("turn_output.txt"), "created by agent\n")
        .await
        .unwrap();
    let post_ref = capture_snapshot(repo.path(), "thread-idx", 1, SnapshotPhase::Post)
        .await
        .unwrap()
        .expect("should return post snapshot ref");
    assert_eq!(
        post_ref,
        snapshot_ref_name("thread-idx", 1, SnapshotPhase::Post)
    );

    // Staged diff must STILL be untouched!
    assert_eq!(
        run_git(repo.path(), &["diff", "--cached"])
            .await
            .unwrap()
            .stdout,
        cached_before
    );

    // Deleting thread snapshots removes all refs for that thread only.
    let other_ref = capture_snapshot(repo.path(), "other-thread", 1, SnapshotPhase::Pre)
        .await
        .unwrap()
        .unwrap();
    let removed = delete_thread_snapshots(repo.path(), "thread-idx")
        .await
        .unwrap();
    assert_eq!(removed, 2);

    assert!(
        !run_git_allow_failure(repo.path(), &["rev-parse", "--verify", &pre_ref])
            .await
            .unwrap()
            .success
    );
    assert!(
        run_git_allow_failure(repo.path(), &["rev-parse", "--verify", &other_ref])
            .await
            .unwrap()
            .success
    );
}

#[tokio::test]
async fn per_turn_and_live_diff_parsing_covers_add_mod_del_rename_and_capping() {
    let repo = TempDir::new().unwrap();
    init_test_repo(repo.path()).await;

    tokio::fs::write(repo.path().join(".gitignore"), "ignored.log\n")
        .await
        .unwrap();
    tokio::fs::write(repo.path().join("keep_mod.txt"), "line1\nline2\nline3\n")
        .await
        .unwrap();
    tokio::fs::write(repo.path().join("to_delete.txt"), "bye1\nbye2\n")
        .await
        .unwrap();
    tokio::fs::write(
        repo.path().join("old_name.txt"),
        "alpha\nbeta\ngamma\ndelta\nepsilon\n",
    )
    .await
    .unwrap();
    run_git(repo.path(), &["add", "-A"]).await.unwrap();
    run_git(repo.path(), &["commit", "-m", "base"])
        .await
        .unwrap();

    let pre_ref = capture_snapshot(repo.path(), "diff-thread", 1, SnapshotPhase::Pre)
        .await
        .unwrap()
        .unwrap();

    // 1. Modify file (including a line starting with `+++` inside the content to verify hunk tracking)
    tokio::fs::write(
        repo.path().join("keep_mod.txt"),
        "line1\nline2-edited\n+++special\nline3\n",
    )
    .await
    .unwrap();
    // 2. Delete file
    tokio::fs::remove_file(repo.path().join("to_delete.txt"))
        .await
        .unwrap();
    // 3. Rename file
    tokio::fs::rename(
        repo.path().join("old_name.txt"),
        repo.path().join("new_name.txt"),
    )
    .await
    .unwrap();
    // 4. Add a new untracked file + a giant single-line minified file
    tokio::fs::write(repo.path().join("added.rs"), "fn a() {}\nfn b() {}\n")
        .await
        .unwrap();
    let giant_line = "x".repeat(MAX_PATCH_LINE_BYTES * 3);
    tokio::fs::write(repo.path().join("bundle.min.js"), format!("{giant_line}\n"))
        .await
        .unwrap();
    // 5. Ignored file should NOT appear in diff
    tokio::fs::write(repo.path().join("ignored.log"), "secret noise\n")
        .await
        .unwrap();

    let post_ref = capture_snapshot(repo.path(), "diff-thread", 1, SnapshotPhase::Post)
        .await
        .unwrap()
        .unwrap();

    // Per-turn diff (pre..post)
    let turn_diff = compute_diff(repo.path(), "diff-thread", Some(&pre_ref), Some(&post_ref))
        .await
        .unwrap();

    assert_eq!(turn_diff.base_ref, pre_ref);
    assert_eq!(turn_diff.head_ref, post_ref);
    assert!(turn_diff.files.iter().all(|f| f.path != "ignored.log"));

    let added = turn_diff
        .files
        .iter()
        .find(|f| f.path == "added.rs")
        .expect("added.rs missing");
    assert_eq!(added.status, DiffFileStatus::Added);
    assert_eq!(added.additions, 2);
    assert_eq!(added.deletions, 0);

    let modified = turn_diff
        .files
        .iter()
        .find(|f| f.path == "keep_mod.txt")
        .expect("keep_mod.txt missing");
    assert_eq!(modified.status, DiffFileStatus::Modified);
    assert_eq!(modified.additions, 2);
    assert_eq!(modified.deletions, 1);

    let deleted = turn_diff
        .files
        .iter()
        .find(|f| f.path == "to_delete.txt")
        .expect("to_delete.txt missing");
    assert_eq!(deleted.status, DiffFileStatus::Deleted);
    assert_eq!(deleted.additions, 0);
    assert_eq!(deleted.deletions, 2);

    let renamed = turn_diff
        .files
        .iter()
        .find(|f| f.path == "new_name.txt")
        .expect("new_name.txt missing");
    assert_eq!(renamed.status, DiffFileStatus::Renamed);
    assert_eq!(renamed.old_path.as_deref(), Some("old_name.txt"));
    assert_eq!(renamed.additions, 0);
    assert_eq!(renamed.deletions, 0);

    let minified = turn_diff
        .files
        .iter()
        .find(|f| f.path == "bundle.min.js")
        .expect("bundle.min.js missing");
    assert_eq!(minified.status, DiffFileStatus::Added);
    assert_eq!(minified.additions, 1);
    assert!(
        minified.patch.contains("[line truncated]"),
        "giant minified line should be capped for 60fps UI"
    );

    assert_eq!(turn_diff.total_additions, 2 + 2 + 1);
    assert_eq!(turn_diff.total_deletions, 1 + 2);

    // Live diff (HEAD..working_tree) matches the exact same working tree state.
    let live_diff = compute_diff(repo.path(), "diff-thread", None, None)
        .await
        .unwrap();
    assert_eq!(live_diff.base_ref, "HEAD");
    assert_eq!(live_diff.head_ref, "WORKING_TREE");
    assert_eq!(live_diff.total_additions, turn_diff.total_additions);
    assert_eq!(live_diff.total_deletions, turn_diff.total_deletions);
    assert_eq!(live_diff.files.len(), turn_diff.files.len());
}

#[tokio::test]
async fn revert_to_snapshot_restores_deleted_files_and_removes_added_files() {
    let repo = TempDir::new().unwrap();
    init_test_repo(repo.path()).await;

    tokio::fs::write(repo.path().join(".gitignore"), "ignored.log\n")
        .await
        .unwrap();
    tokio::fs::write(repo.path().join("to_modify.txt"), "original\n")
        .await
        .unwrap();
    tokio::fs::write(repo.path().join("to_delete.txt"), "precious\n")
        .await
        .unwrap();
    run_git(repo.path(), &["add", "-A"]).await.unwrap();
    run_git(repo.path(), &["commit", "-m", "initial"])
        .await
        .unwrap();

    // Untracked file already present before the turn + ignored file.
    tokio::fs::write(repo.path().join("untracked_before.txt"), "before\n")
        .await
        .unwrap();
    tokio::fs::write(repo.path().join("ignored.log"), "keep-me\n")
        .await
        .unwrap();

    let pre_ref = capture_snapshot(repo.path(), "revert-thread", 1, SnapshotPhase::Pre)
        .await
        .unwrap()
        .unwrap();

    // Simulate turn mutations: modify, delete, add nested files, stage a newly added file.
    tokio::fs::write(repo.path().join("to_modify.txt"), "corrupted\n")
        .await
        .unwrap();
    tokio::fs::remove_file(repo.path().join("to_delete.txt"))
        .await
        .unwrap();
    tokio::fs::remove_file(repo.path().join("untracked_before.txt"))
        .await
        .unwrap();
    tokio::fs::create_dir_all(repo.path().join("new_dir/sub"))
        .await
        .unwrap();
    tokio::fs::write(repo.path().join("new_dir/sub/added.txt"), "extra\n")
        .await
        .unwrap();
    run_git(repo.path(), &["add", "new_dir/sub/added.txt"])
        .await
        .unwrap();

    let head_before = current_head_sha(repo.path()).await.unwrap();

    revert_to_snapshot(repo.path(), &pre_ref).await.unwrap();

    assert_eq!(
        tokio::fs::read_to_string(repo.path().join("to_modify.txt"))
            .await
            .unwrap(),
        "original\n"
    );
    assert_eq!(
        tokio::fs::read_to_string(repo.path().join("to_delete.txt"))
            .await
            .unwrap(),
        "precious\n"
    );
    assert_eq!(
        tokio::fs::read_to_string(repo.path().join("untracked_before.txt"))
            .await
            .unwrap(),
        "before\n"
    );
    assert!(!repo.path().join("new_dir/sub/added.txt").exists());
    assert!(!repo.path().join("new_dir").exists());
    assert_eq!(
        tokio::fs::read_to_string(repo.path().join("ignored.log"))
            .await
            .unwrap(),
        "keep-me\n"
    );
    assert!(repo.path().join(".git").exists());
    assert_eq!(current_head_sha(repo.path()).await.unwrap(), head_before);
}

fn approve(preview: &LandingPreview, message: Option<&str>) -> LandingRequest {
    LandingRequest {
        target_branch: preview.target_branch.clone(),
        revision: preview.revision.clone(),
        selected_paths: preview.diff.files.iter().map(|f| f.path.clone()).collect(),
        commit_message: message.map(str::to_owned),
    }
}

async fn land_worktree(
    repo: &Path,
    wt: &Path,
    thread: &str,
    branch: Option<&str>,
    message: Option<&str>,
) -> ollie_workspace::WorkspaceResult<ollie_core::LandWorktreeResult> {
    let preview = preview_land_worktree(repo, wt, thread, branch.unwrap_or("main")).await?;
    ollie_workspace::land_worktree(repo, wt, thread, &approve(&preview, message)).await
}

#[tokio::test]
async fn landing_preview_rejects_stale_edits_and_can_land_only_selected_files() {
    let dir = TempDir::new().unwrap();
    let base = TempDir::new().unwrap();
    let repo = dir.path();
    init_test_repo(repo).await;
    commit_file(repo, "old.txt", "base\n", "initial").await;
    let ws = WorktreeEngine::ensure_thread_worktree(
        repo,
        base.path(),
        "proj",
        "pick",
        WorktreePolicy::IsolatedWorktree,
        Some("main"),
    )
    .await
    .unwrap();
    let wt = ws.workspace_path.as_path();
    let head = commit_file(wt, "keep.txt", "other commit\n", "already committed").await;
    run_git(wt, &["mv", "old.txt", "new [x].txt"])
        .await
        .unwrap();
    tokio::fs::write(wt.join("pending.txt"), "pending\n")
        .await
        .unwrap();
    // A local check certifies the full merge only if the resulting tree is identical.
    let verified_tree = ollie_workspace::git::current_workspace_tree(wt)
        .await
        .unwrap()
        .unwrap();
    let original = preview_land_worktree(repo, wt, "pick", "main")
        .await
        .unwrap();
    assert_eq!(original.diff.head_ref, verified_tree);
    let target = commit_file(repo, "upstream.txt", "upstream\n", "advance").await;
    let index = run_git(wt, &["write-tree"]).await.unwrap().stdout;
    let preview = preview_land_worktree(repo, wt, "pick", "main")
        .await
        .unwrap();
    assert_ne!(preview.diff.head_ref, verified_tree);
    assert_eq!(preview.diff.files.len(), 3);
    assert!(preview.has_uncommitted);
    assert_eq!(preview.diff.base_ref, target);
    assert!(preview.diff.files.iter().all(|f| f.path != "upstream.txt"));
    let patch = landing_file_patch(
        repo,
        "pick",
        &target,
        &preview.diff.head_ref,
        "pending.txt",
        None,
    )
    .await
    .unwrap();
    assert!(patch.contains("+pending"));
    assert_eq!(run_git(wt, &["write-tree"]).await.unwrap().stdout, index);
    let pending_key = |p: &LandingPreview| {
        p.diff
            .files
            .iter()
            .find(|f| f.path == "pending.txt")
            .unwrap()
            .review_key
            .clone()
            .unwrap()
    };
    tokio::fs::write(wt.join("pending.txt"), "changed\n")
        .await
        .unwrap();
    assert!(
        ollie_workspace::land_worktree(repo, wt, "pick", &approve(&preview, None))
            .await
            .is_err()
    );
    let changed = preview_land_worktree(repo, wt, "pick", "main")
        .await
        .unwrap();
    assert_ne!(pending_key(&changed), pending_key(&preview));
    assert_eq!(current_head_sha(repo).await.unwrap().unwrap(), target);
    let target = commit_file(repo, "upstream.txt", "new upstream\n", "advance again").await;
    assert!(
        ollie_workspace::land_worktree(repo, wt, "pick", &approve(&changed, None))
            .await
            .is_err()
    );
    let refreshed = preview_land_worktree(repo, wt, "pick", "main")
        .await
        .unwrap();
    let mut selected = approve(&refreshed, Some("Selected files"));
    selected.selected_paths = vec!["unknown".into()];
    assert!(ollie_workspace::land_worktree(repo, wt, "pick", &selected)
        .await
        .is_err());
    selected.selected_paths = vec!["new [x].txt".into(), "pending.txt".into()];
    let result = ollie_workspace::land_worktree(repo, wt, "pick", &selected)
        .await
        .unwrap();
    assert_eq!(result.files_changed, 2);
    assert_eq!(
        run_git(repo, &["log", "-1", "--format=%P"])
            .await
            .unwrap()
            .stdout
            .trim(),
        target
    );
    assert!(repo.join("new [x].txt").exists());
    assert!(!repo.join("old.txt").exists());
    assert!(!repo.join("keep.txt").exists());
    assert_eq!(
        tokio::fs::read_to_string(repo.join("pending.txt"))
            .await
            .unwrap(),
        "changed\n"
    );
    assert_eq!(current_head_sha(wt).await.unwrap().unwrap(), head);
    assert_eq!(run_git(wt, &["write-tree"]).await.unwrap().stdout, index);
    let remaining = preview_land_worktree(repo, wt, "pick", "main")
        .await
        .unwrap();
    assert_eq!(remaining.diff.files.len(), 1);
    assert_eq!(remaining.diff.files[0].path, "keep.txt");
    ollie_workspace::land_worktree(repo, wt, "pick", &approve(&remaining, None))
        .await
        .unwrap();
    assert!(repo.join("keep.txt").exists());
}

#[tokio::test]
async fn land_worktree_supports_fast_forward_clean_merge_and_conflict_reporting() {
    let repo = TempDir::new().unwrap();
    let wt_base = TempDir::new().unwrap();
    init_test_repo(repo.path()).await;
    commit_file(repo.path(), "shared.txt", "base\n", "init").await;

    // 1. Fast-forward land into main.
    let ws1 = WorktreeEngine::ensure_thread_worktree(
        repo.path(),
        wt_base.path(),
        "proj",
        "thread-ff",
        WorktreePolicy::IsolatedWorktree,
        Some("main"),
    )
    .await
    .unwrap();
    tokio::fs::write(ws1.workspace_path.join("feature.txt"), "new feature\n")
        .await
        .unwrap();

    let ff_res = land_worktree(
        repo.path(),
        &ws1.workspace_path,
        "thread-ff",
        Some("main"),
        Some("Add feature.txt"),
    )
    .await
    .unwrap();
    assert_eq!(ff_res.target_branch, "main");
    assert_eq!(ff_res.files_changed, 1);
    assert_eq!(
        current_head_sha(repo.path()).await.unwrap().as_deref(),
        Some(ff_res.merged_commit.as_str())
    );
    assert_eq!(
        tokio::fs::read_to_string(repo.path().join("feature.txt"))
            .await
            .unwrap(),
        "new feature\n"
    );

    // 2. Diverged clean merge into main.
    let ws2 = WorktreeEngine::ensure_thread_worktree(
        repo.path(),
        wt_base.path(),
        "proj",
        "thread-merge",
        WorktreePolicy::IsolatedWorktree,
        Some("main"),
    )
    .await
    .unwrap();
    // Advance main with a non-conflicting file.
    commit_file(repo.path(), "main_side.txt", "from main\n", "main advance").await;
    // Edit another file in worktree.
    tokio::fs::write(ws2.workspace_path.join("wt_side.txt"), "from worktree\n")
        .await
        .unwrap();

    let merge_res = land_worktree(
        repo.path(),
        &ws2.workspace_path,
        "thread-merge",
        Some("main"),
        Some("Merge wt_side"),
    )
    .await
    .unwrap();
    assert_eq!(merge_res.files_changed, 1);
    assert!(repo.path().join("main_side.txt").exists());
    assert!(repo.path().join("wt_side.txt").exists());

    // 3. Conflict detection aborts cleanly and returns MergeConflict.
    let ws3 = WorktreeEngine::ensure_thread_worktree(
        repo.path(),
        wt_base.path(),
        "proj",
        "thread-conflict",
        WorktreePolicy::IsolatedWorktree,
        Some("main"),
    )
    .await
    .unwrap();
    commit_file(repo.path(), "shared.txt", "main-change\n", "main edit").await;
    tokio::fs::write(ws3.workspace_path.join("shared.txt"), "wt-change\n")
        .await
        .unwrap();

    let err = land_worktree(
        repo.path(),
        &ws3.workspace_path,
        "thread-conflict",
        Some("main"),
        Some("Conflicting edit"),
    )
    .await
    .unwrap_err();
    match err {
        WorkspaceError::MergeConflict {
            target_branch,
            details,
        } => {
            assert_eq!(target_branch, "main");
            assert!(
                details.contains("shared.txt"),
                "conflict details should name shared.txt: {details}"
            );
        }
        other => panic!("expected MergeConflict, got: {other:?}"),
    }

    // Repo root should be cleanly aborted (no conflict markers or dirty index).
    let status = run_git(repo.path(), &["status", "--porcelain"])
        .await
        .unwrap()
        .stdout;
    assert!(
        status.trim().is_empty(),
        "repo_root should stay clean after aborted conflict, got: {status}"
    );
}

#[tokio::test]
async fn land_worktree_into_non_checked_out_target_branch_ff_and_merge_tree() {
    let repo = TempDir::new().unwrap();
    let wt_base = TempDir::new().unwrap();
    init_test_repo(repo.path()).await;
    commit_file(repo.path(), "base.txt", "base\n", "init").await;

    // Switch repo_root away from `main` to `develop`.
    run_git(repo.path(), &["checkout", "-b", "develop"])
        .await
        .unwrap();

    // 1. Fast-forward land into `main` while `repo_root` stays on `develop`.
    let ws1 = WorktreeEngine::ensure_thread_worktree(
        repo.path(),
        wt_base.path(),
        "proj",
        "thread-offbranch-ff",
        WorktreePolicy::IsolatedWorktree,
        Some("main"),
    )
    .await
    .unwrap();
    tokio::fs::write(ws1.workspace_path.join("from_wt1.txt"), "hello ff\n")
        .await
        .unwrap();

    let res1 = land_worktree(
        repo.path(),
        &ws1.workspace_path,
        "thread-offbranch-ff",
        Some("main"),
        Some("FF land while repo on develop"),
    )
    .await
    .unwrap();
    assert_eq!(res1.target_branch, "main");
    assert_eq!(res1.files_changed, 1);
    assert_eq!(
        current_branch(repo.path()).await.unwrap().as_deref(),
        Some("develop")
    );

    // 2. Diverged in-memory 3-way merge into `main` via `git merge-tree --write-tree`.
    let ws2 = WorktreeEngine::ensure_thread_worktree(
        repo.path(),
        wt_base.path(),
        "proj",
        "thread-offbranch-a",
        WorktreePolicy::IsolatedWorktree,
        Some("main"),
    )
    .await
    .unwrap();
    let ws3 = WorktreeEngine::ensure_thread_worktree(
        repo.path(),
        wt_base.path(),
        "proj",
        "thread-offbranch-b",
        WorktreePolicy::IsolatedWorktree,
        Some("main"),
    )
    .await
    .unwrap();

    tokio::fs::write(ws2.workspace_path.join("side_a.txt"), "A\n")
        .await
        .unwrap();
    land_worktree(
        repo.path(),
        &ws2.workspace_path,
        "thread-offbranch-a",
        Some("main"),
        Some("Land A"),
    )
    .await
    .unwrap();

    tokio::fs::write(ws3.workspace_path.join("side_b.txt"), "B\n")
        .await
        .unwrap();
    let res3 = land_worktree(
        repo.path(),
        &ws3.workspace_path,
        "thread-offbranch-b",
        Some("main"),
        Some("Land B via merge-tree"),
    )
    .await
    .unwrap();
    assert_eq!(res3.target_branch, "main");
    assert_eq!(res3.files_changed, 1);
    // `repo_root` must still be undisturbed on `develop`.
    assert_eq!(
        current_branch(repo.path()).await.unwrap().as_deref(),
        Some("develop")
    );
    // Verify `main` contains both side_a.txt and side_b.txt.
    let tree_files = run_git(repo.path(), &["ls-tree", "--name-only", "refs/heads/main"])
        .await
        .unwrap()
        .stdout;
    assert!(tree_files.contains("side_a.txt"));
    assert!(tree_files.contains("side_b.txt"));
}

#[tokio::test]
async fn snapshots_diff_and_revert_handle_unicode_spaces_binary_and_non_git() {
    // Non-git repo returns Ok(None) on snapshot and empty diff.
    let non_git = TempDir::new().unwrap();
    assert_eq!(
        capture_snapshot(non_git.path(), "t0", 1, SnapshotPhase::Pre)
            .await
            .unwrap(),
        None
    );
    let empty_diff = compute_diff(non_git.path(), "t0", None, None)
        .await
        .unwrap();
    assert!(empty_diff.files.is_empty());

    let repo = TempDir::new().unwrap();
    init_test_repo(repo.path()).await;

    // Unborn repo snapshot works cleanly even with 0 commits.
    tokio::fs::write(repo.path().join("中文 文件.txt"), "第一行\n")
        .await
        .unwrap();
    let unborn_pre = capture_snapshot(repo.path(), "t-unicode", 1, SnapshotPhase::Pre)
        .await
        .unwrap()
        .expect("unborn snapshot should succeed");

    // Add binary file and modify unicode+space file.
    tokio::fs::write(repo.path().join("中文 文件.txt"), "第一行\n第二行\n")
        .await
        .unwrap();
    tokio::fs::write(
        repo.path().join("image.bin"),
        &[0x89u8, 0x50, 0x4E, 0x47, 0x00, 0x01, 0xFF, 0xFE],
    )
    .await
    .unwrap();

    let unborn_post = capture_snapshot(repo.path(), "t-unicode", 1, SnapshotPhase::Post)
        .await
        .unwrap()
        .unwrap();

    let diff = compute_diff(
        repo.path(),
        "t-unicode",
        Some(&unborn_pre),
        Some(&unborn_post),
    )
    .await
    .unwrap();
    let unicode_file = diff
        .files
        .iter()
        .find(|f| f.path == "中文 文件.txt")
        .expect("unicode path with space should be parsed cleanly");
    assert_eq!(unicode_file.status, DiffFileStatus::Modified);
    assert_eq!(unicode_file.additions, 1);

    let bin_file = diff
        .files
        .iter()
        .find(|f| f.path == "image.bin")
        .expect("binary file should appear");
    assert_eq!(bin_file.status, DiffFileStatus::Added);
    assert_eq!(bin_file.additions, 0);
    assert_eq!(bin_file.deletions, 0);

    // Revert restores unicode file and removes binary file cleanly.
    revert_to_snapshot(repo.path(), &unborn_pre).await.unwrap();
    assert_eq!(
        tokio::fs::read_to_string(repo.path().join("中文 文件.txt"))
            .await
            .unwrap(),
        "第一行\n"
    );
    assert!(!repo.path().join("image.bin").exists());
}

#[tokio::test]
async fn gc_never_deletes_user_non_ollie_worktrees() {
    let repo = TempDir::new().unwrap();
    let wt_base = TempDir::new().unwrap();
    let user_wt = TempDir::new().unwrap();
    init_test_repo(repo.path()).await;
    commit_file(repo.path(), "a.txt", "a\n", "init").await;

    // Create a user-managed worktree on branch `feature/manual`.
    let user_wt_path = user_wt.path().join("manual-wt");
    let user_wt_str = user_wt_path.to_string_lossy().into_owned();
    run_git(
        repo.path(),
        &[
            "worktree",
            "add",
            "-b",
            "feature/manual",
            &user_wt_str,
            "main",
        ],
    )
    .await
    .unwrap();

    // Create an Ollie worktree, then run GC with empty active_paths.
    let ollie_ws = WorktreeEngine::ensure_thread_worktree(
        repo.path(),
        wt_base.path(),
        "proj",
        "orphan-thread",
        WorktreePolicy::IsolatedWorktree,
        Some("main"),
    )
    .await
    .unwrap();

    let report = WorktreeEngine::gc_orphaned_worktrees(repo.path(), &[])
        .await
        .unwrap();
    assert_eq!(report.removed_worktrees.len(), 1);
    assert!(!ollie_ws.workspace_path.exists());
    // User's manual worktree & branch MUST remain untouched!
    assert!(user_wt_path.exists());
    assert!(
        run_git_allow_failure(
            repo.path(),
            &[
                "show-ref",
                "--verify",
                "--quiet",
                "refs/heads/feature/manual"
            ]
        )
        .await
        .unwrap()
        .success
    );
}

#[tokio::test]
async fn private_index_tracks_ignored_files_in_turn_diff_live_diff_and_revert() {
    let repo = TempDir::new().unwrap();
    let root = repo.path();
    init_test_repo(root).await;
    commit_file(root, "config/app.json", "version one\n", "config").await;
    commit_file(root, ".gitignore", "config/\n", "ignore local config").await;
    std::fs::write(root.join("config/local.json"), "private").unwrap();
    let user_index = root.join(".git/index");
    let original = std::fs::read(&user_index).unwrap();

    let pre = capture_snapshot(root, "ignored", 1, SnapshotPhase::Pre)
        .await
        .unwrap()
        .unwrap();
    run_git(root, &["diff", "--exit-code", "HEAD", &pre])
        .await
        .unwrap();
    std::fs::write(root.join("config/app.json"), "version two\n").unwrap();
    let post = capture_snapshot(root, "ignored", 1, SnapshotPhase::Post)
        .await
        .unwrap()
        .unwrap();
    let checked_tree = ollie_workspace::git::current_workspace_tree(root)
        .await
        .unwrap()
        .unwrap();
    run_git(root, &["diff", "--exit-code", &checked_tree, &post])
        .await
        .unwrap();
    for (from, to) in [(Some(pre.as_str()), Some(post.as_str())), (None, None)] {
        let diff = compute_diff(root, "ignored", from, to).await.unwrap();
        assert_eq!(diff.files.len(), 1);
        assert_eq!(diff.files[0].path, "config/app.json");
        assert_eq!(diff.files[0].status, DiffFileStatus::Modified);
        assert!(diff.files[0].patch.contains("+version two"));
    }
    revert_to_snapshot(root, &pre).await.unwrap();
    assert_eq!(
        std::fs::read_to_string(root.join("config/app.json")).unwrap(),
        "version one\n"
    );
    assert_eq!(
        std::fs::read_to_string(root.join("config/local.json")).unwrap(),
        "private"
    );
    assert_eq!(std::fs::read(user_index).unwrap(), original);
}

#[tokio::test]
async fn private_index_captures_unmerged_ignored_files_without_resolving_the_real_index() {
    let repo = TempDir::new().unwrap();
    let root = repo.path();
    init_test_repo(root).await;
    let path = "config/app.txt";
    let base = commit_file(root, path, "base\n", "base").await;
    let theirs = commit_file(root, path, "theirs\n", "theirs").await;
    let ours = commit_file(root, path, "ours\n", "ours").await;
    run_git(root, &["read-tree", "-m", &base, &ours, &theirs])
        .await
        .unwrap();
    let conflicts = run_git(root, &["ls-files", "-u"]).await.unwrap();
    assert_eq!(conflicts.stdout.lines().count(), 3);
    std::fs::write(root.join(".gitignore"), "config/\n").unwrap();
    std::fs::write(root.join("config/secret"), "private").unwrap();
    std::fs::write(root.join(path), "manual resolution\n").unwrap();
    let user_index = root.join(".git/index");
    let original = std::fs::read(&user_index).unwrap();

    let pre = capture_snapshot(root, "conflict", 1, SnapshotPhase::Pre)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        run_git(root, &["show", &format!("{pre}:{path}")])
            .await
            .unwrap()
            .stdout,
        "manual resolution\n"
    );
    assert_eq!(
        run_git(root, &["ls-tree", "-r", "--name-only", &pre, "config"])
            .await
            .unwrap()
            .stdout
            .trim(),
        path
    );
    assert_eq!(std::fs::read(user_index).unwrap(), original);
}

#[tokio::test]
async fn private_index_never_force_adds_an_ignored_directory_replacing_a_tracked_file() {
    let repo = TempDir::new().unwrap();
    let root = repo.path();
    init_test_repo(root).await;
    commit_file(root, "config", "tracked", "config").await;
    commit_file(root, ".gitignore", "config\n", "ignore config").await;
    std::fs::remove_file(root.join("config")).unwrap();
    std::fs::create_dir(root.join("config")).unwrap();
    std::fs::write(root.join("config/secret"), "local only").unwrap();

    let diff = compute_diff(root, "ignored", None, None).await.unwrap();
    assert_eq!(diff.files.len(), 1);
    assert_eq!(diff.files[0].path, "config");
    assert_eq!(diff.files[0].status, DiffFileStatus::Deleted);
}

#[tokio::test]
async fn private_index_follows_forced_add_and_untracking_without_copying_staged_content() {
    let repo = TempDir::new().unwrap();
    let root = repo.path();
    init_test_repo(root).await;
    commit_file(root, ".gitignore", "*.local\n", "ignore local files").await;
    let path = "settings more.local";
    std::fs::write(root.join(path), "stage only").unwrap();
    std::fs::write(root.join("secret.local"), "never tracked").unwrap();
    let pre = capture_snapshot(root, "forced", 1, SnapshotPhase::Pre)
        .await
        .unwrap()
        .unwrap();
    run_git(root, &["add", "-f", "--", path]).await.unwrap();
    let user_index = root.join(".git/index");
    let staged = std::fs::read(&user_index).unwrap();
    std::fs::write(root.join(path), "on disk").unwrap();
    let post = capture_snapshot(root, "forced", 1, SnapshotPhase::Post)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        run_git(root, &["show", &format!("{post}:{path}")])
            .await
            .unwrap()
            .stdout,
        "on disk"
    );
    assert_eq!(std::fs::read(&user_index).unwrap(), staged);
    assert_eq!(
        run_git(root, &["show", &format!(":{path}")])
            .await
            .unwrap()
            .stdout,
        "stage only"
    );
    run_git(root, &["reset", "HEAD", "--", path]).await.unwrap();
    let unstaged = std::fs::read(&user_index).unwrap();
    let next = capture_snapshot(root, "forced", 2, SnapshotPhase::Pre)
        .await
        .unwrap()
        .unwrap();
    for snapshot in [&pre, &next] {
        run_git(root, &["diff", "--exit-code", "HEAD", snapshot])
            .await
            .unwrap();
    }
    assert_eq!(std::fs::read(user_index).unwrap(), unstaged);
}

#[tokio::test]
async fn private_index_recovers_from_corruption_ignore_changes_and_concurrent_calls() {
    let repo = TempDir::new().unwrap();
    let root = repo.path();
    init_test_repo(root).await;
    commit_file(root, "base", "original", "base").await;
    let user_index = root.join(".git/index");
    let private = root.join(".git/ollie-snapshot.index");
    let before = std::fs::read(&user_index).unwrap();

    std::fs::write(root.join("untracked"), "untracked").unwrap();
    let (first, second) = tokio::join!(
        capture_snapshot(root, "thread-one", 1, SnapshotPhase::Pre),
        capture_snapshot(root, "thread-two", 1, SnapshotPhase::Pre),
    );
    let first = first.unwrap().unwrap();
    let second = second.unwrap().unwrap();
    assert!(private.is_file());
    assert!(run_git(root, &["diff", "--quiet", &first, &second])
        .await
        .is_ok());
    assert!(run_git(root, &["show", &format!("{first}:untracked")])
        .await
        .is_ok());

    std::fs::write(root.join(".gitignore"), "untracked\n").unwrap();
    let next = capture_snapshot(root, "thread-one", 1, SnapshotPhase::Post)
        .await
        .unwrap()
        .unwrap();
    assert!(
        !run_git_allow_failure(root, &["show", &format!("{next}:untracked")])
            .await
            .unwrap()
            .success
    );
    std::fs::write(&private, b"invalid Git index").unwrap();
    std::fs::write(root.join("base"), "updated").unwrap();
    let fixed = capture_snapshot(root, "thread-one", 2, SnapshotPhase::Pre)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        run_git(root, &["show", &format!("{fixed}:base")])
            .await
            .unwrap()
            .stdout,
        "updated"
    );
    assert_eq!(before, std::fs::read(&user_index).unwrap());
}

#[tokio::test]
async fn revert_preserves_partial_staging_and_leaves_a_recoverable_rescue() {
    let repo = TempDir::new().unwrap();
    let root = repo.path();
    init_test_repo(root).await;
    commit_file(root, "file", "original", "base").await;
    let target = capture_snapshot(root, "thread", 1, SnapshotPhase::Pre)
        .await
        .unwrap()
        .unwrap();
    std::fs::write(root.join("file"), "staged").unwrap();
    run_git(root, &["add", "file"]).await.unwrap();
    std::fs::write(root.join("file"), "local edits").unwrap();
    std::fs::write(root.join("extra"), "new file").unwrap();
    let index = root.join(".git/index");
    let before = std::fs::read(&index).unwrap();
    revert_to_snapshot(root, &target).await.unwrap();
    assert_eq!(
        std::fs::read_to_string(root.join("file")).unwrap(),
        "original"
    );
    assert!(!root.join("extra").exists());
    assert_eq!(std::fs::read(&index).unwrap(), before);
    assert_eq!(
        run_git(root, &["show", ":file"]).await.unwrap().stdout,
        "staged"
    );

    delete_thread_snapshots(root, "thread").await.unwrap();
    let saved = run_git(
        root,
        &["for-each-ref", "--format=%(refname)", "refs/ollie/rescue/"],
    )
    .await
    .unwrap();
    let rescue = saved.stdout.trim();
    assert!(rescue.starts_with("refs/ollie/rescue/"));
    revert_to_snapshot(root, rescue).await.unwrap();
    assert_eq!(
        std::fs::read_to_string(root.join("file")).unwrap(),
        "local edits"
    );
    assert_eq!(
        std::fs::read_to_string(root.join("extra")).unwrap(),
        "new file"
    );
    assert_eq!(std::fs::read(&index).unwrap(), before);
}

#[tokio::test]
async fn revert_refuses_ignored_collision_missing_ref_or_wrong_worktree() {
    let repo = TempDir::new().unwrap();
    let root = repo.path();
    init_test_repo(root).await;
    commit_file(root, "base", "original", "base").await;
    std::fs::write(root.join("now-ignored"), "old content").unwrap();
    let target = capture_snapshot(root, "thread", 1, SnapshotPhase::Pre)
        .await
        .unwrap()
        .unwrap();
    std::fs::write(root.join("base"), "keep local").unwrap();
    std::fs::write(root.join(".gitignore"), "now-ignored\n").unwrap();
    std::fs::write(root.join("now-ignored"), "preserve this").unwrap();
    std::fs::create_dir(root.join("sub")).unwrap();
    assert!(revert_to_snapshot(root.join("sub"), &target).await.is_err());
    assert!(revert_to_snapshot(root, "HEAD").await.is_err());
    assert!(revert_to_snapshot(root, "refs/ollie/threads/missing")
        .await
        .is_err());
    let err = revert_to_snapshot(root, &target).await.unwrap_err();
    assert!(err.to_string().contains("ignored path"), "{err}");
    assert_eq!(
        std::fs::read_to_string(root.join("base")).unwrap(),
        "keep local"
    );
    assert_eq!(
        std::fs::read_to_string(root.join("now-ignored")).unwrap(),
        "preserve this"
    );
    assert!(
        ollie_workspace::validate_worktree(root, root, "ollie/thread")
            .await
            .is_err()
    );
    assert!(
        ollie_workspace::validate_worktree(root, root.join("sub"), "ollie/thread")
            .await
            .is_err()
    );
}

#[tokio::test]
async fn diff_views_pin_live_tree_and_preserve_statistics_without_patches() {
    use ollie_workspace::{compute_diff_view, DiffView, MAX_FILE_PATCH_BYTES};
    let repo = TempDir::new().unwrap();
    let root = repo.path();
    init_test_repo(root).await;
    commit_file(root, "before.txt", "hello\nworld\n", "base").await;
    std::fs::rename(root.join("before.txt"), root.join("after.txt")).unwrap();
    std::fs::write(root.join("[big].txt"), "extra long line\n".repeat(100_000)).unwrap();
    let post = capture_snapshot(root, "thread", 1, SnapshotPhase::Post)
        .await
        .unwrap()
        .unwrap();
    let summary = compute_diff_view(root, "thread", None, None, DiffView::Summary)
        .await
        .unwrap();
    assert_eq!(summary.files.len(), 2);
    assert_eq!(summary.total_additions, 100_000);
    assert_eq!(summary.total_deletions, 0);
    assert!(summary.files.iter().all(|f| f.patch.is_empty()));
    assert!(summary.raw_diff.is_empty());

    for path in [None, Some("after.txt"), Some("not-listed")] {
        let preview = compute_diff_view(
            root,
            "thread",
            None,
            None,
            DiffView::Preview {
                preferred_path: path,
            },
        )
        .await
        .unwrap();
        assert_eq!(preview.head_ref, summary.head_ref);
        assert_eq!(preview.files.len(), 2);
        assert_eq!(preview.total_additions, summary.total_additions);
        assert!(preview.raw_diff.is_empty());
        let mut loaded = preview.files.iter().filter(|f| !f.patch.is_empty());
        let file = loaded.next().unwrap();
        assert!(loaded.next().is_none());
        assert!(file.patch.len() <= MAX_FILE_PATCH_BYTES);
        if path == Some("after.txt") {
            assert_eq!(file.path, "after.txt");
            assert!(file.patch.contains("rename from before.txt"));
        } else {
            assert_eq!(file.path, summary.files[0].path);
            assert!(file.patch.contains("diff truncated"));
        }
    }

    std::fs::write(root.join("[big].txt"), "not in original summary\n").unwrap();
    std::fs::write(root.join("later"), "later\n").unwrap();
    let count = compute_diff_view(
        root,
        "thread",
        None,
        Some(&post),
        DiffView::Count {
            after_turn_seq: Some(1),
        },
    )
    .await
    .unwrap();
    assert_eq!(count.files.len(), 2);
    assert_eq!(count.total_additions, 0);
    assert!(count.raw_diff.is_empty());
    let patch = compute_diff_view(
        root,
        "thread",
        None,
        None,
        DiffView::File {
            path: "[big].txt",
            old_path: None,
            head_ref: Some(&summary.head_ref),
        },
    )
    .await
    .unwrap();
    assert_eq!(patch.files.len(), 1);
    assert_eq!(patch.total_additions, 100_000);
    assert!(patch.raw_diff.len() <= MAX_FILE_PATCH_BYTES);
    assert!(patch.raw_diff.contains("diff truncated"));
    assert!(!patch.raw_diff.contains("not in original"));
    let rename = compute_diff_view(
        root,
        "thread",
        None,
        None,
        DiffView::File {
            path: "after.txt",
            old_path: Some("before.txt"),
            head_ref: Some(&summary.head_ref),
        },
    )
    .await
    .unwrap();
    assert_eq!(rename.files.len(), 1);
    assert_eq!(rename.files[0].status, DiffFileStatus::Renamed);
    assert!(rename.raw_diff.contains("rename from before.txt"));
    assert!(compute_diff_view(
        root,
        "thread",
        None,
        None,
        DiffView::File {
            path: "../bad",
            old_path: None,
            head_ref: Some(&summary.head_ref),
        }
    )
    .await
    .is_err());
    assert!(compute_diff_view(
        root,
        "thread",
        None,
        None,
        DiffView::File {
            path: "after.txt",
            old_path: None,
            head_ref: Some("--bad"),
        }
    )
    .await
    .is_err());
}

#[tokio::test]
async fn fast_live_diff_count_avoids_private_index_and_handles_edge_cases() {
    use ollie_workspace::{compute_diff_view, DiffView};

    // Non-git directory returns empty cleanly.
    let non_git = TempDir::new().unwrap();
    let non_git_count = compute_diff_view(
        non_git.path(),
        "thread",
        None,
        None,
        DiffView::Count {
            after_turn_seq: None,
        },
    )
    .await
    .unwrap();
    assert!(non_git_count.files.is_empty());

    let repo = TempDir::new().unwrap();
    let root = repo.path();
    init_test_repo(root).await;
    let private_index = root.join(".git/ollie-snapshot.index");

    // Unborn repo with untracked & staged files works read-only without creating private index.
    std::fs::write(root.join("first.txt"), "one\n").unwrap();
    let unborn_count = compute_diff_view(
        root,
        "thread",
        None,
        None,
        DiffView::Count {
            after_turn_seq: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(unborn_count.base_ref, "EMPTY");
    assert_eq!(unborn_count.files.len(), 1);
    assert!(!private_index.exists());
    // Explicit Some("HEAD") on unborn repo still rejects as InvalidReference.
    assert!(compute_diff_view(
        root,
        "thread",
        Some("HEAD"),
        None,
        DiffView::Count {
            after_turn_seq: None,
        },
    )
    .await
    .is_err());

    // Remove the untracked unborn test file, then commit base files.
    std::fs::remove_file(root.join("first.txt")).unwrap();
    commit_file(root, ".gitignore", "ignored.log\n", "gitignore").await;
    commit_file(root, "keep.txt", "v1\n", "keep").await;
    commit_file(root, "recreate.txt", "orig\n", "recreate").await;
    commit_file(root, "rename_src.txt", "line1\nline2\nline3\n", "rename").await;
    commit_file(root, "head_only.txt", "committed\n", "head only").await;

    // Clean repo -> 0 files, no private index created.
    let clean = compute_diff_view(
        root,
        "thread",
        None,
        None,
        DiffView::Count {
            after_turn_seq: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(clean.base_ref, "HEAD");
    assert!(clean.files.is_empty(), "files={:?}", clean.files);
    assert!(!private_index.exists());

    // Create dirty changes covering:
    // 1. Modified tracked file
    std::fs::write(root.join("keep.txt"), "v2\n").unwrap();
    // 2. Untracked nested unicode file with spaces
    std::fs::create_dir_all(root.join("nested dir")).unwrap();
    std::fs::write(root.join("nested dir/中文.txt"), "hello\n").unwrap();
    // 3. Ignored file (must NOT be counted)
    std::fs::write(root.join("ignored.log"), "skip\n").unwrap();
    // 4. Staged rename (`git mv`) -> counts as 1 file matching `diff -M`
    run_git(root, &["mv", "rename_src.txt", "rename_dst.txt"])
        .await
        .unwrap();
    // 5. Staged add then deleted in worktree (`AD`) -> net 0 change
    std::fs::write(root.join("transient.txt"), "temp\n").unwrap();
    run_git(root, &["add", "transient.txt"]).await.unwrap();
    std::fs::remove_file(root.join("transient.txt")).unwrap();
    // 6. Staged delete then recreated untracked (`D ` + `??`) -> deduplicated to 1 file
    run_git(root, &["rm", "recreate.txt"]).await.unwrap();
    std::fs::write(root.join("recreate.txt"), "replaced\n").unwrap();

    // base_ref = None -> fast path, no private index created.
    let live_none = compute_diff_view(
        root,
        "thread",
        None,
        None,
        DiffView::Count {
            after_turn_seq: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(live_none.files.len(), 4, "files={:?}", live_none.files);
    assert!(!private_index.exists());
    assert!(live_none.files.iter().all(|f| f.path != "ignored.log"));
    assert!(live_none.files.iter().all(|f| f.path != "transient.txt"));

    // base_ref = Some("main") when main == HEAD -> also takes fast read-only path!
    let live_main = compute_diff_view(
        root,
        "thread",
        Some("main"),
        None,
        DiffView::Count {
            after_turn_seq: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(live_main.files.len(), 4, "files={:?}", live_main.files);
    assert!(!private_index.exists());

    // When base_ref != HEAD (HEAD~1 lacks head_only.txt), falls back to tree diff accurately (5 files).
    let fallback = compute_diff_view(
        root,
        "thread",
        Some("HEAD~1"),
        None,
        DiffView::Count {
            after_turn_seq: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(fallback.files.len(), 5, "files={:?}", fallback.files);
    assert!(private_index.exists());
}

#[tokio::test]
async fn two_stage_diff_summary_skips_numstat_in_stage1_and_reuses_pinned_tree_in_stage2() {
    use ollie_workspace::{compute_diff_view, DiffView, MAX_FILE_PATCH_BYTES};

    let repo = TempDir::new().unwrap();
    let root = repo.path();
    init_test_repo(root).await;
    commit_file(root, "alpha.txt", "a1\na2\n", "base").await;
    commit_file(root, "beta.txt", "b1\nb2\nb3\n", "beta").await;

    std::fs::write(root.join("alpha.txt"), "a1\na2-edited\na3\n").unwrap();
    std::fs::write(root.join("beta.txt"), "b1\n").unwrap();
    std::fs::write(root.join("big.txt"), "extra long line\n".repeat(40_000)).unwrap();

    // Stage 1: include_stats=false + preview first file (or preferred path).
    let stage1 = compute_diff_view(
        root,
        "thread",
        None,
        None,
        DiffView::SummaryWithOptions {
            preview: Some(Some("big.txt")),
            include_stats: false,
            head_ref: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(stage1.files.len(), 3);
    assert_eq!(stage1.total_additions, 0);
    assert_eq!(stage1.total_deletions, 0);
    assert!(stage1
        .files
        .iter()
        .all(|f| f.additions == 0 && f.deletions == 0));
    assert!(stage1.raw_diff.is_empty());
    assert_eq!(stage1.head_ref.len(), 40);
    let previewed: Vec<_> = stage1
        .files
        .iter()
        .filter(|f| !f.patch.is_empty())
        .collect();
    assert_eq!(previewed.len(), 1);
    assert_eq!(previewed[0].path, "big.txt");
    assert!(previewed[0].patch.len() <= MAX_FILE_PATCH_BYTES);
    assert!(previewed[0].patch.contains("diff truncated"));

    // Mutate working tree AFTER Stage 1 so Stage 2 proves it reused the pinned tree OID
    // rather than re-running `add -A + write-tree`.
    std::fs::write(root.join("after_stage1.txt"), "brand new\n").unwrap();
    std::fs::write(root.join("alpha.txt"), "completely overwritten\n").unwrap();

    // Stage 2: include_stats=true with pinned head_ref from Stage 1 and no preview.
    let stage2 = compute_diff_view(
        root,
        "thread",
        None,
        None,
        DiffView::SummaryWithOptions {
            preview: None,
            include_stats: true,
            head_ref: Some(&stage1.head_ref),
        },
    )
    .await
    .unwrap();
    assert_eq!(stage2.head_ref, stage1.head_ref);
    assert_eq!(stage2.files.len(), 3);
    assert!(stage2.files.iter().all(|f| f.path != "after_stage1.txt"));
    assert!(stage2.files.iter().all(|f| f.patch.is_empty()));
    let alpha = stage2.files.iter().find(|f| f.path == "alpha.txt").unwrap();
    assert_eq!(alpha.additions, 2);
    assert_eq!(alpha.deletions, 1);
    let beta = stage2.files.iter().find(|f| f.path == "beta.txt").unwrap();
    assert_eq!(beta.additions, 0);
    assert_eq!(beta.deletions, 2);
    let big = stage2.files.iter().find(|f| f.path == "big.txt").unwrap();
    assert_eq!(big.additions, 40_000);
    assert_eq!(big.deletions, 0);
    assert_eq!(stage2.total_additions, 40_002);
    assert_eq!(stage2.total_deletions, 3);

    // Invalid pinned head_ref must be rejected.
    assert!(compute_diff_view(
        root,
        "thread",
        None,
        None,
        DiffView::SummaryWithOptions {
            preview: None,
            include_stats: true,
            head_ref: Some("--bad"),
        },
    )
    .await
    .is_err());
}

#[tokio::test]
async fn collapsed_rev_parse_handles_detached_head_git_dir_and_symlink_guards() {
    let repo = TempDir::new().unwrap();
    let root = repo.path();
    init_test_repo(root).await;
    let sha = commit_file(root, "a.txt", "hello\n", "init").await;

    // Inside `.git` is not inside work tree.
    assert!(!is_git_repo(root.join(".git")).await);
    assert_eq!(current_branch(root.join(".git")).await.unwrap(), None);
    assert_eq!(current_head_sha(root.join(".git")).await.unwrap(), None);

    // Detached HEAD: current_branch is None, current_head_sha still returns SHA.
    run_git(root, &["checkout", "--detach", "HEAD"])
        .await
        .unwrap();
    assert_eq!(current_branch(root).await.unwrap(), None);
    assert_eq!(
        current_head_sha(root).await.unwrap().as_deref(),
        Some(sha.as_str())
    );

    // Symlink guard on private snapshot index still refuses symlinks.
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(root.join("a.txt"), root.join(".git/ollie-snapshot.index"))
            .unwrap();
        let err = capture_snapshot(root, "symlink-thread", 1, SnapshotPhase::Pre)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("symlink"), "unexpected err: {err}");
    }
}

#[tokio::test]
async fn worktree_registration_must_match_both_path_and_thread_branch() {
    let repo = TempDir::new().unwrap();
    let wts = TempDir::new().unwrap();
    let root = repo.path();
    init_test_repo(root).await;
    commit_file(root, "base", "base", "initial").await;
    let branch = WorktreeEngine::thread_branch("thread");
    let moved = wts.path().join("user-worktree");
    run_git(
        root,
        &[
            "worktree",
            "add",
            "-b",
            &branch,
            moved.to_str().unwrap(),
            "main",
        ],
    )
    .await
    .unwrap();
    let prepare = || {
        WorktreeEngine::ensure_thread_worktree(
            root,
            wts.path(),
            "project",
            "thread",
            WorktreePolicy::IsolatedWorktree,
            Some("main"),
        )
    };
    assert!(prepare().await.is_err(), "same branch at unexpected path");
    let expected = wts.path().join("project").join("thread");
    std::fs::create_dir_all(expected.parent().unwrap()).unwrap();
    run_git(
        root,
        &[
            "worktree",
            "add",
            "-b",
            "user-branch",
            expected.to_str().unwrap(),
            "main",
        ],
    )
    .await
    .unwrap();
    std::fs::write(expected.join("user-file"), "keep").unwrap();
    run_git(&moved, &["checkout", "-b", "another-user-branch"])
        .await
        .unwrap();
    assert!(prepare().await.is_err(), "unexpected branch at same path");
    assert!(
        WorktreeEngine::remove_thread_worktree(root, &expected, Some(&branch))
            .await
            .is_err()
    );
    assert_eq!(
        std::fs::read_to_string(expected.join("user-file")).unwrap(),
        "keep"
    );
}

/// Optional reproducible local benchmark. Compare the same snapshot pipeline
/// with and without a populated private index against an already-warm object DB.
/// cargo test -p ollie-workspace snapshot_benchmark -- --ignored --nocapture
#[tokio::test]
#[ignore = "creates a 10,000-file repository"]
async fn snapshot_benchmark() {
    use ollie_workspace::{compute_diff_view, DiffView};
    use std::time::Instant;
    let repo = TempDir::new().unwrap();
    let root = repo.path();
    init_test_repo(root).await;
    for folder in 0..100 {
        let dir = root.join(folder.to_string());
        std::fs::create_dir(&dir).unwrap();
        for i in 0..100 {
            let data = format!(
                "const id = {folder:02}{i:02};\n{}",
                "// filler\n".repeat(410)
            );
            std::fs::write(dir.join(format!("{i}.ts")), &data[..4096]).unwrap();
        }
    }
    let capture = |seq| capture_snapshot(root, "bench", seq, SnapshotPhase::Post);
    let base = capture(1).await.unwrap().unwrap();
    let cache = root.join(".git/ollie-snapshot.index");
    let mut timings = [vec![], vec![], vec![]];
    for round in 0..7 {
        std::fs::write(
            root.join(format!("0/{round}.ts")),
            format!("updated {round}\n"),
        )
        .unwrap();
        let mut refs = vec![];
        for step in 0..2 {
            let fresh = (round + step) % 2 == 0;
            if fresh {
                std::fs::remove_file(&cache).unwrap();
            }
            let start = Instant::now();
            refs.push(capture(2 + round * 2 + step).await.unwrap().unwrap());
            timings[usize::from(!fresh)].push(start.elapsed());
        }
        run_git(root, &["diff", "--quiet", &refs[0], &refs[1]])
            .await
            .unwrap();
        let start = Instant::now();
        let count = compute_diff_view(
            root,
            "bench",
            Some(&base),
            Some(&refs[0]),
            DiffView::Count {
                after_turn_seq: None,
            },
        )
        .await
        .unwrap()
        .files
        .len();
        assert_eq!(count, round as usize + 1);
        timings[2].push(start.elapsed());
    }
    for (key, mut samples) in ["fresh", "cached", "post-count"].into_iter().zip(timings) {
        samples.sort();
        eprintln!("{key} median {:?}", samples[3]);
    }
}

#[tokio::test]
async fn exported_patch_restores_binary_and_unmerged_work_without_touching_index() {
    let repo = TempDir::new().unwrap();
    let root = repo.path();
    init_test_repo(root).await;
    commit_file(root, ".gitignore", "local-only\n", "base").await;
    run_git(root, &["switch", "-c", "feature"]).await.unwrap();
    commit_file(root, "source", "committed\n", "feature change").await;
    run_git(root, &["switch", "main"]).await.unwrap();
    commit_file(root, "independent", "on target\n", "target change").await;
    run_git(root, &["switch", "feature"]).await.unwrap();
    std::fs::write(root.join("source"), "staged\n").unwrap();
    run_git(root, &["add", "source"]).await.unwrap();
    std::fs::write(root.join("source"), "final\n").unwrap();
    std::fs::write(root.join("new file.bin"), [0, 255, 0, 64]).unwrap();
    std::fs::write(root.join("local-only"), "private").unwrap();

    let patch = tempfile::NamedTempFile::new().unwrap();
    ollie_workspace::git::write_worktree_patch(root, "main", patch.reopen().unwrap())
        .await
        .unwrap();
    assert_eq!(
        run_git(root, &["show", ":source"]).await.unwrap().stdout,
        "staged\n"
    );
    let restored = TempDir::new().unwrap();
    run_git(
        root,
        &[
            "worktree",
            "add",
            "--detach",
            restored.path().to_str().unwrap(),
            "main",
        ],
    )
    .await
    .unwrap();
    run_git(restored.path(), &["apply", patch.path().to_str().unwrap()])
        .await
        .unwrap();
    let read = |name| std::fs::read(restored.path().join(name)).unwrap();
    assert_eq!(read("source"), b"final\n");
    assert_eq!(read("new file.bin"), [0, 255, 0, 64]);
    assert_eq!(read("independent"), b"on target\n");
    assert!(!restored.path().join("local-only").exists());
}

#[tokio::test]
async fn landing_all_preserves_an_intermediate_staged_version() {
    let dir = TempDir::new().unwrap();
    let base = TempDir::new().unwrap();
    let repo = dir.path();
    init_test_repo(repo).await;
    let original = commit_file(repo, "file", "base\n", "initial").await;
    let ws = WorktreeEngine::ensure_thread_worktree(
        repo,
        base.path(),
        "proj",
        "staging",
        WorktreePolicy::IsolatedWorktree,
        Some("main"),
    )
    .await
    .unwrap();
    let wt = ws.workspace_path.as_path();
    tokio::fs::write(wt.join("file"), "index only\n")
        .await
        .unwrap();
    run_git(wt, &["add", "file"]).await.unwrap();
    tokio::fs::write(wt.join("file"), "disk\n").await.unwrap();
    let preview = preview_land_worktree(repo, wt, "staging", "main")
        .await
        .unwrap();
    assert!(preview.preserve_source);
    ollie_workspace::land_worktree(repo, wt, "staging", &approve(&preview, None))
        .await
        .unwrap();
    assert_eq!(
        run_git(wt, &["show", ":file"]).await.unwrap().stdout,
        "index only\n"
    );
    assert_eq!(current_head_sha(wt).await.unwrap().unwrap(), original);
    assert_eq!(
        tokio::fs::read_to_string(repo.join("file")).await.unwrap(),
        "disk\n"
    );
}

#[tokio::test]
async fn deletion_protects_staged_ignored_unmerged_and_retained_worktrees() {
    let repo = TempDir::new().unwrap();
    let base = TempDir::new().unwrap();
    let root = repo.path();
    init_test_repo(root).await;
    commit_file(root, ".gitignore", "local.ini\n", "init").await;
    let ws = WorktreeEngine::ensure_thread_worktree(
        root,
        base.path(),
        "project",
        "thread",
        WorktreePolicy::IsolatedWorktree,
        Some("main"),
    )
    .await
    .unwrap();
    let path = ws.workspace_path.as_path();
    let branch = ws.branch.as_deref().unwrap();
    let check = || WorktreeEngine::inspect_thread_worktree(root, path, branch, Some("main"));
    let remove = || WorktreeEngine::remove_thread_worktree(root, path, Some(branch));
    assert!(!check().await.unwrap().dirty);
    run_git(root, &["worktree", "lock", path.to_str().unwrap()])
        .await
        .unwrap();
    assert!(check().await.is_err());
    run_git(root, &["worktree", "unlock", path.to_str().unwrap()])
        .await
        .unwrap();
    std::fs::write(path.join("local.ini"), "settings").unwrap();
    assert!(check().await.unwrap().dirty);
    assert!(remove().await.is_err());
    std::fs::remove_file(path.join("local.ini")).unwrap();
    std::fs::write(path.join("draft.txt"), "one").unwrap();
    run_git(path, &["add", "draft.txt"]).await.unwrap();
    assert!(check().await.unwrap().dirty);
    assert!(remove().await.is_err());
    run_git(path, &["commit", "-m", "unmerged"]).await.unwrap();
    assert!(check().await.unwrap().unmerged);
    assert!(remove().await.is_err());
    let gc = || WorktreeEngine::gc_orphaned_worktrees(root, &[]);
    assert!(gc().await.unwrap().removed_worktrees.is_empty());
    run_git(root, &["merge", "--ff-only", branch])
        .await
        .unwrap();
    assert!(!check().await.unwrap().unmerged);
    WorktreeEngine::retain_thread_worktree(base.path(), "project", "thread").unwrap();
    run_git(root, &["branch", "ollie/orphan"]).await.unwrap();
    let report = gc().await.unwrap();
    assert!(report.removed_worktrees.is_empty());
    assert!(report.deleted_branches.is_empty());
    assert!(remove().await.is_err());
    assert_eq!(
        std::fs::read_to_string(path.join("draft.txt")).unwrap(),
        "one"
    );
    assert!(
        WorktreeEngine::inspect_thread_worktree(root, path, branch, Some("missing"))
            .await
            .is_err()
    );
}

#[tokio::test]
async fn deletion_and_gc_keep_edits_hidden_by_git_index_flags() {
    let repo = TempDir::new().unwrap();
    let root = repo.path();
    let base = TempDir::new().unwrap();
    init_test_repo(root).await;
    commit_file(root, "settings", "initial\n", "base").await;
    for (id, flag) in [("assume", "--assume-unchanged"), ("skip", "--skip-worktree")] {
        let ws = WorktreeEngine::ensure_thread_worktree(
            root,
            base.path(),
            "project",
            id,
            WorktreePolicy::IsolatedWorktree,
            Some("main"),
        )
        .await
        .unwrap();
        let wt = ws.workspace_path.as_path();
        let branch = ws.branch.as_deref().unwrap();
        run_git(wt, &["update-index", flag, "settings"]).await.unwrap();
        std::fs::write(wt.join("settings"), "private edit\n").unwrap();
        assert!(WorktreeEngine::inspect_thread_worktree(root, wt, branch, Some("main"))
            .await
            .is_err());
        assert!(WorktreeEngine::remove_thread_worktree(root, wt, Some(branch))
            .await
            .is_err());
        let report = WorktreeEngine::gc_orphaned_worktrees(root, &[]).await.unwrap();
        assert!(report.removed_worktrees.is_empty());
        assert_eq!(std::fs::read_to_string(wt.join("settings")).unwrap(), "private edit\n");
    }
}

#[tokio::test]
async fn cleanup_rechecks_the_project_branch_even_when_main_exists() {
    let repo = TempDir::new().unwrap();
    let root = repo.path();
    let base = TempDir::new().unwrap();
    init_test_repo(root).await;
    commit_file(root, "file", "base\n", "base").await;
    run_git(root, &["switch", "-c", "develop"]).await.unwrap();
    commit_file(root, "file", "new\n", "develop only").await;
    let ws = WorktreeEngine::ensure_thread_worktree(
        root,
        base.path(),
        "project",
        "branch",
        WorktreePolicy::IsolatedWorktree,
        Some("develop"),
    )
    .await
    .unwrap();
    let wt = ws.workspace_path.as_path();
    let branch = ws.branch.as_deref().unwrap();
    let check = |target| WorktreeEngine::inspect_thread_worktree(root, wt, branch, Some(target));
    assert!(check("main").await.unwrap().unmerged);
    assert!(!check("develop").await.unwrap().unmerged);
    WorktreeEngine::remove_thread_worktree_against(root, wt, Some(branch), Some("develop"))
        .await
        .unwrap();
    assert!(!wt.exists());
}

#[tokio::test]
async fn landing_and_export_include_gitlinks_despite_ignore_submodules_config() {
    let repo = TempDir::new().unwrap();
    let root = repo.path();
    let base = TempDir::new().unwrap();
    init_test_repo(root).await;
    commit_file(root, "file", "base\n", "base").await;
    let ws = WorktreeEngine::ensure_thread_worktree(
        root,
        base.path(),
        "project",
        "gitlink",
        WorktreePolicy::IsolatedWorktree,
        Some("main"),
    )
    .await
    .unwrap();
    let wt = ws.workspace_path.as_path();
    let nested = wt.join("vendor");
    std::fs::create_dir(&nested).unwrap();
    init_test_repo(&nested).await;
    let oid = commit_file(&nested, "lib", "vendor\n", "library").await;
    run_git(wt, &["update-index", "--add", "--cacheinfo", "160000", &oid, "vendor"])
        .await
        .unwrap();
    commit_file(wt, "file", "changed\n", "new library and plain file").await;
    run_git(root, &["config", "diff.ignoreSubmodules", "all"]).await.unwrap();
    let preview = preview_land_worktree(root, wt, "gitlink", "main").await.unwrap();
    assert_eq!(preview.diff.files.len(), 2);
    let patch = tempfile::NamedTempFile::new().unwrap();
    ollie_workspace::git::write_worktree_patch(wt, "main", patch.reopen().unwrap())
        .await
        .unwrap();
    assert!(std::fs::read_to_string(patch.path()).unwrap().contains(&oid));
    let mut request = approve(&preview, None);
    request.selected_paths = vec!["file".into()];
    ollie_workspace::land_worktree(root, wt, "gitlink", &request).await.unwrap();
    assert!(run_git(root, &["ls-tree", "HEAD", "vendor"]).await.unwrap().stdout.is_empty());
    assert_eq!(std::fs::read_to_string(root.join("file")).unwrap(), "changed\n");
}

#[tokio::test]
async fn landing_check_uses_the_exact_selected_merge_in_a_disposable_repository() {
    use ollie_workspace::{git::current_workspace_tree, prepare_landing_check};
    let project = TempDir::new().unwrap();
    let base = TempDir::new().unwrap();
    let repo = project.path();
    init_test_repo(repo).await;
    commit_file(repo, "old", "old\n", "base").await;
    let ws = WorktreeEngine::ensure_thread_worktree(
        repo,
        base.path(),
        "project",
        "verify",
        WorktreePolicy::IsolatedWorktree,
        Some("main"),
    )
    .await
    .unwrap();
    let wt = ws.workspace_path.as_path();
    let source = commit_file(wt, "omitted", "skip", "thread").await;
    run_git(wt, &["mv", "old", "renamed [1]"]).await.unwrap();
    tokio::fs::write(wt.join("added"), "include").await.unwrap();
    let index = run_git(wt, &["write-tree"]).await.unwrap().stdout;
    let stale = preview_land_worktree(repo, wt, "verify", "main")
        .await
        .unwrap();
    let target = commit_file(repo, "upstream", "target", "advance").await;
    assert!(
        prepare_landing_check(repo, wt, "verify", &approve(&stale, None))
            .await
            .is_err()
    );
    let preview = preview_land_worktree(repo, wt, "verify", "main")
        .await
        .unwrap();
    let mut request = approve(&preview, None);
    let full = prepare_landing_check(repo, wt, "verify", &request)
        .await
        .unwrap();
    assert_eq!(full.tree, preview.diff.head_ref);
    assert!(full.path().join("omitted").exists());
    full.close().unwrap();
    for paths in [
        vec![],
        vec!["bogus".into()],
        vec!["added".into(), "added".into()],
    ] {
        request.selected_paths = paths;
        assert!(prepare_landing_check(repo, wt, "verify", &request)
            .await
            .is_err());
    }
    request.selected_paths = vec!["renamed [1]".into(), "added".into()];
    let check = prepare_landing_check(repo, wt, "verify", &request)
        .await
        .unwrap();
    let dir = check.path().to_owned();
    assert_eq!(check.selected_indices, vec![0, 2]);
    assert_eq!(
        current_workspace_tree(&dir).await.unwrap().as_deref(),
        Some(check.tree.as_str())
    );
    assert_eq!(
        tokio::fs::read_to_string(dir.join("upstream"))
            .await
            .unwrap(),
        "target"
    );
    assert_eq!(
        tokio::fs::read_to_string(dir.join("added")).await.unwrap(),
        "include"
    );
    assert!(dir.join("renamed [1]").exists());
    assert!(!dir.join("old").exists() && !dir.join("omitted").exists());
    assert!(run_git(&dir, &["remote"]).await.unwrap().stdout.is_empty());
    run_git(&dir, &["branch", "main"]).await.unwrap();
    run_git(&dir, &["reset", "--hard", "HEAD^"]).await.unwrap();
    assert_eq!(current_head_sha(repo).await.unwrap().unwrap(), target);
    assert_eq!(current_head_sha(wt).await.unwrap().unwrap(), source);
    assert_eq!(run_git(wt, &["write-tree"]).await.unwrap().stdout, index);
    assert_eq!(WorktreeEngine::list_worktrees(repo).await.unwrap().len(), 2);
    let expected = check.tree.clone();
    drop(check);
    assert!(!dir.exists());
    ollie_workspace::land_worktree(repo, wt, "verify", &request)
        .await
        .unwrap();
    assert_eq!(current_workspace_tree(repo).await.unwrap(), Some(expected));
}

#[tokio::test]
async fn recovery_rejects_changed_target_and_keeps_rescues_after_snapshot_cleanup() {
    use ollie_workspace::recovery::list_rescues;
    use ollie_workspace::snapshot::review_recovery;
    let repo = TempDir::new().unwrap();
    let root = repo.path();
    init_test_repo(root).await;
    let base = commit_file(root, "tracked", "base", "base").await;
    let target = capture_snapshot(root, "thread", 1, SnapshotPhase::Pre)
        .await
        .unwrap()
        .unwrap();
    std::fs::write(root.join("tracked"), "writer").unwrap();
    let latest = capture_snapshot(root, "thread", 1, SnapshotPhase::Post)
        .await
        .unwrap()
        .unwrap();
    let plan = review_recovery(root, &target, Some(&latest), false, None)
        .await
        .unwrap();
    run_git(root, &["update-ref", &target, &latest])
        .await
        .unwrap();
    // The new target happens to match the current files. Never accept the
    // stale preview, even when the checkout itself would now do nothing.
    assert!(
        review_recovery(root, &target, Some(&latest), false, Some(&plan.trees))
            .await
            .is_err()
    );
    assert!(list_rescues(root).await.unwrap().is_empty());
    run_git(root, &["update-ref", &target, &base])
        .await
        .unwrap();
    review_recovery(root, &target, Some(&latest), false, Some(&plan.trees))
        .await
        .unwrap();
    delete_thread_snapshots(root, "thread").await.unwrap();
    let rescue = list_rescues(root).await.unwrap().pop().unwrap();
    let reference = format!("refs/ollie/rescue/{}", rescue.commit);
    let plan = review_recovery(root, &reference, Some(&latest), false, None)
        .await
        .unwrap();
    assert!(plan.trees.latest.is_none());
    run_git(root, &["update-ref", &reference, &base])
        .await
        .unwrap();
    assert!(list_rescues(root).await.unwrap().is_empty());
    assert!(
        review_recovery(root, &reference, None, false, Some(&plan.trees))
            .await
            .is_err()
    );
    assert_eq!(
        std::fs::read_to_string(root.join("tracked")).unwrap(),
        "base"
    );
}

#[tokio::test]
async fn list_branches_and_push_branch_to_local_bare_remote() {
    let tmp = TempDir::new().unwrap();
    let remote_dir = tmp.path().join("remote.git");
    std::fs::create_dir_all(&remote_dir).unwrap();
    run_git(&remote_dir, &["init", "--bare"]).await.unwrap();

    let repo_dir = tmp.path().join("repo");
    std::fs::create_dir_all(&repo_dir).unwrap();
    run_git(&repo_dir, &["init", "-b", "main"]).await.unwrap();
    run_git(&repo_dir, &["config", "user.name", "Test"]).await.unwrap();
    run_git(&repo_dir, &["config", "user.email", "test@example.com"])
        .await
        .unwrap();
    std::fs::write(repo_dir.join("hello.txt"), "v1\n").unwrap();
    run_git(&repo_dir, &["add", "."]).await.unwrap();
    run_git(&repo_dir, &["commit", "-m", "initial"]).await.unwrap();
    run_git(&repo_dir, &["branch", "feature-demo"]).await.unwrap();
    run_git(
        &repo_dir,
        &["remote", "add", "origin", remote_dir.to_str().unwrap()],
    )
    .await
    .unwrap();

    let info = ollie_workspace::list_branches(&repo_dir).await.unwrap();
    assert_eq!(info.current.as_deref(), Some("main"));
    assert!(info.branches.contains(&"main".to_string()));
    assert!(info.branches.contains(&"feature-demo".to_string()));
    assert_eq!(info.remotes, vec!["origin".to_string()]);

    let pushed = ollie_workspace::push_branch(&repo_dir, "main", "origin")
        .await
        .unwrap();
    assert_eq!(pushed.remote, "origin");
    assert_eq!(pushed.branch, "main");
    let remote_refs = run_git(&remote_dir, &["branch", "--list", "main"])
        .await
        .unwrap();
    assert!(remote_refs.stdout.contains("main"));

    assert!(ollie_workspace::push_branch(&repo_dir, "--force", "origin")
        .await
        .is_err());
    assert!(ollie_workspace::push_branch(&repo_dir, "missing", "origin")
        .await
        .is_err());
}
