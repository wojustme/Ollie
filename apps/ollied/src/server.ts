/**
 * @fileoverview `ollied` HTTP REST + WebSocket RPC 统一网关服务器。
 *
 * 架构职责（对应 `docs/01-architecture-overview.md` 与 `docs/05-agent-runtime-and-desktop.md`）：
 * - `WS  /v2/rpc`：多路复用 Command / Query / 增量 Event 订阅推送流，支持 Bearer Header 与 `?token=` 鉴权。
 * - `GET /healthz`：守护进程存活探测与运行统计快照（供 Tauri Sidecar 与 `ollie` CLI 轮询就绪）。
 * - `GET /api/doctor`：实时探测宿主机 5 类内置 CLI Agent（codex / claude / traex / antigravity / dsh）安装与模型目录。
 * - `GET /api/fs/directories`：宿主机本地目录只读浏览（服务于绑定项目的目录选择器）。
 * - `POST /v2/blobs` 与 `GET /v2/blobs/:sha256`：SHA-256 内容寻址附件上传（兼容原始二进制与 `multipart/form-data`）
 *   及带鉴权预览读取（支持 `?token=` 供 `<img>` 直连、合法 `?mime=` 覆盖、魔数嗅探与私有缓存策略）。
 * - `GET /*`：静态托管 `apps/web/dist` 单页应用（SPA 回落至 `index.html`）。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import type { RpcClientFrame, RpcServerFrame } from "@ollie/contracts";
import { WebSocketServer, type WebSocket } from "ws";
import type { OllieDaemon } from "./daemon/daemon.ts";
import { FsDirectoryError, listLocalDirectories } from "./fs-directories.ts";
import { readContentBlob, storeContentBlob } from "./home.ts";

/** `OllieHttpServer` 监听与鉴权选项 */
export interface OllieHttpServerOptions {
  /** 绑定主机地址，默认回落至 `daemon.config.host`（`127.0.0.1`） */
  readonly host?: string;
  /** 监听端口，传 `0` 交由系统分配临时空闲端口 */
  readonly port?: number;
  /** 可选实例级 Bearer Token；非空时对 WS 升级、目录浏览及 Blob 接口强制校验 */
  readonly authToken?: string | null;
  /** 静态 Web 前端产物目录（如 `apps/web/dist`），缺省时不托管静态页面 */
  readonly webDistDir?: string | null;
  /** 内容寻址 Blob 目录，默认复用 `daemon.blobsDir` */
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

/** 合法 MIME 白名单正则，防止 `?mime=` 查询参数注入 CRLF 响应头 */
const SAFE_MIME_PATTERN =
  /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(?:\s*;\s*charset=[a-z0-9._-]+)?$/i;

function sanitizeMimeType(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  return SAFE_MIME_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * 基于文件头魔数与前 512 字节 UTF-8 文本检测推断 Blob 的 `Content-Type`。
 * 覆盖 PNG / JPEG / GIF / WebP / PDF / SVG / UTF-8 纯文本，确保 Web 与 Tauri 桌面端 `<img>` 预览准确渲染。
 */
export function sniffBlobContentType(blob: Buffer): string {
  if (
    blob.byteLength >= 8 &&
    blob[0] === 0x89 &&
    blob[1] === 0x50 &&
    blob[2] === 0x4e &&
    blob[3] === 0x47 &&
    blob[4] === 0x0d &&
    blob[5] === 0x0a &&
    blob[6] === 0x1a &&
    blob[7] === 0x0a
  ) {
    return "image/png";
  }
  if (blob.byteLength >= 3 && blob[0] === 0xff && blob[1] === 0xd8 && blob[2] === 0xff) {
    return "image/jpeg";
  }
  if (blob.byteLength >= 6) {
    const gifHeader = blob.subarray(0, 6).toString("ascii");
    if (gifHeader === "GIF87a" || gifHeader === "GIF89a") {
      return "image/gif";
    }
  }
  if (
    blob.byteLength >= 12 &&
    blob.subarray(0, 4).toString("ascii") === "RIFF" &&
    blob.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (blob.byteLength >= 5 && blob.subarray(0, 5).toString("ascii") === "%PDF-") {
    return "application/pdf";
  }

  if (blob.byteLength > 0) {
    const sampleLen = Math.min(blob.byteLength, 512);
    const sample = blob.subarray(0, sampleLen);
    let hasBinaryControl = false;
    for (let i = 0; i < sample.byteLength; i++) {
      const byte = sample[i]!;
      if (byte === 0x00 || (byte < 0x09) || (byte >= 0x0e && byte <= 0x1f)) {
        hasBinaryControl = true;
        break;
      }
    }
    if (!hasBinaryControl) {
      // 若恰好在 512 字节截断点切开了多字节 UTF-8 字符，回退最多 3 字节避免误判为二进制
      let checkEnd = sample.byteLength;
      if (blob.byteLength > sampleLen) {
        while (checkEnd > 0 && (sample[checkEnd - 1]! & 0x80) !== 0) {
          checkEnd -= 1;
          if (sample.byteLength - checkEnd >= 4) break;
        }
      }
      try {
        const decoded = new TextDecoder("utf-8", { fatal: true }).decode(
          sample.subarray(0, checkEnd),
        );
        const trimmed = decoded
          .replace(/^\uFEFF/, "")
          .trimStart()
          .replace(/^<\?xml[\s\S]*?\?>\s*/i, "")
          .replace(/^<!--[\s\S]*?-->\s*/g, "");
        if (/^<svg[\s>]/i.test(trimmed)) {
          return "image/svg+xml";
        }
        return "text/plain; charset=utf-8";
      } catch {
        // 非合法 UTF-8，按通用二进制流处理
      }
    }
  }

  return "application/octet-stream";
}

/**
 * 零依赖轻量解析 `multipart/form-data` 请求体中的首个文件分片，提取二进制载荷、文件名与子分片 MIME。
 */
function extractMultipartUpload(
  body: Buffer,
  contentType: string,
): { payload: Buffer; fileName: string | null; mime: string | null } | null {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary) return null;

  const delim = Buffer.from(`--${boundary}`, "latin1");
  const headerSep = Buffer.from("\r\n\r\n", "latin1");
  const nextDelim = Buffer.from(`\r\n--${boundary}`, "latin1");

  let cursor = body.indexOf(delim);
  while (cursor >= 0) {
    let partStart = cursor + delim.byteLength;
    if (body[partStart] === 0x2d && body[partStart + 1] === 0x2d) {
      break; // 遇到结束边界 `--`
    }
    if (body[partStart] === 0x0d && body[partStart + 1] === 0x0a) {
      partStart += 2;
    }
    const sepIdx = body.indexOf(headerSep, partStart);
    if (sepIdx < 0) break;

    const headerText = body.subarray(partStart, sepIdx).toString("utf8");
    const contentStart = sepIdx + headerSep.byteLength;
    const contentEnd = body.indexOf(nextDelim, contentStart);
    if (contentEnd < 0) break;

    const fileNameMatch = /filename="([^"]+)"/i.exec(headerText);
    const partMimeMatch = /^content-type:\s*([^\r\n]+)/im.exec(headerText);
    const payload = body.subarray(contentStart, contentEnd);

    if (fileNameMatch || partMimeMatch) {
      return {
        payload: Buffer.from(payload),
        fileName: fileNameMatch?.[1] ?? null,
        mime: sanitizeMimeType(partMimeMatch?.[1] ?? null),
      };
    }

    cursor = contentEnd + 2;
  }

