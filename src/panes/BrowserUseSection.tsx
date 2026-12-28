import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  EyeOff,
  Globe,
  Monitor,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  SlidersHorizontal,
} from "lucide-react";
import { Switch } from "../components/Switch";
import { useI18n } from "../i18n";
import { formatCustomExtensionIds, parseCustomExtensionIds } from "../ipc/browser";
import {
  DEFAULT_BROWSER_USE_SETTINGS,
  pushToast,
  storeActions,
  useStoreSelector,
} from "../ipc/store";
import type { BrowserUseSettings } from "../ipc/types";
import { CurrentChrome, useCurrentChrome } from "./CurrentChrome";
import { ToolDisclosure, ToolRow } from "./ToolRow";

const CDP_URL_PATTERN = /^(http|ws):\/\//i;

interface BrowserUseSectionProps {
  expanded: boolean;
  onExpand: () => void;
}

export function BrowserUseSection({ expanded, onExpand }: BrowserUseSectionProps) {
  const { t } = useI18n();
  const rawBrowserUse = useStoreSelector((s) => s.settings.browserUse);
  const browserStatus = useStoreSelector((s) => s.browserStatus);
  const browserLoading = useStoreSelector((s) => s.browserLoading);
  const browserProbedRef = useRef(false);

  // Browser-Use advanced settings drafts
  const browserUse = useMemo<BrowserUseSettings>(
    () => ({
      ...DEFAULT_BROWSER_USE_SETTINGS,
      ...(rawBrowserUse ?? {}),
      extensionEnabled:
        rawBrowserUse?.extensionEnabled ??
        DEFAULT_BROWSER_USE_SETTINGS.extensionEnabled,
      extensionGroupTabs:
        rawBrowserUse?.extensionGroupTabs ??
        DEFAULT_BROWSER_USE_SETTINGS.extensionGroupTabs,
      customExtensionIds:
        rawBrowserUse?.customExtensionIds ??
        DEFAULT_BROWSER_USE_SETTINGS.customExtensionIds,
    }),
    [rawBrowserUse]
  );
  const chrome = useCurrentChrome(browserUse.enabled, browserUse.extensionEnabled !== false);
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

  useEffect(() => {
    if (
      !browserStatus &&
      !browserLoading &&
      !browserProbedRef.current
    ) {
      browserProbedRef.current = true;
      void storeActions.probeBrowserDoctor();
    }
  }, [browserStatus, browserLoading]);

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
    const saved = await storeActions.updateSettings({
      browserUse: { ...browserUse, enabled: nextEnabled },
    });
    if (!saved) return;
    pushToast(
      t(nextEnabled ? "browserUseEnabledToast" : "browserUseDisabledToast"),
      "info"
    );
  };

  const handleSelectBrowserHeadless = async (headless: boolean) => {
    if (browserUse.headless === headless) return;
    const saved = await storeActions.updateSettings({
      browserUse: { ...browserUse, headless },
    });
    if (!saved) return;
    pushToast(t("browserSettingsSavedToast"), "info");
    void storeActions.probeBrowserDoctor();
  };

  const handleToggleExtensionEnabled = async (nextEnabled: boolean) => {
    const saved = await storeActions.updateSettings({
      browserUse: { ...browserUse, extensionEnabled: nextEnabled },
    });
    if (!saved) return;
    pushToast(t("browserSettingsSavedToast"), "info");
  };

  const handleToggleExtensionGroupTabs = async (nextGroupTabs: boolean) => {
    const saved = await storeActions.updateSettings({
      browserUse: { ...browserUse, extensionGroupTabs: nextGroupTabs },
    });
    if (!saved) return;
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
    const saved = await storeActions.updateSettings({
      browserUse: {
        ...browserUse,
        viewportWidth: Math.round(width),
        viewportHeight: Math.round(height),
        binaryPath: browserBinaryDraft.trim() || null,
        cdpEndpoint: cdp || null,
        customExtensionIds: parsedExtensionIds.ids,
      },
    });
    if (!saved) return;
    pushToast(t("browserSettingsSavedToast"), "info");
    void storeActions.probeBrowserDoctor();
  };

  const handleResetBrowserAdvanced = async () => {
    setBrowserAdvError(null);
    const saved = await storeActions.updateSettings({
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
    if (!saved) return;
    pushToast(t("browserSettingsSavedToast"), "info");
    void storeActions.probeBrowserDoctor();
  };

  const browserName = browserStatus?.browserName || "Chromium";
  const checking = !browserStatus && browserLoading;
  const managedIssue = !browserStatus?.installed || !!browserStatus.error;
  const managedStatus = checking
    ? t("checking")
    : managedIssue
      ? t("browserManagedProblem")
      : browserStatus.managedRunning
        ? t("browserManagedRunning", { name: browserName })
        : t("browserManagedReady", { name: browserName });

  const session = chrome.state === "connected"
    ? t("chromeSession")
    : !browserUse.enabled || chrome.overridesSettings || !browserStatus
      ? t("browserSummary")
      : managedStatus;

  return (
    <ToolRow
      icon={Globe}
      name={t("browserUseTitle")}
      serviceId="ollie_browser"
      description={t("browserToolsSummary", { session })}
      {...chrome.summary}
      enabled={browserUse.enabled}
      onToggle={handleToggleBrowserUse}
      expanded={expanded}
      onExpand={onExpand}
    >
      {!chrome.overridesSettings && (
        <ToolDisclosure
          icon={Globe}
          label={t("browserManaged")}
          status={managedStatus}
          tone={checking ? "neutral" : managedIssue ? "warn" : "ok"}
        >
          <div
            className={`browser-doctor-banner${
              !browserStatus
                ? " neutral"
                : browserStatus.installed && !browserStatus.error
                  ? " ok"
                  : " warn"
            }`}
          >
            <div className="browser-doctor-main">
              {checking ? (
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
        </ToolDisclosure>
      )}

      <CurrentChrome
        enabled={browserUse.enabled}
        extensionEnabled={browserUse.extensionEnabled !== false}
        session={chrome}
      />

      <ToolDisclosure
        icon={SlidersHorizontal}
        label={t("browserAdvancedToggle")}
        status={hasBrowserAdvDirty ? t("mcpDraft") : hasCustomBrowserAdvanced ? t("browserAdvancedCustomized") : undefined}
        tone={hasBrowserAdvDirty ? "warn" : "neutral"}
      >
        <form
          noValidate
          className="browser-advanced-body"
          onSubmit={handleSaveBrowserAdvanced}
        >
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
      </ToolDisclosure>
    </ToolRow>
  );
}
