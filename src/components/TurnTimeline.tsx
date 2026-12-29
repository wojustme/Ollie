import React, { useEffect, useMemo, useState } from "react";
import {
  AlertCircle, CheckCircle2, ChevronDown, ChevronRight, Circle, FileDiff,
  ListChecks, PauseCircle, Sparkles, Terminal,
} from "lucide-react";
import { useI18n } from "../i18n";
import { getThreadDiffSummary } from "../ipc/commands";
import { storeActions } from "../ipc/store";
import type { ToolCallRecord, TurnRecord } from "../ipc/types";
import { summarizeTurnToolCalls, toolDisplayName } from "../utils/toolSummary";
import { timelineChanges, timelineToolRows } from "../utils/turnTimeline";
import "./turn-timeline.css";

interface Props {
  turn: TurnRecord;
  live: boolean;
  waiting: string | null;
  builtin: boolean;
  hasSnapshot: boolean;
  renderTool: (call: ToolCallRecord) => React.ReactNode;
}

function Delta({ add, del }: { add: number; del: number }) {
  return (
    <span className="timeline-delta mono">
      <span>+{add}</span> <span>−{del}</span>
    </span>
  );
}

// The footprint records attempted edits. Only a snapshot diff can confirm
// changed paths or line counts. Never use the live worktree for past turns.
function useTurnChanges(threadId: string, seq: number, enabled: boolean) {
  const [summary, setSummary] = useState<ReturnType<typeof timelineChanges> | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!enabled || summary || failed) return;
    let current = true;
    void getThreadDiffSummary(threadId, seq).then(
      (result) => { if (current) setSummary(timelineChanges(result)); },
      () => { if (current) setFailed(true); }
    );
    return () => { current = false; };
  }, [enabled, threadId, seq, summary, failed]);
  return { summary, failed, retry: () => setFailed(false) };
}

