import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Brain,
  FileText,
  Pencil,
  Terminal,
  Search,
  Globe,
  Cpu,
  Wrench,
  CheckCircle2,
  Circle,
  Loader2,
  GitFork,
  RotateCcw,
  FileDiff,
  ArrowDown,
  Paperclip,
  Compass,
  Sparkles,
  Plus,
} from "lucide-react";
import { formatCost, formatTokens, useI18n } from "../i18n";
import { storeActions, useStoreSelector } from "../ipc/store";
import type { ToolCallKind, ToolCallRecord, TurnRecord } from "../ipc/types";
import { AgentBadge } from "../components/AgentBadge";
import { MarkdownView } from "../components/MarkdownView";
import { ApprovalCard } from "../components/ApprovalCard";
import { QuestionCard } from "../components/QuestionCard";
import { Composer } from "../components/Composer";

const EMPTY_TURNS: TurnRecord[] = [];

function toolKindIcon(kind: ToolCallKind) {
  switch (kind) {
    case "read":
      return <FileText size={13} />;
    case "edit":
      return <Pencil size={13} />;
    case "shell":
      return <Terminal size={13} />;
    case "search":
      return <Search size={13} />;
    case "web":
      return <Globe size={13} />;
    case "mcp":
      return <Cpu size={13} />;
    default:
      return <Wrench size={13} />;
  }
}

const ToolCallItem: React.FC<{ call: ToolCallRecord }> = React.memo(({ call }) => {
  const [open, setOpen] = useState(false);
  const statusClass =
    call.status === "completed"
      ? "badge-ok"
      : call.status === "failed" || call.status === "denied"
        ? "badge-danger"
        : "badge-warn";

  return (
    <div className="tool-card">
      <button
        type="button"
        className="tool-card-header"
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span style={{ color: "var(--accent)", display: "inline-flex" }}>
          {toolKindIcon(call.kind)}
        </span>
        <span className="tool-card-name">{call.name}</span>
        <span className="tool-card-summary">{call.inputSummary}</span>
        <span className={`badge ${statusClass}`}>{call.status}</span>
      </button>
      {open && call.outputPreview && (
        <pre className="tool-card-output">{call.outputPreview}</pre>
      )}
    </div>
  );
});

interface TurnViewProps {
  turn: TurnRecord;
  onFork: (seq: number) => void;
  onRevert: (seq: number) => void;
  onViewDiff: (seq: number) => void;
}

