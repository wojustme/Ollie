/**
 * 多 Agent 并行对比竞技场面板（`ArenaSplitPane`）。
 *
 * 充分发挥底层 `isolated_worktree` 并发池能力：
 * 用户一次输入 Prompt，同时在两条独立 Worktree 会话中派发给两个不同 CLI Agent（如 Claude + Codex），
 * 左右分屏实时流式对比思考过程、工具足迹与回复质量，并可一键跳转到胜出方的完整对话或 Git Diff。
 */

import { useState } from "react";
import type { OllieClientSyncStore } from "@ollie/client";
import type { AgentId, ProjectRecord } from "@ollie/contracts";
import {
  AgentAvatar,
  GitCompareIcon,
  MarkdownContent,
  MessageSquareIcon,
  SparklesIcon,
  TurnFootprintPill,
  TurnProcessDrawers,
  UiSelect,
  type UiSelectOption,
} from "../components/index.ts";
import { useI18n } from "../i18n/index.tsx";
import { formatTurnStatusLabel, getAgentDisplayName } from "./helpers.ts";
import type { DoctorAgentEntry } from "./types.ts";

export interface ArenaSplitPaneProps {
  store: OllieClientSyncStore;
  storeVersion: number;
  displayedDoctorAgents: readonly DoctorAgentEntry[];
  activeProject: ProjectRecord | null;
  leftThreadId: string | null;
  rightThreadId: string | null;
  onLaunchArena: (options: {
    prompt: string;
    leftAgent: AgentId;
    rightAgent: AgentId;
    projectId: string | null;
  }) => Promise<{ leftThreadId: string; rightThreadId: string } | null>;
  onArenaThreadsChange: (leftId: string | null, rightId: string | null) => void;
  onAdoptThread: (threadId: string, openDiff?: boolean) => void;
}

