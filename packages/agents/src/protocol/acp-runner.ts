/**
 * @module @ollie/agents/protocol/acp-runner
 *
 * 标准 ACP v1（Agent Communication Protocol）常驻暖会话 JSON-RPC 执行器，
 * 统一服务 Antigravity CLI（`agy acp`）、Traex CLI（`traex acp serve`）、DSH（`dsh --profile acp`）
 * 以及用户在 `config.toml` 或工作台注册的所有自定义本地 ACP Agent。
 *
 * 核心特性：
 * 1. 按会话保活子进程，跨多轮对话复用已初始化的 ACP 连接（空闲 TTL 默认 10 分钟后自动回收）；
 * 2. 将 Ollie 统一 4 档执行模式经由 `acp-dialects.ts` 翻译为目标原生 `mode`；若对端未宣称 `plan` 模式，
 *    自动注入 `<ollie_mode_policy mode="plan">` 并配合 `ApprovalGate` 双层只读强控；
 * 3. 在 `session/new` / `session/load` 时透传受控 `mcpServers` 并被动提取 `configOptions` 模型目录；
 * 4. 15 分钟静默活跃看门狗（审批/提问期间暂停计时），支持 `session/cancel` 协议内中止与多选项 `optionId` 回传。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  AgentEventSink,
  AgentMcpServerConfig,
  AgentTurnInput,
  AgentTurnOutcome,
  ContextHandoffBlock,
} from "@ollie/agent-sdk";
import { OLLIE_VERSION, type TokenUsage } from "@ollie/contracts";
import { buildPlanModeFallbackBlock, buildPromptWithContext, buildSanitizedAgentEnv } from "../env.ts";
import { extractAcpConfigCatalog, getAcpDialect, mapExecutionModeToAcp } from "./acp-dialects.ts";
import { parseCliProtocolLineEvents } from "./normalizer.ts";
import {
  createActivityWatchdog,
  emitTrackedToolCompleted,
  emitTrackedToolStarted,
  extractUsageRecord,
  runPermissionCheck,
  runQuestionCheck,
  spawnProcessGroupOptions,
  terminateProcessTree,
  type ActiveSessionState,
  type ActivityWatchdog,
  type DriverExecutionContext,
  type PendingRpcCall,
  type TrackedToolCall,
} from "./shared.ts";

interface ActiveAcpTurn {
  readonly input: AgentTurnInput;
  readonly sink: AgentEventSink;
  readonly watchdog: ActivityWatchdog;
  readonly activeTools: Map<string, TrackedToolCall>;
  readonly pendingHandlers: Promise<void>[];
  streamedAnswer: string;
  usage: TokenUsage | null;
  rateLimited: { message: string; resetAt: string | null } | null;
}

function toAcpMcpServers(servers?: readonly AgentMcpServerConfig[]): Record<string, unknown>[] {
  if (!servers || servers.length === 0) return [];
  return servers.map((srv) => {
    if (srv.transport === "http") {
      return {
        name: srv.name,
        type: "http",
        url: srv.url,
        headers: srv.headers
          ? Object.entries(srv.headers).map(([name, value]) => ({ name, value }))
          : [],
      };
    }
    return {
      name: srv.name,
      command: srv.command,
      args: [...srv.args],
      env: srv.env
        ? Object.entries(srv.env).map(([name, value]) => ({ name, value }))
        : [],
    };
  });
}

class WarmAcpProcess {
  readonly child: ChildProcessWithoutNullStreams;
  private readonly ctx: DriverExecutionContext;
  private readonly session: ActiveSessionState;
  private readonly pendingCalls = new Map<string | number, PendingRpcCall>();
  private rpcId = 1;
  private stdoutBuffer = "";
  private stderrText = "";
  private closed = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private currentTurn: ActiveAcpTurn | null = null;
  private readonly onDispose: () => void;

  initialized = false;
  acpSessionId: string | null = null;
  advertisedModes: string[] = [];
  appliedModel: string | null = null;
  appliedEffort: string | null = null;
  appliedMode: string | null = null;
  discoveredModelsEmitted = false;

  constructor(
    ctx: DriverExecutionContext,
    session: ActiveSessionState,
    env: NodeJS.ProcessEnv,
    onDispose: () => void,
  ) {
    this.ctx = ctx;
    this.session = session;
    this.onDispose = onDispose;

    const [binary, ...args] = ctx.manifest.command;
    this.child = spawn(binary!, args, {
      cwd: session.options.workspaceRoot,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      ...spawnProcessGroupOptions(),
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.currentTurn?.watchdog.touch();
      this.stdoutBuffer += chunk;
      let nlIdx = this.stdoutBuffer.indexOf("\n");
      while (nlIdx >= 0) {
        const line = this.stdoutBuffer.slice(0, nlIdx);
        this.stdoutBuffer = this.stdoutBuffer.slice(nlIdx + 1);
        this.handleLine(line);
        nlIdx = this.stdoutBuffer.indexOf("\n");
      }
    });

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrText += chunk;
      if (this.stderrText.length > 8192) {
        this.stderrText = this.stderrText.slice(-8192);
      }
      this.currentTurn?.watchdog.touch();
    });

    this.child.on("error", (err) => this.handleExit(err));
    this.child.on("close", () =>
      this.handleExit(new Error(this.stderrText.trim() || `${binary} acp exited unexpectedly`)),
    );
  }

  get isAlive(): boolean {
    return !this.closed && !this.child.killed && this.child.exitCode === null;
  }

  sendJson(obj: unknown): void {
    if (!this.closed && !this.child.stdin.destroyed && this.child.stdin.writable) {
      this.child.stdin.write(`${JSON.stringify(obj)}\n`);
    }
  }

  callRpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new Error(`ACP process is closed when calling '${method}'`));
    }
    const id = this.rpcId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer =
        timeoutMs && timeoutMs > 0
          ? setTimeout(() => {
              this.pendingCalls.delete(id);
              reject(new Error(`ACP call '${method}' timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : setTimeout(() => {}, 2 ** 30);
      timer.unref();
      this.pendingCalls.set(id, { resolve, reject, timer });
      this.sendJson({ jsonrpc: "2.0", id, method, params });
    });
  }

  beginTurn(turn: ActiveAcpTurn): void {
    this.clearIdleTimer();
    this.currentTurn = turn;
  }

  endTurn(): void {
    this.currentTurn = null;
    if (this.isAlive) {
      this.armIdleTimer();
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.ctx.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (!this.currentTurn) {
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

  private handleLine(rawLine: string): void {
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

    const turn = this.currentTurn;
    if (!turn) return;
    turn.pendingHandlers.push(this.handleTurnEvents(turn, rawLine, obj));
  }

  private async handleTurnEvents(
    turn: ActiveAcpTurn,
    rawLine: string,
    obj: Record<string, unknown>,
  ): Promise<void> {
    for (const parsed of parseCliProtocolLineEvents(rawLine)) {
      if (parsed.kind === "text_delta" && parsed.text) {
        turn.streamedAnswer += parsed.text;
        await turn.sink.emit({ type: "text.delta", turnId: turn.input.turnId, delta: parsed.text });
      } else if (parsed.kind === "thinking_delta" && parsed.text) {
        await turn.sink.emit({ type: "thinking.delta", turnId: turn.input.turnId, delta: parsed.text });
      } else if (parsed.kind === "tool_started") {
        await emitTrackedToolStarted(turn.input.turnId, parsed, turn.activeTools, turn.sink);
      } else if (parsed.kind === "tool_output_delta" && parsed.callId && parsed.text) {
        await turn.sink.emit({
          type: "tool.output_delta",
          turnId: turn.input.turnId,
          callId: parsed.callId,
          delta: parsed.text,
          ...(parsed.stream ? { stream: parsed.stream } : {}),
        });
      } else if (parsed.kind === "tool_completed") {
        await emitTrackedToolCompleted(turn.input.turnId, parsed, turn.activeTools, turn.sink);
      } else if (parsed.kind === "plan_updated" && parsed.planSteps) {
        await turn.sink.emit({
          type: "plan.updated",
          turnId: turn.input.turnId,
          steps: parsed.planSteps,
        });
      } else if (parsed.kind === "usage" && parsed.usage) {
        turn.usage = parsed.usage;
        await turn.sink.emit({ type: "usage", turnId: turn.input.turnId, usage: parsed.usage });
      } else if (parsed.kind === "permission_request") {
        const outcome = await runPermissionCheck(
          this.ctx.permissionTimeoutMs,
          this.session,
          turn.input,
          parsed,
          turn.sink,
          turn.watchdog,
        );
        const rawOptions = Array.isArray(parsed.riskDetail?.options)
          ? (parsed.riskDetail.options as Record<string, unknown>[])
          : [];
        // 优先精确匹配用户在多选项卡片中选中的 optionId
        const explicitOpt = outcome.optionId
          ? rawOptions.find((o) => String(o.optionId ?? o.id ?? "") === outcome.optionId)
          : undefined;
        const allowOpt = rawOptions.find((o) => String(o.kind ?? "").includes("allow"));
        const denyOpt = rawOptions.find((o) => String(o.kind ?? "").includes("reject"));
        const chosen = explicitOpt ?? (outcome.decision === "allow" ? allowOpt : denyOpt);
        const chosenOptionId = chosen?.optionId ?? chosen?.id;
        const resultPayload = chosenOptionId
          ? { outcome: { outcome: "selected", optionId: chosenOptionId } }
          : { outcome: { outcome: "cancelled" } };
        this.sendJson({ jsonrpc: "2.0", id: obj.id, result: resultPayload });
      } else if (parsed.kind === "question_request") {
        const qOutcome = await runQuestionCheck(
          this.ctx.permissionTimeoutMs,
          turn.input,
          parsed,
          turn.sink,
          turn.watchdog,
        );
        this.sendJson({
          jsonrpc: "2.0",
          id: obj.id,
          result:
            qOutcome.status === "answered"
              ? { outcome: "answered", answers: qOutcome.answers, ...(qOutcome.freeText ? { freeText: qOutcome.freeText } : {}) }
              : { outcome: "cancelled", answers: {} },
        });
      } else if (parsed.kind === "rate_limited") {
        turn.rateLimited = { message: parsed.text ?? "Rate limited", resetAt: parsed.resetAt ?? null };
        await turn.sink.emit({
          type: "rate_limited",
          turnId: turn.input.turnId,
          resetAt: turn.rateLimited.resetAt,
          message: turn.rateLimited.message,
        });
      }
    }
  }

  private handleExit(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    for (const [id, p] of this.pendingCalls) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pendingCalls.delete(id);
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
 * 按会话常驻的 ACP 暖进程池（每个 `NativeSessionRef` 复用一个长生命周期 ACP 子进程）。
 */
