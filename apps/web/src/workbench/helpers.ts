/**
 * 工作台纯函数辅助模块。
 *
 * 职责：
 * 1. 维护 5 大内置 CLI Agent 的标准展示名与回退补齐逻辑（即使 `/api/doctor` 尚未返回也保证 5 个 Agent 完整可见）；
 * 2. 解析当前会话或草稿态下生效的 Agent / Model / ReasoningEffort / Mode 组合；
 * 3. 提供回合状态中文徽标文案、推理强度标签格式化及前端幂等 ID 生成。
 */

import {
  BUILTIN_AGENT_IDS,
  clampExecutionModeToCeiling,
  normalizeAgentExecutionMode,
  UNIFIED_AGENT_EXECUTION_MODES,
  type AgentExecutionMode,
  type AgentId,
  type ProjectRecord,
  type ThreadRecord,
  type TurnState,
} from "@ollie/contracts";
import type { DoctorAgentEntry, DoctorModeEntry, DoctorModelEntry } from "./types.ts";

/** 5 大内置 CLI Agent 的标准回退展示名称表（与 `@ollie/agents` manifest 保持一致）。 */
export const BUILTIN_AGENT_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  codex: "OpenAI Codex",
  claude: "Claude Code",
  traex: "Traex",
  antigravity: "Antigravity (AGY)",
  dsh: "DSH",
};

/** 推理强度档位的可读英文标签映射，用于模型配置浮层展示。 */
const EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

/** 将推理强度档位代码格式化为简洁的展示文案（空值回退为 `Auto`）。 */
export function formatEffortLabel(effort: string): string {
  if (!effort) return "Auto";
  return EFFORT_LABELS[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1);
}

/**
 * 将领域层的 `TurnState` 映射为助手回复卡片右上角状态徽标文案。
 * 与参考截图中的软胶囊徽标（如 `• 已完成`、`• 运行中`）一一对应。
 */
export function formatTurnStatusLabel(state: TurnState | "interrupted"): string {
  switch (state) {
    case "completed":
      return "已完成";
    case "running":
      return "运行中";
    case "queued":
      return "排队中";
    case "awaiting_approval":
      return "等待审批";
    case "awaiting_question":
      return "等待回答";
    case "cooldown_waiting":
      return "限流等待";
    case "cancelled":
      return "已取消";
    case "failed":
      return "执行失败";
    case "interrupted":
      return "已中断";
    case "discarded":
      return "已回滚";
  }
}

/** 生成带前缀的轻量前端临时标识（用于项目、会话、回合、幂等键与附件草稿）。 */
export function randomId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 将 `/api/doctor` 返回的探测结果按 `BUILTIN_AGENT_IDS` 规范顺序对齐。
 * - 若某个内置 Agent 尚未被探测到，则补齐为 `installed: false` 占位项；
 * - 若守护进程注册了额外的自定义 Agent，则保留并追加在列表末尾。
 */
export function buildDisplayedDoctorAgents(
  doctorAgents: readonly DoctorAgentEntry[],
): DoctorAgentEntry[] {
  const byId = new Map<string, DoctorAgentEntry>();
  for (const entry of doctorAgents) {
    byId.set(entry.agentId, entry);
  }

  const ordered: DoctorAgentEntry[] = [];
  for (const id of BUILTIN_AGENT_IDS) {
    const live = byId.get(id);
    if (live) {
      ordered.push(live);
      byId.delete(id);
    } else {
      ordered.push({
        agentId: id,
        displayName: BUILTIN_AGENT_DISPLAY_NAMES[id] ?? id,
        installed: false,
        binaryPath: null,
        version: null,
        models: [],
      });
    }
  }
  for (const extra of byId.values()) {
    ordered.push(extra);
  }
  return ordered;
}

/** 根据 `agentId` 解析面向用户的 Agent 展示名（优先实时探测表，其次内置回退表）。 */
export function getAgentDisplayName(
  agents: readonly DoctorAgentEntry[],
  agentId: string,
): string {
  return (
    agents.find((a) => a.agentId === agentId)?.displayName ??
    BUILTIN_AGENT_DISPLAY_NAMES[agentId] ??
    agentId
  );
}

