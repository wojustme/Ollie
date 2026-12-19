/**
 * @fileoverview `@ollie/core` 纯领域内核统一导出入口。
 *
 * 架构边界（参见 `docs/01-architecture-overview.md` 与 `docs/03-workspace-and-context-engine.md`）：
 * - 本包 100% 由纯函数与确定性算法构成，零 SQLite、文件系统、网络或子进程 I/O；
 * - 涵盖两大子域：
 *   1. `context/`：L0 温区代码块折叠、工具足迹格式化及双模上下文规划引擎；
 *   2. `deciders/`：项目聚合与会话/轮次/审批聚合的纯领域决策器。
 */

export {
  estimateTextTokens,
  foldWarmTurnText,
  formatSupersededFailedTurn,
  formatTurnFootprint,
  isSupersededFailedTurn,
  truncateTextHeadTail,
} from "./context/l0-compactor.ts";
export {
  computeNativeSessionKey,
  estimateBlocksTokens,
  planTurnContext,
  type DualModeContextPlan,
} from "./context/context-planner.ts";
export {
  decideAccountDelete,
  decideAccountRegister,
  decideAccountUpdate,
} from "./deciders/account-decider.ts";
export { decideProjectDelete, decideProjectUpdate } from "./deciders/project-decider.ts";
export {
  decideThreadCommand,
  deriveApprovalAllowPattern,
  matchesApprovalAllowlist,
  normalizeApprovalAllowlist,
  type ThreadAggregateState,
} from "./deciders/thread-decider.ts";
export {
  deriveSafeApprovalPattern,
  isFileMutationToolName,
  isReadOnlyToolName,
  isShellToolName,
  matchesSessionApprovalAllowlist,
  normalizeApprovalToolCategory,
  splitShellCompoundCommand,
  type ShellSplitResult,
} from "./security/approval-allowlist.ts";
