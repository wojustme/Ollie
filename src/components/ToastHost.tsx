import React from "react";
import { AlertCircle, Info, AlertTriangle, X } from "lucide-react";
import { dismissToast, useStoreSelector, type ToastPlacement } from "../ipc/store";

export const ToastHost: React.FC<{ placement?: ToastPlacement }> = ({
  placement = "bottom-right",
}) => {
  const toasts = useStoreSelector((s) => s.toasts);
  const visible = toasts.filter(
    (toast) => (toast.placement ?? "bottom-right") === placement
  );
  if (visible.length === 0) return null;

  const isTop = placement === "top-center";
  const iconMarginTop = isTop ? 0 : 1;

  return (
    <div
      className={isTop ? "toast-host toast-host-top" : "toast-host"}
      role="status"
      aria-live="polite"
    >
      {visible.map((toast) => (
        <div key={toast.id} className={`toast-item ${toast.level}`}>
          {toast.level === "error" ? (
            <AlertCircle size={15} style={{ color: "var(--status-danger)", flexShrink: 0, marginTop: iconMarginTop }} />
          ) : toast.level === "warn" ? (
            <AlertTriangle size={15} style={{ color: "var(--status-warn)", flexShrink: 0, marginTop: iconMarginTop }} />
          ) : (
            <Info size={15} style={{ color: "var(--accent)", flexShrink: 0, marginTop: iconMarginTop }} />
          )}
          <span style={{ flex: 1, lineHeight: 1.4 }}>{toast.message}</span>
          {toast.action && (
            <button
              type="button"
              className="btn btn-xs"
              style={{ flexShrink: 0 }}
              onClick={() => {
                toast.action?.onClick();
                dismissToast(toast.id);
              }}
            >
              {toast.action.label}
            </button>
          )}
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            style={{ flexShrink: 0 }}
            onClick={() => dismissToast(toast.id)}
          >
            <X size={12} />
          </button>
        </div>
      ))}
    </div>
  );
};
