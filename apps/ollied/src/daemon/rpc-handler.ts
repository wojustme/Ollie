/**
 * @fileoverview 多端 WebSocket RPC 帧路由器（Command 单写决策、Query 只读投影与提交后副作用调度）。
 *
 * 架构职责（对应 `docs/01-architecture-overview.md` 与 `docs/02-storage-and-event-engine.md`）：
 * 1. **游标追赶 (`sub`)**：按客户端上报的 `afterSeq` 从事件表严格递增回放增量事件，
 *    支撑 TUI `tmux` 式挂起续接与 Web / Desktop 断线重连零丢帧。
 * 2. **单写命令管线 (`cmd`)**：调用 `@ollie/core` 纯函数 Decider 生成领域事件，
 *    经 `SqliteStateStore.commitDecision` 原子写入事件日志、读模型投影、Reactor 任务和幂等回执，
 *    提交后再更新内存投影、向订阅者广播并触发提交后副作用（Reactor 唤醒、Live Steer、审批解锁、Git 回滚等）。
 * 3. **只读查询 (`qry`)**：提供 `workbench.bootstrap`、`thread.get`（含活跃 L1 检查点）、
 *    `thread.diff`（基于 Git Hidden Refs 计算精确补丁）、`approvals.list_pending` 与 `bots.list`。
 */

import {
  DEFAULT_COMPACTION_POLICY,
  OllieError,
  type CompactionCheckpointRecord,
  type EventEnvelope,
  type ProjectRecord,
  type RpcClientFrame,
  type RpcServerFrame,
  type ThreadDetailView,
  type ThreadDiffView,
  type TurnArtifactFootprint,
  type WorkbenchBootstrapView,
} from "@ollie/contracts";
import { decideProjectDelete, decideProjectUpdate, decideThreadCommand } from "@ollie/core";
import { LOCAL_OWNER_USER_ID, type ReactorJobDraft } from "@ollie/storage";
import {
  handleAccountCommand,
  handleAccountsListQuery,
  isAccountCommand,
  sortAccounts,
} from "./account-handler.ts";
import type { ApprovalGate } from "./approval-gate.ts";
import { maybeBuildCompactionJobDraft } from "./compaction-worker.ts";
import {
  buildThreadDeleteGitSnapshotJobs,
  resolveAgentRunConcurrencyKey,
} from "./git-gc-worker.ts";
import { applyMemoryProjections, persistEventProjections } from "./projections.ts";
import type { DaemonRuntimeContext } from "./types.ts";
import { cleanupScratchDirectory } from "./workspace-resolver.ts";

/**
 * 处理单条来自 WS 客户端或内部通道的 RPC 上行帧（`ping` / `sub` / `qry` / `cmd`）。
 */