export class AcpWarmPool {
  private readonly procs = new Map<string, WarmAcpProcess>();

  acquire(
    ctx: DriverExecutionContext,
    session: ActiveSessionState,
    env: NodeJS.ProcessEnv,
  ): WarmAcpProcess {
    const existing = this.procs.get(session.ref);
    if (existing && existing.isAlive) {
      return existing;
    }
    if (existing) {
      existing.dispose();
      this.procs.delete(session.ref);
    }
    const proc = new WarmAcpProcess(ctx, session, env, () => {
      if (this.procs.get(session.ref) === proc) {
        this.procs.delete(session.ref);
      }
    });
    this.procs.set(session.ref, proc);
    session.disposeWarm = async () => {
      proc.dispose();
      this.procs.delete(session.ref);
    };
    return proc;
  }

  disposeSession(ref: string): void {
    const proc = this.procs.get(ref);
    if (proc) {
      proc.dispose();
      this.procs.delete(ref);
    }
  }

  disposeAll(): void {
    for (const proc of [...this.procs.values()]) {
      proc.dispose();
    }
    this.procs.clear();
  }
}

/**
 * 在常驻暖 ACP 连接上执行一轮对话。
 */
export async function runAcpTurn(
  ctx: DriverExecutionContext,
  pool: AcpWarmPool,
  session: ActiveSessionState,
  input: AgentTurnInput,
  contextBlocks: readonly ContextHandoffBlock[],
  sink: AgentEventSink,
): Promise<AgentTurnOutcome> {
  session.aborted = false;
  session.lastActivityAt = Date.now();
  const startedAtMs = Date.now();
  const dialect = getAcpDialect(ctx.manifest.dialectId);
  const env = buildSanitizedAgentEnv(ctx.manifest, ctx.baseEnv, session.options.account, session.options.extraEnv);

  let proc: WarmAcpProcess;
  try {
    proc = pool.acquire(ctx, session, env);
  } catch (err) {
    return {
      status: "failed",
      answerText: "",
      usage: null,
      failureReason: `Failed to spawn ${ctx.manifest.command[0]}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  session.activeChild = proc.child;

  let cancelWatchdogReject: ((err: Error) => void) | null = null;
  const watchdogPromise = new Promise<never>((_, reject) => {
    cancelWatchdogReject = reject;
  });
  // 防止 watchdogPromise 在正常完成时产生 unhandledRejection
  watchdogPromise.catch(() => {});

  const watchdog = createActivityWatchdog(ctx.silenceTimeoutMs, () => {
    cancelWatchdogReject?.(
      new Error(`ACP turn became silent for ${Math.round(ctx.silenceTimeoutMs / 1000)}s`),
    );
  });

  const activeTurn: ActiveAcpTurn = {
    input,
    sink,
    watchdog,
    activeTools: new Map(),
    pendingHandlers: [],
    streamedAnswer: "",
    usage: null,
    rateLimited: null,
  };
  proc.beginTurn(activeTurn);

  try {
    if (!proc.initialized) {
      await proc.callRpc(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "ollie", version: OLLIE_VERSION },
        },
        20_000,
      );
      proc.initialized = true;
    }

    const acpMcpServers = toAcpMcpServers(session.options.mcpServers);
    let sessionRespResult: unknown = undefined;

    if (!proc.acpSessionId) {
      if (session.nativeThreadId) {
        try {
          const loaded = await proc.callRpc(
            "session/load",
            {
              sessionId: session.nativeThreadId,
              cwd: session.options.workspaceRoot,
              mcpServers: acpMcpServers,
            },
            20_000,
          );
          proc.acpSessionId = session.nativeThreadId;
          sessionRespResult = loaded.result;
        } catch {
          const created = await proc.callRpc(
            "session/new",
            {
              cwd: session.options.workspaceRoot,
              mcpServers: acpMcpServers,
            },
            25_000,
          );
          sessionRespResult = created.result;
          proc.acpSessionId = String((created.result as Record<string, unknown> | undefined)?.sessionId ?? "");
        }
      } else {
        const created = await proc.callRpc(
          "session/new",
          {
            cwd: session.options.workspaceRoot,
            mcpServers: acpMcpServers,
          },
          25_000,
        );
        sessionRespResult = created.result;
        proc.acpSessionId = String((created.result as Record<string, unknown> | undefined)?.sessionId ?? "");
      }

      if (sessionRespResult) {
        const catalog = extractAcpConfigCatalog(sessionRespResult);
        if (catalog.modes.length > 0) {
          proc.advertisedModes = catalog.modes;
        }
        if (catalog.models.length > 0 && !proc.discoveredModelsEmitted) {
          proc.discoveredModelsEmitted = true;
          await sink.emit({
            type: "models.discovered",
            turnId: input.turnId,
            models: catalog.models,
            source: "session",
          });
        }
      }
    }

    const acpSessionId = proc.acpSessionId;
    if (!acpSessionId) {
      throw new Error(`${ctx.manifest.command[0]} acp did not return a sessionId`);
    }
    session.nativeThreadId = acpSessionId;
    await sink.emit({ type: "session.ready", turnId: input.turnId, nativeSessionRef: acpSessionId });

    // 仅在变更时热切换 model / thought_level / mode
    if (input.modelId && input.modelId !== "default" && input.modelId !== proc.appliedModel) {
      await proc
        .callRpc(
          "session/set_config_option",
          { sessionId: acpSessionId, configId: dialect.modelConfigId, value: input.modelId },
          10_000,
        )
        .catch(async () => {
          await proc
            .callRpc("session/set_model", { sessionId: acpSessionId, modelId: input.modelId }, 10_000)
            .catch(() => {});
        });
      proc.appliedModel = input.modelId;
    }

    if (input.reasoningEffort && input.reasoningEffort !== "default" && input.reasoningEffort !== proc.appliedEffort) {
      await proc
        .callRpc(
          "session/set_config_option",
          { sessionId: acpSessionId, configId: dialect.thoughtConfigId, value: input.reasoningEffort },
          10_000,
        )
        .catch(() => {});
      proc.appliedEffort = input.reasoningEffort;
    }

    const modeResolution = mapExecutionModeToAcp(
      ctx.manifest.dialectId,
      input.agentMode,
      proc.advertisedModes.length > 0 ? proc.advertisedModes : undefined,
    );
    let needPlanFallback = modeResolution.requiresPromptPlanFallback;
    if (modeResolution.nativeMode && modeResolution.nativeMode !== proc.appliedMode) {
      try {
        await proc.callRpc(
          "session/set_config_option",
          { sessionId: acpSessionId, configId: dialect.modeConfigId, value: modeResolution.nativeMode },
          10_000,
        );
        proc.appliedMode = modeResolution.nativeMode;
      } catch {
        if (modeResolution.mode === "plan") {
          needPlanFallback = true;
        }
      }
    }

    const effectiveBlocks = needPlanFallback ? [buildPlanModeFallbackBlock(), ...contextBlocks] : contextBlocks;
    const compiledPrompt = buildPromptWithContext(input, effectiveBlocks);

    session.steerCurrentTurn = async (steeringText: string) => {
      proc.sendJson({
        jsonrpc: "2.0",
        method: "session/prompt",
        params: { sessionId: acpSessionId, prompt: [{ type: "text", text: steeringText }] },
      });
    };
    session.abortCurrentTurn = async () => {
      session.aborted = true;
      proc.sendJson({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: acpSessionId },
      });
      cancelWatchdogReject?.(new Error("Turn aborted by user"));
    };

    const promptResp = await Promise.race([
      proc.callRpc(
        "session/prompt",
        {
          sessionId: acpSessionId,
          prompt: [{ type: "text", text: compiledPrompt }],
        },
        // 交由活动看门狗控制静默超时，不设硬性 180s 总时长上限
        undefined,
      ),
      watchdogPromise,
    ]);

    await Promise.allSettled(activeTurn.pendingHandlers);
    const resultObj = promptResp.result as Record<string, unknown> | undefined;
    const respUsage = extractUsageRecord(resultObj?.usage, Date.now() - startedAtMs);
    const capturedUsage = activeTurn.usage;
    const finalUsage: TokenUsage = respUsage
      ? respUsage
      : capturedUsage
        ? { ...capturedUsage, durationMs: Date.now() - startedAtMs }
        : {
            inputTokens: Math.ceil(compiledPrompt.length / 4),
            cachedInputTokens: 0,
            outputTokens: Math.ceil(activeTurn.streamedAnswer.length / 4),
            contextWindow: null,
            durationMs: Date.now() - startedAtMs,
          };

    if (activeTurn.rateLimited !== null) {
      return {
        status: "rate_limited",
        answerText: activeTurn.streamedAnswer.trim(),
        usage: finalUsage,
        failureReason: activeTurn.rateLimited.message,
        rateLimitResetAt: activeTurn.rateLimited.resetAt,
      };
    }

    return { status: "completed", answerText: activeTurn.streamedAnswer.trim(), usage: finalUsage, failureReason: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (session.aborted) {
      return {
        status: "cancelled",
        answerText: activeTurn.streamedAnswer.trim(),
        usage: activeTurn.usage,
        failureReason: "Turn aborted by user",
      };
    }
    if (/429|rate[_ ]?limit|usage limit/i.test(msg)) {
      return {
        status: "rate_limited",
        answerText: activeTurn.streamedAnswer.trim(),
        usage: activeTurn.usage,
        failureReason: msg,
        rateLimitResetAt: null,
      };
    }
    // 发生静默超时或协议错误时主动回收异常暖进程，防止下次命中坏状态
    if (/silent|timed out/i.test(msg)) {
      proc.dispose();
    }
    return {
      status: "failed",
      answerText: activeTurn.streamedAnswer.trim(),
      usage: activeTurn.usage,
      failureReason: msg,
    };
  } finally {
    watchdog.stop();
    proc.endTurn();
    session.steerCurrentTurn = undefined;
    session.abortCurrentTurn = undefined;
    session.lastActivityAt = Date.now();
  }
}
