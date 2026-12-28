import React, { useEffect, useMemo, useRef } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Cpu,
  Gauge,
  Leaf,
  Monitor,
  Moon,
  Palette,
  SlidersHorizontal,
  Sun,
  Terminal,
  Zap,
} from "lucide-react";
import { useI18n } from "../../i18n";
import { storeActions, useStoreSelector } from "../../ipc/store";
import type { AppSettings, KeepAwakeMode } from "../../ipc/types";
import {
  getSelectableAgents,
  toAgentSelectOption,
} from "../../utils/agents";
import { Select } from "../../components/Select";
import { Switch } from "../../components/Switch";
import type { SettingsSection } from "./SettingsWorkbench";

export interface GeneralSettingsSectionProps {
  onNavigateSection?: (section: SettingsSection) => void;
}

export const GeneralSettingsSection: React.FC<GeneralSettingsSectionProps> = ({
  onNavigateSection,
}) => {
  const { t, locale } = useI18n();
  const isZh = locale === "zh-CN";

  const settings = useStoreSelector((s) => s.settings);
  const availableIdes = useStoreSelector((s) => s.availableIdes);
  const keepAwakeActive = useStoreSelector((s) => s.keepAwakeActive);
  const platform = useStoreSelector((s) => s.platform);
  const arch = useStoreSelector((s) => s.arch);
  const appVersion = useStoreSelector((s) => s.appVersion);
  const customAgents = useStoreSelector((s) => s.customAgents);
  const doctorItems = useStoreSelector((s) => s.doctorItems);
  const doctorLoading = useStoreSelector((s) => s.doctorLoading);
  const doctorRequestedRef = useRef(false);

  useEffect(() => {
    if (
      doctorItems.length === 0 &&
      !doctorLoading &&
      !doctorRequestedRef.current
    ) {
      doctorRequestedRef.current = true;
      void storeActions.runDoctor();
    }
  }, [doctorItems.length, doctorLoading]);

  const doctorReady = useStoreSelector((s) => s.doctorChecked);
  const detectingAgents = !doctorReady && doctorLoading;

  const selectableAgents = useMemo(
    () =>
      getSelectableAgents({
        doctorItems,
        settings,
        customAgents,
        includeBuiltin: true,
        currentAgentId: settings.defaultAgentId,
      }),
    [doctorItems, settings, customAgents]
  );

  const runnableAgentsCount = useMemo(
    () => selectableAgents.filter((a) => a.unavailableReason === null).length,
    [selectableAgents]
  );
  const noInstalledAgents = doctorReady && runnableAgentsCount === 0;
  const savedAgentUnavailable =
    doctorReady &&
    selectableAgents.some(
      (a) => a.id === settings.defaultAgentId && a.unavailableReason !== null
    );

  const agentOptions = useMemo(
    () =>
      detectingAgents
        ? []
        : selectableAgents.map((item) => toAgentSelectOption(item, t)),
    [detectingAgents, selectableAgents, t]
  );

  const openAgentsSection = () => {
    if (onNavigateSection) {
      onNavigateSection("agents");
    } else {
      storeActions.setActiveTab("agents");
    }
  };

  const themeChoices: Array<{
    value: AppSettings["theme"];
    label: string;
    subtitle: string;
    swatchClass: string;
    icon: React.ReactNode;
  }> = [
    {
      value: "light",
      label: t("themeLight"),
      subtitle: "Warm Alabaster",
      swatchClass: "light",
      icon: <Sun size={14} />,
    },
    {
      value: "dark",
      label: t("themeDark"),
      subtitle: "Obsidian Slate",
      swatchClass: "dark",
      icon: <Moon size={14} />,
    },
    {
      value: "system",
      label: t("themeSystem"),
      subtitle: isZh ? "跟随系统外观" : "Follow OS",
      swatchClass: "system",
      icon: <Monitor size={14} />,
    },
  ];

  const performanceChoices: Array<{
    value: AppSettings["performanceMode"];
    label: string;
    detail: string;
    icon: React.ReactNode;
  }> = [
    {
      value: "eco",
      label: t("eco"),
      detail: t("ecoDetail"),
      icon: <Leaf size={14} className="sw-perf-icon" />,
    },
    {
      value: "balanced",
      label: t("balanced"),
      detail: t("balancedDetail"),
      icon: <Gauge size={14} className="sw-perf-icon" />,
    },
    {
      value: "performance",
      label: t("performance"),
      detail: t("performanceDetail"),
      icon: <Zap size={14} className="sw-perf-icon" />,
    },
  ];

  return (
    <div className="sw-section-scroll">
      <div className="sw-section-inner">
        {/* Page Header */}
        <div className="sw-section-header">
          <div className="sw-section-titles">
            <h2 className="sw-section-title">
              {isZh ? "常规与外观" : "General & Appearance"}
            </h2>
            <p className="sw-section-subtitle">
              {isZh
                ? "自定义界面主题、语言、交互偏好与桌面系统行为。"
                : "Configure theme, language, interaction workflow, and desktop system behavior."}
            </p>
          </div>
          <span className="sw-autosave-pill">
            <CheckCircle2 size={12} />
            <span>{t("settingsAutoSaved")}</span>
          </span>
        </div>

        {/* Card 1: Appearance & Language */}
        <section className="sw-card">
          <div className="sw-card-head">
            <div className="sw-card-head-left">
              <div className="sw-card-icon">
                <Palette size={15} />
              </div>
              <div className="sw-card-titles">
                <h3 className="sw-card-title">
                  {isZh ? "外观与语言" : "Appearance & Language"}
                </h3>
                <p className="sw-card-desc">
                  {isZh
                    ? "在暖雪花石膏浅色与黑曜石板岩深色之间切换"
                    : "Switch between Warm Alabaster light and Obsidian Slate dark"}
                </p>
              </div>
            </div>
          </div>

          <div className="sw-card-body">
            <div className="sw-setting-block">
              <span className="sw-setting-label">{t("theme")}</span>
              <div
                className="sw-theme-grid"
                role="radiogroup"
                aria-label={t("theme")}
              >
                {themeChoices.map((choice) => {
                  const selected = settings.theme === choice.value;
                  return (
                    <button
                      key={choice.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`sw-theme-option${selected ? " selected" : ""}`}
                      onClick={() =>
                        void storeActions.updateSettings({
                          theme: choice.value,
                        })
                      }
                    >
                      <span
                        className={`sw-theme-swatch ${choice.swatchClass}`}
                        aria-hidden="true"
                      >
                        {choice.icon}
                      </span>
                      <span className="sw-theme-copy">
                        <span className="sw-theme-name">{choice.label}</span>
                        <span className="sw-theme-sub">{choice.subtitle}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="sw-row-divider" />

            <div className="sw-setting-row">
              <div className="sw-setting-copy">
                <span className="sw-setting-label">{t("language")}</span>
                <span className="sw-setting-desc">
                  {isZh
                    ? "选择应用界面的显示语言，修改后即时生效。"
                    : "Choose the interface display language. Applied immediately."}
                </span>
              </div>
              <div className="sw-setting-control">
                <Select
                  ariaLabel={t("language")}
                  value={settings.locale}
                  onChange={(val) =>
                    void storeActions.updateSettings({
                      locale: val as AppSettings["locale"],
                    })
                  }
                  options={[
                    { value: "zh-CN", label: "简体中文 (zh-CN)" },
                    { value: "en-US", label: "English (en-US)" },
                  ]}
                />
              </div>
            </div>
          </div>
        </section>

        {/* Card 2: Interaction */}
        <section className="sw-card">
          <div className="sw-card-head">
            <div className="sw-card-head-left">
              <div className="sw-card-icon">
                <SlidersHorizontal size={15} />
              </div>
              <div className="sw-card-titles">
                <h3 className="sw-card-title">
                  {isZh ? "交互与默认工具" : "Interaction"}
                </h3>
                <p className="sw-card-desc">
                  {isZh
                    ? "配置发送按键、默认对话智能体以及外部编辑器联动"
                    : "Configure message sending, default CLI agent, and external IDE integration"}
                </p>
              </div>
            </div>
          </div>

          <div className="sw-card-body">
            <div className="sw-setting-row">
              <div className="sw-setting-copy">
                <span className="sw-setting-label">{t("sendShortcut")}</span>
                <span className="sw-setting-desc">
                  {isZh
                    ? "控制聊天输入框中发送消息与换行的按键方式。"
                    : "Choose whether Enter or Cmd/Ctrl+Enter submits messages in the composer."}
                </span>
              </div>
              <div className="sw-setting-control">
                <Select
                  ariaLabel={t("sendShortcut")}
                  value={settings.sendShortcut}
                  onChange={(val) =>
                    void storeActions.updateSettings({
                      sendShortcut: val as AppSettings["sendShortcut"],
                    })
                  }
                  options={[
                    { value: "enter", label: t("shortcutEnter") },
                    { value: "mod_enter", label: t("shortcutModEnter") },
                  ]}
                />
              </div>
            </div>

            <div className="sw-row-divider" />

            <div className="sw-setting-block">
              <div className="sw-setting-row">
                <div className="sw-setting-copy">
                  <span className="sw-setting-label">{t("defaultAgent")}</span>
                  <span className="sw-setting-desc">
                    {isZh
                      ? "新建直接对话或未单独配置的本地项目中默认选用的智能体。"
                      : "Default agent for new direct chats and local projects without an override."}
                  </span>
                </div>
                <div className="sw-setting-control">
                  <Select
                    ariaLabel={t("defaultAgent")}
                    value={settings.defaultAgentId}
                    onChange={(val) =>
                      void storeActions.updateSettings({ defaultAgentId: val })
                    }
                    loading={detectingAgents}
                    disabled={detectingAgents}
                    placeholder={
                      detectingAgents
                        ? t("detectingAgents")
                        : noInstalledAgents
                          ? t("noInstalledAgents")
                          : undefined
                    }
                    options={agentOptions}
                    footer={(close) => (
                      <button
                        type="button"
                        className="ui-select-footer-btn"
                        onClick={() => {
                          close();
                          openAgentsSection();
                        }}
                      >
                        <span>{t("manageAgentsLink")}</span>
                        <ArrowRight size={12} />
                      </button>
                    )}
                  />
                </div>
              </div>

              {noInstalledAgents ? (
                <div className="agent-inline-alert danger">
                  <div className="agent-inline-alert-body">
                    <AlertTriangle size={14} />
                    <span>{t("noInstalledAgentsHint")}</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={openAgentsSection}
                    style={{ flexShrink: 0 }}
                  >
                    <span>{t("openAgentsManager")}</span>
                    <ArrowRight size={11} />
                  </button>
                </div>
              ) : savedAgentUnavailable ? (
                <div className="agent-inline-alert warn">
                  <div className="agent-inline-alert-body">
                    <AlertTriangle size={14} />
                    <span>{t("savedAgentMissingHint")}</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={openAgentsSection}
                    style={{ flexShrink: 0 }}
                  >
                    <span>{t("openAgentsManager")}</span>
                    <ArrowRight size={11} />
                  </button>
                </div>
              ) : null}
            </div>

            <div className="sw-row-divider" />

            <div className="sw-setting-row">
              <div className="sw-setting-copy">
                <span className="sw-setting-label">{t("preferredIde")}</span>
                <span className="sw-setting-desc">
                  {isZh
                    ? "用于「在 IDE 中打开」按钮及文件引用快捷跳转。"
                    : "Used by the Open in IDE action and quick file-reference jumps."}
                </span>
              </div>
              <div className="sw-setting-control">
                <Select
                  ariaLabel={t("preferredIde")}
                  value={settings.preferredIde}
                  onChange={(val) =>
                    void storeActions.updateSettings({ preferredIde: val })
                  }
                  options={availableIdes.map((ide) => ({
                    value: ide.id,
                    label: ide.name,
                    dotColor: ide.installed
                      ? "var(--status-ok)"
                      : "var(--border-strong)",
                    badge: !ide.installed ? "N/A" : undefined,
                  }))}
                />
              </div>
            </div>
          </div>
        </section>

        {/* Card 3: Performance & System */}
        <section className="sw-card">
          <div className="sw-card-head">
            <div className="sw-card-head-left">
              <div className="sw-card-icon">
                <Cpu size={15} />
              </div>
              <div className="sw-card-titles">
                <h3 className="sw-card-title">
                  {isZh ? "性能与系统" : "Performance & System"}
                </h3>
                <p className="sw-card-desc">
                  {isZh
                    ? "调节流式渲染频率、并发任务预算、防休眠与后台驻留"
                    : "Tune streaming refresh cadence, concurrency budget, sleep prevention, and tray behavior"}
                </p>
              </div>
            </div>
          </div>

          <div className="sw-card-body">
            <div className="sw-setting-block">
              <span className="sw-setting-label">{t("performanceMode")}</span>
              <div
                className="sw-perf-grid"
                role="radiogroup"
                aria-label={t("performanceMode")}
              >
                {performanceChoices.map((choice) => {
                  const selected = settings.performanceMode === choice.value;
                  return (
                    <button
                      key={choice.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`sw-perf-option${selected ? " selected" : ""}`}
                      onClick={() =>
                        void storeActions.updateSettings({
                          performanceMode: choice.value,
                        })
                      }
                    >
                      <span className="sw-perf-head">
                        {choice.icon}
                        <span>{choice.label}</span>
                      </span>
                      <p className="sw-perf-desc">{choice.detail}</p>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="sw-row-divider" />

            <div className="sw-setting-row">
              <div className="sw-setting-copy">
                <div className="sw-setting-label-row">
                  <span className="sw-setting-label">{t("keepAwake")}</span>
                  {keepAwakeActive && (
                    <span className="badge badge-ok">
                      {isZh ? "防休眠生效中" : "Active"}
                    </span>
                  )}
                </div>
                <span className="sw-setting-desc">
                  {isZh
                    ? "在长耗时智能体任务执行期间阻止系统自动进入休眠。"
                    : "Prevent system sleep while long-running agent turns are in progress."}
                </span>
              </div>
              <div className="sw-setting-control">
                <Select
                  ariaLabel={t("keepAwake")}
                  value={settings.keepAwakeMode}
                  onChange={(val) =>
                    void storeActions.setKeepAwake(val as KeepAwakeMode)
                  }
                  options={[
                    { value: "auto", label: t("keepAwakeAuto") },
                    { value: "on", label: t("keepAwakeOn") },
                    { value: "off", label: t("keepAwakeOff") },
                  ]}
                />
              </div>
            </div>

            <div className="sw-row-divider" />

            <Switch
              checked={settings.minimizeToTray}
              onChange={(checked) =>
                void storeActions.updateSettings({ minimizeToTray: checked })
              }
              label={t("minimizeToTray")}
              description={
                isZh
                  ? "关闭主窗口时退居系统托盘运行，避免中断正在执行的会话任务。"
                  : "Keep Ollie running in the system tray on window close so active tasks continue uninterrupted."
              }
            />
          </div>
        </section>

        {/* Runtime & Auto-save Footer */}
        <footer className="sw-general-footer">
          <span className="sw-runtime-meta mono">
            <Terminal size={13} />
            <span>
              {t("runtimeInfo")}: Ollie v{appVersion} · {platform}/{arch}
            </span>
          </span>
          <span className="sw-autosave-meta">
            <CheckCircle2 size={13} />
            <span>{t("settingsAutoSaved")}</span>
          </span>
        </footer>
      </div>
    </div>
  );
};
