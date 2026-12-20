/**
 * @file 已绑定项目的配置与危险删除弹窗。
 *
 * 契约对齐与交互要点：
 * - 严格使用 `@ollie/contracts` 中的 `WorktreePolicy`（`isolated_worktree` | `shared_in_place`）
 *   与 `ApprovalPolicy`（`on_request` | `strict` | `workspace_auto`）；
 * - 切换 `Default Agent` 时，若原 `defaultModel` 不在新 Agent 的模型清单中，自动切回新 Agent 默认模型；
 *   若 Agent 未提供静态模型列表，则平滑退化为可自由输入的等宽文本框；
 * - 危险删除采用两步原地确认，明确告知用户“删除项目不会销毁历史会话，原有对话将安全保留为 Scratch 线程”；
 * - Portal 弹窗位于 `z-index: 60`，Escape 键自动避让内部 `UiSelect` 下拉（`z-index: 120`）。
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  clampExecutionModeToCeiling,
  executionModeToLegacyApprovalPolicy,
  normalizeAgentExecutionMode,
  resolveProjectDefaultExecutionMode,
  type AgentExecutionMode,
  type AgentId,
  type ApprovalPolicy,
  type ProjectRecord,
  type WorktreePolicy,
} from "@ollie/contracts";
import { AgentAvatar } from "../primitives/AgentAvatar.tsx";
import { FolderGitIcon, Trash2Icon, XIcon } from "../icons/Icons.tsx";
import { UiSelect, type UiSelectOption } from "../primitives/UiSelect.tsx";
import { useI18n } from "../../i18n/index.tsx";
import { getLocalizedModeOptions } from "../../workbench/helpers.ts";

export interface ProjectSettingsModelOption {
  id: string;
  displayName: string;
  isDefault?: boolean | undefined;
}

export interface ProjectSettingsAgentOption {
  id: string;
  displayName: string;
  installed: boolean;
  /** 可选模型目录；提供时渲染 `UiSelect`，缺失时退化为等宽输入框 */
  models?: readonly ProjectSettingsModelOption[] | undefined;
}

export interface ProjectSettingsUpdatePayload {
  projectId: string;
  name: string;
  defaultAgent: AgentId;
  defaultModel: string;
  worktreePolicy: WorktreePolicy;
  approvalPolicy: ApprovalPolicy;
  defaultExecutionMode: AgentExecutionMode;
  maxExecutionMode: AgentExecutionMode | null;
  systemPrompt: string;
}

export interface ProjectSettingsModalProps {
  open: boolean;
  project: ProjectRecord | null;
  agents: readonly ProjectSettingsAgentOption[];
  submitting?: boolean | undefined;
  deleting?: boolean | undefined;
  onClose(): void;
  onSave(payload: ProjectSettingsUpdatePayload): Promise<void> | void;
  onDelete(projectId: string): Promise<void> | void;
}

