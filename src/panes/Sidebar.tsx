import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Plus,
  FolderPlus,
  FolderInput,
  Clock3,
  CircleAlert,
  PauseCircle,
  Activity,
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
  ListTodo,
  Bot,
  SlidersHorizontal,
  Server,
  ShieldCheck,
  Swords,
  PanelLeftClose,
  Pencil,
  Code2,
  Copy,
  X,
  ListChecks,
  Check,
  Minus,
} from "lucide-react";
import { formatRelativeTime, useI18n } from "../i18n";
import * as cmd from "../ipc/commands";
import { pushToast, storeActions, useStoreSelector } from "../ipc/store";
import { sshLabel } from "../ipc/ssh";
import type { ThreadRecord } from "../ipc/types";
import { AgentIcon } from "../components/AgentBadge";
import { CopyThreadId } from "../components/ConversationIds";
import { pendingByThread, threadStatus } from "../tasks/threadStatus";
import { useAgentReadiness } from "./useAgentReadiness";
import {
  getBatchArchiveAction,
  getGroupSelectionState,
  pruneSelection,
  toggleGroupSelection,
  toggleThreadSelection,
  type GroupSelectionState,
} from "./sidebarSelection";

const sidebarWidth = (width: number) => Math.max(220, Math.min(420, Math.round(width)));
const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);

type SidebarStatusFilter = "all" | "running" | "pending";

interface ContextMenuState {
  thread: ThreadRecord;
  x: number;
  y: number;
}

