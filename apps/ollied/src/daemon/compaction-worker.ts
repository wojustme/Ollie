/**
 * @fileoverview Cold L1 历史上下文异步压缩工作器（`queueKind: "compaction"`）。
 *
 * 架构职责（对应 `docs/02-storage-and-event-engine.md` 与 `docs/03-workspace-and-context-engine.md`）：
 * 1. **触发与去重 (`maybeBuildCompactionJobDraft`)**：
 *    在 `turn.complete` 单写事务前评估项目的 `CompactionPolicy`：
 *    - 轮数水位：当前 `historyEpoch` 中未被有效检查点覆盖的已完成回合数 `>= hotTailTurns + warmTailTurns`；
 *    - Token 水位：估算/实报 Token 数超过 `asyncThresholdRatio * contextWindow`（且至少有 1 轮位于热尾之外可压缩）；
 *    - 幂等去重：同一 `(threadId, historyEpoch)` 若已在 `reactor_jobs` 存在 `pending`/`leased` 压缩任务则跳过入队。
 * 2. **摘要合成与原子落盘 (`executeCompactionJob`)**：
 *    - 覆盖最近 `hotTailTurns` 轮之前的全部历史已完成回合；
 *    - 支持可选轻量辅助 LLM 摘要（`config.compactionLlm.enabled === true`）：使用已注册驱动创建干净的
 *      只读会话（`purpose: "compaction"`、Fail-Closed 权限拒绝、限时超时中止），若不可用/失败/超时
 *      则自动无损回落至确定性结构化 Markdown 摘要，并强制保全所有受保护用户 Steering；
 *    - **`no_gain` 门控**：若最终摘要未产生净 Token 节省（`savedTokens <= 0`），干净丢弃且绝不写入或覆写现有活跃检查点；
 *    - 在单个 `BEGIN IMMEDIATE` 事务中原子取代旧检查点（`supersedeCheckpoints`）、持久化新检查点
 *      （`upsertCompactionCheckpoint`）并追加 `thread.compaction_created` 持久事件，最后广播给所有客户端。
 */

import { createHash, randomUUID } from "node:crypto";
import {
  DEFAULT_COMPACTION_POLICY,
  type CompactionCheckpointRecord,
  type EventEnvelope,
  type ProjectRecord,
  type ReactorJobRecord,
  type ThreadRecord,
  type TokenUsage,
  type TurnRecord,
} from "@ollie/contracts";
import { formatTurnFootprint } from "@ollie/core";
import { LOCAL_OWNER_USER_ID, type ReactorJobDraft } from "@ollie/storage";
import { applyMemoryProjections } from "./projections.ts";
import {
  condenseInlineText,
  estimateTextTokens,
  type DaemonRuntimeContext,
} from "./types.ts";

const DEFAULT_AUX_LLM_TIMEOUT_MS = 15_000;

/**
 * 在 `turn.complete` 提交前评估是否需要为该会话派发一个 Cold L1 异步压缩任务。
 */
