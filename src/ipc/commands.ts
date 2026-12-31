import type { RecoveryPreview, RecoveryStamp, RecoveryTarget, Rescue } from "./recovery";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openNativeDialog } from "@tauri-apps/plugin-dialog";
import { attachmentName, documentMime, ollieExtensions, type AttachmentPolicy, type AttachmentSource } from "./attachmentBatch.ts";
import type {
  AgentDoctorItem,
  AppSettings,
  ApprovalDecision,
  ApprovalRequest,
  AttachmentRef,
  BootstrapState,
  BrowserDoctorStatus,
  ByosAccount,
  ChromeExtensionCheckReport,
  ClearComputerScreenshotsResult,
  ComputerActivity,
  ComputerControlStatus,
  ComputerDoctorStatus,
  ComputerPermissionKind,
  ConnectSshInput,
  CreateAccountInput,
  CreateProjectInput,
  CreateThreadInput,
  CurrentChromeStatus,
  CustomAgentConfig,
  DeletionEntry,
  DesktopWindowInfo,
  EmergencyStopComputerResult,
  EngineEvent,
  KeepAwakeMode,
  LandingPreview,
  LandingRequest,
  LandWorktreeResult,
  ProjectRecord,
  QuestionRequest,
  QueueEntry,
  QueueMutation,
  RefreshAgentModelsResponse,
  RemoteDirs,
  SearchFilters,
  SearchHit,
  SendMessageInput,
  SshBinding,
  SshProbe,
  ThreadComputerScope,
  ThreadRecord,
  ThreadTrajectoryResponse,
  ThreadTrajectoryPage,
  ThreadUsage,
  TurnRecord,
  UpdateProjectInput,
  UpdateThreadInput,
  WorktreeDiffResponse,
} from "./types";

// Desktop windows must never initialize sample data. The browser shares one
// module and can dispatch subsequent commands without another import round trip.
type PreviewBackend = typeof import("./preview").previewBackend;
let preview: PreviewBackend | undefined;
async function withPreview<T>(run: (api: PreviewBackend) => T) {
  preview ??= (await import("./preview.ts")).previewBackend;
  return run(preview);
}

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
    return withPreview((api) => api.subscribe(handler));
  }
  const unlisten = await listen<EngineEvent>("ollie://event", (ev) => {
    handler(ev.payload);
  });
  return unlisten;
}

// Bootstrap & Settings
export async function retryTurnSave(threadId: string, turnId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke("retry_turn_save", { threadId, turnId });
}

export async function bootstrapState(): Promise<BootstrapState> {
  if (!isTauriRuntime()) return withPreview((api) => api.bootstrapState());
  return invoke<BootstrapState>("bootstrap_state");
}

export async function updateSettings(settings: AppSettings): Promise<AppSettings> {
  if (!isTauriRuntime()) return withPreview((api) => api.updateSettings(settings));
  return invoke<AppSettings>("update_settings", { settings });
}

export async function setKeepAwakeMode(
  mode: KeepAwakeMode
): Promise<{ active: boolean; mode: KeepAwakeMode }> {
  if (!isTauriRuntime()) return withPreview((api) => api.setKeepAwakeMode(mode));
  return invoke<{ active: boolean; mode: KeepAwakeMode }>("set_keep_awake_mode", {
    mode,
  });
}

// Remote SSH workspaces
export async function listSshHosts(): Promise<string[]> {
  if (!isTauriRuntime()) return withPreview((api) => api.listSshHosts());
  return invoke<string[]>("list_ssh_hosts");
}

export async function connectSsh(input: ConnectSshInput): Promise<SshProbe> {
  if (!isTauriRuntime()) return withPreview((api) => api.connectSsh(input));
  return invoke<SshProbe>("connect_ssh", { ...input });
}

export async function listRemoteDirs(ssh: SshBinding, path: string): Promise<RemoteDirs> {
  if (!isTauriRuntime()) return withPreview((api) => api.listRemoteDirs(ssh, path));
  return invoke<RemoteDirs>("list_remote_dirs", { ssh, path });
}

