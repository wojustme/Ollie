import React, { useEffect, useMemo, useRef, useState } from "react";
import "./agents-pane.css";
import {
  ShieldCheck,
  BookOpen,
  ChartColumn,
  X,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Plus,
  Trash2,
  Star,
  Copy,
  Check,
  Pencil,
  Cpu,
  Gauge,
  Zap,
  Terminal,
  Search,
  RotateCcw,
  Save,
  Clock,
  Plug,
} from "lucide-react";
import { useI18n } from "../i18n";
import {
  pushToast,
  storeActions,
  useStoreSelector,
} from "../ipc/store";
import {
  BUILTIN_AGENT_IDS,
  type AgentModelDescriptor,
  type AgentOverrideConfig,
  type AgentProtocolKind,
  type CustomAgentConfig,
} from "../ipc/types";
import {
  formatEffortLabel,
  formatSpeedLabel,
  getAgentMeta,
  getAgentOverride,
  getEffortsForAgent,
  getEffortsForModel,
  getModelsForAgent,
  getSpeedsForAgent,
  isAgentEnabled,
  isDoctorReady,
} from "../utils/agents";
import { AgentIcon } from "../components/AgentBadge";
import { Select } from "../components/Select";
import { ToolsPane } from "./ToolsPane";
import { findBuiltinModel, isBuiltinAgent } from "../ipc/builtin";
import { useAgentReadiness } from "./useAgentReadiness";
import { OllieAgentDetails } from "./settings/llm/OllieAgentDetails";

type DetailSubTab = "models" | "capabilities" | "accounts" | "context" | "usage";

interface AgentListEntry {
  id: string;
  displayName: string;
  custom: boolean;
  /** The in-process agent has no CLI protocol or binary. */
  protocol: AgentProtocolKind | null;
  available: boolean;
  version: string | null;
  binaryPath: string | null;
  error: string | null;
  enabled: boolean;
  customConfig?: CustomAgentConfig;
}

export interface AgentsPaneProps {
  embeddedMode: "cli" | "mcp";
}

export const AgentsPane: React.FC<AgentsPaneProps> = ({ embeddedMode }) => {
  const { t } = useI18n();
  if (embeddedMode === "cli") return <AgentDirectory />;
  return (
    <div className="agents-pane agents-pane-embedded">
      <div className="agents-pane-toolbar tools-heading">
        <div className="agents-title-wrap">
          <Plug size={16} style={{ color: "var(--accent)" }} />
          <h2 className="agents-pane-title">{t("agentsModeMcp")}</h2>
        </div>
      </div>
      <ToolsPane />
    </div>
  );
};

