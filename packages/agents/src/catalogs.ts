/**
 * @module @ollie/agents/catalogs
 *
 * 五大内置 CLI Agent 的静态模型目录、工作模式基线，以及 Codex 动态模型列表解析与对齐算法。
 *
 * 职责边界：
 * 1. 为未安装或尚未联网探测的 CLI 提供开箱即用的模型与模式目录（供 `/api/doctor` 与前端选择器渲染）；
 * 2. 解析 `codex app-server` 返回的 `model/list` JSON-RPC 结果，过滤隐藏模型并保证存在合法默认项；
 * 3. 在每轮启动前校验请求模型与推理强度是否位于当前账号可访问目录内，防止历史会话遗留或
 *    `~/.codex/config.toml` 中的陈旧模型名导致 `model_not_in_accessible_catalog` 400 报错。
 */

import type { AgentModeDescriptor, AgentModelDescriptor } from "@ollie/agent-sdk";
import type { BuiltinAgentId } from "@ollie/contracts";

/** 驱动层可识别的推理强度档位枚举 */
export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";

/** 合法推理强度白名单，用于过滤底层协议中未知或异常的档位字符串 */
const VALID_REASONING_EFFORTS = new Set<string>([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
]);

/**
 * 解析 `codex app-server` `model/list` JSON-RPC 响应为标准 `AgentModelDescriptor[]`。
 *
 * 兼容多种字段命名（`data` / `models` / 顶层数组；`camelCase` 与 `snake_case`），
 * 自动过滤 `hidden: true` 或 `visibility: "hide"` 的内部模型，并在缺省时将首项设为默认模型。
 */
