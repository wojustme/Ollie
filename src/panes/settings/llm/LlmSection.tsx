import { useState, useEffect } from "react";
import {
  ArrowLeft, Asterisk, Box, Brain, Check, CircuitBoard, Download, Eye, FlaskConical, KeyRound, Link2,
  Pencil, Plus, RefreshCw, Search, Settings2, ShieldCheck, Sparkles, Wrench, X,
} from "lucide-react";
import { Select } from "../../../components/Select";
import { useI18n } from "../../../i18n";
import { storeActions, useStoreSelector } from "../../../ipc/store";
import {
  availableEfforts, deleteLlmProvider, disconnectLlmProvider, getLlmConfig, listLlmModels, modelKey, saveLlmProvider,
  modelProviderLabel, providerLabel, setLlmDefaults, type LlmConfig, type LlmModel,
} from "../../../ipc/llm";
import { ChatgptPanel } from "./ChatgptPanel";
import { ConnectionEditor, ImportEditor, ModelEditor } from "./Editors";
import { effortLabels, newModels, protocolLabel, providersForDisplay, usesProvider } from "./model";
import deepseek from "./icons/deepseek-color.svg";
import openai from "./icons/openai.svg";
import "./llm.css";

function Mark({ id }: { id: string }) {
  if (id === "openai" || id === "chatgpt") return <img className="llm-mark" src={openai} alt="" />;
  if (id === "anthropic") return <Asterisk className="llm-mark" color="#d97757" strokeWidth={3} aria-hidden />;
  if (id === "google") return <Sparkles className="llm-mark" color="#4285f4" aria-hidden />;
  if (id === "deepseek") return <img className="llm-mark" src={deepseek} alt="" />;
  return <CircuitBoard className="llm-mark" aria-hidden />;
}

const formatContext = (tokens: number) => Intl.NumberFormat("en", {
  notation: "compact", maximumFractionDigits: 1,
}).format(tokens);

type Editor = { type: "add" | "connection" } | { type: "model"; model?: LlmModel }
  | { type: "import"; models: LlmModel[] };

