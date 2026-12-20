/**
 * @file 通用无障碍下拉选择器（Portal 定位 + 视口碰撞翻转 + 完整键盘导航）。
 *
 * 架构要点：
 * 1. 下拉菜单通过 `createPortal(..., document.body)` 渲染在 `z-index: 120`，彻底规避
 *    侧栏/弹窗/卡片 `overflow: hidden` 裁切问题；
 * 2. 菜单节点标记 `data-ui-select-menu="true"`，供外层弹窗（`ModelSettingsPopover`、
 *    `CreateProjectModal`、`ProjectSettingsModal`）在 Escape 与点击外部判定时协作让权；
 * 3. 在捕获阶段（capture）拦截键盘上下/Home/End/Enter/Space/Escape，防止在弹窗内部按键冒泡误关弹窗；
 * 4. 根据触发器上下剩余视口空间自动翻转方向（bottom <-> top）并钳制水平坐标与最大高度。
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
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../i18n/index.tsx";

export type UiSelectBadgeTone = "success" | "warning" | "danger" | "muted";

export interface UiSelectBadge {
  label: string;
  tone: UiSelectBadgeTone;
  title?: string;
}

export interface UiSelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
  badge?: UiSelectBadge;
  prefix?: ReactNode;
}

export interface UiSelectProps {
  label: string;
  value: string;
  onValueChange(value: string): void;
  options: readonly UiSelectOption[];
  placeholder?: string;
  disabled?: boolean;
  size?: "default" | "compact";
  /** 首选弹出方向，视口空间不足时会自动向反方向翻转 */
  side?: "top" | "bottom";
  /** 水平对齐基准：start 对齐触发器左缘，end 对齐右缘 */
  align?: "start" | "end";
  className?: string;
  menuClassName?: string;
  /** 为 true 时触发器只展示箭头（如发送分体按钮右侧快捷键下拉） */
  hideValue?: boolean;
  ariaLabel?: string;
}

interface MenuPosition {
  top: number;
  left: number;
  minWidth: number;
  maxHeight: number;
  side: "top" | "bottom";
}

const VIEWPORT_PADDING = 12;
const SIDE_OFFSET = 6;
const MAX_MENU_HEIGHT = 300;

/** 沿指定方向循环查找下一个可用（非 disabled）选项索引，全部禁用时返回 -1 */
function findNextEnabledIndex(
  options: readonly UiSelectOption[],
  startIndex: number,
  direction: 1 | -1,
): number {
  const count = options.length;
  if (count === 0) return -1;
  for (let step = 0; step < count; step += 1) {
    const idx = (startIndex + direction * step + count) % count;
    if (!options[idx]?.disabled) return idx;
  }
  return -1;
}

/** 查找第一个或最后一个可用选项索引（用于 Home / End 及初始聚焦） */
function findEdgeEnabledIndex(
  options: readonly UiSelectOption[],
  edge: "first" | "last",
): number {
  if (edge === "first") {
    return options.findIndex((opt) => !opt.disabled);
  }
  for (let i = options.length - 1; i >= 0; i -= 1) {
    if (!options[i]?.disabled) return i;
  }
  return -1;
}

