/**
 * 工作台领域命令派发 Hook（`useWorkbenchCommands`）。
 *
 * 架构边界：
 * - 集中封装所有写操作 RPC 命令（`project.*`、`thread.*`、`turn.*`、`approval.decide`）
 *   以及前端草稿 Agent 配置切换逻辑，全部经 `OllieRpcWebSocketClient.sendCommand` 发往
 *   `ollied` 单写入器原子落盘；
 * - 客户端永不直接改写本地存储或调用 CLI 进程，UI 状态更新完全由事件流回推驱动。
 */

import { useState, type RefObject } from "react";
import type { OllieClientSyncStore, OllieRpcWebSocketClient } from "@ollie/client";
import type {
  AccountProbeResult,
  AgentId,
  DesktopBridge,
  ExternalEditorId,
  ProjectRecord,
  ThreadRecord,
  ThreadSearchHit,
  TurnRecord,
  WorktreePolicy,
  WorktreeRecord,
} from "@ollie/contracts";
import type {
  CreateProjectSubmission,
  MarkdownComposerHandle,
  ProjectSettingsUpdatePayload,
  RegisterAccountPayload,
  UpdateAccountPayload,
} from "../components/index.ts";
import { randomId, type ResolvedAgentConfig } from "../workbench/helpers.ts";
import type { DoctorAgentEntry, WorkbenchTab } from "../workbench/types.ts";
import type { UseAttachmentUploadResult } from "./useAttachmentUpload.ts";

export interface UseWorkbenchCommandsOptions {
  bridge: DesktopBridge | null;
  store: OllieClientSyncStore;
  clientRef: RefObject<OllieRpcWebSocketClient | null>;
  composerRef: RefObject<MarkdownComposerHandle | null>;
  activeThread: ThreadRecord | null;
  activeProject: ProjectRecord | null;
  activeWorktree: WorktreeRecord | null;
  threadsCount: number;
  displayedDoctorAgents: readonly DoctorAgentEntry[];
  agentConfig: ResolvedAgentConfig;
  draftModelId: string | null;
  draftEffort: string | null;
  setDraftAgentId: (id: AgentId | null) => void;
  setDraftModelId: (id: string | null) => void;
  setDraftEffort: (effort: string | null) => void;
  setDraftMode: (mode: string | null) => void;
  composerText: string;
  setComposerText: (text: string) => void;
  attachments: UseAttachmentUploadResult;
  setActiveTab: (tab: WorkbenchTab) => void;
  setErrorBanner: (message: string | null) => void;
  loadThreadDetail: (threadId: string) => Promise<void>;
  markThreadLoaded: (threadId: string) => void;
  unmarkThreadLoaded: (threadId: string) => void;
  refreshDiff: () => void;
  refreshWorktreeStatus: () => void;
  onProjectCreated: () => void;
  onProjectModalClosed: () => void;
}