export async function sshStatus(ssh: SshBinding): Promise<boolean> {
  if (!isTauriRuntime()) return withPreview((api) => api.sshStatus(ssh));
  return invoke<boolean>("ssh_status", { ssh });
}

export async function sshAgents(ssh: SshBinding): Promise<AgentDoctorItem[]> {
  if (!isTauriRuntime()) return withPreview((api) => api.sshAgents(ssh));
  return invoke<AgentDoctorItem[]>("ssh_agents", { ssh });
}

export async function disconnectSsh(ssh: SshBinding): Promise<void> {
  if (!isTauriRuntime()) return withPreview((api) => api.disconnectSsh(ssh));
  return invoke<void>("disconnect_ssh", { ssh });
}

// Projects
export async function createProject(
  input: CreateProjectInput
): Promise<ProjectRecord> {
  if (!isTauriRuntime()) return withPreview((api) => api.createProject(input));
  return invoke<ProjectRecord>("create_project", { input });
}

export async function updateProject(
  input: UpdateProjectInput
): Promise<ProjectRecord> {
  if (!isTauriRuntime()) return withPreview((api) => api.updateProject(input));
  return invoke<ProjectRecord>("update_project", { input });
}

export async function previewDeletion(
  target: { projectId: string } | { threadId: string },
): Promise<DeletionEntry[]> {
  if (!isTauriRuntime()) return withPreview((api) => api.previewDeletion(target));
  return invoke<DeletionEntry[]>("preview_deletion", target);
}

export async function deleteProject(
  projectId: string,
  keepWorkspaces: boolean,
  expectedThreadIds: string[],
): Promise<void> {
  if (!isTauriRuntime()) return withPreview((api) => api.deleteProject(projectId, expectedThreadIds));
  return invoke<void>("delete_project", { projectId, keepWorkspaces, expectedThreadIds });
}

// Threads & Turns
export async function createThread(
  input: CreateThreadInput,
  computerScope?: ThreadComputerScope,
  requestId?: string
): Promise<ThreadRecord> {
  if (!isTauriRuntime()) return withPreview((api) => api.createThread(input, computerScope, requestId));
  return invoke<ThreadRecord>("create_thread", { input, computerScope: computerScope ?? null, requestId });
}

export async function updateThread(
  input: UpdateThreadInput
): Promise<ThreadRecord> {
  if (!isTauriRuntime()) return withPreview((api) => api.updateThread(input));
  return invoke<ThreadRecord>("update_thread", { input });
}

export async function deleteThread(threadId: string, keepWorkspaces: boolean): Promise<void> {
  if (!isTauriRuntime()) return withPreview((api) => api.deleteThread(threadId));
  return invoke<void>("delete_thread", { threadId, keepWorkspaces });
}

export async function forkThread(
  threadId: string,
  throughSeq?: number | null
): Promise<ThreadRecord> {
  if (!isTauriRuntime()) return withPreview((api) => api.forkThread(threadId, throughSeq));
  return invoke<ThreadRecord>("fork_thread", {
    threadId,
    throughSeq: throughSeq ?? null,
  });
}

export async function listTurns(threadId: string): Promise<TurnRecord[]> {
  if (!isTauriRuntime()) return withPreview((api) => api.listTurns(threadId));
  return invoke<TurnRecord[]>("list_turns", { threadId });
}

export async function listTurnsPage(
  threadId: string,
  beforeSeq: number | null,
  limit: number
): Promise<TurnRecord[]> {
  if (!isTauriRuntime()) return withPreview((api) => api.listTurnsPage(threadId, beforeSeq, limit));
  return invoke<TurnRecord[]>("list_turns_page", { threadId, beforeSeq, limit });
}

export async function getThreadTrajectory(threadId: string): Promise<ThreadTrajectoryResponse> {
  if (!isTauriRuntime()) return withPreview((api) => api.getThreadTrajectory(threadId));
  return invoke<ThreadTrajectoryResponse>("get_thread_trajectory", { threadId });
}

