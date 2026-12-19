/**
 * @file 高风险工具调用审批卡片（对应 Fail-Closed 多端协同审批机制）。
 *
 * 复用场景：
 * - **紧凑横幅模式（`compact={true}`）**：固定在当前对话页顶栏下方，默认折叠参数详情，
 *   让用户在不离开对话流的前提下快速批准（Allow）或拒绝（Deny）；
 * - **完整列表模式（`compact={false}`）**：渲染在 Approvals 标签页中，默认展开目标参数原文，
 *   展示跨端一致的短审批码（`#shortCode`）与所属会话标识。
 */
import { ShieldAlertIcon } from "../icons/Icons.tsx";

export interface ApprovalCardProps {
  /** 跨 Web / Desktop / TUI / IM 通用的短审批码（如 `A104`） */
  shortCode: string;
  toolName: string;
  /** 待执行命令或目标文件路径摘要 */
  targetSummary: string;
  threadId?: string;
  /** 紧凑横幅态（对话顶部）vs 完整卡片态（审批中心） */
  compact?: boolean;
  /** 审批决策提交中，禁用双按钮防止重复提交 */
  busy?: boolean;
  onAllow(): void;
  onDeny(): void;
}

/** 暖陶土色系待审批操作卡片 */
export function ApprovalCard({
  shortCode,
  toolName,
  targetSummary,
  threadId,
  compact = false,
  busy = false,
  onAllow,
  onDeny,
}: ApprovalCardProps) {
  return (
    <section
      className={`approval-card${compact ? " compact" : ""}`}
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
        {threadId && (
          <span className="approval-thread-chip" title={threadId}>
            {threadId}
          </span>
        )}
      </div>

      <details className="approval-details" open={!compact}>
        <summary>
          Request details <code>{targetSummary}</code>
        </summary>
        <pre className="approval-card-code">{targetSummary}</pre>
      </details>

      <div className="approval-actions">
        <button
          type="button"
          className="btn approval-allow"
          disabled={busy}
          onClick={onAllow}
        >
          Allow
        </button>
        <button
          type="button"
          className="btn approval-deny"
          disabled={busy}
          onClick={onDeny}
        >
          Deny
        </button>
      </div>
    </section>
  );
}
