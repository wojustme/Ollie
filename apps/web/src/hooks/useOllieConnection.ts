/**
 * Ollie 守护进程连接与状态同步 Hook。
 *
 * 架构边界（对应 `docs/01-architecture-overview.md` 客户端零宿主机 I/O 原则）：
 * - 前端绝不直接访问本地 SQLite、Git 工作树或 CLI 进程；
 * - 支持三种入口无缝接入：
 *   1. Tauri v2 桌面端：经 `DesktopBridge` 连接本地 Sidecar/已附着守护进程或自定义远程 Profile，
 *      同步系统托盘快捷审批、防休眠覆写并监听托盘事件回写；
 *   2. `ollie web` 浏览器启动：经 `urlAuth.ts` 解析 `#token=...&thread=...` 存入 `sessionStorage`
 *      并立即从地址栏脱敏剥离 Token，自动深链定位目标会话；
 *   3. 纯浏览器本地模式：启用 Web Notification API 与标签页标题待审批提醒角标。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  OllieClientSyncStore,
  OllieRpcWebSocketClient,
  type RpcConnectionState,
} from "@ollie/client";
import type {
  ApprovalRecord,
  DaemonConnectionProfile,
  DesktopApprovalNotification,
  DesktopBridge,
  ThreadDetailView,
  ThreadDiffView,
  WorkbenchBootstrapView,
  WorktreeStatusView,
} from "@ollie/contracts";
import { detectDesktopBridge } from "../index.ts";
import { formatApprovalDocumentTitle } from "../workbench/approvalUtils.ts";
import type { DoctorAgentEntry, WorkbenchTab } from "../workbench/types.ts";
import { resolveStartupAuthAndThread } from "../workbench/urlAuth.ts";

export interface UseOllieConnectionResult {
  bridge: DesktopBridge | null;
  store: OllieClientSyncStore;
  clientRef: React.RefObject<OllieRpcWebSocketClient | null>;
  storeVersion: number;
  connState: RpcConnectionState;
  profileLabel: string;
  activeProfile: DaemonConnectionProfile | null;
  httpBaseUrl: string;
  authToken: string | null;
  doctorAgents: DoctorAgentEntry[];
  /** 重新拉取 `/api/doctor`（如注册自定义 Agent 或刷新模型目录后）。 */
  refreshDoctor: () => Promise<void>;
  diffView: ThreadDiffView | null;
  loadingDiff: boolean;
  worktreeStatus: WorktreeStatusView | null;
  keepAwakeOverride: boolean | null;
  errorBanner: string | null;
  setErrorBanner: (message: string | null) => void;
  loadThreadDetail: (threadId: string) => Promise<void>;
  markThreadLoaded: (threadId: string) => void;
  unmarkThreadLoaded: (threadId: string) => void;
  refreshDiff: () => void;
  refreshWorktreeStatus: () => void;
  switchProfile: (profile: DaemonConnectionProfile, resolvedToken?: string | null) => Promise<void>;
  updateKeepAwakeOverride: (enabled: boolean | null) => Promise<void>;
}

/**
 * 从当前客户端投影与新到达的待审批记录构造桌面端原生通知载荷。
 */
export function buildDesktopApprovalNotification(
  store: OllieClientSyncStore,
  approval: ApprovalRecord,
): DesktopApprovalNotification {
  const thread = store.threads.get(approval.threadId);
  const turn = store.turnsByThread
    .get(approval.threadId)
    ?.find((item) => item.turnId === approval.turnId);
  return {
    approvalId: approval.approvalId,
    shortCode: approval.shortCode,
    threadTitle: thread?.title ?? approval.threadId,
    agentName: String(turn?.agentId ?? thread?.preferredAgent ?? "agent"),
    toolName: approval.toolName,
    targetSummary: approval.targetSummary,
  };
}

/**
 * 同步并去重派发桌面端待审批原生通知；若桥接直接返回决策，则立即经由 WS RPC 提交 `approval.decide`。
 */