export function handleRpcFrame(
  ctx: DaemonRuntimeContext,
  approvalGate: ApprovalGate,
  frame: RpcClientFrame,
  emitToClient: (serverFrame: RpcServerFrame) => void,
  now = new Date().toISOString(),
): void {
  if (frame.type === "ping") {
    emitToClient({ type: "pong", ts: frame.ts });
    return;
  }

  if (frame.type === "sub") {
    const missed = ctx.store.readEventsAfter(frame.afterSeq);
    for (const envelope of missed) {
      emitToClient({ type: "evt", envelope });
    }
    emitToClient({
      type: "sub_ack",
      requestId: frame.requestId,
      replayedCount: missed.length,
      currentSeq: ctx.store.getCurrentSeq(),
    });
    return;
  }

  if (frame.type === "qry") {
    handleQueryFrame(ctx, frame, emitToClient);
    return;
  }

  try {
    const actorUserId = frame.envelope.actorUserId || LOCAL_OWNER_USER_ID;
    const cmd = frame.envelope.command;

    if (isAccountCommand(cmd)) {
      handleAccountCommand(ctx, frame, cmd, actorUserId, now, emitToClient);
      return;
    }

    if (cmd.type === "project.create") {
      const project: ProjectRecord = {
        projectId: cmd.projectId,
        slug: cmd.slug,
        name: cmd.name,
        repoRootPath: cmd.repoRootPath,
        worktreePolicy: cmd.worktreePolicy,
        defaultAgent: cmd.defaultAgent,
        defaultModel: cmd.defaultModel,
        approvalPolicy: cmd.approvalPolicy ?? "on_request",
        systemPrompt: cmd.systemPrompt ?? "",
        compaction: { ...DEFAULT_COMPACTION_POLICY, ...cmd.compaction },
        autoClaimPatterns: cmd.autoClaimPatterns ?? [],
        version: 1,
        createdAt: now,
        updatedAt: now,
      };

      const committed = ctx.store.commitDecision({
        idempotencyKey: frame.envelope.idempotencyKey,
        commandType: cmd.type,
        actorUserId,
        streamScope: `project:${project.projectId}`,
        now,
        events: [{ type: "project.created", project }],
        applyProjections: (db) => {
          ctx.store.upsertProject(project, db);
        },
      });

      if (!committed.deduplicated) {
        ctx.state.projects.set(project.projectId, project);
        ctx.broadcast(committed.committedEvents);
      }

      emitToClient({
        type: "res",
        requestId: frame.requestId,
        ok: true,
        data: committed.receipt,
        lastEventSeq: committed.receipt.lastEventSeq,
      });
      return;
    }

    if (cmd.type === "project.update") {
      const events = decideProjectUpdate(ctx.state.projects.get(cmd.projectId) ?? null, {
        ...frame.envelope,
        actorUserId,
        issuedAt: now,
        command: cmd,
      });

      const committed = ctx.store.commitDecision({
        idempotencyKey: frame.envelope.idempotencyKey,
        commandType: cmd.type,
        actorUserId,
        streamScope: `project:${cmd.projectId}`,
        now,
        events,
        applyProjections: (db) => {
          persistEventProjections(ctx.store, ctx.state, events, actorUserId, now, db);
        },
      });

      if (!committed.deduplicated) {
        applyMemoryProjections(ctx.state, events, actorUserId, now);
        ctx.broadcast(committed.committedEvents);
      }

      emitToClient({
        type: "res",
        requestId: frame.requestId,
        ok: true,
        data: committed.receipt,
        lastEventSeq: committed.receipt.lastEventSeq,
      });
      return;
    }

    if (cmd.type === "project.delete") {
      const events = decideProjectDelete(ctx.state.projects.get(cmd.projectId) ?? null, {
        ...frame.envelope,
        actorUserId,
        issuedAt: now,
        command: cmd,
      });

      const committed = ctx.store.commitDecision({
        idempotencyKey: frame.envelope.idempotencyKey,
        commandType: cmd.type,
        actorUserId,
        streamScope: `project:${cmd.projectId}`,
        now,
        events,
        applyProjections: (db) => {
          persistEventProjections(ctx.store, ctx.state, events, actorUserId, now, db);
        },
      });

      if (!committed.deduplicated) {
        applyMemoryProjections(ctx.state, events, actorUserId, now);
        ctx.broadcast(committed.committedEvents);
      }

      emitToClient({
        type: "res",
        requestId: frame.requestId,
        ok: true,
        data: committed.receipt,
        lastEventSeq: committed.receipt.lastEventSeq,
      });
      return;
    }

    if (
      cmd.type === "thread.create" ||
      cmd.type === "thread.switch_agent" ||
      cmd.type === "thread.assign_project" ||
      cmd.type === "thread.rename" ||
      cmd.type === "thread.delete" ||
      cmd.type === "thread.rollback_to_turn" ||
      cmd.type === "turn.submit" ||
      cmd.type === "turn.steer" ||
      cmd.type === "turn.mark_started" ||
      cmd.type === "turn.request_approval" ||
      cmd.type === "approval.decide" ||
      cmd.type === "turn.complete" ||
      cmd.type === "turn.fail" ||
      cmd.type === "turn.cancel"
    ) {
      if (cmd.type === "thread.assign_project" && cmd.projectId !== null) {
        if (!ctx.state.projects.has(cmd.projectId)) {
          throw new OllieError("not_found", `Project ${cmd.projectId} not found`);
        }
      }

      const targetThreadId =
        "threadId" in cmd && cmd.threadId
          ? cmd.threadId
          : [...ctx.state.pendingApprovals.values()].find(
              (a) =>
                cmd.type === "approval.decide" &&
                (a.approvalId === cmd.approvalRef ||
                  a.shortCode.toUpperCase() === cmd.approvalRef.toUpperCase()),
            )?.threadId ?? "";

      // 若删除带有运行中回合的会话：先主动中止对应 CLI 驱动并拒绝挂起审批，再以 force=true 通过纯领域决策
      let effectiveCmd = cmd;
      if (cmd.type === "thread.delete") {
        const existingThread = ctx.state.threads.get(targetThreadId);
        if (existingThread?.runningTurnId) {
          ctx.abortActiveTurnExecution(existingThread.runningTurnId);
          approvalGate.denyWhere(
            (w) => w.threadId === targetThreadId,
            "Thread deleted while awaiting approval",
          );
          effectiveCmd = { ...cmd, force: true };
        }
      }

      const decidedEvents = decideThreadCommand(
        {
          thread: ctx.state.threads.get(targetThreadId) ?? null,
          turns: ctx.state.turnsByThread.get(targetThreadId) ?? [],
          pendingApprovals: [...ctx.state.pendingApprovals.values()],
        },
        { ...frame.envelope, command: effectiveCmd, actorUserId, issuedAt: now },
      );

      // 当取消正在等待审批的回合时，在同一原子事务中前置发出 turn.approval_decided(denied)，
      // 使所有在线客户端立刻收起审批横幅，避免审批卡片残留
      const events: EventEnvelope["event"][] = [...decidedEvents];
      if (cmd.type === "turn.cancel") {
        const autoDenied: EventEnvelope["event"][] = [];
        for (const apr of ctx.state.pendingApprovals.values()) {
          if (apr.turnId === cmd.turnId && apr.status === "pending") {
            autoDenied.push({
              type: "turn.approval_decided",
              approvalId: apr.approvalId,
              shortCode: apr.shortCode,
              threadId: apr.threadId,
              turnId: apr.turnId,
              decision: "denied",
              decidedBy: actorUserId,
              surface: "web",
              reason: cmd.reason || "Turn cancelled",
            });
          }
        }
        if (autoDenied.length > 0) {
          events.unshift(...autoDenied);
        }
      }

      // 构造随事件同事务落盘的 Outbox Reactor 任务（agent_run / compaction / git_snapshot）
      const reactorJobs: ReactorJobDraft[] = [];
      if (cmd.type === "turn.submit") {
        reactorJobs.push({
          queueKind: "agent_run",
          concurrencyKey: resolveAgentRunConcurrencyKey(ctx, targetThreadId),
          payload: { threadId: targetThreadId, turnId: cmd.turnId },
        });
      } else if (cmd.type === "turn.complete") {
        const compactionJob = maybeBuildCompactionJobDraft(ctx, targetThreadId, {
          turnId: cmd.turnId,
          answerText: cmd.answerText,
          usage: cmd.usage,
        });
        if (compactionJob) {
          reactorJobs.push(compactionJob);
        }
      } else if (cmd.type === "thread.delete") {
        reactorJobs.push(...buildThreadDeleteGitSnapshotJobs(ctx, targetThreadId));
      }

      const committed = ctx.store.commitDecision({
        idempotencyKey: frame.envelope.idempotencyKey,
        commandType: cmd.type,
        actorUserId,
        streamScope: `thread:${targetThreadId}`,
        now,
        events,
        reactorJobs,
        applyProjections: (db) => {
          persistEventProjections(ctx.store, ctx.state, events, actorUserId, now, db);
        },
      });

      if (!committed.deduplicated) {
        applyMemoryProjections(ctx.state, events, actorUserId, now);
        ctx.broadcast(committed.committedEvents);
        triggerPostCommitSideEffects(ctx, approvalGate, events);
      }

      emitToClient({
        type: "res",
        requestId: frame.requestId,
        ok: true,
        data: committed.receipt,
        lastEventSeq: committed.receipt.lastEventSeq,
      });
      return;
    }

    throw new OllieError("invalid_input", `Command ${cmd.type} handler pending`);
  } catch (err) {
    const ollieErr =
      err instanceof OllieError
        ? err
        : new OllieError("internal_error", err instanceof Error ? err.message : String(err));
    emitToClient({
      type: "res",
      requestId: frame.requestId,
      ok: false,
      error: {
        code: ollieErr.code,
        message: ollieErr.message,
        retryable: ollieErr.retryable,
      },
    });
  }
}

