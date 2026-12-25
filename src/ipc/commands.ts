import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openNativeDialog } from "@tauri-apps/plugin-dialog";
import { previewBackend } from "./preview";
import type {
  AgentDoctorItem,
  AppSettings,
  ApprovalDecision,
  ApprovalRequest,
  AttachmentRef,
  BootstrapState,
  ByosAccount,
  CreateAccountInput,
  CreateProjectInput,
  CreateThreadInput,
  CustomAgentConfig,
  EngineEvent,
  KeepAwakeMode,
  LandWorktreeResult,
  ProjectRecord,
  QuestionRequest,
  RefreshAgentModelsResponse,
  SearchHit,
  SendMessageInput,
  ThreadRecord,
  TurnRecord,
  UpdateProjectInput,
  UpdateThreadInput,
  WorktreeDiffResponse,
} from "./types";

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in (window as unknown as Record<string, unknown>)
  );
}

export async function subscribeEngineEvents(
  handler: (event: EngineEvent) => void
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return previewBackend.subscribe(handler);
  }
  const unlisten = await listen<EngineEvent>("ollie://event", (ev) => {
    handler(ev.payload);
  });
  return unlisten;
}

// Bootstrap & Settings
export async function bootstrapState(): Promise<BootstrapState> {
  if (!isTauriRuntime()) return previewBackend.bootstrapState();
  return invoke<BootstrapState>("bootstrap_state");
}

export async function updateSettings(settings: AppSettings): Promise<AppSettings> {
  if (!isTauriRuntime()) return previewBackend.updateSettings(settings);
  return invoke<AppSettings>("update_settings", { settings });
}

export async function setKeepAwakeMode(
  mode: KeepAwakeMode
): Promise<{ active: boolean; mode: KeepAwakeMode }> {
  if (!isTauriRuntime()) return previewBackend.setKeepAwakeMode(mode);
  return invoke<{ active: boolean; mode: KeepAwakeMode }>("set_keep_awake_mode", {
    mode,
  });
}

// Projects
export async function createProject(
  input: CreateProjectInput
): Promise<ProjectRecord> {
  if (!isTauriRuntime()) return previewBackend.createProject(input);
  return invoke<ProjectRecord>("create_project", { input });
}

export async function updateProject(
  input: UpdateProjectInput
): Promise<ProjectRecord> {
  if (!isTauriRuntime()) return previewBackend.updateProject(input);
  return invoke<ProjectRecord>("update_project", { input });
}

export async function deleteProject(projectId: string): Promise<void> {
  if (!isTauriRuntime()) return previewBackend.deleteProject(projectId);
  return invoke<void>("delete_project", { projectId });
}

// Threads & Turns
export async function createThread(
  input: CreateThreadInput
): Promise<ThreadRecord> {
  if (!isTauriRuntime()) return previewBackend.createThread(input);
  return invoke<ThreadRecord>("create_thread", { input });
}

export async function updateThread(
  input: UpdateThreadInput
): Promise<ThreadRecord> {
  if (!isTauriRuntime()) return previewBackend.updateThread(input);
  return invoke<ThreadRecord>("update_thread", { input });
}

export async function deleteThread(threadId: string): Promise<void> {
  if (!isTauriRuntime()) return previewBackend.deleteThread(threadId);
  return invoke<void>("delete_thread", { threadId });
}

export async function forkThread(
  threadId: string,
  throughSeq?: number | null
): Promise<ThreadRecord> {
  if (!isTauriRuntime()) return previewBackend.forkThread(threadId, throughSeq);
  return invoke<ThreadRecord>("fork_thread", {
    threadId,
    throughSeq: throughSeq ?? null,
  });
}

export async function listTurns(threadId: string): Promise<TurnRecord[]> {
  if (!isTauriRuntime()) return previewBackend.listTurns(threadId);
  return invoke<TurnRecord[]>("list_turns", { threadId });
}

export async function sendMessage(input: SendMessageInput): Promise<TurnRecord> {
  if (!isTauriRuntime()) return previewBackend.sendMessage(input);
  return invoke<TurnRecord>("send_message", { input });
}

export async function steerTurn(threadId: string, note: string): Promise<void> {
  if (!isTauriRuntime()) return previewBackend.steerTurn(threadId, note);
  return invoke<void>("steer_turn", { threadId, note });
}

export async function cancelTurn(threadId: string): Promise<void> {
  if (!isTauriRuntime()) return previewBackend.cancelTurn(threadId);
  return invoke<void>("cancel_turn", { threadId });
}

export async function stageAttachment(sourcePath: string): Promise<AttachmentRef> {
  if (!isTauriRuntime()) return previewBackend.stageAttachment(sourcePath);
  return invoke<AttachmentRef>("stage_attachment", { sourcePath });
}

// Approvals & QuestionGate
export async function resolveApproval(
  approvalId: string,
  decision: ApprovalDecision,
  reason?: string | null
): Promise<ApprovalRequest> {
  if (!isTauriRuntime()) {
    return previewBackend.resolveApproval(approvalId, decision, reason);
  }
  return invoke<ApprovalRequest>("resolve_approval", {
    approvalId,
    decision,
    reason: reason ?? null,
  });
}

export async function answerQuestion(
  questionId: string,
  answer: string
): Promise<QuestionRequest> {
  if (!isTauriRuntime()) return previewBackend.answerQuestion(questionId, answer);
  return invoke<QuestionRequest>("answer_question", { questionId, answer });
}

