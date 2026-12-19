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
 *   3. `warm_history`：中间温区经 L0 折叠的长代码块/表格、已覆盖失败轮次折叠 + 受保护的用户 Steering + 工具足迹；
 *   4. `hot_history`：最近 `hotTailTurns` 轮完整原文 + 受保护 Steering + 工具足迹；
 *   5. **90% 同步保护水位**：若提供 `contextWindowTokens` 且 Mode B 回放估算超过
 *      `compactionPolicy.syncThresholdRatio * contextWindowTokens`，依次执行：
 *      热尾缩减至下限 2 轮 -> 更强 L0 折叠 -> 单轮超长正文二分首尾裁剪，同时严格保全所有受保护层不变量。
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
import {
  estimateTextTokens,
  foldWarmTurnText,
  formatSupersededFailedTurn,
  formatTurnFootprint,
  isSupersededFailedTurn,
  truncateTextHeadTail,
} from "./l0-compactor.ts";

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

/** 估算一组上下文交接块的总 Token 数。 */
export function estimateBlocksTokens(blocks: readonly ContextHandoffBlock[]): number {
  let total = 0;
  for (const block of blocks) {
    total += estimateTextTokens(block.content);
  }
  return total;
}

/** 双模上下文规划输出结果。 */
export interface DualModeContextPlan {
  /** 本轮最终选定的执行模式：`native_resume`（增量续接）或 `platform_replay`（三温区重建）。 */
  readonly mode: ExecutionMode;
  /** 本轮期望绑定的会话亲和签名；执行启动后写回 `thread.nativeSessionKey`。 */
  readonly expectedSessionKey: string;
  /** Mode B 模式下按顺序装配的上下文交接块；Mode A 模式下恒为空数组。 */
  readonly blocks: ContextHandoffBlock[];
  /** 是否触发了 90% 同步保护水位裁剪（向后兼容可选元数据）。 */
  readonly syncProtectionApplied?: boolean;
  /** Mode B 回放块总估算 Token 数（向后兼容可选元数据）。 */
  readonly estimatedTokens?: number;
}

interface FoldingParams {
  readonly maxLines: number;
  readonly headLines: number;
  readonly tailLines: number;
  readonly maxTableRows: number;
}

const DEFAULT_WARM_FOLDING: FoldingParams = {
  maxLines: 24,
  headLines: 12,
  tailLines: 8,
  maxTableRows: 5,
};

const STRONG_WARM_FOLDING: FoldingParams = {
  maxLines: 8,
  headLines: 3,
  tailLines: 2,
  maxTableRows: 2,
};

const STRONG_HOT_FOLDING: FoldingParams = {
  maxLines: 12,
  headLines: 5,
  tailLines: 3,
  maxTableRows: 3,
};

/**
 * 将单轮的 prompt/answer 正文裁剪至总字符数上限 `maxBodyChars`（仅裁超长侧，保留首尾），
 * 不触碰任何受保护的用户 Steering、标题或工具足迹。
 */
function truncateTurnBodyToCharLimit(
  promptText: string,
  answerText: string,
  maxBodyChars: number,
): { promptText: string; answerText: string } {
  if (promptText.length + answerText.length <= maxBodyChars) {
    return { promptText, answerText };
  }
  if (maxBodyChars <= 0) {
    return { promptText: "", answerText: "" };
  }
  const half = Math.floor(maxBodyChars / 2);
  let promptCap: number;
  let answerCap: number;
  if (promptText.length <= half) {
    promptCap = promptText.length;
    answerCap = maxBodyChars - promptCap;
  } else if (answerText.length <= half) {
    answerCap = answerText.length;
    promptCap = maxBodyChars - answerCap;
  } else {
    promptCap = half;
    answerCap = maxBodyChars - half;
  }
  return {
    promptText: truncateTextHeadTail(promptText, promptCap),
    answerText: truncateTextHeadTail(answerText, answerCap),
  };
}

interface RenderHistoryOptions {
  readonly protectedBlocks: readonly ContextHandoffBlock[];
  readonly uncoveredTurns: readonly TurnRecord[];
  readonly footprints: Readonly<Record<string, TurnArtifactFootprint>>;
  readonly hotCount: number;
  readonly warmFolding: FoldingParams;
  readonly hotFolding: FoldingParams | null;
  readonly warmBodyCharCap: number | null;
  readonly hotBodyCharCap: number | null;
}

