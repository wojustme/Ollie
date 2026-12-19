import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, constants, mkdir } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import {
  validateAgentDriver,
  type AgentDriver,
  type AgentEventSink,
  type AgentManifest,
  type AgentModeDescriptor,
  type AgentModelDescriptor,
  type AgentPermissionOutcome,
  type AgentSessionOptions,
  type AgentTurnInput,
  type AgentTurnOutcome,
  type ContextHandoffBlock,
  type NativeSessionRef,
} from "@ollie/agent-sdk";
import type { AgentAccountRecord, AgentId, BuiltinAgentId, TokenUsage } from "@ollie/contracts";

const execFileAsync = promisify(execFile);

export const BUILTIN_AGENT_MODELS: Readonly<Record<BuiltinAgentId, readonly AgentModelDescriptor[]>> = {
  codex: [
    {
      id: "gpt-6.3-astra",
      displayName: "GPT-6.3-Astra",
      contextWindow: 400_000,
      isDefault: true,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
      defaultReasoningEffort: "medium",
    },
    {
      id: "gpt-6.2-astra",
      displayName: "GPT-6.2-Astra",
      contextWindow: 400_000,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
    },
    {
      id: "gpt-6.2-sol",
      displayName: "GPT-6.2-Sol",
      contextWindow: 256_000,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
    },
    {
      id: "gpt-6.1-terra",
      displayName: "GPT-6.1 Terra",
      contextWindow: 256_000,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
    },
    {
      id: "gpt-6.1-sol",
      displayName: "GPT-6.1-Sol",
      contextWindow: 256_000,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
    },
    {
      id: "gpt-6-astra",
      displayName: "GPT-6-Astra",
      contextWindow: 256_000,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "medium",
    },
    {
      id: "gpt-6-sol",
      displayName: "GPT-6-Sol",
      contextWindow: 256_000,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "medium",
    },
    {
      id: "gpt-6-luna",
      displayName: "GPT-6-Luna",
      contextWindow: 256_000,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      defaultReasoningEffort: "medium",
    },
    {
      id: "gpt-5.6-luna",
      displayName: "GPT-5.6-Luna",
      contextWindow: 256_000,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      defaultReasoningEffort: "medium",
    },
  ],
  antigravity: [
    {
      id: "gemini-4-neon",
      displayName: "Gemini Neon",
      contextWindow: 1_048_576,
      isDefault: true,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
      defaultReasoningEffort: "high",
    },
    {
      id: "gemini-4-carbon",
      displayName: "Gemini Carbon",
      contextWindow: 1_048_576,
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "high",
    },
    {
      id: "gemini-helium",
      displayName: "Gemini Helium",
      contextWindow: 1_048_576,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
      defaultReasoningEffort: "high",
    },
    {
      id: "gemini-4-hydrogen",
      displayName: "Gemini Hydrogen",
      contextWindow: 1_048_576,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
      defaultReasoningEffort: "medium",
    },
    {
      id: "gemini-pro-orchestrator-neon",
      displayName: "Orchestrator (Neon)",
      contextWindow: 1_048_576,
    },
    {
      id: "gemini-pro-orchestrator",
      displayName: "Orchestrator (Carbon)",
      contextWindow: 1_048_576,
    },
    {
      id: "claude-opus-5-5",
      displayName: "Claude Opus 5.5",
      contextWindow: 200_000,
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "high",
    },
    {
      id: "claude-sonnet-5-5",
      displayName: "Claude Sonnet 5.5",
      contextWindow: 200_000,
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "high",
    },
  ],
};

export const BUILTIN_AGENT_MODES: Readonly<Record<BuiltinAgentId, readonly AgentModeDescriptor[]>> = {
  codex: [
    { id: "default", displayName: "Default", description: "Ask before edits/commands per policy", isDefault: true },
    { id: "plan", displayName: "Plan", description: "Research and outline before editing" },
  ],
  antigravity: [
    { id: "default", displayName: "Default", description: "Ask before edits and commands", isDefault: true },
    { id: "accept-edits", displayName: "Accept edits", description: "Auto-approve workspace file edits" },
    { id: "auto", displayName: "Auto", description: "Auto-approve edits and safe commands" },
    { id: "plan", displayName: "Plan", description: "Plan carefully before executing" },
  ],
};

/**
 * Constructs a strictly allowlisted environment for a child CLI process.
 * Prevents leaking daemon secrets (e.g. IM AppSecrets or unrelated provider keys)
 * and isolates BYOS subscription config directories per account.
 */
export function buildSanitizedAgentEnv(
  manifest: AgentManifest,
  baseEnv: NodeJS.ProcessEnv = process.env,
  account?: AgentAccountRecord,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const key of manifest.envAllowlist) {
    const val = baseEnv[key];
    if (val !== undefined) {
      sanitized[key] = val;
    }
  }
  if (account?.isolatedHomePath) {
    for (const homeKey of manifest.accountHomeEnvKeys) {
      sanitized[homeKey] = account.isolatedHomePath;
    }
  }
  return sanitized;
}