export function maybeBuildCompactionJobDraft(
  ctx: DaemonRuntimeContext,
  threadId: string,
  completingTurn: { turnId: string; answerText: string; usage: TokenUsage | null },
): ReactorJobDraft | null {
  const thread = ctx.state.threads.get(threadId);
  if (!thread) return null;
  const project = thread.projectId ? ctx.state.projects.get(thread.projectId) ?? null : null;
  const policy = project?.compaction ?? DEFAULT_COMPACTION_POLICY;
  if (!policy.enabled) return null;

  const hotTailTurns = Math.max(1, policy.hotTailTurns);
  const warmTailTurns = Math.max(
    1,
    policy.warmTailTurns ?? DEFAULT_COMPACTION_POLICY.warmTailTurns ?? 4,
  );

  // 将当前正在完成的回合一并计入已完成序列（此时 applyMemoryProjections 尚未执行）
  const existingTurns = ctx.state.turnsByThread.get(threadId) ?? [];
  const completedTurns: TurnRecord[] = [];
  for (const t of existingTurns) {
    if (t.turnId === completingTurn.turnId) {
      completedTurns.push({
        ...t,
        state: "completed",
        answerText: completingTurn.answerText,
        usage: completingTurn.usage,
      });
    } else if (t.state === "completed") {
      completedTurns.push(t);
    }
  }

  const activeCkpt =
    (ctx.state.checkpointsByThread.get(threadId) ?? []).find(
      (c) => c.status === "active" && c.historyEpoch === thread.historyEpoch,
    ) ?? null;

  let uncovered = completedTurns;
  if (activeCkpt) {
    const cutIdx = completedTurns.findIndex((t) => t.turnId === activeCkpt.coveredToTurnId);
    if (cutIdx >= 0) {
      uncovered = completedTurns.slice(cutIdx + 1);
    }
  }

  const turnThresholdReached = uncovered.length >= hotTailTurns + warmTailTurns;

  const latestUsage =
    completingTurn.usage ??
    [...completedTurns].reverse().find((t) => t.usage !== null)?.usage ??
    null;
  const contextWindow = latestUsage?.contextWindow ?? 128_000;
  const reportedTokens = latestUsage ? latestUsage.inputTokens + latestUsage.outputTokens : 0;
  let estimatedTextTokens = activeCkpt ? estimateTextTokens(activeCkpt.summaryMarkdown) : 0;
  for (const t of uncovered) {
    estimatedTextTokens += estimateTextTokens(t.promptText);
    estimatedTextTokens += estimateTextTokens(t.answerText);
    for (const s of t.steering) {
      estimatedTextTokens += estimateTextTokens(s);
    }
  }
  const estimatedTokens = Math.max(estimatedTextTokens, reportedTokens);
  const tokenThresholdReached =
    uncovered.length > hotTailTurns &&
    contextWindow > 0 &&
    estimatedTokens >= policy.asyncThresholdRatio * contextWindow;

  if (!turnThresholdReached && !tokenThresholdReached) {
    return null;
  }

  // 按 (threadId, historyEpoch) 互斥键查重，避免连续回合重复入队同一批压缩任务
  const concurrencyKey = `compaction:${threadId}:epoch:${thread.historyEpoch}`;
  const existingPending = ctx.store.db
    .prepare(
      `SELECT 1 FROM reactor_jobs
       WHERE queue_kind = 'compaction'
         AND concurrency_key = ?
         AND status IN ('pending', 'leased')
       LIMIT 1`,
    )
    .get(concurrencyKey);
  if (existingPending) {
    return null;
  }

  return {
    queueKind: "compaction",
    concurrencyKey,
    priority: 200,
    payload: {
      threadId,
      historyEpoch: thread.historyEpoch,
    },
  };
}

interface DeterministicDigestResult {
  readonly summaryMarkdown: string;
  readonly rawTokens: number;
  readonly steeringEntries: readonly { seq: number; text: string }[];
}

/**
 * 确定性构建结构化 Cold L1 Markdown 摘要（零 LLM 成本、去重紧凑版）。
 *
 * 将轮次摘要、受保护用户 Steering 与聚合后的文件/命令足迹分为独立段落（避免每轮重复拼接足迹与 Steering），
 * 同时将原始足迹一并计入 `rawTokens`，确保 `no_gain` 对比口径与 Mode B 回放一致。
 */
