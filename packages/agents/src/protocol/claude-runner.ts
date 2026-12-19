/**
 * @module @ollie/agents/protocol/claude-runner
 *
 * Claude Code CLI（`claude -p --input-format stream-json --output-format stream-json --verbose`）
 * 双向常驻暖会话执行器、参数构造器与受控 MCP 配置注入模块。
 *
 * 协议要点：
 * 1. 自动启用 `--include-partial-messages` + `--input-format stream-json` 实现双向实时流式交互；
 * 2. 通过 `ClaudeWarmPool` 在同会话多轮对话间保持子进程常驻（跳过重复冷启动与插件重加载），
 *    仅在模型/附件目录变更或进程退出时自动以 `--resume <session_id>` 优雅重建；
 * 3. 将 Ollie 统一 4 档执行模式映射为 Claude `--permission-mode`（或热发 `set_permission_mode`）；
 * 4. 当宿主机提供受控 `mcpServers` 时，动态写入 `0o600` 临时 `--mcp-config` 并在销毁时安全清理；
 * 5. 支持 Fail-Closed `can_use_tool` 权限审批与 `AskUserQuestion` 结构化提问。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentEventSink,
  AgentMcpServerConfig,
  AgentPermissionOutcome,
  AgentTurnInput,
  AgentTurnOutcome,
  ContextHandoffBlock,
} from "@ollie/agent-sdk";
import { normalizeAgentExecutionMode, type TokenUsage } from "@ollie/contracts";
import { buildPromptWithContext, buildSanitizedAgentEnv, collectAttachmentDirs } from "../env.ts";
import { parseCliProtocolLineEvents } from "./normalizer.ts";
import {
  createActivityWatchdog,
  emitTrackedToolCompleted,
  emitTrackedToolStarted,
  runPermissionCheck,
  runQuestionCheck,
  spawnProcessGroupOptions,
  terminateProcessTree,
  type ActiveSessionState,
  type ActivityWatchdog,
  type DriverExecutionContext,
  type ParsedProtocolEvent,
  type TrackedToolCall,
} from "./shared.ts";

/** Claude Code CLI `--effort` 参数合法取值集合 */
const CLAUDE_REASONING_EFFORTS = new Set<string>(["low", "medium", "high", "xhigh", "max"]);

/** 将统一 4 档工作模式（及兼容别名）归一化为 Claude Code CLI `--permission-mode` 允许的值 */
export function normalizeClaudePermissionMode(agentMode: string | undefined): string | null {
  if (!agentMode || agentMode === "default" || agentMode === "supervised") return null;
  if (agentMode === "dontAsk" || agentMode === "manual") return agentMode;
  const unified = normalizeAgentExecutionMode(agentMode, "supervised");
  if (unified === "accept_edits") return "acceptEdits";
  if (unified === "plan") return "plan";
  if (unified === "auto") return "auto";
  return null;
}

/**
 * 构建确定性的 Claude Code CLI 启动参数数组（不含二进制路径本身）。
 */
export function buildClaudeSpawnArgs(
  manifestCommand: readonly string[],
  nativeSessionId: string | null,
  input: AgentTurnInput,
  options?: { bidirectionalStream?: boolean; mcpConfigPath?: string },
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
  if (options?.mcpConfigPath) {
    args.push("--mcp-config", options.mcpConfigPath);
  }
  for (const dir of collectAttachmentDirs(input.attachments)) {
    args.push("--add-dir", dir);
  }
  return args;
}

