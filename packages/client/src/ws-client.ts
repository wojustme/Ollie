/**
 * @fileoverview 同构 WebSocket RPC 传输客户端（`OllieRpcWebSocketClient`）。
 *
 * 架构定位（参见 `docs/01-architecture-overview.md` 第 5 节）：
 * - 在 Node 26（`@ollie/tui`）、浏览器（`@ollie/web`）与 Tauri WebView（`@ollie/desktop`）
 *   三端以完全相同的代码连接 `ws(s)://<host>/v2/rpc`；
 * - 建连及断线重连 `open` 时自动读取 `store.lastSeenSeq` 发送 `sub(afterSeq)` 补推帧，
 *   实现无感快进与断线零丢失对账；
 * - 管理请求-响应关联表（`pendingRequests` + 超时清理）以及指数退避自动重连（250ms ~ 5s）。
 */

import {
  OllieError,
  type CommandEnvelope,
  type CommandReceipt,
  type OllieCommand,
  type OllieQuery,
  type RpcClientFrame,
  type RpcServerFrame,
} from "@ollie/contracts";
import type { OllieClientSyncStore } from "./sync-store.ts";

/** WebSocket RPC 客户端连接生命周期状态。 */
export type RpcConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting";

/** 最小同构 WebSocket 接口抽象（兼容浏览器原生 `WebSocket`、Node 26 `WebSocket` 及测试 Mock）。 */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: (ev: unknown) => void): void;
}

/** 自定义 WebSocket 工厂函数类型（便于注入认证头或单测桩实现）。 */
export type WebSocketFactory = (url: string) => WebSocketLike;

interface PendingRpcRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * 面向 `ollied` (`ws(s)://<host>/v2/rpc`) 的同构 WebSocket RPC 客户端。
 */
export class OllieRpcWebSocketClient {
  readonly url: string;
  readonly store: OllieClientSyncStore;
  private readonly wsFactory: WebSocketFactory;
  private readonly autoReconnect: boolean;
  private readonly requestTimeoutMs: number;
  private socket: WebSocketLike | null = null;
  private state: RpcConnectionState = "disconnected";
  private closedByUser = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reqCounter = 0;
  private readonly frameListeners = new Set<(frame: RpcServerFrame) => void>();
  private readonly stateListeners = new Set<(state: RpcConnectionState) => void>();
  private readonly pendingRequests = new Map<string, PendingRpcRequest>();
  private openResolvers: Array<() => void> = [];

  constructor(options: {
    url: string;
    token?: string | null;
    store: OllieClientSyncStore;
    wsFactory?: WebSocketFactory;
    autoReconnect?: boolean;
    requestTimeoutMs?: number;
  }) {
    const parsedUrl = new URL(options.url);
    // 浏览器原生 WebSocket 无法自定义握手 Authorization 头，因此将 Loopback/Server Bearer Token 附带在查询串中
    if (options.token) {
      parsedUrl.searchParams.set("token", options.token);
    }
    this.url = parsedUrl.toString();
    this.store = options.store;
    this.wsFactory =
      options.wsFactory ??
      ((targetUrl) => {
        const WsCtor = globalThis.WebSocket as unknown as new (u: string) => WebSocketLike;
        if (!WsCtor) {
          throw new Error("Global WebSocket implementation is unavailable in this runtime");
        }
        return new WsCtor(targetUrl);
      });
    this.autoReconnect = options.autoReconnect ?? true;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
  }

  /** 当前 WebSocket 连接状态。 */
  get connectionState(): RpcConnectionState {
    return this.state;
  }

