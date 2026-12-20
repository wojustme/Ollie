/**
 * 跨会话工具权限审批中心面板组件（含当前会话自动审批白名单管理）。
 */

import type { ApprovalRecord, ThreadRecord } from "@ollie/contracts";
import {
  ApprovalCard,
  ShieldAlertIcon,
  Trash2Icon,
  type ApprovalDecisionExtras,
} from "../components/index.ts";
import { useI18n } from "../i18n/index.tsx";

export interface ApprovalsPaneProps {
  pendingApprovals: readonly ApprovalRecord[];
  activeThread?: ThreadRecord | null;
  /** 当前正在提交裁决请求的审批短码，用于按钮防连点禁用。 */
  busyApprovalRef: string | null;
  onDecideApproval: (
    approvalRef: string,
    decision: "allowed" | "denied",
    extras?: ApprovalDecisionExtras,
  ) => void;
  onRemoveAllowlistPattern?: (pattern: string) => void;
}

export function ApprovalsPane({
  pendingApprovals,
  activeThread = null,
  busyApprovalRef,
  onDecideApproval,
  onRemoveAllowlistPattern,
}: ApprovalsPaneProps) {
  const { t } = useI18n();
  const allowlist = activeThread?.approvalAllowlist ?? [];

  return (
    <div className="approvals-pane-stack">
      {pendingApprovals.length === 0 ? (
        <div className="empty-panel-card">
          <div className="empty-panel-icon">
            <ShieldAlertIcon size={20} />
          </div>
          <h3>{t("approval.allClear")}</h3>
          <p>{t("approval.nonePending")}</p>
        </div>
      ) : (
        pendingApprovals.map((apr) => (
          <ApprovalCard
            key={apr.approvalId}
            shortCode={apr.shortCode}
            toolName={apr.toolName}
            targetSummary={apr.targetSummary}
            threadId={apr.threadId}
            riskDetail={apr.riskDetail}
            {...(apr.options ? { options: apr.options } : {})}
            createdAt={apr.createdAt}
            expiresAt={apr.expiresAt}
            busy={busyApprovalRef === apr.shortCode}
            onAllow={(extras) => onDecideApproval(apr.shortCode, "allowed", extras)}
            onDeny={(extras) => onDecideApproval(apr.shortCode, "denied", extras)}
          />
        ))
      )}

      {activeThread && allowlist.length > 0 && (
        <section className="allowlist-panel">
          <header className="allowlist-panel-head">
            <strong>{t("approval.allowlistTitle", { count: allowlist.length })}</strong>
            <span>{t("approval.allowlistDesc", { title: activeThread.title })}</span>
          </header>
          <div className="allowlist-chips">
            {allowlist.map((pat) => (
              <span key={pat} className="allowlist-chip">
                <code>{pat}</code>
                {onRemoveAllowlistPattern && (
                  <button
                    type="button"
                    className="allowlist-chip-remove"
                    title={t("approval.removePattern", { pattern: pat })}
                    onClick={() => onRemoveAllowlistPattern(pat)}
                  >
                    <Trash2Icon size={11} />
                  </button>
                )}
              </span>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