function renderModeBBlocks(opts: RenderHistoryOptions): ContextHandoffBlock[] {
  const blocks: ContextHandoffBlock[] = [...opts.protectedBlocks];
  const splitIndex = Math.max(0, opts.uncoveredTurns.length - opts.hotCount);
  const warmTurns = opts.uncoveredTurns.slice(0, splitIndex);
  const hotTurns = opts.uncoveredTurns.slice(splitIndex);

  if (warmTurns.length > 0) {
    const warmRendered = warmTurns
      .map((turn, idx) => {
        const laterTurns = opts.uncoveredTurns.slice(idx + 1);
        const fp = opts.footprints[turn.turnId];
        // 受保护层不变式：运行中用户追加的 Steering 纠偏原文在任何折叠/裁剪路径中都必须原样保留
        const steeringLines = turn.steering
          .map((s) => `[Protected User Steering]: ${s}`)
          .join("\n");

        if (isSupersededFailedTurn(turn, laterTurns)) {
          const collapsed = formatSupersededFailedTurn(turn, fp);
          return [collapsed, steeringLines].filter(Boolean).join("\n");
        }

        let promptText = turn.promptText;
        let answerText = foldWarmTurnText(
          turn.answerText,
          opts.warmFolding.maxLines,
          opts.warmFolding.headLines,
          opts.warmFolding.tailLines,
          opts.warmFolding.maxTableRows,
        );
        if (opts.warmBodyCharCap !== null) {
          const trimmed = truncateTurnBodyToCharLimit(promptText, answerText, opts.warmBodyCharCap);
          promptText = trimmed.promptText;
          answerText = trimmed.answerText;
        }
        const fpLine = fp ? `\n${formatTurnFootprint(fp)}` : "";
        return [
          `### Turn #${turn.seq} (agent=${turn.agentId}, state=${turn.state})`,
          `User: ${promptText}`,
          steeringLines,
          `Assistant: ${answerText}${fpLine}`,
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
        const steeringLines = turn.steering
          .map((s) => `[Protected User Steering]: ${s}`)
          .join("\n");
        let promptText = turn.promptText;
        let answerText = opts.hotFolding
          ? foldWarmTurnText(
              turn.answerText,
              opts.hotFolding.maxLines,
              opts.hotFolding.headLines,
              opts.hotFolding.tailLines,
              opts.hotFolding.maxTableRows,
            )
          : turn.answerText;
        if (opts.hotBodyCharCap !== null) {
          const trimmed = truncateTurnBodyToCharLimit(promptText, answerText, opts.hotBodyCharCap);
          promptText = trimmed.promptText;
          answerText = trimmed.answerText;
        }
        const fp = opts.footprints[turn.turnId];
        const fpLine = fp ? `\n${formatTurnFootprint(fp)}` : "";
        return [
          `### Turn #${turn.seq} (agent=${turn.agentId}, state=${turn.state})`,
          `User: ${promptText}`,
          steeringLines,
          `Assistant: ${answerText}${fpLine}`,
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

  return blocks;
}

/** 计算一组轮次中最大的单轮正文字符数（供二分裁剪搜索上界使用）。 */
function computeMaxTurnBodyChars(
  turns: readonly TurnRecord[],
  folding: FoldingParams | null,
): number {
  let maxChars = 0;
  for (const turn of turns) {
    const answerLen = folding
      ? foldWarmTurnText(
          turn.answerText,
          folding.maxLines,
          folding.headLines,
          folding.tailLines,
          folding.maxTableRows,
        ).length
      : turn.answerText.length;
    const total = turn.promptText.length + answerLen;
    if (total > maxChars) maxChars = total;
  }
  return maxChars;
}

/**
 * 双模上下文规划纯函数。
 *
 * 根据线程当前状态、目标 Agent 能力位、系统策略、已完成祖先轮次、工具足迹、活跃 L1 检查点及可选
 * `contextWindowTokens`，确定性产出 {@link DualModeContextPlan}。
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
  /** 可选：模型上下文窗口 Token 上限；传入正数时启用 90% 同步保护水位裁剪。 */
  contextWindowTokens?: number | null;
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
      syncProtectionApplied: false,
      estimatedTokens: 0,
    };
  }

  // Mode B 装配：受保护层（系统规则 + Cold L1 检查点）不可被任何同步裁剪丢弃或修改
  const protectedBlocks: ContextHandoffBlock[] = [];
  if (input.systemPolicyText.trim()) {
    protectedBlocks.push({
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
    const cutIdx = uncoveredTurns.findIndex(
      (t) => t.turnId === input.activeCheckpoint?.coveredToTurnId,
    );
    if (cutIdx >= 0) {
      protectedBlocks.push({
        blockId: `ckpt:${input.activeCheckpoint.checkpointId}`,
        kind: "cold_checkpoint",
        content: `[Historical Checkpoint covering ${input.activeCheckpoint.coveredTurnCount} turns]\n${input.activeCheckpoint.summaryMarkdown}`,
      });
      uncoveredTurns = uncoveredTurns.slice(cutIdx + 1);
    }
  }

  // 划分温区（Warm L0）与热尾区（Hot Tail）；禁用压缩时全部归入热尾完整保留
  const initialHotCount = input.compactionPolicy.enabled
    ? Math.max(1, input.compactionPolicy.hotTailTurns)
    : uncoveredTurns.length;

  let blocks = renderModeBBlocks({
    protectedBlocks,
    uncoveredTurns,
    footprints: input.footprints,
    hotCount: initialHotCount,
    warmFolding: DEFAULT_WARM_FOLDING,
    hotFolding: null,
    warmBodyCharCap: null,
    hotBodyCharCap: null,
  });
  let estimatedTokens = estimateBlocksTokens(blocks);

  const rawWindow = input.contextWindowTokens;
  const syncRatio =
    input.compactionPolicy.syncThresholdRatio > 0
      ? input.compactionPolicy.syncThresholdRatio
      : 0.9;
  const budgetTokens =
    input.compactionPolicy.enabled &&
    typeof rawWindow === "number" &&
    Number.isFinite(rawWindow) &&
    rawWindow > 0
      ? Math.floor(rawWindow * syncRatio)
      : 0;

  // 未提供窗口上限、压缩被禁用、或当前负载未超 90% 同步保护水位 -> 直接返回
  if (budgetTokens <= 0 || estimatedTokens <= budgetTokens) {
    return {
      mode: "platform_replay",
      expectedSessionKey,
      blocks,
      syncProtectionApplied: false,
      estimatedTokens,
    };
  }

  // =========================================================================
  // 90% 同步保护水位逐级收敛（严格保全 system_policy / cold_checkpoint / Protected Steering）
  // =========================================================================

  // 阶段 1：将热尾区逐轮缩减至下限 2 轮（同时尊重策略 minHotTailTurns），把更早轮次推入 Warm L0
  const minHotFloor = Math.min(
    initialHotCount,
    Math.max(2, input.compactionPolicy.minHotTailTurns ?? 2),
  );
  let activeHotCount = initialHotCount;
  while (activeHotCount > minHotFloor && estimatedTokens > budgetTokens) {
    activeHotCount -= 1;
    blocks = renderModeBBlocks({
      protectedBlocks,
      uncoveredTurns,
      footprints: input.footprints,
      hotCount: activeHotCount,
      warmFolding: DEFAULT_WARM_FOLDING,
      hotFolding: null,
      warmBodyCharCap: null,
      hotBodyCharCap: null,
    });
    estimatedTokens = estimateBlocksTokens(blocks);
  }

  if (estimatedTokens <= budgetTokens) {
    return {
      mode: "platform_replay",
      expectedSessionKey,
      blocks,
      syncProtectionApplied: true,
      estimatedTokens,
    };
  }

  // 阶段 2a：对温区应用更强 L0 折叠（更短代码块与表格阈值）
  blocks = renderModeBBlocks({
    protectedBlocks,
    uncoveredTurns,
    footprints: input.footprints,
    hotCount: activeHotCount,
    warmFolding: STRONG_WARM_FOLDING,
    hotFolding: null,
    warmBodyCharCap: null,
    hotBodyCharCap: null,
  });
  estimatedTokens = estimateBlocksTokens(blocks);

  if (estimatedTokens <= budgetTokens) {
    return {
      mode: "platform_replay",
      expectedSessionKey,
      blocks,
      syncProtectionApplied: true,
      estimatedTokens,
    };
  }

  // 阶段 2b：若仍超限，对热尾区亦应用强 L0 折叠（仍保留受保护层与全文非折叠段落）
  blocks = renderModeBBlocks({
    protectedBlocks,
    uncoveredTurns,
    footprints: input.footprints,
    hotCount: activeHotCount,
    warmFolding: STRONG_WARM_FOLDING,
    hotFolding: STRONG_HOT_FOLDING,
    warmBodyCharCap: null,
    hotBodyCharCap: null,
  });
  estimatedTokens = estimateBlocksTokens(blocks);

  if (estimatedTokens <= budgetTokens) {
    return {
      mode: "platform_replay",
      expectedSessionKey,
      blocks,
      syncProtectionApplied: true,
      estimatedTokens,
    };
  }

  // 阶段 3a：优先仅对温区超长轮次执行二分首尾裁剪，尽可能保全热尾正文完整
  const splitIndex = Math.max(0, uncoveredTurns.length - activeHotCount);
  const warmTurns = uncoveredTurns.slice(0, splitIndex);
  const hotTurns = uncoveredTurns.slice(splitIndex);

  if (warmTurns.length > 0) {
    const minWarmBlocks = renderModeBBlocks({
      protectedBlocks,
      uncoveredTurns,
      footprints: input.footprints,
      hotCount: activeHotCount,
      warmFolding: STRONG_WARM_FOLDING,
      hotFolding: STRONG_HOT_FOLDING,
      warmBodyCharCap: 0,
      hotBodyCharCap: null,
    });
    if (estimateBlocksTokens(minWarmBlocks) <= budgetTokens) {
      let lo = 0;
      let hi = computeMaxTurnBodyChars(warmTurns, STRONG_WARM_FOLDING);
      let bestBlocks = minWarmBlocks;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const candidate = renderModeBBlocks({
          protectedBlocks,
          uncoveredTurns,
          footprints: input.footprints,
          hotCount: activeHotCount,
          warmFolding: STRONG_WARM_FOLDING,
          hotFolding: STRONG_HOT_FOLDING,
          warmBodyCharCap: mid,
          hotBodyCharCap: null,
        });
        if (estimateBlocksTokens(candidate) <= budgetTokens) {
          bestBlocks = candidate;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return {
        mode: "platform_replay",
        expectedSessionKey,
        blocks: bestBlocks,
        syncProtectionApplied: true,
        estimatedTokens: estimateBlocksTokens(bestBlocks),
      };
    }
  }

  // 阶段 3b：存在单个超长热尾轮次或全量正文超限 -> 对 Warm + Hot 所有非受保护正文执行统一二分首尾裁剪
  const maxBodyChars = Math.max(
    computeMaxTurnBodyChars(warmTurns, STRONG_WARM_FOLDING),
    computeMaxTurnBodyChars(hotTurns, STRONG_HOT_FOLDING),
  );
  let lo = 0;
  let hi = maxBodyChars;
  let bestBlocks = renderModeBBlocks({
    protectedBlocks,
    uncoveredTurns,
    footprints: input.footprints,
    hotCount: activeHotCount,
    warmFolding: STRONG_WARM_FOLDING,
    hotFolding: STRONG_HOT_FOLDING,
    warmBodyCharCap: 0,
    hotBodyCharCap: 0,
  });

  if (estimateBlocksTokens(bestBlocks) <= budgetTokens) {
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const candidate = renderModeBBlocks({
        protectedBlocks,
        uncoveredTurns,
        footprints: input.footprints,
        hotCount: activeHotCount,
        warmFolding: STRONG_WARM_FOLDING,
        hotFolding: STRONG_HOT_FOLDING,
        warmBodyCharCap: mid,
        hotBodyCharCap: mid,
      });
      if (estimateBlocksTokens(candidate) <= budgetTokens) {
        bestBlocks = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
  }

  return {
    mode: "platform_replay",
    expectedSessionKey,
    blocks: bestBlocks,
    syncProtectionApplied: true,
    estimatedTokens: estimateBlocksTokens(bestBlocks),
  };
}
