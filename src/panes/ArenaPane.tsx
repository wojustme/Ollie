import React, { useEffect, useMemo, useRef, useState } from "react";
import { Swords, Play, ArrowUpRight, AlertTriangle, ArrowRight } from "lucide-react";
import {
  formatCost,
  formatTokenMetric,
  formatTokens,
  formatTurnDuration,
  formatTurnTimestamp,
  formatTurnUsageTooltip,
  useI18n,
} from "../i18n";
import { storeActions, useStoreSelector } from "../ipc/store";
import { builtinModelName, isBuiltinAgent } from "../ipc/builtin";
import type { AgentExecutionMode, TurnRecord } from "../ipc/types";
import {
  clampExecutionMode,
  executionModeOptions,
  getAgentMeta,
  toAgentSelectOption,
} from "../utils/agents";
import { sshLabel } from "../ipc/ssh";
import { SshOffline, useSshOnline } from "../components/SshStatus";
import { useProjectAgents } from "../components/useProjectAgents";
import { ApprovalCard } from "../components/ApprovalCard";
import { QuestionCard } from "../components/QuestionCard";
import { AgentBadge } from "../components/AgentBadge";
import { AttachmentList } from "../components/AttachmentList";
import { TurnList } from "../components/TurnList";
import { MarkdownView } from "../components/MarkdownView";
import { Select } from "../components/Select";

const EMPTY_TURNS: TurnRecord[] = [];
const DIRECT_CHAT_SCOPE = "__direct__";

const ArenaTurnView: React.FC<{ turn: TurnRecord }> = React.memo(({ turn }) => {
  const { locale, t } = useI18n();
  const model = useStoreSelector((s) => isBuiltinAgent(turn.agentId, s.customAgents)
    ? builtinModelName(s.llmConfig, turn.modelId) : turn.modelId);
  const isRunning = turn.status === "running" || turn.status === "pending";
  const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!isRunning) return;
    setLiveNowMs(Date.now());
    const intervalId = window.setInterval(() => {
      setLiveNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(intervalId);
  }, [isRunning, turn.startedAt]);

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

  return (
    <div className="turn-block">
      <AttachmentList files={turn.attachments} agentId={turn.agentId} />
      <div className="arena-prompt">
        <span className="mono">#{turn.seq}</span>
        {turn.reviewOfSeq != null ? (
          t("reviewOf", { seq: turn.reviewOfSeq })
        ) : (
          <MarkdownView content={turn.prompt} />
        )}
      </div>
      <div className="assistant-card">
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
          </div>
        ) : (
          <MarkdownView content={turn.assistantText} streaming={isRunning} />
        )}
        <div className={`turn-meta-bar${isRunning ? " is-live" : ""}`}>
          <div className="turn-meta-left">
            <AgentBadge agentId={turn.agentId} />
            {model && (
              <span className="badge badge-neutral mono">{model}</span>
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
      </div>
    </div>
  );
});