// Subscribe to the start time only, never to streaming output.
function Elapsed({ threadId }: { threadId: string }) {
  const startedAt = useStoreSelector(s => {
    const turn = s.turnsByThread[threadId]?.at(-1);
    return turn?.status === "running" ? turn.startedAt : null;
  });
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!startedAt) return;
    let timer: number | null = null;
    const stop = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const start = () => {
      if (timer !== null || document.hidden) return;
      setNow(Date.now());
      timer = window.setInterval(() => setNow(Date.now()), 10000);
    };
    const onVisibilityChange = () => {
      if (document.hidden) stop();
      else start();
    };
    start();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [startedAt]);
  if (!startedAt) return null;
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000));
  if (!Number.isFinite(seconds)) return null;
  return <span className="mono">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</span>;
}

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
  const forkingThreads = useStoreSelector((s) => s.forkingThreads);
  const queues = useStoreSelector((s) => s.messageQueues);
  const lastMovedTarget = useStoreSelector((s) => s.lastMovedTarget);
  const pendingMoveAfterCreateProject = useStoreSelector((s) => s.pendingMoveAfterCreateProject);
  const diffStatsByThread = useStoreSelector((s) => s.diffStatsByThread);
  const diffCountByThread = useStoreSelector((s) => s.diffCountByThread);
  const savedWidth = useStoreSelector((s) => s.settings.sidebarWidth);
  const preferredIde = useStoreSelector((s) => s.settings.preferredIde);
  const collapsed = useStoreSelector((s) => s.sidebarCollapsed);
  const isPreviewMode = useStoreSelector((s) => s.isPreviewMode);
  const activeTab = useStoreSelector((s) => s.activeTab);
  const activeModal = useStoreSelector((s) => s.activeModal);
  const settingsSection = useStoreSelector((s) => s.settingsSection);
  const agentReadiness = useAgentReadiness();
  const totalPendingGates = pendingApprovals.length + pendingQuestions.length;

  const width = sidebarWidth(savedWidth || 272);
  const sidebar = useRef<HTMLElement>(null);
  const drag = useRef<{ pointerId: number; offset: number } | null>(null);
  const [directCollapsed, setDirectCollapsed] = useState(false);
  const [collapsedProjects, setCollapsedProjects] = useState<
    Record<string, boolean>
  >({});
  const [showArchived, setShowArchived] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<SidebarStatusFilter>("all");
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [batchArchiving, setBatchArchiving] = useState(false);
  const [draggingThreadId, setDraggingThreadId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const selectionAnchorRef = useRef<string | null>(null);
  const pendingBatchDeleteRef = useRef(false);
  const pendingBatchMoveSeqRef = useRef<number | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);

  const statuses = useMemo(() => {
    const approvals = pendingByThread(pendingApprovals);
    const questions = pendingByThread(pendingQuestions);
    return new Map(threads.map(thread => {
      const id = thread.threadId;
      const queue = queues[id];
      return [id, threadStatus(thread, approvals, questions, preparingThreads[id],
        !!queue?.paused && !!queue.items.length, locale === "zh-CN")];
    }));
  }, [threads, pendingApprovals, pendingQuestions, preparingThreads, queues, locale]);

  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.projectId, p])),
    [projects]
  );

  // The available actions depend on the thread and its workspace.
  useLayoutEffect(() => {
    const menu = contextMenuRef.current;
    if (!contextMenu || !menu) return;
    menu.style.left = `${Math.max(8, Math.min(contextMenu.x, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(contextMenu.y, window.innerHeight - menu.offsetHeight - 8))}px`;
  }, [contextMenu]);

  // Dismiss context menu on outside click, scroll, resize, or Escape
  useEffect(() => {
    if (!contextMenu) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (contextMenuRef.current?.contains(ev.target as Node)) return;
      setContextMenu(null);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        setContextMenu(null);
      }
    };
    const close = () => setContextMenu(null);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [contextMenu]);

  const runningCount = threads.filter(th => !th.archived && statuses.get(th.threadId)?.running).length;
  const pendingThreadCount = threads.filter(th => !th.archived && statuses.get(th.threadId)?.attention).length;

  const queryNorm = filterQuery.trim().toLowerCase();
  const isFiltering = Boolean(queryNorm) || statusFilter !== "all";

  const { directThreads, activeByProject, archivedThreads, totalMatched } = useMemo(() => {
    const direct: ThreadRecord[] = [];
    const byProj: Record<string, ThreadRecord[]> = {};
    const archived: ThreadRecord[] = [];
    let matched = 0;

    for (const th of threads) {
      const status = statuses.get(th.threadId);
      if (statusFilter === "running" && !status?.running) continue;
      if (statusFilter === "pending" && !status?.attention) continue;

      if (queryNorm) {
        const projName = th.projectId ? (projectById.get(th.projectId)?.name ?? "") : "";
        const hay = `${th.title} ${projName} ${th.worktreeBranch ?? ""}`.toLowerCase();
        if (!hay.includes(queryNorm)) continue;
      }

      if (th.archived) {
        archived.push(th);
      } else if (th.projectId === null) {
        direct.push(th);
        matched++;
      } else {
        const list = byProj[th.projectId] ?? [];
        list.push(th);
        byProj[th.projectId] = list;
        matched++;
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
    return {
      directThreads: direct,
      activeByProject: byProj,
      archivedThreads: archived,
      totalMatched: matched + archived.length,
    };
  }, [threads, statuses, statusFilter, queryNorm, projectById]);

  const existingThreadIds = useMemo(
    () => new Set(threads.map((th) => th.threadId)),
    [threads]
  );

  const effectiveSelectedIds = useMemo(
    () => pruneSelection(selectedIds, existingThreadIds),
    [selectedIds, existingThreadIds]
  );

  const visibleThreadIds = useMemo(() => {
    const ids: string[] = [];
    if (!directCollapsed || isFiltering) {
      for (const th of directThreads) ids.push(th.threadId);
    }
    for (const proj of projects) {
      const list = activeByProject[proj.projectId] ?? [];
      const collapsedProj = !isFiltering && !!collapsedProjects[proj.projectId];
      if (!collapsedProj) {
        for (const th of list) ids.push(th.threadId);
      }
    }
    if (archivedThreads.length > 0 && (showArchived || isFiltering)) {
      for (const th of archivedThreads) ids.push(th.threadId);
    }
    return ids;
  }, [
    directCollapsed,
    isFiltering,
    directThreads,
    projects,
    activeByProject,
    collapsedProjects,
    archivedThreads,
    showArchived,
  ]);

  const selectedThreads = useMemo(
    () => threads.filter((th) => effectiveSelectedIds.has(th.threadId)),
    [threads, effectiveSelectedIds]
  );

  const batchArchiveAction = useMemo(
    () => getBatchArchiveAction(selectedThreads),
    [selectedThreads]
  );

  const allVisibleState = useMemo(
    () => getGroupSelectionState(effectiveSelectedIds, visibleThreadIds),
    [effectiveSelectedIds, visibleThreadIds]
  );

  const exitSelectionMode = () => {
    setSelectionMode(false);
    setSelectedIds(new Set());
    selectionAnchorRef.current = null;
    pendingBatchDeleteRef.current = false;
    pendingBatchMoveSeqRef.current = null;
  };

  const enterSelectionMode = (initialThreadId?: string) => {
    setContextMenu(null);
    setRenamingThreadId(null);
    setSelectionMode(true);
    if (initialThreadId) {
      setSelectedIds(new Set([initialThreadId]));
      selectionAnchorRef.current = initialThreadId;
    } else {
      setSelectedIds(new Set());
      selectionAnchorRef.current = null;
    }
  };

  // Exit selection mode when all threads are removed
  useEffect(() => {
    if (selectionMode && threads.length === 0) {
      exitSelectionMode();
    }
  }, [selectionMode, threads.length]);

  // Auto-expand destination group whenever a thread is moved
  useEffect(() => {
    if (!lastMovedTarget) return;
    if (lastMovedTarget.projectId === null) {
      setDirectCollapsed(false);
    } else {
      setCollapsedProjects((prev) =>
        prev[lastMovedTarget.projectId!]
          ? { ...prev, [lastMovedTarget.projectId!]: false }
          : prev
      );
    }
  }, [lastMovedTarget]);

  // Sync or exit selection mode after batch move modal finishes
  useEffect(() => {
    if (
      pendingBatchMoveSeqRef.current === null ||
      activeModal !== null ||
      pendingMoveAfterCreateProject !== null
    ) {
      return;
    }
    const movedSeq = lastMovedTarget?.seq ?? 0;
    const startedSeq = pendingBatchMoveSeqRef.current;
    pendingBatchMoveSeqRef.current = null;
    if (movedSeq > startedSeq) {
      setSelectionMode(false);
      setSelectedIds(new Set());
      selectionAnchorRef.current = null;
    }
  }, [activeModal, pendingMoveAfterCreateProject, lastMovedTarget]);

  // Sync or exit selection mode after batch delete modal closes
  useEffect(() => {
    if (!pendingBatchDeleteRef.current || activeModal !== null) return;
    pendingBatchDeleteRef.current = false;
    if (effectiveSelectedIds.size === 0) {
      setSelectionMode(false);
      setSelectedIds(new Set());
      selectionAnchorRef.current = null;
    } else {
      setSelectedIds(new Set(effectiveSelectedIds));
    }
  }, [activeModal, effectiveSelectedIds]);

  // Escape exits selection mode when no modal or menu is open
  useEffect(() => {
    if (!selectionMode || activeModal !== null || contextMenu !== null) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      const target = ev.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      ev.preventDefault();
      setSelectionMode(false);
      setSelectedIds(new Set());
      selectionAnchorRef.current = null;
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [selectionMode, activeModal, contextMenu]);

  if (collapsed) return null;

  const handlePointerDown = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (drag.current || ev.button !== 0 || !ev.isPrimary) return;
    ev.preventDefault();
    ev.currentTarget.setPointerCapture(ev.pointerId);
    drag.current = { pointerId: ev.pointerId, offset: width - ev.clientX };
  };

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

  const requestDeleteThread = (thread: ThreadRecord) => {
    if (thread.projectId && projectById.get(thread.projectId)?.ssh) {
      storeActions.openModal({ type: "ssh-delete-thread", threadId: thread.threadId });
    } else {
      storeActions.openModal({ type: "delete-thread", threadId: thread.threadId });
    }
  };

  const startInlineRename = (thread: ThreadRecord) => {
    setRenamingThreadId(thread.threadId);
    setRenameDraft(thread.title);
  };

  const commitInlineRename = (thread: ThreadRecord) => {
    setRenamingThreadId(null);
    const trimmed = renameDraft.trim();
    if (trimmed && trimmed !== thread.title) {
      void storeActions.updateThread({
        threadId: thread.threadId,
        title: trimmed,
      });
    }
  };

  const openThreadContextMenu = (ev: React.MouseEvent, thread: ThreadRecord) => {
    if (selectionMode) return;
    ev.preventDefault();
    ev.stopPropagation();
    setContextMenu({ thread, x: ev.clientX, y: ev.clientY });
  };

  const handleToggleThread = (threadId: string, shiftKey: boolean) => {
    const { next, anchor } = toggleThreadSelection(
      effectiveSelectedIds,
      threadId,
      visibleThreadIds,
      selectionAnchorRef.current,
      shiftKey
    );
    setSelectedIds(next);
    selectionAnchorRef.current = anchor;
  };

  const handleToggleSelectAllVisible = () => {
    setSelectedIds(toggleGroupSelection(effectiveSelectedIds, visibleThreadIds));
    selectionAnchorRef.current = null;
  };

  const handleToggleGroup = (groupIds: string[]) => {
    setSelectedIds(toggleGroupSelection(effectiveSelectedIds, groupIds));
    selectionAnchorRef.current = null;
  };

  const handleBatchArchive = async () => {
    const { targetArchived, affectedIds } = batchArchiveAction;
    if (affectedIds.length === 0 || batchArchiving) return;
    setBatchArchiving(true);
    try {
      const { succeeded, failed } = await storeActions.archiveThreads(
        affectedIds,
        targetArchived
      );
      if (succeeded.length > 0) {
        if (failed.length > 0) {
          pushToast(
            t("batchArchivePartialFailed", {
              done: succeeded.length,
              failed: failed.length,
            }),
            "warn"
          );
        } else {
          pushToast(
            t(targetArchived ? "batchArchivedToast" : "batchRestoredToast", {
              count: succeeded.length,
            }),
            "info",
            {
              label: t("undo"),
              onClick: () => {
                void storeActions.archiveThreads(succeeded, !targetArchived);
              },
            }
          );
        }
      }
      if (failed.length === 0) {
        exitSelectionMode();
      } else {
        setSelectedIds(new Set(failed));
        selectionAnchorRef.current = null;
      }
    } finally {
      setBatchArchiving(false);
    }
  };

  const handleBatchMove = () => {
    if (selectedThreads.length === 0 || batchArchiving) return;
    const visibleSet = new Set(visibleThreadIds);
    const ordered = [
      ...visibleThreadIds.filter((id) => effectiveSelectedIds.has(id)),
      ...selectedThreads
        .map((th) => th.threadId)
        .filter((id) => !visibleSet.has(id)),
    ];
    pendingBatchMoveSeqRef.current = lastMovedTarget?.seq ?? 0;
    storeActions.openModal({ type: "move-threads", threadIds: ordered });
  };

  const handleBatchDelete = () => {
    if (selectedThreads.length === 0 || batchArchiving) return;
    const visibleSet = new Set(visibleThreadIds);
    const ordered = [
      ...visibleThreadIds.filter((id) => effectiveSelectedIds.has(id)),
      ...selectedThreads
        .map((th) => th.threadId)
        .filter((id) => !visibleSet.has(id)),
    ];
    pendingBatchDeleteRef.current = true;
    storeActions.openModal({ type: "delete-threads", threadIds: ordered });
  };

  const renderCheckbox = (state: GroupSelectionState) => (
    <span
      className={`sidebar-checkbox${
        state === "all" ? " checked" : state === "partial" ? " partial" : ""
      }`}
      aria-hidden
    >
      {state === "all" ? (
        <Check size={10} strokeWidth={2.8} />
      ) : state === "partial" ? (
        <Minus size={10} strokeWidth={2.8} />
      ) : null}
    </span>
  );

  const isDirectDraftActive =
    !!draftThread &&
    draftThread.projectId === null &&
    (activeTab === "chat" || activeTab === "diff");

  const isThreadBusy = (thread: ThreadRecord) =>
    Boolean(
      preparingThreads[thread.threadId] ||
      forkingThreads[thread.threadId] ||
      ["running", "awaiting_approval", "awaiting_question"].includes(thread.status)
    );

  const canDropOnTarget = (
    threadId: string | null,
    targetProjectId: string | null
  ) => {
    if (!threadId) return false;
    const th = threads.find((item) => item.threadId === threadId);
    if (!th || isThreadBusy(th)) return false;
    return th.projectId !== targetProjectId || th.archived;
  };

  const bindDropTarget = (targetKey: string, targetProjectId: string | null) => ({
    onDragOver: (ev: React.DragEvent) => {
      if (!canDropOnTarget(draggingThreadId, targetProjectId)) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "move";
      if (dropTarget !== targetKey) setDropTarget(targetKey);
    },
    onDragLeave: (ev: React.DragEvent) => {
      if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) {
        setDropTarget((cur) => (cur === targetKey ? null : cur));
      }
    },
    onDrop: (ev: React.DragEvent) => {
      ev.preventDefault();
      const draggedId =
        draggingThreadId || ev.dataTransfer.getData("application/x-ollie-thread");
      setDraggingThreadId(null);
      setDropTarget(null);
      if (!canDropOnTarget(draggedId, targetProjectId)) return;
      storeActions.openModal({
        type: "move-threads",
        threadIds: [draggedId],
        preselectProjectId: targetProjectId,
      });
    },
  });

  const renderThreadRow = (thread: ThreadRecord) => {
    const isActive =
      !selectionMode &&
      thread.threadId === activeThreadId &&
      (activeTab === "chat" || activeTab === "diff");
    const isSelected = selectionMode && effectiveSelectedIds.has(thread.threadId);
    const status = statuses.get(thread.threadId)!;
    const StatusIcon = status.kind === "waiting" ? ShieldCheck : status.kind === "error" ? CircleAlert
      : status.kind === "paused" ? PauseCircle : status.kind === "preparing" ? Clock3 : Activity;
    const diffCount =
      thread.projectId !== null ? (diffCountByThread[thread.threadId] ?? 0) : 0;
    const stats = diffStatsByThread[thread.threadId];
    const isRenaming = !selectionMode && renamingThreadId === thread.threadId;
    const canDrag = !selectionMode && !isRenaming && !isThreadBusy(thread);

    return (
      <div
        key={thread.threadId}
        draggable={canDrag}
        className={`thread-item${isActive ? " active" : ""}${selectionMode ? " selectable" : ""}${isSelected ? " selected" : ""}${draggingThreadId === thread.threadId ? " is-dragging" : ""}`}
        onDragStart={(ev) => {
          if (!canDrag) {
            ev.preventDefault();
            return;
          }
          ev.dataTransfer.effectAllowed = "move";
          ev.dataTransfer.setData("application/x-ollie-thread", thread.threadId);
          ev.dataTransfer.setData("text/plain", thread.threadId);
          setDraggingThreadId(thread.threadId);
        }}
        onDragEnd={() => {
          setDraggingThreadId(null);
          setDropTarget(null);
        }}
        onClick={(ev) => {
          if (selectionMode) {
            handleToggleThread(thread.threadId, ev.shiftKey);
            return;
          }
          if (!isRenaming) storeActions.selectThread(thread.threadId, { tab: "chat" });
        }}
        onContextMenu={(ev) => openThreadContextMenu(ev, thread)}
        role={selectionMode ? "checkbox" : "button"}
        aria-checked={selectionMode ? isSelected : undefined}
        tabIndex={0}
        onKeyDown={(e) => {
          if (isRenaming) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            if (selectionMode) {
              handleToggleThread(thread.threadId, e.shiftKey);
            } else {
              storeActions.selectThread(thread.threadId, { tab: "chat" });
            }
          }
        }}
      >
        {selectionMode && (
          <div className="thread-item-checkbox-wrap">
            {renderCheckbox(isSelected ? "all" : "none")}
          </div>
        )}
        <div style={{ paddingTop: 2 }}>
          <AgentIcon agentId={thread.activeAgentId} size="sm" />
        </div>

        <div className="thread-item-main">
          <div className="thread-item-title-row">
            {isRenaming ? (
              <input
                type="text"
                className="input thread-inline-rename"
                value={renameDraft}
                autoFocus
                onClick={(ev) => ev.stopPropagation()}
                onChange={(ev) => setRenameDraft(ev.target.value)}
                onBlur={() => commitInlineRename(thread)}
                onKeyDown={(ev) => {
                  ev.stopPropagation();
                  if (ev.key === "Enter") commitInlineRename(thread);
                  if (ev.key === "Escape") setRenamingThreadId(null);
                }}
              />
            ) : (
              <span className="thread-item-title" title={thread.title}>
                {thread.title}
              </span>
            )}
            {thread.pinned && !isRenaming && (
              <Pin size={11} style={{ color: "var(--accent)", flexShrink: 0 }} />
            )}
          </div>

          <div className="thread-item-meta" title={formatRelativeTime(thread.updatedAt, locale)}>
            {status.label ? (
              <span className={`thread-activity ${status.kind}`} title={status.label}>
                <StatusIcon size={12} aria-hidden />
                <span>{status.label}</span>
                {status.kind === "running" && <Elapsed threadId={thread.threadId} />}
              </span>
            ) : <span>{formatRelativeTime(thread.updatedAt, locale)}</span>}
            {diffCount > 0 && (
              <span className="sidebar-diff-summary" title={t("filesChanged", { count: diffCount })}>
                {t("filesChanged", { count: diffCount })}
                {stats && <span className="sidebar-line-stats mono">
                  <span>+{stats.additions}</span> <span>−{stats.deletions}</span>
                </span>}
              </span>
            )}
          </div>
        </div>

        {!isRenaming && !selectionMode && (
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
              className="icon-btn icon-btn-sm thread-action-danger"
              title={t("deleteThread")}
              onClick={() => requestDeleteThread(thread)}
            >
              <Trash2 size={12} />
            </button>
          </div>
        )}
      </div>
    );
  };

  const contextProject = contextMenu?.thread.projectId
    ? projectById.get(contextMenu.thread.projectId)
    : undefined;
  const contextLocalPath =
    contextMenu && !contextProject?.ssh
      ? contextMenu.thread.worktreePath ?? contextProject?.repoRootPath ?? null
      : null;

  const showStatusPills =
    runningCount > 0 || pendingThreadCount > 0 || statusFilter !== "all";
  const selectedCount = effectiveSelectedIds.size;
  const directGroupIds = directThreads.map((th) => th.threadId);
  const directGroupState = getGroupSelectionState(effectiveSelectedIds, directGroupIds);
  const archivedGroupIds = archivedThreads.map((th) => th.threadId);
  const archivedGroupState = getGroupSelectionState(effectiveSelectedIds, archivedGroupIds);

  return (
    <>
      <aside ref={sidebar} className="sidebar" style={{ width }}>
        <div className="sidebar-top">
          <div className="sidebar-brand-row" data-tauri-drag-region>
            <div className="brand-mark" data-tauri-drag-region>
              <span className="brand-emblem">O</span>
              <span className="brand-title-text">{t("appTitle")}</span>
              {isPreviewMode && (
                <span className="badge badge-accent">{t("previewMode")}</span>
              )}
            </div>
            <button
              type="button"
              className="icon-btn"
              title={`${t("collapseSidebar")} (${isMac ? "⌘B" : "Ctrl+B"})`}
              aria-label={t("collapseSidebar")}
              onClick={() => storeActions.toggleSidebar(true)}
            >
              <PanelLeftClose size={15} />
            </button>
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

          {/* Quick Filter & Live Status Pills */}
          <div className="sidebar-filter-bar">
            <div className="sidebar-filter-row">
              <div className="sidebar-filter-input-wrap">
                <Search size={12.5} className="sidebar-filter-icon" />
                <input
                  type="text"
                  className="input sidebar-filter-input"
                  value={filterQuery}
                  onChange={(ev) => setFilterQuery(ev.target.value)}
                  placeholder={t("sidebarFilterPlaceholder")}
                  aria-label={t("sidebarFilterPlaceholder")}
                />
                {filterQuery && (
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm sidebar-filter-clear"
                    onClick={() => setFilterQuery("")}
                    aria-label={t("cancel")}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>

              {threads.length > 0 && (
                <button
                  type="button"
                  className={`btn btn-sm sidebar-select-toggle${selectionMode ? " active" : ""}`}
                  aria-pressed={selectionMode}
                  aria-label={
                    selectionMode ? t("sidebarMultiSelectDone") : t("sidebarMultiSelect")
                  }
                  title={
                    selectionMode
                      ? t("sidebarMultiSelectDone")
                      : t("sidebarMultiSelectHint")
                  }
                  onClick={() =>
                    selectionMode ? exitSelectionMode() : enterSelectionMode()
                  }
                >
                  {selectionMode ? <X size={14} /> : <ListChecks size={14} />}
                </button>
              )}
            </div>

            {showStatusPills && (
              <div className="sidebar-status-pills" role="group">
                <button
                  type="button"
                  className={`sidebar-status-pill${statusFilter === "all" ? " active" : ""}`}
                  onClick={() => setStatusFilter("all")}
                >
                  {t("sidebarFilterAll")}
                </button>
                {(runningCount > 0 || statusFilter === "running") && (
                  <button
                    type="button"
                    className={`sidebar-status-pill${statusFilter === "running" ? " active" : ""}`}
                    onClick={() =>
                      setStatusFilter((v) => (v === "running" ? "all" : "running"))
                    }
                  >
                    <span className="status-dot running" />
                    <span>{t("sidebarFilterRunning")}</span>
                    <span className="mono">{runningCount}</span>
                  </button>
                )}
                {(pendingThreadCount > 0 || statusFilter === "pending") && (
                  <button
                    type="button"
                    className={`sidebar-status-pill${statusFilter === "pending" ? " active" : ""}`}
                    onClick={() =>
                      setStatusFilter((v) => (v === "pending" ? "all" : "pending"))
                    }
                  >
                    <span className="status-dot awaiting" />
                    <span>{t("sidebarFilterPending")}</span>
                    <span className="mono">{pendingThreadCount}</span>
                  </button>
                )}
              </div>
            )}

            {selectionMode && (
              <div
                className="sidebar-batch-bar"
                role="toolbar"
                aria-label={t("sidebarMultiSelect")}
              >
                <button
                  type="button"
                  className="sidebar-batch-select-all"
                  disabled={visibleThreadIds.length === 0 || batchArchiving}
                  title={
                    allVisibleState === "all"
                      ? t("sidebarDeselectAll")
                      : t("sidebarSelectAll")
                  }
                  onClick={handleToggleSelectAllVisible}
                >
                  {renderCheckbox(allVisibleState)}
                  <span>
                    {selectedCount > 0
                      ? t("sidebarSelectedCount", { count: selectedCount })
                      : t("sidebarSelectAll")}
                  </span>
                </button>

                <div className="sidebar-batch-actions">
                  <button
                    type="button"
                    className="sidebar-batch-btn"
                    disabled={selectedCount === 0 || batchArchiving}
                    title={t("moveThreadToProject")}
                    onClick={handleBatchMove}
                  >
                    <FolderInput size={12} />
                    <span>{t("moveThreadsBatch")}</span>
                  </button>
                  <button
                    type="button"
                    className="sidebar-batch-btn"
                    disabled={selectedCount === 0 || batchArchiving}
                    title={
                      batchArchiveAction.targetArchived
                        ? t("archiveThread")
                        : t("unarchiveThread")
                    }
                    onClick={() => void handleBatchArchive()}
                  >
                    {batchArchiveAction.targetArchived ? (
                      <Archive size={12} />
                    ) : (
                      <ArchiveRestore size={12} />
                    )}
                    <span>
                      {batchArchiveAction.targetArchived
                        ? t("archiveThread")
                        : t("unarchiveThread")}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="sidebar-batch-btn sidebar-batch-btn-danger"
                    disabled={selectedCount === 0 || batchArchiving}
                    title={t("deleteThread")}
                    onClick={handleBatchDelete}
                  >
                    <Trash2 size={12} />
                    <span>{t("deleteThread")}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="sidebar-scroll">
          {isFiltering && totalMatched === 0 ? (
            <div className="sidebar-empty-hint" style={{ padding: "18px 10px", textAlign: "center" }}>
              {t("sidebarNoMatch")}
            </div>
          ) : (
            <>
              {(!isFiltering || directThreads.length > 0) && (
                <div
                  className={`project-group direct-chats-group${dropTarget === "__direct__" ? " is-drop-target" : ""}`}
                  {...bindDropTarget("__direct__", null)}
                >
                  <div className={`project-header${isDirectDraftActive ? " is-draft-target" : ""}`}>
                    <button
                      type="button"
                      className="project-toggle"
                      onClick={() => setDirectCollapsed((v) => !v)}
                    >
                      {directCollapsed && !isFiltering ? (
                        <ChevronRight size={13} />
                      ) : (
                        <ChevronDown size={13} />
                      )}
                      <MessageSquare
                        size={12}
                        style={{ color: "var(--ink-secondary)", flexShrink: 0 }}
                      />
                      <span className="project-name-text">{t("directChats")}</span>
                      {directThreads.length > 0 && (
                        <span className="sidebar-section-count">
                          {directThreads.length}
                        </span>
                      )}
                    </button>
                    <div className={`project-header-actions${selectionMode ? " always-visible" : ""}`}>
                      {selectionMode ? (
                        directGroupIds.length > 0 && (
                          <button
                            type="button"
                            className="icon-btn icon-btn-sm sidebar-group-check-btn"
                            title={
                              directGroupState === "all"
                                ? t("sidebarDeselectGroup")
                                : t("sidebarSelectGroup")
                            }
                            aria-label={
                              directGroupState === "all"
                                ? t("sidebarDeselectGroup")
                                : t("sidebarSelectGroup")
                            }
                            onClick={() => handleToggleGroup(directGroupIds)}
                          >
                            {renderCheckbox(directGroupState)}
                          </button>
                        )
                      ) : (
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          title={t("newDirectChat")}
                          onClick={handleCreateDirectChat}
                        >
                          <Plus size={12} />
                        </button>
                      )}
                    </div>
                  </div>

                  {(!directCollapsed || isFiltering) && (
                    <div className="thread-list">
                      {directThreads.length === 0 ? (
                        <div className="sidebar-empty-hint">{t("noDirectChats")}</div>
                      ) : (
                        directThreads.map(renderThreadRow)
                      )}
                    </div>
                  )}
                </div>
              )}

              {!isFiltering && <div className="sidebar-section-divider" />}

              {projects.length === 0 && !isFiltering ? (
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
                  const list = activeByProject[proj.projectId] ?? [];
                  if (isFiltering && list.length === 0) return null;
                  const collapsedProj = !isFiltering && !!collapsedProjects[proj.projectId];
                  const isProjectDraftActive =
                    draftThread?.projectId === proj.projectId &&
                    (activeTab === "chat" || activeTab === "diff");
                  return (
                    <div
                      key={proj.projectId}
                      className={`project-group${dropTarget === proj.projectId ? " is-drop-target" : ""}`}
                      {...bindDropTarget(proj.projectId, proj.projectId)}
                    >
                      <div
                        className={`project-header${isProjectDraftActive ? " is-draft-target" : ""}`}
                      >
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
                          {collapsedProj ? (
                            <ChevronRight size={13} />
                          ) : (
                            <ChevronDown size={13} />
                          )}
                          <span className="project-name-text">{proj.name}</span>
                          {proj.ssh && (
                            <span
                              className={
                                connectedSsh.has(proj.ssh.identity)
                                  ? "ssh-tag"
                                  : "ssh-tag offline"
                              }
                              title={proj.ssh.address + " · " + proj.repoRootPath}
                            >
                              <Server size={11} />
                              <bdi>{sshLabel(proj.ssh.target)}</bdi>
                            </span>
                          )}
                        </button>
                        <div className={`project-header-actions${selectionMode ? " always-visible" : ""}`}>
                          {selectionMode ? (
                            list.length > 0 && (() => {
                              const projIds = list.map((th) => th.threadId);
                              const projState = getGroupSelectionState(effectiveSelectedIds, projIds);
                              return (
                                <button
                                  type="button"
                                  className="icon-btn icon-btn-sm sidebar-group-check-btn"
                                  title={
                                    projState === "all"
                                      ? t("sidebarDeselectGroup")
                                      : t("sidebarSelectGroup")
                                  }
                                  aria-label={
                                    projState === "all"
                                      ? t("sidebarDeselectGroup")
                                      : t("sidebarSelectGroup")
                                  }
                                  onClick={() => handleToggleGroup(projIds)}
                                >
                                  {renderCheckbox(projState)}
                                </button>
                              );
                            })()
                          ) : (
                            <>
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
                            </>
                          )}
                        </div>
                      </div>

                      {!collapsedProj && (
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
                  <div className="sidebar-archived-header">
                    <button
                      type="button"
                      className="sidebar-archived-toggle"
                      onClick={() => setShowArchived((v) => !v)}
                    >
                      <span>
                        {t("archivedThreads")} ({archivedThreads.length})
                      </span>
                      {showArchived || isFiltering ? (
                        <ChevronDown size={13} />
                      ) : (
                        <ChevronRight size={13} />
                      )}
                    </button>
                    {selectionMode && (showArchived || isFiltering) && (
                      <button
                        type="button"
                        className="icon-btn icon-btn-sm sidebar-group-check-btn"
                        title={
                          archivedGroupState === "all"
                            ? t("sidebarDeselectGroup")
                            : t("sidebarSelectGroup")
                        }
                        aria-label={
                          archivedGroupState === "all"
                            ? t("sidebarDeselectGroup")
                            : t("sidebarSelectGroup")
                        }
                        onClick={() => handleToggleGroup(archivedGroupIds)}
                      >
                        {renderCheckbox(archivedGroupState)}
                      </button>
                    )}
                  </div>
                  {(showArchived || isFiltering) && (
                    <div className="thread-list">
                      {archivedThreads.map(renderThreadRow)}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {/* Global Workspace Navigation */}
        <nav className="sidebar-nav-section" aria-label={t("navWorkspace")}>
          <button
            type="button"
            className={`sidebar-nav-btn${activeTab === "approvals" ? " active" : ""}`}
            onClick={() => storeActions.setActiveTab("approvals")}
            title={`${t("tabApprovals")} (${isMac ? "⌘2" : "Ctrl+2"})`}
          >
            <span className="sidebar-nav-btn-left">
              <ShieldCheck size={14} />
              <span>{t("tabApprovals")}</span>
            </span>
            {totalPendingGates > 0 && (
              <span className="tab-count warn">{totalPendingGates}</span>
            )}
          </button>

          <button
            type="button"
            className={`sidebar-nav-btn${activeTab === "arena" ? " active" : ""}`}
            onClick={() => storeActions.setActiveTab("arena")}
            title={`${t("tabArena")} (${isMac ? "⌘3" : "Ctrl+3"})`}
          >
            <span className="sidebar-nav-btn-left">
              <Swords size={14} />
              <span>{t("tabArena")}</span>
            </span>
          </button>

          <button
            type="button"
            className={`sidebar-nav-btn${
              activeTab === "agents" ||
              (activeTab === "settings" &&
                (settingsSection === "agents" || settingsSection === "mcp"))
                ? " active"
                : ""
            }`}
            onClick={() => storeActions.openSettings("agents")}
            title={`${t("agentsManageTitle")} (${isMac ? "⌘4" : "Ctrl+4"})`}
          >
            <span className="sidebar-nav-btn-left">
              <Bot size={14} />
              <span>{t("agentsManageTitle")}</span>
            </span>
            {agentReadiness && (
              <span
                className={`badge ${
                  agentReadiness.ready === 0 ? "badge-danger" : "badge-ok"
                }`}
                style={{ fontSize: 10.5, padding: "1px 6px" }}
              >
                {agentReadiness.ready}/{agentReadiness.total}
              </span>
            )}
          </button>
        </nav>

        <div className="sidebar-bottom">
          <div className="sidebar-bottom-group">
            <button type="button" className="icon-btn"
              title={`${locale === "zh-CN" ? "全局任务" : "All tasks"} (${isMac ? "⌘⇧J" : "Ctrl+Shift+J"})`}
              onClick={() => storeActions.openModal("tasks")}>
              <ListTodo size={15} />
            </button>
            <button
              type="button"
              className="icon-btn"
              title={`${t("search")} (${isMac ? "⌘⇧F" : "Ctrl+Shift+F"})`}
              onClick={() => storeActions.openModal("search")}
            >
              <Search size={15} />
            </button>
            <button
              type="button"
              className="icon-btn"
              title={`${t("commandPalette")} (${isMac ? "⌘K" : "Ctrl+K"})`}
              onClick={() => storeActions.openModal("command")}
            >
              <Command size={15} />
            </button>
          </div>

          <div className="sidebar-bottom-group">
            <button
              type="button"
              className={`icon-btn${
                activeTab === "settings" &&
                (settingsSection === "general" || settingsSection === "shortcuts" || settingsSection === "llm")
                  ? " active"
                  : ""
              }`}
              title={`${t("settings")} (${isMac ? "⌘," : "Ctrl+,"})`}
              aria-pressed={activeTab === "settings"}
              onClick={() => {
                if (activeTab === "settings" && settingsSection === "general") {
                  storeActions.setActiveTab("chat");
                } else {
                  storeActions.openSettings("general");
                }
              }}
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

      {/* Thread Right-Click Context Menu */}
      {contextMenu &&
        createPortal(
          <div
            ref={contextMenuRef}
            className="context-menu"
            role="menu"
          >
            <button
              type="button"
              role="menuitem"
              className="context-menu-item"
              onClick={() => {
                const target = contextMenu.thread;
                setContextMenu(null);
                startInlineRename(target);
              }}
            >
              <Pencil size={13} />
              <span>{t("ctxRename")}</span>
            </button>

            <CopyThreadId threadId={contextMenu.thread.threadId} placement="sidebar"
              onClose={() => setContextMenu(null)} />

            <button
              type="button"
              role="menuitem"
              className="context-menu-item"
              onClick={() => {
                const target = contextMenu.thread;
                setContextMenu(null);
                void storeActions.updateThread({
                  threadId: target.threadId,
                  pinned: !target.pinned,
                });
              }}
            >
              <Pin size={13} />
              <span>{contextMenu.thread.pinned ? t("unpinThread") : t("pinThread")}</span>
            </button>

            <button
              type="button"
              role="menuitem"
              className="context-menu-item"
              disabled={isThreadBusy(contextMenu.thread)}
              title={isThreadBusy(contextMenu.thread) ? t("moveThreadBusyHint") : undefined}
              onClick={() => {
                const target = contextMenu.thread;
                if (isThreadBusy(target)) return;
                setContextMenu(null);
                storeActions.openModal({
                  type: "move-threads",
                  threadIds: [target.threadId],
                });
              }}
            >
              <FolderInput size={13} />
              <span>{t("moveThreadToProject")}</span>
            </button>

            {contextLocalPath && (
              <>
                <div className="dropdown-divider" />
                <button
                  type="button"
                  role="menuitem"
                  className="context-menu-item"
                  onClick={() => {
                    const p = contextLocalPath;
                    setContextMenu(null);
                    void cmd.openInIde(p, preferredIde).catch((err) => {
                      pushToast(err instanceof Error ? err.message : String(err), "error");
                    });
                  }}
                >
                  <Code2 size={13} />
                  <span>{t("openInIde")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="context-menu-item"
                  onClick={() => {
                    const p = contextLocalPath;
                    setContextMenu(null);
                    void navigator.clipboard
                      ?.writeText(p)
                      .then(() => pushToast(t("ctxCopiedPath"), "info"));
                  }}
                >
                  <Copy size={13} />
                  <span>{t("ctxCopyPath")}</span>
                </button>
              </>
            )}

            <div className="dropdown-divider" />

            <button
              type="button"
              role="menuitem"
              className="context-menu-item"
              onClick={() => {
                const target = contextMenu.thread;
                enterSelectionMode(target.threadId);
              }}
            >
              <ListChecks size={13} />
              <span>{t("sidebarMultiSelect")}</span>
            </button>

            <button
              type="button"
              role="menuitem"
              className="context-menu-item"
              onClick={() => {
                const target = contextMenu.thread;
                setContextMenu(null);
                void storeActions.updateThread({
                  threadId: target.threadId,
                  archived: !target.archived,
                });
              }}
            >
              {contextMenu.thread.archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
              <span>
                {contextMenu.thread.archived ? t("unarchiveThread") : t("archiveThread")}
              </span>
            </button>

            <button
              type="button"
              role="menuitem"
              className="context-menu-item context-menu-danger"
              onClick={() => {
                const target = contextMenu.thread;
                setContextMenu(null);
                requestDeleteThread(target);
              }}
            >
              <Trash2 size={13} />
              <span>{t("deleteThread")}</span>
            </button>
          </div>,
          document.body
        )}
    </>
  );
};
