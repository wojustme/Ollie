import React, { useEffect, useState } from "react";
import {
  Ban,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  FileDiff,
  ListChecks,
  Loader2,
  X,
} from "lucide-react";
import type { PlanItem, ToolCallKind, ToolCallRecord } from "../ipc/types.ts";

export interface ToolTimelineProps {
  toolCalls: readonly ToolCallRecord[];
  reasoningText?: string;
  planItems?: readonly PlanItem[];
  isRunning?: boolean;
  hasAssistantText?: boolean;
  onInspectChanges?: () => void;
}

function formatToolActionLabel(call: ToolCallRecord): string {
  const running = call.status === "running";
  const prefixByKind: Record<ToolCallKind, [string, string]> = {
    read: ["读取", "读取"],
    edit: ["编辑", "编辑"],
    shell: ["执行", "执行"],
    search: ["搜索", "搜索"],
    web: ["检索", "检索"],
    mcp: ["调用", "调用"],
    other: ["运行", "完成"],
  };
  const [inProg, done] = prefixByKind[call.kind] ?? prefixByKind.other;
  const summary = call.inputSummary.trim();
  const verb = running ? `${inProg}…` : done;
  return summary ? `${verb} ${summary}` : `${verb} ${call.name}`;
}

function looksLikePatch(text: string): boolean {
  return text.includes("\n+") || text.includes("\n-") || text.startsWith("@@");
}

function renderColoredPatch(text: string) {
  const lines = text.split("\n", 200);
  return lines.map((line, i) => {
    const cls = line.startsWith("+")
      ? "om-diff-line-add"
      : line.startsWith("-")
        ? "om-diff-line-del"
        : line.startsWith("@@")
          ? "om-diff-line-hunk"
          : undefined;
    return (
      <span key={i} className={cls}>
        {line}
        {i < lines.length - 1 ? "\n" : ""}
      </span>
    );
  });
}

export const ToolTimeline: React.FC<ToolTimelineProps> = React.memo(
  ({
    toolCalls,
    reasoningText = "",
    planItems = [],
    isRunning = false,
    hasAssistantText = false,
    onInspectChanges,
  }) => {
    const [showAllTools, setShowAllTools] = useState(false);
    const [expandedCallIds, setExpandedCallIds] = useState<Record<string, boolean>>({});
    const [reasoningTouched, setReasoningTouched] = useState(false);
    const [reasoningOpen, setReasoningOpen] = useState(false);
    const [planOpen, setPlanOpen] = useState(false);

    useEffect(() => {
      if (reasoningTouched) return;
      if (isRunning && reasoningText.trim().length > 0 && !hasAssistantText) {
        setReasoningOpen(true);
      } else if (hasAssistantText) {
        setReasoningOpen(false);
      }
    }, [isRunning, reasoningText, hasAssistantText, reasoningTouched]);

    const toggleCallDetail = (callId: string) => {
      setExpandedCallIds((prev) => ({ ...prev, [callId]: !prev[callId] }));
    };

    const hasReasoning = reasoningText.trim().length > 0;
    const hasTools = toolCalls.length > 0;
    const hasPlan = planItems.length > 0;

    if (!hasReasoning && !hasTools && !hasPlan) return null;

    const shouldCollapseList = toolCalls.length > 3 && !showAllTools;
    const visibleTools = shouldCollapseList ? toolCalls.slice(-2) : toolCalls;
    const hiddenCount = toolCalls.length - visibleTools.length;
    const completedPlanCount = planItems.filter((p) => p.status === "completed").length;

    return (
      <div className="om-timeline">
        {hasReasoning && (
          <div className="om-reasoning-box">
            <button
              type="button"
              className="om-reasoning-toggle"
              aria-expanded={reasoningOpen}
              onClick={() => {
                setReasoningTouched(true);
                setReasoningOpen((v) => !v);
              }}
            >
              <span className="om-reasoning-label">
                <Brain size={12} />
                <span>{isRunning && !hasAssistantText ? "思考中…" : "思考过程"}</span>
              </span>
              {reasoningOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>
            {reasoningOpen && <div className="om-reasoning-body">{reasoningText}</div>}
          </div>
        )}

        {hasPlan && (
          <div className="om-plan-box">
            <button
              type="button"
              className="om-plan-toggle"
              aria-expanded={planOpen}
              onClick={() => setPlanOpen((v) => !v)}
            >
              <span className="om-reasoning-label">
                <ListChecks size={12} />
                <span>
                  任务计划 {completedPlanCount}/{planItems.length}
                </span>
              </span>
              {planOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>
            {planOpen && (
              <div className="om-plan-list">
                {planItems.map((item) => (
                  <div key={item.id} className={`om-plan-item ${item.status}`}>
                    <span className="om-plan-dot" aria-hidden="true" />
                    <span>{item.title}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {hasTools && (
          <div className="om-tool-steps">
            {toolCalls.length > 3 && (
              <button
                type="button"
                className="om-tool-collapse-bar"
                onClick={() => setShowAllTools((v) => !v)}
              >
                <span>
                  {showAllTools
                    ? `收起步骤（共 ${toolCalls.length} 步）`
                    : `展开其余 ${hiddenCount} 步工具轨迹（共 ${toolCalls.length} 步）`}
                </span>
                {showAllTools ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              </button>
            )}

            {visibleTools.map((call) => {
              const expanded = Boolean(expandedCallIds[call.callId]);
              const hasDetail = Boolean(call.inputSummary || call.outputPreview);
              const isEdit = call.kind === "edit";
              return (
                <div key={call.callId} className={`om-tool-step ${call.status}`}>
                  <button
                    type="button"
                    className="om-tool-step-btn"
                    aria-expanded={expanded}
                    onClick={() => hasDetail && toggleCallDetail(call.callId)}
                  >
                    <span className={`om-tool-glyph ${call.status}`} aria-hidden="true">
                      {call.status === "running" ? (
                        <Loader2 size={12} className="om-spin" />
                      ) : call.status === "failed" ? (
                        <X size={12} />
                      ) : call.status === "denied" ? (
                        <Ban size={11} />
                      ) : (
                        <Check size={12} />
                      )}
                    </span>
                    <span className="om-tool-step-text">{formatToolActionLabel(call)}</span>
                  </button>

                  {expanded && hasDetail && (
                    <div className="om-tool-step-detail">
                      <div className="om-tool-detail-meta">
                        <span>
                          {call.name} · {call.kind}
                        </span>
                        {isEdit && onInspectChanges && (
                          <button
                            type="button"
                            className="om-btn ghost sm"
                            style={{ minHeight: 22, padding: "0 6px", fontSize: 11 }}
                            onClick={onInspectChanges}
                          >
                            <FileDiff size={11} />
                            <span>查看完整 Diff</span>
                          </button>
                        )}
                      </div>
                      {call.inputSummary && (
                        <pre className="om-tool-detail-pre">{call.inputSummary}</pre>
                      )}
                      {call.outputPreview && (
                        <pre className="om-tool-detail-pre output">
                          {looksLikePatch(call.outputPreview)
                            ? renderColoredPatch(call.outputPreview)
                            : call.outputPreview}
                        </pre>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }
);
