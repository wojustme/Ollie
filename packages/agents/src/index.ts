/**
 * @module @ollie/agents
 *
 * Ollie 五大内置 CLI Agent 运行时驱动、BYOS 账号池与多协议解析器统一出口（Barrel）。
 *
 * 内部模块划分（对齐 `docs/05-agent-runtime-and-desktop.md`）：
 * - `manifests.ts`：五大内置 Agent 声明式清单（命令、能力矩阵、最小环境变量白名单、BYOS 目录键）
 * - `catalogs.ts`：静态模型/模式目录与 Codex 动态 `model/list` 解析对齐
 * - `env.ts`：安全环境变量裁剪、BYOS 隔离与双模 Prompt 上下文编译
 * - `account-pool.ts`：BYOS 多账号粘性亲和与 429 冷却轮换状态机
 * - `protocol/*`：多协议归一化解析器及 Codex / ACP / Claude / DSH / 通用 stdio 执行器
 * - `driver.ts`：`CliProcessAgentDriver` 统一宿主与默认驱动注册表工厂
 */

export { ByosAccountPool } from "./account-pool.ts";
export {
  BUILTIN_AGENT_MODELS,
  BUILTIN_AGENT_MODES,
  parseCodexModelListResponse,
  resolveCodexTurnModelAndEffort,
} from "./catalogs.ts";
export { CliProcessAgentDriver, createBuiltinAgentDrivers, createDefaultDriverRegistry } from "./driver.ts";
export { buildPromptWithContext, buildSanitizedAgentEnv } from "./env.ts";
export { BUILTIN_AGENT_MANIFESTS } from "./manifests.ts";
export {
  buildClaudeSpawnArgs,
  formatClaudePermissionResponse,
  runClaudeCodeTurn,
} from "./protocol/claude-runner.ts";
export {
  buildDshSpawnArgs,
  formatDshPermissionResponse,
  runDshHeadlessTurn,
} from "./protocol/dsh-runner.ts";
export { parseCliProtocolLine, parseCliProtocolLineEvents } from "./protocol/normalizer.ts";
export { truncateOutputPreview, type ParsedProtocolEvent } from "./protocol/shared.ts";