/**
 * 处理只读查询帧（`workbench.bootstrap` / `thread.get` / `thread.diff` / `approvals.list_pending` / `bots.list`）。
 */
function handleQueryFrame(
  ctx: DaemonRuntimeContext,
  frame: Extract<RpcClientFrame, { type: "qry" }>,
  emitToClient: (serverFrame: RpcServerFrame) => void,
): void {
  const currentSeq = ctx.store.getCurrentSeq();
  const { query } = frame;

  if (query.type === "workbench.bootstrap") {
    const checkpoints: CompactionCheckpointRecord[] = [];
    for (const list of ctx.state.checkpointsByThread.values()) {
      for (const ckpt of list) {
        if (ckpt.status === "active") {
          checkpoints.push(ckpt);
        }
      }
    }
    const bootstrap: WorkbenchBootstrapView = {
      currentSeq,
      projects: [...ctx.state.projects.values()],
      recentThreads: [...ctx.state.threads.values()],
      pendingApprovals: [...ctx.state.pendingApprovals.values()],
      bots: [],
      checkpoints,
      accounts: sortAccounts(ctx.state.accounts.values()),
    };
    emitToClient({
      type: "res",
      requestId: frame.requestId,
      ok: true,
      lastEventSeq: currentSeq,
      data: bootstrap,
    });
    return;
  }

  if (query.type === "thread.get") {
    const thread = ctx.state.threads.get(query.threadId);
    if (!thread) {
      emitToClient({
        type: "res",
        requestId: frame.requestId,
        ok: false,
        error: {
          code: "not_found",
          message: `Thread ${query.threadId} not found`,
          retryable: false,
        },
      });
      return;
    }
    const turns = ctx.state.turnsByThread.get(query.threadId) ?? [];
    const footprints: Record<string, TurnArtifactFootprint> = {};
    for (const t of turns) {
      const fp = ctx.state.footprintsByTurn.get(t.turnId);
      if (fp) footprints[t.turnId] = fp;
    }
    const pendingApprovals = [...ctx.state.pendingApprovals.values()].filter(
      (a) => a.threadId === query.threadId && a.status === "pending",
    );
    const checkpoints = (ctx.state.checkpointsByThread.get(query.threadId) ?? []).filter(
      (c) => c.status === "active",
    );
    const detail: ThreadDetailView = { thread, turns, footprints, pendingApprovals, checkpoints };
    emitToClient({
      type: "res",
      requestId: frame.requestId,
      ok: true,
      lastEventSeq: currentSeq,
      data: detail,
    });
    return;
  }

  if (query.type === "approvals.list_pending") {
    const list = [...ctx.state.pendingApprovals.values()].filter((apr) => {
      if (apr.status !== "pending") return false;
      if (!query.projectId) return true;
      return ctx.state.threads.get(apr.threadId)?.projectId === query.projectId;
    });
    emitToClient({
      type: "res",
      requestId: frame.requestId,
      ok: true,
      lastEventSeq: currentSeq,
      data: list,
    });
    return;
  }

  if (query.type === "bots.list") {
    emitToClient({
      type: "res",
      requestId: frame.requestId,
      ok: true,
      lastEventSeq: currentSeq,
      data: [],
    });
    return;
  }

  if (query.type === "accounts.list") {
    handleAccountsListQuery(ctx, frame.requestId, query, currentSeq, emitToClient);
    return;
  }

  if (query.type === "thread.diff") {
    void resolveThreadDiffQuery(ctx, query.threadId, query.turnSeq)
      .then((diffView) => {
        emitToClient({
          type: "res",
          requestId: frame.requestId,
          ok: true,
          lastEventSeq: ctx.store.getCurrentSeq(),
          data: diffView,
        });
      })
      .catch((err) => {
        emitToClient({
          type: "res",
          requestId: frame.requestId,
          ok: false,
          error: {
            code: err instanceof OllieError ? err.code : "internal_error",
            message: err instanceof Error ? err.message : String(err),
            retryable: false,
          },
        });
      });
    return;
  }

  emitToClient({
    type: "res",
    requestId: frame.requestId,
    ok: false,
    error: {
      code: "invalid_input",
      message: `Unsupported query type`,
      retryable: false,
    },
  });
}

