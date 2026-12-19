/**
 * @fileoverview 守护进程读模型投影持久化、启动水合与内存热态同步模块。
 *
 * 架构职责（对应 `docs/02-storage-and-event-engine.md` 的单写投影管道）：
 * 1. `hydrateStateFromStorage`：在 `ollied` 启动时从 SQLite 读投影表一次性恢复内存热态，
 *    并计算审批短码（`A100+`）的起始递增水位，防止重启后短码冲突。
 * 2. `persistEventProjections`：在 `SqliteStateStore.commitDecision` 开启的同一个 WAL 事务中，
 *    将领域事件列表原子落盘到各投影表（`projects` / `threads` / `turns` / `approvals` 等）。
 * 3. `applyMemoryProjections`：在事务提交成功后（或流式临时事件落盘后），
 *    将同一批事件无副作用地投影到 `DaemonState` 内存 Map，确保内存态与 SQLite 严格同构。
 */

import type { ByosAccountPool } from "@ollie/agents";
import type { EventEnvelope, TurnRecord, WorktreeRecord } from "@ollie/contracts";
import type { SqliteStateStore } from "@ollie/storage";
import { upsertToolActivityList, type DaemonState } from "./types.ts";

/**
 * 启动时从 SQLite 全量水合热态投影，返回下一个可用的审批短码序号。
 */
export function hydrateStateFromStorage(
  store: SqliteStateStore,
  state: DaemonState,
  initialApprovalSeq = 100,
  accountPool?: ByosAccountPool,
): { nextApprovalSeq: number; nextQuestionSeq: number } {
  let nextApprovalSeq = initialApprovalSeq;
  let nextQuestionSeq = 100;

  for (const project of store.listProjects()) {
    state.projects.set(project.projectId, project);
  }
  for (const wt of store.listWorktrees()) {
    state.worktrees.set(wt.worktreeId, wt);
  }
  for (const thread of store.listThreads()) {
    state.threads.set(thread.threadId, thread);
    state.turnsByThread.set(thread.threadId, []);
  }
  for (const turn of store.listAllTurns()) {
    const list = state.turnsByThread.get(turn.threadId) ?? [];
    list.push(turn);
    state.turnsByThread.set(turn.threadId, list);
  }
  for (const fp of store.listAllFootprints()) {
    state.footprintsByTurn.set(fp.turnId, fp);
  }
  for (const apr of store.listPendingApprovals()) {
    state.pendingApprovals.set(apr.approvalId, apr);
    const numeric = Number.parseInt(apr.shortCode.replace(/^A/i, ""), 10);
    if (Number.isFinite(numeric) && numeric >= nextApprovalSeq) {
      nextApprovalSeq = numeric + 1;
    }
  }
  for (const qst of store.listPendingQuestions()) {
    state.pendingQuestions.set(qst.questionId, qst);
    const numeric = Number.parseInt(qst.shortCode.replace(/^Q/i, ""), 10);
    if (Number.isFinite(numeric) && numeric >= nextQuestionSeq) {
      nextQuestionSeq = numeric + 1;
    }
  }
  for (const cfg of store.listCustomAgents()) {
    state.customAgents.set(cfg.agentId, cfg);
  }
  for (const ckpt of store.listActiveCheckpoints()) {
    const list = state.checkpointsByThread.get(ckpt.threadId) ?? [];
    list.push(ckpt);
    state.checkpointsByThread.set(ckpt.threadId, list);
  }
  for (const account of store.listAccounts()) {
    state.accounts.set(account.accountId, account);
    accountPool?.register(account);
  }

  return { nextApprovalSeq, nextQuestionSeq };
}

/**
 * 同步更新指定 Worktree 在 SQLite 与内存投影中的生命周期状态（例如 `cleanup_worktree` 完成后置为 `cleaned`）。
 */
