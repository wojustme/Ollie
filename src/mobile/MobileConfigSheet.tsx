import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, Loader2, RefreshCw } from "lucide-react";
import type {
  AgentDoctorItem,
  AgentModelDescriptor,
  AgentOverrideConfig,
  CustomAgentConfig,
  ProjectRecord,
  ThreadRecord,
} from "../ipc/types.ts";
import type { LlmConfig, LlmModel, LlmProvider } from "../ipc/generated.ts";
import {
  getAgentMeta,
  getEffortsForModel,
  getModelsForAgent,
  getSelectableAgents,
  getSpeedsForModel,
  resolveModelTiers,
  type SelectableAgentItem,
} from "../utils/agents.ts";
import { BottomSheet } from "./BottomSheet.tsx";

function isBuiltinAgent(agentId: string | undefined, customAgents: CustomAgentConfig[]): boolean {
  return agentId === "ollie" && !customAgents.some((agent) => agent.agentId === "ollie");
}

function parseBuiltinKey(key?: string | null): [string, string, string] | null {
  if (!key) return null;
  try {
    const parts: unknown = JSON.parse(key);
    return Array.isArray(parts) && parts.length === 3 && parts.every((p) => typeof p === "string")
      ? (parts as [string, string, string])
      : null;
  } catch {
    return null;
  }
}

function isProviderConnected(config: LlmConfig, provider: LlmProvider): boolean {
  if ((provider.id !== "deepseek" && provider.id !== "chatgpt") || !provider.connected || !provider.version) {
    return false;
  }
  if (provider.id !== "chatgpt") return true;
  const status = config.chatgpt;
  return Boolean(
    status?.accounts.some((a) => a.id === status.activeId && a.signedIn && a.sharing)
  );
}

function builtinModelDisplayName(provider: LlmProvider, model: LlmModel): string {
  const label =
    provider.id === "deepseek" && model.name.startsWith("DeepSeek ") ? "" : provider.name;
  return [label, model.name || model.id].filter(Boolean).join(" · ");
}

function builtinAvailableEfforts(provider: LlmProvider, model: LlmModel): string[] {
  const protocol = provider.protocol ?? "openai-completions";
  const allowed =
    provider.id === "deepseek"
      ? protocol === "openai-completions" || protocol === "anthropic-messages"
        ? ["none", "low", "high", "max"]
        : []
      : provider.id === "chatgpt" && protocol === "openai-responses"
        ? ["low", "medium", "high"]
        : [];
  return allowed.filter((v) => model.efforts?.includes(v));
}

function builtinModels(config: LlmConfig): AgentModelDescriptor[] {
  return config.providers.flatMap((provider) =>
    !isProviderConnected(config, provider)
      ? []
      : provider.models
          .filter((model) => model.enabled)
          .map((model) => {
            const id = JSON.stringify([provider.id, provider.version, model.id]);
            return {
              id,
              displayName: builtinModelDisplayName(provider, model),
              contextWindow: model.context,
              isDefault: id === config.primary,
              supportedEfforts: builtinAvailableEfforts(provider, model),
              supportedSpeeds: [],
            };
          })
  );
}

function builtinModelName(config: LlmConfig, key?: string | null): string {
  const parts = parseBuiltinKey(key);
  if (!parts) return "";
  const [providerId, version, modelId] = parts;
  const provider = config.providers.find(
    (p) => p.id === providerId && p.version === version && isProviderConnected(config, p)
  );
  const model = provider?.models.find((m) => m.enabled && m.id === modelId);
  if (provider && model) return builtinModelDisplayName(provider, model);
  const fallbackProvider = config.providers.find((p) => p.id === providerId);
  return `${fallbackProvider ? fallbackProvider.name : "Ollie"} · ${modelId}`;
}

export interface MobileAgentGlyphProps {
  agentId: string;
  customAgents?: CustomAgentConfig[];
  size?: number;
}