const TurnView: React.FC<TurnViewProps> = React.memo(
  ({ turn, onFork, onRevert, onViewDiff }) => {
    const { t } = useI18n();
    const isRunning = turn.status === "running" || turn.status === "pending";
    const [reasoningOpen, setReasoningOpen] = useState(
      isRunning && !turn.assistantText
    );
    const [confirmingRevert, setConfirmingRevert] = useState(false);

    useEffect(() => {
      if (isRunning && turn.reasoningText && !turn.assistantText) {
        setReasoningOpen(true);
      }
    }, [isRunning, turn.reasoningText, turn.assistantText]);

    const costText = formatCost(turn.usage?.totalCostUsd);
    const hasSnapshot = !!(turn.preSnapshotRef || turn.postSnapshotRef);

    return (
      <article className="turn-block" data-turn-seq={turn.seq}>
        {/* User Prompt Bubble */}
        <div className="user-bubble-wrap">
          {turn.attachments.length > 0 && (
            <div className="attachment-row">
              {turn.attachments.map((att) => (
                <span key={att.attachmentId} className="attachment-chip">
                  <Paperclip size={11} />
                  <span>{att.name}</span>
                </span>
              ))}
            </div>
          )}

          <div className="user-bubble">{turn.prompt}</div>

          {turn.steeringNotes.length > 0 && (
            <div className="steering-pills">
              {turn.steeringNotes.map((note, idx) => (
                <span key={idx} className="steering-pill">
                  <Compass size={11} />
                  <span>
                    {t("steeringNote")}: {note}
                  </span>
                </span>
              ))}
            </div>
          )}
        </div>

        {/* Assistant Response Card */}
        <div className={`assistant-card${isRunning ? " running" : ""}`}>
          {/* Collapsible Reasoning */}
          {turn.reasoningText && (
            <div className="reasoning-card">
              <button
                type="button"
                className="reasoning-header"
                onClick={() => setReasoningOpen((v) => !v)}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <Brain size={13} />
                  <span>{t("reasoning")}</span>
                </span>
                {reasoningOpen ? (
                  <ChevronDown size={13} />
                ) : (
                  <ChevronRight size={13} />
                )}
              </button>
              {reasoningOpen && (
                <div className="reasoning-body">{turn.reasoningText}</div>
              )}
            </div>
          )}

          {/* Plan Progress Checklist */}
          {turn.planItems.length > 0 && (
            <div className="plan-card">
              <div className="plan-title">
                <span>{t("planProgress")}</span>
                <span>
                  {turn.planItems.filter((p) => p.status === "completed").length}/
                  {turn.planItems.length}
                </span>
              </div>
              {turn.planItems.map((item) => (
                <div
                  key={item.id}
                  className={`plan-item${item.status === "completed" ? " completed" : ""}`}
                >
                  {item.status === "completed" ? (
                    <CheckCircle2 size={14} style={{ color: "var(--status-ok)", flexShrink: 0 }} />
                  ) : item.status === "in_progress" ? (
                    <Loader2 size={14} style={{ color: "var(--accent)", flexShrink: 0 }} />
                  ) : (
                    <Circle size={14} style={{ color: "var(--ink-muted)", flexShrink: 0 }} />
                  )}
                  <span>{item.title}</span>
                </div>
              ))}
            </div>
          )}

          {/* Tool Calls */}
          {turn.toolCalls.length > 0 && (
            <div className="tool-calls-stack">
              {turn.toolCalls.map((call) => (
                <ToolCallItem key={call.callId} call={call} />
              ))}
            </div>
          )}

          {/* Assistant Markdown Output */}
          {(turn.assistantText || isRunning) && (
            <MarkdownView content={turn.assistantText} streaming={isRunning} />
          )}

          {turn.status === "failed" && turn.errorMessage && (
            <div className="turn-error-banner">{turn.errorMessage}</div>
          )}

          {/* Metadata Bar */}
          <div className="turn-meta-bar">
            <div className="turn-meta-left">
              <span className="mono" style={{ fontWeight: 600 }}>
                #{turn.seq}
              </span>
              <AgentBadge agentId={turn.agentId} />
              {turn.modelId && (
                <span className="badge badge-neutral mono">{turn.modelId}</span>
              )}
              <span
                className={`badge ${turn.contextMode === "native_resume" ? "badge-ok" : "badge-info"}`}
              >
                {turn.contextMode === "native_resume"
                  ? t("nativeResume")
                  : t("replayFolded")}
              </span>
              {turn.status === "cancelled" && (
                <span className="badge badge-warn">{t("cancelledLabel")}</span>
              )}
              {turn.usage && (
                <span className="mono">
                  {formatTokens(turn.usage.inputTokens)}↓ /{" "}
                  {formatTokens(turn.usage.outputTokens)}↑
                </span>
              )}
              {costText && <span className="mono">{costText}</span>}
            </div>

            <div className="turn-meta-right">
              {hasSnapshot && (
                <button
                  type="button"
                  className="btn btn-ghost btn-xs mono"
                  title={t("viewTurnDiff")}
                  onClick={() => onViewDiff(turn.seq)}
                >
                  <FileDiff size={12} />
                  <span>
                    {(turn.postSnapshotRef ?? turn.preSnapshotRef ?? "").slice(-7)}
                  </span>
                </button>
              )}

              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() => onFork(turn.seq)}
                title={t("forkFromTurn")}
              >
                <GitFork size={12} />
                <span>{t("forkFromTurn")}</span>
              </button>

              {confirmingRevert ? (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <button
                    type="button"
                    className="btn btn-danger btn-xs"
                    onClick={() => {
                      setConfirmingRevert(false);
                      onRevert(turn.seq);
                    }}
                  >
                    {t("confirm")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    onClick={() => setConfirmingRevert(false)}
                  >
                    {t("cancel")}
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  disabled={isRunning}
                  onClick={() => setConfirmingRevert(true)}
                  title={t("revertToTurn")}
                >
                  <RotateCcw size={12} />
                  <span>{t("revertToTurn")}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </article>
    );
  }
);

export const ConversationPane: React.FC = () => {
  const { t } = useI18n();
  const activeThreadId = useStoreSelector((s) => s.activeThreadId);
  const threads = useStoreSelector((s) => s.threads);
  const projects = useStoreSelector((s) => s.projects);
  const turns = useStoreSelector((s) =>
    s.activeThreadId ? s.turnsByThread[s.activeThreadId] ?? EMPTY_TURNS : EMPTY_TURNS
  );
  const pendingApprovals = useStoreSelector((s) => s.pendingApprovals);
  const pendingQuestions = useStoreSelector((s) => s.pendingQuestions);
  const scrollToTurnSeq = useStoreSelector((s) => s.scrollToTurnSeq);

  const thread = threads.find((th) => th.threadId === activeThreadId) ?? null;
  const project = thread
    ? projects.find((p) => p.projectId === thread.projectId)
    : undefined;

  const threadApprovals = useMemo(
    () =>
      activeThreadId
        ? pendingApprovals.filter((a) => a.threadId === activeThreadId)
        : [],
    [pendingApprovals, activeThreadId]
  );

  const threadQuestions = useMemo(
    () =>
      activeThreadId
        ? pendingQuestions.filter((q) => q.threadId === activeThreadId)
        : [],
    [pendingQuestions, activeThreadId]
  );

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const autoScrollRef = useRef(true);
  const [showJumpBottom, setShowJumpBottom] = useState(false);

  const isTurnRunning = useMemo(() => {
    if (!thread) return false;
    if (thread.status === "running") return true;
    const last = turns[turns.length - 1];
    return !!last && (last.status === "running" || last.status === "pending");
  }, [thread, turns]);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth ? "smooth" : "auto",
    });
    autoScrollRef.current = true;
    setShowJumpBottom(false);
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distance < 64;
    autoScrollRef.current = atBottom;
    setShowJumpBottom(!atBottom);
  }, []);

  // Auto-scroll when turns update if user has not scrolled up
  const lastTurn = turns[turns.length - 1];
  const tailKey = `${turns.length}:${lastTurn?.assistantText.length ?? 0}:${lastTurn?.reasoningText.length ?? 0}:${lastTurn?.toolCalls.length ?? 0}:${threadApprovals.length}:${threadQuestions.length}`;

  useEffect(() => {
    if (autoScrollRef.current) {
      scrollToBottom(false);
    }
  }, [tailKey, activeThreadId, scrollToBottom]);

  // Jump to specific turn (e.g. from SearchModal)
  useEffect(() => {
    if (scrollToTurnSeq == null || !scrollRef.current) return;
    const target = scrollRef.current.querySelector<HTMLElement>(
      `[data-turn-seq="${scrollToTurnSeq}"]`
    );
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
      storeActions.clearScrollTarget();
    }
  }, [scrollToTurnSeq, turns.length]);

  const handleFork = useCallback(
    (seq: number) => {
      if (!activeThreadId) return;
      void storeActions.forkThread(activeThreadId, seq);
    },
    [activeThreadId]
  );

  const handleRevert = useCallback(
    (seq: number) => {
      if (!activeThreadId) return;
      void storeActions.revertToTurn(activeThreadId, seq);
    },
    [activeThreadId]
  );

  const handleViewDiff = useCallback((seq: number) => {
    storeActions.setActiveTab("diff", seq);
  }, []);

  const jumpToTurn = (seq: number) => {
    const target = scrollRef.current?.querySelector<HTMLElement>(
      `[data-turn-seq="${seq}"]`
    );
    target?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  if (!thread) {
    return (
      <div className="empty-state">
        <div className="empty-state-icon">
          <Sparkles size={22} />
        </div>
        <h3>{t("noThreadSelectedTitle")}</h3>
        <p>{t("noThreadSelectedSubtitle")}</p>
        <button
          type="button"
          className="btn btn-primary"
          style={{ marginTop: 8 }}
          onClick={() => {
            const firstProj = projects[0];
            if (firstProj) {
              void storeActions.createThread({ projectId: firstProj.projectId });
            } else {
              storeActions.openModal("project", null);
            }
          }}
        >
          <Plus size={14} />
          <span>{projects.length > 0 ? t("newThread") : t("newProject")}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="conversation-shell">
      <div className="conversation-body-wrap">
        <div
          ref={scrollRef}
          className="conversation-scroll"
          onScroll={handleScroll}
        >
          {turns.length === 0 ? (
            <div className="empty-state" style={{ minHeight: "55vh" }}>
              <div className="empty-state-icon">
                <Sparkles size={22} />
              </div>
              <h3>{t("emptyChatTitle")}</h3>
              <p>{t("emptyChatSubtitle")}</p>
            </div>
          ) : (
            <div className="conversation-column">
              {turns.map((turn) => (
                <TurnView
                  key={turn.turnId}
                  turn={turn}
                  onFork={handleFork}
                  onRevert={handleRevert}
                  onViewDiff={handleViewDiff}
                />
              ))}

              {/* Inline Fail-Closed Approval & QuestionGate Cards */}
              {threadApprovals.map((appr) => (
                <ApprovalCard key={appr.approvalId} approval={appr} />
              ))}
              {threadQuestions.map((ques) => (
                <QuestionCard key={ques.questionId} question={ques} />
              ))}
            </div>
          )}
        </div>

        {/* Turn Navigator Rail for multi-turn conversations */}
        {turns.length >= 2 && (
          <nav className="turn-nav-rail" aria-label="Turn Navigator">
            {turns.map((turn) => (
              <button
                key={turn.turnId}
                type="button"
                className={`turn-nav-dot${turn.status === "running" ? " running" : ""}`}
                title={`#${turn.seq}: ${turn.prompt.slice(0, 60)}`}
                onClick={() => jumpToTurn(turn.seq)}
              >
                {turn.seq}
              </button>
            ))}
          </nav>
        )}

        {showJumpBottom && (
          <button
            type="button"
            className="jump-bottom-btn"
            onClick={() => scrollToBottom(true)}
          >
            <ArrowDown size={13} />
            <span>{t("jumpToBottom")}</span>
          </button>
        )}
      </div>

      <Composer
        thread={thread}
        project={project}
        isTurnRunning={isTurnRunning}
      />
    </div>
  );
};
