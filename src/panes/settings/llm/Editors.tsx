import { useEffect, useState, type ReactNode } from "react";
import { Check, Download, PlugZap } from "lucide-react";
import { ModalShell } from "../../../components/modals/ModalShell";
import { Select } from "../../../components/Select";
import { useI18n } from "../../../i18n";
import {
  deepseekFormats, listLlmModels, providerLabel, supportedEfforts, testLlmConnection, type LlmModel, type LlmProvider, type LlmProtocol,
} from "../../../ipc/llm";
import {
  blankModel, duplicateName, effortLabels, isPreset, knownModel, modelsForProbe, protocolLabel, protocolsFor, validEndpoint, validModel, validModelId,
} from "./model";
import { ModelPicker } from "./ModelPicker";

interface EditorProps {
  close: () => void;
  remove: () => void;
  busy: boolean;
  error: string;
  clearError: () => void;
  affected: number;
}

function Editor({ title, close, apply, action, children, danger, error, disabled, busy, affected, clearError }: {
  title: string; close: () => void; apply: () => void; action: string; children: ReactNode;
  danger?: { label: string; run: () => void; hint?: string }[]; error: string; disabled?: boolean; busy: boolean; affected: number;
  clearError: () => void;
}) {
  const zh = useI18n().locale === "zh-CN";
  const [confirm, setConfirm] = useState<number>();
  const pending = confirm !== undefined && danger?.[confirm];
  return (
    <ModalShell title={title} onClose={close} footer={
      <div className="llm-actions">
        {!pending && danger?.map(({ label }, i) =>
          <button key={label} disabled={busy} className="btn btn-ghost" onClick={() => { clearError(); setConfirm(i); }}>{label}</button>)}
        <span />
        <button className="btn" disabled={busy} onClick={() => { clearError(); pending ? setConfirm(undefined) : close(); }}>{zh ? "取消" : "Cancel"}</button>
        {pending ? <button className="btn btn-danger" disabled={busy} onClick={pending.run}>
          {pending.label}
        </button> : <button className="btn btn-primary" form="llm-editor" type="submit" disabled={busy || disabled}>{action}</button>}
      </div>
    }>
      {pending ? <p>{zh
        ? `确认${pending.label}？${pending.hint ?? ""}${affected} 个会话使用此配置。历史记录将保留，受影响的会话需要重新选择模型，待发消息不会自动改投。`
        : `${pending.label}? ${pending.hint ?? ""}${affected} chats use this configuration. History is kept. Choose a new model for affected chats. Queued messages will not be rerouted.`}</p>
        : <form id="llm-editor" autoComplete="off" onChange={clearError} onSubmit={event => {
            event.preventDefault();
            if (!busy && !disabled) apply();
          }}>
            <fieldset disabled={busy} className="llm-form">{children}</fieldset>
          </form>}
      {error && <div className="llm-error" role="alert">{error}</div>}
    </ModalShell>
  );
}

function invalidIdMessage(protocol: LlmProtocol, zh: boolean) {
  if (protocol === "google-generative-ai") {
    return zh ? "Google 模型 ID 只支持字母、数字、点、下划线和连字符。请移除 models/ 前缀，修改或移除不兼容的 ID。"
      : "Use only letters, digits, dots, underscores and hyphens in Google model IDs. Remove the models/ prefix and edit or remove incompatible IDs.";
  }
  return zh ? "请输入不含空格的模型 ID" : "Enter a model ID without whitespace";
}