function buildDeterministicDigest(
  ctx: DaemonRuntimeContext,
  turnsToCover: readonly TurnRecord[],
): DeterministicDigestResult {
  const firstSeq = turnsToCover[0]!.seq;
  const lastSeq = turnsToCover[turnsToCover.length - 1]!.seq;
  const digestLines: string[] = [];
  const steeringEntries: { seq: number; text: string }[] = [];
  const modifiedFiles = new Map<string, { insertions: number; deletions: number }>();
  const readFiles = new Set<string>();
  const commandsSummary: string[] = [];
  let rawTokens = 0;

  for (const t of turnsToCover) {
    rawTokens += estimateTextTokens(t.promptText) + estimateTextTokens(t.answerText);
    for (const s of t.steering) {
      rawTokens += estimateTextTokens(s);
      const normalized = s.replace(/\s+/g, " ").trim();
      if (normalized) {
        steeringEntries.push({ seq: t.seq, text: normalized });
      }
    }

    const fp = ctx.state.footprintsByTurn.get(t.turnId);
    if (fp) {
      const formattedFp = formatTurnFootprint(fp);
      if (formattedFp) {
        rawTokens += estimateTextTokens(formattedFp);
      }
      for (const f of fp.filesChanged) {
        const prev = modifiedFiles.get(f.path);
        modifiedFiles.set(f.path, {
          insertions: (prev?.insertions ?? 0) + f.insertions,
          deletions: (prev?.deletions ?? 0) + f.deletions,
        });
      }
      for (const r of fp.filesRead) {
        readFiles.add(r);
      }
      for (const c of fp.commandsRun) {
        commandsSummary.push(`\`${condenseInlineText(c.command, 80)}\` (exit ${c.exitCode})`);
      }
    }

    const promptSnippet = condenseInlineText(t.promptText || "(attachments only)", 100);
    const answerSnippet = t.answerText.trim()
      ? ` -> ${condenseInlineText(t.answerText, 120)}`
      : "";
    digestLines.push(`- #${t.seq} (${t.agentId}): ${promptSnippet}${answerSnippet}`);
  }

  const sections: string[] = [
    `## Cold L1 Compaction Checkpoint (Turns #${firstSeq}–#${lastSeq}, ${turnsToCover.length} turns)`,
    "",
    "### Turn Digest",
    ...digestLines,
  ];

  if (steeringEntries.length > 0) {
    sections.push(
      "",
      "### Protected User Steering",
      ...steeringEntries.map((entry) => `- Turn #${entry.seq}: ${entry.text}`),
    );
  }

  const footprintLines: string[] = [];
  if (modifiedFiles.size > 0) {
    const list = [...modifiedFiles.entries()]
      .slice(0, 16)
      .map(([p, stats]) => `\`${p}\` (+${stats.insertions}/-${stats.deletions})`)
      .join(", ");
    footprintLines.push(`- Modified: ${list}`);
  }
  if (readFiles.size > 0) {
    const list = [...readFiles]
      .slice(0, 16)
      .map((p) => `\`${p}\``)
      .join(", ");
    footprintLines.push(`- Inspected: ${list}`);
  }
  if (commandsSummary.length > 0) {
    footprintLines.push(`- Commands: ${commandsSummary.slice(0, 12).join(", ")}`);
  }
  if (footprintLines.length > 0) {
    sections.push("", "### Artifact Footprint Summary", ...footprintLines);
  }

  return {
    summaryMarkdown: sections.join("\n"),
    rawTokens,
    steeringEntries,
  };
}

/**
 * 构建提交给辅助轻量 LLM 的只读摘要提示词。
 */
