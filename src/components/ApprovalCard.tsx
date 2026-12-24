import React, { useState } from "react";
import { ShieldAlert, ChevronDown, ChevronRight, Check, CheckCheck, X, ArrowUpRight } from "lucide-react";
import { useI18n } from "../i18n";
import { storeActions } from "../ipc/store";
import type { ApprovalDecision, ApprovalRequest } from "../ipc/types";
import { AgentBadge } from "./AgentBadge";

interface ApprovalCardProps {
  approval: ApprovalRequest;
  threadTitle?: string;
  focused?: boolean;
  onJumpToThread?: (threadId: string) => void;
}

export const ApprovalCard: React.FC<ApprovalCardProps> = React.memo(
  ({ approval, threadTitle, focused = false, onJumpToThread }) => {
    const { t } = useI18n();
    const [showDetail, setShowDetail] = useState(false);
    const [busy, setBusy] = useState(false);

    const riskClass =
      approval.riskLevel === "high"
        ? "badge-danger"
        : approval.riskLevel === "medium"
          ? "badge-warn"
          : "badge-info";

    const riskLabel =
      approval.riskLevel === "high"
        ? t("riskHigh")
        : approval.riskLevel === "medium"
          ? t("riskMedium")
          : t("riskLow");

    const decide = async (decision: ApprovalDecision) => {
      setBusy(true);
      try {
        await storeActions.resolveApproval(approval.approvalId, decision);
      } finally {
        setBusy(false);
      }
    };

    return (
      <div
        className={`gate-card${approval.riskLevel === "high" ? " risk-high" : ""}`}
        style={
          focused
            ? { boxShadow: "0 0 0 2px var(--accent-soft)" }
            : undefined
        }
      >
        <div className="gate-card-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <ShieldAlert
              size={16}
              style={{
                color:
                  approval.riskLevel === "high"
                    ? "var(--status-danger)"
                    : "var(--status-warn)",
              }}
            />
            <span className="mono" style={{ fontWeight: 700, fontSize: 12.5 }}>
              {approval.toolName}
            </span>
            <span className={`badge ${riskClass}`}>{riskLabel}</span>
            <span className="badge badge-neutral mono">{approval.shortCode}</span>
            <AgentBadge agentId={approval.agentId} />
          </div>

          {threadTitle && onJumpToThread && (
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={() => onJumpToThread(approval.threadId)}
            >
              <span>{threadTitle}</span>
              <ArrowUpRight size={12} />
            </button>
          )}
        </div>

        <div className="gate-card-summary">{approval.targetSummary}</div>

        {showDetail && (
          <pre className="tool-card-output" style={{ borderRadius: "var(--radius-sm)", border: "1px solid var(--border-subtle)" }}>
            {JSON.stringify(approval.detail, null, 2)}
          </pre>
        )}

        <div className="gate-card-actions">
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={() => setShowDetail((v) => !v)}
          >
            {showDetail ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>{showDetail ? t("hideDetails") : t("showDetails")}</span>
          </button>

          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={busy}
              onClick={() => void decide("deny")}
            >
              <X size={13} />
              <span>{t("deny")}</span>
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() => void decide("allow_always")}
            >
              <CheckCheck size={13} />
              <span>{t("allowAlways")}</span>
            </button>
            <button
              type="button"
              className="btn btn-ok btn-sm"
              disabled={busy}
              onClick={() => void decide("allow")}
            >
              <Check size={13} />
              <span>{t("allow")}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }
);