  return null;
}

/**
 * `ollied` HTTP REST + WebSocket RPC 网关实现类。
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
    this.blobsDir = options.blobsDir ?? daemon.blobsDir;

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

  /** 启动 HTTP/WS 监听并返回实际绑定端口与访问地址（支持 `port=0` 临时端口回填） */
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

    this.daemon.setMcpBaseUrl(this.httpBaseUrl);

    return {
      host: this.host,
      port: this.port,
      httpBaseUrl: this.httpBaseUrl,
      wsRpcUrl: this.wsRpcUrl,
    };
  }

  /** 优雅关闭全部活跃 WebSocket 连接、取消事件总线订阅并停止 HTTP 监听 */
  async close(): Promise<void> {
    this.daemon.setMcpBaseUrl(null);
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

  /**
   * 统一鉴权校验：同时兼容标准 `Authorization: Bearer <token>` 与查询参数 `?token=<token>`
   * （后者确保浏览器原生 WebSocket 与 `<img>` 附件缩略图标签无需自定义请求头即可鉴权）。
   */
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
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Ollie-Filename");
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
            protocol: driver.manifest.protocol ?? "generic-stdio",
            custom: Boolean(driver.manifest.custom),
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

    if (req.method === "GET" && url.pathname === "/api/fs/directories") {
      if (!this.isAuthorized(req, url)) {
        this.sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      const rawPath = url.searchParams.get("path");
      const rawShowHidden = url.searchParams.get("showHidden");
      const showHidden = rawShowHidden === "1" || rawShowHidden === "true";
      try {
        const listing = await listLocalDirectories({ path: rawPath, showHidden });
        this.sendJson(res, 200, listing);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status = error instanceof FsDirectoryError ? error.statusCode : 400;
        this.sendJson(res, status, { error: message });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/v2/mcp") {
      const authHeader = req.headers.authorization;
      const bearer =
        typeof authHeader === "string" && authHeader.startsWith("Bearer ")
          ? authHeader.slice("Bearer ".length).trim()
          : null;
      const scope = this.daemon.verifyMcpToken(bearer);
      if (!scope) {
        this.sendJson(res, 401, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: "Unauthorized MCP session token" },
        });
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        this.sendJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }
      const reply = await this.daemon.handleMcpRequest(scope, parsedBody);
      if (reply === null) {
        res.writeHead(204);
        res.end();
        return;
      }
      this.sendJson(res, 200, reply);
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
      const rawBody = Buffer.concat(chunks);
      const reqContentType = typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "";
      const rawFilenameHeader = req.headers["x-ollie-filename"];
      let fileName: string | null = null;
      if (typeof rawFilenameHeader === "string" && rawFilenameHeader.trim()) {
        try {
          fileName = decodeURIComponent(rawFilenameHeader.trim());
        } catch {
          fileName = rawFilenameHeader.trim();
        }
      }

      let payload: Buffer = rawBody;
      let mime = sanitizeMimeType(reqContentType.split(";")[0]);
      if (reqContentType.toLowerCase().startsWith("multipart/form-data")) {
        const extracted = extractMultipartUpload(rawBody, reqContentType);
        if (extracted) {
          payload = extracted.payload;
          if (!fileName && extracted.fileName) {
            fileName = extracted.fileName;
          }
          mime = extracted.mime;
        }
      }
      const detectedMime = mime ?? sniffBlobContentType(payload);

      const stored = await storeContentBlob(this.blobsDir, payload);
      this.sendJson(res, 201, {
        sha256: stored.sha256,
        sizeBytes: stored.sizeBytes,
        mime: detectedMime,
        ...(fileName ? { name: fileName } : {}),
      });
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
      const requestedMime = sanitizeMimeType(url.searchParams.get("mime"));
      const contentType = requestedMime ?? sniffBlobContentType(blob);
      res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": String(blob.byteLength),
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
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

  /** 静态托管 `apps/web/dist` 资源；校验路径不越界，未命中具体文件时回落 `index.html` 支持 SPA 路由 */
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
