import React, { useEffect, useState } from "react";
import {
  Ban,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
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
}

function formatToolActionLabel(call: ToolCallRecord): string {
  const running = call.status === "running";
  const prefixByKind: Record<ToolCallKind, [string, string]> = {
    read: ["正在读取", "已读取"],
    edit: ["正在编辑", "已编辑"],
    shell: ["正在执行", "已执行"],
    search: ["正在搜索", "已搜索"],
    web: ["正在检索", "已检索"],
    mcp: ["正在调用", "已调用"],
    other: ["执行中", "已完成"],
  };
  const [inProg, done] = prefixByKind[call.kind] ?? prefixByKind.other;
  const summary = call.inputSummary.trim();
  if (summary) {
    return `${running ? inProg : done} ${summary}`;
  }
  return `${running ? inProg : done} ${call.name}`;
}

export const ToolTimeline: React.FC<ToolTimelineProps> = React.memo(
  ({
    toolCalls,
    reasoningText = "",
    planItems = [],
    isRunning = false,
    hasAssistantText = false,
  }) => {
    const [showAllTools, setShowAllTools] = useState(false);
    const [expandedCallIds, setExpandedCallIds] = useState<Record<string, boolean>>({});
    const [reasoningTouched, setReasoningTouched] = useState(false);
    const [reasoningOpen, setReasoningOpen] = useState(false);
    const [planOpen, setPlanOpen] = useState(false);

    // Auto-open reasoning only while streaming before prose starts, then auto-collapse once prose arrives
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
        {/* Collapsible Thinking / Reasoning */}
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
                <Brain size={13} />
                <span>{isRunning && !hasAssistantText ? "正在思考…" : "思考过程"}</span>
              </span>
              {reasoningOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
            {reasoningOpen && <div className="om-reasoning-body">{reasoningText}</div>}
          </div>
        )}

        {/* Compact Task Plan Checklist */}
        {hasPlan && (
          <div className="om-plan-box">
            <button
              type="button"
              className="om-plan-toggle"
              aria-expanded={planOpen}
              onClick={() => setPlanOpen((v) => !v)}
            >
              <span className="om-reasoning-label">
                <ListChecks size={13} />
                <span>
                  任务计划 {completedPlanCount}/{planItems.length}
                </span>
              </span>
              {planOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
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

        {/* Stacked Warm-Tinted Tool Step Rows (matching reference screenshot) */}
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
                    ? `收起工具步骤（共 ${toolCalls.length} 项）`
                    : `执行过程 · 展开其余 ${hiddenCount} 项（共 ${toolCalls.length} 项）`}
                </span>
                {showAllTools ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </button>
            )}

            {visibleTools.map((call) => {
              const expanded = Boolean(expandedCallIds[call.callId]);
              const hasDetail = Boolean(call.inputSummary || call.outputPreview);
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
                        <Loader2 size={13} className="om-spin" />
                      ) : call.status === "failed" ? (
                        <X size={13} />
                      ) : call.status === "denied" ? (
                        <Ban size={12} />
                      ) : (
                        <Check size={13} />
                      )}
                    </span>
                    <span className="om-tool-step-text">{formatToolActionLabel(call)}</span>
                  </button>

                  {expanded && hasDetail && (
                    <div className="om-tool-step-detail">
                      <div className="om-tool-detail-meta">
                        <span>{call.name}</span>
                        <span>·</span>
                        <span>{call.kind}</span>
                      </div>
                      {call.inputSummary && (
                        <pre className="om-tool-detail-pre">{call.inputSummary}</pre>
                      )}
                      {call.outputPreview && (
                        <pre className="om-tool-detail-pre output">{call.outputPreview}</pre>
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