export function markWorktreeStatus(
  store: SqliteStateStore,
  state: DaemonState,
  worktreeId: string,
  status: WorktreeRecord["status"],
  now = new Date().toISOString(),
): WorktreeRecord | null {
  if (!worktreeId) return null;
  const existing =
    state.worktrees.get(worktreeId) ??
    store.listWorktrees().find((w) => w.worktreeId === worktreeId) ??
    null;
  if (!existing) return null;

  const updated: WorktreeRecord = {
    ...existing,
    threadId: status === "cleaned" ? null : existing.threadId,
    status,
    updatedAt: now,
  };
  store.upsertWorktree(updated);
  state.worktrees.set(worktreeId, updated);
  return updated;
}

/**
 * 辅助更新指定会话内存中的单条回合记录（不可变替换数组项，保证订阅者观测安全）。
 */
export function updateMemoryTurn(
  state: DaemonState,
  threadId: string,
  turnId: string,
  updater: (turn: TurnRecord) => TurnRecord,
): void {
  const list = state.turnsByThread.get(threadId);
  if (!list) return;
  state.turnsByThread.set(
    threadId,
    list.map((t) => (t.turnId === turnId ? updater(t) : t)),
  );
}

/**
 * 在 `commitDecision` 事务回调内执行：将领域事件同步写入 SQLite 读模型投影表。
 *
 * 注意：调用此函数时内存 `state` 尚未应用当前批次事件，因此读取的是提交前基准聚合，
 * 所有跨表删除操作依赖 `store.deleteProject` / `store.deleteThread` 内部 `SAVEPOINT` 保证原子性。
 */
