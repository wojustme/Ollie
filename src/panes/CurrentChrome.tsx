import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Chrome,
  Copy,
  FolderOpen,
  Link2,
  Link2Off,
  Loader2,
  PanelTop,
  Puzzle,
  RefreshCw,
} from "lucide-react";
import { Select } from "../components/Select";
import { useI18n } from "../i18n";
import {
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
import type { CurrentChromeStatus } from "../ipc/types";

const EXTENSIONS_PAGE = "chrome://extensions";
const DEBUG_PAGE = "chrome://inspect/#remote-debugging";
const IDLE: CurrentChromeStatus = {
  state: "disconnected",
  tabs: [],
  selectedTargetId: null,
  source: null,
  extensionVersion: null,
};

type Action = "load" | "poll" | "refresh" | "connect" | "reconnect" | "disconnect" | "select";
type Failure = { action: Action; reason: string };

export function useCurrentChrome(active: boolean) {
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
  return {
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

export function CurrentChrome({
  enabled,
  extensionEnabled = true,
  session,
}: {
  enabled: boolean;
  extensionEnabled?: boolean;
  session: Session;
}) {
  const { t } = useI18n();
  const {
    status,
    state,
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

  const checking = enabled && busy === "load";
  const connecting = enabled && state === "connecting";
  const connected = enabled && state === "connected";
  const lost = enabled && state === "lost";
  const isExtension = status.source === "extension";
  const extensionDir = preparedDir || status.extensionDir || "";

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
  };

  const handleReconnectLost = () => {
    if (status.source === "remote_debugging") {
      void connect();
      return;
    }
    void handleReconnectExtension();
  };

  const subtitle = !enabled
    ? t("chromeDisabled")
    : checking
      ? t("checking")
      : connecting
        ? t("chromeWaiting")
        : connected
          ? t(isExtension ? "chromeExtensionConnectedHint" : "chromeTemporary")
          : lost
            ? t("chromeLostHint")
            : t(extensionEnabled ? "chromeExtensionIntro" : "chromeExtensionPausedHint");

  const connectedBadgeLabel = isExtension
    ? status.extensionVersion
      ? t("chromeConnectedExtension", { version: status.extensionVersion })
      : t("chromeConnectedExtensionNoVersion")
    : t("chromeConnectedRemote");

  return (
    <section className="current-chrome" aria-label={t("chromeSession")}>
      <div className="chrome-header">
        <div className="chrome-info" role="status">
          <div className="browser-doctor-top">
            {checking || connecting ? (
              <Loader2 className="spin" size={15} />
            ) : (
              <Chrome size={16} />
            )}
            <span className="browser-doctor-name">{t("chromeSession")}</span>
            {connected && (
              <span className="badge badge-ok">{connectedBadgeLabel}</span>
            )}
            {lost && <span className="badge badge-warn">{t("chromeLost")}</span>}
          </div>
          <p className="mcp-card-subtitle">{subtitle}</p>
        </div>

        <div className="chrome-actions">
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

      {enabled && !checking && !connecting && !connected && !lost && (
        <>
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
              <button
                type="button"
                className="btn btn-sm"
                disabled={!extensionEnabled || !!busy}
                onClick={() => void handleReconnectExtension()}
              >
                <RefreshCw
                  size={13}
                  className={busy === "reconnect" ? "spin" : ""}
                />
                <span>{t("chromeReconnectExtension")}</span>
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
