/**
 * 工作台左侧可折叠导航侧栏组件。
 *
 * 职责与交互：
 * 1. 顶部品牌区：Ollie 图标、守护进程实时连接灯（connected / reconnecting）与侧栏折叠按钮；
 * 2. 快速操作区：`+ New Chat`（含 `⌘N` 提示）与实时项目/会话关键词过滤框；
 * 3. 分组会话树：分为 `Scratch Chats`（无项目绑定草稿会话）与 `Projects`（项目及嵌套子会话）；
 *    - 每条会话支持悬停触发行内重命名（Enter 提交 / Escape 取消）与二次确认删除（防误触）；
 *    - 每个项目支持悬停打开 `ProjectSettingsModal` 或快速在该项目内创建新会话；
 * 4. 底部紧凑状态条：点击展开 5 大内置 CLI Agent 就绪状态抽屉。
 */

import { useMemo, useState } from "react";
import type { RpcConnectionState } from "@ollie/client";
import type { AgentAccountRecord, ProjectRecord, ThreadRecord } from "@ollie/contracts";
import {
  AgentAvatar,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  FolderGitIcon,
  KeyRoundIcon,
  MessageSquareIcon,
  PanelLeftIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  Trash2Icon,
  XIcon,
} from "../components/index.ts";
import { useI18n } from "../i18n/index.tsx";
import { getAgentDisplayName } from "./helpers.ts";
import type { DoctorAgentEntry, ProjectThreadGroup } from "./types.ts";

export interface WorkbenchSidebarProps {
  /** 侧栏是否处于折叠隐藏状态。 */
  collapsed: boolean;
  /** 守护进程 WS 连接状态。 */
  connState: RpcConnectionState;
  /** 连接档位文案（如 `Local Daemon` / `Local Ollie Sidecar`）。 */
  profileLabel: string;
  /** 全量项目列表。 */
  projects: readonly ProjectRecord[];
  /** 全量会话列表。 */
  threads: readonly ThreadRecord[];
  /** 当前激活的会话 ID。 */
  activeThreadId: string | null;
  /** 按规范顺序补齐后的 5 大内置 CLI Agent 状态列表。 */
  displayedDoctorAgents: readonly DoctorAgentEntry[];
  /** 已持久化的 BYOS 账号池列表。 */
  accounts: readonly AgentAccountRecord[];
  /** 折叠侧栏回调。 */
  onCollapse: () => void;
  /** 打开 BYOS 账号池管理弹窗。 */
  onOpenAccounts: () => void;
  /** 打开守护进程 Profile 与 Sidecar 日志弹窗。 */
  onOpenDaemonProfiles: () => void;
  /** 选中并切换会话回调。 */
  onSelectThread: (threadId: string) => void;
  /** 创建会话回调（`projectId === null` 表示 Scratch 草稿会话）。 */
  onCreateThread: (projectId: string | null) => void;
  /** 提交会话重命名 RPC。 */
  onRenameThread: (thread: ThreadRecord, nextTitle: string) => Promise<boolean>;
  /** 提交会话删除 RPC（若会话正在运行则由调用方自动携带 `force: true`）。 */
  onDeleteThread: (thread: ThreadRecord) => Promise<boolean>;
  /** 打开新建/绑定本地项目弹窗。 */
  onOpenCreateProject: () => void;
  /** 打开指定项目的设置与危险区删除弹窗。 */
  onOpenProjectSettings: (projectId: string) => void;
  /** 打开全局全文搜索弹窗（Cmd/Ctrl + K）。 */
  onOpenGlobalSearch?: () => void;
  /** 打开自定义本地 ACP / Stdio Agent 注册弹窗。 */
  onOpenCustomAgents?: () => void;
}

