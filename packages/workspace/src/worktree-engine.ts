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

import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, normalize, resolve, sep } from "node:path";
import type { GitDiffFileEntry } from "@ollie/contracts";
import {
  buildHiddenSnapshotRef,
  mapGitStatusCode,
  runGit,
  runGitWithInput,
  type SnapshotPhase,
} from "./git-exec.ts";

/** 默认回滚安全备份引用（`refs/ollie/recovery/*`）最大保留时长（7 天） */
export const DEFAULT_MAX_RECOVERY_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** 隐藏引用前缀常量（所有枚举与清理操作严格限定在此命名空间内） */
const HIDDEN_REFS_ROOT = "refs/ollie";
const HIDDEN_REFS_PREFIX = `${HIDDEN_REFS_ROOT}/`;
const THREAD_REFS_PATTERN = /^refs\/ollie\/threads\/([^/]+)\//;
const RECOVERY_REFS_PATTERN = /^refs\/ollie\/recovery\/(.+)$/;

/** 校验分支名是否为安全的 Ollie 托管隔离分支（严格限定 `ollie/*`） */
function isSafeOllieBranchName(branchName: string): boolean {
  if (!branchName.startsWith("ollie/")) return false;
  if (!/^ollie\/[A-Za-z0-9._/-]+$/.test(branchName)) return false;
  if (
    branchName.includes("..") ||
    branchName.includes("//") ||
    branchName.includes("@{") ||
    branchName.endsWith("/") ||
    branchName.endsWith(".lock")
  ) {
    return false;
  }
  return true;
}