/**
 * Compiles Dual-Mode Context handoff blocks and current turn prompt into a single
 * deterministic prompt payload for prompt-injection CLI agents.
 */
export function buildPromptWithContext(
  input: AgentTurnInput,
  contextBlocks: readonly ContextHandoffBlock[],
): string {
  const sections: string[] = [];
  for (const block of contextBlocks) {
    if (!block.content.trim()) continue;
    sections.push(`<ollie_context kind="${block.kind}" id="${block.blockId}">\n${block.content.trim()}\n</ollie_context>`);
  }
  if (input.attachments && input.attachments.length > 0) {
    const list = input.attachments
      .map((a) => `- ${a.name} (${a.mime}): ${a.mountedPath}`)
      .join("\n");
    sections.push(`<ollie_attachments>\n${list}\n</ollie_attachments>`);
  }
  sections.push(input.promptText);
  return sections.join("\n\n");
}

export interface ParsedProtocolEvent {
  readonly kind:
    | "session_ready"
    | "text_delta"
    | "thinking_delta"
    | "tool_started"
    | "tool_completed"
    | "permission_request"
    | "rate_limited"
    | "usage"
    | "final_answer"
    | "error"
    | "ignore";
  readonly sessionRef?: string;
  readonly text?: string;
  readonly callId?: string;
  readonly toolName?: string;
  readonly summary?: string;
  readonly filesRead?: string[];
  readonly filesChanged?: string[];
  readonly commandRun?: { command: string; exitCode: number };
  readonly permissionId?: string;
  readonly riskDetail?: Record<string, unknown>;
  readonly resetAt?: string | null;
  readonly usage?: TokenUsage;
}

function extractAcpUsage(raw: unknown): TokenUsage | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const u = raw as Record<string, unknown>;
  const inputTokens = Number(u.inputTokens ?? u.input_tokens ?? 0);
  const cachedInputTokens = Number(u.cachedReadTokens ?? u.cached_input_tokens ?? u.cache_read_input_tokens ?? 0);
  const outputTokens = Number(u.outputTokens ?? u.output_tokens ?? 0);
  if (!Number.isFinite(inputTokens) && !Number.isFinite(outputTokens)) return undefined;
  return {
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
    cachedInputTokens: Number.isFinite(cachedInputTokens) ? cachedInputTokens : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
    contextWindow: typeof u.size === "number" ? u.size : null,
    durationMs: 0,
  };
}

/**
 * Normalizes a single NDJSON line from Codex app-server JSON-RPC, Antigravity ACP v1,
 * or Claude stream-json into a unified ParsedProtocolEvent.
 */
