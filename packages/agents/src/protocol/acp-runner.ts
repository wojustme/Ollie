/**
 * @module @ollie/agents/protocol/acp-runner
 *
 * 标准 ACP v1（Agent Communication Protocol）JSON-RPC 轮次执行器，
 * 统一服务 Antigravity CLI（`agy acp`）与 Traex CLI（`traex acp serve`）。
 *
 * 完整交互时序：
 * 1. `initialize`（`protocolVersion: 1`）完成握手；
 * 2. 若已有 `session.nativeThreadId`，优先尝试 `session/load` 恢复上下文，失败时自动降级 `session/new`；
 * 3. 通过 `session/set_config_option` 依次设置 `model`（失败回退 `session/set_model`）、`thought_level`、`mode`；
 * 4. 发起 `session/prompt` 发送含 `<ollie_context>` / `<ollie_attachments>` 的编译提示词，期间持续消费
 *    `session/update` 流式事件并响应 `session/request_permission` Fail-Closed 审批回调（映射回 ACP `optionId`）。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  AgentEventSink,
  AgentTurnInput,
  AgentTurnOutcome,
  ContextHandoffBlock,
} from "@ollie/agent-sdk";
import type { TokenUsage } from "@ollie/contracts";
import { buildPromptWithContext, buildSanitizedAgentEnv } from "../env.ts";
import { parseCliProtocolLineEvents } from "./normalizer.ts";
import {
  emitTrackedToolCompleted,
  emitTrackedToolStarted,
  extractUsageRecord,
  runPermissionCheck,
  type ActiveSessionState,
  type DriverExecutionContext,
  type PendingRpcCall,
  type TrackedToolCall,
} from "./shared.ts";

/**
 * 执行一轮基于 ACP v1 JSON-RPC 协议的对话（适用于 `agy acp` 与 `traex acp serve`）。
 */
