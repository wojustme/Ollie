/**
 * @module @ollie/agents
 *
 * Ollie 五大内置 CLI Agent + 自定义本地 ACP Agent 运行时驱动、BYOS 账号池与多协议解析器统一出口（Barrel）。
 */

export { prepareIsolatedAccountHome, probeAccountAuth } from "./account-home.ts";
export { ByosAccountPool } from "./account-pool.ts";
export {
  BUILTIN_AGENT_MODELS,
  BUILTIN_AGENT_MODES,
  UNIFIED_AGENT_MODE_DESCRIPTORS,
  parseCodexModelListResponse,
  resolveCodexTurnModelAndEffort,
} from "./catalogs.ts";
export {
  CliProcessAgentDriver,
  createBuiltinAgentDrivers,
  createCustomAgentDriver,
  createDefaultDriverRegistry,
  type CliProcessAgentDriverOptions,
} from "./driver.ts";
export { buildPlanModeFallbackBlock, buildPromptWithContext, buildSanitizedAgentEnv } from "./env.ts";
export {
  BASE_ENV_ALLOWLIST,
  BUILTIN_AGENT_MANIFESTS,
  DSH_HEADLESS_COMMAND,
  createCustomAgentManifest,
  resolveManifestProtocol,
} from "./manifests.ts";
export {
  ACP_DIALECTS,
  extractAcpConfigCatalog,
  getAcpDialect,
  mapExecutionModeToAcp,
} from "./protocol/acp-dialects.ts";
export { AcpWarmPool, runAcpTurn } from "./protocol/acp-runner.ts";
export {
  ClaudeWarmPool,
  buildClaudeSpawnArgs,
  formatClaudePermissionResponse,
  normalizeClaudePermissionMode,
  runClaudeCodeTurn,
} from "./protocol/claude-runner.ts";
export {
  CodexServerPool,
  discoverCodexAppServerModels,
  mapExecutionModeToCodex,
  runCodexAppServerTurn,
} from "./protocol/codex-runner.ts";
export {
  buildDshSpawnArgs,
  formatDshPermissionResponse,
  runDshHeadlessTurn,
} from "./protocol/dsh-runner.ts";
export { parseCliProtocolLine, parseCliProtocolLineEvents } from "./protocol/normalizer.ts";
export {
  createActivityWatchdog,
  terminateProcessTree,
  truncateOutputPreview,
  type ActivityWatchdog,
  type ParsedProtocolEvent,
} from "./protocol/shared.ts";
