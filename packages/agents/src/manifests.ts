/**
 * @module @ollie/agents/manifests
 *
 * 五大内置 CLI Agent 清单注册表（`codex` / `claude` / `traex` / `antigravity` / `dsh`）。
 *
 * 安全边界规范（对应 `docs/05-agent-runtime-and-desktop.md`）：
 * 1. 每份清单的 `command` 均为严格 argv 数组，直接交由 `child_process.spawn` 执行，杜绝 shell 注入；
 * 2. `envAllowlist` 遵循最小权限白名单原则：仅放行基础 POSIX / 代理变量与当前厂商专属凭据，
 *    严禁子进程继承 `ollied` 宿主进程中的无关密钥（如 IM 机器人 `AppSecret` 或其他模型 Key）；
 * 3. `accountHomeEnvKeys` 声明 BYOS 多账号物理隔离所需覆写的目录环境变量，确保同机多账号并发登录互不串号。
 */

import type { AgentManifest } from "@ollie/agent-sdk";
import type { BuiltinAgentId } from "@ollie/contracts";

/** 所有 CLI 子进程共享的基础运行环境白名单（路径、用户目录、终端编码与网络代理） */
const BASE_ENV_ALLOWLIST = [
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

/**
 * Phase 1 五大内置 CLI Agent 声明式清单。
 * 上层调度器与上下文引擎完全基于 `capabilities` 标志位决策，不依赖硬编码 ID 分支。
 */
export const BUILTIN_AGENT_MANIFESTS: Readonly<Record<BuiltinAgentId, AgentManifest>> = {
  /** OpenAI Codex CLI：采用 App-Server JSON-RPC 协议，支持原生线程续接、插话与结构化审批回调 */
  codex: {
    id: "codex",
    displayName: "OpenAI Codex",
    command: ["codex", "app-server"],
    processModel: "shared",
    maxConcurrency: 8,
    envAllowlist: [...BASE_ENV_ALLOWLIST, "CODEX_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL"],
    accountHomeEnvKeys: ["CODEX_HOME", "HOME"],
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
  /** Claude Code CLI：采用 headless `-p --output-format stream-json --verbose` 流式协议与 `--resume` 续接 */
  claude: {
    id: "claude",
    displayName: "Claude Code",
    command: ["claude", "-p", "--output-format", "stream-json", "--verbose"],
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
    accountHomeEnvKeys: ["CLAUDE_CONFIG_DIR", "HOME"],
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
  /** Traex CLI：采用标准 ACP v1 (`traex acp serve`) JSON-RPC 协议，支持原生审批回调与实时插话 */
  traex: {
    id: "traex",
    displayName: "Traex",
    command: ["traex", "acp", "serve"],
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
    accountHomeEnvKeys: ["TRAE_HOME", "HOME", "XDG_CONFIG_HOME"],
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
  /** Antigravity (AGY) CLI：采用标准 ACP v1 (`agy acp`) 协议，支持原生会话加载与结构化审批 */
  antigravity: {
    id: "antigravity",
    displayName: "Antigravity (AGY)",
    command: ["agy", "acp"],
    processModel: "per-session",
    maxConcurrency: 6,
    envAllowlist: [...BASE_ENV_ALLOWLIST, "GOOGLE_APPLICATION_CREDENTIALS", "GEMINI_API_KEY"],
    accountHomeEnvKeys: ["HOME", "XDG_CONFIG_HOME"],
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
  /** DeepSeek Harness (DSH) CLI：采用 headless `--json` 结构化流式事件协议与 `--session-id` 续接 */
  dsh: {
    id: "dsh",
    displayName: "DSH",
    command: ["dsh", "--profile", "headless", "--json"],
    processModel: "per-session",
    maxConcurrency: 6,
    envAllowlist: [
      ...BASE_ENV_ALLOWLIST,
      "DSH_HOME",
      "DEEPSEEK_API_KEY",
      "DEEPSEEK_BASE_URL",
    ],
    accountHomeEnvKeys: ["DSH_HOME", "HOME", "XDG_CONFIG_HOME"],
    capabilities: {
      resume: true,
      steer: false,
      fork: false,
      revert: false,
      models: true,
      usage: true,
      contextInjection: "prompt",
      permissionHook: "native",
      structuredEvents: true,
      multimodalAttachments: true,
    },
  },
};
