/**
 * @fileoverview 零依赖内建 Loopback Auth HTTP MCP 编排网关（`POST /v2/mcp`）。
 *
 * 允许运行中的 CLI Agent（Codex / Claude / ACP）通过受控的短期每会话 Bearer Token
 * 调用 Ollie 原生多 Agent 编排工具：
 * - `ollie_list_agents`：发现当前宿主机可用 Agent 清单与能力位；
 * - `ollie_delegate_task`：派发异步子任务（强限嵌套深度 <= 2、子任务模式不超过父模式与项目上限）；
 * - `ollie_task_status`：查询子任务进度、最新摘要与文件变更足迹；
 * - `ollie_task_cancel`：中止当前父会话派发的在途子任务。
 */

import { randomBytes, randomUUID } from "node:crypto";
import {
  OLLIE_VERSION,
  clampExecutionModeToCeiling,
  normalizeAgentExecutionMode,
  type AgentExecutionMode,
} from "@ollie/contracts";
import type { DaemonRuntimeContext } from "../daemon/types.ts";

export interface McpSessionScope {
  readonly threadId: string;
  readonly turnId: string;
  readonly projectId: string | null;
  readonly depth: number;
  readonly parentMode: string;
}

export class McpSessionTokenRegistry {
  private readonly tokens = new Map<string, McpSessionScope>();

  issue(scope: McpSessionScope): string {
    const token = `omp_${randomBytes(24).toString("hex")}`;
    this.tokens.set(token, scope);
    return token;
  }

  verify(token: string | null | undefined): McpSessionScope | null {
    if (!token) return null;
    return this.tokens.get(token) ?? null;
  }

  revoke(token: string): void {
    this.tokens.delete(token);
  }

  revokeForThread(threadId: string): void {
    for (const [tok, scope] of this.tokens) {
      if (scope.threadId === threadId) {
        this.tokens.delete(tok);
      }
    }
  }

  clear(): void {
    this.tokens.clear();
  }
}

const MAX_DELEGATION_DEPTH = 2;

const MCP_TOOLS = [
  {
    name: "ollie_list_agents",
    description: "List available CLI agents registered in Ollie with their installation status and capabilities.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "ollie_delegate_task",
    description:
      "Delegate a focused subtask asynchronously to another Ollie agent in a child thread. Results will automatically wake the parent thread upon completion.",
    inputSchema: {
      type: "object",
      required: ["agentId", "prompt"],
      properties: {
        agentId: { type: "string", description: "Target agent id (e.g. codex, claude, antigravity, traex, dsh)" },
        modelId: { type: "string", description: "Optional model id; defaults to agent default" },
        title: { type: "string", description: "Short human-readable task title" },
        prompt: { type: "string", description: "Detailed subtask prompt" },
        mode: {
          type: "string",
          enum: ["plan", "supervised", "accept_edits", "auto"],
          description: "Requested unified execution mode (clamped to parent mode and project ceiling)",
        },
      },
    },
  },
  {
    name: "ollie_task_status",
    description: "Inspect status, latest answer excerpt, and diff footprint of a delegated child thread.",
    inputSchema: {
      type: "object",
      required: ["threadId"],
      properties: {
        threadId: { type: "string", description: "Child threadId returned by ollie_delegate_task" },
      },
    },
  },
  {
    name: "ollie_task_cancel",
    description: "Cancel a running or queued delegated child thread.",
    inputSchema: {
      type: "object",
      required: ["threadId"],
      properties: {
        threadId: { type: "string", description: "Child threadId to cancel" },
        reason: { type: "string", description: "Optional cancellation reason" },
      },
    },
  },
] as const;

function mcpToolText(payload: unknown, isError = false): Record<string, unknown> {
  return {
    content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * 处理单条 MCP JSON-RPC 2.0 请求并返回响应载荷（通知类请求返回 `null`）。
 */
export async function handleMcpJsonRpcRequest(
  ctx: DaemonRuntimeContext,
  scope: McpSessionScope,
  rawRequest: unknown,
): Promise<Record<string, unknown> | null> {
  if (!rawRequest || typeof rawRequest !== "object") {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid JSON-RPC request" },
    };
  }
  const req = rawRequest as Record<string, unknown>;
  const id = req.id as string | number | null | undefined;
  const method = typeof req.method === "string" ? req.method : "";
  const params = (req.params && typeof req.params === "object" ? req.params : {}) as Record<string, unknown>;

  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return null;
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "ollie-mcp", version: OLLIE_VERSION },
      },
    };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      result: { tools: MCP_TOOLS },
    };
  }

  if (method === "tools/call") {
    const toolName = typeof params.name === "string" ? params.name : "";
    const args = (params.arguments && typeof params.arguments === "object"
      ? params.arguments
      : {}) as Record<string, unknown>;

    try {
      const result = await executeMcpTool(ctx, scope, toolName, args);
      return { jsonrpc: "2.0", id: id ?? null, result };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        result: mcpToolText(err instanceof Error ? err.message : String(err), true),
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code: -32601, message: `Method '${method}' not found` },
  };
}

