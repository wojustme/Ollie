import type { TranslationKey } from "../i18n";
import type {
  AgentDoctorItem,
  AgentExecutionMode,
  AgentModelDescriptor,
  AgentOverrideConfig,
  AppSettings,
  CustomAgentConfig,
} from "../ipc/types";

export interface AgentMeta {
  id: string;
  name: string;
  short: string;
  colorVar: string;
  fallbackColor: string;
  defaultModels: AgentModelDescriptor[];
  defaultEfforts: string[];
  defaultSpeeds: string[];
}

export const BUILTIN_AGENT_META: Record<string, AgentMeta> = {
  codex: {
    id: "codex",
    name: "Codex",
    short: "CX",
    colorVar: "var(--agent-codex)",
    fallbackColor: "#254c68",
    defaultModels: [
      {
        id: "gpt-6.1-sol",
        displayName: "GPT-6.1-Sol",
        contextWindow: 256_000,
        isDefault: true,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        defaultEffort: "low",
      },
      {
        id: "gpt-6-astra",
        displayName: "GPT-6-Astra",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        defaultEffort: "medium",
      },
      {
        id: "gpt-6-sol",
        displayName: "GPT-6-Sol",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        defaultEffort: "medium",
      },
      {
        id: "gpt-6-luna",
        displayName: "GPT-6-Luna",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
      },
      {
        id: "gpt-5.6-sol",
        displayName: "GPT-5.6-Sol",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "low",
      },
      {
        id: "gpt-5.6-terra",
        displayName: "GPT-5.6-Terra",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
      },
      {
        id: "gpt-5.6-luna",
        displayName: "GPT-5.6-Luna",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
      },
      {
        id: "gpt-5.5",
        displayName: "GPT-5.5",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
    ],
    defaultEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultSpeeds: ["standard", "fast", "flex"],
  },
  claude: {
    id: "claude",
    name: "Claude Code",
    short: "CL",
    colorVar: "var(--agent-claude)",
    fallbackColor: "#a35136",
    defaultModels: [
      {
        id: "claude-sonnet-4-6",
        displayName: "Claude Sonnet 4.6",
        contextWindow: 200_000,
        isDefault: true,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
      },
      {
        id: "claude-opus-4-6",
        displayName: "Claude Opus 4.6",
        contextWindow: 200_000,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high",
      },
      {
        id: "claude-haiku-4-5",
        displayName: "Claude Haiku 4.5",
        contextWindow: 200_000,
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "low",
      },
      {
        id: "claude-sonnet-4-5",
        displayName: "Claude Sonnet 4.5",
        contextWindow: 200_000,
        supportedEfforts: ["low", "medium", "high", "max"],
        defaultEffort: "medium",
      },
    ],
    defaultEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultSpeeds: [],
  },
  traex: {
    id: "traex",
    name: "Traex",
    short: "TX",
    colorVar: "var(--agent-traex)",
    fallbackColor: "#24765e",
    defaultModels: [
      {
        id: "Doubao-Seed-2.2-turbo",
        displayName: "Doubao Seed 2.2 Turbo",
        contextWindow: 256_000,
        isDefault: true,
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
      {
        id: "Seed-Code-UltraFast",
        displayName: "Seed Code UltraFast",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
      {
        id: "Doubao-Seed-Evolving",
        displayName: "Doubao Seed Evolving",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "high",
      },
      {
        id: "DeepSeek-V4.1-Flash-1214",
        displayName: "DeepSeek V4.1 Flash",
        contextWindow: 128_000,
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
      {
        id: "GPT-6.2-Astra",
        displayName: "GPT-6.2-Astra",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "medium",
      },
      {
        id: "Kimi-K3.1-Pro",
        displayName: "Kimi K3.1 Pro",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
    ],
    defaultEfforts: ["low", "medium", "high"],
    defaultSpeeds: [],
  },
  antigravity: {
    id: "antigravity",
    name: "Antigravity",
    short: "AG",
    colorVar: "var(--agent-antigravity)",
    fallbackColor: "#3a5fc8",
    defaultModels: [
      {
        id: "gemini-4-neon",
        displayName: "Gemini Neon",
        contextWindow: 1_048_576,
        isDefault: true,
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "high",
      },
      {
        id: "gemini-4-carbon",
        displayName: "Gemini Carbon",
        contextWindow: 1_048_576,
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "high",
      },
      {
        id: "gemini-helium",
        displayName: "Gemini Helium",
        contextWindow: 1_048_576,
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "high",
      },
      {
        id: "gemini-4-hydrogen",
        displayName: "Gemini Hydrogen",
        contextWindow: 1_048_576,
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "medium",
      },
      {
        id: "gemini-pro-orchestrator-neon",
        displayName: "Orchestrator (Neon)",
        contextWindow: 1_048_576,
        supportedEfforts: [],
        defaultEffort: null,
      },
      {
        id: "gemini-pro-orchestrator",
        displayName: "Orchestrator (Carbon)",
        contextWindow: 1_048_576,
        supportedEfforts: [],
        defaultEffort: null,
      },
      {
        id: "claude-opus-5-5",
        displayName: "Claude Opus 5.5",
        contextWindow: 200_000,
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "high",
      },
      {
        id: "claude-sonnet-5-5",
        displayName: "Claude Sonnet 5.5",
        contextWindow: 200_000,
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "high",
      },
    ],
    defaultEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
    defaultSpeeds: [],
  },
  dsh: {
    id: "dsh",
    name: "DeepSeek Harness",
    short: "DS",
    colorVar: "var(--agent-dsh)",
    fallbackColor: "#34519c",
    defaultModels: [
      {
        id: "deepseek-flash",
        displayName: "DeepSeek Flash",
        contextWindow: 128_000,
        isDefault: true,
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
      {
        id: "deepseek-reasoner",
        displayName: "DeepSeek Reasoner",
        contextWindow: 128_000,
        supportedEfforts: ["low", "medium", "high", "max"],
        defaultEffort: "high",
      },
      {
        id: "deepseek-chat",
        displayName: "DeepSeek Chat",
        contextWindow: 128_000,
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
    ],
    defaultEfforts: ["low", "medium", "high", "max"],
    defaultSpeeds: [],
  },
};

export function getAgentMeta(
  agentId: string,
  customAgents?: CustomAgentConfig[]
): AgentMeta {
  const builtin = BUILTIN_AGENT_META[agentId];
  if (builtin) return builtin;
  const custom = customAgents?.find((c) => c.agentId === agentId);
  const name = custom?.displayName ?? agentId;
  return {
    id: agentId,
    name,
    short: name.slice(0, 2).toUpperCase(),
    colorVar: "var(--agent-custom)",
    fallbackColor: "#6f5289",
    defaultModels: [],
    defaultEfforts: ["low", "medium", "high"],
    defaultSpeeds: [],
  };
}

export function getAgentOverride(
  agentId: string,
  agentOverrides?: Record<string, AgentOverrideConfig>
): AgentOverrideConfig {
  const ov = agentOverrides?.[agentId];
  return {
    enabled: ov?.enabled ?? true,
    binaryPath: ov?.binaryPath ?? null,
    customModels: ov?.customModels ?? [],
  };
}

export function isAgentEnabled(
  agentId: string,
  settings: Pick<AppSettings, "agentOverrides">,
  customAgents?: CustomAgentConfig[]
): boolean {
  const custom = customAgents?.find((c) => c.agentId === agentId);
  if (custom) return custom.enabled;
  return getAgentOverride(agentId, settings.agentOverrides).enabled;
}

export function getModelsForAgent(
  agentId: string,
  doctorItems: AgentDoctorItem[],
  discoveredModels: Record<string, AgentModelDescriptor[]>,
  agentOverrides?: Record<string, AgentOverrideConfig>
): AgentModelDescriptor[] {
  const discovered = discoveredModels[agentId];
  const docItem = doctorItems.find((d) => d.agentId === agentId);
  const base =
    discovered && discovered.length > 0
      ? discovered
      : docItem && docItem.models.length > 0
        ? docItem.models
        : BUILTIN_AGENT_META[agentId]?.defaultModels ?? [];

  const customModels = agentOverrides?.[agentId]?.customModels;
  if (!customModels || customModels.length === 0) return base;

  const seen = new Set(base.map((m) => m.id));
  const merged = [...base];
  for (const cm of customModels) {
    if (cm.id && !seen.has(cm.id)) {
      seen.add(cm.id);
      merged.push(cm);
    }
  }
  return merged;
}

export function getEffortsForAgent(
  agentId: string,
  doctorItems: AgentDoctorItem[]
): string[] {
  const docItem = doctorItems.find((d) => d.agentId === agentId);
  if (docItem && docItem.supportedEfforts.length > 0) {
    return docItem.supportedEfforts;
  }
  return BUILTIN_AGENT_META[agentId]?.defaultEfforts ?? ["low", "medium", "high"];
}

export interface ModelEffortProfile {
  efforts: string[];
  defaultEffort: string | null;
}

/**
 * Resolves the exact supported thinking effort levels and recommended default
 * for a given `(agentId, modelId)` pair.
 *
 * - If `modelId` is empty, inspects the agent's default model first.
 * - If the model explicitly defines `supportedEfforts` (including `[]` for models
 *   like Orchestrator that don't take a thinking effort parameter), uses that exact list.
 * - Otherwise falls back to the agent's supported efforts.
 */
export function getEffortsForModel(
  agentId: string,
  modelId: string | null | undefined,
  doctorItems: AgentDoctorItem[],
  discoveredModels: Record<string, AgentModelDescriptor[]>
): ModelEffortProfile {
  const models = getModelsForAgent(agentId, doctorItems, discoveredModels);
  const targetModel =
    (modelId
      ? models.find((m) => m.id === modelId)
      : models.find((m) => m.isDefault) ?? models[0]) ?? null;

  if (targetModel && targetModel.supportedEfforts !== undefined) {
    return {
      efforts: targetModel.supportedEfforts,
      defaultEffort: targetModel.defaultEffort ?? null,
    };
  }

  // Fallback check against builtin catalog by model ID when dynamic discovery omitted effort metadata
  if (modelId) {
    const builtinMatch = BUILTIN_AGENT_META[agentId]?.defaultModels.find(
      (m) => m.id === modelId
    );
    if (builtinMatch && builtinMatch.supportedEfforts !== undefined) {
      return {
        efforts: builtinMatch.supportedEfforts,
        defaultEffort: builtinMatch.defaultEffort ?? null,
      };
    }
  }

  return {
    efforts: getEffortsForAgent(agentId, doctorItems),
    defaultEffort: null,
  };
}

export function getSpeedsForAgent(
  agentId: string,
  doctorItems: AgentDoctorItem[]
): string[] {
  const docItem = doctorItems.find((d) => d.agentId === agentId);
  if (docItem && docItem.supportedSpeeds !== undefined) {
    return docItem.supportedSpeeds;
  }
  return BUILTIN_AGENT_META[agentId]?.defaultSpeeds ?? [];
}

export function formatEffortLabel(
  effort: string,
  t: (k: TranslationKey) => string
): string {
  switch (effort.toLowerCase()) {
    case "none":
      return t("effortNone");
    case "low":
      return t("effortLow");
    case "medium":
      return t("effortMedium");
    case "high":
      return t("effortHigh");
    case "xhigh":
      return t("effortXhigh");
    case "max":
      return t("effortMax");
    case "ultra":
      return t("effortUltra");
    default:
      return effort.toUpperCase();
  }
}

export function formatSpeedLabel(
  speed: string,
  t: (k: TranslationKey) => string
): string {
  switch (speed.toLowerCase()) {
    case "standard":
      return t("speedStandard");
    case "fast":
      return t("speedFast");
    case "flex":
      return t("speedFlex");
    default:
      return speed;
  }
}

export function formatModeLabel(
  mode: AgentExecutionMode,
  t: (k: TranslationKey) => string
): string {
  switch (mode) {
    case "plan":
      return t("modePlan");
    case "supervised":
      return t("modeSupervised");
    case "accept_edits":
      return t("modeAcceptEdits");
    case "auto":
      return t("modeAuto");
  }
}

export function formatModeDescription(
  mode: AgentExecutionMode,
  t: (k: TranslationKey) => string
): string {
  switch (mode) {
    case "plan":
      return t("modePlanDesc");
    case "supervised":
      return t("modeSupervisedDesc");
    case "accept_edits":
      return t("modeAcceptEditsDesc");
    case "auto":
      return t("modeAutoDesc");
  }
}

export const EXECUTION_MODE_ORDER: AgentExecutionMode[] = [
  "plan",
  "supervised",
  "accept_edits",
  "auto",
];

export function isModeAllowedByCeiling(
  mode: AgentExecutionMode,
  ceiling: AgentExecutionMode | null | undefined
): boolean {
  if (!ceiling) return true;
  return (
    EXECUTION_MODE_ORDER.indexOf(mode) <= EXECUTION_MODE_ORDER.indexOf(ceiling)
  );
}

export function clampExecutionMode(
  mode: AgentExecutionMode,
  ceiling: AgentExecutionMode | null | undefined
): AgentExecutionMode {
  if (!ceiling) return mode;
  const mIdx = EXECUTION_MODE_ORDER.indexOf(mode);
  const cIdx = EXECUTION_MODE_ORDER.indexOf(ceiling);
  return mIdx <= cIdx ? mode : ceiling;
}
