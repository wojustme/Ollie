/**
 * @module @ollie/agents/protocol/normalizer
 *
 * 多协议 CLI 输出行统一归一化解析器。
 *
 * 支持将以下 5 类异构协议（及纯文本降级输出）解析为统一的 `ParsedProtocolEvent[]`：
 * 1. OpenAI Codex App-Server JSON-RPC（`thread/started`、`item/*`、`turn/completed`、`thread/tokenUsage/updated`）；
 * 2. Antigravity (`agy acp`) & Traex (`traex acp serve`) ACP v1 JSON-RPC（`session/update`、`session/request_permission`）；
 * 3. Claude Code `stream-json`（`system`、`stream_event` SSE 包装、`content_block_*`、`assistant`、`user`/`tool_result`、`result`）；
 * 4. DeepSeek Harness (DSH) Headless `--json`（`session`、`thinking`、`text`、`tool_call`、`tool_result`、`status`、`final`）；
 * 5. 非 JSON 纯文本行降级为 `text_delta`，确保无结构化输出时仍可平滑展示回复。
 */

import { randomUUID } from "node:crypto";
import type { ApprovalOption, TurnPlanStep, UserQuestionItem } from "@ollie/contracts";
import {
  extractTextContent,
  extractUsageRecord,
  summarizeToolInput,
  truncateOutputPreview,
  truncateSummary,
  type ParsedProtocolEvent,
} from "./shared.ts";

function normalizePlanStepStatus(raw: unknown): TurnPlanStep["status"] {
  const s = String(raw ?? "").toLowerCase().trim();
  if (s === "completed" || s === "done" || s === "finished") return "completed";
  if (s === "in_progress" || s === "in-progress" || s === "running" || s === "active") return "in_progress";
  if (s === "skipped" || s === "cancelled" || s === "canceled" || s === "failed" || s === "error") return "skipped";
  return "pending";
}

function normalizePlanSteps(rawItems: unknown): TurnPlanStep[] {
  if (!Array.isArray(rawItems)) return [];
  const steps: TurnPlanStep[] = [];
  rawItems.forEach((item, idx) => {
    if (!item || typeof item !== "object") return;
    const rec = item as Record<string, unknown>;
    const title = String(rec.content ?? rec.step ?? rec.title ?? rec.text ?? rec.description ?? "").trim();
    if (!title) return;
    const id = String(rec.id ?? `step_${idx + 1}`).trim() || `step_${idx + 1}`;
    steps.push({
      id,
      title,
      status: normalizePlanStepStatus(rec.status),
    });
  });
  return steps;
}

function normalizeQuestionItems(rawQuestions: unknown): UserQuestionItem[] {
  if (!Array.isArray(rawQuestions)) return [];
  const items: UserQuestionItem[] = [];
  rawQuestions.forEach((raw, idx) => {
    if (!raw || typeof raw !== "object") return;
    const rec = raw as Record<string, unknown>;
    const question = String(rec.question ?? rec.prompt ?? rec.text ?? "").trim();
    if (!question) return;
    const id = String(rec.id ?? rec.header ?? `q_${idx + 1}`).trim() || `q_${idx + 1}`;
    const header = typeof rec.header === "string" && rec.header.trim() ? rec.header.trim() : undefined;
    const multiSelect = Boolean(rec.multiSelect ?? rec.multi_select);
    const rawOpts = Array.isArray(rec.options) ? rec.options : [];
    const options = rawOpts
      .map((opt) => {
        if (typeof opt === "string") return { label: opt };
        if (opt && typeof opt === "object") {
          const o = opt as Record<string, unknown>;
          const label = String(o.label ?? o.value ?? o.name ?? "").trim();
          if (!label) return null;
          const desc = typeof o.description === "string" && o.description.trim() ? o.description.trim() : undefined;
          return { label, ...(desc ? { description: desc } : {}) };
        }
        return null;
      })
      .filter((x): x is { label: string; description?: string } => x !== null);
    items.push({
      id,
      ...(header ? { header } : {}),
      question,
      options,
      ...(multiSelect ? { multiSelect: true } : {}),
    });
  });
  return items;
}

