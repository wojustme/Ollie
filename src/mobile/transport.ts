import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AgentExecutionMode,
  ApprovalRequest,
  AttachmentRef,
  DeletionEntry,
  LandingPreview,
  LandingRequest,
  LandWorktreeResult,
  OllieHostRef,
  PrototypeSummary,
  QuestionRequest,
  ThreadRecord,
  TurnRecord,
  WorktreeDiffResponse,
} from "../ipc/types.ts";
import type {
  MessageSendReceipt,
  MobileConnectionState,
  RemoteAgentModelsResult,
  RemoteAgentsCatalog,
  RemoteApprovalDecision,
  RemoteBootstrapSnapshot,
  RemoteQueueSteerResult,
  SequencedControlEvent,
  ThreadQueueState,
} from "./model.ts";

export interface DiscoveredLanHost {
  hostPubkeyB64: string;
  hostFingerprint: string;
  hostTag: string;
  hostName: string;
  endpoints: string[];
  sourceIp: string;
}

export interface ParsedPairingQr {
  protocolVersion: number;
  inviteId: string;
  hostPubkeyB64: string;
  hostFingerprint: string;
  hostName: string;
  lanEndpoints: string[];
  secretB64: string;
}

export interface ControlResponse<T = unknown> {
  requestId: string;
  ok: boolean;
  result?: T;
  error?: { code: string; message: string };
}

export type NativeQrScanOutcome =
  | { status: "scanned"; uri: string }
  | { status: "cancelled" }
  | { status: "permission_denied"; message: string }
  | { status: "unavailable"; message: string };

export function isMobileTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  );
}

function assertMobileRuntime() {
  if (!isMobileTauriRuntime()) {
    throw new Error(
      "Ollie Mobile LAN transport requires the native Tauri v2 iOS/Android shell (never falls back to mock data)."
    );
  }
}

/**
 * Converts Tauri structured command rejections (`{ code, message }`) or unknown throws
 * into readable `Error` instances so callers never display `"[object Object]"`.
 */
export function normalizeMobileError(err: unknown): Error {
  if (err instanceof Error) return err;
  if (typeof err === "string") return new Error(err);
  if (err && typeof err === "object") {
    const rec = err as { code?: unknown; message?: unknown };
    const code = typeof rec.code === "string" && rec.code.trim() ? rec.code.trim() : null;
    const message =
      typeof rec.message === "string" && rec.message.trim() ? rec.message.trim() : null;
    if (message) {
      return new Error(code ? `[${code}] ${message}` : message);
    }
    try {
      return new Error(JSON.stringify(err));
    } catch {
      // fall through
    }
  }
  return new Error(String(err));
}

async function invokeMobile<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  assertMobileRuntime();
  try {
    return await invoke<T>(cmd, args);
  } catch (err) {
    throw normalizeMobileError(err);
  }
}

export async function getMobileConnectionState(): Promise<MobileConnectionState> {
  assertMobileRuntime();
  return invoke("mobile_connection_state");
}

export async function getMobileDeviceFingerprint(): Promise<string> {
  assertMobileRuntime();
  return invoke("mobile_device_fingerprint");
}

export async function discoverLanHosts(timeoutMs = 1500): Promise<DiscoveredLanHost[]> {
  return invokeMobile("mobile_discover_lan_hosts", { timeoutMs });
}

export async function parsePairingQr(qrUri: string): Promise<ParsedPairingQr> {
  return invokeMobile("mobile_parse_pairing_qr", { qrUri });
}

export async function pairWithQr(qrUri: string): Promise<MobileConnectionState> {
  return invokeMobile("mobile_pair_with_qr", { qrUri });
}

export async function scanQrNative(): Promise<NativeQrScanOutcome> {
  if (!isMobileTauriRuntime()) {
    return {
      status: "unavailable",
      message: "Native iOS AVFoundation QR scanner requires the native mobile shell.",
    };
  }
  return invoke<NativeQrScanOutcome>("mobile_scan_qr_native");
}

