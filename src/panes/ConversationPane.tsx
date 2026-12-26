import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Pencil,
  Terminal,
  Search,
  Globe,
  Cpu,
  Wrench,
  Check,
  CheckCircle2,
  Circle,
  Copy,
  Loader2,
  GitFork,
  RotateCcw,
  FileDiff,
  ScanSearch,
  Compass,
  Folder,
  MessageSquare,
  Sparkles,
  Server,
  Plus,
  FolderPlus,
  User,
  Users,
} from "lucide-react";
import {
  formatTokenMetric,
  formatTurnDuration,
  formatTurnTimestamp,
  formatTurnUsageTooltip,
  useI18n,
} from "../i18n";
import { storeActions, useStoreSelector } from "../ipc/store";
import { composerDrafts } from "../ipc/drafts";
import { historyActions, reviewerForTurn } from "../ipc/collaboration";
import {
  getAgentMeta,
  isAgentEnabled,
  isAgentInstalled,
  resolveTurnHeaderMeta,
} from "../utils/agents";
import type { ThreadRecord, ToolCallKind, ToolCallRecord, TurnRecord } from "../ipc/types";
import { AgentBadge, AgentIcon } from "../components/AgentBadge";
import { AttachmentList } from "../components/AttachmentList";
import { MarkdownView } from "../components/MarkdownView";
import { ApprovalCard } from "../components/ApprovalCard";
import { QuestionCard } from "../components/QuestionCard";
import { TurnList } from "../components/TurnList";
import { Composer } from "../components/Composer";
import { useSshOnline } from "../components/SshStatus";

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

const ToolCallDetails: React.FC<{ call: ToolCallRecord }> = ({ call }) => {
  const { t } = useI18n();
  const activity = call.name === "subAgentActivity";
  const hasInput = !!call.inputSummary.trim();
  const hasOutput = !!call.outputPreview.trim();
  const hint = call.status === "running" ? t("toolWaiting")
    : !hasInput ? t("toolNoDetails")
    : activity ? t("subAgentActivityHint")
    : t("toolNoOutput");

  return (
    <div className="tool-card-details">
      {hasInput && (
        <div>
          {!activity && <div className="turn-inset-sublabel">{t("toolInputSummary")}</div>}
          <pre className="tool-card-output">{call.inputSummary}</pre>
        </div>
      )}
      {hasOutput ? (
        <div>
          <div className="turn-inset-sublabel">{t("toolOutputPreview")}</div>
          <pre className="tool-card-output">{call.outputPreview}</pre>
        </div>
      ) : (
        <span className="tool-card-hint">{hint}</span>
      )}
    </div>
  );
};

const ToolCallItem: React.FC<{ call: ToolCallRecord }> = React.memo(({ call }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const activity = call.name === "subAgentActivity";
  const collaboration = call.name === "collabAgentToolCall";
  const label = activity ? t("subAgentActivity") : collaboration ? t("subAgentCollaboration") : call.name;
  const timestamp = open && formatTurnTimestamp(call.startedAt);
  const [statusClass, statusText] = {
    completed: activity ? ["badge-neutral", t("toolRecorded")] : ["badge-ok", t("turnStatusCompleted")],
    running: ["badge-warn", t("turnStatusRunning")],
    failed: ["badge-danger", t("turnStatusFailed")],
    denied: ["badge-danger", t("toolDenied")],
  }[call.status];

  return (
    <div className="tool-card">
      <button
        type="button"
        className="tool-card-header"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span className="tool-card-kind-icon">
          {activity || collaboration ? <Users size={13} /> : toolKindIcon(call.kind)}
        </span>
        <span className="tool-card-name" title={call.name}>{label}</span>
        <span className="tool-card-summary">
          {open ? (label !== call.name && call.name) : call.inputSummary}
        </span>
        {timestamp && <time className="turn-inset-count mono" dateTime={call.startedAt}>{timestamp}</time>}
        <span className={`badge ${statusClass}`}>{statusText}</span>
      </button>
      {open && <ToolCallDetails call={call} />}
    </div>
  );
});

