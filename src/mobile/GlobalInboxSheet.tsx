import React, { useMemo } from "react";
import { CheckCircle2 } from "lucide-react";
import type { ProjectRecord, ThreadRecord } from "../ipc/types.ts";
import type { RemoteApprovalDecision, RemoteBootstrapSnapshot } from "./model.ts";
import { MobileApprovalCard } from "./MobileApprovalCard.tsx";
import { MobileQuestionCard } from "./MobileQuestionCard.tsx";
import { BottomSheet } from "./BottomSheet.tsx";

export interface GlobalInboxSheetProps {
  open: boolean;
  onClose: () => void;
  snapshot: RemoteBootstrapSnapshot;
  canWrite: boolean;
  onJumpToThread: (threadId: string) => void;
  onResolveApproval: (
    approvalId: string,
    decision: RemoteApprovalDecision,
    expectedTurnId: string
  ) => Promise<void>;
  onAnswerQuestion: (questionId: string, answer: string) => Promise<void>;
}

export const GlobalInboxSheet: React.FC<GlobalInboxSheetProps> = ({
  open,
  onClose,
  snapshot,
  canWrite,
  onJumpToThread,
  onResolveApproval,
  onAnswerQuestion,
}) => {
  const threadById = useMemo(() => {
    const map = new Map<string, ThreadRecord>();
    for (const t of snapshot.threads) map.set(t.threadId, t);
    return map;
  }, [snapshot.threads]);

  const projectById = useMemo(() => {
    const map = new Map<string, ProjectRecord>();
    for (const p of snapshot.projects) map.set(p.projectId, p);
    return map;
  }, [snapshot.projects]);

  const total = snapshot.pendingApprovals.length + snapshot.pendingQuestions.length;

  return (
    <BottomSheet open={open} title={`全局待办中心 (${total})`} onClose={onClose}>
      {total === 0 ? (
        <div className="om-empty-state" style={{ padding: "28px 16px" }}>
          <CheckCircle2 size={28} color="var(--om-green)" />
          <div className="om-empty-title">所有项目均无待审批项</div>
          <div className="om-empty-sub">当任意会话触发权限门禁或 Agent 提问时，将实时汇聚于此。</div>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {snapshot.pendingApprovals.map((approval) => {
            const thread = threadById.get(approval.threadId);
            const project = thread?.projectId ? projectById.get(thread.projectId) : undefined;
            return (
              <div key={approval.approvalId} className="om-card">
                <MobileApprovalCard
                  approval={approval}
                  thread={thread}
                  project={project}
                  canWrite={canWrite}
                  canApprove={snapshot.device.capabilities.approveOnce}
                  allowElevation={snapshot.device.capabilities.elevatePermissions}
                  threadTitle={thread ? `${project ? `${project.name} · ` : ""}${thread.title}` : undefined}
                  onJumpToThread={(tid) => {
                    onClose();
                    onJumpToThread(tid);
                  }}
                  onResolve={onResolveApproval}
                />
              </div>
            );
          })}

          {snapshot.pendingQuestions.map((question) => {
            const thread = threadById.get(question.threadId);
            const project = thread?.projectId ? projectById.get(thread.projectId) : undefined;
            return (
              <div key={question.questionId} className="om-card">
                <MobileQuestionCard
                  question={question}
                  canWrite={canWrite}
                  canAnswer={snapshot.device.capabilities.answer}
                  threadTitle={thread ? `${project ? `${project.name} · ` : ""}${thread.title}` : undefined}
                  onJumpToThread={(tid) => {
                    onClose();
                    onJumpToThread(tid);
                  }}
                  onAnswer={onAnswerQuestion}
                />
              </div>
            );
          })}
        </div>
      )}
    </BottomSheet>
  );
};