export async function takePendingDeepLink(): Promise<string | null> {
  if (!isMobileTauriRuntime()) return null;
  return invoke<string | null>("mobile_take_pending_deep_link");
}

/**
 * Subscribe to incoming `ollie://pair?...#s=...` deep-link URLs (e.g. from iOS System Camera).
 * Also drains any cold-launch URL buffered prior to WebView mount.
 */
export function subscribeMobileDeepLinks(
  onDeepLink: (uri: string) => void
): Promise<UnlistenFn> {
  if (!isMobileTauriRuntime()) {
    return Promise.resolve(() => {});
  }
  let disposed = false;
  let lastUri: string | null = null;
  let lastDeliveredAt = 0;

  const deliver = (raw: string | null | undefined) => {
    if (disposed || !raw) return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const now = Date.now();
    if (trimmed === lastUri && now - lastDeliveredAt < 1500) return;
    lastUri = trimmed;
    lastDeliveredAt = now;
    onDeepLink(trimmed);
  };

  return listen<string>("ollie-mobile://deep-link", (e) => {
    deliver(e.payload);
    void takePendingDeepLink().catch(() => {});
  })
    .then((unlisten) => {
      void takePendingDeepLink()
        .then((pending) => deliver(pending))
        .catch(() => {});
      return () => {
        disposed = true;
        unlisten();
      };
    })
    .catch((err) => {
      console.error("[Ollie Mobile] failed to subscribe to deep-link events:", err);
      void takePendingDeepLink()
        .then((pending) => deliver(pending))
        .catch(() => {});
      return () => {
        disposed = true;
      };
    });
}

export async function pairWithPin(
  endpoint: string,
  hostPubkeyB64: string,
  dynamicPin: string
): Promise<MobileConnectionState> {
  return invokeMobile("mobile_pair_with_pin", { endpoint, hostPubkeyB64, dynamicPin });
}

export async function connectPinnedHost(
  host: OllieHostRef,
  endpoints: string[]
): Promise<MobileConnectionState> {
  return invokeMobile("mobile_connect_pinned_host", { host, endpoints });
}

/**
 * Wake a paused reconnect backoff immediately or probe the active LAN socket with a short
 * Pong deadline (<=1.5s) to detect iOS sleep-frozen zombie sockets right on app foreground.
 */
export async function resumeConnection(): Promise<MobileConnectionState> {
  return invokeMobile("mobile_resume_connection");
}

export async function disconnectHost(): Promise<void> {
  return invokeMobile("mobile_disconnect");
}

export async function forgetPinnedHost(): Promise<void> {
  return invokeMobile("mobile_forget_pinned_host");
}

export async function mobileRpc<T>(
  method: string,
  params?: Record<string, unknown>,
  requestId: string = crypto.randomUUID()
): Promise<T> {
  const payload = params === undefined ? { method } : { method, params };
  const resp = await invokeMobile<ControlResponse<T>>("mobile_rpc", { requestId, payload });
  if (!resp.ok) {
    const code = resp.error?.code ?? "internal";
    const msg = resp.error?.message ?? "Remote control request failed";
    throw new Error(`[${code}] ${msg}`);
  }
  return resp.result as T;
}

export function subscribeMobileEvents(
  onEvent: (ev: SequencedControlEvent) => void,
  onState: (st: MobileConnectionState) => void
): Promise<UnlistenFn> {
  if (!isMobileTauriRuntime()) {
    return Promise.resolve(() => {});
  }
  return Promise.all([
    listen<SequencedControlEvent>("ollie-mobile://event", (e) => onEvent(e.payload)),
    listen<MobileConnectionState>("ollie-mobile://state", (e) => onState(e.payload)),
  ])
    .then(([u1, u2]) => () => {
      u1();
      u2();
    })
    .catch((err) => {
      console.error("[Ollie Mobile] failed to subscribe to Tauri mobile events:", err);
      throw normalizeMobileError(err);
    });
}

