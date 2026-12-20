/**
 * @module @ollie/agents/protocol/codex-runner
 *
 * OpenAI Codex CLI（`codex app-server`）共享常驻多路复用 JSON-RPC 执行器与动态模型探测模块。
 *
 * 核心能力：
 * 1. `CodexServerPool`：按 `(accountId, envHash)` 维护共享的常驻 `codex app-server` 进程池，
 *    多条并发 Thread 复用同一进程，轮次结束后保活并在空闲 TTL（默认 10 分钟）后自动回收；
 * 2. 统一 4 档执行模式映射（`plan / supervised / accept_edits / auto` -> Codex `sandbox` + `approvalPolicy` + `collaborationMode`）；
 * 3. 15 分钟静默活跃看门狗（审批/提问期间暂停计时），取代硬编码 180s 总超时；
 * 4. 实时发射 `tool.output_delta`、`plan.updated`、`models.discovered`，并支持 `turn/steer`、`turn/interrupt` 与 `requestUserInput`。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import type {
  AgentEventSink,
  AgentManifest,
  AgentModelDescriptor,
  AgentTurnInput,
  AgentTurnOutcome,
  ContextHandoffBlock,
} from "@ollie/agent-sdk";
import { OLLIE_VERSION, normalizeAgentExecutionMode, type AgentExecutionMode, type TokenUsage } from "@ollie/contracts";
import {
  BUILTIN_AGENT_MODELS,
  parseCodexModelListResponse,
  resolveCodexTurnModelAndEffort,
} from "../catalogs.ts";
import { buildPlanModeFallbackBlock, buildPromptWithContext, buildSanitizedAgentEnv } from "../env.ts";
import { parseCliProtocolLineEvents } from "./normalizer.ts";
import {
  createActivityWatchdog,
  emitTrackedToolCompleted,
  emitTrackedToolStarted,
  runPermissionCheck,
  runQuestionCheck,
  spawnProcessGroupOptions,
  terminateProcessTree,
  truncateOutputPreview,
  type ActiveSessionState,
  type ActivityWatchdog,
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

interface ActiveCodexTurn {
  readonly session: ActiveSessionState;
  readonly input: AgentTurnInput;
  readonly sink: AgentEventSink;
  readonly watchdog: ActivityWatchdog;
  readonly activeTools: Map<string, TrackedToolCall>;
  readonly commandOutputBuffers: Map<string, string>;
  readonly pendingHandlers: Promise<void>[];
  streamedAnswer: string;
  finalAnswer: string | null;
  usage: TokenUsage | null;
  rateLimited: { message: string; resetAt: string | null } | null;
  turnCompletedError: string | null;
  resolveDone: () => void;
  rejectDone: (err: Error) => void;
}

function hashEnv(env: NodeJS.ProcessEnv, accountId?: string): string {
  const h = createHash("sha256");
  h.update(accountId ?? "default");
  for (const key of Object.keys(env).sort()) {
    h.update(`\0${key}=${env[key] ?? ""}`);
  }
  return h.digest("hex").slice(0, 16);
}

/** 将统一 4 档执行模式映射为 Codex App-Server 参数 */
export function mapExecutionModeToCodex(requestedMode: string | undefined): {
  mode: AgentExecutionMode;
  sandbox: "read-only" | "workspace-write";
  approvalPolicy: "on-request" | "never";
  collaborationMode?: "plan";
} {
  const mode = normalizeAgentExecutionMode(requestedMode, "supervised");
  switch (mode) {
    case "plan":
      return { mode, sandbox: "read-only", approvalPolicy: "on-request", collaborationMode: "plan" };
    case "supervised":
      return { mode, sandbox: "workspace-write", approvalPolicy: "on-request" };
    case "accept_edits":
      return { mode, sandbox: "workspace-write", approvalPolicy: "on-request" };
    case "auto":
      return { mode, sandbox: "workspace-write", approvalPolicy: "on-request" };
  }
}

/**
 * 单个共享常驻 `codex app-server` 实例，可同时承载多个并发 Thread 的轮次执行。
 */
class WarmCodexServer {
  readonly key: string;
  readonly child: ChildProcessWithoutNullStreams;
  private readonly ctx: DriverExecutionContext;
  private readonly pendingCalls = new Map<string | number, PendingRpcCall>();
  private readonly activeTurns = new Map<string, ActiveCodexTurn>();
  private rpcId = 1;
  private stdoutBuffer = "";
  private stderrText = "";
  private closed = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private initPromise: Promise<void>;
  private readonly onDispose: () => void;

