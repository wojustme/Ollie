import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { DEFAULT_MAX_RECOVERY_AGE_MS, LocalGitWorkspaceEngine } from "../src/index.ts";

const execFileAsync = promisify(execFile);

async function initTempGitRepo(prefix: string): Promise<{ rootDir: string; repoDir: string }> {
  const rootDir = await mkdtemp(join(tmpdir(), prefix));
  const repoDir = join(rootDir, "repo");
  await mkdir(repoDir, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.email", "test@ollie.local"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.name", "Ollie Test"], { cwd: repoDir });
  await writeFile(join(repoDir, "README.md"), "# Ollie Repo\n", "utf8");
  await execFileAsync("git", ["add", "README.md"], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "initial commit"], { cwd: repoDir });
  return { rootDir, repoDir };
}

test("removeIsolatedWorktree cleanly removes dirty worktree, prunes metadata, deletes ollie/* branch, and protects non-ollie branches", async () => {
  const { rootDir, repoDir } = await initTempGitRepo("ollie-wt-remove-");
  const engine = new LocalGitWorkspaceEngine();

  try {
    // Create a user branch that must never be deleted by removeIsolatedWorktree
    await execFileAsync("git", ["branch", "feature/keep-me"], { cwd: repoDir });

    const wtPath = join(rootDir, "worktrees", "th-1");
    await mkdir(join(rootDir, "worktrees"), { recursive: true });
    await engine.createIsolatedWorktree({
      repoRootPath: repoDir,
      worktreePath: wtPath,
      branchName: "ollie/th-1",
    });

    // Dirty the worktree with modified & untracked files
    await writeFile(join(wtPath, "README.md"), "# Modified in worktree\n", "utf8");
    await writeFile(join(wtPath, "untracked.txt"), "temp file\n", "utf8");

    // Safety guard: refuse to remove repoRootPath itself or its parent
    await assert.rejects(() =>
      engine.removeIsolatedWorktree({
        repoRootPath: repoDir,
        worktreePath: repoDir,
        branchName: "ollie/th-1",
      }),
    );
    await assert.rejects(() =>
      engine.removeIsolatedWorktree({
        repoRootPath: repoDir,
        worktreePath: rootDir,
        branchName: "ollie/th-1",
      }),
    );

    const res = await engine.removeIsolatedWorktree({
      repoRootPath: repoDir,
      worktreePath: wtPath,
      branchName: "ollie/th-1",
    });
    assert.equal(res.worktreeRemoved, true);
    assert.equal(res.branchDeleted, true);

    await assert.rejects(() => access(wtPath), "worktree directory must be removed");

    const { stdout: wtList } = await execFileAsync("git", ["worktree", "list", "--porcelain"], {
      cwd: repoDir,
    });
    assert.equal(wtList.includes(wtPath), false);

    const { stdout: branches } = await execFileAsync("git", ["branch", "--list"], { cwd: repoDir });
    assert.equal(branches.includes("ollie/th-1"), false);
    assert.equal(branches.includes("feature/keep-me"), true);
    assert.equal(branches.includes("main"), true);

    // Passing a non-ollie branch name must NEVER delete the user branch
    const wtPath2 = join(rootDir, "worktrees", "th-2");
    await engine.createIsolatedWorktree({
      repoRootPath: repoDir,
      worktreePath: wtPath2,
      branchName: "ollie/th-2",
    });
    const resNonOllie = await engine.removeIsolatedWorktree({
      repoRootPath: repoDir,
      worktreePath: wtPath2,
      branchName: "feature/keep-me",
    });
    assert.equal(resNonOllie.worktreeRemoved, true);
    assert.equal(resNonOllie.branchDeleted, false);

    const { stdout: branchesAfter } = await execFileAsync("git", ["branch", "--list"], {
      cwd: repoDir,
    });
    assert.equal(branchesAfter.includes("feature/keep-me"), true);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("removeIsolatedWorktree handles stale/pre-deleted worktree directories and is idempotent", async () => {
  const { rootDir, repoDir } = await initTempGitRepo("ollie-wt-stale-");
  const engine = new LocalGitWorkspaceEngine();

  try {
    const wtPath = join(rootDir, "worktrees", "th-stale");
    await mkdir(join(rootDir, "worktrees"), { recursive: true });
    await engine.createIsolatedWorktree({
      repoRootPath: repoDir,
      worktreePath: wtPath,
      branchName: "ollie/th-stale",
    });

    // Simulate external deletion of the worktree directory while git still tracks it as prunable
    await rm(wtPath, { recursive: true, force: true });

    const res1 = await engine.removeIsolatedWorktree({
      repoRootPath: repoDir,
      worktreePath: wtPath,
      branchName: "ollie/th-stale",
    });
    assert.equal(res1.branchDeleted, true);

    const { stdout: wtList } = await execFileAsync("git", ["worktree", "list", "--porcelain"], {
      cwd: repoDir,
    });
    assert.equal(wtList.includes("th-stale"), false);

    // Also cleans up an unregistered leftover stale directory
    await mkdir(wtPath, { recursive: true });
    await writeFile(join(wtPath, "leftover.txt"), "stale", "utf8");
    const res2 = await engine.removeIsolatedWorktree({
      repoRootPath: repoDir,
      worktreePath: wtPath,
      branchName: "ollie/th-stale",
    });
    assert.equal(res2.worktreeRemoved, true);
    assert.equal(res2.branchDeleted, false);
    await assert.rejects(() => access(wtPath));
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("listHiddenRefs and pruneOrphanHiddenRefs prune only orphan thread refs and expired recovery refs while preserving active and normal git refs", async () => {
  const { rootDir, repoDir } = await initTempGitRepo("ollie-refs-gc-");
  const engine = new LocalGitWorkspaceEngine();

  try {
    // Create normal user branch, tag, and custom non-ollie ref
    await execFileAsync("git", ["branch", "feature/user-work"], { cwd: repoDir });
    await execFileAsync("git", ["tag", "v1.0.0"], { cwd: repoDir });
    const headSha = (await engine.getHeadCommitSha(repoDir))!;
    await execFileAsync("git", ["update-ref", "refs/custom/keep", headSha], { cwd: repoDir });

    // Create hidden snapshots for active & orphaned threads
    const activePre = await engine.captureHiddenSnapshot({
      workspacePath: repoDir,
      threadId: "th_active_1",
      turnSeq: 1,
      phase: "pre",
    });
    const activePost = await engine.captureHiddenSnapshot({
      workspacePath: repoDir,
      threadId: "th_active_1",
      turnSeq: 1,
      phase: "post",
    });
    const orphan1 = await engine.captureHiddenSnapshot({
      workspacePath: repoDir,
      threadId: "th_orphan_1",
      turnSeq: 1,
      phase: "pre",
    });
    const orphan2 = await engine.captureHiddenSnapshot({
      workspacePath: repoDir,
      threadId: "th_orphan_2",
      turnSeq: 2,
      phase: "post",
    });

    // Create one expired recovery ref (10 days old tag) and one fresh recovery ref
    const nowMs = Date.now();
    const expiredTag = String(nowMs - (DEFAULT_MAX_RECOVERY_AGE_MS + 3 * 24 * 60 * 60 * 1000));
    const freshTag = String(nowMs - 60_000);

    const rbExpired = await engine.rollbackToRef({
      workspacePath: repoDir,
      targetRef: activePre.refName,
      recoveryTag: expiredTag,
    });
    const rbFresh = await engine.rollbackToRef({
      workspacePath: repoDir,
      targetRef: activePre.refName,
      recoveryTag: freshTag,
    });

    // listHiddenRefs must reject prefixes outside refs/ollie/
    await assert.rejects(() => engine.listHiddenRefs(repoDir, "refs/heads/"));
    await assert.rejects(() => engine.listHiddenRefs(repoDir, "refs/"));

    const allHidden = await engine.listHiddenRefs(repoDir);
    assert.equal(allHidden.length, 6);
    const threadRefs = await engine.listHiddenRefs(repoDir, "refs/ollie/threads/");
    assert.equal(threadRefs.length, 4);
    const recoveryRefs = await engine.listHiddenRefs(repoDir, "refs/ollie/recovery/");
    assert.equal(recoveryRefs.length, 2);

    // Prune orphans + expired recovery refs
    const pruneResult = await engine.pruneOrphanHiddenRefs({
      workspacePath: repoDir,
      activeThreadIds: ["th_active_1"],
      maxRecoveryAgeMs: DEFAULT_MAX_RECOVERY_AGE_MS,
      nowMs,
    });

    assert.deepEqual(
      [...pruneResult.deletedRefs].sort(),
      [orphan1.refName, orphan2.refName, rbExpired.recoveryRef].sort(),
    );
    assert.deepEqual(
      [...pruneResult.preservedRefs].sort(),
      [activePre.refName, activePost.refName, rbFresh.recoveryRef].sort(),
    );

    // Remaining hidden refs match preserved list exactly
    const remainingHidden = await engine.listHiddenRefs(repoDir);
    assert.deepEqual(
      remainingHidden.map((r) => r.refName).sort(),
      [activePre.refName, activePost.refName, rbFresh.recoveryRef].sort(),
    );

    // Normal user refs (main, feature/user-work, v1.0.0, refs/custom/keep) are completely untouched
    const { stdout: allRefs } = await execFileAsync(
      "git",
      ["for-each-ref", "--format=%(refname)"],
      { cwd: repoDir },
    );
    const refSet = new Set(allRefs.trim().split("\n"));
    assert.equal(refSet.has("refs/heads/main"), true);
    assert.equal(refSet.has("refs/heads/feature/user-work"), true);
    assert.equal(refSet.has("refs/tags/v1.0.0"), true);
    assert.equal(refSet.has("refs/custom/keep"), true);

    // Prune again with custom future nowMs -> fresh recovery ref now expires too
    const pruneLater = await engine.pruneOrphanHiddenRefs({
      workspacePath: repoDir,
      activeThreadIds: ["th_active_1"],
      maxRecoveryAgeMs: DEFAULT_MAX_RECOVERY_AGE_MS,
      nowMs: nowMs + DEFAULT_MAX_RECOVERY_AGE_MS + 1000,
    });
    assert.deepEqual(pruneLater.deletedRefs, [rbFresh.recoveryRef]);
    assert.deepEqual(
      [...pruneLater.preservedRefs].sort(),
      [activePre.refName, activePost.refName].sort(),
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