/**
 * 基于 Git 隐藏引用（`refs/ollie/threads/<id>/turns/<seq>/(pre|post)`）计算会话或单轮的代码 Diff。
 */
async function resolveThreadDiffQuery(
  ctx: DaemonRuntimeContext,
  threadId: string,
  turnSeq?: number,
): Promise<ThreadDiffView> {
  const thread = ctx.state.threads.get(threadId);
  if (!thread) {
    throw new OllieError("not_found", `Thread ${threadId} not found`);
  }
  if (!thread.projectId) {
    return {
      threadId,
      fromRef: "",
      toRef: "",
      files: [],
    };
  }
  const project = ctx.state.projects.get(thread.projectId);
  if (!project) {
    throw new OllieError("not_found", `Project ${thread.projectId} not found`);
  }

  const worktree = thread.worktreeId ? ctx.state.worktrees.get(thread.worktreeId) : null;
  const workspacePath = worktree?.path ?? project.repoRootPath;
  const turns = (ctx.state.turnsByThread.get(threadId) ?? []).filter((t) => t.state !== "discarded");

  let fromRef: string | null = null;
  let toRef: string | null = null;

  if (turnSeq !== undefined) {
    const target = turns.find((t) => t.seq === turnSeq);
    fromRef = target?.preGitRef ?? null;
    toRef = target?.postGitRef ?? null;
  } else {
    const firstWithPre = turns.find((t) => t.preGitRef);
    const lastWithPost = [...turns].reverse().find((t) => t.postGitRef);
    fromRef = firstWithPre?.preGitRef ?? worktree?.baseCommitSha ?? null;
    toRef = lastWithPost?.postGitRef ?? null;
  }

  if (!fromRef || !toRef) {
    return {
      threadId,
      fromRef: fromRef ?? "",
      toRef: toRef ?? "",
      files: [],
    };
  }

  const files = await ctx.workspace.diffRefs({ workspacePath, fromRef, toRef });
  return {
    threadId,
    fromRef,
    toRef,
    files: [...files],
  };
}