function buildCompactionPrompt(
  ctx: DaemonRuntimeContext,
  turnsToCover: readonly TurnRecord[],
): string {
  const firstSeq = turnsToCover[0]!.seq;
  const lastSeq = turnsToCover[turnsToCover.length - 1]!.seq;
  const transcript = turnsToCover
    .map((t) => {
      const fp = ctx.state.footprintsByTurn.get(t.turnId);
      const fpLine = fp ? formatTurnFootprint(fp) : "";
      const steeringLines = t.steering
        .map((s) => `[Protected User Steering]: ${s}`)
        .join("\n");
      return [
        `### Turn #${t.seq} (agent=${t.agentId})`,
        `User: ${t.promptText}`,
        steeringLines,
        `Assistant: ${t.answerText}`,
        fpLine,
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");

  return [
    `Summarize Turns #${firstSeq}–#${lastSeq} into a concise, structured Markdown Cold L1 Compaction Checkpoint.`,
    "Requirements:",
    "- Strictly read-only: do not invoke tools or modify files.",
    "- Be significantly shorter than the source transcript.",
    "- Preserve every [Protected User Steering] constraint verbatim.",
    "- Preserve key decisions, modified/inspected file paths, and command outcomes.",
    "",
    "Source turns:",
    transcript,
  ].join("\n");
}

/**
 * 可选：调用已注册驱动执行轻量辅助 LLM 压缩摘要（`purpose: "compaction"`，只读会话，限时超时）。
 *
 * 若未启用、目标驱动未注册、返回非完成态、内容为空、抛出异常或超时，均返回 `null` 由调用方回落至确定性摘要。
 */
async function tryAuxiliaryLlmCompaction(input: {
  ctx: DaemonRuntimeContext;
  job: ReactorJobRecord;
  thread: ThreadRecord;
  project: ProjectRecord | null;
  turnsToCover: readonly TurnRecord[];
  steeringEntries: readonly { seq: number; text: string }[];
}): Promise<string | null> {
  const llmCfg = input.ctx.config.compactionLlm;
  if (!llmCfg?.enabled) return null;

  const targetAgentId = llmCfg.agentId ?? input.thread.preferredAgent;
  const driver = input.ctx.drivers.get(targetAgentId);
  if (!driver) return null;

  const modelId = llmCfg.modelId ?? input.thread.preferredModel ?? "default";
  const timeoutMs = Math.max(10, llmCfg.timeoutMs ?? DEFAULT_AUX_LLM_TIMEOUT_MS);
  const existingWorktree = input.thread.worktreeId
    ? input.ctx.state.worktrees.get(input.thread.worktreeId)
    : undefined;
  const workspaceRoot =
    existingWorktree?.path ?? input.project?.repoRootPath ?? input.ctx.blobsDir;
  const account = input.ctx.accountPool.selectAccount(targetAgentId, null);
  const promptText = buildCompactionPrompt(input.ctx, input.turnsToCover);

  let sessionRef: string | null = null;
  let disposed = false;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const disposeOnce = (ref: string) => {
    if (disposed) return;
    disposed = true;
    void driver.dispose(ref).catch(() => {});
  };

  const runPromise: Promise<string | null> = (async () => {
    const ref = await driver.ensureSession(null, {
      threadId: input.thread.threadId,
      projectId: input.project?.projectId ?? null,
      workspaceRoot,
      ...(account ? { account } : {}),
      modelId,
      purpose: "compaction",
    });
    sessionRef = ref;
    if (timedOut || input.ctx.isClosed()) {
      disposeOnce(ref);
      return null;
    }
    const outcome = await driver.runTurn(
      ref,
      {
        turnId: `compaction_${input.job.jobId}`,
        promptText,
        modelId,
      },
      [],
      {
        emit: async () => {},
        requestPermission: async () => ({
          decision: "deny",
          reason: "Compaction summarization runs in strict read-only mode",
        }),
      },
    );
    if (outcome.status !== "completed") {
      return null;
    }
    const trimmed = outcome.answerText.trim();
    return trimmed.length > 0 ? trimmed : null;
  })().catch(() => null);

  const timeoutPromise = new Promise<"__timeout__">((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      if (sessionRef) {
        void driver.abort(sessionRef).catch(() => {});
      }
      resolve("__timeout__");
    }, timeoutMs);
    timer.unref();
  });

  try {
    const raced = await Promise.race([runPromise, timeoutPromise]);
    if (raced === "__timeout__" || raced === null) {
      return null;
    }
    // 强制受保护层不变量：若辅助 LLM 漏掉了任何用户 Steering 纠偏原文，则自动补全
    const missingSteering = input.steeringEntries.filter(
      (entry) => !raced.includes(entry.text),
    );
    if (missingSteering.length > 0) {
      const preservedLines = missingSteering
        .map((entry) => `- Turn #${entry.seq}: ${entry.text}`)
        .join("\n");
      return `${raced}\n\n### Protected User Steering\n${preservedLines}`;
    }
    return raced;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    if (sessionRef) {
      disposeOnce(sessionRef);
    }
  }
}

/**
 * 执行一条已租约的 `compaction` Reactor 任务，生成并原子落盘 Cold L1 压缩检查点。
 */
export async function executeCompactionJob(
  ctx: DaemonRuntimeContext,
  job: ReactorJobRecord,
): Promise<void> {
  const threadId = String(job.payload.threadId ?? "");
  const expectedEpoch = Number(job.payload.historyEpoch ?? 0);

  try {
    if (ctx.isClosed()) return;
    const thread = ctx.state.threads.get(threadId);
    // 若会话已被删除或已回滚至更高 historyEpoch，直接结束陈旧任务
    if (!thread || (expectedEpoch > 0 && thread.historyEpoch !== expectedEpoch)) {
      ctx.store.completeReactorJob(job.jobId);
      return;
    }

    const project = thread.projectId ? ctx.state.projects.get(thread.projectId) ?? null : null;
    const policy = project?.compaction ?? DEFAULT_COMPACTION_POLICY;
    if (!policy.enabled) {
      ctx.store.completeReactorJob(job.jobId);
      return;
    }

    const completedTurns = (ctx.state.turnsByThread.get(threadId) ?? []).filter(
      (t) => t.state === "completed",
    );
    const hotTailTurns = Math.max(1, policy.hotTailTurns);
    if (completedTurns.length <= hotTailTurns) {
      ctx.store.completeReactorJob(job.jobId);
      return;
    }

    const turnsToCover = completedTurns.slice(0, completedTurns.length - hotTailTurns);
    const lastCoveredTurn = turnsToCover[turnsToCover.length - 1];
    if (!lastCoveredTurn) {
      ctx.store.completeReactorJob(job.jobId);
      return;
    }

    const existingActive =
      (ctx.state.checkpointsByThread.get(threadId) ?? []).find(
        (c) => c.status === "active" && c.historyEpoch === thread.historyEpoch,
      ) ?? null;
    if (existingActive && existingActive.coveredToTurnId === lastCoveredTurn.turnId) {
      ctx.store.completeReactorJob(job.jobId);
      return;
    }

    // 1. 始终预先构建确定性结构化 Markdown 摘要并统计原始 Token 与受保护 Steering
    const deterministic = buildDeterministicDigest(ctx, turnsToCover);

    // 2. 可选轻量辅助 LLM 摘要（未配置/失败/超时时无缝回落至确定性摘要）
    const llmSummary = await tryAuxiliaryLlmCompaction({
      ctx,
      job,
      thread,
      project,
      turnsToCover,
      steeringEntries: deterministic.steeringEntries,
    });

    if (ctx.isClosed()) return;
    // 防幽灵回流：若在异步 LLM 调用期间会话被删或回滚递增了 historyEpoch，立即放弃落盘
    const freshThread = ctx.state.threads.get(threadId);
    if (!freshThread || freshThread.historyEpoch !== thread.historyEpoch) {
      ctx.store.completeReactorJob(job.jobId);
      return;
    }

    const summaryMarkdown = llmSummary ?? deterministic.summaryMarkdown;
    const summaryTokens = estimateTextTokens(summaryMarkdown);
    const savedTokens = deterministic.rawTokens - summaryTokens;

    // 3. no_gain 门控：若压缩摘要未比原始轮次更省 Token，直接丢弃且绝不覆写已有活跃检查点
    if (savedTokens <= 0) {
      ctx.store.completeReactorJob(job.jobId);
      return;
    }

    const sourceDigest = createHash("sha256")
      .update(
        JSON.stringify(
          turnsToCover.map((t) => ({
            turnId: t.turnId,
            seq: t.seq,
            promptText: t.promptText,
            steering: t.steering,
            answerText: t.answerText,
          })),
        ),
      )
      .digest("hex");

    const now = new Date().toISOString();
    const checkpoint: CompactionCheckpointRecord = {
      checkpointId: `ckpt_${randomUUID().slice(0, 12)}`,
      threadId,
      historyEpoch: freshThread.historyEpoch,
      coveredToTurnId: lastCoveredTurn.turnId,
      coveredTurnCount: turnsToCover.length,
      sourceDigest,
      summaryMarkdown,
      savedTokens,
      status: "active",
      createdAt: now,
    };

    // 单事务原子提交：将同纪元旧检查点置为 superseded + 写入新检查点 + 追加事件日志
    let envelope: EventEnvelope;
    ctx.store.db.exec("BEGIN IMMEDIATE");
    try {
      ctx.store.supersedeCheckpoints(threadId, freshThread.historyEpoch, ctx.store.db);
      ctx.store.upsertCompactionCheckpoint(checkpoint, ctx.store.db);
      envelope = ctx.store.appendEphemeralEvent({
        streamScope: `thread:${threadId}`,
        actorId: LOCAL_OWNER_USER_ID,
        causationKey: `compaction-${job.jobId}`,
        now,
        event: {
          type: "thread.compaction_created",
          checkpoint,
        },
      });
      ctx.store.db.exec("COMMIT");
    } catch (err) {
      ctx.store.db.exec("ROLLBACK");
      throw err;
    }

    applyMemoryProjections(ctx.state, [envelope.event], LOCAL_OWNER_USER_ID, now);
    ctx.broadcast([envelope]);
    ctx.store.completeReactorJob(job.jobId, now);
  } catch (error) {
    if (ctx.isClosed()) return;
    const message = error instanceof Error ? error.message : String(error);
    ctx.store.failReactorJob(job.jobId, message);
  }
}
