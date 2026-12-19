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

import { randomUUID } from "node:crypto";
import type {
  AgentMcpServerConfig,
  AgentPermissionRequest,
  AgentQuestionRequest,
  AgentRuntimeEvent,
} from "@ollie/agent-sdk";
import { BUILTIN_AGENT_MODELS } from "@ollie/agents";
import {
  clampExecutionModeToCeiling,
  DEFAULT_COMPACTION_POLICY,
  normalizeAgentExecutionMode,
  type AgentId,
  type BuiltinAgentId,
  type CompactionCheckpointRecord,
  type ReactorJobRecord,
  type TokenUsage,
  type TurnArtifactFootprint,
  type TurnPlanStep,
  type TurnRecord,
  type TurnToolActivity,
} from "@ollie/contracts";
import { estimateTextTokens, formatTurnFootprint, planTurnContext } from "@ollie/core";
import { LOCAL_OWNER_USER_ID } from "@ollie/storage";
import type { ApprovalGate } from "./approval-gate.ts";
import { applyMemoryProjections } from "./projections.ts";
import type { QuestionGate } from "./question-gate.ts";
import { TurnStreamCoalescer } from "./stream-coalescer.ts";
import { upsertToolActivityList, type DaemonRuntimeContext } from "./types.ts";
import { materializeTurnAttachments, resolveWorkspacePath } from "./workspace-resolver.ts";

const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
const DEFAULT_SYNC_COMPACTION_WAIT_MS = 2_000;

/**
 * 解析当前轮次目标模型的上下文窗口大小（Token）：
 * 优先采用历史祖先回合实报的 `usage.contextWindow`，其次回落至内置静态模型目录，最后兜底 `128_000`。
 */
function resolveContextWindowTokens(
  completedAncestors: readonly TurnRecord[],
  agentId: AgentId,
  modelId: string,
): number {
  for (let i = completedAncestors.length - 1; i >= 0; i--) {
    const win = completedAncestors[i]?.usage?.contextWindow;
    if (typeof win === "number" && Number.isFinite(win) && win > 0) {
      return win;
    }
  }
  const catalog = BUILTIN_AGENT_MODELS[agentId as BuiltinAgentId];
  if (catalog && catalog.length > 0) {
    const matched =
      modelId && modelId !== "default" ? catalog.find((m) => m.id === modelId) : undefined;
    const chosen = matched ?? catalog.find((m) => m.isDefault) ?? catalog[0];
    if (
      chosen &&
      typeof chosen.contextWindow === "number" &&
      Number.isFinite(chosen.contextWindow) &&
      chosen.contextWindow > 0
    ) {
      return chosen.contextWindow;
    }
  }
  return DEFAULT_CONTEXT_WINDOW_TOKENS;
}

/** 估算新轮次启动前的当前上下文 Token 占用（取文本估算与最近实报用量的较大值）。 */
function estimatePreTurnContextTokens(input: {
  systemPolicyText: string;
  activeCheckpoint: CompactionCheckpointRecord | null;
  completedAncestors: readonly TurnRecord[];
  footprints: Readonly<Record<string, TurnArtifactFootprint>>;
  pendingPromptText: string;
}): number {
  const promptTokens = estimateTextTokens(input.pendingPromptText);
  let textTokens = estimateTextTokens(input.systemPolicyText) + promptTokens;
  let uncovered = input.completedAncestors;

  if (input.activeCheckpoint) {
    const cutIdx = input.completedAncestors.findIndex(
      (t) => t.turnId === input.activeCheckpoint?.coveredToTurnId,
    );
    if (cutIdx >= 0) {
      textTokens += estimateTextTokens(input.activeCheckpoint.summaryMarkdown);
      uncovered = input.completedAncestors.slice(cutIdx + 1);
    }
  }

  let latestUsage: TokenUsage | null = null;
  for (const t of uncovered) {
    textTokens += estimateTextTokens(t.promptText) + estimateTextTokens(t.answerText);
    for (const s of t.steering) {
      textTokens += estimateTextTokens(s);
    }
    const fp = input.footprints[t.turnId];
    if (fp) {
      textTokens += estimateTextTokens(formatTurnFootprint(fp));
    }
    if (t.usage) {
      latestUsage = t.usage;
    }
  }

  const reportedTokens = latestUsage
    ? latestUsage.inputTokens + latestUsage.outputTokens + promptTokens
    : 0;
  return Math.max(textTokens, reportedTokens);
}

