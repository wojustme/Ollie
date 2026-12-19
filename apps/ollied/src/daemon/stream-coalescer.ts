/**
 * @fileoverview 50ms 高频流式增量合并器（TurnStreamCoalescer）。
 *
 * 将底层 CLI 高频吐出的 `text.delta`、`thinking.delta`、`tool.output_delta` 在 50ms 时间窗内聚合为单帧，
 * 显著降低 SQLite 写放大与 WebSocket 帧数；在工具边界、审批/提问触发及轮次终态前提供同步 `flush()`，
 * 严保事件严格有序、零丢失。
 */

import { LOCAL_OWNER_USER_ID } from "@ollie/storage";
import { applyMemoryProjections } from "./projections.ts";
import type { DaemonRuntimeContext } from "./types.ts";

export class TurnStreamCoalescer {
  private readonly ctx: DaemonRuntimeContext;
  private readonly threadId: string;
  private readonly turnId: string;
  private readonly windowMs: number;
  private textBuffer = "";
  private thinkingBuffer = "";
  private readonly toolOutputBuffers = new Map<string, { callId: string; stream: "stdout" | "stderr"; text: string }>();
  private streamRevision = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    ctx: DaemonRuntimeContext,
    threadId: string,
    turnId: string,
    windowMs = 50,
  ) {
    this.ctx = ctx;
    this.threadId = threadId;
    this.turnId = turnId;
    this.windowMs = windowMs;
  }

  pushText(delta: string): void {
    if (!delta || this.disposed) return;
    this.textBuffer += delta;
    this.scheduleFlush();
  }

  pushThinking(delta: string): void {
    if (!delta || this.disposed) return;
    this.thinkingBuffer += delta;
    this.scheduleFlush();
  }

  pushToolOutput(callId: string, delta: string, stream: "stdout" | "stderr" = "stdout"): void {
    if (!callId || !delta || this.disposed) return;
    const key = `${callId}:${stream}`;
    const existing = this.toolOutputBuffers.get(key);
    if (existing) {
      existing.text += delta;
    } else {
      this.toolOutputBuffers.set(key, { callId, stream, text: delta });
    }
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.timer !== null || this.disposed) return;
    if (this.windowMs <= 0) {
      this.flush();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.windowMs);
    this.timer.unref();
  }

  /** 同步冲刷当前所有缓冲的流式增量到事件存储与在线订阅者 */
  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.ctx.isClosed() || !this.ctx.state.threads.has(this.threadId)) {
      this.textBuffer = "";
      this.thinkingBuffer = "";
      this.toolOutputBuffers.clear();
      return;
    }

    const now = new Date().toISOString();

    if (this.thinkingBuffer) {
      const deltaText = this.thinkingBuffer;
      this.thinkingBuffer = "";
      const envelope = this.ctx.store.appendEphemeralEvent({
        streamScope: `thread:${this.threadId}`,
        actorId: LOCAL_OWNER_USER_ID,
        causationKey: `thinking-${this.turnId}`,
        now,
        event: {
          type: "turn.thinking_delta",
          threadId: this.threadId,
          turnId: this.turnId,
          deltaText,
        },
      });
      applyMemoryProjections(this.ctx.state, [envelope.event], LOCAL_OWNER_USER_ID, now);
      this.ctx.broadcast([envelope]);
    }

    if (this.toolOutputBuffers.size > 0) {
      const entries = [...this.toolOutputBuffers.values()];
      this.toolOutputBuffers.clear();
      for (const entry of entries) {
        const envelope = this.ctx.store.appendEphemeralEvent({
          streamScope: `thread:${this.threadId}`,
          actorId: LOCAL_OWNER_USER_ID,
          causationKey: `tool-out-${this.turnId}`,
          now,
          event: {
            type: "turn.tool_output_delta",
            threadId: this.threadId,
            turnId: this.turnId,
            callId: entry.callId,
            deltaText: entry.text,
          },
        });
        applyMemoryProjections(this.ctx.state, [envelope.event], LOCAL_OWNER_USER_ID, now);
        this.ctx.broadcast([envelope]);
      }
    }

    if (this.textBuffer) {
      const deltaText = this.textBuffer;
      this.textBuffer = "";
      this.streamRevision += 1;
      const envelope = this.ctx.store.appendEphemeralEvent({
        streamScope: `thread:${this.threadId}`,
        actorId: LOCAL_OWNER_USER_ID,
        causationKey: `stream-${this.turnId}`,
        now,
        event: {
          type: "turn.stream_delta",
          turnId: this.turnId,
          threadId: this.threadId,
          deltaText,
          revision: this.streamRevision,
        },
      });
      applyMemoryProjections(this.ctx.state, [envelope.event], LOCAL_OWNER_USER_ID, now);
      this.ctx.broadcast([envelope]);
    }
  }

  dispose(): void {
    this.flush();
    this.disposed = true;
  }
}
