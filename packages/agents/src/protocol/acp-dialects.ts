/**
 * @module @ollie/agents/protocol/acp-dialects
 *
 * 薄层声明式 ACP 方言映射表（Antigravity / Traex / DSH / Generic ACP）。
 * 负责：
 * 1. 将 Ollie 统一的 4 档执行模式（`plan | supervised | accept_edits | auto`）翻译为目标 ACP 端点的原生 `mode` 值；
 * 2. 从 `session/new` / `session/load` 响应的 `configOptions` 中被动提取真实可用模型、思考档位与支持模式目录。
 */

import type { AgentModelDescriptor } from "@ollie/agent-sdk";
import { normalizeAgentExecutionMode, type AgentExecutionMode } from "@ollie/contracts";

export interface AcpDialect {
  readonly id: string;
  readonly modeCandidates: Readonly<Record<AgentExecutionMode, readonly string[]>>;
  readonly thoughtConfigId: string;
  readonly modelConfigId: string;
  readonly modeConfigId: string;
}

const DEFAULT_MODE_CANDIDATES: Readonly<Record<AgentExecutionMode, readonly string[]>> = {
  plan: ["plan", "planning", "read-only", "read_only"],
  supervised: ["default", "ask", "supervised", "normal"],
  accept_edits: ["accept-edits", "acceptEdits", "accept_edits", "code", "workspace-write"],
  auto: ["auto", "yolo", "full-auto", "bypass", "bypassPermissions"],
};

export const ACP_DIALECTS: Readonly<Record<string, AcpDialect>> = {
  antigravity: {
    id: "antigravity",
    modeCandidates: {
      plan: ["plan", "planning"],
      supervised: ["default", "ask"],
      accept_edits: ["accept-edits", "acceptEdits"],
      auto: ["auto", "yolo"],
    },
    thoughtConfigId: "thought_level",
    modelConfigId: "model",
    modeConfigId: "mode",
  },
  traex: {
    id: "traex",
    modeCandidates: {
      plan: ["plan"],
      supervised: ["default"],
      accept_edits: ["accept-edits", "acceptEdits"],
      auto: ["auto", "accept-edits"],
    },
    thoughtConfigId: "thought_level",
    modelConfigId: "model",
    modeConfigId: "mode",
  },
  dsh: {
    id: "dsh",
    modeCandidates: {
      plan: ["plan", "read-only"],
      supervised: ["default"],
      accept_edits: ["workspace-write", "accept-edits"],
      auto: ["auto", "full-auto", "workspace-write"],
    },
    thoughtConfigId: "thought_level",
    modelConfigId: "model",
    modeConfigId: "mode",
  },
  generic: {
    id: "generic",
    modeCandidates: DEFAULT_MODE_CANDIDATES,
    thoughtConfigId: "thought_level",
    modelConfigId: "model",
    modeConfigId: "mode",
  },
};

export function getAcpDialect(dialectId?: string): AcpDialect {
  if (dialectId && ACP_DIALECTS[dialectId]) {
    return ACP_DIALECTS[dialectId]!;
  }
  return ACP_DIALECTS.generic!;
}

/**
 * 将统一 4 档执行模式映射为当前 ACP 服务端支持的原生 mode 值。
 * 若请求 `plan` 而对端未宣称任何 plan/read-only 候选模式，则返回 `requiresPromptPlanFallback: true`。
 */
export function mapExecutionModeToAcp(
  dialectId: string | undefined,
  requestedMode: string | undefined,
  advertisedModes?: readonly string[],
): {
  mode: AgentExecutionMode;
  nativeMode: string | null;
  requiresPromptPlanFallback: boolean;
} {
  const mode = normalizeAgentExecutionMode(requestedMode, "supervised");
  const dialect = getAcpDialect(dialectId);
  const candidates = dialect.modeCandidates[mode];

  if (advertisedModes && advertisedModes.length > 0) {
    const lowerToActual = new Map<string, string>();
    for (const m of advertisedModes) {
      lowerToActual.set(m.toLowerCase(), m);
    }
    for (const candidate of candidates) {
      const exact = lowerToActual.get(candidate.toLowerCase());
      if (exact) {
        return {
          mode,
          nativeMode: exact,
          requiresPromptPlanFallback: false,
        };
      }
    }
    return {
      mode,
      nativeMode: mode === "supervised" ? (lowerToActual.get("default") ?? null) : null,
      requiresPromptPlanFallback: mode === "plan",
    };
  }

  return {
    mode,
    nativeMode: candidates[0] ?? null,
    requiresPromptPlanFallback: false,
  };
}