export function TurnTimeline({ turn, live, waiting, builtin, hasSnapshot, renderTool }: Props) {
  const { t, locale } = useI18n();
  const zh = locale === "zh-CN";
  const { planItems, toolCalls, reasoningText, footprint } = turn;
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const [showAll, setShowAll] = useState(false);
  const { runningTools, failedTools, deniedTools, recoveredErrors, activePreviewTool } = useMemo(
    () => summarizeTurnToolCalls(toolCalls, turn.status, live),
    [toolCalls, turn.status, live]
  );
  const currentStep = live ? planItems.find((item) => item.status === "in_progress") : null;
  const open = manualOpen ?? (live && ((builtin && planItems.length > 0) ||
    (!waiting && (!turn.assistantText || !!runningTools.length || !!currentStep))));
  const shownTools = useMemo(() => open ? timelineToolRows(toolCalls, live, showAll) : [], [toolCalls, live, showAll, open]);
  const canInspect = hasSnapshot && !live;
  const { summary: saved, failed, retry } = useTurnChanges(turn.threadId, turn.seq, open && canInspect);
  const summary = canInspect ? saved : null;
  const edits = footprint?.filesModified ?? [];
  const finished = planItems.filter((item) => item.status === "completed").length;
  const toolCount = toolCalls.length === 1
    ? t("toolOperationsSingle") : t("toolOperationsCount", { count: toolCalls.length });
  const activeTool = activePreviewTool && runningTools.length > 0 ? activePreviewTool : null;
  const preview = live && !waiting && !open
    ? currentStep?.title || (activeTool && (toolDisplayName(activeTool.name, builtin, t) + " " + activeTool.inputSummary))
    : null;
  const inspect = (path: string | null) =>
    storeActions.toggleDiffDrawer(true, { turnSeq: turn.seq, filePath: path });

  return (
    <div className="turn-timeline">
      <button className="timeline-toggle" type="button" aria-expanded={open} onClick={() => setManualOpen(!open)}>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <strong>{zh ? "执行过程" : "Activity"}</strong>
        {planItems.length > 0 && <span>{t("taskPlan")} {finished}/{planItems.length}</span>}
        {toolCalls.length > 0 && <span>{toolCount}</span>}
        {summary && summary.count > 0 && (
          <span>{t("filesChanged", { count: summary.count })} <Delta add={summary.additions} del={summary.deletions} /></span>
        )}
        {!summary && edits.length > 0 && <span>{zh ? "编辑记录" : "Edit records"} {edits.length}</span>}
        {deniedTools.length > 0 && <span>{t("toolDeniedCount", { count: deniedTools.length })}</span>}
        {failedTools.length > 0 && (
          <span className={recoveredErrors ? "timeline-warn" : "timeline-error"}
            title={recoveredErrors ? t("toolRecoveredErrorsHint") : undefined}>
            <AlertCircle size={13} />
            {t(recoveredErrors ? "toolRecoveredErrorsCount" : "toolErrorsCount", { count: failedTools.length })}
          </span>
        )}
        {!waiting && runningTools.length > 0 && (
          <span className="timeline-active">{t("toolsRunningCount", { count: runningTools.length })}</span>
        )}
        {preview && <span className="timeline-preview" title={preview}>{preview}</span>}
      </button>

      {open && (
        <ol className="timeline-steps">
          {reasoningText && (
            <li>
              <Sparkles size={14} aria-hidden="true" />
              <details open={live && !waiting && !toolCalls.length && !planItems.length && !turn.assistantText}>
                <summary>{t("reasoning")}</summary>
                <div className="thinking-notes">{reasoningText}</div>
              </details>
            </li>
          )}
          {planItems.length > 0 && (
            <li>
              <ListChecks size={15} aria-hidden="true" />
              <div className="timeline-step-title">{t("planProgress")}</div>
              {planItems.map((item) => {
                const done = item.status === "completed";
                const current = currentStep === item;
                return (
                  <div key={item.id} className={`timeline-plan${current ? waiting ? " timeline-warn" : " timeline-active" : ""}`}
                    aria-current={current ? "step" : undefined}>
                    {done ? <CheckCircle2 size={13} className="timeline-done" aria-label={t("turnStatusCompleted")} />
                      : current && waiting ? <PauseCircle size={13} aria-label={waiting} />
                      : <Circle size={12} fill={current ? "currentColor" : "none"} aria-hidden="true" />}
                    <span>{item.title}</span>
                  </div>
                );
              })}
            </li>
          )}
          {toolCalls.length > 0 && (
            <li>
              <Terminal size={14} aria-hidden="true" />
              <div className="timeline-step-title">
                {t("toolCalls")}
                {shownTools.length < toolCalls.length && (
                  <button type="button" className="timeline-action" onClick={() => setShowAll(true)}>
                    {zh ? `展开全部 ${toolCalls.length} 项` : `Show all ${toolCalls.length}`}
                  </button>
                )}
              </div>
              <div className="tool-ops-list">{shownTools.map(renderTool)}</div>
            </li>
          )}
          {(canInspect || edits.length > 0) && (
            <li>
              <FileDiff size={14} aria-hidden="true" />
              <div className="timeline-step-title">
                {canInspect ? (
                  <button type="button" className="timeline-action" onClick={() => inspect(null)}>
                    {t("viewTurnDiff")}
                  </button>
                ) : (zh ? "编辑记录" : "Edit records")}
                {canInspect && !summary && (failed ? (
                  <button type="button" className="timeline-action" onClick={retry}>
                    {zh ? "统计加载失败，重试" : "Stats unavailable. Retry"}
                  </button>
                ) : t("loadingDiff"))}
              </div>
              {summary ? (
                summary.count === 0 ? t("noDiffChanges") : (
                  <>
                    {summary.files.map((file) => (
                      <button key={file.path} type="button" className="timeline-file" title={file.path}
                        onClick={() => inspect(file.path)}>
                        <bdi dir="ltr">{file.path}</bdi>
                        <Delta add={file.additions} del={file.deletions} />
                      </button>
                    ))}
                    {summary.count > summary.files.length && (
                      <button type="button" className="timeline-action" onClick={() => inspect(null)}>
                        {zh ? `查看全部 ${summary.count} 个文件` : `View all ${summary.count} files`}
                      </button>
                    )}
                  </>
                )
              ) : (!canInspect || failed) && edits.length > 0 && (
                <div className="timeline-records mono">
                  {edits.map((path) => <bdi key={path} dir="ltr">{path}</bdi>)}
                </div>
              )}
            </li>
          )}
        </ol>
      )}
    </div>
  );
}
