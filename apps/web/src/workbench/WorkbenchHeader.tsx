/**
 * 工作台单行顶栏组件。
 *
 * 增强特性：
 * - 展示当前会话隔离 Worktree 分支徽标（`wt:ollie/...`）；
 * - 提供「Resume in TUI」一键复制 `ollie --thread <id>` 命令，打通 Web/Desktop -> TUI 接力；
 * - 桌面壳开放全部 5 款白名单外部工具（Cursor / VS Code / AGY / Zed / Terminal）；
 * - 提供 `⌘K` 全局命令与跨会话搜索快捷入口，以及四态主标签页（Conversation / Git Diff / Approvals / Arena）。
 */

import { useState } from "react";
import type {
  CompactionCheckpointRecord,
  DesktopBridge,
  ExternalEditorId,
  ProjectRecord,
  ThreadRecord,
  WorktreeRecord,
} from "@ollie/contracts";
import {
  ArchiveIcon,
  CheckIcon,
  CodeIcon,
  FolderGitIcon,
  GitCompareIcon,
  KeyRoundIcon,
  MessageSquareIcon,
  PanelLeftIcon,
  SearchIcon,
  ShieldAlertIcon,
  SparklesIcon,
  TerminalIcon,
  UiSelect,
  formatCompactTokens,
  type UiSelectOption,
} from "../components/index.ts";
import type { WorkbenchTab } from "./types.ts";
import { buildResumeInTuiCommand } from "./urlAuth.ts";

export interface WorkbenchHeaderProps {
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  activeThread: ThreadRecord | null;
  activeProject: ProjectRecord | null;
  activeWorktree: WorktreeRecord | null;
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
  onOpenCommandPalette: () => void;
}

const IDE_EDITOR_OPTIONS: readonly UiSelectOption[] = [
  { value: "cursor", label: "Open in Cursor" },
  { value: "vscode", label: "Open in VS Code" },
  { value: "antigravity", label: "Open in AGY" },
  { value: "zed", label: "Open in Zed" },
  { value: "terminal", label: "Open in Terminal" },
];

export function WorkbenchHeader({
  sidebarCollapsed,
  onExpandSidebar,
  activeThread,
  activeProject,
  activeWorktree,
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
  onOpenCommandPalette,
}: WorkbenchHeaderProps) {
  const [copiedTuiCmd, setCopiedTuiCmd] = useState(false);

  const handleCopyTuiCommand = () => {
    if (!activeThread) return;
    const cmd = buildResumeInTuiCommand(activeThread.threadId);
    void navigator.clipboard?.writeText(cmd).then(() => {
      setCopiedTuiCmd(true);
      window.setTimeout(() => setCopiedTuiCmd(false), 1800);
    });
  };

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
          <span
            className="header-context-pill is-project"
            title={activeWorktree ? `${activeWorktree.path} (${activeWorktree.branchName})` : activeProject.repoRootPath}
          >
            <FolderGitIcon size={13} />
            <span>{activeProject.name}</span>
            {activeWorktree && (
              <code className="header-wt-branch">{activeWorktree.branchName}</code>
            )}
          </span>
        ) : activeThread ? (
          <>
            <span className="header-context-pill">
              <SparklesIcon size={12} />
              <span>Scratch</span>
            </span>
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
        {/* ⌘K 全局命令面板与跨会话全文搜索触发器 */}
        <button
          type="button"
          className="btn btn-secondary header-palette-btn"
          onClick={onOpenCommandPalette}
          title="Search all threads & quick commands (⌘K)"
        >
          <SearchIcon size={13} />
          <kbd className="kbd-hint">⌘K</kbd>
        </button>

        {/* 一键复制在 TUI 中续接该会话的命令 */}
        {activeThread && (
          <button
            type="button"
            className="btn btn-secondary header-tui-btn"
            onClick={handleCopyTuiCommand}
            title={`Copy: ${buildResumeInTuiCommand(activeThread.threadId)}`}
          >
            {copiedTuiCmd ? <CheckIcon size={13} /> : <TerminalIcon size={13} />}
            <span>{copiedTuiCmd ? "Copied" : "TUI"}</span>
          </button>
        )}

        {/* Tauri 桌面壳专属：支持全部 5 款白名单外部 IDE / 终端在 Worktree 目录打开 */}
        {bridge && activeProject && (
          <div className="ide-actions">
            <button
              type="button"
              className="btn btn-secondary"
              title={`Open ${activeWorktree?.path ?? activeProject.repoRootPath} in Cursor`}
              onClick={() => onOpenExternalIde("cursor")}
            >
              <CodeIcon size={13} />
              <span>Cursor</span>
            </button>
            <UiSelect
              label="Open in external tool"
              ariaLabel="Open worktree in external editor or terminal"
              value=""
              placeholder="Open in…"
              size="compact"
              side="bottom"
              align="end"
              options={IDE_EDITOR_OPTIONS}
              onValueChange={(value) => {
                if (value) onOpenExternalIde(value as ExternalEditorId);
              }}
            />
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
            <span>Chat</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "diff"}
            className={`tab-btn ${activeTab === "diff" ? "active" : ""}`}
            onClick={() => onSelectTab("diff")}
          >
            <GitCompareIcon size={14} />
            <span>Diff</span>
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
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "arena"}
            className={`tab-btn ${activeTab === "arena" ? "active" : ""}`}
            onClick={() => onSelectTab("arena")}
          >
            <SparklesIcon size={14} />
            <span>Arena</span>
          </button>
        </div>
      </div>
    </header>
  );
}
