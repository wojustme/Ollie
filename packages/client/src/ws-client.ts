import {
  OllieError,
  type CommandEnvelope,
  type CommandReceipt,
  type OllieCommand,
  type OllieQuery,
  type RpcClientFrame,
  type RpcServerFrame,
} from "@ollie/contracts";
import type { OllieClientSyncStore } from "./index.ts";

export type RpcConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: (ev: unknown) => void): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

interface PendingRpcRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Isomorphic WebSocket RPC Client for `ollied` (`ws(s)://<host>/v2/rpc`).
 * Runs identically in Node 26 (`@ollie/tui`), Web browsers (`@ollie/web`), and Tauri WebViews (`@ollie/desktop`).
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

  get connectionState(): RpcConnectionState {
    return this.state;
  }

  onConnectionStateChange(listener: (state: RpcConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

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
      if (this.socket !== ws) return;
      this.reconnectAttempts = 0;
      this.setState("connected");
      // Automatically catch up missed events after `lastSeenSeq`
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
      // Handled by subsequent close event
    });
  }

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

  send(frame: RpcClientFrame): void {
    if (!this.socket || this.socket.readyState !== 1) {
      throw new OllieError("internal_error", "RPC WebSocket is not connected", true);
    }
    this.socket.send(JSON.stringify(frame));
  }

  sendCommand<C extends OllieCommand>(envelope: CommandEnvelope<C>): Promise<CommandReceipt> {
    const requestId = this.nextRequestId("cmd");
    return this.sendWithReply<CommandReceipt>({
      type: "cmd",
      requestId,
      envelope,
    });
  }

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