/** 检查指定 `(threadId, historyEpoch)` 是否存在尚未完成的 `compaction` 任务。 */
function hasInFlightCompactionJob(ctx: DaemonRuntimeContext, concurrencyKey: string): boolean {
  const row = ctx.store.db
    .prepare(
      `SELECT 1 FROM reactor_jobs
       WHERE queue_kind = 'compaction'
         AND concurrency_key = ?
         AND status IN ('pending', 'leased')
       LIMIT 1`,
    )
    .get(concurrencyKey);
  return row !== undefined;
}

/**
 * 90% 同步保护水位等待钩子：在限定时间 `waitMs` 内等待同纪元在途 `compaction` 任务收敛，
 * 以便本轮 `planTurnContext` 直接消费最新生成的 Cold L1 检查点；超时后立即放行由 L0 强裁剪兜底。
 */
async function waitForInFlightCompaction(
  ctx: DaemonRuntimeContext,
  concurrencyKey: string,
  waitMs: number,
): Promise<void> {
  if (waitMs <= 0 || ctx.isClosed()) return;
  if (!hasInFlightCompactionJob(ctx, concurrencyKey)) return;
  if (ctx.isReactorRunning()) {
    ctx.scheduleReactorPump();
  }
  const deadline = Date.now() + waitMs;
  while (!ctx.isClosed() && hasInFlightCompactionJob(ctx, concurrencyKey)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const step = Math.min(25, remaining);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, step);
      timer.unref();
    });
  }
}

/**
 * 当子委托线程回合收敛后，自动唤醒父线程（若父线程仍在运行且支持 steer 则实时注入，否则排队续跑通知）。
 */
function notifyParentOfChildTurnSettled(
  ctx: DaemonRuntimeContext,
  childThreadId: string,
  childTitle: string,
  childAgentId: string,
  outcomeStatus: "completed" | "failed" | "cancelled",
  answerText: string,
  failureReason: string | null,
  filesChanged: readonly { path: string }[],
): void {
  const childThread = ctx.state.threads.get(childThreadId);
  const parentThreadId = childThread?.parentThreadId;
  if (!parentThreadId) return;
  const parentThread = ctx.state.threads.get(parentThreadId);
  if (!parentThread) return;

  const filesLine =
    filesChanged.length > 0
      ? `\nChanged files (${filesChanged.length}): ${filesChanged
          .slice(0, 12)
          .map((f) => f.path)
          .join(", ")}`
      : "";
  const summaryBody =
    outcomeStatus === "completed"
      ? (answerText || "(no text output)").slice(0, 1200)
      : `Failure/Cancel reason: ${failureReason ?? outcomeStatus}`;
  const notification = [
    `<ollie_subtask_result threadId="${childThreadId}" agent="${childAgentId}" status="${outcomeStatus}" title="${childTitle}">`,
    summaryBody + filesLine,
    "</ollie_subtask_result>",
  ].join("\n");

  const runningParentTurnId = parentThread.runningTurnId;
  if (runningParentTurnId) {
    const activeParent = ctx.state.activeTurnExecutions.get(runningParentTurnId);
    if (activeParent && activeParent.driver.manifest.capabilities.steer) {
      ctx.dispatchInternalCommand(
        {
          type: "turn.steer",
          threadId: parentThreadId,
          turnId: runningParentTurnId,
          steeringText: notification,
        },
        `subtask-steer-${childThreadId}-${randomUUID().slice(0, 6)}`,
      );
      return;
    }
  }

  const nextTurnId = `turn_subcb_${randomUUID().slice(0, 10)}`;
  ctx.dispatchInternalCommand(
    {
      type: "turn.submit",
      threadId: parentThreadId,
      turnId: nextTurnId,
      promptText: notification,
      agentOverride: parentThread.preferredAgent,
      modelOverride: parentThread.preferredModel,
      ...(parentThread.preferredAgentMode ? { agentModeOverride: parentThread.preferredAgentMode } : {}),
      ...(parentThread.preferredReasoningEffort
        ? { reasoningEffortOverride: parentThread.preferredReasoningEffort }
        : {}),
    },
    `subtask-resume-${childThreadId}-${nextTurnId}`,
  );
}