// Git Worktree & Snapshots
export async function getThreadDiff(
  threadId: string,
  turnSeq?: number | null
): Promise<WorktreeDiffResponse> {
  if (!isTauriRuntime()) return previewBackend.getThreadDiff(threadId, turnSeq);
  return invoke<WorktreeDiffResponse>("get_thread_diff", {
    threadId,
    turnSeq: turnSeq ?? null,
  });
}

export async function revertThreadToTurn(
  threadId: string,
  turnSeq: number
): Promise<ThreadRecord> {
  if (!isTauriRuntime()) return previewBackend.revertThreadToTurn(threadId, turnSeq);
  return invoke<ThreadRecord>("revert_thread_to_turn", { threadId, turnSeq });
}

export async function landWorktree(
  threadId: string,
  targetBranch?: string | null,
  commitMessage?: string | null
): Promise<LandWorktreeResult> {
  if (!isTauriRuntime()) {
    return previewBackend.landWorktree(threadId, targetBranch, commitMessage);
  }
  return invoke<LandWorktreeResult>("land_worktree", {
    threadId,
    targetBranch: targetBranch ?? null,
    commitMessage: commitMessage ?? null,
  });
}

// Search
export async function searchThreads(
  query: string,
  limit?: number | null
): Promise<SearchHit[]> {
  if (!isTauriRuntime()) return previewBackend.searchThreads(query, limit ?? 20);
  return invoke<SearchHit[]>("search_threads", { query, limit: limit ?? 20 });
}

// Agents & Doctor
export async function runAgentDoctor(): Promise<AgentDoctorItem[]> {
  if (!isTauriRuntime()) return previewBackend.runAgentDoctor();
  return invoke<AgentDoctorItem[]>("run_agent_doctor");
}

export async function refreshAgentModels(
  agentId: string,
  force = false
): Promise<RefreshAgentModelsResponse> {
  if (!isTauriRuntime()) return previewBackend.refreshAgentModels(agentId, force);
  return invoke<RefreshAgentModelsResponse>("refresh_agent_models", {
    agentId,
    force,
  });
}

export async function upsertCustomAgent(
  config: CustomAgentConfig
): Promise<CustomAgentConfig> {
  if (!isTauriRuntime()) return previewBackend.upsertCustomAgent(config);
  return invoke<CustomAgentConfig>("upsert_custom_agent", { config });
}

export async function deleteCustomAgent(agentId: string): Promise<void> {
  if (!isTauriRuntime()) return previewBackend.deleteCustomAgent(agentId);
  return invoke<void>("delete_custom_agent", { agentId });
}

// BYOS Accounts
export async function createAccount(
  input: CreateAccountInput
): Promise<ByosAccount> {
  if (!isTauriRuntime()) return previewBackend.createAccount(input);
  return invoke<ByosAccount>("create_account", { input });
}

export async function updateAccount(
  accountId: string,
  label?: string | null,
  priority?: number | null,
  enabled?: boolean | null
): Promise<ByosAccount> {
  if (!isTauriRuntime()) {
    return previewBackend.updateAccount(accountId, label, priority, enabled);
  }
  return invoke<ByosAccount>("update_account", {
    accountId,
    label: label ?? null,
    priority: priority ?? null,
    enabled: enabled ?? null,
  });
}

export async function clearAccountCooldown(
  accountId: string
): Promise<ByosAccount> {
  if (!isTauriRuntime()) return previewBackend.clearAccountCooldown(accountId);
  return invoke<ByosAccount>("clear_account_cooldown", { accountId });
}

export async function deleteAccount(accountId: string): Promise<void> {
  if (!isTauriRuntime()) return previewBackend.deleteAccount(accountId);
  return invoke<void>("delete_account", { accountId });
}

export async function launchAccountLoginTerminal(
  accountId: string
): Promise<void> {
  if (!isTauriRuntime()) {
    return previewBackend.launchAccountLoginTerminal(accountId);
  }
  return invoke<void>("launch_account_login_terminal", { accountId });
}

// Native OS Actions
export async function openInIde(
  path: string,
  ideId?: string | null
): Promise<void> {
  if (!isTauriRuntime()) return previewBackend.openInIde(path, ideId);
  return invoke<void>("open_in_ide", { path, ideId: ideId ?? null });
}

export async function revealInFileManager(path: string): Promise<void> {
  if (!isTauriRuntime()) return previewBackend.revealInFileManager(path);
  return invoke<void>("reveal_in_file_manager", { path });
}

// Native File / Folder Dialogs
export async function pickDirectory(defaultPath?: string): Promise<string | null> {
  if (!isTauriRuntime()) {
    return `/Users/dev/workspace/sample-project-${Math.floor(Math.random() * 90 + 10)}`;
  }
  const selected = await openNativeDialog({
    directory: true,
    multiple: false,
    defaultPath,
  });
  return typeof selected === "string" ? selected : null;
}

export async function pickFiles(): Promise<string[]> {
  if (!isTauriRuntime()) {
    return ["/Users/dev/workspace/ollie-desktop/README.md"];
  }
  const selected = await openNativeDialog({
    directory: false,
    multiple: true,
  });
  if (!selected) return [];
  return Array.isArray(selected) ? selected : [selected];
}
