import { Copy } from "lucide-react";
import { useI18n } from "../i18n";
import { pushToast } from "../ipc/store";
import type { TurnRecord } from "../ipc/types";

async function copyId(id: string, success: string, failure: string) {
  try {
    await navigator.clipboard.writeText(id);
    pushToast(success, "info", undefined, 1800);
  } catch {
    pushToast(failure, "error");
  }
}

export function CopyThreadId({ threadId, placement, onClose }: {
  threadId: string;
  placement: "sidebar" | "header" | "arena";
  onClose?: () => void;
}) {
  const { t } = useI18n();
  if (!threadId) return null;
  const label = t("copyThreadId");
  const compact = placement === "arena";
  return (
    <button type="button" role={placement === "sidebar" ? "menuitem" : undefined}
      className={compact ? "icon-btn icon-btn-sm" : placement === "sidebar" ? "context-menu-item" : "dropdown-item"}
      aria-label={label} title={`${label} · ${threadId}`}
      onClick={() => {
        void copyId(threadId, t("threadIdCopied"), t("copyIdFailed"));
        onClose?.();
      }}>
      <Copy size={compact ? 14 : 13} aria-hidden="true" />
      {!compact && <span>{label}</span>}
    </button>
  );
}

export function CopyTurnId({ turn }: { turn: Pick<TurnRecord, "turnId" | "seq"> }) {
  const { t } = useI18n();
  if (!turn.turnId) return null;
  const label = `${t("copyTurnId")} · #${turn.seq}`;
  return (
    <button type="button" className="turn-id-copy" aria-label={label}
      title={`${label} · ${turn.turnId}`}
      onClick={() => void copyId(turn.turnId, t("turnIdCopied", { seq: turn.seq }), t("copyIdFailed"))}>
      <span>#{turn.seq}</span>
      <Copy size={12} aria-hidden="true" />
    </button>
  );
}
