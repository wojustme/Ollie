import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  Compass,
  GitBranch,
  Image as ImageIcon,
  Loader2,
  MoreHorizontal,
  Server,
} from "lucide-react";
import type {
  AgentExecutionMode,
  ApprovalRequest,
  AttachmentRef,
  ProjectRecord,
  PrototypeSummary,
  QuestionRequest,
  ThreadRecord,
  TurnRecord,
  WorktreeDiffResponse,
} from "../ipc/types.ts";
import { previewRevision } from "../ipc/ollieSteering.ts";
import { getAgentMeta } from "../utils/agents.ts";
import {
  isMobileDraftThreadId,
  isTurnActive,
  type RemoteApprovalDecision,
  type ThreadQueueState,
} from "./model.ts";
import { MobileChangesView } from "./MobileChangesView.tsx";
import { MobileComposer } from "./MobileComposer.tsx";
import { MobileAgentGlyph, type MobileCatalogContext } from "./MobileConfigSheet.tsx";
import { MobileMarkdown } from "./MobileMarkdown.tsx";
import { MobilePendingRequests } from "./MobilePendingRequests.tsx";
import { MobilePrototypeView } from "./MobilePrototypeView.tsx";
import { RunningTurnBar } from "./RunningTurnBar.tsx";
import { ToolTimeline } from "./ToolTimeline.tsx";

export type ThreadSubTab = "chat" | "changes" | "prototype";

export interface ThreadWorkspaceProps {
  thread: ThreadRecord;
  project: ProjectRecord | null;
  turns: readonly TurnRecord[];
  loadingTurns: boolean;
  hasOlderTurns: boolean;
  runningTurnId: string | null;
  approvals: readonly ApprovalRequest[];
  questions: readonly QuestionRequest[];
  queue: ThreadQueueState | null;
  diff: WorktreeDiffResponse | null;
  diffLoading: boolean;
  diffError: string | null;
  prototypes: readonly PrototypeSummary[];
  sshConnected: boolean;
  canWrite: boolean;
  canApprove: boolean;
  allowElevation: boolean;
  canAnswer: boolean;
  canControl: boolean;
  canManageThread: boolean;
  canWorkspaceActions: boolean;
  canUploadImages: boolean;
  steeringRequestId: string | null;
  reorderingQueue: boolean;
  catalog: MobileCatalogContext;
  onBack: () => void;
  onOpenThreadMenu: () => void;
  onLoadOlderTurns: () => void;
  onEnsureDiff: (threadId: string) => void;
  onRefreshDiff: (threadId: string) => void;
  onSend: (prompt: string, attachments: AttachmentRef[]) => Promise<void>;
  onUploadImage: (file: File) => Promise<AttachmentRef>;
  onUpdateConfig: (patch: {
    agentId?: string;
    modelId?: string | null;
    reasoningEffort?: string | null;
    inferenceSpeed?: string | null;
    executionMode?: AgentExecutionMode;
  }) => Promise<void>;
  onRefreshModels: (agentId: string, force?: boolean) => Promise<void>;
  onResolveApproval: (
    approvalId: string,
    decision: RemoteApprovalDecision,
    expectedTurnId: string
  ) => Promise<void>;
  onAnswerQuestion: (questionId: string, answer: string) => Promise<void>;
  onSteerTurn: (threadId: string, turnId: string, note: string) => Promise<void>;
  onSetOlliePaused: (threadId: string, turnId: string, paused: boolean) => Promise<void>;
  onCancelTurn: (threadId: string, turnId: string) => Promise<void>;
  onPauseQueue: () => Promise<void>;
  onResumeQueue: () => Promise<void>;
  onRemoveQueued: (requestId: string) => Promise<void>;
  onReorderQueue: (requestIds: string[]) => Promise<void>;
  onSteerQueued: (requestId: string) => Promise<void>;
  onReplaceQueued: (
    requestId: string,
    prompt: string,
    attachments: AttachmentRef[]
  ) => Promise<void>;
  onApplyQueueSettings: (requestId: string) => Promise<void>;
  onCreateNewThread: () => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

export const ThreadWorkspace: React.FC<ThreadWorkspaceProps> = ({
  thread,
  project,
  turns,
  loadingTurns,
  hasOlderTurns,
  runningTurnId,
  approvals,
  questions,
  queue,
  diff,
  diffLoading,
  diffError,
  prototypes,
  sshConnected,
  canWrite,
  canApprove,
  allowElevation,
  canAnswer,
  canControl,
  canManageThread,
  canWorkspaceActions,
  canUploadImages,
  steeringRequestId,
  reorderingQueue,
  catalog,
  onBack,
  onOpenThreadMenu,
  onLoadOlderTurns,
  onEnsureDiff,
  onRefreshDiff,
  onSend,
  onUploadImage,
  onUpdateConfig,
  onRefreshModels,
  onResolveApproval,
  onAnswerQuestion,
  onSteerTurn,
  onSetOlliePaused,
  onCancelTurn,
  onPauseQueue,
  onResumeQueue,
  onRemoveQueued,
  onReorderQueue,
  onSteerQueued,
  onReplaceQueued,
  onApplyQueueSettings,
  onCreateNewThread,
  onNotify,
}) => {
  const [subTab, setSubTab] = useState<ThreadSubTab>("chat");
  const feedRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);
  const onEnsureDiffRef = useRef(onEnsureDiff);
  onEnsureDiffRef.current = onEnsureDiff;
  const isDraft = isMobileDraftThreadId(thread.threadId);