/**
 * 事务提交后的内存与宿主机副作用编排：
 * - `turn.queued` / `turn.completed`：立即异步唤醒 Reactor 消费新入队的执行或压缩任务；
 * - `turn.steered`：按能力位向运行中 CLI 注入盘中纠偏指令；
 * - `turn.cancelled`：中止子进程并拒绝该回合挂起审批；
 * - `thread.deleted`：中止残留子进程、拒绝审批并尽力清理 Scratch 目录；
 * - `turn.approval_decided`：唤醒对应 CLI 驱动的权限等待 Promise；
 * - `thread.history_rolled_back`：依据目标回合隐藏快照还原 Git 工作区文件。
 */
function triggerPostCommitSideEffects(
  ctx: DaemonRuntimeContext,
  approvalGate: ApprovalGate,
  events: readonly EventEnvelope["event"][],
): void {
  for (const ev of events) {
    if ((ev.type === "turn.queued" || ev.type === "turn.completed") && ctx.isReactorRunning()) {
      ctx.scheduleReactorPump();
    } else if (ev.type === "turn.steered") {
      const active = ctx.state.activeTurnExecutions.get(ev.turnId);
      if (active && active.driver.manifest.capabilities.steer && active.driver.steer) {
        void active.driver.steer(active.sessionRef, ev.steeringText);
      }
    } else if (ev.type === "turn.cancelled") {
      ctx.abortActiveTurnExecution(ev.turnId);
      approvalGate.denyWhere((w) => w.turnId === ev.turnId, ev.reason || "Turn cancelled");
    } else if (ev.type === "thread.deleted") {
      ctx.abortActiveTurnExecutionsForThread(ev.threadId);
      approvalGate.denyWhere(
        (w) => w.threadId === ev.threadId,
        "Thread deleted while awaiting approval",
      );
      cleanupScratchDirectory(ctx.config.homeDir, ev.threadId);
      if (ctx.isReactorRunning()) {
        ctx.scheduleReactorPump();
      }
    } else if (ev.type === "turn.approval_decided") {
      approvalGate.resolveDecision(
        ev.approvalId,
        ev.decision,
        ev.reason ?? `Decided via ${ev.surface} by ${ev.decidedBy}`,
      );
    } else if (ev.type === "thread.history_rolled_back") {
      const thread = ctx.state.threads.get(ev.threadId);
      const project = thread?.projectId ? ctx.state.projects.get(thread.projectId) ?? null : null;
      if (thread && project) {
        const turns = ctx.state.turnsByThread.get(ev.threadId) ?? [];
        const targetTurn = ev.targetTurnId
          ? turns.find((t) => t.turnId === ev.targetTurnId)
          : null;
        const firstTurn = turns[0];
        const targetRef = targetTurn?.postGitRef ?? firstTurn?.preGitRef ?? null;
        if (targetRef) {
          const worktree = thread.worktreeId ? ctx.state.worktrees.get(thread.worktreeId) : null;
          const workspacePath = worktree?.path ?? project.repoRootPath;
          void ctx.workspace.rollbackToRef({ workspacePath, targetRef }).catch(() => {
            // 非 Git 目录或快照已清理时静默降级，历史纪元回滚本身已原子生效
          });
        }
      }
    }
  }
}
