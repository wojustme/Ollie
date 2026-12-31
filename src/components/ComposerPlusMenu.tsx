import { AtSign, Check, FolderClosed, Paperclip, Plus, ScanSearch, X } from "lucide-react";
import { useI18n } from "../i18n";
import { MAX_ATTACHMENTS } from "../ipc/attachmentBatch";
import type {
  AgentExecutionMode,
  AppSettings,
  OllieToolGrant,
  SshBinding,
  ThreadComputerScope,
} from "../ipc/types";
import { ComposerPopover } from "./ComposerPopover";
import { OllieSkillList, type SelectedSkill } from "./OllieSkillPicker";
import { OllieToolList } from "./OllieTools";

export interface ComposerPlusMenuProps {
  disabled: boolean;
  busy: boolean;
  queueEdit: boolean;
  composingBuiltin: boolean;
  ssh?: SshBinding | null;
  // Attachments
  attachmentLabel: string;
  attachmentHint: string;
  attachmentsCount: number;
  attachDisabled: boolean;
  onPickFiles: () => void;
  // Workspace / review actions
  canMentionWorkspace: boolean;
  mentionHint: string | null;
  onMentionInsert: () => void;
  pickingFolder: boolean;
  onPickFolder: () => void;
  reviewerName: string | null;
  reviewAvailable: boolean;
  autoReview: boolean;
  onToggleAutoReview: () => void;
  // Built-in Ollie tools
  toolsSupported: boolean;
  selectedTools: OllieToolGrant[];
  toolsDisabled: boolean;
  onToggleTool: (group: OllieToolGrant) => void;
  settings: AppSettings;
  mode: AgentExecutionMode;
  computerScope?: ThreadComputerScope;
  // Built-in Ollie skills
  projectId: string | null;
  canPickSkill: boolean;
  selectedSkill?: SelectedSkill;
  onPickSkill: (skill: SelectedSkill | null) => void;
}

export function ComposerPlusMenu({
  disabled,
  busy,
  queueEdit,
  composingBuiltin,
  ssh,
  attachmentLabel,
  attachmentHint,
  attachmentsCount,
  attachDisabled,
  onPickFiles,
  canMentionWorkspace,
  mentionHint,
  onMentionInsert,
  pickingFolder,
  onPickFolder,
  reviewerName,
  reviewAvailable,
  autoReview,
  onToggleAutoReview,
  toolsSupported,
  selectedTools,
  toolsDisabled,
  onToggleTool,
  settings,
  mode,
  computerScope,
  projectId,
  canPickSkill,
  selectedSkill,
  onPickSkill,
}: ComposerPlusMenuProps) {
  const { t, locale } = useI18n();
  const zh = locale === "zh-CN";
  const activeCount = selectedTools.length + (selectedSkill ? 1 : 0) + (autoReview ? 1 : 0);
  const label = zh ? "添加附件、工具与技能" : "Add attachments, tools & skills";

  return (
    <ComposerPopover
      label={label}
      title={label}
      buttonClass={`composer-plus-trigger${activeCount > 0 ? " has-active" : ""}`}
      panelClass="ollie-tools-panel composer-plus-panel"
      disabled={disabled}
      trigger={
        <>
          <Plus size={16} />
          {activeCount > 0 && <span className="composer-plus-badge" aria-hidden="true">{activeCount}</span>}
        </>
      }
    >
      {(close) => (
        <>
          <div className="ollie-tools-header">
            <strong>{zh ? "添加内容与工具" : "Add context & tools"}</strong>
            <button
              type="button"
              className="icon-btn config-close"
              title={t("done")}
              aria-label={t("done")}
              onClick={close}
            >
              <X size={15} />
            </button>
          </div>

          <div className="composer-plus-section">
            <button
              type="button"
              className="compose-menu-item"
              title={`${attachmentLabel} · ${composingBuiltin ? attachmentHint + "\n" : ""}${t("attachmentsLimit")}`}
              disabled={attachDisabled || attachmentsCount >= MAX_ATTACHMENTS}
              onClick={() => {
                close();
                onPickFiles();
              }}
            >
              <Paperclip size={15} />
              <span>{attachmentLabel}</span>
              <span className="composer-plus-meta">
                {attachmentsCount > 0 ? `${attachmentsCount}/${MAX_ATTACHMENTS}` : `${MAX_ATTACHMENTS}`}
              </span>
            </button>

            {!queueEdit && canMentionWorkspace && (
              <button
                type="button"
                className="compose-menu-item"
                title={mentionHint ?? t("mentionButtonHint")}
                disabled={busy}
                onClick={() => {
                  close();
                  onMentionInsert();
                }}
              >
                <AtSign size={15} />
                <span>{t("mentionButtonHint")}</span>
              </button>
            )}

            {!queueEdit && !ssh && !composingBuiltin && (
              <button
                type="button"
                className="compose-menu-item"
                disabled={pickingFolder}
                onClick={() => {
                  close();
                  onPickFolder();
                }}
              >
                <FolderClosed size={15} />
                <span>{t("composeFolder")}</span>
              </button>
            )}

            {!queueEdit && reviewerName && (
              <button
                type="button"
                className="compose-menu-item"
                aria-pressed={autoReview}
                disabled={busy || (!autoReview && !reviewAvailable)}
                title={t(reviewAvailable ? "reviewOnceDetail" : "reviewUnavailable", { agent: reviewerName })}
                onClick={() => {
                  close();
                  onToggleAutoReview();
                }}
              >
                <ScanSearch size={15} />
                <span>{t("reviewOnce")} · {reviewerName}</span>
                {autoReview && <Check size={14} className="compose-check" />}
              </button>
            )}
          </div>

          {toolsSupported && (
            <div className="composer-plus-section has-divider">
              <div className="composer-plus-section-title">{t("ollieTools")}</div>
              <OllieToolList
                selected={selectedTools}
                disabled={toolsDisabled}
                toggle={onToggleTool}
                settings={settings}
                mode={mode}
                computerScope={computerScope}
                ssh={ssh}
                onClose={close}
              />
            </div>
          )}

          {composingBuiltin && (
            <div className="composer-plus-section has-divider ollie-skills-panel">
              <div className="composer-plus-section-title">{t("agentTabContext")}</div>
              <OllieSkillList
                projectId={projectId}
                selected={selectedSkill}
                disabled={!canPickSkill}
                pick={onPickSkill}
                onClose={close}
              />
            </div>
          )}
        </>
      )}
    </ComposerPopover>
  );
}