const ArenaThreadColumn: React.FC<{
  sideLabel: string;
  threadId: string | null;
  onSelectThread: (id: string) => void;
}> = ({ sideLabel, threadId, onSelectThread }) => {
  const { t } = useI18n();
  const threads = useStoreSelector((s) => s.threads);
  const projects = useStoreSelector((s) => s.projects);
  const customAgents = useStoreSelector((s) => s.customAgents);
  const turns = useStoreSelector((s) =>
    threadId ? s.turnsByThread[threadId] ?? EMPTY_TURNS : EMPTY_TURNS
  );

  const projectNameById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const p of projects) map[p.projectId] = p.ssh ? p.name + " · " + sshLabel(p.ssh.target) : p.name;
    return map;
  }, [projects]);

  const thread = threads.find((th) => th.threadId === threadId) ?? null;
  const preparing = useStoreSelector((s) => threadId ? s.preparingThreads[threadId] : undefined);
  const running = turns.at(-1)?.status === "running";
  const approvals = useStoreSelector((s) => s.pendingApprovals);
  const questions = useStoreSelector((s) => s.pendingQuestions);
  const gates = useMemo(() => {
    const mine = approvals.filter((a) => a.threadId === threadId);
    const prompts = questions.filter((q) => q.threadId === threadId);
    return (mine.length || prompts.length) ? <>
      {mine.map((a) => <ApprovalCard key={a.approvalId} approval={a} />)}
      {prompts.map((q) => <QuestionCard key={q.questionId} question={q} />)}
    </> : undefined;
  }, [threadId, approvals, questions]);

  useEffect(() => {
    if (threadId) void storeActions.loadTurns(threadId);
  }, [threadId]);

  const totalCost = useMemo(() => {
    if (turns.length !== turns.at(-1)?.seq) return null;
    let sum = 0;
    let has = false;
    for (const turn of turns) {
      if (turn.usage?.totalCostUsd != null) {
        sum += turn.usage.totalCostUsd;
        has = true;
      }
    }
    return has ? formatCost(sum) : null;
  }, [turns]);

  return (
    <div className="arena-col">
      <div className="arena-col-header">
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
          <span className="badge badge-neutral">{sideLabel}</span>
          <Select
            size="compact"
            maxWidth={260}
            menuMinWidth={220}
            value={threadId ?? ""}
            onChange={onSelectThread}
            placeholder={t("selectThread")}
            options={[
              { value: "", label: t("selectThread") },
              ...threads
                .filter((th) => !th.archived)
                .map((th) => ({
                  value: th.threadId,
                  label: th.title,
                  dotColor: getAgentMeta(th.activeAgentId, customAgents).colorVar,
                  badge:
                    th.projectId === null
                      ? t("directChat")
                      : projectNameById[th.projectId],
                  badgeTone: th.projectId === null ? ("accent" as const) : ("neutral" as const),
                })),
            ]}
          />
        </div>

        {thread && (
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            {running && (
              <button
                type="button"
                className="btn btn-danger btn-xs"
                onClick={() => void storeActions.cancelTurn(thread.threadId)}
              >
                {t("stop")}
              </button>
            )}
            <AgentBadge agentId={thread.activeAgentId} />
            <span className="mono" style={{ fontSize: 11, color: "var(--ink-muted)" }}>
              {formatTokens(thread.totalInputTokens + thread.totalOutputTokens)}
              {totalCost ? ` · ${totalCost}` : ""}
            </span>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title={t("jumpToThread")}
              onClick={() =>
                storeActions.selectThread(thread.threadId, { tab: "chat" })
              }
            >
              <ArrowUpRight size={13} />
            </button>
          </div>
        )}
      </div>

      <div className="arena-col-body">
        {!thread ? (
          <div className="empty-state">
            <p>{t("selectThread")}</p>
          </div>
        ) : preparing && thread.status !== "running" ? (
          <div className="empty-state">
            <p role="status">
              {preparing.kind === "review"
                ? t("reviewQueued", { agent: getAgentMeta(preparing.agentId).name, seq: preparing.turnSeq })
                : t("preparingTurn")}
            </p>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void storeActions.cancelTurn(thread.threadId)}
            >
              {t("stop")}
            </button>
          </div>
        ) : turns.length === 0 ? (
          <div className="empty-state">
            <p>{t("emptyChatTitle")}</p>
          </div>
        ) : (
          <TurnList
            key={thread.threadId}
            threadId={thread.threadId}
            turns={turns}
            footer={gates}
            renderTurn={(turn) => <ArenaTurnView key={turn.turnId} turn={turn} />}
          />
        )}
      </div>
    </div>
  );
};

