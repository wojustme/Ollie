/**
 * @fileoverview `@ollie/ollied` 守护进程包公共入口（Barrel 导出层）。
 *
 * 架构说明：
 * - 统一对外暴露无头守护进程宿主（`OllieDaemon`）、HTTP/WS RPC 网关（`OllieHttpServer`）、
 *   主目录与内容寻址 Blob 工具（`home.ts`）及本地目录浏览服务（`fs-directories.ts`）。
 * - 内部按领域边界拆分为 `src/daemon/` 下的独立子模块，此处保持 100% 向后兼容的扁平导出契约。
 */

export { OllieDaemon } from "./daemon/daemon.ts";
export {
  DEFAULT_LOCAL_DAEMON_CONFIG,
  type EventSubscriber,
  type OllieDaemonConfig,
} from "./daemon/types.ts";
export {
  ensureOllieHomeLayout,
  readContentBlob,
  readRuntimeMeta,
  removeRuntimeMeta,
  resolveOllieHome,
  storeContentBlob,
  writeRuntimeMeta,
  type DaemonRuntimeMeta,
  type OllieHomeLayout,
} from "./home.ts";
export {
  FsDirectoryError,
  listLocalDirectories,
  resolveDirectoryPath,
  type FsDirectoryEntry,
  type FsDirectoryListing,
  type FsDirectoryShortcut,
  type ListLocalDirectoriesOptions,
} from "./fs-directories.ts";
export {
  DEFAULT_LOG_RETENTION_DAYS,
  loadOllieConfig,
  parseLightweightToml,
  parseOllieConfigToml,
  type OllieFileConfig,
} from "./config.ts";
export {
  DaemonControlSocketServer,
  sendControlSocketCommand,
  type ControlSocketCommand,
  type ControlSocketResponse,
  type DaemonControlSocketOptions,
} from "./control-socket.ts";
export {
  DailyRotatingLogger,
  formatUtcDateKey,
  pruneExpiredDailyLogs,
  type DailyRotatingLoggerOptions,
  type LogLevel,
} from "./logger.ts";
export {
  OllieHttpServer,
  sniffBlobContentType,
  type OllieHttpServerOptions,
} from "./server.ts";
export {
  handleMcpJsonRpcRequest,
  McpSessionTokenRegistry,
  type McpSessionScope,
} from "./mcp/mcp-gateway.ts";
export { runMcpStdioBridge } from "./mcp/stdio-bridge.ts";
export { isPathConfinedToWorkspace } from "./daemon/approval-gate.ts";
export { QuestionGate } from "./daemon/question-gate.ts";
export { TurnStreamCoalescer } from "./daemon/stream-coalescer.ts";