/**
 * 将宿主机 Fail-Closed 审批结论编码为 Claude Code `stream-json` 双向响应帧。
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

async function writeManagedMcpConfig(servers?: readonly AgentMcpServerConfig[]): Promise<string | null> {
  if (!servers || servers.length === 0) return null;
  const mcpServers: Record<string, unknown> = {};
  for (const srv of servers) {
    if (srv.transport === "http") {
      mcpServers[srv.name] = {
        type: "http",
        url: srv.url,
        ...(srv.headers ? { headers: srv.headers } : {}),
      };
    } else {
      mcpServers[srv.name] = {
        type: "stdio",
        command: srv.command,
        args: [...srv.args],
        ...(srv.env ? { env: srv.env } : {}),
      };
    }
  }
  const filePath = join(tmpdir(), `ollie-claude-mcp-${randomUUID().slice(0, 12)}.json`);
  await writeFile(filePath, JSON.stringify({ mcpServers }, null, 2), { encoding: "utf8", mode: 0o600 });
  return filePath;
}

interface ActiveClaudeTurn {
  readonly input: AgentTurnInput;
  readonly compiledPrompt: string;
  readonly startedAtMs: number;
  readonly sink: AgentEventSink;
  readonly watchdog: ActivityWatchdog;
  readonly activeTools: Map<string, TrackedToolCall>;
  readonly pendingHandlers: Promise<void>[];
  receivedOutput: boolean;
  streamedAnswer: string;
  finalAnswer: string | null;
  usage: TokenUsage | null;
  rateLimited: { message: string; resetAt: string | null } | null;
  protocolError: string | null;
  receivedPartialTextInStep: boolean;
  receivedPartialThinkingInStep: boolean;
  inFlightInteractive: number;
  sawTerminal: boolean;
  settled: boolean;
  resolveTurn: (outcome: AgentTurnOutcome & { readonly retryOnFreshWarm?: boolean }) => void;
}

class WarmClaudeProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly signature: string;
  private readonly ctx: DriverExecutionContext;
  private readonly session: ActiveSessionState;
  private readonly mcpConfigPath: string | null;
  private readonly onDispose: () => void;
  private stdoutBuffer = "";
  private stderrText = "";
  private closed = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private currentTurn: ActiveClaudeTurn | null = null;
  private isCurrentTurnOnReused = false;
  appliedPermMode: string | null;

  constructor(
    ctx: DriverExecutionContext,
    session: ActiveSessionState,
    args: string[],
    env: NodeJS.ProcessEnv,
    signature: string,
    appliedPermMode: string | null,
    mcpConfigPath: string | null,
    onDispose: () => void,
  ) {
    this.ctx = ctx;
    this.session = session;
    this.signature = signature;
    this.appliedPermMode = appliedPermMode;
    this.mcpConfigPath = mcpConfigPath;
    this.onDispose = onDispose;

    const binary = ctx.manifest.command[0]!;
    this.child = spawn(binary, args, {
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
      this.currentTurn?.watchdog.touch();
    });

    this.child.on("error", (err) => this.handleExit(null, err));
    this.child.on("close", (code) => this.handleExit(code, null));
  }

  get isAlive(): boolean {
    return !this.closed && !this.child.killed && this.child.exitCode === null && !this.child.stdin.destroyed;
  }

  sendFrame(frame: unknown): void {
    if (!this.closed && !this.child.stdin.destroyed && this.child.stdin.writable) {
      try {
        this.child.stdin.write(`${JSON.stringify(frame)}\n`);
      } catch {
        // 子进程可能已退出
      }
    }
  }

  runTurn(
    input: AgentTurnInput,
    compiledPrompt: string,
    sink: AgentEventSink,
    isReusedProcess = false,
  ): Promise<AgentTurnOutcome & { readonly retryOnFreshWarm?: boolean }> {
    this.clearIdleTimer();
    const startedAtMs = Date.now();
    this.stderrText = "";
    this.isCurrentTurnOnReused = isReusedProcess;

    return new Promise<AgentTurnOutcome & { readonly retryOnFreshWarm?: boolean }>((resolveTurn) => {
      const watchdog = createActivityWatchdog(this.ctx.silenceTimeoutMs, () => {
        if (this.currentTurn && !this.currentTurn.settled) {
          this.settleCurrentTurn({
            status: "failed",
            answerText: (this.currentTurn.finalAnswer ?? this.currentTurn.streamedAnswer).trim(),
            usage: this.currentTurn.usage,
            failureReason: `Claude turn became silent for ${Math.round(this.ctx.silenceTimeoutMs / 1000)}s`,
          });
          this.dispose();
        }
      });

      const turn: ActiveClaudeTurn = {
        input,
        compiledPrompt,
        startedAtMs,
        sink,
        watchdog,
        activeTools: new Map(),
        pendingHandlers: [],
        receivedOutput: false,
        streamedAnswer: "",
        finalAnswer: null,
        usage: null,
        rateLimited: null,
        protocolError: null,
        receivedPartialTextInStep: false,
        receivedPartialThinkingInStep: false,
        inFlightInteractive: 0,
        sawTerminal: false,
        settled: false,
        resolveTurn,
      };
      this.currentTurn = turn;

      // 若同一常驻进程上执行模式发生切换，先下发 set_permission_mode 控制帧
      const nextPermMode = normalizeClaudePermissionMode(input.agentMode);
      if (nextPermMode !== this.appliedPermMode) {
        this.appliedPermMode = nextPermMode;
        this.sendFrame({
          type: "control_request",
          request_id: `ollie-mode-${randomUUID().slice(0, 8)}`,
          request: {
            subtype: "set_permission_mode",
            mode: nextPermMode ?? "default",
          },
        });
      }

      this.sendFrame({
        type: "user",
        message: { role: "user", content: compiledPrompt },
      });
    });
  }

  private settleCurrentTurn(outcome: AgentTurnOutcome & { readonly retryOnFreshWarm?: boolean }): void {
    const turn = this.currentTurn;
    if (!turn || turn.settled) return;
    turn.settled = true;
    turn.watchdog.stop();
    this.currentTurn = null;
    if (this.isAlive) {
      this.armIdleTimer();
    }
    turn.resolveTurn(outcome);
  }

  private maybeFinalizeTurn(turn: ActiveClaudeTurn): void {
    if (turn.settled || !turn.sawTerminal || turn.inFlightInteractive > 0) return;
    const finalize = async () => {
      await Promise.allSettled(turn.pendingHandlers);
      if (turn.settled) return;
      if (this.session.aborted) {
        this.settleCurrentTurn({
          status: "cancelled",
          answerText: (turn.finalAnswer ?? turn.streamedAnswer).trim(),
          usage: turn.usage,
          failureReason: "Turn aborted by user",
        });
        return;
      }
      if (turn.rateLimited) {
        this.settleCurrentTurn({
          status: "rate_limited",
          answerText: (turn.finalAnswer ?? turn.streamedAnswer).trim(),
          usage: turn.usage,
          failureReason: turn.rateLimited.message,
          rateLimitResetAt: turn.rateLimited.resetAt,
        });
        return;
      }
      if (turn.protocolError) {
        this.settleCurrentTurn({
          status: "failed",
          answerText: (turn.finalAnswer ?? turn.streamedAnswer).trim(),
          usage: turn.usage,
          failureReason: turn.protocolError,
        });
        return;
      }
      const answerText = (turn.finalAnswer || turn.streamedAnswer).trim();
      const resolvedUsage: TokenUsage = turn.usage
        ? { ...turn.usage, durationMs: turn.usage.durationMs || Date.now() - turn.startedAtMs }
        : {
            inputTokens: Math.ceil(turn.compiledPrompt.length / 4),
            cachedInputTokens: 0,
            outputTokens: Math.ceil(answerText.length / 4),
            contextWindow: null,
            durationMs: Date.now() - turn.startedAtMs,
          };
      this.settleCurrentTurn({
        status: "completed",
        answerText,
        usage: resolvedUsage,
        failureReason: null,
      });
    };
    void finalize();
  }

  private dispatchLine(rawLine: string): void {
    const turn = this.currentTurn;
    if (!turn || turn.settled) return;
    if (rawLine.trim()) {
      turn.receivedOutput = true;
    }
    const p = this.handleTurnLine(turn, rawLine);
    turn.pendingHandlers.push(p);
  }

  private async handleTurnLine(turn: ActiveClaudeTurn, rawLine: string): Promise<void> {
    const events = parseCliProtocolLineEvents(rawLine);
    let sawSnapshotAssistant = false;
    for (const parsed of events) {
      switch (parsed.kind) {
        case "session_ready":
          if (parsed.sessionRef) {
            this.session.nativeThreadId = parsed.sessionRef;
            await turn.sink.emit({
              type: "session.ready",
              turnId: turn.input.turnId,
              nativeSessionRef: parsed.sessionRef,
            });
          }
          break;
        case "text_delta":
          if (parsed.text) {
            if (parsed.isMessageSnapshot) {
              sawSnapshotAssistant = true;
              if (turn.receivedPartialTextInStep) break;
            } else {
              turn.receivedPartialTextInStep = true;
            }
            turn.streamedAnswer += parsed.text;
            await turn.sink.emit({ type: "text.delta", turnId: turn.input.turnId, delta: parsed.text });
          }
          break;
        case "thinking_delta":
          if (parsed.text) {
            if (parsed.isMessageSnapshot) {
              sawSnapshotAssistant = true;
              if (turn.receivedPartialThinkingInStep) break;
            } else {
              turn.receivedPartialThinkingInStep = true;
            }
            await turn.sink.emit({ type: "thinking.delta", turnId: turn.input.turnId, delta: parsed.text });
          }
          break;
        case "tool_started":
          await emitTrackedToolStarted(turn.input.turnId, parsed, turn.activeTools, turn.sink);
          break;
        case "tool_output_delta":
          if (parsed.callId && parsed.text) {
            await turn.sink.emit({
              type: "tool.output_delta",
              turnId: turn.input.turnId,
              callId: parsed.callId,
              delta: parsed.text,
              ...(parsed.stream ? { stream: parsed.stream } : {}),
            });
          }
          break;
        case "tool_completed":
          turn.receivedPartialTextInStep = false;
          turn.receivedPartialThinkingInStep = false;
          await emitTrackedToolCompleted(turn.input.turnId, parsed, turn.activeTools, turn.sink);
          break;
        case "plan_updated":
          if (parsed.planSteps) {
            await turn.sink.emit({
              type: "plan.updated",
              turnId: turn.input.turnId,
              steps: parsed.planSteps,
            });
          }
          break;
        case "usage":
          if (parsed.usage) {
            turn.usage = parsed.usage;
            await turn.sink.emit({ type: "usage", turnId: turn.input.turnId, usage: parsed.usage });
          }
          break;
        case "permission_request": {
          turn.inFlightInteractive += 1;
          try {
            const outcome = await runPermissionCheck(
              this.ctx.permissionTimeoutMs,
              this.session,
              turn.input,
              parsed,
              turn.sink,
              turn.watchdog,
            );
            this.sendFrame(formatClaudePermissionResponse(parsed, outcome));
          } finally {
            turn.inFlightInteractive -= 1;
            this.maybeFinalizeTurn(turn);
          }
          break;
        }
        case "question_request": {
          turn.inFlightInteractive += 1;
          try {
            const qOutcome = await runQuestionCheck(
              this.ctx.permissionTimeoutMs,
              turn.input,
              parsed,
              turn.sink,
              turn.watchdog,
            );
            const rawInput = parsed.riskDetail?.input;
            const origInput =
              rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
                ? (rawInput as Record<string, unknown>)
                : {};
            const flatAnswers: Record<string, string> = {};
            for (const [k, vals] of Object.entries(qOutcome.answers)) {
              flatAnswers[k] = vals.join(", ");
            }
            if (qOutcome.freeText) {
              flatAnswers._notes = qOutcome.freeText;
            }
            this.sendFrame({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: parsed.permissionId ?? "",
                response:
                  qOutcome.status === "answered"
                    ? { behavior: "allow", updatedInput: { ...origInput, answers: flatAnswers } }
                    : { behavior: "deny", message: "Question cancelled by user" },
              },
            });
          } finally {
            turn.inFlightInteractive -= 1;
            this.maybeFinalizeTurn(turn);
          }
          break;
        }
        case "rate_limited":
          turn.rateLimited = { message: parsed.text ?? "Rate limited (429)", resetAt: parsed.resetAt ?? null };
          await turn.sink.emit({
            type: "rate_limited",
            turnId: turn.input.turnId,
            resetAt: turn.rateLimited.resetAt,
            message: turn.rateLimited.message,
          });
          turn.sawTerminal = true;
          this.maybeFinalizeTurn(turn);
          break;
        case "final_answer":
          if (parsed.sessionRef && !this.session.nativeThreadId) {
            this.session.nativeThreadId = parsed.sessionRef;
            await turn.sink.emit({
              type: "session.ready",
              turnId: turn.input.turnId,
              nativeSessionRef: parsed.sessionRef,
            });
          }
          if (parsed.text) turn.finalAnswer = parsed.text;
          if (parsed.usage) {
            turn.usage = parsed.usage;
            await turn.sink.emit({ type: "usage", turnId: turn.input.turnId, usage: parsed.usage });
          }
          turn.sawTerminal = true;
          this.maybeFinalizeTurn(turn);
          break;
        case "error":
          turn.protocolError = parsed.text ?? "Claude protocol error";
          turn.sawTerminal = true;
          this.maybeFinalizeTurn(turn);
          break;
        default:
          break;
      }
    }
    if (sawSnapshotAssistant) {
      turn.receivedPartialTextInStep = false;
      turn.receivedPartialThinkingInStep = false;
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

  private handleExit(code: number | null, spawnErr: Error | null): void {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    if (this.stdoutBuffer.trim()) {
      this.dispatchLine(this.stdoutBuffer);
      this.stdoutBuffer = "";
    }
    const turn = this.currentTurn;
    if (turn && !turn.settled) {
      void Promise.allSettled(turn.pendingHandlers).then(() => {
        if (turn.settled) return;
        if (!this.session.aborted && this.isCurrentTurnOnReused && !turn.receivedOutput) {
          this.settleCurrentTurn({
            status: "failed",
            answerText: "",
            usage: null,
            failureReason: "Warm Claude process exited before receiving turn",
            retryOnFreshWarm: true,
          });
          return;
        }
        if (this.session.aborted) {
          this.settleCurrentTurn({
            status: "cancelled",
            answerText: (turn.finalAnswer ?? turn.streamedAnswer).trim(),
            usage: turn.usage,
            failureReason: "Turn aborted by user",
          });
          return;
        }
        if (spawnErr) {
          this.settleCurrentTurn({
            status: "failed",
            answerText: "",
            usage: null,
            failureReason: `CLI executable '${this.ctx.manifest.command[0]}' failed to start: ${spawnErr.message}`,
          });
          return;
        }
        if (turn.rateLimited) {
          this.settleCurrentTurn({
            status: "rate_limited",
            answerText: (turn.finalAnswer ?? turn.streamedAnswer).trim(),
            usage: turn.usage,
            failureReason: turn.rateLimited.message,
            rateLimitResetAt: turn.rateLimited.resetAt,
          });
          return;
        }
        if (/429|rate[_ ]?limit|usage limit/i.test(this.stderrText)) {
          this.settleCurrentTurn({
            status: "rate_limited",
            answerText: (turn.finalAnswer ?? turn.streamedAnswer).trim(),
            usage: turn.usage,
            failureReason: this.stderrText.trim() || "Rate limit detected on stderr",
            rateLimitResetAt: null,
          });
          return;
        }
        if (turn.protocolError) {
          this.settleCurrentTurn({
            status: "failed",
            answerText: (turn.finalAnswer ?? turn.streamedAnswer).trim(),
            usage: turn.usage,
            failureReason: turn.protocolError,
          });
          return;
        }
        if (code !== 0 && code !== null) {
          this.settleCurrentTurn({
            status: "failed",
            answerText: (turn.finalAnswer ?? turn.streamedAnswer).trim(),
            usage: turn.usage,
            failureReason: this.stderrText.trim() || `CLI process exited with code ${code}`,
          });
          return;
        }
        const answerText = (turn.finalAnswer || turn.streamedAnswer).trim();
        const resolvedUsage: TokenUsage = turn.usage
          ? { ...turn.usage, durationMs: turn.usage.durationMs || Date.now() - turn.startedAtMs }
          : {
              inputTokens: Math.ceil(turn.compiledPrompt.length / 4),
              cachedInputTokens: 0,
              outputTokens: Math.ceil(answerText.length / 4),
              contextWindow: null,
              durationMs: Date.now() - turn.startedAtMs,
            };
        this.settleCurrentTurn({
          status: "completed",
          answerText,
          usage: resolvedUsage,
          failureReason: null,
        });
      });
    }
    this.cleanupMcpConfig();
    this.onDispose();
  }

  private cleanupMcpConfig(): void {
    if (this.mcpConfigPath) {
      void unlink(this.mcpConfigPath).catch(() => {});
    }
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    terminateProcessTree(this.child);
    this.cleanupMcpConfig();
    this.onDispose();
  }
}

/**
 * Claude Code 双向流式暖会话池（每个 `NativeSessionRef` 复用一个常驻进程）。
 */