export function parseCliProtocolLine(line: string): ParsedProtocolEvent {
  const trimmed = line.trim();
  if (!trimmed) {
    return { kind: "ignore" };
  }

  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { kind: "text_delta", text: `${line}\n` };
    }
    obj = parsed as Record<string, unknown>;
  } catch {
    return { kind: "text_delta", text: `${line}\n` };
  }

  // 1. JSON-RPC / ACP notifications and requests (`method` + `params`)
  if (typeof obj.method === "string") {
    const method = obj.method;
    const params = (typeof obj.params === "object" && obj.params !== null
      ? obj.params
      : {}) as Record<string, unknown>;

    if (method === "session/ready" || method === "thread/started") {
      const threadObj = params.thread as Record<string, unknown> | undefined;
      const ref = String(params.sessionId ?? params.threadId ?? threadObj?.id ?? params.id ?? "");
      return ref ? { kind: "session_ready", sessionRef: ref } : { kind: "ignore" };
    }

    // ACP v1 `session/update` envelope
    if (method === "session/update") {
      const update = params.update as Record<string, unknown> | undefined;
      if (update && typeof update.sessionUpdate === "string") {
        const su = update.sessionUpdate;
        if (su === "agent_message_chunk") {
          const content = update.content as Record<string, unknown> | undefined;
          const text = typeof content?.text === "string" ? content.text : "";
          return text ? { kind: "text_delta", text } : { kind: "ignore" };
        }
        if (su === "agent_thought_chunk" || su === "thought_chunk") {
          const content = update.content as Record<string, unknown> | undefined;
          const text = typeof content?.text === "string" ? content.text : "";
          return text ? { kind: "thinking_delta", text } : { kind: "ignore" };
        }
        if (su === "tool_call") {
          return {
            kind: "tool_started",
            callId: String(update.toolCallId ?? randomUUID()),
            toolName: String(update.kind ?? update.title ?? "tool"),
            summary: String(update.title ?? ""),
          };
        }
        if (su === "tool_call_update") {
          const status = String(update.status ?? "");
          if (status === "completed" || status === "failed") {
            return {
              kind: "tool_completed",
              callId: String(update.toolCallId ?? randomUUID()),
              toolName: String(update.kind ?? update.title ?? "tool"),
            };
          }
          return { kind: "ignore" };
        }
        if (su === "usage_update") {
          const meta = update._meta as { antigravity?: { turnUsage?: unknown } } | undefined;
          const usage = extractAcpUsage(meta?.antigravity?.turnUsage);
          return usage ? { kind: "usage", usage } : { kind: "ignore" };
        }
        return { kind: "ignore" };
      }

      const delta = String(params.delta ?? params.text ?? "");
      return delta ? { kind: "text_delta", text: delta } : { kind: "ignore" };
    }

    if (method === "item/agentMessage/delta" || method === "text/delta") {
      const delta = String(params.delta ?? params.text ?? "");
      return delta ? { kind: "text_delta", text: delta } : { kind: "ignore" };
    }
    if (
      method === "item/reasoning/delta" ||
      method === "item/reasoning/summaryTextDelta" ||
      method === "thinking/delta"
    ) {
      const delta = String(params.delta ?? params.text ?? "");
      return delta ? { kind: "thinking_delta", text: delta } : { kind: "ignore" };
    }
    if (method === "item/started" || method === "tool/started") {
      const item = params.item as Record<string, unknown> | undefined;
      if (item && item.type === "userMessage") return { kind: "ignore" };
      return {
        kind: "tool_started",
        callId: String(params.callId ?? item?.id ?? params.id ?? randomUUID()),
        toolName: String(params.toolName ?? item?.type ?? params.name ?? "tool"),
        summary: String(params.summary ?? item?.command ?? params.command ?? ""),
      };
    }
    if (method === "item/completed" || method === "tool/completed") {
      const item = params.item as Record<string, unknown> | undefined;
      if (item && item.type === "userMessage") return { kind: "ignore" };
      if (item && item.type === "agentMessage") {
        const content = Array.isArray(item.content) ? item.content : [];
        const text = content
          .map((c) => (typeof c === "object" && c !== null && (c as Record<string, unknown>).type === "text" ? String((c as Record<string, unknown>).text ?? "") : ""))
          .join("");
        const directText = typeof item.text === "string" ? item.text : text;
        return directText ? { kind: "final_answer", text: directText } : { kind: "ignore" };
      }
      const cmdObj = params.commandRun as { command?: unknown; exitCode?: unknown } | undefined;
      const itemCommand = typeof item?.command === "string" ? item.command : undefined;
      return {
        kind: "tool_completed",
        callId: String(params.callId ?? item?.id ?? params.id ?? randomUUID()),
        toolName: String(params.toolName ?? item?.type ?? params.name ?? "tool"),
        ...(Array.isArray(params.filesRead) ? { filesRead: params.filesRead.map(String) } : {}),
        ...(Array.isArray(params.filesChanged) ? { filesChanged: params.filesChanged.map(String) } : {}),
        ...(cmdObj && typeof cmdObj.command === "string"
          ? { commandRun: { command: cmdObj.command, exitCode: Number(cmdObj.exitCode ?? 0) } }
          : itemCommand
            ? { commandRun: { command: itemCommand, exitCode: Number(item?.exitCode ?? 0) } }
            : {}),
      };
    }
    if (
      method === "item/commandExecution/requestApproval" ||
      method === "item/fileChange/requestApproval" ||
      method === "session/request_permission" ||
      method === "permission/request"
    ) {
      const toolCall = params.toolCall as Record<string, unknown> | undefined;
      return {
        kind: "permission_request",
        permissionId: String(obj.id ?? params.requestId ?? randomUUID()),
        toolName: String(params.toolName ?? toolCall?.kind ?? params.kind ?? method),
        summary: String(
          params.command ??
            toolCall?.title ??
            params.reason ??
            params.targetSummary ??
            params.description ??
            "Tool execution",
        ),
        riskDetail: params,
      };
    }
    if (method === "turn/completed" || method === "session/completed") {
      const turnObj = params.turn as Record<string, unknown> | undefined;
      const turnError = turnObj?.error as Record<string, unknown> | undefined;
      if (turnObj?.status === "failed" || turnError) {
        const msg = String(turnError?.message ?? "Turn failed");
        if (/429|rate[_ ]?limit|usage limit/i.test(msg)) {
          return { kind: "rate_limited", text: msg, resetAt: null };
        }
        return { kind: "error", text: msg };
      }
      const text = typeof params.text === "string" ? params.text : undefined;
      return text !== undefined ? { kind: "final_answer", text } : { kind: "ignore" };
    }
    if (method === "error") {
      const errObj = params.error as Record<string, unknown> | undefined;
      const msg = String(errObj?.message ?? params.message ?? "Agent protocol error");
      if (/429|rate[_ ]?limit|usage limit/i.test(msg)) {
        return { kind: "rate_limited", text: msg, resetAt: null };
      }
      return { kind: "error", text: msg };
    }
    if (method === "thread/tokenUsage/updated") {
      const tokenUsage = (params.tokenUsage as Record<string, unknown> | undefined)?.total as
        | Record<string, unknown>
        | undefined;
      if (tokenUsage) {
        return {
          kind: "usage",
          usage: {
            inputTokens: Number(tokenUsage.inputTokens ?? 0),
            cachedInputTokens: Number(tokenUsage.cachedInputTokens ?? 0),
            outputTokens: Number(tokenUsage.outputTokens ?? 0),
            contextWindow: null,
            durationMs: 0,
          },
        };
      }
    }
    return { kind: "ignore" };
  }

  // 2. Claude Code `stream-json` envelope
  const type = typeof obj.type === "string" ? obj.type : "";
  if (type === "system" && typeof obj.session_id === "string") {
    return { kind: "session_ready", sessionRef: obj.session_id };
  }
  if (type === "content_block_delta") {
    const deltaObj = obj.delta as Record<string, unknown> | undefined;
    if (deltaObj?.type === "text_delta" && typeof deltaObj.text === "string") {
      return { kind: "text_delta", text: deltaObj.text };
    }
    if (deltaObj?.type === "thinking_delta" && typeof deltaObj.thinking === "string") {
      return { kind: "thinking_delta", text: deltaObj.thinking };
    }
  }
  if (type === "control_request" || type === "permission_request") {
    const req = (obj.request as Record<string, unknown> | undefined) ?? obj;
    return {
      kind: "permission_request",
      permissionId: String(obj.request_id ?? req.request_id ?? randomUUID()),
      toolName: String(req.tool_name ?? req.toolName ?? "tool"),
      summary: String(req.summary ?? req.command ?? JSON.stringify(req.input ?? {}).slice(0, 160)),
      riskDetail: req,
    };
  }
  if (type === "result") {
    const usageRaw = obj.usage as Record<string, unknown> | undefined;
    const isError = Boolean(obj.is_error);
    const resultText = typeof obj.result === "string" ? obj.result : "";
    if (isError && /429|rate[_ ]?limit|usage limit/i.test(resultText)) {
      return {
        kind: "rate_limited",
        text: resultText,
        resetAt: typeof obj.reset_at === "string" ? obj.reset_at : null,
      };
    }
    if (isError) {
      return { kind: "error", text: resultText || "Agent returned error result" };
    }
    const usage: TokenUsage | undefined = usageRaw
      ? {
          inputTokens: Number(usageRaw.input_tokens ?? 0),
          cachedInputTokens: Number(usageRaw.cache_read_input_tokens ?? 0),
          outputTokens: Number(usageRaw.output_tokens ?? 0),
          contextWindow: null,
          durationMs: Number(obj.duration_ms ?? 0),
        }
      : undefined;
    return {
      kind: "final_answer",
      text: resultText,
      ...(usage ? { usage } : {}),
    };
  }
  if (type === "error") {
    const msg = String((obj.error as Record<string, unknown> | undefined)?.message ?? obj.message ?? "Unknown agent error");
    if (/429|rate[_ ]?limit|usage limit/i.test(msg)) {
      return {
        kind: "rate_limited",
        text: msg,
        resetAt: typeof obj.reset_at === "string" ? obj.reset_at : null,
      };
    }
    return { kind: "error", text: msg };
  }

  return { kind: "ignore" };
}

