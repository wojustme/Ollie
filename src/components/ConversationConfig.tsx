import { memo, useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowRight, Check, ChevronDown, Loader2, Search, X } from "lucide-react";
import { useI18n, type I18nContextValue } from "../i18n";
import { storeActions, useStoreSelector } from "../ipc/store";
import {
  formatEffortLabel,
  formatSpeedLabel,
  getAgentMeta,
  getEffortsForModel,
  getModelsForAgent,
  getSpeedsForModel,
  resolveModelTiers,
  type SelectableAgentItem,
} from "../utils/agents";
import type { AgentDoctorItem, AgentModelDescriptor } from "../ipc/types";
import { AgentIcon } from "./AgentBadge";
import { ComposerPopover } from "./ComposerPopover";

interface Choice {
  agentId: string;
  modelId: string;
  effort: string;
  speed: string;
}

interface ConfigProps {
  threadId: string;
  value: Choice;
  agents: SelectableAgentItem[];
  remote?: boolean;
  disabled: boolean;
}

function tierLabel(id: string, format: typeof formatEffortLabel, t: I18nContextValue["t"]) {
  return format(id, t).replace(/\s+\([^()]+\)$/, "");
}

const noLocalModels: Record<string, AgentModelDescriptor[]> = {};

export function useModelChoices(agentId: string, modelId: string, remoteAgents?: AgentDoctorItem[]) {
  const doctor = useStoreSelector((s) => remoteAgents ?? s.doctorItems);
  const models = useStoreSelector((s) => remoteAgents ? noLocalModels : s.discoveredModels);
  const live = useStoreSelector((s) => !remoteAgents && !!s.modelsLiveByAgent[agentId]);
  const overrides = useStoreSelector((s) => remoteAgents ? undefined : s.settings.agentOverrides);
  return useMemo(() => {
    const available = getModelsForAgent(agentId, doctor, models, overrides);
    const current = available.find((m) => (modelId ? m.id === modelId : live && m.isDefault));
    const unlisted = !!modelId && live && available.length > 0 && !current;
    const profile = getEffortsForModel(agentId, modelId, doctor, models, overrides);
    const speeds = getSpeedsForModel(agentId, modelId, doctor, models, overrides);
    return { available, current, ...profile, speeds, live, unlisted };
  }, [agentId, modelId, doctor, models, overrides, live]);
}

export const ConversationConfig = memo(function ConversationConfig(
  props: ConfigProps & { choices: ReturnType<typeof useModelChoices> }
) {
  const { t } = useI18n();
  const { agents, value, disabled } = props;
  const { agentId, modelId, effort, speed } = value;
  const agent = agents.find((item) => item.id === agentId);
  const meta = agent ?? getAgentMeta(agentId);
  const { current, efforts, speeds, unlisted } = props.choices;
  const model = current?.displayName || modelId || current?.id || t("modelDefault");
  const detail = [
    efforts.length && efforts.includes(effort) && tierLabel(effort, formatEffortLabel, t),
    speeds.length && speeds.includes(speed) && tierLabel(speed, formatSpeedLabel, t),
  ]
    .filter(Boolean)
    .join(" · ");
  const source = !modelId && current ? t("chatConfigFollowing") : "";
  const label = [t("chatConfig"), meta.name, model, source, detail].filter(Boolean).join(" · ");
  const hasWarn = Boolean(agent?.unavailableReason || unlisted);

  return (
    <ComposerPopover
      label={label}
      title={
        agent?.unavailableReason
          ? t(props.remote ? "sshAgentMissing" : "savedAgentMissingHint")
          : unlisted
            ? t("chatConfigMissing")
            : label
      }
      buttonClass="btn composer-config-trigger"
      panelClass="composer-config-panel"
      disabled={disabled}
      trigger={
        <>
          {hasWarn ? (
            <span className="config-agent-mark is-warn">
              <AlertTriangle size={13} />
            </span>
          ) : (
            <AgentIcon agentId={agentId} size="sm" />
          )}
          <strong>{meta.name}</strong>
          <span className="config-pill-model">{model}</span>
          {detail && <span className="config-pill-detail">{detail}</span>}
          <ChevronDown size={13} className="compose-chevron" />
        </>
      }
    >
      {(close) => <InstantConfigPanel {...props} close={close} />}
    </ComposerPopover>
  );
});

