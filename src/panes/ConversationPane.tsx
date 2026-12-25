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
  ScanSearch,
  Compass,
  Sparkles,
  Plus,
  FolderPlus,
} from "lucide-react";
import { formatCost, formatTokens, useI18n } from "../i18n";
import { storeActions, useStoreSelector } from "../ipc/store";
import { historyActions, reviewerForTurn } from "../ipc/collaboration";
import { getAgentMeta, isAgentEnabled, isAgentInstalled } from "../utils/agents";
import type { ToolCallKind, ToolCallRecord, TurnRecord } from "../ipc/types";
import { AgentBadge } from "../components/AgentBadge";
import { AttachmentList } from "../components/AttachmentList";
import { MarkdownView } from "../components/MarkdownView";
import { ApprovalCard } from "../components/ApprovalCard";
import { QuestionCard } from "../components/QuestionCard";
import { TurnList } from "../components/TurnList";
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
  busy: boolean;
  allowDiff: boolean;
  canFork: boolean;
  canRevert: boolean;
  onFork: (seq: number) => void;
  onRevert: (seq: number) => void;
  onViewDiff: (seq: number) => void;
}

const TurnView: React.FC<TurnViewProps> = React.memo(
  ({ turn, busy, allowDiff, canFork, canRevert, onFork, onRevert, onViewDiff }) => {
    const { t } = useI18n();
    const isRunning = turn.status === "running" || turn.status === "pending";
    const [reasoningOpen, setReasoningOpen] = useState(
      isRunning && !turn.assistantText
    );
    const [confirmingRevert, setConfirmingRevert] = useState(false);
    const [confirmingReview, setConfirmingReview] = useState(false);
    const reviewPanel = useRef<HTMLDivElement>(null);
    const reviewer = reviewerForTurn(turn);
    const reviewerName = reviewer ? getAgentMeta(reviewer).name : "";
    const reviewAvailable = useStoreSelector((s) => !!reviewer &&
      isAgentInstalled(reviewer, s.doctorItems) && isAgentEnabled(reviewer, s.settings)
    );
    const reviewSeq = turn.reviewOfSeq;
    const from = turn.handoffFromAgentId;

    useEffect(() => {
      if (busy) {
        setConfirmingReview(false);
        setConfirmingRevert(false);
      }
    }, [busy]);

    useEffect(() => {
      if (!confirmingReview) return;
      const frame = requestAnimationFrame(() => {
        reviewPanel.current?.scrollIntoView({ block: "nearest" });
      });
      return () => cancelAnimationFrame(frame);
    }, [confirmingReview]);

    useEffect(() => {
      if (isRunning && turn.reasoningText && !turn.assistantText) {
        setReasoningOpen(true);
      }
    }, [isRunning, turn.reasoningText, turn.assistantText]);

    const costText = formatCost(turn.usage?.totalCostUsd);
    const hasSnapshot = allowDiff && !!(turn.preSnapshotRef && turn.postSnapshotRef);

    return (
      <article className="turn-block" data-turn-seq={turn.seq}>
        {/* User Prompt Bubble */}
        <div className="user-bubble-wrap">
          <AttachmentList files={turn.attachments} agentId={turn.agentId} />
          {reviewSeq != null ? (
            <button
              type="button"
              className="btn btn-sm review-source"
              title={t("sourceTurn", { seq: reviewSeq })}
              onClick={() => storeActions.selectThread(turn.threadId, { turnSeq: reviewSeq })}
            >
              <ScanSearch size={13} />
              {t("reviewOf", { seq: reviewSeq })}
              <AgentBadge agentId={turn.agentId} />
            </button>
          ) : (
            turn.prompt && <div className="user-bubble">{turn.prompt}</div>
          )}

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
              {from && (
                <span className="badge badge-info">
                  {t("handoffFrom", { agent: getAgentMeta(from).name })}
                </span>
              )}
              {turn.modelId && (
                <span className="badge badge-neutral mono">{turn.modelId}</span>
              )}
              {reviewSeq == null && (
                <span className={`badge ${turn.contextMode === "native_resume" ? "badge-ok" : "badge-info"}`}>
                  {turn.contextMode === "native_resume" ? t("nativeResume") : t("replayFolded")}
                </span>
              )}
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

              {reviewer && (
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  title={t(reviewAvailable ? "reviewBy" : "reviewUnavailable", {
                    agent: reviewerName, seq: turn.seq,
                  })}
                  aria-expanded={confirmingReview}
                  disabled={busy || !reviewAvailable}
                  onClick={() => {
                    setConfirmingRevert(false);
                    setConfirmingReview((value) => !value);
                  }}
                >
                  <ScanSearch size={13} />
                  {t("review")}
                </button>
              )}

              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() => onFork(turn.seq)}
                disabled={busy || isRunning || !canFork}
                title={t(canFork ? "forkDetail" : "snapshotUnavailable")}
              >
                <GitFork size={12} />
                <span>{t("forkFromTurn")}</span>
              </button>

              {reviewSeq == null && (confirmingRevert && canRevert ? (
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
                  disabled={busy || isRunning || !canRevert}
                  onClick={() => {
                    setConfirmingReview(false);
                    setConfirmingRevert(true);
                  }}
                  title={t(canRevert ? "revertToTurn" : "snapshotUnavailable")}
                >
                  <RotateCcw size={12} />
                  <span>{t("revertToTurn")}</span>
                </button>
              ))}
            </div>
          </div>
          {confirmingReview && reviewer && !busy && (
            <div ref={reviewPanel} className="collaboration-note review-confirm">
              <div>
                <strong>{t("reviewBy", { agent: reviewerName, seq: turn.seq })}</strong>
                <div>{t("reviewScope")}</div>
              </div>
              <div className="turn-meta-right">
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => setConfirmingReview(false)}
                >
                  {t("cancel")}
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-xs"
                  disabled={!reviewAvailable}
                  onClick={() => {
                    setConfirmingReview(false);
                    void storeActions.reviewTurn(turn);
                  }}
                >
                  {t("reviewStart")}
                </button>
              </div>
            </div>
          )}
        </div>
      </article>
    );
  }
);

