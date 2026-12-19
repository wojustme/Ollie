/**
 * @module @ollie/agents/protocol/claude-runner
 *
 * Claude Code CLI（`claude -p --output-format stream-json --verbose`）专用参数构造器与轮次执行器。
 *
 * 协议要点：
 * 1. 自动启用 `--include-partial-messages` 实现实时打字机流式输出；
 * 2. 若会话已有 `nativeThreadId`，透传 `--resume <session_id>` 复用原生会话上下文；
 * 3. 安全映射 `--model`、`--effort`（仅允许合法档位）与 `--permission-mode`（`acceptEdits`/`plan`/`auto` 等）；
 * 4. 对本轮挂载在工作区外的附件目录自动附加去重后的 `--add-dir <dir>`，确保 Claude 内置 `Read` 工具可读取图片与文档。
 */

import type {
  AgentEventSink,
  AgentPermissionOutcome,
  AgentTurnInput,
  AgentTurnOutcome,
  ContextHandoffBlock,
} from "@ollie/agent-sdk";
import { collectAttachmentDirs } from "../env.ts";
import type { ActiveSessionState, DriverExecutionContext, ParsedProtocolEvent } from "./shared.ts";
import { runStreamPromptTurn } from "./stdio-runner.ts";

/** Claude Code CLI `--effort` 参数合法取值集合 */
const CLAUDE_REASONING_EFFORTS = new Set<string>(["low", "medium", "high", "xhigh", "max"]);

/** 将工作台模式枚举归一化为 Claude Code CLI `--permission-mode` 允许的值 */
function normalizeClaudePermissionMode(agentMode: string | undefined): string | null {
  if (!agentMode || agentMode === "default") return null;
  if (agentMode === "accept-edits" || agentMode === "acceptEdits") return "acceptEdits";
  if (agentMode === "plan") return "plan";
  if (agentMode === "auto") return "auto";
  if (agentMode === "dontAsk" || agentMode === "manual") return agentMode;
  return null;
}

/**
 * 构建确定性的 Claude Code CLI 启动参数数组（不含二进制路径本身）。
 * 当 `options.bidirectionalStream` 为 `true` 时，自动启用 `--input-format stream-json`，
 * 使子进程在 stdout 上发出 `control_request` / `permission_request` 时能够从 stdin 接收结构化审批响应。
 */
export function buildClaudeSpawnArgs(
  manifestCommand: readonly string[],
  nativeSessionId: string | null,
  input: AgentTurnInput,
  options?: { bidirectionalStream?: boolean },
): string[] {
  const args = [...manifestCommand.slice(1)];
  if (args.includes("stream-json") && !args.includes("--include-partial-messages")) {
    args.push("--include-partial-messages");
  }
  if (
    options?.bidirectionalStream &&
    args.includes("stream-json") &&
    !args.includes("--input-format")
  ) {
    args.push("--input-format", "stream-json");
  }
  if (nativeSessionId) {
    args.push("--resume", nativeSessionId);
  }
  if (input.modelId && input.modelId !== "default") {
    args.push("--model", input.modelId);
  }
  if (input.reasoningEffort && CLAUDE_REASONING_EFFORTS.has(input.reasoningEffort)) {
    args.push("--effort", input.reasoningEffort);
  }
  const permMode = normalizeClaudePermissionMode(input.agentMode);
  if (permMode) {
    args.push("--permission-mode", permMode);
  }
  for (const dir of collectAttachmentDirs(input.attachments)) {
    args.push("--add-dir", dir);
  }
  return args;
}

/**
 * 将宿主机 Fail-Closed 审批结论编码为 Claude Code `stream-json` 双向响应帧：
 * - `control_request` -> `control_response`（含 `behavior: "allow" | "deny"` 与 `updatedInput` / `message`）；
 * - `permission_request` -> `permission_response`（含 `request_id`、`decision` 与 `reason`）。
 */
export function formatClaudePermissionResponse(
  parsed: ParsedProtocolEvent,
  outcome: AgentPermissionOutcome,
): Record<string, unknown> {
  const isAllow = outcome.decision === "allow";
  const requestId = parsed.permissionId ?? "";
  const reason = outcome.reason || (isAllow ? "Allowed" : "Permission denied (fail-closed)");

  if (
    parsed.permissionFrameType === "control_request" ||
    parsed.riskDetail?.subtype === "can_use_tool"
  ) {
    const rawInput = parsed.riskDetail?.input;
    const updatedInput =
      rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
        ? (rawInput as Record<string, unknown>)
        : {};
    return {
      type: "control_response",
      response: {
        subtype: "success",
        request_id: requestId,
        response: isAllow
          ? { behavior: "allow", updatedInput }
          : { behavior: "deny", message: reason },
      },
    };
  }

  return {
    type: "permission_response",
    request_id: requestId,
    decision: isAllow ? "allow" : "deny",
    behavior: isAllow ? "allow" : "deny",
    reason,
  };
}

/**
 * 执行一轮真实的 Claude Code CLI 双向 `stream-json` 对话（含 Fail-Closed 结构化权限拦截）。
 */
export function runClaudeCodeTurn(
  ctx: DriverExecutionContext,
  session: ActiveSessionState,
  input: AgentTurnInput,
  contextBlocks: readonly ContextHandoffBlock[],
  sink: AgentEventSink,
): Promise<AgentTurnOutcome> {
  const args = buildClaudeSpawnArgs(ctx.manifest.command, session.nativeThreadId, input, {
    bidirectionalStream: true,
  });
  return runStreamPromptTurn(ctx, session, input, contextBlocks, sink, args, {
    stdinMode: "claude-stream-json",
    formatPermissionResponse: formatClaudePermissionResponse,
  });
}
