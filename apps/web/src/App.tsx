/**
 * Ollie Web / Desktop 共享工作台顶层协调器（App）。
 *
 * 架构边界：
 * - 客户端禁碰宿主机 I/O：连接与游标同步由 `useOllieConnection` 承担，附件上传由
 *   `useAttachmentUpload` 承担，所有领域写命令由 `useWorkbenchCommands` 统一发往 `ollied`；
 * - 本组件保持精简，仅负责组合三大 Hooks 与 7 个解耦工作台视图面板及项目弹窗。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentId } from "@ollie/contracts";
import {
  AccountsModal,
  ApprovalCard,
  CreateProjectModal,
  ProjectSettingsModal,
  useSendShortcut,
  type MarkdownComposerHandle,
  type ModelSettingsAgentItem,
  type ProjectSettingsAgentOption,
  type UiSelectOption,
} from "./components/index.ts";
import { useAttachmentUpload } from "./hooks/useAttachmentUpload.ts";
import { useOllieConnection } from "./hooks/useOllieConnection.ts";
import { useWorkbenchCommands } from "./hooks/useWorkbenchCommands.ts";
import { ApprovalsPane } from "./workbench/ApprovalsPane.tsx";
import { ComposerDock } from "./workbench/ComposerDock.tsx";
import { ConversationPane } from "./workbench/ConversationPane.tsx";
import { EmptyThreadHero } from "./workbench/EmptyThreadHero.tsx";
import { GitDiffPane } from "./workbench/GitDiffPane.tsx";
import {
  buildDisplayedDoctorAgents,
  resolveEffectiveAgentConfig,
} from "./workbench/helpers.ts";
import type { WorkbenchTab } from "./workbench/types.ts";
import { WorkbenchHeader } from "./workbench/WorkbenchHeader.tsx";
import { WorkbenchSidebar } from "./workbench/WorkbenchSidebar.tsx";

export function App() {
  const composerRef = useRef<MarkdownComposerHandle | null>(null);

  // 工作台壳层与弹窗本地 UI 状态
  const [activeTab, setActiveTab] = useState<WorkbenchTab>("chat");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [composerText, setComposerText] = useState("");
  const [showCreateProjectModal, setShowCreateProjectModal] = useState(false);
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [showAccountsModal, setShowAccountsModal] = useState(false);

  // 零摩擦 Scratch 草稿态（未创建会话前）的 Agent / 模型 / 推理档位 / 模式偏好
  const [draftAgentId, setDraftAgentId] = useState<AgentId | null>(null);
  const [draftModelId, setDraftModelId] = useState<string | null>(null);
  const [draftEffort, setDraftEffort] = useState<string | null>(null);
  const [draftMode, setDraftMode] = useState<string | null>(null);

  const [sendShortcut, setSendShortcut] = useSendShortcut();

  // 1. 守护进程 WS RPC 连接、投影存储、Doctor 探测与 Tauri 托盘同步
  const conn = useOllieConnection(activeTab);
  const { store, bridge, storeVersion } = conn;

  // 2. 附件（曲别针 / 粘贴 / 拖拽）上传至 `/v2/blobs` 的草稿状态机
  const attachments = useAttachmentUpload({
    httpBaseUrl: conn.httpBaseUrl,
    authToken: conn.authToken,
  });

  // 从同步投影存储派生当前视图模型
  const projects = [...store.projects.values()];
  const threads = [...store.threads.values()];
  const pendingApprovals = [...store.pendingApprovals.values()];
  const accounts = [...store.accounts.values()];
  const activeThread = store.activeThreadId ? store.threads.get(store.activeThreadId) ?? null : null;
  const activeProject = activeThread?.projectId
    ? store.projects.get(activeThread.projectId) ?? null
    : null;
  const editingProject = editingProjectId ? store.projects.get(editingProjectId) ?? null : null;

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
        displayedDoctorAgents,
        draftAgentId,
        draftModelId,
        draftEffort,
        draftMode,
      }),
    [activeThread, displayedDoctorAgents, draftAgentId, draftModelId, draftEffort, draftMode],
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
        label: `Bind: ${p.name}`,
        description: p.repoRootPath,
      })),
    [projects],
  );

  // 3. 领域命令派发器（project.* / thread.* / turn.* / approval.decide）
  const cmds = useWorkbenchCommands({
    bridge,
    store,
    clientRef: conn.clientRef,
    composerRef,
    activeThread,
    activeProject,
    threadsCount: threads.length,
    displayedDoctorAgents,
    agentConfig,
    draftModelId,
    draftEffort,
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
    onProjectCreated: () => setShowCreateProjectModal(false),
    onProjectModalClosed: () => setEditingProjectId(null),
  });

  // 全局 `Cmd/Ctrl + N` 快速新建 Scratch 会话（在弹窗或行内重命名激活时让路）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (showCreateProjectModal || editingProjectId || showAccountsModal) return;
      if (e.target instanceof HTMLElement && e.target.closest(".thread-rename-form")) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "n" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        void cmds.handleCreateThread(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const canSubmitPrompt = activeThread?.runningTurnId
    ? Boolean(composerText.trim())
    : !attachments.hasUploadingAttachments &&
      (Boolean(composerText.trim()) || attachments.readyAttachments.length > 0);

  const activePendingApproval = activeThread
    ? pendingApprovals.find((a) => a.threadId === activeThread.threadId) ?? null
    : null;
  const isEmptyChatStage = activeTab === "chat" && (!activeThread || turns.length === 0);

  const applyStarterPrompt = (prompt: string) => {
    setComposerText(prompt);
    requestAnimationFrame(() => composerRef.current?.focus());
  };

  return (
    <div className={`ollie-shell ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}>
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
        onSelectThread={(id) => void cmds.selectThread(id)}
        onCreateThread={(projectId) => void cmds.handleCreateThread(projectId)}
        onRenameThread={cmds.handleRenameThread}
        onDeleteThread={cmds.handleDeleteThread}
        onOpenCreateProject={() => setShowCreateProjectModal(true)}
        onOpenProjectSettings={setEditingProjectId}
      />

      <main className="ollie-main">
        <WorkbenchHeader
          sidebarCollapsed={sidebarCollapsed}
          onExpandSidebar={() => setSidebarCollapsed(false)}
          activeThread={activeThread}
          activeProject={activeProject}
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
        />

        {conn.errorBanner && (
          <div className="error-banner" role="alert">
            <span>{conn.errorBanner}</span>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => conn.setErrorBanner(null)}
            >
              Dismiss
            </button>
          </div>
        )}

        {/* 当前会话存在待审批风险操作时，在滚动区顶部固定展示紧凑审批横幅 */}
        {activePendingApproval && (
          <div className="approval-banner-wrap">
            <ApprovalCard
              compact
              shortCode={activePendingApproval.shortCode}
              toolName={activePendingApproval.toolName}
              targetSummary={activePendingApproval.targetSummary}
              busy={cmds.busyApprovalRef === activePendingApproval.shortCode}
              onAllow={() => void cmds.handleApproval(activePendingApproval.shortCode, "allowed")}
              onDeny={() => void cmds.handleApproval(activePendingApproval.shortCode, "denied")}
            />
          </div>
        )}

        <section className={`main-scroll ${isEmptyChatStage ? "is-empty-stage" : ""}`}>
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
                />
              ))}

            {activeTab === "diff" && (
              <GitDiffPane
                activeThread={activeThread}
                diffView={conn.diffView}
                loadingDiff={conn.loadingDiff}
                onOpenCreateProject={() => setShowCreateProjectModal(true)}
              />
            )}

            {activeTab === "approvals" && (
              <ApprovalsPane
                pendingApprovals={pendingApprovals}
                busyApprovalRef={cmds.busyApprovalRef}
                onDecideApproval={(ref, decision) => void cmds.handleApproval(ref, decision)}
              />
            )}
          </div>
        </section>

        <ComposerDock
          composerRef={composerRef}
          composerText={composerText}
          onComposerTextChange={setComposerText}
          activeThread={activeThread}
          agentConfig={agentConfig}
          agentItems={agentItems}
          onSelectAgent={(id) => void cmds.handleSwitchAgent(id)}
          onSelectModel={(id) => void cmds.handleSwitchModel(id)}
          onSelectEffort={(effort) => void cmds.handleSwitchEffort(effort)}
          onSelectMode={(mode) => void cmds.handleSwitchMode(mode)}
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
      />
    </div>
  );
}