export const ConversationPane: React.FC = () => {
  const { t } = useI18n();
  const activeThreadId = useStoreSelector((s) => s.activeThreadId);
  const thread = useStoreSelector((s) =>
    s.threads.find((th) => th.threadId === s.activeThreadId)
  );
  const projects = useStoreSelector((s) => s.projects);
  const turns = useStoreSelector((s) =>
    s.activeThreadId ? s.turnsByThread[s.activeThreadId] ?? EMPTY_TURNS : EMPTY_TURNS
  );
  const pendingApprovals = useStoreSelector((s) => s.pendingApprovals);
  const pendingQuestions = useStoreSelector((s) => s.pendingQuestions);
  const scrollToTurnSeq = useStoreSelector((s) => s.scrollToTurnSeq);
  const preparing = useStoreSelector((s) =>
    !!s.activeThreadId && !!(s.preparingThreads[s.activeThreadId] || s.forkingThreads[s.activeThreadId])
  );
  const loaded = useStoreSelector((s) =>
    s.activeThreadId ? s.loadedTurnThreads[s.activeThreadId] : undefined
  );

  const isDirectChat = !!thread && thread.projectId === null;
  const project =
    thread && thread.projectId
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

  const isTurnRunning = useMemo(() => {
    if (!thread) return false;
    if (["running", "awaiting_approval", "awaiting_question"].includes(thread.status)) {
      return true;
    }
    const last = turns[turns.length - 1];
    return !!last && (last.status === "running" || last.status === "pending");
  }, [thread, turns]);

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

  // Switching a CLI or model should not re-render the two virtualized lists
  // or re-run their scroll effects. No thread settings affect history here.
  const busy = preparing || isTurnRunning;
  const worktreePath = thread?.worktreePath ?? null;
  const allowDiff = !isDirectChat;
  const history = useMemo(() => activeThreadId && turns.length ? (
    <TurnList
      key={activeThreadId}
      threadId={activeThreadId}
      turns={turns}
      navigate
      targetSeq={scrollToTurnSeq}
      renderTurn={(turn) => (
        <TurnView
          key={turn.turnId}
          turn={turn}
          busy={busy}
          allowDiff={allowDiff}
          {...historyActions(turn, turns, project, worktreePath)}
          onFork={handleFork}
          onRevert={handleRevert}
          onViewDiff={handleViewDiff}
        />
      )}
      footer={
        <>
          {threadApprovals.map((appr) => (
            <ApprovalCard key={appr.approvalId} approval={appr} />
          ))}
          {threadQuestions.map((ques) => (
            <QuestionCard key={ques.questionId} question={ques} />
          ))}
        </>
      }
    />
  ) : null, [
    activeThreadId, turns, scrollToTurnSeq, busy, allowDiff, project, worktreePath,
    handleFork, handleRevert, handleViewDiff, threadApprovals, threadQuestions,
  ]);

  if (!thread) {
    return (
      <div className="empty-state">
        <div className="empty-state-icon">
          <Sparkles size={22} />
        </div>
        <h3>{t("noThreadSelectedTitle")}</h3>
        <p>{t("noThreadSelectedSubtitle")}</p>
        <div className="empty-state-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void storeActions.createThread({ projectId: null })}
          >
            <Plus size={14} />
            <span>{t("newChat")}</span>
          </button>
          {projects.length === 0 && (
            <button
              type="button"
              className="btn"
              onClick={() => storeActions.openModal("project", null)}
            >
              <FolderPlus size={14} />
              <span>{t("newProject")}</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="conversation-shell">
      <div className="conversation-body-wrap">
        {!loaded && turns.length === 0 ? (
          <div className="empty-state">
            {loaded === false ? (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void storeActions.loadTurns(thread.threadId)}
              >
                {t("retryLoad")}
              </button>
            ) : (
              <p>{t("loadingHistory")}</p>
            )}
          </div>
        ) : turns.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-icon">
              <Sparkles size={22} />
            </div>
            <h3>{isDirectChat ? t("emptyDirectChatTitle") : t("emptyChatTitle")}</h3>
            <p>{isDirectChat ? t("emptyDirectChatSubtitle") : t("emptyChatSubtitle")}</p>
          </div>
        ) : history}
      </div>

      <Composer
        key={thread.threadId}
        thread={thread}
        project={project}
        isTurnRunning={isTurnRunning}
      />
    </div>
  );
};
