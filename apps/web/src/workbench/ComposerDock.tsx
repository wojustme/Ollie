/**
 * 工作台底部悬浮圆角输入坞（Composer Dock）组件。
 *
 * 聚合了 Ollie 标志性的底部交互体验：
 * - 拖拽文件上传虚线蒙层（`isDragOverComposer`）与隐藏多文件选择器；
 * - 草稿附件预览条（`DraftAttachmentList`，支持图片缩略图、进度条、移除与单文件重试）；
 * - 实时所见即所得 Markdown 富文本编辑器（`MarkdownComposer`，支持粘贴图片自动上传）；
 * - 底部工具栏：左侧为 `ModelSettingsPopover`（切换 Agent / 模型 / 推理档位）、
 *   `ComposerFormatMenu`（`Aa` 格式浮层）与曲别针附件按钮；右侧为执行模式下拉（受项目最高模式上限约束）、
 *   输入区展开切换与 `ComposerSendGroup`（运行中同时提供暖红 `Stop` 中断按钮与 `Live Steer` 分裂发送按钮）。
 */

import { useMemo, useState, type ChangeEvent } from "react";
import {
  executionModeRank,
  normalizeAgentExecutionMode,
  type AgentId,
  type ProjectRecord,
  type ThreadRecord,
  type TurnPlanStep,
} from "@ollie/contracts";
import {
  ComposerFormatMenu,
  ComposerSendGroup,
  DraftAttachmentList,
  MarkdownComposer,
  Maximize2Icon,
  Minimize2Icon,
  ModelSettingsPopover,
  PaperclipIcon,
  TurnPlanDrawer,
  UiSelect,
  type DraftAttachmentItem,
  type MarkdownComposerHandle,
  type ModelSettingsAgentItem,
  type SendShortcut,
  type UiSelectOption,
} from "../components/index.ts";
import type { ComposerDragHandlers } from "../hooks/useAttachmentUpload.ts";
import { useI18n } from "../i18n/index.tsx";
import {
  formatEffortLabel,
  getLocalizedModeOptions,
  type ResolvedAgentConfig,
} from "./helpers.ts";

export interface ComposerDockProps {
  composerRef: React.RefObject<MarkdownComposerHandle | null>;
  composerText: string;
  onComposerTextChange: (markdown: string) => void;
  activeThread: ThreadRecord | null;
  activeProject?: ProjectRecord | null;
  /** 已解析的当前生效 Agent / 模型 / 推理档位 / 模式配置。 */
  agentConfig: ResolvedAgentConfig;
  /** 供模型配置浮层展示的 5 大内置 CLI Agent 选项列表。 */
  agentItems: readonly ModelSettingsAgentItem[];
  onSelectAgent: (agentId: AgentId) => void;
  onSelectModel: (modelId: string) => void;
  onSelectEffort: (effort: string) => void;
  onSelectMode: (mode: string) => void;
  refreshingModels?: boolean;
  onRefreshModels?: () => void;
  activePlanSteps?: readonly TurnPlanStep[];
  sendShortcut: SendShortcut;
  onSendShortcutChange: (next: SendShortcut) => void;
  canSubmit: boolean;
  stoppingTurn: boolean;
  onSubmit: () => void;
  onStop: () => void;
  // 附件上传与拖拽交互 props
  httpBaseUrl: string;
  authToken: string | null;
  draftAttachments: readonly DraftAttachmentItem[];
  isDragOverComposer: boolean;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  dragHandlers: ComposerDragHandlers;
  onAttachFiles: (files: File[]) => void;
  onFileInputChange: (event: ChangeEvent<HTMLInputElement>) => void;
  onRemoveDraftAttachment: (id: string) => void;
  onRetryDraftAttachment: (id: string) => void;
}

