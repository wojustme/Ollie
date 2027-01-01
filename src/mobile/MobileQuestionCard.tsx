import React, { useState } from "react";
import { ArrowUpRight, HelpCircle, Send } from "lucide-react";
import type { QuestionRequest } from "../ipc/types.ts";

export interface MobileQuestionCardProps {
  question: QuestionRequest;
  canWrite: boolean;
  canAnswer: boolean;
  threadTitle?: string;
  onJumpToThread?: (threadId: string) => void;
  onAnswer: (questionId: string, answer: string) => Promise<void>;
}

export const MobileQuestionCard: React.FC<MobileQuestionCardProps> = React.memo(
  ({ question, canWrite, canAnswer, threadTitle, onJumpToThread, onAnswer }) => {
    const [customAnswer, setCustomAnswer] = useState("");
    const [busy, setBusy] = useState(false);

    const interactive = canWrite && canAnswer && question.status === "pending" && !busy;

    const submit = async (value: string) => {
      const trimmed = value.trim();
      if (!trimmed || !interactive) return;
      setBusy(true);
      try {
        await onAnswer(question.questionId, trimmed);
        setCustomAnswer("");
      } finally {
        setBusy(false);
      }
    };

    return (
      <div className="om-approval-card">
        <div className="om-approval-head">
          <div className="om-approval-title-group">
            <div className="om-approval-title">
              <HelpCircle size={15} color="var(--om-blue)" />
              <span>Agent 提问</span>
            </div>
            {threadTitle && onJumpToThread && (
              <button
                type="button"
                className="om-btn ghost sm"
                style={{ alignSelf: "flex-start", padding: "0 4px", minHeight: 24, fontSize: 12 }}
                onClick={() => onJumpToThread(question.threadId)}
              >
                <span>{threadTitle}</span>
                <ArrowUpRight size={12} />
              </button>
            )}
          </div>
        </div>

        <div style={{ fontSize: 13.5, lineHeight: 1.5, color: "var(--om-ink)" }}>
          {question.prompt}
        </div>

        {question.options.length > 0 && (
          <div className="om-option-list">
            {question.options.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className="om-option-row"
                disabled={!interactive}
                onClick={() => void submit(opt.label)}
              >
                <div className="om-option-copy">
                  <span className="om-option-name">{opt.label}</span>
                  {opt.description && <span className="om-option-desc">{opt.description}</span>}
                </div>
              </button>
            ))}
          </div>
        )}

        <form
          style={{ display: "flex", gap: 6 }}
          onSubmit={(e) => {
            e.preventDefault();
            void submit(customAnswer);
          }}
        >
          <input
            type="text"
            className="om-input"
            style={{ minHeight: 36, fontSize: 14 }}
            placeholder="或直接输入自定义回复…"
            value={customAnswer}
            disabled={!interactive}
            onChange={(e) => setCustomAnswer(e.target.value)}
          />
          <button
            type="submit"
            className="om-btn sm blue"
            disabled={!interactive || !customAnswer.trim()}
          >
            <Send size={13} />
            <span>回复</span>
          </button>
        </form>
      </div>
    );
  }
);