interface PendingRpcCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveSessionState {
  readonly ref: NativeSessionRef;
  readonly options: AgentSessionOptions;
  activeChild: ChildProcessWithoutNullStreams | null;
  nativeThreadId: string | null;
  aborted: boolean;
}

/**
 * Production CLI subprocess driver implementing `@ollie/agent-sdk` for:
 * - OpenAI Codex CLI (`codex app-server` JSON-RPC)
 * - Antigravity CLI (`agy acp` ACP v1 JSON-RPC)
 * - Generic/mock JSON-RPC stdio subprocesses (for tests)
 *
 * Uses direct `child_process.spawn` (no shell interpolation), strict `envAllowlist`
 * (including `HOME` for OAuth/keyring discovery), BYOS directory isolation,
 * live stdin steering, and Fail-Closed permission gating.
 */
export class CliProcessAgentDriver implements AgentDriver {
  readonly manifest: AgentManifest;
  private readonly sessions = new Map<NativeSessionRef, ActiveSessionState>();
  private readonly permissionTimeoutMs: number;
  private readonly baseEnv: NodeJS.ProcessEnv;

  constructor(
    manifest: AgentManifest,
    options?: { permissionTimeoutMs?: number; baseEnv?: NodeJS.ProcessEnv },
  ) {
    this.manifest = manifest;
    this.permissionTimeoutMs = options?.permissionTimeoutMs ?? 5 * 60 * 1000;
    this.baseEnv = options?.baseEnv ?? process.env;
  }

