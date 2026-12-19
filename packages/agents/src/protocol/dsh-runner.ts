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
  AgentTurnInput,
  AgentTurnOutcome,
  ContextHandoffBlock,
} from "@ollie/agent-sdk";
import { collectAttachmentDirs } from "../env.ts";
import type { ActiveSessionState, DriverExecutionContext } from "./shared.ts";
import { runStreamPromptTurn } from "./stdio-runner.ts";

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
  if (input.agentMode && input.agentMode !== "default") {
    args.push("--permission-mode", input.agentMode);
  }
  for (const dir of collectAttachmentDirs(input.attachments)) {
    args.push("--add-dir", dir);
  }
  args.push("-");
  return args;
}

/**
 * 执行一轮真实的 DeepSeek Harness (`dsh --profile headless --json -`) 对话。
 */
export function runDshHeadlessTurn(
  ctx: DriverExecutionContext,
  session: ActiveSessionState,
  input: AgentTurnInput,
  contextBlocks: readonly ContextHandoffBlock[],
  sink: AgentEventSink,
): Promise<AgentTurnOutcome> {
  const args = buildDshSpawnArgs(ctx.manifest.command, session.nativeThreadId, input);
  return runStreamPromptTurn(ctx, session, input, contextBlocks, sink, args);
}