export function persistEventProjections(
  store: SqliteStateStore,
  state: DaemonState,
  events: readonly EventEnvelope["event"][],
  actorId: string,
  now: string,
  db: SqliteStateStore["db"],
): void {
  for (const ev of events) {
    switch (ev.type) {
      case "project.updated":
        store.updateProject(ev.project, db);
        break;
      case "project.deleted":
        // 删除项目时 SQLite 自动将关联会话的 project_id/worktree_id 置空，保留为 Scratch 对话
        store.deleteProject(ev.projectId, db);
        break;
      case "thread.created":
        store.upsertThread(ev.thread, db);
        break;
      case "thread.renamed": {
        const th = state.threads.get(ev.threadId);
        if (th) {
          store.upsertThread(
            {
              ...th,
              title: ev.title,
              version: ev.version,
              updatedAt: now,
            },
            db,
          );
        }
        break;
      }
      case "thread.deleted":
        store.deleteThread(ev.threadId, db);
        break;
      case "thread.worktree_bound": {
        store.upsertWorktree(ev.worktree, db);
        const th = state.threads.get(ev.threadId);
        if (th) {
          store.upsertThread({ ...th, worktreeId: ev.worktree.worktreeId, updatedAt: now }, db);
        }
        break;
      }
      case "thread.approval_allowlist_updated": {
        const th = state.threads.get(ev.threadId);
        if (th) {
          store.upsertThread(
            {
              ...th,
              approvalAllowlist: [...ev.patterns],
              version: ev.version,
              updatedAt: now,
            },
            db,
          );
        }
        break;
      }
      case "thread.project_assigned": {
        const th = state.threads.get(ev.threadId);
        if (th) {
          store.upsertThread(
            {
              ...th,
              projectId: ev.projectId,
              worktreeId: null,
              version: ev.version,
              updatedAt: now,
            },
            db,
          );
        }
        break;
      }
      case "thread.agent_switched": {
        const th = state.threads.get(ev.threadId);
        if (th) {
          store.upsertThread(
            {
              ...th,
              preferredAgent: ev.agentId,
              preferredModel: ev.modelId,
              ...(ev.reasoningEffort !== undefined
                ? { preferredReasoningEffort: ev.reasoningEffort }
                : {}),
              ...(ev.agentMode !== undefined ? { preferredAgentMode: ev.agentMode } : {}),
              ...(ev.previousBuildMode !== undefined
                ? { previousBuildMode: ev.previousBuildMode }
                : {}),
              version: ev.version,
              updatedAt: now,
            },
            db,
          );
        }
        break;
      }
      case "thread.approval_allowlist_updated": {
        const th = state.threads.get(ev.threadId);
        if (th) {
          store.upsertThread(
            {
              ...th,
              approvalAllowlist: ev.patterns,
              version: ev.version,
              updatedAt: now,
            },
            db,
          );
        }
        break;
      }
      case "thread.history_rolled_back": {
        const th = state.threads.get(ev.threadId);
        if (th) {
          // 历史回滚递增 historyEpoch 后，旧纪元的压缩检查点与原生 CLI 会话亲和键均须立即失效
          store.supersedeCheckpoints(ev.threadId, th.historyEpoch, db);
          store.upsertThread(
            {
              ...th,
              activeTurnId: ev.targetTurnId,
              historyEpoch: ev.newHistoryEpoch,
              nativeSessionKey: null,
              nativeSessionRef: null,
              updatedAt: now,
            },
            db,
          );
        }
        const turns = state.turnsByThread.get(ev.threadId) ?? [];
        const discarded = new Set(ev.discardedTurnIds);
        for (const t of turns) {
          if (discarded.has(t.turnId)) {
            store.upsertTurn({ ...t, state: "discarded" }, db);
          }
        }
        break;
      }
      case "turn.queued": {
        const newTurn: TurnRecord = {
          turnId: ev.turnId,
          threadId: ev.threadId,
          parentTurnId: ev.parentTurnId,
          seq: ev.seq,
          state: "queued",
          agentId: ev.agentId,
          accountId: null,
          modelId: ev.modelId,
          ...(ev.reasoningEffort !== undefined ? { reasoningEffort: ev.reasoningEffort } : {}),
          ...(ev.agentMode !== undefined ? { agentMode: ev.agentMode } : {}),
          executionMode: "platform_replay",
          promptText: ev.promptText,
          steering: [],
          ambientMessages: ev.ambientMessages,
          ...(ev.attachments && ev.attachments.length > 0 ? { attachments: ev.attachments } : {}),
          answerText: "",
          preGitRef: null,
          postGitRef: null,
          usage: null,
          failureReason: null,
          createdBy: actorId,
          createdAt: now,
          startedAt: null,
          completedAt: null,
        };
        store.upsertTurn(newTurn, db);
        const th = state.threads.get(ev.threadId);
        if (th) {
          store.upsertThread({ ...th, activeTurnId: ev.turnId, updatedAt: now }, db);
        }
        break;
      }
      case "turn.started": {
        const turn = (state.turnsByThread.get(ev.threadId) ?? []).find(
          (t) => t.turnId === ev.turnId,
        );
        if (turn) {
          store.upsertTurn(
            {
              ...turn,
              state: "running",
              accountId: ev.accountId,
              executionMode: ev.executionMode,
              preGitRef: ev.preGitRef,
              startedAt: now,
            },
            db,
          );
        }
        const th = state.threads.get(ev.threadId);
        if (th) {
          store.upsertThread(
            {
              ...th,
              runningTurnId: ev.turnId,
              nativeSessionRef: ev.nativeSessionRef,
              nativeSessionKey: ev.nativeSessionKey,
              updatedAt: now,
            },
            db,
          );
        }
        break;
      }
      case "turn.steered": {
        const turn = (state.turnsByThread.get(ev.threadId) ?? []).find(
          (t) => t.turnId === ev.turnId,
        );
        if (turn) {
          store.upsertTurn({ ...turn, steering: [...turn.steering, ev.steeringText] }, db);
        }
        break;
      }
      case "turn.approval_requested": {
        store.upsertApproval(ev.approval, db);
        const turn = (state.turnsByThread.get(ev.approval.threadId) ?? []).find(
          (t) => t.turnId === ev.approval.turnId,
        );
        if (turn) {
          store.upsertTurn({ ...turn, state: "awaiting_approval" }, db);
        }
        break;
      }
      case "turn.approval_decided": {
        const apr = state.pendingApprovals.get(ev.approvalId);
        if (apr) {
          store.upsertApproval(
            {
              ...apr,
              status: ev.decision,
              decidedBy: ev.decidedBy,
              decisionSurface: ev.surface,
              decisionReason: ev.reason,
              ...(ev.selectedOptionId !== undefined ? { selectedOptionId: ev.selectedOptionId } : {}),
              decidedAt: now,
            },
            db,
          );
        }
        const turn = (state.turnsByThread.get(ev.threadId) ?? []).find(
          (t) => t.turnId === ev.turnId,
        );
        if (turn) {
          store.upsertTurn({ ...turn, state: "running" }, db);
        }
        break;
      }
      case "turn.question_requested": {
        store.upsertQuestion(ev.question, db);
        const turn = (state.turnsByThread.get(ev.question.threadId) ?? []).find(
          (t) => t.turnId === ev.question.turnId,
        );
        if (turn) {
          store.upsertTurn({ ...turn, state: "awaiting_question" }, db);
        }
        break;
      }
      case "turn.question_answered": {
        const qst = state.pendingQuestions.get(ev.questionId);
        if (qst) {
          store.upsertQuestion(
            {
              ...qst,
              status: ev.cancelled ? "cancelled" : "answered",
              answers: ev.answers,
              answeredBy: ev.answeredBy,
              decisionSurface: ev.surface,
              answeredAt: now,
            },
            db,
          );
        }
        const turn = (state.turnsByThread.get(ev.threadId) ?? []).find(
          (t) => t.turnId === ev.turnId,
        );
        if (turn && turn.state === "awaiting_question") {
          store.upsertTurn({ ...turn, state: "running" }, db);
        }
        break;
      }
      case "turn.cooldown_waiting": {
        const turn = (state.turnsByThread.get(ev.threadId) ?? []).find(
          (t) => t.turnId === ev.turnId,
        );
        if (turn) {
          store.upsertTurn(
            {
              ...turn,
              state: "cooldown_waiting",
              cooldownResetAt: ev.resetAt,
              failureReason: ev.reason,
            },
            db,
          );
        }
        break;
      }
      case "turn.completed": {
        const turn = (state.turnsByThread.get(ev.threadId) ?? []).find(
          (t) => t.turnId === ev.turnId,
        );
        if (turn) {
          store.upsertTurn(
            {
              ...turn,
              state: "completed",
              answerText: ev.answerText,
              postGitRef: ev.postGitRef,
              usage: ev.usage,
              ...(ev.toolActivities !== undefined ? { toolActivities: ev.toolActivities } : {}),
              ...(ev.planSteps !== undefined ? { planSteps: ev.planSteps } : {}),
              ...(ev.thinkingText !== undefined ? { thinkingText: ev.thinkingText } : {}),
              cooldownResetAt: null,
              completedAt: now,
            },
            db,
          );
        }
        if (ev.footprint) {
          store.upsertFootprint(ev.footprint, db);
        }
        store.pruneTurnEphemeralEvents(ev.turnId, db);
        const th = state.threads.get(ev.threadId);
        if (th && th.runningTurnId === ev.turnId) {
          store.upsertThread({ ...th, runningTurnId: null, updatedAt: now }, db);
        }
        break;
      }
      case "turn.failed": {
        const turn = (state.turnsByThread.get(ev.threadId) ?? []).find(
          (t) => t.turnId === ev.turnId,
        );
        if (turn) {
          store.upsertTurn(
            {
              ...turn,
              state: "failed",
              failureReason: ev.failureReason,
              postGitRef: ev.postGitRef,
              ...(ev.toolActivities !== undefined ? { toolActivities: ev.toolActivities } : {}),
              ...(ev.planSteps !== undefined ? { planSteps: ev.planSteps } : {}),
              ...(ev.thinkingText !== undefined ? { thinkingText: ev.thinkingText } : {}),
              cooldownResetAt: null,
              completedAt: now,
            },
            db,
          );
        }
        store.pruneTurnEphemeralEvents(ev.turnId, db);
        const th = state.threads.get(ev.threadId);
        if (th && th.runningTurnId === ev.turnId) {
          store.upsertThread({ ...th, runningTurnId: null, updatedAt: now }, db);
        }
        break;
      }
      case "turn.cancelled": {
        for (const apr of state.pendingApprovals.values()) {
          if (apr.turnId === ev.turnId && apr.status === "pending") {
            store.upsertApproval(
              {
                ...apr,
                status: "denied",
                decidedBy: actorId,
                decisionSurface: null,
                decisionReason: ev.reason,
                decidedAt: now,
              },
              db,
            );
          }
        }
        for (const qst of state.pendingQuestions.values()) {
          if (qst.turnId === ev.turnId && qst.status === "pending") {
            store.upsertQuestion(
              {
                ...qst,
                status: "cancelled",
                answers: null,
                answeredBy: actorId,
                decisionSurface: null,
                answeredAt: now,
              },
              db,
            );
          }
        }
        const turn = (state.turnsByThread.get(ev.threadId) ?? []).find(
          (t) => t.turnId === ev.turnId,
        );
        if (turn) {
          store.upsertTurn(
            {
              ...turn,
              state: "cancelled",
              failureReason: ev.reason,
              cooldownResetAt: null,
              completedAt: now,
            },
            db,
          );
        }
        store.pruneTurnEphemeralEvents(ev.turnId, db);
        const th = state.threads.get(ev.threadId);
        if (th && th.runningTurnId === ev.turnId) {
          store.upsertThread({ ...th, runningTurnId: null, updatedAt: now }, db);
        }
        break;
      }
      case "agent.custom_registered":
        store.upsertCustomAgent(ev.agent, now, db);
        break;
      case "agent.custom_removed":
        store.deleteCustomAgent(ev.agentId, db);
        break;
      case "account.registered":
      case "account.updated":
        store.upsertAccount(ev.account, db);
        break;
      case "account.deleted":
        store.deleteAccount(ev.accountId, db);
        break;
      default:
        break;
    }
  }
}

