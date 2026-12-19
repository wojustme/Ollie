/**
 * @module @ollie/agents/protocol/shared
 *
 * 多协议 CLI 运行器的共享类型定义、工具输出截断/摘要提炼器、Fail-Closed 权限门控及工具生命周期关联器。
 *
 * 核心职责：
 * 1. 定义归一化后的 `ParsedProtocolEvent` 与会话运行态 `ActiveSessionState`；
 * 2. 提供 `truncateOutputPreview()`（默认截断至 <=400 字符）与 `summarizeToolInput()`，
 *    让前端「工具操作进展」抽屉呈现精炼可读的摘要与输出预览；
 * 3. 提供 `runPermissionCheck()` 实现 Fail-Closed（默认拒绝）审批超时与异常兜底；
 * 4. 提供 `emitTrackedToolStarted()` / `emitTrackedToolCompleted()`，按 `callId` 将异步分离的
 *    `tool_use` 与 `tool_result` 配对，自动补全工具名、参数摘要及跨 Agent 文件/命令足迹。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import type {
  AgentEventSink,
  AgentManifest,
  AgentPermissionOutcome,
  AgentQuestionOutcome,
  AgentSessionOptions,
  AgentTurnInput,
  NativeSessionRef,
} from "@ollie/agent-sdk";
import type { ApprovalOption, TokenUsage, TurnPlanStep, UserQuestionItem } from "@ollie/contracts";

/** 工具完成事件 `outputPreview` 的默认最大字符数（兼顾信息密度与卡片排版） */
const DEFAULT_OUTPUT_PREVIEW_LIMIT = 400;
/** 工具调用摘要 `summary` 的默认最大字符数 */
const DEFAULT_SUMMARY_LIMIT = 160;

/**
 * 各类 CLI 协议单行输出归一化后的中间事件结构。
 * 由 `normalizer.ts` 产出，再交由各专用 Runner 统一转换为 `AgentRuntimeEvent` 推送给宿主机。
 */
export interface ParsedProtocolEvent {
  readonly kind:
    | "session_ready"
    | "text_delta"
    | "thinking_delta"
    | "tool_started"
    | "tool_output_delta"
    | "tool_completed"
    | "plan_updated"
    | "permission_request"
    | "question_request"
    | "rate_limited"
    | "usage"
    | "final_answer"
    | "error"
    | "ignore";
  /** 底层 CLI 分配的原生会话/线程 ID（用于下轮 `--resume` / `thread/resume` / `session/load`） */
  readonly sessionRef?: string;
  /** 文本增量、思维链增量、最终回答或错误描述 */
  readonly text?: string;
  /** 工具调用配对唯一 ID（跨 `tool_started` 与 `tool_completed` 关联） */
  readonly callId?: string;
  /** 归一化后的工具名称（如 `Bash`、`Read`、`commandExecution`、`server.tool`） */
  readonly toolName?: string;
  /** 面向用户展示的单行精简操作摘要 */
  readonly summary?: string;
  /** 截断至 <=400 字符的工具执行输出预览 */
  readonly outputPreview?: string | null;
  /** 工具执行终态：`"completed"` 成功或 `"failed"` 失败 */
  readonly status?: "completed" | "failed";
  /** 工具调用原始入参对象，用于在 `tool_completed` 时自动反推文件/命令足迹 */
  readonly toolInput?: unknown;
  /** 本次工具调用读取的文件路径列表 */
  readonly filesRead?: string[];
  /** 本次工具调用修改/新建的文件路径列表 */
  readonly filesChanged?: string[];
  /** 本次工具调用执行的命令及退出码 */
  readonly commandRun?: { command: string; exitCode: number };
  /** 审批请求 ID，用于构造对应协议的审批回执 */
  readonly permissionId?: string;
  /** 审批请求来源协议帧类型，便于 Runner 按对应格式写回审批响应 */
  readonly permissionFrameType?: "control_request" | "permission_request" | "jsonrpc";
  /** 透传给多端审批卡片的原始风险明细（含 ACP 审批 `options`） */
  readonly riskDetail?: Record<string, unknown>;
  /** 协议原生提供的结构化审批选项列表 */
  readonly approvalOptions?: ApprovalOption[];
  /** 流式工具输出所属流通道 */
  readonly stream?: "stdout" | "stderr";
  /** 协议上报的结构化执行计划步骤快照 */
  readonly planSteps?: TurnPlanStep[];
  /** 协议上报的结构化交互提问条目 */
  readonly questions?: UserQuestionItem[];
  /** 触发限流时协议返回的配额恢复时间戳 */
  readonly resetAt?: string | null;
  /** 解析出的标准化 Token 消耗统计 */
  readonly usage?: TokenUsage;
  /** 标记当前文本/思考块是否来自整包快照（如 Claude `assistant` 帧），用于与流式分片去重 */
  readonly isMessageSnapshot?: boolean;
}

