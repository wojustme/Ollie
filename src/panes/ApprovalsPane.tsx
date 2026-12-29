import React, { useEffect, useMemo, useRef } from "react";
import { ShieldCheck } from "lucide-react";
import { useI18n } from "../i18n";
import { storeActions, useStoreSelector } from "../ipc/store";
import { ApprovalCard } from "../components/ApprovalCard";
import { QuestionCard } from "../components/QuestionCard";
import "./approvals.css";

export const ApprovalsPane: React.FC = () => {
  const { t, locale } = useI18n();
  const pendingApprovals = useStoreSelector((s) => s.pendingApprovals);
  const pendingQuestions = useStoreSelector((s) => s.pendingQuestions);
  const threads = useStoreSelector((s) => s.threads);
  const inbox = useRef<HTMLDivElement>(null);
  const modalOpen = useStoreSelector((s) => s.activeModal !== null);

  const threadTitleById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const th of threads) map[th.threadId] = th.title;
    return map;
  }, [threads]);

  // Navigation moves actual DOM focus. Only the card itself handles decisions.
  useEffect(() => {
    if (modalOpen || !pendingApprovals.length) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey ||
          event.isComposing || (event.target instanceof Element &&
            event.target.closest("input,textarea,select,[contenteditable],[role=listbox],[role=dialog]"))) return;
      const direction = event.key === "j" || event.key === "ArrowDown" ? 1
        : event.key === "k" || event.key === "ArrowUp" ? -1 : 0;
      if (!direction || !inbox.current) return;
      const cards = Array.from(inbox.current.querySelectorAll<HTMLElement>(".approval-card"));
      const index = cards.findIndex(card => card.contains(document.activeElement));
      const next = cards[Math.max(0, Math.min(cards.length - 1, index + direction))];
      if (!next) return;
      event.preventDefault();
      next.focus({ preventScroll: true });
      next.scrollIntoView({ block: "nearest" });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pendingApprovals.length, modalOpen]);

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
    <div className="inbox-pane" ref={inbox}>
      <div className="inbox-inner">
        {pendingApprovals.length > 0 && (
          <section>
            <div className="section-heading">
              <span>
                {t("approvalsInbox")} ({pendingApprovals.length})
              </span>
              <span style={{ fontSize: 11.5, fontWeight: 500, textTransform: "none" }}>
                {locale === "zh-CN" ? "J / K 选择审批卡 · 仅在卡片内使用快捷键" : "J / K to focus a card · Shortcuts apply within the card"}
              </span>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {pendingApprovals.map((appr) => (
                <ApprovalCard
                  key={appr.approvalId}
                  approval={appr}
                  threadTitle={threadTitleById[appr.threadId]}
                  onJumpToThread={jumpToThread}
                />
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