/**
 * 将已提交的领域事件或流式临时事件同步更新至 `DaemonState` 内存投影。
 */
export function applyMemoryProjections(
  state: DaemonState,
  events: readonly EventEnvelope["event"][],
  actorId: string,
  now: string,
  accountPool?: ByosAccountPool,
): void {
  for (const ev of events) {
    switch (ev.type) {
      case "project.created":
      case "project.updated":
        state.projects.set(ev.project.projectId, ev.project);
        break;
      case "project.deleted": {
        state.projects.delete(ev.projectId);
        for (const [worktreeId, wt] of state.worktrees) {
          if (wt.projectId === ev.projectId) {
            state.worktrees.delete(worktreeId);
          }
        }
        // 与 SQLite `deleteProject` 保持一致：将原项目下的会话降级为未绑定项目的 Scratch 对话
        for (const [threadId, thread] of state.threads) {
          if (thread.projectId === ev.projectId) {
            state.threads.set(threadId, {
              ...thread,
              projectId: null,
              worktreeId: null,
              updatedAt: now,
            });
          }
        }
        break;
      }
      case "thread.created":
        state.threads.set(ev.thread.threadId, ev.thread);
        state.turnsByThread.set(ev.thread.threadId, []);
        break;
      case "thread.renamed": {
        const th = state.threads.get(ev.threadId);
        if (th) {
          state.threads.set(ev.threadId, {
            ...th,
            title: ev.title,
            version: ev.version,
            updatedAt: now,
          });
        }
        break;
      }
      case "thread.deleted": {
        const removedTurns = state.turnsByThread.get(ev.threadId) ?? [];
        for (const turn of removedTurns) {
          state.footprintsByTurn.delete(turn.turnId);
        }
        for (const [approvalId, apr] of state.pendingApprovals) {
          if (apr.threadId === ev.threadId) {
            state.pendingApprovals.delete(approvalId);
          }
        }
        for (const [questionId, qst] of state.pendingQuestions) {
          if (qst.threadId === ev.threadId) {
            state.pendingQuestions.delete(questionId);
          }
        }
        for (const [worktreeId, wt] of state.worktrees) {
          if (wt.threadId === ev.threadId) {
            state.worktrees.set(worktreeId, { ...wt, threadId: null, updatedAt: now });
          }
        }
        state.threads.delete(ev.threadId);
        state.turnsByThread.delete(ev.threadId);
        state.checkpointsByThread.delete(ev.threadId);
        break;
      }
      case "thread.worktree_bound": {
        state.worktrees.set(ev.worktree.worktreeId, ev.worktree);
        const th = state.threads.get(ev.threadId);
        if (th) {
          state.threads.set(ev.threadId, {
            ...th,
            worktreeId: ev.worktree.worktreeId,
            updatedAt: now,
          });
        }
        break;
      }
      case "thread.approval_allowlist_updated": {
        const th = state.threads.get(ev.threadId);
        if (th) {
          state.threads.set(ev.threadId, {
            ...th,
            approvalAllowlist: [...ev.patterns],
            version: ev.version,
            updatedAt: now,
          });
        }
        break;
      }
      case "thread.compaction_created": {
        const existing = state.checkpointsByThread.get(ev.checkpoint.threadId) ?? [];
        const updated = existing
          .filter((c) => c.checkpointId !== ev.checkpoint.checkpointId)
          .map((c) =>
            c.status === "active" && c.historyEpoch === ev.checkpoint.historyEpoch
              ? { ...c, status: "superseded" as const }
              : c,
          );
        updated.unshift(ev.checkpoint);
        state.checkpointsByThread.set(ev.checkpoint.threadId, updated);
        break;
      }
      case "thread.project_assigned": {
        const th = state.threads.get(ev.threadId);
        if (th) {
          state.threads.set(ev.threadId, {
            ...th,
            projectId: ev.projectId,
            worktreeId: null,
            version: ev.version,
            updatedAt: now,
          });
        }
        break;
      }
      case "thread.agent_switched": {
        const th = state.threads.get(ev.threadId);
        if (th) {
          state.threads.set(ev.threadId, {
            ...th,
            preferredAgent: ev.agentId,
            preferredModel: ev.modelId,
            ...(ev.reasoningEffort !== undefined
              ? { preferredReasoningEffort: ev.reasoningEffort }
              : {}),
            ...(ev.agentMode !== undefined ? { preferredAgentMode: ev.agentMode } : {}),
            ...(ev.previousBuildMode !== undefined
              ? { previousBuildMode: ev.previousBuildMode }
              : {}),
            version: ev.version,
            updatedAt: now,
          });
        }
        break;
      }
      case "thread.approval_allowlist_updated": {
        const th = state.threads.get(ev.threadId);
        if (th) {
          state.threads.set(ev.threadId, {
            ...th,
            approvalAllowlist: ev.patterns,
            version: ev.version,
            updatedAt: now,
          });
        }
        break;
      }
      case "thread.history_rolled_back": {
        const th = state.threads.get(ev.threadId);
        if (th) {
          state.threads.set(ev.threadId, {
            ...th,
            activeTurnId: ev.targetTurnId,
            historyEpoch: ev.newHistoryEpoch,
            nativeSessionKey: null,
            nativeSessionRef: null,
            updatedAt: now,
          });
        }
        const turns = state.turnsByThread.get(ev.threadId) ?? [];
        const discarded = new Set(ev.discardedTurnIds);
        state.turnsByThread.set(
          ev.threadId,
          turns.map((t) => (discarded.has(t.turnId) ? { ...t, state: "discarded" } : t)),
        );
        const ckpts = state.checkpointsByThread.get(ev.threadId);
        if (ckpts) {
          state.checkpointsByThread.set(
            ev.threadId,
            ckpts.map((c) =>
              c.status === "active" && c.historyEpoch < ev.newHistoryEpoch
                ? { ...c, status: "superseded" as const }
                : c,
            ),
          );
        }
        break;
      }
      case "turn.queued": {
        const list = [...(state.turnsByThread.get(ev.threadId) ?? [])];
        list.push({
          turnId: ev.turnId,
          threadId: ev.threadId,
          parentTurnId: ev.parentTurnId,
          seq: ev.seq,
          state: "queued",
          agentId: ev.agentId,
          accountId: null,
          modelId: ev.modelId,
          ...(ev.reasoningEffort !== undefined ? { reasoningEffort: ev.reasoningEffort } : {}),
          ...(ev.agentMode !== undefined ? { agentMode: ev.agentMode } : {}),
          executionMode: "platform_replay",
          promptText: ev.promptText,
          steering: [],
          ambientMessages: ev.ambientMessages,
          ...(ev.attachments && ev.attachments.length > 0 ? { attachments: ev.attachments } : {}),
          answerText: "",
          preGitRef: null,
          postGitRef: null,
          usage: null,
          failureReason: null,
          createdBy: actorId,
          createdAt: now,
          startedAt: null,
          completedAt: null,
        });
        state.turnsByThread.set(ev.threadId, list);
        const th = state.threads.get(ev.threadId);
        if (th) {
          state.threads.set(ev.threadId, { ...th, activeTurnId: ev.turnId, updatedAt: now });
        }
        break;
      }
      case "turn.started": {
        updateMemoryTurn(state, ev.threadId, ev.turnId, (turn) => ({
          ...turn,
          state: "running",
          accountId: ev.accountId,
          executionMode: ev.executionMode,
          preGitRef: ev.preGitRef,
          startedAt: now,
        }));
        const th = state.threads.get(ev.threadId);
        if (th) {
          state.threads.set(ev.threadId, {
            ...th,
            runningTurnId: ev.turnId,
            nativeSessionRef: ev.nativeSessionRef,
            nativeSessionKey: ev.nativeSessionKey,
            updatedAt: now,
          });
        }
        break;
      }
      case "turn.steered": {
        updateMemoryTurn(state, ev.threadId, ev.turnId, (turn) => ({
          ...turn,
          steering: [...turn.steering, ev.steeringText],
        }));
        break;
      }
      case "turn.stream_delta": {
        updateMemoryTurn(state, ev.threadId, ev.turnId, (turn) => ({
          ...turn,
          answerText: turn.answerText + ev.deltaText,
        }));
        break;
      }
      case "turn.thinking_delta": {
        updateMemoryTurn(state, ev.threadId, ev.turnId, (turn) => ({
          ...turn,
          thinkingText: (turn.thinkingText ?? "") + ev.deltaText,
        }));
        break;
      }
      case "turn.tool_activity": {
        updateMemoryTurn(state, ev.threadId, ev.turnId, (turn) => ({
          ...turn,
          toolActivities: upsertToolActivityList(turn.toolActivities ?? [], ev.activity),
        }));
        break;
      }
      case "turn.tool_output_delta": {
        updateMemoryTurn(state, ev.threadId, ev.turnId, (turn) => {
          const list = turn.toolActivities ?? [];
          const idx = list.findIndex((a) => a.callId === ev.callId);
          if (idx < 0) return turn;
          const prev = list[idx]!;
          const nextPreview = `${prev.outputPreview ?? ""}${ev.deltaText}`.slice(-4000);
          const nextList = [...list];
          nextList[idx] = { ...prev, outputPreview: nextPreview };
          return { ...turn, toolActivities: nextList };
        });
        break;
      }
      case "turn.plan_updated": {
        updateMemoryTurn(state, ev.threadId, ev.turnId, (turn) => ({
          ...turn,
          planSteps: ev.steps,
        }));
        break;
      }
      case "turn.question_requested": {
        state.pendingQuestions.set(ev.question.questionId, ev.question);
        updateMemoryTurn(state, ev.question.threadId, ev.question.turnId, (turn) => ({
          ...turn,
          state: "awaiting_question",
        }));
        break;
      }
      case "turn.question_answered": {
        state.pendingQuestions.delete(ev.questionId);
        updateMemoryTurn(state, ev.threadId, ev.turnId, (turn) =>
          turn.state === "awaiting_question" ? { ...turn, state: "running" } : turn,
        );
        break;
      }
      case "turn.cooldown_waiting": {
        updateMemoryTurn(state, ev.threadId, ev.turnId, (turn) => ({
          ...turn,
          state: "cooldown_waiting",
          cooldownResetAt: ev.resetAt,
          failureReason: ev.reason,
        }));
        break;
      }
      case "turn.approval_requested": {
        state.pendingApprovals.set(ev.approval.approvalId, ev.approval);
        updateMemoryTurn(state, ev.approval.threadId, ev.approval.turnId, (turn) => ({
          ...turn,
          state: "awaiting_approval",
        }));
        break;
      }
      case "turn.approval_decided": {
        state.pendingApprovals.delete(ev.approvalId);
        updateMemoryTurn(state, ev.threadId, ev.turnId, (turn) => ({
          ...turn,
          state: "running",
        }));
        break;
      }
      case "turn.completed": {
        updateMemoryTurn(state, ev.threadId, ev.turnId, (turn) => ({
          ...turn,
          state: "completed",
          answerText: ev.answerText,
          postGitRef: ev.postGitRef,
          usage: ev.usage,
          ...(ev.toolActivities !== undefined ? { toolActivities: ev.toolActivities } : {}),
          ...(ev.planSteps !== undefined ? { planSteps: ev.planSteps } : {}),
          ...(ev.thinkingText !== undefined ? { thinkingText: ev.thinkingText } : {}),
          cooldownResetAt: null,
          completedAt: now,
        }));
        if (ev.footprint) {
          state.footprintsByTurn.set(ev.turnId, ev.footprint);
        }
        const th = state.threads.get(ev.threadId);
        if (th && th.runningTurnId === ev.turnId) {
          state.threads.set(ev.threadId, { ...th, runningTurnId: null, updatedAt: now });
        }
        break;
      }
      case "turn.failed": {
        updateMemoryTurn(state, ev.threadId, ev.turnId, (turn) => ({
          ...turn,
          state: "failed",
          failureReason: ev.failureReason,
          postGitRef: ev.postGitRef,
          ...(ev.toolActivities !== undefined ? { toolActivities: ev.toolActivities } : {}),
          ...(ev.planSteps !== undefined ? { planSteps: ev.planSteps } : {}),
          ...(ev.thinkingText !== undefined ? { thinkingText: ev.thinkingText } : {}),
          cooldownResetAt: null,
          completedAt: now,
        }));
        const th = state.threads.get(ev.threadId);
        if (th && th.runningTurnId === ev.turnId) {
          state.threads.set(ev.threadId, { ...th, runningTurnId: null, updatedAt: now });
        }
        break;
      }
      case "turn.cancelled": {
        for (const [approvalId, apr] of state.pendingApprovals) {
          if (apr.turnId === ev.turnId) {
            state.pendingApprovals.delete(approvalId);
          }
        }
        for (const [questionId, qst] of state.pendingQuestions) {
          if (qst.turnId === ev.turnId) {
            state.pendingQuestions.delete(questionId);
          }
        }
        updateMemoryTurn(state, ev.threadId, ev.turnId, (turn) => ({
          ...turn,
          state: "cancelled",
          failureReason: ev.reason,
          cooldownResetAt: null,
          completedAt: now,
        }));
        const th = state.threads.get(ev.threadId);
        if (th && th.runningTurnId === ev.turnId) {
          state.threads.set(ev.threadId, { ...th, runningTurnId: null, updatedAt: now });
        }
        break;
      }
      case "agent.custom_registered":
        state.customAgents.set(ev.agent.agentId, ev.agent);
        break;
      case "agent.custom_removed":
        state.customAgents.delete(ev.agentId);
        break;
      case "account.registered":
      case "account.updated":
        state.accounts.set(ev.account.accountId, ev.account);
        accountPool?.register(ev.account);
        break;
      case "account.deleted":
        state.accounts.delete(ev.accountId);
        accountPool?.unregister(ev.accountId);
        break;
      default:
        break;
    }
  }
}
