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
import { useI18n } from "../i18n/index.tsx";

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
  const { t } = useI18n();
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
            <span>{t("hero.scratchWorkspace")}</span>
          </>
        )}
      </span>

      <h1>
        {activeProject
          ? t("hero.projectTitle", { project: activeProject.name })
          : t("hero.scratchTitle")}
      </h1>
      <p className="conversation-empty-subtitle">
        {activeProject
          ? t("hero.projectSubtitle", { agent: activeAgentDisplayName })
          : t("hero.scratchSubtitle", { agent: activeAgentDisplayName })}
      </p>

      <div className="conversation-starters">
        <button
          type="button"
          className="starter-card"
          onClick={() => onApplyStarterPrompt(t("hero.starterExplorePrompt"))}
        >
          <span className="starter-card-icon">
            <CodeIcon size={16} />
          </span>
          <span className="starter-card-copy">
            <span className="starter-card-title">{t("hero.starterExploreTitle")}</span>
            <span className="starter-card-desc">{t("hero.starterExploreDesc")}</span>
          </span>
        </button>

        <button
          type="button"
          className="starter-card"
          onClick={() => onApplyStarterPrompt(t("hero.starterDiffPrompt"))}
        >
          <span className="starter-card-icon">
            <GitCompareIcon size={16} />
          </span>
          <span className="starter-card-copy">
            <span className="starter-card-title">{t("hero.starterDiffTitle")}</span>
            <span className="starter-card-desc">{t("hero.starterDiffDesc")}</span>
          </span>
        </button>

        <button
          type="button"
          className="starter-card"
          onClick={() => onApplyStarterPrompt(t("hero.starterPlanPrompt"))}
        >
          <span className="starter-card-icon">
            <LayersIcon size={16} />
          </span>
          <span className="starter-card-copy">
            <span className="starter-card-title">{t("hero.starterPlanTitle")}</span>
            <span className="starter-card-desc">{t("hero.starterPlanDesc")}</span>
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
              <span className="starter-card-title">{t("hero.starterBindTitle")}</span>
              <span className="starter-card-desc">{t("hero.starterBindDesc")}</span>
            </span>
          </button>
        ) : (
          <button
            type="button"
            className="starter-card is-project-cta"
            onClick={() => onApplyStarterPrompt(t("hero.starterTestPrompt"))}
          >
            <span className="starter-card-icon">
              <TerminalIcon size={16} />
            </span>
            <span className="starter-card-copy">
              <span className="starter-card-title">{t("hero.starterTestTitle")}</span>
              <span className="starter-card-desc">{t("hero.starterTestDesc")}</span>
            </span>
          </button>
        )}
      </div>
    </div>
  );
}