  private get isRealCodexAppServer(): boolean {
    return (
      this.manifest.id === "codex" &&
      this.manifest.command[0] === "codex" &&
      this.manifest.command[1] === "app-server"
    );
  }

  private get isRealAgyAcp(): boolean {
    return (
      this.manifest.id === "antigravity" &&
      this.manifest.command[0] === "agy" &&
      this.manifest.command[1] === "acp"
    );
  }

  async detectInstallation(): Promise<{
    installed: boolean;
    binaryPath: string | null;
    version: string | null;
  }> {
    const binary = this.manifest.command[0]!;
    const pathEnv = this.baseEnv.PATH ?? "";
    const dirs = pathEnv.split(delimiter).filter(Boolean);
    let foundPath: string | null = null;
    for (const dir of dirs) {
      const candidate = join(dir, binary);
      try {
        await access(candidate, constants.X_OK);
        foundPath = candidate;
        break;
      } catch {
        // continue
      }
    }
    if (!foundPath) {
      return { installed: false, binaryPath: null, version: null };
    }
    try {
      const { stdout } = await execFileAsync(foundPath, ["--version"], {
        timeout: 3000,
        env: buildSanitizedAgentEnv(this.manifest, this.baseEnv),
      });
      return {
        installed: true,
        binaryPath: foundPath,
        version: stdout.trim().split("\n")[0] ?? null,
      };
    } catch {
      return { installed: true, binaryPath: foundPath, version: null };
    }
  }

  async listModels(): Promise<readonly AgentModelDescriptor[]> {
    const builtin = BUILTIN_AGENT_MODELS[this.manifest.id as BuiltinAgentId];
    return builtin ?? [{ id: "default", displayName: `${this.manifest.displayName} Default`, contextWindow: null, isDefault: true }];
  }

  async listModes(): Promise<readonly AgentModeDescriptor[]> {
    const builtin = BUILTIN_AGENT_MODES[this.manifest.id as BuiltinAgentId];
    return builtin ?? [{ id: "default", displayName: "Default", isDefault: true }];
  }

  async ensureSession(
    ref: NativeSessionRef | null,
    options: AgentSessionOptions,
  ): Promise<NativeSessionRef> {
    if (ref && this.sessions.has(ref)) {
      return ref;
    }
    if (options.account?.isolatedHomePath) {
      await mkdir(options.account.isolatedHomePath, { recursive: true });
    }
    const resolvedRef = ref ?? `${this.manifest.id}-sess-${randomUUID().slice(0, 12)}`;
    const isSynthetic =
      resolvedRef.startsWith(`${this.manifest.id}-sess-`);
    this.sessions.set(resolvedRef, {
      ref: resolvedRef,
      options,
      activeChild: null,
      nativeThreadId: isSynthetic ? null : resolvedRef,
      aborted: false,
    });
    return resolvedRef;
  }

  async runTurn(
    ref: NativeSessionRef,
    input: AgentTurnInput,
    contextBlocks: readonly ContextHandoffBlock[],
    sink: AgentEventSink,
  ): Promise<AgentTurnOutcome> {
    if (this.isRealAgyAcp) {
      return this.runAgyAcpTurn(ref, input, contextBlocks, sink);
    }
    if (this.isRealCodexAppServer) {
      return this.runCodexAppServerTurn(ref, input, contextBlocks, sink);
    }
    return this.runGenericStdioTurn(ref, input, contextBlocks, sink);
  }

  private async runPermissionCheck(
    session: ActiveSessionState,
    input: AgentTurnInput,
    parsed: ParsedProtocolEvent,
    sink: AgentEventSink,
  ): Promise<AgentPermissionOutcome> {
    let outcome: AgentPermissionOutcome;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      outcome = await Promise.race([
        sink.requestPermission({
          requestId: parsed.permissionId ?? randomUUID(),
          turnId: input.turnId,
          toolName: parsed.toolName ?? "tool",
          targetSummary: parsed.summary ?? "Tool execution",
          cwd: session.options.workspaceRoot,
          ...(parsed.riskDetail ? { riskDetail: parsed.riskDetail } : {}),
        }),
        new Promise<AgentPermissionOutcome>((resolve) => {
          timer = setTimeout(
            () => resolve({ decision: "deny", reason: "Approval timed out (fail-closed)" }),
            this.permissionTimeoutMs,
          );
          timer.unref();
        }),
      ]);
    } catch {
      outcome = { decision: "deny", reason: "Approval bridge failed (fail-closed)" };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
    return outcome;
  }

