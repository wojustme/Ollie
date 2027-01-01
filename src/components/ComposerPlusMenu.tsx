import { AtSign, Check, FolderClosed, Plus, ScanSearch, Settings2, X } from "lucide-react";
import { useI18n } from "../i18n";
import { isBuiltinMcpCli } from "../ipc/ollieTools";
import { storeActions } from "../ipc/store";
import type {
  AgentExecutionMode,
  AppSettings,
  OllieToolGrant,
  SshBinding,
  ThreadComputerScope,
} from "../ipc/types";
import { ComposerPopover } from "./ComposerPopover";
import { OllieSkillList, type SelectedSkill } from "./OllieSkillPicker";
import { OllieToolList, PrototypeToolStatusRow } from "./OllieTools";

export interface ComposerPlusMenuProps {
  disabled: boolean;
  busy: boolean;
  queueEdit: boolean;
  composingBuiltin: boolean;
  agentId: string;
  ssh?: SshBinding | null;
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
  agentId,
  ssh,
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
  const hasQuickActions = !queueEdit && (canMentionWorkspace || (!ssh && !composingBuiltin) || !!reviewerName);
  const hasTools = toolsSupported;
  const hasCliPrototypeRow = !queueEdit && !composingBuiltin && isBuiltinMcpCli(agentId);
  const hasSkills = composingBuiltin;
  if (!hasQuickActions && !hasTools && !hasCliPrototypeRow && !hasSkills) return null;

  const activeCount = selectedTools.length + (selectedSkill ? 1 : 0) + (autoReview ? 1 : 0);
  const label = zh ? "工具、技能与更多操作" : "Tools, skills & actions";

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
            <strong>{zh ? "工具与更多操作" : "Tools & actions"}</strong>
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

          {hasQuickActions && (
            <div className="composer-plus-section">
              {canMentionWorkspace && (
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

              {!ssh && !composingBuiltin && (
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

              {reviewerName && (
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
          )}

          {hasTools && (
            <div className={`composer-plus-section${hasQuickActions ? " has-divider" : ""}`}>
              <div className="composer-plus-section-title">{t("ollieTools")}</div>
              <OllieToolList
                selected={selectedTools}
                disabled={toolsDisabled}
                toggle={onToggleTool}
                settings={settings}
                mode={mode}
                computerScope={computerScope}
                ssh={ssh}
                agentId={agentId}
                builtinToolsSupported={toolsSupported}
                onClose={close}
              />
            </div>
          )}

          {hasCliPrototypeRow && (
            <div className={`composer-plus-section${hasQuickActions ? " has-divider" : ""}`}>
              <div className="composer-plus-section-title">{t("ollieTools")}</div>
              <PrototypeToolStatusRow
                settings={settings}
                builtinToolsSupported={false}
                agentId={agentId}
                ssh={ssh}
              />
              <button
                type="button"
                className="ollie-tools-settings"
                onClick={() => {
                  close();
                  storeActions.openSettings("mcp");
                }}
              >
                <Settings2 size={15} />
                {t("ollieToolSettings")}
              </button>
            </div>
          )}

          {hasSkills && (
            <div className={`composer-plus-section${hasQuickActions || hasTools ? " has-divider" : ""} ollie-skills-panel`}>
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
