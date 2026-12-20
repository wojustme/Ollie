/**
 * @file 结构化交互追问卡片（QuestionCard），对应 Claude `AskUserQuestion` / Codex / ACP 追问请求。
 */
import { useState } from "react";
import type { UserQuestionRecord } from "@ollie/contracts";
import { useI18n } from "../../i18n/index.tsx";
import { MessageSquareIcon } from "../icons/Icons.tsx";

export interface QuestionCardProps {
  question: UserQuestionRecord;
  busy?: boolean;
  onSubmit(answers: Record<string, string | string[]>): void;
  onCancel(): void;
}

export function QuestionCard({ question, busy = false, onSubmit, onCancel }: QuestionCardProps) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [customInputs, setCustomInputs] = useState<Record<string, string>>({});

  const toggleOption = (qId: string, label: string, multiSelect: boolean) => {
    setSelected((prev) => {
      const current = prev[qId] ?? [];
      if (multiSelect) {
        const next = current.includes(label)
          ? current.filter((item) => item !== label)
          : [...current, label];
        return { ...prev, [qId]: next };
      }
      return { ...prev, [qId]: [label] };
    });
  };

  const handleSubmit = () => {
    const answers: Record<string, string | string[]> = {};
    for (const item of question.questions) {
      const picks = [...(selected[item.id] ?? [])];
      const custom = (customInputs[item.id] ?? "").trim();
      if (custom) {
        picks.push(custom);
      }
      if (picks.length > 0) {
        answers[item.id] = item.multiSelect ? picks : picks[0]!;
      }
    }
    onSubmit(answers);
  };

  return (
    <section
      className="approval-card question-card"
      role="region"
      aria-label={`Agent Question #${question.shortCode}`}
    >
      <div className="approval-card-heading">
        <div className="approval-heading-main">
          <span className="approval-attention-icon" aria-hidden="true">
            <MessageSquareIcon size={18} />
          </span>
          <div className="approval-heading-copy">
            <strong className="approval-label">
              {t("question.requested", { code: question.shortCode })}
            </strong>
            <span className="approval-tool">
              {question.title || t("question.defaultSubtitle")}
            </span>
          </div>
        </div>
      </div>

      <div className="question-items-stack">
        {question.questions.map((item) => {
          const picks = selected[item.id] ?? [];
          return (
            <div key={item.id} className="question-item-block">
              {item.header && <div className="question-item-header">{item.header}</div>}
              <p className="question-item-prompt">{item.question}</p>
              {item.options.length > 0 && (
                <div className="question-options-grid">
                  {item.options.map((opt) => {
                    const isPicked = picks.includes(opt.label);
                    return (
                      <button
                        key={opt.label}
                        type="button"
                        disabled={busy}
                        className={`question-option-chip ${isPicked ? "is-selected" : ""}`}
                        onClick={() => toggleOption(item.id, opt.label, Boolean(item.multiSelect))}
                      >
                        <strong>{opt.label}</strong>
                        {opt.description && <span>{opt.description}</span>}
                      </button>
                    );
                  })}
                </div>
              )}
              <input
                type="text"
                className="project-config-input question-custom-input"
                placeholder={t("question.customPlaceholder")}
                value={customInputs[item.id] ?? ""}
                disabled={busy}
                onChange={(e) =>
                  setCustomInputs((prev) => ({ ...prev, [item.id]: e.target.value }))
                }
              />
            </div>
          );
        })}
      </div>

      <div className="approval-actions">
        <button
          type="button"
          className="btn approval-allow"
          disabled={busy}
          onClick={handleSubmit}
        >
          {busy ? t("question.submitting") : t("question.submit")}
        </button>
        <button
          type="button"
          className="btn approval-deny"
          disabled={busy}
          onClick={onCancel}
        >
          {t("question.skip")}
        </button>
      </div>
    </section>
  );
}
