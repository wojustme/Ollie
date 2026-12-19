/**
 * @fileoverview 双模上下文规划引擎（Dual-Mode Context Planner）。
 *
 * 架构定位（参见 `docs/03-workspace-and-context-engine.md` 第 2~3 节）：
 * - **Mode A（`native_resume` 原生续接）**：当且仅当驱动声明支持 `resume`、存在 `nativeSessionRef`，
 *   且五元组亲和签名（`agentId`, `accountId`, `workspaceScope`, `historyEpoch`, `policyFingerprint`）
 *   全部精确命中时复用底层 CLI 原生会话，最大化命中模型 KV Prompt Cache。
 * - **Mode B（`platform_replay` 平台三温区回放）**：一旦切换 Agent/账号/工作区、修改系统规则，
 *   或因历史回滚导致 `historyEpoch` 递增（防幽灵回流 Anti-Ghost Reflow），立即降级重建三温区上下文：
 *   1. `system_policy`：受保护的项目系统提示词；
 *   2. `cold_checkpoint`：校验 `status === "active"` 且同 `historyEpoch` 的 Cold L1 摘要检查点；
 *   3. `warm_history`：中间温区经 L0 折叠的长代码块 + 受保护的用户 Steering + 工具足迹；
 *   4. `hot_history`：最近 `hotTailTurns` 轮完整原文 + 受保护 Steering + 工具足迹。
 */

import { createHash } from "node:crypto";
import type { ContextHandoffBlock } from "@ollie/agent-sdk";
import type {
  AgentId,
  CompactionCheckpointRecord,
  CompactionPolicy,
  ExecutionMode,
  ThreadRecord,
  TurnArtifactFootprint,
  TurnRecord,
} from "@ollie/contracts";
import { foldWarmTurnText, formatTurnFootprint } from "./l0-compactor.ts";

/**
 * 计算原生会话复用的确定性 SHA-256 亲和签名。
 *
 * **核心不变式**：五项输入中任意一项变化（特别是回滚/删改历史导致 `historyEpoch` 递增，
 * 或 429 限流导致 BYOS `accountId` 轮换），签名立即失配，强制退回 `platform_replay` 重建干净会话。
 */
export function computeNativeSessionKey(input: {
  agentId: AgentId;
  accountId: string | null;
  workspaceScope: string;
  historyEpoch: number;
  policyFingerprint: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.agentId,
        input.accountId ?? "default",
        input.workspaceScope,
        input.historyEpoch,
        input.policyFingerprint,
      ]),
    )
    .digest("hex");
}

/** 双模上下文规划输出结果。 */
export interface DualModeContextPlan {
  /** 本轮最终选定的执行模式：`native_resume`（增量续接）或 `platform_replay`（三温区重建）。 */
  readonly mode: ExecutionMode;
  /** 本轮期望绑定的会话亲和签名；执行启动后写回 `thread.nativeSessionKey`。 */
  readonly expectedSessionKey: string;
  /** Mode B 模式下按顺序装配的上下文交接块；Mode A 模式下恒为空数组。 */
  readonly blocks: ContextHandoffBlock[];
}

/**
 * 双模上下文规划纯函数。
 *
 * 根据线程当前状态、目标 Agent 能力位、系统策略、已完成祖先轮次、工具足迹及活跃 L1 检查点，
 * 确定性产出 {@link DualModeContextPlan}。
 */
