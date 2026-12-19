/**
 * 空会话欢迎 Hero 舞台组件。
 *
 * 用于无激活会话或激活会话尚未产生任何回合时的居中引导：
 * - 区分「已绑定 Git 项目」与「零摩擦 Scratch 草稿工作区」两套上下文文案；
 * - 提供 2×2 快捷启动卡片，一键填充结构化任务提示词或引导绑定本地代码仓库。
 */

import type { ProjectRecord } from "@ollie/contracts";
import {
  CodeIcon,
  FolderGitIcon,
  GitCompareIcon,
  LayersIcon,
  SparklesIcon,
  TerminalIcon,
} from "../components/index.ts";

export interface EmptyThreadHeroProps {
  /** 当前会话关联的项目；Scratch 模式下为 `null`。 */
  activeProject: ProjectRecord | null;
  /** 当前选中 Agent 的展示名，用于提示用户即将对话的执行引擎。 */
  activeAgentDisplayName: string;
  /** 将快捷卡片模板写入输入框并聚焦编辑器。 */
  onApplyStarterPrompt: (prompt: string) => void;
  /** 打开绑定本地 Git 仓库弹窗。 */
  onOpenCreateProject: () => void;
}

export function EmptyThreadHero({
  activeProject,
  activeAgentDisplayName,
  onApplyStarterPrompt,
  onOpenCreateProject,
}: EmptyThreadHeroProps) {
  return (
    <div className="conversation-empty">
      <div className="empty-symbol">
        {activeProject ? (
          <FolderGitIcon size={26} />
        ) : (
          <img src="/icon-192.png" alt="Ollie" />
        )}
      </div>

      <span className={`empty-context-badge ${activeProject ? "is-project" : "is-scratch"}`}>
        {activeProject ? (
          <>
            <FolderGitIcon size={13} />
            <span>{activeProject.name}</span>
          </>
        ) : (
          <>
            <SparklesIcon size={13} />
            <span>Scratch Workspace</span>
          </>
        )}
      </span>

      <h1>
        {activeProject
          ? `What would you like to build in ${activeProject.name}?`
          : "What would you like to work on?"}
      </h1>
      <p className="conversation-empty-subtitle">
        {activeProject
          ? `Running with ${activeAgentDisplayName} in an isolated workspace. Choose a quick start below or type your task.`
          : `Start chatting right away with ${activeAgentDisplayName}, or bind a local repository for Git worktrees and live diff tracking.`}
      </p>

      <div className="conversation-starters">
        <button
          type="button"
          className="starter-card"
          onClick={() =>
            onApplyStarterPrompt(
              "Explore the repository structure, key modules, and main entry points, then summarize the architecture.",
            )
          }
        >
          <span className="starter-card-icon">
            <CodeIcon size={16} />
          </span>
          <span className="starter-card-copy">
            <span className="starter-card-title">Explore codebase</span>
            <span className="starter-card-desc">
              Summarize architecture &amp; entry points
            </span>
          </span>
        </button>

        <button
          type="button"
          className="starter-card"
          onClick={() =>
            onApplyStarterPrompt(
              "Review the current Git status and uncommitted changes, identify any bugs or edge cases, and suggest concrete improvements.",
            )
          }
        >
          <span className="starter-card-icon">
            <GitCompareIcon size={16} />
          </span>
          <span className="starter-card-copy">
            <span className="starter-card-title">Review Git diff</span>
            <span className="starter-card-desc">
              Inspect uncommitted changes &amp; suggest fixes
            </span>
          </span>
        </button>

        <button
          type="button"
          className="starter-card"
          onClick={() =>
            onApplyStarterPrompt(
              "Help me plan a clean, step-by-step refactor before editing any files. Ask clarifying questions if anything is ambiguous.",
            )
          }
        >
          <span className="starter-card-icon">
            <LayersIcon size={16} />
          </span>
          <span className="starter-card-copy">
            <span className="starter-card-title">Plan a refactor</span>
            <span className="starter-card-desc">
              Break down a task step-by-step first
            </span>
          </span>
        </button>

        {!activeProject ? (
          <button
            type="button"
            className="starter-card is-project-cta"
            onClick={onOpenCreateProject}
          >
            <span className="starter-card-icon">
              <FolderGitIcon size={16} />
            </span>
            <span className="starter-card-copy">
              <span className="starter-card-title">Bind a local project</span>
              <span className="starter-card-desc">
                Pick a folder for Git worktrees &amp; diffs
              </span>
            </span>
          </button>
        ) : (
          <button
            type="button"
            className="starter-card is-project-cta"
            onClick={() =>
              onApplyStarterPrompt(
                "Run the project test suite and typechecker, then diagnose and fix any failures.",
              )
            }
          >
            <span className="starter-card-icon">
              <TerminalIcon size={16} />
            </span>
            <span className="starter-card-copy">
              <span className="starter-card-title">Run &amp; verify tests</span>
              <span className="starter-card-desc">
                Execute test suite and diagnose failures
              </span>
            </span>
          </button>
        )}
      </div>
    </div>
  );
}
