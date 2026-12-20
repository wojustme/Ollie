/**
 * @file 高风险工具调用审批卡片（对应 Fail-Closed 多端协同审批机制）。
 *
 * 支持倒计时进度条、会话级记忆白名单、拒绝原因反馈与协议原生审批多选项。
 */
import { useEffect, useState } from "react";
import type { ApprovalOption } from "@ollie/contracts";
import { useI18n } from "../../i18n/index.tsx";
import { ShieldAlertIcon } from "../icons/Icons.tsx";
import {
  computeApprovalCountdown,
  formatRiskDetailPreview,
} from "../../workbench/approvalUtils.ts";

export interface ApprovalDecisionExtras {
  rememberForSession?: boolean;
  reason?: string;
  optionId?: string;
}

export interface ApprovalCardProps {
  shortCode: string;
  toolName: string;
  targetSummary: string;
  threadId?: string | undefined;
  riskDetail?: Record<string, unknown> | undefined;
  options?: readonly ApprovalOption[] | undefined;
  createdAt?: string | undefined;
  expiresAt?: string | undefined;
  /** 紧凑横幅态（对话顶部）vs 完整卡片态（审批中心） */
  compact?: boolean | undefined;
  /** 审批决策提交中，禁用按钮防止重复提交 */
  busy?: boolean | undefined;
  onAllow(extras?: ApprovalDecisionExtras): void;
  onDeny(extras?: ApprovalDecisionExtras): void;
}

/** 暖陶土色系待审批操作卡片 */
export function ApprovalCard({
  shortCode,
  toolName,
  targetSummary,
  threadId,
  riskDetail,
  options,
  createdAt,
  expiresAt,
  compact = false,
  busy = false,
  onAllow,
  onDeny,
}: ApprovalCardProps) {
  const { t } = useI18n();
  const [rememberForSession, setRememberForSession] = useState(false);
  const [denyReason, setDenyReason] = useState("");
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
              {t("approval.required", { code: shortCode })}
            </strong>
            <span className="approval-tool">{t("approval.tool", { name: toolName })}</span>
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
          {t("approval.requestDetails")} <code>{commandPreview ?? targetSummary}</code>
        </summary>
        <pre className="approval-card-code">{targetSummary}</pre>
        {jsonText && (
          <pre className="approval-card-code approval-risk-json">{jsonText}</pre>
        )}
      </details>

      <div className="approval-controls-row">
        <label className="approval-remember-toggle">
          <input
            type="checkbox"
            checked={rememberForSession}
            disabled={busy}
            onChange={(e) => setRememberForSession(e.target.checked)}
          />
          <span>{t("approval.rememberPattern")}</span>
        </label>
        <input
          type="text"
          className="approval-reason-input"
          placeholder={t("approval.denyPlaceholder")}
          value={denyReason}
          disabled={busy}
          onChange={(e) => setDenyReason(e.target.value)}
        />
      </div>

      <div className="approval-actions">
        {options && options.length > 0 ? (
          options.map((opt) => {
            const isAllow = opt.kind === "allow_once" || opt.kind === "allow_always";
            return (
              <button
                key={opt.optionId}
                type="button"
                className={`btn ${isAllow ? "approval-allow" : "approval-deny"}`}
                disabled={busy || (isAllow && countdown?.expired)}
                onClick={() =>
                  isAllow
                    ? onAllow({
                        optionId: opt.optionId,
                        rememberForSession: rememberForSession || opt.kind === "allow_always",
                      })
                    : onDeny({
                        optionId: opt.optionId,
                        ...(denyReason.trim() ? { reason: denyReason.trim() } : {}),
                      })
                }
              >
                {opt.label}
              </button>
            );
          })
        ) : (
          <>
            <button
              type="button"
              className="btn approval-allow"
              disabled={busy || countdown?.expired}
              title={t("approval.allowTitle")}
              onClick={() => onAllow({ rememberForSession })}
            >
              {t("approval.allow")} <kbd className="approval-kbd">⌘↵</kbd>
            </button>
            <button
              type="button"
              className="btn btn-secondary approval-allow-session"
              disabled={busy || countdown?.expired}
              title={t("approval.allowSessionTitle")}
              onClick={() => onAllow({ rememberForSession: true })}
            >
              {t("approval.allowSession")}
            </button>
            <button
              type="button"
              className="btn approval-deny"
              disabled={busy}
              title={t("approval.denyTitle")}
              onClick={() =>
                onDeny({
                  ...(denyReason.trim() ? { reason: denyReason.trim() } : {}),
                })
              }
            >
              {t("approval.deny")} <kbd className="approval-kbd">⌘⌫</kbd>
            </button>
          </>
        )}
      </div>
    </section>
  );
}