/** 挂起中的 JSON-RPC 往返调用句柄（含超时自动清理） */
export interface PendingRpcCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** 驱动层维护的单个活跃会话运行态 */
export interface ActiveSessionState {
  /** Ollie 分配或已对齐的会话引用句柄 */
  readonly ref: NativeSessionRef;
  /** 创建会话时的工作区根目录、账号与用途配置 */
  options: AgentSessionOptions;
  /** 当前正在执行轮次的子进程句柄（供 `steer()` 与 `abort()` 操作） */
  activeChild: ChildProcessWithoutNullStreams | null;
  /** 底层 CLI 真实返回的会话/线程 ID；为 `null` 时表示尚未建立原生会话 */
  nativeThreadId: string | null;
  /** 用户是否已主动触发中止，防止子进程非零退出被误判为 `"failed"` */
  aborted: boolean;
  /** 最近活跃时间戳（用于常驻暖会话池空闲回收） */
  lastActivityAt?: number;
  /** 活跃轮次中止钩子（常驻进程优先协议内取消而非强杀进程） */
  abortCurrentTurn?: (() => Promise<void>) | undefined;
  /** 活跃轮次实时插话钩子 */
  steerCurrentTurn?: ((steeringText: string) => Promise<void>) | undefined;
  /** 彻底销毁当前会话持有的常驻暖进程 */
  disposeWarm?: (() => Promise<void>) | undefined;
}

/** 轮次内按 `callId` 缓存的进行中工具调用上下文 */
export interface TrackedToolCall {
  toolName: string;
  summary: string;
  input?: unknown;
  emittedStart: boolean;
}

/** 各协议 Runner 从 `CliProcessAgentDriver` 注入的只读上下文依赖 */
export interface DriverExecutionContext {
  readonly manifest: AgentManifest;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly permissionTimeoutMs: number;
  /** 常驻暖会话空闲超时时间（默认 10 分钟） */
  readonly idleTimeoutMs: number;
  /** 单轮无输出静默超时看门狗阈值（默认 15 分钟；审批/提问期间暂停计时） */
  readonly silenceTimeoutMs: number;
}

/**
 * 可暂停的静默活跃看门狗：只要收到任意 stdout/stderr/事件就刷新倒计时；
 * 等待人类审批或提问期间调用 `pause()` 暂停计时，裁决完成后 `resume()` 恢复。
 */
export interface ActivityWatchdog {
  touch(): void;
  pause(): void;
  resume(): void;
  stop(): void;
}

