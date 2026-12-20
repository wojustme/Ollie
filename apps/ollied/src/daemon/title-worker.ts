/**
 * @fileoverview 会话首轮消息语义自动命名工作器（`queueKind: "title_gen"`）。
 *
 * 设计要点：
 * 1. **触发条件**：仅当顶层会话仍使用默认占位标题（如 `Scratch #1`、`<Project> #2`、`Quick Chat`、
 *    `New TUI Session`、`Untitled Thread`）且收到首条有效轮次（`turn.submit`）时，随同一事务入队；
 *    用户显式命名或委托派生子会话绝不自动覆盖；
 * 2. **并行非阻塞**：使用独立互斥键 `title:<threadId>`，与主回合 `agent_run` 并行执行，不阻塞首轮回答；
 * 3. **安全只读语义总结**：优先通过已注册驱动以只读 `purpose: "utility"` + `agentMode: "plan"` +
 *    Fail-Closed 权限拒绝 + 限时超时的方式调用 LLM 按用户语言提炼简洁语义标题；
 *    当驱动不可用、返回无效或超时时，平滑回落至确定性语义摘录（清理寒暄词与 Markdown 语法）；
 * 4. **手动重命名优先**：回写 `thread.rename` 前再次校验会话标题仍等于入队时的 `expectedTitle`，
 *    确保用户在后台生成期间主动改名后不会被晚到的自动标题覆盖。
 */

import type {
  AgentId,
  ReactorJobRecord,
  TurnAttachmentRef,
} from "@ollie/contracts";
import type { ReactorJobDraft } from "@ollie/storage";
import type { DaemonRuntimeContext } from "./types.ts";

const DEFAULT_AUTO_TITLE_TIMEOUT_MS = 20_000;
const MAX_TITLE_PROMPT_CHARS = 4_000;
const MAX_GENERATED_TITLE_CHARS = 48;
const MAX_RAW_CANDIDATE_CHARS = 120;

const STATIC_DEFAULT_TITLES = new Set([
  "untitled thread",
  "new session",
  "new chat",
  "new tui session",
  "quick chat",
]);

/** 转义正则表达式特殊字符，供项目名占位标题匹配使用。 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 判断会话当前标题是否属于系统自动生成的默认占位标题。
 */