export const ArenaPane: React.FC = () => {
  const { t } = useI18n();
  const projects = useStoreSelector((s) => s.projects);
  const activeThreadProjectId = useStoreSelector((s) => {
    const active = s.threads.find((th) => th.threadId === s.activeThreadId);
    return active ? active.projectId : s.draftThread?.projectId;
  });
  const leftId = useStoreSelector((s) => s.arenaLeftThreadId);
  const rightId = useStoreSelector((s) => s.arenaRightThreadId);
  const [scopeId, setScopeId] = useState<string>(() => {
    if (activeThreadProjectId === null) return DIRECT_CHAT_SCOPE;
    if (activeThreadProjectId) return activeThreadProjectId;
    return projects[0]?.projectId ?? DIRECT_CHAT_SCOPE;
  });
  const project = projects.find((p) => p.projectId === scopeId);
  const ssh = project?.ssh;
  const online = useSshOnline(ssh);
  const doctorLoading = useStoreSelector((s) => s.doctorLoading);
  const { doctorReady, doctorItems, selectableAgents, noInstalledAgents } = useProjectAgents(ssh);
  const detectingAgents = !doctorReady && doctorLoading;
  const [agentA, setAgentA] = useState(
    () => (doctorReady ? selectableAgents[0]?.id ?? "" : "")
  );
  const [agentB, setAgentB] = useState(
    () =>
      doctorReady
        ? selectableAgents[1]?.id ?? selectableAgents[0]?.id ?? ""
        : ""
  );
  const [selectedMode, setMode] = useState<AgentExecutionMode>("supervised");
  const ceiling = ssh ? (project?.maxExecutionMode === "plan" ? "plan" : "supervised") : project?.maxExecutionMode;
  const mode = clampExecutionMode(selectedMode, ceiling);
  const [prompt, setPrompt] = useState("");
  const [launching, setLaunching] = useState(false);
  const doctorRequestedRef = useRef(false);

  useEffect(() => {
    if (!ssh && doctorItems.length === 0 && !doctorLoading && !doctorRequestedRef.current) {
      doctorRequestedRef.current = true;
      void storeActions.runDoctor();
    }
  }, [ssh, doctorItems.length, doctorLoading]);

  useEffect(() => {
    if (!doctorReady) return;
    const validIds = selectableAgents.map((a) => a.id);
    if (validIds.length === 0) {
      if (agentA !== "") setAgentA("");
      if (agentB !== "") setAgentB("");
      return;
    }
    const nextA = validIds.includes(agentA) ? agentA : validIds[0]!;
    if (nextA !== agentA) {
      setAgentA(nextA);
    }
    if (!validIds.includes(agentB) || (ssh && nextA === agentB)) {
      const nextB = validIds.find((id) => id !== nextA) ?? nextA;
      setAgentB(nextB);
    }
  }, [doctorReady, selectableAgents, agentA, agentB, ssh]);

  const canLaunch = !!prompt.trim() && !launching && online && doctorReady &&
    (scopeId === DIRECT_CHAT_SCOPE || !!project) &&
    (!ssh || agentA !== agentB) &&
    [agentA, agentB].every((id) => selectableAgents.some((a) => a.id === id && a.installed));

  const handleLaunchParallel = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const text = prompt.trim();
    if (!canLaunch) return;
    const targetProjectId =
      scopeId === DIRECT_CHAT_SCOPE ? null : scopeId || null;

    setLaunching(true);
    try {
      const [tA, tB] = await Promise.all([
        storeActions.createThread(
          {
            projectId: targetProjectId,
            title: `[Arena ${agentA}] ${text.slice(0, 32)}`,
            agentId: agentA,
            modelId: null,
            executionMode: mode,
          },
          false
        ),
        storeActions.createThread(
          {
            projectId: targetProjectId,
            title: `[Arena ${agentB}] ${text.slice(0, 32)}`,
            agentId: agentB,
            modelId: null,
            executionMode: mode,
          },
          false
        ),
      ]);

      if (tA && tB) {
        storeActions.setArenaThreads(tA.threadId, tB.threadId);
        const accepted = await Promise.all([
          storeActions.sendMessage({
            threadId: tA.threadId,
            prompt: text,
            agentId: agentA,
            modelId: null,
            executionMode: mode,
          }),
          storeActions.sendMessage({
            threadId: tB.threadId,
            prompt: text,
            agentId: agentB,
            modelId: null,
            executionMode: mode,
          }),
        ]);
        if (accepted.every(Boolean)) {
          setPrompt((current) => current === prompt ? "" : current);
        }
      }
    } finally {
      setLaunching(false);
    }
  };

  return (
    <div className="arena-pane">
      <form className="arena-launcher" onSubmit={(e) => void handleLaunchParallel(e)}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Swords size={15} style={{ color: "var(--accent)" }} />
            <strong style={{ fontSize: 13 }}>{t("arenaTitle")}</strong>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <Select
              size="compact"
              value={scopeId}
              onChange={setScopeId}
              disabled={launching}
              placeholder={t("projectName")}
              menuMinWidth={184}
              options={[
                { value: DIRECT_CHAT_SCOPE, label: t("arenaDirectChat") },
                ...projects.map((p) => ({
                  value: p.projectId,
                  label: p.ssh ? p.name + " · SSH · " + sshLabel(p.ssh.target) : p.name,
                })),
              ]}
            />

            <Select
              size="compact"
              value={agentA}
              onChange={setAgentA}
              loading={detectingAgents}
              disabled={launching || !online || detectingAgents || noInstalledAgents}
              placeholder={
                detectingAgents ? t("detectingAgents") : t("noInstalledAgents")
              }
              menuMinWidth={210}
              options={
                detectingAgents
                  ? []
                  : selectableAgents.map((item) =>
                      toAgentSelectOption(item, t, "A: ")
                    )
              }
              footer={ssh ? undefined : (close) => (
                <button
                  type="button"
                  className="ui-select-footer-btn"
                  onClick={() => {
                    close();
                    storeActions.setActiveTab("agents");
                  }}
                >
                  <span>{t("manageAgentsLink")}</span>
                  <ArrowRight size={12} />
                </button>
              )}
            />

            <span style={{ fontSize: 11.5, color: "var(--ink-muted)", fontWeight: 600 }}>vs</span>

            <Select
              size="compact"
              value={agentB}
              onChange={setAgentB}
              loading={detectingAgents}
              disabled={launching || !online || detectingAgents || noInstalledAgents}
              placeholder={
                detectingAgents ? t("detectingAgents") : t("noInstalledAgents")
              }
              menuMinWidth={210}
              options={
                detectingAgents
                  ? []
                  : selectableAgents.map((item) => ({
                      ...toAgentSelectOption(item, t, "B: "), disabled: !!ssh && item.id === agentA,
                    }))
              }
              footer={ssh ? undefined : (close) => (
                <button
                  type="button"
                  className="ui-select-footer-btn"
                  onClick={() => {
                    close();
                    storeActions.setActiveTab("agents");
                  }}
                >
                  <span>{t("manageAgentsLink")}</span>
                  <ArrowRight size={12} />
                </button>
              )}
            />

            <Select
              size="compact"
              value={mode}
              onChange={setMode}
              ariaLabel={t("composePermissions")}
              menuMinWidth={296}
              disabled={launching}
              options={executionModeOptions(t, ceiling, { remote: !!ssh })}
            />
          </div>
        </div>

        {project && !online && <SshOffline projectId={project.projectId} />}
        {ssh && online && selectableAgents.length < 2 && (
          <div className="agent-inline-alert danger" role="status">
            <AlertTriangle size={14} /> {t("sshArenaAgents")}
          </div>
        )}
        {!ssh && noInstalledAgents && (
          <div className="agent-inline-alert danger">
            <div className="agent-inline-alert-body">
              <AlertTriangle size={14} />
              <span>{t("noInstalledAgentsHint")}</span>
            </div>
            <button
              type="button"
              className="btn btn-xs"
              onClick={() => storeActions.setActiveTab("agents")}
              style={{ flexShrink: 0 }}
            >
              <span>{t("openAgentsManager")}</span>
              <ArrowRight size={11} />
            </button>
          </div>
        )}

        <div style={{ display: "flex", gap: 8 }}>
          <input
            type="text"
            className="input"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={
              scopeId === DIRECT_CHAT_SCOPE
                ? t("arenaDirectPromptPlaceholder")
                : t("arenaPromptPlaceholder")
            }
          />
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!canLaunch}
          >
            <Play size={13} />
            <span>{t("arenaStartRun")}</span>
          </button>
        </div>
      </form>

      <div className="arena-grid">
        <ArenaThreadColumn
          sideLabel={t("arenaLeftPane")}
          threadId={leftId}
          onSelectThread={(id) => storeActions.setArenaThreads(id, rightId)}
        />
        <ArenaThreadColumn
          sideLabel={t("arenaRightPane")}
          threadId={rightId}
          onSelectThread={(id) => storeActions.setArenaThreads(leftId, id)}
        />
      </div>
    </div>
  );
};
