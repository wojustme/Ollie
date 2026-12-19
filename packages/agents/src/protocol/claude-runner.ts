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
  AgentTurnInput,
  AgentTurnOutcome,
  ContextHandoffBlock,
} from "@ollie/agent-sdk";
import { collectAttachmentDirs } from "../env.ts";
import type { ActiveSessionState, DriverExecutionContext } from "./shared.ts";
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
 */
export function buildClaudeSpawnArgs(
  manifestCommand: readonly string[],
  nativeSessionId: string | null,
  input: AgentTurnInput,
): string[] {
  const args = [...manifestCommand.slice(1)];
  if (args.includes("stream-json") && !args.includes("--include-partial-messages")) {
    args.push("--include-partial-messages");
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
 * 执行一轮真实的 Claude Code CLI `stream-json` 对话。
 */
export function runClaudeCodeTurn(
  ctx: DriverExecutionContext,
  session: ActiveSessionState,
  input: AgentTurnInput,
  contextBlocks: readonly ContextHandoffBlock[],
  sink: AgentEventSink,
): Promise<AgentTurnOutcome> {
  const args = buildClaudeSpawnArgs(ctx.manifest.command, session.nativeThreadId, input);
  return runStreamPromptTurn(ctx, session, input, contextBlocks, sink, args);
}
