import { supportsSshSteering } from "../ipc/ssh.ts";
import type { TranslationKey } from "../i18n";
import {
  BUILTIN_AGENT_IDS,
  type AgentDoctorItem,
  type AgentExecutionMode,
  type AgentModelDescriptor,
  type AgentOverrideConfig,
  type AppSettings,
  type CustomAgentConfig,
} from "../ipc/types.ts";
import type { SelectOption } from "../components/Select";

export interface AgentMeta {
  id: string;
  name: string;
  short: string;
  colorVar: string;
  solidColorVar: string;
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
    solidColorVar: "var(--agent-codex-solid)",
    fallbackColor: "#0f766e",
    defaultModels: [
      {
        id: "gpt-6.1-sol",
        displayName: "GPT-6.1-Sol",
        contextWindow: 256_000,
        isDefault: true,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        defaultEffort: "low",
      },
      { isDefault: false,
        id: "gpt-6-astra",
        displayName: "GPT-6-Astra",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        defaultEffort: "medium",
      },
      { isDefault: false,
        id: "gpt-6-sol",
        displayName: "GPT-6-Sol",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        defaultEffort: "medium",
      },
      { isDefault: false,
        id: "gpt-6-luna",
        displayName: "GPT-6-Luna",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
      },
      { isDefault: false,
        id: "gpt-5.6-sol",
        displayName: "GPT-5.6-Sol",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "low",
      },
      { isDefault: false,
        id: "gpt-5.6-terra",
        displayName: "GPT-5.6-Terra",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
      },
      { isDefault: false,
        id: "gpt-5.6-luna",
        displayName: "GPT-5.6-Luna",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
      },
      { isDefault: false,
        id: "gpt-5.5",
        displayName: "GPT-5.5",
        contextWindow: 256_000,
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
    ],
    defaultEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultSpeeds: ["standard", "fast"],
  },
  claude: {
    id: "claude",
    name: "Claude Code",
    short: "CL",
    colorVar: "var(--agent-claude)",
    solidColorVar: "var(--agent-claude-solid)",
    fallbackColor: "#b85435",
    defaultModels: [
      {
        id: "claude-sonnet-4-6",
        displayName: "Claude Sonnet 4.6",
        contextWindow: 200_000,
        isDefault: true,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
      },
      { isDefault: false,
        id: "claude-opus-4-6",
        displayName: "Claude Opus 4.6",
        contextWindow: 200_000,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high",
      },
      { isDefault: false,
        id: "claude-haiku-4-5",
        displayName: "Claude Haiku 4.5",
        contextWindow: 200_000,
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "low",
      },
      { isDefault: false,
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
  antigravity: {
    id: "antigravity",
    name: "Antigravity",
    short: "AG",
    colorVar: "var(--agent-antigravity)",
    solidColorVar: "var(--agent-antigravity-solid)",
    fallbackColor: "#4f46e5",
    defaultModels: [
      {
        id: "gemini-4-neon",
        displayName: "Gemini Neon",
        contextWindow: 1_048_576,
        isDefault: true,
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "high",
      },
      { isDefault: false,
        id: "gemini-4-carbon",
        displayName: "Gemini Carbon",
        contextWindow: 1_048_576,
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "high",
      },
      { isDefault: false,
        id: "gemini-helium",
        displayName: "Gemini Helium",
        contextWindow: 1_048_576,
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "high",
      },
      { isDefault: false,
        id: "gemini-4-hydrogen",
        displayName: "Gemini Hydrogen",
        contextWindow: 1_048_576,
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "medium",
      },
      { isDefault: false,
        id: "gemini-pro-orchestrator-neon",
        displayName: "Orchestrator (Neon)",
        contextWindow: 1_048_576,
        supportedEfforts: [],
        defaultEffort: null,
      },
      { isDefault: false,
        id: "gemini-pro-orchestrator",
        displayName: "Orchestrator (Carbon)",
        contextWindow: 1_048_576,
        supportedEfforts: [],
        defaultEffort: null,
      },
      { isDefault: false,
        id: "claude-opus-5-5",
        displayName: "Claude Opus 5.5",
        contextWindow: 200_000,
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "high",
      },
      { isDefault: false,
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
    solidColorVar: "var(--agent-dsh-solid)",
    fallbackColor: "#0369a1",
    defaultModels: [
      {
        id: "deepseek-flash",
        displayName: "DeepSeek Flash",
        contextWindow: 128_000,
        isDefault: true,
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
      { isDefault: false,
        id: "deepseek-reasoner",
        displayName: "DeepSeek Reasoner",
        contextWindow: 128_000,
        supportedEfforts: ["low", "medium", "high", "max"],
        defaultEffort: "high",
      },
      { isDefault: false,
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
  if (agentId === "ollie" && !custom) {
    return {
      id: agentId, name: "Ollie Agent", short: "OL",
      colorVar: "var(--accent)", solidColorVar: "var(--accent)", fallbackColor: "#0f766e",
      defaultModels: [], defaultEfforts: [], defaultSpeeds: [],
    };
  }
  const name = custom?.displayName ?? agentId;
  return {
    id: agentId,
    name,
    short: name.slice(0, 2).toUpperCase(),
    colorVar: "var(--agent-custom)",
    solidColorVar: "var(--agent-custom-solid)",
    fallbackColor: "#7c3aed",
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
    ...ov,
    enabled: ov?.enabled ?? true,
    binaryPath: ov?.binaryPath ?? null,
    customModels: ov?.customModels ?? [],
  };
}

export function isAgentEnabled(
  agentId: string,
  settings: Partial<Pick<AppSettings, "agentOverrides">>,
  customAgents?: CustomAgentConfig[]
): boolean {
  const custom = customAgents?.find((c) => c.agentId === agentId);
  if (custom) return custom.enabled;
  return getAgentOverride(agentId, settings.agentOverrides).enabled;
}

export function isDoctorReady(doctorItems: AgentDoctorItem[]): boolean {
  return doctorItems.length > 0;
}

export function getDoctorItem(
  agentId: string,
  doctorItems: AgentDoctorItem[]
): AgentDoctorItem | undefined {
  return doctorItems.find((d) => d.agentId === agentId);
}

export function isAgentInstalled(
  agentId: string,
  doctorItems: AgentDoctorItem[]
): boolean {
  return Boolean(getDoctorItem(agentId, doctorItems)?.installed);
}

export type AgentUnavailableReason = "missing" | "disabled";

export interface SelectableAgentItem {
  id: string;
  name: string;
  colorVar: string;
  installed: boolean;
  enabled: boolean;
  version: string | null;
  unavailableReason: AgentUnavailableReason | null;
}

export interface GetSelectableAgentsParams {
  doctorItems: AgentDoctorItem[];
  settings: Partial<Pick<AppSettings, "agentOverrides">>;
  customAgents: CustomAgentConfig[];
  currentAgentId?: string | null;
  /** Local chat only. SSH and Arena use CLI discovery exclusively. */
  includeBuiltin?: boolean;
}

/** The in-process agent never depends on CLI installation or Doctor state. */
export function getSelectableAgents(params: GetSelectableAgentsParams): SelectableAgentItem[] {
  if (!params.includeBuiltin || params.customAgents.some((c) => c.agentId === "ollie")) {
    return getSelectableCliAgents(params);
  }
  const cli = getSelectableCliAgents({
    ...params, currentAgentId: params.currentAgentId === "ollie" ? null : params.currentAgentId,
  });
  const enabled = isAgentEnabled("ollie", params.settings);
  if (!enabled && params.currentAgentId !== "ollie") return cli;
  const meta = getAgentMeta("ollie");
  return [...cli, {
    id: meta.id, name: meta.name, colorVar: meta.colorVar,
    installed: true, enabled, version: null, unavailableReason: enabled ? null : "disabled",
  }];
}

/**
 * - Once doctor completes (`doctorItems.length > 0`), ONLY locally installed & enabled CLIs are listed.
 * - If `currentAgentId` is provided (e.g. editing an existing project, viewing an existing thread, or a saved setting)
 *   and is currently uninstalled or disabled, it is preserved at the front with `unavailableReason` set so existing
 *   configuration is never silently corrupted while preventing selection of other uninstalled agents.
 * - Before doctor completes (`doctorItems.length === 0`), never flashes all 4 built-in agents; returns either
 *   just `currentAgentId` (if supplied) or an empty list.
 */
function getSelectableCliAgents({
  doctorItems,
  settings,
  customAgents,
  currentAgentId,
}: GetSelectableAgentsParams): SelectableAgentItem[] {
  const ready = isDoctorReady(doctorItems);
  const candidateIds: string[] = [...BUILTIN_AGENT_IDS];
  for (const c of customAgents) {
    if (!candidateIds.includes(c.agentId)) {
      candidateIds.push(c.agentId);
    }
  }

  const buildItem = (
    id: string,
    unavailableReason: AgentUnavailableReason | null
  ): SelectableAgentItem => {
    const meta = getAgentMeta(id, customAgents);
    const doc = getDoctorItem(id, doctorItems);
    const installed = Boolean(doc?.installed);
    const enabled = isAgentEnabled(id, settings, customAgents);
    return {
      id,
      name: doc?.displayName ?? meta.name,
      colorVar: meta.colorVar,
      installed,
      enabled,
      version: doc?.version ?? null,
      unavailableReason,
    };
  };

  if (!ready) {
    if (currentAgentId) {
      return [buildItem(currentAgentId, null)];
    }
    return [];
  }

  const list: SelectableAgentItem[] = [];
  for (const id of candidateIds) {
    const installed = isAgentInstalled(id, doctorItems);
    const enabled = isAgentEnabled(id, settings, customAgents);
    if (installed && enabled) {
      list.push(buildItem(id, null));
    }
  }

  if (currentAgentId && !list.some((item) => item.id === currentAgentId)) {
    const installed = isAgentInstalled(currentAgentId, doctorItems);
    const unavailableReason: AgentUnavailableReason = !installed
      ? "missing"
      : "disabled";
    list.unshift(buildItem(currentAgentId, unavailableReason));
  }

  return list;
}

/**
 * Picks the first ID in `preferredIds` that is locally installed & enabled,
 * otherwise falls back to the first installed & enabled agent, or `null` if none are installed.
 */
export function resolveDefaultSelectableAgent(
  preferredIds: Array<string | null | undefined>,
  doctorItems: AgentDoctorItem[],
  settings: Partial<Pick<AppSettings, "agentOverrides">>,
  customAgents: CustomAgentConfig[],
  includeBuiltin = false
): string | null {
  if (!includeBuiltin && !isDoctorReady(doctorItems)) return null;
  const runnable = getSelectableAgents({
    doctorItems,
    settings,
    customAgents,
    includeBuiltin,
  });
  if (runnable.length === 0) return null;

  for (const id of preferredIds) {
    if (id && runnable.some((item) => item.id === id)) {
      return id;
    }
  }
  return runnable[0]?.id ?? null;
}

export function toAgentSelectOption(
  item: SelectableAgentItem,
  t: (k: TranslationKey) => string,
  labelPrefix?: string
): SelectOption {
  const unavailable = item.unavailableReason !== null;
  return {
    value: item.id,
    label: labelPrefix ? `${labelPrefix}${item.name}` : item.name,
    dotColor: unavailable ? "var(--border-strong)" : item.colorVar,
    description: !unavailable && item.version ? item.version : undefined,
    badge:
      item.unavailableReason === "missing"
        ? t("notInstalled")
        : item.unavailableReason === "disabled"
          ? t("disabled")
          : undefined,
    badgeTone:
      item.unavailableReason === "missing"
        ? "danger"
        : item.unavailableReason === "disabled"
          ? "warn"
          : undefined,
  };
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

// Apply and Send must agree on which settings a model actually accepts.
// null is significant here: it clears an earlier, explicit CLI override.
export function resolveModelTiers(
  choices: { efforts: string[]; speeds: string[] },
  effort: string,
  speed: string
) {
  return {
    reasoningEffort: effort && choices.efforts.includes(effort) ? effort : null,
    inferenceSpeed: speed && choices.speeds.includes(speed) ? speed : null,
  };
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
  discoveredModels: Record<string, AgentModelDescriptor[]>,
  overrides?: Record<string, AgentOverrideConfig>
): ModelEffortProfile {
  const models = getModelsForAgent(agentId, doctorItems, discoveredModels, overrides);
  const targetModel =
    (modelId
      ? models.find((m) => m.id === modelId)
      : models.find((m) => m.isDefault) ?? models[0]) ?? null;

  if (targetModel && targetModel.supportedEfforts != null) {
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
    if (builtinMatch && builtinMatch.supportedEfforts != null) {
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
  if (docItem && docItem.supportedSpeeds != null) {
    return docItem.supportedSpeeds;
  }
  return BUILTIN_AGENT_META[agentId]?.defaultSpeeds ?? [];
}

/**
 * Resolves the exact supported inference speed tiers for a given `(agentId, modelId)` pair.
 *
 * - If `modelId` is empty, inspects the agent's default model first.
 * - If the model explicitly defines `supportedSpeeds` (including `[]` for models
 *   that don't support speed tiers), uses that exact list.
 * - Otherwise falls back to the agent's supported speeds.
 */
export function getSpeedsForModel(
  agentId: string,
  modelId: string | null | undefined,
  doctorItems: AgentDoctorItem[],
  discoveredModels: Record<string, AgentModelDescriptor[]>,
  overrides?: Record<string, AgentOverrideConfig>
): string[] {
  const models = getModelsForAgent(agentId, doctorItems, discoveredModels, overrides);
  const targetModel =
    (modelId
      ? models.find((m) => m.id === modelId)
      : models.find((m) => m.isDefault) ?? models[0]) ?? null;

  if (targetModel && targetModel.supportedSpeeds != null) {
    return targetModel.supportedSpeeds;
  }

  if (modelId) {
    const builtinMatch = BUILTIN_AGENT_META[agentId]?.defaultModels.find(
      (m) => m.id === modelId
    );
    if (builtinMatch && builtinMatch.supportedSpeeds != null) {
      return builtinMatch.supportedSpeeds;
    }
  }

  return getSpeedsForAgent(agentId, doctorItems);
}

export function formatEffortLabel(
  effort: string,
  t: (k: TranslationKey) => string
): string {
  switch (effort.trim().toLowerCase()) {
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
    case "persistent":
      return t("effortPersistent");
    default:
      return effort.trim().toUpperCase();
  }
}

export function formatSpeedLabel(
  speed: string,
  t: (k: TranslationKey) => string
): string {
  const normalized = speed.trim().toLowerCase();
  switch (normalized) {
    case "standard":
      return t("speedStandard");
    case "fast":
    case "priority":
      return t("speedFast");
    default: {
      const trimmed = speed.trim();
      return trimmed ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1) : speed;
    }
  }
}

export type TranslatorFn = (
  key: TranslationKey,
  vars?: Record<string, string | number>
) => string;

export function compactSpeedLabel(speed: string, t: TranslatorFn): string {
  return formatSpeedLabel(speed, t).replace(/\s+\([^()]+\)$/, "");
}

export interface TurnHeaderMetaTurn {
  agentId: string;
  modelId?: string | null;
  requestedModelId?: string | null;
  reasoningEffort?: string | null;
  inferenceSpeed?: string | null;
  reviewOfSeq?: number | null;
}

/**
 * Returns the original model preference that started `turn`, even after live
 * `turn_metadata_updated` events overwrite `turn.modelId` with a CLI-resolved model ID
 * (e.g. default `null` -> `"gpt-6.3-astra"` or Claude alias `"sonnet"` -> `"claude-sonnet-4-6"`).
 */
export function configuredTurnModelId(
  turn: Pick<TurnHeaderMetaTurn, "modelId" | "requestedModelId">
): string | null {
  return "requestedModelId" in turn && turn.requestedModelId !== undefined
    ? turn.requestedModelId
    : (turn.modelId ?? null);
}

/**
 * Returns whether an external/custom CLI agent accepts mid-turn steering notes in the
 * current transport mode (local vs SSH). Built-in Ollie uses its dedicated turn controls.
 */
export function supportsQueuedSteering(
  agentId: string,
  customAgents: readonly Pick<CustomAgentConfig, "agentId" | "protocol">[],
  ssh: boolean
): boolean {
  if (ssh) return supportsSshSteering(agentId);
  const custom = customAgents.find((a) => a.agentId === agentId);
  if (custom) return custom.protocol !== "generic-stdio";
  return true;
}

export interface TurnHeaderThreadFallback {
  activeAgentId?: string | null;
  activeModelId?: string | null;
}

export interface ResolvedTurnHeaderMeta {
  modelId: string | null;
  modelLabel: string;
  effortLabel: string | null;
  speedLabel: string | null;
  parts: string[];
  text: string;
}

export interface TurnMetadataPatch {
  modelId?: string | null;
  reasoningEffort?: string | null;
  inferenceSpeed?: string | null;
}

export function mergeTurnMetadata<T extends TurnHeaderMetaTurn>(
  turn: T,
  patch: TurnMetadataPatch
): T {
  const nextModelId = patch.modelId?.trim() || null;
  const nextReasoningEffort = patch.reasoningEffort?.trim() || null;
  const nextInferenceSpeed = patch.inferenceSpeed?.trim() || null;
  const currentModelId = turn.modelId ?? null;
  const modelId = nextModelId ?? currentModelId;
  const reasoningEffort = nextReasoningEffort ?? turn.reasoningEffort ?? null;
  const inferenceSpeed = nextInferenceSpeed ?? turn.inferenceSpeed ?? null;
  if (
    modelId === currentModelId &&
    reasoningEffort === (turn.reasoningEffort ?? null) &&
    inferenceSpeed === (turn.inferenceSpeed ?? null)
  ) {
    return turn;
  }
  const preserveRequested =
    nextModelId !== null &&
    nextModelId !== currentModelId &&
    !("requestedModelId" in turn && turn.requestedModelId !== undefined);
  return {
    ...turn,
    ...(preserveRequested ? { requestedModelId: currentModelId } : {}),
    modelId,
    reasoningEffort,
    inferenceSpeed,
  };
}

/**
 * Resolves the assistant turn card header metadata line (model · reasoning effort · speed),
 * guaranteeing a clean, truthful display even when a turn uses CLI defaults (`null`) or is
 * still waiting for live `turn_metadata_updated` events.
 */
export function resolveTurnHeaderMeta(
  turn: TurnHeaderMetaTurn,
  doctorItems: AgentDoctorItem[],
  discoveredModels: Record<string, AgentModelDescriptor[]>,
  agentOverrides: Record<string, AgentOverrideConfig> | undefined,
  threadFallback: TurnHeaderThreadFallback | null | undefined,
  t: TranslatorFn
): ResolvedTurnHeaderMeta {
  const explicitModelId = turn.modelId?.trim() || null;
  const fallbackThreadModelId =
    turn.reviewOfSeq == null &&
    threadFallback &&
    threadFallback.activeAgentId === turn.agentId
      ? threadFallback.activeModelId?.trim() || null
      : null;

  const models = getModelsForAgent(
    turn.agentId,
    doctorItems,
    discoveredModels,
    agentOverrides
  );
  const catalogDefaultModelId =
    (models.find((m) => m.isDefault) ?? models[0])?.id?.trim() || null;

  const resolvedModelId =
    explicitModelId ?? fallbackThreadModelId ?? catalogDefaultModelId;
  const modelLabel = resolvedModelId ?? t("modelDefault");

  const explicitEffort = turn.reasoningEffort?.trim() || null;
  const effortProfile = getEffortsForModel(
    turn.agentId,
    resolvedModelId,
    doctorItems,
    discoveredModels,
    agentOverrides
  );
  let effortLabel: string | null = null;
  if (explicitEffort) {
    effortLabel = t("turnReasoningMeta", { effort: explicitEffort });
  } else if (effortProfile.efforts.length > 0) {
    const defaultEffort = effortProfile.defaultEffort?.trim() || null;
    effortLabel = defaultEffort
      ? t("turnReasoningMeta", { effort: defaultEffort })
      : t("turnReasoningDefault");
  }

  const explicitSpeed = turn.inferenceSpeed?.trim() || null;
  const speeds = getSpeedsForModel(
    turn.agentId,
    resolvedModelId,
    doctorItems,
    discoveredModels,
    agentOverrides
  );
  let speedLabel: string | null = null;
  if (explicitSpeed) {
    speedLabel = t("turnSpeedMeta", {
      speed: compactSpeedLabel(explicitSpeed, t),
    });
  } else if (speeds.length > 0) {
    speedLabel = t("turnSpeedDefault");
  }

  const parts = [modelLabel, effortLabel, speedLabel].filter(
    (part): part is string => Boolean(part)
  );

  return {
    modelId: resolvedModelId,
    modelLabel,
    effortLabel,
    speedLabel,
    parts,
    text: parts.join(" · "),
  };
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

export function executionModeOptions(
  t: (k: TranslationKey) => string,
  ceiling?: AgentExecutionMode | null,
  { remote, agentId, direct }: { remote?: boolean; agentId?: string; direct?: boolean } = {}
): SelectOption<AgentExecutionMode>[] {
  const acp = agentId === "antigravity" || agentId === "dsh";
  return EXECUTION_MODE_ORDER
    .filter((mode) => !remote || agentId === "ollie" || mode === "plan" || mode === "supervised")
    .filter((mode) => !(direct && agentId === "ollie" && mode === "accept_edits"))
    .map((mode) => {
      const locked = !isModeAllowedByCeiling(mode, ceiling);
      return {
        value: mode,
        label: formatModeLabel(mode, t),
        description: acp && mode === "auto" ? t("modeAcpAutoDesc")
          : acp && mode === "accept_edits" ? t("modeAcpEditsDesc")
          : formatModeDescription(mode, t),
        disabled: locked,
        locked,
      };
    });
}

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