/** 校验并归一化隐藏引用前缀，严禁越界枚举常规分支或标签 */
function normalizeHiddenRefPrefix(prefix?: string): string {
  const raw = (prefix ?? HIDDEN_REFS_PREFIX).trim();
  if (
    (raw !== HIDDEN_REFS_ROOT && !raw.startsWith(HIDDEN_REFS_PREFIX)) ||
    raw.includes("..") ||
    /\s/.test(raw)
  ) {
    throw new Error(`Invalid hidden ref prefix "${raw}": must be within ${HIDDEN_REFS_PREFIX}`);
  }
  return raw;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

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

/** `refs/ollie/*` 隐藏引用条目元数据 */
export interface HiddenRefEntry {
  readonly refName: string;
  readonly commitSha: string;
  readonly committedAtMs: number;
}

/** 移除隔离 Worktree 及关联 `ollie/*` 分支的结果 */
export interface RemoveIsolatedWorktreeResult {
  readonly worktreeRemoved: boolean;
  readonly branchDeleted: boolean;
}

/** Worktree 实时分支与脏文件状态摘要 */
export interface WorktreeGitStatusResult {
  readonly branchName: string | null;
  readonly headCommitSha: string | null;
  readonly dirtyFiles: number;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly hasChanges: boolean;
}

/** 清理孤儿线程快照引用与过期恢复备份引用的结果 */
export interface PruneOrphanHiddenRefsResult {
  readonly deletedRefs: readonly string[];
  readonly preservedRefs: readonly string[];
}

/** Worktree 实时 Git 分支与脏文件状态 */
export interface WorktreeGitStatus {
  readonly branchName: string | null;
  readonly headCommitSha: string | null;
  readonly dirtyFiles: number;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly hasChanges: boolean;
}

/** 将隔离 Worktree 改动以补丁应用回主工作区的结果 */
export interface ApplyWorktreeResult {
  readonly appliedFiles: number;
  readonly patchBytes: number;
}

/** 在隔离 Worktree 分支提交改动的结果 */
export interface CommitWorktreeResult {
  readonly commitSha: string;
  readonly branchName: string;
}

/** 将隔离 Worktree 分支合并回主分支的结果 */
export interface MergeWorktreeResult {
  readonly mergedCommitSha: string;
  readonly strategy: "merge" | "squash";
  readonly branchName: string;
}

/** 单文件回退至指定快照引用的结果 */
export interface RevertFileResult {
  readonly filePath: string;
  readonly action: "restored" | "deleted";
  readonly targetRef: string;
}

/** 校验工作区内相对文件路径合法且无路径穿越 */
function validateWorkspaceRelativeFilePath(workspacePath: string, filePath: string): string {
  const cleaned = filePath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("\0")) {
    throw new Error(`Invalid file path: "${filePath}"`);
  }
  const normalized = normalize(cleaned).replace(/\\/g, "/");
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../")
  ) {
    throw new Error(`Path traversal rejected: "${filePath}"`);
  }
  const resolvedWorkspace = resolve(workspacePath);
  const resolvedTarget = resolve(workspacePath, normalized);
  if (resolvedTarget !== resolvedWorkspace && !resolvedTarget.startsWith(`${resolvedWorkspace}${sep}`)) {
    throw new Error(`File path escapes workspace boundary: "${filePath}"`);
  }
  return normalized;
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

  /** 强制移除并清理已归档或删除会话对应的 `git worktree` 及安全 `ollie/*` 分支 */
  removeIsolatedWorktree(options: {
    repoRootPath: string;
    worktreePath: string;
    branchName?: string | null;
  }): Promise<RemoveIsolatedWorktreeResult>;

  /** @deprecated 兼容别名，内部委托至 {@link removeIsolatedWorktree} */
  removeWorktree?(options: {
    repoRootPath: string;
    worktreePath: string;
  }): Promise<void>;

  /** 列出 `refs/ollie/*` 命名空间下的隐藏引用（默认全量列出 `refs/ollie/`） */
  listHiddenRefs(workspacePath: string, prefix?: string): Promise<readonly HiddenRefEntry[]>;

  /** 清理已删除会话的孤儿 `refs/ollie/threads/*` 与过期 `refs/ollie/recovery/*` 引用 */
  pruneOrphanHiddenRefs(options: {
    workspacePath: string;
    activeThreadIds: Iterable<string>;
    maxRecoveryAgeMs?: number;
    nowMs?: number;
  }): Promise<PruneOrphanHiddenRefsResult>;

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

  /** 查询工作区当前分支、脏文件数及相对基线引用的领先/落后提交数 */
  getWorktreeStatus(options: {
    workspacePath: string;
    baseRef?: string | null;
  }): Promise<WorktreeGitStatus>;

  /** 将隔离 Worktree（含未提交改动与新文件）相对基线的差异以补丁应用回主工作区 */
  applyWorktreeToMain(options: {
    repoRootPath: string;
    worktreePath: string;
    baseRef?: string | null;
  }): Promise<ApplyWorktreeResult>;

  /** 在隔离 Worktree 内暂存全部改动并创建新提交 */
  commitWorktreeChanges(options: {
    worktreePath: string;
    message: string;
  }): Promise<CommitWorktreeResult>;

  /** 将受控 `ollie/*` 分支合并回主仓库当前检出分支（支持常规 merge 与 squash） */
  mergeWorktreeBranch(options: {
    repoRootPath: string;
    branchName: string;
    strategy?: "merge" | "squash";
  }): Promise<MergeWorktreeResult>;

  /** 将工作区中单个文件精确恢复到指定 Git 引用（若目标引用中无该文件则安全移除） */
  revertFileToRef(options: {
    workspacePath: string;
    targetRef: string;
    filePath: string;
  }): Promise<RevertFileResult>;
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

  async removeIsolatedWorktree(options: {
    repoRootPath: string;
    worktreePath: string;
    branchName?: string | null;
  }): Promise<RemoveIsolatedWorktreeResult> {
    if (!options.repoRootPath.trim() || !options.worktreePath.trim()) {
      throw new Error("removeIsolatedWorktree requires non-empty repoRootPath and worktreePath");
    }

    const resolvedRepo = resolve(options.repoRootPath);
    const resolvedWorktree = resolve(options.worktreePath);
    if (resolvedWorktree === resolvedRepo || resolvedRepo.startsWith(`${resolvedWorktree}${sep}`)) {
      throw new Error(
        `Refusing to remove main repository root or ancestor path: ${resolvedWorktree}`,
      );
    }

    let worktreeRemoved = false;
    try {
      await runGit(options.repoRootPath, ["worktree", "remove", "--force", options.worktreePath]);
      worktreeRemoved = true;
    } catch {
      // 若 worktree 已被外部删除或处于陈旧未注册状态，回落到安全目录清理 + worktree prune
      if (await pathExists(resolvedWorktree)) {
        await rm(resolvedWorktree, { recursive: true, force: true });
        worktreeRemoved = true;
      }
    }

    // 兜底清除可能残留的孤立目录
    if (await pathExists(resolvedWorktree)) {
      await rm(resolvedWorktree, { recursive: true, force: true });
      worktreeRemoved = true;
    }

    await runGit(options.repoRootPath, ["worktree", "prune"]);

    let branchDeleted = false;
    if (options.branchName) {
      const normalizedBranch = options.branchName.trim().replace(/^refs\/heads\//, "");
      if (isSafeOllieBranchName(normalizedBranch)) {
        try {
          await runGit(options.repoRootPath, [
            "show-ref",
            "--verify",
            "--quiet",
            `refs/heads/${normalizedBranch}`,
          ]);
          await runGit(options.repoRootPath, ["branch", "-D", "--", normalizedBranch]);
          branchDeleted = true;
        } catch {
          // 分支不存在或仍被其他活跃 worktree 检出时安全跳过
          branchDeleted = false;
        }
      }
    }

    return { worktreeRemoved, branchDeleted };
  }

  async removeWorktree(options: {
    repoRootPath: string;
    worktreePath: string;
  }): Promise<void> {
    await this.removeIsolatedWorktree(options);
  }

  async listHiddenRefs(
    workspacePath: string,
    prefix: string = HIDDEN_REFS_PREFIX,
  ): Promise<readonly HiddenRefEntry[]> {
    const normalizedPrefix = normalizeHiddenRefPrefix(prefix);
    const out = await runGit(workspacePath, [
      "for-each-ref",
      "--format=%(refname)\t%(objectname)\t%(committerdate:unix)",
      normalizedPrefix,
    ]);
    if (!out) {
      return [];
    }

    const entries: HiddenRefEntry[] = [];
    for (const line of out.split("\n")) {
      if (!line.trim()) continue;
      const [refName, commitSha, unixRaw] = line.split("\t");
      if (!refName || !commitSha || !refName.startsWith(HIDDEN_REFS_PREFIX)) {
        continue;
      }
      const unixSec = Number.parseInt(unixRaw ?? "", 10);
      entries.push({
        refName,
        commitSha,
        committedAtMs: Number.isFinite(unixSec) ? unixSec * 1000 : 0,
      });
    }
    return entries;
  }

  async pruneOrphanHiddenRefs(options: {
    workspacePath: string;
    activeThreadIds: Iterable<string>;
    maxRecoveryAgeMs?: number;
    nowMs?: number;
  }): Promise<PruneOrphanHiddenRefsResult> {
    const activeSet = new Set(options.activeThreadIds);
    const maxRecoveryAgeMs = options.maxRecoveryAgeMs ?? DEFAULT_MAX_RECOVERY_AGE_MS;
    const nowMs = options.nowMs ?? Date.now();
    const entries = await this.listHiddenRefs(options.workspacePath, HIDDEN_REFS_PREFIX);

    const deletedRefs: string[] = [];
    const preservedRefs: string[] = [];

    for (const entry of entries) {
      let shouldDelete = false;
      const threadMatch = THREAD_REFS_PATTERN.exec(entry.refName);
      if (threadMatch) {
        const threadId = threadMatch[1]!;
        shouldDelete = !activeSet.has(threadId);
      } else {
        const recoveryMatch = RECOVERY_REFS_PATTERN.exec(entry.refName);
        if (recoveryMatch && Number.isFinite(maxRecoveryAgeMs)) {
          const tag = recoveryMatch[1]!;
          const tagTimestampMs = /^\d{12,15}$/.test(tag) ? Number(tag) : null;
          const effectiveTimestampMs =
            tagTimestampMs !== null
              ? entry.committedAtMs > 0
                ? Math.min(tagTimestampMs, entry.committedAtMs)
                : tagTimestampMs
              : entry.committedAtMs;
          const ageMs = nowMs - effectiveTimestampMs;
          shouldDelete = ageMs >= Math.max(0, maxRecoveryAgeMs);
        }
      }

      if (
        shouldDelete &&
        (entry.refName.startsWith("refs/ollie/threads/") ||
          entry.refName.startsWith("refs/ollie/recovery/"))
      ) {
        try {
          await runGit(options.workspacePath, [
            "update-ref",
            "-d",
            entry.refName,
            entry.commitSha,
          ]);
          deletedRefs.push(entry.refName);
        } catch {
          // 并发已被删除或更新时忽略本次删除，保持幂等安全
          preservedRefs.push(entry.refName);
        }
      } else {
        preservedRefs.push(entry.refName);
      }
    }

    return { deletedRefs, preservedRefs };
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

  async getWorktreeStatus(options: {
    workspacePath: string;
    baseRef?: string | null;
  }): Promise<WorktreeGitStatus> {
    let branchName: string | null = null;
    try {
      const b = await runGit(options.workspacePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
      branchName = b && b !== "HEAD" ? b : null;
    } catch {
      branchName = null;
    }

    const headCommitSha = await this.getHeadCommitSha(options.workspacePath);

    let dirtyFiles = 0;
    try {
      const porcelain = await runGit(options.workspacePath, ["status", "--porcelain"]);
      dirtyFiles = porcelain ? porcelain.split("\n").filter((l) => l.trim().length > 0).length : 0;
    } catch {
      dirtyFiles = 0;
    }

    let aheadCount = 0;
    let behindCount = 0;
    const compareBase = options.baseRef?.trim() || null;
    if (compareBase && headCommitSha) {
      try {
        const counts = await runGit(options.workspacePath, [
          "rev-list",
          "--left-right",
          "--count",
          `${compareBase}...HEAD`,
        ]);
        const [behindRaw, aheadRaw] = counts.split(/\s+/);
        behindCount = Number.parseInt(behindRaw ?? "0", 10) || 0;
        aheadCount = Number.parseInt(aheadRaw ?? "0", 10) || 0;
      } catch {
        aheadCount = 0;
        behindCount = 0;
      }
    }

    return {
      branchName,
      headCommitSha,
      dirtyFiles,
      aheadCount,
      behindCount,
      hasChanges: dirtyFiles > 0 || aheadCount > 0,
    };
  }

  async applyWorktreeToMain(options: {
    repoRootPath: string;
    worktreePath: string;
    baseRef?: string | null;
  }): Promise<ApplyWorktreeResult> {
    const resolvedRepo = resolve(options.repoRootPath);
    const resolvedWorktree = resolve(options.worktreePath);
    if (resolvedRepo === resolvedWorktree) {
      throw new Error("Worktree is already the main repository working directory");
    }

    const baseRef =
      options.baseRef?.trim() ||
      (await this.getHeadCommitSha(options.repoRootPath)) ||
      "HEAD";

    // 通过临时 GIT_INDEX_FILE 构建包含未跟踪新文件在内的完整工作树 Tree，再与基线计算精确补丁
    const tempDir = await mkdtemp(join(tmpdir(), "ollie-apply-"));
    const tempIndexFile = join(tempDir, "index");
    try {
      const headSha = await runGit(options.worktreePath, ["rev-parse", "HEAD"]);
      const indexEnv = { GIT_INDEX_FILE: tempIndexFile };
      await runGit(options.worktreePath, ["read-tree", headSha], indexEnv);
      await runGit(options.worktreePath, ["add", "--all", "--", "."], indexEnv);
      const treeSha = await runGit(options.worktreePath, ["write-tree"], indexEnv);

      const numstat = await runGit(options.worktreePath, [
        "diff",
        "--numstat",
        baseRef,
        treeSha,
      ]);
      const appliedFiles = numstat
        ? numstat.split("\n").filter((l) => l.trim().length > 0).length
        : 0;
      if (appliedFiles === 0) {
        return { appliedFiles: 0, patchBytes: 0 };
      }

      const patch = await runGit(options.worktreePath, [
        "diff",
        "--binary",
        baseRef,
        treeSha,
      ]);
      if (!patch.trim()) {
        return { appliedFiles: 0, patchBytes: 0 };
      }

      const patchWithNewline = `${patch}\n`;
      try {
        await runGitWithInput(options.repoRootPath, ["apply", "--3way", "-"], patchWithNewline);
      } catch {
        // 部分仓库无公共祖先索引时回退标准 git apply
        await runGitWithInput(options.repoRootPath, ["apply", "-"], patchWithNewline);
      }

      return {
        appliedFiles,
        patchBytes: Buffer.byteLength(patchWithNewline, "utf8"),
      };
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  async commitWorktreeChanges(options: {
    worktreePath: string;
    message: string;
  }): Promise<CommitWorktreeResult> {
    const msg = options.message.trim();
    if (!msg) {
      throw new Error("Commit message cannot be empty");
    }
    const status = await runGit(options.worktreePath, ["status", "--porcelain"]);
    if (!status.trim()) {
      throw new Error("No uncommitted changes in worktree to commit");
    }
    await runGit(options.worktreePath, ["add", "--all", "--", "."]);
    await runGit(options.worktreePath, ["commit", "-m", msg]);
    const commitSha = await runGit(options.worktreePath, ["rev-parse", "HEAD"]);
    const branchName = await runGit(options.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    return { commitSha, branchName };
  }

  async mergeWorktreeBranch(options: {
    repoRootPath: string;
    branchName: string;
    strategy?: "merge" | "squash";
  }): Promise<MergeWorktreeResult> {
    const normalizedBranch = options.branchName.trim().replace(/^refs\/heads\//, "");
    if (!isSafeOllieBranchName(normalizedBranch)) {
      throw new Error(`Refusing to merge non-Ollie branch: "${options.branchName}"`);
    }
    const strategy = options.strategy ?? "merge";
    if (strategy === "squash") {
      await runGit(options.repoRootPath, ["merge", "--squash", "--", normalizedBranch]);
      const staged = await runGit(options.repoRootPath, ["diff", "--cached", "--name-only"]);
      if (staged.trim()) {
        await runGit(options.repoRootPath, [
          "commit",
          "-m",
          `Squash merge ${normalizedBranch}`,
        ]);
      }
    } else {
      await runGit(options.repoRootPath, [
        "merge",
        "--no-ff",
        "-m",
        `Merge branch '${normalizedBranch}'`,
        "--",
        normalizedBranch,
      ]);
    }
    const mergedCommitSha = await runGit(options.repoRootPath, ["rev-parse", "HEAD"]);
    return { mergedCommitSha, strategy, branchName: normalizedBranch };
  }

  async revertFileToRef(options: {
    workspacePath: string;
    targetRef: string;
    filePath: string;
  }): Promise<RevertFileResult> {
    const safeRelPath = validateWorkspaceRelativeFilePath(options.workspacePath, options.filePath);
    const existsInTarget = await runGit(options.workspacePath, [
      "ls-tree",
      "--name-only",
      options.targetRef,
      "--",
      safeRelPath,
    ]);
    if (!existsInTarget.trim()) {
      await rm(join(options.workspacePath, safeRelPath), { force: true });
      return { filePath: safeRelPath, action: "deleted", targetRef: options.targetRef };
    }

    const tempDir = await mkdtemp(join(tmpdir(), "ollie-rvfile-"));
    const tempIndexFile = join(tempDir, "index");
    try {
      const indexEnv = { GIT_INDEX_FILE: tempIndexFile };
      await runGit(options.workspacePath, ["read-tree", options.targetRef], indexEnv);
      await runGit(
        options.workspacePath,
        ["checkout-index", "-f", "--", safeRelPath],
        indexEnv,
      );
      return { filePath: safeRelPath, action: "restored", targetRef: options.targetRef };
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}
