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
  clampExecutionModeToCeiling,
  DEFAULT_COMPACTION_POLICY,
  executionModeToLegacyApprovalPolicy,
  normalizeAgentExecutionMode,
  OllieError,
  resolveProjectDefaultExecutionMode,
  type AccountProbeResult,
  type CompactionCheckpointRecord,
  type EventEnvelope,
  type OllieCommand,
  type ProjectRecord,
  type RpcClientFrame,
  type RpcServerFrame,
  type ThreadDetailView,
  type ThreadDiffView,
  type TurnArtifactFootprint,
  type WorkbenchBootstrapView,
  type WorktreeStatusView,
} from "@ollie/contracts";
import { decideProjectDelete, decideProjectUpdate, decideThreadCommand } from "@ollie/core";
import { LOCAL_OWNER_USER_ID, type ReactorJobDraft } from "@ollie/storage";
import {
  handleAccountCommand,
  handleAccountProbeQuery,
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
import type { QuestionGate } from "./question-gate.ts";
import { maybeBuildTitleGenJobDraft } from "./title-worker.ts";
import type { DaemonRuntimeContext } from "./types.ts";
import { cleanupScratchDirectory, resolveWorkspacePath } from "./workspace-resolver.ts";

/**
 * 处理单条来自 WS 客户端或内部通道的 RPC 上行帧（`ping` / `sub` / `qry` / `cmd`）。
 */
export function handleRpcFrame(
  ctx: DaemonRuntimeContext,
  approvalGate: ApprovalGate,
  questionGate: QuestionGate,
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
      const maxExecutionMode = cmd.maxExecutionMode
        ? normalizeAgentExecutionMode(cmd.maxExecutionMode, "auto")
        : null;
      const rawDefaultMode =
        cmd.defaultExecutionMode !== undefined
          ? normalizeAgentExecutionMode(cmd.defaultExecutionMode, "supervised")
          : resolveProjectDefaultExecutionMode({
              approvalPolicy: cmd.approvalPolicy ?? "on_request",
            });
      const defaultExecutionMode = clampExecutionModeToCeiling(rawDefaultMode, maxExecutionMode);
      const project: ProjectRecord = {
        projectId: cmd.projectId,
        slug: cmd.slug,
        name: cmd.name,
        repoRootPath: cmd.repoRootPath,
        worktreePolicy: cmd.worktreePolicy,
        defaultAgent: cmd.defaultAgent,
        defaultModel: cmd.defaultModel,
        approvalPolicy: cmd.approvalPolicy ?? executionModeToLegacyApprovalPolicy(defaultExecutionMode),
        defaultExecutionMode,
        maxExecutionMode,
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

    if (cmd.type === "agent.register_custom") {
      const cfg = cmd.agent;
      const agentId = cfg.agentId.trim().toLowerCase();
      if (!/^[a-z][a-z0-9-]*$/.test(agentId)) {
        throw new OllieError("invalid_input", `Invalid custom agentId '${cfg.agentId}'`);
      }
      if (!cfg.displayName.trim() || !Array.isArray(cfg.command) || cfg.command.length === 0) {
        throw new OllieError("invalid_input", "Custom agent displayName and command are required");
      }
      const existingDriver = ctx.drivers.get(agentId);
      if (existingDriver && !existingDriver.manifest.custom && !ctx.state.customAgents.has(agentId)) {
        throw new OllieError("conflict", `Cannot override built-in agent '${agentId}'`);
      }
      const normalizedConfig = {
        ...cfg,
        agentId,
        displayName: cfg.displayName.trim(),
        command: cfg.command.map((c) => c.trim()).filter(Boolean),
        source: cfg.source ?? ("registered" as const),
      };
      const events: EventEnvelope["event"][] = [
        { type: "agent.custom_registered", agent: normalizedConfig },
      ];
      const committed = ctx.store.commitDecision({
        idempotencyKey: frame.envelope.idempotencyKey,
        commandType: cmd.type,
        actorUserId,
        streamScope: `agent:${agentId}`,
        now,
        events,
        applyProjections: (db) => {
          persistEventProjections(ctx.store, ctx.state, events, actorUserId, now, db);
        },
      });
      if (!committed.deduplicated) {
        applyMemoryProjections(ctx.state, events, actorUserId, now);
        ctx.registerCustomAgentDriver(normalizedConfig);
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

    if (cmd.type === "agent.remove_custom") {
      const agentId = cmd.agentId.trim().toLowerCase();
      if (!ctx.state.customAgents.has(agentId)) {
        throw new OllieError("not_found", `Custom agent '${agentId}' not found`);
      }
      const events: EventEnvelope["event"][] = [{ type: "agent.custom_removed", agentId }];
      const committed = ctx.store.commitDecision({
        idempotencyKey: frame.envelope.idempotencyKey,
        commandType: cmd.type,
        actorUserId,
        streamScope: `agent:${agentId}`,
        now,
        events,
        applyProjections: (db) => {
          persistEventProjections(ctx.store, ctx.state, events, actorUserId, now, db);
        },
      });
      if (!committed.deduplicated) {
        applyMemoryProjections(ctx.state, events, actorUserId, now);
        ctx.unregisterCustomAgentDriver(agentId);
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
      cmd.type === "worktree.apply_to_main" ||
      cmd.type === "worktree.commit" ||
      cmd.type === "worktree.merge" ||
      cmd.type === "worktree.revert_file"
    ) {
      void handleWorktreeLandingCommand(ctx, cmd)
        .then((result) => {
          emitToClient({
            type: "res",
            requestId: frame.requestId,
            ok: true,
            data: result,
            lastEventSeq: ctx.store.getCurrentSeq(),
          });
        })
        .catch((err) => {
          const ollieErr =
            err instanceof OllieError
              ? err
              : new OllieError("conflict", err instanceof Error ? err.message : String(err));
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
      cmd.type === "thread.update_approval_allowlist" ||
      cmd.type === "turn.submit" ||
      cmd.type === "turn.steer" ||
      cmd.type === "turn.mark_started" ||
      cmd.type === "turn.request_approval" ||
      cmd.type === "approval.decide" ||
      cmd.type === "turn.request_question" ||
      cmd.type === "question.answer" ||
      cmd.type === "turn.mark_cooldown_waiting" ||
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
          : cmd.type === "approval.decide"
            ? [...ctx.state.pendingApprovals.values()].find(
                (a) =>
                  a.approvalId === cmd.approvalRef ||
                  a.shortCode.toUpperCase() === cmd.approvalRef.toUpperCase(),
              )?.threadId ?? ""
            : cmd.type === "question.answer"
              ? [...ctx.state.pendingQuestions.values()].find(
                  (q) =>
                    q.questionId === cmd.questionRef ||
                    q.shortCode.toUpperCase() === cmd.questionRef.toUpperCase(),
                )?.threadId ?? ""
              : "";

      // 若删除带有运行中回合的会话：先主动中止对应 CLI 驱动并拒绝挂起审批与提问，再以 force=true 通过纯领域决策
      let effectiveCmd = cmd;
      if (cmd.type === "thread.delete") {
        const existingThread = ctx.state.threads.get(targetThreadId);
        if (existingThread?.runningTurnId) {
          ctx.abortActiveTurnExecution(existingThread.runningTurnId);
          approvalGate.denyWhere(
            (w) => w.threadId === targetThreadId,
            "Thread deleted while awaiting approval",
          );
          questionGate.cancelWhere((w) => w.threadId === targetThreadId);
          effectiveCmd = { ...cmd, force: true };
        }
      }

      // 统一 4 档执行模式项目天花板夹紧
      if (effectiveCmd.type === "thread.create") {
        const proj = effectiveCmd.projectId ? ctx.state.projects.get(effectiveCmd.projectId) ?? null : null;
        const rawMode = effectiveCmd.preferredAgentMode
          ? normalizeAgentExecutionMode(effectiveCmd.preferredAgentMode, "supervised")
          : proj
            ? resolveProjectDefaultExecutionMode(proj)
            : "supervised";
        const clamped = clampExecutionModeToCeiling(rawMode, proj?.maxExecutionMode);
        effectiveCmd = { ...effectiveCmd, preferredAgentMode: clamped };
      } else if (effectiveCmd.type === "thread.switch_agent" && effectiveCmd.agentMode !== undefined) {
        const th = ctx.state.threads.get(targetThreadId);
        const proj = th?.projectId ? ctx.state.projects.get(th.projectId) ?? null : null;
        const clamped = clampExecutionModeToCeiling(
          normalizeAgentExecutionMode(effectiveCmd.agentMode, "supervised"),
          proj?.maxExecutionMode,
        );
        effectiveCmd = { ...effectiveCmd, agentMode: clamped };
      } else if (effectiveCmd.type === "turn.submit" && effectiveCmd.agentModeOverride !== undefined && effectiveCmd.agentModeOverride !== null) {
        const th = ctx.state.threads.get(targetThreadId);
        const proj = th?.projectId ? ctx.state.projects.get(th.projectId) ?? null : null;
        const clamped = clampExecutionModeToCeiling(
          normalizeAgentExecutionMode(effectiveCmd.agentModeOverride, "supervised"),
          proj?.maxExecutionMode,
        );
        effectiveCmd = { ...effectiveCmd, agentModeOverride: clamped };
      }

      const decidedEvents = decideThreadCommand(
        {
          thread: ctx.state.threads.get(targetThreadId) ?? null,
          turns: ctx.state.turnsByThread.get(targetThreadId) ?? [],
          pendingApprovals: [...ctx.state.pendingApprovals.values()],
          pendingQuestions: [...ctx.state.pendingQuestions.values()],
        },
        { ...frame.envelope, command: effectiveCmd, actorUserId, issuedAt: now },
      );

      // 当取消正在等待审批或提问的回合时，在同一原子事务中前置发出拒绝/取消事件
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
        for (const qst of ctx.state.pendingQuestions.values()) {
          if (qst.turnId === cmd.turnId && qst.status === "pending") {
            autoDenied.push({
              type: "turn.question_answered",
              questionId: qst.questionId,
              shortCode: qst.shortCode,
              threadId: qst.threadId,
              turnId: qst.turnId,
              cancelled: true,
              answers: null,
              answeredBy: actorUserId,
              surface: "web",
            });
          }
        }
        if (autoDenied.length > 0) {
          events.unshift(...autoDenied);
        }
      }

      // 构造随事件同事务落盘的 Outbox Reactor 任务（agent_run / title_gen / compaction / git_snapshot）
      const reactorJobs: ReactorJobDraft[] = [];
      if (cmd.type === "turn.submit") {
        reactorJobs.push({
          queueKind: "agent_run",
          concurrencyKey: resolveAgentRunConcurrencyKey(ctx, targetThreadId),
          payload: { threadId: targetThreadId, turnId: cmd.turnId },
        });
        const titleJob = maybeBuildTitleGenJobDraft(ctx, targetThreadId, {
          turnId: cmd.turnId,
          promptText: cmd.promptText,
          ...(cmd.attachments ? { attachments: cmd.attachments } : {}),
          ...(cmd.agentOverride ? { agentOverride: cmd.agentOverride } : {}),
          ...(cmd.modelOverride ? { modelOverride: cmd.modelOverride } : {}),
        });
        if (titleJob) {
          reactorJobs.push(titleJob);
        }
      } else if (cmd.type === "turn.mark_cooldown_waiting") {
        reactorJobs.push({
          queueKind: "agent_run",
          concurrencyKey: resolveAgentRunConcurrencyKey(ctx, targetThreadId),
          runAfter: cmd.resetAt,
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
        triggerPostCommitSideEffects(ctx, approvalGate, questionGate, events);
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
      pendingQuestions: [...ctx.state.pendingQuestions.values()],
      customAgents: [...ctx.state.customAgents.values()],
      bots: [],
      checkpoints,
      accounts: sortAccounts(ctx.state.accounts.values()),
      worktrees: [...ctx.state.worktrees.values()],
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
    const pendingQuestions = [...ctx.state.pendingQuestions.values()].filter(
      (q) => q.threadId === query.threadId && q.status === "pending",
    );
    const childThreads = [...ctx.state.threads.values()].filter(
      (t) => t.parentThreadId === query.threadId,
    );
    const checkpoints = (ctx.state.checkpointsByThread.get(query.threadId) ?? []).filter(
      (c) => c.status === "active",
    );
    const worktree = thread.worktreeId ? ctx.state.worktrees.get(thread.worktreeId) ?? null : null;
    const detail: ThreadDetailView = {
      thread,
      turns,
      footprints,
      pendingApprovals,
      pendingQuestions,
      childThreads,
      checkpoints,
      worktree,
    };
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

  if (query.type === "questions.list_pending") {
    const list = [...ctx.state.pendingQuestions.values()].filter((qst) => {
      if (qst.status !== "pending") return false;
      if (query.threadId && qst.threadId !== query.threadId) return false;
      return true;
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

  if (query.type === "agents.list_custom") {
    emitToClient({
      type: "res",
      requestId: frame.requestId,
      ok: true,
      lastEventSeq: currentSeq,
      data: [...ctx.state.customAgents.values()],
    });
    return;
  }

  if (query.type === "agents.refresh_models") {
    void resolveRefreshModelsQuery(ctx, query.agentId)
      .then((catalogs) => {
        emitToClient({
          type: "res",
          requestId: frame.requestId,
          ok: true,
          lastEventSeq: ctx.store.getCurrentSeq(),
          data: catalogs,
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

  if (query.type === "account.probe") {
    handleAccountProbeQuery(ctx, frame.requestId, query, currentSeq, emitToClient);
    return;
  }

  if (query.type === "search.threads") {
    const hits = ctx.store.searchThreads(query.query, query.limit ?? 25);
    emitToClient({
      type: "res",
      requestId: frame.requestId,
      ok: true,
      lastEventSeq: currentSeq,
      data: hits,
    });
    return;
  }

  if (query.type === "worktree.status") {
    void resolveWorktreeStatusQuery(ctx, query.threadId)
      .then((statusView) => {
        emitToClient({
          type: "res",
          requestId: frame.requestId,
          ok: true,
          lastEventSeq: ctx.store.getCurrentSeq(),
          data: statusView,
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

async function resolveRefreshModelsQuery(
  ctx: DaemonRuntimeContext,
  agentId?: string,
) {
  const entries = [...ctx.drivers.entries()].filter(([id]) => !agentId || id === agentId);
  return Promise.all(
    entries.map(async ([id, driver]) => {
      const models = (await (driver.refreshModels ? driver.refreshModels() : driver.listModels?.())) ?? [];
      if (models.length > 0) {
        ctx.store.upsertAgentModelCatalog(
          id,
          models.map((m) => ({
            id: m.id,
            displayName: m.displayName,
            contextWindow: m.contextWindow,
            ...(m.isDefault ? { isDefault: true } : {}),
            ...(m.supportedReasoningEfforts
              ? { supportedReasoningEfforts: [...m.supportedReasoningEfforts] }
              : {}),
            ...(m.defaultReasoningEffort ? { defaultReasoningEffort: m.defaultReasoningEffort } : {}),
          })),
          "refresh",
        );
      }
      return { agentId: id, models };
    }),
  );
}

/**
 * 查询会话绑定 Git Worktree（或项目目录）的实时分支、脏文件与领先/落后提交状态。
 */
async function resolveWorktreeStatusQuery(
  ctx: DaemonRuntimeContext,
  threadId: string,
): Promise<WorktreeStatusView> {
  const thread = ctx.state.threads.get(threadId);
  if (!thread) {
    throw new OllieError("not_found", `Thread ${threadId} not found`);
  }
  if (!thread.projectId) {
    return {
      worktree: null,
      branchName: null,
      dirtyFiles: 0,
      aheadCount: 0,
      behindCount: 0,
      hasChanges: false,
    };
  }
  const project = ctx.state.projects.get(thread.projectId);
  if (!project) {
    throw new OllieError("not_found", `Project ${thread.projectId} not found`);
  }

  const worktree = thread.worktreeId ? ctx.state.worktrees.get(thread.worktreeId) ?? null : null;
  const workspacePath = worktree?.path ?? project.repoRootPath;
  const isGit = await ctx.workspace.isGitRepository(workspacePath);
  if (!isGit) {
    return {
      worktree,
      branchName: worktree?.branchName ?? null,
      dirtyFiles: 0,
      aheadCount: 0,
      behindCount: 0,
      hasChanges: false,
    };
  }

  const baseRef = worktree?.baseCommitSha ?? (await ctx.workspace.getHeadCommitSha(project.repoRootPath));
  const status = await ctx.workspace.getWorktreeStatus({ workspacePath, baseRef });

  if (worktree) {
    const updated = {
      ...worktree,
      headCommitSha: status.headCommitSha ?? worktree.headCommitSha,
      dirtyFiles: status.dirtyFiles,
      aheadCount: status.aheadCount,
      behindCount: status.behindCount,
      updatedAt: new Date().toISOString(),
    };
    ctx.state.worktrees.set(worktree.worktreeId, updated);
    ctx.store.upsertWorktree(updated);
    return {
      worktree: updated,
      branchName: status.branchName ?? updated.branchName,
      dirtyFiles: status.dirtyFiles,
      aheadCount: status.aheadCount,
      behindCount: status.behindCount,
      hasChanges: status.hasChanges,
    };
  }

  return {
    worktree: null,
    branchName: status.branchName,
    dirtyFiles: status.dirtyFiles,
    aheadCount: status.aheadCount,
    behindCount: status.behindCount,
    hasChanges: status.hasChanges,
  };
}

/**
 * 执行隔离 Worktree 代码落地命令（Apply Patch 到主工作区 / Commit / Merge / 单文件 Revert）。
 */
async function handleWorktreeLandingCommand(
  ctx: DaemonRuntimeContext,
  cmd: Extract<
    OllieCommand,
    | { type: "worktree.apply_to_main" }
    | { type: "worktree.commit" }
    | { type: "worktree.merge" }
    | { type: "worktree.revert_file" }
  >,
): Promise<Record<string, unknown>> {
  const thread = ctx.state.threads.get(cmd.threadId);
  if (!thread) {
    throw new OllieError("not_found", `Thread ${cmd.threadId} not found`);
  }
  if (thread.runningTurnId) {
    throw new OllieError("conflict", "Cannot modify worktree while a turn is running");
  }
  if (!thread.projectId) {
    throw new OllieError("invalid_input", "Scratch thread is not bound to a Git project");
  }
  const project = ctx.state.projects.get(thread.projectId);
  if (!project) {
    throw new OllieError("not_found", `Project ${thread.projectId} not found`);
  }
  const worktree = thread.worktreeId ? ctx.state.worktrees.get(thread.worktreeId) ?? null : null;
  const workspacePath = worktree?.path ?? project.repoRootPath;

  if (cmd.type === "worktree.apply_to_main") {
    if (!worktree) {
      throw new OllieError("invalid_input", "Thread does not have an isolated worktree to apply");
    }
    const result = await ctx.workspace.applyWorktreeToMain({
      repoRootPath: project.repoRootPath,
      worktreePath: worktree.path,
      baseRef: worktree.baseCommitSha,
    });
    return { ok: true, action: "apply_to_main", ...result };
  }

  if (cmd.type === "worktree.commit") {
    const result = await ctx.workspace.commitWorktreeChanges({
      worktreePath: workspacePath,
      message: cmd.message,
    });
    if (worktree) {
      const updated = {
        ...worktree,
        headCommitSha: result.commitSha,
        dirtyFiles: 0,
        updatedAt: new Date().toISOString(),
      };
      ctx.state.worktrees.set(worktree.worktreeId, updated);
      ctx.store.upsertWorktree(updated);
    }
    return { ok: true, action: "commit", ...result };
  }

  if (cmd.type === "worktree.merge") {
    if (!worktree) {
      throw new OllieError("invalid_input", "Thread does not have an isolated worktree branch to merge");
    }
    // 若 worktree 仍有未提交变更，拒绝静默丢弃并提示先 Commit 或 Apply
    const wtStatus = await ctx.workspace.getWorktreeStatus({
      workspacePath: worktree.path,
      baseRef: worktree.baseCommitSha,
    });
    if (wtStatus.dirtyFiles > 0) {
      throw new OllieError(
        "conflict",
        `Worktree has ${wtStatus.dirtyFiles} uncommitted file(s). Commit them before merging.`,
      );
    }
    const result = await ctx.workspace.mergeWorktreeBranch({
      repoRootPath: project.repoRootPath,
      branchName: worktree.branchName,
      ...(cmd.strategy ? { strategy: cmd.strategy } : {}),
    });
    return { ok: true, action: "merge", ...result };
  }

  // `worktree.revert_file`：将单个文件恢复至指定轮次执行前快照或线程基线
  const turns = (ctx.state.turnsByThread.get(cmd.threadId) ?? []).filter(
    (t) => t.state !== "discarded",
  );
  let targetRef: string | null = null;
  if (cmd.targetTurnSeq !== undefined) {
    targetRef = turns.find((t) => t.seq === cmd.targetTurnSeq)?.preGitRef ?? null;
  } else {
    targetRef = turns.find((t) => t.preGitRef)?.preGitRef ?? worktree?.baseCommitSha ?? "HEAD";
  }
  if (!targetRef) {
    throw new OllieError("not_found", "No baseline Git snapshot ref available for file revert");
  }
  const result = await ctx.workspace.revertFileToRef({
    workspacePath,
    targetRef,
    filePath: cmd.filePath,
  });
  return { ok: true, operation: "revert_file", ...result };
}

/**
 * 事务提交后的内存与宿主机副作用编排：
 */
function triggerPostCommitSideEffects(
  ctx: DaemonRuntimeContext,
  approvalGate: ApprovalGate,
  questionGate: QuestionGate,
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
      questionGate.cancelWhere((w) => w.turnId === ev.turnId);
    } else if (ev.type === "thread.deleted") {
      ctx.abortActiveTurnExecutionsForThread(ev.threadId);
      approvalGate.denyWhere(
        (w) => w.threadId === ev.threadId,
        "Thread deleted while awaiting approval",
      );
      questionGate.cancelWhere((w) => w.threadId === ev.threadId);
      cleanupScratchDirectory(ctx.config.homeDir, ev.threadId);
      if (ctx.isReactorRunning()) {
        ctx.scheduleReactorPump();
      }
    } else if (ev.type === "turn.approval_decided") {
      approvalGate.resolveDecision(
        ev.approvalId,
        ev.decision,
        ev.reason ?? `Decided via ${ev.surface} by ${ev.decidedBy}`,
        ev.selectedOptionId,
      );
    } else if (ev.type === "turn.question_answered") {
      questionGate.resolveAnswer(ev.questionId, ev.cancelled ? "cancelled" : "answered", ev.answers);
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