function extractApprovalOptions(params: Record<string, unknown>): ApprovalOption[] | undefined {
  const rawOptions = Array.isArray(params.options) ? params.options : [];
  if (rawOptions.length === 0) return undefined;
  const options: ApprovalOption[] = [];
  for (const raw of rawOptions) {
    if (!raw || typeof raw !== "object") continue;
    const o = raw as Record<string, unknown>;
    const id = String(o.optionId ?? o.id ?? "").trim();
    if (!id) continue;
    const label = String(o.name ?? o.label ?? o.title ?? id).trim() || id;
    const rawKind = String(o.kind ?? "").toLowerCase();
    let kind: ApprovalOption["kind"] = "other";
    if (rawKind.includes("allow_always") || rawKind.includes("always")) kind = "allow_always";
    else if (rawKind.includes("allow")) kind = "allow_once";
    else if (rawKind.includes("reject") || rawKind.includes("deny")) kind = "deny";
    options.push({ optionId: id, label, kind });
  }
  return options.length > 0 ? options : undefined;
}

/** 从 Codex `item/started` / `item/completed` 中提取语义化工具名（MCP 工具拼装为 `server.tool`） */
function extractCodexToolName(params: Record<string, unknown>, item?: Record<string, unknown>): string {
  if (typeof params.toolName === "string" && params.toolName.trim()) return params.toolName.trim();
  if (item?.type === "mcpToolCall") {
    const server = typeof item.server === "string" ? item.server.trim() : "";
    const tool = typeof item.tool === "string" ? item.tool.trim() : "";
    if (server && tool) return `${server}.${tool}`;
    if (tool) return tool;
  }
  if (typeof item?.toolName === "string" && item.toolName.trim()) return item.toolName.trim();
  if (typeof item?.type === "string" && item.type.trim()) return item.type.trim();
  if (typeof params.name === "string" && params.name.trim()) return params.name.trim();
  return "tool";
}

/** 从 Codex 工具项中提取单行摘要（兼容 Shell 命令、检索词、文件变更清单与 MCP 参数） */
function extractCodexToolSummary(params: Record<string, unknown>, item?: Record<string, unknown>): string {
  if (typeof params.summary === "string" && params.summary.trim()) {
    return truncateSummary(params.summary);
  }
  if (typeof params.command === "string" && params.command.trim()) {
    return truncateSummary(params.command);
  }
  if (item) {
    if (typeof item.command === "string" && item.command.trim()) {
      return truncateSummary(item.command);
    }
    if (Array.isArray(item.command) && item.command.length > 0) {
      return truncateSummary(item.command.map(String).join(" "));
    }
    if (typeof item.query === "string" && item.query.trim()) {
      return truncateSummary(item.query);
    }
    if (Array.isArray(item.changes) && item.changes.length > 0) {
      return summarizeToolInput("fileChange", { changes: item.changes });
    }
    if (item.arguments !== undefined) {
      const s = summarizeToolInput(extractCodexToolName(params, item), item.arguments);
      if (s) return s;
    }
    if (typeof item.title === "string" && item.title.trim()) {
      return truncateSummary(item.title);
    }
  }
  if (params.input !== undefined) {
    return summarizeToolInput(extractCodexToolName(params, item), params.input);
  }
  return "";
}

/** 从 Codex 工具完成帧提取原始输出（优先错误，其次聚合输出 / stdout+stderr / 文件变更 diff） */
function extractCodexToolOutput(params: Record<string, unknown>, item?: Record<string, unknown>): unknown {
  if (params.outputPreview !== undefined) return params.outputPreview;
  if (params.output !== undefined) return params.output;
  if (params.result !== undefined) return params.result;
  if (params.error !== undefined) return params.error;
  if (!item) return undefined;
  if (item.error !== undefined && item.error !== null) return item.error;
  if (item.aggregatedOutput !== undefined) return item.aggregatedOutput;
  if (item.output !== undefined) return item.output;
  if (item.stdout !== undefined || item.stderr !== undefined) {
    return { stdout: item.stdout, stderr: item.stderr };
  }
  if (item.result !== undefined) return item.result;
  if (Array.isArray(item.changes) && item.changes.length > 0) {
    const lines = item.changes
      .map((c) => {
        if (!c || typeof c !== "object") return "";
        const rec = c as Record<string, unknown>;
        const kind = typeof rec.kind === "string" ? rec.kind : "change";
        const path = typeof rec.path === "string" ? rec.path : "";
        const diff = typeof rec.diff === "string" ? rec.diff : "";
        return diff ? `${path}\n${diff}` : path ? `${kind}: ${path}` : "";
      })
      .filter(Boolean);
    if (lines.length > 0) return lines.join("\n");
  }
  return undefined;
}

