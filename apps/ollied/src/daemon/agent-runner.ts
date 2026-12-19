/**
 * @fileoverview `AgentRun` Reactor 执行器（CLI Agent 回合调度、实时流推送与 Git 快照闭环）。
 *
 * 架构职责（对应 `docs/01`、`docs/02`、`docs/03`、`docs/05`）：
 * 1. **租约心跳**：每 5 秒续约一次 `reactor_jobs` 租约（15 秒 TTL），防止长耗时编码回合被误判过期。
 * 2. **工作区与附件准备**：解析 Worktree / Scratch 路径、物化 `/v2/blobs` 附件，并在 Git 仓库执行前捕获
 *    `refs/ollie/threads/<id>/turns/<seq>/pre` 零拷贝隐藏快照。
 * 3. **BYOS 粘性账号与 429 自动轮换**：优先复用上一轮同一 Agent 的健康账号以命中 KV Cache；
 *    若命中 429 限流且池中存在其他健康账号，自动标记冷却并最多重试 1 次。
 * 4. **双模上下文与流式广播**：调用 `@ollie/core` 的 `planTurnContext` 判定 `native_resume` 或
 *    `platform_replay`；实时广播 `turn.stream_delta`、`turn.thinking_delta`、`turn.tool_activity`；
 *    回合结束后捕获 `post` 隐藏快照并计算 Diff 足迹，同时保障 `usage.durationMs` 始终非零。
 * 5. **取消与删会话防重入围栏**：在 `ensureSession` 前后及 `runTurn` 返回后均校验会话存活与回合非取消状态，
 *    避免已被用户中止或删除的回合回写僵尸事件或把 `"cancelled"` 覆盖为 `"failed"`。
 */

import type { AgentPermissionRequest, AgentRuntimeEvent } from "@ollie/agent-sdk";
import {
  DEFAULT_COMPACTION_POLICY,
  type ReactorJobRecord,
  type TokenUsage,
  type TurnArtifactFootprint,
  type TurnToolActivity,
} from "@ollie/contracts";
import { planTurnContext } from "@ollie/core";
import { LOCAL_OWNER_USER_ID } from "@ollie/storage";
import type { ApprovalGate } from "./approval-gate.ts";
import { applyMemoryProjections } from "./projections.ts";
import { upsertToolActivityList, type DaemonRuntimeContext } from "./types.ts";
import { materializeTurnAttachments, resolveWorkspacePath } from "./workspace-resolver.ts";

/**
 * 执行一条已租约的 `agent_run` Reactor 任务。
 */