export function WorkbenchSidebar({
  collapsed,
  connState,
  profileLabel,
  projects,
  threads,
  activeThreadId,
  displayedDoctorAgents,
  accounts,
  onCollapse,
  onOpenAccounts,
  onOpenDaemonProfiles,
  onSelectThread,
  onCreateThread,
  onRenameThread,
  onDeleteThread,
  onOpenCreateProject,
  onOpenProjectSettings,
  onOpenGlobalSearch,
  onOpenCustomAgents,
}: WorkbenchSidebarProps) {
  const { t } = useI18n();
  const [sidebarQuery, setSidebarQuery] = useState("");
  const [showAgentStatusDrawer, setShowAgentStatusDrawer] = useState(false);

  // 会话行内重命名与二次确认删除状态仅影响侧栏交互，内聚在侧栏内部管理
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [savingRename, setSavingRename] = useState(false);
  const [confirmDeleteThreadId, setConfirmDeleteThreadId] = useState<string | null>(null);
  const [deletingThreadId, setDeletingThreadId] = useState<string | null>(null);

  const readyAgentsCount = displayedDoctorAgents.filter((a) => a.installed).length;
  const activeCooldownCount = useMemo(() => {
    const nowMs = Date.now();
    return accounts.filter(
      (acc) =>
        acc.status === "cooldown" &&
        acc.cooldownUntil &&
        Date.parse(acc.cooldownUntil) > nowMs,
    ).length;
  }, [accounts]);
  const normalizedQuery = sidebarQuery.trim().toLowerCase();

  // 按父会话聚合委托子会话（用于树状缩进渲染）
  const childThreadsByParent = useMemo(() => {
    const map = new Map<string, ThreadRecord[]>();
    for (const t of threads) {
      if (!t.parentThreadId) continue;
      const list = map.get(t.parentThreadId) ?? [];
      list.push(t);
      map.set(t.parentThreadId, list);
    }
    return map;
  }, [threads]);

  // Scratch 会话过滤：仅展示未绑定项目的顶层会话（子会话挂在父会话下方）
  const scratchThreads = useMemo(() => {
    const list = threads.filter((t) => !t.projectId && !t.parentThreadId);
    if (!normalizedQuery) return list;
    return list.filter(
      (t) =>
        t.title.toLowerCase().includes(normalizedQuery) ||
        t.preferredAgent.toLowerCase().includes(normalizedQuery),
    );
  }, [threads, normalizedQuery]);

  // 项目树过滤：匹配项目名/路径时展示项目下全部顶层会话，否则仅保留命中关键词的会话
  const projectGroups = useMemo<ProjectThreadGroup[]>(() => {
    return projects
      .map((project) => {
        const allProjectThreads = threads.filter(
          (t) => t.projectId === project.projectId && !t.parentThreadId,
        );
        if (!normalizedQuery) {
          return { project, threads: allProjectThreads };
        }
        const projectMatches =
          project.name.toLowerCase().includes(normalizedQuery) ||
          project.repoRootPath.toLowerCase().includes(normalizedQuery);
        const matchingThreads = allProjectThreads.filter(
          (t) =>
            t.title.toLowerCase().includes(normalizedQuery) ||
            t.preferredAgent.toLowerCase().includes(normalizedQuery),
        );
        if (!projectMatches && matchingThreads.length === 0) return null;
        return {
          project,
          threads: projectMatches ? allProjectThreads : matchingThreads,
        };
      })
      .filter((g): g is ProjectThreadGroup => g !== null);
  }, [projects, threads, normalizedQuery]);

  const handleStartRename = (thread: ThreadRecord) => {
    setConfirmDeleteThreadId(null);
    setRenamingThreadId(thread.threadId);
    setRenameDraft(thread.title);
  };

  const handleCancelRename = () => {
    setRenamingThreadId(null);
    setRenameDraft("");
  };

  const handleCommitRename = async (thread: ThreadRecord) => {
    const nextTitle = renameDraft.trim();
    if (!nextTitle || nextTitle === thread.title) {
      handleCancelRename();
      return;
    }
    setSavingRename(true);
    try {
      const ok = await onRenameThread(thread, nextTitle);
      if (ok) {
        setRenamingThreadId(null);
        setRenameDraft("");
      }
    } finally {
      setSavingRename(false);
    }
  };

  const handleConfirmDelete = async (thread: ThreadRecord) => {
    setDeletingThreadId(thread.threadId);
    try {
      const ok = await onDeleteThread(thread);
      if (ok) {
        setConfirmDeleteThreadId(null);
        if (renamingThreadId === thread.threadId) {
          setRenamingThreadId(null);
          setRenameDraft("");
        }
      }
    } finally {
      setDeletingThreadId((curr) => (curr === thread.threadId ? null : curr));
    }
  };

  /** 渲染单条会话行（含递归渲染缩进的委托子任务树）。 */
  const renderThreadRow = (th: ThreadRecord, depth = 0) => {
    const isActive = th.threadId === activeThreadId;
    const isRenaming = renamingThreadId === th.threadId;
    const isConfirmingDelete = confirmDeleteThreadId === th.threadId;
    const isDeleting = deletingThreadId === th.threadId;
    const agentDisplay = getAgentDisplayName(displayedDoctorAgents, th.preferredAgent);
    const children = childThreadsByParent.get(th.threadId) ?? [];

    if (isRenaming) {
      return (
        <div key={th.threadId} className={`thread-row is-editing ${isActive ? "active" : ""}`}>
          <AgentAvatar agentId={th.preferredAgent} size="xs" title={agentDisplay} />
          <form
            className="thread-rename-form"
            onSubmit={(event) => {
              event.preventDefault();
              void handleCommitRename(th);
            }}
          >
            <input
              type="text"
              className="thread-rename-input"
              value={renameDraft}
              disabled={savingRename}
              autoFocus
              aria-label={t("sidebar.renameAria")}
              onChange={(event) => setRenameDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  handleCancelRename();
                }
              }}
            />
            <button
              type="submit"
              className="thread-action-btn is-confirm"
              disabled={savingRename || !renameDraft.trim()}
              title={t("sidebar.saveTitle")}
              aria-label={t("sidebar.saveTitle")}
            >
              <CheckIcon size={12} />
            </button>
            <button
              type="button"
              className="thread-action-btn"
              disabled={savingRename}
              title={t("sidebar.cancelRename")}
              aria-label={t("sidebar.cancelRename")}
              onClick={handleCancelRename}
            >
              <XIcon size={12} />
            </button>
          </form>
        </div>
      );
    }

    if (isConfirmingDelete) {
      return (
        <div
          key={th.threadId}
          className={`thread-row is-confirming-delete ${isActive ? "active" : ""}`}
        >
          <div className="thread-delete-confirm" role="alert">
            <span className="thread-delete-label" title={th.title}>
              {t("sidebar.deleteConfirm", { title: th.title })}
            </span>
            <div className="thread-delete-actions">
              <button
                type="button"
                className="thread-delete-btn is-danger"
                disabled={isDeleting}
                onClick={() => void handleConfirmDelete(th)}
              >
                {isDeleting ? "…" : t("common.delete")}
              </button>
              <button
                type="button"
                className="thread-delete-btn"
                disabled={isDeleting}
                onClick={() => setConfirmDeleteThreadId(null)}
              >
                {t("common.cancel")}
              </button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div key={th.threadId} className={depth > 0 ? "thread-child-branch" : undefined}>
        <div
          className={`thread-row ${isActive ? "active" : ""} ${depth > 0 ? "is-child-thread" : ""}`}
          style={depth > 0 ? { paddingLeft: `${Math.min(depth, 2) * 14 + 8}px` } : undefined}
        >
          <button
            type="button"
            className="thread-row-main"
            onClick={() => {
              setConfirmDeleteThreadId(null);
              onSelectThread(th.threadId);
            }}
          >
            {depth > 0 && <span className="thread-child-glyph" aria-hidden="true">↳</span>}
            <AgentAvatar agentId={th.preferredAgent} size="xs" title={agentDisplay} />
            <span className="thread-row-body">
              <span className="thread-row-title">
                {th.runningTurnId && <span className="running-pulse" />}
                <span>{th.title}</span>
              </span>
              <span className="thread-row-meta">{agentDisplay}</span>
            </span>
          </button>

          <div className="thread-row-actions">
            <button
              type="button"
              className="thread-action-btn"
              title={t("sidebar.renameTitle", { title: th.title })}
              aria-label={t("sidebar.renameTitle", { title: th.title })}
              onClick={(event) => {
                event.stopPropagation();
                handleStartRename(th);
              }}
            >
              <PencilIcon size={12} />
            </button>
            <button
              type="button"
              className="thread-action-btn is-danger"
              title={t("sidebar.deleteTitle", { title: th.title })}
              aria-label={t("sidebar.deleteTitle", { title: th.title })}
              onClick={(event) => {
                event.stopPropagation();
                setRenamingThreadId(null);
                setConfirmDeleteThreadId(th.threadId);
              }}
            >
              <Trash2Icon size={12} />
            </button>
          </div>
        </div>
        {children.map((child) => renderThreadRow(child, depth + 1))}
      </div>
    );
  };

  return (
    <aside className="ollie-sidebar" aria-hidden={collapsed || undefined}>
      <div className="sidebar-brand">
        <div className="brand-identity">
          <img className="brand-symbol-image" src="/icon-192.png" alt="Ollie" />
          <div className="brand-title">
            <span>Ollie</span>
            <span
              className={`status-dot ${connState}`}
              title={`${connState === "connected" ? t("sidebar.connected") : connState} · ${profileLabel}`}
            />
          </div>
        </div>
        <button
          type="button"
          className="btn btn-icon"
          onClick={onCollapse}
          title={t("sidebar.collapse")}
          aria-label={t("sidebar.collapse")}
        >
          <PanelLeftIcon size={16} />
        </button>
      </div>

      <div className="sidebar-top-controls">
        <button
          type="button"
          className="sidebar-new-chat-btn"
          onClick={() => onCreateThread(null)}
          title={t("sidebar.newChatTitle")}
        >
          <span className="sidebar-new-chat-label">
            <PlusIcon size={15} />
            <span>{t("sidebar.newChat")}</span>
          </span>
          <kbd className="kbd-hint">⌘N</kbd>
        </button>

        <div className="sidebar-search-wrap">
          <SearchIcon size={14} className="sidebar-search-icon" />
          <input
            type="text"
            className="sidebar-search-input"
            placeholder={t("sidebar.searchPlaceholder")}
            value={sidebarQuery}
            onChange={(e) => setSidebarQuery(e.target.value)}
            aria-label={t("sidebar.searchAria")}
          />
          {sidebarQuery ? (
            <button
              type="button"
              className="sidebar-search-clear"
              onClick={() => setSidebarQuery("")}
              aria-label={t("sidebar.clearSearch")}
            >
              <XIcon size={12} />
            </button>
          ) : onOpenGlobalSearch ? (
            <button
              type="button"
              className="sidebar-search-kbd-btn"
              title={t("sidebar.globalSearchTitle")}
              aria-label={t("sidebar.globalSearchAria")}
              onClick={onOpenGlobalSearch}
            >
              <kbd className="kbd-hint">⌘K</kbd>
            </button>
          ) : null}
        </div>
      </div>

      <nav className="sidebar-tree" aria-label="Workspace navigation">
        {/* Scratch 草稿会话区 */}
        <div className="nav-section">
          <div className="section-header">
            <span className="section-header-title">
              <MessageSquareIcon size={13} />
              <span>{t("sidebar.scratchChats")}</span>
              <span className="section-count">{scratchThreads.length}</span>
            </span>
          </div>
          <div className="item-list">
            {scratchThreads.length === 0 ? (
              <div className="list-empty-hint">
                {normalizedQuery ? t("sidebar.noMatchingScratch") : t("sidebar.noScratchYet")}
              </div>
            ) : (
              scratchThreads.map((th) => renderThreadRow(th, 0))
            )}
          </div>
        </div>

        {/* 本地 Git 项目与嵌套会话树 */}
        <div className="nav-section">
          <div className="section-header">
            <span className="section-header-title">
              <FolderGitIcon size={13} />
              <span>{t("sidebar.projects")}</span>
              <span className="section-count">{projects.length}</span>
            </span>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={onOpenCreateProject}
              title={t("sidebar.bindRepoTitle")}
            >
              <PlusIcon size={13} />
              <span>{t("sidebar.addProject")}</span>
            </button>
          </div>

          {projects.length === 0 ? (
            <button
              type="button"
              className="empty-projects-cta"
              onClick={onOpenCreateProject}
            >
              <FolderGitIcon size={16} />
              <span>{t("sidebar.bindRepoCta")}</span>
            </button>
          ) : projectGroups.length === 0 ? (
            <div className="list-empty-hint">{t("sidebar.noMatchingProjects")}</div>
          ) : (
            <div className="item-list">
              {projectGroups.map(({ project, threads: projThreads }) => (
                <div key={project.projectId} className="project-group">
                  <div className="project-group-header" title={project.repoRootPath}>
                    <span className="project-group-identity">
                      <FolderGitIcon size={14} />
                      <span className="project-group-name">{project.name}</span>
                    </span>
                    <div className="project-group-actions">
                      <button
                        type="button"
                        className="btn btn-icon project-header-action-btn"
                        onClick={() => onOpenProjectSettings(project.projectId)}
                        title={t("sidebar.projectSettings", { name: project.name })}
                        aria-label={t("sidebar.projectSettings", { name: project.name })}
                      >
                        <SettingsIcon size={13} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-icon project-header-action-btn"
                        onClick={() => onCreateThread(project.projectId)}
                        title={t("sidebar.newThreadInProject", { name: project.name })}
                        aria-label={t("sidebar.newThreadInProject", { name: project.name })}
                      >
                        <PlusIcon size={14} />
                      </button>
                    </div>
                  </div>

                  {projThreads.length > 0 && (
                    <div className="project-thread-list">
                      {projThreads.map((th) => renderThreadRow(th, 0))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </nav>

      {/* 侧栏底部守护进程与 5 大 CLI Agent 就绪状态抽屉 */}
      <div className="sidebar-footer">
        {showAgentStatusDrawer && (
          <div className="sidebar-agents-drawer" role="region" aria-label={t("sidebar.cliAgents")}>
            <div className="sidebar-agents-drawer-title">
              <span>{t("sidebar.cliAgents")}</span>
              <span>
                {t("sidebar.agentsReady", {
                  ready: readyAgentsCount,
                  total: displayedDoctorAgents.length,
                })}
              </span>
            </div>
            {displayedDoctorAgents.map((agent) => (
              <div key={agent.agentId} className="doctor-row">
                <span className="doctor-agent-name">
                  <AgentAvatar agentId={agent.agentId} size="xs" />
                  <span>{agent.displayName}</span>
                </span>
                <span className={`badge ${agent.installed ? "success" : "muted"}`}>
                  <i />
                  {agent.installed ? t("common.ready") : t("common.missing")}
                </span>
              </div>
            ))}
            {onOpenCustomAgents && (
              <button
                type="button"
                className="btn btn-ghost sidebar-custom-agent-btn"
                onClick={onOpenCustomAgents}
              >
                <PlusIcon size={12} />
                <span>{t("sidebar.manageCustomAgents")}</span>
              </button>
            )}
          </div>
        )}

        <div className="sidebar-footer-stack">
          <button
            type="button"
            className="sidebar-accounts-btn"
            onClick={onOpenAccounts}
            title={t("sidebar.byosAccountsTitle")}
          >
            <span className="sidebar-accounts-left">
              <KeyRoundIcon size={13} />
              <span>{t("sidebar.byosAccounts")}</span>
            </span>
            <span
              className={`sidebar-accounts-badge ${activeCooldownCount > 0 ? "has-cooldown" : ""}`}
            >
              {activeCooldownCount > 0
                ? t("sidebar.cooldownCount", { count: activeCooldownCount })
                : `${accounts.length}`}
            </span>
          </button>

          <div className="sidebar-status-row">
            <button
              type="button"
              className="sidebar-status-trigger"
              title={t("sidebar.daemonStatusTitle")}
              onClick={onOpenDaemonProfiles}
            >
              <span className="sidebar-status-left">
                <span className={`status-dot ${connState}`} />
                <span className="sidebar-status-label">{profileLabel}</span>
              </span>
              <span className="sidebar-status-right">
                <span>
                  {t("sidebar.agentsCount", {
                    ready: readyAgentsCount,
                    total: displayedDoctorAgents.length,
                  })}
                </span>
              </span>
            </button>
            <button
              type="button"
              className="btn btn-icon sidebar-drawer-toggle"
              aria-expanded={showAgentStatusDrawer}
              title={t("sidebar.toggleAgentsDrawer")}
              onClick={() => setShowAgentStatusDrawer((v) => !v)}
            >
              {showAgentStatusDrawer ? <ChevronDownIcon size={13} /> : <ChevronUpIcon size={13} />}
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}
