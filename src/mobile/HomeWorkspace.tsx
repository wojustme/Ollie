import React, { useMemo, useState } from "react";
import {
  Archive,
  Bell,
  ChevronRight,
  FolderGit2,
  GitBranch,
  Layers,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Pin,
  Plus,
  Search,
  Server,
  ShieldAlert,
} from "lucide-react";
import type { ProjectRecord, ThreadRecord } from "../ipc/types.ts";
import { getAgentMeta } from "../utils/agents.ts";
import { MobileAgentGlyph } from "./MobileConfigSheet.tsx";
import {
  isProjectInteractive,
  type MobileConnectionState,
  type RemoteBootstrapSnapshot,
} from "./model.ts";
import { PullToRefreshScroll } from "./PullToRefreshScroll.tsx";
import { formatRelativeTime } from "./utils.ts";

export type HomeTabMode = "directory" | "stream";

export interface HomeWorkspaceProps {
  conn: MobileConnectionState;
  snapshot: RemoteBootstrapSnapshot;
  homeMode: HomeTabMode;
  onChangeHomeMode: (mode: HomeTabMode) => void;
  onOpenHostSheet: () => void;
  onOpenInbox: () => void;
  onOpenProject: (projectId: string) => void;
  onOpenDirectChats: () => void;
  onOpenArchived: () => void;
  onOpenThread: (threadId: string, source: { kind: "stream" }) => void;
  onOpenThreadMenu: (thread: ThreadRecord) => void;
  onQuickCreateDirectThread: () => void;
  onRefresh: () => Promise<boolean | void>;
  canWrite: boolean;
}

type StreamFilter = "all" | "attention" | "running" | "pinned";

