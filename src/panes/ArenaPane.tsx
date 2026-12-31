import React, { useEffect, useMemo, useRef, useState } from "react";
import { Swords, Play, ArrowUpRight, AlertTriangle, ArrowRight, Send } from "lucide-react";
import {
  formatTokenMetric,
  formatTurnDuration,
  formatTurnTimestamp,
  formatTurnUsageTooltip,
  useI18n,
} from "../i18n";
import { storeActions, useStoreSelector, useThreadTurns } from "../ipc/store";
import {
  builtinModelName,
  builtinModels,
  isBuiltinAgent,
  PROJECT_EXECUTION_VERSION,
  PROJECT_READ_VERSION,
} from "../ipc/builtin";
import type { AgentExecutionMode, SendMessageInput, TurnRecord } from "../ipc/types";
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
import {
  arenaAgentModels,
  canFollowUpBoth,
  resolveArenaModel,
  type Phase,
} from "./arena/model";
import "./arena/arena.css";
import { AgentBadge } from "../components/AgentBadge";
import { AttachmentList } from "../components/AttachmentList";
import { CopyThreadId, CopyTurnId } from "../components/ConversationIds";
import { TurnList } from "../components/TurnList";
import { MarkdownView } from "../components/MarkdownView";
import { Select } from "../components/Select";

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
  const turns = useThreadTurns(id ?? null);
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

function ArenaFollowUp({ left, right }: { left: Side; right: Side }) {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const eligible = canFollowUpBoth(left.thread, right.thread, left.online, right.online);
  if (!eligible || !left.thread || !right.thread) return null;

  const canSend = Boolean(text.trim()) && !sending;
  const sendBoth = async () => {
    const prompt = text.trim();
    if (!prompt || sending || !left.thread || !right.thread) return;
    setSending(true);
    try {
      const makeInput = (thread: NonNullable<Side["thread"]>): SendMessageInput => ({
        threadId: thread.threadId,
        prompt,
        agentId: thread.activeAgentId,
        modelId: thread.activeModelId,
        reasoningEffort: thread.reasoningEffort,
        inferenceSpeed: thread.inferenceSpeed,
        executionMode: thread.executionMode,
      });
      const results = await Promise.all([
        storeActions.sendMessage(makeInput(left.thread)),
        storeActions.sendMessage(makeInput(right.thread)),
      ]);
      if (results.every(Boolean)) {
        setText("");
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <form
      className="arena-followup-bar"
      onSubmit={(ev) => {
        ev.preventDefault();
        void sendBoth();
      }}
    >
      <textarea
        className="input"
        rows={1}
        value={text}
        disabled={sending}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (canSend) void sendBoth();
          }
        }}
        placeholder={
          zh
            ? "同时向 A 与 B 发送下一轮追问（Enter 发送，Shift+Enter 换行）…"
            : "Send a synchronized follow-up to both A & B (Enter to send, Shift+Enter for newline)…"
        }
      />
      <button type="submit" className="btn btn-primary btn-sm" disabled={!canSend}>
        <Send size={13} />
        <span>{zh ? "同时追问" : "Follow up both"}</span>
      </button>
    </form>
  );
}

function ArenaResults({ leftId, rightId }: { leftId: string | null; rightId: string | null }) {
  const [refresh, setRefresh] = useState(0);
  const left = useSide(leftId, refresh);
  const other = useSide(leftId === rightId ? null : rightId, refresh);
  const right = leftId === rightId ? left : other;
  return (
    <>
      <div className="arena-grid arena-results" data-git={!!(left.project?.isGitRepo || right.project?.isGitRepo)}>
        <ArenaHeader label="A" side={left} onSelect={id => storeActions.setArenaThreads(id || null, rightId)} />
        <ArenaHeader label="B" side={right} onSelect={id => storeActions.setArenaThreads(leftId, id || null)} />
        <Comparison left={left} right={right} onRefresh={() => setRefresh(n => n + 1)}>
          <ArenaHistory side={left} />
          <ArenaHistory side={right} />
        </Comparison>
      </div>
      <ArenaFollowUp left={left} right={right} />
    </>
  );
}