export function syncDesktopApprovalNotifications(options: {
  bridge: DesktopBridge | null;
  store: OllieClientSyncStore;
  notifiedApprovalIds: Set<string>;
  getClient: () => Pick<OllieRpcWebSocketClient, "sendCommand"> | null;
  onError?: (message: string) => void;
}): void {
  const { bridge, store, notifiedApprovalIds, getClient, onError } = options;
  if (!bridge) return;

  for (const seenId of [...notifiedApprovalIds]) {
    if (!store.pendingApprovals.has(seenId)) {
      notifiedApprovalIds.delete(seenId);
    }
  }

  for (const [approvalId, approval] of store.pendingApprovals) {
    if (approval.status !== "pending" || notifiedApprovalIds.has(approvalId)) {
      continue;
    }
    notifiedApprovalIds.add(approvalId);

    const payload = buildDesktopApprovalNotification(store, approval);
    void bridge
      .notifyApprovalRequired(payload, (decision) => {
        const client = getClient();
        if (!client || !store.pendingApprovals.has(approvalId)) {
          return;
        }
        void client
          .sendCommand(
            store.buildApprovalDecisionCommand({
              idempotencyKey: `desktop-toast-${approvalId}-${decision}`,
              approvalRef: approvalId,
              threadId: approval.threadId,
              decision,
              surface: "desktop_toast",
              reason:
                decision === "allowed"
                  ? "Allowed via desktop notification"
                  : "Denied via desktop notification",
            }),
          )
          .catch((err) => {
            onError?.(err instanceof Error ? err.message : String(err));
          });
      })
      .catch((err) => {
        onError?.(err instanceof Error ? err.message : String(err));
      });
  }
}

/**
 * 建立并维护前端工作台与 `ollied` 之间的全生命周期连接。
 */
