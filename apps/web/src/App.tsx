/**
 * Ollie Web / Desktop 共享工作台顶层协调器（App）。
 */

import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { AgentId } from "@ollie/contracts";
import {
  AccountsModal,
  ApprovalCard,
  CommandPaletteModal,
  CreateProjectModal,
  CustomAgentsModal,
  DaemonProfileModal,
  ProjectSettingsModal,
  QuestionCard,
  ThreadSearchModal,
  TurnNavigator,
  useSendShortcut,
  type CommandPaletteAction,
  type MarkdownComposerHandle,
  type ModelSettingsAgentItem,
  type ProjectSettingsAgentOption,
  type UiSelectOption,
} from "./components/index.ts";
import { useAttachmentUpload } from "./hooks/useAttachmentUpload.ts";
import { useOllieConnection } from "./hooks/useOllieConnection.ts";
import { useWorkbenchCommands } from "./hooks/useWorkbenchCommands.ts";
import { useI18n } from "./i18n/index.tsx";
import { ApprovalsPane } from "./workbench/ApprovalsPane.tsx";
import { ArenaSplitPane } from "./workbench/ArenaSplitPane.tsx";
import { ComposerDock } from "./workbench/ComposerDock.tsx";
import { ConversationPane } from "./workbench/ConversationPane.tsx";
import { EmptyThreadHero } from "./workbench/EmptyThreadHero.tsx";
import { GitDiffPane } from "./workbench/GitDiffPane.tsx";
import {
  buildDisplayedDoctorAgents,
  formatTurnStatusLabel,
  resolveEffectiveAgentConfig,
} from "./workbench/helpers.ts";
import {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  readStoredSidebarWidth,
  resolveMaxSidebarWidth,
  writeStoredSidebarWidth,
} from "./workbench/sidebarResize.ts";
import type { WorkbenchTab } from "./workbench/types.ts";
import { WorkbenchHeader } from "./workbench/WorkbenchHeader.tsx";
import { WorkbenchSidebar } from "./workbench/WorkbenchSidebar.tsx";

