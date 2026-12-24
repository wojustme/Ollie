import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Lock } from "lucide-react";

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  description?: string;
  dotColor?: string;
  badge?: string;
  disabled?: boolean;
  locked?: boolean;
}

interface SelectProps<T extends string = string> {
  value: T;
  options: SelectOption<T>[];
  onChange: (value: T) => void;
  placeholder?: string;
  disabled?: boolean;
  size?: "default" | "compact";
  prefix?: React.ReactNode;
  ariaLabel?: string;
  className?: string;
  style?: React.CSSProperties;
  menuMinWidth?: number;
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
  placeholder = "Select…",
  disabled = false,
  size = "default",
  prefix,
  ariaLabel,
  className = "",
  style,
  menuMinWidth,
  maxWidth,
}: SelectProps<T>) {
  const [open, setOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const [menuPos, setMenuPos] = useState<MenuPos | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const selectedOption = useMemo(
    () => options.find((o) => o.value === value) ?? null,
    [options, value]
  );

  const computePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const gap = 6;
    const margin = 10;

    const estimatedItemHeight = options.some((o) => o.description) ? 44 : 32;
    const estimatedHeight = Math.min(280, options.length * estimatedItemHeight + 12);

    const spaceBelow = vh - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    const openTop = spaceBelow < Math.min(estimatedHeight, 180) && spaceAbove > spaceBelow;

    const availHeight = openTop ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(120, Math.min(288, availHeight));

    const minW = menuMinWidth ?? (size === "compact" ? 176 : rect.width);
    const width = Math.min(vw - margin * 2, Math.max(rect.width, minW));

    let left = rect.left;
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
  }, [menuMinWidth, options, size]);

  useLayoutEffect(() => {
    if (!open) {
      setMenuPos(null);
      return;
    }
    computePosition();
    const selectedIdx = options.findIndex((o) => o.value === value && !o.disabled);
    setHighlightIdx(selectedIdx >= 0 ? selectedIdx : options.findIndex((o) => !o.disabled));
  }, [open, computePosition, options, value]);

  useEffect(() => {
    if (!open) return;

    const onMouseDown = (ev: MouseEvent) => {
      const target = ev.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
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
      } else if (ev.key === "ArrowDown") {
        ev.preventDefault();
        setHighlightIdx((prev) => {
          for (let step = 1; step <= options.length; step++) {
            const idx = (prev + step + options.length) % options.length;
            if (!options[idx]?.disabled) return idx;
          }
          return prev;
        });
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        setHighlightIdx((prev) => {
          for (let step = 1; step <= options.length; step++) {
            const idx = (prev - step + options.length) % options.length;
            if (!options[idx]?.disabled) return idx;
          }
          return prev;
        });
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

    document.addEventListener("mousedown", onMouseDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      document.removeEventListener("mousedown", onMouseDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [open, options, highlightIdx, onChange, computePosition]);

  // Scroll highlighted option into view
  useEffect(() => {
    if (!open || highlightIdx < 0 || !menuRef.current) return;
    const item = menuRef.current.querySelector<HTMLElement>(
      `[data-option-idx="${highlightIdx}"]`
    );
    item?.scrollIntoView({ block: "nearest" });
  }, [open, highlightIdx]);

  const handleTriggerKeyDown = (ev: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp" || ev.key === "Enter" || ev.key === " ") {
      if (!open) {
        ev.preventDefault();
        setOpen(true);
      }
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        disabled={disabled}
        className={`ui-select-trigger${size === "compact" ? " compact" : ""}${open ? " open" : ""}${className ? ` ${className}` : ""}`}
        style={{ ...style, maxWidth }}
        onClick={() => !disabled && setOpen((v) => !v)}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="ui-select-value">
          {prefix && <span className="ui-select-prefix">{prefix}</span>}
          {selectedOption?.dotColor && (
            <span
              className="ui-select-dot"
              style={{ background: selectedOption.dotColor }}
            />
          )}
          <span className="ui-select-label">
            {selectedOption ? selectedOption.label : placeholder}
          </span>
        </span>
        <ChevronDown size={size === "compact" ? 12 : 14} className="ui-select-chevron" />
      </button>

      {open &&
        menuPos &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            className={`ui-select-popover placement-${menuPos.placement}`}
            style={{
              top: menuPos.top,
              left: menuPos.left,
              width: menuPos.width,
              maxHeight: menuPos.maxHeight,
            }}
          >
            {options.length === 0 ? (
              <div className="ui-select-empty">—</div>
            ) : (
              options.map((opt, idx) => {
                const isSelected = opt.value === value;
                const isHighlighted = idx === highlightIdx;
                return (
                  <button
                    key={`${opt.value}-${idx}`}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-option-idx={idx}
                    disabled={opt.disabled}
                    className={`ui-select-option${isSelected ? " selected" : ""}${isHighlighted ? " highlighted" : ""}`}
                    onMouseEnter={() => !opt.disabled && setHighlightIdx(idx)}
                    onClick={() => {
                      if (opt.disabled) return;
                      onChange(opt.value);
                      setOpen(false);
                      triggerRef.current?.focus();
                    }}
                  >
                    <span className="ui-select-option-main">
                      {opt.dotColor && (
                        <span
                          className="ui-select-dot"
                          style={{ background: opt.dotColor }}
                        />
                      )}
                      <span className="ui-select-option-texts">
                        <span className="ui-select-option-label">{opt.label}</span>
                        {opt.description && (
                          <span className="ui-select-option-desc">
                            {opt.description}
                          </span>
                        )}
                      </span>
                    </span>
                    <span className="ui-select-option-trail">
                      {opt.badge && (
                        <span className="ui-select-option-badge">{opt.badge}</span>
                      )}
                      {opt.locked && (
                        <Lock size={11} style={{ color: "var(--ink-muted)" }} />
                      )}
                      {isSelected && (
                        <Check size={13} className="ui-select-check" />
                      )}
                    </span>
                  </button>
                );
              })
            )}
          </div>,
          document.body
        )}
    </>
  );
}