  /**
   * Real Antigravity CLI (`agy acp`) ACP v1 JSON-RPC turn execution.
   */
  private async runAgyAcpTurn(
    ref: NativeSessionRef,
    input: AgentTurnInput,
    contextBlocks: readonly ContextHandoffBlock[],
    sink: AgentEventSink,
  ): Promise<AgentTurnOutcome> {
    const session = this.sessions.get(ref);
    if (!session) {
      return { status: "failed", answerText: "", usage: null, failureReason: `Session ${ref} not initialized` };
    }

    session.aborted = false;
    const startedAtMs = Date.now();
    const compiledPrompt = buildPromptWithContext(input, contextBlocks);
    const [binary, ...args] = this.manifest.command;
    const env = buildSanitizedAgentEnv(this.manifest, this.baseEnv, session.options.account);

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

      // Resolve RPC responses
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

      const parsed = parseCliProtocolLine(rawLine);
      if (parsed.kind === "text_delta" && parsed.text) {
        streamedAnswer += parsed.text;
        await sink.emit({ type: "text.delta", turnId: input.turnId, delta: parsed.text });
      } else if (parsed.kind === "thinking_delta" && parsed.text) {
        await sink.emit({ type: "thinking.delta", turnId: input.turnId, delta: parsed.text });
      } else if (parsed.kind === "tool_started") {
        await sink.emit({
          type: "tool.started",
          turnId: input.turnId,
          callId: parsed.callId ?? randomUUID(),
          toolName: parsed.toolName ?? "tool",
          summary: parsed.summary ?? "",
        });
      } else if (parsed.kind === "tool_completed") {
        await sink.emit({
          type: "tool.completed",
          turnId: input.turnId,
          callId: parsed.callId ?? randomUUID(),
          toolName: parsed.toolName ?? "tool",
        });
      } else if (parsed.kind === "usage" && parsed.usage) {
        usage = parsed.usage;
      } else if (parsed.kind === "permission_request") {
        const outcome = await this.runPermissionCheck(session, input, parsed, sink);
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
        await sink.emit({ type: "rate_limited", turnId: input.turnId, resetAt: rateLimited.resetAt, message: rateLimited.message });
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
        p.reject(new Error(stderrText.trim() || "agy acp exited unexpectedly"));
        pendingCalls.delete(id);
      }
    });

    try {
      await callRpc("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "ollie", version: "2.0.0" },
      }, 20_000);

      let acpSessionId: string;
      if (session.nativeThreadId) {
        try {
          await callRpc("session/load", {
            sessionId: session.nativeThreadId,
            cwd: session.options.workspaceRoot,
            mcpServers: [],
          }, 20_000);
          acpSessionId = session.nativeThreadId;
        } catch {
          const created = await callRpc("session/new", {
            cwd: session.options.workspaceRoot,
            mcpServers: [],
          }, 25_000);
          acpSessionId = String((created.result as Record<string, unknown> | undefined)?.sessionId ?? "");
        }
      } else {
        const created = await callRpc("session/new", {
          cwd: session.options.workspaceRoot,
          mcpServers: [],
        }, 25_000);
        acpSessionId = String((created.result as Record<string, unknown> | undefined)?.sessionId ?? "");
      }

      if (!acpSessionId) {
        throw new Error("agy acp did not return a sessionId");
      }
      session.nativeThreadId = acpSessionId;
      await sink.emit({ type: "session.ready", turnId: input.turnId, nativeSessionRef: acpSessionId });

      if (input.modelId && input.modelId !== "default") {
        await callRpc("session/set_config_option", {
          sessionId: acpSessionId,
          configId: "model",
          value: input.modelId,
        }, 10_000).catch(async () => {
          await callRpc("session/set_model", {
            sessionId: acpSessionId,
            modelId: input.modelId,
          }, 10_000).catch(() => {});
        });
      }

      if (input.reasoningEffort && input.reasoningEffort !== "default") {
        await callRpc("session/set_config_option", {
          sessionId: acpSessionId,
          configId: "thought_level",
          value: input.reasoningEffort,
        }, 10_000).catch(() => {});
      }

      if (input.agentMode && input.agentMode !== "default") {
        await callRpc("session/set_config_option", {
          sessionId: acpSessionId,
          configId: "mode",
          value: input.agentMode,
        }, 10_000).catch(() => {});
      }

      const promptResp = await callRpc("session/prompt", {
        sessionId: acpSessionId,
        prompt: [{ type: "text", text: compiledPrompt }],
      }, 180_000);

      await Promise.allSettled(pendingHandlers);
      const resultObj = promptResp.result as Record<string, unknown> | undefined;
      const respUsage = extractAcpUsage(resultObj?.usage);
      const finalUsage: TokenUsage = respUsage
        ? { ...respUsage, durationMs: Date.now() - startedAtMs }
        : usage ?? {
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

  /**
   * Real OpenAI Codex CLI (`codex app-server`) JSON-RPC turn execution.
   */
  private async runCodexAppServerTurn(
    ref: NativeSessionRef,
    input: AgentTurnInput,
    contextBlocks: readonly ContextHandoffBlock[],
    sink: AgentEventSink,
  ): Promise<AgentTurnOutcome> {
    const session = this.sessions.get(ref);
    if (!session) {
      return { status: "failed", answerText: "", usage: null, failureReason: `Session ${ref} not initialized` };
    }

    session.aborted = false;
    const startedAtMs = Date.now();
    const compiledPrompt = buildPromptWithContext(input, contextBlocks);
    const [binary, ...args] = this.manifest.command;
    const env = buildSanitizedAgentEnv(this.manifest, this.baseEnv, session.options.account);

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
      const parsed = parseCliProtocolLine(rawLine);

      if (parsed.kind === "text_delta" && parsed.text) {
        streamedAnswer += parsed.text;
        await sink.emit({ type: "text.delta", turnId: input.turnId, delta: parsed.text });
      } else if (parsed.kind === "thinking_delta" && parsed.text) {
        await sink.emit({ type: "thinking.delta", turnId: input.turnId, delta: parsed.text });
      } else if (parsed.kind === "tool_started") {
        await sink.emit({
          type: "tool.started",
          turnId: input.turnId,
          callId: parsed.callId ?? randomUUID(),
          toolName: parsed.toolName ?? "tool",
          summary: parsed.summary ?? "",
        });
      } else if (parsed.kind === "tool_completed") {
        await sink.emit({
          type: "tool.completed",
          turnId: input.turnId,
          callId: parsed.callId ?? randomUUID(),
          toolName: parsed.toolName ?? "tool",
          ...(parsed.commandRun ? { commandRun: parsed.commandRun } : {}),
        });
      } else if (parsed.kind === "final_answer" && parsed.text) {
        finalAnswer = parsed.text;
      } else if (parsed.kind === "usage" && parsed.usage) {
        usage = parsed.usage;
      } else if (parsed.kind === "permission_request") {
        const outcome = await this.runPermissionCheck(session, input, parsed, sink);
        sendJson({
          jsonrpc: "2.0",
          id: obj.id,
          result: { decision: outcome.decision === "allow" ? "accept" : "decline" },
        });
      } else if (parsed.kind === "rate_limited") {
        rateLimited = { message: parsed.text ?? "Rate limited", resetAt: parsed.resetAt ?? null };
        await sink.emit({ type: "rate_limited", turnId: input.turnId, resetAt: rateLimited.resetAt, message: rateLimited.message });
      } else if (parsed.kind === "error") {
        turnCompletedError = parsed.text ?? "Codex turn failed";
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
      await callRpc("initialize", {
        clientInfo: { name: "ollie", version: "2.0.0" },
      }, 20_000);
      sendJson({ jsonrpc: "2.0", method: "initialized", params: {} });

      const threadParams: Record<string, unknown> = { cwd: session.options.workspaceRoot };
      if (input.modelId && input.modelId !== "default") {
        threadParams.model = input.modelId;
      }
      if (input.reasoningEffort && input.reasoningEffort !== "default") {
        threadParams.reasoningEffort = input.reasoningEffort;
      }

      let codexThreadId: string;
      if (session.nativeThreadId) {
        try {
          const resumed = await callRpc("thread/resume", {
            threadId: session.nativeThreadId,
            cwd: session.options.workspaceRoot,
          }, 20_000);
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
      if (input.modelId && input.modelId !== "default") {
        turnStartParams.model = input.modelId;
      }
      if (input.reasoningEffort && input.reasoningEffort !== "default") {
        turnStartParams.effort = input.reasoningEffort;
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

  /**
   * Generic JSON-RPC stdio runner (used for mock drivers and unit tests).
   */
  private async runGenericStdioTurn(
    ref: NativeSessionRef,
    input: AgentTurnInput,
    contextBlocks: readonly ContextHandoffBlock[],
    sink: AgentEventSink,
  ): Promise<AgentTurnOutcome> {
    const session = this.sessions.get(ref);
    if (!session) {
      return {
        status: "failed",
        answerText: "",
        usage: null,
        failureReason: `Session ${ref} not initialized`,
      };
    }

    session.aborted = false;
    const startedAtMs = Date.now();
    const compiledPrompt = buildPromptWithContext(input, contextBlocks);
    const [binary, ...args] = this.manifest.command;
    const env = buildSanitizedAgentEnv(this.manifest, this.baseEnv, session.options.account);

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

    try {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: "ollie-init",
          method: "initialize",
          params: { clientInfo: { name: "ollie", version: "2.0.0" } },
        })}\n`,
      );
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: input.turnId,
          method: "turn/start",
          params: {
            sessionId: ref,
            model: input.modelId,
            prompt: compiledPrompt,
            contextBlocks,
          },
        })}\n`,
      );
    } catch {
      // Child may exit immediately
    }

    let stdoutBuffer = "";
    let stderrText = "";
    let streamedAnswer = "";
    let finalAnswer: string | null = null;
    let usage: TokenUsage | null = null;
    let rateLimited: { message: string; resetAt: string | null } | null = null;
    let protocolError: string | null = null;
    let spawnError: Error | null = null;
    const pendingHandlers: Promise<void>[] = [];

    const handleParsedLine = async (rawLine: string): Promise<void> => {
      const parsed = parseCliProtocolLine(rawLine);
      switch (parsed.kind) {
        case "session_ready":
          if (parsed.sessionRef) {
            await sink.emit({ type: "session.ready", turnId: input.turnId, nativeSessionRef: parsed.sessionRef });
          }
          break;
        case "text_delta":
          if (parsed.text) {
            streamedAnswer += parsed.text;
            await sink.emit({ type: "text.delta", turnId: input.turnId, delta: parsed.text });
          }
          break;
        case "thinking_delta":
          if (parsed.text) {
            await sink.emit({ type: "thinking.delta", turnId: input.turnId, delta: parsed.text });
          }
          break;
        case "tool_started":
          await sink.emit({
            type: "tool.started",
            turnId: input.turnId,
            callId: parsed.callId ?? randomUUID(),
            toolName: parsed.toolName ?? "tool",
            summary: parsed.summary ?? "",
          });
          break;
        case "tool_completed":
          await sink.emit({
            type: "tool.completed",
            turnId: input.turnId,
            callId: parsed.callId ?? randomUUID(),
            toolName: parsed.toolName ?? "tool",
            ...(parsed.filesRead ? { filesRead: parsed.filesRead } : {}),
            ...(parsed.filesChanged ? { filesChanged: parsed.filesChanged } : {}),
            ...(parsed.commandRun ? { commandRun: parsed.commandRun } : {}),
          });
          break;
        case "permission_request": {
          const outcome = await this.runPermissionCheck(session, input, parsed, sink);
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
          await sink.emit({ type: "rate_limited", turnId: input.turnId, resetAt: rateLimited.resetAt, message: rateLimited.message });
          break;
        case "final_answer":
          if (parsed.text) finalAnswer = parsed.text;
          if (parsed.usage) usage = parsed.usage;
          break;
        case "error":
          protocolError = parsed.text ?? "Agent protocol error";
          break;
        default:
          break;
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
      return { status: "rate_limited", answerText: finalAnswer ?? streamedAnswer, usage, failureReason: stderrText.trim() || "Rate limit detected on stderr", rateLimitResetAt: null };
    }
    if (protocolError) {
      return { status: "failed", answerText: finalAnswer ?? streamedAnswer, usage, failureReason: protocolError };
    }
    if (exitCode !== 0 && exitCode !== null) {
      return { status: "failed", answerText: finalAnswer ?? streamedAnswer, usage, failureReason: stderrText.trim() || `CLI process exited with code ${exitCode}` };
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

  async steer(ref: NativeSessionRef, steeringText: string): Promise<void> {
    const session = this.sessions.get(ref);
    const child = session?.activeChild;
    if (!child || child.stdin.destroyed) {
      return;
    }
    const payload = this.isRealAgyAcp
      ? {
          jsonrpc: "2.0",
          method: "session/prompt",
          params: { sessionId: session.nativeThreadId ?? ref, prompt: [{ type: "text", text: steeringText }] },
        }
      : {
          jsonrpc: "2.0",
          method: "turn/steer",
          params: { threadId: session.nativeThreadId ?? ref, input: [{ type: "text", text: steeringText }] },
        };
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async abort(ref: NativeSessionRef): Promise<void> {
    const session = this.sessions.get(ref);
    if (!session) return;
    session.aborted = true;
    const child = session.activeChild;
    if (child && !child.killed) {
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!child.killed) {
          child.kill("SIGKILL");
        }
      }, 2000).unref();
    }
  }

  async dispose(ref: NativeSessionRef): Promise<void> {
    await this.abort(ref);
    this.sessions.delete(ref);
  }

  async shutdown(): Promise<void> {
    for (const ref of [...this.sessions.keys()]) {
      await this.dispose(ref);
    }
  }
}

export function createBuiltinAgentDrivers(
  manifests: Readonly<Record<BuiltinAgentId, AgentManifest>>,
  options?: { permissionTimeoutMs?: number; baseEnv?: NodeJS.ProcessEnv },
): Map<AgentId, AgentDriver> {
  const drivers = new Map<AgentId, AgentDriver>();
  for (const manifest of Object.values(manifests)) {
    const driver = new CliProcessAgentDriver(manifest, options);
    validateAgentDriver(driver);
    drivers.set(manifest.id, driver);
  }
  return drivers;
}