export function App() {
  const { locale, toggleLocale, t } = useI18n();
  const composerRef = useRef<MarkdownComposerHandle | null>(null);
  const mainScrollRef = useRef<HTMLElement | null>(null);

  // 工作台壳层与弹窗本地 UI 状态
  const [activeTab, setActiveTab] = useState<WorkbenchTab>("chat");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() =>
    readStoredSidebarWidth(
      typeof window !== "undefined" ? window.localStorage : null,
      typeof window !== "undefined" ? window.innerWidth : null,
    ),
  );
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  const sidebarResizeStartRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const sidebarWidthRef = useRef(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;
  const [composerText, setComposerText] = useState("");
  const [showCreateProjectModal, setShowCreateProjectModal] = useState(false);
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [showAccountsModal, setShowAccountsModal] = useState(false);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [showDaemonProfiles, setShowDaemonProfiles] = useState(false);
  const [showSearchModal, setShowSearchModal] = useState(false);
  const [showCustomAgentsModal, setShowCustomAgentsModal] = useState(false);

  // Git Diff 细粒度轮次筛选与单文件聚焦状态
  const [diffTurnSeq, setDiffTurnSeq] = useState<number | null>(null);
  const [selectedDiffFile, setSelectedDiffFile] = useState<string | null>(null);

  // 多 Agent 并行对比竞技场状态
  const [arenaLeftThreadId, setArenaLeftThreadId] = useState<string | null>(null);
  const [arenaRightThreadId, setArenaRightThreadId] = useState<string | null>(null);

  // 零摩擦新建草稿态（未发送首条消息落盘前）的项目归属与 Agent / 模型 / 推理档位 / 模式偏好
  const [draftProjectId, setDraftProjectId] = useState<string | null>(null);
  const [draftAgentId, setDraftAgentId] = useState<AgentId | null>(null);
  const [draftModelId, setDraftModelId] = useState<string | null>(null);
  const [draftEffort, setDraftEffort] = useState<string | null>(null);
  const [draftMode, setDraftMode] = useState<string | null>(null);

  const [sendShortcut, setSendShortcut] = useSendShortcut();

  // 1. 守护进程 WS RPC 连接、投影存储、Doctor 探测、托盘与浏览器通知同步
  const conn = useOllieConnection(activeTab, diffTurnSeq, () => {
    setActiveTab("chat");
    requestAnimationFrame(() => composerRef.current?.focus());
  });
  const { store, bridge, storeVersion } = conn;

  // 2. 附件上传状态机
  const attachments = useAttachmentUpload({
    httpBaseUrl: conn.httpBaseUrl,
    authToken: conn.authToken,
  });

  // 从同步投影存储派生当前视图模型
  const projects = [...store.projects.values()];
  const threads = [...store.threads.values()];
  const pendingApprovals = [...store.pendingApprovals.values()];
  const pendingQuestions = [...store.pendingQuestions.values()];
  const customAgents = [...store.customAgents.values()];
  const accounts = [...store.accounts.values()];
  const activeThread = store.activeThreadId ? store.threads.get(store.activeThreadId) ?? null : null;
  const resolvedDraftProjectId =
    !activeThread && draftProjectId && store.projects.has(draftProjectId)
      ? draftProjectId
      : null;
  const activeProject = activeThread?.projectId
    ? store.projects.get(activeThread.projectId) ?? null
    : resolvedDraftProjectId
      ? store.projects.get(resolvedDraftProjectId) ?? null
      : null;
  const activeWorktree = activeThread ? store.getThreadWorktree(activeThread.threadId) : null;
  const editingProject = editingProjectId ? store.projects.get(editingProjectId) ?? null : null;

  // 切换会话时重置 Diff 轮次与单文件选择
  useEffect(() => {
    setDiffTurnSeq(null);
    setSelectedDiffFile(null);
  }, [activeThread?.threadId]);

  // 侧栏分割线左右拖拽调宽与窗口尺寸变化自适应夹紧
  useEffect(() => {
    if (!isResizingSidebar) return;
    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const handlePointerMove = (event: PointerEvent) => {
      const origin = sidebarResizeStartRef.current;
      if (!origin) return;
      const nextWidth = clampSidebarWidth(
        origin.startWidth + (event.clientX - origin.startX),
        window.innerWidth,
      );
      setSidebarWidth(nextWidth);
    };

    const finishResize = () => {
      sidebarResizeStartRef.current = null;
      setIsResizingSidebar(false);
      writeStoredSidebarWidth(window.localStorage, sidebarWidthRef.current, window.innerWidth);
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", finishResize);
    window.addEventListener("pointercancel", finishResize);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", finishResize);
      window.removeEventListener("pointercancel", finishResize);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
    };
  }, [isResizingSidebar]);

  useEffect(() => {
    const handleWindowResize = () => {
      setSidebarWidth((prev) => clampSidebarWidth(prev, window.innerWidth));
    };
    window.addEventListener("resize", handleWindowResize);
    return () => window.removeEventListener("resize", handleWindowResize);
  }, []);

  const handleSidebarResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || sidebarCollapsed) return;
    event.preventDefault();
    sidebarResizeStartRef.current = {
      startX: event.clientX,
      startWidth: sidebarWidthRef.current,
    };
    setIsResizingSidebar(true);
  };

  const handleSidebarResizeReset = () => {
    const nextWidth = writeStoredSidebarWidth(
      typeof window !== "undefined" ? window.localStorage : null,
      DEFAULT_SIDEBAR_WIDTH,
      typeof window !== "undefined" ? window.innerWidth : null,
    );
    setSidebarWidth(nextWidth);
  };

  const handleSidebarResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 40 : 16;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const delta = event.key === "ArrowLeft" ? -step : step;
      const nextWidth = writeStoredSidebarWidth(
        typeof window !== "undefined" ? window.localStorage : null,
        sidebarWidthRef.current + delta,
        typeof window !== "undefined" ? window.innerWidth : null,
      );
      setSidebarWidth(nextWidth);
    } else if (event.key === "Home") {
      event.preventDefault();
      handleSidebarResizeReset();
    }
  };

  const turns = useMemo(() => {
    if (!activeThread) return [];
    return (store.turnsByThread.get(activeThread.threadId) ?? []).filter(
      (t) => t.state !== "discarded",
    );
  }, [activeThread, store, storeVersion]);

  const activeThreadCheckpoint = useMemo(() => {
    if (!activeThread) return null;
    const list = store.checkpointsByThread.get(activeThread.threadId) ?? [];
    return (
      list.find((c) => c.status === "active" && c.historyEpoch === activeThread.historyEpoch) ??
      list.find((c) => c.status === "active") ??
      null
    );
  }, [activeThread, store, storeVersion]);

  const displayedDoctorAgents = useMemo(
    () => buildDisplayedDoctorAgents(conn.doctorAgents),
    [conn.doctorAgents],
  );

  const agentConfig = useMemo(
    () =>
      resolveEffectiveAgentConfig({
        activeThread,
        activeProject,
        displayedDoctorAgents,
        draftAgentId,
        draftModelId,
        draftEffort,
        draftMode,
      }),
    [activeThread, activeProject, displayedDoctorAgents, draftAgentId, draftModelId, draftEffort, draftMode],
  );

  const agentItems = useMemo<ModelSettingsAgentItem[]>(
    () =>
      displayedDoctorAgents.map((entry) => ({
        id: entry.agentId,
        displayName: entry.displayName,
        installed: entry.installed,
      })),
    [displayedDoctorAgents],
  );

  const projectSettingsAgents = useMemo<ProjectSettingsAgentOption[]>(
    () =>
      displayedDoctorAgents.map((entry) => ({
        id: entry.agentId,
        displayName: entry.displayName,
        installed: entry.installed,
        models: entry.models.map((m) => ({
          id: m.id,
          displayName: m.displayName,
          isDefault: m.isDefault,
        })),
      })),
    [displayedDoctorAgents],
  );

  const promoteOptions = useMemo<UiSelectOption[]>(
    () =>
      projects.map((p) => ({
        value: p.projectId,
        label: t("header.bindOption", { name: p.name }),
        description: p.repoRootPath,
      })),
    [projects, t],
  );

  // 3. 领域命令派发器
  const cmds = useWorkbenchCommands({
    bridge,
    store,
    clientRef: conn.clientRef,
    composerRef,
    activeThread,
    activeTurns: turns,
    activeProject,
    activeWorktree,
    threadsCount: threads.length,
    displayedDoctorAgents,
    agentConfig,
    draftProjectId: resolvedDraftProjectId,
    draftModelId,
    draftEffort,
    setDraftProjectId,
    setDraftAgentId,
    setDraftModelId,
    setDraftEffort,
    setDraftMode,
    composerText,
    setComposerText,
    attachments,
    setActiveTab,
    setErrorBanner: conn.setErrorBanner,
    loadThreadDetail: conn.loadThreadDetail,
    markThreadLoaded: conn.markThreadLoaded,
    unmarkThreadLoaded: conn.unmarkThreadLoaded,
    refreshDiff: conn.refreshDiff,
    refreshWorktreeStatus: conn.refreshWorktreeStatus,
    refreshDoctor: conn.refreshDoctor,
    onProjectCreated: () => setShowCreateProjectModal(false),
    onProjectModalClosed: () => setEditingProjectId(null),
  });

  const activePendingApproval = activeThread
    ? pendingApprovals.find((a) => a.threadId === activeThread.threadId) ?? null
    : null;
  const activePendingQuestion = activeThread
    ? pendingQuestions.find((q) => q.threadId === activeThread.threadId) ?? null
    : null;
  const latestTurnForPlan = turns.length > 0 ? turns[turns.length - 1] ?? null : null;
  const activePlanSteps = latestTurnForPlan
    ? store.planStepsByTurn.get(latestTurnForPlan.turnId) ?? latestTurnForPlan.planSteps ?? []
    : [];

  // 全局热键：`⌘K` 命令面板、`⌘N` 新建会话、待审批时 `⌘Enter` 允许 / `⌘⌫` 拒绝
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setShowCommandPalette((v) => !v);
        return;
      }

      if (
        showCreateProjectModal ||
        editingProjectId ||
        showAccountsModal ||
        showCommandPalette ||
        showDaemonProfiles ||
        showSearchModal ||
        showCustomAgentsModal
      ) {
        return;
      }

      if (activePendingApproval && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
        const inEditable =
          e.target instanceof HTMLElement &&
          Boolean(e.target.closest("input, textarea, [contenteditable='true']"));
        if (!inEditable && e.key === "Enter") {
          e.preventDefault();
          void cmds.handleApproval(activePendingApproval.shortCode, "allowed");
          return;
        }
        if (!inEditable && e.key === "Backspace") {
          e.preventDefault();
          void cmds.handleApproval(activePendingApproval.shortCode, "denied");
          return;
        }
      }

      if (e.target instanceof HTMLElement && e.target.closest(".thread-rename-form")) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "n" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        cmds.handleCreateThread(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const canSubmitPrompt = activeThread?.runningTurnId
    ? Boolean(composerText.trim())
    : !attachments.hasUploadingAttachments &&
      (Boolean(composerText.trim()) || attachments.readyAttachments.length > 0);

  const isEmptyChatStage = activeTab === "chat" && (!activeThread || turns.length === 0);

  const applyStarterPrompt = (prompt: string) => {
    setComposerText(prompt);
    requestAnimationFrame(() => composerRef.current?.focus());
  };

  const handleQuoteDiffLine = (markdownQuote: string) => {
    setComposerText((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${markdownQuote}` : markdownQuote));
    setActiveTab("chat");
    requestAnimationFrame(() => composerRef.current?.focus());
  };

  const handleInspectTurnFileDiff = (turnSeq: number, filePath: string) => {
    setDiffTurnSeq(turnSeq);
    setSelectedDiffFile(filePath);
    setActiveTab("diff");
  };

  const paletteActions = useMemo<CommandPaletteAction[]>(
    () => [
      {
        id: "new-chat",
        label: t("palette.newChat"),
        hint: "⌘N",
        icon: "new",
        onRun: () => cmds.handleCreateThread(null),
      },
      {
        id: "open-arena",
        label: t("palette.openArena"),
        hint: t("palette.openArenaHint"),
        icon: "arena",
        onRun: () => setActiveTab("arena"),
      },
      {
        id: "open-diff",
        label: t("palette.openDiff"),
        hint: t("palette.openDiffHint"),
        icon: "diff",
        onRun: () => setActiveTab("diff"),
      },
      {
        id: "open-accounts",
        label: t("palette.openAccounts"),
        hint: t("palette.openAccountsHint"),
        icon: "accounts",
        onRun: () => setShowAccountsModal(true),
      },
      {
        id: "open-profiles",
        label: t("palette.openProfiles"),
        hint: conn.profileLabel,
        icon: "profile",
        onRun: () => setShowDaemonProfiles(true),
      },
      {
        id: "switch-language",
        label: t("palette.switchLanguage"),
        hint: t("palette.switchLanguageHint"),
        icon: "language",
        onRun: () => toggleLocale(),
      },
    ],
    [cmds, conn.profileLabel, t, toggleLocale],
  );

  const maxSidebarWidth = resolveMaxSidebarWidth(
    typeof window !== "undefined" ? window.innerWidth : null,
  );
  const shellStyle = { "--sidebar-width": `${sidebarWidth}px` } as CSSProperties;

  return (
    <div
      className={`ollie-shell ${sidebarCollapsed ? "sidebar-collapsed" : ""} ${isResizingSidebar ? "is-resizing" : ""}`}
      style={shellStyle}
    >
      <WorkbenchSidebar
        collapsed={sidebarCollapsed}
        connState={conn.connState}
        profileLabel={conn.profileLabel}
        projects={projects}
        threads={threads}
        activeThreadId={activeThread?.threadId ?? null}
        displayedDoctorAgents={displayedDoctorAgents}
        accounts={accounts}
        onCollapse={() => setSidebarCollapsed(true)}
        onOpenAccounts={() => setShowAccountsModal(true)}
        onOpenDaemonProfiles={() => setShowDaemonProfiles(true)}
        onSelectThread={(id) => void cmds.selectThread(id)}
        onCreateThread={(projectId) => cmds.handleCreateThread(projectId)}
        onRenameThread={cmds.handleRenameThread}
        onDeleteThread={cmds.handleDeleteThread}
        onOpenCreateProject={() => setShowCreateProjectModal(true)}
        onOpenProjectSettings={setEditingProjectId}
        onOpenGlobalSearch={() => setShowSearchModal(true)}
        onOpenCustomAgents={() => setShowCustomAgentsModal(true)}
      />

      {!sidebarCollapsed && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("sidebar.resizeAria")}
          aria-valuemin={MIN_SIDEBAR_WIDTH}
          aria-valuemax={maxSidebarWidth}
          aria-valuenow={sidebarWidth}
          tabIndex={0}
          title={t("sidebar.resizeTooltip")}
          className={`sidebar-resizer ${isResizingSidebar ? "is-dragging" : ""}`}
          onPointerDown={handleSidebarResizeStart}
          onDoubleClick={handleSidebarResizeReset}
          onKeyDown={handleSidebarResizeKeyDown}
        />
      )}

      <main className="ollie-main">
        <WorkbenchHeader
          sidebarCollapsed={sidebarCollapsed}
          onExpandSidebar={() => setSidebarCollapsed(false)}
          activeThread={activeThread}
          activeProject={activeProject}
          activeWorktree={activeWorktree}
          projectsCount={projects.length}
          activeThreadCheckpoint={activeThreadCheckpoint}
          promoteOptions={promoteOptions}
          onAssignProject={(projectId) => void cmds.handleAssignProject(projectId)}
          bridge={bridge}
          onOpenExternalIde={(editor) => void cmds.handleOpenExternalIde(editor)}
          activeTab={activeTab}
          onSelectTab={setActiveTab}
          pendingApprovalsCount={pendingApprovals.length}
          accountsCount={accounts.length}
          onOpenAccounts={() => setShowAccountsModal(true)}
          onOpenCommandPalette={() => setShowCommandPalette(true)}
        />

        {conn.errorBanner && (
          <div className="error-banner" role="alert">
            <span>{conn.errorBanner}</span>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => conn.setErrorBanner(null)}
            >
              {t("common.dismiss")}
            </button>
          </div>
        )}

        {activePendingApproval && (
          <div className="approval-banner-wrap">
            <ApprovalCard
              compact
              shortCode={activePendingApproval.shortCode}
              toolName={activePendingApproval.toolName}
              targetSummary={activePendingApproval.targetSummary}
              riskDetail={activePendingApproval.riskDetail}
              {...(activePendingApproval.options ? { options: activePendingApproval.options } : {})}
              createdAt={activePendingApproval.createdAt}
              expiresAt={activePendingApproval.expiresAt}
              busy={cmds.busyApprovalRef === activePendingApproval.shortCode}
              onAllow={(extras) =>
                void cmds.handleApproval(activePendingApproval.shortCode, "allowed", extras)
              }
              onDeny={(extras) =>
                void cmds.handleApproval(activePendingApproval.shortCode, "denied", extras)
              }
            />
          </div>
        )}

        {/* 当前会话存在结构化交互追问时，在顶部固定展示作答卡片 */}
        {activePendingQuestion && (
          <div className="approval-banner-wrap">
            <QuestionCard
              question={activePendingQuestion}
              busy={cmds.busyQuestionRef === activePendingQuestion.shortCode}
              onSubmit={(answers) =>
                void cmds.handleAnswerQuestion(activePendingQuestion.shortCode, answers, false)
              }
              onCancel={() =>
                void cmds.handleAnswerQuestion(activePendingQuestion.shortCode, null, true)
              }
            />
          </div>
        )}

        <div className="main-stage">
          {activeTab === "chat" && turns.length > 0 && (
            <TurnNavigator
              turns={turns}
              scrollContainerRef={mainScrollRef}
              formatStatusLabel={(state) => formatTurnStatusLabel(state, locale)}
            />
          )}

          <section
            ref={mainScrollRef}
            className={`main-scroll ${isEmptyChatStage ? "is-empty-stage" : ""} ${
              activeTab === "chat" && turns.length > 0 ? "has-turn-navigation" : ""
            }`}
          >
            <div className="main-scroll-inner">
              {activeTab === "chat" &&
                (isEmptyChatStage ? (
                  <EmptyThreadHero
                    activeProject={activeProject}
                    activeAgentDisplayName={agentConfig.agentDisplayName}
                    onApplyStarterPrompt={applyStarterPrompt}
                    onOpenCreateProject={() => setShowCreateProjectModal(true)}
                  />
                ) : (
                  <ConversationPane
                    activeThread={activeThread}
                    turns={turns}
                    footprintsByTurn={store.footprintsByTurn}
                    toolActivitiesByTurn={store.toolActivitiesByTurn}
                    activeThreadCheckpoint={activeThreadCheckpoint}
                    displayedDoctorAgents={displayedDoctorAgents}
                    httpBaseUrl={conn.httpBaseUrl}
                    authToken={conn.authToken}
                    onRollback={(turnId) => void cmds.handleRollback(turnId)}
                    onRetryTurn={(turn) => void cmds.handleRetryTurn(turn)}
                    onInspectTurnFileDiff={handleInspectTurnFileDiff}
                    onExecutePlan={(turn) => void cmds.handleExecutePlan(turn)}
                  />
                ))}

              {activeTab === "diff" && (
                <GitDiffPane
                  activeThread={activeThread}
                  turns={turns}
                  diffView={conn.diffView}
                  loadingDiff={conn.loadingDiff}
                  diffTurnSeq={diffTurnSeq}
                  selectedFilePath={selectedDiffFile}
                  worktreeStatus={conn.worktreeStatus}
                  bridge={bridge}
                  onSelectDiffTurnSeq={setDiffTurnSeq}
                  onSelectFilePath={setSelectedDiffFile}
                  onQuoteDiffLine={handleQuoteDiffLine}
                  onOpenFileInIde={(editor, filePath, line) =>
                    void cmds.handleOpenExternalIde(editor, {
                      filePath,
                      ...(line !== undefined ? { line } : {}),
                    })
                  }
                  onWorktreeApply={cmds.handleWorktreeApply}
                  onWorktreeCommit={cmds.handleWorktreeCommit}
                  onWorktreeMerge={cmds.handleWorktreeMerge}
                  onRevertFile={cmds.handleRevertFile}
                  onOpenCreateProject={() => setShowCreateProjectModal(true)}
                />
              )}

              {activeTab === "approvals" && (
                <ApprovalsPane
                  pendingApprovals={pendingApprovals}
                  activeThread={activeThread}
                  busyApprovalRef={cmds.busyApprovalRef}
                  onDecideApproval={(ref, decision, extras) =>
                    void cmds.handleApproval(ref, decision, extras)
                  }
                  onRemoveAllowlistPattern={(pat) => void cmds.handleRemoveAllowlistPattern(pat)}
                />
              )}

              {activeTab === "arena" && (
                <ArenaSplitPane
                  store={store}
                  storeVersion={storeVersion}
                  displayedDoctorAgents={displayedDoctorAgents}
                  activeProject={activeProject}
                  leftThreadId={arenaLeftThreadId}
                  rightThreadId={arenaRightThreadId}
                  onLaunchArena={cmds.handleLaunchArena}
                  onArenaThreadsChange={(leftId, rightId) => {
                    setArenaLeftThreadId(leftId);
                    setArenaRightThreadId(rightId);
                  }}
                  onAdoptThread={(threadId, openDiff) => {
                    void cmds.selectThread(threadId).then(() => {
                      if (openDiff) setActiveTab("diff");
                    });
                  }}
                />
              )}
            </div>
          </section>
        </div>

        {activeTab !== "arena" && (
          <ComposerDock
            composerRef={composerRef}
            composerText={composerText}
            onComposerTextChange={setComposerText}
            activeThread={activeThread}
            activeProject={activeProject}
            agentConfig={agentConfig}
            agentItems={agentItems}
            onSelectAgent={(id) => void cmds.handleSwitchAgent(id)}
            onSelectModel={(id) => void cmds.handleSwitchModel(id)}
            onSelectEffort={(effort) => void cmds.handleSwitchEffort(effort)}
            onSelectMode={(mode) => void cmds.handleSwitchMode(mode)}
            refreshingModels={cmds.refreshingModels}
            onRefreshModels={() => void cmds.handleRefreshModels()}
            activePlanSteps={activePlanSteps}
            sendShortcut={sendShortcut}
            onSendShortcutChange={setSendShortcut}
            canSubmit={canSubmitPrompt}
            stoppingTurn={Boolean(
              activeThread?.runningTurnId && cmds.stoppingTurnId === activeThread.runningTurnId,
            )}
            onSubmit={() => void cmds.handleSubmitPrompt()}
            onStop={() => void cmds.handleCancelTurn()}
            httpBaseUrl={conn.httpBaseUrl}
            authToken={conn.authToken}
            draftAttachments={attachments.draftAttachments}
            isDragOverComposer={attachments.isDragOverComposer}
            fileInputRef={attachments.fileInputRef}
            dragHandlers={attachments.dragHandlers}
            onAttachFiles={attachments.handleAttachFiles}
            onFileInputChange={attachments.handleFileInputChange}
            onRemoveDraftAttachment={attachments.handleRemoveDraftAttachment}
            onRetryDraftAttachment={attachments.handleRetryDraftAttachment}
          />
        )}
      </main>

      <CreateProjectModal
        open={showCreateProjectModal}
        httpBaseUrl={conn.httpBaseUrl}
        authToken={conn.authToken}
        agents={agentItems}
        defaultAgent={agentConfig.agentId}
        submitting={cmds.creatingProject}
        {...(bridge ? { onPickNativeDirectory: () => bridge.pickLocalDirectory() } : {})}
        onClose={() => setShowCreateProjectModal(false)}
        onSubmit={cmds.handleCreateProjectSubmit}
      />

      <ProjectSettingsModal
        open={Boolean(editingProject)}
        project={editingProject}
        agents={projectSettingsAgents}
        submitting={cmds.savingProjectSettings}
        deleting={cmds.deletingProject}
        onClose={() => setEditingProjectId(null)}
        onSave={cmds.handleSaveProjectSettings}
        onDelete={cmds.handleDeleteProject}
      />

      <AccountsModal
        open={showAccountsModal}
        accounts={accounts}
        agents={agentItems}
        registering={cmds.registeringAccount}
        busyAccountId={cmds.busyAccountId}
        onClose={() => setShowAccountsModal(false)}
        onRegister={cmds.handleRegisterAccount}
        onUpdate={cmds.handleUpdateAccount}
        onDelete={cmds.handleDeleteAccount}
        onProbeAccounts={cmds.handleProbeAccounts}
        onLaunchAccountLogin={
          bridge?.launchAccountLogin
            ? (acc) =>
                bridge.launchAccountLogin!({
                  agentId: acc.agentId,
                  isolatedHomePath: acc.isolatedHomePath,
                })
            : undefined
        }
      />

      <CommandPaletteModal
        open={showCommandPalette}
        onClose={() => setShowCommandPalette(false)}
        onSearchThreads={cmds.handleSearchThreads}
        onSelectHit={(hit) => {
          void cmds.selectThread(hit.threadId);
        }}
        actions={paletteActions}
      />

      <DaemonProfileModal
        open={showDaemonProfiles}
        bridge={bridge}
        activeProfile={conn.activeProfile}
        keepAwakeOverride={conn.keepAwakeOverride}
        onClose={() => setShowDaemonProfiles(false)}
        onSwitchProfile={conn.switchProfile}
        onUpdateKeepAwake={conn.updateKeepAwakeOverride}
      />

      <ThreadSearchModal
        open={showSearchModal}
        onClose={() => setShowSearchModal(false)}
        onSearch={cmds.handleSearchThreads}
        onSelectThread={(id) => void cmds.selectThread(id)}
      />

      <CustomAgentsModal
        open={showCustomAgentsModal}
        customAgents={customAgents}
        busy={cmds.busyCustomAgent}
        onClose={() => setShowCustomAgentsModal(false)}
        onRegister={cmds.handleRegisterCustomAgent}
        onRemove={cmds.handleRemoveCustomAgent}
      />
    </div>
  );
}
