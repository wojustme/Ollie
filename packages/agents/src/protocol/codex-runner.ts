/**
 * @module @ollie/agents/protocol/codex-runner
 *
 * OpenAI Codex CLI（`codex app-server`）专用 JSON-RPC 协议执行器与动态模型探测模块。
 *
 * 核心能力与容错设计：
 * 1. `discoverCodexAppServerModels()`：通过 `initialize`（开启 `experimentalApi: true`）-> `initialized`
 *    -> `model/list` 探测当前登录账号实时可用的模型目录；
 * 2. `runCodexAppServerTurn()`：
 *    - 优先复用外层 5 分钟模型缓存或共享中的并发探测 Promise，并借助 `resolveCodexTurnModelAndEffort()`
 *      将模型/推理档位校准至可访问列表，避免 400 `model_not_in_accessible_catalog`；
 *    - 优先调用 `thread/resume` 续接原生 Codex 线程，失败时无缝降级 `thread/start`；
 *    - 捕获 `item/commandExecution/outputDelta` 增量输出作为 `tool.completed` 的 `outputPreview` 兜底；
 *    - 通过 `runPermissionCheck()` 实现 Fail-Closed 审批回调（映射为 Codex 的 `"accept"` / `"decline"`）。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  AgentEventSink,
  AgentManifest,
  AgentModelDescriptor,
  AgentTurnInput,
  AgentTurnOutcome,
  ContextHandoffBlock,
} from "@ollie/agent-sdk";
import type { TokenUsage } from "@ollie/contracts";
import {
  BUILTIN_AGENT_MODELS,
  parseCodexModelListResponse,
  resolveCodexTurnModelAndEffort,
} from "../catalogs.ts";
import { buildPromptWithContext, buildSanitizedAgentEnv } from "../env.ts";
import { parseCliProtocolLineEvents } from "./normalizer.ts";
import {
  emitTrackedToolCompleted,
  emitTrackedToolStarted,
  runPermissionCheck,
  truncateOutputPreview,
  type ActiveSessionState,
  type DriverExecutionContext,
  type PendingRpcCall,
  type TrackedToolCall,
} from "./shared.ts";

/** Codex 动态模型缓存共享状态（由 `CliProcessAgentDriver` 持有并跨并发请求复用） */
export interface CodexModelCacheController {
  readonly ttlMs: number;
  getCached(): { expiresAt: number; models: readonly AgentModelDescriptor[] } | null;
  setCached(models: readonly AgentModelDescriptor[]): void;
  getInFlight(): Promise<AgentModelDescriptor[]> | null;
}

/**
 * 拉起一次性 `codex app-server` 探测当前账号授权的模型清单。
 * 超时或协议出错时安全回收子进程并返回空数组，由调用方优雅回退至静态目录。
 */
