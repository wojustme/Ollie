import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Plus,
  Trash2,
  KeyRound,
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
  ArrowRight,
  Globe,
  Plug,
  Monitor,
  EyeOff,
  Power,
  ChevronDown,
  ChevronRight,
  Server,
  ShieldCheck,
  X,
} from "lucide-react";
import { useI18n } from "../i18n";
import {
  DEFAULT_BROWSER_USE_SETTINGS,
  DEFAULT_COMPUTER_USE_SETTINGS,
  pushToast,
  storeActions,
  useStoreSelector,
} from "../ipc/store";
import {
  BUILTIN_AGENT_IDS,
  type AgentModelDescriptor,
  type AgentOverrideConfig,
  type AgentProtocolKind,
  type BrowserUseSettings,
  type CustomAgentConfig,
  type McpServerConfig,
} from "../ipc/types";
import {
  formatEffortLabel,
  formatSpeedLabel,
  getAgentMeta,
  getAgentOverride,
  getEffortsForAgent,
  getModelsForAgent,
  getSpeedsForAgent,
  isAgentEnabled,
  isDoctorReady,
} from "../utils/agents";
import { AgentIcon } from "../components/AgentBadge";
import { Select } from "../components/Select";
import { Switch } from "../components/Switch";
import { formatCustomExtensionIds, parseCustomExtensionIds } from "../ipc/browser";
import { ComputerUseSection } from "./ComputerUseSection";
import { CurrentChrome, useCurrentChrome } from "./CurrentChrome";

type PaneMode = "cli" | "mcp";
type DetailSubTab = "overview" | "models" | "accounts";

const RESERVED_MCP_IDS = new Set(["ollie_browser", "ollie_computer"]);
const MCP_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const CDP_URL_PATTERN = /^(http|ws):\/\//i;

