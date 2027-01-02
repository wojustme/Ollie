import React, { useMemo, useState } from "react";
import { ChevronDown, ChevronUp, HelpCircle, ShieldAlert } from "lucide-react";
import type {
  ApprovalRequest,
  ProjectRecord,
  QuestionRequest,
  ThreadRecord,
} from "../ipc/types.ts";
import type { RemoteApprovalDecision } from "./model.ts";
import { MobileApprovalCard } from "./MobileApprovalCard.tsx";
import { MobileQuestionCard } from "./MobileQuestionCard.tsx";

export interface MobilePendingRequestsProps {
  approvals: readonly ApprovalRequest[];
  questions: readonly QuestionRequest[];
  thread?: ThreadRecord;
  project?: ProjectRecord;
  canWrite: boolean;
  canApprove: boolean;
  allowElevation: boolean;
  canAnswer: boolean;
  onResolveApproval: (
    approvalId: string,
    decision: RemoteApprovalDecision,
    expectedTurnId: string
  ) => Promise<void>;
  onAnswerQuestion: (questionId: string, answer: string) => Promise<void>;
}

export const MobilePendingRequests: React.FC<MobilePendingRequestsProps> = ({
  approvals,
  questions,
  thread,
  project,
  canWrite,
  canApprove,
  allowElevation,
  canAnswer,
  onResolveApproval,
  onAnswerQuestion,
}) => {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  const items = useMemo(
    () => [
      ...approvals.map((a) => ({
        key: `a:${a.approvalId}`,
        kind: "approval" as const,
        label: `待审批 #${a.shortCode}`,
        approval: a,
      })),
      ...questions.map((q, idx) => ({
        key: `q:${q.questionId}`,
        kind: "question" as const,
        label: `待回答 #${idx + 1}`,
        question: q,
      })),
    ],
    [approvals, questions]
  );

  if (items.length === 0) return null;

  const active = items.find((i) => i.key === selectedKey) ?? items[0]!;

  return (
    <section className="om-pending-dock" aria-label="待处理审批与提问">
      <div className="om-pending-dock-bar">
        <div className="om-pending-picker" role="group" aria-label="切换待处理请求">
          {items.length > 1 ? (
            items.map((item) => (
              <button
                key={item.key}
                type="button"
                className={`om-picker-pill${item.key === active.key ? " active" : ""}`}
                onClick={() => {
                  setSelectedKey(item.key);
                  setCollapsed(false);
                }}
              >
                {item.kind === "approval" ? <ShieldAlert size={12} /> : <HelpCircle size={12} />}
                <span>{item.label}</span>
              </button>
            ))
          ) : (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                fontSize: 12.2,
                fontWeight: 680,
                color: "var(--om-amber)",
              }}
            >
              {active.kind === "approval" ? <ShieldAlert size={13} /> : <HelpCircle size={13} />}
              <span>{active.label}</span>
            </span>
          )}
        </div>

        <button
          type="button"
          className="om-btn ghost sm"
          style={{ minHeight: 26, padding: "0 7px", color: "var(--om-amber)" }}
          onClick={() => setCollapsed((v) => !v)}
        >
          {collapsed ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          <span>{collapsed ? "展开" : "收起"}</span>
        </button>
      </div>

      {!collapsed && (
        <div className="om-pending-body">
          {active.kind === "approval" ? (
            <MobileApprovalCard
              key={active.approval.approvalId}
              approval={active.approval}
              thread={thread}
              project={project}
              canWrite={canWrite}
              canApprove={canApprove}
              allowElevation={allowElevation}
              onResolve={onResolveApproval}
            />
          ) : (
            <MobileQuestionCard
              key={active.question.questionId}
              question={active.question}
              canWrite={canWrite}
              canAnswer={canAnswer}
              onAnswer={onAnswerQuestion}
            />
          )}
        </div>
      )}
    </section>
  );
};
