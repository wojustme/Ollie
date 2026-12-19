/**
 * Ollie 守护进程连接与状态同步 Hook。
 *
 * 架构边界（对应 `docs/01-architecture.md` 客户端零宿主机 I/O 原则）：
 * - 前端绝不直接访问本地 SQLite、Git 工作树或 CLI 进程；
 * - 所有状态变更与事件流均通过 `@ollie/client` 的 `OllieRpcWebSocketClient` 与 `OllieClientSyncStore`
 *   经 `WS /v2/rpc` 单调游标（`afterSeq`）实时同步；
 * - 当运行于 Tauri v2 桌面壳内时，自动通过 `DesktopBridge` 读取动态本地 Sidecar Profile 与 Bearer Token，
 *   并把运行中回合数与待审批数同步到系统托盘角标。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  OllieClientSyncStore,
  OllieRpcWebSocketClient,
  type RpcConnectionState,
} from "@ollie/client";
import type {
  ApprovalRecord,
  DesktopApprovalNotification,
  DesktopBridge,
  ThreadDetailView,
  ThreadDiffView,
  WorkbenchBootstrapView,
} from "@ollie/contracts";
import { detectDesktopBridge } from "../index.ts";
import type { DoctorAgentEntry, WorkbenchTab } from "../workbench/types.ts";

export interface UseOllieConnectionResult {
  /** 桌面壳桥接对象；纯浏览器 Web 模式下为 `null`。 */
  bridge: DesktopBridge | null;
  /** 跨端共享的客户端只读投影存储实例。 */
  store: OllieClientSyncStore;
  /** 底层 WS RPC 客户端引用，供命令派发与查询使用。 */
  clientRef: React.RefObject<OllieRpcWebSocketClient | null>;
  /** 每次 `store.notify()` 递增的版本号，用于驱动 `useMemo` 精确响应流式更新。 */
  storeVersion: number;
  /** 当前 WS 连接状态（connecting / connected / reconnecting / disconnected）。 */
  connState: RpcConnectionState;
  /** 当前连接档位名称（如 `Local Daemon` 或 `Local Ollie Sidecar`）。 */
  profileLabel: string;
  /** 当前守护进程 HTTP 根地址（用于 `/api/doctor`、`/api/fs/directories`、`/v2/blobs`）。 */
  httpBaseUrl: string;
  /** 当前守护进程鉴权 Bearer Token（桌面 Sidecar 或团队模式下启用）。 */
  authToken: string | null;
  /** `/api/doctor` 探测到的 CLI Agent 列表。 */
  doctorAgents: DoctorAgentEntry[];
  /** 当前激活会话的 Git Diff 视图数据。 */
  diffView: ThreadDiffView | null;
  /** Git Diff 是否正在加载中。 */
  loadingDiff: boolean;
  /** 顶部全局错误横幅文案。 */
  errorBanner: string | null;
  setErrorBanner: (message: string | null) => void;
  /** 主动加载并水合指定会话的完整回合/足迹/检查点详情。 */
  loadThreadDetail: (threadId: string) => Promise<void>;
  /** 标记某会话已完成详情水合（例如前端刚新建空会话时避免冗余请求）。 */
  markThreadLoaded: (threadId: string) => void;
  /** 移除某会话的已加载缓存标记（会话删除后清理）。 */
  unmarkThreadLoaded: (threadId: string) => void;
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
 * 同步并去重派发桌面端待审批原生通知；若用户在原生确认框中直接点击 Allow / Deny，
 * 则立即经由 WS RPC 提交 `approval.decide`（`surface: "desktop_toast"`）。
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

  // 清理已解决或已过期的审批去重记录，防止长驻桌面会话内存增长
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
 * @param activeTab 当前激活的主视图标签页（切入 `diff` 时自动拉取最新 Git 差异）。
 */
