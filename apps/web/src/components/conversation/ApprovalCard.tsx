/**
 * @file 高风险工具调用审批卡片（对应 Fail-Closed 多端协同审批机制）。
 *
 * 增强特性：
 * - 实时倒计时进度条与紧迫态提示（`computeApprovalCountdown`）；
 * - 展开审阅完整 `riskDetail` 命令与 JSON 参数（`formatRiskDetailPreview`）；
 * - 支持「Allow」、「Allow for Session（记住同类自动放行）」与「Deny」三态操作及键盘快捷键提示。
 */
import { useEffect, useState } from "react";
import { ShieldAlertIcon } from "../icons/Icons.tsx";
import {
  computeApprovalCountdown,
  formatRiskDetailPreview,
} from "../../workbench/approvalUtils.ts";

export interface ApprovalCardProps {
  shortCode: string;
  toolName: string;
  targetSummary: string;
  riskDetail?: Record<string, unknown> | undefined;
  createdAt?: string | undefined;
  expiresAt?: string | undefined;
  threadId?: string | undefined;
  compact?: boolean | undefined;
  busy?: boolean | undefined;
  onAllow(options?: { rememberForSession?: boolean }): void;
  onDeny(): void;
}

/** 暖陶土色系待审批操作卡片 */
export function ApprovalCard({
  shortCode,
  toolName,
  targetSummary,
  riskDetail,
  createdAt,
  expiresAt,
  threadId,
  compact = false,
  busy = false,
  onAllow,
  onDeny,
}: ApprovalCardProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!expiresAt) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [expiresAt]);

  const countdown = computeApprovalCountdown(expiresAt, createdAt, nowMs);
  const { commandPreview, jsonText } = formatRiskDetailPreview(riskDetail);

  return (
    <section
      className={`approval-card${compact ? " compact" : ""}${countdown?.urgent ? " is-urgent" : ""}`}
      role="region"
      aria-label={`Approval required for ${toolName} (#${shortCode})`}
    >
      <div className="approval-card-heading">
        <div className="approval-heading-main">
          <span className="approval-attention-icon" aria-hidden="true">
            <ShieldAlertIcon size={compact ? 18 : 22} />
          </span>
          <div className="approval-heading-copy">
            <strong className="approval-label">
              Approval Required · #{shortCode}
            </strong>
            <span className="approval-tool">Tool · {toolName}</span>
          </div>
        </div>
        <div className="approval-heading-meta">
          {countdown && (
            <span
              className={`approval-countdown-pill${countdown.urgent ? " is-urgent" : ""}${countdown.expired ? " is-expired" : ""}`}
            >
              {countdown.label}
            </span>
          )}
          {threadId && (
            <span className="approval-thread-chip" title={threadId}>
              {threadId}
            </span>
          )}
        </div>
      </div>

      {countdown && (
        <div className="approval-countdown-track" aria-hidden="true">
          <div
            className={`approval-countdown-fill${countdown.urgent ? " is-urgent" : ""}`}
            style={{ width: `${countdown.percent}%` }}
          />
        </div>
      )}

      <details className="approval-details" open={!compact}>
        <summary>
          Request details <code>{commandPreview ?? targetSummary}</code>
        </summary>
        <pre className="approval-card-code">{targetSummary}</pre>
        {jsonText && (
          <pre className="approval-card-code approval-risk-json">{jsonText}</pre>
        )}
      </details>

      <div className="approval-actions">
        <button
          type="button"
          className="btn approval-allow"
          disabled={busy || countdown?.expired}
          title="Allow once (⌘Enter)"
          onClick={() => onAllow({ rememberForSession: false })}
        >
          Allow <kbd className="approval-kbd">⌘↵</kbd>
        </button>
        <button
          type="button"
          className="btn btn-secondary approval-allow-session"
          disabled={busy || countdown?.expired}
          title="Allow this request and auto-allow similar commands in this thread"
          onClick={() => onAllow({ rememberForSession: true })}
        >
          Allow for Session
        </button>
        <button
          type="button"
          className="btn approval-deny"
          disabled={busy}
          title="Deny (⌘⌫)"
          onClick={onDeny}
        >
          Deny <kbd className="approval-kbd">⌘⌫</kbd>
        </button>
      </div>
    </section>
  );
}