function AgentDirectory() {
  const { t } = useI18n();
  const readiness = useAgentReadiness();
  const llmConfig = useStoreSelector((s) => s.llmConfig);
  const doctorItems = useStoreSelector((s) => s.doctorItems);
  const doctorLoading = useStoreSelector((s) => s.doctorLoading);
  const customAgents = useStoreSelector((s) => s.customAgents);
  const discoveredModels = useStoreSelector((s) => s.discoveredModels);
  const modelsLoadingByAgent = useStoreSelector((s) => s.modelsLoadingByAgent);
  const modelsLiveByAgent = useStoreSelector((s) => s.modelsLiveByAgent);
  const accounts = useStoreSelector((s) => s.accounts);
  const settings = useStoreSelector((s) => s.settings);

  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState(
    isBuiltinAgent("ollie", customAgents) ? "ollie" : settings.defaultAgentId
  );
  const requestedTab = useStoreSelector(s => s.agentSettingsTab);
  const [subTab, setSubTab] = useState<DetailSubTab>(
    isBuiltinAgent(selectedId, customAgents) && requestedTab ? requestedTab : "models"
  );
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{
    id: string;
    previousId?: string;
    warning?: boolean;
  } | null>(null);

  // Custom agent registration / editing mode
  const [editingCustomMode, setEditingCustomMode] = useState<
    null | "new" | string
  >(null);
  const [customId, setCustomId] = useState("");
  const [customDisplayName, setCustomDisplayName] = useState("");
  const [customProtocol, setCustomProtocol] = useState<AgentProtocolKind>("acp");
  const [customCommandStr, setCustomCommandStr] = useState("");
  const [customEnvStr, setCustomEnvStr] = useState("");

  // Binary path draft for selected agent
  const [binaryDraft, setBinaryDraft] = useState("");
  const [copiedPath, setCopiedPath] = useState(false);

  // Custom model injection form
  const [newModelId, setNewModelId] = useState("");
  const [newModelName, setNewModelName] = useState("");

  // Embedded BYOS account creation form
  const [accLabel, setAccLabel] = useState("");
  const [accPriority, setAccPriority] = useState(1);
  const [accApiKey, setAccApiKey] = useState("");
  const [creatingAcc, setCreatingAcc] = useState(false);
  const doctorRequestedRef = useRef(false);

  const doctorReady = isDoctorReady(doctorItems);
  const isDetecting = !doctorReady && doctorLoading;

  useEffect(() => {
    if (doctorItems.length === 0 && !doctorLoading && !doctorRequestedRef.current) {
      doctorRequestedRef.current = true;
      void storeActions.runDoctor();
    }
  }, [doctorItems.length, doctorLoading]);

  const accountsByAgent = useMemo(() => {
    const map: Record<string, typeof accounts> = {};
    for (const acc of accounts) {
      const list = map[acc.agentId] ?? [];
      list.push(acc);
      map[acc.agentId] = list;
    }
    for (const key of Object.keys(map)) {
      map[key]!.sort((a, b) => a.priority - b.priority);
    }
    return map;
  }, [accounts]);

  const entries = useMemo<AgentListEntry[]>(() => {
    const list: AgentListEntry[] = [];
    for (const id of BUILTIN_AGENT_IDS) {
      const doc = doctorItems.find((d) => d.agentId === id);
      const meta = getAgentMeta(id, customAgents);
      list.push({
        id,
        displayName: doc?.displayName ?? meta.name,
        custom: false,
        protocol:
          doc?.protocol ??
          (id === "codex"
            ? "codex-app-server"
            : id === "claude"
              ? "claude-stream-json"
              : "acp"),
        available: doc?.installed ?? false,
        version: doc?.version ?? null,
        binaryPath: doc?.binaryPath ?? null,
        error: doc?.error ?? null,
        enabled: isAgentEnabled(id, settings, customAgents),
      });
    }
    if (isBuiltinAgent("ollie", customAgents)) {
      const model = findBuiltinModel(llmConfig, llmConfig.primary)?.model;
      list.push({
        id: "ollie",
        displayName: getAgentMeta("ollie").name,
        custom: false,
        protocol: null,
        available: !!model,
        version: model?.name || model?.id || null,
        binaryPath: null,
        error: null,
        enabled: isAgentEnabled("ollie", settings, customAgents),
      });
    }
    for (const cfg of customAgents) {
      const doc = doctorItems.find((d) => d.agentId === cfg.agentId);
      list.push({
        id: cfg.agentId,
        displayName: cfg.displayName,
        custom: true,
        protocol: cfg.protocol,
        available: doc?.installed ?? false,
        version: doc?.version ?? null,
        binaryPath: doc?.binaryPath ?? cfg.command.join(" "),
        error: doc?.error ?? null,
        enabled: cfg.enabled,
        customConfig: cfg,
      });
    }
    return list;
  }, [doctorItems, customAgents, settings, llmConfig]);

  const filteredEntries = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (e) =>
        e.displayName.toLowerCase().includes(q) ||
        e.id.toLowerCase().includes(q) ||
        (e.protocol ?? t("inProcessAgent")).toLowerCase().includes(q) ||
        e.version?.toLowerCase().includes(q)
    );
  }, [entries, search, t]);

  const selectedEntry = useMemo(
    () => entries.find((e) => e.id === selectedId) ?? entries[0] ?? null,
    [entries, selectedId]
  );

  // Live-fetch models when opening the Models sub-tab for an installed agent
  useEffect(() => {
    if (subTab === "models" && selectedEntry?.protocol && selectedEntry.available && selectedEntry.enabled) {
      void storeActions.refreshAgentModels(selectedEntry.id);
    }
  }, [subTab, selectedEntry?.id, selectedEntry?.protocol, selectedEntry?.available, selectedEntry?.enabled]);

  const selectedOverride = useMemo<AgentOverrideConfig>(
    () =>
      selectedEntry
        ? getAgentOverride(selectedEntry.id, settings.agentOverrides)
        : { enabled: true, binaryPath: null, customModels: [] },
    [selectedEntry, settings.agentOverrides]
  );

  // Sync binaryDraft whenever switching selected agent or persisted override changes
  useEffect(() => {
    setBinaryDraft(selectedOverride.binaryPath ?? "");
    setCopiedPath(false);
    setNewModelId("");
    setNewModelName("");
    setAccLabel("");
    setAccApiKey("");
    setAccPriority((accountsByAgent[selectedEntry?.id ?? ""]?.length ?? 0) + 1);
  }, [selectedEntry?.id, selectedOverride.binaryPath, accountsByAgent]);

  const updateAgentOverride = async (
    targetId: string,
    updater: (cur: AgentOverrideConfig) => AgentOverrideConfig
  ) => {
    const currentMap = settings.agentOverrides ?? {};
    const cur = getAgentOverride(targetId, currentMap);
    const nextOverride = updater(cur);
    return storeActions.updateSettings({
      agentOverrides: {
        ...currentMap,
        [targetId]: nextOverride,
      },
    });
  };

  const selectAgent = (id: string) => {
    setEditingCustomMode(null);
    setSelectedId(id);
    setSubTab("models");
    setNotice(null);
  };

  const handleToggleEnabled = async (entry: AgentListEntry) => {
    if (entry.enabled && entry.id === settings.defaultAgentId) {
      setNotice({ id: entry.id, warning: true });
      return;
    }
    setNotice(null);
    setSaving(true);
    try {
      if (entry.customConfig) {
        await storeActions.upsertCustomAgent({ ...entry.customConfig, enabled: !entry.enabled });
      } else {
        const saved = await updateAgentOverride(entry.id, (cur) => ({ ...cur, enabled: !entry.enabled }));
        if (saved && !entry.enabled && entry.protocol && !entry.available) void storeActions.runDoctor();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSetDefault = async (entry: AgentListEntry, undo = false) => {
    if (saving || !entry.available || !entry.enabled || entry.id === settings.defaultAgentId) return;
    setSaving(true);
    try {
      const previousId = settings.defaultAgentId;
      if (await storeActions.updateSettings({ defaultAgentId: entry.id })) {
        setNotice(undo ? null : { id: entry.id, previousId });
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSaveBinaryOverride = async (entry: AgentListEntry, value: string | null) => {
    const trimmed = value?.trim() || null;
    if (!await updateAgentOverride(entry.id, (cur) => ({ ...cur, binaryPath: trimmed }))) return;
    pushToast(t("binaryOverrideSaved", { name: entry.displayName }), "info");
    void storeActions.runDoctor();
  };

  const handleAddCustomModel = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!selectedEntry) return;
    const id = newModelId.trim();
    if (!id) return;
    const displayName = newModelName.trim() || id;
    const descriptor: AgentModelDescriptor = {
      id,
      displayName,
      contextWindow: null,
      isDefault: false,
    };
    const saved = await updateAgentOverride(selectedEntry.id, (cur) => {
      if (cur.customModels.some((m) => m.id === id)) return cur;
      return {
        ...cur,
        customModels: [...cur.customModels, descriptor],
      };
    });
    if (!saved) return;
    setNewModelId("");
    setNewModelName("");
    pushToast(t("modelAddedToast", { id }), "info");
  };

  const handleRemoveCustomModel = async (modelId: string) => {
    if (!selectedEntry) return;
    await updateAgentOverride(selectedEntry.id, (cur) => ({
      ...cur,
      customModels: cur.customModels.filter((m) => m.id !== modelId),
      ...(cur.defaultModelId === modelId && { defaultModelId: null, defaultReasoningEffort: null }),
    }));
  };

  const handleCreateAccount = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!selectedEntry || !accLabel.trim() || creatingAcc) return;
    setCreatingAcc(true);
    try {
      await storeActions.createAccount({
        agentId: selectedEntry.id,
        label: accLabel.trim(),
        priority: accPriority,
        apiKeySecret: accApiKey.trim() || null,
      });
      setAccLabel("");
      setAccApiKey("");
    } finally {
      setCreatingAcc(false);
    }
  };

  const openNewCustomForm = () => {
    setEditingCustomMode("new");
    setCustomId("");
    setCustomDisplayName("");
    setCustomProtocol("acp");
    setCustomCommandStr("");
    setCustomEnvStr("");
  };

  const openEditCustomForm = (cfg: CustomAgentConfig) => {
    setEditingCustomMode(cfg.agentId);
    setCustomId(cfg.agentId);
    setCustomDisplayName(cfg.displayName);
    setCustomProtocol(cfg.protocol);
    setCustomCommandStr(cfg.command.join(" "));
    setCustomEnvStr(cfg.envAllowlist.join(", "));
  };

  const handleSaveCustomAgent = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const cleanId = (editingCustomMode && editingCustomMode !== "new"
      ? editingCustomMode
      : customId
    )
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "-");
    const cmdParts = customCommandStr.trim().split(/\s+/).filter(Boolean);
    if (!cleanId || !customDisplayName.trim() || cmdParts.length === 0) return;
    if (cleanId === "ollie" && editingCustomMode !== "ollie") {
      pushToast(t("ollieReserved"), "warn");
      return;
    }

    const existing = customAgents.find((c) => c.agentId === cleanId);
    const envAllowlist = customEnvStr
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    await storeActions.upsertCustomAgent({
      agentId: cleanId,
      displayName: customDisplayName.trim(),
      command: cmdParts,
      protocol: customProtocol,
      envAllowlist,
      enabled: existing?.enabled ?? true,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    });
    selectAgent(cleanId);
  };

  const handleCopyPath = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  const builtinFiltered = filteredEntries.filter((e) => !e.custom);
  const customFiltered = filteredEntries.filter((e) => e.custom);

  const selectedModels = useMemo(
    () =>
      selectedEntry
        ? getModelsForAgent(
            selectedEntry.id,
            doctorItems,
            discoveredModels,
            settings.agentOverrides
          )
        : [],
    [selectedEntry, doctorItems, discoveredModels, settings.agentOverrides]
  );

  const customModelIdSet = useMemo(
    () => new Set(selectedOverride.customModels.map((m) => m.id)),
    [selectedOverride.customModels]
  );

  const selectedEfforts = useMemo(
    () =>
      selectedEntry ? getEffortsForAgent(selectedEntry.id, doctorItems) : [],
    [selectedEntry, doctorItems]
  );

  const selectedSpeeds = useMemo(
    () =>
      selectedEntry ? getSpeedsForAgent(selectedEntry.id, doctorItems) : [],
    [selectedEntry, doctorItems]
  );

  const selectedAccounts = selectedEntry
    ? accountsByAgent[selectedEntry.id] ?? []
    : [];

  const desktopDefault = entries.find((entry) => entry.id === settings.defaultAgentId);
  const isCurrentDefault = selectedEntry?.id === settings.defaultAgentId;
  const isOllie = selectedEntry?.protocol === null;
  const previousDefault = entries.find((entry) => entry.id === notice?.previousId);
  const canUndo = previousDefault?.enabled && previousDefault.available;

  const tabs = [
    { id: "models", label: t("agentTabModels"), Icon: Cpu },
    { id: "capabilities", label: t("agentTabCapabilities"), Icon: ShieldCheck },
    ...(isOllie ? [
      { id: "context", label: t("agentTabContext"), Icon: BookOpen },
      { id: "usage", label: t("agentTabUsage"), Icon: ChartColumn },
    ] as const : [{ id: "accounts", label: t("agentTabPathAccounts"), Icon: Terminal }] as const),
  ] as const;
  const cliEfforts = selectedEntry?.protocol
    ? getEffortsForModel(selectedEntry.id, selectedOverride.defaultModelId, doctorItems, discoveredModels, settings.agentOverrides).efforts
    : [];

  const renderStatus = (entry: AgentListEntry, detail = false) => {
    const checking = !!entry.protocol && isDetecting;
    const ready = entry.enabled && entry.available;
    const label = !entry.enabled ? t("agentOff")
      : checking ? t("checking")
      : !entry.available ? t(entry.protocol ? "notInstalled" : "agentNeedsModel")
      : !detail && entry.version ? entry.version : t("agentReady");
    return (
      <span className="agents-master-item-sub">
        <span className="ui-select-dot" style={{
          background: !entry.enabled || checking ? "var(--border-strong)"
            : ready ? "var(--status-ok)" : "var(--status-warn)",
        }} />
        <span className={detail && ready ? "agent-ready" : "agents-master-ver"} title={label}>
          {label}
        </span>
        {detail && ready && <span className="agents-master-ver">· {entry.protocol ?? t("agentNoCli")}</span>}
      </span>
    );
  };

  const renderLeftItem = (entry: AgentListEntry) => {
    const isSelected = !editingCustomMode && selectedEntry?.id === entry.id;
    const isDefault = settings.defaultAgentId === entry.id;
    const accCount = accountsByAgent[entry.id]?.length ?? 0;

    return (
      <button
        key={entry.id}
        type="button"
        className={`agents-master-item${isSelected ? " selected" : ""}${!entry.enabled ? " dimmed" : ""}`}
        aria-pressed={isSelected}
        onClick={() => selectAgent(entry.id)}
      >
        <AgentIcon agentId={entry.id} />
        <span className="agents-master-item-body">
          <span className="agents-master-item-top">
            <span className="agents-master-item-name" title={entry.displayName}>{entry.displayName}</span>
            {isDefault && (
              <span className="badge badge-accent agent-default-star" aria-label={t("defaultBadge")} title={t("desktopDefaultAgent")}>
                <Star size={10} fill="currentColor" />
                {entry.displayName.length < 14 && <span>{t("defaultBadge")}</span>}
              </span>
            )}
          </span>
          {renderStatus(entry)}
        </span>
        {accCount > 0 && (
          <span className="badge badge-neutral" style={{ fontSize: 10.5, padding: "1px 6px" }}>
            {accCount}
          </span>
        )}
      </button>
    );
  };

  return (
    <div className="agents-pane agents-pane-embedded agent-directory">
      <div className="agents-pane-toolbar agents-desktop-summary">
        <div className="agents-desktop-copy">
          <div className="agents-desktop-title">
            <h2 className="agents-pane-title">{t("desktopDefaultAgent")}</h2>
            <span className="agent-rule" />
            <button
              type="button"
              className="agent-default-link"
              aria-live="polite"
              disabled={!desktopDefault}
              onClick={() => { setSearch(""); selectAgent(settings.defaultAgentId); }}
            >
              <AgentIcon agentId={settings.defaultAgentId} />
              <span>{desktopDefault?.displayName ?? settings.defaultAgentId}</span>
            </button>
          </div>
          <p>{t("desktopDefaultHint")}</p>
        </div>
        <button
          type="button"
          className="btn"
          disabled={saving}
          onClick={() => storeActions.startDraftThread(null)}
        >
          <Plus size={15} />
          {t("newChat")}
        </button>
      </div>
      <div className="agents-md-split">
        <aside className="agents-md-left">
          <div className="agents-search-wrap">
            <Search size={14} className="agents-search-icon" />
            <input
              type="search"
              className="input agents-search-input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label={t("filterAgentsPlaceholder")}
              placeholder={t("filterAgentsPlaceholder")}
            />
          </div>
          <div className="agents-md-list-scroll">
            <div className="agents-md-group-label">
              <span>{t("builtinAgentsTitle")}</span>
              <span>{builtinFiltered.length}</span>
            </div>
            <div className="agents-md-list">{builtinFiltered.map(renderLeftItem)}</div>
            {customFiltered.length > 0 && (
              <>
                <div className="agents-md-group-label" style={{ marginTop: 12 }}>
                  <span>{t("customAgents")}</span>
                  <span>{customFiltered.length}</span>
                </div>
                <div className="agents-md-list">{customFiltered.map(renderLeftItem)}</div>
              </>
            )}
            {!filteredEntries.length && <div className="agents-md-empty-custom">{t("noMatchingAgents")}</div>}
            <button type="button" className="btn btn-ghost btn-sm agents-add-custom" onClick={openNewCustomForm}>
              <Plus size={13} /> {t("addCustomAgent")}
            </button>
          </div>
          <div className="agents-md-left-footer">
            {readiness && (
              <span className={`badge ${readiness.ready ? "badge-ok" : "badge-neutral"}`}>
                {readiness.ready}/{readiness.total} {t("agentReady")}
              </span>
            )}
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={doctorLoading}
              onClick={() => void storeActions.runDoctor()}
            >
              <RefreshCw size={13} className={doctorLoading ? "spin" : ""} />
              {doctorLoading ? t("checking") : t("runDoctor")}
            </button>
          </div>
        </aside>

        {/* Right Comprehensive Detail Workspace */}
        <section className="agents-md-right">
          {editingCustomMode ? (
            <div className="agents-detail-scroll">
              <form
                className="agents-detail-inner"
                onSubmit={(e) => void handleSaveCustomAgent(e)}
              >
                <div className="agents-detail-card">
                  <div className="card-row">
                    <div>
                      <h3 style={{ margin: 0, fontSize: 15 }}>
                        {editingCustomMode === "new"
                          ? t("addCustomAgent")
                          : t("editCustomAgent")}
                      </h3>
                      <div className="field-hint" style={{ marginTop: 3 }}>
                        {t("customAgents")}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setEditingCustomMode(null)}
                    >
                      {t("cancel")}
                    </button>
                  </div>

                  <div className="form-grid-2">
                    <div className="field-group">
                      <label className="field-label">{t("agentIdLabel")}</label>
                      <input
                        className="input mono"
                        value={customId}
                        onChange={(e) => setCustomId(e.target.value)}
                        disabled={editingCustomMode !== "new"}
                        placeholder="my-acp-agent"
                        required
                      />
                    </div>
                    <div className="field-group">
                      <label className="field-label">
                        {t("displayNameLabel")}
                      </label>
                      <input
                        className="input"
                        value={customDisplayName}
                        onChange={(e) => setCustomDisplayName(e.target.value)}
                        placeholder="My Custom Agent"
                        required
                      />
                    </div>
                  </div>

                  <div className="form-grid-2">
                    <div className="field-group">
                      <label className="field-label">{t("protocolLabel")}</label>
                      <Select
                        value={customProtocol}
                        onChange={(val) =>
                          setCustomProtocol(val as AgentProtocolKind)
                        }
                        options={[
                          {
                            value: "acp",
                            label: "ACP v1 (JSON-RPC)",
                            description: "acp",
                          },
                          {
                            value: "generic-stdio",
                            label: "Generic Stdio",
                            description: "generic-stdio",
                          },
                          {
                            value: "claude-stream-json",
                            label: "Claude Stream JSON",
                            description: "claude-stream-json",
                          },
                          {
                            value: "codex-app-server",
                            label: "Codex App-Server",
                            description: "codex-app-server",
                          },
                        ]}
                      />
                    </div>
                    <div className="field-group">
                      <label className="field-label">{t("commandLabel")}</label>
                      <input
                        className="input mono"
                        value={customCommandStr}
                        onChange={(e) => setCustomCommandStr(e.target.value)}
                        placeholder="my-cli --acp"
                        required
                      />
                    </div>
                  </div>

                  <div className="field-group">
                    <label className="field-label">
                      {t("envAllowlistLabel")}
                    </label>
                    <input
                      className="input mono"
                      value={customEnvStr}
                      onChange={(e) => setCustomEnvStr(e.target.value)}
                      placeholder="OPENAI_API_KEY, HTTPS_PROXY"
                    />
                  </div>

                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setEditingCustomMode(null)}
                    >
                      {t("cancel")}
                    </button>
                    <button type="submit" className="btn btn-primary btn-sm">
                      <Plus size={13} />
                      <span>
                        {editingCustomMode === "new"
                          ? t("register")
                          : t("saveChanges")}
                      </span>
                    </button>
                  </div>
                </div>
              </form>
            </div>
          ) : selectedEntry ? (
            <>
              {/* Sticky Detail Header */}
              <div className="agents-detail-header">
                <div className="agents-detail-head-row">
                  <div className="agent-card-identity">
                    <AgentIcon agentId={selectedEntry.id} />
                    <div className="agent-card-titles">
                      <div className="agent-card-name-row">
                        <h2 className="agents-detail-name">{selectedEntry.displayName}</h2>
                        <span className="badge badge-neutral">{isOllie ? t("inProcessAgent") : "CLI"}</span>
                      </div>
                      {renderStatus(selectedEntry, true)}
                    </div>
                  </div>

                  <div className="agents-detail-head-actions">
                    <button
                      type="button"
                      className={`btn btn-sm ${isCurrentDefault ? "agent-current-default" : "btn-primary"}`}
                      disabled={saving || isCurrentDefault || !selectedEntry.enabled || !selectedEntry.available}
                      title={!isCurrentDefault && (!selectedEntry.enabled || !selectedEntry.available)
                        ? t(isOllie ? "connectToSetDefault" : "installToSetDefault") : undefined}
                      onClick={() => void handleSetDefault(selectedEntry)}
                    >
                      <Star size={14} fill={isCurrentDefault ? "currentColor" : "none"} />
                      <span>{t(isCurrentDefault ? "desktopDefaultBadge" : "setAsDefault")}</span>
                    </button>
                    <span className="agent-rule" />
                    {selectedEntry.custom && selectedEntry.customConfig && (
                      <>
                        <button
                          type="button"
                          className="icon-btn"
                          title={t("editCustomAgent")}
                          onClick={() =>
                            openEditCustomForm(selectedEntry.customConfig!)
                          }
                        >
                          <Pencil size={14} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title={t(isCurrentDefault ? "changeDefaultFirst" : "deleteAgent", { name: selectedEntry.displayName })}
                          disabled={saving || isCurrentDefault}
                          onClick={() => {
                            selectAgent(desktopDefault?.id ?? "codex");
                            void storeActions.deleteCustomAgent(selectedEntry.id);
                          }}
                        >
                          <Trash2 size={14} />
                        </button>
                      </>
                    )}

                    <button
                      type="button"
                      role="switch"
                      aria-checked={selectedEntry.enabled}
                      aria-label={t("enableAgentName", { name: selectedEntry.displayName })}
                      title={selectedEntry.enabled ? t("enabled") : t("disabled")}
                      disabled={saving}
                      className={`ui-switch${selectedEntry.enabled ? " checked" : ""}`}
                      onClick={() => void handleToggleEnabled(selectedEntry)}
                    >
                      <span className="ui-switch-thumb" />
                    </button>
                  </div>
                </div>

                <div className="agents-subtabs">
                  {tabs.map(({ id, label, Icon }) => (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={subTab === id}
                      className={`agents-subtab${subTab === id ? " active" : ""}`}
                      onClick={() => { setSubTab(id); setNotice(null); }}
                    >
                      <Icon size={14} />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              </div>
              {notice?.id === selectedEntry.id && isCurrentDefault && (
                <div className={`agent-change-notice${notice.warning ? " warning" : ""}`} role="status">
                  {notice.warning ? <AlertTriangle size={15} /> : <CheckCircle2 size={15} />}
                  <span>{t(notice.warning ? "changeDefaultFirst" : "agentDefaultUpdated", { name: selectedEntry.displayName })}</span>
                  {canUndo && (
                    <button
                      className="btn btn-sm btn-ghost"
                      disabled={saving}
                      onClick={() => void handleSetDefault(previousDefault, true)}
                    >
                      {t("undo")}
                    </button>
                  )}
                  <button className="icon-btn" aria-label={t("dismissAgentNotice")} onClick={() => setNotice(null)}>
                    <X size={14} />
                  </button>
                </div>
              )}

              <div className="agents-detail-scroll" key={selectedEntry.id + ":" + subTab}>
                <div className="agents-detail-inner">
                  {isOllie && <OllieAgentDetails tab={subTab} />}
                  {!isOllie && subTab === "capabilities" && (
                    <div className="agents-detail-card">
                      <div className="field-label" style={{ fontSize: 13 }}>
                        {t("nativeCapabilities")}
                      </div>
                      <div className="agent-cap-rows">
                        <div className="agent-cap-row">
                          <span className="agent-cap-label">
                            <Terminal size={12} />
                            <span>{t("protocolLabel")}</span>
                          </span>
                          <span className="agent-cap-val mono">
                            {selectedEntry.protocol}
                          </span>
                        </div>
                        <div className="agent-cap-row">
                          <span className="agent-cap-label">
                            <ShieldCheck size={12} />
                            <span>{t("agentFilesTerminal")}</span>
                          </span>
                          <span className="agent-cap-val">{t("agentCliPermissions")}</span>
                        </div>
                        <div className="agent-cap-row">
                          <span className="agent-cap-label">
                            <Gauge size={12} />
                            <span>{t("defaultEffort")}</span>
                          </span>
                          <span className="agent-cap-val">
                            {selectedEfforts.length > 0
                              ? selectedEfforts
                                  .map((ef) => formatEffortLabel(ef, t))
                                  .join(" · ")
                              : t("noEffortParamHint")}
                          </span>
                        </div>
                        <div className="agent-cap-row">
                          <span className="agent-cap-label">
                            <Zap size={12} />
                            <span>{t("defaultSpeed")}</span>
                          </span>
                          <span className="agent-cap-val">
                            {selectedSpeeds.length > 0
                              ? selectedSpeeds
                                  .map((sp) => formatSpeedLabel(sp, t))
                                  .join(" · ")
                              : t("noSpeedTierHint")}
                          </span>
                        </div>
                      </div>
                    </div>
                  )}
                  {!isOllie && subTab === "models" && (
                    <>
                      <CliModelDefaults
                        models={selectedModels}
                        defaults={selectedOverride}
                        efforts={cliEfforts}
                        onChange={(patch) => updateAgentOverride(selectedEntry.id, (cur) => ({ ...cur, ...patch }))}
                      />
                      {/* Model & Effort Table */}
                      <div className="agents-detail-card">
                        <div className="card-row">
                          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            <span className="field-label" style={{ fontSize: 13, marginBottom: 0 }}>
                              {t("modelsCount", { count: selectedModels.length })}
                            </span>
                            {modelsLiveByAgent[selectedEntry.id] ? (
                              <span className="badge badge-ok">{t("modelsLiveBadge")}</span>
                            ) : (
                              <span className="badge badge-neutral">{t("modelsFallbackBadge")}</span>
                            )}
                          </div>
                          {selectedEntry.available && selectedEntry.enabled && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={Boolean(modelsLoadingByAgent[selectedEntry.id])}
                              onClick={() =>
                                void storeActions.refreshAgentModels(selectedEntry.id, true)
                              }
                            >
                              <RefreshCw
                                size={12}
                                className={modelsLoadingByAgent[selectedEntry.id] ? "spin" : ""}
                              />
                              <span>
                                {modelsLoadingByAgent[selectedEntry.id]
                                  ? t("checking")
                                  : t("refreshModels")}
                              </span>
                            </button>
                          )}
                        </div>

                        <div className="agents-model-list">
                          {selectedModels.map((m) => {
                            const isCustomModel = customModelIdSet.has(m.id);
                            const modelEfforts = m.supportedEfforts;
                            return (
                              <div key={m.id} className="agents-model-row">
                                <div className="agents-model-row-main">
                                  <div className="agents-model-row-top">
                                    <span className="agents-model-title">
                                      {m.displayName}
                                    </span>
                                    <span className="mono agents-model-id">
                                      {m.id}
                                    </span>
                                    {m.contextWindow && (
                                      <span className="badge badge-neutral mono">
                                        {Math.round(m.contextWindow / 1000)}k
                                      </span>
                                    )}
                                    {(selectedOverride.defaultModelId ? m.id === selectedOverride.defaultModelId : m.isDefault) && (
                                      <span className="badge badge-accent">
                                        {t("defaultBadge")}
                                      </span>
                                    )}
                                    {isCustomModel && (
                                      <span className="badge badge-info">
                                        {t("customModelBadge")}
                                      </span>
                                    )}
                                  </div>
                                  <div className="agents-model-efforts">
                                    {modelEfforts === undefined
                                      ? selectedEfforts
                                          .map((ef) => formatEffortLabel(ef, t))
                                          .join(" · ")
                                      : modelEfforts.length === 0
                                        ? t("noEffortParamHint")
                                        : `${modelEfforts
                                            .map((ef) =>
                                              formatEffortLabel(ef, t)
                                            )
                                            .join(" · ")}${
                                            m.defaultEffort
                                              ? ` (${t("recommendedEffort")}: ${formatEffortLabel(m.defaultEffort, t)})`
                                              : ""
                                          }`}
                                  </div>
                                </div>
                                {isCustomModel && (
                                  <button
                                    type="button"
                                    className="icon-btn icon-btn-sm"
                                    title={t("deleteThread")}
                                    onClick={() =>
                                      void handleRemoveCustomModel(m.id)
                                    }
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>

                        {/* Inline Add Custom Model */}
                        <form
                          className="agents-inline-form"
                          onSubmit={(e) => void handleAddCustomModel(e)}
                        >
                          <input
                            type="text"
                            className="input mono"
                            value={newModelId}
                            onChange={(e) => setNewModelId(e.target.value)}
                            placeholder={t("customModelSlugPlaceholder")}
                            required
                          />
                          <input
                            type="text"
                            className="input"
                            style={{ maxWidth: 200 }}
                            value={newModelName}
                            onChange={(e) => setNewModelName(e.target.value)}
                            placeholder={t("customModelNameOptional")}
                          />
                          <button
                            type="submit"
                            className="btn btn-primary btn-sm"
                            style={{ height: 34 }}
                            disabled={!newModelId.trim()}
                          >
                            <Plus size={13} />
                            <span>{t("addCustomModel")}</span>
                          </button>
                        </form>
                      </div>
                    </>
                  )}
                  {!isOllie && subTab === "accounts" && (
                    <>
                      {/* Binary Path Override Card */}
                      <div className="agents-detail-card">
                        <div className="card-row">
                          <label className="field-label" style={{ fontSize: 13 }}>
                            {t("binaryPathOverride")}
                          </label>
                          {selectedOverride.binaryPath && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              onClick={() =>
                                void handleSaveBinaryOverride(selectedEntry, null)
                              }
                            >
                              <RotateCcw size={11} />
                              <span>{t("resetAutoDetect")}</span>
                            </button>
                          )}
                        </div>
                        <div style={{ display: "flex", gap: 8 }}>
                          <input
                            type="text"
                            className="input mono"
                            value={binaryDraft}
                            onChange={(e) => setBinaryDraft(e.target.value)}
                            placeholder={
                              selectedEntry.binaryPath ??
                              `/path/to/${selectedEntry.id}`
                            }
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void handleSaveBinaryOverride(
                                  selectedEntry,
                                  binaryDraft
                                );
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            style={{ height: 34 }}
                            disabled={
                              binaryDraft.trim() ===
                              (selectedOverride.binaryPath ?? "")
                            }
                            onClick={() =>
                              void handleSaveBinaryOverride(
                                selectedEntry,
                                binaryDraft
                              )
                            }
                          >
                            <Save size={13} />
                            <span>{t("savePath")}</span>
                          </button>
                          {selectedEntry.binaryPath && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              style={{ height: 34 }}
                              title={t("copyCode")}
                              onClick={() =>
                                void handleCopyPath(selectedEntry.binaryPath!)
                              }
                            >
                              {copiedPath ? (
                                <Check
                                  size={13}
                                  style={{ color: "var(--status-ok)" }}
                                />
                              ) : (
                                <Copy size={13} />
                              )}
                            </button>
                          )}
                        </div>
                        <div className="field-hint">
                          {t("binaryPathOverrideHint")}
                        </div>
                        {selectedEntry.error && (
                          <div className="agent-error-text">
                            {selectedEntry.error}
                          </div>
                        )}
                      </div>
                      <div className="agents-detail-card">
                        <div className="field-label">{t("agentTabAccounts")} ({selectedAccounts.length})</div>
                        <div className="field-hint">
                          {t("noAgentAccountsHint")}
                        </div>

                        {selectedAccounts.length > 0 && (
                          <div className="agents-model-list">
                            {selectedAccounts.map((acc) => {
                              const inCooldown =
                                acc.cooldownUntil &&
                                Date.parse(acc.cooldownUntil) > Date.now();
                              return (
                                <div
                                  key={acc.accountId}
                                  className="agents-model-row"
                                >
                                  <div className="agents-model-row-main">
                                    <div className="agents-model-row-top">
                                      <span className="agents-model-title">
                                        {acc.label}
                                      </span>
                                      <span className="badge badge-neutral mono">
                                        P{acc.priority}
                                      </span>
                                      {inCooldown && (
                                        <span className="badge badge-warn">
                                          <Clock size={10} />
                                          <span>{t("cooldownActive")}</span>
                                        </span>
                                      )}
                                      {!acc.enabled && (
                                        <span className="badge badge-neutral">
                                          {t("disabled")}
                                        </span>
                                      )}
                                    </div>
                                    <div className="mono agents-model-efforts">
                                      {acc.homeDir}
                                    </div>
                                    {acc.lastError && (
                                      <div
                                        style={{
                                          fontSize: 11.5,
                                          color: "var(--status-danger)",
                                          marginTop: 2,
                                        }}
                                      >
                                        {acc.lastError}
                                      </div>
                                    )}
                                  </div>

                                  <div
                                    style={{
                                      display: "flex",
                                      alignItems: "center",
                                      gap: 6,
                                      flexShrink: 0,
                                    }}
                                  >
                                    {inCooldown && (
                                      <button
                                        type="button"
                                        className="btn btn-sm"
                                        onClick={() =>
                                          void storeActions.clearAccountCooldown(
                                            acc.accountId
                                          )
                                        }
                                      >
                                        <RotateCcw size={12} />
                                        <span>{t("clearCooldown")}</span>
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      className="btn btn-sm"
                                      onClick={() =>
                                        void storeActions.launchAccountLogin(
                                          acc.accountId
                                        )
                                      }
                                    >
                                      <Terminal size={12} />
                                      <span>{t("launchLogin")}</span>
                                    </button>
                                    <button
                                      type="button"
                                      role="switch"
                                      aria-checked={acc.enabled}
                                      className={`ui-switch${acc.enabled ? " checked" : ""}`}
                                      onClick={() =>
                                        void storeActions.updateAccount(
                                          acc.accountId,
                                          undefined,
                                          undefined,
                                          !acc.enabled
                                        )
                                      }
                                    >
                                      <span className="ui-switch-thumb" />
                                    </button>
                                    <button
                                      type="button"
                                      className="icon-btn icon-btn-sm"
                                      title={t("deleteThread")}
                                      onClick={() =>
                                        void storeActions.deleteAccount(
                                          acc.accountId
                                        )
                                      }
                                    >
                                      <Trash2 size={13} />
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {/* Inline Add Account Form pre-scoped to selectedAgent */}
                        <form
                          className="agents-account-add-form"
                          onSubmit={(e) => void handleCreateAccount(e)}
                        >
                          <div className="form-grid-2">
                            <div className="field-group">
                              <label className="field-label">
                                {t("accountLabel")}
                              </label>
                              <input
                                className="input"
                                value={accLabel}
                                onChange={(e) => setAccLabel(e.target.value)}
                                placeholder="e.g. Work Pro #2"
                                required
                              />
                            </div>
                            <div className="field-group">
                              <label className="field-label">
                                {t("accountPriority")}
                              </label>
                              <input
                                type="number"
                                className="input"
                                value={accPriority}
                                onChange={(e) =>
                                  setAccPriority(Number(e.target.value))
                                }
                              />
                            </div>
                          </div>
                          <div className="field-group">
                            <label className="field-label">
                              {t("apiKeyOptional")}
                            </label>
                            <input
                              type="password"
                              className="input mono"
                              value={accApiKey}
                              onChange={(e) => setAccApiKey(e.target.value)}
                              placeholder="sk-..."
                            />
                          </div>
                          <div style={{ display: "flex", justifyContent: "flex-end" }}>
                            <button
                              type="submit"
                              className="btn btn-primary btn-sm"
                              disabled={creatingAcc || !accLabel.trim()}
                            >
                              <Plus size={13} />
                              <span>{t("addAccount")}</span>
                            </button>
                          </div>
                        </form>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </>
          ) : null}
        </section>
      </div>
    </div>
  );
}

function CliModelDefaults({ models, defaults, efforts, onChange }: {
  models: AgentModelDescriptor[];
  defaults: AgentOverrideConfig;
  efforts: string[];
  onChange: (patch: Partial<AgentOverrideConfig>) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const current = defaults.defaultModelId || "";
  const options = models.map((m) => ({ value: m.id, label: m.displayName || m.id }));
  // Keep a saved model visible when discovery changes the catalog.
  if (current && !options.some((opt) => opt.value === current)) {
    options.unshift({ value: current, label: current });
  }
  options.unshift({ value: "", label: t("followCliModel") });
  return (
    <section className="agents-detail-card llm-defaults">
      <div>
        <h3>{t("defaultModel")}</h3>
        <Select
          value={current}
          options={options}
          ariaLabel={t("defaultModel")}
          onChange={(value) => {
            if (value !== current) void onChange({ defaultModelId: value || null, defaultReasoningEffort: null });
          }}
        />
      </div>
      {efforts.length > 0 && (
        <div>
          <h3>{t("agentDefaultEffort")}</h3>
          <div className="llm-effort" role="group" aria-label={t("agentDefaultEffort")}>
            {[null, ...efforts].map((effort) => (
              <button
                key={effort ?? ""}
                type="button"
                aria-pressed={(defaults.defaultReasoningEffort ?? null) === effort}
                onClick={() => void onChange({ defaultReasoningEffort: effort })}
              >
                {effort ? formatEffortLabel(effort, t).replace(/\s+\([^()]+\)$/, "") : t("agentAutoEffort")}
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
