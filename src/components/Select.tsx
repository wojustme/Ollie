import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Loader2, Lock } from "lucide-react";

export type SelectBadgeTone = "neutral" | "accent" | "ok" | "warn" | "danger";

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  description?: string;
  icon?: React.ReactNode;
  dotColor?: string;
  badge?: string;
  badgeTone?: SelectBadgeTone;
  disabled?: boolean;
  locked?: boolean;
}

function optionIcon(option: SelectOption | null) {
  return option?.icon ?? (option?.dotColor && (
    <span className="ui-select-dot" style={{ background: option.dotColor }} />
  ));
}

interface SelectProps<T extends string = string> {
  value: T;
  options: SelectOption<T>[];
  onChange: (value: T) => void;
  onOpen?: () => void;
  placeholder?: string;
  disabled?: boolean;
  loading?: boolean;
  emptyContent?: React.ReactNode | ((close: () => void) => React.ReactNode);
  footer?: React.ReactNode | ((close: () => void) => React.ReactNode);
  size?: "default" | "compact";
  prefix?: React.ReactNode;
  renderValue?: (option: SelectOption<T> | null) => React.ReactNode;
  ariaLabel?: string;
  className?: string;
  style?: React.CSSProperties;
  menuMinWidth?: number;
  menuAlign?: "left" | "right";
  maxWidth?: number | string;
}

interface MenuPos {
  top: number;
  left: number;
  width: number;
  placement: "bottom" | "top";
  maxHeight: number;
}

