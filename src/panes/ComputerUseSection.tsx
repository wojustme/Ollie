import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FolderOpen,
  Keyboard,
  Monitor,
  MousePointerClick,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Square,
  Trash2,
} from "lucide-react";
import { useI18n } from "../i18n";
import * as cmd from "../ipc/commands";
import {
  COMPUTER_SCREENSHOT_DIMENSIONS,
  defaultEmergencyStopShortcut,
  formatByteSize,
  formatComputerShortcut,
  formatCustomBlockedApps,
  isMacPlatform,
  normalizeComputerUseSettings,
  parseCustomBlockedApps,
} from "../ipc/computer";
import { pushToast, storeActions, useStoreSelector } from "../ipc/store";
import type { ComputerPermissionKind } from "../ipc/types";
import { Select } from "../components/Select";
import { Switch } from "../components/Switch";

export const ComputerUseSection: React.FC = () => {
  const { t } = useI18n();
  const platform = useStoreSelector((s) => s.platform);
  const rawComputerUse = useStoreSelector((s) => s.settings.computerUse);
  const doctor = useStoreSelector((s) => s.computerDoctor);
  const doctorLoading = useStoreSelector((s) => s.computerDoctorLoading);
  const controlStatus = useStoreSelector((s) => s.computerControlStatus);

  const computerUse = useMemo(
    () => normalizeComputerUseSettings(rawComputerUse, platform),
    [rawComputerUse, platform]
  );

  const effectivePlatform = doctor?.platform || platform;
  const isMac = isMacPlatform(effectivePlatform);
  const isWindows = effectivePlatform === "windows";
  const defaultShortcut = defaultEmergencyStopShortcut(effectivePlatform);

  const serializedBlockedApps = formatCustomBlockedApps(
    computerUse.customBlockedApps
  );
  const [blockedAppsDraft, setBlockedAppsDraft] = useState(
    serializedBlockedApps
  );
  const [shortcutDraft, setShortcutDraft] = useState(
    computerUse.emergencyStopShortcut
  );
  const [requestingPerm, setRequestingPerm] =
    useState<ComputerPermissionKind | null>(null);
  const [clearingScreenshots, setClearingScreenshots] = useState(false);
  const [stoppingControl, setStoppingControl] = useState(false);

  const probedRef = useRef(false);

  useEffect(() => {
    if (!doctor && !doctorLoading && !probedRef.current) {
      probedRef.current = true;
      void storeActions.probeComputerDoctor();
    }
  }, [doctor, doctorLoading]);

  useEffect(() => {
    setBlockedAppsDraft(serializedBlockedApps);
  }, [serializedBlockedApps]);

  useEffect(() => {
    setShortcutDraft(computerUse.emergencyStopShortcut);
  }, [computerUse.emergencyStopShortcut]);

  const blockedAppsDirty =
    blockedAppsDraft.trim() !== serializedBlockedApps.trim();
  const shortcutDirty =
    shortcutDraft.trim() !== computerUse.emergencyStopShortcut.trim();

  const updateComputerUse = async (
    patch: Partial<typeof computerUse>,
    toastKey?:
      | "computerUseEnabledToast"
      | "computerUseDisabledToast"
      | "computerSettingsSavedToast"
  ) => {
    await storeActions.updateSettings({
      computerUse: {
        ...computerUse,
        ...patch,
      },
    });
    if (toastKey) {
      pushToast(t(toastKey), "info");
    }
  };

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    await updateComputerUse(
      { enabled: nextEnabled },
      nextEnabled ? "computerUseEnabledToast" : "computerUseDisabledToast"
    );
    if (nextEnabled) {
      void storeActions.probeComputerDoctor();
    }
  };

  const handleRequestPermission = async (kind: ComputerPermissionKind) => {
    if (requestingPerm) return;
    setRequestingPerm(kind);
    try {
      await storeActions.requestComputerPermission(kind);
    } finally {
      setRequestingPerm(null);
    }
  };

  const handleSaveBlockedApps = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const parsed = parseCustomBlockedApps(blockedAppsDraft);
    await updateComputerUse(
      { customBlockedApps: parsed },
      "computerSettingsSavedToast"
    );
  };

  const handleSaveShortcut = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const nextShortcut = shortcutDraft.trim() || defaultShortcut;
    setShortcutDraft(nextShortcut);
    await updateComputerUse(
      { emergencyStopShortcut: nextShortcut },
      "computerSettingsSavedToast"
    );
    void storeActions.probeComputerDoctor();
  };

  const handleApplyShortcutPreset = async (preset: string) => {
    setShortcutDraft(preset);
    await updateComputerUse(
      { emergencyStopShortcut: preset },
      "computerSettingsSavedToast"
    );
    void storeActions.probeComputerDoctor();
  };

  const handleClearScreenshots = async () => {
    if (clearingScreenshots) return;
    setClearingScreenshots(true);
    try {
      await storeActions.clearComputerScreenshots();
    } finally {
      setClearingScreenshots(false);
    }
  };

  const handleEmergencyStop = async () => {
    if (stoppingControl) return;
    setStoppingControl(true);
    try {
      await storeActions.emergencyStopComputer();
    } finally {
      setStoppingControl(false);
    }
  };

  const handleOpenScreenshotsDir = async () => {
    const dir = doctor?.screenshotsDir;
    if (!dir) return;
    try {
      await cmd.revealInFileManager(dir);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const resolutionOptions = useMemo(
    () =>
      COMPUTER_SCREENSHOT_DIMENSIONS.map((dim) => ({
        value: String(dim),
        label:
          dim === 1024
            ? t("computerResolution1024")
            : dim === 1568
              ? t("computerResolution1568")
              : t("computerResolution1280"),
      })),
    [t]
  );

  const shortcutPresets = useMemo(
    () =>
      isMac
        ? [
            "CommandOrControl+Shift+Escape",
            "Alt+Shift+Escape",
            "CommandOrControl+Alt+Escape",
          ]
        : [
            "Alt+Shift+Escape",
            "CommandOrControl+Alt+Escape",
            "CommandOrControl+Shift+F12",
          ],
    [isMac]
  );

  const doctorPermissionsOk = Boolean(
    doctor?.supported &&
      (!isMac || (doctor.screenRecordingGranted && doctor.accessibilityGranted))
  );

  const doctorTone = !doctor
    ? "neutral"
    : !doctor.supported || doctor.error
      ? "warn"
      : doctorPermissionsOk
        ? "ok"
        : "warn";

  const activeTargetLabel =
    controlStatus?.targetApp ||
    controlStatus?.targetWindowTitle ||
    t("computerDesktopFallback");

  return (
    <div className="agents-detail-card mcp-section-card computer-section-card">
      {/* Header & Master Toggle */}
      <div className="mcp-card-header">
        <div className="mcp-card-identity">
          <div className="mcp-icon-box">
            <MousePointerClick size={18} />
          </div>
          <div className="mcp-card-titles">
            <div className="mcp-card-title-row">
              <h3 className="mcp-card-title">{t("computerUseTitle")}</h3>
              <span className="badge badge-accent mono">
                {t("computerUseBuiltinBadge")}
              </span>
              {controlStatus?.active ? (
                <span className="badge badge-running">
                  <span className="status-dot running" />
                  <span>{activeTargetLabel}</span>
                </span>
              ) : !computerUse.enabled ? (
                <span className="badge badge-neutral">{t("disabled")}</span>
              ) : null}
            </div>
            <p className="mcp-card-subtitle">{t("computerUseSubtitle")}</p>
          </div>
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={computerUse.enabled}
          aria-label={t("computerUseTitle")}
          title={computerUse.enabled ? t("enabled") : t("disabled")}
          className={`ui-switch${computerUse.enabled ? " checked" : ""}`}
          onClick={() => void handleToggleEnabled(!computerUse.enabled)}
        >
          <span className="ui-switch-thumb" />
        </button>
      </div>

      {/* Live Control Active Banner */}
      {controlStatus?.active && (
        <div className="computer-active-banner" role="status">
          <div className="computer-active-banner-copy">
            <span className="computer-pulse-dot" aria-hidden="true" />
            <span>
              {t("computerActiveControlBanner", { target: activeTargetLabel })}
            </span>
          </div>
          <button
            type="button"
            className="btn btn-danger btn-xs"
            disabled={stoppingControl}
            onClick={() => void handleEmergencyStop()}
          >
            <Square size={11} fill="currentColor" />
            <span>{t("computerEmergencyStopBtn")}</span>
          </button>
        </div>
      )}

      {/* Computer Doctor Card */}
      <div className={`browser-doctor-banner computer-doctor-card ${doctorTone}`}>
        <div className="computer-doctor-top-row">
          <div className="browser-doctor-top">
            {doctorLoading && !doctor ? (
              <>
                <RefreshCw size={14} className="spin" />
                <span className="browser-doctor-name">
                  {t("computerDoctorChecking")}
                </span>
              </>
            ) : doctor?.supported ? (
              <>
                {doctorPermissionsOk && !doctor.error ? (
                  <CheckCircle2
                    size={15}
                    style={{ color: "var(--status-ok)", flexShrink: 0 }}
                  />
                ) : (
                  <AlertTriangle
                    size={15}
                    style={{ color: "var(--status-warn)", flexShrink: 0 }}
                  />
                )}
                <span className="browser-doctor-name">
                  {t("computerDoctorTitle")}
                </span>
                <span
                  className={`badge ${
                    doctorPermissionsOk && !doctor.error
                      ? "badge-ok"
                      : "badge-warn"
                  }`}
                >
                  {doctorPermissionsOk && !doctor.error
                    ? t("computerDoctorReady")
                    : t("computerDoctorPermissionsNeeded")}
                </span>
                <span
                  className={`badge ${
                    doctor.shortcutRegistered ? "badge-neutral" : "badge-warn"
                  } mono`}
                  title={`${
                    doctor.shortcutRegistered
                      ? t("computerShortcutRegistered")
                      : t("computerShortcutNotRegistered")
                  } (${doctor.emergencyStopShortcut})`}
                >
                  <Keyboard size={11} />
                  <span>
                    {formatComputerShortcut(
                      doctor.emergencyStopShortcut ||
                        computerUse.emergencyStopShortcut,
                      isMac
                    )}
                  </span>
                </span>
              </>
            ) : (
              <>
                <AlertTriangle
                  size={15}
                  style={{ color: "var(--status-warn)", flexShrink: 0 }}
                />
                <span className="browser-doctor-name">
                  {t("computerDoctorTitle")}
                </span>
              </>
            )}
          </div>

          <button
            type="button"
            className="btn btn-sm"
            disabled={doctorLoading}
            onClick={() => void storeActions.probeComputerDoctor()}
          >
            <RefreshCw size={12} className={doctorLoading ? "spin" : ""} />
            <span>{t("computerDoctorRefresh")}</span>
          </button>
        </div>

        {doctor && !doctor.supported && (
          <div className="field-hint">
            {t("computerDoctorUnsupported", { platform: doctor.platform })}
          </div>
        )}

        {/* macOS TCC Permissions */}
        {doctor?.supported && isMac && (
          <div className="computer-perm-grid">
            <div
              className={`computer-perm-row ${
                doctor.screenRecordingGranted ? "is-ok" : "is-warn"
              }`}
            >
              <div className="computer-perm-info">
                {doctor.screenRecordingGranted ? (
                  <CheckCircle2
                    size={14}
                    style={{ color: "var(--status-ok)", flexShrink: 0 }}
                  />
                ) : (
                  <AlertTriangle
                    size={14}
                    style={{ color: "var(--status-warn)", flexShrink: 0 }}
                  />
                )}
                <span className="computer-perm-label">
                  {t("computerPermScreenRecording")}
                </span>
                <span
                  className={`badge ${
                    doctor.screenRecordingGranted ? "badge-ok" : "badge-warn"
                  }`}
                >
                  {doctor.screenRecordingGranted
                    ? t("computerPermGranted")
                    : t("computerPermMissing")}
                </span>
              </div>
              {!doctor.screenRecordingGranted && (
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={doctorLoading || requestingPerm !== null}
                  onClick={() => void handleRequestPermission("screen_recording")}
                >
                  {t("computerPermRequest")}
                </button>
              )}
            </div>

            <div
              className={`computer-perm-row ${
                doctor.accessibilityGranted ? "is-ok" : "is-warn"
              }`}
            >
              <div className="computer-perm-info">
                {doctor.accessibilityGranted ? (
                  <CheckCircle2
                    size={14}
                    style={{ color: "var(--status-ok)", flexShrink: 0 }}
                  />
                ) : (
                  <AlertTriangle
                    size={14}
                    style={{ color: "var(--status-warn)", flexShrink: 0 }}
                  />
                )}
                <span className="computer-perm-label">
                  {t("computerPermAccessibility")}
                </span>
                <span
                  className={`badge ${
                    doctor.accessibilityGranted ? "badge-ok" : "badge-warn"
                  }`}
                >
                  {doctor.accessibilityGranted
                    ? t("computerPermGranted")
                    : t("computerPermMissing")}
                </span>
              </div>
              {!doctor.accessibilityGranted && (
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={doctorLoading || requestingPerm !== null}
                  onClick={() => void handleRequestPermission("accessibility")}
                >
                  {t("computerPermRequest")}
                </button>
              )}
            </div>
          </div>
        )}

        {/* macOS Restart Hint after granting Screen Recording */}
        {doctor?.supported && isMac && doctor.needsRestartAfterGrant && (
          <div className="computer-restart-hint" role="status">
            <AlertTriangle size={13.5} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>{t("computerRestartAfterGrantHint")}</span>
          </div>
        )}

        {/* Windows DPI & UIPI Info */}
        {doctor?.supported && isWindows && (
          <div className="computer-win-info">
            <ShieldCheck
              size={14}
              style={{ color: "var(--accent)", flexShrink: 0, marginTop: 2 }}
            />
            <div className="computer-win-info-copy">
              <strong>{t("computerWindowsInfoTitle")}</strong>
              <span>{t("computerWindowsInfoDesc")}</span>
            </div>
          </div>
        )}

        {/* Detected Displays Summary */}
        {doctor?.supported && (
          <div className="computer-displays-block">
            <span className="browser-doctor-meta-key">
              {t("computerDisplaysLabel")}
            </span>
            {doctor.displays.length > 0 ? (
              <div className="computer-displays-chips">
                {doctor.displays.map((disp) => (
                  <span
                    key={disp.displayId}
                    className="computer-display-chip mono"
                    title={`${disp.name} (${disp.x},${disp.y}) ${disp.width}×${disp.height} @${disp.scaleFactor}x`}
                  >
                    <Monitor size={11.5} />
                    <span>{disp.name}</span>
                    <span className="computer-display-dim">
                      {disp.width}×{disp.height} @{disp.scaleFactor}x
                    </span>
                    {disp.isPrimary && (
                      <span className="badge badge-accent">
                        {t("computerDisplayPrimary")}
                      </span>
                    )}
                  </span>
                ))}
              </div>
            ) : (
              <span className="field-hint">{t("computerNoDisplays")}</span>
            )}
          </div>
        )}

        {doctor?.error && (
          <div className="agent-error-text">{doctor.error}</div>
        )}
      </div>

      {/* Controls Grid */}
      <div className="computer-controls-body">
        {/* Screenshot Max Resolution */}
        <div className="computer-control-row">
          <div className="computer-control-copy">
            <span className="field-label">{t("computerResolutionLabel")}</span>
            <span className="field-hint">{t("computerResolutionHint")}</span>
          </div>
          <div className="computer-control-input">
            <Select
              value={String(computerUse.maxScreenshotDimension)}
              options={resolutionOptions}
              ariaLabel={t("computerResolutionLabel")}
              onChange={(val) => {
                const dim = Number(val);
                if (Number.isFinite(dim)) {
                  void updateComputerUse(
                    { maxScreenshotDimension: dim },
                    "computerSettingsSavedToast"
                  );
                }
              }}
            />
          </div>
        </div>

        <div className="browser-advanced-divider" />

        {/* Allow Terminal Apps Toggle + Sandbox Escape Warning */}
        <div className="computer-terminal-block">
          <Switch
            checked={computerUse.allowTerminalApps}
            onChange={(checked) =>
              void updateComputerUse(
                { allowTerminalApps: checked },
                "computerSettingsSavedToast"
              )
            }
            label={t("computerAllowTerminalLabel")}
            description={t("computerAllowTerminalDesc")}
          />
          <div
            className={`computer-security-note${
              computerUse.allowTerminalApps ? " is-danger" : ""
            }`}
          >
            <ShieldAlert size={14} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>{t("computerAllowTerminalWarning")}</span>
          </div>
        </div>

        <div className="browser-advanced-divider" />

        {/* Custom Blocked Apps */}
        <form
          className="field-group"
          onSubmit={(ev) => void handleSaveBlockedApps(ev)}
        >
          <div className="computer-field-head">
            <label className="field-label" htmlFor="computer-blocked-apps">
              {t("computerBlockedAppsLabel")}
            </label>
            {blockedAppsDirty && (
              <button type="submit" className="btn btn-primary btn-xs">
                <Save size={11.5} />
                <span>{t("computerSaveControls")}</span>
              </button>
            )}
          </div>
          <textarea
            id="computer-blocked-apps"
            rows={2}
            className="textarea mono"
            value={blockedAppsDraft}
            onChange={(ev) => setBlockedAppsDraft(ev.target.value)}
            placeholder={t("computerBlockedAppsPlaceholder")}
          />
          <div className="field-hint">{t("computerBlockedAppsHint")}</div>
        </form>

        <div className="browser-advanced-divider" />

        {/* Emergency Stop Shortcut */}
        <form
          className="field-group"
          onSubmit={(ev) => void handleSaveShortcut(ev)}
        >
          <div className="computer-field-head">
            <label className="field-label" htmlFor="computer-emergency-shortcut">
              {t("computerEmergencyShortcutLabel")}
            </label>
            <span className="badge badge-neutral mono">
              {formatComputerShortcut(
                shortcutDraft.trim() || defaultShortcut,
                isMac
              )}
            </span>
          </div>

          <div className="computer-shortcut-input-row">
            <input
              id="computer-emergency-shortcut"
              type="text"
              className="input mono"
              value={shortcutDraft}
              onChange={(ev) => setShortcutDraft(ev.target.value)}
              placeholder={defaultShortcut}
            />
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={!shortcutDirty}
            >
              <Save size={12} />
              <span>{t("computerSaveControls")}</span>
            </button>
            {computerUse.emergencyStopShortcut !== defaultShortcut && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => void handleApplyShortcutPreset(defaultShortcut)}
              >
                <RotateCcw size={12} />
                <span>{t("computerResetShortcut")}</span>
              </button>
            )}
          </div>

          <div className="computer-shortcut-presets">
            <span className="field-hint">{t("computerShortcutPresets")}:</span>
            {shortcutPresets.map((preset) => {
              const selected =
                computerUse.emergencyStopShortcut.toLowerCase() ===
                preset.toLowerCase();
              return (
                <button
                  key={preset}
                  type="button"
                  className={`computer-preset-chip mono${
                    selected ? " is-selected" : ""
                  }`}
                  onClick={() => void handleApplyShortcutPreset(preset)}
                >
                  {formatComputerShortcut(preset, isMac)}
                </button>
              );
            })}
          </div>
          <div className="field-hint">{t("computerEmergencyShortcutHint")}</div>
        </form>

        <div className="browser-advanced-divider" />

        {/* Screenshot Cache Summary & Clear Button */}
        <div className="computer-cache-row">
          <div className="computer-control-copy">
            <div className="computer-cache-title-row">
              <span className="field-label">
                {t("computerScreenshotCacheLabel")}
              </span>
              <span className="badge badge-neutral mono">
                {t("computerScreenshotCacheStats", {
                  count: doctor?.screenshotCount ?? 0,
                  size: formatByteSize(doctor?.screenshotBytes ?? 0),
                })}
              </span>
            </div>
            <span className="field-hint">
              {t("computerScreenshotCacheHint", {
                dir: doctor?.screenshotsDir ?? "~/.ollie/computer/screenshots",
              })}
            </span>
          </div>

          <div className="computer-cache-actions">
            {doctor?.screenshotsDir && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleOpenScreenshotsDir()}
              >
                <FolderOpen size={12.5} />
                <span>{t("computerOpenScreenshotsDir")}</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              disabled={
                clearingScreenshots || (doctor?.screenshotCount ?? 0) === 0
              }
              onClick={() => void handleClearScreenshots()}
            >
              <Trash2 size={12.5} />
              <span>{t("computerClearScreenshots")}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
