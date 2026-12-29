import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { HelpCircle, ShieldAlert } from "lucide-react";
import { useI18n } from "../i18n";
import type { ApprovalRequest, QuestionRequest } from "../ipc/types";
import { ApprovalCard } from "./ApprovalCard";
import { QuestionCard } from "./QuestionCard";

interface Props {
  approvals: ApprovalRequest[];
  questions: QuestionRequest[];
  highlightSignal?: number;
}

// Keep unfinished answers mounted while the user checks a different request.
// A request that disappears must never transfer keyboard focus to the next one.
export function PendingRequests({ approvals, questions, highlightSignal = 0 }: Props) {
  const { locale, t } = useI18n();
  const [choice, setChoice] = useState<string>();
  const [highlighted, setHighlighted] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  // The next form may be taller than the previous one. Reveal it only
  // on a deliberate switch, never when a new request arrives.
  useLayoutEffect(() => {
    if (choice) panel.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [choice]);
  useEffect(() => {
    if (!highlightSignal) return;
    panel.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    setHighlighted(true);
    const timer = window.setTimeout(() => setHighlighted(false), 850);
    return () => window.clearTimeout(timer);
  }, [highlightSignal]);
  const zh = locale === "zh-CN";
  const items = [
    ...approvals.map(approval => ({
      key: "a:" + approval.approvalId,
      title: approval.targetSummary,
      label: (zh ? "待审批 " : "Approve ") + approval.shortCode,
      icon: <ShieldAlert size={14} />,
      card: <ApprovalCard approval={approval} />,
    })),
    ...questions.map((question, i) => ({
      key: "q:" + question.questionId,
      title: question.prompt,
      label: (zh ? "待回答 " : "Question ") + (i + 1),
      icon: <HelpCircle size={14} />,
      card: <QuestionCard question={question} />,
    })),
  ];
  const active = items.find(item => item.key === choice) ?? items[0];
  if (!active) return null;
  return (
    <div className={`pending-requests${highlighted ? " is-highlighted" : ""}`} ref={panel}>
      {items.length > 1 && (
        <div className="request-picker" role="group" aria-label={t("tabApprovals")}>
          {items.map(item => (
            <button type="button" key={item.key} title={item.title}
              aria-pressed={item === active} onClick={() => setChoice(item.key)}>
              {item.icon}{item.label}
            </button>
          ))}
        </div>
      )}
      {items.map(item => <div key={item.key} hidden={item !== active}>{item.card}</div>)}
    </div>
  );
}