export async function runAcpTurn(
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
  const env = buildSanitizedAgentEnv(ctx.manifest, ctx.baseEnv, session.options.account);

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(binary!, args, {
      cwd: session.options.workspaceRoot,
      env,
      stdio: ["pipe", "pipe", "pipe"],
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

  const pendingCalls = new Map<string | number, PendingRpcCall>();
  const activeTools = new Map<string, TrackedToolCall>();
  let rpcId = 1;
  let stdoutBuffer = "";
  let stderrText = "";
  let streamedAnswer = "";
  let usage: TokenUsage | null = null;
  let rateLimited: { message: string; resetAt: string | null } | null = null;
  const pendingHandlers: Promise<void>[] = [];

  const sendJson = (obj: unknown) => {
    if (!child.stdin.destroyed) {
      child.stdin.write(`${JSON.stringify(obj)}\n`);
    }
  };

  const callRpc = (method: string, params: Record<string, unknown>, timeoutMs = 120_000) => {
    const id = rpcId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingCalls.delete(id);
        reject(new Error(`ACP call '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      pendingCalls.set(id, { resolve, reject, timer });
      sendJson({ jsonrpc: "2.0", id, method, params });
    });
  };

  const handleLine = async (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    // 匹配正在等待的 JSON-RPC 请求响应帧
    if (obj.id !== undefined && obj.method === undefined) {
      const pending = pendingCalls.get(obj.id as string | number);
      if (pending) {
        pendingCalls.delete(obj.id as string | number);
        clearTimeout(pending.timer);
        if (obj.error) {
          const errObj = obj.error as Record<string, unknown>;
          pending.reject(new Error(String(errObj.message ?? JSON.stringify(errObj))));
        } else {
          pending.resolve(obj);
        }
      }
      return;
    }

    for (const parsed of parseCliProtocolLineEvents(rawLine)) {
      if (parsed.kind === "text_delta" && parsed.text) {
        streamedAnswer += parsed.text;
        await sink.emit({ type: "text.delta", turnId: input.turnId, delta: parsed.text });
      } else if (parsed.kind === "thinking_delta" && parsed.text) {
        await sink.emit({ type: "thinking.delta", turnId: input.turnId, delta: parsed.text });
      } else if (parsed.kind === "tool_started") {
        await emitTrackedToolStarted(input.turnId, parsed, activeTools, sink);
      } else if (parsed.kind === "tool_completed") {
        await emitTrackedToolCompleted(input.turnId, parsed, activeTools, sink);
      } else if (parsed.kind === "usage" && parsed.usage) {
        usage = parsed.usage;
        await sink.emit({ type: "usage", turnId: input.turnId, usage: parsed.usage });
      } else if (parsed.kind === "permission_request") {
        // 将宿主机 Fail-Closed 审批结论映射为 ACP 协议约定的 `optionId` 或 `cancelled`
        const outcome = await runPermissionCheck(ctx.permissionTimeoutMs, session, input, parsed, sink);
        const rawOptions = Array.isArray(parsed.riskDetail?.options)
          ? (parsed.riskDetail.options as Record<string, unknown>[])
          : [];
        const allowOpt = rawOptions.find((o) => String(o.kind ?? "").includes("allow"));
        const denyOpt = rawOptions.find((o) => String(o.kind ?? "").includes("reject"));
        const chosen = outcome.decision === "allow" ? allowOpt : denyOpt;
        const resultPayload = chosen?.optionId
          ? { outcome: { outcome: "selected", optionId: chosen.optionId } }
          : { outcome: { outcome: "cancelled" } };
        sendJson({ jsonrpc: "2.0", id: obj.id, result: resultPayload });
      } else if (parsed.kind === "rate_limited") {
        rateLimited = { message: parsed.text ?? "Rate limited", resetAt: parsed.resetAt ?? null };
        await sink.emit({
          type: "rate_limited",
          turnId: input.turnId,
          resetAt: rateLimited.resetAt,
          message: rateLimited.message,
        });
      }
    }
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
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
    stderrText += chunk;
  });
  child.on("close", () => {
    for (const [id, p] of pendingCalls) {
      clearTimeout(p.timer);
      p.reject(new Error(stderrText.trim() || `${binary} acp exited unexpectedly`));
      pendingCalls.delete(id);
    }
  });

  try {
    await callRpc(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "ollie", version: "0.0.1" },
      },
      20_000,
    );

    let acpSessionId: string;
    if (session.nativeThreadId) {
      try {
        await callRpc(
          "session/load",
          {
            sessionId: session.nativeThreadId,
            cwd: session.options.workspaceRoot,
            mcpServers: [],
          },
          20_000,
        );
        acpSessionId = session.nativeThreadId;
      } catch {
        const created = await callRpc(
          "session/new",
          {
            cwd: session.options.workspaceRoot,
            mcpServers: [],
          },
          25_000,
        );
        acpSessionId = String((created.result as Record<string, unknown> | undefined)?.sessionId ?? "");
      }
    } else {
      const created = await callRpc(
        "session/new",
        {
          cwd: session.options.workspaceRoot,
          mcpServers: [],
        },
        25_000,
      );
      acpSessionId = String((created.result as Record<string, unknown> | undefined)?.sessionId ?? "");
    }

    if (!acpSessionId) {
      throw new Error(`${binary} acp did not return a sessionId`);
    }
    session.nativeThreadId = acpSessionId;
    await sink.emit({ type: "session.ready", turnId: input.turnId, nativeSessionRef: acpSessionId });

    if (input.modelId && input.modelId !== "default") {
      await callRpc(
        "session/set_config_option",
        {
          sessionId: acpSessionId,
          configId: "model",
          value: input.modelId,
        },
        10_000,
      ).catch(async () => {
        await callRpc(
          "session/set_model",
          {
            sessionId: acpSessionId,
            modelId: input.modelId,
          },
          10_000,
        ).catch(() => {});
      });
    }

    if (input.reasoningEffort && input.reasoningEffort !== "default") {
      await callRpc(
        "session/set_config_option",
        {
          sessionId: acpSessionId,
          configId: "thought_level",
          value: input.reasoningEffort,
        },
        10_000,
      ).catch(() => {});
    }

    if (input.agentMode && input.agentMode !== "default") {
      await callRpc(
        "session/set_config_option",
        {
          sessionId: acpSessionId,
          configId: "mode",
          value: input.agentMode,
        },
        10_000,
      ).catch(() => {});
    }

    const promptResp = await callRpc(
      "session/prompt",
      {
        sessionId: acpSessionId,
        prompt: [{ type: "text", text: compiledPrompt }],
      },
      180_000,
    );

    await Promise.allSettled(pendingHandlers);
    const resultObj = promptResp.result as Record<string, unknown> | undefined;
    const respUsage = extractUsageRecord(resultObj?.usage, Date.now() - startedAtMs);
    const capturedUsage = usage as TokenUsage | null;
    const finalUsage: TokenUsage = respUsage
      ? respUsage
      : capturedUsage
        ? { ...capturedUsage, durationMs: Date.now() - startedAtMs }
        : {
            inputTokens: Math.ceil(compiledPrompt.length / 4),
            cachedInputTokens: 0,
            outputTokens: Math.ceil(streamedAnswer.length / 4),
            contextWindow: null,
            durationMs: Date.now() - startedAtMs,
          };

    if (rateLimited !== null) {
      const rl = rateLimited as { message: string; resetAt: string | null };
      return { status: "rate_limited", answerText: streamedAnswer.trim(), usage: finalUsage, failureReason: rl.message, rateLimitResetAt: rl.resetAt };
    }

    return { status: "completed", answerText: streamedAnswer.trim(), usage: finalUsage, failureReason: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (session.aborted) {
      return { status: "cancelled", answerText: streamedAnswer.trim(), usage, failureReason: "Turn aborted by user" };
    }
    if (/429|rate[_ ]?limit|usage limit/i.test(msg)) {
      return { status: "rate_limited", answerText: streamedAnswer.trim(), usage, failureReason: msg, rateLimitResetAt: null };
    }
    return { status: "failed", answerText: streamedAnswer.trim(), usage, failureReason: msg };
  } finally {
    session.activeChild = null;
    if (!child.killed) {
      child.kill("SIGTERM");
    }
  }
}