/** 暖米纸风格定制下拉选择器，替代原生 `<select>` 以支持前缀图标、副描述与状态徽标 */
export function UiSelect({
  label,
  value,
  onValueChange,
  options,
  placeholder,
  disabled = false,
  size = "default",
  side = "bottom",
  align = "start",
  className,
  menuClassName,
  hideValue = false,
  ariaLabel,
}: UiSelectProps) {
  const { t } = useI18n();
  const resolvedPlaceholder = placeholder ?? t("common.selectPlaceholder");
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const [position, setPosition] = useState<MenuPosition | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Array<HTMLDivElement | null>>([]);
  const menuId = useId();

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value),
    [options, value],
  );

  const selectedIndex = useMemo(
    () => options.findIndex((opt) => opt.value === value),
    [options, value],
  );

  const closeMenu = useCallback((refocusTrigger: boolean) => {
    setOpen(false);
    if (refocusTrigger) {
      requestAnimationFrame(() => {
        triggerRef.current?.focus();
      });
    }
  }, []);

  /** 打开菜单并将键盘高亮定位到当前选中项或首/尾可用项 */
  const openMenu = useCallback(
    (initialEdge?: "first" | "last") => {
      if (disabled) return;
      let nextIndex = -1;
      if (initialEdge) {
        nextIndex = findEdgeEnabledIndex(options, initialEdge);
      } else if (selectedIndex >= 0 && !options[selectedIndex]?.disabled) {
        nextIndex = selectedIndex;
      } else {
        nextIndex = findEdgeEnabledIndex(options, "first");
      }
      setHighlightedIndex(nextIndex);
      setOpen(true);
    },
    [disabled, options, selectedIndex],
  );

  const commitSelection = useCallback(
    (index: number) => {
      const opt = options[index];
      if (!opt || opt.disabled) return;
      onValueChange(opt.value);
      closeMenu(true);
    },
    [closeMenu, onValueChange, options],
  );

  /**
   * 实时测量触发器与菜单尺寸，执行视口碰撞检测与方向翻转：
   * 首选方向剩余空间不足且对侧空间更大时自动翻转，避免菜单被窗口边界截断。
   */
  const updatePosition = useCallback(() => {
    const triggerEl = triggerRef.current;
    if (!triggerEl) return;

    const triggerRect = triggerEl.getBoundingClientRect();
    const menuEl = menuRef.current;
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;

    const spaceBelow = Math.max(0, viewportH - triggerRect.bottom - SIDE_OFFSET - VIEWPORT_PADDING);
    const spaceAbove = Math.max(0, triggerRect.top - SIDE_OFFSET - VIEWPORT_PADDING);

    const measuredHeight = menuEl ? Math.min(menuEl.scrollHeight + 12, MAX_MENU_HEIGHT) : 200;
    let resolvedSide: "top" | "bottom" = side;
    if (side === "bottom" && spaceBelow < measuredHeight && spaceAbove > spaceBelow) {
      resolvedSide = "top";
    } else if (side === "top" && spaceAbove < measuredHeight && spaceBelow > spaceAbove) {
      resolvedSide = "bottom";
    }

    const availableHeight = resolvedSide === "bottom" ? spaceBelow : spaceAbove;
    const maxHeight = Math.max(110, Math.min(MAX_MENU_HEIGHT, availableHeight));
    const effectiveHeight = menuEl
      ? Math.min(menuEl.offsetHeight, maxHeight)
      : Math.min(measuredHeight, maxHeight);

    const top =
      resolvedSide === "bottom"
        ? Math.min(triggerRect.bottom + SIDE_OFFSET, viewportH - effectiveHeight - VIEWPORT_PADDING)
        : Math.max(VIEWPORT_PADDING, triggerRect.top - SIDE_OFFSET - effectiveHeight);

    const minWidth = Math.max(triggerRect.width, hideValue ? 210 : 180);
    const menuWidth = menuEl ? Math.max(menuEl.offsetWidth, minWidth) : minWidth;

    let left =
      align === "end"
        ? triggerRect.right - menuWidth
        : triggerRect.left;

    const maxLeft = Math.max(VIEWPORT_PADDING, viewportW - menuWidth - VIEWPORT_PADDING);
    left = Math.min(Math.max(VIEWPORT_PADDING, left), maxLeft);

    setPosition({
      top,
      left,
      minWidth: Math.min(minWidth, viewportW - VIEWPORT_PADDING * 2),
      maxHeight,
      side: resolvedSide,
    });
  }, [align, hideValue, side]);

  // 菜单展开后在布局帧与下一渲染帧各校准一次位置，并跟随窗口缩放/任意滚动容器重算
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
  }, [open, updatePosition, options.length]);

  // 展开态全局监听：捕获阶段处理外部点击关闭与 Listbox 键盘导航
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      closeMenu(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
        return;
      }
      if (event.key === "Tab") {
        closeMenu(false);
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        setHighlightedIndex((prev) =>
          prev < 0
            ? findEdgeEnabledIndex(options, "first")
            : findNextEnabledIndex(options, prev + 1, 1),
        );
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        setHighlightedIndex((prev) =>
          prev < 0
            ? findEdgeEnabledIndex(options, "last")
            : findNextEnabledIndex(options, prev - 1, -1),
        );
        return;
      }
      if (event.key === "Home") {
        event.preventDefault();
        event.stopPropagation();
        setHighlightedIndex(findEdgeEnabledIndex(options, "first"));
        return;
      }
      if (event.key === "End") {
        event.preventDefault();
        event.stopPropagation();
        setHighlightedIndex(findEdgeEnabledIndex(options, "last"));
        return;
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        if (highlightedIndex >= 0) {
          commitSelection(highlightedIndex);
        }
      }
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [closeMenu, commitSelection, highlightedIndex, open, options]);

  // 键盘移动高亮项时确保其滚动进可视区
  useEffect(() => {
    if (!open || highlightedIndex < 0) return;
    optionRefs.current[highlightedIndex]?.scrollIntoView({ block: "nearest" });
  }, [highlightedIndex, open]);

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled || open) return;
    if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown") {
      event.preventDefault();
      openMenu(undefined);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      openMenu("last");
    }
  };

  const triggerClasses = ["ui-select-trigger", className].filter(Boolean).join(" ");
  const menuClasses = ["ui-dropdown-menu", "ui-select-menu", menuClassName]
    .filter(Boolean)
    .join(" ");

  const menuStyle: CSSProperties = position
    ? {
        position: "fixed",
        top: position.top,
        left: position.left,
        minWidth: position.minWidth,
        maxHeight: position.maxHeight,
      }
    : {
        position: "fixed",
        top: -9999,
        left: -9999,
        visibility: "hidden",
      };

  const activeOptionId =
    highlightedIndex >= 0 ? `${menuId}-opt-${highlightedIndex}` : undefined;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={triggerClasses}
        disabled={disabled}
        data-size={size}
        data-state={open ? "open" : "closed"}
        aria-label={ariaLabel ?? label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => {
          if (open) {
            closeMenu(false);
          } else {
            openMenu();
          }
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        {!hideValue && (
          <span className="ui-select-value-wrap">
            {selectedOption?.prefix && (
              <span className="ui-select-prefix">{selectedOption.prefix}</span>
            )}
            <span className={`ui-select-value${!selectedOption ? " is-placeholder" : ""}`}>
              {selectedOption?.label ?? (value || resolvedPlaceholder)}
            </span>
          </span>
        )}
        <svg
          className="ui-select-chevron"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="m7 10 5 5 5-5"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            id={menuId}
            role="listbox"
            aria-label={label}
            aria-activedescendant={activeOptionId}
            data-ui-select-menu="true"
            data-side={position?.side ?? side}
            className={menuClasses}
            style={menuStyle}
          >
            <div className="ui-select-viewport">
              {options.length === 0 ? (
                <div className="ui-dropdown-empty">{t("common.noOptions")}</div>
              ) : (
                options.map((opt, index) => {
                  const isSelected = opt.value === value;
                  const isHighlighted = index === highlightedIndex;
                  return (
                    <div
                      key={opt.value}
                      ref={(el) => {
                        optionRefs.current[index] = el;
                      }}
                      id={`${menuId}-opt-${index}`}
                      role="option"
                      aria-selected={isSelected}
                      aria-disabled={opt.disabled || undefined}
                      data-state={isSelected ? "checked" : "unchecked"}
                      data-highlighted={isHighlighted ? "" : undefined}
                      data-disabled={opt.disabled ? "" : undefined}
                      className="ui-select-option"
                      onPointerMove={() => {
                        if (!opt.disabled && highlightedIndex !== index) {
                          setHighlightedIndex(index);
                        }
                      }}
                      onClick={(event) => {
                        event.preventDefault();
                        if (!opt.disabled) {
                          commitSelection(index);
                        }
                      }}
                    >
                      <span className="ui-select-check" aria-hidden="true">
                        {isSelected && (
                          <svg
                            width="15"
                            height="15"
                            viewBox="0 0 24 24"
                            fill="none"
                          >
                            <path
                              d="m5 12.5 4.5 4.5L19 7.5"
                              stroke="currentColor"
                              strokeWidth="2.1"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                        )}
                      </span>
                      {opt.prefix && (
                        <span className="ui-select-option-prefix">{opt.prefix}</span>
                      )}
                      <span className="ui-option-copy">
                        <span className="ui-option-label">{opt.label}</span>
                        {opt.description && (
                          <span className="ui-option-description">{opt.description}</span>
                        )}
                      </span>
                      {opt.badge && (
                        <span
                          className="ui-option-badge"
                          data-tone={opt.badge.tone}
                          title={opt.badge.title}
                        >
                          <i aria-hidden="true" />
                          {opt.badge.label}
                        </span>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
