import type {
  AssistantStepPhase,
  ThreadTrajectoryResponse,
  ThreadTrajectorySummary,
  ToolCallRecord,
  TrajectoryStep,
  TrajectoryTurn,
  TurnRecord,
  TurnStatus,
} from "../../ipc/types";

export type TrajectoryLane = "input" | "model" | "tool";
export type TrajectoryBadgeKind =
  | "system"
  | "context"
  | "user"
  | "model"
  | "assistant"
  | "tool"
  | "sub_tool";

export interface ModelCallInfo {
  step: number;
  model: string;
  protocol: string;
  effort: string | null;
  toolNames: string[];
  hasImage: boolean;
  messageCount: number;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  outputTokens: number | null;
  estimatedTokens: boolean;
  responseSummary: string | null;
  returnedTools: string[];
  requestPreview: string | null;
}

export interface ParsedRequestMessage {
  role: string;
  content: string;
  isImage?: boolean;
}

export interface TrajectoryRow {
  rowId: string;
  turnId: string;
  turnSeq: number;
  isFirstInTurn: boolean;
  turnStatus: TurnStatus;
  hasSnapshot: boolean;
  agentId: string;
  modelId: string | null;
  lane: TrajectoryLane;
  badge: TrajectoryBadgeKind;
  assistantPhase?: AssistantStepPhase;
  isError: boolean;
  isRunning: boolean;
  primaryText: string;
  toolName?: string;
  toolArgs?: string;
  hasScreenshot?: boolean;
  secondaryText: string;
  detailText: string;
  timestamp: string;
  completedAt: string | null;
  durationMs: number | null;
  toolCall?: ToolCallRecord;
  modelCall?: ModelCallInfo;
  searchHaystack: string;
}

export interface TrajectoryViewModel {
  summary: ThreadTrajectorySummary;
  turns: TrajectoryTurn[];
  rows: TrajectoryRow[];
  runningStartedAt: string | null;
}

const metricKeys = [
  "activeDurationMs", "turnCount", "callCount", "subCallCount", "modelSteps",
  "errorCount", "totalInputTokens", "totalOutputTokens", "totalCacheReadTokens",
] as const;
// Canonical pages are immutable. Weak keys let an evicted page release both
// its source text and its derived search/display strings without a global LRU.
const completedProjections = new WeakMap<TrajectoryTurn, {
  rows: TrajectoryRow[]; summary: ThreadTrajectorySummary;
}>();
const pageSummaries = new WeakMap<ThreadTrajectoryResponse, ThreadTrajectorySummary>();

// Cache immutable completed step rows inside a running turn so 60fps streaming
// deltas do not re-project earlier completed steps or tool calls.
type CachedRowEntry = {
  turnId: string;
  turnSeq: number;
  turnStatus: TurnStatus;
  hasSnapshot: boolean;
  agentId: string;
  modelId: string | null;
  prompt?: string;
  attachments?: TurnRecord["attachments"];
  row: TrajectoryRow;
};
const completedStepRowCache = new WeakMap<TrajectoryStep, CachedRowEntry>();
const completedToolRowCache = new WeakMap<ToolCallRecord, CachedRowEntry>();

function matchCachedRow(
  entry: CachedRowEntry | undefined,
  turn: TrajectoryTurn,
  checkPrompt = false
): TrajectoryRow | null {
  if (
    !entry ||
    entry.turnId !== turn.turnId ||
    entry.turnSeq !== turn.seq ||
    entry.turnStatus !== turn.status ||
    entry.hasSnapshot !== turn.hasSnapshot ||
    entry.agentId !== turn.agentId ||
    entry.modelId !== turn.modelId
  ) {
    return null;
  }
  if (checkPrompt && (entry.prompt !== turn.prompt || entry.attachments !== turn.attachments)) {
    return null;
  }
  return entry.row;
}

const EMPTY_MATCHED_IDS: ReadonlySet<string> = new Set();

function parseDurationMs(start: string, end?: string | null): number | null {
  if (!start || !end) return null;
  const s = Date.parse(start);
  const e = Date.parse(end);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return null;
  return e - s;
}

function oneLine(text: string, maxLen = 220): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function shortProtocol(proto: string): string {
  if (proto === "openai-responses") return "responses";
  if (proto === "openai-completions") return "completions";
  if (proto === "anthropic-messages") return "anthropic";
  if (proto === "google-generative-ai") return "gemini";
  return proto;
}