/** 项目设置编辑与删除弹窗 */
export function ProjectSettingsModal({
  open,
  project,
  agents,
  submitting = false,
  deleting = false,
  onClose,
  onSave,
  onDelete,
}: ProjectSettingsModalProps) {
  const { locale, t } = useI18n();
  const headingId = useId();
  const [name, setName] = useState("");
  const [defaultAgent, setDefaultAgent] = useState<AgentId>("codex");
  const [defaultModel, setDefaultModel] = useState("default");
  const [worktreePolicy, setWorktreePolicy] =
    useState<WorktreePolicy>("isolated_worktree");
  const [defaultExecutionMode, setDefaultExecutionMode] =
    useState<AgentExecutionMode>("supervised");
  const [maxExecutionMode, setMaxExecutionMode] =
    useState<AgentExecutionMode | null>(null);
  const [systemPrompt, setSystemPrompt] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const previousFocusRef = useRef<HTMLElement | null>(null);
  const busy = submitting || deleting;

  // 每次打开弹窗或切换目标项目时回填最新配置，并在关闭后恢复原焦点
  useEffect(() => {
    if (!open || !project) return;

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    setName(project.name);
    setDefaultAgent(project.defaultAgent);
    setDefaultModel(project.defaultModel || "default");
    setWorktreePolicy(project.worktreePolicy);
    setDefaultExecutionMode(resolveProjectDefaultExecutionMode(project));
    setMaxExecutionMode(project.maxExecutionMode ?? null);
    setSystemPrompt(project.systemPrompt ?? "");
    setConfirmingDelete(false);
    setErrorMessage(null);

    return () => {
      const prev = previousFocusRef.current;
      if (prev && prev.isConnected) {
        requestAnimationFrame(() => prev.focus({ preventScroll: true }));
      }
    };
  }, [open, project]);

  // Escape 关闭弹窗（避让 z-index 120 的内层 UiSelect 菜单）
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[data-ui-select-menu="true"]')) return;
      event.preventDefault();
      if (!busy) onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [busy, onClose, open]);

  const worktreeOptions = useMemo<UiSelectOption[]>(
    () => [
      {
        value: "isolated_worktree",
        label: t("projectCreate.wtIsolated"),
        description: t("projectCreate.wtIsolatedDesc"),
      },
      {
        value: "shared_in_place",
        label: t("projectCreate.wtShared"),
        description: t("projectCreate.wtSharedDesc"),
      },
    ],
    [t],
  );

  const executionModeOptions = useMemo<UiSelectOption[]>(
    () =>
      getLocalizedModeOptions(locale).map((m) => ({
        value: m.id,
        label: m.displayName,
        ...(m.description ? { description: m.description } : {}),
      })),
    [locale],
  );

  const maxExecutionModeOptions = useMemo<UiSelectOption[]>(
    () => [
      {
        value: "none",
        label: t("projectSettings.noCeiling"),
        description: t("projectSettings.noCeilingDesc"),
      },
      ...getLocalizedModeOptions(locale).map((m) => ({
        value: m.id,
        label: t("projectSettings.maxPrefix", { name: m.displayName }),
        description: t("projectSettings.maxDesc", { name: m.displayName }),
      })),
    ],
    [locale, t],
  );

  const agentOptions = useMemo<UiSelectOption[]>(
    () =>
      agents.map((agent) => ({
        value: agent.id,
        label: agent.displayName,
        prefix: <AgentAvatar agentId={agent.id} size="xs" />,
        badge: {
          label: agent.installed ? t("common.ready") : t("common.missing"),
          tone: agent.installed ? "success" : "muted",
        },
      })),
    [agents, t],
  );

  const selectedAgentEntry = useMemo(
    () => agents.find((a) => a.id === defaultAgent) ?? null,
    [agents, defaultAgent],
  );

  const modelOptions = useMemo<UiSelectOption[]>(() => {
    const models = selectedAgentEntry?.models ?? [];
    if (models.length === 0) return [];
    const options: UiSelectOption[] = [
      {
        value: "default",
        label: t("projectSettings.agentDefault"),
        description: t("projectSettings.agentDefaultDesc"),
      },
    ];
    for (const model of models) {
      const opt: UiSelectOption = {
        value: model.id,
        label: model.displayName,
      };
      if (model.id !== model.displayName) {
        opt.description = model.id;
      }
      if (model.isDefault) {
        opt.badge = { label: t("common.default"), tone: "success" };
      }
      options.push(opt);
    }
    // 保留历史上已保存但未出现在静态目录中的自定义模型 ID
    if (
      defaultModel &&
      defaultModel !== "default" &&
      !options.some((o) => o.value === defaultModel)
    ) {
      options.push({
        value: defaultModel,
        label: defaultModel,
        description: t("projectSettings.currentSavedModel"),
      });
    }
    return options;
  }, [defaultModel, selectedAgentEntry?.models, t]);

  /** 切换默认 Agent 时自动联动校验模型有效性 */
  const handleAgentChange = (nextAgentId: string) => {
    setDefaultAgent(nextAgentId as AgentId);
    const nextEntry = agents.find((a) => a.id === nextAgentId);
    const nextModels = nextEntry?.models ?? [];
    if (
      nextModels.length > 0 &&
      defaultModel !== "default" &&
      !nextModels.some((m) => m.id === defaultModel)
    ) {
      const nextDefault = nextModels.find((m) => m.isDefault)?.id ?? "default";
      setDefaultModel(nextDefault);
    }
  };

  if (!open || !project) return null;

  const canSave = name.trim().length > 0 && !busy;

  const handleSave = async () => {
    if (!canSave) return;
    setErrorMessage(null);
    const clampedDefault = clampExecutionModeToCeiling(defaultExecutionMode, maxExecutionMode);
    try {
      await onSave({
        projectId: project.projectId,
        name: name.trim(),
        defaultAgent,
        defaultModel: defaultModel.trim() || "default",
        worktreePolicy,
        approvalPolicy: executionModeToLegacyApprovalPolicy(clampedDefault),
        defaultExecutionMode: clampedDefault,
        maxExecutionMode,
        systemPrompt,
      });
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : t("projectSettings.errSave"),
      );
    }
  };

  const handleConfirmDelete = async () => {
    if (busy) return;
    setErrorMessage(null);
    try {
      await onDelete(project.projectId);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : t("projectSettings.errDelete"),
      );
    }
  };

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) {
          onClose();
        }
      }}
    >
      <section
        className="project-modal project-settings-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
      >
        <header className="directory-dialog-heading">
          <div>
            <span className="directory-dialog-eyebrow">{t("projectSettings.eyebrow")}</span>
            <h2 id={headingId}>{project.name}</h2>
          </div>
          <button
            type="button"
            className="directory-dialog-close"
            aria-label={t("projectSettings.close")}
            disabled={busy}
            onClick={onClose}
          >
            <XIcon size={17} />
          </button>
        </header>

        <div className="project-modal-body project-settings-body">
          <div className="project-settings-repo-strip">
            <FolderGitIcon size={15} className="project-settings-repo-icon" />
            <code title={project.repoRootPath}>{project.repoRootPath}</code>
          </div>

          <label className="project-config-field">
            <span className="project-config-label">{t("projectSettings.name")}</span>
            <input
              type="text"
              className="project-config-input"
              value={name}
              disabled={busy}
              placeholder={t("projectSettings.namePlaceholder")}
              onChange={(event) => setName(event.target.value)}
            />
          </label>

          <div className="project-settings-grid">
            <div className="project-config-field">
              <span className="project-config-label">{t("projectSettings.defaultAgent")}</span>
              <UiSelect
                label={t("projectSettings.defaultAgent")}
                value={defaultAgent}
                options={agentOptions}
                onValueChange={handleAgentChange}
                disabled={busy || agentOptions.length === 0}
                size="compact"
                side="bottom"
              />
            </div>

            <div className="project-config-field">
              <span className="project-config-label">{t("projectSettings.defaultModel")}</span>
              {modelOptions.length > 0 ? (
                <UiSelect
                  label={t("projectSettings.defaultModel")}
                  value={defaultModel || "default"}
                  options={modelOptions}
                  onValueChange={setDefaultModel}
                  disabled={busy}
                  size="compact"
                  side="bottom"
                />
              ) : (
                <input
                  type="text"
                  className="project-config-input project-settings-mono"
                  value={defaultModel}
                  disabled={busy}
                  placeholder="default"
                  onChange={(event) => setDefaultModel(event.target.value)}
                />
              )}
            </div>

            <div className="project-config-field">
              <span className="project-config-label">{t("projectSettings.worktreePolicy")}</span>
              <UiSelect
                label={t("projectSettings.worktreePolicy")}
                value={worktreePolicy}
                options={worktreeOptions}
                onValueChange={(next) => {
                  if (next === "isolated_worktree" || next === "shared_in_place") {
                    setWorktreePolicy(next);
                  }
                }}
                disabled={busy}
                size="compact"
                side="bottom"
              />
            </div>

            <div className="project-config-field">
              <span className="project-config-label">{t("projectSettings.defaultMode")}</span>
              <UiSelect
                label={t("projectSettings.defaultMode")}
                value={clampExecutionModeToCeiling(defaultExecutionMode, maxExecutionMode)}
                options={executionModeOptions}
                onValueChange={(next) => {
                  const normalized = normalizeAgentExecutionMode(next, "supervised");
                  setDefaultExecutionMode(clampExecutionModeToCeiling(normalized, maxExecutionMode));
                }}
                disabled={busy}
                size="compact"
                side="bottom"
              />
            </div>

            <div className="project-config-field">
              <span className="project-config-label">{t("projectSettings.maxMode")}</span>
              <UiSelect
                label={t("projectSettings.maxMode")}
                value={maxExecutionMode ?? "none"}
                options={maxExecutionModeOptions}
                onValueChange={(next) => {
                  const nextMax = next === "none" ? null : normalizeAgentExecutionMode(next, "auto");
                  setMaxExecutionMode(nextMax);
                  setDefaultExecutionMode((prev) => clampExecutionModeToCeiling(prev, nextMax));
                }}
                disabled={busy}
                size="compact"
                side="bottom"
              />
            </div>
          </div>

          <label className="project-config-field">
            <span className="project-config-label">{t("projectSettings.systemPrompt")}</span>
            <textarea
              className="project-settings-textarea"
              rows={4}
              value={systemPrompt}
              disabled={busy}
              placeholder={t("projectSettings.systemPromptPlaceholder")}
              onChange={(event) => setSystemPrompt(event.target.value)}
            />
          </label>

          {/* 危险区二次确认面板 */}
          {confirmingDelete && (
            <div className="project-danger-confirm" role="alert">
              <div className="project-danger-confirm-copy">
                <strong>{t("projectSettings.deleteTitle", { name: project.name })}</strong>
                <p>{t("projectSettings.deleteDesc")}</p>
              </div>
              <div className="project-danger-confirm-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={busy}
                  onClick={() => setConfirmingDelete(false)}
                >
                  {t("projectSettings.keepProject")}
                </button>
                <button
                  type="button"
                  className="btn project-danger-solid-btn"
                  disabled={busy}
                  onClick={() => void handleConfirmDelete()}
                >
                  <Trash2Icon size={13} />
                  <span>{deleting ? t("common.deleting") : t("projectSettings.confirmDelete")}</span>
                </button>
              </div>
            </div>
          )}

          {errorMessage && (
            <div className="directory-error" role="alert">
              <span>{errorMessage}</span>
            </div>
          )}
        </div>

        <footer className="directory-dialog-footer project-settings-footer">
          <div className="project-settings-danger-slot">
            {!confirmingDelete && (
              <button
                type="button"
                className="btn project-danger-btn"
                disabled={busy}
                onClick={() => setConfirmingDelete(true)}
              >
                <Trash2Icon size={13} />
                <span>{t("projectSettings.deleteProject")}</span>
              </button>
            )}
          </div>

          <div className="directory-footer-actions">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={onClose}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!canSave}
              onClick={() => void handleSave()}
            >
              {submitting ? t("common.saving") : t("projectSettings.saveChanges")}
            </button>
          </div>
        </footer>
      </section>
    </div>,
    document.body,
  );
}
