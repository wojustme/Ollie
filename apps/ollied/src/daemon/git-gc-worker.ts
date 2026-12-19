/**
 * @fileoverview `git_snapshot` Reactor 工作器与 `shared_in_place` 路径级互斥键解析模块。
 *
 * 架构职责（对应 `docs/02-storage-and-event-engine.md` §5 与 `docs/03-workspace-and-context-engine.md` §1）：
 * 1. **`shared_in_place` 路径级互斥键 (`resolveAgentRunConcurrencyKey`)**：
 *    - 当项目策略为 `shared_in_place` 时，将 `agent_run` 的 `concurrencyKey` 设为
 *      `worktree:${resolve(project.repoRootPath)}`，确保同一宿主机目录上的多会话严格串行，互不踩踏；
 *    - `isolated_worktree` 与无项目 Scratch 会话继续使用 `thread:${threadId}`，保持充分并发。
 * 2. **隔离 Worktree 异步清理 (`cleanup_worktree`)**：
 *    - `thread.delete` 提交时在同一 SQLite 事务内原子入队 `git_snapshot` 任务；
 *    - 执行 `removeIsolatedWorktree`（移除 worktree、清理陈旧目录、`git worktree prune` 与安全删除 `ollie/*` 分支），
 *      更新 SQLite & 内存 Worktree 状态为 `cleaned`，并顺带安全清理该仓库中的孤儿隐藏引用。
 * 3. **孤儿隐藏引用 GC (`gc_orphan_refs`)**：
 *    - 守护进程启动时为已水合的绑定项目幂等入队（按规范化仓库路径去重），并在无项目 Worktree 删除后按需触发；
 *    - 仅清理已不存在会话的 `refs/ollie/threads/*` 与过期 `refs/ollie/recovery/*`，绝不触碰活跃会话或用户常规分支/标签。
 */

import { rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { ReactorJobRecord } from "@ollie/contracts";
import type { ReactorJobDraft } from "@ollie/storage";
import { markWorktreeStatus } from "./projections.ts";
import type { DaemonRuntimeContext } from "./types.ts";

/** `git_snapshot` 清理隔离 Worktree 任务载荷 */
export interface CleanupWorktreeJobPayload {
  readonly action: "cleanup_worktree";
  readonly worktreeId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly repoRootPath: string;
  readonly worktreePath: string;
  readonly branchName: string;
}

/** `git_snapshot` 清理孤儿隐藏引用任务载荷 */
export interface GcOrphanRefsJobPayload {
  readonly action: "gc_orphan_refs";
  readonly projectId: string;
  readonly repoRootPath: string;
  readonly maxRecoveryAgeMs?: number;
}

/**
 * 为 `turn.submit` 解析 `agent_run` Reactor 任务的 `concurrencyKey`：
 * - `shared_in_place` 项目按规范化宿主机目录加锁：`worktree:${resolve(project.repoRootPath)}`；
 * - `isolated_worktree` 项目与无项目 Scratch 会话按会话隔离：`thread:${threadId}`。
 */
export function resolveAgentRunConcurrencyKey(
  ctx: DaemonRuntimeContext,
  threadId: string,
): string {
  const thread = ctx.state.threads.get(threadId);
  const project = thread?.projectId ? ctx.state.projects.get(thread.projectId) ?? null : null;
  if (project && project.worktreePolicy === "shared_in_place") {
    return `worktree:${resolve(project.repoRootPath)}`;
  }
  return `thread:${threadId}`;
}

/**
 * 若待删除会话持有独立隔离 Worktree，构造随 `thread.delete` 同事务落盘的 `cleanup_worktree` 任务草稿。
 */
export function buildCleanupWorktreeJobDraft(
  ctx: DaemonRuntimeContext,
  threadId: string,
): ReactorJobDraft | null {
  const thread = ctx.state.threads.get(threadId);
  if (!thread?.worktreeId) return null;
  const worktree = ctx.state.worktrees.get(thread.worktreeId);
  if (!worktree || worktree.status === "cleaned") return null;
  const project = ctx.state.projects.get(worktree.projectId);
  if (!project) return null;

  return {
    queueKind: "git_snapshot",
    concurrencyKey: `worktree:${worktree.worktreeId}`,
    priority: 150,
    payload: {
      action: "cleanup_worktree",
      worktreeId: worktree.worktreeId,
      projectId: project.projectId,
      threadId,
      repoRootPath: resolve(project.repoRootPath),
      worktreePath: resolve(worktree.path),
      branchName: worktree.branchName,
    },
  };
}

/**
 * 为指定绑定项目构造 `gc_orphan_refs` 任务草稿（按规范化仓库路径生成互斥键）。
 */
export function buildGcOrphanRefsJobDraft(
  ctx: DaemonRuntimeContext,
  projectId: string,
): ReactorJobDraft | null {
  const project = ctx.state.projects.get(projectId);
  if (!project) return null;
  const normalizedRepoPath = resolve(project.repoRootPath);
  return {
    queueKind: "git_snapshot",
    concurrencyKey: `git_gc:${normalizedRepoPath}`,
    priority: 250,
    payload: {
      action: "gc_orphan_refs",
      projectId: project.projectId,
      repoRootPath: normalizedRepoPath,
    },
  };
}

/**
 * 构造随 `thread.delete` 同事务落盘的 `git_snapshot` 清理任务列表：
 * - 持有隔离 `worktreeId` 时入队 `cleanup_worktree`（完成后顺带执行孤儿引用 GC）；
 * - 绑定项目但无隔离 Worktree（如 `shared_in_place`）时，去重入队 `gc_orphan_refs`。
 */
export function buildThreadDeleteGitSnapshotJobs(
  ctx: DaemonRuntimeContext,
  threadId: string,
): ReactorJobDraft[] {
  const cleanupDraft = buildCleanupWorktreeJobDraft(ctx, threadId);
  if (cleanupDraft) {
    return [cleanupDraft];
  }

  const thread = ctx.state.threads.get(threadId);
  if (!thread?.projectId) {
    return [];
  }

  const gcDraft = buildGcOrphanRefsJobDraft(ctx, thread.projectId);
  if (!gcDraft) {
    return [];
  }

  const existingActive = ctx.store.db
    .prepare(
      `SELECT 1 FROM reactor_jobs
       WHERE queue_kind = 'git_snapshot'
         AND concurrency_key = ?
         AND status IN ('pending', 'leased')
       LIMIT 1`,
    )
    .get(gcDraft.concurrencyKey);
  if (existingActive) {
    return [];
  }

  return [gcDraft];
}

/**
 * 守护进程启动时为所有已水合的绑定项目幂等入队安全 `gc_orphan_refs` 任务（按仓库路径与活跃任务双重去重）。
 */
export function enqueueStartupGitGcJobs(
  ctx: DaemonRuntimeContext,
  now = new Date().toISOString(),
): number {
  const seenRepos = new Set<string>();
  let enqueued = 0;

  for (const project of ctx.state.projects.values()) {
    const normalizedRepoPath = resolve(project.repoRootPath);
    if (seenRepos.has(normalizedRepoPath)) continue;
    seenRepos.add(normalizedRepoPath);

    const draft = buildGcOrphanRefsJobDraft(ctx, project.projectId);
    if (!draft) continue;

    const jobId = ctx.store.enqueueReactorJob(draft, now, true);
    if (jobId) {
      enqueued += 1;
    }
  }

  return enqueued;
}

/**
 * 执行一条已租约的 `git_snapshot` Reactor 任务（支持 `cleanup_worktree` 与 `gc_orphan_refs`），
 * 具备 5s 租约心跳续期、关闭态防重入保护与可重试错误回退。
 */
export async function executeGitSnapshotJob(
  ctx: DaemonRuntimeContext,
  job: ReactorJobRecord,
): Promise<void> {
  const heartbeat = setInterval(() => {
    if (!ctx.isClosed()) {
      ctx.store.renewReactorLease(job.jobId, ctx.workerId, 15_000);
    }
  }, 5_000);
  heartbeat.unref();

  try {
    if (ctx.isClosed()) return;
    const action = String(job.payload.action ?? "");

    if (action === "cleanup_worktree") {
      const worktreeId = String(job.payload.worktreeId ?? "");
      const existingWt = worktreeId ? ctx.state.worktrees.get(worktreeId) : undefined;
      const repoRootPath = String(
        job.payload.repoRootPath ??
          (existingWt ? ctx.state.projects.get(existingWt.projectId)?.repoRootPath ?? "" : ""),
      );
      const worktreePath = String(job.payload.worktreePath ?? existingWt?.path ?? "");
      const branchNameRaw = job.payload.branchName ?? existingWt?.branchName ?? null;
      const branchName = typeof branchNameRaw === "string" ? branchNameRaw : null;

      if (!repoRootPath || !worktreePath) {
        ctx.store.failReactorJob(
          job.jobId,
          `Malformed cleanup_worktree job payload for worktree=${worktreeId}`,
        );
        return;
      }

      const isGit = await ctx.workspace.isGitRepository(repoRootPath);
      if (ctx.isClosed()) return;

      if (isGit) {
        await ctx.workspace.removeIsolatedWorktree({
          repoRootPath,
          worktreePath,
          branchName,
        });
      } else {
        const resolvedRepo = resolve(repoRootPath);
        const resolvedWt = resolve(worktreePath);
        if (resolvedWt !== resolvedRepo && !resolvedRepo.startsWith(`${resolvedWt}${sep}`)) {
          await rm(resolvedWt, { recursive: true, force: true });
        }
      }

      if (ctx.isClosed()) return;
      const now = new Date().toISOString();
      if (worktreeId) {
        markWorktreeStatus(ctx.store, ctx.state, worktreeId, "cleaned", now);
      }

      // 隔离 Worktree 清理完成后，顺带执行一次安全的孤儿隐藏引用 GC（绝不触碰活跃会话或用户常规分支/标签）
      if (isGit) {
        try {
          await ctx.workspace.pruneOrphanHiddenRefs({
            workspacePath: repoRootPath,
            activeThreadIds: ctx.state.threads.keys(),
          });
        } catch {
          // 辅助引用清理异常不回滚已完成的 Worktree 清理状态
        }
      }

      if (ctx.isClosed()) return;
      ctx.store.completeReactorJob(job.jobId, now);
      return;
    }

    if (action === "gc_orphan_refs") {
      const repoRootPath = String(job.payload.repoRootPath ?? "");
      const maxRecoveryAgeMs =
        typeof job.payload.maxRecoveryAgeMs === "number"
          ? job.payload.maxRecoveryAgeMs
          : undefined;

      if (repoRootPath) {
        const isGit = await ctx.workspace.isGitRepository(repoRootPath);
        if (ctx.isClosed()) return;
        if (isGit) {
          await ctx.workspace.pruneOrphanHiddenRefs({
            workspacePath: repoRootPath,
            activeThreadIds: ctx.state.threads.keys(),
            ...(maxRecoveryAgeMs !== undefined ? { maxRecoveryAgeMs } : {}),
          });
        }
      }

      if (ctx.isClosed()) return;
      ctx.store.completeReactorJob(job.jobId);
      return;
    }

    ctx.store.failReactorJob(job.jobId, `Unsupported git_snapshot action: ${action}`);
  } catch (error) {
    if (ctx.isClosed()) return;
    const message = error instanceof Error ? error.message : String(error);
    const retryAfterIso = new Date(Date.now() + 5_000).toISOString();
    ctx.store.failReactorJob(job.jobId, message, retryAfterIso);
  } finally {
    clearInterval(heartbeat);
  }
}
