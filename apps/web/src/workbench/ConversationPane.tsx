/**
 * 对话流渲染面板组件。
 *
 * 严格遵循设计规范中的三段式助手回复卡片（`.assistant-message`）：
 * 1. 顶部元信息栏：34px `AgentAvatar` + 加粗 Agent 名称 + 点分隔配置（模型 · 推理档位 · 模式）
 *    + 右侧软胶囊状态徽标（已完成 / 运行中 / 等待审批 / 已取消 / 执行失败）；
 * 2. 中部内容区：双叠可折叠过程抽屉（`TurnProcessDrawers`：`思考与进展` + `N 项工具操作`）
 *    -> Markdown 回答正文 -> 轻量文件与命令足迹胶囊（`TurnFootprintPill`）；
 * 3. 底部通栏操作与统计条（`TurnFooterBar`）：复制回复、重试、耗时、输入/输出/合计 Token、
 *    上下文占比、`上下文 ↗` 详情浮层及 `···` 溢出菜单（含回滚到此轮与重试此轮）。
 */

import {
  normalizeAgentExecutionMode,
  type CompactionCheckpointRecord,
  type ThreadRecord,
  type TurnArtifactFootprint,
  type TurnRecord,
  type TurnToolActivity,
} from "@ollie/contracts";
import {
  AgentAvatar,
  MarkdownContent,
  SparklesIcon,
  TurnAttachmentList,
  TurnFooterBar,
  TurnFootprintPill,
  TurnProcessDrawers,
} from "../components/index.ts";
import {
  formatTurnStatusLabel,
  getAgentDisplayName,
  getModeDisplayName,
} from "./helpers.ts";
import type { DoctorAgentEntry } from "./types.ts";

export interface ConversationPaneProps {
  activeThread: ThreadRecord | null;
  turns: readonly TurnRecord[];
  footprintsByTurn: ReadonlyMap<string, TurnArtifactFootprint>;
  toolActivitiesByTurn: ReadonlyMap<string, TurnToolActivity[]>;
  activeThreadCheckpoint: CompactionCheckpointRecord | null;
  displayedDoctorAgents: readonly DoctorAgentEntry[];
  httpBaseUrl: string;
  authToken: string | null;
  /** 回滚到指定回合（触发 `thread.rollback_to_turn`）。 */
  onRollback: (targetTurnId: string) => void;
  /** 重试指定回合（沿用原提示词、模型配置与附件列表）。 */
  onRetryTurn: (turn: TurnRecord) => void;
  /** 从足迹胶囊点击变更文件时直跳该轮次该文件的 Git Diff 视图。 */
  onInspectTurnFileDiff?: (turnSeq: number, filePath: string) => void;
  /** 一键从 Plan 规划结果恢复并执行实施（恢复 previousBuildMode）。 */
  onExecutePlan?: (turn: TurnRecord) => void;
}