function Capabilities({ model, update, protocol, providerId }: {
  model: LlmModel; update: (model: LlmModel) => void; protocol?: LlmProtocol; providerId: string;
}) {
  const zh = useI18n().locale === "zh-CN";
  const efforts = protocol ? supportedEfforts(protocol, providerId) : [];
  const noVision = knownModel(providerId, model.id)?.vision === false;
  const labels = effortLabels(zh);
  return <>
    <div className="llm-checks">
      <label><input type="checkbox" checked={model.tools} onChange={e => update({ ...model, tools: e.target.checked })} />
        {zh ? "工具调用" : "Tool calls"}</label>
      <label><input type="checkbox" disabled={noVision} checked={model.vision} onChange={e => update({ ...model, vision: e.target.checked })} />
        {zh ? "图片输入" : "Image input"}{noVision && (zh ? "（不支持）" : " (unsupported)")}</label>
    </div>
    {efforts.length > 0 && <div className="llm-checks">
      <span className="field-label">{zh ? "支持的推理强度" : "Reasoning levels"}</span>
      {efforts.map(value =>
        <label key={value}><input type="checkbox" checked={model.efforts.includes(value)} onChange={e => {
          const values = e.target.checked ? [...model.efforts, value] : model.efforts.filter(v => v !== value);
          update({ ...model, efforts: values });
        }} />{labels[value]}</label>)}
    </div>}
  </>;
}

export function ImportEditor({ provider, models, save, ...props }: Omit<EditorProps, "remove"> & {
  provider: LlmProvider; models: LlmModel[]; save: (selected: LlmModel[]) => void;
}) {
  const zh = useI18n().locale === "zh-CN";
  const [selected, setSelected] = useState<string[]>([]);
  return (
    <Editor {...props} title={providerLabel(provider, zh) + (zh ? " · 导入模型" : " · Import models")}
      apply={() => save(models.filter(m => selected.includes(m.id)))} disabled={!selected.length}
      action={zh ? `导入模型 (${selected.length})` : `Import (${selected.length})`}>
      {models.length ? <>
        <ModelPicker models={models} limit={128 - provider.models.length} selected={selected}
          toggle={model => setSelected(ids => ids.includes(model.id) ? ids.filter(id => id !== model.id) : [...ids, model.id])} />
        <div className="field-hint">{zh ? "未知能力默认关闭。导入后可编辑上下文窗口和模型能力。"
          : "Unknown capabilities stay off. You can edit the context window and capabilities after import."}</div>
      </> : <div className="field-hint">{zh ? "暂无可导入的新模型。也可手动添加模型 ID。"
        : "No new models to import. You can add a model ID manually."}</div>}
    </Editor>
  );
}

