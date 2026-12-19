/**
 * 工作台底部悬浮圆角输入坞（Composer Dock）组件。
 *
 * 聚合了 Ollie 标志性的底部交互体验：
 * - 拖拽文件上传虚线蒙层（`isDragOverComposer`）与隐藏多文件选择器；
 * - 草稿附件预览条（`DraftAttachmentList`，支持图片缩略图、进度条、移除与单文件重试）；
 * - 实时所见即所得 Markdown 富文本编辑器（`MarkdownComposer`，支持粘贴图片自动上传）；
 * - 底部工具栏：左侧为 `ModelSettingsPopover`（切换 Agent / 模型 / 推理档位 / 模式）、
 *   `ComposerFormatMenu`（`Aa` 格式浮层）与曲别针附件按钮；右侧为输入区展开切换与
 *   `ComposerSendGroup`（运行中同时提供暖红 `Stop` 中断按钮与 `Live Steer` 分裂发送按钮）。
 */

import { useState, type ChangeEvent } from "react";
import type { AgentId, ThreadRecord, TurnPlanStep } from "@ollie/contracts";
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
  type DraftAttachmentItem,
  type MarkdownComposerHandle,
  type ModelSettingsAgentItem,
  type SendShortcut,
} from "../components/index.ts";
import type { ComposerDragHandlers } from "../hooks/useAttachmentUpload.ts";
import { formatEffortLabel, type ResolvedAgentConfig } from "./helpers.ts";

export interface ComposerDockProps {
  composerRef: React.RefObject<MarkdownComposerHandle | null>;
  composerText: string;
  onComposerTextChange: (markdown: string) => void;
  activeThread: ThreadRecord | null;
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
  const [composerExpanded, setComposerExpanded] = useState(false);

  const isRunning = Boolean(activeThread?.runningTurnId);
  const shortcutHint = sendShortcut === "enter" ? "Enter" : "Cmd/Ctrl+Enter";
  const submitLabel = isRunning
    ? "Live Steer"
    : activeThread
      ? "Run Turn"
      : "Start Scratch";

  const placeholder = isRunning
    ? `Agent is running — type live steering guidance and press ${shortcutHint}...`
    : activeThread
      ? `Describe a task for ${agentConfig.agentDisplayName} (${shortcutHint} to send)...`
      : `Ask ${agentConfig.agentDisplayName} anything to start a Scratch session (${shortcutHint})...`;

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
            <span>Drop files or images to attach</span>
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
              ? `Message ${agentConfig.agentDisplayName}`
              : "Start a Scratch session"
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
              effortLabel={formatEffortLabel}
              agentMode={agentConfig.mode}
              availableModes={agentConfig.availableModes}
              maxExecutionMode={agentConfig.maxExecutionMode}
              refreshingModels={refreshingModels}
              {...(onRefreshModels ? { onRefreshModels } : {})}
              side="top"
              title={activeThread ? "Session Model Settings" : "New Scratch Session"}
              hint={
                activeThread
                  ? "Applies to this thread and subsequent turns"
                  : "Applies when your Scratch session starts"
              }
              onSelectAgent={(id) => onSelectAgent(id as AgentId)}
              onSelectModel={onSelectModel}
              onSelectEffort={onSelectEffort}
              onSelectMode={onSelectMode}
            />

            <ComposerFormatMenu
              sendShortcut={sendShortcut}
              onFormat={(fmt, href) => composerRef.current?.format(fmt, href)}
            />

            <button
              type="button"
              className="composer-tool composer-attach-btn"
              aria-label="Attach files or images"
              title="Attach files or images (or paste / drag & drop)"
              onClick={() => fileInputRef.current?.click()}
            >
              <PaperclipIcon size={15} />
              {draftAttachments.length > 0 && (
                <span className="composer-tool-badge">{draftAttachments.length}</span>
              )}
            </button>
          </div>

          <div className="composer-actions">
            <button
              type="button"
              className="composer-tool"
              aria-expanded={composerExpanded}
              aria-label={composerExpanded ? "Collapse composer" : "Expand composer"}
              title={composerExpanded ? "Collapse composer" : "Expand composer"}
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
