/**
 * @fileoverview `@ollie/contracts` 统一公共导出入口。
 *
 * 汇聚领域模型（models）、写命令（commands）、领域事件（events）、
 * WebSocket RPC 协议（rpc）及桌面端桥接契约（desktop-bridge），
 * 为全仓前后端各包提供单一事实类型来源。
 */

import manifest from "../package.json" with { type: "json" };

export const OLLIE_VERSION = manifest.version;

export * from "./models.ts";
export * from "./commands.ts";
export * from "./events.ts";
export * from "./rpc.ts";
export * from "./desktop-bridge.ts";
