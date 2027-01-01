import { useId, useRef, useState, type KeyboardEvent } from "react";
import { Plus } from "lucide-react";
import { useI18n } from "../i18n";
import {
  DEFAULT_BROWSER_USE_SETTINGS,
  DEFAULT_COMPUTER_USE_SETTINGS,
  DEFAULT_PROTOTYPE_USE_SETTINGS,
  useStoreSelector,
} from "../ipc/store";
import type { AppSettings } from "../ipc/types";
import { BrowserUseSection } from "./BrowserUseSection";
import { ComputerUseSection } from "./ComputerUseSection";
import { ExternalMcpSection } from "./ExternalMcpSection";
import { PrototypeUseSection } from "./PrototypeUseSection";
import { SearchFallbackSection } from "./SearchFallbackSection";
import "./tools-pane.css";

const categories = ["builtin", "external"] as const;
type Category = typeof categories[number];

const builtins = [
  {
    id: "browser",
    section: BrowserUseSection,
    enabled: (s: AppSettings) => s.browserUse?.enabled ?? DEFAULT_BROWSER_USE_SETTINGS.enabled,
  },
  {
    id: "computer",
    section: ComputerUseSection,
    enabled: (s: AppSettings) => s.computerUse?.enabled ?? DEFAULT_COMPUTER_USE_SETTINGS.enabled,
  },
  {
    id: "prototype",
    section: PrototypeUseSection,
    enabled: (s: AppSettings) => s.prototypeUse?.enabled ?? DEFAULT_PROTOTYPE_USE_SETTINGS.enabled,
  },
  {
    id: "search",
    section: SearchFallbackSection,
    enabled: (_: AppSettings, searchEnabled: boolean) => searchEnabled,
  },
] as const;

function enabledCounts(settings: AppSettings, searchEnabled: boolean) {
  return {
    builtin: builtins.filter((item) => item.enabled(settings, searchEnabled)).length,
    external: settings.mcpServers?.filter((server) => server.enabled).length ?? 0,
  };
}

export function enabledToolCount(settings: AppSettings, searchEnabled: boolean) {
  const counts = enabledCounts(settings, searchEnabled);
  return counts.builtin + counts.external;
}

export function ToolsPane() {
  const { t } = useI18n();
  const settings = useStoreSelector((s) => s.settings);
  const searchEnabled = useStoreSelector((s) => !!s.llmConfig.searchFallback);
  const servers = settings.mcpServers ?? [];
  const id = useId();
  const [category, setCategory] = useState<Category>("builtin");
  const [openTool, setOpenTool] = useState<typeof builtins[number]["id"] | null>(null);
  const [adding, setAdding] = useState(false);
  const [hasNewDraft, setHasNewDraft] = useState(false);
  const buttons = useRef<Partial<Record<Category, HTMLButtonElement | null>>>({});

  function navigate(event: KeyboardEvent, index: number) {
    const last = categories.length - 1;
    let next: Category | undefined;
    switch (event.key) {
      case "ArrowRight":
        next = categories[index === last ? 0 : index + 1];
        break;
      case "ArrowLeft":
        next = categories[index === 0 ? last : index - 1];
        break;
      case "Home":
        next = categories[0];
        break;
      case "End":
        next = categories[last];
        break;
    }
    if (!next) return;
    event.preventDefault();
    setCategory(next);
    buttons.current[next]?.focus();
  }

  return (
    <>
      <div className="tools-bar">
        <div className="tools-tabs" role="tablist" aria-label={t("agentsModeMcp")}>
          {categories.map((key, index) => (
            <button
              key={key}
              ref={(el) => { buttons.current[key] = el; }}
              type="button"
              role="tab"
              id={`${id}-tab-${key}`}
              aria-controls={`${id}-panel-${key}`}
              aria-selected={category === key}
              tabIndex={category === key ? 0 : -1}
              onClick={() => setCategory(key)}
              onKeyDown={(event) => navigate(event, index)}
            >
              {t(key === "builtin" ? "mcpBuiltinTools" : "mcpExternal")}
              <span className="tab-count">{key === "builtin" ? builtins.length : servers.length}</span>
            </button>
          ))}
        </div>
        <div className="tools-actions">
          <span aria-live="polite">{t("mcpEnabledCount", { count: enabledCounts(settings, searchEnabled)[category] })}</span>
          {category === "external" && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={adding}
              onClick={() => setAdding(true)}
            >
              <Plus size={14} />
              {t(hasNewDraft && !adding ? "mcpContinueAdding" : "mcpAddServer")}
            </button>
          )}
        </div>
      </div>
      {/* Separate scroll containers keep drafts and expansion state when switching categories. */}
      {categories.map((key) => (
        <div
          key={key}
          className="agents-pane-scroll"
          role="tabpanel"
          id={`${id}-panel-${key}`}
          aria-labelledby={`${id}-tab-${key}`}
          hidden={category !== key}
        >
          <div className="tools-list">
            {key === "builtin" ? (
              builtins.map(({ id: tool, section: Section }) => (
                <Section
                  key={tool}
                  expanded={openTool === tool}
                  onExpand={() => setOpenTool((old) => old === tool ? null : tool)}
                />
              ))
            ) : (
              <ExternalMcpSection
                servers={servers}
                adding={adding}
                onAddingChange={setAdding}
                onNewDraftChange={setHasNewDraft}
              />
            )}
          </div>
        </div>
      ))}
    </>
  );
}