async function executeMcpTool(
  ctx: DaemonRuntimeContext,
  scope: McpSessionScope,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (toolName === "ollie_list_agents") {
    const list = await Promise.all(
      [...ctx.drivers.values()].map(async (driver) => {
        const probe = await driver.detectInstallation().catch(() => ({
          installed: false,
          binaryPath: null,
          version: null,
        }));
        return {
          agentId: driver.manifest.id,
          displayName: driver.manifest.displayName,
          protocol: driver.manifest.protocol ?? "generic-stdio",
          installed: probe.installed,
          version: probe.version,
          capabilities: driver.manifest.capabilities,
        };
      }),
    );
    return mcpToolText({ agents: list });
  }

  if (toolName === "ollie_delegate_task") {
    if (scope.depth >= MAX_DELEGATION_DEPTH) {
      return mcpToolText(
        `Delegation depth limit (${MAX_DELEGATION_DEPTH}) reached; cannot spawn deeper nested subtasks.`,
        true,
      );
    }
    const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!agentId || !ctx.drivers.has(agentId)) {
      return mcpToolText(`Unknown or unregistered agentId '${agentId}'.`, true);
    }
    if (!prompt) {
      return mcpToolText("Subtask prompt must be non-empty.", true);
    }
    const parentThread = ctx.state.threads.get(scope.threadId);
    const project = scope.projectId ? ctx.state.projects.get(scope.projectId) ?? null : null;
    const parentMode = normalizeAgentExecutionMode(scope.parentMode, "supervised");
    const requestedMode = normalizeAgentExecutionMode(
      typeof args.mode === "string" ? args.mode : parentMode,
      parentMode,
    );
    const clampedToParent: AgentExecutionMode = clampExecutionModeToCeiling(requestedMode, parentMode);
    const effectiveMode: AgentExecutionMode = clampExecutionModeToCeiling(
      clampedToParent,
      project?.maxExecutionMode,
    );
    const modelId =
      typeof args.modelId === "string" && args.modelId.trim() ? args.modelId.trim() : "default";
    const title =
      typeof args.title === "string" && args.title.trim()
        ? args.title.trim()
        : `[Subtask · ${agentId}] ${prompt.slice(0, 48)}`;

    const childThreadId = `th_sub_${randomUUID().slice(0, 10)}`;
    const turnId = `turn_${randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();

    ctx.dispatchInternalCommand(
      {
        type: "thread.create",
        threadId: childThreadId,
        projectId: parentThread?.projectId ?? scope.projectId,
        title,
        sourceSurface: parentThread?.sourceSurface ?? "web",
        preferredAgent: agentId,
        preferredModel: modelId,
        preferredAgentMode: effectiveMode,
        parentThreadId: scope.threadId,
        delegatedByTurnId: scope.turnId,
        delegationDepth: scope.depth + 1,
      },
      `mcp-delegate-thread-${childThreadId}`,
      now,
    );

    ctx.dispatchInternalCommand(
      {
        type: "turn.submit",
        threadId: childThreadId,
        turnId,
        promptText: prompt,
        agentOverride: agentId,
        modelOverride: modelId,
        agentModeOverride: effectiveMode,
      },
      `mcp-delegate-turn-${turnId}`,
      now,
    );

    return mcpToolText({
      childThreadId,
      turnId,
      agentId,
      modelId,
      mode: effectiveMode,
      delegationDepth: scope.depth + 1,
      status: "queued",
    });
  }

  if (toolName === "ollie_task_status") {
    const targetId = typeof args.threadId === "string" ? args.threadId.trim() : "";
    const child = ctx.state.threads.get(targetId);
    if (!child || child.parentThreadId !== scope.threadId) {
      return mcpToolText(`Delegated child thread '${targetId}' not found under current parent thread.`, true);
    }
    const turns = ctx.state.turnsByThread.get(targetId) ?? [];
    const latest = turns[turns.length - 1] ?? null;
    const fp = latest ? ctx.state.footprintsByTurn.get(latest.turnId) ?? null : null;
    return mcpToolText({
      threadId: child.threadId,
      title: child.title,
      agentId: child.preferredAgent,
      mode: child.preferredAgentMode ?? "supervised",
      runningTurnId: child.runningTurnId,
      latestTurn: latest
        ? {
            turnId: latest.turnId,
            state: latest.state,
            answerExcerpt: latest.answerText.slice(0, 1200),
            failureReason: latest.failureReason,
            filesChanged: fp?.filesChanged ?? [],
          }
        : null,
    });
  }

  if (toolName === "ollie_task_cancel") {
    const targetId = typeof args.threadId === "string" ? args.threadId.trim() : "";
    const child = ctx.state.threads.get(targetId);
    if (!child || child.parentThreadId !== scope.threadId) {
      return mcpToolText(`Delegated child thread '${targetId}' not found under current parent thread.`, true);
    }
    const turns = ctx.state.turnsByThread.get(targetId) ?? [];
    const active = [...turns]
      .reverse()
      .find(
        (t) =>
          t.state === "queued" ||
          t.state === "running" ||
          t.state === "awaiting_approval" ||
          t.state === "awaiting_question" ||
          t.state === "cooldown_waiting",
      );
    if (!active) {
      return mcpToolText({ threadId: targetId, cancelled: false, detail: "No active turn to cancel" });
    }
    const reason =
      typeof args.reason === "string" && args.reason.trim()
        ? args.reason.trim()
        : "Cancelled by parent task via ollie_task_cancel";
    ctx.dispatchInternalCommand(
      {
        type: "turn.cancel",
        threadId: targetId,
        turnId: active.turnId,
        reason,
      },
      `mcp-cancel-${active.turnId}-${randomUUID().slice(0, 6)}`,
    );
    return mcpToolText({ threadId: targetId, turnId: active.turnId, cancelled: true });
  }

  return mcpToolText(`Unknown MCP tool '${toolName}'.`, true);
}
