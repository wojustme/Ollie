/**
 * 工作台单行顶栏组件。
 *
 * 增强特性：
 * - 展示当前会话隔离 Worktree 分支徽标（`wt:ollie/...`）；
 * - 提供「Resume in TUI」一键复制 `ollie --thread <id>` 命令，打通 Web/Desktop -> TUI 接力；
 * - 桌面壳开放全部 5 款白名单外部工具（Cursor / VS Code / Antigravity / Zed / Terminal）；
 * - 提供英文/简体中文一键切换按钮、`⌘K` 全局命令与跨会话搜索入口，以及四态主标签页（对话 / 代码变更 / 审批 / 对比）。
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
  GlobeIcon,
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
import { useI18n } from "../i18n/index.tsx";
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
  const { toggleLocale, t } = useI18n();
  const [copiedTuiCmd, setCopiedTuiCmd] = useState(false);

  const ideEditorOptions: readonly UiSelectOption[] = [
    { value: "cursor", label: t("header.openInCursor") },
    { value: "vscode", label: t("header.openInVsCode") },
    { value: "antigravity", label: t("header.openInAgy") },
    { value: "zed", label: t("header.openInZed") },
    { value: "terminal", label: t("header.openInTerminal") },
  ];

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
            title={t("sidebar.expand")}
            aria-label={t("sidebar.expand")}
          >
            <PanelLeftIcon size={16} />
          </button>
        )}

        <strong className="header-thread-title">
          {activeThread ? activeThread.title : t("header.newSession")}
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
        ) : (
          <>
            <span className="header-context-pill">
              <SparklesIcon size={12} />
              <span>{t("header.scratch")}</span>
            </span>
            {projectsCount > 0 && !activeThread?.runningTurnId && (
              <UiSelect
                label={t("header.promoteToProject")}
                ariaLabel={t("header.promoteAria")}
                value=""
                placeholder={t("header.promoteToProject")}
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
        )}

        {activeThreadCheckpoint && (
          <span
            className="header-compaction-pill"
            title={t("header.compactedTitle", {
              turns: activeThreadCheckpoint.coveredTurnCount,
              tokens: formatCompactTokens(activeThreadCheckpoint.savedTokens),
            })}
          >
            <ArchiveIcon size={12} />
            <span>{t("header.compacted")}</span>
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
          title={t("header.searchTitle")}
        >
          <SearchIcon size={13} />
          <kbd className="kbd-hint">⌘K</kbd>
        </button>

        {/* 中 / EN 语言切换快捷按钮 */}
        <button
          type="button"
          className="btn btn-secondary header-lang-btn"
          onClick={toggleLocale}
          title={t("common.languageSwitchTo")}
          aria-label={t("common.languageSwitchTo")}
        >
          <GlobeIcon size={13} />
          <span>{t("common.languageShort")}</span>
        </button>

        {/* 一键复制在 TUI 中续接该会话的命令 */}
        {activeThread && (
          <button
            type="button"
            className="btn btn-secondary header-tui-btn"
            onClick={handleCopyTuiCommand}
            title={t("header.tuiTitle", { cmd: buildResumeInTuiCommand(activeThread.threadId) })}
          >
            {copiedTuiCmd ? <CheckIcon size={13} /> : <TerminalIcon size={13} />}
            <span>{copiedTuiCmd ? t("header.tuiCopied") : t("header.tuiLabel")}</span>
          </button>
        )}

        {/* Tauri 桌面壳专属：支持全部 5 款白名单外部 IDE / 终端在 Worktree 目录打开 */}
        {bridge && activeProject && (
          <div className="ide-actions">
            <button
              type="button"
              className="btn btn-secondary"
              title={t("header.openPathInCursor", {
                path: activeWorktree?.path ?? activeProject.repoRootPath,
              })}
              onClick={() => onOpenExternalIde("cursor")}
            >
              <CodeIcon size={13} />
              <span>Cursor</span>
            </button>
            <UiSelect
              label={t("header.openInExternal")}
              ariaLabel={t("header.openInExternalAria")}
              value=""
              placeholder={t("header.openIn")}
              size="compact"
              side="bottom"
              align="end"
              options={ideEditorOptions}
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
          title={t("header.accountsTitle")}
        >
          <KeyRoundIcon size={13} />
          <span>{t("header.accounts")}</span>
          {accountsCount > 0 && <span className="tab-count">{accountsCount}</span>}
        </button>

        <div className="tabs" role="tablist" aria-label={t("header.tabsAria")}>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "chat"}
            className={`tab-btn ${activeTab === "chat" ? "active" : ""}`}
            onClick={() => onSelectTab("chat")}
          >
            <MessageSquareIcon size={14} />
            <span>{t("header.tabChat")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "diff"}
            className={`tab-btn ${activeTab === "diff" ? "active" : ""}`}
            onClick={() => onSelectTab("diff")}
          >
            <GitCompareIcon size={14} />
            <span>{t("header.tabDiff")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "approvals"}
            className={`tab-btn ${activeTab === "approvals" ? "active" : ""}`}
            onClick={() => onSelectTab("approvals")}
          >
            <ShieldAlertIcon size={14} />
            <span>{t("header.tabApprovals")}</span>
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
            <span>{t("header.tabArena")}</span>
          </button>
        </div>
      </div>
    </header>
  );
}
