import React, { useEffect, useMemo, useRef, useState } from "react";
import { Swords, Play, ArrowUpRight, AlertTriangle, ArrowRight } from "lucide-react";
import {
  formatTokenMetric,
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
import { PendingRequests } from "../components/PendingRequests";
import { computeContextUsageStats } from "../components/ContextUsageRing";
import { summarizeTurnToolCalls } from "../utils/toolSummary";
import { turnWaitLabel, turnWaitState } from "../utils/turnTimeline";
import { Changes, Comparison } from "./arena/Comparison";
import { useSide, type Side } from "./arena/useSide";
import type { Phase } from "./arena/model";
import "./arena/arena.css";
import { AgentBadge } from "../components/AgentBadge";
import { AttachmentList } from "../components/AttachmentList";
import { CopyThreadId, CopyTurnId } from "../components/ConversationIds";
import { TurnList } from "../components/TurnList";
import { MarkdownView } from "../components/MarkdownView";
import { Select } from "../components/Select";

const EMPTY_TURNS: TurnRecord[] = [];
const DIRECT_CHAT_SCOPE = "__direct__";

function PhaseLabel({ phase }: { phase: Phase }) {
  const { locale, t } = useI18n();
  const zh = locale === "zh-CN";
  const label = {
    running: t("turnStatusRunning"), completed: t("turnStatusCompleted"),
    failed: t("turnStatusFailed"), cancelled: t("turnStatusCancelled"),
    pending: zh ? "排队中" : "Queued", preparing: zh ? "准备中" : "Preparing",
    approval: turnWaitLabel("approval", locale), question: turnWaitLabel("question", locale),
    both: turnWaitLabel("both", locale),
    idle: zh ? "空闲" : "Idle",
  };
  return <span className={"arena-phase " + phase}>{label[phase]}</span>;
}

function Elapsed({ turn }: { turn: TurnRecord }) {
  const { locale, t } = useI18n();
  const live = turn.status === "running" || turn.status === "pending";
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live, turn.startedAt]);
  const duration = formatTurnDuration(turn.startedAt, live ? null : turn.completedAt, locale, live ? now : undefined);
  if (!duration) return null;
  return <span className="turn-meta-stat" title={!live && turn.completedAt
    ? formatTurnTimestamp(turn.startedAt) + " → " + formatTurnTimestamp(turn.completedAt)
    : undefined}>{t("turnElapsed", { duration })}</span>;
}

const ArenaTurnView: React.FC<{ turn: TurnRecord; phase: Phase }> = React.memo(({ turn, phase }) => {
  const { locale, t } = useI18n();
  const zh = locale === "zh-CN";
  const model = useStoreSelector((s) => isBuiltinAgent(turn.agentId, s.customAgents)
    ? builtinModelName(s.llmConfig, turn.modelId) : turn.modelId);
  const isRunning = turn.status === "running" || turn.status === "pending";
  const { runningTools, failedTools } = useMemo(() =>
    summarizeTurnToolCalls(turn.toolCalls, turn.status, isRunning), [turn.toolCalls, turn.status, isRunning]);
  const active = runningTools.at(-1);
  const failure = turn.status === "failed" && (turn.errorMessage || failedTools.at(-1)?.outputPreview);
  const jump = (zh ? "前往对话" : "Open chat") + " #" + turn.seq;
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
        <CopyTurnId turn={turn} />
        {turn.reviewOfSeq != null ? (
          t("reviewOf", { seq: turn.reviewOfSeq })
        ) : (
          <MarkdownView content={turn.prompt} />
        )}
      </div>
      <div className="assistant-card">
        <div className="arena-turn-state">
          <PhaseLabel phase={phase} />
          {turn.toolCalls.length > 0 && <span>{turn.toolCalls.length === 1
            ? t("toolOperationsSingle") : t("toolOperationsCount", { count: turn.toolCalls.length })}</span>}
          <button type="button" className="btn btn-ghost btn-xs" onClick={() =>
            storeActions.selectThread(turn.threadId, { tab: "chat", turnSeq: turn.seq })}>
            {jump}<ArrowUpRight size={12} />
          </button>
        </div>
        {turn.assistantText && <MarkdownView content={turn.assistantText} streaming={isRunning} />}
        {failure && <div className="arena-error" role="status">{failure}</div>}
        {isRunning && phase === "running" && (!turn.assistantText || active) &&
          <div className="arena-progress" role="status">
            {active ? active.name + " · " + active.inputSummary : t("workingOnTask")}
          </div>}
        <div className={`turn-meta-bar${isRunning ? " is-live" : ""}`}>
          <div className="turn-meta-left">
            <AgentBadge agentId={turn.agentId} />
            {model && (
              <span className="badge badge-neutral mono">{model}</span>
            )}
          </div>
          <div className="turn-meta-stats">
            <Elapsed turn={turn} />
            {tokenStatsText && <span className="turn-meta-stat turn-meta-tokens" title={tokenStatsTooltip}>
              {tokenStatsText}
            </span>}
          </div>
        </div>
      </div>
    </div>
  );
});

