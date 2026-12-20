/**
 * @module @ollie/agents/protocol/stdio-runner
 *
 * 通用标准输入输出（stdio）流式轮次执行器。
 *
 * 包含两个通用内核：
 * 1. `runStreamPromptTurn()`：面向无头一次性流式 CLI（Claude Code `-p --output-format stream-json`、
 *    DeepSeek Harness `dsh --profile headless --json -`），通过 stdin 写入完整提示词并关闭输入流，
 *    按行消费 NDJSON（或纯文本）事件，完成部分增量与整包快照去重、工具配对与用量上报；
 * 2. `runGenericStdioTurn()`：面向自定义 Manifest 与单元测试 Mock 子进程，发送标准 JSON-RPC
 *    `initialize` + `turn/start`（附带 `attachments`），并支持 Fail-Closed 双向审批交互。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  AgentEventSink,
  AgentPermissionOutcome,
  AgentTurnInput,
  AgentTurnOutcome,
  ContextHandoffBlock,
} from "@ollie/agent-sdk";
import { OLLIE_VERSION, type TokenUsage } from "@ollie/contracts";
import { buildPromptWithContext, buildSanitizedAgentEnv } from "../env.ts";
import { parseCliProtocolLineEvents } from "./normalizer.ts";
import {
  createActivityWatchdog,
  emitTrackedToolCompleted,
  emitTrackedToolStarted,
  runPermissionCheck,
  spawnProcessGroupOptions,
  terminateProcessTree,
  type ActiveSessionState,
  type DriverExecutionContext,
  type ParsedProtocolEvent,
  type TrackedToolCall,
} from "./shared.ts";

/**
 * `runStreamPromptTurn()` 的双向流与权限拦截扩展选项。
 */
export interface StreamPromptTurnOptions {
  /**
   * 提示词写入 stdin 的协议模式：
   * - `"raw-eof"`：写入纯文本提示词后立即关闭 stdin（传统一次性模式）；
   * - `"claude-stream-json"`：以 Claude `stream-json` user JSON 帧写入提示词并保持 stdin 敞开，
   *   直至收到终态事件后关闭，支持双向 `control_request`/`control_response` 权限审批；
   * - `"line-keep-open"`：按换行写入提示词并保持 stdin 敞开，支持 DSH 等无头 JSON 流双向审批回写。
   */
  readonly stdinMode?: "raw-eof" | "claude-stream-json" | "line-keep-open";
  /**
   * 自定义权限审批响应帧构造器；未指定时默认使用 Fail-Closed `permission_response` JSON 帧。
   */
  readonly formatPermissionResponse?: (
    parsed: ParsedProtocolEvent,
    outcome: AgentPermissionOutcome,
  ) => Record<string, unknown>;
}

function defaultStreamPermissionResponse(
  parsed: ParsedProtocolEvent,
  outcome: AgentPermissionOutcome,
): Record<string, unknown> {
  const decision = outcome.decision === "allow" ? "allow" : "deny";
  return {
    type: "permission_response",
    request_id: parsed.permissionId ?? "",
    decision,
    reason: outcome.reason || (decision === "allow" ? "Allowed" : "Permission denied (fail-closed)"),
  };
}

/**
 * 面向 Claude Code / DSH 的 headless stdin 推送 + stdout 流式解析执行内核。
 *
 * 关键状态处理：
 * - `receivedPartialTextInStep` / `receivedPartialThinkingInStep`：当 CLI 开启部分增量推送
 *   （如 Claude `--include-partial-messages`）时，抑制后续 `assistant` 整包快照中的重复正文；
 *   每次工具调用结束或快照边界后自动复位，确保多步工具链中每一段输出都能实时流式渲染；
 * - 捕获 `session_ready` 或终态 `sessionRef` 并回写 `session.nativeThreadId`，供下轮原生续接。
 */