export function ConnectionEditor({ provider, providers, save, disconnect, preview, remove, busy, error, ...props }: EditorProps & {
  provider?: LlmProvider; providers: LlmProvider[]; preview: boolean; disconnect: () => void;
  save: (provider: LlmProvider, apiKey: string | null, ticket: string | null) => void;
}) {
  const zh = useI18n().locale === "zh-CN";
  const [id] = useState(() => provider?.id ?? crypto.randomUUID());
  const protocols = protocolsFor(id);
  const protocolTitle = zh ? id === "deepseek" ? "通信协议" : "API 协议" : "API format";
  const custom = !isPreset(id);
  const [protocol, setProtocol] = useState<LlmProtocol>(provider?.protocol ?? "openai-completions");
  const [name, setName] = useState(provider?.name ?? "");
  const [baseUrl, setUrl] = useState(provider?.url ?? "");
  const url = id === "deepseek" ? deepseekFormats[protocol]?.url ?? "" : baseUrl;
  const [key, setKey] = useState("");
  const suggested = provider?.models.find(m => m.enabled) ?? provider?.models[0];
  const [probe, setProbe] = useState(suggested ?? blankModel());
  const [candidates, setCandidates] = useState<LlmModel[]>();
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState("");
  const modelId = probe.id.trim();
  const stored = provider?.models.find(m => m.id === modelId);
  const models = provider?.models ?? [];
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState("");
  const [ticket, setTicket] = useState<string | null>(null);
  const needsKey = !provider?.connected || provider.url !== url.trim() || provider.protocol !== protocol;
  const needsTest = needsKey || !!key;
  const draft: LlmProvider = {
    id, name: name.trim(), url: url.trim(), protocol, version: provider?.version ?? "", connected: !!provider?.connected,
    models: modelsForProbe(provider, probe),
  };
  const invalid = duplicateName(providers, draft) ? zh ? "服务商名称已存在" : "Provider name already in use"
    : url && !validEndpoint(draft.url) ? zh ? "请使用不含凭据、查询参数或锚点的 HTTPS 地址。" : "Use HTTPS without credentials, query or fragment."
    : /[^!-~]/.test(key) ? zh ? "密钥只能包含可见的 ASCII 字符" : "Use a key with printable ASCII characters and no spaces"
    : "";
  const modelError = draft.models.length > 128 ? zh ? "每个服务商最多添加 128 个模型。" : "Limit of 128 models per provider."
    : !draft.models.every(model => validModelId(model.id, protocol)) ? invalidIdMessage(protocol, zh)
    : "";
  const incomplete = !!invalid || !draft.name || !draft.url || (needsKey && !key);
  const canTest = !incomplete && !!modelId && !modelError;
  const pending = testing || loading || busy;

  useEffect(() => {
    if (!ticket) return;
    const timer = window.setTimeout(() => {
      setTicket(null);
      setTestError(zh ? "验证已过期，请重新测试。" : "Verification expired. Test the connection again.");
    }, 600000);
    return () => window.clearTimeout(timer);
  }, [ticket, zh]);

  function invalidate(clearList = false) {
    props.clearError();
    setListError("");
    if (clearList) setCandidates(undefined);
    setTicket(null);
    setTestError("");
  }

  function changeCredentials(value: string) {
    invalidate(true);
    setKey(value);
    if (!stored) setProbe(knownModel(id, probe.id) ?? blankModel(probe.id));
  }

  async function fetchModels() {
    props.clearError();
    setListError("");
    setLoading(true);
    try {
      // Listing is independent of the untested ID currently being typed.
      const remote = await listLlmModels({ ...draft, models: [] }, key || null);
      setCandidates(remote);
    } catch (reason) {
      const message = String(reason);
      setListError(key ? message.replaceAll(key, "••••") : message);
    } finally {
      setLoading(false);
    }
  }

  function selectProbe(model: LlmModel) {
    invalidate(true);
    setProbe(models.find(m => m.id === model.id) ?? knownModel(id, model.id) ?? model);
  }

  async function test() {
    invalidate();
    setTesting(true);
    try {
      setTicket(await testLlmConnection(draft, key || null, modelId.trim()));
    } catch (reason) {
      const message = String(reason);
      setTestError(key ? message.replaceAll(key, "••••") : message);
    } finally {
      setTesting(false);
    }
  }

  const title = provider ? providerLabel(provider, zh) + (zh ? " · 连接设置" : " · Connection")
    : zh ? "添加自定义服务商" : "Add custom provider";
  const danger = [];
  if (provider?.connected) danger.push({
    label: zh ? "断开连接" : "Disconnect", run: disconnect,
    hint: zh ? "密钥将被清除，模型配置会保留。" : "The key will be cleared while keeping model settings. ",
  });
  if (provider && custom) danger.push({ label: zh ? "删除服务商" : "Delete provider", run: remove });
  return (
    <Editor {...props} title={title} danger={danger} busy={pending} error={testError || invalid || modelError || error}
      apply={() => save(draft, key || null, ticket)}
      disabled={incomplete || !!modelError || (needsTest && !ticket) || !!testError}
      action={zh ? "保存" : "Save"}>
      {protocols.length > 1 && <div className={custom ? "llm-form-pair" : undefined}>
        {custom && <label className="field-group">
          <span className="field-label">{zh ? "服务商名称" : "Provider name"}</span>
          <input autoFocus className="input" value={name} required maxLength={60}
            onChange={e => { invalidate(); setName(e.target.value); }} placeholder={zh ? "例如 公司网关" : "e.g. Team gateway"} />
        </label>}
        <div className="field-group">
          <span className="field-label">{protocolTitle}</span>
          <Select<LlmProtocol> ariaLabel={protocolTitle} disabled={pending} value={protocol}
            options={protocols.map(value => ({ value, label: protocolLabel(id, value, zh) }))}
            onChange={value => {
              if (value === protocol) return;
              if (id === "deepseek") invalidate(true);
              else changeCredentials("");
              setProtocol(value);
            }} />
        </div>
      </div>}
      <label className="field-group">
        <span className="field-label">{zh ? "服务地址" : "Base URL"}
          {protocols.length === 1 && <span>{protocolLabel(id, protocol, zh)}</span>}</span>
        <input className="input" value={url} onChange={e => { changeCredentials(""); setUrl(e.target.value); }}
          type="url" required readOnly={!custom} maxLength={2048} placeholder="https://gateway.example.com/v1" />
        {custom && <span className="field-hint">{zh
          ? "配置 Kimi 或 OpenRouter 时，请按服务商文档选择兼容协议，填写基础地址。"
          : "For Kimi or OpenRouter, check the provider’s documentation for the compatible format and base URL."}</span>}
      </label>
      <label className="field-group">
        <span className="field-label">API Key<span>{preview ? zh ? "仅输入虚构值" : "Dummy values only"
          : zh ? "保存在系统凭据库" : "Stored in the system keychain"}</span></span>
        <input className="input" autoFocus={!custom} type="password" autoComplete="new-password"
          required={needsKey} maxLength={2000} value={key} onChange={e => changeCredentials(e.target.value)}
          placeholder={!needsKey ? zh ? "已保存，留空不更换" : "Saved. Leave blank to keep"
            : provider?.connected ? zh ? "地址或协议已变更，请重新输入密钥" : "URL or format changed. Re-enter your key"
            : zh ? "输入 API Key" : "Enter API key"} />
      </label>
      <div className="field-group">
        <span className="field-label">{zh ? "测试模型 ID" : "Test model ID"}</span>
        <div className="llm-probe">
          <input className="input" aria-label={zh ? "测试模型 ID" : "Test model ID"} required={needsTest}
            list="llm-configured" pattern="\S+" maxLength={200} value={probe.id} placeholder="my-coding-model"
            onChange={e => selectProbe(blankModel(e.target.value))} />
          <datalist id="llm-configured">{models.map(model => <option key={model.id} value={model.id} />)}</datalist>
          <button type="button" className="btn" disabled={pending || incomplete}
            onClick={() => candidates ? setCandidates(undefined) : fetchModels()}>
            <Download size={14} />
            {loading ? zh ? "获取中…" : "Loading…" : candidates ? zh ? "收起" : "Hide" : zh ? "获取模型" : "Fetch models"}
          </button>
        </div>
        {listError && <span className="llm-error" role="alert">{listError}</span>}
        {candidates && (candidates.length
          ? <ModelPicker models={candidates} single limit={1} selected={[modelId]} toggle={selectProbe} />
          : <span className="field-hint">{zh ? "未返回模型，请手动填写 ID。" : "No models returned. Enter an ID manually."}</span>)}
        {modelId && !stored && <span className="field-hint">{zh ? "保存时将添加此模型。未知能力默认关闭。" : "Saving adds this model. Unknown capabilities default to off."}</span>}
      </div>
      {modelId && !stored && <Capabilities model={probe} providerId={id} protocol={id === "deepseek" ? protocol : undefined}
        update={value => { invalidate(); setProbe(value); }} />}
      {provider?.connected && needsTest && <div className="field-hint">{zh
        ? "更换密钥、协议或地址后，原有会话需重新选择模型。"
        : "Choose the model again in existing chats after changing the key, format or URL."}</div>}
      <div className="llm-test">
        <button className="btn" type="button" disabled={!canTest || testing || busy} onClick={test}>
          {ticket ? <Check size={15} /> : <PlugZap size={15} />}
          {testing ? zh ? "验证中…" : "Testing…" : ticket || testError ? zh ? "重新测试" : "Test again" : zh ? "测试连接" : "Test connection"}
        </button>
        <span className="field-hint" role="status">
          {ticket ? zh ? "已验证，请在 10 分钟内保存。" : "Verified. Save within 10 minutes."
            : testError ? zh ? "验证失败。" : "Test failed."
            : needsTest && canTest ? zh ? "待验证。" : "Verification required. " : ""}
          {preview ? zh ? "仅模拟测试，不发送请求。请勿输入真实密钥。" : "Simulated test only. Never enter a real key."
            : zh ? "将发送一条固定的短请求，可能产生费用。不含会话或项目内容。" : "Sends a fixed short request that may incur charges. No chat or project content is included."}
        </span>
      </div>
    </Editor>
  );
}