function renderMessageContent(val: unknown): { text: string; isImage: boolean } {
  if (typeof val === "string") {
    return { text: val, isImage: val.includes("[image/") && val.includes("omitted") };
  }
  if (Array.isArray(val)) {
    let hasImg = false;
    const parts = val.map((item) => {
      if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        if (obj.type === "input_image" || obj.type === "image_url" || obj.type === "image") {
          hasImg = true;
          const url = typeof obj.image_url === "string"
            ? obj.image_url
            : obj.image_url && typeof obj.image_url === "object"
              ? String((obj.image_url as Record<string, unknown>).url ?? "[image]")
              : typeof obj.source === "string"
                ? obj.source
                : "[image]";
          return url;
        }
        if (typeof obj.text === "string") return obj.text;
        if (typeof obj.inlineData === "string") {
          hasImg = true;
          return obj.inlineData;
        }
        return JSON.stringify(obj);
      }
      return String(item ?? "");
    });
    return { text: parts.join("\n"), isImage: hasImg };
  }
  if (val && typeof val === "object") {
    return { text: JSON.stringify(val, null, 2), isImage: false };
  }
  return { text: String(val ?? ""), isImage: false };
}

export function parseModelRequestMessages(requestPreview: string | null | undefined): ParsedRequestMessage[] {
  if (!requestPreview) return [];
  try {
    const body = JSON.parse(requestPreview) as Record<string, unknown>;
    const out: ParsedRequestMessage[] = [];

    if (typeof body.instructions === "string" && body.instructions.trim()) {
      out.push({ role: "instructions", content: body.instructions });
    }
    if (typeof body.system === "string" && body.system.trim()) {
      out.push({ role: "system", content: body.system });
    }
    if (body.systemInstruction && typeof body.systemInstruction === "object") {
      const si = body.systemInstruction as Record<string, unknown>;
      const rendered = renderMessageContent(si.parts ?? si);
      if (rendered.text.trim()) out.push({ role: "system", content: rendered.text });
    }

    const list = (Array.isArray(body.input)
      ? body.input
      : Array.isArray(body.messages)
        ? body.messages
        : Array.isArray(body.contents)
          ? body.contents
          : []) as unknown[];

    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const obj = entry as Record<string, unknown>;
      const type = typeof obj.type === "string" ? obj.type : "";
      if (type === "function_call") {
        const name = String(obj.name ?? "tool");
        const args = typeof obj.arguments === "string" ? obj.arguments : JSON.stringify(obj.arguments ?? {});
        out.push({ role: "tool_call", content: `${name}(${args})` });
        continue;
      }
      if (type === "function_call_output") {
        out.push({ role: "tool_result", content: String(obj.output ?? "") });
        continue;
      }
      const role = typeof obj.role === "string" ? obj.role : type || "item";
      const rendered = renderMessageContent(obj.content ?? obj.parts ?? obj);
      if (role === "assistant" && Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
        const callsText = (obj.tool_calls as Array<Record<string, unknown>>)
          .map((c) => {
            const fn = c.function as Record<string, unknown> | undefined;
            return `${fn?.name ?? c.name ?? "tool"}(${fn?.arguments ?? ""})`;
          })
          .join("\n");
        const combined = [rendered.text, callsText].filter(Boolean).join("\n");
        out.push({ role: "assistant", content: combined, isImage: rendered.isImage });
      } else if (rendered.text.trim() || rendered.isImage) {
        out.push({ role, content: rendered.text, isImage: rendered.isImage });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function splitToolCallDisplay(
  name: string,
  inputSummary: string
): { toolName: string; toolArgs: string; primaryText: string } {
  const toolName = name.trim() || "tool";
  const cleaned = oneLine(inputSummary, 180);
  if (!cleaned || cleaned.toLowerCase() === toolName.toLowerCase()) {
    return { toolName, toolArgs: "", primaryText: toolName };
  }
  let toolArgs = cleaned;
  if (cleaned.toLowerCase().startsWith(toolName.toLowerCase())) {
    const rest = cleaned.slice(toolName.length);
    if (/^[\s:(\[{=-]/.test(rest)) {
      toolArgs = rest.replace(/^[\s:=-]+/, "").trim();
    }
  }
  return {
    toolName,
    toolArgs,
    primaryText: toolArgs ? `${toolName} ${toolArgs}` : toolName,
  };
}

const TOOL_RECEIPT_SCREENSHOT_RE =
  /\s*screenshot=(?:"[^"\r\n]*[\\/]screenshots[\\/][^"\r\n]+\.(?:jpe?g|png)"|'[^'\r\n]*[\\/]screenshots[\\/][^'\r\n]+\.(?:jpe?g|png)')/gi;
const ANY_SCREENSHOT_PATH_RE =
  /(?:^|[\\/])screenshots[\\/][^"'`\s\\/\r\n]+\.(?:jpe?g|png)/i;

export function formatToolOutputPreview(outputPreview: string): {
  summary: string;
  hasScreenshot: boolean;
} {
  const trimmed = outputPreview.trim();
  if (!trimmed) return { summary: "", hasScreenshot: false };
  const hasScreenshot = ANY_SCREENSHOT_PATH_RE.test(trimmed);
  const compact = trimmed.replace(TOOL_RECEIPT_SCREENSHOT_RE, "").trim();
  return {
    summary: oneLine(compact || trimmed, 260),
    hasScreenshot,
  };
}

function synthesizeLiveTurn(
  turn: TurnRecord,
  liveSteps: TrajectoryStep[] | undefined
): TrajectoryTurn {
  const steps: TrajectoryStep[] = liveSteps && liveSteps.length > 0 ? liveSteps.slice() : [];
  if (steps.length === 0) {
    if (turn.prompt || turn.attachments.length > 0) {
      steps.push({ kind: "user", id: `${turn.turnId}:usr`, timestamp: turn.startedAt });
    }
    if (turn.reasoningText.trim()) {
      steps.push({
        kind: "assistant",
        id: `${turn.turnId}:live:r`,
        phase: "reasoning",
        text: turn.reasoningText,
        startedAt: turn.startedAt,
        completedAt: turn.completedAt,
      });
    }
    for (const call of turn.toolCalls) {
      steps.push({ kind: "tool", callId: call.callId });
    }
    if (turn.assistantText.trim()) {
      steps.push({
        kind: "assistant",
        id: `${turn.turnId}:live:t`,
        phase: "text",
        text: turn.assistantText,
        startedAt: turn.startedAt,
        completedAt: turn.completedAt,
      });
    }
  }
  return {
    turnId: turn.turnId,
    seq: turn.seq,
    agentId: turn.agentId,
    modelId: turn.modelId,
    reasoningEffort: turn.reasoningEffort,
    executionMode: turn.executionMode,
    status: turn.status,
    errorMessage: turn.errorMessage,
    prompt: turn.prompt,
    attachments: turn.attachments,
    steeringNotes: turn.steeringNotes,
    toolCalls: turn.toolCalls,
    usage: turn.usage,
    contextMode: turn.contextMode,
    reviewOfSeq: turn.reviewOfSeq,
    handoffFromAgentId: turn.handoffFromAgentId,
    hasSnapshot: !!(turn.preSnapshotRef && turn.postSnapshotRef),
    startedAt: turn.startedAt,
    completedAt: turn.completedAt,
    steps,
  };
}

export function buildTrajectoryViewModel(
  persisted: ThreadTrajectoryResponse | null,
  liveTurns: readonly TurnRecord[],
  liveStepsByTurn: Readonly<Record<string, TrajectoryStep[]>>
): TrajectoryViewModel {
  const turnsById = new Map<string, TrajectoryTurn>();
  if (persisted) {
    for (const t of persisted.turns) {
      turnsById.set(t.turnId, t);
    }
  }

  const idsBySeq = new Map([...turnsById.values()].map((turn) => [turn.seq, turn.turnId]));
  let runningStartedAt: string | null = null;
  for (const live of liveTurns) {
    const previousId = idsBySeq.get(live.seq);
    if (previousId && previousId !== live.turnId) {
      // A history edit replaces a suffix, not just an ID. Never display the
      // superseded turn alongside its replacement while the page refreshes.
      for (const [id, turn] of turnsById) if (turn.seq >= live.seq) {
        turnsById.delete(id);
        idsBySeq.delete(turn.seq);
      }
    }
    idsBySeq.set(live.seq, live.turnId);
    const isRunning = live.status === "running" || live.status === "pending";
    if (isRunning) {
      runningStartedAt = live.startedAt;
      turnsById.set(live.turnId, synthesizeLiveTurn(live, liveStepsByTurn[live.turnId]));
    } else if (!turnsById.has(live.turnId) ||
        ["running", "pending"].includes(turnsById.get(live.turnId)!.status)) {
      turnsById.set(live.turnId, synthesizeLiveTurn(live, liveStepsByTurn[live.turnId]));
    }
  }

  const turns = Array.from(turnsById.values()).sort((a, b) => a.seq - b.seq);
  const rows: TrajectoryRow[] = [];

  const summary: ThreadTrajectorySummary = {
    activeDurationMs: 0,
    turnCount: turns.length,
    callCount: 0,
    subCallCount: 0,
    modelSteps: 0,
    errorCount: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
  };

  for (const turn of turns) {
    const cached = completedProjections.get(turn);
    if (cached) {
      for (const key of metricKeys) summary[key] += cached.summary[key];
      for (const row of cached.rows) rows.push(row);
      continue;
    }
    const before = { ...summary };
    const rowStart = rows.length;
    const turnDur = parseDurationMs(turn.startedAt, turn.completedAt);
    if (turnDur !== null) summary.activeDurationMs += turnDur;
    if (turn.status === "failed") summary.errorCount += 1;
    if (turn.usage) {
      summary.totalInputTokens += turn.usage.inputTokens;
      summary.totalOutputTokens += turn.usage.outputTokens;
      summary.totalCacheReadTokens += turn.usage.cacheReadTokens;
    }

    const callById = new Map<string, ToolCallRecord>();
    for (const call of turn.toolCalls) {
      callById.set(call.callId, call);
      if (call.parentCallId) summary.subCallCount += 1;
      else summary.callCount += 1;
      if (call.status === "failed" || call.status === "denied") {
        summary.errorCount += 1;
      }
    }

    const turnIsRunning = turn.status === "running" || turn.status === "pending";
    let firstInTurn = true;
    const emittedToolIds = new Set<string>();

    const pushRow = (row: Omit<TrajectoryRow, "isFirstInTurn">): TrajectoryRow => {
      const built: TrajectoryRow = { ...row, isFirstInTurn: firstInTurn };
      rows.push(built);
      firstInTurn = false;
      return built;
    };

    const pushCachedOrBuild = (
      cached: TrajectoryRow | null,
      build: () => Omit<TrajectoryRow, "isFirstInTurn">,
      store: (row: TrajectoryRow) => void
    ) => {
      if (cached) {
        rows.push(cached.isFirstInTurn === firstInTurn ? cached : { ...cached, isFirstInTurn: firstInTurn });
        firstInTurn = false;
        return;
      }
      const built = pushRow(build());
      store(built);
    };

    const cacheEntryFor = (row: TrajectoryRow, includePrompt = false): CachedRowEntry => ({
      turnId: turn.turnId,
      turnSeq: turn.seq,
      turnStatus: turn.status,
      hasSnapshot: turn.hasSnapshot,
      agentId: turn.agentId,
      modelId: turn.modelId,
      ...(includePrompt ? { prompt: turn.prompt, attachments: turn.attachments } : {}),
      row,
    });

    const hasExplicitModelCalls = turn.steps.some((s) => s.kind === "model_call");

    for (const step of turn.steps) {
      if (step.kind === "system") {
        pushCachedOrBuild(
          matchCachedRow(completedStepRowCache.get(step), turn),
          () => {
            const primary = oneLine(step.summary);
            const detail = step.detail ?? step.summary;
            return {
              rowId: `${turn.turnId}:${step.id}`,
              turnId: turn.turnId,
              turnSeq: turn.seq,
              turnStatus: turn.status,
              hasSnapshot: turn.hasSnapshot,
              agentId: turn.agentId,
              modelId: turn.modelId,
              lane: "input",
              badge: "system",
              isError: false,
              isRunning: false,
              primaryText: primary,
              secondaryText: "",
              detailText: detail,
              timestamp: step.timestamp,
              completedAt: null,
              durationMs: null,
              searchHaystack: `system 系统 ${primary} ${detail}`.toLowerCase(),
            };
          },
          (row) => completedStepRowCache.set(step, cacheEntryFor(row))
        );
      } else if (step.kind === "context") {
        pushCachedOrBuild(
          matchCachedRow(completedStepRowCache.get(step), turn),
          () => {
            const primary = oneLine(step.summary);
            const detail = step.detail ?? step.summary;
            return {
              rowId: `${turn.turnId}:${step.id}`,
              turnId: turn.turnId,
              turnSeq: turn.seq,
              turnStatus: turn.status,
              hasSnapshot: turn.hasSnapshot,
              agentId: turn.agentId,
              modelId: turn.modelId,
              lane: "input",
              badge: "context",
              isError: false,
              isRunning: false,
              primaryText: primary,
              secondaryText: "",
              detailText: detail,
              timestamp: step.timestamp,
              completedAt: null,
              durationMs: null,
              searchHaystack: `context 上下文 ${step.event} ${primary} ${detail}`.toLowerCase(),
            };
          },
          (row) => completedStepRowCache.set(step, cacheEntryFor(row))
        );
      } else if (step.kind === "user") {
        pushCachedOrBuild(
          matchCachedRow(completedStepRowCache.get(step), turn, true),
          () => {
            const attachmentTag =
              turn.attachments.length > 0
                ? ` [${turn.attachments.map((a) => a.name).join(", ")}]`
                : "";
            const primary = oneLine(turn.prompt || attachmentTag.trim());
            const detail = `${turn.prompt}${attachmentTag ? `\n\nAttachments:${attachmentTag}` : ""}`;
            return {
              rowId: `${turn.turnId}:${step.id}`,
              turnId: turn.turnId,
              turnSeq: turn.seq,
              turnStatus: turn.status,
              hasSnapshot: turn.hasSnapshot,
              agentId: turn.agentId,
              modelId: turn.modelId,
              lane: "input",
              badge: "user",
              isError: false,
              isRunning: false,
              primaryText: primary,
              secondaryText: "",
              detailText: detail,
              timestamp: step.timestamp,
              completedAt: null,
              durationMs: null,
              searchHaystack: `user 用户 ${turn.prompt} ${attachmentTag}`.toLowerCase(),
            };
          },
          (row) => completedStepRowCache.set(step, cacheEntryFor(row, true))
        );
      } else if (step.kind === "model_call") {
        summary.modelSteps += 1;
        if (step.isError) summary.errorCount += 1;
        const canCache = Boolean(step.completedAt);
        pushCachedOrBuild(
          canCache ? matchCachedRow(completedStepRowCache.get(step), turn) : null,
          () => {
            const toolNames = step.toolNames ?? [];
            const returnedTools = step.returnedTools ?? [];
            const metaBits: string[] = [shortProtocol(step.protocol)];
            if (step.effort) metaBits.push(step.effort);
            if (toolNames.length > 0) metaBits.push(`${toolNames.length} tools`);
            if (step.hasImage) metaBits.push("+image");
            if (step.inputTokens != null && step.inputTokens > 0) {
              const tokStr = `in ${step.estimatedTokens ? "~" : ""}${formatCompactTokens(step.inputTokens)}`;
              metaBits.push(
                step.cacheReadTokens && step.cacheReadTokens > 0
                  ? `${tokStr} (cache ${formatCompactTokens(step.cacheReadTokens)})`
                  : tokStr
              );
            }
            const toolName = `#${step.step} ${step.model}`;
            const toolArgs = metaBits.join(" · ");
            const outBits: string[] = [];
            if (step.responseSummary) outBits.push(oneLine(step.responseSummary, 180));
            if (step.outputTokens != null && step.outputTokens > 0) {
              outBits.push(`out ${formatCompactTokens(step.outputTokens)}`);
            }
            const secondary = outBits.join(" · ");
            const primaryText = `${toolName} ${toolArgs}`;
            const isRun = turnIsRunning && !step.completedAt;
            return {
              rowId: `${turn.turnId}:${step.id}`,
              turnId: turn.turnId,
              turnSeq: turn.seq,
              turnStatus: turn.status,
              hasSnapshot: turn.hasSnapshot,
              agentId: turn.agentId,
              modelId: turn.modelId,
              lane: "model",
              badge: "model",
              isError: !!step.isError,
              isRunning: isRun,
              primaryText,
              toolName,
              toolArgs,
              secondaryText: secondary,
              detailText: step.requestPreview ?? "",
              timestamp: step.startedAt,
              completedAt: step.completedAt ?? null,
              durationMs: parseDurationMs(step.startedAt, step.completedAt),
              modelCall: {
                step: step.step,
                model: step.model,
                protocol: step.protocol,
                effort: step.effort ?? null,
                toolNames,
                hasImage: !!step.hasImage,
                messageCount: step.messageCount ?? 0,
                inputTokens: step.inputTokens ?? null,
                cacheReadTokens: step.cacheReadTokens ?? null,
                outputTokens: step.outputTokens ?? null,
                estimatedTokens: !!step.estimatedTokens,
                responseSummary: step.responseSummary ?? null,
                returnedTools,
                requestPreview: step.requestPreview ?? null,
              },
              searchHaystack: `model 模型 ${step.model} ${step.protocol} ${toolNames.join(" ")} ${step.responseSummary ?? ""} ${step.requestPreview ?? ""}`.toLowerCase(),
            };
          },
          (row) => {
            if (canCache) completedStepRowCache.set(step, cacheEntryFor(row));
          }
        );
      } else if (step.kind === "assistant") {
        if (!step.text.trim()) continue;
        if (!hasExplicitModelCalls) summary.modelSteps += 1;
        const canCache = Boolean(step.completedAt);
        pushCachedOrBuild(
          canCache ? matchCachedRow(completedStepRowCache.get(step), turn) : null,
          () => ({
            rowId: `${turn.turnId}:${step.id}`,
            turnId: turn.turnId,
            turnSeq: turn.seq,
            turnStatus: turn.status,
            hasSnapshot: turn.hasSnapshot,
            agentId: turn.agentId,
            modelId: turn.modelId,
            lane: "model",
            badge: "assistant",
            assistantPhase: step.phase,
            isError: false,
            isRunning: turnIsRunning && !step.completedAt,
            primaryText: oneLine(step.text),
            secondaryText: "",
            detailText: step.text,
            timestamp: step.startedAt,
            completedAt: step.completedAt ?? null,
            durationMs: parseDurationMs(step.startedAt, step.completedAt),
            searchHaystack: `ollie assistant 助手 ${step.phase} ${step.text}`.toLowerCase(),
          }),
          (row) => {
            if (canCache) completedStepRowCache.set(step, cacheEntryFor(row));
          }
        );
      } else if (step.kind === "tool") {
        const call = callById.get(step.callId);
        if (!call || emittedToolIds.has(call.callId)) continue;
        emittedToolIds.add(call.callId);
        const canCache = call.status !== "running";
        pushCachedOrBuild(
          canCache ? matchCachedRow(completedToolRowCache.get(call), turn) : null,
          () => {
            const isSub = !!call.parentCallId;
            const isErr = call.status === "failed" || call.status === "denied";
            const isRun = turnIsRunning && call.status === "running";
            const { toolName, toolArgs, primaryText: left } = splitToolCallDisplay(
              call.name,
              call.inputSummary
            );
            const formattedOut = formatToolOutputPreview(call.outputPreview);
            const right = formattedOut.summary
              ? formattedOut.summary
              : call.status === "denied"
                ? "Error: denied by user"
                : isRun
                  ? "running…"
                  : "";
            return {
              rowId: `${turn.turnId}:tool:${call.callId}`,
              turnId: turn.turnId,
              turnSeq: turn.seq,
              turnStatus: turn.status,
              hasSnapshot: turn.hasSnapshot,
              agentId: turn.agentId,
              modelId: turn.modelId,
              lane: "tool",
              badge: isSub ? "sub_tool" : "tool",
              isError: isErr,
              isRunning: isRun,
              primaryText: left,
              toolName,
              toolArgs,
              hasScreenshot: formattedOut.hasScreenshot,
              secondaryText: right,
              detailText: call.outputPreview,
              timestamp: call.startedAt,
              completedAt: call.completedAt,
              durationMs: parseDurationMs(call.startedAt, call.completedAt),
              toolCall: call,
              searchHaystack: `${isSub ? "sub_tool 子工具" : "tool 工具"} ${call.name.startsWith("ollie_tool_") ? "ollie_tool builtin 内置工具" : call.name.startsWith("ollie_mcp_") ? "ollie_mcp mcp 外部mcp" : ""} ${call.name} ${call.inputSummary} ${call.outputPreview} ${call.status}`.toLowerCase(),
            };
          },
          (row) => {
            if (canCache) completedToolRowCache.set(call, cacheEntryFor(row));
          }
        );
      }
    }

    // Ensure any tool calls not explicitly referenced in steps still render.
    for (const call of turn.toolCalls) {
      if (emittedToolIds.has(call.callId)) continue;
      emittedToolIds.add(call.callId);
      const canCache = call.status !== "running";
      pushCachedOrBuild(
        canCache ? matchCachedRow(completedToolRowCache.get(call), turn) : null,
        () => {
          const isSub = !!call.parentCallId;
          const isErr = call.status === "failed" || call.status === "denied";
          const isRun = turnIsRunning && call.status === "running";
          const { toolName, toolArgs, primaryText: left } = splitToolCallDisplay(
            call.name,
            call.inputSummary
          );
          const formattedOut = formatToolOutputPreview(call.outputPreview);
          const right = formattedOut.summary
            ? formattedOut.summary
            : call.status === "denied"
              ? "Error: denied by user"
              : isRun
                ? "running…"
                : "";
          return {
            rowId: `${turn.turnId}:tool:${call.callId}`,
            turnId: turn.turnId,
            turnSeq: turn.seq,
            turnStatus: turn.status,
            hasSnapshot: turn.hasSnapshot,
            agentId: turn.agentId,
            modelId: turn.modelId,
            lane: "tool",
            badge: isSub ? "sub_tool" : "tool",
            isError: isErr,
            isRunning: isRun,
            primaryText: left,
            toolName,
            toolArgs,
            hasScreenshot: formattedOut.hasScreenshot,
            secondaryText: right,
            detailText: call.outputPreview,
            timestamp: call.startedAt,
            completedAt: call.completedAt,
            durationMs: parseDurationMs(call.startedAt, call.completedAt),
            toolCall: call,
            searchHaystack: `${isSub ? "sub_tool 子工具" : "tool 工具"} ${call.name.startsWith("ollie_tool_") ? "ollie_tool builtin 内置工具" : call.name.startsWith("ollie_mcp_") ? "ollie_mcp mcp 外部mcp" : ""} ${call.name} ${call.inputSummary} ${call.outputPreview} ${call.status}`.toLowerCase(),
          };
        },
        (row) => {
          if (canCache) completedToolRowCache.set(call, cacheEntryFor(row));
        }
      );
    }

    if (turn.status === "failed" && turn.errorMessage) {
      const errMsg = turn.errorMessage;
      pushRow({
        rowId: `${turn.turnId}:turn_error`,
        turnId: turn.turnId,
        turnSeq: turn.seq,
        turnStatus: turn.status,
        hasSnapshot: turn.hasSnapshot,
        agentId: turn.agentId,
        modelId: turn.modelId,
        lane: "tool",
        badge: "context",
        isError: true,
        isRunning: false,
        primaryText: `Error: ${oneLine(errMsg, 220)}`,
        secondaryText: "",
        detailText: errMsg,
        timestamp: turn.completedAt ?? turn.startedAt,
        completedAt: turn.completedAt,
        durationMs: null,
        searchHaystack: `error failed 异常 失败 ${errMsg}`.toLowerCase(),
      });
    }
    if (!turnIsRunning) {
      const contribution = { ...summary };
      for (const key of metricKeys) contribution[key] -= before[key];
      completedProjections.set(turn, { rows: rows.slice(rowStart), summary: contribution });
    }
  }

  // A page carries full-thread metrics. Adjust only the visible in-flight
  // contribution instead of replacing the header totals with page totals.
  if (persisted && "historyEpoch" in persisted) {
    let baseline = pageSummaries.get(persisted);
    if (!baseline) {
      baseline = buildTrajectoryViewModel({
        threadId: persisted.threadId, turns: persisted.turns, summary: persisted.summary,
      }, [], {}).summary;
      pageSummaries.set(persisted, baseline);
    }
    for (const key of metricKeys) summary[key] += persisted.summary[key] - baseline[key];
  }
  return { summary, turns, rows, runningStartedAt };
}

export function filterTrajectoryRows(
  rows: readonly TrajectoryRow[],
  query: string,
  onlyErrors: boolean
): { matchedIds: ReadonlySet<string>; filteredRows: TrajectoryRow[]; isFiltered: boolean } {
  const normalized = query.trim().toLowerCase();
  const isFiltered = onlyErrors || normalized.length > 0;
  if (!isFiltered) {
    return {
      matchedIds: EMPTY_MATCHED_IDS,
      filteredRows: rows as TrajectoryRow[],
      isFiltered: false,
    };
  }
  const tokens = normalized ? normalized.split(/\s+/).filter(Boolean) : [];
  const matchedIds = new Set<string>();
  const filteredRows: TrajectoryRow[] = [];
  const seenTurns = new Set<number>();

  for (const row of rows) {
    if (onlyErrors && !row.isError) continue;
    if (tokens.length > 0 && !tokens.every((tok) => row.searchHaystack.includes(tok))) {
      continue;
    }
    matchedIds.add(row.rowId);
    const first = !seenTurns.has(row.turnSeq);
    seenTurns.add(row.turnSeq);
    filteredRows.push(first === row.isFirstInTurn ? row : { ...row, isFirstInTurn: first });
  }

  return { matchedIds, filteredRows, isFiltered: true };
}

/**
 * Redact home directory usernames and common credential/token patterns before
 * copying or exporting a trajectory report for sharing or badcase debugging.
 */
export function sanitizeTrajectoryText(input: string): string {
  if (!input) return input;
  return input
    // Redact macOS / Linux / Windows user home directories
    .replace(/\/Users\/[^/\s"'`]+/g, "~")
    .replace(/\/home\/[^/\s"'`]+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, "~")
    // Redact Bearer / API keys / GitHub & cloud tokens
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|x-api-key|authorization|token|secret)\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g, "[REDACTED]");
}

export function formatTrajectoryDuration(ms: number, locale: string): string {
  if (!Number.isFinite(ms) || ms <= 0) return locale === "zh-CN" ? "0s" : "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(totalSec < 10 ? 1 : 0)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

export function exportTrajectoryJson(
  vm: TrajectoryViewModel,
  threadTitle: string
): string {
  const payload = {
    exportedAt: new Date().toISOString(),
    sanitized: true,
    threadTitle: sanitizeTrajectoryText(threadTitle),
    summary: vm.summary,
    steps: vm.rows.map((row) => ({
      turnSeq: row.turnSeq,
      lane: row.lane,
      badge: row.badge,
      assistantPhase: row.assistantPhase ?? null,
      isError: row.isError,
      timestamp: row.timestamp,
      durationMs: row.durationMs,
      primary: sanitizeTrajectoryText(row.primaryText),
      secondary: row.secondaryText ? sanitizeTrajectoryText(row.secondaryText) : null,
      detail: row.detailText ? sanitizeTrajectoryText(row.detailText) : null,
      tool: row.toolCall
        ? {
            callId: row.toolCall.callId,
            parentCallId: row.toolCall.parentCallId ?? null,
            name: row.toolCall.name,
            kind: row.toolCall.kind,
            status: row.toolCall.status,
            inputSummary: sanitizeTrajectoryText(row.toolCall.inputSummary),
            outputPreview: sanitizeTrajectoryText(row.toolCall.outputPreview),
          }
        : null,
      modelCall: row.modelCall
        ? {
            step: row.modelCall.step,
            model: row.modelCall.model,
            protocol: row.modelCall.protocol,
            effort: row.modelCall.effort,
            toolNames: row.modelCall.toolNames,
            hasImage: row.modelCall.hasImage,
            inputTokens: row.modelCall.inputTokens,
            cacheReadTokens: row.modelCall.cacheReadTokens,
            outputTokens: row.modelCall.outputTokens,
            returnedTools: row.modelCall.returnedTools,
          }
        : null,
    })),
  };
  return JSON.stringify(payload, null, 2);
}

export function exportTrajectoryMarkdown(
  vm: TrajectoryViewModel,
  threadTitle: string,
  locale: string
): string {
  const zh = locale === "zh-CN";
  const badgeLabel: Record<TrajectoryBadgeKind, string> = zh
    ? {
        system: "系统",
        context: "上下文",
        user: "用户",
        model: "模型",
        assistant: "Ollie",
        tool: "工具",
        sub_tool: "子工具",
      }
    : {
        system: "System",
        context: "Context",
        user: "User",
        model: "Model",
        assistant: "Ollie",
        tool: "Tool",
        sub_tool: "Sub-tool",
      };

  const lines: string[] = [
    `# ${sanitizeTrajectoryText(threadTitle)} (${zh ? "执行轨迹" : "Trajectory"})`,
    "",
    `- **${zh ? "活跃耗时" : "Duration"}**: ${formatTrajectoryDuration(vm.summary.activeDurationMs, locale)}`,
    `- **${zh ? "轮次" : "Turns"}**: ${vm.summary.turnCount}`,
    `- **${zh ? "顶层调用" : "Calls"}**: ${vm.summary.callCount}`,
    `- **${zh ? "子调用" : "Sub-calls"}**: ${vm.summary.subCallCount}`,
    `- **${zh ? "异常数" : "Errors"}**: ${vm.summary.errorCount}`,
    "",
  ];

  let lastTurn = -1;
  for (const row of vm.rows) {
    if (row.turnSeq !== lastTurn) {
      lastTurn = row.turnSeq;
      lines.push(`## ${zh ? `第 ${row.turnSeq} 轮` : `Turn ${row.turnSeq}`}`);
      lines.push("");
    }
    const tag = badgeLabel[row.badge];
    const dur = row.durationMs != null ? ` (${formatTrajectoryDuration(row.durationMs, locale)})` : "";
    const primary = sanitizeTrajectoryText(row.primaryText);
    if (row.lane === "tool" && row.toolCall) {
      const secondary = row.secondaryText ? ` → ${sanitizeTrajectoryText(row.secondaryText)}` : "";
      const prefix = row.badge === "sub_tool" ? "  - " : "- ";
      lines.push(`${prefix}**[${tag}]** \`${primary}\`${dur}${secondary}`);
    } else {
      const phasePrefix = row.assistantPhase === "reasoning" ? "✦ " : "";
      lines.push(`- **[${tag}]**${dur} ${phasePrefix}${primary}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}