function ArenaHeader({ label, side, onSelect }: {
  label: "A" | "B"; side: Side; onSelect: (id: string) => void;
}) {
  const { locale, t } = useI18n();
  const zh = locale === "zh-CN";
  const threads = useStoreSelector(s => s.threads);
  const projects = useStoreSelector(s => s.projects);
  const custom = useStoreSelector(s => s.customAgents);
  const options = useMemo(() => {
    const names = new Map(projects.map(p => [p.projectId, p.ssh ? p.name + " · " + sshLabel(p.ssh.target) : p.name]));
    return [
      { value: "", label: t("selectThread") },
      ...threads.filter(th => !th.archived).map(th => ({
        value: th.threadId, label: th.title,
        dotColor: getAgentMeta(th.activeAgentId, custom).colorVar,
        badge: th.projectId === null ? t("directChat") : names.get(th.projectId),
      })),
    ];
  }, [threads, projects, custom, t]);
  const { thread, preparing, forking, busy, phase, usage, snapshot } = side;
  const id = thread?.threadId;
  const last = useStoreSelector(s => id ? s.turnsByThread[id]?.at(-1) : undefined);
  const stats = thread && computeContextUsageStats(thread, usage ?? null, null, null);
  const { diff, test } = snapshot ?? {};
  const sideName = label === "A" ? t("arenaLeftPane") : t("arenaRightPane");
  const canStop = !forking && (preparing || last?.status === "running" || last?.status === "pending");
  return <header className="arena-col-header" aria-label={sideName}>
    <div className="arena-title-row">
      <strong className="arena-side-letter">{label}</strong>
      <Select size="compact" menuMinWidth={280} ariaLabel={sideName + " · " + t("selectThread")}
        value={id ?? ""} onChange={onSelect} placeholder={t("selectThread")} options={options} />
      {thread && <>
        <CopyThreadId threadId={thread.threadId} placement="arena" />
        {canStop && <button type="button" className="btn btn-danger btn-xs"
          onClick={() => void storeActions.cancelTurn(thread.threadId)}>{t("stop")}</button>}
        <button type="button" className="icon-btn icon-btn-sm" aria-label={sideName + " · " + t("jumpToThread")}
          title={t("jumpToThread")} onClick={() => storeActions.selectThread(thread.threadId, { tab: "chat" })}>
          <ArrowUpRight size={14} />
        </button>
      </>}
    </div>
    {thread && <>
      <div className="arena-last">
        <AgentBadge agentId={last?.agentId ?? thread.activeAgentId} />
        <span role="status"><PhaseLabel phase={phase} /></span>
        {last && <span className="arena-latest-time">#{last.seq} <Elapsed turn={last} /></span>}
      </div>
      <div className="arena-summary">
        <span>{zh ? "会话" : "Chat"} {stats?.totalTokens != null ? formatTokenMetric(stats.totalTokens) + " tok" : "—"}</span>
        {stats?.totalCostText && <span title={stats.partialCost ? t("contextUsageCostCoverage", stats.partialCost) : undefined}>
          {stats.totalCostText}{stats.partialCost &&
            (zh ? " 计价 " : " priced ") + stats.partialCost.priced + "/" + stats.partialCost.total}
        </span>}
        {diff && <span>{t("filesChanged", { count: diff.files.length })}{" "}
          <Changes additions={diff.totalAdditions} deletions={diff.totalDeletions} />
        </span>}
        {test && <span className={"arena-test " + test.status} title={test.command}>
          {test.checkName || (zh ? "最近测试" : "Last test")} · {test.status === "passed"
            ? (zh ? "通过" : "Passed") : (zh ? "失败" : "Failed")}
        </span>}
        {!side.online ? <span>{t("sshOffline")}</span> :
          snapshot?.error ? <span className="arena-test failed" title={snapshot.error}>{zh ? "变更读取失败" : "Diff unavailable"}</span> :
          !busy && thread.worktreePath && side.project?.isGitRepo && !snapshot && <span>{t("loadingDiff")}</span>}
      </div>
    </>}
  </header>;
}

function ArenaHistory({ side }: { side: Side }) {
  const { t } = useI18n();
  const { thread, preparing, phase, loaded } = side;
  const id = thread?.threadId;
  const turns = useStoreSelector(s => id ? s.turnsByThread[id] ?? EMPTY_TURNS : EMPTY_TURNS);
  const approvals = useStoreSelector(s => s.pendingApprovals);
  const questions = useStoreSelector(s => s.pendingQuestions);
  const gates = useMemo(() => {
    const mine = approvals.filter(a => a.threadId === id && a.status === "pending");
    const prompts = questions.filter(q => q.threadId === id && q.status === "pending");
    if (mine.length || prompts.length) return <PendingRequests approvals={mine} questions={prompts} />;
  }, [id, approvals, questions]);
  const latest = turns.at(-1);
  const waiting = phase === "approval" || phase === "question" || phase === "both";
  return <div className="arena-col arena-col-body">
    {id && !side.online && side.project && <SshOffline projectId={side.project.projectId} diff />}
    {preparing && phase === "preparing" && <div className="arena-progress" role="status">
      {preparing.kind === "review" ? t("reviewQueued", {
        agent: getAgentMeta(preparing.agentId).name, seq: preparing.turnSeq,
      }) : t("preparingTurn")}
    </div>}
    {id && turns.length ? <TurnList key={id} threadId={id} turns={turns} footer={gates}
      renderTurn={turn => <ArenaTurnView key={turn.turnId} turn={turn}
        phase={turnWaitState(turn, approvals, questions) ??
          (turn === latest && waiting && (turn.status === "running" || turn.status === "pending")
            ? phase : turn.status)} />} /> :
      <div className="empty-state">
        {gates || (!thread ? t("selectThread") : loaded === false ?
          <button type="button" className="btn btn-sm" onClick={side.retry}>{t("retryLoad")}</button> :
          !loaded ? t("loadingHistory") : !preparing && t("emptyChatTitle"))}
      </div>}
  </div>;
}

function ArenaResults({ leftId, rightId }: { leftId: string | null; rightId: string | null }) {
  const [refresh, setRefresh] = useState(0);
  const left = useSide(leftId, refresh);
  const other = useSide(leftId === rightId ? null : rightId, refresh);
  const right = leftId === rightId ? left : other;
  return <div className="arena-grid arena-results" data-git={!!(left.project?.isGitRepo || right.project?.isGitRepo)}>
    <ArenaHeader label="A" side={left} onSelect={id => storeActions.setArenaThreads(id || null, rightId)} />
    <ArenaHeader label="B" side={right} onSelect={id => storeActions.setArenaThreads(leftId, id || null)} />
    <Comparison left={left} right={right} onRefresh={() => setRefresh(n => n + 1)}>
      <ArenaHistory side={left} />
      <ArenaHistory side={right} />
    </Comparison>
  </div>;
}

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

      <ArenaResults leftId={leftId} rightId={rightId} />
    </div>
  );
};