/**
 * 执行一条已租约的 `agent_run` Reactor 任务。
 */
export async function executeAgentRunJob(
  ctx: DaemonRuntimeContext,
  approvalGate: ApprovalGate,
  questionGate: QuestionGate,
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

  // 若回合在排队或冷却等待阶段已被取消、完成或丢弃，则幂等结束任务
  if (turn.state !== "queued" && turn.state !== "cooldown_waiting") {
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
  let latestPlanSteps: TurnPlanStep[] | undefined;
  let latestThinkingText = "";
  let issuedMcpToken: string | null = null;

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
      const compactionPolicy = project?.compaction ?? DEFAULT_COMPACTION_POLICY;
      const systemPolicyText = project?.systemPrompt ?? "";
      const contextWindowTokens = resolveContextWindowTokens(
        completedAncestors,
        turn.agentId,
        turn.modelId,
      );

      let activeCheckpoint =
        (ctx.state.checkpointsByThread.get(threadId) ?? []).find(
          (c) => c.status === "active" && c.historyEpoch === currentThread.historyEpoch,
        ) ?? null;

      // 90% 同步保护钩子：若估算上下文已触达同步保护水位且同纪元存在 pending/leased 压缩任务，
      // 限时等待其完成后再重读活跃检查点进入 planTurnContext
      if (compactionPolicy.enabled && contextWindowTokens > 0) {
        const syncRatio =
          compactionPolicy.syncThresholdRatio > 0 ? compactionPolicy.syncThresholdRatio : 0.9;
        const estimatedContextTokens = estimatePreTurnContextTokens({
          systemPolicyText,
          activeCheckpoint,
          completedAncestors,
          footprints: footprintsRecord,
          pendingPromptText: turn.promptText,
        });
        if (estimatedContextTokens >= syncRatio * contextWindowTokens) {
          const concurrencyKey = `compaction:${threadId}:epoch:${currentThread.historyEpoch}`;
          const waitMs = ctx.config.syncCompactionWaitMs ?? DEFAULT_SYNC_COMPACTION_WAIT_MS;
          await waitForInFlightCompaction(ctx, concurrencyKey, waitMs);
          if (ctx.isClosed()) return;
          const postWaitThread = ctx.state.threads.get(threadId);
          const postWaitTurnState = (ctx.state.turnsByThread.get(threadId) ?? []).find(
            (t) => t.turnId === turnId,
          )?.state;
          if (
            !postWaitThread ||
            postWaitTurnState === "cancelled" ||
            postWaitTurnState === "discarded"
          ) {
            ctx.store.completeReactorJob(job.jobId);
            return;
          }
          activeCheckpoint =
            (ctx.state.checkpointsByThread.get(threadId) ?? []).find(
              (c) => c.status === "active" && c.historyEpoch === postWaitThread.historyEpoch,
            ) ?? null;
        }
      }

      const planningThread = ctx.state.threads.get(threadId) ?? currentThread;
      const plan = planTurnContext({
        thread: planningThread,
        agentSupportsResume: driver.manifest.capabilities.resume,
        targetAgentId: turn.agentId,
        targetAccountId: selectedAccount?.accountId ?? null,
        workspaceScope: planningThread.worktreeId ?? workspacePath,
        systemPolicyText,
        compactionPolicy,
        completedAncestors,
        footprints: footprintsRecord,
        activeCheckpoint,
        contextWindowTokens,
      });

      const effectiveMode = clampExecutionModeToCeiling(
        normalizeAgentExecutionMode(
          turn.agentMode ?? planningThread.preferredAgentMode ?? project?.defaultExecutionMode,
          "supervised",
        ),
        project?.maxExecutionMode,
      );

      // 若本机回环 HTTP MCP 网关已启动，为本轮签发受控短期会话令牌并注入给支持 MCP 的 Agent
      let mcpServers: AgentMcpServerConfig[] | undefined;
      let extraEnv: Record<string, string> | undefined;
      const mcpBaseUrl = ctx.getMcpBaseUrl();
      if (mcpBaseUrl) {
        if (issuedMcpToken) {
          ctx.revokeMcpSessionToken(issuedMcpToken);
        }
        issuedMcpToken = ctx.issueMcpSessionToken({
          threadId,
          turnId,
          projectId: project?.projectId ?? null,
          depth: planningThread.delegationDepth ?? 0,
          parentMode: effectiveMode,
        });
        const mcpUrl = `${mcpBaseUrl}/v2/mcp`;
        mcpServers = [
          {
            name: "ollie",
            transport: "http",
            url: mcpUrl,
            headers: { Authorization: `Bearer ${issuedMcpToken}` },
          },
        ];
        extraEnv = {
          OLLIE_MCP_URL: mcpUrl,
          OLLIE_MCP_TOKEN: issuedMcpToken,
          OLLIE_THREAD_ID: threadId,
        };
      }

      const sessionRef = await driver.ensureSession(
        plan.mode === "native_resume" ? currentThread.nativeSessionRef : null,
        {
          threadId,
          projectId: project?.projectId ?? null,
          workspaceRoot: workspacePath,
          ...(selectedAccount ? { account: selectedAccount } : {}),
          ...(mcpServers ? { mcpServers } : {}),
          ...(extraEnv ? { extraEnv } : {}),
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
      let planSteps: TurnPlanStep[] | undefined;
      let thinkingText = "";
      latestThinkingText = "";
      const turnStartedAtMs = Date.now();
      let streamedUsage: TokenUsage | null = null;
      let resolvedSessionRef = sessionRef;
      const coalescer = new TurnStreamCoalescer(ctx, threadId, turnId, 50);

      const emitToolActivity = (activity: TurnToolActivity, now: string) => {
        coalescer.flush();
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
          agentMode: effectiveMode,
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
              coalescer.pushText(ev.delta);
            } else if (ev.type === "thinking.delta") {
              if (!ev.delta) return;
              thinkingText += ev.delta;
              latestThinkingText = thinkingText;
              coalescer.pushThinking(ev.delta);
            } else if (ev.type === "tool.output_delta") {
              coalescer.pushToolOutput(ev.callId, ev.delta, ev.stream ?? "stdout");
            } else if (ev.type === "plan.updated") {
              coalescer.flush();
              planSteps = [...ev.steps];
              latestPlanSteps = planSteps;
              const now = new Date().toISOString();
              const envelope = ctx.store.appendEphemeralEvent({
                streamScope: `thread:${threadId}`,
                actorId: LOCAL_OWNER_USER_ID,
                causationKey: `plan-${turnId}`,
                now,
                event: {
                  type: "turn.plan_updated",
                  threadId,
                  turnId,
                  steps: planSteps,
                },
              });
              applyMemoryProjections(ctx.state, [envelope.event], LOCAL_OWNER_USER_ID, now);
              ctx.broadcast([envelope]);
            } else if (ev.type === "models.discovered") {
              if (ev.models.length > 0) {
                ctx.store.upsertAgentModelCatalog(
                  turn.agentId,
                  ev.models.map((m) => ({
                    id: m.id,
                    displayName: m.displayName,
                    contextWindow: m.contextWindow,
                    ...(m.isDefault ? { isDefault: true } : {}),
                    ...(m.supportedReasoningEfforts
                      ? { supportedReasoningEfforts: [...m.supportedReasoningEfforts] }
                      : {}),
                    ...(m.defaultReasoningEffort
                      ? { defaultReasoningEffort: m.defaultReasoningEffort }
                      : {}),
                  })),
                  ev.source,
                );
              }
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
            coalescer.flush();
            return approvalGate.requestApproval(ctx, threadId, turnId, req, {
              effectiveMode,
              workspaceRoot: workspacePath,
            });
          },
          requestQuestion: async (req: AgentQuestionRequest) => {
            coalescer.flush();
            return questionGate.requestQuestion(ctx, threadId, turnId, req);
          },
        },
      );

      coalescer.dispose();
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

      if (outcome.status === "rate_limited") {
        const rateLimitNow = new Date().toISOString();
        const resetAt =
          outcome.rateLimitResetAt ?? new Date(Date.now() + 15 * 60 * 1000).toISOString();
        if (selectedAccount) {
          ctx.accountPool.markRateLimited(selectedAccount.accountId, resetAt, rateLimitNow);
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
        // 全账号均进入冷却且存在合法的未来恢复时间戳（<= 24h）：切入 cooldown_waiting 并投递延迟续跑任务
        const resetMs = Date.parse(resetAt);
        const nowMs = Date.now();
        if (
          outcome.rateLimitResetAt &&
          Number.isFinite(resetMs) &&
          resetMs > nowMs &&
          resetMs - nowMs <= 24 * 60 * 60 * 1000
        ) {
          ctx.dispatchInternalCommand(
            {
              type: "turn.mark_cooldown_waiting",
              threadId,
              turnId,
              resetAt,
              reason: outcome.failureReason ?? "All accounts rate-limited; waiting for cooldown reset",
            },
            `cooldown-wait-${turnId}-${resetAt}`,
            rateLimitNow,
          );
          ctx.store.completeReactorJob(job.jobId);
          return;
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
            ...(planSteps && planSteps.length > 0 ? { planSteps } : {}),
            ...(thinkingText ? { thinkingText } : {}),
          },
          `complete-${turnId}`,
        );
        notifyParentOfChildTurnSettled(
          ctx,
          threadId,
          thread.title,
          turn.agentId,
          "completed",
          outcome.answerText,
          null,
          filesChanged,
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
        notifyParentOfChildTurnSettled(
          ctx,
          threadId,
          thread.title,
          turn.agentId,
          "cancelled",
          outcome.answerText,
          outcome.failureReason,
          filesChanged,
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
            ...(planSteps && planSteps.length > 0 ? { planSteps } : {}),
            ...(thinkingText ? { thinkingText } : {}),
          },
          `fail-${turnId}`,
        );
        notifyParentOfChildTurnSettled(
          ctx,
          threadId,
          thread.title,
          turn.agentId,
          "failed",
          outcome.answerText,
          outcome.failureReason,
          filesChanged,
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
          ...(latestPlanSteps && latestPlanSteps.length > 0 ? { planSteps: latestPlanSteps } : {}),
          ...(latestThinkingText ? { thinkingText: latestThinkingText } : {}),
        },
        `fail-exc-${turnId}`,
      );
    }
    ctx.store.failReactorJob(job.jobId, message);
  } finally {
    if (issuedMcpToken) {
      ctx.revokeMcpSessionToken(issuedMcpToken);
    }
    clearInterval(heartbeat);
  }
}