export async function executeAgentRunJob(
  ctx: DaemonRuntimeContext,
  approvalGate: ApprovalGate,
  job: ReactorJobRecord,
): Promise<void> {
  const threadId = String(job.payload.threadId ?? "");
  const turnId = String(job.payload.turnId ?? "");
  const thread = ctx.state.threads.get(threadId);
  const turns = ctx.state.turnsByThread.get(threadId) ?? [];
  const turn = turns.find((t) => t.turnId === turnId);
  const project = thread?.projectId ? ctx.state.projects.get(thread.projectId) ?? null : null;

  if (!thread || !turn || (thread.projectId !== null && !project)) {
    ctx.store.failReactorJob(job.jobId, `Missing thread/turn/project for ${threadId}/${turnId}`);
    return;
  }

  // 若回合在排队阶段已被取消、完成或丢弃，则幂等结束任务
  if (turn.state !== "queued") {
    ctx.store.completeReactorJob(job.jobId);
    return;
  }

  // 定期续约 Reactor 租约，确保长回合运行期间不会被崩溃恢复器误收割
  const heartbeat = setInterval(() => {
    if (!ctx.isClosed()) {
      ctx.store.renewReactorLease(job.jobId, ctx.workerId, 15_000);
    }
  }, 5_000);
  heartbeat.unref();

  let latestToolActivities: TurnToolActivity[] = [];
  let latestThinkingText = "";

  try {
    const driver = ctx.drivers.get(turn.agentId);
    if (!driver) {
      ctx.dispatchInternalCommand(
        {
          type: "turn.fail",
          threadId,
          turnId,
          failureReason: `No registered CLI driver for agent '${turn.agentId}'`,
        },
        `fail-nodriver-${turnId}`,
      );
      ctx.store.completeReactorJob(job.jobId);
      return;
    }

    const workspacePath = await resolveWorkspacePath(ctx, project, thread);
    const mountedAttachments = await materializeTurnAttachments(ctx, turnId, turn.attachments);
    const isGitRepo = await ctx.workspace.isGitRepository(workspacePath);
    let preGitRef: string | null = null;
    if (isGitRepo) {
      try {
        const preSnap = await ctx.workspace.captureHiddenSnapshot({
          workspacePath,
          threadId,
          turnSeq: turn.seq,
          phase: "pre",
        });
        preGitRef = preSnap.refName;
      } catch {
        preGitRef = null;
      }
    }

    // BYOS 粘性账号选择：优先延续上一轮同一 Agent 的账号以复用上游 Prompt/KV Cache
    const previousTurn = [...turns]
      .reverse()
      .find((t) => t.turnId !== turnId && t.state === "completed" && t.agentId === turn.agentId);
    let selectedAccount = ctx.accountPool.selectAccount(
      turn.agentId,
      previousTurn?.accountId ?? null,
    );

    // 最多 2 次尝试：首次遇 429 限流且存在其他健康 BYOS 账号时自动轮换并重跑
    for (let attempt = 0; attempt < 2; attempt++) {
      if (ctx.isClosed()) return;
      const currentThread = ctx.state.threads.get(threadId);
      const currentTurnState = (ctx.state.turnsByThread.get(threadId) ?? []).find(
        (t) => t.turnId === turnId,
      )?.state;
      if (
        !currentThread ||
        currentTurnState === "cancelled" ||
        currentTurnState === "discarded"
      ) {
        ctx.store.completeReactorJob(job.jobId);
        return;
      }

      const completedAncestors = (ctx.state.turnsByThread.get(threadId) ?? []).filter(
        (t) => t.turnId !== turnId && (t.state === "completed" || t.state === "failed"),
      );
      const footprintsRecord: Record<string, TurnArtifactFootprint> = {};
      for (const anc of completedAncestors) {
        const fp = ctx.state.footprintsByTurn.get(anc.turnId);
        if (fp) footprintsRecord[anc.turnId] = fp;
      }
      const activeCheckpoint =
        (ctx.state.checkpointsByThread.get(threadId) ?? []).find(
          (c) => c.status === "active" && c.historyEpoch === currentThread.historyEpoch,
        ) ?? null;

      const plan = planTurnContext({
        thread: currentThread,
        agentSupportsResume: driver.manifest.capabilities.resume,
        targetAgentId: turn.agentId,
        targetAccountId: selectedAccount?.accountId ?? null,
        workspaceScope: currentThread.worktreeId ?? workspacePath,
        systemPolicyText: project?.systemPrompt ?? "",
        compactionPolicy: project?.compaction ?? DEFAULT_COMPACTION_POLICY,
        completedAncestors,
        footprints: footprintsRecord,
        activeCheckpoint,
      });

      const sessionRef = await driver.ensureSession(
        plan.mode === "native_resume" ? currentThread.nativeSessionRef : null,
        {
          threadId,
          projectId: project?.projectId ?? null,
          workspaceRoot: workspacePath,
          ...(selectedAccount ? { account: selectedAccount } : {}),
          modelId: turn.modelId,
          purpose: "coding",
        },
      );

      const postSessionTurn = (ctx.state.turnsByThread.get(threadId) ?? []).find(
        (t) => t.turnId === turnId,
      );
      if (
        ctx.isClosed() ||
        !ctx.state.threads.has(threadId) ||
        !postSessionTurn ||
        postSessionTurn.state === "cancelled" ||
        postSessionTurn.state === "discarded"
      ) {
        if (!ctx.isClosed()) {
          ctx.store.completeReactorJob(job.jobId);
        }
        return;
      }

      if (attempt === 0) {
        ctx.dispatchInternalCommand(
          {
            type: "turn.mark_started",
            threadId,
            turnId,
            accountId: selectedAccount?.accountId ?? null,
            executionMode: plan.mode,
            nativeSessionRef: sessionRef,
            nativeSessionKey: plan.expectedSessionKey,
            preGitRef,
          },
          `start-${turnId}`,
        );
      }

      ctx.state.activeTurnExecutions.set(turnId, { threadId, driver, sessionRef });

      const filesRead = new Set<string>();
      const commandsRun: { command: string; exitCode: number }[] = [];
      let toolActivities: TurnToolActivity[] = [];
      latestToolActivities = toolActivities;
      let thinkingText = "";
      latestThinkingText = "";
      const turnStartedAtMs = Date.now();
      let streamedUsage: TokenUsage | null = null;
      let streamRevision = 0;
      let resolvedSessionRef = sessionRef;

      const emitToolActivity = (activity: TurnToolActivity, now: string) => {
        toolActivities = upsertToolActivityList(toolActivities, activity);
        latestToolActivities = toolActivities;
        if (ctx.isClosed() || !ctx.state.threads.has(threadId)) return;
        const envelope = ctx.store.appendEphemeralEvent({
          streamScope: `thread:${threadId}`,
          actorId: LOCAL_OWNER_USER_ID,
          causationKey: `tool-${turnId}`,
          now,
          event: {
            type: "turn.tool_activity",
            threadId,
            turnId,
            activity,
          },
        });
        applyMemoryProjections(ctx.state, [envelope.event], LOCAL_OWNER_USER_ID, now);
        ctx.broadcast([envelope]);
      };

      const outcome = await driver.runTurn(
        sessionRef,
        {
          turnId,
          promptText: turn.promptText,
          modelId: turn.modelId,
          ...(turn.reasoningEffort ? { reasoningEffort: turn.reasoningEffort } : {}),
          ...(turn.agentMode ? { agentMode: turn.agentMode } : {}),
          ...(mountedAttachments.length > 0 ? { attachments: mountedAttachments } : {}),
        },
        plan.blocks,
        {
          emit: async (ev: AgentRuntimeEvent) => {
            if (ctx.isClosed() || !ctx.state.threads.has(threadId)) return;
            if (ev.type === "session.ready") {
              resolvedSessionRef = ev.nativeSessionRef;
              const th = ctx.state.threads.get(threadId);
              if (th) {
                const updated = { ...th, nativeSessionRef: resolvedSessionRef };
                ctx.state.threads.set(threadId, updated);
                ctx.store.upsertThread(updated);
              }
            } else if (ev.type === "text.delta") {
              streamRevision += 1;
              const now = new Date().toISOString();
              const envelope = ctx.store.appendEphemeralEvent({
                streamScope: `thread:${threadId}`,
                actorId: LOCAL_OWNER_USER_ID,
                causationKey: `stream-${turnId}`,
                now,
                event: {
                  type: "turn.stream_delta",
                  turnId,
                  threadId,
                  deltaText: ev.delta,
                  revision: streamRevision,
                },
              });
              applyMemoryProjections(ctx.state, [envelope.event], LOCAL_OWNER_USER_ID, now);
              ctx.broadcast([envelope]);
            } else if (ev.type === "thinking.delta") {
              if (!ev.delta) return;
              thinkingText += ev.delta;
              latestThinkingText = thinkingText;
              const now = new Date().toISOString();
              const envelope = ctx.store.appendEphemeralEvent({
                streamScope: `thread:${threadId}`,
                actorId: LOCAL_OWNER_USER_ID,
                causationKey: `thinking-${turnId}`,
                now,
                event: {
                  type: "turn.thinking_delta",
                  threadId,
                  turnId,
                  deltaText: ev.delta,
                },
              });
              applyMemoryProjections(ctx.state, [envelope.event], LOCAL_OWNER_USER_ID, now);
              ctx.broadcast([envelope]);
            } else if (ev.type === "tool.started") {
              const now = new Date().toISOString();
              emitToolActivity(
                {
                  callId: ev.callId,
                  toolName: ev.toolName,
                  status: "running",
                  summary: ev.summary,
                  outputPreview: null,
                  startedAt: now,
                  finishedAt: null,
                },
                now,
              );
            } else if (ev.type === "tool.completed") {
              for (const file of ev.filesRead ?? []) {
                filesRead.add(file);
              }
              if (ev.commandRun) {
                commandsRun.push(ev.commandRun);
              }
              const now = new Date().toISOString();
              const existing = toolActivities.find((a) => a.callId === ev.callId);
              const fallbackSummary =
                ev.summary ??
                existing?.summary ??
                (ev.commandRun
                  ? `${ev.commandRun.command} (exit ${ev.commandRun.exitCode})`
                  : ev.filesChanged && ev.filesChanged.length > 0
                    ? `Modified ${ev.filesChanged.join(", ")}`
                    : ev.filesRead && ev.filesRead.length > 0
                      ? `Read ${ev.filesRead.join(", ")}`
                      : ev.toolName);
              const status: TurnToolActivity["status"] =
                ev.status ??
                (ev.commandRun && ev.commandRun.exitCode !== 0 ? "failed" : "completed");
              emitToolActivity(
                {
                  callId: ev.callId,
                  toolName: ev.toolName || existing?.toolName || "tool",
                  status,
                  summary: fallbackSummary,
                  outputPreview: ev.outputPreview ?? existing?.outputPreview ?? null,
                  startedAt: existing?.startedAt ?? now,
                  finishedAt: now,
                },
                now,
              );
            } else if (ev.type === "usage") {
              streamedUsage = ev.usage;
            }
          },
          requestPermission: async (req: AgentPermissionRequest) => {
            return approvalGate.requestApproval(ctx, threadId, turnId, req);
          },
        },
      );

      ctx.state.activeTurnExecutions.delete(turnId);
      if (ctx.isClosed()) return;

      // 防止被用户主动取消或删会话的回合在子进程退出后覆写终态
      const afterRunTurn = (ctx.state.turnsByThread.get(threadId) ?? []).find(
        (t) => t.turnId === turnId,
      );
      if (
        !ctx.state.threads.has(threadId) ||
        !afterRunTurn ||
        afterRunTurn.state === "cancelled" ||
        afterRunTurn.state === "discarded"
      ) {
        ctx.store.completeReactorJob(job.jobId);
        return;
      }

      if (outcome.status === "rate_limited" && selectedAccount) {
        const rateLimitNow = new Date().toISOString();
        const resetAt =
          outcome.rateLimitResetAt ?? new Date(Date.now() + 15 * 60 * 1000).toISOString();
        ctx.accountPool.markRateLimited(selectedAccount.accountId, resetAt, rateLimitNow);
        // 将 429 限流冷却状态持久化回 SQLite 并通过事件流同步至在线客户端
        if (ctx.state.accounts.has(selectedAccount.accountId)) {
          ctx.dispatchInternalCommand(
            {
              type: "account.update",
              accountId: selectedAccount.accountId,
              status: "cooldown",
              cooldownUntil: resetAt,
            },
            `rate-limit-${selectedAccount.accountId}-${turnId}-${attempt}`,
            rateLimitNow,
          );
        } else {
          ctx.store.updateAccountStatus(selectedAccount.accountId, "cooldown", resetAt, rateLimitNow);
        }
        const nextAccount = ctx.accountPool.selectAccount(turn.agentId, null);
        if (nextAccount && nextAccount.accountId !== selectedAccount.accountId && attempt === 0) {
          selectedAccount = nextAccount;
          continue;
        }
      }

      let postGitRef: string | null = null;
      let filesChanged: { path: string; insertions: number; deletions: number }[] = [];
      if (isGitRepo) {
        try {
          const postSnap = await ctx.workspace.captureHiddenSnapshot({
            workspacePath,
            threadId,
            turnSeq: turn.seq,
            phase: "post",
          });
          postGitRef = postSnap.refName;
          if (preGitRef) {
            const diffs = await ctx.workspace.diffRefs({
              workspacePath,
              fromRef: preGitRef,
              toRef: postGitRef,
            });
            filesChanged = diffs.map((d) => ({
              path: d.path,
              insertions: d.insertions,
              deletions: d.deletions,
            }));
          }
        } catch {
          postGitRef = null;
        }
      }

      const finishNow = new Date().toISOString();
      const elapsedMs = Math.max(1, Date.now() - turnStartedAtMs);
      const rawUsage = outcome.usage ?? streamedUsage;
      // 若底层 CLI 未回报 usage 或 durationMs 为 0，兜底填充真实耗时供前端底栏展示
      const resolvedUsage: TokenUsage = rawUsage
        ? {
            ...rawUsage,
            durationMs: rawUsage.durationMs > 0 ? rawUsage.durationMs : elapsedMs,
          }
        : {
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            contextWindow: null,
            durationMs: elapsedMs,
          };

      // 收口任何仍停留在 running 态的工具条目，避免界面永久旋转
      const finalizedToolActivities = toolActivities.map((act) =>
        act.status === "running"
          ? {
              ...act,
              status: outcome.status === "completed" ? ("completed" as const) : ("failed" as const),
              finishedAt: act.finishedAt ?? finishNow,
            }
          : act,
      );

      if (outcome.status === "completed") {
        const footprint: TurnArtifactFootprint = {
          turnId,
          filesRead: [...filesRead].slice(0, 16),
          filesChanged,
          commandsRun: commandsRun.slice(0, 8),
          summaryLine: `agent=${turn.agentId} changed=${filesChanged.length} read=${filesRead.size} cmds=${commandsRun.length}`,
        };
        ctx.dispatchInternalCommand(
          {
            type: "turn.complete",
            threadId,
            turnId,
            answerText: outcome.answerText,
            postGitRef,
            usage: resolvedUsage,
            footprint,
            ...(finalizedToolActivities.length > 0
              ? { toolActivities: finalizedToolActivities }
              : {}),
            ...(thinkingText ? { thinkingText } : {}),
          },
          `complete-${turnId}`,
        );
      } else if (outcome.status === "cancelled") {
        ctx.dispatchInternalCommand(
          {
            type: "turn.cancel",
            threadId,
            turnId,
            reason: outcome.failureReason ?? "Turn cancelled",
          },
          `cancel-${turnId}`,
        );
      } else {
        ctx.dispatchInternalCommand(
          {
            type: "turn.fail",
            threadId,
            turnId,
            failureReason: outcome.failureReason ?? "Agent execution failed",
            postGitRef,
            ...(finalizedToolActivities.length > 0
              ? { toolActivities: finalizedToolActivities }
              : {}),
            ...(thinkingText ? { thinkingText } : {}),
          },
          `fail-${turnId}`,
        );
      }

      ctx.store.completeReactorJob(job.jobId);
      return;
    }
  } catch (error) {
    ctx.state.activeTurnExecutions.delete(turnId);
    if (ctx.isClosed()) return;
    const message = error instanceof Error ? error.message : String(error);
    const currentTurn = (ctx.state.turnsByThread.get(threadId) ?? []).find(
      (t) => t.turnId === turnId,
    );
    if (
      ctx.state.threads.has(threadId) &&
      currentTurn &&
      currentTurn.state !== "cancelled" &&
      currentTurn.state !== "discarded" &&
      currentTurn.state !== "completed" &&
      currentTurn.state !== "failed"
    ) {
      const failNow = new Date().toISOString();
      const finalizedToolActivities = latestToolActivities.map((act) =>
        act.status === "running"
          ? { ...act, status: "failed" as const, finishedAt: act.finishedAt ?? failNow }
          : act,
      );
      ctx.dispatchInternalCommand(
        {
          type: "turn.fail",
          threadId,
          turnId,
          failureReason: message,
          ...(finalizedToolActivities.length > 0
            ? { toolActivities: finalizedToolActivities }
            : {}),
          ...(latestThinkingText ? { thinkingText: latestThinkingText } : {}),
        },
        `fail-exc-${turnId}`,
      );
    }
    ctx.store.failReactorJob(job.jobId, message);
  } finally {
    clearInterval(heartbeat);
  }
}