/** 从 ACP v1 `tool_call` / `tool_call_update` 中提炼精简摘要（优先标题，回退入参与位置路径） */
function extractAcpToolSummary(update: Record<string, unknown>): string {
  const title = typeof update.title === "string" ? update.title.trim() : "";
  if (title) return truncateSummary(title);
  const fromInput = summarizeToolInput(String(update.kind ?? "tool"), update.rawInput ?? update.input);
  if (fromInput) return fromInput;
  if (Array.isArray(update.locations) && update.locations.length > 0) {
    const paths = update.locations
      .map((loc) => (loc && typeof loc === "object" ? String((loc as Record<string, unknown>).path ?? "") : ""))
      .filter(Boolean);
    if (paths.length > 0) return truncateSummary(paths.slice(0, 3).join(", "));
  }
  return "";
}

/** 从 ACP v1 `tool_call_update` 中提取原始输出文本 */
function extractAcpToolOutput(update: Record<string, unknown>): unknown {
  if (update.error !== undefined && update.error !== null) return update.error;
  if (update.content !== undefined) {
    const text = extractTextContent(update.content);
    if (text.trim()) return text;
  }
  if (update.rawOutput !== undefined) return update.rawOutput;
  if (update.output !== undefined) return update.output;
  if (update.result !== undefined) return update.result;
  return undefined;
}

/** 提取 ACP v1 工具涉及的文件路径（合并 `locations` 与 `diff` 内容块路径） */
function extractAcpLocations(update: Record<string, unknown>): string[] {
  const paths = new Set<string>();
  if (Array.isArray(update.locations)) {
    for (const loc of update.locations) {
      if (loc && typeof loc === "object" && typeof (loc as Record<string, unknown>).path === "string") {
        const p = ((loc as Record<string, unknown>).path as string).trim();
        if (p) paths.add(p);
      }
    }
  }
  if (Array.isArray(update.content)) {
    for (const block of update.content) {
      if (block && typeof block === "object" && (block as Record<string, unknown>).type === "diff") {
        const p = String((block as Record<string, unknown>).path ?? "").trim();
        if (p) paths.add(p);
      }
    }
  }
  return [...paths];
}

/**
 * 解析单条已反序列化的 JSON 协议对象，返回零条或多条归一化事件。
 * 一条 Claude `assistant` / `user` 消息可能同时包含文本、多个工具调用与用量统计，因此返回数组。
 */