  /** 监听连接态变化（返回取消监听函数）。 */
  onConnectionStateChange(listener: (state: RpcConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  /** 监听原始服务端帧（在写入 `store` 之后触发，可用于处理 `reset_required` 或调试日志）。 */
  onFrame(handler: (frame: RpcServerFrame) => void): () => void {
    this.frameListeners.add(handler);
    return () => {
      this.frameListeners.delete(handler);
    };
  }

  private setState(next: RpcConnectionState): void {
    if (this.state !== next) {
      this.state = next;
      for (const listener of this.stateListeners) {
        listener(next);
      }
    }
  }

  /** 建立 WebSocket 连接并在首次握手完成后返回；已连接时直接幂等返回。 */
  async connect(): Promise<void> {
    if (this.state === "connected") {
      return;
    }
    this.closedByUser = false;
    this.openSocket();
    await new Promise<void>((resolve) => {
      if (this.state === "connected") {
        resolve();
      } else {
        this.openResolvers.push(resolve);
      }
    });
  }

  private openSocket(): void {
    this.setState(this.reconnectAttempts > 0 ? "reconnecting" : "connecting");
    const ws = this.wsFactory(this.url);
    this.socket = ws;

    ws.addEventListener("open", () => {
      // 忽略旧 socket 的延迟回调，防止重连竞态污染当前活跃连接
      if (this.socket !== ws) return;
      this.reconnectAttempts = 0;
      this.setState("connected");
      // 建连/重连成功后立即按本地 `lastSeenSeq` 发起游标补推对账
      const subId = this.nextRequestId("sub");
      this.send(this.store.buildSubscribeFrame(subId));
      const resolvers = this.openResolvers;
      this.openResolvers = [];
      for (const resolve of resolvers) {
        resolve();
      }
    });

    ws.addEventListener("message", (ev) => {
      if (this.socket !== ws) return;
      const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
      let frame: RpcServerFrame;
      try {
        frame = JSON.parse(raw) as RpcServerFrame;
      } catch {
        return;
      }

      // 先驱动共享 Store 归约，再唤醒挂起的请求 Promise 与外层监听者
      this.store.applyServerFrame(frame);

      if (frame.type === "res") {
        const pending = this.pendingRequests.get(frame.requestId);
        if (pending) {
          this.pendingRequests.delete(frame.requestId);
          clearTimeout(pending.timer);
          if (frame.ok) {
            pending.resolve(frame.data);
          } else {
            pending.reject(
              new OllieError(frame.error.code, frame.error.message, frame.error.retryable),
            );
          }
        }
      }

      for (const listener of this.frameListeners) {
        listener(frame);
      }
    });

    ws.addEventListener("close", () => {
      if (this.socket !== ws) return;
      this.socket = null;
      this.rejectAllPending(new OllieError("internal_error", "WebSocket connection closed", true));
      if (!this.closedByUser && this.autoReconnect) {
        this.scheduleReconnect();
      } else {
        this.setState("disconnected");
      }
    });

    ws.addEventListener("error", () => {
      // 错误后必然伴随 close 事件，由 close 分支统一完成清理与退避重连
    });
  }

  /** 指数退避调度重连（250ms 起步，上限 5000ms），并调用 `unref()` 防止阻塞 Node 进程退出。 */
  private scheduleReconnect(): void {
    this.setState("reconnecting");
    const delayMs = Math.min(5000, 250 * 2 ** Math.min(this.reconnectAttempts, 5));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedByUser) {
        this.openSocket();
      }
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private nextRequestId(prefix: string): string {
    this.reqCounter += 1;
    return `${prefix}_${Date.now()}_${this.reqCounter}`;
  }

  /** 发送单帧 JSON 报文（未连接时抛出可重试的 {@link OllieError}）。 */
  send(frame: RpcClientFrame): void {
    if (!this.socket || this.socket.readyState !== 1) {
      throw new OllieError("internal_error", "RPC WebSocket is not connected", true);
    }
    this.socket.send(JSON.stringify(frame));
  }

  /** 发送单写命令信封并等待服务端提交后的 {@link CommandReceipt} 响应。 */
  sendCommand<C extends OllieCommand>(envelope: CommandEnvelope<C>): Promise<CommandReceipt> {
    const requestId = this.nextRequestId("cmd");
    return this.sendWithReply<CommandReceipt>({
      type: "cmd",
      requestId,
      envelope,
    });
  }

  /** 发送只读读模型查询并等待响应载荷。 */
  sendQuery<T = unknown>(query: OllieQuery): Promise<T> {
    const requestId = this.nextRequestId("qry");
    return this.sendWithReply<T>({
      type: "qry",
      requestId,
      query,
    });
  }

  private sendWithReply<T>(
    frame: Extract<RpcClientFrame, { type: "cmd" | "qry" }>,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      try {
        this.send(frame);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      const timer = setTimeout(() => {
        this.pendingRequests.delete(frame.requestId);
        reject(new OllieError("internal_error", `RPC request ${frame.requestId} timed out`, true));
      }, this.requestTimeoutMs);
      timer.unref?.();
      this.pendingRequests.set(frame.requestId, {
        resolve: resolve as (val: unknown) => void,
        reject,
        timer,
      });
    });
  }

  private rejectAllPending(error: Error): void {
    for (const [id, pending] of this.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pendingRequests.delete(id);
    }
  }

  /** 主动断开连接并停止自动重连，同时立即拒绝所有挂起中的 RPC 请求。 */
  disconnect(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const ws = this.socket;
    this.socket = null;
    if (ws) {
      ws.close(1000, "client_detach");
    }
    this.rejectAllPending(new OllieError("internal_error", "Client disconnected", false));
    this.setState("disconnected");
  }
}