export async function getThreadTrajectoryPage(
  threadId: string, beforeSeq: number | null = null, limit = 40, query = "", onlyErrors = false,
): Promise<ThreadTrajectoryPage> {
  if (!isTauriRuntime()) return withPreview((api) => api.getThreadTrajectoryPage(threadId, beforeSeq, limit, query, onlyErrors));
  return invoke("get_thread_trajectory_page", { threadId, beforeSeq, limit, query, onlyErrors });
}

export async function threadUsage(threadId: string): Promise<ThreadUsage> {
  if (!isTauriRuntime()) return withPreview((api) => api.threadUsage(threadId));
  return invoke<ThreadUsage>("thread_usage", { threadId });
}

export async function listPendingMessages(threadId?: string): Promise<QueueEntry[]> {
  if (!isTauriRuntime()) return withPreview((api) => api.listPendingMessages(threadId));
  return invoke("list_pending_messages", { threadId });
}

export async function mutateMessageQueue(threadId: string, change: QueueMutation): Promise<void> {
  if (!isTauriRuntime()) return withPreview((api) => api.mutateMessageQueue(threadId, change));
  return invoke("mutate_message_queue", { threadId, change });
}

export async function queueReceipt(threadId: string, requestId: string): Promise<string | null> {
  if (!isTauriRuntime()) return withPreview((api) => api.queueReceipt(threadId, requestId));
  return invoke("queue_receipt", { threadId, requestId });
}

export async function sendMessage(input: SendMessageInput, requestId?: string): Promise<TurnRecord> {
  if (!isTauriRuntime()) return withPreview(async (api) => {
    const turn = await api.sendMessage(input, undefined, !!requestId);
    if (requestId) api.acknowledgeMessage(input.threadId, requestId, turn.turnId);
    return turn;
  });
  return invoke<TurnRecord>("send_message", { input, requestId });
}

export async function reviewTurn(threadId: string, turnSeq: number): Promise<TurnRecord> {
  if (!isTauriRuntime()) return withPreview((api) => api.reviewTurn(threadId, turnSeq));
  return invoke<TurnRecord>("review_turn", { threadId, turnSeq });
}

export async function steerTurn(threadId: string, note: string, requestId?: string, turnId?: string): Promise<void> {
  if (!isTauriRuntime()) return withPreview(async (api) => {
    await api.steerTurn(threadId, note, turnId);
    if (requestId && turnId) api.acknowledgeMessage(threadId, requestId, turnId);
  });
  return invoke<void>("steer_turn", { threadId, note, requestId, turnId });
}

export async function setOlliePaused(threadId: string, turnId: string, paused: boolean): Promise<void> {
  if (!isTauriRuntime()) return withPreview((api) => api.setOlliePaused(threadId, turnId, paused));
  return invoke<void>("set_ollie_paused", { threadId, turnId, paused });
}

export async function getOlliePaused(threadId: string, turnId: string): Promise<boolean> {
  if (!isTauriRuntime()) return withPreview((api) => api.getOlliePaused(threadId, turnId));
  return invoke<boolean>("get_ollie_paused", { threadId, turnId });
}

export async function cancelTurn(threadId: string): Promise<void> {
  if (!isTauriRuntime()) return withPreview((api) => api.cancelTurn(threadId));
  return invoke<void>("cancel_turn", { threadId });
}

export async function stageAttachment(source: AttachmentSource): Promise<AttachmentRef> {
  if (typeof source === "string") {
    if (!isTauriRuntime()) return withPreview((api) => api.stageAttachment(source));
    return invoke<AttachmentRef>("stage_attachment", { sourcePath: source });
  }
  const name = attachmentName(source);
  if (!isTauriRuntime()) {
    const file = await withPreview((api) => api.stageAttachment(name));
    return { ...file, sizeBytes: source.size, mimeType: documentMime(name) ?? (source.type || file.mimeType) };
  }
  return invoke<AttachmentRef>("stage_attachment_bytes", new Uint8Array(await source.arrayBuffer()), {
    headers: { "x-ollie-filename": encodeURIComponent(name) },
  });
}

export async function readAttachmentDataUrl(path: string): Promise<string | null> {
  if (!isTauriRuntime()) {
    return withPreview((api) => api.readAttachmentDataUrl(path));
  }
  try {
    return await invoke<string>("read_attachment_data_url", { path });
  } catch {
    return null;
  }
}

