import { memo, useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowRight, ChevronDown, Diamond, Loader2, Terminal, X } from "lucide-react";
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
  toAgentSelectOption,
  type SelectableAgentItem,
} from "../utils/agents";
import { ComposerPopover } from "./ComposerPopover";
import { Select, type SelectOption } from "./Select";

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
  disabled: boolean;
}

// The toolbar uses the localized name. Inside the panel also show the CLI value.
function tierLabel(id: string, format: typeof formatEffortLabel, t: I18nContextValue["t"], detail = false) {
  const name = format(id, t).replace(/\s+\([^()]+\)$/, "");
  return detail && name.toLowerCase() !== id.toLowerCase() ? `${name} · ${id}` : name;
}

export function useModelChoices(agentId: string, modelId: string) {
  const doctor = useStoreSelector((s) => s.doctorItems);
  const models = useStoreSelector((s) => s.discoveredModels);
  const live = useStoreSelector((s) => !!s.modelsLiveByAgent[agentId]);
  const overrides = useStoreSelector((s) => s.settings.agentOverrides);
  return useMemo(() => {
    const available = getModelsForAgent(agentId, doctor, models, overrides);
    // Only the CLI can tell us which model is its actual default. The
    // bundled catalog can be older than the user's installation.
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
  const model = modelId || current?.id || t("modelDefault");
  const detail = [
    efforts.length &&
      (efforts.includes(effort) ? tierLabel(effort, formatEffortLabel, t) : t("chatConfigAuto")),
    speeds.length &&
      (speeds.includes(speed) ? tierLabel(speed, formatSpeedLabel, t) : t("chatConfigAutoSpeed")),
  ]
    .filter(Boolean)
    .join(" · ");
  const source = !modelId && current ? t("chatConfigFollowing") : "";
  const label = [t("chatConfig"), meta.name, model, source, detail].filter(Boolean).join(" · ");

  return (
    <ComposerPopover
      label={label}
      title={
        agent?.unavailableReason ? t("savedAgentMissingHint") : unlisted ? t("chatConfigMissing") : label
      }
      buttonClass="btn composer-config-trigger"
      panelClass="composer-config-panel"
      disabled={disabled}
      trigger={
        <>
          <span className="config-agent-mark" style={{ background: meta.colorVar }}>
            {agent?.unavailableReason || unlisted ? (
              <AlertTriangle size={14} />
            ) : (
              <Terminal size={15} strokeWidth={2.4} />
            )}
          </span>
          <strong>{meta.name}</strong>
          <span className="config-pill-model">{model}</span>
          {detail && <span className="config-pill-detail">{detail}</span>}
          <ChevronDown size={13} className="compose-chevron" />
        </>
      }
    >
      {(close) => <ConfigPanel {...props} close={close} />}
    </ComposerPopover>
  );
});

// Mount a local draft on each open. Discovery may replace the model catalog
// while editing, but only Apply can change the thread or its next request.
function ConfigPanel({ threadId, agents, value, close }: ConfigProps & { close: () => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  const { agentId, modelId, effort, speed } = draft;
  const choices = useModelChoices(agentId, modelId);
  const { available, current, efforts, defaultEffort, speeds, live, unlisted } = choices;
  const availableAgent = agents.some((a) => a.id === agentId && a.installed && !a.unavailableReason);
  const loading = useStoreSelector((s) => s.modelsLoadingByAgent[agentId]);
  const tiers = resolveModelTiers(choices, effort, speed);
  const safeEffort = tiers.reasoningEffort ?? "";
  const safeSpeed = tiers.inferenceSpeed ?? "";
  const canApply = availableAgent && !saving && !loading;
  useEffect(() => {
    if (availableAgent) void storeActions.refreshAgentModels(agentId);
  }, [availableAgent, agentId]);

  const agentOptions = useMemo(
    () =>
      agents.map((a) => ({
        ...toAgentSelectOption(a, t),
        disabled: !!a.unavailableReason,
      })),
    [agents, t]
  );
  const modelOptions: SelectOption[] = [
    { value: "", label: t("modelFollowAgent") },
    ...(modelId && !current
      ? [
          {
            value: modelId,
            label: modelId,
            badge: unlisted ? t("chatConfigUnlisted") : undefined,
            badgeTone: "warn" as const,
          },
        ]
      : []),
    ...available.map((m) => ({
      value: m.id,
      label: m.displayName || m.id,
      badge: m.isDefault ? t("chatConfigRecommended") : undefined,
      badgeTone: "accent" as const,
      description: [
        m.displayName !== m.id ? m.id : "",
        m.contextWindow && `${Math.round(m.contextWindow / 1000)}k ctx`,
      ]
        .filter(Boolean)
        .join(" · "),
    })),
  ];

  async function apply() {
    if (!canApply) return;
    setSaving(true);
    const saved = await storeActions.updateThread({
      threadId,
      activeAgentId: agentId,
      activeModelId: modelId || null,
      ...tiers,
    });
    if (saved) close();
    else setSaving(false);
  }

  function parameter(kind: "effort" | "speed") {
    const thinking = kind === "effort";
    const title = t(thinking ? "chatConfigEffort" : "chatConfigSpeed");
    const items = thinking ? efforts : speeds;
    const format = thinking ? formatEffortLabel : formatSpeedLabel;
    return (
      <div className="field-group">
        <span className="field-label">{title}</span>
        <Select
          value={thinking ? safeEffort : safeSpeed}
          options={[
            { value: "", label: t(items.length ? "chatConfigDefault" : "chatConfigUnsupported") },
            ...items.map((id) => ({
              value: id,
              label: tierLabel(id, format, t, true),
              badge: thinking && id === defaultEffort ? t("defaultBadge") : undefined,
            })),
          ]}
          onChange={(id) => setDraft({ ...draft, [kind]: id })}
          disabled={saving || !availableAgent || !items.length}
          ariaLabel={title}
          menuMinWidth={184}
        />
        <span className="field-hint">{t(thinking ? "chatConfigEffortHelp" : "chatConfigSpeedHelp")}</span>
      </div>
    );
  }

  return (
    <>
      <div className="modal-header">
        <div>
          <h3 className="modal-title">{t("chatConfig")}</h3>
          <div className="field-hint">{t("chatConfigFlow")}</div>
        </div>
        <button
          className="icon-btn config-close"
          type="button"
          onClick={close}
          aria-label={t("chatConfigClose")}
        >
          <X size={16} />
        </button>
      </div>
      <div className="modal-body">
        <div className="field-group">
          <span className="field-label">Agent</span>
          <Select
            ariaLabel="Agent"
            value={agentId}
            options={agentOptions}
            disabled={saving}
            onChange={(id) => {
              if (id !== agentId) setDraft({ agentId: id, modelId: "", effort: "", speed: "" });
            }}
            footer={(dismiss) => (
              <button
                type="button"
                className="ui-select-footer-btn"
                onClick={() => {
                  dismiss();
                  close();
                  storeActions.setActiveTab("agents");
                }}
              >
                {t("manageAgentsLink")} <ArrowRight size={12} />
              </button>
            )}
          />
        </div>
        <div className="field-group">
          <div className="field-label">
            {t("chatConfigModels")}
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
          <Select
            className="config-model-select"
            ariaLabel={t("chatConfigModels")}
            value={modelId}
            options={modelOptions}
            disabled={saving || !availableAgent || modelOptions.length < 2}
            onChange={(id) => setDraft({ ...draft, modelId: id, effort: safeEffort, speed: safeSpeed })}
            renderValue={(option) => (
              <>
                <span className="config-model-mark">
                  <Diamond size={18} />
                </span>
                <span className="config-model-name">
                  <strong>{current?.displayName || option?.label}</strong>
                  <span className="mono">
                    {current?.id || modelId || t("modelDefault")}
                    {!modelId && current && ` · ${t("chatConfigFollowing")}`}
                  </span>
                </span>
                {current?.isDefault && (
                  <span className="ui-select-trigger-badge tone-accent">{t("chatConfigRecommended")}</span>
                )}
              </>
            )}
          />
          {unlisted && !loading && (
            <span className="field-hint" role="status">
              {t("chatConfigMissing")}
            </span>
          )}
        </div>
        <div className="form-grid-2">
          {parameter("effort")}
          {parameter("speed")}
        </div>
      </div>
      <div className="modal-footer">
        <span>{t("chatConfigScope")}</span>
        <button type="button" className="btn btn-primary" disabled={!canApply} onClick={() => void apply()}>
          {saving && <Loader2 size={13} className="spin" />}
          {t("chatConfigApply")}
        </button>
      </div>
    </>
  );
}
