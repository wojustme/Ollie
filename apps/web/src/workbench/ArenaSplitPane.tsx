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
    badge: { label: a.installed ? "ready" : "missing", tone: a.installed ? "success" : "muted" },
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
                {sideLabel} · {thread ? thread.preferredAgent : "Waiting"}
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
                <span>Open Chat</span>
              </button>
              <button
                type="button"
                className="btn btn-primary diff-file-btn"
                onClick={() => onAdoptThread(thread.threadId, true)}
              >
                <GitCompareIcon size={12} />
                <span>Review Diff</span>
              </button>
            </div>
          )}
        </div>

        <div className="arena-column-body">
          {!latest ? (
            <div className="arena-empty-col">
              Launch a prompt above to compare two agents in parallel isolated worktrees.
            </div>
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
                  <span>{latest.failureReason ?? `Running (${latest.state})…`}</span>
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
            <span className="project-config-label">Contender A</span>
            <UiSelect
              label="Contender A"
              value={leftAgent}
              options={agentOptions}
              onValueChange={(v) => setLeftAgent(v as AgentId)}
              size="compact"
              side="bottom"
            />
          </div>
          <span className="arena-vs-badge">VS</span>
          <div className="arena-agent-pick">
            <span className="project-config-label">Contender B</span>
            <UiSelect
              label="Contender B"
              value={rightAgent}
              options={agentOptions}
              onValueChange={(v) => setRightAgent(v as AgentId)}
              size="compact"
              side="bottom"
            />
          </div>
          <span className="arena-scope-hint">
            Scope: {activeProject ? `${activeProject.name} (isolated worktrees)` : "Scratch"}
          </span>
        </div>

        <div className="arena-prompt-row">
          <input
            type="text"
            className="project-config-input arena-prompt-input"
            placeholder="Send one prompt to both agents simultaneously in isolated worktrees…"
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
            <span>{launching ? "Dispatching…" : "Run Parallel"}</span>
          </button>
        </div>
      </form>

      <div className="arena-split-grid">
        {renderColumn("Agent A", leftThreadId)}
        {renderColumn("Agent B", rightThreadId)}
      </div>
    </div>
  );
}
