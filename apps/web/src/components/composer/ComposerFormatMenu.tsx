/**
 * @file 输入框 `Aa` Markdown 格式与快捷键浮层面板。
 *
 * 交互要点：
 * - 触发按钮及格式按钮使用 `onMouseDown={(e) => e.preventDefault()}` 保留编辑器当前文本选区，
 *   点击加粗/斜体/链接可直接包裹用户已选中的文本；
 * - 浮层经 Portal 挂载到 `document.body`（`z-index: 90`），自动检测上方/下方可用空间并钳制水平坐标；
 * - 插入链接子视图对 URL 做 `safeComposerLink` 校验，拒绝非法协议提交。
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import { useI18n, type MessageKey } from "../../i18n/index.tsx";
import { safeComposerLink, type MarkdownFormat } from "./composerDocument.ts";
import type { SendShortcut } from "./ComposerSendGroup.tsx";

export interface ComposerFormatMenuProps {
  disabled?: boolean;
  /** 当前发送快捷键模式，用于动态展示“换行快捷键”提示 */
  sendShortcut?: SendShortcut;
  onFormat(format: MarkdownFormat, href?: string): void;
}

interface FormatItem {
  format: MarkdownFormat;
  icon: string;
  labelKey: MessageKey;
  syntax: string;
}

const FORMAT_ITEMS: readonly FormatItem[] = [
  { format: "heading", icon: "H", labelKey: "format.heading", syntax: "## Space" },
  { format: "bold", icon: "B", labelKey: "format.bold", syntax: "**text**" },
  { format: "italic", icon: "I", labelKey: "format.italic", syntax: "*text*" },
  { format: "code", icon: "‹›", labelKey: "format.code", syntax: "`code`" },
  { format: "list", icon: "•", labelKey: "format.list", syntax: "- Space" },
  { format: "orderedList", icon: "1.", labelKey: "format.orderedList", syntax: "1. Space" },
  { format: "taskList", icon: "☑", labelKey: "format.taskList", syntax: "[ ] Space" },
  { format: "quote", icon: "❯", labelKey: "format.quote", syntax: "> Space" },
  { format: "codeBlock", icon: "{ }", labelKey: "format.codeBlock", syntax: "``` Enter" },
  { format: "link", icon: "↗", labelKey: "format.link", syntax: "[text](url)" },
];

interface PanelPosition {
  top: number;
  left: number;
  maxHeight: number;
}

const VIEWPORT_PADDING = 16;
const SIDE_OFFSET = 10;

/** Markdown 格式快速插入浮层与语法速查表 */
export function ComposerFormatMenu({
  disabled = false,
  sendShortcut = "mod-enter",
  onFormat,
}: ComposerFormatMenuProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  /** 非 null 时切换到链接 URL 输入子视图 */
  const [linkDraft, setLinkDraft] = useState<string | null>(null);
  const [position, setPosition] = useState<PanelPosition | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const panelId = useId();

  const closePanel = useCallback((refocusTrigger: boolean) => {
    setOpen(false);
    setLinkDraft(null);
    if (refocusTrigger) {
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  const applyFormat = (format: MarkdownFormat, href?: string) => {
    onFormat(format, href);
    closePanel(false);
  };

  /** 计算浮层位置：默认优先在输入框上方展开，空间不足时回落到下方 */
  const updatePosition = useCallback(() => {
    const triggerEl = triggerRef.current;
    if (!triggerEl) return;

    const rect = triggerEl.getBoundingClientRect();
    const panelEl = panelRef.current;
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;

    const spaceAbove = Math.max(0, rect.top - SIDE_OFFSET - VIEWPORT_PADDING);
    const spaceBelow = Math.max(
      0,
      viewportH - rect.bottom - SIDE_OFFSET - VIEWPORT_PADDING,
    );

    const estimatedH = panelEl ? panelEl.offsetHeight : 330;
    const placeAbove = spaceAbove >= estimatedH || spaceAbove >= spaceBelow;
    const maxHeight = Math.max(200, placeAbove ? spaceAbove : spaceBelow);
    const effectiveH = Math.min(estimatedH, maxHeight);

    const top = placeAbove
      ? Math.max(VIEWPORT_PADDING, rect.top - SIDE_OFFSET - effectiveH)
      : Math.min(
          rect.bottom + SIDE_OFFSET,
          viewportH - effectiveH - VIEWPORT_PADDING,
        );

    const panelW = panelEl
      ? panelEl.offsetWidth
      : Math.min(340, viewportW - VIEWPORT_PADDING * 2);
    const maxLeft = Math.max(VIEWPORT_PADDING, viewportW - panelW - VIEWPORT_PADDING);
    const left = Math.min(Math.max(VIEWPORT_PADDING, rect.left), maxLeft);

    setPosition({ top, left, maxHeight });
  }, []);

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
  }, [open, updatePosition, linkDraft]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (panelRef.current?.contains(target)) return;
      closePanel(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closePanel(true);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [closePanel, open]);

  const panelStyle: CSSProperties = position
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

  const newlineHint =
    sendShortcut === "enter" ? "Shift+Enter" : "Enter";

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="composer-tool composer-format-trigger"
        disabled={disabled}
        data-state={open ? "open" : "closed"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={t("format.title")}
        title={t("format.title")}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (open) closePanel(false);
          else setOpen(true);
        }}
      >
        Aa
      </button>

      {open &&
        !disabled &&
        createPortal(
          <div
            ref={panelRef}
            id={panelId}
            role="dialog"
            aria-label={t("format.title")}
            className="composer-format-panel"
            style={panelStyle}
          >
            <div className="composer-format-heading">
              <strong>Markdown</strong>
              <span>{t("format.liveHint")}</span>
            </div>

            <div className="composer-format-body">
              {linkDraft !== null ? (
                <div className="composer-link-entry">
                  <label>
                    <span>{t("format.linkUrl")}</span>
                    <input
                      type="url"
                      aria-label={t("format.linkUrl")}
                      placeholder="https://example.com"
                      value={linkDraft}
                      autoFocus
                      onChange={(event) => setLinkDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          if (safeComposerLink(linkDraft)) {
                            applyFormat("link", linkDraft.trim());
                          }
                        }
                      }}
                    />
                  </label>
                  <div className="composer-link-actions">
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setLinkDraft(null)}
                    >
                      {t("common.back")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={!safeComposerLink(linkDraft)}
                      onClick={() => applyFormat("link", linkDraft.trim())}
                    >
                      {t("format.insertLink")}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="composer-format-grid">
                  {FORMAT_ITEMS.map((item) => {
                    const label = t(item.labelKey);
                    const syntax =
                      item.format === "codeBlock"
                        ? `\`\`\` ${newlineHint}`
                        : item.syntax;
                    return (
                      <button
                        key={item.format}
                        type="button"
                        title={`${label} · ${syntax}`}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => {
                          if (item.format === "link") {
                            setLinkDraft("https://");
                          } else {
                            applyFormat(item.format);
                          }
                        }}
                      >
                        <span
                          className={`composer-format-icon format-${item.format}`}
                          aria-hidden="true"
                        >
                          {item.icon}
                        </span>
                        <span>
                          {label}
                          <small>{syntax}</small>
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              <p className="composer-format-hint">
                {t("format.footerHint", { key: newlineHint })}
              </p>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
