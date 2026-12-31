import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FolderOpen,
  Link2,
  Link2Off,
  Loader2,
  PanelTop,
  Puzzle,
  RefreshCw,
  Stethoscope,
  XCircle,
} from "lucide-react";
import { Select } from "../components/Select";
import { formatTurnTimestamp, useI18n } from "../i18n";
import {
  checkChromeExtension,
  connectCurrentChrome,
  currentChromeStatus,
  disconnectCurrentChrome,
  prepareChromeExtensionDir,
  reconnectChromeExtension,
  revealInFileManager,
  selectChromeTab,
  subscribeEngineEvents,
} from "../ipc/commands";
import { pushToast } from "../ipc/store";
import type {
  ChromeExtensionCheckItem,
  ChromeExtensionCheckLevel,
  ChromeExtensionCheckReport,
  ChromeExtensionInstallRecord,
  CurrentChromeStatus,
} from "../ipc/types";
import { ToolDisclosure } from "./ToolRow";

const EXTENSIONS_PAGE = "chrome://extensions";
const DEBUG_PAGE = "chrome://inspect/#remote-debugging";
const IDLE: CurrentChromeStatus = { extensionDir: "", builtinExtensionId: "", nativeHostInstalled: false,
  state: "disconnected",
  tabs: [],
  selectedTargetId: null,
  source: null,
  extensionVersion: null,
};

type Action = "load" | "poll" | "refresh" | "connect" | "reconnect" | "disconnect" | "select";
type Failure = { action: Action; reason: string };

interface ChromeSummary {
  status: string;
  tone: "ok" | "warn" | "neutral" | "danger";
}

