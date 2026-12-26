import React, { useState } from "react";
import { HelpCircle, Send, ArrowUpRight } from "lucide-react";
import { useI18n } from "../i18n";
import { storeActions } from "../ipc/store";
import type { QuestionRequest } from "../ipc/types";
import { AgentBadge } from "./AgentBadge";
import { SshLocation, useThreadDestination } from "./SshStatus";

interface QuestionCardProps {
  question: QuestionRequest;
  threadTitle?: string;
  onJumpToThread?: (threadId: string) => void;
}

export const QuestionCard: React.FC<QuestionCardProps> = React.memo(
  ({ question, threadTitle, onJumpToThread }) => {
    const { t } = useI18n();
    const { ssh, path, ready } = useThreadDestination(question.threadId);
    const [selectedIds, setSelectedIds] = useState<string[]>([]);
    const [freeText, setFreeText] = useState("");
    const [busy, setBusy] = useState(false);

    const toggleOption = (id: string) => {
      if (question.allowMultiple) {
        setSelectedIds((prev) =>
          prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
        );
      } else {
        setSelectedIds([id]);
      }
    };

    const submit = async () => {
      const selectedLabels = question.options
        .filter((o) => selectedIds.includes(o.id))
        .map((o) => o.label);
      const parts = [...selectedLabels];
      if (freeText.trim()) parts.push(freeText.trim());
      const answer = parts.join("; ").trim();
      if (!answer) return;

      setBusy(true);
      try {
        await storeActions.answerQuestion(question.questionId, answer);
      } finally {
        setBusy(false);
      }
    };

    const canSubmit = ready && (selectedIds.length > 0 || freeText.trim().length > 0);

    return (
      <div className="gate-card">
        <div className="gate-card-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <HelpCircle size={16} style={{ color: "var(--accent)" }} />
            <span style={{ fontWeight: 650, fontSize: 13 }}>{t("questionGateTitle")}</span>
            <AgentBadge agentId={question.agentId} />
          </div>
          {threadTitle && onJumpToThread && (
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={() => onJumpToThread(question.threadId)}
            >
              <span>{threadTitle}</span>
              <ArrowUpRight size={12} />
            </button>
          )}
        </div>

        {ssh && <SshLocation ssh={ssh} path={path} />}
        <div style={{ fontSize: 13.5, fontWeight: 500, color: "var(--ink-primary)" }}>
          {question.prompt}
        </div>

        {question.options.length > 0 && (
          <div className="question-options">
            {question.options.map((opt) => {
              const isSelected = selectedIds.includes(opt.id);
              return (
                <label
                  key={opt.id}
                  className={`question-option-item${isSelected ? " selected" : ""}`}
                >
                  <input
                    type={question.allowMultiple ? "checkbox" : "radio"}
                    name={`q_${question.questionId}`}
                    checked={isSelected}
                    onChange={() => toggleOption(opt.id)}
                    style={{ marginTop: 3 }}
                  />
                  <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                    <span style={{ fontWeight: 600, fontSize: 12.8 }}>
                      {opt.label}
                    </span>
                    {opt.description && (
                      <span style={{ fontSize: 11.8, color: "var(--ink-muted)" }}>
                        {opt.description}
                      </span>
                    )}
                  </div>
                </label>
              );
            })}
          </div>
        )}

        {question.allowFreeText && (
          <input
            type="text"
            className="input"
            placeholder={t("freeTextPlaceholder")}
            value={freeText}
            onChange={(e) => setFreeText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && canSubmit && !busy) {
                e.preventDefault();
                void submit();
              }
            }}
          />
        )}

        <div style={{ display: "flex", justifyContent: "flex-end" }}>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!canSubmit || busy}
            onClick={() => void submit()}
          >
            <Send size={13} />
            <span>{t("questionSubmit")}</span>
          </button>
        </div>
      </div>
    );
  }
);
