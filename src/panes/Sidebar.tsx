import React, { useMemo, useRef, useState } from "react";
import {
  Plus,
  FolderPlus,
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
} from "lucide-react";
import { formatRelativeTime, formatTokens, useI18n } from "../i18n";
import { storeActions, useStoreSelector } from "../ipc/store";
import type { ThreadRecord } from "../ipc/types";
import { AgentIcon } from "../components/AgentBadge";

export const Sidebar: React.FC = () => {
  const { t, locale } = useI18n();
  const projects = useStoreSelector((s) => s.projects);
  const threads = useStoreSelector((s) => s.threads);
  const activeThreadId = useStoreSelector((s) => s.activeThreadId);
  const pendingApprovals = useStoreSelector((s) => s.pendingApprovals);
  const pendingQuestions = useStoreSelector((s) => s.pendingQuestions);
  const savedWidth = useStoreSelector((s) => s.settings.sidebarWidth);
  const isPreviewMode = useStoreSelector((s) => s.isPreviewMode);
  const activeTab = useStoreSelector((s) => s.activeTab);
  const doctorItems = useStoreSelector((s) => s.doctorItems);
  const readyAgentsCount = useMemo(
    () => doctorItems.filter((d) => d.installed).length,
    [doctorItems]
  );

  const [width, setWidth] = useState(savedWidth || 276);
  const [dragging, setDragging] = useState(false);
  const [collapsedProjects, setCollapsedProjects] = useState<
    Record<string, boolean>
  >({});
  const [showArchived, setShowArchived] = useState(false);
  const widthRef = useRef(width);
  widthRef.current = width;

  // Keep local width synced if bootstrap loads persisted width
  React.useEffect(() => {
    if (!dragging && savedWidth && savedWidth >= 220 && savedWidth <= 440) {
      setWidth(savedWidth);
    }
  }, [savedWidth, dragging]);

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

  const { activeByProject, archivedThreads } = useMemo(() => {
    const byProj: Record<string, ThreadRecord[]> = {};
    const archived: ThreadRecord[] = [];
    for (const th of threads) {
      if (th.archived) {
        archived.push(th);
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
    for (const key of Object.keys(byProj)) {
      byProj[key]!.sort(sortThreads);
    }
    archived.sort(sortThreads);
    return { activeByProject: byProj, archivedThreads: archived };
  }, [threads]);

  const handlePointerDown = (ev: React.PointerEvent<HTMLDivElement>) => {
    ev.preventDefault();
    const target = ev.currentTarget;
    target.setPointerCapture(ev.pointerId);
    setDragging(true);
    const startX = ev.clientX;
    const startWidth = widthRef.current;

    const onMove = (moveEv: PointerEvent) => {
      const next = Math.min(
        420,
        Math.max(220, Math.round(startWidth + (moveEv.clientX - startX)))
      );
      setWidth(next);
    };

    const onUp = () => {
      setDragging(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      void storeActions.updateSettings({ sidebarWidth: widthRef.current });
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const handleCreateDefaultThread = async (projectId?: string) => {
    const targetProj =
      projectId ??
      threads.find((th) => th.threadId === activeThreadId)?.projectId ??
      projects[0]?.projectId;
    if (!targetProj) {
      storeActions.openModal("project", null);
      return;
    }
    await storeActions.createThread({ projectId: targetProj });
  };

  const renderThreadRow = (thread: ThreadRecord) => {
    const isActive = thread.threadId === activeThreadId;
    const gateCount = pendingCountByThread[thread.threadId] ?? 0;
    const totalTokens = thread.totalInputTokens + thread.totalOutputTokens;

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
            {(gateCount > 0 ||
              thread.status === "awaiting_approval" ||
              thread.status === "awaiting_question") && (
              <span className="status-dot awaiting" title={t("tabApprovals")} />
            )}
            {thread.status === "error" && <span className="status-dot error" />}
            <span className="thread-item-title">{thread.title}</span>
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
            onClick={() => void storeActions.deleteThread(thread.threadId)}
          >
            <Trash2 size={12} />
          </button>
        </div>
      </div>
    );
  };

  return (
    <aside className="sidebar" style={{ width }}>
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
            onClick={() => void handleCreateDefaultThread()}
            title={`${t("newThread")} (⌘/Ctrl+N)`}
          >
            <Plus size={14} />
            <span>{t("newThread")}</span>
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
        {projects.length === 0 ? (
          <div style={{ padding: "20px 10px", textAlign: "center", color: "var(--ink-muted)", fontSize: 12.5 }}>
            <div>{t("noProjects")}</div>
            <button
              type="button"
              className="btn btn-sm"
              style={{ marginTop: 10 }}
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
            return (
              <div key={proj.projectId} className="project-group">
                <div className="project-header">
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
                  </button>
                  <div className="project-header-actions">
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      title={t("newThread")}
                      onClick={() =>
                        void handleCreateDefaultThread(proj.projectId)
                      }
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
                      <div
                        style={{
                          padding: "5px 10px",
                          fontSize: 11.5,
                          color: "var(--ink-muted)",
                        }}
                      >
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
                readyAgentsCount === doctorItems.length
                  ? "badge-ok"
                  : "badge-warn"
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
        className={`sidebar-resizer${dragging ? " dragging" : ""}`}
        onPointerDown={handlePointerDown}
      />
    </aside>
  );
};