export async function discoverCodexAppServerModels(
  manifest: AgentManifest,
  baseEnv: NodeJS.ProcessEnv,
  timeoutMs = 15_000,
): Promise<AgentModelDescriptor[]> {
  const [binary, ...args] = manifest.command;
  const env = buildSanitizedAgentEnv(manifest, baseEnv);
  const child = spawn(binary!, args, {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  return new Promise<AgentModelDescriptor[]>((resolveModels) => {
    let settled = false;
    let stdoutBuffer = "";

    const finish = (models: AgentModelDescriptor[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!child.killed) {
        child.kill("SIGTERM");
      }
      resolveModels(models);
    };

    const timer = setTimeout(() => finish([]), timeoutMs);
    timer.unref();

    child.on("error", () => finish([]));
    child.on("close", () => finish([]));
    child.stderr.on("data", () => {});

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      let nlIdx = stdoutBuffer.indexOf("\n");
      while (nlIdx >= 0) {
        const line = stdoutBuffer.slice(0, nlIdx).trim();
        stdoutBuffer = stdoutBuffer.slice(nlIdx + 1);
        if (line) {
          try {
            const obj = JSON.parse(line) as Record<string, unknown>;
            if (obj.id === 1 && !obj.error) {
              if (!child.stdin.destroyed) {
                child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} })}\n`);
                child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "model/list", params: {} })}\n`);
              }
            } else if (obj.id === 2) {
              finish(obj.error ? [] : parseCodexModelListResponse(obj.result));
              return;
            }
          } catch {
            // 忽略非 JSON 诊断日志行
          }
        }
        nlIdx = stdoutBuffer.indexOf("\n");
      }
    });

    if (!child.stdin.destroyed) {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            clientInfo: { name: "ollie", version: "0.0.1" },
            capabilities: { experimentalApi: true },
          },
        })}\n`,
      );
    }
  });
}

/**
 * 执行一轮真实的 OpenAI Codex CLI（`codex app-server`）JSON-RPC 对话。
 */
export async function runCodexAppServerTurn(
  ctx: DriverExecutionContext,
  modelCache: CodexModelCacheController,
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
  // 按 `itemId` 缓存 Shell 命令流式输出片段，当 `item/completed` 未附带 `aggregatedOutput` 时兜底生成预览
  const commandOutputBuffers = new Map<string, string>();
  let rpcId = 1;
  let stdoutBuffer = "";
  let stderrText = "";
  let streamedAnswer = "";
  let finalAnswer: string | null = null;
  let usage: TokenUsage | null = null;
  let rateLimited: { message: string; resetAt: string | null } | null = null;
  let turnCompletedError: string | null = null;
  let resolveTurnDone: (() => void) | null = null;
  let rejectTurnDone: ((err: Error) => void) | null = null;
  const turnDonePromise = new Promise<void>((resolve, reject) => {
    resolveTurnDone = resolve;
    rejectTurnDone = reject;
  });
  const pendingHandlers: Promise<void>[] = [];

  const sendJson = (obj: unknown) => {
    if (!child.stdin.destroyed) {
      child.stdin.write(`${JSON.stringify(obj)}\n`);
    }
  };

  const callRpc = (method: string, params: Record<string, unknown>, timeoutMs = 30_000) => {
    const id = rpcId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingCalls.delete(id);
        reject(new Error(`Codex app-server call '${method}' timed out after ${timeoutMs}ms`));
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

    const method = typeof obj.method === "string" ? obj.method : "";
    // 捕获流式命令输出片段（最多保留前 2048 字符，最终截断至 <=400 字符供前端展示）
    if (method === "item/commandExecution/outputDelta") {
      const params = (obj.params && typeof obj.params === "object" ? obj.params : {}) as Record<string, unknown>;
      const itemId = String(params.itemId ?? params.callId ?? "");
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (itemId && delta) {
        const prev = commandOutputBuffers.get(itemId) ?? "";
        if (prev.length < 2048) {
          commandOutputBuffers.set(itemId, `${prev}${delta}`.slice(0, 2048));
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
        const callId = parsed.callId ?? "";
        const buffered = callId ? truncateOutputPreview(commandOutputBuffers.get(callId)) : null;
        if (callId) commandOutputBuffers.delete(callId);
        await emitTrackedToolCompleted(input.turnId, parsed, activeTools, sink, buffered);
      } else if (parsed.kind === "final_answer" && parsed.text) {
        finalAnswer = parsed.text;
      } else if (parsed.kind === "usage" && parsed.usage) {
        usage = parsed.usage;
        await sink.emit({ type: "usage", turnId: input.turnId, usage: parsed.usage });
      } else if (parsed.kind === "permission_request") {
        // Codex App-Server 审批结果协议值：`"accept"` 或 `"decline"`（超时/异常 Fail-Closed 为 `"decline"`）
        const outcome = await runPermissionCheck(ctx.permissionTimeoutMs, session, input, parsed, sink);
        sendJson({
          jsonrpc: "2.0",
          id: obj.id,
          result: { decision: outcome.decision === "allow" ? "accept" : "decline" },
        });
      } else if (parsed.kind === "rate_limited") {
        rateLimited = { message: parsed.text ?? "Rate limited", resetAt: parsed.resetAt ?? null };
        await sink.emit({
          type: "rate_limited",
          turnId: input.turnId,
          resetAt: rateLimited.resetAt,
          message: rateLimited.message,
        });
      } else if (parsed.kind === "error") {
        turnCompletedError = parsed.text ?? "Codex turn failed";
      }
    }

    if (method === "turn/completed") {
      resolveTurnDone?.();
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
    const err = new Error(stderrText.trim() || "codex app-server exited unexpectedly");
    for (const [id, p] of pendingCalls) {
      clearTimeout(p.timer);
      p.reject(err);
      pendingCalls.delete(id);
    }
    rejectTurnDone?.(err);
  });

  try {
    await callRpc(
      "initialize",
      {
        clientInfo: { name: "ollie", version: "0.0.1" },
        capabilities: { experimentalApi: true },
      },
      20_000,
    );
    sendJson({ jsonrpc: "2.0", method: "initialized", params: {} });

    let availableModels: readonly AgentModelDescriptor[];
    const cached = modelCache.getCached();
    const inFlight = modelCache.getInFlight();
    if (cached && Date.now() < cached.expiresAt) {
      availableModels = cached.models;
    } else if (inFlight) {
      const discovered = await inFlight;
      if (discovered.length > 0) {
        modelCache.setCached(discovered);
        availableModels = discovered;
      } else {
        availableModels = BUILTIN_AGENT_MODELS.codex;
      }
    } else {
      try {
        const modelListResp = await callRpc("model/list", {}, 15_000);
        const discovered = parseCodexModelListResponse(modelListResp.result);
        if (discovered.length > 0) {
          modelCache.setCached(discovered);
          availableModels = discovered;
        } else {
          availableModels = BUILTIN_AGENT_MODELS.codex;
        }
      } catch {
        availableModels = BUILTIN_AGENT_MODELS.codex;
      }
    }

    const resolvedSelection = resolveCodexTurnModelAndEffort(
      input.modelId,
      input.reasoningEffort,
      availableModels,
    );

    const threadParams: Record<string, unknown> = { cwd: session.options.workspaceRoot };
    if (resolvedSelection.modelId) {
      threadParams.model = resolvedSelection.modelId;
    }
    if (resolvedSelection.reasoningEffort) {
      threadParams.reasoningEffort = resolvedSelection.reasoningEffort;
    }

    let codexThreadId: string;
    if (session.nativeThreadId) {
      try {
        const resumed = await callRpc(
          "thread/resume",
          {
            threadId: session.nativeThreadId,
            cwd: session.options.workspaceRoot,
          },
          20_000,
        );
        const thObj = (resumed.result as Record<string, unknown> | undefined)?.thread as Record<string, unknown> | undefined;
        codexThreadId = String(thObj?.id ?? session.nativeThreadId);
      } catch {
        const created = await callRpc("thread/start", threadParams, 20_000);
        const thObj = (created.result as Record<string, unknown> | undefined)?.thread as Record<string, unknown> | undefined;
        codexThreadId = String(thObj?.id ?? "");
      }
    } else {
      const created = await callRpc("thread/start", threadParams, 20_000);
      const thObj = (created.result as Record<string, unknown> | undefined)?.thread as Record<string, unknown> | undefined;
      codexThreadId = String(thObj?.id ?? "");
    }

    if (!codexThreadId) {
      throw new Error("codex app-server did not return a thread.id");
    }
    session.nativeThreadId = codexThreadId;
    await sink.emit({ type: "session.ready", turnId: input.turnId, nativeSessionRef: codexThreadId });

    const turnStartParams: Record<string, unknown> = {
      threadId: codexThreadId,
      input: [{ type: "text", text: compiledPrompt }],
    };
    if (resolvedSelection.modelId) {
      turnStartParams.model = resolvedSelection.modelId;
    }
    if (resolvedSelection.reasoningEffort) {
      turnStartParams.effort = resolvedSelection.reasoningEffort;
    }
    await callRpc("turn/start", turnStartParams, 30_000);

    let turnTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        turnDonePromise,
        new Promise<void>((_, reject) => {
          turnTimer = setTimeout(() => reject(new Error("Codex turn timed out after 180s")), 180_000);
          turnTimer.unref();
        }),
      ]);
    } finally {
      if (turnTimer) clearTimeout(turnTimer);
    }

    await Promise.allSettled(pendingHandlers);
    const answerText = (streamedAnswer || finalAnswer || "").trim();
    const capturedUsage = usage as TokenUsage | null;
    const finalUsage: TokenUsage = capturedUsage
      ? { ...capturedUsage, durationMs: Date.now() - startedAtMs }
      : {
          inputTokens: Math.ceil(compiledPrompt.length / 4),
          cachedInputTokens: 0,
          outputTokens: Math.ceil(answerText.length / 4),
          contextWindow: null,
          durationMs: Date.now() - startedAtMs,
        };

    if (rateLimited !== null) {
      const rl = rateLimited as { message: string; resetAt: string | null };
      return { status: "rate_limited", answerText, usage: finalUsage, failureReason: rl.message, rateLimitResetAt: rl.resetAt };
    }
    if (turnCompletedError) {
      return { status: "failed", answerText, usage: finalUsage, failureReason: turnCompletedError };
    }

    return { status: "completed", answerText, usage: finalUsage, failureReason: null };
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
