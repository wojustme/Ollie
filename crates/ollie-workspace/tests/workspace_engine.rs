use ollie_core::{DiffFileStatus, WorktreePolicy};
use ollie_workspace::{
    capture_snapshot, compute_diff, current_branch, current_head_sha, delete_thread_snapshots,
    detect_default_branch, git_version, is_git_repo, land_worktree, revert_to_snapshot, run_git,
    run_git_allow_failure, snapshot_ref_name, SnapshotPhase, WorktreeEngine, WorkspaceError,
    MAX_PATCH_LINE_BYTES,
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
    assert!(ws1
        .branch
        .as_deref()
        .unwrap()
        .starts_with("ollie/"));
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
    assert_eq!(tokio::fs::read_to_string(&marker).await.unwrap(), "persisted");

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

    // Explicitly remove ws1 and verify both directory and `ollie/*` branch are cleaned up.
    WorktreeEngine::remove_thread_worktree(repo.path(), &ws1.workspace_path, ws1.branch.as_deref())
        .await
        .unwrap();
    assert!(!ws1.workspace_path.exists());
    let branch_ref = format!("refs/heads/{}", ws1.branch.unwrap());
    let check = run_git_allow_failure(repo.path(), &["show-ref", "--verify", "--quiet", &branch_ref])
        .await
        .unwrap();
    assert!(!check.success, "ollie branch should be deleted after cleanup");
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
        &["worktree", "add", "-b", "feature/manual", &user_wt_str, "main"],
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
            &["show-ref", "--verify", "--quiet", "refs/heads/feature/manual"]
        )
        .await
        .unwrap()
        .success
    );
}