// Approvals & QuestionGate
export async function resolveApproval(
  approvalId: string,
  decision: ApprovalDecision,
  reason?: string | null
): Promise<ApprovalRequest> {
  if (!isTauriRuntime()) {
    return withPreview((api) => api.resolveApproval(approvalId, decision, reason));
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
  if (!isTauriRuntime()) return withPreview((api) => api.answerQuestion(questionId, answer));
  return invoke<QuestionRequest>("answer_question", { questionId, answer });
}

// Git Worktree & Snapshots
export async function listSnapshotSeqs(threadId: string): Promise<number[]> {
  if (!isTauriRuntime()) return withPreview((api) => api.listSnapshotSeqs(threadId));
  return invoke<number[]>("list_snapshot_seqs", { threadId });
}

export async function getThreadDiff(
  threadId: string,
  turnSeq?: number | null
): Promise<WorktreeDiffResponse> {
  if (!isTauriRuntime()) return withPreview((api) => api.getThreadDiff(threadId, turnSeq));
  return invoke<WorktreeDiffResponse>("get_thread_diff", {
    threadId,
    turnSeq: turnSeq ?? null,
  });
}

export async function getThreadDiffCount(
  threadId: string,
  afterTurnSeq: number | null
): Promise<number> {
  if (!isTauriRuntime()) return (await withPreview((api) => api.getThreadDiff(threadId))).files.length;
  return invoke<number>("get_thread_diff_count", { threadId, afterTurnSeq });
}

export async function getThreadDiffSummary(
  threadId: string,
  turnSeq: number | null,
  previewPath?: string,
  options?: { includeStats?: boolean; headRef?: string | null }
): Promise<WorktreeDiffResponse> {
  if (!isTauriRuntime()) {
    const diff = await withPreview((api) => api.getThreadDiff(threadId, turnSeq));
    const preview = previewPath === undefined ? null
      : diff.files.find(f => f.path === previewPath) ?? diff.files[0];
    const includeStats = options?.includeStats !== false;
    return {
      ...diff,
      rawDiff: "",
      totalAdditions: includeStats ? diff.totalAdditions : 0,
      totalDeletions: includeStats ? diff.totalDeletions : 0,
      files: diff.files.map((f) => ({
        ...f,
        additions: includeStats ? f.additions : 0,
        deletions: includeStats ? f.deletions : 0,
        patch: f === preview ? f.patch : "",
      })),
    };
  }
  return invoke<WorktreeDiffResponse>("get_thread_diff_summary", {
    threadId,
    turnSeq,
    previewPath,
    includeStats: options?.includeStats ?? null,
    headRef: options?.headRef ?? null,
  });
}

export async function getThreadFileDiff(
  threadId: string,
  turnSeq: number | null,
  path: string,
  oldPath: string | null,
  headRef: string | null,
  omitRawDiff = false
): Promise<WorktreeDiffResponse> {
  if (!isTauriRuntime()) {
    const diff = await withPreview((api) => api.getThreadDiff(threadId, turnSeq));
    return { ...diff, rawDiff: omitRawDiff ? "" : diff.rawDiff, files: diff.files.filter((f) => f.path === path) };
  }
  return invoke<WorktreeDiffResponse>("get_thread_file_diff", {
    threadId, turnSeq, path, oldPath, headRef, omitRawDiff,
  });
}

export async function previewRecovery(threadId: string, target: RecoveryTarget): Promise<RecoveryPreview> {
  if (!isTauriRuntime()) return withPreview((api) => api.previewRecovery(threadId, target));
  return invoke("preview_recovery", { threadId, target });
}

export async function applyRecovery(stamp: RecoveryStamp): Promise<ThreadRecord> {
  if (!isTauriRuntime()) return withPreview((api) => api.applyRecovery(stamp));
  return invoke("apply_recovery", { stamp });
}

export async function listRescues(threadId: string): Promise<Rescue[]> {
  if (!isTauriRuntime()) return withPreview((api) => api.listRescues(threadId));
  return invoke("list_rescues", { threadId });
}

export async function previewLandWorktree(
  threadId: string,
  targetBranch: string
): Promise<LandingPreview> {
  if (!isTauriRuntime()) {
    const diff = await withPreview((api) => api.getThreadDiff(threadId, null));
    return { targetBranch, revision: diff.headRef, hasUncommitted: true, preserveSource: false, diff };
  }
  return invoke<LandingPreview>("preview_land_worktree", { threadId, targetBranch });
}

export async function landingFilePatch(
  diff: WorktreeDiffResponse, path: string, oldPath: string | null
): Promise<string> {
  if (!isTauriRuntime()) return diff.files.find((f) => f.path === path)?.patch ?? "";
  const { threadId, baseRef, headRef } = diff;
  return invoke<string>("landing_file_patch", { threadId, baseRef, headRef, path, oldPath });
}

export async function landWorktree(
  threadId: string,
  request: LandingRequest
): Promise<LandWorktreeResult> {
  if (!isTauriRuntime()) {
    const result = await withPreview((api) => api.landWorktree(threadId, request.targetBranch, request.commitMessage));
    return { ...result, filesChanged: request.selectedPaths.length };
  }
  return invoke<LandWorktreeResult>("land_worktree", { threadId, request });
}

export interface GitBranchesInfo {
  current: string | null;
  branches: string[];
  remotes: string[];
}

export interface GitPushResult {
  remote: string;
  branch: string;
  summary: string;
}

export interface PullRequestResult {
  url: string;
  headBranch: string;
  baseBranch: string;
}

export async function listProjectBranches(projectId: string): Promise<GitBranchesInfo> {
  if (!isTauriRuntime()) {
    return { current: "main", branches: ["main", "develop"], remotes: ["origin"] };
  }
  return invoke<GitBranchesInfo>("list_project_branches", { projectId });
}

export async function pushProjectBranch(
  projectId: string,
  branch: string,
  remote?: string | null
): Promise<GitPushResult> {
  if (!isTauriRuntime()) {
    const targetRemote = remote || "origin";
    return {
      remote: targetRemote,
      branch,
      summary: `Preview push: ${branch} -> ${targetRemote}/${branch}`,
    };
  }
  return invoke<GitPushResult>("push_project_branch", {
    projectId,
    branch,
    remote: remote ?? null,
  });
}

export async function createPullRequest(params: {
  projectId: string;
  headBranch: string;
  baseBranch: string;
  title: string;
  body: string;
}): Promise<PullRequestResult> {
  if (!isTauriRuntime()) {
    return {
      url: `https://github.com/example/repo/pull/1`,
      headBranch: params.headBranch,
      baseBranch: params.baseBranch,
    };
  }
  return invoke<PullRequestResult>("create_pull_request", params);
}

export async function listWorkspaceFiles(params: {
  threadId?: string | null;
  projectId?: string | null;
  query?: string;
  limit?: number;
}): Promise<string[]> {
  if (!isTauriRuntime()) {
    return withPreview((api) => api.listWorkspaceFiles(params));
  }
  return invoke<string[]>("list_workspace_files", {
    threadId: params.threadId ?? null,
    projectId: params.projectId ?? null,
    query: params.query ?? "",
    limit: params.limit ?? 40,
  });
}

// Search
export async function searchThreads(
  query: string,
  limit?: number | null,
  filters: SearchFilters = {},
): Promise<SearchHit[]> {
  if (!isTauriRuntime()) return withPreview((api) => api.searchThreads(query, limit ?? 20, filters));
  return invoke<SearchHit[]>("search_threads", { query, limit: limit ?? 20, ...filters });
}

// Agents & Doctor
export async function runAgentDoctor(): Promise<AgentDoctorItem[]> {
  if (!isTauriRuntime()) return withPreview((api) => api.runAgentDoctor());
  return invoke<AgentDoctorItem[]>("run_agent_doctor");
}

export async function refreshAgentModels(
  agentId: string,
  force = false
): Promise<RefreshAgentModelsResponse> {
  if (!isTauriRuntime()) return withPreview((api) => api.refreshAgentModels(agentId, force));
  return invoke<RefreshAgentModelsResponse>("refresh_agent_models", {
    agentId,
    force,
  });
}

export async function upsertCustomAgent(
  config: CustomAgentConfig
): Promise<CustomAgentConfig> {
  if (!isTauriRuntime()) return withPreview((api) => api.upsertCustomAgent(config));
  return invoke<CustomAgentConfig>("upsert_custom_agent", { config });
}

export async function deleteCustomAgent(agentId: string): Promise<void> {
  if (!isTauriRuntime()) return withPreview((api) => api.deleteCustomAgent(agentId));
  return invoke<void>("delete_custom_agent", { agentId });
}

// Browser-Use & MCP Doctor
export async function probeBrowserDoctor(): Promise<BrowserDoctorStatus> {
  if (!isTauriRuntime()) return withPreview((api) => api.probeBrowserDoctor());
  return invoke<BrowserDoctorStatus>("probe_browser_doctor");
}

export async function connectCurrentChrome(): Promise<CurrentChromeStatus> {
  if (!isTauriRuntime()) return withPreview((api) => api.connectCurrentChrome());
  return invoke<CurrentChromeStatus>("connect_current_chrome");
}

export async function currentChromeStatus(): Promise<CurrentChromeStatus> {
  if (!isTauriRuntime()) return withPreview((api) => api.currentChromeStatus());
  return invoke<CurrentChromeStatus>("current_chrome_status");
}

export async function selectChromeTab(
  targetId: string | null
): Promise<CurrentChromeStatus> {
  if (!isTauriRuntime()) return withPreview((api) => api.selectChromeTab(targetId));
  return invoke<CurrentChromeStatus>("select_chrome_tab", { targetId });
}

export async function reconnectChromeExtension(): Promise<CurrentChromeStatus> {
  if (!isTauriRuntime()) return withPreview((api) => api.reconnectChromeExtension());
  return invoke<CurrentChromeStatus>("reconnect_chrome_extension");
}

export async function prepareChromeExtensionDir(): Promise<string> {
  if (!isTauriRuntime()) return withPreview((api) => api.prepareChromeExtensionDir());
  return invoke<string>("prepare_chrome_extension_dir");
}

export async function checkChromeExtension(): Promise<ChromeExtensionCheckReport> {
  if (!isTauriRuntime()) return withPreview((api) => api.checkChromeExtension());
  return invoke<ChromeExtensionCheckReport>("check_chrome_extension");
}

export async function disconnectCurrentChrome(): Promise<CurrentChromeStatus> {
  if (!isTauriRuntime()) return withPreview((api) => api.disconnectCurrentChrome());
  return invoke<CurrentChromeStatus>("disconnect_current_chrome");
}

export async function closeManagedBrowser(): Promise<BrowserDoctorStatus> {
  if (!isTauriRuntime()) return withPreview((api) => api.closeManagedBrowser());
  return invoke<BrowserDoctorStatus>("close_managed_browser");
}

// Computer-Use (Desktop Automation)
export async function probeComputerDoctor(): Promise<ComputerDoctorStatus> {
  if (!isTauriRuntime()) return withPreview((api) => api.probeComputerDoctor());
  return invoke<ComputerDoctorStatus>("probe_computer_doctor");
}

export async function requestComputerPermission(
  kind: ComputerPermissionKind
): Promise<ComputerDoctorStatus> {
  if (!isTauriRuntime()) return withPreview((api) => api.requestComputerPermission(kind));
  return invoke<ComputerDoctorStatus>("request_computer_permission", { kind });
}

export async function listDesktopWindows(): Promise<DesktopWindowInfo[]> {
  if (!isTauriRuntime()) return withPreview((api) => api.listDesktopWindows());
  return invoke<DesktopWindowInfo[]>("list_desktop_windows");
}

export async function getThreadComputerScope(
  threadId: string
): Promise<ThreadComputerScope> {
  if (!isTauriRuntime()) return withPreview((api) => api.getThreadComputerScope(threadId));
  return invoke<ThreadComputerScope>("get_thread_computer_scope", { threadId });
}

export async function setThreadComputerScope(
  threadId: string,
  scope: ThreadComputerScope
): Promise<ThreadComputerScope> {
  if (!isTauriRuntime()) {
    return withPreview((api) => api.setThreadComputerScope(threadId, scope));
  }
  return invoke<ThreadComputerScope>("set_thread_computer_scope", {
    threadId,
    scope,
  });
}

export async function getComputerControlStatus(): Promise<ComputerControlStatus> {
  if (!isTauriRuntime()) return withPreview((api) => api.getComputerControlStatus());
  return invoke<ComputerControlStatus>("get_computer_control_status");
}

export async function emergencyStopComputer(): Promise<EmergencyStopComputerResult> {
  if (!isTauriRuntime()) return withPreview((api) => api.emergencyStopComputer());
  return invoke<EmergencyStopComputerResult>("emergency_stop_computer");
}

export async function clearComputerScreenshots(): Promise<ClearComputerScreenshotsResult> {
  if (!isTauriRuntime()) return withPreview((api) => api.clearComputerScreenshots());
  return invoke<ClearComputerScreenshotsResult>("clear_computer_screenshots");
}

// BYOS Accounts
export async function createAccount(
  input: CreateAccountInput
): Promise<ByosAccount> {
  if (!isTauriRuntime()) return withPreview((api) => api.createAccount(input));
  return invoke<ByosAccount>("create_account", { input });
}

export async function updateAccount(
  accountId: string,
  label?: string | null,
  priority?: number | null,
  enabled?: boolean | null
): Promise<ByosAccount> {
  if (!isTauriRuntime()) {
    return withPreview((api) => api.updateAccount(accountId, label, priority, enabled));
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
  if (!isTauriRuntime()) return withPreview((api) => api.clearAccountCooldown(accountId));
  return invoke<ByosAccount>("clear_account_cooldown", { accountId });
}

export async function deleteAccount(accountId: string): Promise<void> {
  if (!isTauriRuntime()) return withPreview((api) => api.deleteAccount(accountId));
  return invoke<void>("delete_account", { accountId });
}

export async function launchAccountLoginTerminal(
  accountId: string
): Promise<void> {
  if (!isTauriRuntime()) {
    return withPreview((api) => api.launchAccountLoginTerminal(accountId));
  }
  return invoke<void>("launch_account_login_terminal", { accountId });
}

// Native OS Actions
export async function openInIde(
  path: string,
  ideId?: string | null
): Promise<void> {
  if (!isTauriRuntime()) return withPreview((api) => api.openInIde(path, ideId));
  return invoke<void>("open_in_ide", { path, ideId: ideId ?? null });
}

export async function listComputerActivity(
  before: ComputerActivity["cursor"] | null, limit: number
): Promise<ComputerActivity[]> {
  if (!isTauriRuntime()) return [];
  return invoke<ComputerActivity[]>("list_computer_activity", { before, limit });
}

export async function exportThreadPatch(threadId: string): Promise<string | null> {
  return invoke<string | null>("export_thread_patch", { threadId });
}

export async function revealInFileManager(path: string): Promise<void> {
  if (!isTauriRuntime()) return withPreview((api) => api.revealInFileManager(path));
  return invoke<void>("reveal_in_file_manager", { path });
}

export async function openExternalUrl(url: string): Promise<void> {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return;
  if (!isTauriRuntime()) {
    window.open(trimmed, "_blank", "noopener,noreferrer");
    return;
  }
  return invoke<void>("open_external_url", { url: trimmed });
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

export async function pickFiles(policy: AttachmentPolicy = "all"): Promise<string[]> {
  if (!isTauriRuntime()) {
    return (policy === "all" ? ["README.md", "layout.png", "feedback.wav"] : ["report.pdf", "metrics.xlsx", "server.log"]).map((name) =>
      `/Users/dev/workspace/ollie-desktop/${name}`
    );
  }
  const selected = await openNativeDialog({
    directory: false,
    multiple: true,
    filters: policy === "all" ? undefined : [{ name: "Ollie Agent", extensions: ollieExtensions(policy === "documentsAndImages") }],
  });
  if (!selected) return [];
  return Array.isArray(selected) ? selected : [selected];
}
