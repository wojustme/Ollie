import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Chrome,
  Copy,
  Link2,
  Link2Off,
  Loader2,
  PanelTop,
  RefreshCw,
} from "lucide-react";
import { Select } from "../components/Select";
import { useI18n } from "../i18n";
import {
  connectCurrentChrome,
  currentChromeStatus,
  disconnectCurrentChrome,
  selectChromeTab,
} from "../ipc/commands";
import type { CurrentChromeStatus } from "../ipc/types";

const DEBUG_PAGE = "chrome://inspect/#remote-debugging";
const IDLE: CurrentChromeStatus = { state: "disconnected", tabs: [], selectedTargetId: null };
type Action = "load" | "poll" | "refresh" | "connect" | "disconnect" | "select";
type Failure = { action: Action; reason: string };

export function useCurrentChrome(active: boolean) {
  const [status, setStatus] = useState(IDLE);
  const [busy, setBusy] = useState<Action | null>("load");
  const [error, setError] = useState<Failure | null>(null);
  const generation = useRef(0);
  const pending = useRef<Action | null>(null);

  const run = useCallback(async (
    action: Action,
    command: () => Promise<CurrentChromeStatus>
  ) => {
    // Cancelling supersedes a pending approval. User actions also take priority
    // over background checks, which must never overwrite a newer tab choice.
    const supersedes = action === "disconnect" || (pending.current === "poll" && action !== "poll");
    if (!active || (pending.current && !supersedes)) return;

    const id = ++generation.current;
    pending.current = action;
    if (action !== "poll") {
      setError(null);
      setBusy(action);
    }
    try {
      const next = await command();
      if (id !== generation.current) return;
      setStatus(next);
      if (action === "poll") {
        // Approval can end while this pane is unmounted, leaving no original
        // connect call here to report that Chrome declined the connection.
        if (next.state === "disconnected") setError({ action, reason: "" });
        else setError((previous) => previous?.action === "poll" ? null : previous);
      }
    } catch (err) {
      if (id === generation.current) {
        setError({ action, reason: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      if (id === generation.current) {
        pending.current = null;
        setBusy(null);
      }
    }
  }, [active]);

  useEffect(() => {
    if (!active) {
      setStatus(IDLE);
      setError(null);
      setBusy("load");
      return;
    }
    void run("load", currentChromeStatus);
    return () => {
      // The session belongs to Ollie and survives switching panes. Disabling
      // Browser-Use releases the connection when the backend saves settings.
      generation.current++;
      pending.current = null;
    };
  }, [active, run]);

  useEffect(() => {
    if (!active || (status.state !== "connecting" && status.state !== "connected")) return;
    const sync = () => {
      if (!document.hidden) void run("poll", currentChromeStatus);
    };
    const timer = window.setInterval(sync, status.state === "connecting" ? 1000 : 5000);
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    return () => {
      window.clearInterval(timer);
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
    disconnect: () => run("disconnect", disconnectCurrentChrome),
    refresh: () => run("refresh", currentChromeStatus),
    select: (id: string) => run("select", () => selectChromeTab(id)),
  };
}

function ChromeSetup() {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const address = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(DEBUG_PAGE);
      setCopied(true);
    } catch {
      if (address.current) window.getSelection()?.selectAllChildren(address.current);
    }
  };

  return (
    <div className="chrome-setup">
      <span>{t("chromeSetup")}</span>
      <div className="chrome-address">
        <code ref={address} className="mono">{DEBUG_PAGE}</code>
        <button type="button" className="btn btn-xs" onClick={() => void copy()}>
          {copied ? <Check size={12} /> : <Copy size={12} />}
          {copied ? t("copied") : t("copyCode")}
        </button>
      </div>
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
  const options = status.tabs.map(({ targetId, title, url }) => ({
    value: targetId,
    label: title.trim() || t("chromeUntitled"),
    description: tabHost(url),
  }));
  const missing = status.selectedTargetId && !options.some((o) => o.value === status.selectedTargetId);

  return (
    <div className="field-group">
      <span className="field-label">{t("chromeStartingTab")}</span>
      <div className="chrome-picker">
        <Select
          value={status.selectedTargetId ?? ""}
          options={options}
          ariaLabel={t("chromeStartingTab")}
          disabled={!!busy || !options.length}
          prefix={<PanelTop size={14} />}
          onChange={(id) => void select(id)}
          renderValue={(option) => (
            <>
              <span className="ui-select-label">
                {option?.label ?? t(options.length ? "chromeChooseTab" : "chromeNoTabs")}
              </span>
              {option?.description && (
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
          {t("chromeRefreshTabs")}
        </button>
      </div>
      {missing && <span className="chrome-warning" role="status">{t("chromeTabClosed")}</span>}
      <span className="field-hint">{t(options.length ? "chromeTabHint" : "chromeOpenTab")}</span>
    </div>
  );
}

export function CurrentChrome({ enabled, session }: { enabled: boolean; session: Session }) {
  const { t } = useI18n();
  const { state, busy, error, connect, disconnect } = session;
  const checking = enabled && busy === "load";
  const connecting = enabled && state === "connecting";
  const connected = enabled && state === "connected";
  const lost = enabled && state === "lost";
  const descriptions = {
    disconnected: "chromeIntro",
    connecting: "chromeWaiting",
    connected: "chromeTemporary",
    lost: "chromeLostHint",
  } as const;
  // Keep debugging socket URLs out of error messages, including timeouts.
  function failureMessage({ reason }: Failure) {
    if (!reason || reason.includes(DEBUG_PAGE)) return t("chromeUnavailable");
    if (/wss?:\/\/|WebSocket/i.test(reason)) return t("chromeUnconfirmed");
    if (/tab (closed|unavailable)/i.test(reason)) return t("chromeTabClosed");
    return reason;
  }

  return (
    <section className="current-chrome" aria-label={t("chromeSession")}>
      <div className="chrome-header">
        <div className="chrome-info" role="status">
          <div className="browser-doctor-top">
            {checking || connecting ? <Loader2 className="spin" size={15} /> : <Chrome size={16} />}
            <span className="browser-doctor-name">{t("chromeSession")}</span>
            {connected && <span className="badge badge-ok">{t("chromeConnected")}</span>}
            {lost && <span className="badge badge-warn">{t("chromeLost")}</span>}
          </div>
          <p className="mcp-card-subtitle">
            {t(!enabled ? "chromeDisabled" : checking ? "checking" : descriptions[state])}
          </p>
        </div>
        <div className="chrome-actions">
          {(connected || connecting || lost) && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy === "disconnect"}
              onClick={() => void disconnect()}
            >
              <Link2Off size={13} />
              {t(connecting ? "cancel" : "chromeDisconnect")}
            </button>
          )}
          {!connecting && !connected && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!enabled || !!busy}
              onClick={() => void connect()}
            >
              <Link2 size={14} />
              {t(lost || (enabled && error) ? "chromeReconnect" : "chromeConnect")}
            </button>
          )}
        </div>
      </div>

      {connected && <ChromeTabs session={session} />}
      {enabled && error && (
        <div className="chrome-warning" role="alert">
          <AlertTriangle size={13} />
          {failureMessage(error)}
        </div>
      )}
      {enabled && !connecting && !connected && (error || lost) && <ChromeSetup />}
    </section>
  );
}
