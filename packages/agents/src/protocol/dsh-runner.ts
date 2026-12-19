/**
 * @module @ollie/agents/protocol/dsh-runner
 *
 * DeepSeek Harness CLI（`dsh --profile headless --json`）专用参数构造器与轮次执行器。
 *
 * 协议要点：
 * 1. 通过末尾 `"-"` 参数指示 `dsh --profile headless --json` 从 stdin 读取完整编译后的提示词；
 * 2. 若会话已有 `nativeThreadId`，透传 `--session-id <id>` 续接已持久化的 DSH 会话；
 * 3. 支持按模式透传 `--permission-mode`（如 `workspace-write` / `read-only`）以及挂载附件父目录 `--add-dir`。
 */

import type {
  AgentEventSink,
  AgentPermissionOutcome,
  AgentTurnInput,
  AgentTurnOutcome,
  ContextHandoffBlock,
} from "@ollie/agent-sdk";
import { normalizeAgentExecutionMode } from "@ollie/contracts";
import { collectAttachmentDirs } from "../env.ts";
import type { ActiveSessionState, DriverExecutionContext, ParsedProtocolEvent } from "./shared.ts";
import { runStreamPromptTurn } from "./stdio-runner.ts";

function mapModeToDshHeadless(agentMode: string | undefined): string | null {
  if (!agentMode || agentMode === "default" || agentMode === "supervised") return null;
  if (agentMode === "workspace-write" || agentMode === "read-only") return agentMode;
  const unified = normalizeAgentExecutionMode(agentMode, "supervised");
  if (unified === "plan") return "read-only";
  if (unified === "accept_edits" || unified === "auto") return "workspace-write";
  return null;
}

/**
 * 构建确定性的 DeepSeek Harness headless 模式启动参数数组（末尾固定追加 `"-"` 从 stdin 读任务）。
 */
export function buildDshSpawnArgs(
  manifestCommand: readonly string[],
  nativeSessionId: string | null,
  input: AgentTurnInput,
): string[] {
  const args = [...manifestCommand.slice(1)];
  if (nativeSessionId) {
    args.push("--session-id", nativeSessionId);
  }
  const dshPermMode = mapModeToDshHeadless(input.agentMode);
  if (dshPermMode) {
    args.push("--permission-mode", dshPermMode);
  }
  for (const dir of collectAttachmentDirs(input.attachments)) {
    args.push("--add-dir", dir);
  }
  args.push("-");
  return args;
}

/**
 * 将宿主机 Fail-Closed 审批结论编码为 DSH headless JSON 流或 JSON-RPC 权限响应帧。
 */
export function formatDshPermissionResponse(
  parsed: ParsedProtocolEvent,
  outcome: AgentPermissionOutcome,
): Record<string, unknown> {
  const isAllow = outcome.decision === "allow";
  const requestId = parsed.permissionId ?? "";
  const reason = outcome.reason || (isAllow ? "Allowed" : "Permission denied (fail-closed)");

  if (parsed.permissionFrameType === "jsonrpc") {
    return {
      jsonrpc: "2.0",
      id: requestId,
      result: {
        decision: isAllow ? "allow" : "deny",
        approved: isAllow,
        reason,
      },
    };
  }

  return {
    type: "permission_response",
    requestId,
    request_id: requestId,
    decision: isAllow ? "allow" : "deny",
    approved: isAllow,
    reason,
  };
}

/**
 * 执行一轮真实的 DeepSeek Harness (`dsh --profile headless --json -`) 对话（含 Fail-Closed 权限拦截）。
 */
export function runDshHeadlessTurn(
  ctx: DriverExecutionContext,
  session: ActiveSessionState,
  input: AgentTurnInput,
  contextBlocks: readonly ContextHandoffBlock[],
  sink: AgentEventSink,
): Promise<AgentTurnOutcome> {
  const args = buildDshSpawnArgs(ctx.manifest.command, session.nativeThreadId, input);
  return runStreamPromptTurn(ctx, session, input, contextBlocks, sink, args, {
    stdinMode: "line-keep-open",
    formatPermissionResponse: formatDshPermissionResponse,
  });
}
