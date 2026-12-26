import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Bot, Keyboard, Plug, SlidersHorizontal } from "lucide-react";
import { useI18n } from "../../i18n";
import {
  DEFAULT_BROWSER_USE_SETTINGS,
  DEFAULT_COMPUTER_USE_SETTINGS,
  useStoreSelector,
} from "../../ipc/store";
import { BUILTIN_AGENT_IDS } from "../../ipc/types";
import { isDoctorReady } from "../../utils/agents";
import { AgentsPane } from "../AgentsPane";
import { GeneralSettingsSection } from "./GeneralSettingsSection";
import { ShortcutsSection } from "./ShortcutsSection";
import "./settings-workbench.css";

export type SettingsSection = "general" | "agents" | "mcp" | "shortcuts";

export interface SettingsWorkbenchProps {
  initialSection?: SettingsSection;
  section?: SettingsSection;
  onSectionChange?: (section: SettingsSection) => void;
}

interface NavItem {
  id: SettingsSection;
  label: string;
  icon: React.ReactNode;
  badge?: string;
  badgeWarn?: boolean;
}

export const SettingsWorkbench: React.FC<SettingsWorkbenchProps> = ({
  initialSection = "general",
  section,
  onSectionChange,
}) => {
  const { t, locale } = useI18n();
  const isZh = locale === "zh-CN";

  const [internalSection, setInternalSection] = useState<SettingsSection>(
    section ?? initialSection
  );
  const activeSection: SettingsSection = section ?? internalSection;

  useEffect(() => {
    if (section !== undefined) {
      setInternalSection(section);
    }
  }, [section]);

  const handleSelectSection = useCallback(
    (next: SettingsSection) => {
      if (section === undefined) {
        setInternalSection(next);
      }
      onSectionChange?.(next);
    },
    [section, onSectionChange]
  );

  const appVersion = useStoreSelector((s) => s.appVersion);
  const platform = useStoreSelector((s) => s.platform);
  const doctorItems = useStoreSelector((s) => s.doctorItems);
  const customAgents = useStoreSelector((s) => s.customAgents);
  const activeMcpCount = useStoreSelector((s) => {
    const browserEnabled =
      s.settings.browserUse?.enabled ?? DEFAULT_BROWSER_USE_SETTINGS.enabled;
    const computerEnabled =
      s.settings.computerUse?.enabled ?? DEFAULT_COMPUTER_USE_SETTINGS.enabled;
    const enabledExternal =
      s.settings.mcpServers?.filter((srv) => srv.enabled).length ?? 0;
    return (browserEnabled ? 1 : 0) + (computerEnabled ? 1 : 0) + enabledExternal;
  });
  const tabRefs = React.useRef<
    Partial<Record<SettingsSection, HTMLButtonElement | null>>
  >({});

  const isMac =
    platform === "macos" ||
    (!platform &&
      typeof navigator !== "undefined" &&
      /Mac/i.test(navigator.platform));

  const doctorReady = isDoctorReady(doctorItems);
  const { totalAgentsCount, installedAgentsCount } = useMemo(() => {
    const knownIds = new Set<string>([
      ...BUILTIN_AGENT_IDS,
      ...customAgents.map((cfg) => cfg.agentId),
    ]);
    let installed = 0;
    for (const item of doctorItems) {
      if (item.installed && knownIds.has(item.agentId)) {
        installed += 1;
      }
    }
    return {
      totalAgentsCount: knownIds.size,
      installedAgentsCount: installed,
    };
  }, [doctorItems, customAgents]);

  const navItems = useMemo<NavItem[]>(
    () => [
      {
        id: "general",
        label: isZh ? "常规与外观" : "General & Appearance",
        icon: <SlidersHorizontal size={15} />,
      },
      {
        id: "agents",
        label: isZh ? "CLI 智能体与账号" : "CLI Agents & Accounts",
        icon: <Bot size={15} />,
        badge: doctorReady
          ? `${installedAgentsCount}/${totalAgentsCount}`
          : undefined,
        badgeWarn: doctorReady && installedAgentsCount === 0,
      },
      {
        id: "mcp",
        label: isZh ? "MCP、浏览器与桌面" : "MCP, Browser & Computer",
        icon: <Plug size={15} />,
        badge: String(activeMcpCount),
      },
      {
        id: "shortcuts",
        label: isZh ? "快捷键" : "Shortcuts",
        icon: <Keyboard size={15} />,
      },
    ],
    [
      isZh,
      doctorReady,
      installedAgentsCount,
      totalAgentsCount,
      activeMcpCount,
    ]
  );

  const handleNavKeyDown = (
    ev: React.KeyboardEvent<HTMLButtonElement>,
    idx: number
  ) => {
    let nextIdx: number | null = null;
    if (ev.key === "ArrowDown" || ev.key === "ArrowRight") {
      nextIdx = (idx + 1) % navItems.length;
    } else if (ev.key === "ArrowUp" || ev.key === "ArrowLeft") {
      nextIdx = (idx - 1 + navItems.length) % navItems.length;
    } else if (ev.key === "Home") {
      nextIdx = 0;
    } else if (ev.key === "End") {
      nextIdx = navItems.length - 1;
    }
    if (nextIdx === null) return;
    ev.preventDefault();
    const target = navItems[nextIdx];
    if (target) {
      handleSelectSection(target.id);
      tabRefs.current[target.id]?.focus();
    }
  };

  return (
    <div className="settings-workbench">
      {/* Left Navigation Rail */}
      <aside
        className="sw-rail"
        aria-label={t("settingsTitle")}
      >
        <div className="sw-rail-header">
          <div className="sw-rail-brand-icon" aria-hidden="true">
            <SlidersHorizontal size={15} />
          </div>
          <div className="sw-rail-header-copy">
            <h2 className="sw-rail-title">{t("settingsTitle")}</h2>
            <span className="sw-rail-subtitle">
              {isZh ? "工作台与智能体配置" : "Workbench preferences"}
            </span>
          </div>
        </div>

        <nav
          className="sw-rail-nav"
          role="tablist"
          aria-label={t("settingsTitle")}
        >
          {navItems.map((item, idx) => {
            const isActive = activeSection === item.id;
            return (
              <button
                key={item.id}
                ref={(el) => {
                  tabRefs.current[item.id] = el;
                }}
                type="button"
                role="tab"
                id={`sw-tab-${item.id}`}
                tabIndex={isActive ? 0 : -1}
                aria-selected={isActive}
                aria-controls={`sw-panel-${item.id}`}
                className={`sw-rail-item${isActive ? " active" : ""}`}
                onClick={() => handleSelectSection(item.id)}
                onKeyDown={(ev) => handleNavKeyDown(ev, idx)}
              >
                <span className="sw-rail-item-icon" aria-hidden="true">
                  {item.icon}
                </span>
                <span className="sw-rail-item-label">{item.label}</span>
                {item.badge !== undefined && (
                  <span
                    className={`sw-rail-badge${item.badgeWarn ? " warn" : ""}`}
                  >
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="sw-rail-footer">
          <span className="sw-rail-version">Ollie v{appVersion}</span>
          <span className="kbd">{isMac ? "⌘," : "Ctrl+,"}</span>
        </div>
      </aside>

      {/* Main Content Stage */}
      <section
        className="sw-stage"
        role="tabpanel"
        id={`sw-panel-${activeSection}`}
        aria-labelledby={`sw-tab-${activeSection}`}
      >
        {activeSection === "general" && (
          <GeneralSettingsSection onNavigateSection={handleSelectSection} />
        )}
        {activeSection === "agents" && (
          <div className="sw-embedded-host">
            <AgentsPane key="embedded-cli" embeddedMode="cli" />
          </div>
        )}
        {activeSection === "mcp" && (
          <div className="sw-embedded-host">
            <AgentsPane key="embedded-mcp" embeddedMode="mcp" />
          </div>
        )}
        {activeSection === "shortcuts" && (
          <ShortcutsSection onNavigateSection={handleSelectSection} />
        )}
      </section>
    </div>
  );
};

export default SettingsWorkbench;