// High-level typed RPC wrappers matching `ollie-control-protocol`
export const remoteApi = {
  bootstrap: () => mobileRpc<RemoteBootstrapSnapshot>("session_bootstrap"),
  agentsCatalog: () => mobileRpc<RemoteAgentsCatalog>("agents_catalog"),
  refreshAgentModels: (agentId: string, force = false) =>
    mobileRpc<RemoteAgentModelsResult>("agents_refresh_models", {
      agent_id: agentId,
      force,
    }),
  threadsList: (projectId: string | null = null, includeArchived = false) =>
    mobileRpc<ThreadRecord[]>("threads_list", {
      project_id: projectId,
      include_archived: includeArchived,
    }),
  turnsPage: (threadId: string, beforeSeq?: number | null, limit = 30) =>
    mobileRpc<TurnRecord[]>("turns_page", { thread_id: threadId, before_seq: beforeSeq ?? null, limit }),
  createThread: (
    projectId: string | null,
    title?: string,
    agentId?: string,
    modelId?: string | null
  ) =>
    mobileRpc<ThreadRecord>("threads_create", {
      project_id: projectId,
      title: title ?? null,
      agent_id: agentId ?? null,
      model_id: modelId ?? null,
    }),
  updateThreadMeta: (threadId: string, patch: { title?: string; pinned?: boolean; archived?: boolean }) =>
    mobileRpc<ThreadRecord>("threads_update_meta", { thread_id: threadId, ...patch }),
  previewDeleteThread: (threadId: string) =>
    mobileRpc<DeletionEntry[]>("threads_preview_delete", { thread_id: threadId }),
  deleteThread: (
    threadId: string,
    keepWorkspaces = true,
    requestId: string = crypto.randomUUID()
  ) =>
    mobileRpc<{ threadId: string; deleted: boolean }>(
      "threads_delete",
      { thread_id: threadId, keep_workspaces: keepWorkspaces },
      requestId
    ),
  updateThreadConfig: (
    threadId: string,
    patch: {
      agentId?: string;
      modelId?: string | null;
      reasoningEffort?: string | null;
      inferenceSpeed?: string | null;
      executionMode?: AgentExecutionMode;
    }
  ) => {
    const params: Record<string, unknown> = { thread_id: threadId };
    if (patch.agentId !== undefined) params.agent_id = patch.agentId;
    // Empty string clears stored Option<String> via `clean_opt_string` on Desktop.
    if (patch.modelId !== undefined) params.model_id = patch.modelId ?? "";
    if (patch.reasoningEffort !== undefined) params.reasoning_effort = patch.reasoningEffort ?? "";
    if (patch.inferenceSpeed !== undefined) params.inference_speed = patch.inferenceSpeed ?? "";
    if (patch.executionMode !== undefined) params.execution_mode = patch.executionMode;
    return mobileRpc<ThreadRecord>("threads_update_config", params);
  },
  uploadImage: (filename: string, dataB64: string) =>
    mobileRpc<AttachmentRef>("attachments_upload_image", { filename, data_b64: dataB64 }),
  sendMessage: (
    requestId: string,
    threadId: string,
    prompt: string,
    attachments: AttachmentRef[],
    expectedHistoryEpoch?: number,
    expectedQueueRevision?: number,
    executionMode?: AgentExecutionMode
  ) =>
    mobileRpc<MessageSendReceipt>(
      "messages_send",
      {
        thread_id: threadId,
        prompt,
        attachments,
        expected_history_epoch: expectedHistoryEpoch ?? null,
        expected_queue_revision: expectedQueueRevision ?? null,
        execution_mode: executionMode ?? null,
      },
      requestId
    ),
  pauseQueue: (threadId: string, expectedRevision: number) =>
    mobileRpc<ThreadQueueState>("queue_pause", {
      thread_id: threadId,
      expected_revision: expectedRevision,
    }),
  resumeQueue: (threadId: string, expectedRevision: number) =>
    mobileRpc<ThreadQueueState>("queue_resume", {
      thread_id: threadId,
      expected_revision: expectedRevision,
    }),
  removeQueued: (threadId: string, targetRequestId: string, expectedRevision: number) =>
    mobileRpc<ThreadQueueState>("queue_remove", {
      thread_id: threadId,
      target_request_id: targetRequestId,
      expected_revision: expectedRevision,
    }),
  reorderQueue: (threadId: string, requestIds: string[], expectedRevision: number) =>
    mobileRpc<ThreadQueueState>("queue_reorder", {
      thread_id: threadId,
      request_ids: requestIds,
      expected_revision: expectedRevision,
    }),
  steerQueued: (
    threadId: string,
    targetRequestId: string,
    expectedTurnId: string,
    expectedRevision: number
  ) =>
    mobileRpc<RemoteQueueSteerResult>("queue_steer", {
      thread_id: threadId,
      target_request_id: targetRequestId,
      expected_turn_id: expectedTurnId,
      expected_revision: expectedRevision,
    }),
  replaceQueued: (
    threadId: string,
    targetRequestId: string,
    prompt: string,
    attachments: AttachmentRef[],
    expectedRevision: number
  ) =>
    mobileRpc<ThreadQueueState>("queue_replace", {
      thread_id: threadId,
      target_request_id: targetRequestId,
      prompt,
      attachments,
      expected_revision: expectedRevision,
    }),
  applyQueueSettings: (threadId: string, targetRequestId: string, expectedRevision: number) =>
    mobileRpc<ThreadQueueState>("queue_apply_settings", {
      thread_id: threadId,
      target_request_id: targetRequestId,
      expected_revision: expectedRevision,
    }),
  resolveApproval: (
    approvalId: string,
    decision: RemoteApprovalDecision,
    expectedTurnId?: string
  ) =>
    mobileRpc<ApprovalRequest>("approvals_resolve", {
      approval_id: approvalId,
      expected_turn_id: expectedTurnId ?? null,
      decision,
    }),
  answerQuestion: (questionId: string, answer: string) =>
    mobileRpc<QuestionRequest>("questions_answer", { question_id: questionId, answer }),
  cancelTurn: (threadId: string, expectedTurnId: string) =>
    mobileRpc<{ stopping: boolean }>("turns_cancel", {
      thread_id: threadId,
      expected_turn_id: expectedTurnId,
    }),
  steerTurn: (threadId: string, expectedTurnId: string, note: string) =>
    mobileRpc<{ steered: boolean }>("turns_steer", {
      thread_id: threadId,
      expected_turn_id: expectedTurnId,
      note,
    }),
  setOlliePaused: (threadId: string, expectedTurnId: string, paused: boolean) =>
    mobileRpc<{ turnId: string; paused: boolean }>("turns_set_ollie_paused", {
      thread_id: threadId,
      expected_turn_id: expectedTurnId,
      paused,
    }),
  workspaceDiff: (threadId: string) =>
    mobileRpc<{ threadId: string; diff: WorktreeDiffResponse }>("workspace_diff", {
      thread_id: threadId,
    }),
  previewLandWorktree: (threadId: string, targetBranch: string) =>
    mobileRpc<LandingPreview>("workspace_preview_land_worktree", {
      thread_id: threadId,
      target_branch: targetBranch,
    }),
  landWorktree: (threadId: string, request: LandingRequest) =>
    mobileRpc<{ threadId: string; result: LandWorktreeResult }>("workspace_land_worktree", {
      thread_id: threadId,
      request,
    }),
  previewRecovery: (threadId: string, targetSeq: number) =>
    mobileRpc<{ stamp: unknown; changes: Array<{ path: string; status: string }> }>(
      "workspace_preview_recovery",
      { thread_id: threadId, target_seq: targetSeq }
    ),
  applyRecovery: (threadId: string, stamp: unknown) =>
    mobileRpc<ThreadRecord>("workspace_apply_recovery", { thread_id: threadId, stamp }),
  listPrototypes: (threadId: string) =>
    mobileRpc<PrototypeSummary[]>("prototypes_list", { thread_id: threadId }),
  getPrototype: (threadId: string, prototypeId: string, version: number) =>
    mobileRpc<{ html: string; title: string }>("prototypes_get", {
      thread_id: threadId,
      prototype_id: prototypeId,
      version,
    }),
};