export const ArenaPane: React.FC = () => {
  const { locale, t } = useI18n();
  const zh = locale === "zh-CN";
  const projects = useStoreSelector((s) => s.projects);
  const llmConfig = useStoreSelector((s) => s.llmConfig);
  const discoveredModels = useStoreSelector((s) => s.discoveredModels);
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
  const availableBuiltinModels = useMemo(() => builtinModels(llmConfig), [llmConfig]);
  const { doctorReady, doctorItems, customAgents, selectableAgents, noInstalledAgents } = useProjectAgents(
    ssh,
    undefined,
    { includeBuiltin: availableBuiltinModels.length > 0 }
  );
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
  const [modelA, setModelA] = useState("");
  const [modelB, setModelB] = useState("");
  const [ollieProjectAccess, setOllieProjectAccess] = useState<"off" | "read" | "exec">("read");
  const [selectedMode, setMode] = useState<AgentExecutionMode>("supervised");
  const bothBuiltin =
    isBuiltinAgent(agentA, customAgents) && isBuiltinAgent(agentB, customAgents);
  const ceiling =
    ssh && !bothBuiltin
      ? (project?.maxExecutionMode === "plan" ? "plan" : "supervised")
      : project?.maxExecutionMode;
  const mode = clampExecutionMode(selectedMode, ceiling);
  const [prompt, setPrompt] = useState("");
  const [launching, setLaunching] = useState(false);
  const doctorRequestedRef = useRef(false);

  const modelsA = useMemo(
    () => arenaAgentModels(agentA, customAgents, llmConfig, doctorItems, discoveredModels),
    [agentA, customAgents, llmConfig, doctorItems, discoveredModels]
  );
  const modelsB = useMemo(
    () => arenaAgentModels(agentB, customAgents, llmConfig, doctorItems, discoveredModels),
    [agentB, customAgents, llmConfig, doctorItems, discoveredModels]
  );
  const resolvedModelA = useMemo(
    () => resolveArenaModel(agentA, modelA, modelsA, customAgents),
    [agentA, modelA, modelsA, customAgents]
  );
  const resolvedModelB = useMemo(
    () =>
      resolveArenaModel(
        agentB,
        modelB,
        modelsB,
        customAgents,
        agentA === agentB ? resolvedModelA : undefined
      ),
    [agentA, agentB, modelB, modelsB, customAgents, resolvedModelA]
  );
  const hasBuiltinSide =
    isBuiltinAgent(agentA, customAgents) || isBuiltinAgent(agentB, customAgents);
  const effectiveOllieAccess =
    scopeId === DIRECT_CHAT_SCOPE
      ? "off"
      : mode === "plan" && ollieProjectAccess === "exec"
        ? "read"
        : ollieProjectAccess;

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
    const allowSameBuiltin = isBuiltinAgent(nextA, customAgents) && availableBuiltinModels.length >= 2;
    if (!validIds.includes(agentB) || (ssh && nextA === agentB && !allowSameBuiltin)) {
      const nextB = validIds.find((id) => id !== nextA) ?? nextA;
      setAgentB(nextB);
    }
  }, [doctorReady, selectableAgents, agentA, agentB, ssh, customAgents, availableBuiltinModels.length]);

  useEffect(() => {
    if (resolvedModelA !== modelA) setModelA(resolvedModelA);
  }, [resolvedModelA, modelA]);

  useEffect(() => {
    if (resolvedModelB !== modelB) setModelB(resolvedModelB);
  }, [resolvedModelB, modelB]);

  const sideReady = (id: string, model: string) => {
    if (!selectableAgents.some((a) => a.id === id && a.installed)) return false;
    if (isBuiltinAgent(id, customAgents)) return Boolean(model);
    return true;
  };

  const canLaunch = !!prompt.trim() && !launching && online && doctorReady &&
    (scopeId === DIRECT_CHAT_SCOPE || !!project) &&
    (!ssh || agentA !== agentB || bothBuiltin) &&
    sideReady(agentA, resolvedModelA) &&
    sideReady(agentB, resolvedModelB);

  const labelForTitle = (id: string, model: string) => {
    if (isBuiltinAgent(id, customAgents) && model) {
      return builtinModelName(llmConfig, model) || id;
    }
    return model ? `${id}:${model}` : id;
  };

  const buildLaunchMessage = (threadId: string, id: string, model: string, text: string): SendMessageInput => {
    const input: SendMessageInput = {
      threadId,
      prompt: text,
      agentId: id,
      modelId: model || null,
      executionMode: mode,
    };
    if (isBuiltinAgent(id, customAgents) && scopeId !== DIRECT_CHAT_SCOPE && effectiveOllieAccess !== "off") {
      input.allowProjectRead = true;
      input.projectReadVersion =
        effectiveOllieAccess === "exec" ? PROJECT_EXECUTION_VERSION : PROJECT_READ_VERSION;
    }
    return input;
  };

  const handleLaunchParallel = async (ev?: React.FormEvent) => {
    ev?.preventDefault();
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
            title: `[Arena ${labelForTitle(agentA, resolvedModelA)}] ${text.slice(0, 32)}`,
            agentId: agentA,
            modelId: resolvedModelA || null,
            executionMode: mode,
          },
          false
        ),
        storeActions.createThread(
          {
            projectId: targetProjectId,
            title: `[Arena ${labelForTitle(agentB, resolvedModelB)}] ${text.slice(0, 32)}`,
            agentId: agentB,
            modelId: resolvedModelB || null,
            executionMode: mode,
          },
          false
        ),
      ]);

      if (tA && tB) {
        storeActions.setArenaThreads(tA.threadId, tB.threadId);
        const accepted = await Promise.all([
          storeActions.sendMessage(buildLaunchMessage(tA.threadId, agentA, resolvedModelA, text)),
          storeActions.sendMessage(buildLaunchMessage(tB.threadId, agentB, resolvedModelB, text)),
        ]);
        if (accepted.every(Boolean)) {
          setPrompt((current) => current === prompt ? "" : current);
        }
      }
    } finally {
      setLaunching(false);
    }
  };

  const modelOptions = (id: string, list: typeof modelsA) => {
    const builtin = isBuiltinAgent(id, customAgents);
    const items = list.map((m) => ({
      value: m.id,
      label: m.displayName || m.id,
    }));
    return builtin ? items : [{ value: "", label: zh ? "默认模型" : "Default model" }, ...items];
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

            <span className="arena-side-pickers">
              <Select
                size="compact"
                value={agentA}
                onChange={(next) => { setAgentA(next); setModelA(""); }}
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
              {modelsA.length > 0 && (
                <Select
                  size="compact"
                  value={resolvedModelA}
                  onChange={setModelA}
                  disabled={launching || !online}
                  ariaLabel={zh ? "A 侧模型" : "Model A"}
                  menuMinWidth={210}
                  options={modelOptions(agentA, modelsA)}
                />
              )}
            </span>

            <span style={{ fontSize: 11.5, color: "var(--ink-muted)", fontWeight: 600 }}>vs</span>

            <span className="arena-side-pickers">
              <Select
                size="compact"
                value={agentB}
                onChange={(next) => { setAgentB(next); setModelB(""); }}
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
              {modelsB.length > 0 && (
                <Select
                  size="compact"
                  value={resolvedModelB}
                  onChange={setModelB}
                  disabled={launching || !online}
                  ariaLabel={zh ? "B 侧模型" : "Model B"}
                  menuMinWidth={210}
                  options={modelOptions(agentB, modelsB)}
                />
              )}
            </span>

            <Select
              size="compact"
              value={mode}
              onChange={setMode}
              ariaLabel={t("composePermissions")}
              menuMinWidth={324}
              disabled={launching}
              options={executionModeOptions(t, ceiling, {
                remote: !!ssh,
                agentId: bothBuiltin ? "ollie" : undefined,
                direct: scopeId === DIRECT_CHAT_SCOPE && mode !== "accept_edits",
              })}
            />

            {hasBuiltinSide && scopeId !== DIRECT_CHAT_SCOPE && (
              <Select
                size="compact"
                value={effectiveOllieAccess}
                onChange={(val) => setOllieProjectAccess(val as "off" | "read" | "exec")}
                ariaLabel={zh ? "Ollie 项目权限" : "Ollie project access"}
                disabled={launching}
                menuMinWidth={190}
                options={[
                  { value: "off", label: zh ? "Ollie 项目权限: 关闭" : "Ollie project: Off" },
                  { value: "read", label: zh ? "Ollie 项目权限: 只读" : "Ollie project: Read-only" },
                  ...(mode !== "plan"
                    ? [{ value: "exec", label: zh ? "Ollie 项目权限: 编辑与终端" : "Ollie project: Edit & shell" }]
                    : []),
                ]}
              />
            )}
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

        <div className="arena-prompt-row">
          <textarea
            className="input arena-prompt-textarea"
            rows={2}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (canLaunch) void handleLaunchParallel();
              }
            }}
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
