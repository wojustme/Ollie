/**
 * @file 会话级 `Agent -> Model -> 推理强度` 级联设置浮层。
 *
 * 架构与交互要点：
 * - 触发器以单行紧凑胶囊嵌入输入框工具栏左侧，直观呈现当前 Agent 头像、模型名与推理强度摘要；
 * - 浮层通过 `createPortal(..., document.body)` 渲染在 `z-index: 80`，内部嵌套 3 个 `UiSelect`（`z-index: 120`）；
 * - 外部点击与 Escape 关闭逻辑均显式放行 `[data-ui-select-menu="true"]`，确保先关闭内层下拉而非连带关闭整个浮层。
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../i18n/index.tsx";
import { RefreshCwIcon } from "../icons/Icons.tsx";
import { AgentAvatar } from "../primitives/AgentAvatar.tsx";
import { UiSelect, type UiSelectOption } from "../primitives/UiSelect.tsx";

export interface ModelSettingsAgentItem {
  id: string;
  displayName: string;
  installed: boolean;
}

export interface ModelSettingsModelItem {
  id: string;
  displayName: string;
  contextWindow?: number | null;
  isDefault?: boolean;
}

export interface ModelSettingsModeItem {
  id: string;
  displayName: string;
  description?: string;
}

export interface ModelSettingsPopoverProps {
  agentId: string;
  agentDisplayName: string;
  agents: readonly ModelSettingsAgentItem[];
  modelId: string;
  modelDisplayName: string;
  models: readonly ModelSettingsModelItem[];
  reasoningEffort: string;
  availableEfforts: readonly string[];
  effortLabel?: (effort: string) => string;
  refreshingModels?: boolean;
  onRefreshModels?: () => void;
  disabled?: boolean;
  side?: "top" | "bottom";
  title?: string;
  hint?: string;
  onSelectAgent(agentId: string): void;
  onSelectModel(modelId: string): void;
  onSelectEffort(effort: string): void;
}

interface PopoverPosition {
  top: number;
  left: number;
  maxHeight: number;
  side: "top" | "bottom";
}

const VIEWPORT_PADDING = 16;
const SIDE_OFFSET = 10;

/** 将模型上下文窗口容量格式化为紧凑徽标（如 `200K`、`1M`） */
function formatContextBadge(tokens: number | null | undefined): string | null {
  if (!tokens || tokens <= 0) return null;
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions.toFixed(0) : millions.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

function defaultEffortLabel(effort: string): string {
  if (!effort) return "Auto";
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}

/** 输入框模型与 Agent 级联配置弹窗 */
export function ModelSettingsPopover({
  agentId,
  agentDisplayName,
  agents,
  modelId,
  modelDisplayName,
  models,
  reasoningEffort,
  availableEfforts,
  effortLabel = defaultEffortLabel,
  refreshingModels = false,
  onRefreshModels,
  disabled = false,
  side = "top",
  title = "Session Model Settings",
  hint = "Applies to this thread and subsequent turns",
  onSelectAgent,
  onSelectModel,
  onSelectEffort,
}: ModelSettingsPopoverProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<PopoverPosition | null>(null);
  const [customModelDraft, setCustomModelDraft] = useState("");
  const [showCustomModelInput, setShowCustomModelInput] = useState(false);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const dialogId = useId();

  const closePopover = useCallback((refocusTrigger: boolean) => {
    setOpen(false);
    if (refocusTrigger) {
      requestAnimationFrame(() => {
        triggerRef.current?.focus();
      });
    }
  }, []);

  /** 根据触发器位置与视口边界动态定位浮层，空间不足时自动上下翻转 */
  const updatePosition = useCallback(() => {
    const triggerEl = triggerRef.current;
    if (!triggerEl) return;

    const rect = triggerEl.getBoundingClientRect();
    const popEl = popoverRef.current;
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;

    const spaceAbove = Math.max(0, rect.top - SIDE_OFFSET - VIEWPORT_PADDING);
    const spaceBelow = Math.max(0, viewportH - rect.bottom - SIDE_OFFSET - VIEWPORT_PADDING);

    const estimatedHeight = popEl ? popEl.offsetHeight : 330;
    let resolvedSide: "top" | "bottom" = side;
    if (side === "top" && spaceAbove < estimatedHeight && spaceBelow > spaceAbove) {
      resolvedSide = "bottom";
    } else if (side === "bottom" && spaceBelow < estimatedHeight && spaceAbove > spaceBelow) {
      resolvedSide = "top";
    }

    const availableHeight = resolvedSide === "top" ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(220, availableHeight);
    const effectiveHeight = Math.min(estimatedHeight, maxHeight);

    const top =
      resolvedSide === "top"
        ? Math.max(VIEWPORT_PADDING, rect.top - SIDE_OFFSET - effectiveHeight)
        : Math.min(rect.bottom + SIDE_OFFSET, viewportH - effectiveHeight - VIEWPORT_PADDING);

    const popWidth = popEl ? popEl.offsetWidth : Math.min(460, viewportW - VIEWPORT_PADDING * 2);
    const maxLeft = Math.max(VIEWPORT_PADDING, viewportW - popWidth - VIEWPORT_PADDING);
    const left = Math.min(Math.max(VIEWPORT_PADDING, rect.left), maxLeft);

    setPosition({ top, left, maxHeight, side: resolvedSide });
  }, [side]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const raf = requestAnimationFrame(updatePosition);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, updatePosition, agentId, models.length, availableEfforts.length]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      // 点击内层 UiSelect Portal 菜单时保持当前配置浮层打开
      if (target.closest('[data-ui-select-menu="true"]')) return;
      closePopover(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // 若内层 UiSelect 处于展开态，优先由其捕获处理器响应 Escape
        if (document.querySelector('[data-ui-select-menu="true"]')) return;
        event.preventDefault();
        closePopover(true);
      }
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [closePopover, open]);

  const agentOptions = useMemo<UiSelectOption[]>(
    () =>
      agents.map((agent) => ({
        value: agent.id,
        label: agent.displayName,
        prefix: <AgentAvatar agentId={agent.id} size="xs" />,
        badge: {
          label: agent.installed ? t("common.ready") : t("common.missing"),
          tone: agent.installed ? "success" : "muted",
          title: agent.installed ? t("modelSettings.cliInstalled") : t("modelSettings.cliMissing"),
        },
      })),
    [agents, t],
  );

  const modelOptions = useMemo<UiSelectOption[]>(() => {
    if (models.length === 0) {
      return [
        {
          value: modelId,
          label: modelDisplayName || modelId || t("common.default"),
        },
      ];
    }
    return models.map((model) => {
      const ctxBadge = formatContextBadge(model.contextWindow);
      const option: UiSelectOption = {
        value: model.id,
        label: model.displayName,
      };
      if (model.id !== model.displayName) {
        option.description = model.id;
      }
      if (ctxBadge) {
        option.badge = {
          label: ctxBadge,
          tone: "muted",
          title: t("modelSettings.contextWindowTitle", { size: ctxBadge }),
        };
      } else if (model.isDefault) {
        option.badge = {
          label: t("modelSettings.defaultBadge"),
          tone: "success",
        };
      }
      return option;
    });
  }, [modelDisplayName, modelId, models, t]);

  const effortOptions = useMemo<UiSelectOption[]>(
    () =>
      availableEfforts.map((effort) => ({
        value: effort,
        label: effortLabel(effort),
      })),
    [availableEfforts, effortLabel],
  );

  const summaryText = useMemo(() => {
    if (reasoningEffort) {
      return effortLabel(reasoningEffort);
    }
    return t("common.auto");
  }, [effortLabel, reasoningEffort, t]);

  const popoverStyle: CSSProperties = position
    ? {
        position: "fixed",
        top: position.top,
        left: position.left,
        maxHeight: position.maxHeight,
      }
    : {
        position: "fixed",
        top: -9999,
        left: -9999,
        visibility: "hidden",
      };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="composer-model-trigger"
        disabled={disabled}
        data-state={open ? "open" : "closed"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        aria-label={t("modelSettings.triggerAria")}
        onClick={() => setOpen((prev) => !prev)}
      >
        <AgentAvatar agentId={agentId} size="sm" />
        <span className="composer-agent-name">{agentDisplayName}</span>
        <span className="composer-model-divider" aria-hidden="true" />
        <span className="composer-model-name" title={modelDisplayName || modelId}>
          {modelDisplayName || modelId || t("common.default")}
        </span>
        <span className="composer-model-summary" title={summaryText}>
          {summaryText}
        </span>
        <span className="composer-model-chevron" aria-hidden="true">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
            <path
              d="m7 10 5 5 5-5"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            id={dialogId}
            role="dialog"
            aria-label={title}
            data-side={position?.side ?? side}
            className="model-settings-popover"
            style={popoverStyle}
          >
            <header className="model-settings-heading">
              <div>
                <strong>{title}</strong>
                <p>{t("modelSettings.subtitle")}</p>
              </div>
              <button
                type="button"
                className="model-settings-close"
                aria-label={t("common.close")}
                onClick={() => closePopover(true)}
              >
                ×
              </button>
            </header>

            <div className="model-settings-body">
              <div className="model-settings-field">
                <span className="model-settings-field-label">{t("modelSettings.agent")}</span>
                <UiSelect
                  label={t("modelSettings.agent")}
                  value={agentId}
                  options={agentOptions}
                  onValueChange={onSelectAgent}
                  disabled={disabled || agentOptions.length === 0}
                  side="bottom"
                />
              </div>

              <div className="model-settings-field">
                <div className="model-settings-field-row">
                  <span className="model-settings-field-label">{t("modelSettings.model")}</span>
                  <div className="model-settings-inline-actions">
                    <button
                      type="button"
                      className="model-settings-link-btn"
                      disabled={disabled}
                      onClick={() => {
                        setCustomModelDraft(modelId !== "default" ? modelId : "");
                        setShowCustomModelInput((v) => !v);
                      }}
                    >
                      {showCustomModelInput
                        ? t("modelSettings.pickList")
                        : t("modelSettings.customId")}
                    </button>
                    {onRefreshModels && (
                      <button
                        type="button"
                        className="model-settings-link-btn"
                        disabled={disabled || refreshingModels}
                        title={t("modelSettings.refreshTitle")}
                        onClick={onRefreshModels}
                      >
                        <RefreshCwIcon size={11} />
                        <span>
                          {refreshingModels ? t("common.refreshing") : t("common.refresh")}
                        </span>
                      </button>
                    )}
                  </div>
                </div>
                {showCustomModelInput ? (
                  <form
                    className="custom-model-inline-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const val = customModelDraft.trim();
                      if (val) {
                        onSelectModel(val);
                        setShowCustomModelInput(false);
                      }
                    }}
                  >
                    <input
                      type="text"
                      className="project-config-input project-settings-mono"
                      placeholder={t("modelSettings.customPlaceholder")}
                      value={customModelDraft}
                      disabled={disabled}
                      onChange={(e) => setCustomModelDraft(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="btn btn-secondary"
                      disabled={disabled || !customModelDraft.trim()}
                    >
                      {t("common.apply")}
                    </button>
                  </form>
                ) : (
                  <UiSelect
                    label={t("modelSettings.model")}
                    value={modelId}
                    options={modelOptions}
                    onValueChange={onSelectModel}
                    disabled={disabled || models.length === 0}
                    placeholder={modelDisplayName || t("modelSettings.defaultModel")}
                    side="bottom"
                  />
                )}
              </div>

              <div className="model-settings-field">
                <span className="model-settings-field-label">
                  {t("modelSettings.reasoningEffort")}
                </span>
                <UiSelect
                  label={t("modelSettings.reasoningEffort")}
                  value={reasoningEffort}
                  options={effortOptions}
                  onValueChange={onSelectEffort}
                  disabled={disabled || effortOptions.length === 0}
                  placeholder={t("common.auto")}
                  side="bottom"
                />
              </div>
            </div>

            <footer className="model-settings-footer">
              <small>{hint}</small>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => closePopover(true)}
              >
                {t("common.done")}
              </button>
            </footer>
          </div>,
          document.body,
        )}
    </>
  );
}
