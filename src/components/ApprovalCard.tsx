import React, { useState } from "react";
import { ShieldAlert, ShieldCheck, ChevronDown, ChevronRight, Check, CheckCheck, X, ArrowUpRight } from "lucide-react";
import { useI18n } from "../i18n";
import { approvalChoices } from "../ipc/approvals";
import { storeActions } from "../ipc/store";
import type { ApprovalDecision, ApprovalRequest } from "../ipc/types";
import { AgentBadge } from "./AgentBadge";
import { SshLocation, useThreadDestination } from "./SshStatus";

function isPaths(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((path) => typeof path === "string" && path.length > 0);
}

interface ApprovalCardProps {
  approval: ApprovalRequest;
  threadTitle?: string;
  focused?: boolean;
  onJumpToThread?: (threadId: string) => void;
}

export const ApprovalCard: React.FC<ApprovalCardProps> = React.memo(
  ({ approval, threadTitle, focused = false, onJumpToThread }) => {
    const { t } = useI18n();
    const { ssh, path, ready } = useThreadDestination(approval.threadId);
    const [showDetail, setShowDetail] = useState(false);
    const [busy, setBusy] = useState(false);

    const { profile, canAllow, canAllowTurn, canRemember, allowLabel, rememberLabel } =
      approvalChoices(approval);
    const { read, write, network, cwd, environmentId, reason, scope } = approval.detail ?? {};
    const canShowProfile =
      scope === "turn" &&
      typeof cwd === "string" &&
      typeof network === "boolean" &&
      isPaths(read) &&
      isPaths(write) &&
      (network || read.length + write.length > 0);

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
              {profile ? t("turnPermissions") : approval.toolName}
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

        {ssh && <SshLocation ssh={ssh} path={path} />}
        {profile && canShowProfile ? (
          <>
            <div className="gate-card-summary" style={{ display: "grid", gap: 5, whiteSpace: "pre-wrap" }}>
              {typeof environmentId === "string" && (
                <div>{t("turnPermissionEnvironment")} · <bdi>{environmentId}</bdi></div>
              )}
              <div>{t("turnPermissionCwd")} · <bdi dir="ltr">{cwd}</bdi></div>
              {typeof reason === "string" && reason && (
                <div>{t("turnPermissionReason")} · <bdi>{reason}</bdi></div>
              )}
              {read.map((path, i) => (
                <div key={`read-${i}`}>
                  <strong>{t("turnPermissionRead")}</strong> · <bdi dir="ltr">{path}</bdi>
                </div>
              ))}
              {write.map((path, i) => (
                <div key={`write-${i}`}>
                  <strong>{t("turnPermissionWrite")}</strong> · <bdi dir="ltr">{path}</bdi>
                </div>
              ))}
              {network && (
                <strong style={{ color: "var(--status-danger)" }}>{t("turnPermissionNetwork")}</strong>
              )}
            </div>
            <span>{t("turnPermissionHint")}</span>
          </>
        ) : (
          <div className="gate-card-summary">{approval.targetSummary}</div>
        )}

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

          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={busy || !ready}
              onClick={() => void decide("deny")}
            >
              <X size={13} />
              <span>{t("deny")}</span>
            </button>
            {canRemember && !ssh && ready && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => void decide("allow_always")}
              >
                <ShieldCheck size={13} />
                <span>{rememberLabel ?? t("allowAlways")}</span>
              </button>
            )}
            {canAllowTurn && !ssh && ready && (
              <button
                type="button"
                className="btn btn-ok-soft btn-sm"
                disabled={busy}
                title={t("allowAllTurnHint")}
                onClick={() => void decide("allow_turn")}
              >
                <CheckCheck size={13} />
                <span>{t("allowAllTurn")}</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-ok btn-sm"
              disabled={busy || !ready || !canAllow || (profile && !canShowProfile)}
              onClick={() => void decide("allow")}
            >
              <Check size={13} />
              <span>{profile ? t("allowTurn") : (!ssh && allowLabel) || t("allowOnce")}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }
);