export function useWorkbenchCommands({
  bridge,
  store,
  clientRef,
  composerRef,
  activeThread,
  activeProject,
  activeWorktree,
  threadsCount,
  displayedDoctorAgents,
  agentConfig,
  draftModelId,
  draftEffort,
  setDraftAgentId,
  setDraftModelId,
  setDraftEffort,
  setDraftMode,
  composerText,
  setComposerText,
  attachments,
  setActiveTab,
  setErrorBanner,
  loadThreadDetail,
  markThreadLoaded,
  unmarkThreadLoaded,
  refreshDiff,
  refreshWorktreeStatus,
  onProjectCreated,
  onProjectModalClosed,
}: UseWorkbenchCommandsOptions) {
  const [creatingProject, setCreatingProject] = useState(false);
  const [savingProjectSettings, setSavingProjectSettings] = useState(false);
  const [deletingProject, setDeletingProject] = useState(false);
  const [registeringAccount, setRegisteringAccount] = useState(false);
  const [busyAccountId, setBusyAccountId] = useState<string | null>(null);
  const [busyApprovalRef, setBusyApprovalRef] = useState<string | null>(null);
  const [stoppingTurnId, setStoppingTurnId] = useState<string | null>(null);

  /** 选中并切换会话，同时按需拉取完整回合与检查点详情。 */
  const selectThread = async (threadId: string) => {
    store.setActiveThread(threadId);
    setActiveTab("chat");
    await loadThreadDetail(threadId);
  };

  /** 绑定本地 Git 仓库并创建项目记录（`project.create`）。 */
  const handleCreateProjectSubmit = async (payload: CreateProjectSubmission) => {
    const client = clientRef.current;
    const repoPath = payload.repoRootPath.trim();
    if (!client || !repoPath) return;
    const name = payload.name.trim() || repoPath.split(/[\\/]/).filter(Boolean).pop() || "Project";
    const projectId = randomId("prj");
    const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "repo"}-${projectId.slice(-4)}`;
    const worktreePolicy: WorktreePolicy =
      payload.worktreePolicy === "shared_workspace" ? "shared_in_place" : "isolated_worktree";

    setCreatingProject(true);
    try {
      await client.sendCommand({
        idempotencyKey: `web-prj-${projectId}`,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: {
          type: "project.create",
          projectId,
          slug,
          name,
          repoRootPath: repoPath,
          worktreePolicy,
          defaultAgent: payload.defaultAgent as AgentId,
          defaultModel: "default",
        },
      });
      onProjectCreated();
      setErrorBanner(null);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingProject(false);
    }
  };

  /** 更新项目基础配置、工作树策略、审批策略与系统提示词（`project.update`）。 */
  const handleSaveProjectSettings = async (payload: ProjectSettingsUpdatePayload) => {
    const client = clientRef.current;
    if (!client) return;
    setSavingProjectSettings(true);
    try {
      await client.sendCommand({
        idempotencyKey: `web-prj-upd-${randomId("upd")}`,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: {
          type: "project.update",
          projectId: payload.projectId,
          name: payload.name,
          defaultAgent: payload.defaultAgent,
          defaultModel: payload.defaultModel,
          worktreePolicy: payload.worktreePolicy,
          approvalPolicy: payload.approvalPolicy,
          systemPrompt: payload.systemPrompt,
        },
      });
      onProjectModalClosed();
      setErrorBanner(null);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      setSavingProjectSettings(false);
    }
  };

  /** 解绑并删除项目（`project.delete`；守护进程自动保留原会话并降级为 Scratch）。 */
  const handleDeleteProject = async (projectId: string) => {
    const client = clientRef.current;
    if (!client) return;
    setDeletingProject(true);
    try {
      await client.sendCommand({
        idempotencyKey: `web-prj-del-${randomId("del")}`,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: { type: "project.delete", projectId },
      });
      onProjectModalClosed();
      setErrorBanner(null);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      setDeletingProject(false);
    }
  };

  /** 新建 Scratch 会话或归属指定项目的会话（`thread.create`）。 */
  const handleCreateThread = async (projectId: string | null): Promise<string | null> => {
    const client = clientRef.current;
    if (!client) return null;
    const project = projectId ? store.projects.get(projectId) ?? null : null;
    if (projectId && !project) return null;

    const preferredAgent: AgentId = project ? project.defaultAgent : agentConfig.agentId;
    const docEntry = displayedDoctorAgents.find((a) => a.agentId === preferredAgent);
    const defaultModelEntry = docEntry?.models.find((m) => m.isDefault) ?? docEntry?.models[0];
    const defaultModeEntry = docEntry?.modes?.find((m) => m.isDefault) ?? docEntry?.modes?.[0];

    const preferredModel = project
      ? project.defaultModel ?? defaultModelEntry?.id ?? "default"
      : agentConfig.modelEntry?.id ?? draftModelId ?? defaultModelEntry?.id ?? "default";
    const preferredReasoningEffort = project
      ? defaultModelEntry?.defaultReasoningEffort ?? null
      : agentConfig.effort || defaultModelEntry?.defaultReasoningEffort || null;
    const preferredAgentMode = project
      ? defaultModeEntry?.id ?? null
      : agentConfig.mode || defaultModeEntry?.id || null;

    const threadId = randomId("th");
    const title = project
      ? `${project.name} #${threadsCount + 1}`
      : `Scratch #${threadsCount + 1}`;

    try {
      await client.sendCommand({
        idempotencyKey: `web-th-${threadId}`,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: {
          type: "thread.create",
          threadId,
          projectId: project?.projectId ?? null,
          title,
          sourceSurface: bridge ? "desktop" : "web",
          preferredAgent,
          preferredModel,
          preferredReasoningEffort,
          preferredAgentMode,
        },
      });
      markThreadLoaded(threadId);
      store.setActiveThread(threadId);
      setActiveTab("chat");
      setErrorBanner(null);
      requestAnimationFrame(() => composerRef.current?.focus());
      return threadId;
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
      return null;
    }
  };

  /** 会话行内重命名（`thread.rename`）。 */
  const handleRenameThread = async (thread: ThreadRecord, nextTitle: string): Promise<boolean> => {
    const client = clientRef.current;
    if (!client) return false;
    try {
      await client.sendCommand({
        idempotencyKey: `web-th-ren-${randomId("ren")}`,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: { type: "thread.rename", threadId: thread.threadId, title: nextTitle },
      });
      setErrorBanner(null);
      return true;
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  /** 会话删除（`thread.delete`；若存在运行中回合则携带 `force: true` 先中止再清理）。 */
  const handleDeleteThread = async (thread: ThreadRecord): Promise<boolean> => {
    const client = clientRef.current;
    if (!client) return false;
    try {
      await client.sendCommand({
        idempotencyKey: `web-th-del-${randomId("del")}`,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: {
          type: "thread.delete",
          threadId: thread.threadId,
          ...(thread.runningTurnId ? { force: true } : {}),
        },
      });
      unmarkThreadLoaded(thread.threadId);
      setErrorBanner(null);
      return true;
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  /** 将 Scratch 会话升级绑定至目标项目（`thread.assign_project`）。 */
  const handleAssignProject = async (projectId: string) => {
    const client = clientRef.current;
    if (!client || !activeThread) return;
    try {
      await client.sendCommand({
        idempotencyKey: `web-assign-${randomId("asg")}`,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: { type: "thread.assign_project", threadId: activeThread.threadId, projectId },
      });
      setErrorBanner(null);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  /** 持久化当前会话的 Agent / 模型 / 推理档位 / 执行模式配置（`thread.switch_agent`）。 */
  const updateThreadAgentConfig = async (next: {
    agentId: AgentId;
    modelId: string;
    reasoningEffort?: string | null;
    agentMode?: string | null;
  }) => {
    const client = clientRef.current;
    if (!client || !activeThread) return;
    try {
      await client.sendCommand({
        idempotencyKey: `web-agent-${randomId("sw")}`,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: {
          type: "thread.switch_agent",
          threadId: activeThread.threadId,
          agentId: next.agentId,
          modelId: next.modelId,
          reasoningEffort: next.reasoningEffort ?? null,
          agentMode: next.agentMode ?? null,
        },
      });
      setErrorBanner(null);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSwitchAgent = async (agentId: AgentId) => {
    const docEntry = displayedDoctorAgents.find((a) => a.agentId === agentId);
    const defaultModelEntry = docEntry?.models.find((m) => m.isDefault) ?? docEntry?.models[0];
    const defaultModeEntry = docEntry?.modes?.find((m) => m.isDefault) ?? docEntry?.modes?.[0];
    const nextModelId = defaultModelEntry?.id ?? "default";
    const nextEffort = defaultModelEntry?.defaultReasoningEffort ?? null;
    const nextMode = defaultModeEntry?.id ?? "default";

    if (!activeThread) {
      setDraftAgentId(agentId);
      setDraftModelId(nextModelId);
      setDraftEffort(nextEffort);
      setDraftMode(nextMode);
      return;
    }

    await updateThreadAgentConfig({
      agentId,
      modelId: nextModelId,
      reasoningEffort: nextEffort,
      agentMode: nextMode,
    });
  };

  const handleSwitchModel = async (modelId: string) => {
    const modelEntry = agentConfig.availableModels.find((m) => m.id === modelId);
    const nextEfforts = modelEntry?.supportedReasoningEfforts ?? [];
    const currentEffort = activeThread
      ? activeThread.preferredReasoningEffort ?? ""
      : draftEffort ?? "";
    const nextEffort =
      nextEfforts.length === 0
        ? null
        : currentEffort && nextEfforts.includes(currentEffort)
          ? currentEffort
          : modelEntry?.defaultReasoningEffort ?? nextEfforts[0] ?? null;

    if (!activeThread) {
      setDraftModelId(modelId);
      setDraftEffort(nextEffort);
      return;
    }

    await updateThreadAgentConfig({
      agentId: activeThread.preferredAgent,
      modelId,
      reasoningEffort: nextEffort,
      agentMode: agentConfig.mode,
    });
  };

  const handleSwitchEffort = async (effort: string) => {
    if (!activeThread) {
      setDraftEffort(effort || null);
      return;
    }
    await updateThreadAgentConfig({
      agentId: activeThread.preferredAgent,
      modelId: agentConfig.modelEntry?.id ?? activeThread.preferredModel,
      reasoningEffort: effort || null,
      agentMode: agentConfig.mode,
    });
  };

  const handleSwitchMode = async (mode: string) => {
    if (!activeThread) {
      setDraftMode(mode || "default");
      return;
    }
    await updateThreadAgentConfig({
      agentId: activeThread.preferredAgent,
      modelId: agentConfig.modelEntry?.id ?? activeThread.preferredModel,
      reasoningEffort: agentConfig.effort || null,
      agentMode: mode || "default",
    });
  };

  /** 提交新回合或向运行中的回合追加 Live Steer 指令（支持纯附件提交）。 */
  const handleSubmitPrompt = async () => {
    const client = clientRef.current;
    const rawMarkdown = composerRef.current?.getMarkdown() ?? composerText;
    const text = rawMarkdown.trim();
    if (!client) return;
    if (activeThread?.runningTurnId) {
      if (!text) return;
    } else if (
      attachments.hasUploadingAttachments ||
      (!text && attachments.readyAttachments.length === 0)
    ) {
      return;
    }

    // 零摩擦启动：无当前会话时自动创建一条 Scratch 会话后再发起回合
    let targetThreadId = activeThread?.threadId ?? null;
    if (!targetThreadId) {
      targetThreadId = await handleCreateThread(null);
      if (!targetThreadId) return;
    }

    const targetThread = store.threads.get(targetThreadId);
    const isSteering = Boolean(targetThread?.runningTurnId);
    const readyList = isSteering ? [] : [...attachments.readyAttachments];
    const draftSnapshot = isSteering ? [] : attachments.clearForSubmit();

    setComposerText("");
    const turnId = randomId("turn");
    try {
      await client.sendCommand(
        store.buildInputCommand({
          idempotencyKey: `web-in-${turnId}`,
          threadId: targetThreadId,
          turnIdForNewTurn: turnId,
          text,
          modelOverride: agentConfig.modelEntry?.id ?? targetThread?.preferredModel ?? "default",
          reasoningEffortOverride:
            agentConfig.effort || targetThread?.preferredReasoningEffort || null,
          agentModeOverride: agentConfig.mode || targetThread?.preferredAgentMode || null,
          ...(readyList.length > 0 ? { attachments: readyList } : {}),
        }),
      );
      if (draftSnapshot.length > 0) {
        attachments.disposeSubmittedSnapshot(draftSnapshot);
      }
      setErrorBanner(null);
    } catch (err) {
      // RPC 异常时还原正文与草稿附件，避免用户输入丢失
      setComposerText(rawMarkdown);
      if (draftSnapshot.length > 0) {
        attachments.restoreSnapshot(draftSnapshot);
      }
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  /** 中止当前运行中的回合（`turn.cancel`），守护进程同步自动拒绝挂起审批。 */
  const handleCancelTurn = async () => {
    const client = clientRef.current;
    const runningTurnId = activeThread?.runningTurnId;
    if (!client || !activeThread || !runningTurnId) return;
    setStoppingTurnId(runningTurnId);
    try {
      await client.sendCommand(
        store.buildCancelTurnCommand(activeThread.threadId, runningTurnId, "Cancelled by user"),
      );
      setErrorBanner(null);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setStoppingTurnId((curr) => (curr === runningTurnId ? null : curr));
    }
  };

  /** 重试指定回合：沿用原提示词、模型配置与附件引用重新发起 `turn.submit`。 */
  const handleRetryTurn = async (turn: TurnRecord) => {
    const client = clientRef.current;
    if (!client || !activeThread || activeThread.runningTurnId) return;
    const turnId = randomId("turn");
    try {
      await client.sendCommand(
        store.buildInputCommand({
          idempotencyKey: `web-retry-${turnId}`,
          threadId: activeThread.threadId,
          turnIdForNewTurn: turnId,
          text: turn.promptText,
          agentOverride: turn.agentId,
          modelOverride:
            turn.modelId || agentConfig.modelEntry?.id || activeThread.preferredModel || "default",
          reasoningEffortOverride:
            turn.reasoningEffort ??
            agentConfig.effort ??
            activeThread.preferredReasoningEffort ??
            null,
          agentModeOverride:
            turn.agentMode ?? agentConfig.mode ?? activeThread.preferredAgentMode ?? null,
          ...(turn.attachments && turn.attachments.length > 0
            ? { attachments: turn.attachments }
            : {}),
        }),
      );
      setErrorBanner(null);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  /** 审批裁决（`approval.decide`，支持勾选本会话自动放行白名单）。 */
  const handleApproval = async (
    approvalRef: string,
    decision: "allowed" | "denied",
    options?: { rememberForSession?: boolean; allowPattern?: string },
  ) => {
    const client = clientRef.current;
    if (!client) return;
    setBusyApprovalRef(approvalRef);
    try {
      await client.sendCommand(
        store.buildApprovalDecisionCommand({
          idempotencyKey: `web-apr-${randomId("dec")}`,
          approvalRef,
          ...(activeThread ? { threadId: activeThread.threadId } : {}),
          decision,
          surface: bridge ? "desktop_toast" : "web",
          ...(options?.rememberForSession ? { rememberForSession: true } : {}),
          ...(options?.allowPattern ? { allowPattern: options.allowPattern } : {}),
        }),
      );
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyApprovalRef((current) => (current === approvalRef ? null : current));
    }
  };

  /** 回滚会话至指定历史回合（`thread.rollback_to_turn`，推进 `historyEpoch` 并还原隐藏 Ref）。 */
  const handleRollback = async (targetTurnId: string | null) => {
    const client = clientRef.current;
    if (!client || !activeThread) return;
    try {
      await client.sendCommand({
        idempotencyKey: `web-rb-${randomId("rb")}`,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: {
          type: "thread.rollback_to_turn",
          threadId: activeThread.threadId,
          targetTurnId,
          reason: "Web workbench rollback",
        },
      });
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  /** 注册 BYOS 多账号池凭据实例（`account.register`，由 `ollied` 自动创建隔离 HOME 目录）。 */
  const handleRegisterAccount = async (payload: RegisterAccountPayload) => {
    const client = clientRef.current;
    if (!client) return;
    const sanitizedAgent = String(payload.agentId).replace(/[^a-zA-Z0-9._-]/g, "") || "agent";
    const accountId = payload.accountId?.trim() || randomId(`acc_${sanitizedAgent}`);
    setRegisteringAccount(true);
    try {
      await client.sendCommand(
        store.buildRegisterAccountCommand({
          idempotencyKey: `web-acc-reg-${accountId}-${randomId("reg")}`,
          accountId,
          agentId: payload.agentId,
          label: payload.label,
          ...(payload.isolatedHomePath ? { isolatedHomePath: payload.isolatedHomePath } : {}),
          ...(payload.priority !== undefined ? { priority: payload.priority } : {}),
        }),
      );
      setErrorBanner(null);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      setRegisteringAccount(false);
    }
  };

  /** 更新 BYOS 账号启用/禁用状态或重置 429 冷却（`account.update`）。 */
  const handleUpdateAccount = async (payload: UpdateAccountPayload) => {
    const client = clientRef.current;
    if (!client) return;
    setBusyAccountId(payload.accountId);
    try {
      await client.sendCommand(
        store.buildUpdateAccountCommand({
          idempotencyKey: `web-acc-upd-${payload.accountId}-${randomId("upd")}`,
          accountId: payload.accountId,
          ...(payload.label !== undefined ? { label: payload.label } : {}),
          ...(payload.priority !== undefined ? { priority: payload.priority } : {}),
          ...(payload.status !== undefined ? { status: payload.status } : {}),
          ...(payload.cooldownUntil !== undefined
            ? { cooldownUntil: payload.cooldownUntil }
            : {}),
        }),
      );
      setErrorBanner(null);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      setBusyAccountId((curr) => (curr === payload.accountId ? null : curr));
    }
  };

  /** 删除 BYOS 账号记录（`account.delete`）。 */
  const handleDeleteAccount = async (accountId: string) => {
    const client = clientRef.current;
    if (!client) return;
    setBusyAccountId(accountId);
    try {
      await client.sendCommand(
        store.buildDeleteAccountCommand({
          idempotencyKey: `web-acc-del-${accountId}-${randomId("del")}`,
          accountId,
        }),
      );
      setErrorBanner(null);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      setBusyAccountId((curr) => (curr === accountId ? null : curr));
    }
  };

  /** 桌面壳专属：优先在会话隔离 `git worktree` 路径打开外部 IDE / 终端（支持精确 `file:line` 跳转）。 */
  const handleOpenExternalIde = async (
    editor: ExternalEditorId,
    options?: { filePath?: string; line?: number },
  ) => {
    if (!bridge || !activeProject) return;
    const targetPath = activeWorktree?.path ?? activeProject.repoRootPath;
    await bridge.openInExternalEditor(targetPath, editor, options);
  };

  /** 将隔离 Worktree 改动以补丁形式应用回主工作区。 */
  const handleWorktreeApply = async (): Promise<string> => {
    const client = clientRef.current;
    if (!client || !activeThread) throw new Error("No active thread");
    const res = (await client.sendCommand(
      store.buildWorktreeApplyToMainCommand({
        idempotencyKey: `web-wt-apply-${randomId("ap")}`,
        threadId: activeThread.threadId,
      }),
    )) as unknown as { appliedFiles?: number };
    refreshWorktreeStatus();
    refreshDiff();
    return `Applied ${res?.appliedFiles ?? 0} file(s) to main workspace.`;
  };

  /** 在隔离 Worktree 分支提交代码改动。 */
  const handleWorktreeCommit = async (message: string): Promise<string> => {
    const client = clientRef.current;
    if (!client || !activeThread) throw new Error("No active thread");
    const res = (await client.sendCommand(
      store.buildWorktreeCommitCommand({
        idempotencyKey: `web-wt-commit-${randomId("cm")}`,
        threadId: activeThread.threadId,
        message,
      }),
    )) as unknown as { commitSha?: string; branchName?: string };
    refreshWorktreeStatus();
    return `Committed ${res?.commitSha?.slice(0, 7) ?? ""} on ${res?.branchName ?? "worktree"}.`;
  };

  /** 将隔离 Worktree 分支合并回主分支（支持常规 merge / squash）。 */
  const handleWorktreeMerge = async (strategy: "merge" | "squash"): Promise<string> => {
    const client = clientRef.current;
    if (!client || !activeThread) throw new Error("No active thread");
    const res = (await client.sendCommand(
      store.buildWorktreeMergeCommand({
        idempotencyKey: `web-wt-merge-${randomId("mg")}`,
        threadId: activeThread.threadId,
        strategy,
      }),
    )) as unknown as { mergedCommitSha?: string; branchName?: string };
    refreshWorktreeStatus();
    return `Merged ${res?.branchName ?? "branch"} (${strategy}) -> ${res?.mergedCommitSha?.slice(0, 7) ?? ""}.`;
  };

  /** 单文件级回退（恢复至指定轮次前快照或基线）。 */
  const handleRevertFile = async (filePath: string, targetTurnSeq?: number): Promise<string> => {
    const client = clientRef.current;
    if (!client || !activeThread) throw new Error("No active thread");
    await client.sendCommand(
      store.buildWorktreeRevertFileCommand({
        idempotencyKey: `web-wt-rv-${randomId("rv")}`,
        threadId: activeThread.threadId,
        filePath,
        ...(targetTurnSeq !== undefined ? { targetTurnSeq } : {}),
      }),
    );
    refreshDiff();
    refreshWorktreeStatus();
    return `Reverted ${filePath}.`;
  };

  /** 探测 BYOS 账号隔离 HOME 目录的登录凭据就绪状态。 */
  const handleProbeAccounts = async (accountId?: string): Promise<AccountProbeResult[]> => {
    const client = clientRef.current;
    if (!client) return [];
    return client.sendQuery<AccountProbeResult[]>(
      accountId ? { type: "account.probe", accountId } : { type: "account.probe" },
    );
  };

  /** 跨会话全文搜索（标题、Prompt、回答与工具足迹）。 */
  const handleSearchThreads = async (query: string, limit = 25): Promise<ThreadSearchHit[]> => {
    const client = clientRef.current;
    if (!client || !query.trim()) return [];
    return client.sendQuery<ThreadSearchHit[]>({ type: "search.threads", query, limit });
  };

  /** 多 Agent 并行对比（Arena Mode）：在当前项目下同时创建两条隔离会话并派发同一提示词。 */
  const handleLaunchArena = async (options: {
    prompt: string;
    leftAgent: AgentId;
    rightAgent: AgentId;
    projectId: string | null;
  }): Promise<{ leftThreadId: string; rightThreadId: string } | null> => {
    const client = clientRef.current;
    const text = options.prompt.trim();
    if (!client || !text) return null;

    const createAndSubmit = async (agentId: AgentId, sideLabel: string): Promise<string> => {
      const docEntry = displayedDoctorAgents.find((a) => a.agentId === agentId);
      const defaultModel = docEntry?.models.find((m) => m.isDefault)?.id ?? docEntry?.models[0]?.id ?? "default";
      const threadId = randomId("th");
      const titleSnippet = text.slice(0, 28).replace(/\s+/g, " ");
      await client.sendCommand({
        idempotencyKey: `web-arena-th-${threadId}`,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: {
          type: "thread.create",
          threadId,
          projectId: options.projectId,
          title: `Arena ${sideLabel} · ${titleSnippet}`,
          sourceSurface: bridge ? "desktop" : "web",
          preferredAgent: agentId,
          preferredModel: defaultModel,
        },
      });
      markThreadLoaded(threadId);
      const turnId = randomId("turn");
      await client.sendCommand(
        store.buildInputCommand({
          idempotencyKey: `web-arena-turn-${turnId}`,
          threadId,
          turnIdForNewTurn: turnId,
          text,
          agentOverride: agentId,
          modelOverride: defaultModel,
        }),
      );
      return threadId;
    };

    try {
      const [leftThreadId, rightThreadId] = await Promise.all([
        createAndSubmit(options.leftAgent, "A"),
        createAndSubmit(options.rightAgent, "B"),
      ]);
      setErrorBanner(null);
      return { leftThreadId, rightThreadId };
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
      return null;
    }
  };

  return {
    creatingProject,
    savingProjectSettings,
    deletingProject,
    registeringAccount,
    busyAccountId,
    busyApprovalRef,
    stoppingTurnId,
    selectThread,
    handleCreateProjectSubmit,
    handleSaveProjectSettings,
    handleDeleteProject,
    handleRegisterAccount,
    handleUpdateAccount,
    handleDeleteAccount,
    handleProbeAccounts,
    handleSearchThreads,
    handleCreateThread,
    handleRenameThread,
    handleDeleteThread,
    handleAssignProject,
    handleSwitchAgent,
    handleSwitchModel,
    handleSwitchEffort,
    handleSwitchMode,
    handleSubmitPrompt,
    handleCancelTurn,
    handleRetryTurn,
    handleApproval,
    handleRollback,
    handleOpenExternalIde,
    handleWorktreeApply,
    handleWorktreeCommit,
    handleWorktreeMerge,
    handleRevertFile,
    handleLaunchArena,
  };
}
