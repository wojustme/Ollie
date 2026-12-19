/**
 * @module @ollie/workspace/worktree-engine
 *
 * 无侵入式 Git Worktree 并发隔离池与 Hidden Refs 零拷贝快照/差异/回滚引擎。
 *
 * 核心设计亮点（对应 `docs/03-workspace-and-context-engine.md`）：
 * 1. **并发隔离**：为每个 `isolated_worktree` 会话分配独立 `git worktree` 与工作分支，
 *    多 Agent 并行修改同一代码仓库互不踩踏。
 * 2. **零拷贝无侵入快照（`GIT_INDEX_FILE`）**：
 *    在系统临时目录创建一次性 `index` 文件，依次执行 `read-tree HEAD` -> `add --all` -> `write-tree`
 *    -> `commit-tree` -> `update-ref refs/ollie/...`，完整捕获已跟踪改动与未忽略新文件，
 *    全程**绝不修改**用户真实的 `.git/index` 暂存区或分支 `HEAD`！
 * 3. **可撤销安全回滚**：回滚前强制先将当前脏工作区备份到 `refs/ollie/recovery/<tag>`，
 *    再借临时 `GIT_INDEX_FILE` 精确还原目标快照并清理多余文件，同样不触动 `HEAD` 与用户暂存区。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitDiffFileEntry } from "@ollie/contracts";
import { buildHiddenSnapshotRef, mapGitStatusCode, runGit, type SnapshotPhase } from "./git-exec.ts";

/** 单次隐藏引用快照采集结果 */
export interface SnapshotCaptureResult {
  /** 写入的隐藏引用全称（`refs/ollie/...`） */
  readonly refName: string;
  /** 快照对应的孤立 Commit 对象 SHA（以当时 `HEAD` 为父提交） */
  readonly commitSha: string;
  /** 快照工作区完整文件树对应的 Git Tree SHA */
  readonly treeSha: string;
}

/** 工作区回滚结果，包含防误操作备份引用与已恢复的目标引用 */
export interface RollbackResult {
  /** 回滚前自动保存当前工作区脏状态的恢复点引用（`refs/ollie/recovery/<tag>`） */
  readonly recoveryRef: string;
  /** 实际检出恢复的目标隐藏引用 */
  readonly restoredRef: string;
}

/**
 * 工作区隔离与代码快照引擎抽象接口。
 * 供 `apps/ollied` 守护进程统一调用，便于单测注入或扩展远端工作区实现。
 */
export interface WorkspaceEngine {
  /** 判断目标目录是否处于合法的 Git 工作树内 */
  isGitRepository(dirPath: string): Promise<boolean>;

  /** 读取当前工作区 `HEAD` 的完整 Commit SHA；若无提交或非 Git 仓库则返回 `null` */
  getHeadCommitSha(workspacePath: string): Promise<string | null>;

  /** 基于主仓当前 `HEAD` 为会话创建独立的 `git worktree` 及工作分支 */
  createIsolatedWorktree(options: {
    repoRootPath: string;
    worktreePath: string;
    branchName: string;
  }): Promise<{ headCommitSha: string }>;

  /** 强制移除并清理已归档或删除会话对应的 `git worktree` */
  removeWorktree?(options: {
    repoRootPath: string;
    worktreePath: string;
  }): Promise<void>;

  /** 在指定轮次 `pre` / `post` 阶段无侵入捕获当前工作区快照至 Git Hidden Ref */
  captureHiddenSnapshot(options: {
    workspacePath: string;
    threadId: string;
    turnSeq: number;
    phase: SnapshotPhase;
  }): Promise<SnapshotCaptureResult>;

  /** 对比任意两个 Git 引用（如单轮 `pre` vs `post` 或基线 `HEAD` vs 最新 `post`），返回逐文件 Diff 列表 */
  diffRefs(options: {
    workspacePath: string;
    fromRef: string;
    toRef: string;
  }): Promise<readonly GitDiffFileEntry[]>;

  /** 将工作区精确恢复到指定隐藏引用快照，并自动留存 `recoveryRef` 安全备份 */
  rollbackToRef(options: {
    workspacePath: string;
    targetRef: string;
    recoveryTag?: string;
  }): Promise<RollbackResult>;
}

/**
 * 基于本地 `git` 命令行实现的零拷贝工作区引擎。
 * 所有快照与回滚操作均通过临时 `GIT_INDEX_FILE` 隔离执行，保证对开发者本地 Git 状态的零污染。
 */
export class LocalGitWorkspaceEngine implements WorkspaceEngine {
  async isGitRepository(dirPath: string): Promise<boolean> {
    try {
      const out = await runGit(dirPath, ["rev-parse", "--is-inside-work-tree"]);
      return out === "true";
    } catch {
      return false;
    }
  }

  async getHeadCommitSha(workspacePath: string): Promise<string | null> {
    try {
      return await runGit(workspacePath, ["rev-parse", "HEAD"]);
    } catch {
      return null;
    }
  }