export function useCurrentChrome(active: boolean, extensionEnabled = true) {
  const { t } = useI18n();
  const [status, setStatus] = useState<CurrentChromeStatus>(IDLE);
  const [busy, setBusy] = useState<Action | null>("load");
  const [error, setError] = useState<Failure | null>(null);
  const statusRef = useRef<CurrentChromeStatus>(IDLE);
  const generation = useRef(0);
  const pending = useRef<Action | null>(null);

  const run = useCallback(async (
    action: Action,
    command: () => Promise<CurrentChromeStatus>
  ): Promise<CurrentChromeStatus | null> => {
    // Cancelling supersedes a pending approval. User actions also take priority
    // over background checks, which must never overwrite a newer tab choice.
    const supersedes =
      action === "disconnect" || (pending.current === "poll" && action !== "poll");
    if (!active || (pending.current && !supersedes)) return null;

    const id = ++generation.current;
    const prevState = statusRef.current.state;
    pending.current = action;
    if (action !== "poll") {
      setError(null);
      setBusy(action);
    }
    try {
      const next = await command();
      if (id !== generation.current) return null;
      statusRef.current = next;
      setStatus(next);
      if (action === "poll") {
        // Approval can end while this pane is unmounted, leaving no original
        // connect call here to report that Chrome declined the connection.
        if (prevState === "connecting" && next.state === "disconnected") {
          setError({ action, reason: "" });
        } else if (next.state === "connected") {
          setError((previous) => (previous?.action === "poll" ? null : previous));
        }
      }
      return next;
    } catch (err) {
      if (id === generation.current) {
        setError({ action, reason: err instanceof Error ? err.message : String(err) });
      }
      return null;
    } finally {
      if (id === generation.current) {
        pending.current = null;
        setBusy(null);
      }
    }
  }, [active]);

  useEffect(() => {
    if (!active) {
      statusRef.current = IDLE;
      setStatus(IDLE);
      setError(null);
      setBusy("load");
      return;
    }
    void run("load", currentChromeStatus);

    let disposed = false;
    let unlisten: (() => void) | null = null;
    void subscribeEngineEvents((event) => {
      if (disposed || event.type !== "chrome_status_changed") return;
      if (!pending.current || pending.current === "poll") {
        generation.current++;
        pending.current = null;
      }
      statusRef.current = event.status;
      setStatus(event.status);
      if (event.status.state === "connected") {
        setError(null);
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      // The session belongs to Ollie and survives switching panes. Disabling
      // Browser-Use releases the connection when the backend saves settings.
      disposed = true;
      unlisten?.();
      generation.current++;
      pending.current = null;
    };
  }, [active, run]);

  useEffect(() => {
    if (!active) return;
    const sync = () => {
      if (!document.hidden) void run("poll", currentChromeStatus);
    };
    const timer =
      status.state === "connecting" || status.state === "connected"
        ? window.setInterval(sync, status.state === "connecting" ? 1000 : 5000)
        : null;
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    return () => {
      if (timer !== null) window.clearInterval(timer);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("focus", sync);
    };
  }, [active, status.state, run]);

  const state = busy === "connect" ? "connecting" : status.state;
  const extension = useExtensionCheck(
    active,
    busy === "load",
    status,
    extensionEnabled
  );
  let summary: ChromeSummary;
  if (!active) {
    summary = { status: t("mcpDisabled"), tone: "neutral" };
  } else if (state === "lost") {
    summary = { status: t("chromeLost"), tone: "danger" };
  } else if (state === "connecting" || busy === "reconnect") {
    summary = { status: t("chromeConnecting"), tone: "neutral" };
  } else if (error) {
    summary = { status: t("chromeCheckBadgeAttention"), tone: "warn" };
  } else if (state === "connected") {
    summary = { status: t("chromeConnected"), tone: "ok" };
  } else if (!extensionEnabled) {
    summary = { status: t("chromeExtDisabledBadge"), tone: "neutral" };
  } else if (busy === "load" || extension.checkRunning) {
    summary = { status: t("chromeCheckingExtension"), tone: "neutral" };
  } else if (extension.checkError) {
    summary = { status: t("chromeCheckBadgeAttention"), tone: "warn" };
  } else if (extension.extensionPaused) {
    summary = { status: t("chromePluginPaused"), tone: "neutral" };
  } else {
    summary = { status: t("chromePluginDisconnected"), tone: "warn" };
  }

  return {
    summary,
    ...extension,
    status,
    state,
    busy,
    error,
    overridesSettings: active && (busy === "load" || state !== "disconnected"),
    connect: () => run("connect", connectCurrentChrome),
    reconnectExtension: () => run("reconnect", reconnectChromeExtension),
    disconnect: () => run("disconnect", disconnectCurrentChrome),
    refresh: () => run("refresh", currentChromeStatus),
    select: (id: string | null) => run("select", () => selectChromeTab(id)),
  };
}

function CopySnippet({
  text,
  compact = false,
}: {
  text: string;
  compact?: boolean;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const codeRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      if (codeRef.current) {
        window.getSelection()?.selectAllChildren(codeRef.current);
      }
    }
  };

  return (
    <span className={compact ? "chrome-inline-copy" : "chrome-address"}>
      <code ref={codeRef} className="mono" title={text}>
        {text}
      </code>
      <button type="button" className="btn btn-xs" onClick={() => void copy()}>
        {copied ? <Check size={12} /> : <Copy size={12} />}
        <span>{copied ? t("copied") : t("copyCode")}</span>
      </button>
    </span>
  );
}

function ChromeSetup() {
  const { t } = useI18n();
  return (
    <div className="chrome-setup">
      <span>{t("chromeSetup")}</span>
      <CopySnippet text={DEBUG_PAGE} />
    </div>
  );
}

function tabHost(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.host || parsed.protocol;
  } catch {
    return "";
  }
}

function CheckStatusIcon({
  level,
  size = 14,
}: {
  level: ChromeExtensionCheckLevel;
  size?: number;
}) {
  if (level === "ok") {
    return <CheckCircle2 size={size} className="chrome-check-icon is-ok" />;
  }
  if (level === "error") {
    return <XCircle size={size} className="chrome-check-icon is-error" />;
  }
  return <AlertTriangle size={size} className="chrome-check-icon is-warn" />;
}

function primaryBrowserLabel(report: ChromeExtensionCheckReport): string | null {
  const primary =
    report.installations.find((inst) => inst.enabled && inst.allowedOriginMatched) ??
    report.installations[0];
  if (!primary) return null;
  return primary.profileName
    ? `${primary.browserName} (${primary.profileName})`
    : primary.browserName;
}

function installChipLevel(
  inst: ChromeExtensionInstallRecord
): ChromeExtensionCheckLevel {
  if (!inst.allowedOriginMatched) return "error";
  if (!inst.enabled) return "warn";
  return "ok";
}

function formatCheckTime(iso: string): string {
  const formatted = formatTurnTimestamp(iso);
  if (!formatted) return "";
  return formatted.length >= 19 ? formatted.slice(11, 19) : formatted;
}

