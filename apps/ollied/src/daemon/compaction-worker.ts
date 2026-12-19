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
 *    - 覆盖最近 `hotTailTurns` 轮之前的全部历史已完成回合，生成结构化、可审计的 Cold L1 Markdown 摘要，
 *      完整保留用户 Prompt、核心结论、受保护的盘中插话（`steering`）与文件/命令足迹；
 *    - 在单个 `BEGIN IMMEDIATE` 事务中原子取代旧检查点（`supersedeCheckpoints`）、持久化新检查点
 *      （`upsertCompactionCheckpoint`）并追加 `thread.compaction_created` 持久事件，最后广播给所有客户端。
 */

import { createHash, randomUUID } from "node:crypto";
import {
  DEFAULT_COMPACTION_POLICY,
  type CompactionCheckpointRecord,
  type EventEnvelope,
  type ReactorJobRecord,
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

    // 合成结构化 Cold L1 Markdown 摘要：保留每轮核心问答、受保护插话及文件/命令足迹
    const firstSeq = turnsToCover[0]!.seq;
    const lastSeq = lastCoveredTurn.seq;
    const digestLines: string[] = [];
    const steeringNotes: string[] = [];
    const modifiedFiles = new Map<string, { insertions: number; deletions: number }>();
    const readFiles = new Set<string>();
    const commandsSummary: string[] = [];
    let rawTokens = 0;

    for (const t of turnsToCover) {
      rawTokens += estimateTextTokens(t.promptText) + estimateTextTokens(t.answerText);
      for (const s of t.steering) {
        rawTokens += estimateTextTokens(s);
        steeringNotes.push(`- Turn #${t.seq}: ${condenseInlineText(s, 200)}`);
      }

      const fp = ctx.state.footprintsByTurn.get(t.turnId);
      if (fp) {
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

      const turnParts = [
        `- **Turn #${t.seq}** (\`${t.agentId}\`/\`${t.modelId}\`):`,
        `  - Prompt: ${condenseInlineText(t.promptText || "(attachments only)", 160)}`,
      ];
      if (t.steering.length > 0) {
        turnParts.push(
          `  - Steering: ${t.steering.map((s) => condenseInlineText(s, 140)).join(" | ")}`,
        );
      }
      if (t.answerText.trim()) {
        turnParts.push(`  - Answer: ${condenseInlineText(t.answerText, 220)}`);
      }
      if (fp) {
        const formattedFp = formatTurnFootprint(fp);
        if (formattedFp) {
          turnParts.push(`  - ${formattedFp}`);
        }
      }
      digestLines.push(turnParts.join("\n"));
    }

    const sections: string[] = [
      `## Cold L1 Compaction Checkpoint (Turns #${firstSeq}–#${lastSeq}, ${turnsToCover.length} turns)`,
      "",
      "### Turn Digest",
      ...digestLines,
    ];

    if (steeringNotes.length > 0) {
      sections.push("", "### Protected User Steering", ...steeringNotes);
    }

    const footprintLines: string[] = [];
    if (modifiedFiles.size > 0) {
      const list = [...modifiedFiles.entries()]
        .slice(0, 16)
        .map(([p, stats]) => `\`${p}\` (+${stats.insertions}/-${stats.deletions})`)
        .join(", ");
      footprintLines.push(`- Modified files: ${list}`);
    }
    if (readFiles.size > 0) {
      const list = [...readFiles]
        .slice(0, 16)
        .map((p) => `\`${p}\``)
        .join(", ");
      footprintLines.push(`- Inspected files: ${list}`);
    }
    if (commandsSummary.length > 0) {
      footprintLines.push(`- Commands run: ${commandsSummary.slice(0, 12).join(", ")}`);
    }
    if (footprintLines.length > 0) {
      sections.push("", "### Artifact Footprint Summary", ...footprintLines);
    }

    const summaryMarkdown = sections.join("\n");
    const summaryTokens = estimateTextTokens(summaryMarkdown);
    const savedTokens = Math.max(0, rawTokens - summaryTokens);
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
      historyEpoch: thread.historyEpoch,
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
      ctx.store.supersedeCheckpoints(threadId, thread.historyEpoch, ctx.store.db);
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
