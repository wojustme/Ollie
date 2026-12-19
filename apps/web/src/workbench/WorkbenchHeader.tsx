/**
 * 工作台单行顶栏组件。
 *
 * 布局结构：
 * - 左侧：侧栏展开按钮（折叠时出现）、当前会话标题、上下文归属徽标（Project / Scratch）、
 *   Scratch 升级绑定项目下拉（`Promote to project…`）以及 Cold L1 压缩检查点徽标；
 * - 右侧：桌面端外部 IDE 快捷启动按钮（Cursor / VS Code / AGY，仅 Tauri 壳且绑定项目时展示）
 *   以及带待审批角标的三态分段标签页（Conversation / Git Diff / Approvals）。
 */

import type {
  CompactionCheckpointRecord,
  DesktopBridge,
  ExternalEditorId,
  ProjectRecord,
  ThreadRecord,
} from "@ollie/contracts";
import {
  ArchiveIcon,
  CodeIcon,
  FolderGitIcon,
  GitCompareIcon,
  KeyRoundIcon,
  MessageSquareIcon,
  PanelLeftIcon,
  ShieldAlertIcon,
  SparklesIcon,
  TerminalIcon,
  UiSelect,
  formatCompactTokens,
  type UiSelectOption,
} from "../components/index.ts";
import type { WorkbenchTab } from "./types.ts";

export interface WorkbenchHeaderProps {
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  activeThread: ThreadRecord | null;
  activeProject: ProjectRecord | null;
  projectsCount: number;
  activeThreadCheckpoint: CompactionCheckpointRecord | null;
  promoteOptions: readonly UiSelectOption[];
  onAssignProject: (projectId: string) => void;
  bridge: DesktopBridge | null;
  onOpenExternalIde: (editor: ExternalEditorId) => void;
  activeTab: WorkbenchTab;
  onSelectTab: (tab: WorkbenchTab) => void;
  pendingApprovalsCount: number;
  accountsCount: number;
  onOpenAccounts: () => void;
}

export function WorkbenchHeader({
  sidebarCollapsed,
  onExpandSidebar,
  activeThread,
  activeProject,
  projectsCount,
  activeThreadCheckpoint,
  promoteOptions,
  onAssignProject,
  bridge,
  onOpenExternalIde,
  activeTab,
  onSelectTab,
  pendingApprovalsCount,
  accountsCount,
  onOpenAccounts,
}: WorkbenchHeaderProps) {
  return (
    <header className="main-header">
      <div className="header-left">
        {sidebarCollapsed && (
          <button
            type="button"
            className="btn btn-icon"
            onClick={onExpandSidebar}
            title="Expand sidebar"
            aria-label="Expand sidebar"
          >
            <PanelLeftIcon size={16} />
          </button>
        )}

        <strong className="header-thread-title">
          {activeThread ? activeThread.title : "New Session"}
        </strong>

        {activeProject ? (
          <span className="header-context-pill is-project" title={activeProject.repoRootPath}>
            <FolderGitIcon size={13} />
            <span>{activeProject.name}</span>
          </span>
        ) : activeThread ? (
          <>
            <span className="header-context-pill">
              <SparklesIcon size={12} />
              <span>Scratch</span>
            </span>
            {/* 仅当存在已绑定项目且当前会话空闲时允许把 Scratch 升级归属到项目 */}
            {projectsCount > 0 && !activeThread.runningTurnId && (
              <UiSelect
                label="Promote to project"
                ariaLabel="Promote scratch thread to project"
                value=""
                placeholder="Promote to project…"
                size="compact"
                side="bottom"
                align="start"
                className="header-promote-select"
                options={promoteOptions}
                onValueChange={(value) => {
                  if (value) onAssignProject(value);
                }}
              />
            )}
          </>
        ) : null}

        {/* Cold L1 历史压缩检查点提示徽标 */}
        {activeThreadCheckpoint && (
          <span
            className="header-compaction-pill"
            title={`Cold L1 checkpoint · covers ${activeThreadCheckpoint.coveredTurnCount} turns · saved ${formatCompactTokens(activeThreadCheckpoint.savedTokens)} tokens`}
          >
            <ArchiveIcon size={12} />
            <span>L1 Compacted</span>
            <span className="header-compaction-meta">
              {activeThreadCheckpoint.coveredTurnCount}t
            </span>
          </span>
        )}
      </div>

      <div className="header-right">
        {/* Tauri 桌面壳专属：在外部 IDE 中直接打开当前项目仓库 */}
        {bridge && activeProject && (
          <div className="ide-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => onOpenExternalIde("cursor")}
            >
              <CodeIcon size={13} />
              <span>Cursor</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => onOpenExternalIde("vscode")}
            >
              <CodeIcon size={13} />
              <span>VS Code</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => onOpenExternalIde("antigravity")}
            >
              <TerminalIcon size={13} />
              <span>AGY</span>
            </button>
          </div>
        )}

        <button
          type="button"
          className="header-accounts-btn"
          onClick={onOpenAccounts}
          title="Manage BYOS agent accounts"
        >
          <KeyRoundIcon size={13} />
          <span>Accounts</span>
          {accountsCount > 0 && <span className="tab-count">{accountsCount}</span>}
        </button>

        <div className="tabs" role="tablist" aria-label="Workbench views">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "chat"}
            className={`tab-btn ${activeTab === "chat" ? "active" : ""}`}
            onClick={() => onSelectTab("chat")}
          >
            <MessageSquareIcon size={14} />
            <span>Conversation</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "diff"}
            className={`tab-btn ${activeTab === "diff" ? "active" : ""}`}
            onClick={() => onSelectTab("diff")}
          >
            <GitCompareIcon size={14} />
            <span>Git Diff</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "approvals"}
            className={`tab-btn ${activeTab === "approvals" ? "active" : ""}`}
            onClick={() => onSelectTab("approvals")}
          >
            <ShieldAlertIcon size={14} />
            <span>Approvals</span>
            <span className={`tab-count ${pendingApprovalsCount > 0 ? "has-pending" : ""}`}>
              {pendingApprovalsCount}
            </span>
          </button>
        </div>
      </div>
    </header>
  );
}