export function ModelEditor({ provider, model, save, remove, ...props }: EditorProps & {
  provider: LlmProvider; model?: LlmModel; save: (model: LlmModel) => void;
}) {
  const zh = useI18n().locale === "zh-CN";
  const [draft, setDraft] = useState<LlmModel>(model ?? blankModel());
  const updated = { ...draft, id: draft.id.trim(), name: draft.name.trim() || draft.id.trim().slice(0, 100) };
  const duplicate = provider.models.some(m => m !== model && m.id === updated.id);
  const maxContext = knownModel(provider.id, updated.id)?.context ?? 10000000;
  const action = model ? zh ? "保存" : "Save" : zh ? "添加模型" : "Add model";
  const title = model ? zh ? "编辑模型" : "Edit model" : action;
  return (
    <Editor {...props} title={`${providerLabel(provider, zh)} · ${title}`} action={action}
      apply={() => save(updated)} disabled={duplicate || !validModel(updated, provider.protocol, provider.id)}
      error={duplicate ? zh ? "当前服务商已有该模型 ID" : "Model ID already in use for this provider"
        : updated.context > maxContext ? zh ? `上下文窗口不能超过 ${maxContext} tokens。` : `Context window cannot exceed ${maxContext} tokens.`
        : updated.id && !validModelId(updated.id, provider.protocol) ? invalidIdMessage(provider.protocol, zh) : props.error}
      danger={model ? [{ label: zh ? "移除模型" : "Remove model", run: remove }] : []}>
      <label className="field-group">
        <span className="field-label">{zh ? "模型 ID" : "Model ID"}</span>
        <input autoFocus className="input" value={draft.id} required pattern="\S+" maxLength={200} placeholder="my-coding-model"
          onChange={e => {
            const id = e.target.value;
            const known = knownModel(provider.id, id);
            if (known) {
              setDraft({ ...(model?.id === id ? model : known), id, enabled: draft.enabled });
              return;
            }
            const capabilities = model?.id === id ? model : blankModel();
            setDraft({ ...draft, id, tools: capabilities.tools, vision: capabilities.vision, efforts: capabilities.efforts });
          }} />
      </label>
      <div className="llm-form-pair">
        <label className="field-group">
          <span className="field-label">{zh ? "显示名称" : "Display name"}</span>
          <input className="input" value={draft.name} maxLength={100} placeholder={zh ? "默认使用模型 ID" : "Defaults to model ID"}
            onChange={e => setDraft({ ...draft, name: e.target.value })} />
        </label>
        <label className="field-group">
          <span className="field-label">{zh ? "上下文窗口 (tokens)" : "Context window (tokens)"}</span>
          <input className="input" type="number" value={draft.context || ""} min={1024} max={maxContext} required
            onChange={e => setDraft({ ...draft, context: Number(e.target.value) })} />
        </label>
      </div>
      <Capabilities model={draft} update={setDraft} protocol={provider.protocol} providerId={provider.id} />
      <div className="field-hint">{zh ? "请根据模型文档填写，仅勾选已确认支持的能力和推理档位。"
        : "Check the model documentation and select only confirmed capabilities and reasoning levels."}</div>
    </Editor>
  );
}
