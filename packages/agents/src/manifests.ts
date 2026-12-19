/**
 * @module @ollie/agents/manifests
 *
 * 五大内置 CLI Agent 清单注册表（`codex` / `claude` / `traex` / `antigravity` / `dsh`）
 * 及自定义本地 ACP / stdio Agent 清单构造器。
 *
 * 安全边界规范：
 * 1. 每份清单的 `command` 均为严格 argv 数组，直接交由 `child_process.spawn` 执行，杜绝 shell 注入；
 * 2. `envAllowlist` 遵循最小权限白名单原则：仅放行基础 POSIX / 代理变量与当前厂商专属凭据，
 *    严禁子进程继承 `ollied` 宿主进程中的无关密钥（如 IM 机器人 `AppSecret` 或其他模型 Key）；
 * 3. `accountHomeEnvKeys` 仅覆写各厂商专用配置目录变量（如 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`、
 *    `GEMINI_CLI_HOME`、`TRAE_HOME`、`DSH_HOME`），**绝不覆写 `$HOME`**，避免破坏 `~/.gitconfig` / `~/.ssh`。
 */

import type { AgentManifest } from "@ollie/agent-sdk";
import type { AgentProtocolKind, BuiltinAgentId, CustomAgentConfig } from "@ollie/contracts";

/** 所有 CLI 子进程共享的基础运行环境白名单（路径、用户目录、终端编码与网络代理） */
export const BASE_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "XDG_CONFIG_HOME",
  "LANG",
  "LC_ALL",
  "TERM",
  "TMPDIR",
  "SSH_AUTH_SOCK",
  "http_proxy",
  "https_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "no_proxy",
  "NO_PROXY",
] as const;

/** DSH 传统 headless 命令（保留用于显式配置或兼容测试） */
export const DSH_HEADLESS_COMMAND = ["dsh", "--profile", "headless", "--json"] as const;

/**
 * 五大内置 CLI Agent 声明式清单。
 * 驱动层严格依据 `protocol` 与 `capabilities` 分发，不再针对厂商 `id` 硬编码分支。
 */
