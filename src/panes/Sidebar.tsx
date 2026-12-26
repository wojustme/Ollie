import React, { useMemo, useRef, useState } from "react";
import {
  Plus,
  FolderPlus,
  MessageSquare,
  ChevronDown,
  ChevronRight,
  Settings2,
  Pin,
  Archive,
  ArchiveRestore,
  Trash2,
  Search,
  Command,
  Bot,
  SlidersHorizontal,
  Server,
} from "lucide-react";
import { formatRelativeTime, formatTokens, useI18n } from "../i18n";
import { storeActions, useStoreSelector } from "../ipc/store";
import { sshLabel } from "../ipc/ssh";
import type { ThreadRecord } from "../ipc/types";
import { AgentIcon } from "../components/AgentBadge";
import { getAgentMeta } from "../utils/agents";

const sidebarWidth = (width: number) => Math.max(220, Math.min(420, Math.round(width)));

export const Sidebar: React.FC = () => {
  const { t, locale } = useI18n();
  const projects = useStoreSelector((s) => s.projects);
  const connectedSsh = useStoreSelector((s) => s.connectedSsh);
  const threads = useStoreSelector((s) => s.threads);
  const activeThreadId = useStoreSelector((s) => s.activeThreadId);
  const draftThread = useStoreSelector((s) => s.draftThread);
  const pendingApprovals = useStoreSelector((s) => s.pendingApprovals);
  const pendingQuestions = useStoreSelector((s) => s.pendingQuestions);
  const preparingThreads = useStoreSelector((s) => s.preparingThreads);
  const savedWidth = useStoreSelector((s) => s.settings.sidebarWidth);
  const isPreviewMode = useStoreSelector((s) => s.isPreviewMode);
  const activeTab = useStoreSelector((s) => s.activeTab);
  const doctorItems = useStoreSelector((s) => s.doctorItems);
  const readyAgentsCount = useMemo(
    () => doctorItems.filter((d) => d.installed).length,
    [doctorItems]
  );

  const width = sidebarWidth(savedWidth || 280);
  const sidebar = useRef<HTMLElement>(null);
  const drag = useRef<{ pointerId: number; offset: number } | null>(null);
  const [directCollapsed, setDirectCollapsed] = useState(false);
  const [collapsedProjects, setCollapsedProjects] = useState<
    Record<string, boolean>
  >({});
  const [showArchived, setShowArchived] = useState(false);

  const pendingCountByThread = useMemo(() => {
    const map: Record<string, number> = {};
    for (const a of pendingApprovals) {
      map[a.threadId] = (map[a.threadId] ?? 0) + 1;
    }
    for (const q of pendingQuestions) {
      map[q.threadId] = (map[q.threadId] ?? 0) + 1;
    }
    return map;
  }, [pendingApprovals, pendingQuestions]);

  const { directThreads, activeByProject, archivedThreads } = useMemo(() => {
    const direct: ThreadRecord[] = [];
    const byProj: Record<string, ThreadRecord[]> = {};
    const archived: ThreadRecord[] = [];
    for (const th of threads) {
      if (th.archived) {
        archived.push(th);
      } else if (th.projectId === null) {
        direct.push(th);
      } else {
        const list = byProj[th.projectId] ?? [];
        list.push(th);
        byProj[th.projectId] = list;
      }
    }
    const sortThreads = (a: ThreadRecord, b: ThreadRecord) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    };
    direct.sort(sortThreads);
    for (const key of Object.keys(byProj)) {
      byProj[key]!.sort(sortThreads);
    }
    archived.sort(sortThreads);
    return { directThreads: direct, activeByProject: byProj, archivedThreads: archived };
  }, [threads]);

  const handlePointerDown = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (drag.current || ev.button !== 0 || !ev.isPrimary) return;
    ev.preventDefault();
    ev.currentTarget.setPointerCapture(ev.pointerId);
    drag.current = { pointerId: ev.pointerId, offset: width - ev.clientX };
  };

  // Resize the pane directly without rendering the whole thread list on every
  // pointer move. The release position is authoritative, even on a quick drag.
  const resize = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== ev.pointerId || !sidebar.current) return;
    const next = sidebarWidth(ev.clientX + drag.current.offset);
    sidebar.current.style.width = `${next}px`;
    if (ev.type === "pointerup") {
      drag.current = null;
      if (next !== width) void storeActions.updateSettings({ sidebarWidth: next });
    }
  };

  const cancelResize = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== ev.pointerId) return;
    drag.current = null;
    if (sidebar.current) sidebar.current.style.width = `${width}px`;
  };

  const handleCreateDirectChat = () => {
    setDirectCollapsed(false);
    storeActions.startDraftThread(null);
  };

  const handleCreateProjectThread = (projectId: string) => {
    setCollapsedProjects((prev) =>
      prev[projectId] ? { ...prev, [projectId]: false } : prev
    );
    storeActions.startDraftThread(projectId);
  };

  const isDirectDraftActive = !!draftThread && draftThread.projectId === null;

  const renderThreadRow = (thread: ThreadRecord) => {
    const isActive = thread.threadId === activeThreadId;
    const gateCount = pendingCountByThread[thread.threadId] ?? 0;
    const totalTokens = thread.totalInputTokens + thread.totalOutputTokens;
    const preparing = preparingThreads[thread.threadId];

    return (
      <div
        key={thread.threadId}
        className={`thread-item${isActive ? " active" : ""}`}
        onClick={() => storeActions.selectThread(thread.threadId, { tab: "chat" })}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            storeActions.selectThread(thread.threadId, { tab: "chat" });
          }
        }}
      >
        <div style={{ paddingTop: 2 }}>
          <AgentIcon agentId={thread.activeAgentId} size="sm" />
        </div>

        <div className="thread-item-main">
          <div className="thread-item-title-row">
            {thread.status === "running" && (
              <span className="status-dot running" title={t("runningLabel")} />
            )}
            {preparing && thread.status !== "running" && (
              <span
                className="status-dot awaiting"
                title={preparing.kind === "review"
                  ? t("reviewQueued", { agent: getAgentMeta(preparing.agentId).name, seq: preparing.turnSeq })
                  : t("preparingTurn")}
              />
            )}
            {(gateCount > 0 ||
              thread.status === "awaiting_approval" ||
              thread.status === "awaiting_question") && (
              <span className="status-dot awaiting" title={t("tabApprovals")} />
            )}
            {thread.status === "error" && <span className="status-dot error" />}
            <span className="thread-item-title" title={thread.title}>{thread.title}</span>
            {thread.pinned && (
              <Pin
                size={11}
                style={{ color: "var(--accent)", flexShrink: 0 }}
              />
            )}
          </div>

          <div className="thread-item-meta">
            <span>{formatRelativeTime(thread.updatedAt, locale)}</span>
            {totalTokens > 0 && (
              <span className="mono">{formatTokens(totalTokens)} tok</span>
            )}
            {gateCount > 0 && (
              <span className="badge badge-warn" style={{ padding: "0 5px", fontSize: 10 }}>
                {gateCount}
              </span>
            )}
          </div>
        </div>

        <div
          className="thread-item-actions"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title={thread.pinned ? t("unpinThread") : t("pinThread")}
            onClick={() =>
              void storeActions.updateThread({
                threadId: thread.threadId,
                pinned: !thread.pinned,
              })
            }
          >
            <Pin size={12} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title={thread.archived ? t("unarchiveThread") : t("archiveThread")}
            onClick={() =>
              void storeActions.updateThread({
                threadId: thread.threadId,
                archived: !thread.archived,
              })
            }
          >
            {thread.archived ? (
              <ArchiveRestore size={12} />
            ) : (
              <Archive size={12} />
            )}
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title={t("deleteThread")}
            onClick={() => {
              if (projects.find((p) => p.projectId === thread.projectId)?.ssh) {
                storeActions.openModal({ type: "ssh-delete-thread", threadId: thread.threadId });
              } else void storeActions.deleteThread(thread.threadId);
            }}
          >
            <Trash2 size={12} />
          </button>
        </div>
      </div>
    );
  };

  return (
    <aside ref={sidebar} className="sidebar" style={{ width }}>
      <div className="sidebar-top">
        <div className="sidebar-brand-row">
          <div className="brand-mark">
            <span className="brand-emblem">O</span>
            <span>{t("appTitle")}</span>
          </div>
          {isPreviewMode && (
            <span className="badge badge-accent">{t("previewMode")}</span>
          )}
        </div>

        <div className="sidebar-actions-row">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={handleCreateDirectChat}
            title={`${t("newChat")} (${t("directChat")})`}
          >
            <Plus size={14} />
            <span>{t("newChat")}</span>
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => storeActions.openModal("project", null)}
            title={t("newProject")}
          >
            <FolderPlus size={14} />
          </button>
        </div>
      </div>

      <div className="sidebar-scroll">
        <div className="project-group direct-chats-group">
          <div className={`project-header${isDirectDraftActive ? " is-draft-target" : ""}`}>
            <button
              type="button"
              className="project-toggle"
              onClick={() => setDirectCollapsed((v) => !v)}
            >
              {directCollapsed ? (
                <ChevronRight size={13} />
              ) : (
                <ChevronDown size={13} />
              )}
              <MessageSquare
                size={12}
                style={{ color: "var(--accent)", flexShrink: 0 }}
              />
              <span className="project-name-text">{t("directChats")}</span>
              {directThreads.length > 0 && (
                <span className="sidebar-section-count">
                  {directThreads.length}
                </span>
              )}
            </button>
            <div className="project-header-actions">
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title={t("newDirectChat")}
                onClick={handleCreateDirectChat}
              >
                <Plus size={12} />
              </button>
            </div>
          </div>

          {!directCollapsed && (
            <div className="thread-list">
              {directThreads.length === 0 ? (
                <div className="sidebar-empty-hint">{t("noDirectChats")}</div>
              ) : (
                directThreads.map(renderThreadRow)
              )}
            </div>
          )}
        </div>

        <div className="sidebar-section-divider" />

        {projects.length === 0 ? (
          <div className="sidebar-projects-empty">
            <div className="sidebar-projects-empty-title">{t("noProjects")}</div>
            <div className="sidebar-projects-empty-hint">
              {t("noProjectsCompactHint")}
            </div>
            <button
              type="button"
              className="btn btn-sm"
              style={{ marginTop: 8 }}
              onClick={() => storeActions.openModal("project", null)}
            >
              <FolderPlus size={13} />
              <span>{t("newProject")}</span>
            </button>
          </div>
        ) : (
          projects.map((proj) => {
            const collapsed = !!collapsedProjects[proj.projectId];
            const list = activeByProject[proj.projectId] ?? [];
            const isProjectDraftActive = draftThread?.projectId === proj.projectId;
            return (
              <div key={proj.projectId} className="project-group">
                <div className={`project-header${isProjectDraftActive ? " is-draft-target" : ""}`}>
                  <button
                    type="button"
                    className="project-toggle"
                    onClick={() =>
                      setCollapsedProjects((prev) => ({
                        ...prev,
                        [proj.projectId]: !prev[proj.projectId],
                      }))
                    }
                  >
                    {collapsed ? (
                      <ChevronRight size={13} />
                    ) : (
                      <ChevronDown size={13} />
                    )}
                    <span className="project-name-text">{proj.name}</span>
                    {proj.ssh && (
                      <span className={connectedSsh.has(proj.ssh.identity) ? "ssh-tag" : "ssh-tag offline"}
                        title={proj.ssh.address + " · " + proj.repoRootPath}>
                        <Server size={11} />
                        <bdi>{sshLabel(proj.ssh.target)}</bdi>
                      </span>
                    )}
                  </button>
                  <div className="project-header-actions">
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      title={t("newThread")}
                      onClick={() => handleCreateProjectThread(proj.projectId)}
                    >
                      <Plus size={12} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      title={t("projectSettings")}
                      onClick={() =>
                        storeActions.openModal("project", proj.projectId)
                      }
                    >
                      <Settings2 size={12} />
                    </button>
                  </div>
                </div>

                {!collapsed && (
                  <div className="thread-list">
                    {list.length === 0 ? (
                      <div className="sidebar-empty-hint">
                        {t("noThreadsInProject")}
                      </div>
                    ) : (
                      list.map(renderThreadRow)
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}

        {archivedThreads.length > 0 && (
          <div>
            <button
              type="button"
              className="sidebar-archived-toggle"
              onClick={() => setShowArchived((v) => !v)}
            >
              <span>
                {t("archivedThreads")} ({archivedThreads.length})
              </span>
              {showArchived ? (
                <ChevronDown size={13} />
              ) : (
                <ChevronRight size={13} />
              )}
            </button>
            {showArchived && (
              <div className="thread-list">
                {archivedThreads.map(renderThreadRow)}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Prominent Agent Management Nav Entry */}
      <div className="sidebar-nav-section">
        <button
          type="button"
          className={`sidebar-nav-btn${activeTab === "agents" ? " active" : ""}`}
          onClick={() => storeActions.setActiveTab("agents")}
        >
          <span className="sidebar-nav-btn-left">
            <Bot size={15} />
            <span>{t("agentsManageTitle")}</span>
          </span>
          {doctorItems.length > 0 && (
            <span
              className={`badge ${
                readyAgentsCount === 0 ? "badge-danger" : "badge-ok"
              }`}
              style={{ fontSize: 10.5, padding: "1px 6px" }}
            >
              {readyAgentsCount}/{doctorItems.length}
            </span>
          )}
        </button>
      </div>

      <div className="sidebar-bottom">
        <div className="sidebar-bottom-group">
          <button
            type="button"
            className="icon-btn"
            title={`${t("search")} (⌘/Ctrl+Shift+F)`}
            onClick={() => storeActions.openModal("search")}
          >
            <Search size={15} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title={`${t("commandPalette")} (⌘/Ctrl+K)`}
            onClick={() => storeActions.openModal("command")}
          >
            <Command size={15} />
          </button>
        </div>

        <div className="sidebar-bottom-group">
          <button
            type="button"
            className="icon-btn"
            title={t("settings")}
            onClick={() => storeActions.openModal("settings")}
          >
            <SlidersHorizontal size={15} />
          </button>
        </div>
      </div>

      <div
        className="sidebar-resizer"
        onPointerDown={handlePointerDown}
        onPointerMove={resize}
        onPointerUp={resize}
        onPointerCancel={cancelResize}
        onLostPointerCapture={cancelResize}
      />
    </aside>
  );
};