export function ConversationPane({
  activeThread,
  turns,
  footprintsByTurn,
  toolActivitiesByTurn,
  activeThreadCheckpoint,
  displayedDoctorAgents,
  httpBaseUrl,
  authToken,
  onRollback,
  onRetryTurn,
  onInspectTurnFileDiff,
  onExecutePlan,
}: ConversationPaneProps) {
  const isThreadIdle = !activeThread?.runningTurnId;

  return (
    <>
      {turns.map((turn) => {
        const footprint = footprintsByTurn.get(turn.turnId) ?? null;
        // 优先读取实时流式聚合的工具活动表，回落至持久化的 turn.toolActivities
        const turnActivities =
          toolActivitiesByTurn.get(turn.turnId) ?? turn.toolActivities ?? [];
        const agentDisplay = getAgentDisplayName(displayedDoctorAgents, turn.agentId);
        const turnModeLabel = getModeDisplayName(
          displayedDoctorAgents,
          turn.agentId,
          turn.agentMode,
        );
        const isTurnActive =
          turn.state === "running" ||
          turn.state === "queued" ||
          turn.state === "awaiting_approval" ||
          turn.state === "awaiting_question" ||
          turn.state === "cooldown_waiting";
        const isTurnError = turn.state === "failed" || turn.state === "cancelled";
        const isCompletedPlanTurn =
          turn.state === "completed" &&
          normalizeAgentExecutionMode(turn.agentMode, "supervised") === "plan";

        return (
          <article key={turn.turnId} className="turn-block" data-status={turn.state}>
            {/* 极简轮次分割线：操作项已统一收纳到卡片底部 `TurnFooterBar` 中 */}
            <div className="turn-divider">
              <span>Turn #{turn.seq}</span>
              <span className="turn-divider-line" />
            </div>

            {/* 用户提问气泡 + 随本轮提交的图片/文件附件 */}
            <div className="user-message">
              <div className="user-message-heading">
                <span className="message-label">You</span>
              </div>
              {turn.promptText && (
                <div className="user-prompt">
                  <MarkdownContent content={turn.promptText} showCopyButton={false} />
                </div>
              )}
              <TurnAttachmentList
                attachments={turn.attachments}
                httpBaseUrl={httpBaseUrl}
                authToken={authToken}
              />
            </div>

            {/* 运行期间追加的受保护 Live Steer 引导指令 */}
            {turn.steering.map((s, idx) => (
              <div key={idx} className="steer-note">
                ↳ Live Steer: {s}
              </div>
            ))}

            {/* 三段式助手回复卡片 */}
            <div className="assistant-message">
              {/* 区域 1：头部（34px 头像 + Agent 名 + 点分隔配置 + 状态软胶囊） */}
              <div className="assistant-heading">
                <AgentAvatar agentId={turn.agentId} size="lg" title={agentDisplay} />
                <div className="message-identity">
                  <strong>{agentDisplay}</strong>
                  <div className="message-model-meta">
                    <span>
                      {turn.modelId && turn.modelId !== "default"
                        ? turn.modelId
                        : "default model"}
                    </span>
                    {turn.reasoningEffort && <span>推理 {turn.reasoningEffort}</span>}
                    {turnModeLabel && <span>{turnModeLabel}</span>}
                  </div>
                </div>
                <span className="turn-status" data-status={turn.state}>
                  <i />
                  {formatTurnStatusLabel(turn.state)}
                </span>
              </div>

              {/* 区域 2：过程抽屉 + Markdown 回答正文 + 足迹胶囊 */}
              <div className="assistant-content">
                <TurnProcessDrawers
                  thinkingText={turn.thinkingText}
                  activities={turnActivities}
                  isRunning={isTurnActive}
                />

                {turn.answerText ? (
                  <div className="turn-answer">
                    <MarkdownContent content={turn.answerText} showCopyButton />
                  </div>
                ) : !isTurnError ? (
                  <div className="turn-waiting">
                    {isTurnActive && <span className="running-pulse" />}
                    <span>
                      {turn.state === "awaiting_approval"
                        ? "等待权限审批…"
                        : turn.state === "awaiting_question"
                          ? "等待补充回答…"
                          : turn.state === "cooldown_waiting"
                            ? `触发限流，将于 ${turn.cooldownResetAt ? new Date(turn.cooldownResetAt).toLocaleTimeString() : "稍后"} 自动续跑…`
                            : `正在等待 ${agentDisplay} 响应…`}
                    </span>
                  </div>
                ) : null}

                {(turn.failureReason || (!turn.answerText && isTurnError)) && (
                  <div
                    className={`turn-failure-note ${
                      turn.state === "cancelled" ? "is-cancelled" : ""
                    }`}
                  >
                    {turn.failureReason ??
                      (turn.state === "cancelled" ? "本轮已取消。" : "执行失败，未返回内容。")}
                  </div>
                )}

                <TurnFootprintPill
                  footprint={footprint}
                  onInspectChangedFile={
                    onInspectTurnFileDiff
                      ? (filePath) => onInspectTurnFileDiff(turn.seq, filePath)
                      : undefined
                  }
                />

                {isCompletedPlanTurn && isThreadIdle && onExecutePlan && (
                  <div className="execute-plan-cta-bar">
                    <span className="execute-plan-cta-copy">
                      Plan ready — switch back to{" "}
                      <strong>{activeThread?.previousBuildMode ?? "supervised"}</strong> and execute?
                    </span>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => onExecutePlan(turn)}
                    >
                      <SparklesIcon size={13} />
                      <span>Execute Plan</span>
                    </button>
                  </div>
                )}
              </div>

              {/* 区域 3：底部通栏（复制、重试、耗时、Token 消耗、上下文占比与更多菜单） */}
              <TurnFooterBar
                turnState={turn.state}
                answerText={turn.answerText}
                usage={turn.usage}
                startedAt={turn.startedAt}
                completedAt={turn.completedAt}
                executionMode={turn.executionMode}
                modelId={turn.modelId}
                reasoningEffort={turn.reasoningEffort}
                agentMode={turnModeLabel ?? turn.agentMode}
                footprint={footprint}
                activeCheckpoint={activeThreadCheckpoint}
                canRollback={isThreadIdle}
                onRollback={() => onRollback(turn.turnId)}
                onRetry={isThreadIdle ? () => onRetryTurn(turn) : undefined}
              />
            </div>
          </article>
        );
      })}
    </>
  );
}
