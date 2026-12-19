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

export interface RollbackResult {
  readonly recoveryRef: string;
  readonly restoredRef: string;
}

export interface WorkspaceEngine {
  isGitRepository(dirPath: string): Promise<boolean>;

  getHeadCommitSha(workspacePath: string): Promise<string | null>;

  createIsolatedWorktree(options: {
    repoRootPath: string;
    worktreePath: string;
    branchName: string;
  }): Promise<{ headCommitSha: string }>;

  removeWorktree?(options: {
    repoRootPath: string;
    worktreePath: string;
  }): Promise<void>;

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

  rollbackToRef(options: {
    workspacePath: string;
    targetRef: string;
    recoveryTag?: string;
  }): Promise<RollbackResult>;
}

function mapGitStatusCode(code: string | undefined): GitDiffFileEntry["status"] {
  if (!code) return "modified";
  const prefix = code[0];
  if (prefix === "A") return "added";
  if (prefix === "D") return "deleted";
  if (prefix === "R") return "renamed";
  return "modified";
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

  async isGitRepository(dirPath: string): Promise<boolean> {
    try {
      const out = await this.runGit(dirPath, ["rev-parse", "--is-inside-work-tree"]);
      return out === "true";
    } catch {
      return false;
    }
  }

  async getHeadCommitSha(workspacePath: string): Promise<string | null> {
    try {
      return await this.runGit(workspacePath, ["rev-parse", "HEAD"]);
    } catch {
      return null;
    }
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

  async removeWorktree(options: {
    repoRootPath: string;
    worktreePath: string;
  }): Promise<void> {
    await this.runGit(options.repoRootPath, ["worktree", "remove", "--force", options.worktreePath]);
  }

  private async captureWorkingTreeToRef(
    workspacePath: string,
    refName: string,
    commitMessage: string,
  ): Promise<SnapshotCaptureResult> {
    const tempDir = await mkdtemp(join(tmpdir(), "ollie-idx-"));
    const tempIndexFile = join(tempDir, "index");

    try {
      const headSha = await this.runGit(workspacePath, ["rev-parse", "HEAD"]);
      const indexEnv = { GIT_INDEX_FILE: tempIndexFile };

      await this.runGit(workspacePath, ["read-tree", headSha], indexEnv);
      await this.runGit(workspacePath, ["add", "--all", "--", "."], indexEnv);
      const treeSha = await this.runGit(workspacePath, ["write-tree"], indexEnv);
      const commitSha = await this.runGit(workspacePath, [
        "commit-tree",
        treeSha,
        "-p",
        headSha,
        "-m",
        commitMessage,
      ]);
      await this.runGit(workspacePath, ["update-ref", refName, commitSha]);

      return { refName, commitSha, treeSha };
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  async captureHiddenSnapshot(options: {
    workspacePath: string;
    threadId: string;
    turnSeq: number;
    phase: SnapshotPhase;
  }): Promise<SnapshotCaptureResult> {
    const refName = buildHiddenSnapshotRef(options.threadId, options.turnSeq, options.phase);
    return this.captureWorkingTreeToRef(
      options.workspacePath,
      refName,
      `ollie snapshot thread=${options.threadId} turn=${options.turnSeq} phase=${options.phase}`,
    );
  }

  async diffRefs(options: {
    workspacePath: string;
    fromRef: string;
    toRef: string;
  }): Promise<readonly GitDiffFileEntry[]> {
    const [numstat, nameStatus] = await Promise.all([
      this.runGit(options.workspacePath, ["diff", "--numstat", options.fromRef, options.toRef]),
      this.runGit(options.workspacePath, ["diff", "--name-status", options.fromRef, options.toRef]),
    ]);
    if (!numstat) {
      return [];
    }

    const statusByPath = new Map<string, GitDiffFileEntry["status"]>();
    for (const line of nameStatus.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      const code = parts[0];
      const filePath = parts[2] ?? parts[1];
      if (filePath) {
        statusByPath.set(filePath, mapGitStatusCode(code));
      }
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
        status: statusByPath.get(filePath) ?? "modified",
        insertions: Number.parseInt(insRaw ?? "0", 10) || 0,
        deletions: Number.parseInt(delRaw ?? "0", 10) || 0,
        patch,
      });
    }
    return entries;
  }

  /**
   * Restores the working tree to a previously captured hidden ref:
   * 1. Saves current working tree to `refs/ollie/recovery/<tag>` (undo safety net).
   * 2. Restores all files from `targetRef` using a temporary `GIT_INDEX_FILE` and cleans
   *    files absent from `targetRef` without mutating `HEAD` or user's real `.git/index`.
   */
  async rollbackToRef(options: {
    workspacePath: string;
    targetRef: string;
    recoveryTag?: string;
  }): Promise<RollbackResult> {
    const tag = options.recoveryTag ?? `${Date.now()}`;
    const recoveryRef = `refs/ollie/recovery/${tag}`;
    await this.captureWorkingTreeToRef(
      options.workspacePath,
      recoveryRef,
      `ollie recovery backup before rollback to ${options.targetRef}`,
    );

    const tempDir = await mkdtemp(join(tmpdir(), "ollie-rb-"));
    const tempIndexFile = join(tempDir, "index");
    try {
      const indexEnv = { GIT_INDEX_FILE: tempIndexFile };

      // Enumerate all files currently in the working tree (tracked + non-ignored untracked)
      const currentFilesRaw = await this.runGit(options.workspacePath, [
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
      ]);
      const targetFilesRaw = await this.runGit(options.workspacePath, [
        "ls-tree",
        "-r",
        "--name-only",
        options.targetRef,
      ]);
      const targetFileSet = new Set(targetFilesRaw.split("\n").filter(Boolean));

      // Remove files that exist in current tree but did not exist in targetRef
      for (const filePath of currentFilesRaw.split("\n").filter(Boolean)) {
        if (!targetFileSet.has(filePath)) {
          await rm(join(options.workspacePath, filePath), { force: true });
        }
      }

      // Materialize targetRef tree directly to working directory via temporary index
      await this.runGit(options.workspacePath, ["read-tree", options.targetRef], indexEnv);
      await this.runGit(options.workspacePath, ["checkout-index", "-a", "-f"], indexEnv);

      return {
        recoveryRef,
        restoredRef: options.targetRef,
      };
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}
