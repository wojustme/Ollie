/**
 * @fileoverview `ollied` 本地 Unix Domain 控制套接字服务端与客户端工具（`~/.ollie/run/ollied.sock`）。
 *
 * 协议约定（JSON-Line over Unix Domain Socket）：
 * - 请求：`{"cmd":"status"}\n` -> 响应：`{"ok":true,"status":{...}}\n`
 * - 请求：`{"cmd":"stop"}\n`   -> 响应：`{"ok":true,"stopping":true}\n`（刷新响应后触发守护进程优雅停机）
 * - 安全与生命周期：
 *   - 绑定前自动探测并清理崩溃遗留的陈旧套接字文件（若检测到活跃进程监听则拒绝覆盖）；
 *   - 绑定后立即设为 `0o600` 仅当前用户可读写权限；
 *   - 关停时主动断开客户端并删除 `ollied.sock`。
 */

import { chmod, mkdir, rm, stat } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";

/** 控制套接字支持的命令字 */
export type ControlSocketCommand = "status" | "stop";

/** 控制套接字标准响应信封 */
export interface ControlSocketResponse {
  readonly ok: boolean;
  readonly status?: Record<string, unknown>;
  readonly stopping?: boolean;
  readonly error?: string;
}

/** 构造控制套接字服务端所需回调 */
export interface DaemonControlSocketOptions {
  /** Unix Domain Socket 文件绝对路径（通常为 `~/.ollie/run/ollied.sock`） */
  readonly socketPath: string;
  /** 响应 `status` 命令时动态构建当前守护进程状态快照 */
  readonly getStatus: () => Record<string, unknown>;
  /** 收到 `stop` 命令后触发的守护进程优雅停机钩子 */
  readonly onStop: () => Promise<void> | void;
}

/**
 * 探测已有套接字文件是否仍有活跃进程在监听。
 */
async function isSocketActivelyListening(socketPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const probe = createConnection(socketPath);
    const done = (alive: boolean) => {
      probe.removeAllListeners();
      probe.destroy();
      resolve(alive);
    };
    probe.setTimeout(300, () => done(false));
    probe.once("connect", () => done(true));
    probe.once("error", () => done(false));
  });
}

/**
 * 通过 Unix Domain Control Socket 向 `ollied` 发送单条 JSON-line 控制命令并等待响应。
 */
export async function sendControlSocketCommand(
  socketPath: string,
  cmd: ControlSocketCommand,
  timeoutMs = 2000,
): Promise<ControlSocketResponse> {
  return new Promise<ControlSocketResponse>((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buffer = "";
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      fn();
    };

    const timer = setTimeout(() => {
      finish(() => reject(new Error(`Control socket '${cmd}' timed out after ${timeoutMs}ms`)));
    }, timeoutMs);
    timer.unref();

    socket.setEncoding("utf8");
    socket.once("error", (err) => {
      finish(() => reject(err));
    });
    socket.once("connect", () => {
      socket.write(`${JSON.stringify({ cmd })}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const nlIdx = buffer.indexOf("\n");
      if (nlIdx < 0) return;
      const line = buffer.slice(0, nlIdx).trim();
      try {
        const parsed = JSON.parse(line) as ControlSocketResponse;
        finish(() => resolve(parsed));
      } catch (err) {
        finish(() =>
          reject(
            new Error(
              `Invalid control socket JSON response: ${err instanceof Error ? err.message : String(err)}`,
            ),
          ),
        );
      }
    });
    socket.once("end", () => {
      if (!settled) {
        const line = buffer.trim();
        if (line) {
          try {
            const parsed = JSON.parse(line) as ControlSocketResponse;
            finish(() => resolve(parsed));
            return;
          } catch {
            // 落入下方统一报错
          }
        }
        finish(() => reject(new Error("Control socket closed without response")));
      }
    });
  });
}

/**
 * `ollied` 本地控制套接字服务端（处理 JSON-line `status` 与 `stop` 命令）。
 */
export class DaemonControlSocketServer {
  readonly socketPath: string;
  private readonly getStatus: () => Record<string, unknown>;
  private readonly onStop: () => Promise<void> | void;
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private closed = false;

  constructor(options: DaemonControlSocketOptions) {
    this.socketPath = options.socketPath;
    this.getStatus = options.getStatus;
    this.onStop = options.onStop;
  }

  /** 启动控制套接字监听并设置为 `0o600` 权限 */
  async listen(): Promise<void> {
    if (this.server) return;
    await mkdir(dirname(this.socketPath), { recursive: true });

    // 检查是否残留陈旧 socket 文件；若无进程监听则安全清理后再绑定
    let exists = false;
    try {
      await stat(this.socketPath);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      const alive = await isSocketActivelyListening(this.socketPath);
      if (alive) {
        throw new Error(`Control socket already in use: ${this.socketPath}`);
      }
      await rm(this.socketPath, { force: true });
    }

    const server = createServer((socket) => this.handleClient(socket));
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.socketPath);
    });

    if (process.platform !== "win32") {
      await chmod(this.socketPath, 0o600);
    }
  }

  private handleClient(socket: Socket): void {
    this.sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";

    const writeResponse = (res: ControlSocketResponse, afterFlush?: () => void) => {
      if (socket.destroyed) {
        afterFlush?.();
        return;
      }
      socket.write(`${JSON.stringify(res)}\n`, () => {
        afterFlush?.();
      });
    };

    const processLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let parsed: Record<string, unknown>;
      try {
        const obj = JSON.parse(trimmed) as unknown;
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
          writeResponse({ ok: false, error: "Request must be a JSON object" });
          return;
        }
        parsed = obj as Record<string, unknown>;
      } catch {
        writeResponse({ ok: false, error: "Malformed JSON command" });
        return;
      }

      const cmd = parsed.cmd;
      if (cmd === "status") {
        try {
          writeResponse({ ok: true, status: this.getStatus() });
        } catch (err) {
          writeResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (cmd === "stop") {
        writeResponse({ ok: true, stopping: true }, () => {
          setImmediate(() => {
            void Promise.resolve(this.onStop()).catch(() => {});
          });
        });
        return;
      }

      writeResponse({ ok: false, error: `Unknown control command: ${String(cmd)}` });
    };

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let nlIdx = buffer.indexOf("\n");
      while (nlIdx >= 0) {
        const line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        processLine(line);
        nlIdx = buffer.indexOf("\n");
      }
    });

    socket.on("error", () => {
      // 客户端异常断开忽略即可
    });

    socket.on("close", () => {
      this.sockets.delete(socket);
    });
  }

  /** 关闭控制套接字并删除 `run/ollied.sock` 文件（幂等安全） */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();

    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    await rm(this.socketPath, { force: true });
  }
}