export function createActivityWatchdog(timeoutMs: number, onTimeout: () => void): ActivityWatchdog {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let paused = false;
  let stopped = false;

  const arm = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (paused || stopped || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      if (!paused && !stopped) {
        onTimeout();
      }
    }, timeoutMs);
    timer.unref();
  };

  arm();

  return {
    touch() {
      if (!paused && !stopped) {
        arm();
      }
    },
    pause() {
      paused = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
    resume() {
      if (stopped) return;
      paused = false;
      arm();
    },
    stop() {
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

/**
 * POSIX 进程组安全终止：先向整个进程组发送 `SIGTERM`，2 秒后仍存活则发送 `SIGKILL`。
 * Windows 下回退使用 `taskkill /PID <pid> /T /F`，避免终端测试或构建子进程成为孤儿。
 */
export function terminateProcessTree(child: ChildProcessWithoutNullStreams | null | undefined, graceMs = 2000): void {
  if (!child || child.killed || child.exitCode !== null) {
    return;
  }
  const pid = child.pid;
  if (process.platform === "win32" && pid) {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
      killer.unref();
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    return;
  }

  const sendSignal = (sig: NodeJS.Signals) => {
    if (pid) {
      try {
        process.kill(-pid, sig);
        return;
      } catch {
        // 进程非独立进程组长时回退直接发给子进程
      }
    }
    try {
      child.kill(sig);
    } catch {
      // ignore
    }
  };

  sendSignal("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null && !child.killed) {
      sendSignal("SIGKILL");
    }
  }, graceMs);
  timer.unref();
}

/** 判断当前平台是否应使用 `detached: true` 创建独立进程组以便整树回收 */
export function spawnProcessGroupOptions(): { detached?: boolean } {
  return process.platform !== "win32" ? { detached: true } : {};
}

/**
 * 将任意结构的工具输出安全提取为纯文本并截断至 `maxChars`（默认 400）字符以内。
 * 若原始内容为空白则返回 `null`，便于前端按需折叠展示。
 */
export function truncateOutputPreview(raw: unknown, maxChars = DEFAULT_OUTPUT_PREVIEW_LIMIT): string | null {
  const text = extractTextContent(raw).trim();
  if (!text) return null;
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * 将多行或含冗余空白的摘要文本压平为单行并截断至 `maxChars` 字符以内。
 */
export function truncateSummary(text: string, maxChars = DEFAULT_SUMMARY_LIMIT): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * 递归提取异构协议块中的可读文本内容。
 * 兼容纯字符串、Claude `tool_result` 内容数组、ACP `content`/`diff` 块以及 Codex `stdout`/`stderr` 对象。
 */
export function extractTextContent(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const item of raw) {
      if (typeof item === "string") {
        if (item.trim()) parts.push(item);
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (obj.type === "text" && typeof obj.text === "string") {
        parts.push(obj.text);
      } else if (obj.type === "content" && obj.content && typeof obj.content === "object") {
        const inner = extractTextContent(obj.content);
        if (inner) parts.push(inner);
      } else if (obj.type === "diff") {
        const path = typeof obj.path === "string" ? obj.path : "";
        const diffText = typeof obj.newText === "string" ? obj.newText : typeof obj.diff === "string" ? obj.diff : "";
        const line = [path ? `Diff ${path}` : "", diffText].filter(Boolean).join("\n");
        if (line) parts.push(line);
      } else if (typeof obj.text === "string") {
        parts.push(obj.text);
      } else if (typeof obj.output === "string") {
        parts.push(obj.output);
      } else if (typeof obj.message === "string") {
        parts.push(obj.message);
      }
    }
    return parts.join("\n");
  }
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.message === "string") return obj.message;
    if (typeof obj.aggregatedOutput === "string") return obj.aggregatedOutput;
    if (typeof obj.output === "string") return obj.output;
    if (typeof obj.stdout === "string" || typeof obj.stderr === "string") {
      return [typeof obj.stdout === "string" ? obj.stdout : "", typeof obj.stderr === "string" ? obj.stderr : ""]
        .filter(Boolean)
        .join("\n");
    }
    if (obj.content !== undefined) {
      const inner = extractTextContent(obj.content);
      if (inner) return inner;
    }
    try {
      const json = JSON.stringify(obj);
      return json === "{}" ? "" : json;
    } catch {
      return "";
    }
  }
  return "";
}

