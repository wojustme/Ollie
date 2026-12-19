/**
 * 工作台纯函数辅助模块。
 *
 * 职责：
 * 1. 维护 5 大内置 CLI Agent 的标准展示名与回退补齐逻辑（即使 `/api/doctor` 尚未返回也保证 5 个 Agent 完整可见）；
 * 2. 解析当前会话或草稿态下生效的 Agent / Model / ReasoningEffort / Mode 组合；
 * 3. 提供回合状态中文徽标文案、推理强度标签格式化及前端幂等 ID 生成。
 */

import { BUILTIN_AGENT_IDS, type AgentId, type ThreadRecord, type TurnState } from "@ollie/contracts";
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

/**
 * 根据 `agentId` 与 `modeId` 解析执行模式展示名。
 * 当模式为空或为 `"default"` 时返回 `null`，避免在元信息行冗余显示默认模式。
 */
export function getModeDisplayName(
  agents: readonly DoctorAgentEntry[],
  agentId: string,
  modeId?: string | null,
): string | null {
  if (!modeId || modeId === "default") return null;
  const entry = agents.find((a) => a.agentId === agentId);
  const matched = entry?.modes?.find((m) => m.id === modeId);
  return matched?.displayName ?? modeId;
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
  mode: string;
}

/**
 * 统一解析当前工作台生效的模型配置：
 * - 若已选中会话，则以 `activeThread` 持久化偏好为准；
 * - 若尚未创建会话（零摩擦 Scratch 草稿态），则以草稿选择态为准，并自动回退至首个已安装的 CLI Agent。
 */
export function resolveEffectiveAgentConfig(options: {
  activeThread: ThreadRecord | null;
  displayedDoctorAgents: readonly DoctorAgentEntry[];
  draftAgentId: AgentId | null;
  draftModelId: string | null;
  draftEffort: string | null;
  draftMode: string | null;
}): ResolvedAgentConfig {
  const {
    activeThread,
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
        availableModels.find((m) => m.isDefault) ??
        availableModels[0] ??
        null;

  const availableEfforts = modelEntry?.supportedReasoningEfforts ?? [];
  const rawEffort = activeThread ? activeThread.preferredReasoningEffort ?? "" : draftEffort ?? "";
  const effort =
    availableEfforts.length === 0
      ? ""
      : rawEffort && availableEfforts.includes(rawEffort)
        ? rawEffort
        : modelEntry?.defaultReasoningEffort ?? availableEfforts[0] ?? "";

  const availableModes = agentEntry?.modes ?? [];
  const rawMode = activeThread ? activeThread.preferredAgentMode ?? "" : draftMode ?? "";
  const mode =
    availableModes.length === 0
      ? "default"
      : rawMode && availableModes.some((m) => m.id === rawMode)
        ? rawMode
        : availableModes.find((m) => m.isDefault)?.id ?? availableModes[0]?.id ?? "default";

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
  };
}