export default function LlmSection() {
  const { t, locale } = useI18n();
  const zh = locale === "zh-CN";
  const config = useStoreSelector(s => s.llmConfig);
  const preview = useStoreSelector(s => s.isPreviewMode);
  const returnToChat = useStoreSelector(s => !!(s.draftThread || s.activeThreadId));
  const threads = useStoreSelector(s => s.threads);
  const [selected, setSelected] = useState("deepseek");
  const [query, setQuery] = useState("");
  const [editor, setEditor] = useState<Editor | null>(null);
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [fetching, setFetching] = useState(false);
  const busy = saving || fetching;
  const [error, setError] = useState("");
  const providers = providersForDisplay(config.providers);
  const provider = providers.find(p => p.id === selected) ?? providers[0];
  const options = providers.flatMap(p => p.connected ? p.models.filter(m => m.enabled).map(m => ({
    value: modelKey(p, m), label: m.name, description: modelProviderLabel(p, m, zh), badge: formatContext(m.context),
    provider: p, model: m,
  })) : []);
  const current = options.find(opt => opt.value === config.primary);
  const efforts = current ? availableEfforts(current.provider, current.model) : [];
  const levels = effortLabels(zh);
  const matches = providers.filter(p =>
    [p.name, p.id === "chatgpt" ? "订阅 套餐 subscription plan" : "", ...p.models.flatMap(m => [m.name, m.id])].some(s => s.toLowerCase().includes(query.trim().toLowerCase()))
  );
  const connected = matches.filter(p => p.connected);
  const disconnected = matches.filter(p => !p.connected);
  const pinned = connected.length && disconnected[0]?.id === "deepseek" ? disconnected.splice(0, 1) : [];
  const groups = [
    { label: zh ? "置顶" : "Pinned", items: pinned },
    { label: zh ? "已连接" : "Connected", items: connected },
    { label: zh ? "未连接" : "Not connected", items: disconnected },
  ];

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 3600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  function chooseProvider(id: string) {
    setSelected(id);
    setQuery("");
  }

  function openEditor(next: Editor | null) {
    if (busy) return;
    setError("");
    setEditor(next);
  }

  async function commit(operation: () => Promise<LlmConfig>, id = selected, key?: string | null) {
    if (busy) return;
    setSaving(true);
    setError("");
    try {
      const next = await operation();
      storeActions.setLlmConfig(next);
      if (next.primary !== config.primary && !next.primary) {
        setNotice(zh ? "原默认模型已不可用，请重新选择。" : "Default model unavailable. Select a new one.");
      } else {
        setNotice(zh ? "配置已更新" : "Settings updated");
      }
      chooseProvider(id);
      setEditor(null);
    } catch (reason) {
      const message = String(reason);
      setError(key ? message.replaceAll(key, "••••") : message);
    } finally {
      setSaving(false);
    }
  }

  if (!provider) {
    return <div className="llm-inner">
      <p role="alert">{error || (zh ? "无法加载模型配置。" : "Could not load model settings.")}</p>
      <button className="btn" disabled={busy} onClick={() => commit(getLlmConfig)}>
        <RefreshCw size={14} />{zh ? "重新加载" : "Reload"}
      </button>
    </div>;
  }
  const plan = provider.id === "chatgpt";
  const name = providerLabel(provider, zh);
  const enabled = provider.models.filter(m => m.enabled).length;
  const canAdd = !plan && provider.connected && provider.models.length < 128 && !busy;
  const fetchModels = async () => {
    setFetching(true);
    setError("");
    try {
      const remote = await listLlmModels(provider);
      setEditor({ type: "import", models: newModels(provider, remote) });
    } catch (reason) {
      setError(String(reason));
    } finally {
      setFetching(false);
    }
  };
  const saveModel = (model: LlmModel, previous?: LlmModel) => {
    const models = previous ? provider.models.map(m => m.id === previous.id ? model : m) : [...provider.models, model];
    return commit(() => saveLlmProvider({ ...provider, models }));
  };
  const editModel = editor?.type === "model" && editor.model;
  const affected = !plan && (!editor || editor.type === "import") ? 0 : threads.filter(thread => thread.activeAgentId === "ollie" &&
    (editModel ? thread.activeModelId === modelKey(provider, editModel) : usesProvider(provider, thread.activeModelId))).length;
  const shared = { busy, error, affected, close: () => openEditor(null), clearError: () => setError("") };

  return (
    <div className="llm-page" onKeyDown={event => {
      if (!editor) return;
      event.stopPropagation();
      if (event.key === "Escape" && !event.nativeEvent.isComposing) openEditor(null);
    }}>
      <div className="llm-scroll">
        <div className="llm-inner">
          <header className="llm-top">
            <div>
              <h2>{t("llmSettings")}{preview && <span className="llm-tag">{zh ? "预览" : "Preview"}</span>}</h2>
              <p>{zh ? "为 Ollie Agent 选择默认模型，管理各服务商的连接和模型列表。" : "Choose a default model and manage provider connections for Ollie Agent."}</p>
            </div>
            <div className="llm-buttons">
              {returnToChat && <button className="btn btn-ghost" onClick={() => storeActions.setActiveTab("chat")}>
                <ArrowLeft size={14} />{zh ? "返回会话" : "Back to chat"}
              </button>}
              <button className="btn btn-primary" disabled={busy} onClick={() => openEditor({ type: "add" })}>
                <Plus size={15} />{zh ? "添加服务商" : "Add provider"}
              </button>
            </div>
          </header>
          {!editor && error && <div role="alert" className="llm-error">{error}</div>}

          <section className="llm-defaults">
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
            <p className={efforts.length ? "llm-wide" : undefined}>
              {zh ? "默认设置仅用于未指定模型的新会话。已有会话和待发消息会保留原来的选择。"
                : "Defaults apply to new chats without a model. Existing chats and queued messages keep their selected model."}
            </p>
          </section>

          <section className="llm-catalog">
            <aside className="llm-providers" aria-label={zh ? "服务商" : "Providers"}>
              <div className="llm-search">
                <Search size={14} aria-hidden />
                <input value={query} disabled={busy} onChange={e => setQuery(e.target.value)}
                  placeholder={zh ? "搜索服务商或模型" : "Find provider/model"}
                  aria-label={zh ? "搜索服务商或模型" : "Find provider or model"}
                  onKeyDown={e => {
                    if (e.key === "Escape") setQuery("");
                    if (e.key === "Enter" && matches[0] && !e.nativeEvent.isComposing) chooseProvider(matches[0].id);
                  }} />
                {query && <button className="icon-btn" aria-label={zh ? "清空" : "Clear"} onClick={() => setQuery("")}><X size={13} /></button>}
              </div>
              <div className="llm-sources">
                {groups.map(({ label, items }) => (
                  items.length > 0 && <div key={label}>
                    <div className="llm-caption">
                      {label}<span>{items.length}</span>
                    </div>
                    {items.map(p =>
                      <button className="llm-source" key={p.id} aria-pressed={provider.id === p.id} disabled={busy}
                        onClick={() => chooseProvider(p.id)} title={providerLabel(p, zh)}>
                        <Mark id={p.id} /><span>{providerLabel(p, zh)}</span>
                        {p.connected && <i aria-label={zh ? "已连接" : "Connected"} />}
                      </button>
                    )}
                  </div>
                ))}
                {!matches.length && <p>{zh ? "未找到匹配项" : "No matches"}</p>}
              </div>
            </aside>
            <div className="llm-mobile-picker">
              <Select value={provider.id} disabled={busy} ariaLabel={zh ? "服务商" : "Provider"}
                prefix={<Mark id={provider.id} />} onChange={chooseProvider}
                options={providers.map(p => ({
                  value: p.id, label: providerLabel(p, zh), dotColor: p.connected ? "var(--status-ok)" : "var(--border-strong)",
                }))} />
            </div>
            <div className="llm-detail">
              <header className="llm-brand">
                <Mark id={provider.id} />
                <div>
                  <h3><strong title={name}>{name}</strong>
                    {provider.connected && <span className="llm-connected"><i />{zh ? "已连接" : "Connected"}</span>}
                  </h3>
                  <p>{plan ? zh ? "ChatGPT 套餐 · Responses" : "ChatGPT plan · Responses" : protocolLabel(provider.id, provider.protocol, zh)}</p>
                </div>
                {!plan && <button className={`btn btn-sm${provider.connected ? "" : " btn-primary"}`}
                  disabled={busy} onClick={() => openEditor({ type: "connection" })}>
                  {provider.connected ? <Settings2 size={14} /> : <Link2 size={14} />}
                  {provider.connected ? zh ? "连接设置" : "Configure" : zh ? "连接" : "Connect"}
                </button>}
              </header>
              {plan ? <ChatgptPanel status={config.chatgpt} primary={config.primary} affected={affected}
                hasModels={provider.connected && enabled > 0} preview={preview} busy={busy} setBusy={setSaving} /> : <div className="llm-auth">
                <KeyRound size={15} />
                <strong>API Key · {provider.connected ? zh ? "已验证" : "Verified" : zh ? "未配置" : "Not set"}</strong>
                <span title={provider.url}>{provider.url}</span>
              </div>}
              {(!plan || provider.connected) && <>
                <div className="llm-model-heading">
                  <h3>{plan ? zh ? "可用模型" : "Available models" : zh ? "模型列表" : "Models"}<small>{provider.connected
                    ? zh ? `已启用 ${enabled}/${provider.models.length}` : `${enabled}/${provider.models.length} enabled`
                    : zh ? "连接后可用" : "Connect to enable"}</small></h3>
                  {!plan && <div className="llm-buttons">
                    {provider.connected && <button className="btn btn-ghost btn-sm" disabled={!canAdd} onClick={fetchModels}>
                      <Download size={14} />{fetching ? zh ? "获取中…" : "Loading…" : zh ? "获取模型" : "Fetch models"}
                    </button>}
                    <button className="btn btn-ghost btn-sm" disabled={!canAdd} onClick={() => openEditor({ type: "model" })}>
                      <Plus size={14} />{zh ? "添加模型" : "Add model"}
                    </button>
                  </div>}
                </div>
                <div className="llm-table">
                  <div className="llm-columns" aria-hidden>
                    <span>{zh ? "模型名称" : "Model name"}</span>
                    <span>{zh ? "上下文" : "Context"}</span>
                    <span>{zh ? "能力" : "Features"}</span>
                    <span>{plan ? zh ? "可用" : "Ready" : zh ? "启用" : "Enabled"}</span>
                  </div>
                  {provider.models.map(m => {
                    const primary = modelKey(provider, m) === config.primary;
                    const reasoning = availableEfforts(provider, m).length > 0;
                    return <div key={m.id} className={`llm-columns llm-model${m.enabled ? "" : " off"}`}>
                      {plan ? <span className="llm-cell" title={m.id}>
                        <Box size={16} /><strong>{m.name}</strong>
                        {primary && <span className="llm-tag">{zh ? "默认" : "Default"}</span>}
                      </span> : <button className="llm-cell" disabled={busy || !provider.connected} onClick={() => openEditor({ type: "model", model: m })}
                        aria-label={`${zh ? "编辑模型" : "Edit model"} ${m.name}`} title={m.id}>
                        <Box size={16} />
                        <strong>{m.name}</strong>
                        {primary && <span className="llm-tag">{zh ? "默认" : "Default"}</span>}
                        <Pencil className="llm-pencil" size={12} />
                      </button>}
                      <span className="llm-mono" title={`${m.context} tokens`}>{formatContext(m.context)}</span>
                      <span className="llm-features">
                        {m.tools && <Wrench size={15} aria-label={zh ? "工具调用" : "Tool calls"} />}
                        {m.vision && <Eye size={15} aria-label={zh ? "图片输入" : "Image input"} />}
                        {reasoning && <Brain size={15} aria-label={zh ? "推理" : "Reasoning"} />}
                        {!m.tools && !m.vision && !reasoning && "—"}
                      </span>
                      {plan ? <span>{m.enabled ? <Check size={15} color="var(--status-ok)" /> : "—"}</span> :
                      <button type="button" role="switch" aria-label={m.name} aria-checked={m.enabled} disabled={busy || !provider.connected}
                        className={`ui-switch${m.enabled ? " checked" : ""}`}
                        onClick={() => saveModel({ ...m, enabled: !m.enabled }, m)}>
                        <span className="ui-switch-thumb" />
                      </button>}
                    </div>;
                  })}
                  {!provider.models.length && <p>{plan ? zh ? "暂无可用模型，请刷新模型列表。" : "No models available. Refresh the list."
                    : zh ? "暂无模型，点击「添加模型」开始配置。" : "Add a model to get started."}</p>}
                </div>
                <div className="llm-legend">
                  <Wrench size={14} />{zh ? "工具调用" : "Tool calls"}
                  <Eye size={14} />{zh ? "图片输入" : "Image input"}
                  <Brain size={14} />{zh ? "推理强度可调" : "Reasoning levels"}
                </div>
              </>}
            </div>
          </section>
          <footer className="llm-note">
            {preview ? <FlaskConical size={14} /> : <ShieldCheck size={14} />}
            <span role="status">{notice || (preview
              ? zh ? "浏览器仅模拟连接，刷新后重置。请勿输入真实密钥。" : "Browser simulation only. Reload to reset. Never enter real API keys."
              : plan ? zh ? "ChatGPT 套餐和 OpenAI API Key 分别管理。" : "ChatGPT plan usage and OpenAI API keys are managed separately."
              : zh ? "API Key 保存在系统凭据库中。断开连接会清除密钥并保留模型配置。" : "Keys are stored in the system keychain. Disconnect to clear the key and keep your models.")}</span>
          </footer>
        </div>
      </div>
      {editor && (!plan || editor.type === "add") && (editor.type === "model"
        ? <ModelEditor {...shared} provider={provider} model={editor.model}
            save={model => saveModel(model, editor.model)}
            remove={() => commit(() => saveLlmProvider({ ...provider, models: provider.models.filter(m => m.id !== editor.model?.id) }))} />
        : editor.type === "import"
        ? <ImportEditor {...shared} provider={provider} models={editor.models}
            save={added => commit(() => saveLlmProvider({ ...provider, models: [...provider.models, ...added] }))} />
        : <ConnectionEditor {...shared} provider={editor.type === "add" ? undefined : provider}
            providers={config.providers} preview={preview}
            save={(updated, key, ticket) => commit(() => saveLlmProvider(updated, key, ticket), updated.id, key)}
            disconnect={() => commit(() => disconnectLlmProvider(provider.id))}
            remove={() => commit(() => deleteLlmProvider(provider.id), "deepseek")} />)}
    </div>
  );
}