export function ChromeExtensionCheckPanel({
  report,
  checking,
  error,
  expanded,
  onToggleExpanded,
}: {
  report: ChromeExtensionCheckReport | null;
  checking: boolean;
  error: string | null;
  expanded: boolean;
  onToggleExpanded: () => void;
}) {
  const { t } = useI18n();

  if (!report && !error) return null;

  if (!report && error) {
    return (
      <div className="chrome-check-panel is-error" role="status">
        <div className="chrome-check-error-row">
          <XCircle size={14} className="chrome-check-icon is-error" />
          <span>{t("chromeCheckFailed", { reason: error })}</span>
        </div>
      </div>
    );
  }

  if (!report) return null;

  const panelTone: ChromeExtensionCheckLevel = report.ready
    ? "ok"
    : report.overallStatus;
  const totalItems = report.items.length;
  const passedItems = report.items.filter((item) => item.status === "ok").length;
  const primaryBrowser = primaryBrowserLabel(report);

  const badgeClass = report.ready
    ? "badge badge-ok"
    : report.overallStatus === "error"
      ? "badge badge-danger"
      : "badge badge-warn";

  const badgeLabel = report.ready
    ? t("chromeCheckBadgeReady")
    : !report.installedInBrowser && report.installations.length === 0
      ? t("chromeCheckBadgeNotInstalled")
      : t("chromeCheckBadgeAttention");

  const summaryParts: string[] = [];
  if (report.ready) {
    summaryParts.push(t("chromeCheckSummaryAllPassed", { total: totalItems }));
    if (primaryBrowser) summaryParts.push(primaryBrowser);
    if (report.pingMs !== null) {
      summaryParts.push(t("chromeCheckLatency", { ms: report.pingMs }));
    }
  } else {
    summaryParts.push(
      t("chromeCheckSummaryPartial", { passed: passedItems, total: totalItems })
    );
    if (report.pingMs !== null) {
      summaryParts.push(t("chromeCheckLatency", { ms: report.pingMs }));
    }
  }

  const itemTitle = (id: string): string => {
    switch (id) {
      case "extension_files":
        return t("chromeCheckItemExtensionFiles");
      case "native_host":
        return t("chromeCheckItemNativeHost");
      case "browser_install":
        return t("chromeCheckItemBrowserInstall");
      case "bridge_server":
        return t("chromeCheckItemBridgeServer");
      case "live_connection":
        return t("chromeCheckItemLiveConnection");
      default:
        return id;
    }
  };

  const itemMessage = (item: ChromeExtensionCheckItem): string => {
    switch (`${item.id}:${item.code}`) {
      case "extension_files:ready":
        return t("chromeCheckCodeFilesReady");
      case "extension_files:missing_or_outdated":
        return t("chromeCheckCodeFilesMissing");
      case "native_host:registered":
        return t("chromeCheckCodeHostRegistered");
      case "native_host:path_mismatch":
        return t("chromeCheckCodeHostPathMismatch");
      case "native_host:not_registered":
        return t("chromeCheckCodeHostNotRegistered");
      case "browser_install:installed_enabled":
        return t("chromeCheckCodeInstallEnabled");
      case "browser_install:installed_disabled":
        return t("chromeCheckCodeInstallDisabled");
      case "browser_install:unregistered_id":
        return t("chromeCheckCodeInstallUnregisteredId");
      case "browser_install:not_installed":
        return t("chromeCheckCodeInstallNotInstalled");
      case "bridge_server:listening":
        return t("chromeCheckCodeBridgeListening");
      case "bridge_server:disabled_in_settings":
        return t("chromeCheckCodeBridgeDisabled");
      case "bridge_server:paused":
        return t("chromeCheckCodeBridgePaused");
      case "bridge_server:not_listening":
        return t("chromeCheckCodeBridgeNotListening");
      case "live_connection:connected":
        if (report.pingMs !== null && report.openTabCount !== null) {
          return t("chromeCheckCodeLiveConnectedMetrics", {
            ms: report.pingMs,
            tabs: report.openTabCount,
          });
        }
        if (report.pingMs !== null) {
          return t("chromeCheckCodeLiveConnectedPing", { ms: report.pingMs });
        }
        return t("chromeCheckCodeLiveConnected");
      case "live_connection:installed_not_connected":
        return t("chromeCheckCodeLiveInstalledNotConnected");
      case "live_connection:paused":
        return t("chromeCheckCodeLivePaused");
      case "live_connection:disconnected":
        return t("chromeCheckCodeLiveDisconnected");
      default:
        return item.detail || item.code;
    }
  };

  const itemHint = (item: ChromeExtensionCheckItem): string | null => {
    if (item.status === "ok") return null;
    const dir = report.extensionDir || "~/.ollie/browser/chrome-extension";
    switch (`${item.id}:${item.code}`) {
      case "extension_files:missing_or_outdated":
        return t("chromeCheckHintFilesMissing", {
          version: report.expectedVersion,
          dir,
        });
      case "native_host:path_mismatch":
        return t("chromeCheckHintHostPathMismatch");
      case "native_host:not_registered":
        return t("chromeCheckHintHostNotRegistered");
      case "browser_install:installed_disabled":
        return t("chromeCheckHintInstallDisabled", { dir });
      case "browser_install:unregistered_id":
        return t("chromeCheckHintInstallUnregisteredId", {
          expectedId: report.builtinExtensionId,
          dir,
        });
      case "browser_install:not_installed":
        return t("chromeCheckHintInstallNotInstalled", { dir });
      case "bridge_server:disabled_in_settings":
        return t("chromeCheckHintBridgeDisabled");
      case "bridge_server:paused":
        return t("chromeCheckHintBridgePaused");
      case "bridge_server:not_listening":
        return t("chromeCheckHintBridgeNotListening");
      case "live_connection:installed_not_connected":
        return t("chromeCheckHintLiveInstalledNotConnected");
      case "live_connection:paused":
        return t("chromeCheckHintLivePaused");
      case "live_connection:disconnected":
        return t("chromeCheckHintLiveDisconnected");
      default:
        return null;
    }
  };

  const showChips =
    expanded && (report.installations.length > 0 || report.liveConnected);
  const checkedTime = formatCheckTime(report.checkedAt);

  return (
    <div className={`chrome-check-panel is-${panelTone}`}>
      <button
        type="button"
        className="chrome-check-summary-btn"
        aria-expanded={expanded}
        onClick={onToggleExpanded}
      >
        <span className="chrome-check-summary-left">
          {checking ? (
            <Loader2 size={14} className="spin chrome-check-icon is-loading" />
          ) : (
            <CheckStatusIcon level={panelTone} size={14} />
          )}
          <span className={badgeClass}>{badgeLabel}</span>
          <span className="chrome-check-summary-text">
            {summaryParts.join(" · ")}
          </span>
        </span>
        <span className="chrome-check-summary-toggle">
          <span>
            {expanded ? t("chromeCheckHideDetails") : t("chromeCheckShowDetails")}
          </span>
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </span>
      </button>

      {error && (
        <div className="chrome-check-error-row" role="alert">
          <XCircle size={13} className="chrome-check-icon is-error" />
          <span>{t("chromeCheckFailed", { reason: error })}</span>
        </div>
      )}

      {showChips && (
        <div className="chrome-check-chips">
          {report.installations.length > 0 ? (
            report.installations.map((inst) => {
              const level = installChipLevel(inst);
              const statusText = !inst.allowedOriginMatched
                ? t("chromeCheckChipUnregistered")
                : !inst.enabled
                  ? t("chromeCheckChipDisabled")
                  : t("chromeCheckChipEnabled");
              const parts = [
                inst.browserName,
                inst.profileName,
                statusText,
                inst.version ? `v${inst.version}` : null,
              ].filter(Boolean);
              const tooltipParts = [
                `ID: ${inst.extensionId}`,
                inst.unpacked
                  ? t("chromeCheckChipUnpacked")
                  : t("chromeCheckChipPacked"),
                inst.installPath ? inst.installPath : null,
                inst.disableReasons.length > 0
                  ? `disable_reasons: ${inst.disableReasons.join(", ")}`
                  : null,
              ].filter(Boolean);

              return (
                <span
                  key={`${inst.browserName}:${inst.profileName}:${inst.extensionId}`}
                  className={`chrome-check-chip is-${level}`}
                  title={tooltipParts.join(" · ")}
                >
                  <CheckStatusIcon level={level} size={12} />
                  <span>{parts.join(" · ")}</span>
                </span>
              );
            })
          ) : (
            <span className="chrome-check-chip is-ok">
              <CheckStatusIcon level="ok" size={12} />
              <span>
                {report.extensionVersion
                  ? `${t("chromeCheckLiveChip")} · v${report.extensionVersion}`
                  : t("chromeCheckLiveChip")}
              </span>
            </span>
          )}
        </div>
      )}

      {expanded && (
        <div className="chrome-check-details">
          <ul className="chrome-check-list">
            {report.items.map((item) => {
              const message = itemMessage(item);
              const hint = itemHint(item);
              const detailText = item.detail.trim();
              const showDetail = detailText.length > 0 && detailText !== message;
              return (
                <li
                  key={item.id}
                  className={`chrome-check-item is-${item.status}`}
                >
                  <CheckStatusIcon level={item.status} size={14} />
                  <div className="chrome-check-item-body">
                    <div className="chrome-check-item-top">
                      <span className="chrome-check-item-title">
                        {itemTitle(item.id)}
                      </span>
                      <span className="chrome-check-item-msg">{message}</span>
                    </div>
                    {showDetail && (
                      <div className="chrome-check-item-detail mono">
                        {detailText}
                      </div>
                    )}
                    {hint && <div className="chrome-check-item-hint">{hint}</div>}
                  </div>
                </li>
              );
            })}
          </ul>

          <div className="chrome-check-meta">
            {checkedTime && (
              <span title={report.checkedAt}>
                {t("chromeCheckCheckedAt", { time: checkedTime })}
              </span>
            )}
            <span className="mono">
              {t("chromeCheckExpectedVersion", {
                version: report.expectedVersion,
              })}
            </span>
            {report.builtinExtensionId && (
              <span
                className="mono chrome-check-meta-id"
                title={report.builtinExtensionId}
              >
                ID: {report.builtinExtensionId}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

type Session = ReturnType<typeof useCurrentChrome>;

function ChromeTabs({ session }: { session: Session }) {
  const { t } = useI18n();
  const { status, busy, select, refresh } = session;
  const isExtension = status.source === "extension";

  const tabOptions = status.tabs.map(({ targetId, title, url }) => ({
    value: targetId,
    label: title.trim() || t("chromeUntitled"),
    description: tabHost(url),
  }));

  const options = isExtension
    ? [
        {
          value: "",
          label: t("chromeAutoNewTabOption"),
          description: t("chromeAutoNewTabDesc"),
        },
        ...tabOptions,
      ]
    : tabOptions;

  const missing =
    status.selectedTargetId !== null &&
    !tabOptions.some((o) => o.value === status.selectedTargetId);

  const hintKey = isExtension
    ? status.selectedTargetId
      ? "chromeExtensionPinnedTabHint"
      : "chromeExtensionAutoTabHint"
    : tabOptions.length
      ? "chromeTabHint"
      : "chromeOpenTab";

  return (
    <div className="field-group">
      <span className="field-label">{t("chromeStartingTab")}</span>
      <div className="chrome-picker">
        <Select
          value={status.selectedTargetId ?? ""}
          options={options}
          ariaLabel={t("chromeStartingTab")}
          disabled={!!busy || (!isExtension && !options.length)}
          prefix={<PanelTop size={14} />}
          onChange={(id) => void select(id || null)}
          renderValue={(option) => (
            <>
              <span className="ui-select-label">
                {option?.label ??
                  t(
                    isExtension
                      ? "chromeAutoNewTabOption"
                      : options.length
                        ? "chromeChooseTab"
                        : "chromeNoTabs"
                  )}
              </span>
              {option?.value && option.description && (
                <span className="chrome-tab-host" title={option.description}>
                  {option.description}
                </span>
              )}
            </>
          )}
        />
        <button
          type="button"
          className="btn btn-sm"
          disabled={!!busy}
          onClick={() => void refresh()}
        >
          <RefreshCw size={12} className={busy === "refresh" ? "spin" : ""} />
          <span>{t("chromeRefreshTabs")}</span>
        </button>
      </div>
      {missing && (
        <span className="chrome-warning" role="status">
          {t("chromeTabClosed")}
        </span>
      )}
      <span className="field-hint">{t(hintKey)}</span>
    </div>
  );
}

function useExtensionCheck(
  enabled: boolean,
  checking: boolean,
  status: CurrentChromeStatus,
  extensionEnabled: boolean
) {
  const { t } = useI18n();
  const [checkReport, setCheckReport] =
    useState<ChromeExtensionCheckReport | null>(null);
  const [checkRunning, setCheckRunning] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const checkSeqRef = useRef(0);

  const runExtensionCheck = useCallback(
    async ({ manual }: { manual: boolean }) => {
      const seq = ++checkSeqRef.current;
      setCheckRunning(true);
      setCheckError(null);
      try {
        const report = await checkChromeExtension();
        if (seq !== checkSeqRef.current) return null;
        setCheckReport(report);
        if (manual) {
          if (report.ready) {
            const browser = primaryBrowserLabel(report) ?? "Chrome";
            if (report.pingMs !== null) {
              pushToast(
                t("chromeCheckToastReady", { browser, ms: report.pingMs }),
                "info"
              );
            } else {
              pushToast(t("chromeCheckToastReadySimple"), "info");
            }
          } else if (
            !report.installedInBrowser &&
            report.installations.length === 0
          ) {
            pushToast(t("chromeCheckToastNotInstalled"), "warn");
          } else {
            const issues = Math.max(
              1,
              report.items.filter((item) => item.status !== "ok").length
            );
            pushToast(
              t("chromeCheckToastAttention", { issues }),
              report.overallStatus === "error" ? "error" : "warn"
            );
          }
        }
        return report;
      } catch (err) {
        if (seq !== checkSeqRef.current) return null;
        const reason = err instanceof Error ? err.message : String(err);
        setCheckError(reason);
        if (manual) {
          pushToast(t("chromeCheckFailed", { reason }), "error");
        }
        return null;
      } finally {
        if (seq === checkSeqRef.current) {
          setCheckRunning(false);
        }
      }
    },
    [t]
  );

  // Polling refreshes the tabs array. Probe the extension only when the
  // connection itself changes, independently of any disclosure being open.
  useEffect(() => {
    if (!enabled) {
      setCheckReport(null);
      setCheckError(null);
      setCheckRunning(false);
      return;
    }
    if (checking) return;
    void runExtensionCheck({ manual: false });
    return () => {
      checkSeqRef.current++;
    };
  }, [
    enabled,
    checking,
    status.state,
    status.source,
    status.extensionVersion,
    extensionEnabled,
    runExtensionCheck,
  ]);

  const extensionPaused = checkReport?.items.some((item) => item.code === "paused");
  return { checkReport, checkRunning, checkError, extensionPaused, runExtensionCheck };
}

interface CurrentChromeProps {
  enabled: boolean;
  extensionEnabled?: boolean;
  session: Session;
}

export function CurrentChrome(props: CurrentChromeProps) {
  const { t } = useI18n();
  const { summary } = props.session;
  return (
    <ToolDisclosure
      icon={Puzzle}
      label={t("chromeSession")}
      status={summary.status}
      tone={summary.tone}
    >
      <ChromeSessionDetails {...props} />
    </ToolDisclosure>
  );
}

function ChromeSessionDetails({
  enabled,
  extensionEnabled = true,
  session,
}: CurrentChromeProps) {
  const { t } = useI18n();
  const {
    status,
    state,
    checkReport,
    checkRunning,
    checkError,
    runExtensionCheck,
    busy,
    error,
    connect,
    reconnectExtension,
    disconnect,
    refresh,
  } = session;

  const [fallbackOpen, setFallbackOpen] = useState(false);
  const [openingDir, setOpeningDir] = useState(false);
  const [dirOpened, setDirOpened] = useState(false);
  const [preparedDir, setPreparedDir] = useState<string | null>(null);
  const [checkExpanded, setCheckExpanded] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);

  const checking = enabled && busy === "load";
  const connecting = enabled && state === "connecting";
  const connected = enabled && state === "connected";
  const lost = enabled && state === "lost";
  const isExtension = status.source === "extension";
  const disconnected = enabled && !checking && state === "disconnected";
  const extensionDir =
    preparedDir || status.extensionDir || checkReport?.extensionDir || "";

  useEffect(() => {
    if (!dirOpened) return;
    const timer = window.setTimeout(() => setDirOpened(false), 2200);
    return () => window.clearTimeout(timer);
  }, [dirOpened]);

  useEffect(() => {
    if (!extensionEnabled && !connected && !connecting) {
      setFallbackOpen(true);
    }
  }, [extensionEnabled, connected, connecting]);

  useEffect(() => {
    if (error && (error.action === "connect" || error.action === "poll")) {
      setFallbackOpen(true);
    }
  }, [error]);

  // Keep debugging socket URLs out of error messages, including timeouts.
  function failureMessage({ reason }: Failure) {
    if (!reason || reason.includes(DEBUG_PAGE)) return t("chromeUnavailable");
    if (/wss?:\/\/|WebSocket/i.test(reason)) return t("chromeUnconfirmed");
    if (/tab (closed|unavailable)/i.test(reason)) return t("chromeTabClosed");
    return reason;
  }

  const handleOpenExtensionDir = async () => {
    if (openingDir) return;
    setOpeningDir(true);
    try {
      const dir = await prepareChromeExtensionDir();
      setPreparedDir(dir);
      await revealInFileManager(dir);
      setDirOpened(true);
      pushToast(t("chromeExtensionDirOpened", { dir }), "info");
      void refresh();
      void runExtensionCheck({ manual: false });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      pushToast(t("chromeExtensionDirOpenFailed", { reason }), "error");
    } finally {
      setOpeningDir(false);
    }
  };

  const handleReconnectExtension = async () => {
    const next = await reconnectExtension();
    if (next && next.state === "disconnected") {
      pushToast(t("chromeReconnectWaitingToast"), "info");
    }
    // A change of connection already refreshes the report via useExtensionCheck.
    if (
      next &&
      next.state === status.state &&
      next.source === status.source &&
      next.extensionVersion === status.extensionVersion
    ) {
      void runExtensionCheck({ manual: false });
    }
  };

  const handleReconnectLost = () => {
    if (status.source === "remote_debugging") {
      void connect();
      return;
    }
    void handleReconnectExtension();
  };

  function sessionHint() {
    if (!enabled) return t("chromeDisabled");
    if (checking) return t("checking");
    if (connecting) return t("chromeWaiting");
    if (connected) return t(isExtension ? "chromeExtensionConnectedHint" : "chromeTemporary");
    if (lost) return t("chromeLostHint");
    if (!extensionEnabled) return t("chromeExtensionPausedHint");
    if (session.extensionPaused) return t("chromeCheckHintBridgePaused");
    switch (checkReport?.items.find((item) => item.id === "browser_install")?.code) {
      case "installed_enabled":
        return t("chromeCheckHintLiveInstalledNotConnected");
      case "installed_disabled":
        return t("chromeCheckCodeInstallDisabled");
      case "unregistered_id":
        return t("chromeCheckCodeInstallUnregisteredId");
      default:
        return t("chromeExtensionIntro");
    }
  }

  const connectedBadgeLabel = isExtension
    ? status.extensionVersion
      ? t("chromeConnectedExtension", { version: status.extensionVersion })
      : t("chromeConnectedExtensionNoVersion")
    : t("chromeConnectedRemote");

  return (
    <section className="current-chrome" aria-label={t("chromeSession")}>
      <div className="chrome-header">
        <div className="chrome-info" role="status">
          {connected && (
            <div className="browser-doctor-top">
              <span className="badge badge-ok">{connectedBadgeLabel}</span>
            </div>
          )}
          <p className="mcp-card-subtitle">{sessionHint()}</p>
        </div>

        <div className="chrome-actions">
          {enabled && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={checkRunning}
              onClick={() => void runExtensionCheck({ manual: true })}
            >
              {checkRunning ? (
                <Loader2 size={13} className="spin" />
              ) : (
                <Stethoscope size={13} />
              )}
              <span>
                {checkRunning
                  ? t("chromeCheckingExtension")
                  : t("chromeCheckExtension")}
              </span>
            </button>
          )}
          {disconnected && extensionEnabled && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={!!busy}
              onClick={() => void handleReconnectExtension()}
            >
              <RefreshCw
                size={13}
                className={busy === "reconnect" ? "spin" : ""}
              />
              <span>{t("chromeReconnectExtension")}</span>
            </button>
          )}
          {lost && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!enabled || !!busy}
              onClick={handleReconnectLost}
            >
              <RefreshCw
                size={13}
                className={busy === "reconnect" || busy === "connect" ? "spin" : ""}
              />
              <span>{t("chromeReconnect")}</span>
            </button>
          )}
          {(connected || connecting || lost) && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy === "disconnect"}
              onClick={() => void disconnect()}
            >
              <Link2Off size={13} />
              <span>
                {t(
                  connecting
                    ? "cancel"
                    : connected && isExtension
                      ? "chromePauseConnection"
                      : "chromeDisconnect"
                )}
              </span>
            </button>
          )}
        </div>
      </div>

      {connected && <ChromeTabs session={session} />}

      {lost && (
        <div className="chrome-lost-banner" role="alert">
          <AlertTriangle size={15} />
          <span>{t("chromeLostBanner")}</span>
        </div>
      )}

      {enabled && error && (
        <div className="chrome-warning" role="alert">
          <AlertTriangle size={13} />
          <span>{failureMessage(error)}</span>
        </div>
      )}

      {enabled && !checking && (
        <ChromeExtensionCheckPanel
          report={checkReport}
          checking={checkRunning}
          error={checkError}
          expanded={checkExpanded}
          onToggleExpanded={() => setCheckExpanded((open) => !open)}
        />
      )}

      {disconnected && (
        <>
          <div className="chrome-fallback-disclosure">
            <button
              type="button"
              className="chrome-fallback-toggle"
              aria-expanded={guideOpen}
              onClick={() => setGuideOpen((open) => !open)}
            >
              {guideOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span>{t("chromeInstallGuide")}</span>
            </button>

            {guideOpen && (
              <div className="chrome-extension-panel">
                <div className="chrome-ext-status-row">
                  <div className="chrome-ext-title">
                    <Puzzle size={14} />
                    <span>{t("chromeExtPanelTitle")}</span>
                  </div>
                  {status.nativeHostInstalled && (
                    <span className="badge badge-ok">
                      <CheckCircle2 size={11} />
                      <span>{t("chromeNativeHostReady")}</span>
                    </span>
                  )}
                  {!extensionEnabled && (
                    <span className="badge badge-warn">
                      {t("chromeExtDisabledBadge")}
                    </span>
                  )}
                </div>

                {extensionDir && (
                  <div className="chrome-ext-dir-row">
                    <span className="chrome-ext-dir-label">
                      {t("chromeExtDirLabel")}
                    </span>
                    <CopySnippet text={extensionDir} compact />
                  </div>
                )}

                <div className="chrome-ext-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={openingDir}
                    onClick={() => void handleOpenExtensionDir()}
                  >
                    {openingDir ? (
                      <Loader2 size={13} className="spin" />
                    ) : dirOpened ? (
                      <Check size={13} />
                    ) : (
                      <FolderOpen size={13} />
                    )}
                    <span>{t("chromeOpenExtensionDir")}</span>
                  </button>
                </div>

                <ol className="chrome-ext-step-list">
                  <li className="chrome-ext-step">
                    <span className="chrome-ext-step-num">1</span>
                    <span className="chrome-ext-step-body">
                      <span>{t("chromeExtStep1Prefix")}</span>{" "}
                      <CopySnippet text={EXTENSIONS_PAGE} compact />{" "}
                      <span>{t("chromeExtStep1Suffix")}</span>
                    </span>
                  </li>
                  <li className="chrome-ext-step">
                    <span className="chrome-ext-step-num">2</span>
                    <span className="chrome-ext-step-body">{t("chromeExtStep2")}</span>
                  </li>
                  <li className="chrome-ext-step">
                    <span className="chrome-ext-step-num">3</span>
                    <span className="chrome-ext-step-body">{t("chromeExtStep3")}</span>
                  </li>
                </ol>
              </div>
            )}
          </div>

          <div className="chrome-fallback-disclosure">
            <button
              type="button"
              className="chrome-fallback-toggle"
              aria-expanded={fallbackOpen}
              onClick={() => setFallbackOpen((open) => !open)}
            >
              {fallbackOpen ? (
                <ChevronDown size={13} />
              ) : (
                <ChevronRight size={13} />
              )}
              <span>{t("chromeFallbackToggle")}</span>
            </button>

            {fallbackOpen && (
              <div className="chrome-fallback-body">
                <ChromeSetup />
                <div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!enabled || !!busy}
                    onClick={() => void connect()}
                  >
                    <Link2 size={13} />
                    <span>{t("chromeConnectRemote")}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {lost && status.source === "remote_debugging" && <ChromeSetup />}
    </section>
  );
}