function parseJsonProtocolObject(obj: Record<string, unknown>): ParsedProtocolEvent[] {
  // === 分支 1：JSON-RPC / ACP 通知与请求帧（携带 `method` + `params`） ===
  if (typeof obj.method === "string") {
    const method = obj.method;
    const params = (typeof obj.params === "object" && obj.params !== null
      ? obj.params
      : {}) as Record<string, unknown>;

    if (method === "session/ready" || method === "thread/started") {
      const threadObj = params.thread as Record<string, unknown> | undefined;
      const ref = String(params.sessionId ?? params.threadId ?? threadObj?.id ?? params.id ?? "");
      return ref ? [{ kind: "session_ready", sessionRef: ref }] : [];
    }

    // ACP v1 `session/update` 统一通知包（`agy acp` / `traex acp serve`）
    if (method === "session/update") {
      const update = params.update as Record<string, unknown> | undefined;
      if (update && typeof update.sessionUpdate === "string") {
        const su = update.sessionUpdate;
        if (su === "agent_message_chunk") {
          const content = update.content as Record<string, unknown> | undefined;
          const text = typeof content?.text === "string" ? content.text : "";
          return text ? [{ kind: "text_delta", text }] : [];
        }
        if (su === "agent_thought_chunk" || su === "thought_chunk") {
          const content = update.content as Record<string, unknown> | undefined;
          const text = typeof content?.text === "string" ? content.text : "";
          return text ? [{ kind: "thinking_delta", text }] : [];
        }
        if (su === "tool_call") {
          const toolName = String(update.kind ?? update.title ?? "tool");
          return [
            {
              kind: "tool_started",
              callId: String(update.toolCallId ?? randomUUID()),
              toolName,
              summary: extractAcpToolSummary(update),
              ...(update.rawInput !== undefined ? { toolInput: update.rawInput } : {}),
            },
          ];
        }
        if (su === "tool_call_update") {
          const status = String(update.status ?? "");
          if (status === "completed" || status === "failed") {
            const toolName = String(update.kind ?? update.title ?? "");
            const summary = extractAcpToolSummary(update);
            const outputPreview = truncateOutputPreview(extractAcpToolOutput(update));
            const locations = extractAcpLocations(update);
            const lowerKind = toolName.toLowerCase();
            const filesRead = locations.length > 0 && lowerKind === "read" ? locations : undefined;
            const filesChanged =
              locations.length > 0 && (lowerKind === "edit" || lowerKind === "write" || lowerKind === "delete")
                ? locations
                : undefined;
            return [
              {
                kind: "tool_completed",
                callId: String(update.toolCallId ?? randomUUID()),
                toolName: toolName || "tool",
                ...(summary ? { summary } : {}),
                outputPreview,
                status: status === "failed" ? "failed" : "completed",
                ...(filesRead ? { filesRead } : {}),
                ...(filesChanged ? { filesChanged } : {}),
              },
            ];
          }
          if (status === "in_progress" || status === "running") {
            const text = extractTextContent(update.content ?? update.delta ?? update.output);
            if (text.trim()) {
              return [
                {
                  kind: "tool_output_delta",
                  callId: String(update.toolCallId ?? ""),
                  text,
                  stream: "stdout",
                },
              ];
            }
          }
          return [];
        }
        if (su === "plan") {
          const steps = normalizePlanSteps(update.entries ?? update.steps ?? update.plan);
          return steps.length > 0 ? [{ kind: "plan_updated", planSteps: steps }] : [];
        }
        if (su === "usage_update") {
          const meta = update._meta as { antigravity?: { turnUsage?: unknown } } | undefined;
          const usage = extractUsageRecord(meta?.antigravity?.turnUsage ?? update.usage ?? params.usage);
          return usage ? [{ kind: "usage", usage }] : [];
        }
        return [];
      }

      const delta = String(params.delta ?? params.text ?? "");
      return delta ? [{ kind: "text_delta", text: delta }] : [];
    }

    if (method === "item/commandExecution/outputDelta" || method === "tool/outputDelta") {
      const callId = String(params.itemId ?? params.callId ?? params.id ?? "");
      const delta = typeof params.delta === "string" ? params.delta : typeof params.text === "string" ? params.text : "";
      const stream = params.stream === "stderr" ? "stderr" : "stdout";
      return callId && delta ? [{ kind: "tool_output_delta", callId, text: delta, stream }] : [];
    }
    if (method === "turn/plan/updated" || method === "plan/updated") {
      const steps = normalizePlanSteps(params.plan ?? params.steps ?? params.entries);
      return steps.length > 0 ? [{ kind: "plan_updated", planSteps: steps }] : [];
    }
    if (method === "item/tool/requestUserInput" || method === "session/request_user_input") {
      const questions = normalizeQuestionItems(params.questions);
      if (questions.length > 0) {
        return [
          {
            kind: "question_request",
            permissionId: String(obj.id ?? params.requestId ?? randomUUID()),
            permissionFrameType: "jsonrpc",
            questions,
            riskDetail: params,
          },
        ];
      }
      return [];
    }
    if (method === "item/agentMessage/delta" || method === "text/delta") {
      const delta = String(params.delta ?? params.text ?? "");
      return delta ? [{ kind: "text_delta", text: delta }] : [];
    }
    if (
      method === "item/reasoning/delta" ||
      method === "item/reasoning/summaryTextDelta" ||
      method === "thinking/delta"
    ) {
      const delta = String(params.delta ?? params.text ?? "");
      return delta ? [{ kind: "thinking_delta", text: delta }] : [];
    }
    if (method === "item/started" || method === "tool/started") {
      const item = params.item as Record<string, unknown> | undefined;
      // 过滤非工具类 Codex 内部项，防止用户消息、助手正文或思考节点误渲染为工具操作步骤
      if (item && (item.type === "userMessage" || item.type === "agentMessage" || item.type === "reasoning")) {
        return [];
      }
      const toolName = extractCodexToolName(params, item);
      const summary = extractCodexToolSummary(params, item);
      return [
        {
          kind: "tool_started",
          callId: String(params.callId ?? item?.id ?? params.id ?? randomUUID()),
          toolName,
          summary,
          ...(item?.arguments !== undefined
            ? { toolInput: item.arguments }
            : params.input !== undefined
              ? { toolInput: params.input }
              : {}),
        },
      ];
    }
    if (method === "item/completed" || method === "tool/completed") {
      const item = params.item as Record<string, unknown> | undefined;
      if (item && (item.type === "userMessage" || item.type === "reasoning")) {
        return [];
      }
      if (item && item.type === "agentMessage") {
        const content = Array.isArray(item.content) ? item.content : [];
        const text = content
          .map((c) =>
            typeof c === "object" && c !== null && (c as Record<string, unknown>).type === "text"
              ? String((c as Record<string, unknown>).text ?? "")
              : "",
          )
          .join("");
        const directText = typeof item.text === "string" ? item.text : text;
        return directText ? [{ kind: "final_answer", text: directText }] : [];
      }
      const toolName = extractCodexToolName(params, item);
      const summary = extractCodexToolSummary(params, item);
      const outputPreview = truncateOutputPreview(extractCodexToolOutput(params, item));
      const cmdObj = params.commandRun as { command?: unknown; exitCode?: unknown } | undefined;
      const itemCommand =
        typeof item?.command === "string"
          ? item.command
          : Array.isArray(item?.command)
            ? item.command.map(String).join(" ")
            : undefined;
      const commandRun =
        cmdObj && typeof cmdObj.command === "string"
          ? { command: cmdObj.command, exitCode: Number(cmdObj.exitCode ?? 0) }
          : itemCommand
            ? { command: itemCommand, exitCode: Number(item?.exitCode ?? 0) }
            : undefined;
      const filesChangedFromItem = Array.isArray(item?.changes)
        ? item.changes
            .map((c) => (c && typeof c === "object" ? String((c as Record<string, unknown>).path ?? "") : ""))
            .filter(Boolean)
        : undefined;
      const filesChanged = Array.isArray(params.filesChanged)
        ? params.filesChanged.map(String)
        : filesChangedFromItem && filesChangedFromItem.length > 0
          ? filesChangedFromItem
          : undefined;
      const isFailed = Boolean(
        item?.status === "failed" ||
          item?.status === "declined" ||
          item?.error ||
          params.status === "failed" ||
          params.status === "error" ||
          params.isError === true ||
          (commandRun && Number.isFinite(commandRun.exitCode) && commandRun.exitCode !== 0),
      );
      return [
        {
          kind: "tool_completed",
          callId: String(params.callId ?? item?.id ?? params.id ?? randomUUID()),
          toolName,
          ...(summary ? { summary } : {}),
          outputPreview,
          status: isFailed ? "failed" : "completed",
          ...(Array.isArray(params.filesRead) ? { filesRead: params.filesRead.map(String) } : {}),
          ...(filesChanged ? { filesChanged } : {}),
          ...(commandRun ? { commandRun } : {}),
        },
      ];
    }
    if (
      method === "item/commandExecution/requestApproval" ||
      method === "item/fileChange/requestApproval" ||
      method === "session/request_permission" ||
      method === "permission/request"
    ) {
      const toolCall = params.toolCall as Record<string, unknown> | undefined;
      const approvalOptions = extractApprovalOptions(params);
      return [
        {
          kind: "permission_request",
          permissionId: String(obj.id ?? params.requestId ?? randomUUID()),
          permissionFrameType: "jsonrpc",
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
          ...(approvalOptions ? { approvalOptions } : {}),
        },
      ];
    }
    if (method === "turn/completed" || method === "session/completed") {
      const turnObj = params.turn as Record<string, unknown> | undefined;
      const turnError = turnObj?.error as Record<string, unknown> | undefined;
      if (turnObj?.status === "failed" || turnError) {
        const msg = String(turnError?.message ?? "Turn failed");
        if (/429|rate[_ ]?limit|usage limit/i.test(msg)) {
          return [{ kind: "rate_limited", text: msg, resetAt: null }];
        }
        return [{ kind: "error", text: msg }];
      }
      const text = typeof params.text === "string" ? params.text : undefined;
      return text !== undefined ? [{ kind: "final_answer", text }] : [];
    }
    if (method === "error") {
      const errObj = params.error as Record<string, unknown> | undefined;
      const msg = String(errObj?.message ?? params.message ?? "Agent protocol error");
      if (/429|rate[_ ]?limit|usage limit/i.test(msg)) {
        return [{ kind: "rate_limited", text: msg, resetAt: null }];
      }
      return [{ kind: "error", text: msg }];
    }
    if (method === "thread/tokenUsage/updated") {
      const tokenUsage = (params.tokenUsage as Record<string, unknown> | undefined)?.total;
      const usage = extractUsageRecord(tokenUsage);
      if (usage) {
        return [{ kind: "usage", usage }];
      }
    }
    return [];
  }

  // === 分支 2：Claude Code `stream-json` 与 DSH Headless `--json`（携带 `type` 字段） ===
  const type = typeof obj.type === "string" ? obj.type : "";

  // Claude `--include-partial-messages` 将 Anthropic SSE 事件包装在 `stream_event.event` 内，递归拆包
  if (type === "stream_event" && obj.event && typeof obj.event === "object" && !Array.isArray(obj.event)) {
    return parseJsonProtocolObject(obj.event as Record<string, unknown>);
  }

  if (type === "system" && typeof obj.session_id === "string") {
    return [{ kind: "session_ready", sessionRef: obj.session_id }];
  }
  if (type === "session" && typeof obj.sessionId === "string") {
    return [{ kind: "session_ready", sessionRef: obj.sessionId }];
  }

  if (type === "content_block_start") {
    const block = obj.content_block as Record<string, unknown> | undefined;
    if (block?.type === "tool_use") {
      const toolName = String(block.name ?? "tool");
      return [
        {
          kind: "tool_started",
          callId: String(block.id ?? randomUUID()),
          toolName,
          summary: summarizeToolInput(toolName, block.input),
          ...(block.input !== undefined ? { toolInput: block.input } : {}),
        },
      ];
    }
    return [];
  }

  if (type === "content_block_delta") {
    const deltaObj = obj.delta as Record<string, unknown> | undefined;
    if (deltaObj?.type === "text_delta" && typeof deltaObj.text === "string") {
      return [{ kind: "text_delta", text: deltaObj.text }];
    }
    if (deltaObj?.type === "thinking_delta" && typeof deltaObj.thinking === "string") {
      return [{ kind: "thinking_delta", text: deltaObj.thinking }];
    }
    return [];
  }

  if (type === "message_delta") {
    const usage = extractUsageRecord(obj.usage);
    return usage ? [{ kind: "usage", usage }] : [];
  }

  if (type === "assistant") {
    const msg = (obj.message && typeof obj.message === "object" ? obj.message : obj) as Record<string, unknown>;
    const content = Array.isArray(msg.content) ? msg.content : [];
    const events: ParsedProtocolEvent[] = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking) {
        events.push({ kind: "thinking_delta", text: b.thinking, isMessageSnapshot: true });
      } else if (b.type === "text" && typeof b.text === "string" && b.text) {
        events.push({ kind: "text_delta", text: b.text, isMessageSnapshot: true });
      } else if (b.type === "tool_use") {
        const toolName = String(b.name ?? "tool");
        events.push({
          kind: "tool_started",
          callId: String(b.id ?? randomUUID()),
          toolName,
          summary: summarizeToolInput(toolName, b.input),
          ...(b.input !== undefined ? { toolInput: b.input } : {}),
        });
        // 识别 Claude `TodoWrite` 或 `update_plan` 工具调用，实时提炼结构化计划步骤
        if (
          (toolName === "TodoWrite" || toolName === "update_plan") &&
          b.input &&
          typeof b.input === "object"
        ) {
          const inp = b.input as Record<string, unknown>;
          const steps = normalizePlanSteps(inp.todos ?? inp.plan ?? inp.steps);
          if (steps.length > 0) {
            events.push({ kind: "plan_updated", planSteps: steps });
          }
        }
      }
    }
    const usage = extractUsageRecord(msg.usage ?? obj.usage);
    if (usage) {
      events.push({ kind: "usage", usage });
    }
    return events;
  }

  if (type === "user") {
    const msg = (obj.message && typeof obj.message === "object" ? obj.message : obj) as Record<string, unknown>;
    const content = Array.isArray(msg.content) ? msg.content : [];
    const events: ParsedProtocolEvent[] = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "tool_result") {
        const isFailed = Boolean(b.is_error || b.isError);
        const outputPreview = truncateOutputPreview(b.content ?? b.output ?? b.result);
        events.push({
          kind: "tool_completed",
          callId: String(b.tool_use_id ?? b.callId ?? b.id ?? randomUUID()),
          toolName: String(b.name ?? b.tool_name ?? ""),
          outputPreview,
          status: isFailed ? "failed" : "completed",
        });
      }
    }
    return events;
  }

  if (type === "tool_use" || type === "tool_call") {
    const toolName = String(obj.name ?? obj.tool ?? obj.tool_name ?? "tool");
    const toolInput = obj.input ?? obj.arguments;
    return [
      {
        kind: "tool_started",
        callId: String(obj.id ?? obj.callId ?? obj.call_id ?? randomUUID()),
        toolName,
        summary:
          typeof obj.summary === "string" && obj.summary.trim()
            ? truncateSummary(obj.summary)
            : summarizeToolInput(toolName, toolInput),
        ...(toolInput !== undefined ? { toolInput } : {}),
      },
    ];
  }

  if (type === "tool_result") {
    const isFailed = Boolean(
      obj.is_error ||
        obj.isError ||
        obj.status === "error" ||
        obj.status === "failed" ||
        (obj.error !== undefined && obj.error !== null),
    );
    const outputPreview = truncateOutputPreview(obj.error ?? obj.content ?? obj.result ?? obj.output);
    const summary = typeof obj.summary === "string" && obj.summary.trim() ? truncateSummary(obj.summary) : undefined;
    return [
      {
        kind: "tool_completed",
        callId: String(obj.tool_use_id ?? obj.callId ?? obj.call_id ?? obj.id ?? randomUUID()),
        toolName: String(obj.name ?? obj.tool ?? obj.tool_name ?? obj.toolName ?? ""),
        ...(summary ? { summary } : {}),
        outputPreview,
        status: isFailed ? "failed" : "completed",
      },
    ];
  }

  // DSH Headless `--json` 专属事件帧
  if (type === "thinking" && typeof obj.text === "string" && obj.text) {
    return [{ kind: "thinking_delta", text: obj.text }];
  }
  if (type === "text" && typeof obj.text === "string" && obj.text) {
    return [{ kind: "text_delta", text: obj.text }];
  }
  if (type === "status" && obj.usage) {
    const usage = extractUsageRecord(obj.usage);
    return usage ? [{ kind: "usage", usage }] : [];
  }
  if (type === "final") {
    const text = typeof obj.text === "string" ? obj.text : "";
    const sessionRef = typeof obj.sessionId === "string" ? obj.sessionId : undefined;
    return [
      {
        kind: "final_answer",
        text,
        ...(sessionRef ? { sessionRef } : {}),
      },
    ];
  }

  if (type === "control_request" || type === "permission_request") {
    const req = (obj.request as Record<string, unknown> | undefined) ?? obj;
    const toolName = String(
      req.tool_name ?? req.toolName ?? req.tool ?? obj.tool_name ?? obj.toolName ?? obj.tool ?? "tool",
    );
    const toolInput = req.input ?? req.arguments ?? obj.input ?? obj.arguments;
    const reqId = String(
      obj.request_id ??
        obj.requestId ??
        req.request_id ??
        req.requestId ??
        obj.id ??
        req.id ??
        randomUUID(),
    );
    // 识别 Claude Code `AskUserQuestion` 结构化提问控制帧
    if (
      (toolName === "AskUserQuestion" || req.subtype === "ask_user_question") &&
      toolInput &&
      typeof toolInput === "object"
    ) {
      const questions = normalizeQuestionItems((toolInput as Record<string, unknown>).questions);
      if (questions.length > 0) {
        return [
          {
            kind: "question_request",
            permissionId: reqId,
            permissionFrameType: type,
            toolName,
            questions,
            riskDetail: req,
          },
        ];
      }
    }
    const summary =
      typeof req.summary === "string" && req.summary.trim()
        ? truncateSummary(req.summary)
        : typeof req.command === "string" && req.command.trim()
          ? truncateSummary(req.command)
          : summarizeToolInput(toolName, toolInput) ||
            JSON.stringify(toolInput ?? {}).slice(0, 160);
    return [
      {
        kind: "permission_request",
        permissionId: reqId,
        permissionFrameType: type,
        toolName,
        summary,
        riskDetail: req,
      },
    ];
  }

  if (type === "result") {
    const isError = Boolean(obj.is_error);
    const resultText = typeof obj.result === "string" ? obj.result : "";
    if (isError && /429|rate[_ ]?limit|usage limit/i.test(resultText)) {
      return [
        {
          kind: "rate_limited",
          text: resultText,
          resetAt: typeof obj.reset_at === "string" ? obj.reset_at : null,
        },
      ];
    }
    if (isError) {
      return [{ kind: "error", text: resultText || "Agent returned error result" }];
    }
    const usage = extractUsageRecord(obj.usage, Number(obj.duration_ms ?? 0));
    const sessionRef = typeof obj.session_id === "string" ? obj.session_id : undefined;
    return [
      {
        kind: "final_answer",
        text: resultText,
        ...(sessionRef ? { sessionRef } : {}),
        ...(usage ? { usage } : {}),
      },
    ];
  }

  if (type === "error") {
    const msg = String((obj.error as Record<string, unknown> | undefined)?.message ?? obj.message ?? "Unknown agent error");
    if (/429|rate[_ ]?limit|usage limit/i.test(msg)) {
      return [
        {
          kind: "rate_limited",
          text: msg,
          resetAt: typeof obj.reset_at === "string" ? obj.reset_at : null,
        },
      ];
    }
    return [{ kind: "error", text: msg }];
  }

  return [];
}

/**
 * 将单行 CLI stdout（NDJSON 或纯文本）解析为一条或多条标准 `ParsedProtocolEvent`。
 * 适用于需要完整消费复合帧（如 Claude `assistant` 同时含正文 + `tool_use` + `usage`）的运行器。
 */
export function parseCliProtocolLineEvents(line: string): ParsedProtocolEvent[] {
  const trimmed = line.trim();
  if (!trimmed) {
    return [];
  }

  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return [{ kind: "text_delta", text: `${line}\n` }];
    }
    obj = parsed as Record<string, unknown>;
  } catch {
    // 非 JSON 行降级为纯文本输出增量（兼容 DSH 或自定义 CLI 的纯文本模式）
    return [{ kind: "text_delta", text: `${line}\n` }];
  }

  return parseJsonProtocolObject(obj);
}

/**
 * 将单行 CLI stdout 解析为其主事件（向后兼容单事件调用方与单元测试）。
 * 若该行不包含任何有效协议事件，返回 `{ kind: "ignore" }`。
 */
export function parseCliProtocolLine(line: string): ParsedProtocolEvent {
  const events = parseCliProtocolLineEvents(line);
  return events[0] ?? { kind: "ignore" };
}