export function parseCodexModelListResponse(raw: unknown): AgentModelDescriptor[] {
  if (!raw || typeof raw !== "object") return [];
  const obj = raw as Record<string, unknown>;
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(obj.data)
      ? obj.data
      : Array.isArray(obj.models)
        ? obj.models
        : [];

  const seen = new Set<string>();
  const parsed: AgentModelDescriptor[] = [];

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (entry.hidden === true || entry.visibility === "hide") continue;

    const id = String(entry.model ?? entry.id ?? entry.slug ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const displayName = String(entry.displayName ?? entry.display_name ?? id).trim() || id;
    const rawContext = entry.contextWindow ?? entry.context_window;
    const contextWindow = typeof rawContext === "number" && Number.isFinite(rawContext) ? rawContext : null;

    const rawEfforts = Array.isArray(entry.supportedReasoningEfforts)
      ? entry.supportedReasoningEfforts
      : Array.isArray(entry.supported_reasoning_levels)
        ? entry.supported_reasoning_levels
        : [];
    const supportedReasoningEfforts: ReasoningEffort[] = [];
    for (const eff of rawEfforts) {
      const value =
        typeof eff === "string"
          ? eff
          : eff && typeof eff === "object"
            ? String((eff as Record<string, unknown>).reasoningEffort ?? (eff as Record<string, unknown>).effort ?? "")
            : "";
      if (VALID_REASONING_EFFORTS.has(value) && !supportedReasoningEfforts.includes(value as ReasoningEffort)) {
        supportedReasoningEfforts.push(value as ReasoningEffort);
      }
    }

    const rawDefaultEffort = entry.defaultReasoningEffort ?? entry.default_reasoning_level;
    const defaultReasoningEffort =
      typeof rawDefaultEffort === "string" && VALID_REASONING_EFFORTS.has(rawDefaultEffort)
        ? (rawDefaultEffort as ReasoningEffort)
        : supportedReasoningEfforts[0];

    const isDefault = Boolean(entry.isDefault ?? entry.is_default);

    parsed.push({
      id,
      displayName,
      contextWindow,
      ...(isDefault ? { isDefault: true } : {}),
      ...(supportedReasoningEfforts.length > 0 ? { supportedReasoningEfforts } : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    });
  }

  // 兜底保障：确保目录非空时必定有且至少有一个 `isDefault` 模型供选择器默认选中
  if (parsed.length > 0 && !parsed.some((m) => m.isDefault)) {
    const first = parsed[0]!;
    parsed[0] = { ...first, isDefault: true };
  }

  return parsed;
}

/**
 * 解析并校准本轮发往 `codex app-server` 的最终 `modelId` 与 `reasoningEffort`。
 *
 * 容错策略：
 * - 若请求的模型存在于 `availableModels`，直接采用；否则自动回退至账号默认可用模型，
 *   防止跨账号轮换或本地 `~/.codex/config.toml` 配置过旧引发 400 `model_not_in_accessible_catalog`；
 * - 若请求的推理强度不在目标模型支持列表中，自动降级为该模型的 `defaultReasoningEffort`。
 */
export function resolveCodexTurnModelAndEffort(
  requestedModel: string | undefined,
  requestedEffort: string | undefined,
  availableModels: readonly AgentModelDescriptor[],
): { modelId?: string; reasoningEffort?: string } {
  const defaultModel = availableModels.find((m) => m.isDefault) ?? availableModels[0] ?? null;
  let chosen: AgentModelDescriptor | null = null;

  if (requestedModel && requestedModel !== "default") {
    const matched = availableModels.find((m) => m.id === requestedModel);
    if (matched) {
      chosen = matched;
    } else if (defaultModel) {
      chosen = defaultModel;
    } else {
      return {
        modelId: requestedModel,
        ...(requestedEffort && requestedEffort !== "default" ? { reasoningEffort: requestedEffort } : {}),
      };
    }
  } else if (defaultModel) {
    chosen = defaultModel;
  }

  let resolvedEffort: string | undefined;
  if (requestedEffort && requestedEffort !== "default") {
    if (
      chosen?.supportedReasoningEfforts &&
      chosen.supportedReasoningEfforts.length > 0 &&
      !chosen.supportedReasoningEfforts.includes(requestedEffort as ReasoningEffort)
    ) {
      resolvedEffort = chosen.defaultReasoningEffort;
    } else {
      resolvedEffort = requestedEffort;
    }
  }

  return {
    ...(chosen ? { modelId: chosen.id } : {}),
    ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
  };
}

/** 五大内置 CLI Agent 的静态模型基线目录（当动态探测不可用或未触发时作为兜底） */
export const BUILTIN_AGENT_MODELS: Readonly<Record<BuiltinAgentId, readonly AgentModelDescriptor[]>> = {
  codex: [
    {
      id: "gpt-6.1-sol",
      displayName: "GPT-6.1-Sol",
      contextWindow: 256_000,
      isDefault: true,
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
      id: "gpt-5.6-sol",
      displayName: "GPT-5.6-Sol",
      contextWindow: 256_000,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      defaultReasoningEffort: "low",
    },
    {
      id: "gpt-5.6-terra",
      displayName: "GPT-5.6-Terra",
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
    {
      id: "gpt-5.5",
      displayName: "GPT-5.5",
      contextWindow: 256_000,
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
    },
  ],
  claude: [
    {
      id: "claude-sonnet-4-6",
      displayName: "Claude Sonnet 4.6",
      contextWindow: 200_000,
      isDefault: true,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      defaultReasoningEffort: "medium",
    },
    {
      id: "claude-opus-4-6",
      displayName: "Claude Opus 4.6",
      contextWindow: 200_000,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      defaultReasoningEffort: "high",
    },
    {
      id: "claude-haiku-4-5",
      displayName: "Claude Haiku 4.5",
      contextWindow: 200_000,
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "low",
    },
    {
      id: "claude-sonnet-4-5",
      displayName: "Claude Sonnet 4.5",
      contextWindow: 200_000,
      supportedReasoningEfforts: ["low", "medium", "high", "max"],
      defaultReasoningEffort: "medium",
    },
  ],
  traex: [
    {
      id: "Doubao-Seed-2.2-turbo",
      displayName: "Doubao Seed 2.2 Turbo",
      contextWindow: 256_000,
      isDefault: true,
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
    },
    {
      id: "Seed-Code-UltraFast",
      displayName: "Seed Code UltraFast",
      contextWindow: 256_000,
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
    },
    {
      id: "Doubao-Seed-Evolving",
      displayName: "Doubao Seed Evolving",
      contextWindow: 256_000,
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "high",
    },
    {
      id: "DeepSeek-V4.1-Flash-1214",
      displayName: "DeepSeek V4.1 Flash",
      contextWindow: 128_000,
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
    },
    {
      id: "GPT-6.2-Astra",
      displayName: "GPT-6.2-Astra",
      contextWindow: 256_000,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
      defaultReasoningEffort: "medium",
    },
    {
      id: "Kimi-K3.1-Pro",
      displayName: "Kimi K3.1 Pro",
      contextWindow: 256_000,
      supportedReasoningEfforts: ["low", "medium", "high"],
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
  dsh: [
    {
      id: "deepseek-flash",
      displayName: "DeepSeek Flash",
      contextWindow: 128_000,
      isDefault: true,
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
    },
    {
      id: "deepseek-reasoner",
      displayName: "DeepSeek Reasoner",
      contextWindow: 128_000,
      supportedReasoningEfforts: ["low", "medium", "high", "max"],
      defaultReasoningEffort: "high",
    },
    {
      id: "deepseek-chat",
      displayName: "DeepSeek Chat",
      contextWindow: 128_000,
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
    },
  ],
};

/** 五大内置 CLI Agent 的工作模式与权限预设目录 */
export const BUILTIN_AGENT_MODES: Readonly<Record<BuiltinAgentId, readonly AgentModeDescriptor[]>> = {
  codex: [
    { id: "default", displayName: "Default", description: "Ask before edits/commands per policy", isDefault: true },
    { id: "plan", displayName: "Plan", description: "Research and outline before editing" },
  ],
  claude: [
    { id: "default", displayName: "Default", description: "Ask before edits and commands", isDefault: true },
    { id: "acceptEdits", displayName: "Accept edits", description: "Auto-approve workspace file edits" },
    { id: "plan", displayName: "Plan", description: "Read-only research and planning before edits" },
    { id: "auto", displayName: "Auto", description: "Auto-approve safe tool actions" },
  ],
  traex: [
    { id: "default", displayName: "Default", description: "Ask before edits and commands", isDefault: true },
    { id: "accept-edits", displayName: "Accept edits", description: "Auto-approve workspace file edits" },
    { id: "plan", displayName: "Plan", description: "Analyze and propose changes before editing" },
  ],
  antigravity: [
    { id: "default", displayName: "Default", description: "Ask before edits and commands", isDefault: true },
    { id: "accept-edits", displayName: "Accept edits", description: "Auto-approve workspace file edits" },
    { id: "auto", displayName: "Auto", description: "Auto-approve edits and safe commands" },
    { id: "plan", displayName: "Plan", description: "Plan carefully before executing" },
  ],
  dsh: [
    { id: "default", displayName: "Default", description: "Default DeepSeek Harness permission preset", isDefault: true },
    { id: "workspace-write", displayName: "Workspace write", description: "Allow writes inside the workspace" },
    { id: "read-only", displayName: "Read only", description: "Inspect files without modifying the workspace" },
  ],
};
