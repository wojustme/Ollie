import { useState, type ReactNode } from "react";
import { Select } from "../../../components/Select";
import { useI18n } from "../../../i18n";
import { storeActions } from "../../../ipc/store";
import {
  availableEfforts, modelKey, modelProviderLabel, setLlmDefaults, type LlmConfig, type LlmProvider,
} from "../../../ipc/llm";
import { effortLabels } from "./model";
import deepseek from "./icons/deepseek-color.svg";
import openai from "./icons/openai.svg";
import "./llm.css";

export function Mark({ id }: { id: string }) {
  return <img className="llm-mark" src={id === "deepseek" ? deepseek : openai} alt="" />;
}

export const formatContext = (tokens: number) => Intl.NumberFormat("en", {
  notation: "compact", maximumFractionDigits: 1,
}).format(tokens);

type Update = () => Promise<LlmConfig>;

export function useLlmUpdate() {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function save(operation: Update, key?: string | null) {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const next = await operation();
      storeActions.setLlmConfig(next);
      return next;
    } catch (reason) {
      const message = String(reason);
      setError(key ? message.replaceAll(key, "••••") : message);
    } finally {
      setSaving(false);
    }
  }

  return { saving, setSaving, error, setError, save };
}

export function ModelDefaults({ config, providers, busy, commit, compact = false, emptyState }: {
  config: LlmConfig;
  providers: LlmProvider[];
  busy: boolean;
  commit: (operation: Update, providerId?: string) => void;
  compact?: boolean;
  emptyState?: ReactNode;
}) {
  const zh = useI18n().locale === "zh-CN";
  const options = providers.flatMap(p => p.connected ? p.models.filter(m => m.enabled).map(m => ({
    value: modelKey(p, m), label: m.name, description: modelProviderLabel(p, m, zh), badge: formatContext(m.context),
    provider: p, model: m,
  })) : []);
  const current = options.find(opt => opt.value === config.primary);
  const efforts = current ? availableEfforts(current.provider, current.model) : [];
  const levels = effortLabels(zh);

  if (!options.length && emptyState) return emptyState;

  return (
    <section className={compact ? "agents-detail-card llm-defaults" : "llm-defaults"}>
      <div>
        <h3>{zh ? "默认模型" : "Default model"}</h3>
        <Select value={config.primary} options={options}
          ariaLabel={zh ? "默认模型" : "Default model"}
          prefix={current && <Mark id={current.provider.id} />}
          disabled={busy || !options.length}
          placeholder={options.length ? zh ? "请选择默认模型" : "Select a default model"
            : zh ? "请连接服务商并启用模型" : "Connect and enable a model"}
          renderValue={current ? () => <span className="llm-chosen">
            <strong>{current.label}</strong>{current.description && <span>{current.description}</span>}
          </span> : undefined}
          onChange={primary => {
            const choice = options.find(opt => opt.value === primary);
            if (choice && primary !== config.primary) void commit(() => setLlmDefaults(primary), choice.provider.id);
          }}
        />
      </div>
      {efforts.length > 0 && <div>
        <h3>{zh ? "默认推理强度" : "Default reasoning effort"}</h3>
        <div className="llm-effort" role="group" aria-label={zh ? "默认推理强度" : "Default reasoning effort"}>
          {[null, ...efforts].map(value =>
            <button key={value ?? "auto"} disabled={busy} aria-pressed={value === config.reasoningEffort}
              title={value === null ? zh ? "使用服务商默认值" : "Use provider default" : undefined}
              onClick={() => value !== config.reasoningEffort && commit(() => setLlmDefaults(config.primary, value))}>
              {value ? levels[value] : zh ? "自动" : "Auto"}
            </button>)}
        </div>
      </div>}
      {!compact && <p className={efforts.length ? "llm-wide" : undefined}>
        {zh ? "默认设置仅用于未指定模型的新会话。已有会话和待发消息会保留原来的选择。"
          : "Defaults apply to new chats without a model. Existing chats and queued messages keep their selected model."}
      </p>}
    </section>
  );
}