export function useOllieConnection(
  activeTab: WorkbenchTab,
  diffTurnSeq: number | null = null,
  onQuickPrompt?: () => void,
): UseOllieConnectionResult {
  const bridgeRef = useRef<DesktopBridge | null>(detectDesktopBridge());
  const storeRef = useRef<OllieClientSyncStore>(
    new OllieClientSyncStore(bridgeRef.current ? "desktop" : "web"),
  );
  const clientRef = useRef<OllieRpcWebSocketClient | null>(null);
  const loadedThreadIdsRef = useRef<Set<string>>(new Set());
  const notifiedApprovalIdsRef = useRef<Set<string>>(new Set());
  const browserNotifiedIdsRef = useRef<Set<string>>(new Set());
  const onQuickPromptRef = useRef(onQuickPrompt);
  onQuickPromptRef.current = onQuickPrompt;

  const [storeVersion, setStoreVersion] = useState(0);
  const [connState, setConnState] = useState<RpcConnectionState>("connecting");
  const [profileLabel, setProfileLabel] = useState("Local Daemon");
  const [activeProfile, setActiveProfile] = useState<DaemonConnectionProfile | null>(null);
  const [httpBaseUrl, setHttpBaseUrl] = useState("");
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [doctorAgents, setDoctorAgents] = useState<DoctorAgentEntry[]>([]);
  const [diffView, setDiffView] = useState<ThreadDiffView | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [worktreeStatus, setWorktreeStatus] = useState<WorktreeStatusView | null>(null);
  const [keepAwakeOverride, setKeepAwakeOverride] = useState<boolean | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [connectionEpoch, setConnectionEpoch] = useState(0);
  const [diffRefreshTick, setDiffRefreshTick] = useState(0);
  const [wtRefreshTick, setWtRefreshTick] = useState(0);
  const pendingOverrideRef = useRef<{
    profile: DaemonConnectionProfile;
    token: string | null;
  } | null>(null);

  const store = storeRef.current;
  const bridge = bridgeRef.current;

  const markThreadLoaded = useCallback((threadId: string) => {
    loadedThreadIdsRef.current.add(threadId);
  }, []);

  const unmarkThreadLoaded = useCallback((threadId: string) => {
    loadedThreadIdsRef.current.delete(threadId);
  }, []);

  const refreshDiff = useCallback(() => {
    setDiffRefreshTick((n) => n + 1);
  }, []);

  const refreshWorktreeStatus = useCallback(() => {
    setWtRefreshTick((n) => n + 1);
  }, []);

  const loadThreadDetail = useCallback(
    async (threadId: string) => {
      const client = clientRef.current;
      if (!client) return;
      try {
        const detail = await client.sendQuery<ThreadDetailView>({
          type: "thread.get",
          threadId,
        });
        loadedThreadIdsRef.current.add(threadId);
        store.applyThreadDetail(detail);
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : String(err));
      }
    },
    [store],
  );

  const switchProfile = useCallback(
    async (profile: DaemonConnectionProfile, resolvedToken?: string | null) => {
      if (bridge) {
        await bridge.switchProfile(profile);
      }
      let token = resolvedToken ?? null;
      if (token === null && profile.authTokenRef) {
        if (profile.mode === "local_sidecar") {
          token = profile.authTokenRef;
        } else if (bridge?.getKeychainSecret) {
          token = (await bridge.getKeychainSecret(profile.authTokenRef).catch(() => null)) ?? null;
        }
      }
      pendingOverrideRef.current = { profile, token };
      loadedThreadIdsRef.current.clear();
      setActiveProfile(profile);
      setProfileLabel(profile.label);
      setConnectionEpoch((n) => n + 1);
    },
    [bridge],
  );

  const updateKeepAwakeOverride = useCallback(
    async (enabled: boolean | null) => {
      setKeepAwakeOverride(enabled);
      if (bridge?.setKeepAwakeOverride) {
        await bridge.setKeepAwakeOverride(enabled);
      }
    },
    [bridge],
  );

  const refreshDoctor = useCallback(async () => {
    if (!httpBaseUrl) return;
    try {
      const res = await fetch(`${httpBaseUrl}/api/doctor`);
      if (res.ok) {
        const body = (await res.json()) as { agents: DoctorAgentEntry[] };
        setDoctorAgents(body.agents);
      }
    } catch {
      // ignore
    }
  }, [httpBaseUrl]);

  // 初始化或切换连接 Profile
  useEffect(() => {
    let cancelled = false;
    const unsubStore = store.subscribe(() => setStoreVersion((n) => n + 1));

    async function initConnection() {
      let wsRpcUrl: string;
      let resolvedHttpBaseUrl: string;
      let token: string | null = null;
      let deepLinkThreadId: string | null = null;

      if (pendingOverrideRef.current) {
        const { profile, token: overrideToken } = pendingOverrideRef.current;
        pendingOverrideRef.current = null;
        wsRpcUrl = profile.wsRpcUrl;
        resolvedHttpBaseUrl = profile.httpBaseUrl;
        token = overrideToken;
        setActiveProfile(profile);
        setProfileLabel(profile.label);
      } else if (bridge) {
        const profile = await bridge.getActiveProfile();
        wsRpcUrl = profile.wsRpcUrl;
        resolvedHttpBaseUrl = profile.httpBaseUrl;
        if (profile.mode === "local_sidecar") {
          token = profile.authTokenRef ?? null;
        } else if (profile.authTokenRef && bridge.getKeychainSecret) {
          token = (await bridge.getKeychainSecret(profile.authTokenRef).catch(() => null)) ?? null;
        }
        setActiveProfile(profile);
        setProfileLabel(profile.label);
      } else {
        const startup = resolveStartupAuthAndThread(
          window.location,
          typeof window !== "undefined" ? window.sessionStorage : null,
        );
        if (startup.shouldReplaceUrl && typeof window !== "undefined") {
          window.history.replaceState(null, "", startup.scrubbedUrl);
        }
        token = startup.token;
        deepLinkThreadId = startup.deepLinkThreadId;
        const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        wsRpcUrl = `${proto}//${window.location.host}/v2/rpc`;
        resolvedHttpBaseUrl = window.location.origin;
        const browserProfile: DaemonConnectionProfile = {
          profileId: "local-browser",
          label: "Local Daemon",
          mode: "local_sidecar",
          httpBaseUrl: resolvedHttpBaseUrl,
          wsRpcUrl,
        };
        setActiveProfile(browserProfile);
        setProfileLabel(browserProfile.label);
      }

      if (cancelled) return;
      setHttpBaseUrl(resolvedHttpBaseUrl);
      setAuthToken(token);

      const client = new OllieRpcWebSocketClient({
        url: wsRpcUrl,
        token,
        store,
      });
      clientRef.current = client;
      client.onConnectionStateChange((next) => {
        if (!cancelled) setConnState(next);
      });

      await client.connect();
      if (cancelled) {
        client.disconnect();
        return;
      }

      const bootstrap = await client.sendQuery<WorkbenchBootstrapView>({
        type: "workbench.bootstrap",
      });
      store.applyBootstrap(bootstrap);

      // 优先响应 `ollie web --thread <id>` 深链定位
      if (deepLinkThreadId && store.threads.has(deepLinkThreadId)) {
        store.setActiveThread(deepLinkThreadId);
      }

      if (store.activeThreadId) {
        const detail = await client.sendQuery<ThreadDetailView>({
          type: "thread.get",
          threadId: store.activeThreadId,
        });
        loadedThreadIdsRef.current.add(store.activeThreadId);
        store.applyThreadDetail(detail);
      }

      try {
        const headers: Record<string, string> = {};
        if (token) headers.Authorization = `Bearer ${token}`;
        const res = await fetch(`${resolvedHttpBaseUrl}/api/doctor`, { headers });
        if (res.ok) {
          const body = (await res.json()) as { agents: DoctorAgentEntry[] };
          if (!cancelled) setDoctorAgents(body.agents);
        }
      } catch {
        // 诊断接口为可选增强能力，失败不阻断工作台正常使用
      }
    }

    void initConnection().catch((err) => {
      if (!cancelled) {
        setErrorBanner(err instanceof Error ? err.message : String(err));
      }
    });

    return () => {
      cancelled = true;
      unsubStore();
      clientRef.current?.disconnect();
      clientRef.current = null;
    };
  }, [bridge, store, connectionEpoch]);

  // 监听 Tauri 宿主托盘快捷事件（快捷审批、防休眠切换、Quick Prompt）
  useEffect(() => {
    if (!bridge || typeof window === "undefined") return;
    const tauriEvent = (
      window as unknown as {
        __TAURI__?: {
          event?: {
            listen<T>(
              eventName: string,
              handler: (event: { payload: T }) => void,
            ): Promise<() => void>;
          };
        };
      }
    ).__TAURI__?.event;
    if (!tauriEvent?.listen) return;

    const cleanups: (() => void)[] = [];
    let disposed = false;

    void tauriEvent
      .listen<{ approvalId: string; shortCode: string; decision: "allowed" | "denied" }>(
        "ollie://tray-approval-action",
        ({ payload }) => {
          const client = clientRef.current;
          if (!client) return;
          void client
            .sendCommand(
              store.buildApprovalDecisionCommand({
                idempotencyKey: `tray-apr-${payload.approvalId}-${payload.decision}`,
                approvalRef: payload.approvalId,
                decision: payload.decision,
                surface: "desktop_toast",
                reason: `Decided via desktop tray (${payload.decision})`,
              }),
            )
            .catch((err) => setErrorBanner(err instanceof Error ? err.message : String(err)));
        },
      )
      .then((unlisten) => {
        if (disposed) unlisten();
        else cleanups.push(unlisten);
      });

    void tauriEvent
      .listen<boolean | null>("ollie://keep-awake-changed", ({ payload }) => {
        setKeepAwakeOverride(payload);
      })
      .then((unlisten) => {
        if (disposed) unlisten();
        else cleanups.push(unlisten);
      });

    void tauriEvent
      .listen<void>("ollie://quick-prompt", () => {
        onQuickPromptRef.current?.();
      })
      .then((unlisten) => {
        if (disposed) unlisten();
        else cleanups.push(unlisten);
      });

    return () => {
      disposed = true;
      for (const fn of cleanups) fn();
    };
  }, [bridge, store]);

  const activeThreadId = store.activeThreadId;
  const activeThread = activeThreadId ? store.threads.get(activeThreadId) ?? null : null;

  // 当 activeThreadId 被 Store 自动切换时自动水合详情
  useEffect(() => {
    const threadId = activeThread?.threadId;
    const client = clientRef.current;
    if (!threadId || !client || connState !== "connected") return;
    if (loadedThreadIdsRef.current.has(threadId)) return;
    loadedThreadIdsRef.current.add(threadId);
    void client
      .sendQuery<ThreadDetailView>({ type: "thread.get", threadId })
      .then((detail) => store.applyThreadDetail(detail))
      .catch(() => {
        loadedThreadIdsRef.current.delete(threadId);
      });
  }, [activeThread?.threadId, connState, store]);

  const runningTurnsCount = [...store.threads.values()].filter((t) => Boolean(t.runningTurnId)).length;
  const pendingApprovalsCount = store.pendingApprovals.size;

  // 桌面端系统托盘运行态、待审批快捷项与防休眠同步
  useEffect(() => {
    if (!bridge) return;
    const pendingApprovalItems = [...store.pendingApprovals.values()]
      .filter((a) => a.status === "pending")
      .slice(0, 3)
      .map((a) => ({
        approvalId: a.approvalId,
        shortCode: a.shortCode,
        label: `${a.toolName}: ${a.targetSummary.slice(0, 40)}`,
      }));
    void bridge.updateTrayStatus({
      runningTurns: runningTurnsCount,
      pendingApprovals: pendingApprovalsCount,
      connectedBots: 0,
      totalEnabledBots: 0,
      preventSleepActive: runningTurnsCount > 0,
      pendingApprovalItems,
      keepAwakeOverride,
    });
  }, [bridge, connState, runningTurnsCount, pendingApprovalsCount, keepAwakeOverride, storeVersion, store]);

  // 桌面端原生审批通知
  useEffect(() => {
    syncDesktopApprovalNotifications({
      bridge,
      store,
      notifiedApprovalIds: notifiedApprovalIdsRef.current,
      getClient: () => clientRef.current,
      onError: (msg) => setErrorBanner(msg),
    });
  }, [bridge, store, storeVersion]);

  // 纯浏览器模式：更新标签页标题待审批计数，并在后台失焦时发送 Web Notification API 提醒
  useEffect(() => {
    if (typeof document !== "undefined") {
      document.title = formatApprovalDocumentTitle(pendingApprovalsCount, "Ollie");
    }
    if (bridge || typeof window === "undefined" || typeof Notification === "undefined") return;

    for (const seenId of [...browserNotifiedIdsRef.current]) {
      if (!store.pendingApprovals.has(seenId)) {
        browserNotifiedIdsRef.current.delete(seenId);
      }
    }

    for (const [approvalId, apr] of store.pendingApprovals) {
      if (apr.status !== "pending" || browserNotifiedIdsRef.current.has(approvalId)) continue;
      browserNotifiedIdsRef.current.add(approvalId);
      if (document.visibilityState === "hidden" && Notification.permission === "granted") {
        try {
          new Notification(`Ollie Approval #${apr.shortCode}`, {
            body: `${apr.toolName}: ${apr.targetSummary}`,
          });
        } catch {
          // 忽略浏览器受限通知异常
        }
      }
    }
  }, [bridge, pendingApprovalsCount, store, storeVersion]);

  // 切换到 Git Diff 标签页或切换轮次/有新事件到达时按需拉取隐藏 Ref 差异
  useEffect(() => {
    if (!activeThread) {
      setDiffView(null);
      return;
    }
    if (activeTab !== "diff" || !clientRef.current || connState !== "connected") return;
    setLoadingDiff(true);
    void clientRef.current
      .sendQuery<ThreadDiffView>({
        type: "thread.diff",
        threadId: activeThread.threadId,
        ...(diffTurnSeq !== null ? { turnSeq: diffTurnSeq } : {}),
      })
      .then((view) => setDiffView(view))
      .catch((err) => setErrorBanner(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoadingDiff(false));
  }, [activeTab, activeThread?.threadId, diffTurnSeq, storeVersion, diffRefreshTick, connState]);

  // 拉取当前激活项目会话的实时 Git Worktree 状态（分支/脏文件/领先落后提交数）
  useEffect(() => {
    if (!activeThread || !activeThread.projectId || !clientRef.current || connState !== "connected") {
      setWorktreeStatus(null);
      return;
    }
    void clientRef.current
      .sendQuery<WorktreeStatusView>({
        type: "worktree.status",
        threadId: activeThread.threadId,
      })
      .then((status) => setWorktreeStatus(status))
      .catch(() => setWorktreeStatus(null));
  }, [activeThread?.threadId, activeThread?.projectId, activeTab, storeVersion, wtRefreshTick, connState]);

  return {
    bridge,
    store,
    clientRef,
    storeVersion,
    connState,
    profileLabel,
    activeProfile,
    httpBaseUrl,
    authToken,
    doctorAgents,
    refreshDoctor,
    diffView,
    loadingDiff,
    worktreeStatus,
    keepAwakeOverride,
    errorBanner,
    setErrorBanner,
    loadThreadDetail,
    markThreadLoaded,
    unmarkThreadLoaded,
    refreshDiff,
    refreshWorktreeStatus,
    switchProfile,
    updateKeepAwakeOverride,
  };
}
