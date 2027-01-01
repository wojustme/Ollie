import React, { useMemo, useState } from "react";
import {
  Archive,
  ChevronLeft,
  FolderGit2,
  GitBranch,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Pin,
  Plus,
  RotateCcw,
  Server,
  ShieldAlert,
} from "lucide-react";
import type { ProjectRecord, ThreadRecord } from "../ipc/types.ts";
import { getAgentMeta } from "../utils/agents.ts";
import { MobileAgentGlyph } from "./MobileConfigSheet.tsx";
import { isProjectInteractive, type RemoteBootstrapSnapshot } from "./model.ts";
import { PullToRefreshScroll } from "./PullToRefreshScroll.tsx";
import { formatRelativeTime, MODE_META } from "./utils.ts";

export type ProjectListScope =
  | { kind: "project"; projectId: string }
  | { kind: "direct" }
  | { kind: "archived" };

export interface ProjectThreadsViewProps {
  scope: ProjectListScope;
  snapshot: RemoteBootstrapSnapshot;
  archivedThreads: ThreadRecord[];
  archivedLoading: boolean;
  onBack: () => void;
  onOpenThread: (threadId: string) => void;
  onCreateThread: (projectId: string | null) => void;
  onOpenThreadMenu: (thread: ThreadRecord) => void;
  onRestoreArchived: (thread: ThreadRecord) => void;
  onRefresh: () => Promise<boolean | void>;
  creating: boolean;
  canWrite: boolean;
}

type ThreadFilter = "all" | "running" | "attention" | "pinned";