  constructor(
    key: string,
    ctx: DriverExecutionContext,
    env: NodeJS.ProcessEnv,
    cwd: string,
    onDispose: () => void,
  ) {
    this.key = key;
    this.ctx = ctx;
    this.onDispose = onDispose;

    const [binary, ...args] = ctx.manifest.command;
    this.child = spawn(binary!, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      ...spawnProcessGroupOptions(),
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      for (const turn of this.activeTurns.values()) {
        turn.watchdog.touch();
      }
      this.stdoutBuffer += chunk;
      let nlIdx = this.stdoutBuffer.indexOf("\n");
      while (nlIdx >= 0) {
        const line = this.stdoutBuffer.slice(0, nlIdx);
        this.stdoutBuffer = this.stdoutBuffer.slice(nlIdx + 1);
        this.dispatchLine(line);
        nlIdx = this.stdoutBuffer.indexOf("\n");
      }
    });

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrText += chunk;
      if (this.stderrText.length > 8192) {
        this.stderrText = this.stderrText.slice(-8192);
      }
      for (const turn of this.activeTurns.values()) {
        turn.watchdog.touch();
      }
    });

    this.child.on("error", (err) => {
      this.handleProcessExit(err);
    });
    this.child.on("close", () => {
      this.handleProcessExit(new Error(this.stderrText.trim() || "codex app-server exited unexpectedly"));
    });

    this.initPromise = this.initialize();
  }

  get isAlive(): boolean {
    return !this.closed && !this.child.killed && this.child.exitCode === null;
  }

  private async initialize(): Promise<void> {
    await this.callRpc(
      "initialize",
      {
        clientInfo: { name: "ollie", version: OLLIE_VERSION },
        capabilities: { experimentalApi: true },
      },
      20_000,
    );
    this.sendJson({ jsonrpc: "2.0", method: "initialized", params: {} });
  }

  async ensureInitialized(): Promise<void> {
    await this.initPromise;
  }

  sendJson(obj: unknown): void {
    if (!this.closed && !this.child.stdin.destroyed && this.child.stdin.writable) {
      this.child.stdin.write(`${JSON.stringify(obj)}\n`);
    }
  }

  callRpc(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new Error(`Codex app-server is closed when calling '${method}'`));
    }
    const id = this.rpcId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(id);
        reject(new Error(`Codex app-server call '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      this.pendingCalls.set(id, { resolve, reject, timer });
      this.sendJson({ jsonrpc: "2.0", id, method, params });
    });
  }

  registerTurn(threadId: string, turn: ActiveCodexTurn): void {
    this.clearIdleTimer();
    this.activeTurns.set(threadId, turn);
  }

  unregisterTurn(threadId: string): void {
    this.activeTurns.delete(threadId);
    if (this.activeTurns.size === 0 && this.isAlive) {
      this.armIdleTimer();
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.ctx.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.activeTurns.size === 0) {
        this.dispose();
      }
    }, this.ctx.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private resolveTargetTurn(params: Record<string, unknown>): ActiveCodexTurn | null {
    const turnObj = params.turn as Record<string, unknown> | undefined;
    const threadObj = params.thread as Record<string, unknown> | undefined;
    const itemObj = params.item as Record<string, unknown> | undefined;
    const tid = String(
      params.threadId ?? turnObj?.threadId ?? threadObj?.id ?? itemObj?.threadId ?? "",
    );
    if (tid && this.activeTurns.has(tid)) {
      return this.activeTurns.get(tid)!;
    }
    if (this.activeTurns.size === 1) {
      return this.activeTurns.values().next().value ?? null;
    }
    return null;
  }

  private dispatchLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    if (obj.id !== undefined && obj.method === undefined) {
      const pending = this.pendingCalls.get(obj.id as string | number);
      if (pending) {
        this.pendingCalls.delete(obj.id as string | number);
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

    const params = (obj.params && typeof obj.params === "object" ? obj.params : {}) as Record<string, unknown>;
    const turn = this.resolveTargetTurn(params);
    if (!turn) return;
    turn.pendingHandlers.push(this.handleTurnEvent(turn, rawLine, obj));
  }

  private async handleTurnEvent(
    turn: ActiveCodexTurn,
    rawLine: string,
    obj: Record<string, unknown>,
  ): Promise<void> {
    const method = typeof obj.method === "string" ? obj.method : "";
    for (const parsed of parseCliProtocolLineEvents(rawLine)) {
      if (parsed.kind === "text_delta" && parsed.text) {
        turn.streamedAnswer += parsed.text;
        await turn.sink.emit({ type: "text.delta", turnId: turn.input.turnId, delta: parsed.text });
      } else if (parsed.kind === "thinking_delta" && parsed.text) {
        await turn.sink.emit({ type: "thinking.delta", turnId: turn.input.turnId, delta: parsed.text });
      } else if (parsed.kind === "tool_started") {
        await emitTrackedToolStarted(turn.input.turnId, parsed, turn.activeTools, turn.sink);
      } else if (parsed.kind === "tool_output_delta" && parsed.callId && parsed.text) {
        const prev = turn.commandOutputBuffers.get(parsed.callId) ?? "";
        if (prev.length < 4096) {
          turn.commandOutputBuffers.set(parsed.callId, `${prev}${parsed.text}`.slice(0, 4096));
        }
        await turn.sink.emit({
          type: "tool.output_delta",
          turnId: turn.input.turnId,
          callId: parsed.callId,
          delta: parsed.text,
          ...(parsed.stream ? { stream: parsed.stream } : {}),
        });
      } else if (parsed.kind === "tool_completed") {
        const callId = parsed.callId ?? "";
        const buffered = callId ? truncateOutputPreview(turn.commandOutputBuffers.get(callId)) : null;
        if (callId) turn.commandOutputBuffers.delete(callId);
        await emitTrackedToolCompleted(turn.input.turnId, parsed, turn.activeTools, turn.sink, buffered);
      } else if (parsed.kind === "plan_updated" && parsed.planSteps) {
        await turn.sink.emit({
          type: "plan.updated",
          turnId: turn.input.turnId,
          steps: parsed.planSteps,
        });
      } else if (parsed.kind === "final_answer" && parsed.text) {
        turn.finalAnswer = parsed.text;
      } else if (parsed.kind === "usage" && parsed.usage) {
        turn.usage = parsed.usage;
        await turn.sink.emit({ type: "usage", turnId: turn.input.turnId, usage: parsed.usage });
      } else if (parsed.kind === "permission_request") {
        const outcome = await runPermissionCheck(
          this.ctx.permissionTimeoutMs,
          turn.session,
          turn.input,
          parsed,
          turn.sink,
          turn.watchdog,
        );
        this.sendJson({
          jsonrpc: "2.0",
          id: obj.id,
          result: { decision: outcome.decision === "allow" ? "accept" : "decline" },
        });
      } else if (parsed.kind === "question_request") {
        const qOutcome = await runQuestionCheck(
          this.ctx.permissionTimeoutMs,
          turn.input,
          parsed,
          turn.sink,
          turn.watchdog,
        );
        const formattedAnswers: Record<string, { answers: string[] }> = {};
        for (const [k, v] of Object.entries(qOutcome.answers)) {
          formattedAnswers[k] = { answers: [...v] };
        }
        this.sendJson({
          jsonrpc: "2.0",
          id: obj.id,
          result: qOutcome.status === "answered" ? { answers: formattedAnswers } : { cancelled: true, answers: {} },
        });
      } else if (parsed.kind === "rate_limited") {
        turn.rateLimited = { message: parsed.text ?? "Rate limited", resetAt: parsed.resetAt ?? null };
        await turn.sink.emit({
          type: "rate_limited",
          turnId: turn.input.turnId,
          resetAt: turn.rateLimited.resetAt,
          message: turn.rateLimited.message,
        });
      } else if (parsed.kind === "error") {
        turn.turnCompletedError = parsed.text ?? "Codex turn failed";
      }
    }

    if (method === "turn/completed") {
      turn.resolveDone();
    }
  }

  private handleProcessExit(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    for (const [id, p] of this.pendingCalls) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pendingCalls.delete(id);
    }
    for (const [tid, turn] of this.activeTurns) {
      turn.watchdog.stop();
      turn.rejectDone(err);
      this.activeTurns.delete(tid);
    }
    this.onDispose();
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    terminateProcessTree(this.child);
    this.onDispose();
  }
}

/**
 * 共享 `codex app-server` 暖进程池（每个 `(accountId, envHash)` 维护一个复用进程）。
 */
export class CodexServerPool {
  private readonly servers = new Map<string, WarmCodexServer>();

  async acquire(
    ctx: DriverExecutionContext,
    env: NodeJS.ProcessEnv,
    cwd: string,
    accountId?: string,
  ): Promise<WarmCodexServer> {
    const key = hashEnv(env, accountId);
    const existing = this.servers.get(key);
    if (existing && existing.isAlive) {
      try {
        await existing.ensureInitialized();
        return existing;
      } catch {
        existing.dispose();
        this.servers.delete(key);
      }
    }
    const server = new WarmCodexServer(key, ctx, env, cwd, () => {
      if (this.servers.get(key) === server) {
        this.servers.delete(key);
      }
    });
    this.servers.set(key, server);
    try {
      await server.ensureInitialized();
      return server;
    } catch (err) {
      server.dispose();
      this.servers.delete(key);
      throw err;
    }
  }

  disposeAll(): void {
    for (const server of [...this.servers.values()]) {
      server.dispose();
    }
    this.servers.clear();
  }
}

/**
 * 拉起一次性 `codex app-server` 探测当前账号授权的模型清单。
 * 超时或协议出错时安全回收进程树并返回空数组，由调用方优雅回退至静态目录。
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
    ...spawnProcessGroupOptions(),
  });

  return new Promise<AgentModelDescriptor[]>((resolveModels) => {
    let settled = false;
    let stdoutBuffer = "";

    const finish = (models: AgentModelDescriptor[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      terminateProcessTree(child);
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
            clientInfo: { name: "ollie", version: OLLIE_VERSION },
            capabilities: { experimentalApi: true },
          },
        })}\n`,
      );
    }
  });
}

