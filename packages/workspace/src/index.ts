import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { GitDiffFileEntry } from "@ollie/contracts";

const execFileAsync = promisify(execFile);

export type SnapshotPhase = "pre" | "post";

/**
 * Formats canonical hidden Git ref used for zero-copy per-turn workspace checkpoints.
 * Invisible to `git branch` / `git log`, yet protected from `git gc`.
 */
export function buildHiddenSnapshotRef(
  threadId: string,
  turnSeq: number,
  phase: SnapshotPhase,
): string {
  if (!/^[\w-]+$/.test(threadId) || !Number.isSafeInteger(turnSeq) || turnSeq < 1) {
    throw new Error(`Invalid snapshot ref coordinates: thread=${threadId}, seq=${turnSeq}`);
  }
  return `refs/ollie/threads/${threadId}/turns/${turnSeq}/${phase}`;
}

export interface SnapshotCaptureResult {
  readonly refName: string;
  readonly commitSha: string;
  readonly treeSha: string;
}

export interface WorkspaceEngine {
  createIsolatedWorktree(options: {
    repoRootPath: string;
    worktreePath: string;
    branchName: string;
  }): Promise<{ headCommitSha: string }>;

  captureHiddenSnapshot(options: {
    workspacePath: string;
    threadId: string;
    turnSeq: number;
    phase: SnapshotPhase;
  }): Promise<SnapshotCaptureResult>;

  diffRefs(options: {
    workspacePath: string;
    fromRef: string;
    toRef: string;
  }): Promise<readonly GitDiffFileEntry[]>;
}

/**
 * Non-intrusive Git Worktree & Hidden Refs engine.
 * Captures working tree state (including untracked non-ignored files) via a temporary `GIT_INDEX_FILE`
 * so the user's real `.git/index` staging area and branch `HEAD` are never mutated.
 */
export class LocalGitWorkspaceEngine implements WorkspaceEngine {
  private async runGit(
    cwd: string,
    args: readonly string[],
    extraEnv?: NodeJS.ProcessEnv,
  ): Promise<string> {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      env: { ...process.env, ...extraEnv },
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout.trim();
  }

  async createIsolatedWorktree(options: {
    repoRootPath: string;
    worktreePath: string;
    branchName: string;
  }): Promise<{ headCommitSha: string }> {
    await this.runGit(options.repoRootPath, [
      "worktree",
      "add",
      "-b",
      options.branchName,
      options.worktreePath,
      "HEAD",
    ]);
    const headCommitSha = await this.runGit(options.worktreePath, ["rev-parse", "HEAD"]);
    return { headCommitSha };
  }

  async captureHiddenSnapshot(options: {
    workspacePath: string;
    threadId: string;
    turnSeq: number;
    phase: SnapshotPhase;
  }): Promise<SnapshotCaptureResult> {
    const refName = buildHiddenSnapshotRef(options.threadId, options.turnSeq, options.phase);
    const tempDir = await mkdtemp(join(tmpdir(), "ollie-idx-"));
    const tempIndexFile = join(tempDir, "index");

    try {
      const headSha = await this.runGit(options.workspacePath, ["rev-parse", "HEAD"]);
      const indexEnv = { GIT_INDEX_FILE: tempIndexFile };

      await this.runGit(options.workspacePath, ["read-tree", headSha], indexEnv);
      await this.runGit(options.workspacePath, ["add", "--all", "--", "."], indexEnv);
      const treeSha = await this.runGit(options.workspacePath, ["write-tree"], indexEnv);
      const commitSha = await this.runGit(options.workspacePath, [
        "commit-tree",
        treeSha,
        "-p",
        headSha,
        "-m",
        `ollie snapshot thread=${options.threadId} turn=${options.turnSeq} phase=${options.phase}`,
      ]);
      await this.runGit(options.workspacePath, ["update-ref", refName, commitSha]);

      return { refName, commitSha, treeSha };
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  async diffRefs(options: {
    workspacePath: string;
    fromRef: string;
    toRef: string;
  }): Promise<readonly GitDiffFileEntry[]> {
    const numstat = await this.runGit(options.workspacePath, [
      "diff",
      "--numstat",
      options.fromRef,
      options.toRef,
    ]);
    if (!numstat) {
      return [];
    }

    const entries: GitDiffFileEntry[] = [];
    for (const line of numstat.split("\n")) {
      const [insRaw, delRaw, filePath] = line.split("\t");
      if (!filePath) continue;
      const patch = await this.runGit(options.workspacePath, [
        "diff",
        options.fromRef,
        options.toRef,
        "--",
        filePath,
      ]);
      entries.push({
        path: filePath,
        status: "modified",
        insertions: Number.parseInt(insRaw ?? "0", 10) || 0,
        deletions: Number.parseInt(delRaw ?? "0", 10) || 0,
        patch,
      });
    }
    return entries;
  }
}