interface TurnViewProps {
  turn: TurnRecord;
  remote: boolean;
  busy: boolean;
  allowDiff: boolean;
  canFork: boolean;
  canRevert: boolean;
  onFork: (seq: number) => void;
  onRevert: (seq: number) => void;
  onViewDiff: (seq: number) => void;
}

const TurnView: React.FC<TurnViewProps> = React.memo(
  ({ turn, remote, busy, allowDiff, canFork, canRevert, onFork, onRevert, onViewDiff }) => {
    const { locale, t } = useI18n();
    const customAgents = useStoreSelector((s) => s.customAgents);
    const doctorItems = useStoreSelector((s) => s.doctorItems);
    const discoveredModels = useStoreSelector((s) => s.discoveredModels);
    const agentOverrides = useStoreSelector((s) => s.settings.agentOverrides);
    const needsModelFallback = !turn.modelId?.trim() && turn.reviewOfSeq == null;
    const threadFallbackModelId = useStoreSelector((s) => {
      if (!needsModelFallback) return null;
      const th = s.threads.find((item) => item.threadId === turn.threadId);
      if (!th || th.activeAgentId !== turn.agentId) return null;
      return th.activeModelId?.trim() || null;
    });
    const isRunning = turn.status === "running" || turn.status === "pending";
    const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());
    const hasThinking = Boolean(turn.reasoningText) || turn.planItems.length > 0;
    const showThinking = isRunning && hasThinking && !turn.assistantText;
    const [reasoningOpen, setReasoningOpen] = useState(showThinking);
    const userToggledReasoning = useRef(false);
    const [toolsOpen, setToolsOpen] = useState(false);
    const [copiedPrompt, setCopiedPrompt] = useState(false);
    const [copiedAnswer, setCopiedAnswer] = useState(false);
    const promptCopyTimer = useRef<number | null>(null);
    const answerCopyTimer = useRef<number | null>(null);
    const [confirmingRevert, setConfirmingRevert] = useState(false);
    const [confirmingReview, setConfirmingReview] = useState(false);
    const reviewPanel = useRef<HTMLDivElement>(null);
    const reviewer = remote ? null : reviewerForTurn(turn);
    const reviewerName = reviewer ? getAgentMeta(reviewer, customAgents).name : "";
    const reviewAvailable = useStoreSelector((s) => !!reviewer &&
      isAgentInstalled(reviewer, s.doctorItems) && isAgentEnabled(reviewer, s.settings)
    );
    const reviewSeq = turn.reviewOfSeq;
    const from = turn.handoffFromAgentId;
    const agentMeta = getAgentMeta(turn.agentId, customAgents);

    useEffect(() => {
      if (!isRunning) return;
      setLiveNowMs(Date.now());
      const intervalId = window.setInterval(() => {
        setLiveNowMs(Date.now());
      }, 1000);
      return () => window.clearInterval(intervalId);
    }, [isRunning, turn.startedAt]);

    useEffect(() => {
      return () => {
        if (promptCopyTimer.current !== null) window.clearTimeout(promptCopyTimer.current);
        if (answerCopyTimer.current !== null) window.clearTimeout(answerCopyTimer.current);
      };
    }, []);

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
      if (userToggledReasoning.current) return;
      setReasoningOpen(showThinking);
    }, [showThinking]);

    const handleCopyPrompt = useCallback(() => {
      if (!turn.prompt) return;
      void navigator.clipboard?.writeText(turn.prompt).then(() => {
        setCopiedPrompt(true);
        if (promptCopyTimer.current !== null) window.clearTimeout(promptCopyTimer.current);
        promptCopyTimer.current = window.setTimeout(() => {
          promptCopyTimer.current = null;
          setCopiedPrompt(false);
        }, 1500);
      }).catch(() => {});
    }, [turn.prompt]);

    const handleCopyAnswer = useCallback(() => {
      if (!turn.assistantText) return;
      void navigator.clipboard?.writeText(turn.assistantText).then(() => {
        setCopiedAnswer(true);
        if (answerCopyTimer.current !== null) window.clearTimeout(answerCopyTimer.current);
        answerCopyTimer.current = window.setTimeout(() => {
          answerCopyTimer.current = null;
          setCopiedAnswer(false);
        }, 1500);
      }).catch(() => {});
    }, [turn.assistantText]);

    const handleReEdit = useCallback(() => {
      if (busy || isRunning || !turn.prompt) return;
      composerDrafts.forThread(turn.threadId).setPrompt(turn.prompt);
      const focusComposer = () => {
        const editor = document.querySelector<HTMLElement>(".composer-textarea");
        if (!editor || editor.hidden) return;
        editor.focus();
        if (editor instanceof HTMLTextAreaElement) {
          const end = editor.value.length;
          editor.setSelectionRange(end, end);
        } else if (editor.isContentEditable) {
          let node: Node = editor;
          while (node.lastChild) {
            const last = node.lastChild;
            if (last instanceof HTMLElement && last.tagName === "BR") {
              if (last.previousSibling) {
                node = last.previousSibling;
                continue;
              }
              break;
            }
            node = last;
          }
          const range = document.createRange();
          if (node.nodeType === Node.TEXT_NODE) {
            range.setStart(node, node.textContent?.length ?? 0);
          } else {
            const offset =
              node.childNodes.length === 1 &&
              node.firstChild instanceof HTMLElement &&
              node.firstChild.tagName === "BR"
                ? 0
                : node.childNodes.length;
            range.setStart(node, offset);
          }
          range.collapse(true);
          const sel = window.getSelection();
          if (sel) {
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
      };
      requestAnimationFrame(() => {
        const foldBtn = document.querySelector<HTMLButtonElement>(
          ".composer-box.is-folded .compose-fold"
        );
        if (foldBtn) {
          foldBtn.click();
          requestAnimationFrame(focusComposer);
        } else {
          focusComposer();
        }
      });
    }, [busy, isRunning, turn.prompt, turn.threadId]);

    const timestampText = formatTurnTimestamp(turn.startedAt);
    const durationText = formatTurnDuration(
      turn.startedAt,
      isRunning ? null : turn.completedAt,
      locale,
      isRunning ? liveNowMs : undefined
    );
    const durationTooltip =
      !isRunning && turn.completedAt
        ? `${formatTurnTimestamp(turn.startedAt)} → ${formatTurnTimestamp(turn.completedAt)}`
        : undefined;
    const tokenStatsText = turn.usage
      ? t("turnTokenStats", {
          input: formatTokenMetric(turn.usage.inputTokens),
          output: formatTokenMetric(turn.usage.outputTokens),
          total: formatTokenMetric(
            turn.usage.inputTokens + turn.usage.outputTokens
          ),
        })
      : null;
    const tokenStatsTooltip = turn.usage
      ? formatTurnUsageTooltip(turn.usage, locale)
      : undefined;
    const hasSnapshot = allowDiff && !!(turn.preSnapshotRef && turn.postSnapshotRef);
    const snapshotShortRef = (turn.postSnapshotRef ?? turn.preSnapshotRef ?? "").slice(-7);
    const headerMeta = useMemo(
      () => {
        if (remote) {
          const parts = [turn.modelId || t("modelDefault"), turn.reasoningEffort, turn.inferenceSpeed].filter(Boolean);
          return { parts, text: parts.join(" · ") };
        }
        return resolveTurnHeaderMeta(
          turn,
          doctorItems,
          discoveredModels,
          agentOverrides,
          threadFallbackModelId
            ? {
                activeAgentId: turn.agentId,
                activeModelId: threadFallbackModelId,
              }
            : null,
          t
        );
      },
      [
        remote,
        turn.agentId,
        turn.modelId,
        turn.reasoningEffort,
        turn.inferenceSpeed,
        turn.reviewOfSeq,
        doctorItems,
        discoveredModels,
        agentOverrides,
        threadFallbackModelId,
        t,
      ]
    );

    const completedPlans = turn.planItems.filter((p) => p.status === "completed").length;
    const runningTools = turn.toolCalls.filter((c) => c.status === "running");

    const statusTone = isRunning
      ? "running"
      : turn.status === "completed"
        ? "completed"
        : turn.status === "cancelled"
          ? "cancelled"
          : "failed";
    const statusLabel = isRunning
      ? t("turnStatusRunning")
      : turn.status === "completed"
        ? t("turnStatusCompleted")
        : turn.status === "cancelled"
          ? t("turnStatusCancelled")
          : t("turnStatusFailed");

    const toolOpsLabel =
      turn.toolCalls.length === 1
        ? t("toolOperationsSingle")
        : t("toolOperationsCount", { count: turn.toolCalls.length });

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
            turn.prompt && (
              <div className="user-bubble">
                <div className="user-bubble-header">
                  <div className="user-bubble-meta">
                    <User size={13} strokeWidth={1.9} className="user-bubble-icon" />
                    <span className="user-bubble-author">{t("userSpeaker")}</span>
                    {timestampText && (
                      <time className="user-bubble-time" dateTime={turn.startedAt}>
                        {timestampText}
                      </time>
                    )}
                  </div>
                  <div className="user-bubble-actions">
                    <button
                      type="button"
                      className="user-bubble-action"
                      onClick={handleCopyPrompt}
                    >
                      {copiedPrompt ? <Check size={12.5} /> : <Copy size={12.5} />}
                      <span>{copiedPrompt ? t("copied") : t("copyCode")}</span>
                    </button>
                    <button
                      type="button"
                      className="user-bubble-action"
                      disabled={busy || isRunning}
                      onClick={handleReEdit}
                    >
                      <Pencil size={12.5} />
                      <span>{t("reEdit")}</span>
                    </button>
                  </div>
                </div>
                <MarkdownView content={turn.prompt} />
              </div>
            )
          )}

          {turn.steeringNotes.length > 0 && (
            <div className="steering-pills">
              {turn.steeringNotes.map((note, idx) => (
                <div key={idx} className="steering-pill">
                  <span className="steering-label">
                    <Compass size={11} />
                    {t("steeringNote")}:
                  </span>
                  <MarkdownView content={note} />
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Assistant Execution Card */}
        <div className={`assistant-card has-header${isRunning ? " running" : ""}`}>
          {/* Card Header */}
          <div className="assistant-card-header">
            <div className="assistant-card-identity">
              <AgentIcon agentId={turn.agentId} size="lg" />
              <div className="assistant-card-titles">
                <div className="assistant-card-name-row">
                  <span className="assistant-card-name">{agentMeta.name}</span>
                  {from && (
                    <span className="badge badge-info">
                      {t("handoffFrom", { agent: getAgentMeta(from, customAgents).name })}
                    </span>
                  )}
                </div>
                {headerMeta.parts.length > 0 && (
                  <div className="assistant-card-meta" title={headerMeta.text}>
                    {headerMeta.parts.map((part, idx) => (
                      <span key={idx} className="assistant-card-meta-part">
                        {idx > 0 && (
                          <span className="assistant-card-meta-sep" aria-hidden="true">
                            ·
                          </span>
                        )}
                        <span className="assistant-card-meta-item">{part}</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <span className={`turn-status-pill ${statusTone}`}>
              <span className="turn-status-dot" aria-hidden="true" />
              <span>{statusLabel}</span>
            </span>
          </div>

          <div className="assistant-card-body">
            {/* Collapsible Thinking & Progress Inset Panel */}
            {hasThinking && (
              <div className="turn-inset-panel thinking-panel">
                <button
                  type="button"
                  className="turn-inset-header"
                  aria-expanded={reasoningOpen}
                  onClick={() => {
                    userToggledReasoning.current = true;
                    setReasoningOpen((v) => !v);
                  }}
                >
                  <span className="turn-inset-title">
                    {reasoningOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <span>{t("thinkingAndProgress")}</span>
                  </span>
                  <span className="turn-inset-status">
                    {isRunning
                      ? t("thinkingLiveUpdating")
                      : turn.planItems.length > 0
                        ? `${completedPlans}/${turn.planItems.length} · ${t("thinkingProcessRecord")}`
                        : t("thinkingProcessRecord")}
                  </span>
                </button>

                {reasoningOpen && (
                  <div className="turn-inset-body">
                    <div className="turn-inset-divider" />
                    <div className="turn-inset-content">
                      {turn.reasoningText && (
                        <div className="thinking-section">
                          <div className="turn-inset-sublabel">{t("processNotes")}</div>
                          <div className="thinking-notes">{turn.reasoningText}</div>
                        </div>
                      )}

                      {turn.planItems.length > 0 && (
                        <div
                          className={`thinking-section${turn.reasoningText ? " with-sep" : ""}`}
                        >
                          <div className="turn-inset-sublabel-row">
                            <span className="turn-inset-sublabel">{t("taskPlan")}</span>
                            {isRunning && (
                              <span className="turn-inset-count mono">
                                {completedPlans}/{turn.planItems.length}
                              </span>
                            )}
                          </div>
                          <div className="thinking-plan-list">
                            {turn.planItems.map((item) => (
                              <div
                                key={item.id}
                                className={`plan-item${item.status === "completed" ? " completed" : ""}`}
                              >
                                {item.status === "completed" ? (
                                  <CheckCircle2
                                    size={14}
                                    style={{ color: "var(--status-ok)", flexShrink: 0 }}
                                  />
                                ) : item.status === "in_progress" ? (
                                  <Loader2
                                    size={14}
                                    className="spin"
                                    style={{ color: "var(--turn-running-ink)", flexShrink: 0 }}
                                  />
                                ) : (
                                  <Circle
                                    size={14}
                                    style={{ color: "var(--ink-muted)", flexShrink: 0 }}
                                  />
                                )}
                                <span>{item.title}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Collapsed Tool Operations Summary Panel */}
            {turn.toolCalls.length > 0 && (
              <div className="turn-inset-panel tool-ops-panel">
                <button
                  type="button"
                  className="turn-inset-header"
                  aria-expanded={toolsOpen}
                  onClick={() => setToolsOpen((v) => !v)}
                >
                  <span className="turn-inset-title">
                    {toolsOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <span>{toolOpsLabel}</span>
                  </span>
                  {runningTools.length > 0 && (
                    <span
                      className="tool-ops-active-badge"
                      title={runningTools.map((c) => c.name).join(", ")}
                    >
                      <span className="tool-ops-active-dot" aria-hidden="true" />
                      <span>
                        {t("toolsRunningCount", { count: runningTools.length })}
                      </span>
                    </span>
                  )}
                </button>

                {toolsOpen && (
                  <div className="turn-inset-body">
                    <div className="turn-inset-divider" />
                    <div className="tool-ops-list">
                      {turn.toolCalls.map((call) => (
                        <ToolCallItem key={call.callId} call={call} />
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Running Indicator or Assistant Markdown Output */}
            {isRunning && !turn.assistantText ? (
              <div className="turn-working-indicator" role="status" aria-live="polite">
                <span className="turn-working-label">
                  <span className="working-dots" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  <span>{t("workingOnTask")}</span>
                </span>
                {durationText && (
                  <span className="turn-live-elapsed" aria-live="off">
                    {t("turnElapsed", { duration: durationText })}
                  </span>
                )}
              </div>
            ) : turn.assistantText ? (
              <MarkdownView content={turn.assistantText} streaming={isRunning} />
            ) : null}

            {isRunning && turn.assistantText && (durationText || tokenStatsText) && (
              <div className="turn-meta-bar is-live" role="status" aria-live="off">
                <span className="turn-working-inline">
                  <span className="working-dots" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  <span>{t("runningLabel")}</span>
                </span>
                <div className="turn-meta-stats">
                  {durationText && (
                    <span className="turn-meta-stat turn-meta-duration">
                      {t("turnElapsed", { duration: durationText })}
                    </span>
                  )}
                  {tokenStatsText && (
                    <span
                      className="turn-meta-stat turn-meta-tokens"
                      title={tokenStatsTooltip}
                    >
                      {tokenStatsText}
                    </span>
                  )}
                </div>
              </div>
            )}

            {turn.status === "failed" && turn.errorMessage && (
              <div className="turn-error-banner">{turn.errorMessage}</div>
            )}

            {/* Footer Actions & Stats Bar (hidden while running) */}
            {!isRunning && (
              <div className="turn-meta-bar">
                <div className="turn-meta-actions">
                  {turn.assistantText && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs turn-meta-action-btn"
                      onClick={handleCopyAnswer}
                    >
                      {copiedAnswer ? <Check size={13} /> : <Copy size={13} />}
                      <span>{copiedAnswer ? t("copied") : t("copyReply")}</span>
                    </button>
                  )}

                  {hasSnapshot && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs turn-meta-action-btn"
                      title={
                        snapshotShortRef
                          ? `${t("viewTurnDiff")} (${snapshotShortRef})`
                          : t("viewTurnDiff")
                      }
                      onClick={() => onViewDiff(turn.seq)}
                    >
                      <FileDiff size={13} />
                      <span>Diff</span>
                    </button>
                  )}

                  {reviewer && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs turn-meta-action-btn"
                      title={t(reviewAvailable ? "reviewBy" : "reviewUnavailable", {
                        agent: reviewerName,
                        seq: turn.seq,
                      })}
                      aria-expanded={confirmingReview}
                      disabled={busy || !reviewAvailable}
                      onClick={() => {
                        setConfirmingRevert(false);
                        setConfirmingReview((value) => !value);
                      }}
                    >
                      <ScanSearch size={13} />
                      <span>{t("review")}</span>
                    </button>
                  )}

                  {!remote && <button
                    type="button"
                    className="btn btn-ghost btn-xs turn-meta-action-btn"
                    onClick={() => onFork(turn.seq)}
                    disabled={busy || isRunning || !canFork}
                    title={t(canFork ? "forkDetail" : "snapshotUnavailable")}
                  >
                    <GitFork size={13} />
                    <span>{t("forkFromTurn")}</span>
                  </button>}

                  {!remote && reviewSeq == null &&
                    (confirmingRevert && canRevert ? (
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
                        className="btn btn-ghost btn-xs turn-meta-action-btn"
                        disabled={busy || isRunning || !canRevert}
                        onClick={() => {
                          setConfirmingReview(false);
                          setConfirmingRevert(true);
                        }}
                        title={t(canRevert ? "revertToTurn" : "snapshotUnavailable")}
                      >
                        <RotateCcw size={13} />
                        <span>{t("revertToTurn")}</span>
                      </button>
                    ))}

                  {reviewSeq == null && (
                    <span
                      className={`turn-context-tag ${turn.contextMode === "native_resume" ? "is-native" : "is-replay"}`}
                    >
                      {turn.contextMode === "native_resume"
                        ? t("nativeResume")
                        : t("replayFolded")}
                    </span>
                  )}
                </div>

                {(durationText || tokenStatsText) && (
                  <div className="turn-meta-stats">
                    {durationText && (
                      <span
                        className="turn-meta-stat turn-meta-duration"
                        title={durationTooltip}
                      >
                        {t("turnElapsed", { duration: durationText })}
                      </span>
                    )}
                    {tokenStatsText && (
                      <span
                        className="turn-meta-stat turn-meta-tokens"
                        title={tokenStatsTooltip}
                      >
                        {tokenStatsText}
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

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
        </div>
      </article>
    );
  }
);

export const ConversationPane: React.FC = () => {
  const { t } = useI18n();
  const activeThreadId = useStoreSelector((s) => s.activeThreadId);
  const draftThread = useStoreSelector((s) => s.draftThread);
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
  const draftProject =
    draftThread && draftThread.projectId
      ? projects.find((p) => p.projectId === draftThread.projectId)
      : undefined;
  const virtualDraftThread = useMemo<ThreadRecord | null>(() => {
    if (!draftThread) return null;
    return {
      threadId: draftThread.draftKey,
      projectId: draftThread.projectId,
      title:
        draftThread.projectId === null
          ? t("draftDirectTitle")
          : t("draftProjectTitle"),
      status: "idle",
      activeAgentId: draftThread.activeAgentId,
      activeModelId: draftThread.activeModelId,
      reasoningEffort: draftThread.reasoningEffort,
      inferenceSpeed: draftThread.inferenceSpeed,
      executionMode: draftThread.executionMode,
      nativeSessionId: null,
      nativeSessionAgentId: null,
      historyEpoch: 1,
      pinned: false,
      archived: false,
      worktreePath: null,
      worktreeBranch: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      createdAt: "",
      updatedAt: "",
    };
  }, [draftThread, t]);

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
  const online = useSshOnline(project?.ssh);
  const allowDiff = !isDirectChat && online;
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
          remote={!!project?.ssh}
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

  if (!thread && draftThread && virtualDraftThread) {
    const isDraftDirect = draftThread.projectId === null;
    return (
      <div className="conversation-shell">
        <div className="conversation-body-wrap">
          <div className="empty-state">
            <div className="empty-state-icon">
              {draftProject?.ssh ? <Server size={22} /> : <Sparkles size={22} />}
            </div>
            {isDraftDirect ? (
              <span className="branch-pill direct-chat-pill" title={t("directChatHint")}>
                <MessageSquare size={11} />
                <span>{t("directChat")}</span>
              </span>
            ) : draftProject ? (
              <span className="branch-pill draft-project-pill" title={draftProject.repoRootPath}>
                <Folder size={11} />
                <span>{draftProject.name}</span>
              </span>
            ) : null}
            <h3>
              {isDraftDirect
                ? t("emptyDirectChatTitle")
                : draftProject
                  ? t("emptyProjectDraftTitle", { project: draftProject.name })
                  : t("emptyChatTitle")}
            </h3>
            <p>
              {draftProject?.ssh
                ? t("sshEmpty", { host: draftProject.ssh.address })
                : isDraftDirect
                ? t("emptyDirectChatSubtitle")
                : t("emptyChatSubtitle")}
            </p>
            {draftProject?.ssh && (
              <bdi dir="ltr" className="mono ssh-path">
                {draftProject.repoRootPath}
                {draftProject.defaultBranch && " · " + draftProject.defaultBranch}
              </bdi>
            )}
          </div>
        </div>

        <Composer
          key={virtualDraftThread.threadId}
          thread={virtualDraftThread}
          project={draftProject}
          isTurnRunning={false}
        />
      </div>
    );
  }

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
            onClick={() => storeActions.startDraftThread(null)}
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
            <p>{project?.ssh ? t("sshEmpty", { host: project.ssh.address }) :
              isDirectChat ? t("emptyDirectChatSubtitle") : t("emptyChatSubtitle")}</p>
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