export const BUILTIN_AGENT_MANIFESTS: Readonly<Record<BuiltinAgentId, AgentManifest>> = {
  /** OpenAI Codex CLI：采用 App-Server JSON-RPC 协议，支持共享进程多路复用、原生线程续接、插话与审批回调 */
  codex: {
    id: "codex",
    displayName: "OpenAI Codex",
    command: ["codex", "app-server"],
    protocol: "codex-app-server",
    processModel: "shared",
    maxConcurrency: 8,
    envAllowlist: [...BASE_ENV_ALLOWLIST, "CODEX_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL"],
    accountHomeEnvKeys: ["CODEX_HOME"],
    capabilities: {
      resume: true,
      steer: true,
      fork: true,
      revert: true,
      models: true,
      usage: true,
      contextInjection: "native",
      permissionHook: "native",
      structuredEvents: true,
      multimodalAttachments: true,
    },
  },
  /** Claude Code CLI：采用双向持久 `stream-json` 流式协议与 `--resume` 续接 */
  claude: {
    id: "claude",
    displayName: "Claude Code",
    command: ["claude", "-p", "--output-format", "stream-json", "--verbose"],
    protocol: "claude-stream-json",
    processModel: "per-session",
    maxConcurrency: 6,
    envAllowlist: [
      ...BASE_ENV_ALLOWLIST,
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CONFIG_DIR",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
    ],
    accountHomeEnvKeys: ["CLAUDE_CONFIG_DIR"],
    capabilities: {
      resume: true,
      steer: false,
      fork: true,
      revert: false,
      models: true,
      usage: true,
      contextInjection: "prompt",
      permissionHook: "native",
      structuredEvents: true,
      multimodalAttachments: true,
    },
  },
  /** Traex CLI：采用标准 ACP v1 (`traex acp serve`) JSON-RPC 协议，支持原生审批回调、常驻暖会话与实时插话 */
  traex: {
    id: "traex",
    displayName: "Traex",
    command: ["traex", "acp", "serve"],
    protocol: "acp",
    dialectId: "traex",
    processModel: "per-session",
    maxConcurrency: 6,
    envAllowlist: [
      ...BASE_ENV_ALLOWLIST,
      "TRAE_HOME",
      "TRAE_API_KEY",
      "TRAE_BASE_URL",
      "OPENAI_API_KEY",
      "OPENAI_BASE_URL",
    ],
    accountHomeEnvKeys: ["TRAE_HOME"],
    capabilities: {
      resume: true,
      steer: true,
      fork: false,
      revert: false,
      models: true,
      usage: true,
      contextInjection: "native",
      permissionHook: "native",
      structuredEvents: true,
      multimodalAttachments: true,
    },
  },
  /** Antigravity (AGY) CLI：采用标准 ACP v1 (`agy acp`) 协议，支持原生会话加载、常驻暖会话与结构化审批 */
  antigravity: {
    id: "antigravity",
    displayName: "Antigravity (AGY)",
    command: ["agy", "acp"],
    protocol: "acp",
    dialectId: "antigravity",
    processModel: "per-session",
    maxConcurrency: 6,
    envAllowlist: [
      ...BASE_ENV_ALLOWLIST,
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GEMINI_API_KEY",
      "GEMINI_CLI_HOME",
      "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
    ],
    accountHomeEnvKeys: ["GEMINI_CLI_HOME"],
    capabilities: {
      resume: true,
      steer: true,
      fork: false,
      revert: false,
      models: true,
      usage: true,
      contextInjection: "native",
      permissionHook: "native",
      structuredEvents: true,
      multimodalAttachments: true,
    },
  },
  /** DeepSeek Harness (DSH) CLI：默认采用标准 ACP v1 (`dsh --profile acp`) 协议；同时保留 headless 解析器兼容 */
  dsh: {
    id: "dsh",
    displayName: "DSH",
    command: ["dsh", "--profile", "acp"],
    protocol: "acp",
    dialectId: "dsh",
    processModel: "per-session",
    maxConcurrency: 6,
    envAllowlist: [
      ...BASE_ENV_ALLOWLIST,
      "DSH_HOME",
      "DEEPSEEK_API_KEY",
      "DEEPSEEK_BASE_URL",
    ],
    accountHomeEnvKeys: ["DSH_HOME"],
    capabilities: {
      resume: true,
      steer: true,
      fork: false,
      revert: false,
      models: true,
      usage: true,
      contextInjection: "native",
      permissionHook: "native",
      structuredEvents: true,
      multimodalAttachments: true,
    },
  },
};

/**
 * 解析 Manifest 对应的底层通信协议族。
 * 优先使用声明式 `manifest.protocol`，未显式声明时根据 argv 命令形态安全推断。
 */
export function resolveManifestProtocol(manifest: AgentManifest): AgentProtocolKind {
  if (manifest.protocol) {
    return manifest.protocol;
  }
  const [binary, arg1] = manifest.command;
  if (binary === "codex" && arg1 === "app-server") {
    return "codex-app-server";
  }
  if (binary === "claude") {
    return "claude-stream-json";
  }
  if (arg1 === "acp" || manifest.command.includes("acp")) {
    return "acp";
  }
  if (binary === "dsh") {
    return "dsh-headless";
  }
  return "generic-stdio";
}

/**
 * 根据用户在 `config.toml` 或工作台注册的自定义配置构造标准 `AgentManifest`。
 */
export function createCustomAgentManifest(config: CustomAgentConfig): AgentManifest {
  const protocol: AgentProtocolKind = config.protocol === "generic-stdio" ? "generic-stdio" : config.protocol;
  const allowlist = new Set<string>([...BASE_ENV_ALLOWLIST, ...(config.envAllowlist ?? [])]);
  return {
    id: config.agentId,
    displayName: config.displayName,
    command: [...config.command],
    protocol,
    dialectId: protocol === "acp" ? "generic" : config.agentId,
    custom: true,
    processModel: "per-session",
    maxConcurrency: 4,
    envAllowlist: [...allowlist],
    accountHomeEnvKeys: [],
    capabilities: {
      resume: true,
      steer: protocol === "acp" || protocol === "codex-app-server",
      fork: false,
      revert: false,
      models: true,
      usage: true,
      contextInjection: protocol === "acp" || protocol === "codex-app-server" ? "native" : "prompt",
      permissionHook: "native",
      structuredEvents: true,
      multimodalAttachments: true,
    },
  };
}
