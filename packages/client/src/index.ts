/**
 * @fileoverview `@ollie/client` 三端共享客户端同步层统一导出入口。
 *
 * 模块划分（参见 `docs/01-architecture-overview.md`）：
 * - `sync-store.ts`：{@link OllieClientSyncStore} 游标对账与多端内存读模型归约器；
 * - `command-builders.ts`：输入分流、取消轮次、审批裁决与订阅帧构造器；
 * - `ws-client.ts`：{@link OllieRpcWebSocketClient} 同构 WebSocket RPC 传输与自动重连客户端。
 */

export { OllieClientSyncStore } from "./sync-store.ts";
export {
  buildAnswerQuestionCommand,
  buildApprovalDecisionCommand,
  buildCancelTurnCommand,
  buildDeleteAccountCommand,
  buildInputCommand,
  buildRegisterAccountCommand,
  buildRegisterCustomAgentCommand,
  buildRemoveCustomAgentCommand,
  buildSubscribeFrame,
  buildUpdateAccountCommand,
  buildUpdateApprovalAllowlistCommand,
  buildWorktreeApplyToMainCommand,
  buildWorktreeCommitCommand,
  buildWorktreeMergeCommand,
  buildWorktreeRevertFileCommand,
  type BuildAnswerQuestionCommandOptions,
  type BuildApprovalDecisionCommandOptions,
  type BuildCancelTurnCommandOptions,
  type BuildDeleteAccountCommandOptions,
  type BuildInputCommandOptions,
  type BuildRegisterAccountCommandOptions,
  type BuildRegisterCustomAgentCommandOptions,
  type BuildRemoveCustomAgentCommandOptions,
  type BuildUpdateAccountCommandOptions,
  type BuildUpdateApprovalAllowlistCommandOptions,
  type BuildWorktreeApplyToMainCommandOptions,
  type BuildWorktreeCommitCommandOptions,
  type BuildWorktreeMergeCommandOptions,
  type BuildWorktreeRevertFileCommandOptions,
} from "./command-builders.ts";
export {
  OllieRpcWebSocketClient,
  type RpcConnectionState,
  type WebSocketFactory,
  type WebSocketLike,
} from "./ws-client.ts";