export function ArenaSplitPane({
  store,
  displayedDoctorAgents,
  activeProject,
  leftThreadId,
  rightThreadId,
  onLaunchArena,
  onArenaThreadsChange,
  onAdoptThread,
}: ArenaSplitPaneProps) {
  const { locale, t } = useI18n();
  const defaultLeft = displayedDoctorAgents[0]?.agentId ?? "claude";
  const defaultRight = displayedDoctorAgents[1]?.agentId ?? "codex";

  const [leftAgent, setLeftAgent] = useState<AgentId>(defaultLeft);
  const [rightAgent, setRightAgent] = useState<AgentId>(defaultRight);
  const [prompt, setPrompt] = useState("");
  const [launching, setLaunching] = useState(false);

  const agentOptions: UiSelectOption[] = displayedDoctorAgents.map((a) => ({
    value: a.agentId,
    label: a.displayName,
    prefix: <AgentAvatar agentId={a.agentId} size="xs" />,
    badge: {
      label: a.installed ? t("common.ready") : t("common.missing"),
      tone: a.installed ? "success" : "muted",
    },
  }));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim() || launching) return;
    setLaunching(true);
    try {
      const res = await onLaunchArena({
        prompt: prompt.trim(),
        leftAgent,
        rightAgent,
        projectId: activeProject?.projectId ?? null,
      });
      if (res) {
        onArenaThreadsChange(res.leftThreadId, res.rightThreadId);
        setPrompt("");
      }
    } finally {
      setLaunching(false);
    }
  };

  const renderColumn = (sideLabel: string, threadId: string | null) => {
    const thread = threadId ? store.threads.get(threadId) ?? null : null;
    const turns = threadId
      ? (store.turnsByThread.get(threadId) ?? []).filter((t) => t.state !== "discarded")
      : [];
    const latest = turns[turns.length - 1] ?? null;
    const activities = latest
      ? store.toolActivitiesByTurn.get(latest.turnId) ?? latest.toolActivities ?? []
      : [];
    const footprint = latest ? store.footprintsByTurn.get(latest.turnId) ?? null : null;
    const worktree = threadId ? store.getThreadWorktree(threadId) : null;

    return (
      <div className="arena-column">
        <div className="arena-column-head">
          <div className="arena-column-id">
            {thread && <AgentAvatar agentId={thread.preferredAgent} size="sm" />}
            <div>
              <strong>
                {sideLabel} ·{" "}
                {thread
                  ? getAgentDisplayName(displayedDoctorAgents, thread.preferredAgent)
                  : t("arena.waiting")}
              </strong>
              {worktree && <code className="arena-wt-chip">{worktree.branchName}</code>}
            </div>
          </div>
          {thread && (
            <div className="arena-column-actions">
              <button
                type="button"
                className="btn btn-secondary diff-file-btn"
                onClick={() => onAdoptThread(thread.threadId, false)}
              >
                <MessageSquareIcon size={12} />
                <span>{t("arena.openChat")}</span>
              </button>
              <button
                type="button"
                className="btn btn-primary diff-file-btn"
                onClick={() => onAdoptThread(thread.threadId, true)}
              >
                <GitCompareIcon size={12} />
                <span>{t("arena.reviewDiff")}</span>
              </button>
            </div>
          )}
        </div>

        <div className="arena-column-body">
          {!latest ? (
            <div className="arena-empty-col">{t("arena.emptyCol")}</div>
          ) : (
            <>
              <TurnProcessDrawers
                thinkingText={latest.thinkingText}
                activities={activities}
                isRunning={
                  latest.state === "running" ||
                  latest.state === "queued" ||
                  latest.state === "awaiting_approval"
                }
              />
              {latest.answerText ? (
                <div className="turn-answer">
                  <MarkdownContent content={latest.answerText} showCopyButton />
                </div>
              ) : (
                <div className="turn-waiting">
                  <span className="running-pulse" />
                  <span>
                    {latest.failureReason ??
                      t("arena.runningState", { state: formatTurnStatusLabel(latest.state, locale) })}
                  </span>
                </div>
              )}
              <TurnFootprintPill footprint={footprint} />
            </>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="arena-workbench">
      <form className="arena-launch-bar" onSubmit={(e) => void handleSubmit(e)}>
        <div className="arena-selectors">
          <div className="arena-agent-pick">
            <span className="project-config-label">{t("arena.contenderA")}</span>
            <UiSelect
              label={t("arena.contenderA")}
              value={leftAgent}
              options={agentOptions}
              onValueChange={(v) => setLeftAgent(v as AgentId)}
              size="compact"
              side="bottom"
            />
          </div>
          <span className="arena-vs-badge">VS</span>
          <div className="arena-agent-pick">
            <span className="project-config-label">{t("arena.contenderB")}</span>
            <UiSelect
              label={t("arena.contenderB")}
              value={rightAgent}
              options={agentOptions}
              onValueChange={(v) => setRightAgent(v as AgentId)}
              size="compact"
              side="bottom"
            />
          </div>
          <span className="arena-scope-hint">
            {activeProject
              ? t("arena.scopeProject", { name: activeProject.name })
              : t("arena.scopeScratch")}
          </span>
        </div>

        <div className="arena-prompt-row">
          <input
            type="text"
            className="project-config-input arena-prompt-input"
            placeholder={t("arena.promptPlaceholder")}
            value={prompt}
            disabled={launching}
            onChange={(e) => setPrompt(e.target.value)}
          />
          <button
            type="submit"
            className="btn btn-primary"
            disabled={launching || !prompt.trim()}
          >
            <SparklesIcon size={14} />
            <span>{launching ? t("arena.dispatching") : t("arena.runParallel")}</span>
          </button>
        </div>
      </form>

      <div className="arena-split-grid">
        {renderColumn(t("arena.agentA"), leftThreadId)}
        {renderColumn(t("arena.agentB"), rightThreadId)}
      </div>
    </div>
  );
}
