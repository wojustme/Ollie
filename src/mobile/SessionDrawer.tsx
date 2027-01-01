import React, { useMemo } from "react";
import {
  BatteryCharging,
  GitBranch,
  MessageSquare,
  Moon,
  Plus,
  Sun,
  X,
} from "lucide-react";
import type { AgentExecutionMode, ProjectRecord, ThreadRecord } from "../ipc/types.ts";
import { isProjectInteractive } from "./model.ts";
import { OllieMark } from "./OllieMark.tsx";

export interface SessionDrawerProps {
  open: boolean;
  onClose: () => void;
  hostName: string;
  latencyMs?: number | null;
  desktopKeepAwakeActive: boolean;
  desktopOnBattery: boolean;
  projects: readonly ProjectRecord[];
  connectedSshIdentities: readonly string[];
  threads: readonly ThreadRecord[];
  runningThreadIds: ReadonlySet<string>;
  pendingThreadIds: ReadonlySet<string>;
  activeThreadId: string | null;
  projectFilter: string;
  onSelectProjectFilter: (filter: string) => void;
  onSelectThread: (threadId: string) => void;
  onNewThread: () => void;
  writable: boolean;
  theme: "light" | "dark";
  onToggleTheme: () => void;
}

const MODE_LABELS: Record<AgentExecutionMode, string> = {
  plan: "Plan",
  supervised: "Supervised",
  accept_edits: "AcceptEdits",
  auto: "Auto",
};

function agentDisplayName(agentId: string): string {
  switch (agentId) {
    case "codex":
      return "Codex";
    case "claude":
      return "Claude";
    case "antigravity":
      return "Antigravity";
    case "ollie":
      return "Ollie";
    case "dsh":
      return "DSH";
    default:
      return agentId;
  }
}

function agentColorVar(agentId: string): string {
  switch (agentId) {
    case "codex":
      return "var(--agent-codex)";
    case "claude":
      return "var(--agent-claude)";
    case "antigravity":
      return "var(--agent-antigravity)";
    case "dsh":
      return "var(--agent-dsh)";
    case "ollie":
      return "var(--accent)";
    default:
      return "var(--agent-custom)";
  }
}

