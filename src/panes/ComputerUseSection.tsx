import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FolderOpen,
  Info,
  Keyboard,
  Monitor,
  MousePointerClick,
  RefreshCw,
  RotateCcw,
  Save,
  Scan,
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
import { ComputerActivityHistory } from "./ComputerActivityHistory";
import { ToolDisclosure, ToolRow } from "./ToolRow";
import { Select } from "../components/Select";
import { Switch } from "../components/Switch";
import "./computer-use-section.css";

interface ComputerUseSectionProps {
  expanded: boolean;
  onExpand: () => void;
}

export const ComputerUseSection: React.FC<ComputerUseSectionProps> = ({
  expanded,
  onExpand,
}) => {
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
  const [blockedAppsInput, setBlockedAppsInput] = useState<string | null>(null);
  const [shortcutInput, setShortcutInput] = useState<string | null>(null);
  const blockedAppsDraft = blockedAppsInput ?? serializedBlockedApps;
  const shortcutDraft = shortcutInput ?? computerUse.emergencyStopShortcut;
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
    const saved = await storeActions.updateSettings({
      computerUse: {
        ...computerUse,
        ...patch,
      },
    });
    if (saved && toastKey) {
      pushToast(t(toastKey), "info");
    }
    return saved;
  };

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    const saved = await updateComputerUse(
      { enabled: nextEnabled },
      nextEnabled ? "computerUseEnabledToast" : "computerUseDisabledToast"
    );
    if (saved && nextEnabled) {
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
    const saved = await updateComputerUse(
      { customBlockedApps: parsed },
      "computerSettingsSavedToast"
    );
    if (saved) {
      setBlockedAppsInput((current) => current === blockedAppsInput ? null : current);
    }
  };

  const saveShortcut = async (nextShortcut: string) => {
    const saved = await updateComputerUse(
      { emergencyStopShortcut: nextShortcut },
      "computerSettingsSavedToast"
    );
    if (saved) {
      setShortcutInput((current) => current === shortcutInput ? null : current);
      void storeActions.probeComputerDoctor();
    }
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
            ? t("computerResolutionCompact1024")
            : dim === 1568
              ? t("computerResolutionCompact1568")
              : t("computerResolutionCompact1280"),
        badge: dim === 1280 ? t("computerResolutionRecTag") : undefined,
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

  const permissions = [
    {
      kind: "screen_recording",
      label: t("computerPermScreenRecording"),
      description: t("computerPermScreenRecordingDesc"),
      granted: doctor?.screenRecordingGranted,
    },
    {
      kind: "accessibility",
      label: t("computerPermAccessibility"),
      description: t("computerPermAccessibilityDesc"),
      granted: doctor?.accessibilityGranted,
    },
  ] as const;
  type Summary = Pick<React.ComponentProps<typeof ToolRow>, "status" | "tone">;
  function doctorSummary(): Summary {
    if (doctorLoading) return { status: t("checking"), tone: "neutral" };
    if (doctor && !doctor.supported) {
      return { status: t("chatConfigUnsupported"), tone: "warn" };
    }
    if (!doctor || doctor.error) {
      return { status: t("computerDoctorProblem"), tone: "warn" };
    }
    const [first, second] = isMac ? permissions.filter((perm) => !perm.granted) : [];
    if (first) {
      return {
        status: second
          ? t("computerDoctorPermissionsNeeded")
          : t("computerPermissionMissing", { permission: first.label }),
        tone: "warn",
      };
    }
    return { status: t("computerDoctorReady"), tone: "ok" };
  }
  const health = doctorSummary();
  const active = controlStatus?.active;
  const shortcutMissing =
    computerUse.enabled && doctor?.supported && !doctorLoading && !doctor.shortcutRegistered;
  const terminalAllowed = computerUse.allowTerminalApps;
  const warnings: Summary[] = [];
  if (shortcutMissing) {
    warnings.push({ status: t("computerShortcutNotRegistered"), tone: "warn" });
  }
  if (terminalAllowed) {
    warnings.push({ status: t("computerTerminalAllowedBadge"), tone: "danger" });
  }
  let summary: Summary;
  if (active) {
    summary = { status: t("turnStatusRunning"), tone: "danger" };
  } else if (!computerUse.enabled) {
    summary = { status: t("mcpDisabled"), tone: "neutral" };
  } else {
    summary = health.tone === "ok" ? warnings.shift() ?? health : health;
  }
  const description = [
    active
      ? t("computerActiveControlBanner", {
          target: controlStatus.targetApp || controlStatus.targetWindowTitle ||
            t("computerDesktopFallback"),
        })
      : t("computerUseSummary"),
    ...warnings.map(({ status }) => status),
  ].join(" · ");
  const shortcutStatus = [
    formatComputerShortcut(computerUse.emergencyStopShortcut, isMac),
    shortcutMissing && t("computerShortcutNotRegistered"),
    shortcutDirty && t("mcpDraft"),
  ].filter(Boolean).join(" · ");
  const screenshotCount = doctor?.screenshotCount ?? 0;
  const securityStatus = [
    t(terminalAllowed ? "computerTerminalAllowedBadge" : "computerTerminalBlockedBadge"),
    computerUse.customBlockedApps.length > 0 &&
      t("computerCustomBlockedCountBadge", { count: computerUse.customBlockedApps.length }),
    blockedAppsDirty && t("mcpDraft"),
  ].filter(Boolean).join(" · ");

  return (
    <ToolRow
      className="computer-section-card"
      icon={MousePointerClick}
      name={t("computerUseTitle")}
      serviceId="ollie_computer"
      description={description}
      {...summary}
      enabled={computerUse.enabled}
      onToggle={handleToggleEnabled}
      expanded={expanded}
      onExpand={onExpand}
      action={active && (
        <button
          type="button"
          className="btn btn-danger btn-xs"
          disabled={stoppingControl}
          onClick={() => void handleEmergencyStop()}
        >
          <Square size={11} fill="currentColor" />
          <span>{t("computerEmergencyStopBtn")}</span>
        </button>
      )}
    >
      <ToolDisclosure
        icon={ShieldCheck}
        label={isMac ? t("computerSystemPermissions") : t("computerDoctorTitle")}
        {...health}
      >
        <div className={`computer-doctor-card ${health.tone}`}>
          <div className="computer-doctor-head">
            <span className="badge badge-accent mono">{t("computerUseBuiltinBadge")}</span>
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
          {doctor?.supported && isMac && (
            <div className="computer-perm-grid">
              {permissions.map(({ kind, label, description, granted }) => {
                const Icon = granted ? CheckCircle2 : AlertTriangle;
                const tone = granted ? "is-ok" : "is-warn";
                return (
                  <div key={kind} className={`computer-perm-card ${tone}`}>
                    <div className="computer-perm-card-main">
                      <Icon
                        size={15}
                        className={`computer-perm-icon ${tone}`}
                        aria-hidden="true"
                      />
                      <div className="computer-perm-text">
                        <span className="computer-perm-label">{label}</span>
                        <span className="computer-perm-desc">{description}</span>
                      </div>
                    </div>
                    <div className="computer-perm-action">
                      {granted ? (
                        <span className="badge badge-ok">{t("computerPermGranted")}</span>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-xs"
                          disabled={doctorLoading || requestingPerm !== null}
                          onClick={() => void handleRequestPermission(kind)}
                        >
                          {requestingPerm === kind
                            ? t("computerPermRequesting")
                            : t("computerPermRequest")}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {/* Subtle inline macOS restart hint */}
          {doctor?.supported && isMac && doctor.needsRestartAfterGrant && (
            <div className="computer-inline-hint" role="status">
              <Info size={13} className="computer-inline-hint-icon" />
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

          {doctor?.supported && (
            <div className="computer-doctor-footer">
              <div className="computer-doctor-meta-group">
                <span className="computer-meta-label">
                  {t("computerDisplaysLabel")}
                </span>
                {doctor.displays.length > 0 ? (
                  <div className="computer-displays-chips">
                    {doctor.displays.map((disp) => (
                      <span
                        key={disp.displayId}
                        className="computer-display-chip"
                        title={`${disp.name} (${disp.x},${disp.y}) ${disp.width}×${disp.height} @${disp.scaleFactor}x`}
                      >
                        <Monitor size={11.5} className="computer-display-icon" />
                        <span className="computer-display-name">{disp.name}</span>
                        <span className="computer-display-dim mono">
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
            </div>
          )}
          {doctor?.error && <div className="agent-error-text">{doctor.error}</div>}
          <p className="mcp-card-subtitle">{t("computerUseSubtitle")}</p>
        </div>
      </ToolDisclosure>

      <div className="computer-setting-row computer-resolution">
        <span title={t("computerDriverHint")}>
          <Monitor size={16} aria-hidden="true" />
          {t("computerDriverLabel")}
        </span>
        <Select<"auto" | "native">
          size="compact"
          menuAlign="right"
          menuMinWidth={340}
          ariaLabel={t("computerDriverLabel")}
          disabled={!!active}
          value={computerUse.driver}
          options={[
            {
              value: "auto",
              label: t(!doctor ? "computerDriverPending" : doctor.cuaAvailable ? "computerDriverAuto" : "computerDriverFallback"),
              description: t("computerDriverAutoDesc"),
            },
            {
              value: "native",
              label: t("computerDriverNative"),
              description: t("computerDriverNativeDesc"),
            },
          ]}
          onChange={(driver) => void updateComputerUse({ driver }, "computerSettingsSavedToast")}
        />
      </div>

      {computerUse.driver === "native" && (
        <div className="computer-terminal-block">
          <Switch
            checked={Boolean(computerUse.restorePreviousFocus)}
            disabled={!!active}
            onChange={(checked) =>
              void updateComputerUse(
                { restorePreviousFocus: checked },
                "computerSettingsSavedToast"
              )
            }
            label={t("computerRestoreFocusLabel")}
            description={t("computerRestoreFocusDesc")}
          />
        </div>
      )}

      <div className="computer-setting-row computer-resolution">
        <span title={t("computerResolutionHint")}>
          <Scan size={16} aria-hidden="true" />
          {t("computerResolutionLabel")}
        </span>
        <Select
          size="compact"
          ariaLabel={t("computerResolutionLabel")}
          value={String(computerUse.maxScreenshotDimension)}
          placeholder={`${computerUse.maxScreenshotDimension} px`}
          options={resolutionOptions}
          onChange={(value) =>
            void updateComputerUse(
              { maxScreenshotDimension: Number(value) },
              "computerSettingsSavedToast"
            )
          }
        />
      </div>

      <ToolDisclosure
        icon={Keyboard}
        label={t("computerEmergencyShortcutLabel")}
        status={shortcutStatus}
        tone={shortcutMissing || shortcutDirty ? "warn" : "neutral"}
      >
        <div className="browser-advanced-body computer-advanced-body">
          <div className="computer-field-head">
            <span className="field-label">{t("computerShortcutPresets")}</span>
            {computerUse.enabled && doctor?.supported && !doctorLoading && (
              <span className={`badge ${doctor.shortcutRegistered ? "badge-ok" : "badge-warn"}`}>
                {t(doctor.shortcutRegistered
                  ? "computerShortcutRegistered"
                  : "computerShortcutNotRegistered")}
              </span>
            )}
          </div>
          <div className="computer-preset-group">
            {shortcutPresets.map((preset) => {
              const selected =
                computerUse.emergencyStopShortcut.toLowerCase() ===
                preset.toLowerCase();
              return (
                <button
                  key={preset}
                  type="button"
                  className={`computer-preset-chip${
                    selected ? " is-selected" : ""
                  }`}
                  aria-pressed={selected}
                  onClick={() => void saveShortcut(preset)}
                >
                  {formatComputerShortcut(preset, isMac)}
                </button>
              );
            })}
          </div>
          <div className="field-hint">{t("computerEmergencyShortcutHint")}</div>
          <div className="browser-advanced-divider" />
          {/* Custom Emergency Stop Shortcut Expression */}
          <form
            className="field-group"
            onSubmit={(ev) => {
              ev.preventDefault();
              void saveShortcut(shortcutDraft.trim() || defaultShortcut);
            }}
          >
            <div className="computer-field-head">
              <label
                className="field-label"
                htmlFor="computer-emergency-shortcut"
              >
                {t("computerEmergencyShortcutCustomLabel")}
              </label>
              <kbd className="kbd computer-kbd">
                {formatComputerShortcut(
                  shortcutDraft.trim() || defaultShortcut,
                  isMac
                )}
              </kbd>
            </div>
            <div className="computer-shortcut-input-row">
              <input
                id="computer-emergency-shortcut"
                type="text"
                className="input mono"
                value={shortcutDraft}
                onChange={(ev) => setShortcutInput(ev.target.value)}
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
                  onClick={() =>
                    void saveShortcut(defaultShortcut)
                  }
                >
                  <RotateCcw size={12} />
                  <span>{t("computerResetShortcut")}</span>
                </button>
              )}
            </div>
          </form>
        </div>
      </ToolDisclosure>

      <ToolDisclosure
        icon={ShieldAlert}
        label={t("computerAdvancedToggle")}
        status={securityStatus}
        tone={terminalAllowed ? "danger" : blockedAppsDirty ? "warn" : "neutral"}
      >
        <div className="browser-advanced-body computer-advanced-body">
          {/* Allow Terminal Apps Toggle */}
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
            {computerUse.allowTerminalApps && (
              <div
                className="computer-security-note is-danger"
                role="alert"
              >
                <ShieldAlert
                  size={14}
                  style={{ flexShrink: 0, marginTop: 1 }}
                />
                <span>{t("computerAllowTerminalWarning")}</span>
              </div>
            )}
          </div>

          <div className="browser-advanced-divider" />

          {/* Custom Blocked Apps */}
          <form
            className="field-group"
            onSubmit={(ev) => void handleSaveBlockedApps(ev)}
          >
            <div className="computer-field-head">
              <label
                className="field-label"
                htmlFor="computer-blocked-apps"
              >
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
              onChange={(ev) => setBlockedAppsInput(ev.target.value)}
              placeholder={t("computerBlockedAppsPlaceholder")}
            />
            <div className="field-hint">
              {t("computerBlockedAppsHint")}
            </div>
          </form>

          <div className="browser-advanced-divider" />
          {/* Screenshot Cache Management */}
          <div className="computer-cache-row">
            <div className="computer-setting-copy">
              <div className="computer-cache-title-row">
                <span className="field-label">
                  {t("computerScreenshotCacheLabel")}
                </span>
                <span className="badge badge-neutral mono">
                  {t("computerScreenshotCacheStats", {
                    count: screenshotCount,
                    size: formatByteSize(doctor?.screenshotBytes ?? 0),
                  })}
                </span>
              </div>
              <span className="field-hint">
                {t("computerScreenshotCacheHint", {
                  dir:
                    doctor?.screenshotsDir ??
                    "~/.ollie/computer/screenshots",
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
                disabled={clearingScreenshots || screenshotCount === 0}
                onClick={() => void handleClearScreenshots()}
              >
                <Trash2 size={12.5} />
                <span>{t("computerClearScreenshots")}</span>
              </button>
            </div>
          </div>
        </div>
      </ToolDisclosure>

      <ComputerActivityHistory />
    </ToolRow>
  );
};