  useEffect(() => {
    setSubTab("chat");
    autoScrollRef.current = true;
  }, [thread.threadId]);

  // Fetch diff strictly once on entering Changes tab (only if unloaded or marked stale)
  useEffect(() => {
    if (subTab === "changes" && !isDraft && canWrite) {
      onEnsureDiffRef.current(thread.threadId);
    }
  }, [subTab, thread.threadId, isDraft, canWrite]);

  useEffect(() => {
    if (subTab !== "chat" || !autoScrollRef.current) return;
    const el = feedRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [turns, subTab, approvals.length, questions.length]);

  const activeTurn = useMemo(
    () =>
      (runningTurnId ? turns.find((t) => t.turnId === runningTurnId) : null) ??
      turns.find((t) => isTurnActive(t)) ??
      null,
    [turns, runningTurnId]
  );

  const effectiveRunningTurnId = runningTurnId ?? (activeTurn ? activeTurn.turnId : null);
  const diffCount = diff?.files.length ?? 0;

  return (
    <>
      <header className="om-topbar">
        <div className="om-topbar-left">
          <button type="button" className="om-icon-btn" aria-label="返回" onClick={onBack}>
            <ChevronLeft size={20} />
          </button>
          <div className="om-thread-header-title">
            <span className="om-thread-header-name">{thread.title}</span>
            <span className="om-thread-header-sub">
              {project ? (
                <>
                  {project.ssh && <Server size={10} />}
                  <span>{project.name}</span>
                  {(thread.worktreeBranch || project.defaultBranch) && (
                    <>
                      <span>·</span>
                      <GitBranch size={10} />
                      <span className="om-mono">
                        {thread.worktreeBranch ?? project.defaultBranch}
                      </span>
                    </>
                  )}
                </>
              ) : (
                <span>临时单聊</span>
              )}
            </span>
          </div>
        </div>

        <div className="om-topbar-right">
          {!isDraft && (
            <div className="om-segmented" role="tablist" aria-label="会话视图">
              <button
                type="button"
                role="tab"
                aria-selected={subTab === "chat"}
                className={`om-seg-btn${subTab === "chat" ? " active" : ""}`}
                onClick={() => setSubTab("chat")}
              >
                对话
              </button>
              {project && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={subTab === "changes"}
                  className={`om-seg-btn${subTab === "changes" ? " active" : ""}`}
                  onClick={() => setSubTab("changes")}
                >
                  <span>变更</span>
                  {diffCount > 0 && (
                    <span className="om-mono" style={{ fontSize: 11, color: "var(--om-green)" }}>
                      +{diffCount}
                    </span>
                  )}
                </button>
              )}
              {prototypes.length > 0 && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={subTab === "prototype"}
                  className={`om-seg-btn${subTab === "prototype" ? " active" : ""}`}
                  onClick={() => setSubTab("prototype")}
                >
                  原型
                </button>
              )}
            </div>
          )}

