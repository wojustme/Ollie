/**
 * 跨会话工具权限审批中心面板组件。
 *
 * 集中列出所有活跃会话中待人工裁决的高风险操作（Fail-Closed 策略）：
 * - 无待审批项时显示“All clear”安静态；
 * - 每张 `ApprovalCard` 展示短码（兼容 IM 纯文本回复）、工具名、目标摘要与 Allow / Deny 按钮。
 */

import type { ApprovalRecord } from "@ollie/contracts";
import { ApprovalCard, ShieldAlertIcon } from "../components/index.ts";

export interface ApprovalsPaneProps {
  pendingApprovals: readonly ApprovalRecord[];
  /** 当前正在提交裁决请求的审批短码，用于按钮防连点禁用。 */
  busyApprovalRef: string | null;
  onDecideApproval: (approvalRef: string, decision: "allowed" | "denied") => void;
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
          threadId={apr.threadId}
          busy={busyApprovalRef === apr.shortCode}
          onAllow={() => onDecideApproval(apr.shortCode, "allowed")}
          onDeny={() => onDecideApproval(apr.shortCode, "denied")}
        />
      ))}
    </>
  );
}