export const ProjectThreadsView: React.FC<ProjectThreadsViewProps> = ({
  scope,
  snapshot,
  archivedThreads,
  archivedLoading,
  onBack,
  onOpenThread,
  onCreateThread,
  onOpenThreadMenu,
  onRestoreArchived,
  onRefresh,
  creating,
  canWrite,
}) => {
  const [filter, setFilter] = useState<ThreadFilter>("all");

  const project: ProjectRecord | null =
    scope.kind === "project"
      ? snapshot.projects.find((p) => p.projectId === scope.projectId) ?? null
      : null;

  const projectById = useMemo(() => {
    const map = new Map<string, ProjectRecord>();
    for (const p of snapshot.projects) map.set(p.projectId, p);
    return map;
  }, [snapshot.projects]);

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

  const online = project
    ? isProjectInteractive(project, snapshot.connectedSshIdentities)
    : true;

  const canCreateHere =
    scope.kind !== "archived" &&
    canWrite &&
    online &&
    snapshot.device.capabilities.manageThreads &&
    (scope.kind === "project" || snapshot.device.scope.allowDirectChats);

  const threads = useMemo(() => {
    let base: ThreadRecord[];
    if (scope.kind === "archived") {
      base = archivedThreads.filter((t) => t.archived);
    } else if (scope.kind === "direct") {
      base = snapshot.threads.filter((t) => !t.archived && !t.projectId);
    } else {
      base = snapshot.threads.filter((t) => !t.archived && t.projectId === scope.projectId);
    }

    if (scope.kind !== "archived") {
      if (filter === "running") {
        base = base.filter((t) => runningSet.has(t.threadId));
      } else if (filter === "attention") {
        base = base.filter((t) => (pendingByThread.get(t.threadId) ?? 0) > 0);
      } else if (filter === "pinned") {
        base = base.filter((t) => t.pinned);
      }
    }

    return base.slice().sort((a, b) => {
      if (scope.kind !== "archived") {
        const pA = pendingByThread.get(a.threadId) ?? 0;
        const pB = pendingByThread.get(b.threadId) ?? 0;
        if ((pA > 0) !== (pB > 0)) return pB - pA;
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      }
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }, [scope, snapshot.threads, archivedThreads, filter, runningSet, pendingByThread]);

  const title =
    scope.kind === "archived"
      ? "已归档会话"
      : scope.kind === "direct"
        ? "临时单聊"
        : project?.name ?? "项目会话";

  return (
    <>
      <header className="om-topbar">
        <div className="om-topbar-left">
          <button
            type="button"
            className="om-icon-btn"
            aria-label="返回项目目录"
            onClick={onBack}
          >
            <ChevronLeft size={20} />
          </button>
          <div className="om-thread-header-title">
            <span className="om-thread-header-name">{title}</span>
            <span className="om-thread-header-sub">
              {scope.kind === "project" && project ? (
                <>
                  {project.ssh ? <Server size={11} /> : <FolderGit2 size={11} />}
                  <span className="om-mono">{project.defaultBranch ?? "workspace"}</span>
                  <span>·</span>
                  <span>{online ? "在线" : "SSH 离线"}</span>
                </>
              ) : scope.kind === "direct" ? (
                <>
                  <MessageSquare size={11} />
                  <span>无项目独立会话</span>
                </>
              ) : (
                <>
                  <Archive size={11} />
                  <span>历史归档</span>
                </>
              )}
            </span>
          </div>
        </div>

        {scope.kind !== "archived" && (
          <div className="om-topbar-right">
            <button
              type="button"
              className="om-btn sm primary"
              disabled={!canCreateHere || creating}
              onClick={() => onCreateThread(scope.kind === "project" ? scope.projectId : null)}
            >
              {creating ? <Loader2 size={13} className="om-spin" /> : <Plus size={14} />}
              <span>新建会话</span>
            </button>
          </div>
        )}
      </header>

      {/* Project Summary Bar */}
      {scope.kind === "project" && project && (
        <div className="om-project-summary">
          <div
            className="om-mono"
            style={{
              fontSize: 11.5,
              color: "var(--om-ink-3)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {project.ssh ? `${project.ssh.target.host}:${project.repoRootPath}` : project.repoRootPath}
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {project.defaultBranch && (
              <span className="om-badge">
                <GitBranch size={11} />
                <span className="om-mono">{project.defaultBranch}</span>
              </span>
            )}
            <span className="om-badge">
              默认模式：{MODE_META[project.defaultExecutionMode].shortLabel}
            </span>
            {project.maxExecutionMode && (
              <span className="om-badge amber">
                上限：{MODE_META[project.maxExecutionMode].shortLabel}
              </span>
            )}
            {!online && (
              <span className="om-badge red">SSH 离线（只读查看，请在桌面重连）</span>
            )}
          </div>
        </div>
      )}

      {scope.kind !== "archived" && (
        <div className="om-filter-chips">
          {(
            [
              ["all", "全部"],
              ["running", "运行中"],
              ["attention", "待审批"],
              ["pinned", "已置顶"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`om-chip${filter === id ? " active" : ""}`}
              onClick={() => setFilter(id)}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      <PullToRefreshScroll
        key={scope.kind === "project" ? `proj:${scope.projectId}` : scope.kind}
        onRefresh={onRefresh}
      >
        {scope.kind === "archived" && archivedLoading ? (
          <div className="om-empty-state">
            <Loader2 size={20} className="om-spin" />
            <div className="om-empty-sub">正在加载已归档会话…</div>
          </div>
        ) : threads.length === 0 ? (
          <div className="om-empty-state">
            <div className="om-empty-title">
              {scope.kind === "archived" ? "暂无已归档会话" : "当前列表为空"}
            </div>
            <div className="om-empty-sub">
              {scope.kind === "archived"
                ? "归档后的会话会集中显示在此处，随时可恢复。"
                : online
                  ? "点击右上角「+ 新建会话」立即启动新的 Agent 对话。"
                  : "当前 SSH 项目在桌面端未连接，仅可浏览已有历史会话。"}
            </div>
          </div>
        ) : (
          <div className="om-list">
            {threads.map((thread) => {
              const isRunning = runningSet.has(thread.threadId);
              const pendingCount = pendingByThread.get(thread.threadId) ?? 0;
              const parentProject = thread.projectId ? projectById.get(thread.projectId) : null;
              const agentName = getAgentMeta(thread.activeAgentId, snapshot.customAgents).name;
              return (
                <div
                  key={thread.threadId}
                  className={`om-thread-row${pendingCount > 0 ? " needs-attention" : ""}`}
                >
                  <button
                    type="button"
                    className="om-thread-main-btn"
                    onClick={() => onOpenThread(thread.threadId)}
                  >
                    <div className="om-thread-top">
                      {thread.pinned && <Pin size={12} color="var(--om-amber)" />}
                      <span className="om-thread-title">{thread.title}</span>
                      <span className="om-thread-time">
                        {formatRelativeTime(thread.updatedAt)}
                      </span>
                    </div>
                    <div className="om-thread-meta">
                      {scope.kind === "archived" && (
                        <span className="om-badge">
                          {parentProject ? parentProject.name : "临时单聊"}
                        </span>
                      )}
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

                  {scope.kind === "archived" ? (
                    snapshot.device.capabilities.manageThreads && (
                      <div className="om-thread-actions">
                        <button
                          type="button"
                          className="om-thread-more-btn"
                          aria-label="恢复会话"
                          title="恢复会话"
                          disabled={!canWrite}
                          onClick={() => onRestoreArchived(thread)}
                        >
                          <RotateCcw size={16} />
                        </button>
                        <button
                          type="button"
                          className="om-thread-more-btn"
                          aria-label="会话管理"
                          title="会话管理"
                          onClick={() => onOpenThreadMenu(thread)}
                        >
                          <MoreHorizontal size={17} />
                        </button>
                      </div>
                    )
                  ) : (
                    snapshot.device.capabilities.manageThreads && (
                      <button
                        type="button"
                        className="om-thread-more-btn"
                        aria-label="会话管理"
                        onClick={() => onOpenThreadMenu(thread)}
                      >
                        <MoreHorizontal size={17} />
                      </button>
                    )
                  )}
                </div>
              );
            })}
          </div>
        )}
      </PullToRefreshScroll>
    </>
  );
};
