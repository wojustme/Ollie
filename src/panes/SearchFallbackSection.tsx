import { useRef, useState } from "react";
import { Search } from "lucide-react";
import { Select } from "../components/Select";
import { useI18n } from "../i18n";
import { isTauriRuntime } from "../ipc/commands";
import { searchProviders, setSearchFallback, type SearchProvider } from "../ipc/llm";
import { pushToast, useStoreSelector } from "../ipc/store";
import { ToolRow } from "./ToolRow";
import { useLlmUpdate } from "./settings/llm/ModelDefaults";

const options = (Object.keys(searchProviders) as SearchProvider[]).map(value => ({
  value, label: searchProviders[value].label,
}));

export function SearchFallbackSection({ expanded, onExpand }: { expanded: boolean; onExpand: () => void }) {
  const { t } = useI18n();
  const current = useStoreSelector(s => s.llmConfig.searchFallback);
  const update = useLlmUpdate();

  return (
    <ToolRow icon={Search} name={t("searchFallback")} serviceId="web_search"
      description={t("searchFallbackSummary")} enabled={!!current}
      status={current ? t("searchFallbackStatus", { provider: searchProviders[current.provider].label }) : t("mcpDisabled")}
      tone={current ? "ok" : "neutral"} expanded={expanded} onExpand={onExpand}>
      {expanded && <SearchFallbackForm key={current?.version} active={current?.provider} update={update} />}
    </ToolRow>
  );
}

function SearchFallbackForm({ active, update }: {
  active?: SearchProvider;
  update: ReturnType<typeof useLlmUpdate>;
}) {
  const { t } = useI18n();
  const { saving, error, setError, save } = update;
  const [provider, setProvider] = useState<SearchProvider>(active ?? "brave");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [hasKey, setHasKey] = useState(false);
  const keyInput = useRef<HTMLInputElement>(null);
  const preview = !isTauriRuntime();
  const disabled = saving || preview || confirmRemove;
  const selected = searchProviders[provider];

  async function submit() {
    const key = keyInput.current?.value.trim();
    if (!key || disabled) return;
    if (await save(() => setSearchFallback(provider, key), key)) {
      pushToast(t("searchFallbackSaved", { provider: selected.label }), "info");
    }
  }

  async function remove() {
    if (active && confirmRemove && await save(() => setSearchFallback(null, null))) {
      pushToast(t("searchFallbackRemoved"), "info");
    }
  }

  return (
    <form className="mcp-inline-editor" autoComplete="off" aria-label={t("searchFallback")}
      onSubmit={event => { event.preventDefault(); void submit(); }}>
      <div className="mcp-field-pair">
        <div className="field-group">
          <span className="field-label">{t("searchFallbackProvider")}</span>
          <Select<SearchProvider> ariaLabel={t("searchFallbackProvider")} options={options} value={provider}
            disabled={saving || confirmRemove} onChange={value => {
              if (value === provider) return;
              setProvider(value);
              setHasKey(false);
              setError("");
            }} />
        </div>
        <label className="field-group">
          <span className="field-label">{t("searchFallbackEndpoint")}</span>
          <input className="input mono" type="url" readOnly value={selected.url} title={selected.url} />
        </label>
      </div>
      <div className="field-hint">{t("searchFallbackDisclosure", { provider: selected.label })}</div>
      {preview ? <div className="field-hint">{t("searchFallbackPreview")}</div> : <>
        <label className="field-group">
          <span className="field-label">API Key</span>
          {/* A new input on provider change prevents forwarding a key to another service. */}
          <input key={provider} ref={keyInput} type="password" autoComplete="new-password" spellCheck={false}
            className="input" disabled={disabled} required
            placeholder={t(active ? "searchFallbackReplaceKey" : "searchFallbackKey", { provider: selected.label })}
            onChange={event => { setHasKey(!!event.target.value.trim()); setError(""); }} />
          <span className="field-hint">{t("searchFallbackKeyStorage")}</span>
        </label>
        {error && <div className="agent-error-text" role="alert">{error}</div>}
        <div className="mcp-form-actions mcp-editor-actions">
          {active && confirmRemove ? <>
            <span role="alert">{t("searchFallbackConfirm", { provider: searchProviders[active].label })}</span>
            <button type="button" className="btn btn-sm" disabled={saving} onClick={() => setConfirmRemove(false)}>
              {t("cancel")}
            </button>
            <button type="button" className="btn btn-danger btn-sm" disabled={saving} onClick={() => void remove()}>
              {t("searchFallbackRemove")}
            </button>
          </> : <>
            {active && <button type="button" className="btn btn-ghost btn-sm" disabled={saving}
              onClick={() => { setError(""); setConfirmRemove(true); }}>{t("searchFallbackRemove")}</button>}
            <button type="submit" className="btn btn-primary btn-sm" disabled={disabled || !hasKey}>
              {t(active ? "searchFallbackReplace" : "searchFallbackEnable")}
            </button>
          </>}
        </div>
      </>}
    </form>
  );
}
