import React, { useEffect, useMemo, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { useI18n } from "../i18n";
import { storeActions, useStoreSelector } from "../ipc/store";
import { ApprovalCard } from "../components/ApprovalCard";
import { approvalChoices } from "../ipc/approvals";
import { QuestionCard } from "../components/QuestionCard";
import { useThreadDestination } from "../components/SshStatus";

export const ApprovalsPane: React.FC = () => {
  const { t } = useI18n();
  const pendingApprovals = useStoreSelector((s) => s.pendingApprovals);
  const pendingQuestions = useStoreSelector((s) => s.pendingQuestions);
  const threads = useStoreSelector((s) => s.threads);
  const [focusIdx, setFocusIdx] = useState(0);
  const focused = pendingApprovals[Math.min(focusIdx, pendingApprovals.length - 1)];
  const choices = focused && approvalChoices(focused);
  const { ssh, ready } = useThreadDestination(focused?.threadId ?? "");
  const modalOpen = useStoreSelector((s) => s.activeModal !== null);

  const threadTitleById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const th of threads) map[th.threadId] = th.title;
    return map;
  }, [threads]);

  // Keyboard shortcuts for focused Fail-Closed approval: A (allow), T (allow_turn), Shift+A (allow_always), D (deny)
  useEffect(() => {
    if (modalOpen || pendingApprovals.length === 0) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;

      const clampedIdx = Math.min(focusIdx, pendingApprovals.length - 1);
      const current = pendingApprovals[clampedIdx];
      if (!current) return;
      const { profile, canAllow, canAllowTurn, canRemember } = approvalChoices(current);

      if (ev.key === "j" || ev.key === "ArrowDown") {
        setFocusIdx((i) => Math.min(pendingApprovals.length - 1, i + 1));
      } else if (ev.key === "k" || ev.key === "ArrowUp") {
        setFocusIdx((i) => Math.max(0, i - 1));
      } else if (!ready || ssh) {
        // Remote decisions must be made on the card showing the target host
        // and worktree, even when a local request just left the queue.
        return;
      } else if (profile && ev.key !== "d") {
        // Expanding the sandbox requires an explicit choice on the card.
        return;
      } else if (ev.key === "A" && ev.shiftKey && canRemember) {
        ev.preventDefault();
        void storeActions.resolveApproval(current.approvalId, "allow_always");
      } else if (ev.key === "t" && !ev.shiftKey && canAllowTurn) {
        ev.preventDefault();
        void storeActions.resolveApproval(current.approvalId, "allow_turn");
      } else if (ev.key === "a" && !ev.shiftKey && canAllow) {
        ev.preventDefault();
        void storeActions.resolveApproval(current.approvalId, "allow");
      } else if (ev.key === "d") {
        ev.preventDefault();
        void storeActions.resolveApproval(current.approvalId, "deny");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pendingApprovals, focusIdx, ssh, ready, modalOpen]);

  const jumpToThread = (threadId: string) => {
    storeActions.selectThread(threadId, { tab: "chat" });
  };

  if (pendingApprovals.length === 0 && pendingQuestions.length === 0) {
    return (
      <div className="empty-state">
        <div className="empty-state-icon">
          <ShieldCheck size={22} />
        </div>
        <h3>{t("noApprovalsTitle")}</h3>
        <p>{t("noApprovalsSubtitle")}</p>
      </div>
    );
  }

  return (
    <div className="inbox-pane">
      <div className="inbox-inner">
        {pendingApprovals.length > 0 && (
          <section>
            <div className="section-heading">
              <span>
                {t("approvalsInbox")} ({pendingApprovals.length})
              </span>
              <span style={{ fontSize: 11.5, fontWeight: 500, textTransform: "none" }}>
                {ready && !ssh && choices?.canAllow && !choices.profile &&
                  t(choices.canRemember ? "approvalShortcutsHint" : "approvalOnceShortcutsHint")}
              </span>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {pendingApprovals.map((appr, idx) => (
                <div key={appr.approvalId} onClick={() => setFocusIdx(idx)}>
                  <ApprovalCard
                    approval={appr}
                    focused={idx === Math.min(focusIdx, pendingApprovals.length - 1)}
                    threadTitle={threadTitleById[appr.threadId]}
                    onJumpToThread={jumpToThread}
                  />
                </div>
              ))}
            </div>
          </section>
        )}

        {pendingQuestions.length > 0 && (
          <section>
            <div className="section-heading">
              <span>
                {t("questionsInbox")} ({pendingQuestions.length})
              </span>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {pendingQuestions.map((q) => (
                <QuestionCard
                  key={q.questionId}
                  question={q}
                  threadTitle={threadTitleById[q.threadId]}
                  onJumpToThread={jumpToThread}
                />
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