export class ClaudeWarmPool {
  private readonly procs = new Map<string, WarmClaudeProcess>();

  async acquire(
    ctx: DriverExecutionContext,
    session: ActiveSessionState,
    input: AgentTurnInput,
  ): Promise<{ proc: WarmClaudeProcess; reused: boolean }> {
    const attachmentDirs = collectAttachmentDirs(input.attachments).sort();
    const mcpKey = JSON.stringify(session.options.mcpServers ?? []);
    const signature = JSON.stringify({
      modelId: input.modelId || "default",
      effort: input.reasoningEffort || "",
      accountId: session.options.account?.accountId ?? "",
      attachmentDirs,
      mcpKey,
    });

    const existing = this.procs.get(session.ref);
    if (existing && existing.isAlive && existing.signature === signature) {
      return { proc: existing, reused: true };
    }
    if (existing) {
      existing.dispose();
      this.procs.delete(session.ref);
    }

    const mcpConfigPath = await writeManagedMcpConfig(session.options.mcpServers);
    const args = buildClaudeSpawnArgs(ctx.manifest.command, session.nativeThreadId, input, {
      bidirectionalStream: true,
      ...(mcpConfigPath ? { mcpConfigPath } : {}),
    });
    const env = buildSanitizedAgentEnv(ctx.manifest, ctx.baseEnv, session.options.account, session.options.extraEnv);
    const appliedPermMode = normalizeClaudePermissionMode(input.agentMode);

    const proc = new WarmClaudeProcess(ctx, session, args, env, signature, appliedPermMode, mcpConfigPath, () => {
      if (this.procs.get(session.ref) === proc) {
        this.procs.delete(session.ref);
      }
    });
    this.procs.set(session.ref, proc);
    session.disposeWarm = async () => {
      proc.dispose();
      this.procs.delete(session.ref);
    };
    return { proc, reused: false };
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
 * 执行一轮 Claude Code CLI 双向常驻 `stream-json` 对话（含 Fail-Closed 审批与结构化提问）。
 */
export async function runClaudeCodeTurn(
  ctx: DriverExecutionContext,
  pool: ClaudeWarmPool,
  session: ActiveSessionState,
  input: AgentTurnInput,
  contextBlocks: readonly ContextHandoffBlock[],
  sink: AgentEventSink,
): Promise<AgentTurnOutcome> {
  session.aborted = false;
  session.lastActivityAt = Date.now();
  const compiledPrompt = buildPromptWithContext(input, contextBlocks);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let acquired: { proc: WarmClaudeProcess; reused: boolean };
    try {
      acquired = await pool.acquire(ctx, session, input);
    } catch (err) {
      return {
        status: "failed",
        answerText: "",
        usage: null,
        failureReason: `Failed to spawn ${ctx.manifest.command[0]}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const { proc, reused } = acquired;
    session.activeChild = proc.child;
    session.abortCurrentTurn = async () => {
      session.aborted = true;
      proc.dispose();
    };

    try {
      const res = await proc.runTurn(input, compiledPrompt, sink, reused);
      if (res.retryOnFreshWarm && attempt === 0) {
        pool.disposeSession(session.ref);
        continue;
      }
      return {
        status: res.status,
        answerText: res.answerText,
        usage: res.usage,
        failureReason: res.failureReason,
        ...(res.rateLimitResetAt !== undefined ? { rateLimitResetAt: res.rateLimitResetAt } : {}),
      };
    } finally {
      session.abortCurrentTurn = undefined;
      session.lastActivityAt = Date.now();
    }
  }

  return {
    status: "failed",
    answerText: "",
    usage: null,
    failureReason: "Warm Claude process exited unexpectedly",
  };
}