export function planTurnContext(input: {
  thread: ThreadRecord;
  agentSupportsResume: boolean;
  targetAgentId: AgentId;
  targetAccountId: string | null;
  workspaceScope: string;
  systemPolicyText: string;
  compactionPolicy: CompactionPolicy;
  completedAncestors: readonly TurnRecord[];
  footprints: Readonly<Record<string, TurnArtifactFootprint>>;
  activeCheckpoint: CompactionCheckpointRecord | null;
}): DualModeContextPlan {
  const policyFingerprint = createHash("sha256")
    .update(input.systemPolicyText)
    .digest("hex")
    .slice(0, 16);

  const expectedSessionKey = computeNativeSessionKey({
    agentId: input.targetAgentId,
    accountId: input.targetAccountId,
    workspaceScope: input.workspaceScope,
    historyEpoch: input.thread.historyEpoch,
    policyFingerprint,
  });

  // Mode A 判定：仅在能力位支持且原生会话句柄与亲和签名双重命中时允许原生续接
  if (
    input.agentSupportsResume &&
    input.thread.nativeSessionRef &&
    input.thread.nativeSessionKey === expectedSessionKey
  ) {
    return {
      mode: "native_resume",
      expectedSessionKey,
      blocks: [],
    };
  }

  // Mode B 装配：系统规则 -> Cold L1 检查点 -> Warm L0 折叠区 -> Hot 完整热尾区
  const blocks: ContextHandoffBlock[] = [];
  if (input.systemPolicyText.trim()) {
    blocks.push({
      blockId: "policy",
      kind: "system_policy",
      content: input.systemPolicyText.trim(),
    });
  }

  let uncoveredTurns = [...input.completedAncestors];

  // 防幽灵回流校验：仅采用 status === "active" 且 historyEpoch 严格匹配的检查点
  if (
    input.compactionPolicy.enabled &&
    input.activeCheckpoint &&
    input.activeCheckpoint.status === "active" &&
    input.activeCheckpoint.historyEpoch === input.thread.historyEpoch
  ) {
    const cutIdx = uncoveredTurns.findIndex((t) => t.turnId === input.activeCheckpoint?.coveredToTurnId);
    if (cutIdx >= 0) {
      blocks.push({
        blockId: `ckpt:${input.activeCheckpoint.checkpointId}`,
        kind: "cold_checkpoint",
        content: `[Historical Checkpoint covering ${input.activeCheckpoint.coveredTurnCount} turns]\n${input.activeCheckpoint.summaryMarkdown}`,
      });
      uncoveredTurns = uncoveredTurns.slice(cutIdx + 1);
    }
  }

  // 划分温区（Warm L0）与热尾区（Hot Tail）；禁用压缩时全部归入热尾完整保留
  const hotCount = input.compactionPolicy.enabled
    ? Math.max(1, input.compactionPolicy.hotTailTurns)
    : uncoveredTurns.length;
  const splitIndex = Math.max(0, uncoveredTurns.length - hotCount);
  const warmTurns = uncoveredTurns.slice(0, splitIndex);
  const hotTurns = uncoveredTurns.slice(splitIndex);

  if (warmTurns.length > 0) {
    const warmRendered = warmTurns
      .map((turn) => {
        // 受保护层不变式：运行中用户追加的 Steering 纠偏原文在温区亦必须完整保留
        const steeringLines = turn.steering.map((s) => `[Protected User Steering]: ${s}`).join("\n");
        const foldedAnswer = foldWarmTurnText(turn.answerText);
        const fp = input.footprints[turn.turnId];
        const fpLine = fp ? `\n${formatTurnFootprint(fp)}` : "";
        return [
          `### Turn #${turn.seq} (agent=${turn.agentId}, state=${turn.state})`,
          `User: ${turn.promptText}`,
          steeringLines,
          `Assistant: ${foldedAnswer}${fpLine}`,
        ]
          .filter(Boolean)
          .join("\n");
      })
      .join("\n\n");

    blocks.push({
      blockId: "warm-l0",
      kind: "warm_history",
      content: warmRendered,
    });
  }

  if (hotTurns.length > 0) {
    const hotRendered = hotTurns
      .map((turn) => {
        const steeringLines = turn.steering.map((s) => `[Protected User Steering]: ${s}`).join("\n");
        const fp = input.footprints[turn.turnId];
        const fpLine = fp ? `\n${formatTurnFootprint(fp)}` : "";
        return [
          `### Turn #${turn.seq} (agent=${turn.agentId}, state=${turn.state})`,
          `User: ${turn.promptText}`,
          steeringLines,
          `Assistant: ${turn.answerText}${fpLine}`,
        ]
          .filter(Boolean)
          .join("\n");
      })
      .join("\n\n");

    blocks.push({
      blockId: "hot-tail",
      kind: "hot_history",
      content: hotRendered,
    });
  }

  return {
    mode: "platform_replay",
    expectedSessionKey,
    blocks,
  };
}