/** 统一 4 档执行模式前端下拉项（全 Agent 严格一致） */
export const UNIFIED_MODE_OPTIONS: readonly DoctorModeEntry[] = UNIFIED_AGENT_EXECUTION_MODES.map(
  (m) => ({
    id: m.id,
    displayName: m.displayName,
    description: m.description,
    ...(m.isDefault ? { isDefault: true } : {}),
  }),
);

/**
 * 解析统一执行模式展示名。
 */
export function getModeDisplayName(
  _agents: readonly DoctorAgentEntry[],
  _agentId: string,
  modeId?: string | null,
): string | null {
  if (!modeId) return null;
  const normalized = normalizeAgentExecutionMode(modeId, "supervised");
  if (normalized === "supervised" && (modeId === "default" || modeId === "supervised")) {
    return "Supervised";
  }
  const found = UNIFIED_AGENT_EXECUTION_MODES.find((m) => m.id === normalized);
  return found?.displayName ?? modeId;
}

/** 当前工作台生效的 Agent/Model/Effort/Mode 解析结果。 */
export interface ResolvedAgentConfig {
  agentId: AgentId;
  agentEntry: DoctorAgentEntry | null;
  agentDisplayName: string;
  availableModels: DoctorModelEntry[];
  modelEntry: DoctorModelEntry | null;
  modelId: string;
  modelDisplayName: string;
  availableEfforts: string[];
  effort: string;
  availableModes: DoctorModeEntry[];
  mode: AgentExecutionMode;
  maxExecutionMode: AgentExecutionMode | null;
}

/**
 * 统一解析当前工作台生效的模型与统一 4 档执行模式配置。
 */
export function resolveEffectiveAgentConfig(options: {
  activeThread: ThreadRecord | null;
  activeProject?: ProjectRecord | null;
  displayedDoctorAgents: readonly DoctorAgentEntry[];
  draftAgentId: AgentId | null;
  draftModelId: string | null;
  draftEffort: string | null;
  draftMode: string | null;
}): ResolvedAgentConfig {
  const {
    activeThread,
    activeProject = null,
    displayedDoctorAgents,
    draftAgentId,
    draftModelId,
    draftEffort,
    draftMode,
  } = options;

  const agentId: AgentId = activeThread
    ? activeThread.preferredAgent
    : draftAgentId ??
      ((displayedDoctorAgents.find((a) => a.installed)?.agentId as AgentId | undefined) ?? "codex");

  const agentEntry = displayedDoctorAgents.find((a) => a.agentId === agentId) ?? null;
  const availableModels = agentEntry?.models ?? [];

  const currentModelId = activeThread ? activeThread.preferredModel : draftModelId;
  const modelEntry =
    availableModels.length === 0
      ? null
      : availableModels.find((m) => m.id === currentModelId) ??
        (currentModelId && currentModelId !== "default"
          ? null
          : availableModels.find((m) => m.isDefault) ?? availableModels[0] ?? null);

  const availableEfforts = modelEntry?.supportedReasoningEfforts ?? [];
  const rawEffort = activeThread ? activeThread.preferredReasoningEffort ?? "" : draftEffort ?? "";
  const effort =
    availableEfforts.length === 0
      ? ""
      : rawEffort && availableEfforts.includes(rawEffort)
        ? rawEffort
        : modelEntry?.defaultReasoningEffort ?? availableEfforts[0] ?? "";

  const availableModes: DoctorModeEntry[] = [...UNIFIED_MODE_OPTIONS];
  const rawMode = activeThread
    ? activeThread.preferredAgentMode ?? activeProject?.defaultExecutionMode ?? "supervised"
    : draftMode ?? activeProject?.defaultExecutionMode ?? "supervised";
  const maxExecutionMode = activeProject?.maxExecutionMode ?? null;
  const mode = clampExecutionModeToCeiling(
    normalizeAgentExecutionMode(rawMode, "supervised"),
    maxExecutionMode,
  );

  const agentDisplayName = agentEntry?.displayName ?? getAgentDisplayName(displayedDoctorAgents, agentId);
  const modelId = modelEntry?.id ?? activeThread?.preferredModel ?? draftModelId ?? "default";
  const modelDisplayName =
    modelEntry?.displayName ?? (modelId !== "default" ? modelId : "Default Model");

  return {
    agentId,
    agentEntry,
    agentDisplayName,
    availableModels,
    modelEntry,
    modelId,
    modelDisplayName,
    availableEfforts,
    effort,
    availableModes,
    mode,
    maxExecutionMode,
  };
}