export function useOllieConnection(activeTab: WorkbenchTab): UseOllieConnectionResult {
  const bridgeRef = useRef<DesktopBridge | null>(detectDesktopBridge());
  const storeRef = useRef<OllieClientSyncStore>(
    new OllieClientSyncStore(bridgeRef.current ? "desktop" : "web"),
  );
  const clientRef = useRef<OllieRpcWebSocketClient | null>(null);
  const loadedThreadIdsRef = useRef<Set<string>>(new Set());
  const notifiedApprovalIdsRef = useRef<Set<string>>(new Set());

  const [storeVersion, setStoreVersion] = useState(0);
  const [connState, setConnState] = useState<RpcConnectionState>("connecting");
  const [profileLabel, setProfileLabel] = useState("Local Daemon");
  const [httpBaseUrl, setHttpBaseUrl] = useState("");
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [doctorAgents, setDoctorAgents] = useState<DoctorAgentEntry[]>([]);
  const [diffView, setDiffView] = useState<ThreadDiffView | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const store = storeRef.current;
  const bridge = bridgeRef.current;

  const markThreadLoaded = useCallback((threadId: string) => {
    loadedThreadIdsRef.current.add(threadId);
  }, []);

  const unmarkThreadLoaded = useCallback((threadId: string) => {
    loadedThreadIdsRef.current.delete(threadId);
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

  // 初始化连接：探测桌面桥 -> 建立 WS RPC -> 拉取 Bootstrap 与首屏会话 -> 探测 `/api/doctor`
  useEffect(() => {
    let cancelled = false;
    const unsubStore = store.subscribe(() => setStoreVersion((n) => n + 1));

    async function initConnection() {
      let wsRpcUrl: string;
      let resolvedHttpBaseUrl: string;
      let token: string | null = null;

      if (bridge) {
        const profile = await bridge.getActiveProfile();
        wsRpcUrl = profile.wsRpcUrl;
        resolvedHttpBaseUrl = profile.httpBaseUrl;
        token = profile.authTokenRef ?? null;
        setProfileLabel(profile.label);
      } else {
        const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        wsRpcUrl = `${proto}//${window.location.host}/v2/rpc`;
        resolvedHttpBaseUrl = window.location.origin;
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

      if (store.activeThreadId) {
        const detail = await client.sendQuery<ThreadDetailView>({
          type: "thread.get",
          threadId: store.activeThreadId,
        });
        loadedThreadIdsRef.current.add(store.activeThreadId);
        store.applyThreadDetail(detail);
      }

      // 异步探测宿主机 5 大 CLI Agent 安装状态与模型/模式目录
      try {
        const res = await fetch(`${resolvedHttpBaseUrl}/api/doctor`);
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
  }, [bridge, store]);

  const activeThreadId = store.activeThreadId;
  const activeThread = activeThreadId ? store.threads.get(activeThreadId) ?? null : null;

  // 当 activeThreadId 被 Store 自动切换（例如删除当前会话后回落到相邻会话）时自动水合详情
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

  // 桌面端（Tauri v2）系统托盘运行态与防休眠同步
  const runningTurnsCount = [...store.threads.values()].filter((t) => Boolean(t.runningTurnId)).length;
  const pendingApprovalsCount = store.pendingApprovals.size;

  useEffect(() => {
    if (!bridge) return;
    void bridge.updateTrayStatus({
      runningTurns: runningTurnsCount,
      pendingApprovals: pendingApprovalsCount,
      connectedBots: 0,
      totalEnabledBots: 0,
      preventSleepActive: runningTurnsCount > 0,
    });
  }, [bridge, connState, runningTurnsCount, pendingApprovalsCount]);

  // 桌面端（Tauri v2）监听新增待审批记录并推送原生通知/快捷确认，回写 `approval.decide`
  useEffect(() => {
    syncDesktopApprovalNotifications({
      bridge,
      store,
      notifiedApprovalIds: notifiedApprovalIdsRef.current,
      getClient: () => clientRef.current,
      onError: (msg) => setErrorBanner(msg),
    });
  }, [bridge, store, storeVersion]);

  // 切换到 Git Diff 标签页或有新事件到达时按需拉取当前会话的隐藏 Ref 差异
  useEffect(() => {
    if (!activeThread) {
      setDiffView(null);
      return;
    }
    if (activeTab !== "diff" || !clientRef.current) return;
    setLoadingDiff(true);
    void clientRef.current
      .sendQuery<ThreadDiffView>({ type: "thread.diff", threadId: activeThread.threadId })
      .then((view) => setDiffView(view))
      .catch((err) => setErrorBanner(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoadingDiff(false));
  }, [activeTab, activeThread?.threadId, storeVersion]);

  return {
    bridge,
    store,
    clientRef,
    storeVersion,
    connState,
    profileLabel,
    httpBaseUrl,
    authToken,
    doctorAgents,
    diffView,
    loadingDiff,
    errorBanner,
    setErrorBanner,
    loadThreadDetail,
    markThreadLoaded,
    unmarkThreadLoaded,
  };
}
