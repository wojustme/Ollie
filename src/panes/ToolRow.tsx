import { useId, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, type LucideIcon } from "lucide-react";
import { useI18n } from "../i18n";

type Tone = "ok" | "warn" | "neutral" | "danger";

interface ToolRowProps {
  icon: LucideIcon;
  name: string;
  serviceId: string;
  description: string;
  status: string;
  tone: Tone;
  enabled: boolean;
  onToggle?: (enabled: boolean) => void;
  toggleDisabled?: boolean;
  expanded: boolean;
  onExpand: () => void;
  action?: ReactNode;
  className?: string;
  children: ReactNode;
}

export function ToolRow({
  icon: Icon, name, serviceId, description, status, tone, enabled, onToggle,
  toggleDisabled, expanded, onExpand, action, className = "", children,
}: ToolRowProps) {
  const { t } = useI18n();
  const id = useId();
  const header = useRef<HTMLDivElement>(null);

  function toggleDetails() {
    onExpand();
    // Closing the previous row can move this header above the viewport.
    requestAnimationFrame(() => header.current?.scrollIntoView({ block: "nearest" }));
  }

  return (
    <section className={`tool-row ${className}`} data-expanded={expanded}>
      <div ref={header} className="tool-row-header">
        <button
          type="button"
          className="tool-row-toggle"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={toggleDetails}
        >
          <span className="tool-row-icon"><Icon size={20} aria-hidden /></span>
          <span className="tool-row-copy">
            <span className="tool-row-title">
              <strong>{name}</strong>
              <code>{serviceId}</code>
            </span>
            <span className="tool-row-description" title={description}>{description}</span>
          </span>
          <span className={`tool-row-status badge badge-${tone}`}>{status}</span>
        </button>
        {action && <div className="tool-row-action">{action}</div>}
        {onToggle && <button
          type="button"
          className={`ui-switch${enabled ? " checked" : ""}`}
          role="switch"
          aria-label={name}
          aria-checked={enabled}
          title={enabled ? t("enabled") : t("mcpDisabled")}
          disabled={toggleDisabled}
          onClick={() => onToggle(!enabled)}
        >
          <span className="ui-switch-thumb" />
        </button>}
        <ChevronRight className="tool-row-chevron" size={16} aria-hidden />
      </div>
      <div id={id} className="tool-row-content" hidden={!expanded}>
        {children}
      </div>
    </section>
  );
}

interface ToolDisclosureProps {
  icon: LucideIcon;
  label: string;
  status?: string;
  tone?: Tone;
  children: ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}

export function ToolDisclosure({
  icon: Icon, label, status, tone = "neutral", children, defaultOpen = false,
  open, onOpenChange, className = "",
}: ToolDisclosureProps) {
  const id = useId();
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const expanded = open ?? internalOpen;
  return (
    <div className={`tool-disclosure ${className}`}>
      <button
        type="button"
        className="tool-disclosure-toggle"
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => {
          if (open === undefined) setInternalOpen(!expanded);
          onOpenChange?.(!expanded);
        }}
      >
        <Icon size={16} aria-hidden />
        <span className="tool-disclosure-label">{label}</span>
        {status && <span className="tool-disclosure-status" data-tone={tone}>{status}</span>}
        <ChevronDown size={15} aria-hidden />
      </button>
      <div className="tool-disclosure-body" id={id} hidden={!expanded}>{children}</div>
    </div>
  );
}
