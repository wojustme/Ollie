import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import type { RpcClientFrame, RpcServerFrame } from "@ollie/contracts";
import { WebSocketServer, type WebSocket } from "ws";
import { readContentBlob, resolveOllieHome, storeContentBlob } from "./home.ts";
import type { OllieDaemon } from "./index.ts";

export interface OllieHttpServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly authToken?: string | null;
  readonly webDistDir?: string | null;
  readonly blobsDir?: string;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/**
 * HTTP REST + WebSocket RPC Server for `ollied`.
 * Serves:
 * - `WS  /v2/rpc`               Multiplexed Command/Query/Event RPC stream
 * - `GET /healthz`              Daemon health & active worktree/turn summary
 * - `GET /api/doctor`           Local 5-CLI agent availability probe
 * - `POST /v2/blobs`            Binary attachment upload (SHA-256 content-addressed)
 * - `GET /v2/blobs/:sha256`     Binary attachment download
 * - `GET /*`                    Static Local Web Workbench (`apps/web/dist`)
 */
export class OllieHttpServer {
  readonly daemon: OllieDaemon;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly authToken: string | null;
  private readonly webDistDir: string | null;
  private readonly blobsDir: string;
  private readonly httpServer: Server;
  private readonly wss: WebSocketServer;
  private boundPort: number | null = null;
  private readonly wsClients = new Set<WebSocket>();
  private unsubDaemon: (() => void) | null = null;

  constructor(daemon: OllieDaemon, options: OllieHttpServerOptions = {}) {
    this.daemon = daemon;
    this.host = options.host ?? daemon.config.host;
    this.requestedPort = options.port ?? daemon.config.port;
    this.authToken = options.authToken ?? null;
    this.webDistDir = options.webDistDir ? resolve(options.webDistDir) : null;
    this.blobsDir = options.blobsDir ?? resolveOllieHome(daemon.config.homeDir).blobsDir;

    this.httpServer = createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    this.wss = new WebSocketServer({ noServer: true });
    this.httpServer.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      if (url.pathname !== "/v2/rpc") {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }
      if (!this.isAuthorized(req, url)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.handleWsConnection(ws);
      });
    });

    this.unsubDaemon = this.daemon.subscribe((envelope) => {
      const serialized = JSON.stringify({ type: "evt", envelope } satisfies RpcServerFrame);
      for (const client of this.wsClients) {
        if (client.readyState === client.OPEN) {
          client.send(serialized);
        }
      }
    });
  }

  get port(): number {
    return this.boundPort ?? this.requestedPort;
  }

  get httpBaseUrl(): string {
    return `http://${this.host}:${this.port}`;
  }

  get wsRpcUrl(): string {
    return `ws://${this.host}:${this.port}/v2/rpc`;
  }

  async listen(): Promise<{ host: string; port: number; httpBaseUrl: string; wsRpcUrl: string }> {
    await new Promise<void>((resolveListen, rejectListen) => {
      this.httpServer.once("error", rejectListen);
      this.httpServer.listen(this.requestedPort, this.host, () => {
        this.httpServer.off("error", rejectListen);
        const addr = this.httpServer.address();
        if (addr && typeof addr === "object") {
          this.boundPort = addr.port;
        }
        resolveListen();
      });
    });

    return {
      host: this.host,
      port: this.port,
      httpBaseUrl: this.httpBaseUrl,
      wsRpcUrl: this.wsRpcUrl,
    };
  }

  async close(): Promise<void> {
    this.unsubDaemon?.();
    this.unsubDaemon = null;
    for (const client of this.wsClients) {
      client.close(1001, "daemon_shutdown");
    }
    this.wsClients.clear();
    await new Promise<void>((resolveClose) => {
      this.wss.close(() => {
        this.httpServer.close(() => resolveClose());
      });
    });
  }

  private isAuthorized(req: IncomingMessage, url: URL): boolean {
    if (!this.authToken) return true;
    const header = req.headers.authorization;
    if (header === `Bearer ${this.authToken}`) return true;
    return url.searchParams.get("token") === this.authToken;
  }

  private handleWsConnection(ws: WebSocket): void {
    this.wsClients.add(ws);
    ws.on("close", () => {
      this.wsClients.delete(ws);
    });
    ws.on("message", (raw) => {
      let frame: RpcClientFrame;
      try {
        frame = JSON.parse(String(raw)) as RpcClientFrame;
      } catch {
        return;
      }
      this.daemon.handleRpcFrame(frame, (serverFrame) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify(serverFrame));
        }
      });
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET" && url.pathname === "/healthz") {
      this.sendJson(res, 200, {
        ...this.daemon.getHealthSummary(),
        httpBaseUrl: this.httpBaseUrl,
        wsRpcUrl: this.wsRpcUrl,
        wsClients: this.wsClients.size,
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/doctor") {
      const results = await Promise.all(
        [...this.daemon.drivers.values()].map(async (driver) => {
          const probe = await driver.detectInstallation();
          const models = (await driver.listModels?.()) ?? [];
          const modes = (await driver.listModes?.()) ?? [];
          return {
            agentId: driver.manifest.id,
            displayName: driver.manifest.displayName,
            capabilities: driver.manifest.capabilities,
            ...probe,
            models,
            modes,
          };
        }),
      );
      this.sendJson(res, 200, { agents: results });
      return;
    }

    if (url.pathname === "/v2/blobs" && req.method === "POST") {
      if (!this.isAuthorized(req, url)) {
        this.sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const stored = await storeContentBlob(this.blobsDir, Buffer.concat(chunks));
      this.sendJson(res, 201, { sha256: stored.sha256, sizeBytes: stored.sizeBytes });
      return;
    }

    if (url.pathname.startsWith("/v2/blobs/") && req.method === "GET") {
      if (!this.isAuthorized(req, url)) {
        this.sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      const sha256 = url.pathname.slice("/v2/blobs/".length);
      const blob = await readContentBlob(this.blobsDir, sha256);
      if (!blob) {
        this.sendJson(res, 404, { error: "Blob not found" });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(blob.byteLength),
      });
      res.end(blob);
      return;
    }

    if (this.webDistDir && req.method === "GET") {
      const served = await this.tryServeStaticAsset(url.pathname, res);
      if (served) return;
    }

    this.sendJson(res, 404, { error: "Not found" });
  }

  private async tryServeStaticAsset(pathname: string, res: ServerResponse): Promise<boolean> {
    if (!this.webDistDir) return false;
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const candidate = resolve(this.webDistDir, normalize(rel));
    if (!candidate.startsWith(this.webDistDir)) {
      return false;
    }

    let filePath = candidate;
    try {
      const info = await stat(filePath);
      if (!info.isFile()) {
        filePath = join(this.webDistDir, "index.html");
      }
    } catch {
      filePath = join(this.webDistDir, "index.html");
    }

    try {
      const body = await readFile(filePath);
      const mime = MIME_TYPES[extname(filePath)] ?? "application/octet-stream";
      res.writeHead(200, { "Content-Type": mime, "Content-Length": String(body.byteLength) });
      res.end(body);
      return true;
    } catch {
      return false;
    }
  }

  private sendJson(res: ServerResponse, status: number, payload: unknown): void {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(body.byteLength),
    });
    res.end(body);
  }
}
