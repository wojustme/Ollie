/**
 * @file 折叠式实时任务计划进度条（TurnPlanDrawer），展示归一化后的 Claude TodoWrite / Codex update_plan / ACP plan。
 */
import { useState } from "react";
import type { TurnPlanStep } from "@ollie/contracts";
import { useI18n } from "../../i18n/index.tsx";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon } from "../icons/Icons.tsx";

export interface TurnPlanDrawerProps {
  steps: readonly TurnPlanStep[];
  defaultOpen?: boolean;
}

export function TurnPlanDrawer({ steps, defaultOpen = false }: TurnPlanDrawerProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  if (steps.length === 0) return null;

  const doneCount = steps.filter((s) => s.status === "completed").length;
  const activeStep = steps.find((s) => s.status === "in_progress");

  return (
    <div className="turn-plan-drawer">
      <button
        type="button"
        className="turn-plan-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="turn-plan-toggle-left">
          {open ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
          <strong>{t("plan.title")}</strong>
          <span className="turn-plan-progress">
            {doneCount}/{steps.length}
          </span>
          {activeStep && <span className="turn-plan-active-hint">· {activeStep.title}</span>}
        </span>
      </button>

      {open && (
        <ol className="turn-plan-list">
          {steps.map((step, idx) => (
            <li key={step.id ?? idx} className={`turn-plan-item is-${step.status}`}>
              <span className="turn-plan-marker" aria-hidden="true">
                {step.status === "completed" ? (
                  <CheckIcon size={12} />
                ) : step.status === "in_progress" ? (
                  "●"
                ) : step.status === "skipped" ? (
                  "–"
                ) : (
                  "○"
                )}
              </span>
              <span className="turn-plan-title">{step.title}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
