import { useEffect, useMemo, useRef, useState } from "react";
import {
  OllieClientSyncStore,
  OllieRpcWebSocketClient,
  type RpcConnectionState,
} from "@ollie/client";
import {
  BUILTIN_AGENT_IDS,
  type AgentId,
  type DesktopBridge,
  type ExternalEditorId,
  type ThreadDetailView,
  type ThreadDiffView,
  type WorkbenchBootstrapView,
} from "@ollie/contracts";
import { detectDesktopBridge } from "./index.ts";

interface DoctorModelEntry {
  id: string;
  displayName: string;
  contextWindow: number | null;
  isDefault?: boolean;
  supportedReasoningEfforts?: string[];
  defaultReasoningEffort?: string;
}

interface DoctorModeEntry {
  id: string;
  displayName: string;
  description?: string;
  isDefault?: boolean;
}

interface DoctorAgentEntry {
  agentId: string;
  displayName: string;
  installed: boolean;
  binaryPath: string | null;
  version: string | null;
  models: DoctorModelEntry[];
  modes?: DoctorModeEntry[];
}

const EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

function formatContextWindow(tokens: number | null | undefined): string {
  if (!tokens) return "";
  if (tokens >= 1_000_000) return ` · ${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  return ` · ${Math.round(tokens / 1000)}K`;
}

type WorkbenchTab = "chat" | "diff" | "approvals";

function randomId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

export function App() {
  const bridgeRef = useRef<DesktopBridge | null>(detectDesktopBridge());
  const storeRef = useRef<OllieClientSyncStore>(
    new OllieClientSyncStore(bridgeRef.current ? "desktop" : "web"),
  );
  const clientRef = useRef<OllieRpcWebSocketClient | null>(null);

  const [, setVersion] = useState(0);
  const [connState, setConnState] = useState<RpcConnectionState>("connecting");
  const [activeTab, setActiveTab] = useState<WorkbenchTab>("chat");
  const [composerText, setComposerText] = useState("");
  const [diffView, setDiffView] = useState<ThreadDiffView | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [doctorAgents, setDoctorAgents] = useState<DoctorAgentEntry[]>([]);
  const [showAddProject, setShowAddProject] = useState(false);
  const [newProjectPath, setNewProjectPath] = useState("");
  const [newProjectName, setNewProjectName] = useState("");
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [profileLabel, setProfileLabel] = useState("Local Daemon");

  const store = storeRef.current;
  const bridge = bridgeRef.current;
  const rerender = () => setVersion((n) => n + 1);

  useEffect(() => {
    let cancelled = false;
    const unsubStore = store.subscribe(rerender);

    async function initConnection() {
      let wsRpcUrl: string;
      let httpBaseUrl: string;
      let token: string | null = null;

      if (bridge) {
        const profile = await bridge.getActiveProfile();
        wsRpcUrl = profile.wsRpcUrl;
        httpBaseUrl = profile.httpBaseUrl;
        token = profile.authTokenRef ?? null;
        setProfileLabel(`${profile.label} (${bridge.shellKind})`);
      } else {
        const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        wsRpcUrl = `${proto}//${window.location.host}/v2/rpc`;
        httpBaseUrl = window.location.origin;
      }

      if (cancelled) return;

      const client = new OllieRpcWebSocketClient({
        url: wsRpcUrl,
        token,
        store,
      });
      clientRef.current = client;
      client.onConnectionStateChange((next) => {
        if (!cancelled) setConnState(next);
      });

      await client.connect();
      if (cancelled) {
        client.disconnect();
        return;
      }

      const bootstrap = await client.sendQuery<WorkbenchBootstrapView>({
        type: "workbench.bootstrap",
      });
      store.applyBootstrap(bootstrap);

      if (store.activeThreadId) {
        const detail = await client.sendQuery<ThreadDetailView>({
          type: "thread.get",
          threadId: store.activeThreadId,
        });
        store.applyThreadDetail(detail);
      }

      // Probe 5 CLI agents via /api/doctor
      try {
        const res = await fetch(`${httpBaseUrl}/api/doctor`);
        if (res.ok) {
          const body = (await res.json()) as { agents: DoctorAgentEntry[] };
          if (!cancelled) setDoctorAgents(body.agents);
        }
      } catch {
        // Optional diagnostic endpoint
      }
    }

    void initConnection().catch((err) => {
      if (!cancelled) {
        setErrorBanner(err instanceof Error ? err.message : String(err));
      }
    });

    return () => {
      cancelled = true;
      unsubStore();
      clientRef.current?.disconnect();
      clientRef.current = null;
    };
  }, [bridge, store]);

  const projects = [...store.projects.values()];
  const threads = [...store.threads.values()];
  const pendingApprovals = [...store.pendingApprovals.values()];
  const activeThread = store.activeThreadId ? store.threads.get(store.activeThreadId) ?? null : null;
  const activeProject = activeThread ? store.projects.get(activeThread.projectId) ?? null : projects[0] ?? null;
  const turns = useMemo(() => {
    if (!activeThread) return [];
    return (store.turnsByThread.get(activeThread.threadId) ?? []).filter(
      (t) => t.state !== "discarded",
    );
  }, [activeThread, store.turnsByThread, store.lastSeenSeq]);

  // Sync Desktop tray badge & native approval notifications when inside Tauri v2
  useEffect(() => {
    if (!bridge) return;
    const runningTurns = threads.filter((t) => Boolean(t.runningTurnId)).length;
    void bridge.updateTrayStatus({
      runningTurns,
      pendingApprovals: pendingApprovals.length,
      connectedBots: 0,
      totalEnabledBots: 0,
      preventSleepActive: runningTurns > 0,
    });
  }, [bridge, connState, threads.length, pendingApprovals.length]);

  useEffect(() => {
    if (activeTab !== "diff" || !activeThread || !clientRef.current) return;
    setLoadingDiff(true);
    void clientRef.current
      .sendQuery<ThreadDiffView>({ type: "thread.diff", threadId: activeThread.threadId })
      .then((view) => setDiffView(view))
      .catch((err) => setErrorBanner(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoadingDiff(false));
  }, [activeTab, activeThread?.threadId, store.lastSeenSeq]);

  const selectThread = async (threadId: string) => {
    store.setActiveThread(threadId);
    const client = clientRef.current;
    if (!client) return;
    try {
      const detail = await client.sendQuery<ThreadDetailView>({ type: "thread.get", threadId });
      store.applyThreadDetail(detail);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateProject = async () => {
    const client = clientRef.current;
    const repoPath = newProjectPath.trim();
    if (!client || !repoPath) return;
    const name = newProjectName.trim() || repoPath.split(/[\\/]/).filter(Boolean).pop() || "Project";
    const projectId = randomId("prj");
    const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "repo"}-${projectId.slice(-4)}`;
    try {
      await client.sendCommand({
        idempotencyKey: `web-prj-${projectId}`,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: {
          type: "project.create",
          projectId,
          slug,
          name,
          repoRootPath: repoPath,
          worktreePolicy: "isolated_worktree",
          defaultAgent: "codex",
          defaultModel: "default",
        },
      });
      setShowAddProject(false);
      setNewProjectPath("");
      setNewProjectName("");
      setErrorBanner(null);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateThread = async (projectId: string) => {
    const client = clientRef.current;
    const project = store.projects.get(projectId);
    if (!client || !project) return;
    const threadId = randomId("th");
    try {
      await client.sendCommand({
        idempotencyKey: `web-th-${threadId}`,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: {
          type: "thread.create",
          threadId,
          projectId,
          title: `${project.name} #${threads.length + 1}`,
          sourceSurface: bridge ? "desktop" : "web",
          preferredAgent: project.defaultAgent,
          preferredModel: project.defaultModel,
        },
      });
      store.setActiveThread(threadId);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const activeAgentEntry = useMemo(
    () => doctorAgents.find((a) => a.agentId === activeThread?.preferredAgent) ?? null,
    [doctorAgents, activeThread?.preferredAgent],
  );
  const availableModels = activeAgentEntry?.models ?? [];
  const resolvedModelEntry = useMemo(() => {
    if (availableModels.length === 0) return null;
    return (
      availableModels.find((m) => m.id === activeThread?.preferredModel) ??
      availableModels.find((m) => m.isDefault) ??
      availableModels[0] ??
      null
    );
  }, [availableModels, activeThread?.preferredModel]);
  const availableEfforts = resolvedModelEntry?.supportedReasoningEfforts ?? [];
  const resolvedEffort = useMemo(() => {
    if (availableEfforts.length === 0) return "";
    const current = activeThread?.preferredReasoningEffort ?? "";
    if (current && availableEfforts.includes(current)) return current;
    return resolvedModelEntry?.defaultReasoningEffort ?? availableEfforts[0] ?? "";
  }, [availableEfforts, activeThread?.preferredReasoningEffort, resolvedModelEntry]);
  const availableModes = activeAgentEntry?.modes ?? [];
  const resolvedMode = useMemo(() => {
    if (availableModes.length === 0) return "default";
    const current = activeThread?.preferredAgentMode ?? "";
    if (current && availableModes.some((m) => m.id === current)) return current;
    return availableModes.find((m) => m.isDefault)?.id ?? availableModes[0]?.id ?? "default";
  }, [availableModes, activeThread?.preferredAgentMode]);

  const updateThreadAgentConfig = async (next: {
    agentId: AgentId;
    modelId: string;
    reasoningEffort?: string | null;
    agentMode?: string | null;
  }) => {
    const client = clientRef.current;
    if (!client || !activeThread) return;
    try {
      await client.sendCommand({
        idempotencyKey: `web-agent-${randomId("sw")}`,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: {
          type: "thread.switch_agent",
          threadId: activeThread.threadId,
          agentId: next.agentId,
          modelId: next.modelId,
          reasoningEffort: next.reasoningEffort ?? null,
          agentMode: next.agentMode ?? null,
        },
      });
      setErrorBanner(null);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSwitchAgent = async (agentId: AgentId) => {
    const docEntry = doctorAgents.find((a) => a.agentId === agentId);
    const defaultModelEntry = docEntry?.models.find((m) => m.isDefault) ?? docEntry?.models[0];
    const defaultModeEntry = docEntry?.modes?.find((m) => m.isDefault) ?? docEntry?.modes?.[0];
    await updateThreadAgentConfig({
      agentId,
      modelId: defaultModelEntry?.id ?? "default",
      reasoningEffort: defaultModelEntry?.defaultReasoningEffort ?? null,
      agentMode: defaultModeEntry?.id ?? "default",
    });
  };

  const handleSwitchModel = async (modelId: string) => {
    if (!activeThread) return;
    const modelEntry = availableModels.find((m) => m.id === modelId);
    const nextEfforts = modelEntry?.supportedReasoningEfforts ?? [];
    const currentEffort = activeThread.preferredReasoningEffort ?? "";
    const nextEffort =
      nextEfforts.length === 0
        ? null
        : currentEffort && nextEfforts.includes(currentEffort)
          ? currentEffort
          : modelEntry?.defaultReasoningEffort ?? nextEfforts[0] ?? null;
    await updateThreadAgentConfig({
      agentId: activeThread.preferredAgent,
      modelId,
      reasoningEffort: nextEffort,
      agentMode: resolvedMode,
    });
  };

  const handleSwitchEffort = async (effort: string) => {
    if (!activeThread) return;
    await updateThreadAgentConfig({
      agentId: activeThread.preferredAgent,
      modelId: resolvedModelEntry?.id ?? activeThread.preferredModel,
      reasoningEffort: effort || null,
      agentMode: resolvedMode,
    });
  };

  const handleSwitchMode = async (mode: string) => {
    if (!activeThread) return;
    await updateThreadAgentConfig({
      agentId: activeThread.preferredAgent,
      modelId: resolvedModelEntry?.id ?? activeThread.preferredModel,
      reasoningEffort: resolvedEffort || null,
      agentMode: mode || "default",
    });
  };

  const handleSubmitPrompt = async () => {
    const client = clientRef.current;
    const text = composerText.trim();
    if (!client || !activeThread || !text) return;
    setComposerText("");
    const turnId = randomId("turn");
    try {
      await client.sendCommand(
        store.buildInputCommand({
          idempotencyKey: `web-in-${turnId}`,
          threadId: activeThread.threadId,
          turnIdForNewTurn: turnId,
          text,
          modelOverride: resolvedModelEntry?.id ?? activeThread.preferredModel,
          reasoningEffortOverride: resolvedEffort || null,
          agentModeOverride: resolvedMode || null,
        }),
      );
      setErrorBanner(null);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleApproval = async (approvalRef: string, decision: "allowed" | "denied") => {
    const client = clientRef.current;
    if (!client) return;
    try {
      await client.sendCommand(
        store.buildApprovalDecisionCommand({
          idempotencyKey: `web-apr-${randomId("dec")}`,
          approvalRef,
          decision,
          surface: bridge ? "desktop_toast" : "web",
        }),
      );
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRollback = async (targetTurnId: string | null) => {
    const client = clientRef.current;
    if (!client || !activeThread) return;
    try {
      await client.sendCommand({
        idempotencyKey: `web-rb-${randomId("rb")}`,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: {
          type: "thread.rollback_to_turn",
          threadId: activeThread.threadId,
          targetTurnId,
          reason: "Web workbench rollback",
        },
      });
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenExternalIde = async (editor: ExternalEditorId) => {
    if (!bridge || !activeProject) return;
    await bridge.openInExternalEditor(activeProject.repoRootPath, editor);
  };

  const activePendingApproval = activeThread
    ? pendingApprovals.find((a) => a.threadId === activeThread.threadId) ?? null
    : null;

  return (
    <div className="ollie-shell">
      <aside className="ollie-sidebar">
        <div className="sidebar-brand">
          <div className="brand-title">
            <span className={`status-dot ${connState}`} />
            <span>Ollie v2</span>
          </div>
          <span className="chip cyan">seq {store.lastSeenSeq}</span>
        </div>

        <div className="sidebar-section">
          <div className="section-header">
            <span>Projects ({projects.length})</span>
            <button className="btn btn-ghost" onClick={() => setShowAddProject((v) => !v)}>
              + Add
            </button>
          </div>

          {showAddProject && (
            <div className="modal-form">
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  className="text-input"
                  style={{ flex: 1 }}
                  placeholder="/path/to/git/repo"
                  value={newProjectPath}
                  onChange={(e) => setNewProjectPath(e.target.value)}
                />
                {bridge && (
                  <button
                    className="btn"
                    onClick={async () => {
                      const picked = await bridge.pickLocalDirectory();
                      if (picked) setNewProjectPath(picked);
                    }}
                  >
                    Browse
                  </button>
                )}
              </div>
              <input
                className="text-input"
                placeholder="Display name (optional)"
                value={newProjectName}
                onChange={(e) => setNewProjectName(e.target.value)}
              />
              <button className="btn btn-primary" onClick={() => void handleCreateProject()}>
                Bind Repository
              </button>
            </div>
          )}

          <div className="item-list" style={{ marginTop: 6 }}>
            {projects.map((project) => (
              <div key={project.projectId} className="list-item">
                <div className="list-item-row">
                  <span className="list-item-title">{project.name}</span>
                  <button
                    className="btn btn-ghost"
                    onClick={() => void handleCreateThread(project.projectId)}
                    title="New isolated Worktree thread"
                  >
                    + Thread
                  </button>
                </div>
                <span className="list-item-meta">{project.repoRootPath}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="sidebar-section grow">
          <div className="section-header">
            <span>Threads &amp; Worktrees ({threads.length})</span>
          </div>
          <div className="item-list">
            {threads.map((th) => (
              <button
                key={th.threadId}
                className={`list-item ${th.threadId === activeThread?.threadId ? "active" : ""}`}
                onClick={() => void selectThread(th.threadId)}
              >
                <div className="list-item-row">
                  <span className="list-item-title">
                    {th.runningTurnId ? "⏳ " : ""}
                    {th.title}
                  </span>
                  <span className="chip">{th.preferredAgent}</span>
                </div>
                <span className="list-item-meta">
                  {th.sourceSurface} · epoch {th.historyEpoch}
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="sidebar-section">
          <div className="section-header">
            <span>CLI Agents · {profileLabel}</span>
          </div>
          <div className="doctor-grid">
            {(doctorAgents.length > 0
              ? doctorAgents
              : BUILTIN_AGENT_IDS.map((id) => ({
                  agentId: id,
                  displayName: id,
                  installed: false,
                  binaryPath: null,
                  version: null,
                  models: [],
                }))
            ).map((agent) => (
              <div key={agent.agentId} className="doctor-row">
                <span>{agent.displayName}</span>
                <span className={`chip ${agent.installed ? "emerald" : ""}`}>
                  {agent.installed ? "ready" : "not on PATH"}
                </span>
              </div>
            ))}
          </div>
        </div>
      </aside>

      <main className="ollie-main">
        <header className="main-header">
          <div className="header-left">
            <strong>{activeThread ? activeThread.title : "Select or create a thread"}</strong>
            {activeProject && <span className="chip">{activeProject.slug}</span>}
            {activeThread && (
              <span className="chip emerald">epoch {activeThread.historyEpoch}</span>
            )}
          </div>

          <div className="header-right">
            {bridge && activeProject && (
              <>
                <button className="btn" onClick={() => void handleOpenExternalIde("cursor")}>
                  Cursor
                </button>
                <button className="btn" onClick={() => void handleOpenExternalIde("vscode")}>
                  VS Code
                </button>
                <button className="btn" onClick={() => void handleOpenExternalIde("antigravity")}>
                  AGY
                </button>
              </>
            )}

            <div className="tabs">
              <button
                className={`tab-btn ${activeTab === "chat" ? "active" : ""}`}
                onClick={() => setActiveTab("chat")}
              >
                Conversation
              </button>
              <button
                className={`tab-btn ${activeTab === "diff" ? "active" : ""}`}
                onClick={() => setActiveTab("diff")}
              >
                Git Diff
              </button>
              <button
                className={`tab-btn ${activeTab === "approvals" ? "active" : ""}`}
                onClick={() => setActiveTab("approvals")}
              >
                Approvals ({pendingApprovals.length})
              </button>
            </div>
          </div>
        </header>

        {errorBanner && (
          <div className="approval-banner" style={{ background: "rgba(244,63,94,0.14)" }}>
            <span>{errorBanner}</span>
            <button className="btn" onClick={() => setErrorBanner(null)}>
              Dismiss
            </button>
          </div>
        )}

        {activePendingApproval && (
          <div className="approval-banner">
            <div>
              <strong>
                ⚠️ Approval #{activePendingApproval.shortCode} · {activePendingApproval.toolName}
              </strong>{" "}
              <code>{activePendingApproval.targetSummary}</code>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                className="btn btn-allow"
                onClick={() => void handleApproval(activePendingApproval.shortCode, "allowed")}
              >
                Allow
              </button>
              <button
                className="btn btn-deny"
                onClick={() => void handleApproval(activePendingApproval.shortCode, "denied")}
              >
                Deny
              </button>
            </div>
          </div>
        )}

        <section className="main-scroll">
          {activeTab === "chat" && (
            <>
              {!activeThread && (
                <div className="turn-card">
                  <strong>Welcome to Ollie Local-First Command Center</strong>
                  <p style={{ color: "var(--text-secondary)", marginBottom: 0 }}>
                    Zero `.env` and zero OAuth required. Add a local Git repository on the left or
                    run <code>ollie</code> in your terminal — TUI, Web, and Desktop sync live over{" "}
                    <code>ollied</code>.
                  </p>
                </div>
              )}

              {turns.map((turn) => {
                const footprint = store.footprintsByTurn.get(turn.turnId);
                return (
                  <article key={turn.turnId} className="turn-card">
                    <div className="turn-header">
                      <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                        <span className="chip cyan">Turn #{turn.seq}</span>
                        <span className="chip">{turn.agentId}</span>
                        {turn.modelId && turn.modelId !== "default" && (
                          <span className="chip">{turn.modelId}</span>
                        )}
                        {turn.reasoningEffort && (
                          <span className="chip cyan">
                            {EFFORT_LABELS[turn.reasoningEffort] ?? turn.reasoningEffort}
                          </span>
                        )}
                        {turn.agentMode && turn.agentMode !== "default" && (
                          <span className="chip">{turn.agentMode}</span>
                        )}
                        <span
                          className={`chip ${
                            turn.executionMode === "native_resume" ? "emerald" : "amber"
                          }`}
                        >
                          {turn.executionMode === "native_resume"
                            ? "Native Resume"
                            : "Platform Replay"}
                        </span>
                        <span className="chip">{turn.state}</span>
                      </div>
                      {!activeThread?.runningTurnId && (
                        <button
                          className="btn btn-ghost"
                          onClick={() => void handleRollback(turn.turnId)}
                        >
                          Rollback here
                        </button>
                      )}
                    </div>

                    <div className="turn-prompt">{turn.promptText}</div>

                    {turn.steering.map((s, idx) => (
                      <div key={idx} className="steer-note">
                        ↳ Live Steer: {s}
                      </div>
                    ))}

                    {turn.answerText ? (
                      <div className="turn-answer">{turn.answerText}</div>
                    ) : (
                      <div style={{ color: "var(--text-secondary)", fontSize: 12 }}>
                        {turn.failureReason ?? `Waiting for ${turn.agentId}...`}
                      </div>
                    )}

                    {footprint && (
                      <div className="footprint-bar">
                        <span className="chip">{footprint.summaryLine}</span>
                        {footprint.filesChanged.map((f) => (
                          <span key={f.path} className="chip emerald">
                            {f.path} (+{f.insertions}/-{f.deletions})
                          </span>
                        ))}
                      </div>
                    )}
                  </article>
                );
              })}
            </>
          )}

          {activeTab === "diff" && (
            <>
              {loadingDiff && <p style={{ color: "var(--text-secondary)" }}>Computing Git Hidden Ref diff...</p>}
              {!loadingDiff && (!diffView || diffView.files.length === 0) && (
                <div className="turn-card">
                  No hidden ref code changes recorded for this thread yet.
                </div>
              )}
              {diffView?.files.map((file) => (
                <div key={file.path} className="diff-file-card">
                  <div className="diff-file-header">
                    <span>
                      {file.path} ({file.status})
                    </span>
                    <span>
                      <span style={{ color: "#86efac" }}>+{file.insertions}</span> /{" "}
                      <span style={{ color: "#fca5a5" }}>-{file.deletions}</span>
                    </span>
                  </div>
                  <pre className="diff-patch">
                    {file.patch.split("\n").map((line, i) => {
                      const cls = line.startsWith("@@")
                        ? "diff-line-hunk"
                        : line.startsWith("+") && !line.startsWith("+++")
                          ? "diff-line-add"
                          : line.startsWith("-") && !line.startsWith("---")
                            ? "diff-line-del"
                            : "";
                      return (
                        <div key={i} className={cls}>
                          {line}
                        </div>
                      );
                    })}
                  </pre>
                </div>
              ))}
            </>
          )}

          {activeTab === "approvals" && (
            <>
              {pendingApprovals.length === 0 && (
                <div className="turn-card">All clear — no pending tool approvals across threads.</div>
              )}
              {pendingApprovals.map((apr) => (
                <div key={apr.approvalId} className="turn-card">
                  <div className="turn-header">
                    <div>
                      <strong>
                        #{apr.shortCode} · {apr.toolName}
                      </strong>{" "}
                      <span className="chip">{apr.threadId}</span>
                    </div>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button
                        className="btn btn-allow"
                        onClick={() => void handleApproval(apr.shortCode, "allowed")}
                      >
                        Allow
                      </button>
                      <button
                        className="btn btn-deny"
                        onClick={() => void handleApproval(apr.shortCode, "denied")}
                      >
                        Deny
                      </button>
                    </div>
                  </div>
                  <div className="turn-answer">{apr.targetSummary}</div>
                </div>
              ))}
            </>
          )}
        </section>

        {activeThread && (
          <div className="composer-config-bar">
            <label className="config-field">
              <span className="config-label">Agent</span>
              <select
                className="select-input"
                value={activeThread.preferredAgent}
                onChange={(e) => void handleSwitchAgent(e.target.value as AgentId)}
                aria-label="Active Agent"
              >
                {BUILTIN_AGENT_IDS.map((id) => {
                  const entry = doctorAgents.find((a) => a.agentId === id);
                  return (
                    <option key={id} value={id}>
                      {entry?.displayName ?? id}
                    </option>
                  );
                })}
              </select>
            </label>

            <label className="config-field">
              <span className="config-label">Model</span>
              <select
                className="select-input"
                value={resolvedModelEntry?.id ?? activeThread.preferredModel}
                onChange={(e) => void handleSwitchModel(e.target.value)}
                aria-label="Model"
                disabled={availableModels.length === 0}
              >
                {availableModels.length === 0 ? (
                  <option value={activeThread.preferredModel}>{activeThread.preferredModel}</option>
                ) : (
                  availableModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayName}
                      {formatContextWindow(m.contextWindow)}
                    </option>
                  ))
                )}
              </select>
            </label>

            <label className="config-field">
              <span className="config-label">Reasoning</span>
              <select
                className="select-input"
                value={resolvedEffort}
                onChange={(e) => void handleSwitchEffort(e.target.value)}
                aria-label="Reasoning Effort"
                disabled={availableEfforts.length === 0}
              >
                {availableEfforts.length === 0 ? (
                  <option value="">Fixed / Auto</option>
                ) : (
                  availableEfforts.map((eff) => (
                    <option key={eff} value={eff}>
                      {EFFORT_LABELS[eff] ?? eff}
                    </option>
                  ))
                )}
              </select>
            </label>

            {availableModes.length > 0 && (
              <label className="config-field">
                <span className="config-label">Mode</span>
                <select
                  className="select-input"
                  value={resolvedMode}
                  onChange={(e) => void handleSwitchMode(e.target.value)}
                  aria-label="Execution Mode"
                >
                  {availableModes.map((mode) => (
                    <option key={mode.id} value={mode.id} title={mode.description}>
                      {mode.displayName}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        )}

        <footer className="composer-footer">
          <textarea
            className="composer-textarea"
            disabled={!activeThread}
            placeholder={
              activeThread?.runningTurnId
                ? "Agent is running — type live steering guidance and press Cmd/Ctrl+Enter..."
                : "Describe a task for your active agent (Cmd/Ctrl+Enter to send)..."
            }
            value={composerText}
            onChange={(e) => setComposerText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void handleSubmitPrompt();
              }
            }}
          />
          <button
            className="btn btn-primary"
            disabled={!activeThread || !composerText.trim()}
            onClick={() => void handleSubmitPrompt()}
          >
            {activeThread?.runningTurnId ? "Live Steer" : "Run Turn"}
          </button>
        </footer>
      </main>
    </div>
  );
}