/**
 * 从工具调用入参中提炼面向人类的简洁单行摘要（按命令 -> 检索+文件 -> 文件路径 -> URL -> 变更清单优先级提取）。
 */
export function summarizeToolInput(_toolName: string, input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return truncateSummary(input);
  if (typeof input !== "object" || Array.isArray(input)) {
    return truncateSummary(extractTextContent(input));
  }
  const obj = input as Record<string, unknown>;
  const commandRaw = obj.command ?? obj.cmd;
  if (typeof commandRaw === "string" && commandRaw.trim()) {
    return truncateSummary(commandRaw);
  }
  if (Array.isArray(commandRaw) && commandRaw.length > 0) {
    return truncateSummary(commandRaw.map(String).join(" "));
  }
  const filePath = obj.file_path ?? obj.filePath ?? obj.path ?? obj.target_file ?? obj.filename;
  const pattern = obj.pattern ?? obj.query ?? obj.search ?? obj.glob;
  if (typeof pattern === "string" && pattern.trim() && typeof filePath === "string" && filePath.trim()) {
    return truncateSummary(`${pattern.trim()} in ${filePath.trim()}`);
  }
  if (typeof filePath === "string" && filePath.trim()) {
    return truncateSummary(filePath);
  }
  if (typeof pattern === "string" && pattern.trim()) {
    return truncateSummary(pattern);
  }
  if (typeof obj.url === "string" && obj.url.trim()) {
    return truncateSummary(obj.url);
  }
  if (typeof obj.description === "string" && obj.description.trim()) {
    return truncateSummary(obj.description);
  }
  if (typeof obj.title === "string" && obj.title.trim()) {
    return truncateSummary(obj.title);
  }
  if (Array.isArray(obj.changes) && obj.changes.length > 0) {
    const paths = obj.changes
      .map((c) => (c && typeof c === "object" ? String((c as Record<string, unknown>).path ?? "") : ""))
      .filter(Boolean);
    if (paths.length > 0) {
      const head = paths.slice(0, 3).join(", ");
      return truncateSummary(paths.length > 3 ? `${head} (+${paths.length - 3} more)` : head);
    }
  }
  if (Object.keys(obj).length === 0) return "";
  try {
    const json = JSON.stringify(obj);
    return json === "{}" ? "" : truncateSummary(json);
  } catch {
    return "";
  }
}

/**
 * 基于工具名称与调用参数自动推导结构化足迹（读取文件、修改文件、执行命令），
 * 解决 Claude / DSH 等仅回传 `tool_use_id` 的协议在跨 Agent 交接时丢失文件足迹的问题。
 */
export function extractFootprintsFromToolInput(
  toolName: string,
  input: unknown,
  failed: boolean,
): {
  filesRead?: string[];
  filesChanged?: string[];
  commandRun?: { command: string; exitCode: number };
} {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const obj = input as Record<string, unknown>;
  const lower = toolName.toLowerCase();
  const filePath =
    typeof obj.file_path === "string"
      ? obj.file_path
      : typeof obj.filePath === "string"
        ? obj.filePath
        : typeof obj.path === "string"
          ? obj.path
          : undefined;
  const commandRaw = obj.command ?? obj.cmd;
  const command =
    typeof commandRaw === "string"
      ? commandRaw
      : Array.isArray(commandRaw)
        ? commandRaw.map(String).join(" ")
        : undefined;

  if (
    command &&
    (lower.includes("bash") ||
      lower.includes("shell") ||
      lower.includes("exec") ||
      lower.includes("command") ||
      lower.includes("terminal"))
  ) {
    return { commandRun: { command, exitCode: failed ? 1 : 0 } };
  }
  if (filePath && (lower === "read" || lower.includes("read_file") || lower.includes("view_file"))) {
    return { filesRead: [filePath] };
  }
  if (
    filePath &&
    (lower === "edit" ||
      lower === "write" ||
      lower === "multiedit" ||
      lower.includes("write_file") ||
      lower.includes("replace") ||
      lower.includes("patch"))
  ) {
    return { filesChanged: [filePath] };
  }
  return {};
}

