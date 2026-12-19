/**
 * 跨会话工具权限审批中心面板组件。
 */

import type { ApprovalRecord } from "@ollie/contracts";
import { ApprovalCard, ShieldAlertIcon } from "../components/index.ts";

export interface ApprovalsPaneProps {
  pendingApprovals: readonly ApprovalRecord[];
  busyApprovalRef: string | null;
  onDecideApproval: (
    approvalRef: string,
    decision: "allowed" | "denied",
    options?: { rememberForSession?: boolean },
  ) => void;
}

export function ApprovalsPane({
  pendingApprovals,
  busyApprovalRef,
  onDecideApproval,
}: ApprovalsPaneProps) {
  if (pendingApprovals.length === 0) {
    return (
      <div className="empty-panel-card">
        <div className="empty-panel-icon">
          <ShieldAlertIcon size={20} />
        </div>
        <h3>All clear</h3>
        <p>No pending tool approvals across your active threads.</p>
      </div>
    );
  }

  return (
    <>
      {pendingApprovals.map((apr) => (
        <ApprovalCard
          key={apr.approvalId}
          shortCode={apr.shortCode}
          toolName={apr.toolName}
          targetSummary={apr.targetSummary}
          riskDetail={apr.riskDetail}
          createdAt={apr.createdAt}
          expiresAt={apr.expiresAt}
          threadId={apr.threadId}
          busy={busyApprovalRef === apr.shortCode}
          onAllow={(opts) => onDecideApproval(apr.shortCode, "allowed", opts)}
          onDeny={() => onDecideApproval(apr.shortCode, "denied")}
        />
      ))}
    </>
  );
}
