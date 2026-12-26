import React from "react";
import { AlertCircle, Info, AlertTriangle, X } from "lucide-react";
import { dismissToast, useStoreSelector } from "../ipc/store";

export const ToastHost: React.FC = () => {
  const toasts = useStoreSelector((s) => s.toasts);
  if (toasts.length === 0) return null;

  return (
    <div className="toast-host" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast-item ${toast.level}`}>
          {toast.level === "error" ? (
            <AlertCircle size={15} style={{ color: "var(--status-danger)", flexShrink: 0, marginTop: 1 }} />
          ) : toast.level === "warn" ? (
            <AlertTriangle size={15} style={{ color: "var(--status-warn)", flexShrink: 0, marginTop: 1 }} />
          ) : (
            <Info size={15} style={{ color: "var(--accent)", flexShrink: 0, marginTop: 1 }} />
          )}
          <span style={{ flex: 1, lineHeight: 1.4 }}>{toast.message}</span>
          {toast.action && (
            <button
              type="button"
              className="btn btn-xs"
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
            onClick={() => dismissToast(toast.id)}
          >
            <X size={12} />
          </button>
        </div>
      ))}
    </div>
  );
};