/**
 * 统一解析各协议格式（Codex / ACP / Claude / DSH）上报的 Token 用量字段为标准 `TokenUsage`。
 */
export function extractUsageRecord(raw: unknown, durationMs = 0): TokenUsage | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const u = raw as Record<string, unknown>;
  const hasAny =
    u.inputTokens !== undefined ||
    u.input_tokens !== undefined ||
    u.outputTokens !== undefined ||
    u.output_tokens !== undefined ||
    u.cachedReadTokens !== undefined ||
    u.cacheReadTokens !== undefined ||
    u.cachedInputTokens !== undefined ||
    u.cached_input_tokens !== undefined ||
    u.cache_read_input_tokens !== undefined;
  if (!hasAny) return undefined;
  const inputTokens = Number(u.inputTokens ?? u.input_tokens ?? 0);
  const cachedInputTokens = Number(
    u.cachedReadTokens ??
      u.cacheReadTokens ??
      u.cachedInputTokens ??
      u.cached_input_tokens ??
      u.cache_read_input_tokens ??
      0,
  );
  const outputTokens = Number(u.outputTokens ?? u.output_tokens ?? 0);
  if (!Number.isFinite(inputTokens) && !Number.isFinite(outputTokens)) return undefined;
  const rawContext = u.size ?? u.contextWindow ?? u.context_window;
  return {
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
    cachedInputTokens: Number.isFinite(cachedInputTokens) ? cachedInputTokens : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
    contextWindow: typeof rawContext === "number" && Number.isFinite(rawContext) ? rawContext : null,
    durationMs: Number.isFinite(durationMs) ? durationMs : 0,
  };
}

/**
 * 执行 Fail-Closed（默认拒绝）权限审批检查。
 *
 * 安全铁律：
 * - 若宿主机审批通道在 `permissionTimeoutMs` 内未应答，超时自动返回 `deny`；
 * - 若 `sink.requestPermission()` 抛出传输断开或未知异常，一律捕获并收敛为 `deny`，绝不放行。
 */
export async function runPermissionCheck(
  permissionTimeoutMs: number,
  session: ActiveSessionState,
  input: AgentTurnInput,
  parsed: ParsedProtocolEvent,
  sink: AgentEventSink,
  watchdog?: ActivityWatchdog,
): Promise<AgentPermissionOutcome> {
  watchdog?.pause();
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
        ...(parsed.approvalOptions && parsed.approvalOptions.length > 0 ? { options: parsed.approvalOptions } : {}),
      }),
      new Promise<AgentPermissionOutcome>((resolve) => {
        timer = setTimeout(
          () => resolve({ decision: "deny", reason: "Approval timed out (fail-closed)" }),
          permissionTimeoutMs,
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
    watchdog?.resume();
  }
  if (!outcome || outcome.decision !== "allow") {
    return {
      decision: "deny",
      reason: outcome?.reason || "Permission denied (fail-closed)",
      ...(outcome?.optionId ? { optionId: outcome.optionId } : {}),
    };
  }
  return outcome;
}

/**
 * 执行 Fail-Closed 结构化提问交互：等待用户在 UI/TUI 中回答，超时或通道不可用时收敛为 `cancelled`。
 */
export async function runQuestionCheck(
  timeoutMs: number,
  input: AgentTurnInput,
  parsed: ParsedProtocolEvent,
  sink: AgentEventSink,
  watchdog?: ActivityWatchdog,
): Promise<AgentQuestionOutcome> {
  if (!sink.requestQuestion || !parsed.questions || parsed.questions.length === 0) {
    return { status: "cancelled", answers: {} };
  }
  watchdog?.pause();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      sink.requestQuestion({
        requestId: parsed.permissionId ?? randomUUID(),
        turnId: input.turnId,
        questions: parsed.questions,
      }),
      new Promise<AgentQuestionOutcome>((resolve) => {
        timer = setTimeout(() => resolve({ status: "cancelled", answers: {} }), timeoutMs);
        timer.unref();
      }),
    ]);
  } catch {
    return { status: "cancelled", answers: {} };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    watchdog?.resume();
  }
}