/**
 * 在共享常驻 `codex app-server` 上执行一轮对话，支持并发多路复用、统一 4 档模式、
 * 实时插话与静默活跃看门狗。
 */
export async function runCodexAppServerTurn(
  ctx: DriverExecutionContext,
  modelCache: CodexModelCacheController,
  pool: CodexServerPool,
  session: ActiveSessionState,
  input: AgentTurnInput,
  contextBlocks: readonly ContextHandoffBlock[],
  sink: AgentEventSink,
): Promise<AgentTurnOutcome> {
  session.aborted = false;
  session.lastActivityAt = Date.now();
  const startedAtMs = Date.now();
  const modeMapping = mapExecutionModeToCodex(input.agentMode);
  const env = buildSanitizedAgentEnv(ctx.manifest, ctx.baseEnv, session.options.account, session.options.extraEnv);

  let server: WarmCodexServer;
  try {
    server = await pool.acquire(ctx, env, session.options.workspaceRoot, session.options.account?.accountId);
  } catch (err) {
    return {
      status: "failed",
      answerText: "",
      usage: null,
      failureReason: `Failed to start codex app-server: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  session.activeChild = server.child;

  let registeredThreadId: string | null = null;
  let activeTurn: ActiveCodexTurn | null = null;

  try {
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
        const modelListResp = await server.callRpc("model/list", {}, 15_000);
        const discovered = parseCodexModelListResponse(modelListResp.result);
        if (discovered.length > 0) {
          modelCache.setCached(discovered);
          availableModels = discovered;
          await sink.emit({
            type: "models.discovered",
            turnId: input.turnId,
            models: discovered,
            source: "protocol",
          });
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

    const threadParams: Record<string, unknown> = {
      cwd: session.options.workspaceRoot,
      sandbox: modeMapping.sandbox,
      approvalPolicy: modeMapping.approvalPolicy,
    };
    if (resolvedSelection.modelId) {
      threadParams.model = resolvedSelection.modelId;
    }
    if (resolvedSelection.reasoningEffort) {
      threadParams.reasoningEffort = resolvedSelection.reasoningEffort;
    }

    let codexThreadId: string;
    if (session.nativeThreadId) {
      try {
        const resumed = await server.callRpc(
          "thread/resume",
          {
            threadId: session.nativeThreadId,
            cwd: session.options.workspaceRoot,
            sandbox: modeMapping.sandbox,
            approvalPolicy: modeMapping.approvalPolicy,
          },
          20_000,
        );
        const thObj = (resumed.result as Record<string, unknown> | undefined)?.thread as Record<string, unknown> | undefined;
        codexThreadId = String(thObj?.id ?? session.nativeThreadId);
      } catch {
        const created = await server.callRpc("thread/start", threadParams, 20_000);
        const thObj = (created.result as Record<string, unknown> | undefined)?.thread as Record<string, unknown> | undefined;
        codexThreadId = String(thObj?.id ?? "");
      }
    } else {
      const created = await server.callRpc("thread/start", threadParams, 20_000);
      const thObj = (created.result as Record<string, unknown> | undefined)?.thread as Record<string, unknown> | undefined;
      codexThreadId = String(thObj?.id ?? "");
    }

    if (!codexThreadId) {
      throw new Error("codex app-server did not return a thread.id");
    }
    session.nativeThreadId = codexThreadId;
    await sink.emit({ type: "session.ready", turnId: input.turnId, nativeSessionRef: codexThreadId });

    let resolveDone!: () => void;
    let rejectDone!: (err: Error) => void;
    const turnDonePromise = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const watchdog = createActivityWatchdog(ctx.silenceTimeoutMs, () => {
      rejectDone(new Error(`Codex turn became silent for ${Math.round(ctx.silenceTimeoutMs / 1000)}s`));
    });

    activeTurn = {
      session,
      input,
      sink,
      watchdog,
      activeTools: new Map(),
      commandOutputBuffers: new Map(),
      pendingHandlers: [],
      streamedAnswer: "",
      finalAnswer: null,
      usage: null,
      rateLimited: null,
      turnCompletedError: null,
      resolveDone,
      rejectDone,
    };

    registeredThreadId = codexThreadId;
    server.registerTurn(codexThreadId, activeTurn);

    session.steerCurrentTurn = async (steeringText: string) => {
      server.sendJson({
        jsonrpc: "2.0",
        method: "turn/steer",
        params: { threadId: codexThreadId, input: [{ type: "text", text: steeringText }] },
      });
    };
    session.abortCurrentTurn = async () => {
      session.aborted = true;
      try {
        await server.callRpc("turn/interrupt", { threadId: codexThreadId }, 5_000);
      } catch {
        // 如果协议中断失败，则回退结束当前轮次
      }
      activeTurn?.rejectDone(new Error("Turn aborted by user"));
    };

    const effectiveBlocks =
      modeMapping.mode === "plan" ? [buildPlanModeFallbackBlock(), ...contextBlocks] : contextBlocks;
    const compiledPrompt = buildPromptWithContext(input, effectiveBlocks);

    const turnStartParams: Record<string, unknown> = {
      threadId: codexThreadId,
      input: [{ type: "text", text: compiledPrompt }],
      sandbox: modeMapping.sandbox,
      approvalPolicy: modeMapping.approvalPolicy,
      ...(modeMapping.collaborationMode ? { collaborationMode: modeMapping.collaborationMode } : {}),
    };
    if (resolvedSelection.modelId) {
      turnStartParams.model = resolvedSelection.modelId;
    }
    if (resolvedSelection.reasoningEffort) {
      turnStartParams.effort = resolvedSelection.reasoningEffort;
    }

    try {
      await server.callRpc("turn/start", turnStartParams, 30_000);
    } catch (startErr) {
      // 若旧版 Codex 不支持 collaborationMode 字段，剥离后无缝重试（仍保留 read-only 沙箱与 plan prompt 策略）
      if (modeMapping.collaborationMode) {
        delete turnStartParams.collaborationMode;
        await server.callRpc("turn/start", turnStartParams, 30_000);
      } else {
        throw startErr;
      }
    }

    await turnDonePromise;
    await Promise.allSettled(activeTurn.pendingHandlers);

    const answerText = (activeTurn.streamedAnswer || activeTurn.finalAnswer || "").trim();
    const capturedUsage = activeTurn.usage;
    const finalUsage: TokenUsage = capturedUsage
      ? { ...capturedUsage, durationMs: Date.now() - startedAtMs }
      : {
          inputTokens: Math.ceil(compiledPrompt.length / 4),
          cachedInputTokens: 0,
          outputTokens: Math.ceil(answerText.length / 4),
          contextWindow: null,
          durationMs: Date.now() - startedAtMs,
        };

    if (activeTurn.rateLimited !== null) {
      return {
        status: "rate_limited",
        answerText,
        usage: finalUsage,
        failureReason: activeTurn.rateLimited.message,
        rateLimitResetAt: activeTurn.rateLimited.resetAt,
      };
    }
    if (activeTurn.turnCompletedError) {
      return { status: "failed", answerText, usage: finalUsage, failureReason: activeTurn.turnCompletedError };
    }
    return { status: "completed", answerText, usage: finalUsage, failureReason: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const partial = activeTurn?.streamedAnswer.trim() ?? "";
    const partialUsage = activeTurn?.usage ?? null;
    if (session.aborted) {
      return { status: "cancelled", answerText: partial, usage: partialUsage, failureReason: "Turn aborted by user" };
    }
    if (/429|rate[_ ]?limit|usage limit/i.test(msg)) {
      return { status: "rate_limited", answerText: partial, usage: partialUsage, failureReason: msg, rateLimitResetAt: null };
    }
    return { status: "failed", answerText: partial, usage: partialUsage, failureReason: msg };
  } finally {
    activeTurn?.watchdog.stop();
    if (registeredThreadId) {
      server.unregisterTurn(registeredThreadId);
    }
    session.steerCurrentTurn = undefined;
    session.abortCurrentTurn = undefined;
    session.lastActivityAt = Date.now();
  }
}