export function isDefaultThreadTitle(title: string, projectName?: string | null): boolean {
  const trimmed = title.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  if (STATIC_DEFAULT_TITLES.has(lower)) return true;
  if (/^scratch\s+#\d+$/i.test(trimmed)) return true;
  if (projectName?.trim()) {
    const pattern = new RegExp(`^${escapeRegExp(projectName.trim())}\\s+#\\d+$`, "i");
    if (pattern.test(trimmed)) return true;
  }
  return false;
}

/**
 * 构造发送给只读辅助 LLM 的首轮语义标题提炼提示词。
 */
export function buildAutoTitlePrompt(
  promptText: string,
  attachmentNames: readonly string[] = [],
): string {
  const boundedPrompt = promptText.trim().slice(0, MAX_TITLE_PROMPT_CHARS);
  const lines = [
    "Generate a concise, semantic conversation title for the user's first message below.",
    "",
    "Rules:",
    '- Output ONLY the title text on a single line (no quotes, no markdown, no prefixes like "Title:", no trailing period).',
    "- Match the primary language of the user's message (Chinese: 6 to 18 characters; English: 3 to 7 words, max 48 characters).",
    '- Summarize the core topic or intent semantically rather than copying filler words (skip "帮我", "请问", "Can you", etc.).',
    "- Strictly read-only: do NOT call any tools, do NOT inspect files, and do NOT run commands.",
    "",
    "User's first message:",
    boundedPrompt || "(Attachment-only message)",
  ];
  if (attachmentNames.length > 0) {
    lines.push("", `Attached files: ${attachmentNames.slice(0, 8).join(", ")}`);
  }
  return lines.join("\n");
}

/**
 * 清洗并校验 LLM 返回的标题文本（兼容纯文本与 `{"title": "..."}` JSON 输出）。
 */
export function sanitizeGeneratedTitle(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let candidate = trimmed;

  // 兼容模型输出 fenced JSON 或纯 JSON `{"title": "..."}`
  const fencedJsonMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(candidate);
  const jsonSource = fencedJsonMatch ? fencedJsonMatch[1]!.trim() : candidate;
  if (jsonSource.startsWith("{") && jsonSource.endsWith("}")) {
    try {
      const parsed = JSON.parse(jsonSource) as { title?: unknown };
      if (typeof parsed?.title === "string" && parsed.title.trim()) {
        candidate = parsed.title.trim();
      }
    } catch {
      // 非合法 JSON 时按普通文本继续解析
    }
  }

  // 取首个非空有效行
  const firstLine = candidate
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("```"));
  if (!firstLine) return null;

  let cleaned = firstLine
    .replace(/^(?:title|session\s*title|chat\s*title|标题|会话标题|对话标题)\s*[:：\-—]\s*/i, "")
    .replace(/^#+\s+/, "")
    .replace(/\*\*|__|`/g, "")
    .trim();

  // 剥离成对引号或书名号
  const quotePairs: readonly [string, string][] = [
    ['"', '"'],
    ["'", "'"],
    ["“", "”"],
    ["「", "」"],
    ["『", "』"],
    ["《", "》"],
  ];
  for (const [open, close] of quotePairs) {
    if (cleaned.startsWith(open) && cleaned.endsWith(close) && cleaned.length > open.length + close.length) {
      cleaned = cleaned.slice(open.length, cleaned.length - close.length).trim();
    }
  }

  cleaned = cleaned
    .replace(/\s+/g, " ")
    .replace(/[。.;；:：!！]+$/u, "")
    .trim();

  if (cleaned.length < 2 || cleaned.length > MAX_RAW_CANDIDATE_CHARS) {
    return null;
  }

  if (cleaned.length > MAX_GENERATED_TITLE_CHARS) {
    cleaned = truncateCleanly(cleaned, MAX_GENERATED_TITLE_CHARS);
  }

  return cleaned.length >= 2 ? cleaned : null;
}

/** 判断文本是否以中日韩（CJK）字符为主，以区分中文截断与英文按词截断策略。 */
function isMostlyCjk(text: string): boolean {
  const cjkCount = (text.match(/[\u3400-\u9fff]/g) ?? []).length;
  return cjkCount > 0 && cjkCount * 3 >= text.length;
}

/** 按上限安全截断标题并在非 CJK 文本中尽量对齐词边界，避免截断英文单词中间。 */
function truncateCleanly(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const rawSlice = text.slice(0, Math.max(1, maxChars - 1));
  const nextChar = text[rawSlice.length] ?? "";
  const trimmedSlice = rawSlice.trimEnd();
  if (!isMostlyCjk(trimmedSlice) && /\S/.test(nextChar) && !/\s$/.test(rawSlice)) {
    const lastSpace = trimmedSlice.lastIndexOf(" ");
    if (lastSpace >= Math.floor(maxChars * 0.55)) {
      return `${trimmedSlice.slice(0, lastSpace).trimEnd()}…`;
    }
  }
  return `${trimmedSlice}…`;
}

/**
 * 确定性语义标题回落生成器：当辅助 LLM 不可用、失败或超时时，从首轮提问或附件名提炼干净简短的标题。
 */
export function deriveFallbackSemanticTitle(
  promptText: string,
  attachmentNames: readonly string[] = [],
): string | null {
  const stripped = promptText
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^\n]*?\)/g, (_m, alt: string) => alt.trim())
    .replace(/\[([^\]]+)\]\([^\n]*?\)/g, "$1")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+)/gm, "")
    .replace(/\*\*|__|~~|`/g, "")
    .trim();

  if (stripped) {
    const firstSegment =
      stripped
        .split(/[\r\n。！？!?]+/)
        .map((s) => s.trim())
        .find((s) => s.length > 0) ?? stripped;

    let cleaned = firstSegment
      .replace(/^(?:你好|您好|嗨|哈喽)[，,、\s]*/i, "")
      .replace(
        /^(?:请|麻烦你?|能否|能不能|可以|我想让你|我想|我要|请帮我|帮我|帮忙|请问)+(?:看一下|看下|查一下|查下|写一个|写一下|做一个|做一下|把)?/u,
        "",
      )
      .replace(
        /^(?:(?:hi|hello|hey|please|can you|could you|would you|help me|i want to|i need to|let's)[,:\s]+)+/i,
        "",
      )
      .replace(/\s+/g, " ")
      .replace(/^[，,、:：\-—\s]+|[，,、。.;；:：!！?？\s]+$/gu, "")
      .trim();

    if (cleaned.length < 2) {
      cleaned = firstSegment.replace(/\s+/g, " ").trim();
    }

    if (cleaned.length >= 2) {
      const limit = isMostlyCjk(cleaned) ? 24 : 40;
      return truncateCleanly(cleaned, limit);
    }
  }

  const firstAttachment = attachmentNames.find((name) => name.trim().length > 0)?.trim();
  if (firstAttachment) {
    const label =
      attachmentNames.length > 1
        ? `${firstAttachment} 等 ${attachmentNames.length} 个附件`
        : `分析 ${firstAttachment}`;
    return truncateCleanly(label, 36);
  }

  return null;
}

/**
 * 在 `turn.submit` 同事务中按需构造首轮语义自动命名 Reactor 任务草案。
 */
export function maybeBuildTitleGenJobDraft(
  ctx: DaemonRuntimeContext,
  threadId: string,
  input: {
    turnId: string;
    promptText: string;
    attachments?: readonly TurnAttachmentRef[];
    agentOverride?: AgentId;
    modelOverride?: string;
  },
): ReactorJobDraft | null {
  if (ctx.config.autoTitle?.enabled === false) {
    return null;
  }

  const thread = ctx.state.threads.get(threadId);
  if (!thread || thread.parentThreadId) {
    return null;
  }

  // 仅针对首轮有效提问触发（排除已有历史回合的后续提问）
  const existingTurns = (ctx.state.turnsByThread.get(threadId) ?? []).filter(
    (t) => t.state !== "discarded",
  );
  if (existingTurns.length > 0) {
    return null;
  }

  const project = thread.projectId ? ctx.state.projects.get(thread.projectId) ?? null : null;
  if (!isDefaultThreadTitle(thread.title, project?.name)) {
    return null;
  }

  const attachmentNames = (input.attachments ?? [])
    .map((a) => a.name.trim())
    .filter(Boolean)
    .slice(0, 8);
  if (!input.promptText.trim() && attachmentNames.length === 0) {
    return null;
  }

  const concurrencyKey = `title:${threadId}`;
  const activeJob = ctx.store.db
    .prepare(
      `SELECT job_id FROM reactor_jobs
       WHERE queue_kind = 'title_gen'
         AND concurrency_key = ?
         AND status IN ('pending', 'leased')
       LIMIT 1`,
    )
    .get(concurrencyKey) as { job_id: string } | undefined;
  if (activeJob) {
    return null;
  }

  return {
    queueKind: "title_gen",
    concurrencyKey,
    priority: 120,
    payload: {
      threadId,
      turnId: input.turnId,
      expectedTitle: thread.title,
      promptText: input.promptText.slice(0, MAX_TITLE_PROMPT_CHARS),
      attachmentNames,
      agentId: input.agentOverride ?? thread.preferredAgent,
      modelId: input.modelOverride ?? thread.preferredModel,
    },
  };
}

/**
 * 解析用于只读语义标题生成的驱动 ID：
 * 优先取 `autoTitle.agentId` 配置，其次沿用首轮所用 Agent（跳过不适合轻量文本任务的 `dsh`），
 * 最后回退至首个已注册的非 DSH 驱动。
 */
function resolveUtilityDriverId(
  ctx: DaemonRuntimeContext,
  preferredAgentId: AgentId,
): AgentId | null {
  const configured = ctx.config.autoTitle?.agentId;
  if (configured && configured !== "dsh" && ctx.drivers.has(configured)) {
    return configured;
  }
  if (preferredAgentId !== "dsh" && ctx.drivers.has(preferredAgentId)) {
    return preferredAgentId;
  }
  for (const candidateId of ctx.drivers.keys()) {
    if (candidateId !== "dsh") {
      return candidateId;
    }
  }
  return null;
}

/**
 * 调用已注册驱动在隔离只读 `purpose: "utility"` 会话中生成语义标题，异常/超时返回 `null`。
 */
async function tryAuxiliaryLlmTitle(input: {
  ctx: DaemonRuntimeContext;
  job: ReactorJobRecord;
  threadId: string;
  preferredAgentId: AgentId;
  preferredModelId: string;
  promptText: string;
  attachmentNames: readonly string[];
}): Promise<string | null> {
  const targetAgentId = resolveUtilityDriverId(input.ctx, input.preferredAgentId);
  if (!targetAgentId) return null;

  const driver = input.ctx.drivers.get(targetAgentId);
  if (!driver) return null;

  const modelId =
    input.ctx.config.autoTitle?.modelId ??
    (targetAgentId === input.preferredAgentId ? input.preferredModelId : "default") ??
    "default";
  const timeoutMs = Math.max(50, input.ctx.config.autoTitle?.timeoutMs ?? DEFAULT_AUTO_TITLE_TIMEOUT_MS);
  const account = input.ctx.accountPool.selectAccount(targetAgentId, null);
  const titlePrompt = buildAutoTitlePrompt(input.promptText, input.attachmentNames);

  let sessionRef: string | null = null;
  let disposed = false;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const disposeOnce = (ref: string) => {
    if (disposed) return;
    disposed = true;
    void driver.dispose(ref).catch(() => {});
  };

  const runPromise: Promise<string | null> = (async () => {
    const ref = await driver.ensureSession(null, {
      threadId: input.threadId,
      projectId: null,
      workspaceRoot: input.ctx.blobsDir,
      ...(account ? { account } : {}),
      modelId,
      purpose: "utility",
    });
    sessionRef = ref;
    if (timedOut || input.ctx.isClosed()) {
      disposeOnce(ref);
      return null;
    }
    const outcome = await driver.runTurn(
      ref,
      {
        turnId: `title_${input.job.jobId}`,
        promptText: titlePrompt,
        modelId,
        agentMode: "plan",
      },
      [],
      {
        emit: async () => {},
        requestPermission: async () => ({
          decision: "deny",
          reason: "Semantic title generation runs in strict read-only mode",
        }),
      },
    );
    if (outcome.status !== "completed") {
      return null;
    }
    return sanitizeGeneratedTitle(outcome.answerText);
  })().catch(() => null);

  const timeoutPromise = new Promise<"__timeout__">((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      if (sessionRef) {
        void driver.abort(sessionRef).catch(() => {});
      }
      resolve("__timeout__");
    }, timeoutMs);
    timer.unref();
  });

  try {
    const raced = await Promise.race([runPromise, timeoutPromise]);
    if (raced === "__timeout__" || raced === null) {
      return null;
    }
    return raced;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    if (sessionRef) {
      disposeOnce(sessionRef);
    }
  }
}

/**
 * 执行一条已租约的 `title_gen` Reactor 任务：基于首轮提问生成语义标题并经单写管线广播 `thread.renamed`。
 */
export async function executeTitleGenJob(
  ctx: DaemonRuntimeContext,
  job: ReactorJobRecord,
): Promise<void> {
  const threadId = String(job.payload.threadId ?? "");
  const turnId = String(job.payload.turnId ?? "");
  const expectedTitle = String(job.payload.expectedTitle ?? "");
  const promptText = String(job.payload.promptText ?? "");
  const attachmentNames = Array.isArray(job.payload.attachmentNames)
    ? job.payload.attachmentNames.filter((v): v is string => typeof v === "string")
    : [];
  const preferredAgentId = String(job.payload.agentId ?? "codex") as AgentId;
  const preferredModelId = String(job.payload.modelId ?? "default");

  try {
    if (ctx.isClosed()) return;
    const initialThread = ctx.state.threads.get(threadId);
    if (!initialThread || initialThread.parentThreadId || initialThread.title !== expectedTitle) {
      ctx.store.completeReactorJob(job.jobId);
      return;
    }

    const llmTitle = await tryAuxiliaryLlmTitle({
      ctx,
      job,
      threadId,
      preferredAgentId,
      preferredModelId,
      promptText,
      attachmentNames,
    });

    if (ctx.isClosed()) return;

    const resolvedTitle = llmTitle ?? deriveFallbackSemanticTitle(promptText, attachmentNames);

    // 提交前二次校验：若用户在生成期间已手动改名或删除会话，放弃覆盖
    const latestThread = ctx.state.threads.get(threadId);
    if (
      !latestThread ||
      latestThread.parentThreadId ||
      latestThread.title !== expectedTitle ||
      !resolvedTitle ||
      resolvedTitle === latestThread.title
    ) {
      ctx.store.completeReactorJob(job.jobId);
      return;
    }

    ctx.dispatchInternalCommand(
      {
        type: "thread.rename",
        threadId,
        title: resolvedTitle,
      },
      `auto-title-${threadId}-${turnId || job.jobId}`,
    );
    ctx.store.completeReactorJob(job.jobId);
  } catch (err) {
    if (!ctx.isClosed()) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.store.failReactorJob(job.jobId, message);
    }
  }
}