/**
 * 登记并发射 `tool.started` 事件；支持同 `callId` 摘要增量补全去重。
 *
 * 典型场景：Claude Code 开启 `--include-partial-messages` 时，`content_block_start` 先发出空入参的
 * `tool_use`，随后 `assistant` 帧携完整入参到达；仅当 `toolName` 或 `summary` 发生实质丰富时才更新推送，
 * 配合前端按 `callId` upsert 既保证即时反馈又避免重复条目。
 */
export async function emitTrackedToolStarted(
  turnId: string,
  parsed: ParsedProtocolEvent,
  activeTools: Map<string, TrackedToolCall>,
  sink: AgentEventSink,
): Promise<void> {
  const callId = parsed.callId ?? randomUUID();
  const toolName = parsed.toolName || "tool";
  const summary = parsed.summary ?? "";
  const existing = activeTools.get(callId);
  if (existing) {
    const nextToolName = toolName !== "tool" ? toolName : existing.toolName;
    const nextSummary = summary || existing.summary;
    const changed = nextSummary !== existing.summary || nextToolName !== existing.toolName;
    existing.toolName = nextToolName;
    existing.summary = nextSummary;
    if (parsed.toolInput !== undefined) {
      existing.input = parsed.toolInput;
    }
    if (!changed && existing.emittedStart) {
      return;
    }
    existing.emittedStart = true;
    await sink.emit({
      type: "tool.started",
      turnId,
      callId,
      toolName: existing.toolName,
      summary: existing.summary,
    });
    return;
  }
  activeTools.set(callId, {
    toolName,
    summary,
    ...(parsed.toolInput !== undefined ? { input: parsed.toolInput } : {}),
    emittedStart: true,
  });
  await sink.emit({
    type: "tool.started",
    turnId,
    callId,
    toolName,
    summary,
  });
}

/**
 * 关联并消费已登记的 `callId`，发射包含工具名、摘要、截断输出预览及文件/命令足迹的 `tool.completed` 事件。
 */
export async function emitTrackedToolCompleted(
  turnId: string,
  parsed: ParsedProtocolEvent,
  activeTools: Map<string, TrackedToolCall>,
  sink: AgentEventSink,
  fallbackOutputPreview?: string | null,
): Promise<void> {
  const callId = parsed.callId ?? randomUUID();
  const tracked = activeTools.get(callId);
  activeTools.delete(callId);

  const toolName =
    parsed.toolName && parsed.toolName !== "tool"
      ? parsed.toolName
      : tracked?.toolName || parsed.toolName || "tool";
  const summary = parsed.summary || tracked?.summary || undefined;
  const status = parsed.status ?? "completed";
  const outputPreview =
    parsed.outputPreview !== undefined && parsed.outputPreview !== null
      ? parsed.outputPreview
      : fallbackOutputPreview ?? null;

  const derived =
    tracked?.input !== undefined ? extractFootprintsFromToolInput(toolName, tracked.input, status === "failed") : {};
  const filesRead = parsed.filesRead ?? derived.filesRead;
  const filesChanged = parsed.filesChanged ?? derived.filesChanged;
  const commandRun = parsed.commandRun ?? derived.commandRun;

  await sink.emit({
    type: "tool.completed",
    turnId,
    callId,
    toolName,
    ...(summary ? { summary } : {}),
    ...(outputPreview !== null ? { outputPreview } : {}),
    status,
    ...(filesRead && filesRead.length > 0 ? { filesRead } : {}),
    ...(filesChanged && filesChanged.length > 0 ? { filesChanged } : {}),
    ...(commandRun ? { commandRun } : {}),
  });
}