function parseMcpArgs(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (/[\r\n]/.test(trimmed)) {
    return trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (escaped) current += "\\";
  if (current.length > 0) args.push(current);
  return args;
}

function formatMcpArgs(args: string[]): string {
  if (args.length === 0) return "";
  const needsLines = args.some((a) => /[\s"'\\]/.test(a));
  return args.join(needsLines ? "\n" : " ");
}

function parseMcpEnv(
  raw: string
): { env: Record<string, string>; invalidLine: string | null } {
  const env: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) {
      return { env: {}, invalidLine: line };
    }
    const key = line.slice(0, eqIdx).trim();
    if (!key || /\s/.test(key)) {
      return { env: {}, invalidLine: line };
    }
    env[key] = line.slice(eqIdx + 1);
  }
  return { env, invalidLine: null };
}

function formatMcpEnv(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

interface AgentListEntry {
  id: string;
  displayName: string;
  custom: boolean;
  protocol: AgentProtocolKind;
  installed: boolean;
  version: string | null;
  binaryPath: string | null;
  error: string | null;
  enabled: boolean;
  customConfig?: CustomAgentConfig;
}

export interface AgentsPaneProps {
  embeddedMode?: "cli" | "mcp";
}

export const AgentsPane: React.FC<AgentsPaneProps> = ({ embeddedMode }) => {
  const { t } = useI18n();
  const doctorItems = useStoreSelector((s) => s.doctorItems);
  const doctorLoading = useStoreSelector((s) => s.doctorLoading);
  const browserStatus = useStoreSelector((s) => s.browserStatus);
  const browserLoading = useStoreSelector((s) => s.browserLoading);
  const customAgents = useStoreSelector((s) => s.customAgents);
  const discoveredModels = useStoreSelector((s) => s.discoveredModels);
  const modelsLoadingByAgent = useStoreSelector((s) => s.modelsLoadingByAgent);
  const modelsLiveByAgent = useStoreSelector((s) => s.modelsLiveByAgent);
  const accounts = useStoreSelector((s) => s.accounts);
  const settings = useStoreSelector((s) => s.settings);

  const [internalPaneMode, setInternalPaneMode] = useState<PaneMode>(
    embeddedMode ?? "cli"
  );
  const paneMode: PaneMode = embeddedMode ?? internalPaneMode;
  const isEmbedded = embeddedMode !== undefined;
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string>(
    settings.defaultAgentId || "codex"
  );
  const [subTab, setSubTab] = useState<DetailSubTab>("overview");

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
  const browserProbedRef = useRef(false);

  // Browser-Use advanced settings drafts
  const browserUse = useMemo<BrowserUseSettings>(
    () => ({
      ...DEFAULT_BROWSER_USE_SETTINGS,
      ...(settings.browserUse ?? {}),
      extensionEnabled:
        settings.browserUse?.extensionEnabled ??
        DEFAULT_BROWSER_USE_SETTINGS.extensionEnabled,
      extensionGroupTabs:
        settings.browserUse?.extensionGroupTabs ??
        DEFAULT_BROWSER_USE_SETTINGS.extensionGroupTabs,
      customExtensionIds:
        settings.browserUse?.customExtensionIds ??
        DEFAULT_BROWSER_USE_SETTINGS.customExtensionIds,
    }),
    [settings.browserUse]
  );
  const chrome = useCurrentChrome(paneMode === "mcp" && browserUse.enabled);
  const [browserAdvancedOpen, setBrowserAdvancedOpen] = useState(false);
  const [viewportWidthDraft, setViewportWidthDraft] = useState(
    String(browserUse.viewportWidth)
  );
  const [viewportHeightDraft, setViewportHeightDraft] = useState(
    String(browserUse.viewportHeight)
  );
  const [browserBinaryDraft, setBrowserBinaryDraft] = useState(
    browserUse.binaryPath ?? ""
  );
  const [browserCdpDraft, setBrowserCdpDraft] = useState(
    browserUse.cdpEndpoint ?? ""
  );
  const [customExtensionIdsDraft, setCustomExtensionIdsDraft] = useState(
    formatCustomExtensionIds(browserUse.customExtensionIds)
  );
  const [browserAdvError, setBrowserAdvError] = useState<string | null>(null);
  const [copiedBrowserPath, setCopiedBrowserPath] = useState(false);

  // External MCP Server inline Add / Edit form
  const mcpServers = useMemo<McpServerConfig[]>(
    () => settings.mcpServers ?? [],
    [settings.mcpServers]
  );
  const [mcpFormMode, setMcpFormMode] = useState<null | "new" | string>(null);
  const [mcpIdDraft, setMcpIdDraft] = useState("");
  const [mcpNameDraft, setMcpNameDraft] = useState("");
  const [mcpCommandDraft, setMcpCommandDraft] = useState("");
  const [mcpArgsDraft, setMcpArgsDraft] = useState("");
  const [mcpEnvDraft, setMcpEnvDraft] = useState("");
  const [mcpFormError, setMcpFormError] = useState<string | null>(null);

  const doctorReady = isDoctorReady(doctorItems);
  const isDetecting = !doctorReady && doctorLoading;

  useEffect(() => {
    if (doctorItems.length === 0 && !doctorLoading && !doctorRequestedRef.current) {
      doctorRequestedRef.current = true;
      void storeActions.runDoctor();
    }
  }, [doctorItems.length, doctorLoading]);

  useEffect(() => {
    if (
      paneMode === "mcp" &&
      !browserStatus &&
      !browserLoading &&
      !browserProbedRef.current
    ) {
      browserProbedRef.current = true;
      void storeActions.probeBrowserDoctor();
    }
  }, [paneMode, browserStatus, browserLoading]);

  const serializedCustomExtensionIds = formatCustomExtensionIds(
    browserUse.customExtensionIds
  );

  useEffect(() => {
    setViewportWidthDraft(String(browserUse.viewportWidth));
    setViewportHeightDraft(String(browserUse.viewportHeight));
    setBrowserBinaryDraft(browserUse.binaryPath ?? "");
    setBrowserCdpDraft(browserUse.cdpEndpoint ?? "");
    setCustomExtensionIdsDraft(serializedCustomExtensionIds);
    setBrowserAdvError(null);
  }, [
    browserUse.viewportWidth,
    browserUse.viewportHeight,
    browserUse.binaryPath,
    browserUse.cdpEndpoint,
    serializedCustomExtensionIds,
  ]);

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
        installed: doc?.installed ?? false,
        version: doc?.version ?? null,
        binaryPath: doc?.binaryPath ?? null,
        error: doc?.error ?? null,
        enabled: isAgentEnabled(id, settings, customAgents),
      });
    }
    for (const cfg of customAgents) {
      const doc = doctorItems.find((d) => d.agentId === cfg.agentId);
      list.push({
        id: cfg.agentId,
        displayName: cfg.displayName,
        custom: true,
        protocol: cfg.protocol,
        installed: doc?.installed ?? false,
        version: doc?.version ?? null,
        binaryPath: doc?.binaryPath ?? cfg.command.join(" "),
        error: doc?.error ?? null,
        enabled: cfg.enabled,
        customConfig: cfg,
      });
    }
    return list;
  }, [doctorItems, customAgents, settings]);

  const filteredEntries = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (e) =>
        e.displayName.toLowerCase().includes(q) ||
        e.id.toLowerCase().includes(q) ||
        e.protocol.toLowerCase().includes(q)
    );
  }, [entries, search]);

  const selectedEntry = useMemo(
    () => entries.find((e) => e.id === selectedId) ?? entries[0] ?? null,
    [entries, selectedId]
  );

  // Live-fetch models when opening the Models sub-tab for an installed agent
  useEffect(() => {
    if (subTab === "models" && selectedEntry?.installed) {
      void storeActions.refreshAgentModels(selectedEntry.id);
    }
  }, [subTab, selectedEntry?.id, selectedEntry?.installed]);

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
    await storeActions.updateSettings({
      agentOverrides: {
        ...currentMap,
        [targetId]: nextOverride,
      },
    });
  };

  const handleToggleEnabled = async (entry: AgentListEntry, nextEnabled: boolean) => {
    if (entry.custom && entry.customConfig) {
      await storeActions.upsertCustomAgent({
        ...entry.customConfig,
        enabled: nextEnabled,
      });
    } else {
      await updateAgentOverride(entry.id, (cur) => ({
        ...cur,
        enabled: nextEnabled,
      }));
    }
    pushToast(
      t(nextEnabled ? "agentEnabledToast" : "agentHiddenToast", {
        name: entry.displayName,
      }),
      "info"
    );
  };

  const handleSetDefault = async (entry: AgentListEntry) => {
    await storeActions.updateSettings({ defaultAgentId: entry.id });
    pushToast(t("agentDefaultUpdated", { name: entry.displayName }), "info");
  };

  const handleSaveBinaryOverride = async (entry: AgentListEntry, value: string | null) => {
    const trimmed = value?.trim() || null;
    await updateAgentOverride(entry.id, (cur) => ({
      ...cur,
      binaryPath: trimmed,
    }));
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
    await updateAgentOverride(selectedEntry.id, (cur) => {
      if (cur.customModels.some((m) => m.id === id)) return cur;
      return {
        ...cur,
        customModels: [...cur.customModels, descriptor],
      };
    });
    setNewModelId("");
    setNewModelName("");
    pushToast(t("modelAddedToast", { id }), "info");
  };

  const handleRemoveCustomModel = async (modelId: string) => {
    if (!selectedEntry) return;
    await updateAgentOverride(selectedEntry.id, (cur) => ({
      ...cur,
      customModels: cur.customModels.filter((m) => m.id !== modelId),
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
    setEditingCustomMode(null);
    setSelectedId(cleanId);
    setSubTab("overview");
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

  const handleCopyBrowserPath = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedBrowserPath(true);
      window.setTimeout(() => setCopiedBrowserPath(false), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleToggleBrowserUse = async (nextEnabled: boolean) => {
    await storeActions.updateSettings({
      browserUse: { ...browserUse, enabled: nextEnabled },
    });
    pushToast(
      t(nextEnabled ? "browserUseEnabledToast" : "browserUseDisabledToast"),
      "info"
    );
  };

  const handleSelectBrowserHeadless = async (headless: boolean) => {
    if (browserUse.headless === headless) return;
    await storeActions.updateSettings({
      browserUse: { ...browserUse, headless },
    });
    pushToast(t("browserSettingsSavedToast"), "info");
    void storeActions.probeBrowserDoctor();
  };

  const handleToggleExtensionEnabled = async (nextEnabled: boolean) => {
    await storeActions.updateSettings({
      browserUse: { ...browserUse, extensionEnabled: nextEnabled },
    });
    pushToast(t("browserSettingsSavedToast"), "info");
  };

  const handleToggleExtensionGroupTabs = async (nextGroupTabs: boolean) => {
    await storeActions.updateSettings({
      browserUse: { ...browserUse, extensionGroupTabs: nextGroupTabs },
    });
    pushToast(t("browserSettingsSavedToast"), "info");
  };

  const hasCustomBrowserAdvanced =
    browserUse.viewportWidth !== DEFAULT_BROWSER_USE_SETTINGS.viewportWidth ||
    browserUse.viewportHeight !== DEFAULT_BROWSER_USE_SETTINGS.viewportHeight ||
    Boolean(browserUse.binaryPath) ||
    Boolean(browserUse.cdpEndpoint) ||
    browserUse.extensionEnabled === false ||
    browserUse.extensionGroupTabs === false ||
    (browserUse.customExtensionIds?.length ?? 0) > 0;

  const hasBrowserAdvDirty =
    viewportWidthDraft.trim() !== String(browserUse.viewportWidth) ||
    viewportHeightDraft.trim() !== String(browserUse.viewportHeight) ||
    browserBinaryDraft.trim() !== (browserUse.binaryPath ?? "") ||
    browserCdpDraft.trim() !== (browserUse.cdpEndpoint ?? "") ||
    customExtensionIdsDraft.trim() !== serializedCustomExtensionIds.trim();

  const handleSaveBrowserAdvanced = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const width = Number(viewportWidthDraft.trim());
    const height = Number(viewportHeightDraft.trim());
    if (
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width < 320 ||
      width > 7680 ||
      height < 320 ||
      height > 7680
    ) {
      setBrowserAdvError(t("browserViewportInvalid"));
      return;
    }
    const cdp = browserCdpDraft.trim();
    if (cdp && !CDP_URL_PATTERN.test(cdp)) {
      setBrowserAdvError(t("browserCdpInvalid"));
      return;
    }
    const parsedExtensionIds = parseCustomExtensionIds(customExtensionIdsDraft);
    if (parsedExtensionIds.invalidId !== null) {
      setBrowserAdvError(
        t("browserExtensionIdInvalid", { id: parsedExtensionIds.invalidId })
      );
      return;
    }
    setBrowserAdvError(null);
    await storeActions.updateSettings({
      browserUse: {
        ...browserUse,
        viewportWidth: Math.round(width),
        viewportHeight: Math.round(height),
        binaryPath: browserBinaryDraft.trim() || null,
        cdpEndpoint: cdp || null,
        customExtensionIds: parsedExtensionIds.ids,
      },
    });
    pushToast(t("browserSettingsSavedToast"), "info");
    void storeActions.probeBrowserDoctor();
  };

  const handleResetBrowserAdvanced = async () => {
    setBrowserAdvError(null);
    await storeActions.updateSettings({
      browserUse: {
        ...browserUse,
        viewportWidth: DEFAULT_BROWSER_USE_SETTINGS.viewportWidth,
        viewportHeight: DEFAULT_BROWSER_USE_SETTINGS.viewportHeight,
        binaryPath: null,
        cdpEndpoint: null,
        extensionEnabled: DEFAULT_BROWSER_USE_SETTINGS.extensionEnabled,
        extensionGroupTabs: DEFAULT_BROWSER_USE_SETTINGS.extensionGroupTabs,
        customExtensionIds: [],
      },
    });
    pushToast(t("browserSettingsSavedToast"), "info");
    void storeActions.probeBrowserDoctor();
  };

  const openNewMcpForm = () => {
    setMcpFormMode("new");
    setMcpIdDraft("");
    setMcpNameDraft("");
    setMcpCommandDraft("");
    setMcpArgsDraft("");
    setMcpEnvDraft("");
    setMcpFormError(null);
  };

  const openEditMcpForm = (srv: McpServerConfig) => {
    setMcpFormMode(srv.id);
    setMcpIdDraft(srv.id);
    setMcpNameDraft(srv.name);
    setMcpCommandDraft(srv.command);
    setMcpArgsDraft(formatMcpArgs(srv.args));
    setMcpEnvDraft(formatMcpEnv(srv.env));
    setMcpFormError(null);
  };

  const closeMcpForm = () => {
    setMcpFormMode(null);
    setMcpFormError(null);
  };

  const handleSaveMcpServer = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const id = mcpIdDraft.trim();
    const name = mcpNameDraft.trim();
    const command = mcpCommandDraft.trim();

    if (!id) {
      setMcpFormError(t("mcpValidationIdRequired"));
      return;
    }
    if (!MCP_ID_PATTERN.test(id)) {
      setMcpFormError(t("mcpValidationIdFormat"));
      return;
    }
    if (RESERVED_MCP_IDS.has(id.toLowerCase())) {
      setMcpFormError(t("mcpValidationIdReserved"));
      return;
    }
    const editingOriginalId =
      mcpFormMode && mcpFormMode !== "new" ? mcpFormMode : null;
    const duplicate = mcpServers.some(
      (srv) =>
        srv.id.toLowerCase() === id.toLowerCase() &&
        srv.id !== editingOriginalId
    );
    if (duplicate) {
      setMcpFormError(t("mcpValidationIdDuplicate", { id }));
      return;
    }
    if (!name) {
      setMcpFormError(t("mcpValidationNameRequired"));
      return;
    }
    if (!command) {
      setMcpFormError(t("mcpValidationCommandRequired"));
      return;
    }
    const parsedEnv = parseMcpEnv(mcpEnvDraft);
    if (parsedEnv.invalidLine !== null) {
      setMcpFormError(t("mcpValidationEnvLine", { line: parsedEnv.invalidLine }));
      return;
    }

    const args = parseMcpArgs(mcpArgsDraft);
    const existing = editingOriginalId
      ? mcpServers.find((srv) => srv.id === editingOriginalId)
      : undefined;

    const nextServer: McpServerConfig = {
      id,
      name,
      command,
      args,
      env: parsedEnv.env,
      enabled: existing?.enabled ?? true,
    };

    const nextList = editingOriginalId
      ? mcpServers.map((srv) => (srv.id === editingOriginalId ? nextServer : srv))
      : [...mcpServers, nextServer];

    setMcpFormError(null);
    await storeActions.updateSettings({ mcpServers: nextList });
    setMcpFormMode(null);
    pushToast(
      t(editingOriginalId ? "mcpServerUpdatedToast" : "mcpServerAddedToast", {
        name: nextServer.name,
      }),
      "info"
    );
  };

  const handleToggleMcpServer = async (srv: McpServerConfig) => {
    const nextEnabled = !srv.enabled;
    const nextList = mcpServers.map((item) =>
      item.id === srv.id ? { ...item, enabled: nextEnabled } : item
    );
    await storeActions.updateSettings({ mcpServers: nextList });
    pushToast(
      t(nextEnabled ? "mcpServerEnabledToast" : "mcpServerDisabledToast", {
        name: srv.name,
      }),
      "info"
    );
  };

  const handleDeleteMcpServer = async (srv: McpServerConfig) => {
    const nextList = mcpServers.filter((item) => item.id !== srv.id);
    if (mcpFormMode === srv.id) {
      setMcpFormMode(null);
    }
    await storeActions.updateSettings({ mcpServers: nextList });
    pushToast(t("mcpServerDeletedToast", { name: srv.name }), "info");
  };

  const builtinFiltered = useMemo(() => {
    const list = filteredEntries.filter((e) => !e.custom);
    if (!doctorReady) return list;
    return [...list].sort((a, b) => Number(b.installed) - Number(a.installed));
  }, [filteredEntries, doctorReady]);

  const customFiltered = useMemo(() => {
    const list = filteredEntries.filter((e) => e.custom);
    if (!doctorReady) return list;
    return [...list].sort((a, b) => Number(b.installed) - Number(a.installed));
  }, [filteredEntries, doctorReady]);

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

  const installedCount = entries.filter((e) => e.installed).length;
  const computerUseEnabled =
    settings.computerUse?.enabled ?? DEFAULT_COMPUTER_USE_SETTINGS.enabled;
  const enabledExternalMcpCount = mcpServers.filter((s) => s.enabled).length;
  const activeMcpTotalCount =
    (browserUse.enabled ? 1 : 0) +
    (computerUseEnabled ? 1 : 0) +
    enabledExternalMcpCount;

  const renderLeftItem = (entry: AgentListEntry) => {
    const isSelected = !editingCustomMode && selectedEntry?.id === entry.id;
    const isDefault = settings.defaultAgentId === entry.id;
    const accCount = accountsByAgent[entry.id]?.length ?? 0;

    return (
      <button
        key={entry.id}
        type="button"
        className={`agents-master-item${isSelected ? " selected" : ""}${!entry.enabled ? " dimmed" : ""}`}
        onClick={() => {
          setEditingCustomMode(null);
          setSelectedId(entry.id);
        }}
      >
        <AgentIcon agentId={entry.id} size="sm" />
        <div className="agents-master-item-body">
          <div className="agents-master-item-top">
            <span className="agents-master-item-name">{entry.displayName}</span>
            {isDefault && (
              <Star
                size={11}
                fill="currentColor"
                style={{ color: "var(--accent)", flexShrink: 0 }}
              />
            )}
          </div>
          <div className="agents-master-item-sub">
            <span
              className="ui-select-dot"
              style={{
                background: !entry.enabled || isDetecting
                  ? "var(--border-strong)"
                  : entry.installed
                    ? "var(--status-ok)"
                    : "var(--status-danger)",
              }}
            />
            <span className="agents-master-ver">
              {!entry.enabled
                ? t("disabled")
                : isDetecting
                  ? t("checking")
                  : entry.installed
                    ? entry.version || t("installed")
                    : t("notInstalled")}
            </span>
          </div>
        </div>
        {accCount > 0 && (
          <span className="badge badge-neutral" style={{ fontSize: 10.5, padding: "1px 6px" }}>
            {accCount}
          </span>
        )}
      </button>
    );
  };

  return (
    <div className={`agents-pane${isEmbedded ? " agents-pane-embedded" : ""}`}>
      {/* Top Toolbar */}
      <div className="agents-pane-toolbar">
        <div className="agents-toolbar-left">
          <div className="agents-title-wrap">
            {isEmbedded && paneMode === "mcp" ? (
              <Plug size={16} style={{ color: "var(--accent)" }} />
            ) : (
              <Bot size={17} style={{ color: "var(--accent)" }} />
            )}
            <h2 className="agents-pane-title">
              {isEmbedded
                ? paneMode === "mcp"
                  ? t("agentsModeMcp")
                  : t("agentsModeCli")
                : t("agentsManageTitle")}
            </h2>
          </div>

          {!isEmbedded && (
            <div
              className="agents-mode-tabs"
              role="tablist"
              aria-label={t("agentsManageTitle")}
            >
              <button
                type="button"
                role="tab"
                aria-selected={paneMode === "cli"}
                className={`agents-mode-tab${paneMode === "cli" ? " active" : ""}`}
                onClick={() => setInternalPaneMode("cli")}
              >
                <Bot size={13} />
                <span>{t("agentsModeCli")}</span>
                <span className="tab-count">
                  {isDetecting ? "…" : `${installedCount}/${entries.length}`}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={paneMode === "mcp"}
                className={`agents-mode-tab${paneMode === "mcp" ? " active" : ""}`}
                onClick={() => setInternalPaneMode("mcp")}
              >
                <Plug size={13} />
                <span>{t("agentsModeMcp")}</span>
                <span className="tab-count">{activeMcpTotalCount}</span>
              </button>
            </div>
          )}
        </div>

        <div className="agents-toolbar-right">
          {paneMode === "cli" ? (
            <>
              {isDetecting ? (
                <span className="badge badge-neutral">{t("checking")}</span>
              ) : (
                <span
                  className={`badge ${
                    installedCount === 0 ? "badge-danger" : "badge-ok"
                  }`}
                >
                  {installedCount}/{entries.length} {t("installed")}
                </span>
              )}
              <span className="badge badge-neutral">
                {t("customAgentsShort")}: {customAgents.length}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={doctorLoading}
                onClick={() => void storeActions.runDoctor()}
              >
                <RefreshCw size={13} className={doctorLoading ? "spin" : ""} />
                <span>{doctorLoading ? t("checking") : t("runDoctor")}</span>
              </button>
            </>
          ) : (
            <>
              <span
                className={`badge ${
                  browserUse.enabled ? "badge-ok" : "badge-neutral"
                }`}
              >
                <Globe size={11} />
                <span>
                  {browserUse.enabled
                    ? t("browserUseBuiltinBadge")
                    : t("disabled")}
                </span>
              </span>
              <span
                className={`badge ${
                  computerUseEnabled ? "badge-ok" : "badge-neutral"
                }`}
              >
                <Monitor size={11} />
                <span>
                  {computerUseEnabled
                    ? t("computerUseBuiltinBadge")
                    : t("disabled")}
                </span>
              </span>
              <span className="badge badge-neutral">
                {t("mcpServersCount", {
                  enabled: enabledExternalMcpCount,
                  total: mcpServers.length,
                })}
              </span>
            </>
          )}
        </div>
      </div>

      {paneMode === "mcp" ? (
        <div className="agents-pane-scroll">
          <div className="agents-mcp-inner">
            {/* Built-in Browser-Use (ollie_browser) Card */}
            <div className="agents-detail-card mcp-section-card">
              <div className="mcp-card-header">
                <div className="mcp-card-identity">
                  <div className="mcp-icon-box">
                    <Globe size={18} />
                  </div>
                  <div className="mcp-card-titles">
                    <div className="mcp-card-title-row">
                      <h3 className="mcp-card-title">{t("browserUseTitle")}</h3>
                      <span className="badge badge-accent mono">
                        {t("browserUseBuiltinBadge")}
                      </span>
                      {!browserUse.enabled && (
                        <span className="badge badge-neutral">
                          {t("disabled")}
                        </span>
                      )}
                    </div>
                    <p className="mcp-card-subtitle">{t("browserUseSubtitle")}</p>
                  </div>
                </div>

                <button
                  type="button"
                  role="switch"
                  aria-checked={browserUse.enabled}
                  aria-label={t("browserUseTitle")}
                  title={browserUse.enabled ? t("enabled") : t("disabled")}
                  className={`ui-switch${browserUse.enabled ? " checked" : ""}`}
                  onClick={() => void handleToggleBrowserUse(!browserUse.enabled)}
                >
                  <span className="ui-switch-thumb" />
                </button>
              </div>

              <CurrentChrome
                enabled={browserUse.enabled}
                extensionEnabled={browserUse.extensionEnabled !== false}
                session={chrome}
              />

              {/* Live Browser Doctor Status Banner */}
              <div
                hidden={chrome.overridesSettings}
                className={`browser-doctor-banner${
                  !browserStatus
                    ? " neutral"
                    : browserStatus.installed && !browserStatus.error
                      ? " ok"
                      : " warn"
                }`}
              >
                <div className="browser-doctor-main">
                  {browserLoading && !browserStatus ? (
                    <div className="browser-doctor-top">
                      <RefreshCw size={14} className="spin" />
                      <span className="browser-doctor-name">
                        {t("browserDoctorChecking")}
                      </span>
                    </div>
                  ) : browserStatus?.installed ? (
                    <>
                      <div className="browser-doctor-top">
                        {browserStatus.error ? (
                          <AlertTriangle
                            size={15}
                            style={{ color: "var(--status-warn)", flexShrink: 0 }}
                          />
                        ) : (
                          <CheckCircle2
                            size={15}
                            style={{ color: "var(--status-ok)", flexShrink: 0 }}
                          />
                        )}
                        <span className="browser-doctor-name">
                          {browserStatus.browserName || "Chromium"}
                        </span>
                        {browserStatus.version && (
                          <span className="badge badge-neutral mono">
                            {browserStatus.version}
                          </span>
                        )}
                        {browserStatus.managedRunning ? (
                          <span className="badge badge-ok">
                            <span className="status-dot running" />
                            <span>
                              {browserStatus.managedHeadless
                                ? t("browserStatusRunningHeadless")
                                : t("browserStatusRunningVisible")}
                            </span>
                          </span>
                        ) : (
                          <span className="badge badge-neutral">
                            {t("browserStatusIdle")}
                          </span>
                        )}
                      </div>

                      {browserStatus.binaryPath && (
                        <div className="browser-doctor-path-row">
                          <span
                            className="mono browser-doctor-meta-val"
                            title={browserStatus.binaryPath}
                          >
                            {browserStatus.binaryPath}
                          </span>
                          <button
                            type="button"
                            className="icon-btn icon-btn-sm"
                            title={t("copyCode")}
                            onClick={() =>
                              void handleCopyBrowserPath(browserStatus.binaryPath!)
                            }
                          >
                            {copiedBrowserPath ? (
                              <Check
                                size={12}
                                style={{ color: "var(--status-ok)" }}
                              />
                            ) : (
                              <Copy size={12} />
                            )}
                          </button>
                        </div>
                      )}

                      <div className="browser-doctor-meta-rows">
                        <div className="browser-doctor-meta-row">
                          <span className="browser-doctor-meta-key">
                            {t("browserProfileDirLabel")}
                          </span>
                          <span
                            className="mono browser-doctor-meta-val"
                            title={browserStatus.profileDir}
                          >
                            {browserStatus.profileDir}
                          </span>
                        </div>
                        {browserStatus.activeEndpoint && (
                          <div className="browser-doctor-meta-row">
                            <span className="browser-doctor-meta-key">
                              {t("browserActiveEndpointLabel")}
                            </span>
                            <span
                              className="mono browser-doctor-meta-val"
                              title={browserStatus.activeEndpoint}
                            >
                              {browserStatus.activeEndpoint}
                            </span>
                          </div>
                        )}
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="browser-doctor-top">
                        <AlertTriangle
                          size={15}
                          style={{ color: "var(--status-warn)", flexShrink: 0 }}
                        />
                        <span className="browser-doctor-name">
                          {t("browserDoctorNotDetected")}
                        </span>
                      </div>
                      <div className="field-hint">
                        {t("browserDoctorNotDetectedHint")}
                      </div>
                    </>
                  )}
                  {browserStatus?.error && (
                    <div className="agent-error-text">
                      {browserStatus.error}
                    </div>
                  )}
                </div>

                <div className="browser-doctor-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={browserLoading}
                    onClick={() => void storeActions.probeBrowserDoctor()}
                  >
                    <RefreshCw
                      size={12}
                      className={browserLoading ? "spin" : ""}
                    />
                    <span>{t("browserRefresh")}</span>
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm${
                      browserStatus?.managedRunning ? " btn-danger" : ""
                    }`}
                    disabled={!browserStatus?.managedRunning || browserLoading}
                    onClick={() => void storeActions.closeManagedBrowser()}
                  >
                    <Power size={12} />
                    <span>{t("browserClose")}</span>
                  </button>
                </div>
              </div>

              {/* Window Mode Selector */}
              <div className="field-group" hidden={chrome.overridesSettings}>
                <span className="field-label" style={{ fontSize: 12.5 }}>
                  {t("browserWindowModeLabel")}
                </span>
                <div
                  className="browser-mode-grid"
                  role="radiogroup"
                  aria-label={t("browserWindowModeLabel")}
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!browserUse.headless}
                    className={`browser-mode-option${
                      !browserUse.headless ? " selected" : ""
                    }`}
                    onClick={() => void handleSelectBrowserHeadless(false)}
                  >
                    <div className="browser-mode-option-head">
                      <Monitor size={14} className="browser-mode-icon" />
                      <span className="browser-mode-title">
                        {t("browserModeVisible")}
                      </span>
                      <span className="badge badge-accent">
                        {t("browserModeVisibleRecommended")}
                      </span>
                    </div>
                    <p className="browser-mode-desc">
                      {t("browserModeVisibleDesc", {
                        profileDir:
                          browserStatus?.profileDir ?? "~/.ollie/browser/profile",
                      })}
                    </p>
                  </button>

                  <button
                    type="button"
                    role="radio"
                    aria-checked={browserUse.headless}
                    className={`browser-mode-option${
                      browserUse.headless ? " selected" : ""
                    }`}
                    onClick={() => void handleSelectBrowserHeadless(true)}
                  >
                    <div className="browser-mode-option-head">
                      <EyeOff size={14} className="browser-mode-icon" />
                      <span className="browser-mode-title">
                        {t("browserModeHeadless")}
                      </span>
                    </div>
                    <p className="browser-mode-desc">
                      {t("browserModeHeadlessDesc")}
                    </p>
                  </button>
                </div>
              </div>

              {/* Collapsible Advanced Settings */}
              <div className="browser-advanced-section">
                <button
                  type="button"
                  className="browser-advanced-toggle"
                  aria-expanded={browserAdvancedOpen}
                  onClick={() => setBrowserAdvancedOpen((open) => !open)}
                >
                  {browserAdvancedOpen ? (
                    <ChevronDown size={14} />
                  ) : (
                    <ChevronRight size={14} />
                  )}
                  <span>{t("browserAdvancedToggle")}</span>
                  <span className="badge badge-neutral mono">
                    {browserUse.viewportWidth} × {browserUse.viewportHeight}
                  </span>
                  {hasCustomBrowserAdvanced && (
                    <span className="badge badge-info">
                      {t("browserAdvancedCustomized")}
                    </span>
                  )}
                </button>

                {browserAdvancedOpen && (
                  <form
                    noValidate
                    className="browser-advanced-body"
                    onSubmit={(e) => void handleSaveBrowserAdvanced(e)}
                  >
                    <div className="browser-advanced-group">
                      <span className="field-label">
                        {t("browserExtensionSectionLabel")}
                      </span>
                      <Switch
                        checked={browserUse.extensionEnabled !== false}
                        onChange={(checked) =>
                          void handleToggleExtensionEnabled(checked)
                        }
                        label={t("browserExtensionEnabledLabel")}
                        description={t("browserExtensionEnabledDesc")}
                      />
                      <Switch
                        checked={browserUse.extensionGroupTabs !== false}
                        disabled={browserUse.extensionEnabled === false}
                        onChange={(checked) =>
                          void handleToggleExtensionGroupTabs(checked)
                        }
                        label={t("browserExtensionGroupTabsLabel")}
                        description={t("browserExtensionGroupTabsDesc")}
                      />
                      <div className="field-group">
                        <label className="field-label">
                          {t("browserCustomExtensionIdsLabel")}
                        </label>
                        <textarea
                          rows={2}
                          className="textarea mono"
                          value={customExtensionIdsDraft}
                          onChange={(e) => {
                            setCustomExtensionIdsDraft(e.target.value);
                            setBrowserAdvError(null);
                          }}
                          placeholder={t("browserCustomExtensionIdsPlaceholder")}
                        />
                        <div className="field-hint">
                          {t("browserCustomExtensionIdsHint")}
                        </div>
                      </div>
                    </div>

                    <div className="browser-advanced-divider" />

                    <div className="field-group">
                      <label className="field-label">
                        {t("browserViewportLabel")}
                      </label>
                      <div className="browser-viewport-row">
                        <div className="browser-viewport-field">
                          <span className="field-hint">
                            {t("browserViewportWidthLabel")}
                          </span>
                          <input
                            type="number"
                            min={320}
                            max={7680}
                            className="input mono"
                            value={viewportWidthDraft}
                            onChange={(e) => {
                              setViewportWidthDraft(e.target.value);
                              setBrowserAdvError(null);
                            }}
                          />
                        </div>
                        <span className="browser-viewport-sep">×</span>
                        <div className="browser-viewport-field">
                          <span className="field-hint">
                            {t("browserViewportHeightLabel")}
                          </span>
                          <input
                            type="number"
                            min={320}
                            max={7680}
                            className="input mono"
                            value={viewportHeightDraft}
                            onChange={(e) => {
                              setViewportHeightDraft(e.target.value);
                              setBrowserAdvError(null);
                            }}
                          />
                        </div>
                      </div>
                    </div>

                    <div className="field-group">
                      <label className="field-label">
                        {t("browserBinaryPathLabel")}
                      </label>
                      <input
                        type="text"
                        className="input mono"
                        value={browserBinaryDraft}
                        onChange={(e) => {
                          setBrowserBinaryDraft(e.target.value);
                          setBrowserAdvError(null);
                        }}
                        placeholder={t("browserBinaryPathPlaceholder")}
                      />
                      <div className="field-hint">
                        {t("browserBinaryPathHint")}
                      </div>
                    </div>

                    <div className="field-group">
                      <label className="field-label">
                        {t("browserCdpEndpointLabel")}
                      </label>
                      <input
                        type="text"
                        className="input mono"
                        value={browserCdpDraft}
                        onChange={(e) => {
                          setBrowserCdpDraft(e.target.value);
                          setBrowserAdvError(null);
                        }}
                        placeholder={t("browserCdpEndpointPlaceholder")}
                      />
                      <div className="field-hint">
                        {t("browserCdpEndpointHint")}
                      </div>
                    </div>

                    {browserAdvError && (
                      <div className="agent-error-text">{browserAdvError}</div>
                    )}

                    <div className="mcp-form-actions">
                      {hasCustomBrowserAdvanced && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => void handleResetBrowserAdvanced()}
                        >
                          <RotateCcw size={12} />
                          <span>{t("browserResetAdvanced")}</span>
                        </button>
                      )}
                      <button
                        type="submit"
                        className="btn btn-primary btn-sm"
                        disabled={!hasBrowserAdvDirty}
                      >
                        <Save size={12} />
                        <span>{t("browserSaveSettings")}</span>
                      </button>
                    </div>
                  </form>
                )}
              </div>
            </div>

            {/* Built-in Computer-Use (ollie_computer) Card */}
            <ComputerUseSection />

            {/* External MCP Servers Card */}
            <div className="agents-detail-card mcp-section-card">
              <div className="mcp-card-header">
                <div className="mcp-card-identity">
                  <div className="mcp-icon-box neutral">
                    <Server size={18} />
                  </div>
                  <div className="mcp-card-titles">
                    <div className="mcp-card-title-row">
                      <h3 className="mcp-card-title">{t("mcpServersTitle")}</h3>
                      <span className="badge badge-neutral">
                        {t("mcpServersCount", {
                          enabled: enabledExternalMcpCount,
                          total: mcpServers.length,
                        })}
                      </span>
                    </div>
                    <p className="mcp-card-subtitle">{t("mcpServersSubtitle")}</p>
                  </div>
                </div>

                {mcpFormMode === null && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={openNewMcpForm}
                  >
                    <Plus size={13} />
                    <span>{t("mcpAddServer")}</span>
                  </button>
                )}
              </div>

              {/* Inline Add / Edit Form */}
              {mcpFormMode !== null && (
                <form
                  noValidate
                  className="mcp-server-form"
                  onSubmit={(e) => void handleSaveMcpServer(e)}
                >
                  <div className="card-row">
                    <strong style={{ fontSize: 13 }}>
                      {mcpFormMode === "new"
                        ? t("mcpAddServer")
                        : t("mcpEditServer")}
                    </strong>
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      title={t("cancel")}
                      onClick={closeMcpForm}
                    >
                      <X size={13} />
                    </button>
                  </div>

                  <div className="form-grid-2">
                    <div className="field-group">
                      <label className="field-label">
                        {t("mcpServerIdLabel")}
                      </label>
                      <input
                        type="text"
                        className="input mono"
                        value={mcpIdDraft}
                        onChange={(e) => {
                          setMcpIdDraft(e.target.value);
                          setMcpFormError(null);
                        }}
                        placeholder={t("mcpServerIdPlaceholder")}
                        required
                      />
                      <div className="field-hint">{t("mcpServerIdHint")}</div>
                    </div>

                    <div className="field-group">
                      <label className="field-label">
                        {t("mcpServerNameLabel")}
                      </label>
                      <input
                        type="text"
                        className="input"
                        value={mcpNameDraft}
                        onChange={(e) => {
                          setMcpNameDraft(e.target.value);
                          setMcpFormError(null);
                        }}
                        placeholder={t("mcpServerNamePlaceholder")}
                        required
                      />
                    </div>
                  </div>

                  <div className="field-group">
                    <label className="field-label">
                      {t("mcpServerCommandLabel")}
                    </label>
                    <input
                      type="text"
                      className="input mono"
                      value={mcpCommandDraft}
                      onChange={(e) => {
                        setMcpCommandDraft(e.target.value);
                        setMcpFormError(null);
                      }}
                      placeholder={t("mcpServerCommandPlaceholder")}
                      required
                    />
                  </div>

                  <div className="field-group">
                    <label className="field-label">
                      {t("mcpServerArgsLabel")}
                    </label>
                    <textarea
                      rows={2}
                      className="textarea mono"
                      value={mcpArgsDraft}
                      onChange={(e) => {
                        setMcpArgsDraft(e.target.value);
                        setMcpFormError(null);
                      }}
                      placeholder={t("mcpServerArgsPlaceholder")}
                    />
                    <div className="field-hint">{t("mcpServerArgsHint")}</div>
                  </div>

                  <div className="field-group">
                    <label className="field-label">
                      {t("mcpServerEnvLabel")}
                    </label>
                    <textarea
                      rows={3}
                      className="textarea mono"
                      value={mcpEnvDraft}
                      onChange={(e) => {
                        setMcpEnvDraft(e.target.value);
                        setMcpFormError(null);
                      }}
                      placeholder={t("mcpServerEnvPlaceholder")}
                    />
                    <div className="field-hint">{t("mcpServerEnvHint")}</div>
                  </div>

                  {mcpFormError && (
                    <div className="agent-error-text">{mcpFormError}</div>
                  )}

                  <div className="mcp-form-actions">
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={closeMcpForm}
                    >
                      {t("cancel")}
                    </button>
                    <button type="submit" className="btn btn-primary btn-sm">
                      <Save size={12} />
                      <span>{t("mcpSaveServer")}</span>
                    </button>
                  </div>
                </form>
              )}

              {/* Server List or Empty State */}
              {mcpServers.length === 0 ? (
                mcpFormMode === null && (
                  <div className="mcp-empty-state">
                    <div className="mcp-empty-head">
                      <ShieldCheck
                        size={16}
                        style={{ color: "var(--accent)", flexShrink: 0 }}
                      />
                      <span className="mcp-empty-title">
                        {t("mcpEmptyTitle")}
                      </span>
                    </div>
                    <p className="mcp-empty-hint">{t("mcpEmptyHint")}</p>
                  </div>
                )
              ) : (
                <>
                  <div className="agents-model-list">
                    {mcpServers.map((srv) => {
                      const envKeys = Object.keys(srv.env);
                      const cmdPreview = [srv.command, ...srv.args].join(" ");
                      return (
                        <div
                          key={srv.id}
                          className={`agents-model-row${
                            !srv.enabled ? " dimmed" : ""
                          }`}
                        >
                          <div className="agents-model-row-main">
                            <div className="agents-model-row-top">
                              <span className="agents-model-title">
                                {srv.name}
                              </span>
                              <span className="badge badge-neutral mono">
                                {srv.id}
                              </span>
                              {srv.enabled ? (
                                <span className="badge badge-ok">
                                  {t("mcpEnabledBadge")}
                                </span>
                              ) : (
                                <span className="badge badge-neutral">
                                  {t("disabled")}
                                </span>
                              )}
                              {envKeys.length > 0 && (
                                <span
                                  className="badge badge-info mono"
                                  title={envKeys.join(", ")}
                                >
                                  {t("mcpEnvCount", { count: envKeys.length })}
                                </span>
                              )}
                            </div>
                            <div
                              className="mono agents-model-efforts"
                              title={cmdPreview}
                            >
                              {cmdPreview}
                            </div>
                          </div>

                          <div className="mcp-server-row-actions">
                            <button
                              type="button"
                              role="switch"
                              aria-checked={srv.enabled}
                              aria-label={srv.name}
                              title={srv.enabled ? t("enabled") : t("disabled")}
                              className={`ui-switch${
                                srv.enabled ? " checked" : ""
                              }`}
                              onClick={() => void handleToggleMcpServer(srv)}
                            >
                              <span className="ui-switch-thumb" />
                            </button>
                            <button
                              type="button"
                              className="icon-btn icon-btn-sm"
                              title={t("mcpEditAction")}
                              onClick={() => openEditMcpForm(srv)}
                            >
                              <Pencil size={13} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn icon-btn-sm"
                              title={t("mcpDeleteAction")}
                              onClick={() => void handleDeleteMcpServer(srv)}
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  <div className="mcp-injection-footnote">
                    <ShieldCheck
                      size={13}
                      style={{ color: "var(--accent)", flexShrink: 0, marginTop: 1 }}
                    />
                    <span>{t("mcpInjectionFootnote")}</span>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      ) : (
        /* Master-Detail Split */
        <div className="agents-md-split">
        {/* Left Master Directory */}
        <aside className="agents-md-left">
          <div className="agents-search-wrap">
            <Search size={13} className="agents-search-icon" />
            <input
              type="text"
              className="input agents-search-input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("filterAgentsPlaceholder")}
            />
          </div>

          <div className="agents-md-list-scroll">
            <div className="agents-md-group-label">{t("builtinAgentsTitle")}</div>
            <div className="agents-md-list">
              {builtinFiltered.map(renderLeftItem)}
            </div>

            <div className="agents-md-group-label" style={{ marginTop: 12 }}>
              <span>{t("customAgents")}</span>
              <span>{customAgents.length}</span>
            </div>
            {customFiltered.length > 0 ? (
              <div className="agents-md-list">
                {customFiltered.map(renderLeftItem)}
              </div>
            ) : (
              <div className="agents-md-empty-custom">
                {t("noCustomAgentsHint")}
              </div>
            )}
          </div>

          <div className="agents-md-left-footer">
            <button
              type="button"
              className="btn btn-sm"
              style={{ width: "100%" }}
              onClick={openNewCustomForm}
            >
              <Plus size={13} />
              <span>{t("addCustomAgent")}</span>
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
                        <span className="agents-detail-name">
                          {selectedEntry.displayName}
                        </span>
                        <span className="badge badge-neutral mono">
                          {selectedEntry.protocol}
                        </span>
                        {settings.defaultAgentId === selectedEntry.id && (
                          <span className="badge badge-accent">
                            <Star size={10} fill="currentColor" />
                            <span>{t("defaultBadge")}</span>
                          </span>
                        )}
                      </div>
                      <div className="agent-card-status-row">
                        {isDetecting ? (
                          <span className="badge badge-neutral">
                            <RefreshCw size={11} className="spin" />
                            <span>{t("checking")}</span>
                          </span>
                        ) : selectedEntry.installed ? (
                          <span className="badge badge-ok">
                            <CheckCircle2 size={11} />
                            <span>
                              {t("installed")}
                              {selectedEntry.version
                                ? ` · ${selectedEntry.version}`
                                : ""}
                            </span>
                          </span>
                        ) : (
                          <span className="badge badge-danger">
                            <AlertTriangle size={11} />
                            <span>{t("notInstalled")}</span>
                          </span>
                        )}
                        {selectedEntry.binaryPath && (
                          <span
                            className="mono"
                            style={{
                              fontSize: 11.5,
                              color: "var(--ink-muted)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                              maxWidth: 340,
                            }}
                            title={selectedEntry.binaryPath}
                          >
                            {selectedEntry.binaryPath}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="agents-detail-head-actions">
                    {settings.defaultAgentId !== selectedEntry.id && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={!selectedEntry.enabled || !selectedEntry.installed}
                        title={
                          !selectedEntry.enabled || !selectedEntry.installed
                            ? t("installToSetDefault")
                            : undefined
                        }
                        onClick={() => void handleSetDefault(selectedEntry)}
                      >
                        <Star size={12} />
                        <span>{t("setAsDefault")}</span>
                      </button>
                    )}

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
                          title={t("deleteThread")}
                          onClick={() => {
                            const idToDelete = selectedEntry.id;
                            const fallback =
                              entries.find(
                                (e) =>
                                  e.id !== idToDelete && e.installed && e.enabled
                              )?.id ??
                              entries.find((e) => e.id !== idToDelete)?.id ??
                              "codex";
                            setSelectedId(fallback);
                            void storeActions.deleteCustomAgent(idToDelete);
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
                      title={selectedEntry.enabled ? t("enabled") : t("disabled")}
                      className={`ui-switch${selectedEntry.enabled ? " checked" : ""}`}
                      onClick={() =>
                        void handleToggleEnabled(
                          selectedEntry,
                          !selectedEntry.enabled
                        )
                      }
                    >
                      <span className="ui-switch-thumb" />
                    </button>
                  </div>
                </div>

                {/* Sub-Tab Strip */}
                <div className="agents-subtabs">
                  <button
                    type="button"
                    className={`agents-subtab${subTab === "overview" ? " active" : ""}`}
                    onClick={() => setSubTab("overview")}
                  >
                    <Terminal size={13} />
                    <span>{t("agentTabOverview")}</span>
                  </button>
                  <button
                    type="button"
                    className={`agents-subtab${subTab === "models" ? " active" : ""}`}
                    onClick={() => setSubTab("models")}
                  >
                    <Cpu size={13} />
                    <span>
                      {t("agentTabModels")} ({selectedModels.length})
                    </span>
                  </button>
                  <button
                    type="button"
                    className={`agents-subtab${subTab === "accounts" ? " active" : ""}`}
                    onClick={() => setSubTab("accounts")}
                  >
                    <KeyRound size={13} />
                    <span>
                      {t("agentTabAccounts")} ({selectedAccounts.length})
                    </span>
                  </button>
                </div>
              </div>

              {/* Sub-Tab Scrollable Body */}
              <div className="agents-detail-scroll">
                <div className="agents-detail-inner">
                  {subTab === "overview" && (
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

                      {/* Native Capabilities Matrix Card */}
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

                      {/* Quick Jump to BYOS Accounts */}
                      <div className="agents-detail-card">
                        <div className="card-row">
                          <div>
                            <div style={{ fontWeight: 600, fontSize: 13 }}>
                              {t("agentTabAccounts")} ({selectedAccounts.length})
                            </div>
                            <div className="field-hint" style={{ marginTop: 2 }}>
                              {t("noAgentAccountsHint")}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setSubTab("accounts")}
                          >
                            <span>{t("manageByosAccounts")}</span>
                            <ArrowRight size={13} />
                          </button>
                        </div>
                      </div>
                    </>
                  )}

                  {subTab === "models" && (
                    <>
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
                          {selectedEntry.installed && (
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
                                    {m.isDefault && (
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

                  {subTab === "accounts" && (
                    <>
                      {/* Embedded BYOS Account Pool for Selected Agent */}
                      <div className="agents-detail-card">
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
      )}
    </div>
  );
};
