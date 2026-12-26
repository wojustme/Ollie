import React, { useEffect, useMemo, useRef } from "react";
import { AlertTriangle, ArrowRight, SlidersHorizontal } from "lucide-react";
import { useI18n } from "../../i18n";
import { storeActions, useStoreSelector } from "../../ipc/store";
import type { AppSettings, KeepAwakeMode } from "../../ipc/types";
import {
  getSelectableAgents,
  isDoctorReady,
  toAgentSelectOption,
} from "../../utils/agents";
import { ModalShell } from "./ModalShell";
import { Select } from "../Select";
import { Switch } from "../Switch";

export const SettingsModal: React.FC = () => {
  const { t } = useI18n();
  const settings = useStoreSelector((s) => s.settings);
  const availableIdes = useStoreSelector((s) => s.availableIdes);
  const platform = useStoreSelector((s) => s.platform);
  const arch = useStoreSelector((s) => s.arch);
  const appVersion = useStoreSelector((s) => s.appVersion);
  const customAgents = useStoreSelector((s) => s.customAgents);
  const doctorItems = useStoreSelector((s) => s.doctorItems);
  const doctorLoading = useStoreSelector((s) => s.doctorLoading);
  const doctorRequestedRef = useRef(false);

  useEffect(() => {
    if (doctorItems.length === 0 && !doctorLoading && !doctorRequestedRef.current) {
      doctorRequestedRef.current = true;
      void storeActions.runDoctor();
    }
  }, [doctorItems.length, doctorLoading]);

  const doctorReady = isDoctorReady(doctorItems);
  const detectingAgents = !doctorReady && doctorLoading;

  const selectableAgents = useMemo(
    () =>
      getSelectableAgents({
        doctorItems,
        settings,
        customAgents,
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

  const openAgentsManager = () => {
    storeActions.closeModal();
    storeActions.setActiveTab("agents");
  };

  return (
    <ModalShell
      title={
        <>
          <SlidersHorizontal size={16} />
          <span>{t("settingsTitle")}</span>
        </>
      }
      onClose={() => storeActions.closeModal()}
      footer={
        <>
          <span className="mono" style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
            {t("runtimeInfo")}: Ollie v{appVersion} · {platform}/{arch}
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
              {t("settingsAutoSaved")}
            </span>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => storeActions.closeModal()}
            >
              {t("done")}
            </button>
          </div>
        </>
      }
    >
      <div className="form-grid-2">
        <div className="field-group">
          <label className="field-label">{t("language")}</label>
          <Select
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

        <div className="field-group">
          <label className="field-label">{t("theme")}</label>
          <Select
            value={settings.theme}
            onChange={(val) =>
              void storeActions.updateSettings({
                theme: val as AppSettings["theme"],
              })
            }
            options={[
              {
                value: "light",
                label: t("themeLight"),
                description: "Warm Alabaster",
              },
              {
                value: "dark",
                label: t("themeDark"),
                description: "Obsidian Slate",
              },
              { value: "system", label: t("themeSystem") },
            ]}
          />
        </div>
      </div>

      <div className="form-grid-2">
        <div className="field-group">
          <label className="field-label">{t("sendShortcut")}</label>
          <Select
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

        <div className="field-group">
          <label className="field-label">{t("defaultAgent")}</label>
          <Select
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
                  openAgentsManager();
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
            onClick={openAgentsManager}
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
            onClick={openAgentsManager}
            style={{ flexShrink: 0 }}
          >
            <span>{t("openAgentsManager")}</span>
            <ArrowRight size={11} />
          </button>
        </div>
      ) : null}

      <div className="form-grid-2">
        <div className="field-group">
          <label className="field-label">{t("preferredIde")}</label>
          <Select
            value={settings.preferredIde}
            onChange={(val) =>
              void storeActions.updateSettings({ preferredIde: val })
            }
            options={availableIdes.map((ide) => ({
              value: ide.id,
              label: ide.name,
              dotColor: ide.installed ? "var(--status-ok)" : "var(--border-strong)",
              badge: !ide.installed ? "N/A" : undefined,
            }))}
          />
        </div>

        <div className="field-group">
          <label className="field-label">{t("keepAwake")}</label>
          <Select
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

      <div className="field-group">
        <label className="field-label">{t("performanceMode")}</label>
        <Select<AppSettings["performanceMode"]>
          ariaLabel={t("performanceMode")}
          value={settings.performanceMode}
          onChange={(performanceMode) => void storeActions.updateSettings({ performanceMode })}
          options={[
            { value: "eco", label: t("eco"), description: t("ecoDetail") },
            { value: "balanced", label: t("balanced"), description: t("balancedDetail") },
            { value: "performance", label: t("performance"), description: t("performanceDetail") },
          ]}
        />
      </div>

      <Switch
        checked={settings.minimizeToTray}
        onChange={(checked) =>
          void storeActions.updateSettings({ minimizeToTray: checked })
        }
        label={t("minimizeToTray")}
      />
    </ModalShell>
  );
};