export function Select<T extends string = string>({
  value,
  options,
  onChange,
  onOpen,
  placeholder = "Select…",
  disabled = false,
  loading = false,
  emptyContent,
  footer,
  size = "default",
  prefix,
  renderValue,
  ariaLabel,
  className = "",
  style,
  menuMinWidth,
  menuAlign = "left",
  maxWidth,
}: SelectProps<T>) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const [highlightValue, setHighlightValue] = useState<T | null>(null);
  const [menuPos, setMenuPos] = useState<MenuPos | null>(null);

  const isDisabled = disabled || loading;

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const closeMenu = useCallback(() => {
    setOpen(false);
  }, []);

  useEffect(() => {
    if (isDisabled && open) {
      setOpen(false);
    }
  }, [isDisabled, open]);

  const selectedOption = useMemo(() => options.find((o) => o.value === value) ?? null, [options, value]);
  // Model discovery can reorder the menu while a user is navigating it.
  // Track the value, including the empty "follow default" choice, across refreshes.
  const highlightIdx = useMemo(() => {
    if (!open) return -1;
    const index = options.findIndex((o) => o.value === (highlightValue ?? value) && !o.disabled);
    if (index >= 0) return index;
    const selected = options.findIndex((o) => o.value === value && !o.disabled);
    return selected >= 0 ? selected : options.findIndex((o) => !o.disabled);
  }, [open, options, highlightValue, value]);

  const computePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const gap = 6;
    const margin = 10;

    const hasDescriptions = options.some((o) => o.description);
    const estimatedItemHeight = hasDescriptions ? 64 : 32;
    const footerExtra = footer ? 40 : 0;
    const estimatedHeight = Math.min(
      320,
      Math.max(52, options.length * estimatedItemHeight + 12) + footerExtra
    );

    const spaceBelow = vh - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    const openTop = spaceBelow < Math.min(estimatedHeight, 180) && spaceAbove > spaceBelow;

    const availHeight = openTop ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(120, Math.min(340, availHeight));

    const defaultMinW = hasDescriptions ? 260 : size === "compact" ? 176 : rect.width;
    const minW = menuMinWidth ?? defaultMinW;
    const width = Math.min(vw - margin * 2, Math.max(rect.width, minW));

    let left = menuAlign === "right" ? rect.right - width : rect.left;
    if (left + width > vw - margin) {
      left = Math.max(margin, rect.right - width);
    }
    if (left < margin) {
      left = margin;
    }

    const top = openTop ? rect.top - gap : rect.bottom + gap;

    setMenuPos({
      top,
      left,
      width,
      placement: openTop ? "top" : "bottom",
      maxHeight,
    });
  }, [footer, menuAlign, menuMinWidth, options, size]);

  useLayoutEffect(() => {
    if (!open) {
      setMenuPos(null);
      setHighlightValue(null);
      return;
    }
    computePosition();
  }, [open, computePosition]);

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (ev.key === "Tab") {
        setOpen(false);
      } else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        const direction = ev.key === "ArrowDown" ? 1 : -1;
        for (let step = 1; step <= options.length; step++) {
          const idx = (highlightIdx + direction * step + options.length) % options.length;
          const option = options[idx];
          if (option && !option.disabled) {
            setHighlightValue(option.value);
            break;
          }
        }
      } else if (ev.key === "Enter" || ev.key === " ") {
        if (highlightIdx >= 0) {
          const opt = options[highlightIdx];
          if (opt && !opt.disabled) {
            ev.preventDefault();
            onChange(opt.value);
            setOpen(false);
            triggerRef.current?.focus();
          }
        }
      }
    };

    const onViewportChange = () => computePosition();

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [open, options, highlightIdx, onChange, computePosition]);

  // Scroll highlighted option into view
  useEffect(() => {
    if (!open || highlightIdx < 0 || !menuRef.current) return;
    const item = menuRef.current.querySelector<HTMLElement>(`[data-option-idx="${highlightIdx}"]`);
    item?.scrollIntoView({ block: "nearest" });
  }, [open, highlightIdx]);

  const handleTriggerKeyDown = (ev: React.KeyboardEvent<HTMLButtonElement>) => {
    // The menu's document capture handler may have just committed this key.
    if (ev.defaultPrevented || isDisabled) return;
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp" || ev.key === "Enter" || ev.key === " ") {
      if (!open) {
        ev.preventDefault();
        onOpen?.();
        setOpen(true);
      }
    }
  };

  const showTriggerBadge =
    !loading &&
    Boolean(selectedOption?.badge) &&
    (selectedOption?.badgeTone === "danger" || selectedOption?.badgeTone === "warn");

  const renderedEmpty = typeof emptyContent === "function" ? emptyContent(closeMenu) : emptyContent;
  const renderedFooter = typeof footer === "function" ? footer(closeMenu) : footer;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && highlightIdx >= 0 ? `${listId}-${highlightIdx}` : undefined}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        disabled={isDisabled}
        className={`ui-select-trigger${size === "compact" ? " compact" : ""}${open ? " open" : ""}${loading ? " loading" : ""}${className ? ` ${className}` : ""}`}
        style={{ ...style, maxWidth }}
        onClick={() => {
          if (isDisabled) return;
          if (!open) onOpen?.();
          setOpen(!open);
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="ui-select-value">
          {prefix && <span className="ui-select-prefix">{prefix}</span>}
          {loading ? (
            <Loader2 size={size === "compact" ? 12 : 13} className="ui-select-spinner spin" />
          ) : optionIcon(selectedOption)}
          {renderValue && !loading ? (
            renderValue(selectedOption)
          ) : (
            <span className="ui-select-label">
              {loading ? placeholder : (selectedOption?.label ?? placeholder)}
            </span>
          )}
        </span>
        {showTriggerBadge && selectedOption?.badge && (
          <span className={`ui-select-trigger-badge tone-${selectedOption.badgeTone}`}>
            {selectedOption.badge}
          </span>
        )}
        <ChevronDown size={size === "compact" ? 12 : 14} className="ui-select-chevron" />
      </button>

      {open &&
        menuPos &&
        createPortal(
          <div
            ref={menuRef}
            id={listId}
            role="listbox"
            className={`ui-select-popover placement-${menuPos.placement}`}
            style={{
              top: menuPos.top,
              left: menuPos.left,
              width: menuPos.width,
              maxHeight: menuPos.maxHeight,
            }}
          >
            <div className="ui-select-options">
              {options.length === 0 ? (
                renderedEmpty ? (
                  <div className="ui-select-empty-custom">{renderedEmpty}</div>
                ) : (
                  <div className="ui-select-empty">—</div>
                )
              ) : (
                options.map((opt, idx) => {
                  const isSelected = opt.value === value;
                  const isHighlighted = idx === highlightIdx;
                  return (
                    <button
                      key={`${opt.value}-${idx}`}
                      type="button"
                      role="option"
                      id={`${listId}-${idx}`}
                      aria-selected={isSelected}
                      data-option-idx={idx}
                      disabled={opt.disabled}
                      className={`ui-select-option${opt.description ? " has-desc" : ""}${isSelected ? " selected" : ""}${isHighlighted ? " highlighted" : ""}`}
                      onMouseMove={() => !isHighlighted && !opt.disabled && setHighlightValue(opt.value)}
                      onClick={() => {
                        if (opt.disabled) return;
                        onChange(opt.value);
                        setOpen(false);
                        triggerRef.current?.focus();
                      }}
                    >
                      <span className="ui-select-option-main">
                        {optionIcon(opt)}
                        <span className="ui-select-option-texts">
                          <span className="ui-select-option-label">{opt.label}</span>
                          {opt.description && (
                            <span className="ui-select-option-desc" title={opt.description}>
                              {opt.description}
                            </span>
                          )}
                        </span>
                      </span>
                      <span className="ui-select-option-trail">
                        {opt.badge && (
                          <span
                            className={`ui-select-option-badge${opt.badgeTone ? ` tone-${opt.badgeTone}` : ""}`}
                          >
                            {opt.badge}
                          </span>
                        )}
                        {opt.locked && <Lock size={11} style={{ color: "var(--ink-muted)" }} />}
                        {isSelected && <Check size={13} className="ui-select-check" />}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
            {renderedFooter && <div className="ui-select-footer">{renderedFooter}</div>}
          </div>,
          document.body
        )}
    </>
  );
}
