/**
 * @fileoverview 零依赖 `ollied mcp-stdio` 桥接进程。
 *
 * 为仅支持 Stdio MCP 的客户端或第三方 ACP CLI 提供标准 JSON-RPC stdio 入口：
 * 从 stdin 逐行读取 JSON-RPC 请求，携带 `OLLIE_MCP_TOKEN` 转发至本机回环 `OLLIE_MCP_URL`（`POST /v2/mcp`），
 * 并将响应写回 stdout。单文件 CJS Sidecar 打包后开箱即用。
 */

import { createInterface } from "node:readline";

export async function runMcpStdioBridge(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const mcpUrl = env.OLLIE_MCP_URL;
  const mcpToken = env.OLLIE_MCP_TOKEN;
  if (!mcpUrl || !mcpToken) {
    process.stderr.write("ollied mcp-stdio requires OLLIE_MCP_URL and OLLIE_MCP_TOKEN\n");
    process.exitCode = 1;
    return;
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const rawLine of rl) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const resp = await fetch(mcpUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${mcpToken}`,
        },
        body: trimmed,
      });
      if (resp.status === 204) {
        continue;
      }
      const text = await resp.text();
      if (text.trim()) {
        process.stdout.write(`${text.trim()}\n`);
      }
    } catch (err) {
      let id: unknown = null;
      try {
        id = (JSON.parse(trimmed) as { id?: unknown }).id ?? null;
      } catch {
        // ignore
      }
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: `ollied mcp-stdio bridge error: ${err instanceof Error ? err.message : String(err)}`,
          },
        })}\n`,
      );
    }
  }
}