function InstantConfigPanel({
  threadId,
  agents,
  value,
  remote,
  choices,
  close,
}: ConfigProps & { choices: ReturnType<typeof useModelChoices>; close: () => void }) {
  const { t } = useI18n();
  const [modelQuery, setModelQuery] = useState("");
  const [saving, setSaving] = useState(false);

  const { agentId, modelId, effort, speed } = value;
  const { available, current, efforts, defaultEffort, speeds, live, unlisted } = choices;
  const availableAgent = agents.some(
    (a) => a.id === agentId && a.installed && !a.unavailableReason
  );
  const loading = useStoreSelector((s) => !remote && s.modelsLoadingByAgent[agentId]);
  const tiers = resolveModelTiers(choices, effort, speed);
  const safeEffort = tiers.reasoningEffort ?? "";
  const safeSpeed = tiers.inferenceSpeed ?? "";

  useEffect(() => {
    if (availableAgent && !remote) void storeActions.refreshAgentModels(agentId);
  }, [availableAgent, agentId, remote]);

  const commit = async (next: {
    activeAgentId?: string;
    activeModelId?: string | null;
    reasoningEffort?: string | null;
    inferenceSpeed?: string | null;
  }) => {
    setSaving(true);
    try {
      await storeActions.updateThread({ threadId, ...next });
    } finally {
      setSaving(false);
    }
  };

  const selectAgent = (nextAgentId: string) => {
    if (nextAgentId === agentId) return;
    setModelQuery("");
    void commit({
      activeAgentId: nextAgentId,
      activeModelId: null,
      reasoningEffort: null,
      inferenceSpeed: null,
    });
  };

  const selectModel = (nextModelId: string) => {
    if (nextModelId === modelId) return;
    void commit({
      activeAgentId: agentId,
      activeModelId: nextModelId || null,
      ...resolveModelTiers(choices, safeEffort, safeSpeed),
    });
  };

  const selectEffort = (nextEffort: string) => {
    if (nextEffort === safeEffort) return;
    void commit({
      activeAgentId: agentId,
      activeModelId: modelId || null,
      reasoningEffort: nextEffort || null,
      inferenceSpeed: safeSpeed || null,
    });
  };

  const selectSpeed = (nextSpeed: string) => {
    if (nextSpeed === safeSpeed) return;
    void commit({
      activeAgentId: agentId,
      activeModelId: modelId || null,
      reasoningEffort: safeEffort || null,
      inferenceSpeed: nextSpeed || null,
    });
  };

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    if (!q) return available;
    return available.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        (m.displayName && m.displayName.toLowerCase().includes(q))
    );
  }, [available, modelQuery]);

  return (
    <>
      <div className="modal-header config-instant-header">
        <div className="config-instant-title-row">
          <h3 className="modal-title">{t("chatConfig")}</h3>
          {saving && <Loader2 size={13} className="spin" style={{ color: "var(--accent)" }} />}
        </div>
        <button
          className="icon-btn config-close"
          type="button"
          onClick={close}
          aria-label={t("chatConfigClose")}
        >
          <X size={15} />
        </button>
      </div>

      <div className="modal-body config-instant-body">
        {/* Agent Pills */}
        <div className="field-group">
          <div className="field-label">
            <span>Agent</span>
            {remote ? <span className="field-hint">{t("sshRemote")}</span> : <button
              type="button"
              className="config-link-btn"
              onClick={() => {
                close();
                storeActions.openSettings("agents");
              }}
            >
              <span>{t("manageAgentsLink")}</span>
              <ArrowRight size={11} />
            </button>}
          </div>
          <div className="config-agent-grid">
            {agents.map((a) => {
              const selected = a.id === agentId;
              const unavailable = Boolean(a.unavailableReason);
              return (
                <button
                  key={a.id}
                  type="button"
                  disabled={unavailable}
                  className={`config-agent-chip${selected ? " is-selected" : ""}${unavailable ? " is-unavailable" : ""}`}
                  onClick={() => selectAgent(a.id)}
                >
                  <AgentIcon agentId={a.id} size="sm" />
                  <span className="config-agent-chip-name">{a.name}</span>
                  {selected && <Check size={12} className="config-agent-chip-check" />}
                </button>
              );
            })}
          </div>
        </div>

        {/* Model Selector List */}
        <div className="field-group">
          <div className="field-label">
            <span>{t("chatConfigModels")}</span>
            <span className="field-hint config-count" aria-live="polite">
              {loading ? (
                <>
                  <Loader2 className="spin" size={12} /> {t("loadingModels")}
                </>
              ) : (
                <>
                  {!live && t("modelsFallbackBadge") + " · "}
                  {t("chatConfigCount", { count: available.length })}
                </>
              )}
            </span>
          </div>

          {available.length > 6 && (
            <div className="config-model-search">
              <Search size={13} className="config-model-search-icon" />
              <input
                type="text"
                className="input config-model-search-input"
                value={modelQuery}
                onChange={(e) => setModelQuery(e.target.value)}
                placeholder={t("filterModelsPlaceholder")}
              />
            </div>
          )}

          <div className="config-model-list" role="listbox" aria-label={t("chatConfigModels")}>
            {!modelQuery.trim() && (
              <button
                type="button"
                role="option"
                aria-selected={modelId === ""}
                disabled={!availableAgent}
                className={`config-model-row${modelId === "" ? " is-selected" : ""}`}
                onClick={() => selectModel("")}
              >
                <span className="config-model-row-main">
                  <strong>{t("modelFollowAgent")}</strong>
                  {current && !modelId && (
                    <span className="mono config-model-row-sub">{current.id}</span>
                  )}
                </span>
                {modelId === "" && <Check size={13} className="config-model-check" />}
              </button>
            )}

            {modelId && !current && !modelQuery.trim() && (
              <button
                type="button"
                role="option"
                aria-selected="true"
                className="config-model-row is-selected"
                onClick={() => selectModel(modelId)}
              >
                <span className="config-model-row-main">
                  <strong className="mono">{modelId}</strong>
                  {unlisted && (
                    <span className="badge badge-warn">{t("chatConfigUnlisted")}</span>
                  )}
                </span>
                <Check size={13} className="config-model-check" />
              </button>
            )}

            {filteredModels.map((m) => {
              const selected = modelId === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={!availableAgent}
                  className={`config-model-row${selected ? " is-selected" : ""}`}
                  onClick={() => selectModel(m.id)}
                >
                  <span className="config-model-row-main">
                    <span className="config-model-row-top">
                      <strong>{m.displayName || m.id}</strong>
                      {m.isDefault && (
                        <span className="badge badge-accent">{t("chatConfigRecommended")}</span>
                      )}
                    </span>
                    <span className="mono config-model-row-sub">
                      {m.displayName && m.displayName !== m.id ? m.id : ""}
                      {m.contextWindow
                        ? `${m.displayName && m.displayName !== m.id ? " · " : ""}${Math.round(m.contextWindow / 1000)}k ctx`
                        : ""}
                    </span>
                  </span>
                  {selected && <Check size={13} className="config-model-check" />}
                </button>
              );
            })}
          </div>
          {unlisted && !loading && (
            <span className="field-hint" role="status">
              {t("chatConfigMissing")}
            </span>
          )}
        </div>

        {/* Instant Segmented Pills for Reasoning Effort & Speed */}
        {efforts.length > 0 && (
          <div className="field-group">
            <span className="field-label">{t("chatConfigEffort")}</span>
            <div className="config-pills-row">
              <button
                type="button"
                disabled={!availableAgent}
                className={`config-pill-btn${safeEffort === "" ? " is-selected" : ""}`}
                onClick={() => selectEffort("")}
              >
                {t("chatConfigDefault")}
              </button>
              {efforts.map((id) => (
                <button
                  key={id}
                  type="button"
                  disabled={!availableAgent}
                  className={`config-pill-btn${safeEffort === id ? " is-selected" : ""}`}
                  title={id === defaultEffort ? t("recommendedEffort") : undefined}
                  onClick={() => selectEffort(id)}
                >
                  <span>{tierLabel(id, formatEffortLabel, t)}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {speeds.length > 0 && (
          <div className="field-group">
            <span className="field-label">{t("chatConfigSpeed")}</span>
            <div className="config-pills-row">
              <button
                type="button"
                disabled={!availableAgent}
                className={`config-pill-btn${safeSpeed === "" ? " is-selected" : ""}`}
                onClick={() => selectSpeed("")}
              >
                {t("chatConfigDefault")}
              </button>
              {speeds.map((id) => (
                <button
                  key={id}
                  type="button"
                  disabled={!availableAgent}
                  className={`config-pill-btn${safeSpeed === id ? " is-selected" : ""}`}
                  onClick={() => selectSpeed(id)}
                >
                  {tierLabel(id, formatSpeedLabel, t)}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="modal-footer config-instant-footer">
        <span>{t("chatConfigInstantScope")}</span>
      </div>
    </>
  );
}