export const MobileAgentGlyph: React.FC<MobileAgentGlyphProps> = React.memo(
  ({ agentId, customAgents, size = 13 }) => {
    const meta = getAgentMeta(agentId, customAgents);
    return (
      <span
        className="agent-icon-wrap"
        data-agent={agentId}
        style={{
          ["--agent-color" as string]: meta.colorVar,
          ["--agent-solid" as string]: meta.solidColorVar,
          width: size + 7,
          height: size + 7,
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
        title={meta.name}
      >
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
          {agentId === "codex" ? (
            <path
              d="M3 5l3 3-3 3M8.5 11H13"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ) : agentId === "claude" ? (
            <path
              d="M8 2v12M2.8 5l10.4 6M13.2 5L2.8 11"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          ) : agentId === "antigravity" ? (
            <path
              d="M8 2.2L13 13H9.8L8 9.2 6.2 13H3L8 2.2z"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
          ) : agentId === "dsh" ? (
            <path
              d="M3.5 3.5h4.2a4.5 4.5 0 0 1 0 9H3.5v-9z"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinejoin="round"
            />
          ) : (
            <circle cx="8" cy="8" r="4.5" stroke="currentColor" strokeWidth="1.7" />
          )}
        </svg>
      </span>
    );
  }
);

const EFFORT_LABELS: Record<string, string> = {
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最高",
};

const SPEED_LABELS: Record<string, string> = {
  standard: "标准",
  fast: "极速",
};

export function formatMobileEffort(id: string): string {
  return EFFORT_LABELS[id.toLowerCase()] ?? id;
}

export function formatMobileSpeed(id: string): string {
  return SPEED_LABELS[id.toLowerCase()] ?? id;
}

export interface MobileCatalogContext {
  doctorItems: AgentDoctorItem[];
  sshAgents: Record<string, AgentDoctorItem[]>;
  customAgents: CustomAgentConfig[];
  agentOverrides: Record<string, AgentOverrideConfig>;
  llmConfig?: LlmConfig;
  discoveredModels: Record<string, AgentModelDescriptor[]>;
  modelsLiveByAgent: Record<string, boolean>;
}

export function resolveMobileSelectableAgents(
  catalog: MobileCatalogContext,
  project: ProjectRecord | null | undefined,
  sshConnected: boolean,
  currentAgentId: string
): SelectableAgentItem[] {
  const ssh = project?.ssh ?? null;
  const doctorItems = ssh ? catalog.sshAgents[ssh.identity] ?? [] : catalog.doctorItems;
  const agentOverrides = ssh
    ? catalog.agentOverrides.ollie
      ? { ollie: catalog.agentOverrides.ollie }
      : undefined
    : catalog.agentOverrides;
  const customAgents = ssh ? [] : catalog.customAgents;
  const includeBuiltin = !ssh || sshConnected || currentAgentId === "ollie";
  return getSelectableAgents({
    doctorItems,
    settings: { agentOverrides },
    customAgents,
    currentAgentId,
    includeBuiltin,
  });
}

export function resolveMobileModelChoices(
  catalog: MobileCatalogContext,
  project: ProjectRecord | null | undefined,
  agentId: string,
  modelId: string
) {
  const ssh = project?.ssh ?? null;
  const remoteAgents = ssh ? catalog.sshAgents[ssh.identity] ?? [] : undefined;
  const builtinCfg =
    !remoteAgents && isBuiltinAgent(agentId, catalog.customAgents)
      ? catalog.llmConfig
      : undefined;
  const doctor = remoteAgents ?? catalog.doctorItems;
  const discovered = remoteAgents ? {} : catalog.discoveredModels;
  const overrides = remoteAgents ? undefined : catalog.agentOverrides;
  const live = !remoteAgents && Boolean(catalog.modelsLiveByAgent[agentId]);

  const available = builtinCfg
    ? builtinModels(builtinCfg)
    : getModelsForAgent(agentId, doctor, discovered, overrides);

  const tiersForModel = (id: string) =>
    builtinCfg
      ? {
          efforts: available.find((m) => m.id === id)?.supportedEfforts ?? [],
          defaultEffort: null as string | null,
          speeds: [] as string[],
        }
      : {
          ...getEffortsForModel(agentId, id, doctor, discovered, overrides),
          speeds: getSpeedsForModel(agentId, id, doctor, discovered, overrides),
        };

  const current = available.find((m) =>
    modelId ? m.id === modelId : !builtinCfg && live && m.isDefault
  );
  const missingName = builtinCfg ? builtinModelName(builtinCfg, modelId) : undefined;
  const tiers = tiersForModel(modelId);
  return {
    builtin: Boolean(builtinCfg),
    available,
    current,
    missingName,
    live: Boolean(builtinCfg) || live,
    unlisted: !current && (Boolean(builtinCfg) || (Boolean(modelId) && live && available.length > 0)),
    ...tiers,
    tiersForModel,
  };
}

export interface MobileConfigSheetProps {
  open: boolean;
  onClose: () => void;
  thread: ThreadRecord;
  project: ProjectRecord | null;
  sshConnected: boolean;
  catalog: MobileCatalogContext;
  disabled: boolean;
  onRefreshModels: (agentId: string, force?: boolean) => Promise<void>;
  onUpdateConfig: (patch: {
    agentId?: string;
    modelId?: string | null;
    reasoningEffort?: string | null;
    inferenceSpeed?: string | null;
  }) => Promise<void>;
}

export const MobileConfigSheet: React.FC<MobileConfigSheetProps> = ({
  open,
  onClose,
  thread,
  project,
  sshConnected,
  catalog,
  disabled,
  onRefreshModels,
  onUpdateConfig,
}) => {
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [customModel, setCustomModel] = useState("");

  const agentId = thread.activeAgentId;
  const modelId = thread.activeModelId ?? "";
  const effort = thread.reasoningEffort ?? "";
  const speed = thread.inferenceSpeed ?? "";

  const agents = useMemo(
    () => resolveMobileSelectableAgents(catalog, project, sshConnected, agentId),
    [catalog, project, sshConnected, agentId]
  );

  const choices = useMemo(
    () => resolveMobileModelChoices(catalog, project, agentId, modelId),
    [catalog, project, agentId, modelId]
  );

  // Trigger non-blocking live model discovery when opening sheet for an external CLI agent
  useEffect(() => {
    if (!open || project?.ssh || choices.builtin) return;
    if (!catalog.modelsLiveByAgent[agentId]) {
      setRefreshing(true);
      void onRefreshModels(agentId, false).finally(() => setRefreshing(false));
    }
  }, [open, agentId, project?.ssh, choices.builtin, catalog.modelsLiveByAgent, onRefreshModels]);

  const apply = async (patch: {
    agentId?: string;
    modelId?: string | null;
    reasoningEffort?: string | null;
    inferenceSpeed?: string | null;
  }) => {
    if (disabled || saving) return;
    setSaving(true);
    try {
      await onUpdateConfig(patch);
    } finally {
      setSaving(false);
    }
  };

  const handleSelectAgent = (nextAgentId: string) => {
    if (nextAgentId === agentId) return;
    const nextChoices = resolveMobileModelChoices(catalog, project, nextAgentId, "");
    const nextModel = nextChoices.builtin
      ? catalog.llmConfig?.primary || nextChoices.available[0]?.id || ""
      : "";
    const nextTiers = nextChoices.tiersForModel(nextModel);
    const tiers = resolveModelTiers(
      { efforts: nextTiers.efforts, speeds: nextTiers.speeds },
      "",
      ""
    );
    void apply({
      agentId: nextAgentId,
      modelId: nextModel || null,
      reasoningEffort: tiers.reasoningEffort,
      inferenceSpeed: tiers.inferenceSpeed,
    });
  };

  const handleSelectModel = (nextModelId: string) => {
    const t = choices.tiersForModel(nextModelId);
    const resolved = resolveModelTiers(
      { efforts: t.efforts, speeds: t.speeds },
      effort,
      speed
    );
    void apply({
      modelId: nextModelId || null,
      reasoningEffort: resolved.reasoningEffort,
      inferenceSpeed: resolved.inferenceSpeed,
    });
  };

  return (
    <BottomSheet
      open={open}
      title="Agent 与模型配置"
      onClose={onClose}
      headerRight={
        !project?.ssh && !choices.builtin ? (
          <button
            type="button"
            className="om-btn ghost sm"
            disabled={refreshing}
            onClick={() => {
              setRefreshing(true);
              void onRefreshModels(agentId, true).finally(() => setRefreshing(false));
            }}
          >
            <RefreshCw size={13} className={refreshing ? "om-spin" : undefined} />
            <span>刷新模型</span>
          </button>
        ) : undefined
      }
    >
      {/* 1. Agent Picker */}
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div className="om-section-label" style={{ padding: "2px 2px 0" }}>
          <span>执行 Agent</span>
          {project?.ssh && <span className="om-badge purple">SSH 主机已安装</span>}
        </div>
        <div className="om-option-list">
          {agents.map((item) => {
            const active = item.id === agentId;
            const unavailable = Boolean(item.unavailableReason) || !item.installed;
            return (
              <button
                key={item.id}
                type="button"
                className={`om-option-row${active ? " active" : ""}`}
                disabled={disabled || saving || (unavailable && !active)}
                onClick={() => handleSelectAgent(item.id)}
              >
                <div className="om-option-copy">
                  <span className="om-option-name">
                    <MobileAgentGlyph agentId={item.id} customAgents={catalog.customAgents} />
                    <span>{item.name}</span>
                    {unavailable && (
                      <span className="om-badge amber">
                        <AlertTriangle size={10} />
                        <span>未安装</span>
                      </span>
                    )}
                  </span>
                  {catalog.customAgents.some((c) => c.agentId === item.id) && (
                    <span className="om-option-desc">自定义 CLI Agent</span>
                  )}
                </div>
                {active && <Check size={16} color="var(--om-blue)" />}
              </button>
            );
          })}
        </div>
      </div>

      {/* 2. Model Picker */}
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div className="om-section-label" style={{ padding: "2px 2px 0" }}>
          <span>模型</span>
          {refreshing && <Loader2 size={12} className="om-spin" />}
        </div>
        <div className="om-option-list">
          {!choices.builtin && (
            <button
              type="button"
              className={`om-option-row${!modelId ? " active" : ""}`}
              disabled={disabled || saving}
              onClick={() => handleSelectModel("")}
            >
              <div className="om-option-copy">
                <span className="om-option-name">跟随 Agent 默认模型</span>
                <span className="om-option-desc">
                  {choices.current && !modelId
                    ? `当前默认：${choices.current.displayName || choices.current.id}`
                    : "由桌面端 CLI 配置决定"}
                </span>
              </div>
              {!modelId && <Check size={16} color="var(--om-blue)" />}
            </button>
          )}

          {choices.available.map((m) => {
            const active = modelId === m.id;
            return (
              <button
                key={m.id}
                type="button"
                className={`om-option-row${active ? " active" : ""}`}
                disabled={disabled || saving}
                onClick={() => handleSelectModel(m.id)}
              >
                <div className="om-option-copy">
                  <span className="om-option-name">
                    <span>{m.displayName || m.id}</span>
                    {m.isDefault && <span className="om-badge">默认</span>}
                  </span>
                  {m.displayName && m.displayName !== m.id && (
                    <span className="om-option-desc om-mono">{m.id}</span>
                  )}
                </div>
                {active && <Check size={16} color="var(--om-blue)" />}
              </button>
            );
          })}
        </div>

        {/* Custom model ID fallback for CLI agents */}
        {!choices.builtin && (
          <form
            style={{ display: "flex", gap: 6, marginTop: 2 }}
            onSubmit={(e) => {
              e.preventDefault();
              if (customModel.trim()) {
                handleSelectModel(customModel.trim());
                setCustomModel("");
              }
            }}
          >
            <input
              type="text"
              className="om-input om-mono"
              style={{ minHeight: 36, fontSize: 13.5 }}
              placeholder="输入自定义模型 ID…"
              value={customModel}
              disabled={disabled || saving}
              onChange={(e) => setCustomModel(e.target.value)}
            />
            <button
              type="submit"
              className="om-btn sm"
              disabled={disabled || saving || !customModel.trim()}
            >
              应用
            </button>
          </form>
        )}
      </div>

      {/* 3. Reasoning Effort */}
      {choices.efforts.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="om-section-label" style={{ padding: "2px 2px 0" }}>
            <span>推理深度 (Reasoning Effort)</span>
          </div>
          <div className="om-segmented" style={{ width: "100%", overflowX: "auto" }}>
            <button
              type="button"
              style={{ flex: 1, justifyContent: "center" }}
              className={`om-seg-btn${!effort ? " active" : ""}`}
              disabled={disabled || saving}
              onClick={() => void apply({ reasoningEffort: null })}
            >
              默认
            </button>
            {choices.efforts.map((eff) => (
              <button
                key={eff}
                type="button"
                style={{ flex: 1, justifyContent: "center" }}
                className={`om-seg-btn${effort === eff ? " active" : ""}`}
                disabled={disabled || saving}
                onClick={() => void apply({ reasoningEffort: eff })}
              >
                {formatMobileEffort(eff)}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 4. Inference Speed */}
      {choices.speeds.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="om-section-label" style={{ padding: "2px 2px 0" }}>
            <span>推理速度 (Inference Speed)</span>
          </div>
          <div className="om-segmented" style={{ width: "100%" }}>
            <button
              type="button"
              style={{ flex: 1, justifyContent: "center" }}
              className={`om-seg-btn${!speed ? " active" : ""}`}
              disabled={disabled || saving}
              onClick={() => void apply({ inferenceSpeed: null })}
            >
              默认
            </button>
            {choices.speeds.map((sp) => (
              <button
                key={sp}
                type="button"
                style={{ flex: 1, justifyContent: "center" }}
                className={`om-seg-btn${speed === sp ? " active" : ""}`}
                disabled={disabled || saving}
                onClick={() => void apply({ inferenceSpeed: sp })}
              >
                {formatMobileSpeed(sp)}
              </button>
            ))}
          </div>
        </div>
      )}
    </BottomSheet>
  );
};
