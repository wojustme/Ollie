import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AppWindow,
  Check,
  ChevronDown,
  Globe,
  Loader2,
  Lock,
  Monitor,
  PauseCircle,
  RefreshCw,
  Settings2,
  Shield,
  Square,
} from "lucide-react";
import { useI18n } from "../i18n";
import * as cmd from "../ipc/commands";
import {
  DEFAULT_THREAD_COMPUTER_SCOPE,
  normalizeComputerUseSettings,
} from "../ipc/computer";
import { isDraftThreadId, pushToast, storeActions, useStoreSelector } from "../ipc/store";
import type { DesktopWindowInfo, ThreadComputerScope } from "../ipc/types";

interface ComputerScopePillProps {
  threadId: string;
}

export const ComputerScopePill: React.FC<ComputerScopePillProps> = React.memo(
  ({ threadId }) => {
    const { t } = useI18n();
    const savedScope = useStoreSelector((s) => s.threadComputerScopes[threadId]);
    const scope = savedScope ?? DEFAULT_THREAD_COMPUTER_SCOPE;
    const loadingScope = !savedScope && !isDraftThreadId(threadId);
    const materializing = useStoreSelector((s) =>
      isDraftThreadId(threadId) && Boolean(s.preparingThreads[threadId])
    );
    const controlStatus = useStoreSelector((s) => s.computerControlStatus);
    const settings = useStoreSelector((s) => s.settings);
    const computerUse = useMemo(
      () => normalizeComputerUseSettings(settings?.computerUse),
      [settings?.computerUse]
    );
    const activeDriver = computerUse.driver;

    const [open, setOpen] = useState(false);
    const [windows, setWindows] = useState<DesktopWindowInfo[]>([]);
    const [loadingWindows, setLoadingWindows] = useState(false);
    const [windowsError, setWindowsError] = useState<string | null>(null);
    const [stopping, setStopping] = useState(false);
    const [saving, setSaving] = useState(false);
    const [failedLookup, setFailedLookup] = useState<string | null>(null);

    const rootRef = useRef<HTMLDivElement>(null);
    const buttonRef = useRef<HTMLButtonElement>(null);
    const fetchSeqRef = useRef(0);
    const popoverId = useId();

    const isControllingThisThread = Boolean(
      controlStatus?.active && controlStatus.threadId === threadId
    );

    // Fetch saved scope when mounting/switching to a real persisted thread
    const lookupScope = useCallback(async () => {
      if (!threadId || isDraftThreadId(threadId)) return;
      setFailedLookup(null);
      if (!(await storeActions.fetchThreadComputerScope(threadId))) setFailedLookup(threadId);
    }, [threadId]);
    useEffect(() => { void lookupScope(); }, [lookupScope]);

    const refreshWindows = useCallback(async () => {
      const seq = ++fetchSeqRef.current;
      setLoadingWindows(true);
      setWindowsError(null);
      try {
        const list = await cmd.listDesktopWindows();
        if (seq !== fetchSeqRef.current) return;
        setWindows(list);
      } catch (err) {
        if (seq !== fetchSeqRef.current) return;
        setWindows([]);
        setWindowsError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === fetchSeqRef.current) {
          setLoadingWindows(false);
        }
      }
    }, []);

    useEffect(() => {
      if (!open) return;
      void refreshWindows();
    }, [open, refreshWindows]);

    const dismiss = useCallback(() => {
      setOpen(false);
      buttonRef.current?.focus({ preventScroll: true });
    }, []);

    useEffect(() => {
      if (!open) return;
      const onOutside = (ev: Event) => {
        const target = ev.target;
        if (!(target instanceof Element) || rootRef.current?.contains(target)) {
          return;
        }
        setOpen(false);
      };
      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === "Escape" && !ev.defaultPrevented && !ev.isComposing) {
          ev.preventDefault();
          dismiss();
        }
      };
      document.addEventListener("pointerdown", onOutside, true);
      document.addEventListener("focusin", onOutside, true);
      document.addEventListener("keydown", onKeyDown);
      return () => {
        document.removeEventListener("pointerdown", onOutside, true);
        document.removeEventListener("focusin", onOutside, true);
        document.removeEventListener("keydown", onKeyDown);
      };
    }, [open, dismiss]);

    const handleSelectDriver = async (driver: "auto" | "native") => {
      if (saving || controlStatus?.active || activeDriver === driver) return;
      setSaving(true);
      try {
        await storeActions.updateSettings({
          computerUse: { ...computerUse, driver },
        });
        pushToast(
          t("computerDriverSwitchedToast", {
            driver:
              driver === "native"
                ? t("computerDriverNative")
                : t("computerDriverAuto"),
          }),
          "info"
        );
      } catch (err) {
        pushToast(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setSaving(false);
      }
    };

    const handleSelectScope = async (next: ThreadComputerScope) => {
      if (saving || materializing) return;
      setSaving(true);
      try {
        if (await storeActions.setThreadComputerScope(threadId, next)) {
          setOpen(false);
        } else {
          void refreshWindows();
        }
      } finally {
        setSaving(false);
      }
    };

    const handleEmergencyStop = async (ev: React.MouseEvent) => {
      ev.stopPropagation();
      ev.preventDefault();
      if (stopping) return;
      setStopping(true);
      try {
        await storeActions.emergencyStopComputer();
      } finally {
        setStopping(false);
      }
    };

    const { visibleWindows, blockedCount } = useMemo(() => {
      const visible: DesktopWindowInfo[] = [];
      let blocked = 0;
      for (const win of windows) {
        if (win.blockedReason) {
          blocked += 1;
        } else {
          visible.push(win);
        }
      }
      return { visibleWindows: visible, blockedCount: blocked };
    }, [windows]);

    const pillLabel = useMemo(() => {
      if (loadingScope) return t(failedLookup === threadId ? "computerScopeRetry" : "computerScopeChecking");
      if (isControllingThisThread) {
        const target =
          controlStatus?.targetApp ||
          controlStatus?.targetWindowTitle ||
          t("computerDesktopFallback");
        return t("computerScopeControllingShort", { target });
      }
      switch (scope.mode) {
        case "paused":
          return t("computerScopePaused");
        case "locked_window":
          return t("computerScopeLockedShort", { target: scope.appName });
        case "locked_app":
          return t("computerScopeLockedShort", { target: scope.appName });
        default:
          return t("computerScopeFullDesktop");
      }
    }, [isControllingThisThread, controlStatus, scope, t, loadingScope, failedLookup, threadId]);

    const pillTitle = useMemo(() => {
      if (isControllingThisThread && controlStatus?.targetWindowTitle) {
        return `${pillLabel} · ${controlStatus.targetWindowTitle}`;
      }
      if (scope.mode === "locked_window" && scope.title) {
        return `${scope.appName} — ${scope.title}`;
      }
      return `${t("computerScopeTitle")}: ${pillLabel}`;
    }, [isControllingThisThread, controlStatus, pillLabel, scope, t]);

    const toneClass = isControllingThisThread
      ? "is-controlling"
      : scope.mode === "paused"
        ? "is-paused"
        : scope.mode === "locked_window" || scope.mode === "locked_app"
          ? "is-locked"
          : "is-desktop";

    const pillIcon = isControllingThisThread ? (
      <span className="computer-pill-live-dot" aria-hidden="true" />
    ) : scope.mode === "paused" ? (
      <PauseCircle size={13} />
    ) : scope.mode === "locked_window" || scope.mode === "locked_app" ? (
      <Lock size={12.5} />
    ) : (
      <Monitor size={13} />
    );

    return (
      <div className="composer-anchor computer-scope-anchor" ref={rootRef}>
        <div className={`computer-scope-pill-group ${toneClass}`}>
          <button
            ref={buttonRef}
            type="button"
            className="computer-scope-trigger"
            title={pillTitle}
            aria-label={pillTitle}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={open ? popoverId : undefined}
            disabled={(loadingScope && failedLookup !== threadId) || saving || materializing}
            onClick={() => loadingScope ? void lookupScope() : setOpen((v) => !v)}
          >
            <span className="computer-scope-icon" aria-hidden="true">
              {pillIcon}
            </span>
            <span className="computer-scope-label">{pillLabel}</span>
            <ChevronDown size={11.5} className="compose-chevron" />
          </button>

          {isControllingThisThread && (
            <button
              type="button"
              className="computer-scope-stop-btn"
              disabled={stopping}
              title={t("computerScopeStopNow")}
              aria-label={t("computerScopeStopNow")}
              onClick={(ev) => void handleEmergencyStop(ev)}
            >
              <Square size={10} fill="currentColor" />
              <span>{t("stop")}</span>
            </button>
          )}
        </div>

        {open && (
          <div
            id={popoverId}
            role="dialog"
            aria-label={t("computerScopeTitle")}
            className="composer-popover align-right computer-scope-popover"
          >
            <div className="computer-scope-pop-head">
              <div className="computer-scope-pop-titles">
                <strong className="computer-scope-pop-title">
                  {t("computerScopeTitle")}
                </strong>
                <span className="computer-scope-pop-sub">
                  {t("computerScopeSubtitle")}
                </span>
              </div>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title={t("computerScopeRefreshWindows")}
                aria-label={t("computerScopeRefreshWindows")}
                disabled={loadingWindows}
                onClick={() => void refreshWindows()}
              >
                <RefreshCw
                  size={12.5}
                  className={loadingWindows ? "spin" : ""}
                />
              </button>
            </div>

            {/* Driver Switcher */}
            <div className="computer-scope-driver-bar">
              <span className="computer-scope-driver-label">
                {t("computerScopeDriverHeader")}
              </span>
              <div className="computer-scope-driver-seg" role="group" aria-label={t("computerDriverLabel")}>
                <button
                  type="button"
                  className={`computer-scope-driver-btn${activeDriver === "auto" ? " is-active" : ""}`}
                  disabled={saving || Boolean(controlStatus?.active)}
                  title={t("computerDriverHint")}
                  onClick={() => void handleSelectDriver("auto")}
                >
                  Cua
                </button>
                <button
                  type="button"
                  className={`computer-scope-driver-btn${activeDriver === "native" ? " is-active" : ""}`}
                  disabled={saving || Boolean(controlStatus?.active)}
                  title={t("computerDriverNativeDesc")}
                  onClick={() => void handleSelectDriver("native")}
                >
                  Native
                </button>
              </div>
            </div>

            {/* Core Scope Modes */}
            <div className="computer-scope-modes">
              <button
                type="button"
                className={`computer-scope-option${
                  scope.mode === "full_desktop" ? " is-selected" : ""
                }`}
                onClick={() => void handleSelectScope({ mode: "full_desktop" })}
              >
                <Globe size={14} className="computer-scope-opt-icon" />
                <div className="computer-scope-opt-copy">
                  <span className="computer-scope-opt-name">
                    {t("computerScopeFullDesktop")}
                  </span>
                  <span className="computer-scope-opt-desc">
                    {t("computerScopeFullDesktopDesc")}
                  </span>
                </div>
                {scope.mode === "full_desktop" && (
                  <Check size={13.5} className="computer-scope-opt-check" />
                )}
              </button>

              <button
                type="button"
                className={`computer-scope-option${
                  scope.mode === "paused" ? " is-selected" : ""
                }`}
                onClick={() => void handleSelectScope({ mode: "paused" })}
              >
                <PauseCircle size={14} className="computer-scope-opt-icon" />
                <div className="computer-scope-opt-copy">
                  <span className="computer-scope-opt-name">
                    {t("computerScopePaused")}
                  </span>
                  <span className="computer-scope-opt-desc">
                    {t("computerScopePausedDesc")}
                  </span>
                </div>
                {scope.mode === "paused" && (
                  <Check size={13.5} className="computer-scope-opt-check" />
                )}
              </button>
            </div>

            {/* Running Windows List */}
            <div className="computer-scope-section-label">
              <span>{t("computerScopeWindowsHeader")}</span>
              {!loadingWindows && (
                <span className="mono">{visibleWindows.length}</span>
              )}
            </div>

            <div className="computer-scope-window-list">
              {loadingWindows ? (
                <div className="computer-scope-empty">
                  <Loader2 size={13} className="spin" />
                  <span>{t("computerScopeLoadingWindows")}</span>
                </div>
              ) : windowsError ? (
                <div className="computer-scope-empty is-error">
                  {windowsError}
                </div>
              ) : visibleWindows.length === 0 ? (
                <div className="computer-scope-empty">
                  {t("computerScopeNoWindows")}
                </div>
              ) : (
                visibleWindows.map((win) => {
                  const isWindowLocked =
                    scope.mode === "locked_window" &&
                    scope.windowId === win.windowId && scope.pid === win.pid;
                  const isAppLocked =
                    scope.mode === "locked_app" &&
                    scope.appName.toLowerCase() === win.appName.toLowerCase();
                  return (
                    <div
                      key={win.windowId}
                      className={`computer-scope-win-row${
                        isWindowLocked || isAppLocked ? " is-selected" : ""
                      }`}
                    >
                      <button
                        type="button"
                        className="computer-scope-win-main"
                        onClick={() =>
                          void handleSelectScope({
                            mode: "locked_window",
                            windowId: win.windowId,
                            pid: win.pid,
                            appName: win.appName,
                            title: win.title,
                          })
                        }
                      >
                        <AppWindow
                          size={13.5}
                          className="computer-scope-opt-icon"
                        />
                        <div className="computer-scope-opt-copy">
                          <span className="computer-scope-opt-name">
                            {win.appName}
                            {win.isFocused && (
                              <span className="computer-scope-focused-dot" />
                            )}
                          </span>
                          <span
                            className="computer-scope-opt-desc"
                            title={win.title || t("computerScopeWindowUntitled")}
                          >
                            {win.title || t("computerScopeWindowUntitled")}
                          </span>
                        </div>
                        {isWindowLocked && (
                          <Check
                            size={13.5}
                            className="computer-scope-opt-check"
                          />
                        )}
                      </button>

                      <button
                        type="button"
                        className={`computer-scope-lock-app-btn${
                          isAppLocked ? " is-active" : ""
                        }`}
                        title={t("computerScopeLockAppTitle", {
                          app: win.appName,
                        })}
                        onClick={() =>
                          void handleSelectScope({
                            mode: "locked_app",
                            appName: win.appName,
                          })
                        }
                      >
                        {isAppLocked ? (
                          <Check size={11} />
                        ) : (
                          <Lock size={10.5} />
                        )}
                        <span>{t("computerScopeLockApp")}</span>
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <div className="computer-scope-pop-foot">
              <span className="computer-scope-foot-note">
                {blockedCount > 0 ? (
                  <>
                    <Shield size={11.5} />
                    <span>
                      {t("computerScopeHiddenBlocked", { count: blockedCount })}
                    </span>
                  </>
                ) : null}
              </span>
              <button
                type="button"
                className="config-link-btn"
                onClick={() => {
                  setOpen(false);
                  storeActions.openSettings("mcp");
                }}
              >
                <Settings2 size={11.5} />
                <span>{t("computerScopeOpenSettings")}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }
);
