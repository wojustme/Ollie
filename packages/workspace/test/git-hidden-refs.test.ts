import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { buildHiddenSnapshotRef, LocalGitWorkspaceEngine } from "../src/index.ts";

const execFileAsync = promisify(execFile);

test("LocalGitWorkspaceEngine captures pre/post hidden refs and computes diffs without touching user index or HEAD", async () => {
  const repoDir = await mkdtemp(join(tmpdir(), "ollie-git-test-"));
  const engine = new LocalGitWorkspaceEngine();

  try {
    await execFileAsync("git", ["init"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@ollie.local"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Ollie Test"], { cwd: repoDir });

    await writeFile(join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");
    await execFileAsync("git", ["add", "app.ts"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "initial"], { cwd: repoDir });

    const { stdout: initialHead } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });

    const pre = await engine.captureHiddenSnapshot({
      workspacePath: repoDir,
      threadId: "th_local_1",
      turnSeq: 1,
      phase: "pre",
    });
    assert.equal(pre.refName, buildHiddenSnapshotRef("th_local_1", 1, "pre"));

    // Simulate agent modifying tracked file + creating untracked file
    await writeFile(join(repoDir, "app.ts"), "export const v = 2;\nexport const extra = true;\n", "utf8");
    await writeFile(join(repoDir, "helper.ts"), "export function help() { return 42; }\n", "utf8");

    const post = await engine.captureHiddenSnapshot({
      workspacePath: repoDir,
      threadId: "th_local_1",
      turnSeq: 1,
      phase: "post",
    });

    // User's HEAD and staging index must remain completely untouched
    const { stdout: afterHead } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });
    const { stdout: stagedDiff } = await execFileAsync("git", ["diff", "--cached", "--name-only"], {
      cwd: repoDir,
    });
    assert.equal(afterHead.trim(), initialHead.trim());
    assert.equal(stagedDiff.trim(), "");

    const diffs = await engine.diffRefs({
      workspacePath: repoDir,
      fromRef: pre.refName,
      toRef: post.refName,
    });
    assert.equal(diffs.length, 2);
    assert.deepEqual(
      diffs.map((d) => d.path).sort(),
      ["app.ts", "helper.ts"],
    );
    assert.equal(diffs.find((d) => d.path === "helper.ts")?.status, "added");
    assert.equal(diffs.find((d) => d.path === "app.ts")?.status, "modified");

    // Rollback working tree back to `pre` snapshot -> helper.ts removed, app.ts restored, recovery ref saved
    const rollback = await engine.rollbackToRef({
      workspacePath: repoDir,
      targetRef: pre.refName,
      recoveryTag: "test-undo-1",
    });
    assert.equal(rollback.recoveryRef, "refs/ollie/recovery/test-undo-1");
    assert.equal(await readFile(join(repoDir, "app.ts"), "utf8"), "export const v = 1;\n");
    await assert.rejects(() => access(join(repoDir, "helper.ts")));
    // User HEAD and staging area remain completely untouched
    const { stdout: finalHead } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });
    assert.equal(finalHead.trim(), initialHead.trim());
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
});
