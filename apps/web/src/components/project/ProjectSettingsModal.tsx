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
import type {
  AgentId,
  ApprovalPolicy,
  ProjectRecord,
  WorktreePolicy,
} from "@ollie/contracts";
import { AgentAvatar } from "../primitives/AgentAvatar.tsx";
import { FolderGitIcon, Trash2Icon, XIcon } from "../icons/Icons.tsx";
import { UiSelect, type UiSelectOption } from "../primitives/UiSelect.tsx";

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

const WORKTREE_OPTIONS: readonly UiSelectOption[] = [
  {
    value: "isolated_worktree",
    label: "Isolated Worktree",
    description: "Dedicated Git worktree per thread",
  },
  {
    value: "shared_in_place",
    label: "Shared In-Place",
    description: "Run directly in the repository root",
  },
];

const APPROVAL_OPTIONS: readonly UiSelectOption[] = [
  {
    value: "on_request",
    label: "On Request",
    description: "Ask before risky edits or shell commands",
  },
  {
    value: "strict",
    label: "Strict",
    description: "Require explicit approval for every tool call",
  },
  {
    value: "workspace_auto",
    label: "Workspace Auto",
    description: "Auto-approve safe operations inside this repo",
  },
];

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
  const headingId = useId();
  const [name, setName] = useState("");
  const [defaultAgent, setDefaultAgent] = useState<AgentId>("codex");
  const [defaultModel, setDefaultModel] = useState("default");
  const [worktreePolicy, setWorktreePolicy] =
    useState<WorktreePolicy>("isolated_worktree");
  const [approvalPolicy, setApprovalPolicy] =
    useState<ApprovalPolicy>("on_request");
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
    setApprovalPolicy(project.approvalPolicy);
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

  const agentOptions = useMemo<UiSelectOption[]>(
    () =>
      agents.map((agent) => ({
        value: agent.id,
        label: agent.displayName,
        prefix: <AgentAvatar agentId={agent.id} size="xs" />,
        badge: {
          label: agent.installed ? "ready" : "missing",
          tone: agent.installed ? "success" : "muted",
        },
      })),
    [agents],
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
        label: "Agent Default",
        description: "Use the CLI agent's configured default model",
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
        opt.badge = { label: "default", tone: "success" };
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
        description: "Current saved model",
      });
    }
    return options;
  }, [defaultModel, selectedAgentEntry?.models]);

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
    try {
      await onSave({
        projectId: project.projectId,
        name: name.trim(),
        defaultAgent,
        defaultModel: defaultModel.trim() || "default",
        worktreePolicy,
        approvalPolicy,
        systemPrompt,
      });
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to save project settings",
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
        err instanceof Error ? err.message : "Failed to delete project",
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
            <span className="directory-dialog-eyebrow">PROJECT SETTINGS</span>
            <h2 id={headingId}>{project.name}</h2>
          </div>
          <button
            type="button"
            className="directory-dialog-close"
            aria-label="Close Project Settings"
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
            <span className="project-config-label">Project Name</span>
            <input
              type="text"
              className="project-config-input"
              value={name}
              disabled={busy}
              placeholder="My Repository"
              onChange={(event) => setName(event.target.value)}
            />
          </label>

          <div className="project-settings-grid">
            <div className="project-config-field">
              <span className="project-config-label">Default Agent</span>
              <UiSelect
                label="Default Agent"
                value={defaultAgent}
                options={agentOptions}
                onValueChange={handleAgentChange}
                disabled={busy || agentOptions.length === 0}
                size="compact"
                side="bottom"
              />
            </div>

            <div className="project-config-field">
              <span className="project-config-label">Default Model</span>
              {modelOptions.length > 0 ? (
                <UiSelect
                  label="Default Model"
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
              <span className="project-config-label">Worktree Policy</span>
              <UiSelect
                label="Worktree Policy"
                value={worktreePolicy}
                options={WORKTREE_OPTIONS}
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
              <span className="project-config-label">Approval Policy</span>
              <UiSelect
                label="Approval Policy"
                value={approvalPolicy}
                options={APPROVAL_OPTIONS}
                onValueChange={(next) => {
                  if (
                    next === "on_request" ||
                    next === "strict" ||
                    next === "workspace_auto"
                  ) {
                    setApprovalPolicy(next);
                  }
                }}
                disabled={busy}
                size="compact"
                side="bottom"
              />
            </div>
          </div>

          <label className="project-config-field">
            <span className="project-config-label">System Prompt</span>
            <textarea
              className="project-settings-textarea"
              rows={4}
              value={systemPrompt}
              disabled={busy}
              placeholder="Optional project-level instructions injected into agent turns (coding conventions, test commands, architectural guardrails)…"
              onChange={(event) => setSystemPrompt(event.target.value)}
            />
          </label>

          {/* 危险区二次确认面板 */}
          {confirmingDelete && (
            <div className="project-danger-confirm" role="alert">
              <div className="project-danger-confirm-copy">
                <strong>Delete &ldquo;{project.name}&rdquo;?</strong>
                <p>
                  This removes the project binding and worktree metadata. All
                  existing chats are preserved safely as Scratch threads.
                </p>
              </div>
              <div className="project-danger-confirm-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={busy}
                  onClick={() => setConfirmingDelete(false)}
                >
                  Keep Project
                </button>
                <button
                  type="button"
                  className="btn project-danger-solid-btn"
                  disabled={busy}
                  onClick={() => void handleConfirmDelete()}
                >
                  <Trash2Icon size={13} />
                  <span>{deleting ? "Deleting…" : "Confirm Delete"}</span>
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
                <span>Delete Project</span>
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
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!canSave}
              onClick={() => void handleSave()}
            >
              {submitting ? "Saving…" : "Save Changes"}
            </button>
          </div>
        </footer>
      </section>
    </div>,
    document.body,
  );
}