export function ComposerDock({
  composerRef,
  composerText,
  onComposerTextChange,
  activeThread,
  activeProject = null,
  agentConfig,
  agentItems,
  onSelectAgent,
  onSelectModel,
  onSelectEffort,
  onSelectMode,
  refreshingModels = false,
  onRefreshModels,
  activePlanSteps = [],
  sendShortcut,
  onSendShortcutChange,
  canSubmit,
  stoppingTurn,
  onSubmit,
  onStop,
  httpBaseUrl,
  authToken,
  draftAttachments,
  isDragOverComposer,
  fileInputRef,
  dragHandlers,
  onAttachFiles,
  onFileInputChange,
  onRemoveDraftAttachment,
  onRetryDraftAttachment,
}: ComposerDockProps) {
  const { locale, t } = useI18n();
  const [composerExpanded, setComposerExpanded] = useState(false);

  const isRunning = Boolean(activeThread?.runningTurnId);
  const shortcutHint = sendShortcut === "enter" ? "Enter" : "⌘↵ / Ctrl+Enter";
  const submitLabel = isRunning
    ? t("composer.liveSteer")
    : activeThread || activeProject
      ? t("composer.runTurn")
      : t("composer.startScratch");

  const placeholder = isRunning
    ? t("composer.placeholderRunning", { shortcut: shortcutHint })
    : activeThread
      ? t("composer.placeholderThread", { agent: agentConfig.agentDisplayName, shortcut: shortcutHint })
      : activeProject
        ? t("composer.placeholderProject", {
            agent: agentConfig.agentDisplayName,
            project: activeProject.name,
            shortcut: shortcutHint,
          })
        : t("composer.placeholderScratch", {
            agent: agentConfig.agentDisplayName,
            shortcut: shortcutHint,
          });

  /** 按当前界面语言与项目最高执行模式上限，组装输入栏右侧「执行模式」下拉选项。 */
  const modeOptions = useMemo<UiSelectOption[]>(() => {
    const localizedModes = getLocalizedModeOptions(locale);
    const maxMode = agentConfig.maxExecutionMode;
    const maxModeDisplay = maxMode
      ? (localizedModes.find((m) => m.id === maxMode)?.displayName ?? maxMode)
      : "";
    return localizedModes.map((mode) => {
      const capped =
        Boolean(maxMode) &&
        executionModeRank(normalizeAgentExecutionMode(mode.id, "supervised")) >
          executionModeRank(maxMode!);
      const option: UiSelectOption = {
        value: mode.id,
        label: mode.displayName,
        ...(capped ? { disabled: true } : {}),
      };
      if (capped) {
        option.description = t("modelSettings.cappedDesc", { mode: maxModeDisplay });
        option.badge = { label: t("modelSettings.capped"), tone: "muted" };
      } else if (mode.description) {
        option.description = mode.description;
      }
      return option;
    });
  }, [agentConfig.maxExecutionMode, locale, t]);

  return (
    <footer className="compose-dock">
      {activePlanSteps.length > 0 && <TurnPlanDrawer steps={activePlanSteps} />}
      <div
        className={`composer-shell ${composerExpanded ? "composer-expanded" : ""} ${
          isDragOverComposer ? "is-drag-over" : ""
        }`}
        {...dragHandlers}
      >
        {isDragOverComposer && (
          <div className="composer-drop-overlay" aria-hidden="true">
            <PaperclipIcon size={18} />
            <span>{t("composer.dropOverlay")}</span>
          </div>
        )}

        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={onFileInputChange}
        />

        <DraftAttachmentList
          items={draftAttachments}
          httpBaseUrl={httpBaseUrl}
          authToken={authToken}
          onRemove={onRemoveDraftAttachment}
          onRetry={onRetryDraftAttachment}
        />

        <MarkdownComposer
          ref={composerRef}
          value={composerText}
          onChange={onComposerTextChange}
          onSubmit={onSubmit}
          onPasteFiles={onAttachFiles}
          sendShortcut={sendShortcut}
          expanded={composerExpanded}
          placeholder={placeholder}
          label={
            activeThread
              ? t("composer.ariaThread", { agent: agentConfig.agentDisplayName })
              : activeProject
                ? t("composer.ariaProject", {
                    agent: agentConfig.agentDisplayName,
                    project: activeProject.name,
                  })
                : t("composer.ariaScratch")
          }
        />

        <div className="composer-toolbar">
          <div className="composer-controls">
            <ModelSettingsPopover
              agentId={agentConfig.agentId}
              agentDisplayName={agentConfig.agentDisplayName}
              agents={agentItems}
              modelId={agentConfig.modelId}
              modelDisplayName={agentConfig.modelDisplayName}
              models={agentConfig.availableModels}
              reasoningEffort={agentConfig.effort}
              availableEfforts={agentConfig.availableEfforts}
              effortLabel={(effort) => formatEffortLabel(effort, locale)}
              refreshingModels={refreshingModels}
              {...(onRefreshModels ? { onRefreshModels } : {})}
              side="top"
              title={
                activeThread
                  ? t("composer.settingsThreadTitle")
                  : activeProject
                    ? t("composer.settingsProjectTitle", { project: activeProject.name })
                    : t("composer.settingsScratchTitle")
              }
              hint={
                activeThread
                  ? t("composer.settingsThreadHint")
                  : activeProject
                    ? t("composer.settingsProjectHint", { project: activeProject.name })
                    : t("composer.settingsScratchHint")
              }
              onSelectAgent={(id) => onSelectAgent(id as AgentId)}
              onSelectModel={onSelectModel}
              onSelectEffort={onSelectEffort}
            />

            <ComposerFormatMenu
              sendShortcut={sendShortcut}
              onFormat={(fmt, href) => composerRef.current?.format(fmt, href)}
            />

            <button
              type="button"
              className="composer-tool composer-attach-btn"
              aria-label={t("composer.attachAria")}
              title={t("composer.attachTitle")}
              onClick={() => fileInputRef.current?.click()}
            >
              <PaperclipIcon size={15} />
              {draftAttachments.length > 0 && (
                <span className="composer-tool-badge">{draftAttachments.length}</span>
              )}
            </button>
          </div>

          <div className="composer-actions">
            <UiSelect
              label={t("modelSettings.executionMode")}
              ariaLabel={t("modelSettings.executionMode")}
              value={agentConfig.mode}
              options={modeOptions}
              onValueChange={onSelectMode}
              disabled={modeOptions.length === 0}
              placeholder={t("common.default")}
              size="compact"
              side="top"
              align="end"
              className="composer-mode-select"
              menuClassName="composer-mode-menu"
            />

            <button
              type="button"
              className="composer-tool"
              aria-expanded={composerExpanded}
              aria-label={composerExpanded ? t("composer.collapse") : t("composer.expand")}
              title={composerExpanded ? t("composer.collapse") : t("composer.expand")}
              onClick={() => setComposerExpanded((v) => !v)}
            >
              {composerExpanded ? <Minimize2Icon size={15} /> : <Maximize2Icon size={15} />}
            </button>

            <ComposerSendGroup
              label={submitLabel}
              disabled={!canSubmit}
              isRunning={isRunning}
              stopping={stoppingTurn}
              shortcut={sendShortcut}
              onShortcutChange={onSendShortcutChange}
              onSubmit={onSubmit}
              onStop={onStop}
            />
          </div>
        </div>
      </div>
    </footer>
  );
}
