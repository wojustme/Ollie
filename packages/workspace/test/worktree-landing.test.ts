import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LocalGitWorkspaceEngine } from "../src/index.ts";

function initTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ollie-wt-land-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Ollie Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "ollie@example.com"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "app.ts"), "export const version = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
  return dir;
}

test("LocalGitWorkspaceEngine supports getWorktreeStatus, applyWorktreeToMain, commitWorktreeChanges, mergeWorktreeBranch, and revertFileToRef", async () => {
  const repoDir = initTempGitRepo();
  const wtParent = mkdtempSync(join(tmpdir(), "ollie-wt-dir-"));
  const wtPath = join(wtParent, "th-land");
  const engine = new LocalGitWorkspaceEngine();

  try {
    const { headCommitSha: baseSha } = await engine.createIsolatedWorktree({
      repoRootPath: repoDir,
      worktreePath: wtPath,
      branchName: "ollie/th-land",
    });

    // Capture pre snapshot in worktree
    const preSnap = await engine.captureHiddenSnapshot({
      workspacePath: wtPath,
      threadId: "th_land",
      turnSeq: 1,
      phase: "pre",
    });

    // Modify tracked file & add brand new untracked file in isolated worktree
    writeFileSync(join(wtPath, "app.ts"), "export const version = 2;\n", "utf8");
    writeFileSync(join(wtPath, "feature.ts"), "export const feature = 'ready';\n", "utf8");

    const dirtyStatus = await engine.getWorktreeStatus({ workspacePath: wtPath, baseRef: baseSha });
    assert.equal(dirtyStatus.branchName, "ollie/th-land");
    assert.equal(dirtyStatus.dirtyFiles, 2);
    assert.equal(dirtyStatus.hasChanges, true);

    // 1. Apply uncommitted + untracked worktree changes back to main workspace
    const applied = await engine.applyWorktreeToMain({
      repoRootPath: repoDir,
      worktreePath: wtPath,
      baseRef: baseSha,
    });
    assert.equal(applied.appliedFiles, 2);
    assert.equal(readFileSync(join(repoDir, "app.ts"), "utf8"), "export const version = 2;\n");
    assert.equal(readFileSync(join(repoDir, "feature.ts"), "utf8"), "export const feature = 'ready';\n");

    // Reset main repo cleanly before testing commit + merge
    execFileSync("git", ["checkout", "--", "app.ts"], { cwd: repoDir, stdio: "ignore" });
    rmSync(join(repoDir, "feature.ts"), { force: true });

    // 2. Revert single added file & modified file in worktree
    const rvAdded = await engine.revertFileToRef({
      workspacePath: wtPath,
      targetRef: preSnap.refName,
      filePath: "feature.ts",
    });
    assert.equal(rvAdded.action, "deleted");

    await assert.rejects(
      () =>
        engine.revertFileToRef({
          workspacePath: wtPath,
          targetRef: preSnap.refName,
          filePath: "../escape.ts",
        }),
      /traversal|escapes/i,
    );

    // 3. Commit in worktree & squash-merge back into main
    writeFileSync(join(wtPath, "feature2.ts"), "export const ok = true;\n", "utf8");
    const committed = await engine.commitWorktreeChanges({
      worktreePath: wtPath,
      message: "feat: update version and add feature2",
    });
    assert.equal(committed.branchName, "ollie/th-land");
    assert.ok(committed.commitSha.length >= 7);

    const cleanStatus = await engine.getWorktreeStatus({ workspacePath: wtPath, baseRef: baseSha });
    assert.equal(cleanStatus.dirtyFiles, 0);
    assert.equal(cleanStatus.aheadCount, 1);

    const merged = await engine.mergeWorktreeBranch({
      repoRootPath: repoDir,
      branchName: "ollie/th-land",
      strategy: "squash",
    });
    assert.equal(merged.strategy, "squash");
    assert.equal(readFileSync(join(repoDir, "app.ts"), "utf8"), "export const version = 2;\n");
    assert.equal(readFileSync(join(repoDir, "feature2.ts"), "utf8"), "export const ok = true;\n");

    // Protect non-ollie branches from mergeWorktreeBranch
    await assert.rejects(
      () =>
        engine.mergeWorktreeBranch({
          repoRootPath: repoDir,
          branchName: "main",
        }),
      /non-Ollie branch/i,
    );
  } finally {
    rmSync(wtParent, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});