export interface AcpDiscoveredCatalog {
  readonly models: AgentModelDescriptor[];
  readonly modes: string[];
  readonly thoughtLevels: string[];
}

/**
 * 从 ACP `session/new` 或 `session/load` 的 `result.configOptions` / `result.models` / `result.modes`
 * 被动提取服务端真实支持的模型、模式与推理强度目录。
 */
export function extractAcpConfigCatalog(rawResult: unknown): AcpDiscoveredCatalog {
  const models: AgentModelDescriptor[] = [];
  const modes: string[] = [];
  const thoughtLevels: string[] = [];
  if (!rawResult || typeof rawResult !== "object") {
    return { models, modes, thoughtLevels };
  }
  const obj = rawResult as Record<string, unknown>;
  const seenModels = new Set<string>();

  const pushModel = (entry: Record<string, unknown>, isDefaultHint = false) => {
    const id = String(entry.value ?? entry.id ?? entry.modelId ?? "").trim();
    if (!id || seenModels.has(id)) return;
    seenModels.add(id);
    const displayName = String(entry.name ?? entry.label ?? entry.displayName ?? id).trim() || id;
    const rawCtx = entry.contextWindow ?? entry.context_window;
    const contextWindow = typeof rawCtx === "number" && Number.isFinite(rawCtx) ? rawCtx : null;
    models.push({
      id,
      displayName,
      contextWindow,
      ...(isDefaultHint || entry.isDefault === true ? { isDefault: true } : {}),
    });
  };

  if (Array.isArray(obj.configOptions)) {
    for (const rawOpt of obj.configOptions) {
      if (!rawOpt || typeof rawOpt !== "object") continue;
      const opt = rawOpt as Record<string, unknown>;
      const configId = String(opt.id ?? opt.configId ?? "").toLowerCase();
      const currentValue = typeof opt.currentValue === "string" ? opt.currentValue : undefined;
      const rawOptions = Array.isArray(opt.options) ? opt.options : [];

      if (configId === "model" || configId === "models") {
        for (const item of rawOptions) {
          if (typeof item === "string") {
            pushModel({ id: item }, item === currentValue);
          } else if (item && typeof item === "object") {
            const rec = item as Record<string, unknown>;
            const id = String(rec.value ?? rec.id ?? "");
            pushModel(rec, Boolean(currentValue && id === currentValue));
          }
        }
      } else if (configId === "mode" || configId === "modes") {
        for (const item of rawOptions) {
          const val =
            typeof item === "string"
              ? item
              : item && typeof item === "object"
                ? String((item as Record<string, unknown>).value ?? (item as Record<string, unknown>).id ?? "")
                : "";
          if (val && !modes.includes(val)) modes.push(val);
        }
      } else if (configId === "thought_level" || configId === "reasoning_effort") {
        for (const item of rawOptions) {
          const val =
            typeof item === "string"
              ? item
              : item && typeof item === "object"
                ? String((item as Record<string, unknown>).value ?? (item as Record<string, unknown>).id ?? "")
                : "";
          if (val && !thoughtLevels.includes(val)) thoughtLevels.push(val);
        }
      }
    }
  }

  // 兼容顶层 `models` / `modes` 字段
  const topModels = obj.models as Record<string, unknown> | unknown[] | undefined;
  if (Array.isArray(topModels)) {
    for (const item of topModels) {
      if (item && typeof item === "object") pushModel(item as Record<string, unknown>);
    }
  } else if (topModels && typeof topModels === "object" && Array.isArray(topModels.availableModels)) {
    const cur = typeof topModels.currentModelId === "string" ? topModels.currentModelId : undefined;
    for (const item of topModels.availableModels) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        pushModel(rec, Boolean(cur && String(rec.modelId ?? rec.id ?? "") === cur));
      }
    }
  }

  const topModes = obj.modes as Record<string, unknown> | unknown[] | undefined;
  const modeItems = Array.isArray(topModes)
    ? topModes
    : topModes && typeof topModes === "object" && Array.isArray(topModes.availableModes)
      ? topModes.availableModes
      : [];
  for (const item of modeItems) {
    const val =
      typeof item === "string"
        ? item
        : item && typeof item === "object"
          ? String((item as Record<string, unknown>).id ?? (item as Record<string, unknown>).value ?? "")
          : "";
    if (val && !modes.includes(val)) modes.push(val);
  }

  if (models.length > 0 && !models.some((m) => m.isDefault)) {
    models[0] = { ...models[0]!, isDefault: true };
  }
  return { models, modes, thoughtLevels };
}