export const HomeWorkspace: React.FC<HomeWorkspaceProps> = ({
  conn,
  snapshot,
  homeMode,
  onChangeHomeMode,
  onOpenHostSheet,
  onOpenInbox,
  onOpenProject,
  onOpenDirectChats,
  onOpenArchived,
  onOpenThread,
  onOpenThreadMenu,
  onQuickCreateDirectThread,
  onRefresh,
  canWrite,
}) => {
  const [query, setQuery] = useState("");
  const [streamFilter, setStreamFilter] = useState<StreamFilter>("all");

  const runningSet = useMemo(
    () => new Set(snapshot.runningTurns.map((r) => r.threadId)),
    [snapshot.runningTurns]
  );

  const pendingByThread = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of snapshot.pendingApprovals) {
      map.set(a.threadId, (map.get(a.threadId) ?? 0) + 1);
    }
    for (const q of snapshot.pendingQuestions) {
      map.set(q.threadId, (map.get(q.threadId) ?? 0) + 1);
    }
    return map;
  }, [snapshot.pendingApprovals, snapshot.pendingQuestions]);

  const projectById = useMemo(() => {
    const map = new Map<string, ProjectRecord>();
    for (const p of snapshot.projects) map.set(p.projectId, p);
    return map;
  }, [snapshot.projects]);

  const activeThreads = useMemo(
    () => snapshot.threads.filter((t) => !t.archived),
    [snapshot.threads]
  );

  const totalPending = snapshot.pendingApprovals.length + snapshot.pendingQuestions.length;

  const projectStats = useMemo(() => {
    const map = new Map<
      string,
      { count: number; running: number; pending: number; latestAt: string }
    >();
    for (const t of activeThreads) {
      const key = t.projectId ?? "__direct__";
      const cur = map.get(key) ?? { count: 0, running: 0, pending: 0, latestAt: "" };
      cur.count += 1;
      if (runningSet.has(t.threadId)) cur.running += 1;
      cur.pending += pendingByThread.get(t.threadId) ?? 0;
      if (t.updatedAt > cur.latestAt) cur.latestAt = t.updatedAt;
      map.set(key, cur);
    }
    return map;
  }, [activeThreads, runningSet, pendingByThread]);

  const normalizedQuery = query.trim().toLowerCase();

  const { localProjects, sshProjects } = useMemo(() => {
    const local: ProjectRecord[] = [];
    const ssh: ProjectRecord[] = [];
    for (const p of snapshot.projects) {
      if (
        normalizedQuery &&
        !p.name.toLowerCase().includes(normalizedQuery) &&
        !p.repoRootPath.toLowerCase().includes(normalizedQuery) &&
        !(p.defaultBranch ?? "").toLowerCase().includes(normalizedQuery)
      ) {
        continue;
      }
      if (p.ssh) ssh.push(p);
      else local.push(p);
    }
    const sortProj = (a: ProjectRecord, b: ProjectRecord) => {
      const sa = projectStats.get(a.projectId);
      const sb = projectStats.get(b.projectId);
      const attA = (sa?.pending ?? 0) * 100 + (sa?.running ?? 0) * 10;
      const attB = (sb?.pending ?? 0) * 100 + (sb?.running ?? 0) * 10;
      if (attA !== attB) return attB - attA;
      return (sb?.latestAt ?? b.updatedAt).localeCompare(sa?.latestAt ?? a.updatedAt);
    };
    local.sort(sortProj);
    ssh.sort(sortProj);
    return { localProjects: local, sshProjects: ssh };
  }, [snapshot.projects, normalizedQuery, projectStats]);

  const streamThreads = useMemo(() => {
    let list = activeThreads.slice();
    if (normalizedQuery) {
      list = list.filter((t) => {
        const p = t.projectId ? projectById.get(t.projectId) : undefined;
        return (
          t.title.toLowerCase().includes(normalizedQuery) ||
          (p?.name.toLowerCase().includes(normalizedQuery) ?? false) ||
          t.activeAgentId.toLowerCase().includes(normalizedQuery)
        );
      });
    }
    if (streamFilter === "attention") {
      list = list.filter((t) => (pendingByThread.get(t.threadId) ?? 0) > 0);
    } else if (streamFilter === "running") {
      list = list.filter((t) => runningSet.has(t.threadId));
    } else if (streamFilter === "pinned") {
      list = list.filter((t) => t.pinned);
    }
    list.sort((a, b) => {
      const pA = pendingByThread.get(a.threadId) ?? 0;
      const pB = pendingByThread.get(b.threadId) ?? 0;
      if ((pA > 0) !== (pB > 0)) return pB - pA;
      const rA = runningSet.has(a.threadId) ? 1 : 0;
      const rB = runningSet.has(b.threadId) ? 1 : 0;
      if (rA !== rB) return rB - rA;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return list;
  }, [activeThreads, normalizedQuery, streamFilter, projectById, pendingByThread, runningSet]);

  const directStats = projectStats.get("__direct__") ?? {
    count: 0,
    running: 0,
    pending: 0,
    latestAt: "",
  };

  const renderProjectRow = (project: ProjectRecord) => {
    const stats = projectStats.get(project.projectId) ?? {
      count: 0,
      running: 0,
      pending: 0,
      latestAt: project.updatedAt,
    };
    const online = isProjectInteractive(project, snapshot.connectedSshIdentities);
    return (
      <button
        key={project.projectId}
        type="button"
        className={`om-project-row${online ? "" : " offline"}`}
        onClick={() => onOpenProject(project.projectId)}
      >
        <span className={`om-project-icon${project.ssh ? " ssh" : ""}`}>
          {project.ssh ? <Server size={17} /> : <FolderGit2 size={17} />}
        </span>
        <div className="om-project-main">
          <div className="om-project-title-row">
            <span className="om-project-name">{project.name}</span>
            {project.ssh && (
              <span className={`om-badge ${online ? "purple" : ""}`}>
                {online ? "SSH 在线" : "SSH 离线"}
              </span>
            )}
          </div>
          <div className="om-project-sub">
            {project.defaultBranch && (
              <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                <GitBranch size={11} />
                <span className="om-mono">{project.defaultBranch}</span>
              </span>
            )}
            <span className="om-mono">{stats.count} 会话</span>
            {stats.latestAt && <span>· {formatRelativeTime(stats.latestAt)}</span>}
          </div>
        </div>
        <div className="om-project-right">
          {stats.pending > 0 && (
            <span className="om-badge amber">
              <ShieldAlert size={11} />
              <span>{stats.pending}</span>
            </span>
          )}
          {stats.running > 0 && (
            <span className="om-badge blue">
              <Loader2 size={11} className="om-spin" />
              <span>{stats.running}</span>
            </span>
          )}
          <ChevronRight size={16} color="var(--om-ink-3)" />
        </div>
      </button>
    );
  };

  return (
    <>
      <header className="om-topbar">
        <div className="om-topbar-left">
          <button
            type="button"
            className="om-host-pill"
            onClick={onOpenHostSheet}
            aria-label="桌面主机与连接状态"
          >
            <span
              className={`om-dot ${
                conn.phase === "ready"
                  ? "green"
                  : conn.phase === "offline" || conn.phase === "revoked"
                    ? "red"
                    : "amber"
              }`}
            />
            <span className="om-host-pill-name">{snapshot.host.displayName}</span>
            {conn.latencyMs != null && (
              <span className="om-host-pill-ms">{conn.latencyMs}ms</span>
            )}
          </button>
        </div>

        <div className="om-topbar-right">
          <button
            type="button"
            className={`om-inbox-btn${totalPending > 0 ? " has-pending" : ""}`}
            onClick={onOpenInbox}
            aria-label={`全局待办 ${totalPending}`}
          >
            <Bell size={14} />
            <span>{totalPending > 0 ? `${totalPending} 待办` : "待办"}</span>
          </button>
        </div>
      </header>

      {/* Dual View Switcher: Directory vs Parallel Stream */}
      <div className="om-home-controls">
        <div className="om-segmented" role="tablist" aria-label="首页视图">
          <button
            type="button"
            role="tab"
            aria-selected={homeMode === "directory"}
            className={`om-seg-btn${homeMode === "directory" ? " active" : ""}`}
            onClick={() => onChangeHomeMode("directory")}
          >
            <FolderGit2 size={13} />
            <span>项目目录</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={homeMode === "stream"}
            className={`om-seg-btn${homeMode === "stream" ? " active" : ""}`}
            onClick={() => onChangeHomeMode("stream")}
          >
            <Layers size={13} />
            <span>并行流</span>
            {snapshot.runningTurns.length > 0 && (
              <span className="om-badge blue" style={{ padding: "0 5px", fontSize: 10 }}>
                {snapshot.runningTurns.length}
              </span>
            )}
          </button>
        </div>

        {snapshot.device.scope.allowDirectChats && snapshot.device.capabilities.manageThreads && (
          <button
            type="button"
            className="om-btn sm primary"
            disabled={!canWrite}
            onClick={onQuickCreateDirectThread}
          >
            <Plus size={14} />
            <span>单聊</span>
          </button>
        )}
      </div>

      {/* Search Bar */}
      <div className="om-search-bar">
        <div className="om-search-input-wrap">
          <Search size={14} className="om-search-icon" />
          <input
            type="search"
            className="om-search-input"
            placeholder={homeMode === "directory" ? "筛选项目或分支…" : "筛选跨项目会话或 Agent…"}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>

      {homeMode === "stream" && (
        <div className="om-filter-chips">
          {(
            [
              ["all", `全部 (${activeThreads.length})`],
              ["attention", `待审批 (${totalPending})`],
              ["running", `运行中 (${snapshot.runningTurns.length})`],
              ["pinned", "已置顶"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`om-chip${streamFilter === id ? " active" : ""}`}
              onClick={() => setStreamFilter(id)}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      <PullToRefreshScroll key={homeMode} onRefresh={onRefresh}>
        {homeMode === "directory" ? (
          <div className="om-list">
            {localProjects.length > 0 && (
              <>
                <div className="om-section-label">
                  <span>本地项目</span>
                  <span className="om-mono">{localProjects.length}</span>
                </div>
                {localProjects.map(renderProjectRow)}
              </>
            )}

            {sshProjects.length > 0 && (
              <>
                <div className="om-section-label">
                  <span>SSH 远程项目</span>
                  <span className="om-mono">{sshProjects.length}</span>
                </div>
                {sshProjects.map(renderProjectRow)}
              </>
            )}

            <div className="om-section-label">
              <span>工作区之外</span>
            </div>

            {snapshot.device.scope.allowDirectChats && (
              <button
                type="button"
                className="om-project-row"
                onClick={onOpenDirectChats}
              >
                <span className="om-project-icon direct">
                  <MessageSquare size={17} />
                </span>
                <div className="om-project-main">
                  <div className="om-project-title-row">
                    <span className="om-project-name">临时单聊</span>
                  </div>
                  <div className="om-project-sub">
                    <span>无项目独立对话</span>
                    <span>·</span>
                    <span className="om-mono">{directStats.count} 会话</span>
                  </div>
                </div>
                <div className="om-project-right">
                  {directStats.pending > 0 && (
                    <span className="om-badge amber">{directStats.pending}</span>
                  )}
                  {directStats.running > 0 && (
                    <span className="om-badge blue">
                      <Loader2 size={11} className="om-spin" />
                      <span>{directStats.running}</span>
                    </span>
                  )}
                  <ChevronRight size={16} color="var(--om-ink-3)" />
                </div>
              </button>
            )}

            <button
              type="button"
              className="om-project-row"
              onClick={onOpenArchived}
            >
              <span className="om-project-icon">
                <Archive size={16} />
              </span>
              <div className="om-project-main">
                <div className="om-project-title-row">
                  <span className="om-project-name">已归档会话</span>
                </div>
                <div className="om-project-sub">
                  <span>查看只读历史或一键恢复至活跃列表</span>
                </div>
              </div>
              <ChevronRight size={16} color="var(--om-ink-3)" />
            </button>

            {localProjects.length === 0 && sshProjects.length === 0 && normalizedQuery && (
              <div className="om-empty-state">
                <div className="om-empty-title">没有匹配的项目</div>
                <div className="om-empty-sub">换个关键词试试，或切换到「并行流」搜索会话标题。</div>
              </div>
            )}
          </div>
        ) : (
          <div className="om-list">
            {streamThreads.length === 0 ? (
              <div className="om-empty-state">
                <div className="om-empty-title">暂无符合条件的会话</div>
                <div className="om-empty-sub">
                  在「项目目录」点选项目或右上角「+ 单聊」发起新的任务。
                </div>
              </div>
            ) : (
              streamThreads.map((thread) => {
                const proj = thread.projectId ? projectById.get(thread.projectId) : null;
                const isRunning = runningSet.has(thread.threadId);
                const pendingCount = pendingByThread.get(thread.threadId) ?? 0;
                const agentName = getAgentMeta(thread.activeAgentId, snapshot.customAgents).name;
                return (
                  <div
                    key={thread.threadId}
                    className={`om-thread-row${pendingCount > 0 ? " needs-attention" : ""}`}
                  >
                    <button
                      type="button"
                      className="om-thread-main-btn"
                      onClick={() => onOpenThread(thread.threadId, { kind: "stream" })}
                    >
                      <div className="om-thread-top">
                        {thread.pinned && <Pin size={12} color="var(--om-amber)" />}
                        <span className="om-thread-title">{thread.title}</span>
                        <span className="om-thread-time">
                          {formatRelativeTime(thread.updatedAt)}
                        </span>
                      </div>
                      <div className="om-thread-meta">
                        <span className="om-badge">{proj ? proj.name : "临时单聊"}</span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                          <MobileAgentGlyph
                            agentId={thread.activeAgentId}
                            customAgents={snapshot.customAgents}
                            size={10}
                          />
                          <span>{agentName}</span>
                        </span>
                        {pendingCount > 0 && (
                          <span className="om-badge amber">
                            <ShieldAlert size={10} />
                            <span>{pendingCount} 待处理</span>
                          </span>
                        )}
                        {isRunning && (
                          <span className="om-badge blue">
                            <Loader2 size={10} className="om-spin" />
                            <span>运行中</span>
                          </span>
                        )}
                      </div>
                    </button>
                    {snapshot.device.capabilities.manageThreads && (
                      <button
                        type="button"
                        className="om-thread-more-btn"
                        aria-label="会话操作"
                        onClick={() => onOpenThreadMenu(thread)}
                      >
                        <MoreHorizontal size={17} />
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}
      </PullToRefreshScroll>
    </>
  );
};
