import React, { useRef, useState } from "react";
import { ShieldAlert, ShieldCheck, ChevronDown, ChevronRight, Check, CheckCheck, X, ArrowUpRight } from "lucide-react";
import { useI18n } from "../i18n";
import { approvalChoices, approvalShortcut } from "../ipc/approvals";
import { TOOL_LABELS } from "../ipc/ollieTools";
import { builtinModelName } from "../ipc/builtin";
import { getState, storeActions, useStoreSelector } from "../ipc/store";
import type { ApprovalDecision, ApprovalRequest } from "../ipc/types";
import { asRecord } from "../ipc/wire";
import { toolDisplayName } from "../utils/toolSummary";
import { AgentBadge } from "./AgentBadge";
import { SshLocation, useThreadDestination } from "./SshStatus";

function isPaths(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((path) => typeof path === "string" && path.length > 0);
}

// Make invisible direction changes in untrusted tool arguments legible.
function visibleArgs(text: string) {
  return text.replace(/[\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g,
    c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

function ApprovalDiff({ diff }: { diff: string }) {
  // Keep very large patches fully readable without creating a DOM node for every line.
  const lines = diff.split("\n", 1001);
  if (lines.length > 1000) return <>{diff}</>;
  return <>{lines.map((line, i) => {
    const color = line.startsWith("+") ? "var(--status-ok)" : line.startsWith("-") ? "var(--status-danger)" : undefined;
    return <span key={i} style={{ color }}>{line}{i < lines.length - 1 && "\n"}</span>;
  })}</>;
}

// Check clipping and overlays synchronously: a virtualized card can remain
// mounted outside the scrollport while a different request is on screen.
function targetVisible(card: HTMLElement, forShortcut: boolean) {
  for (const selector of [".gate-card-header", ".gate-card-summary", ".ssh-location"]) {
    const part = card.querySelector<HTMLElement>(selector);
    if (!part) continue;
    const { left, right, top, bottom, width, height } = part.getBoundingClientRect();
    if (!width || !height || (forShortcut && part.scrollHeight > part.clientHeight + 1)) return false;
    for (const y of [top + 2, bottom - 2]) {
      if (!part.contains(document.elementFromPoint((left + right) / 2, y))) return false;
    }
  }
  return true;
}

interface ApprovalCardProps {
  approval: ApprovalRequest;
  threadTitle?: string;
  onJumpToThread?: (threadId: string) => void;
}

export const ApprovalCard: React.FC<ApprovalCardProps> = React.memo(
  ({ approval, threadTitle, onJumpToThread }) => {
    const { t, locale } = useI18n();
    const root = useRef<HTMLDivElement>(null);
    const { ssh, path, ready, thread, project } = useThreadDestination(approval.threadId);
    const [showDetail, setShowDetail] = useState(false);
    const [busy, setBusy] = useState(false);

    const { action, profile, canAllow, canAllowTurn, canAllowSession, canRemember, allowLabel, rememberLabel } =
      approvalChoices(approval, thread, project);
    const recipient = useStoreSelector((s) => action && builtinModelName(s.llmConfig,
      s.turnsByThread[approval.threadId]?.find((turn) => turn.turnId === approval.turnId)?.modelId));
    const { read, write, network, cwd, environmentId, reason, scope } = asRecord(approval.detail);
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
      if (busy || !ready || approval.status !== "pending" || getState().activeModal) return;
      const card = root.current;
      if (!card) return;
      if (decision !== "deny" && !targetVisible(card, false)) {
        // If only the actions are visible, reveal the target before granting.
        card.scrollIntoView({ block: "start", inline: "nearest" });
        card.focus({ preventScroll: true });
        return;
      }
      setBusy(true);
      try {
        await storeActions.resolveApproval(approval.approvalId, decision);
      } finally {
        setBusy(false);
      }
    };

    return (
      <div
        ref={root}
        className={`gate-card approval-card${approval.riskLevel === "high" ? " risk-high" : ""}`}
        role="group"
        tabIndex={0}
        aria-label={`${approval.toolName} · ${riskLabel} · ${approval.shortCode}`}
        onKeyDown={(event) => {
          if (ssh || !ready || busy || getState().activeModal ||
              !event.currentTarget.contains(document.activeElement) ||
              (event.target as Element).closest("input,textarea,select,[contenteditable]")) return;
          const action = approvalShortcut(approval, event.nativeEvent);
          if (!action || !targetVisible(event.currentTarget, true)) return;
          event.preventDefault();
          event.stopPropagation();
          void decide(action);
        }}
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
              {profile ? t("turnPermissions") : toolDisplayName(approval.toolName, !!action, t)}
            </span>
            <span className={`badge ${riskClass}`}>{riskLabel}</span>
            <span className="badge badge-neutral mono">{approval.shortCode}</span>
            <AgentBadge agentId={approval.agentId} />
            {recipient && <span className="badge badge-neutral">{recipient}</span>}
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
        {action?.kind === "invalid" ? (
          <div className="gate-card-summary" role="alert">{t("ollieBadApproval")}</div>
        ) : action?.kind === "external" ? (
          <>
            <div className="gate-card-summary ollie-action-summary" dir="ltr" tabIndex={0}
              role="region" aria-label={t(TOOL_LABELS[action.category])}>
              <div>{t("ollieToolTarget")} · <strong><bdi>{visibleArgs(action.target)}</bdi></strong></div>
              <div>{t(TOOL_LABELS[action.category])} · <bdi>{approval.toolName}</bdi></div>
              <div className="ollie-action-preview">{visibleArgs(JSON.stringify(action.args, null, 2))}</div>
            </div>
            <strong style={{ color: "var(--status-warn)" }}>
              {t(action.category === "computer" || action.category === "browser" ? "ollieScreenWarning"
                : action.category === "mcp" ? "ollieMcpWarning"
                : action.category === "parallel" ? "ollieParallelHint" : "ollieWebWarning")}
            </strong>
          </>
        ) : action ? (
          <>
            <div className="gate-card-summary ollie-action-summary" dir="ltr" tabIndex={0}
              role="region" aria-label={toolDisplayName(approval.toolName, true, t)}>
              <div>{t("ollieApprovalWorkspace")} · <bdi>{action.workspaceRoot}</bdi></div>
              {action.kind === "shell" ? <>
                <div>{t("turnPermissionCwd")} · <bdi>{action.cwd}</bdi> · {t("ollieApprovalTimeout", { seconds: action.timeoutMs / 1000 })}</div>
                <div className="ollie-action-preview">{action.command}</div>
              </> : <>
                <strong><bdi>{action.path}</bdi></strong>
                <div className="ollie-action-preview"><ApprovalDiff diff={action.diff} /></div>
              </>}
            </div>
            {action.kind === "shell" && <strong style={{ color: "var(--status-danger)" }}>{t("ollieShellWarning")}</strong>}
          </>
        ) : profile && canShowProfile ? (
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

        {!action && !ssh && !profile && approval.riskLevel !== "high" && (canAllow || canRemember) && (
          <span className="approval-scope-hint">
            {locale === "zh-CN" ? "聚焦卡片后使用 " : "Focus this card for "}
            {t(canRemember ? "approvalRememberShortcutsHint" : "approvalShortcutsHint")}
          </span>
        )}
        {approval.riskLevel === "high" && !action && !ssh && !profile && (
          <span className="approval-scope-hint">
            {locale === "zh-CN" ? "高风险操作，请核对命令或目标后选择授权范围。" : "High risk. Review the target and choose the scope explicitly."}
          </span>
        )}
        {showDetail && (
          <pre className="tool-card-output" style={{ borderRadius: "var(--radius-sm)", border: "1px solid var(--border-subtle)" }}>
            {JSON.stringify(approval.detail, null, 2)}
          </pre>
        )}

        <div className="gate-card-actions">
          {!action && <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={() => setShowDetail((v) => !v)}
          >
            {showDetail ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>{showDetail ? t("hideDetails") : t("showDetails")}</span>
          </button>}

          <div className="approval-action-group">
            {canAllow && (
              <button
                type="button"
                className="btn btn-sm approval-btn-allow"
                disabled={busy || !ready || (profile && !canShowProfile)}
                title={profile ? t("turnPermissionHint") : (!ssh && allowLabel) || t("allowOnceHint")}
                onClick={() => void decide("allow")}
              >
                <Check size={13} />
                <span>{profile ? t("allowTurn") : t("allowOnce")}</span>
              </button>
            )}
            {canAllowTurn && !ssh && ready && (
              <button
                type="button"
                className="btn btn-sm approval-btn-turn"
                disabled={busy}
                title={t("allowAllTurnHint")}
                onClick={() => void decide("allow_turn")}
              >
                <CheckCheck size={13} />
                <span>{t("allowAllTurn")}</span>
              </button>
            )}
            {canAllowSession && ready && (
              <button
                type="button"
                className="btn btn-sm approval-btn-elevated"
                disabled={busy}
                title={t("allowSessionHint")}
                onClick={() => void decide("allow_session")}
              >
                <ShieldCheck size={13} />
                <span>{t("modeAuto")}</span>
              </button>
            )}
            {canRemember && !ssh && ready && (
              <button
                type="button"
                className="btn btn-sm approval-btn-elevated"
                disabled={busy}
                onClick={() => void decide("allow_always")}
              >
                <ShieldCheck size={13} />
                <span>{rememberLabel ?? t("allowAlways")}</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-danger btn-sm approval-btn-deny"
              disabled={busy || !ready}
              onClick={() => void decide("deny")}
            >
              <X size={13} />
              <span>{t("deny")}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }
);
