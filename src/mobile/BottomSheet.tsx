import React from "react";
import { X } from "lucide-react";

export interface BottomSheetProps {
  open: boolean;
  title: string;
  onClose: () => void;
  headerRight?: React.ReactNode;
  children: React.ReactNode;
}

export const BottomSheet: React.FC<BottomSheetProps> = ({
  open,
  title,
  onClose,
  headerRight,
  children,
}) => {
  if (!open) return null;
  return (
    <div
      className="om-sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}
    >
      <div className="om-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="om-sheet-handle" aria-hidden="true" />
        <div className="om-sheet-head">
          <h3 className="om-sheet-title">{title}</h3>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            {headerRight}
            <button
              type="button"
              className="om-icon-btn"
              aria-label="关闭"
              onClick={onClose}
            >
              <X size={18} />
            </button>
          </div>
        </div>
        <div className="om-sheet-body">{children}</div>
      </div>
    </div>
  );
};