  async createIsolatedWorktree(options: {
    repoRootPath: string;
    worktreePath: string;
    branchName: string;
  }): Promise<{ headCommitSha: string }> {
    await runGit(options.repoRootPath, [
      "worktree",
      "add",
      "-b",
      options.branchName,
      options.worktreePath,
      "HEAD",
    ]);
    const headCommitSha = await runGit(options.worktreePath, ["rev-parse", "HEAD"]);
    return { headCommitSha };
  }

  async removeWorktree(options: {
    repoRootPath: string;
    worktreePath: string;
  }): Promise<void> {
    await runGit(options.repoRootPath, ["worktree", "remove", "--force", options.worktreePath]);
  }

  /**
   * 核心四步零拷贝快照原语（使用独立临时 `GIT_INDEX_FILE`）：
   * 1. `read-tree HEAD`：以当前提交树初始化临时索引；
   * 2. `add --all -- .`：扫描工作区全部改动及未忽略新文件写入临时索引（自动尊重 `.gitignore`）；
   * 3. `write-tree` + `commit-tree`：直接写入对象库生成不挂载分支的快照 Commit；
   * 4. `update-ref`：将快照 Commit 绑定到 `refName` 隐藏引用，最后清理临时目录。
   */
  private async captureWorkingTreeToRef(
    workspacePath: string,
    refName: string,
    commitMessage: string,
  ): Promise<SnapshotCaptureResult> {
    const tempDir = await mkdtemp(join(tmpdir(), "ollie-idx-"));
    const tempIndexFile = join(tempDir, "index");

    try {
      const headSha = await runGit(workspacePath, ["rev-parse", "HEAD"]);
      const indexEnv = { GIT_INDEX_FILE: tempIndexFile };

      await runGit(workspacePath, ["read-tree", headSha], indexEnv);
      await runGit(workspacePath, ["add", "--all", "--", "."], indexEnv);
      const treeSha = await runGit(workspacePath, ["write-tree"], indexEnv);
      const commitSha = await runGit(workspacePath, [
        "commit-tree",
        treeSha,
        "-p",
        headSha,
        "-m",
        commitMessage,
      ]);
      await runGit(workspacePath, ["update-ref", refName, commitSha]);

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
    // 并行获取增删行数统计与文件变更状态，避免重复遍历树对象
    const [numstat, nameStatus] = await Promise.all([
      runGit(options.workspacePath, ["diff", "--numstat", options.fromRef, options.toRef]),
      runGit(options.workspacePath, ["diff", "--name-status", options.fromRef, options.toRef]),
    ]);
    if (!numstat) {
      return [];
    }

    const statusByPath = new Map<string, GitDiffFileEntry["status"]>();
    for (const line of nameStatus.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      const code = parts[0];
      // 重命名记录格式为 `R100\toldPath\tnewPath`，取目标路径作为主键
      const filePath = parts[2] ?? parts[1];
      if (filePath) {
        statusByPath.set(filePath, mapGitStatusCode(code));
      }
    }

    const entries: GitDiffFileEntry[] = [];
    for (const line of numstat.split("\n")) {
      const [insRaw, delRaw, filePath] = line.split("\t");
      if (!filePath) continue;
      const patch = await runGit(options.workspacePath, [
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
   * 安全回滚工作区至历史隐藏引用快照：
   * 1. 先将当前工作区状态无损备份至 `refs/ollie/recovery/<tag>`，确保误操作随时可恢复；
   * 2. 对比当前工作区文件集合与目标快照文件集合，精准删除目标快照中不存在的新增文件（忽略 `.gitignore` 文件）；
   * 3. 借助临时 `GIT_INDEX_FILE` 执行 `read-tree` + `checkout-index -a -f` 将目标快照物化到工作区，
   *    全程保持 `HEAD` 与用户真实 `.git/index` 原封不动。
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

      // 枚举当前工作区全部已跟踪与未忽略的新建文件
      const currentFilesRaw = await runGit(options.workspacePath, [
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
      ]);
      const targetFilesRaw = await runGit(options.workspacePath, [
        "ls-tree",
        "-r",
        "--name-only",
        options.targetRef,
      ]);
      const targetFileSet = new Set(targetFilesRaw.split("\n").filter(Boolean));

      // 清理当前存在但目标快照中尚不存在的文件（如后续轮次新建的代码文件）
      for (const filePath of currentFilesRaw.split("\n").filter(Boolean)) {
        if (!targetFileSet.has(filePath)) {
          await rm(join(options.workspacePath, filePath), { force: true });
        }
      }

      // 通过临时索引直接将目标快照内容强制覆盖检出到工作目录
      await runGit(options.workspacePath, ["read-tree", options.targetRef], indexEnv);
      await runGit(options.workspacePath, ["checkout-index", "-a", "-f"], indexEnv);

      return {
        recoveryRef,
        restoredRef: options.targetRef,
      };
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}