          {canManageThread && !isDraft && (
            <button
              type="button"
              className="om-icon-btn"
              aria-label="管理会话"
              onClick={onOpenThreadMenu}
            >
              <MoreHorizontal size={18} />
            </button>
          )}
        </div>
      </header>

      {subTab === "chat" ? (
        <>
          <div
            ref={feedRef}
            className="om-feed"
            onScroll={() => {
              const el = feedRef.current;
              if (!el) return;
              autoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
            }}
          >
            {hasOlderTurns && (
              <button
                type="button"
                className="om-btn sm om-load-older"
                disabled={loadingTurns}
                onClick={onLoadOlderTurns}
              >
                {loadingTurns ? <Loader2 size={13} className="om-spin" /> : "加载更早的对话"}
              </button>
            )}

            {loadingTurns && turns.length === 0 ? (
              <div className="om-empty-state">
                <Loader2 size={20} className="om-spin" />
                <div className="om-empty-sub">正在同步会话记录…</div>
              </div>
            ) : turns.length === 0 ? (
              <div className="om-empty-state">
                <MobileAgentGlyph
                  agentId={thread.activeAgentId}
                  customAgents={catalog.customAgents}
                  size={20}
                />
                <div className="om-empty-title">{isDraft ? "开始新会话" : "准备就绪"}</div>
                <div className="om-empty-sub">
                  {isDraft
                    ? "可先在下方调整 Agent / 模型 / 推理深度与权限模式，发送首条消息时才会正式创建会话。"
                    : "下方可随时切换 Agent / 模型 / 推理深度与四档执行权限，或输入 / 触发快捷指令。"}
                </div>
              </div>
            ) : (
              turns.map((turn) => {
                const running = isTurnActive(turn);
                const turnAgent = getAgentMeta(turn.agentId, catalog.customAgents);
                return (
                  <article key={turn.turnId} className="om-turn">
                    {/* User Prompt & Integrated Steering Addendum */}
                    {(turn.prompt || turn.attachments.length > 0 || turn.steeringNotes.length > 0) && (
                      <div className="om-user-wrap">
                        {turn.attachments.length > 0 && (
                          <div className="om-user-att-row">
                            {turn.attachments.map((att) => (
                              <span key={att.attachmentId} className="om-badge">
                                <ImageIcon size={11} />
                                <span>{att.name}</span>
                              </span>
                            ))}
                          </div>
                        )}
                        {(turn.prompt || turn.steeringNotes.length > 0) && (
                          <div
                            className={`om-user-bubble${turn.steeringNotes.length > 0 ? " has-steering" : ""}`}
                          >
                            {turn.prompt && (
                              turn.steeringNotes.length > 0 ? (
                                <div className="om-user-prompt">{turn.prompt}</div>
                              ) : (
                                turn.prompt
                              )
                            )}
                            {turn.steeringNotes.length > 0 && (
                              <div
                                className={`om-steer-addendum${turn.prompt ? "" : " is-standalone"}`}
                              >
                                {turn.steeringNotes.map((note, idx) => {
                                  const steps = previewRevision(note);
                                  const suffix =
                                    turn.steeringNotes.length > 1 ? ` ${idx + 1}` : "";
                                  return (
                                    <div
                                      key={idx}
                                      className={`om-steer-row${steps.length > 0 ? " is-plan" : ""}`}
                                    >
                                      <span className="om-steer-badge">
                                        <Compass size={11} aria-hidden="true" />
                                        <span>
                                          {steps.length > 0 ? "调整计划" : "引导"}
                                          {suffix}
                                        </span>
                                      </span>
                                      {steps.length > 0 ? (
                                        <ol className="om-steer-plan-list">
                                          {steps.map((step, sIdx) => (
                                            <li key={sIdx}>{step}</li>
                                          ))}
                                        </ol>
                                      ) : (
                                        <span className="om-steer-text">{note}</span>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Flush Left-Aligned Assistant Stream */}
                    <div className="om-assistant-block">
                      <div className="om-assistant-meta">
                        <MobileAgentGlyph
                          agentId={turn.agentId}
                          customAgents={catalog.customAgents}
                          size={10}
                        />
                        <strong>{turnAgent.name}</strong>
                        {turn.modelId && <span className="om-mono">{turn.modelId}</span>}
                        {turn.handoffFromAgentId && (
                          <span className="om-handoff-tag">接力</span>
                        )}
                        {running && <Loader2 size={11} className="om-spin" color="var(--om-blue)" />}
                      </div>

                      <ToolTimeline
                        toolCalls={turn.toolCalls}
                        reasoningText={turn.reasoningText}
                        planItems={turn.planItems}
                        isRunning={running}
                        hasAssistantText={turn.assistantText.trim().length > 0}
                        onInspectChanges={project ? () => setSubTab("changes") : undefined}
                      />

                      {turn.assistantText && (
                        <MobileMarkdown content={turn.assistantText} streaming={running} />
                      )}

                      {turn.errorMessage && (
                        <div className="om-turn-error">{turn.errorMessage}</div>
                      )}
                    </div>
                  </article>
                );
              })
            )}
          </div>

          {/* Sticky Pending Approvals & Questions Dock (Desktop Parity) */}
          <MobilePendingRequests
            approvals={approvals}
            questions={questions}
            thread={thread}
            project={project ?? undefined}
            canWrite={canWrite}
            canApprove={canApprove}
            allowElevation={allowElevation}
            canAnswer={canAnswer}
            onResolveApproval={onResolveApproval}
            onAnswerQuestion={onAnswerQuestion}
          />

          {/* Thumb-Zone Running Turn Control Strip (Desktop OllieTurnControls + Two-Tap Stop) */}
          {effectiveRunningTurnId && (
            <RunningTurnBar
              threadId={thread.threadId}
              turnId={effectiveRunningTurnId}
              activeTurn={activeTurn}
              customAgents={catalog.customAgents}
              awaitingApproval={approvals.length > 0 || questions.length > 0}
              canWrite={canWrite}
              canControl={canControl}
              onSteer={onSteerTurn}
              onSetOlliePaused={onSetOlliePaused}
              onCancel={onCancelTurn}
            />
          )}

          {/* Desktop-Parity Composer */}
          <MobileComposer
            thread={thread}
            project={project}
            turns={turns}
            activeTurn={activeTurn}
            queue={queue}
            isRunning={Boolean(effectiveRunningTurnId)}
            sshConnected={sshConnected}
            canWrite={canWrite}
            allowElevation={allowElevation}
            canUploadImages={canUploadImages}
            canManageThread={canManageThread}
            steeringRequestId={steeringRequestId}
            reorderingQueue={reorderingQueue}
            catalog={catalog}
            onSend={onSend}
            onUploadImage={onUploadImage}
            onUpdateConfig={onUpdateConfig}
            onRefreshModels={onRefreshModels}
            onPauseQueue={onPauseQueue}
            onResumeQueue={onResumeQueue}
            onRemoveQueued={onRemoveQueued}
            onReorderQueue={onReorderQueue}
            onSteerQueued={onSteerQueued}
            onReplaceQueued={onReplaceQueued}
            onApplyQueueSettings={onApplyQueueSettings}
            onOpenChangesTab={() => {
              if (project) setSubTab("changes");
            }}
            onCreateNewThread={onCreateNewThread}
          />
        </>
      ) : subTab === "changes" ? (
        <MobileChangesView
          thread={thread}
          project={project}
          turns={turns}
          diff={diff}
          loading={diffLoading}
          error={diffError}
          canWrite={canWrite}
          canWorkspaceActions={canWorkspaceActions}
          isRunning={Boolean(effectiveRunningTurnId)}
          onRefresh={() => onRefreshDiff(thread.threadId)}
          onNotify={onNotify}
        />
      ) : (
        <MobilePrototypeView threadId={thread.threadId} prototypes={prototypes} />
      )}
    </>
  );
};
