import React from "react";
import { ArrowRight, SlidersHorizontal } from "lucide-react";
import { useI18n } from "../../i18n";
import { storeActions, useStoreSelector } from "../../ipc/store";
import type { AppSettings, KeepAwakeMode } from "../../ipc/types";
import { getAgentMeta } from "../../utils/agents";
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
          <span className="field-label">{t("desktopDefaultAgent")}</span>
          <button
            type="button"
            className="btn"
            title={t("goToAgents")}
            onClick={() => storeActions.openSettings("agents")}
          >
            {getAgentMeta(settings.defaultAgentId, customAgents).name}
            <ArrowRight size={12} />
          </button>
        </div>
      </div>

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
