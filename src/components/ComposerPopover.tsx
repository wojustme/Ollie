import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

interface ComposerPopoverProps {
  label: string;
  title?: string;
  buttonClass?: string;
  panelClass?: string;
  alignRight?: boolean;
  disabled?: boolean;
  trigger: ReactNode;
  children: (dismiss: () => void) => ReactNode;
}

// Keep the panel in the toolbar so the anchor follows changes in editor height.
// Select renders its own listbox in a portal above the panel.
export function ComposerPopover({
  label,
  title,
  buttonClass,
  panelClass,
  alignRight,
  disabled,
  trigger,
  children,
}: ComposerPopoverProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  function dismiss() {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    if (disabled) setOpen(false);
    else if (open) {
      root.current
        ?.querySelector<HTMLElement>(".composer-popover button:not(:disabled):not(.config-close)")
        ?.focus({ preventScroll: true });
    }
  }, [open, disabled]);

  useEffect(() => {
    if (!open) return;
    function onOutside(event: Event) {
      const target = event.target;
      if (
        !(target instanceof Element) ||
        root.current?.contains(target) ||
        (panelClass === "composer-config-panel" && target.closest(".sidebar-resizer")) ||
        target.closest(".ui-select-popover")
      )
        return;
      setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      // Escape in a nested listbox is handled by Select during capture.
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) {
        event.preventDefault();
        dismiss();
      }
    }
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("focusin", onOutside, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onOutside, true);
      document.removeEventListener("focusin", onOutside, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, panelClass]);

  return (
    <div className="composer-anchor" ref={root}>
      <button
        type="button"
        ref={button}
        className={buttonClass ?? "icon-btn"}
        title={title ?? label}
        aria-label={label}
        aria-haspopup="dialog"
        aria-controls={open ? id : undefined}
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        {trigger}
      </button>
      {open && !disabled && (
        <div
          role="dialog"
          aria-label={label}
          id={id}
          className={`composer-popover ${alignRight ? "align-right" : ""} ${panelClass ?? ""}`}
        >
          {children(dismiss)}
        </div>
      )}
    </div>
  );
}