export async function runStreamPromptTurn(
  ctx: DriverExecutionContext,
  session: ActiveSessionState,
  input: AgentTurnInput,
  contextBlocks: readonly ContextHandoffBlock[],
  sink: AgentEventSink,
  args: string[],
  options?: StreamPromptTurnOptions,
): Promise<AgentTurnOutcome> {
  session.aborted = false;
  const startedAtMs = Date.now();
  const compiledPrompt = buildPromptWithContext(input, contextBlocks);
  const binary = ctx.manifest.command[0]!;
  const env = buildSanitizedAgentEnv(ctx.manifest, ctx.baseEnv, session.options.account, session.options.extraEnv);
  const stdinMode = options?.stdinMode ?? "raw-eof";
  const formatPermissionResponse = options?.formatPermissionResponse ?? defaultStreamPermissionResponse;

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(binary, args, {
      cwd: session.options.workspaceRoot,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      ...spawnProcessGroupOptions(),
    });
  } catch (err) {
    return {
      status: "failed",
      answerText: "",
      usage: null,
      failureReason: `Failed to spawn ${binary}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  session.activeChild = child;

  const endStdinSafely = () => {
    try {
      if (!child.stdin.destroyed && child.stdin.writable) {
        child.stdin.end();
      }
    } catch {
      // 子进程可能已提前退出
    }
  };

  try {
    if (stdinMode === "claude-stream-json") {
      child.stdin.write(
        `${JSON.stringify({
          type: "user",
          message: { role: "user", content: compiledPrompt },
        })}\n`,
      );
    } else if (stdinMode === "line-keep-open") {
      child.stdin.write(compiledPrompt.endsWith("\n") ? compiledPrompt : `${compiledPrompt}\n`);
    } else {
      child.stdin.write(compiledPrompt);
      child.stdin.end();
    }
  } catch {
    // 子进程可能已提前退出，交由后续 close/error 统一收口
  }

  const activeTools = new Map<string, TrackedToolCall>();
  let stdoutBuffer = "";
  let stderrText = "";
  let streamedAnswer = "";
  let finalAnswer: string | null = null;
  let usage: TokenUsage | null = null;
  let rateLimited: { message: string; resetAt: string | null } | null = null;
  let protocolError: string | null = null;
  let spawnError: Error | null = null;
  let receivedPartialTextInStep = false;
  let receivedPartialThinkingInStep = false;
  let inFlightPermissions = 0;
  let sawTerminalEvent = false;
  const pendingHandlers: Promise<void>[] = [];

  const maybeCloseStdinOnTerminal = () => {
    if (stdinMode !== "raw-eof" && sawTerminalEvent && inFlightPermissions === 0) {
      endStdinSafely();
    }
  };

  const watchdog = createActivityWatchdog(ctx.silenceTimeoutMs, () => {
    protocolError = `CLI turn became silent for ${Math.round(ctx.silenceTimeoutMs / 1000)}s`;
    terminateProcessTree(child);
  });

  const handleLine = async (rawLine: string): Promise<void> => {
    const events = parseCliProtocolLineEvents(rawLine);
    let sawSnapshotAssistant = false;
    for (const parsed of events) {
      switch (parsed.kind) {
        case "session_ready":
          if (parsed.sessionRef) {
            session.nativeThreadId = parsed.sessionRef;
            await sink.emit({ type: "session.ready", turnId: input.turnId, nativeSessionRef: parsed.sessionRef });
          }
          break;
        case "text_delta":
          if (parsed.text) {
            if (parsed.isMessageSnapshot) {
              sawSnapshotAssistant = true;
              if (receivedPartialTextInStep) break;
            } else {
              receivedPartialTextInStep = true;
            }
            streamedAnswer += parsed.text;
            await sink.emit({ type: "text.delta", turnId: input.turnId, delta: parsed.text });
          }
          break;
        case "thinking_delta":
          if (parsed.text) {
            if (parsed.isMessageSnapshot) {
              sawSnapshotAssistant = true;
              if (receivedPartialThinkingInStep) break;
            } else {
              receivedPartialThinkingInStep = true;
            }
            await sink.emit({ type: "thinking.delta", turnId: input.turnId, delta: parsed.text });
          }
          break;
        case "tool_started":
          await emitTrackedToolStarted(input.turnId, parsed, activeTools, sink);
          break;
        case "tool_output_delta":
          if (parsed.callId && parsed.text) {
            await sink.emit({
              type: "tool.output_delta",
              turnId: input.turnId,
              callId: parsed.callId,
              delta: parsed.text,
              ...(parsed.stream ? { stream: parsed.stream } : {}),
            });
          }
          break;
        case "tool_completed":
          // 工具结果标志着新一轮推理步骤即将开始，重置部分流去重标志
          receivedPartialTextInStep = false;
          receivedPartialThinkingInStep = false;
          await emitTrackedToolCompleted(input.turnId, parsed, activeTools, sink);
          break;
        case "plan_updated":
          if (parsed.planSteps) {
            await sink.emit({ type: "plan.updated", turnId: input.turnId, steps: parsed.planSteps });
          }
          break;
        case "usage":
          if (parsed.usage) {
            usage = parsed.usage;
            await sink.emit({ type: "usage", turnId: input.turnId, usage: parsed.usage });
          }
          break;
        case "permission_request": {
          // 强制经由 Fail-Closed 审批门控并将结构化 allow/deny 响应写回子进程 stdin
          inFlightPermissions += 1;
          try {
            const outcome = await runPermissionCheck(
              ctx.permissionTimeoutMs,
              session,
              input,
              parsed,
              sink,
              watchdog,
            );
            const responseFrame = formatPermissionResponse(parsed, outcome);
            if (!child.stdin.destroyed && child.stdin.writable) {
              try {
                child.stdin.write(`${JSON.stringify(responseFrame)}\n`);
              } catch {
                // 子进程可能在审批等待期间已退出
              }
            }
          } finally {
            inFlightPermissions -= 1;
            maybeCloseStdinOnTerminal();
          }
          break;
        }
        case "rate_limited":
          rateLimited = { message: parsed.text ?? "Rate limited (429)", resetAt: parsed.resetAt ?? null };
          await sink.emit({
            type: "rate_limited",
            turnId: input.turnId,
            resetAt: rateLimited.resetAt,
            message: rateLimited.message,
          });
          sawTerminalEvent = true;
          maybeCloseStdinOnTerminal();
          break;
        case "final_answer":
          if (parsed.sessionRef && !session.nativeThreadId) {
            session.nativeThreadId = parsed.sessionRef;
            await sink.emit({ type: "session.ready", turnId: input.turnId, nativeSessionRef: parsed.sessionRef });
          }
          if (parsed.text) finalAnswer = parsed.text;
          if (parsed.usage) {
            usage = parsed.usage;
            await sink.emit({ type: "usage", turnId: input.turnId, usage: parsed.usage });
          }
          sawTerminalEvent = true;
          maybeCloseStdinOnTerminal();
          break;
        case "error":
          protocolError = parsed.text ?? "Agent protocol error";
          sawTerminalEvent = true;
          maybeCloseStdinOnTerminal();
          break;
        default:
          break;
      }
    }
    if (sawSnapshotAssistant) {
      receivedPartialTextInStep = false;
      receivedPartialThinkingInStep = false;
    }
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    watchdog.touch();
    stdoutBuffer += chunk;
    let nlIdx = stdoutBuffer.indexOf("\n");
    while (nlIdx >= 0) {
      const line = stdoutBuffer.slice(0, nlIdx);
      stdoutBuffer = stdoutBuffer.slice(nlIdx + 1);
      pendingHandlers.push(handleLine(line));
      nlIdx = stdoutBuffer.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    watchdog.touch();
    stderrText += chunk;
  });

  const exitCode = await new Promise<number | null>((resolve) => {
    child.on("error", (err) => {
      spawnError = err;
      resolve(null);
    });
    child.on("close", (code) => {
      resolve(code);
    });
  });
  watchdog.stop();

  if (stdoutBuffer.trim()) {
    pendingHandlers.push(handleLine(stdoutBuffer));
  }
  await Promise.allSettled(pendingHandlers);
  session.activeChild = null;

  if (session.aborted) {
    return { status: "cancelled", answerText: (finalAnswer ?? streamedAnswer).trim(), usage, failureReason: "Turn aborted by user" };
  }
  if (spawnError !== null) {
    const errObj = spawnError as Error;
    return { status: "failed", answerText: "", usage: null, failureReason: `CLI executable '${binary}' failed to start: ${errObj.message}` };
  }
  if (rateLimited !== null) {
    const rl = rateLimited as { message: string; resetAt: string | null };
    return { status: "rate_limited", answerText: (finalAnswer ?? streamedAnswer).trim(), usage, failureReason: rl.message, rateLimitResetAt: rl.resetAt };
  }
  if (/429|rate[_ ]?limit|usage limit/i.test(stderrText)) {
    return {
      status: "rate_limited",
      answerText: (finalAnswer ?? streamedAnswer).trim(),
      usage,
      failureReason: stderrText.trim() || "Rate limit detected on stderr",
      rateLimitResetAt: null,
    };
  }
  if (protocolError) {
    return { status: "failed", answerText: (finalAnswer ?? streamedAnswer).trim(), usage, failureReason: protocolError };
  }
  if (exitCode !== 0 && exitCode !== null) {
    return {
      status: "failed",
      answerText: (finalAnswer ?? streamedAnswer).trim(),
      usage,
      failureReason: stderrText.trim() || `CLI process exited with code ${exitCode}`,
    };
  }

  const answerText = (finalAnswer || streamedAnswer).trim();
  const capturedUsage = usage as TokenUsage | null;
  const resolvedUsage: TokenUsage = capturedUsage
    ? { ...capturedUsage, durationMs: capturedUsage.durationMs || Date.now() - startedAtMs }
    : {
        inputTokens: Math.ceil(compiledPrompt.length / 4),
        cachedInputTokens: 0,
        outputTokens: Math.ceil(answerText.length / 4),
        contextWindow: null,
        durationMs: Date.now() - startedAtMs,
      };

  return { status: "completed", answerText, usage: resolvedUsage, failureReason: null };
}

/**
 * 通用 JSON-RPC / NDJSON stdio 执行器（用于自定义 Manifest、第三方插件及单元测试 Mock 子进程）。
 *
 * 自动发送 `initialize` + `turn/start`（同时包含编译后的 `<ollie_attachments>` 文本与结构化 `attachments` 数组），
 * 支持消费全部 5 种协议输出行并执行 Fail-Closed 审批回写。
 */
export async function runGenericStdioTurn(
  ctx: DriverExecutionContext,
  session: ActiveSessionState,
  input: AgentTurnInput,
  contextBlocks: readonly ContextHandoffBlock[],
  sink: AgentEventSink,
): Promise<AgentTurnOutcome> {
  session.aborted = false;
  const startedAtMs = Date.now();
  const compiledPrompt = buildPromptWithContext(input, contextBlocks);
  const [binary, ...args] = ctx.manifest.command;
  const env = buildSanitizedAgentEnv(ctx.manifest, ctx.baseEnv, session.options.account, session.options.extraEnv);

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(binary!, args, {
      cwd: session.options.workspaceRoot,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      ...spawnProcessGroupOptions(),
    });
  } catch (err) {
    return {
      status: "failed",
      answerText: "",
      usage: null,
      failureReason: `Failed to spawn ${binary}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  session.activeChild = child;

  try {
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: "ollie-init",
        method: "initialize",
        params: { clientInfo: { name: "ollie", version: OLLIE_VERSION } },
      })}\n`,
    );
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: input.turnId,
        method: "turn/start",
        params: {
          sessionId: session.ref,
          model: input.modelId,
          prompt: compiledPrompt,
          contextBlocks,
          ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
        },
      })}\n`,
    );
  } catch {
    // 子进程可能已提前退出
  }

  const activeTools = new Map<string, TrackedToolCall>();
  let stdoutBuffer = "";
  let stderrText = "";
  let streamedAnswer = "";
  let finalAnswer: string | null = null;
  let usage: TokenUsage | null = null;
  let rateLimited: { message: string; resetAt: string | null } | null = null;
  let protocolError: string | null = null;
  let spawnError: Error | null = null;
  let receivedPartialTextInStep = false;
  let receivedPartialThinkingInStep = false;
  const pendingHandlers: Promise<void>[] = [];

  const handleParsedLine = async (rawLine: string): Promise<void> => {
    const events = parseCliProtocolLineEvents(rawLine);
    let sawSnapshotAssistant = false;
    for (const parsed of events) {
      switch (parsed.kind) {
        case "session_ready":
          if (parsed.sessionRef) {
            session.nativeThreadId = parsed.sessionRef;
            await sink.emit({ type: "session.ready", turnId: input.turnId, nativeSessionRef: parsed.sessionRef });
          }
          break;
        case "text_delta":
          if (parsed.text) {
            if (parsed.isMessageSnapshot) {
              sawSnapshotAssistant = true;
              if (receivedPartialTextInStep) break;
            } else {
              receivedPartialTextInStep = true;
            }
            streamedAnswer += parsed.text;
            await sink.emit({ type: "text.delta", turnId: input.turnId, delta: parsed.text });
          }
          break;
        case "thinking_delta":
          if (parsed.text) {
            if (parsed.isMessageSnapshot) {
              sawSnapshotAssistant = true;
              if (receivedPartialThinkingInStep) break;
            } else {
              receivedPartialThinkingInStep = true;
            }
            await sink.emit({ type: "thinking.delta", turnId: input.turnId, delta: parsed.text });
          }
          break;
        case "tool_started":
          await emitTrackedToolStarted(input.turnId, parsed, activeTools, sink);
          break;
        case "tool_completed":
          receivedPartialTextInStep = false;
          receivedPartialThinkingInStep = false;
          await emitTrackedToolCompleted(input.turnId, parsed, activeTools, sink);
          break;
        case "usage":
          if (parsed.usage) {
            usage = parsed.usage;
            await sink.emit({ type: "usage", turnId: input.turnId, usage: parsed.usage });
          }
          break;
        case "permission_request": {
          // 强制经过 Fail-Closed 权限门控，将最终 allow/deny 结论写回子进程 stdin
          const outcome = await runPermissionCheck(ctx.permissionTimeoutMs, session, input, parsed, sink);
          if (!child.stdin.destroyed) {
            child.stdin.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: parsed.permissionId,
                result: { decision: outcome.decision, reason: outcome.reason },
              })}\n`,
            );
          }
          break;
        }
        case "rate_limited":
          rateLimited = { message: parsed.text ?? "Rate limited (429)", resetAt: parsed.resetAt ?? null };
          await sink.emit({
            type: "rate_limited",
            turnId: input.turnId,
            resetAt: rateLimited.resetAt,
            message: rateLimited.message,
          });
          break;
        case "final_answer":
          if (parsed.sessionRef && !session.nativeThreadId) {
            session.nativeThreadId = parsed.sessionRef;
            await sink.emit({ type: "session.ready", turnId: input.turnId, nativeSessionRef: parsed.sessionRef });
          }
          if (parsed.text) finalAnswer = parsed.text;
          if (parsed.usage) {
            usage = parsed.usage;
            await sink.emit({ type: "usage", turnId: input.turnId, usage: parsed.usage });
          }
          break;
        case "error":
          protocolError = parsed.text ?? "Agent protocol error";
          break;
        default:
          break;
      }
    }
    if (sawSnapshotAssistant) {
      receivedPartialTextInStep = false;
      receivedPartialThinkingInStep = false;
    }
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    let nlIdx = stdoutBuffer.indexOf("\n");
    while (nlIdx >= 0) {
      const line = stdoutBuffer.slice(0, nlIdx);
      stdoutBuffer = stdoutBuffer.slice(nlIdx + 1);
      pendingHandlers.push(handleParsedLine(line));
      nlIdx = stdoutBuffer.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrText += chunk;
  });

  const exitCode = await new Promise<number | null>((resolve) => {
    child.on("error", (err) => {
      spawnError = err;
      resolve(null);
    });
    child.on("close", (code) => {
      resolve(code);
    });
  });

  if (stdoutBuffer.trim()) {
    pendingHandlers.push(handleParsedLine(stdoutBuffer));
  }
  await Promise.allSettled(pendingHandlers);
  session.activeChild = null;

  if (session.aborted) {
    return { status: "cancelled", answerText: finalAnswer ?? streamedAnswer, usage, failureReason: "Turn aborted by user" };
  }
  if (spawnError !== null) {
    const errObj = spawnError as Error;
    return { status: "failed", answerText: "", usage: null, failureReason: `CLI executable '${binary}' failed to start: ${errObj.message}` };
  }
  if (rateLimited !== null) {
    const rl = rateLimited as { message: string; resetAt: string | null };
    return { status: "rate_limited", answerText: finalAnswer ?? streamedAnswer, usage, failureReason: rl.message, rateLimitResetAt: rl.resetAt };
  }
  if (/429|rate[_ ]?limit|usage limit/i.test(stderrText)) {
    return {
      status: "rate_limited",
      answerText: finalAnswer ?? streamedAnswer,
      usage,
      failureReason: stderrText.trim() || "Rate limit detected on stderr",
      rateLimitResetAt: null,
    };
  }
  if (protocolError) {
    return { status: "failed", answerText: finalAnswer ?? streamedAnswer, usage, failureReason: protocolError };
  }
  if (exitCode !== 0 && exitCode !== null) {
    return {
      status: "failed",
      answerText: finalAnswer ?? streamedAnswer,
      usage,
      failureReason: stderrText.trim() || `CLI process exited with code ${exitCode}`,
    };
  }

  const answerText = (finalAnswer ?? streamedAnswer).trim();
  const resolvedUsage: TokenUsage = usage ?? {
    inputTokens: Math.ceil(compiledPrompt.length / 4),
    cachedInputTokens: 0,
    outputTokens: Math.ceil(answerText.length / 4),
    contextWindow: null,
    durationMs: Date.now() - startedAtMs,
  };

  return { status: "completed", answerText, usage: resolvedUsage, failureReason: null };
}