export const SessionDrawer: React.FC<SessionDrawerProps> = ({
  open,
  onClose,
  hostName,
  latencyMs,
  desktopKeepAwakeActive,
  desktopOnBattery,
  projects,
  connectedSshIdentities,
  threads,
  runningThreadIds,
  pendingThreadIds,
  activeThreadId,
  projectFilter,
  onSelectProjectFilter,
  onSelectThread,
  onNewThread,
  writable,
  theme,
  onToggleTheme,
}) => {
  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.projectId, p.name);
    return map;
  }, [projects]);

  const filteredThreads = useMemo(
    () =>
      threads.filter((t) =>
        projectFilter === "all"
          ? true
          : projectFilter === "direct"
            ? t.projectId === null
            : t.projectId === projectFilter
      ),
    [threads, projectFilter]
  );

  if (!open) return null;

  return (
    <div
      className="om-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="切换会话与项目"
      onClick={onClose}
    >
      <aside className="om-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="om-drawer-head">
          <div className="om-drawer-brand">
            <span className="om-brand-mini-mark">
              <OllieMark size={20} />
            </span>
            <div className="om-drawer-brand-copy">
              <span className="om-drawer-host">{hostName}</span>
              <span className="om-drawer-sub">进行中的会话 ({threads.length})</span>
            </div>
          </div>
          <div className="om-drawer-head-actions">
            <button
              type="button"
              className="om-btn om-btn-primary om-drawer-new-btn"
              disabled={!writable}
              onClick={() => {
                onClose();
                onNewThread();
              }}
            >
              <Plus size={15} />
              <span>新建</span>
            </button>
            <button
              type="button"
              className="om-icon-btn"
              aria-label="关闭侧边栏"
              onClick={onClose}
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Project Filter Pills */}
        <div className="om-drawer-filters">
          <div className="om-pills" role="tablist" aria-label="按项目筛选">
            <button
              type="button"
              className={`om-pill om-pill-sm ${projectFilter === "all" ? "active" : ""}`}
              onClick={() => onSelectProjectFilter("all")}
            >
              全部 ({threads.length})
            </button>
            {projects.map((p) => {
              const online = isProjectInteractive(p, connectedSshIdentities);
              return (
                <button
                  key={p.projectId}
                  type="button"
                  className={`om-pill om-pill-sm ${projectFilter === p.projectId ? "active" : ""}`}
                  onClick={() => onSelectProjectFilter(p.projectId)}
                >
                  {p.ssh && (
                    <span className={`om-ssh-dot ${online ? "online" : "offline"}`} />
                  )}
                  <span>{p.name}</span>
                </button>
              );
            })}
            <button
              type="button"
              className={`om-pill om-pill-sm ${projectFilter === "direct" ? "active" : ""}`}
              onClick={() => onSelectProjectFilter("direct")}
            >
              单聊
            </button>
          </div>
        </div>

        {/* Thread Fleet List (styled after reference left sidebar) */}
        <div className="om-drawer-list">
          {filteredThreads.length === 0 ? (
            <div className="om-empty-card" style={{ padding: "20px 14px" }}>
              <div className="om-empty-icon">
                <MessageSquare size={18} />
              </div>
              <div className="om-empty-title">当前筛选暂无会话</div>
            </div>
          ) : (
            filteredThreads.map((th) => {
              const isSelected = th.threadId === activeThreadId;
              const isRunning = runningThreadIds.has(th.threadId);
              const isPending = pendingThreadIds.has(th.threadId);
              const projName = th.projectId ? projectNameById.get(th.projectId) : null;
              return (
                <button
                  key={th.threadId}
                  type="button"
                  className={`om-drawer-item${isSelected ? " active" : ""}`}
                  onClick={() => {
                    onSelectThread(th.threadId);
                    onClose();
                  }}
                >
                  <div className="om-drawer-item-top">
                    <span className="om-drawer-item-title">{th.title}</span>
                    {isPending ? (
                      <span className="badge badge-warn">待审批</span>
                    ) : isRunning ? (
                      <span className="badge badge-running">执行中</span>
                    ) : (
                      <span className="badge badge-ok">已完成</span>
                    )}
                  </div>
                  <div className="om-drawer-item-meta">
                    <span
                      style={{
                        color: agentColorVar(th.activeAgentId),
                        fontWeight: 640,
                      }}
                    >
                      {agentDisplayName(th.activeAgentId)}
                    </span>
                    <span>·</span>
                    <span>{MODE_LABELS[th.executionMode]}</span>
                    {projName && (
                      <>
                        <span>·</span>
                        <span className="om-ellipsis">{projName}</span>
                      </>
                    )}
                    {th.worktreeBranch && (
                      <>
                        <span>·</span>
                        <span className="om-meta-tag mono" style={{ maxWidth: 112 }}>
                          <GitBranch size={10} />
                          <span className="om-ellipsis">{th.worktreeBranch}</span>
                        </span>
                      </>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>

        {/* Bottom Remote Telemetry + Theme Footer */}
        <div className="om-drawer-footer">
          <div className="om-drawer-telemetry">
            <span className="om-drawer-tel-row">
              <span className="om-status-dot ok" aria-hidden="true" />
              <span>局域网直连{latencyMs != null ? ` · ${latencyMs}ms` : ""}</span>
            </span>
            <span className="om-drawer-tel-row muted">
              <BatteryCharging size={12} />
              <span>
                {desktopOnBattery ? "电池" : "外接电源"} ·{" "}
                {desktopKeepAwakeActive ? "防休眠生效中" : "允许休眠"}
              </span>
            </span>
          </div>
          <button
            type="button"
            className="om-icon-btn"
            aria-label={theme === "dark" ? "切换浅色主题" : "切换深色主题"}
            onClick={onToggleTheme}
          >
            {theme === "dark" ? <Sun size={18} /> : <Moon size={18} />}
          </button>
        </div>
      </aside>
    </div>
  );
};
