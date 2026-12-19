/**
 * @module @ollie/agents/account-home
 *
 * BYOS 多账号专用隔离目录初始化、非凭据用户资产镜像与轻量级被动登录探测。
 *
 * 设计原则：
 * 1. 绝不覆写 `$HOME`，仅使用各 CLI 的专用配置目录环境变量（`CODEX_HOME`、`CLAUDE_CONFIG_DIR`、
 *    `GEMINI_CLI_HOME`、`TRAE_HOME`、`DSH_HOME`）；
 * 2. 自动把宿主机全局指令与技能（`AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`skills/`、`rules/` 等）
 *    以只读软链的方式镜像进隔离目录，同时严格跳过任何凭据、OAuth Token 与会话历史文件；
 * 3. `probeAccountAuth()` 仅检查隔离目录/宿主机目录凭证文件与环境变量 Key，不弹窗、不拉起完整会话。
 */

import { access, lstat, mkdir, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentManifest } from "@ollie/agent-sdk";
import type { AccountProbeResult, AgentAccountRecord } from "@ollie/contracts";

interface VendorHomeSpec {
  readonly defaultHostDir: (hostHome: string) => string;
  readonly mirrorEntries: readonly string[];
  readonly credentialFiles: readonly string[];
  readonly apiKeyEnvVars: readonly string[];
}

const VENDOR_HOME_SPECS: Readonly<Record<string, VendorHomeSpec>> = {
  codex: {
    defaultHostDir: (h) => join(h, ".codex"),
    mirrorEntries: ["AGENTS.md", "skills", "rules", "prompts", "instructions.md"],
    credentialFiles: ["auth.json", "credentials.json"],
    apiKeyEnvVars: ["OPENAI_API_KEY"],
  },
  claude: {
    defaultHostDir: (h) => join(h, ".claude"),
    mirrorEntries: ["CLAUDE.md", "skills", "commands", "rules", "agents"],
    credentialFiles: [".credentials.json", "credentials.json", "auth.json"],
    apiKeyEnvVars: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  },
  antigravity: {
    defaultHostDir: (h) => join(h, ".gemini"),
    mirrorEntries: ["GEMINI.md", "skills", "rules", "commands"],
    credentialFiles: ["oauth_creds.json", "google_accounts.json", "credentials.json"],
    apiKeyEnvVars: ["GEMINI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS"],
  },
  traex: {
    defaultHostDir: (h) => join(h, ".trae"),
    mirrorEntries: ["AGENTS.md", "skills", "rules"],
    credentialFiles: ["auth.json", "credentials.json", "token.json"],
    apiKeyEnvVars: ["TRAE_API_KEY", "OPENAI_API_KEY"],
  },
  dsh: {
    defaultHostDir: (h) => join(h, ".dsh"),
    mirrorEntries: ["AGENTS.md", "skills", "rules"],
    credentialFiles: ["auth.json", "credentials.json", "token.json"],
    apiKeyEnvVars: ["DEEPSEEK_API_KEY"],
  },
};

async function pathExists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function fileReadable(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * 初始化 BYOS 隔离配置目录（`0o700`）并将宿主机非凭据用户资产（`AGENTS.md` / `CLAUDE.md` / `skills/` 等）
 * 非破坏性地软链进该目录，保证多账号切换时既隔离认证态又不丢失个人工作流资产。
 */
export async function prepareIsolatedAccountHome(
  manifest: AgentManifest,
  account: Pick<AgentAccountRecord, "isolatedHomePath"> | undefined,
  hostHomeDir: string = homedir(),
): Promise<string[]> {
  if (!account?.isolatedHomePath) {
    return [];
  }
  await mkdir(account.isolatedHomePath, { recursive: true, mode: 0o700 });

  const spec = VENDOR_HOME_SPECS[manifest.id];
  if (!spec) {
    return [];
  }
  const sourceDir = spec.defaultHostDir(hostHomeDir);
  if (!(await pathExists(sourceDir))) {
    return [];
  }
  if (sourceDir === account.isolatedHomePath) {
    return [];
  }

  const mirrored: string[] = [];
  for (const entry of spec.mirrorEntries) {
    const src = join(sourceDir, entry);
    const dst = join(account.isolatedHomePath, entry);
    if (!(await pathExists(src))) {
      continue;
    }
    if (await pathExists(dst)) {
      continue;
    }
    try {
      await symlink(src, dst);
      mirrored.push(entry);
    } catch {
      // 忽略权限受限或跨文件系统软链失败，不阻断主流程
    }
  }
  return mirrored;
}

/**
 * 轻量级被动探测 BYOS 账号的认证就绪状态（检查隔离目录凭据文件与允许的 API Key 环境变量）。
 */
export async function probeAccountAuth(
  manifest: AgentManifest,
  account: AgentAccountRecord,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<AccountProbeResult> {
  const checkedAt = new Date().toISOString();
  const spec = VENDOR_HOME_SPECS[manifest.id];
  const hostHome = baseEnv.HOME || homedir();
  const targetDir = account.isolatedHomePath || (spec ? spec.defaultHostDir(hostHome) : "");

  if (spec) {
    for (const envKey of spec.apiKeyEnvVars) {
      const value = baseEnv[envKey];
      if (typeof value === "string" && value.trim().length > 0) {
        return {
          accountId: account.accountId,
          agentId: account.agentId,
          authenticated: true,
          status: account.status === "disabled" ? "disabled" : "healthy",
          detail: `Environment credential detected (${envKey})`,
          checkedAt,
        };
      }
    }

    if (targetDir) {
      for (const credFile of spec.credentialFiles) {
        if (await fileReadable(join(targetDir, credFile))) {
          return {
            accountId: account.accountId,
            agentId: account.agentId,
            authenticated: true,
            status: account.status === "disabled" ? "disabled" : "healthy",
            detail: `Local credential file found (${credFile})`,
            checkedAt,
          };
        }
      }
      return {
        accountId: account.accountId,
        agentId: account.agentId,
        authenticated: false,
        status: account.status === "disabled" ? "disabled" : "auth_expired",
        detail: `No credential file found in ${targetDir}`,
        checkedAt,
      };
    }
  }

  return {
    accountId: account.accountId,
    agentId: account.agentId,
    authenticated: false,
    status: account.status,
    detail: "Custom or unrecognized agent auth layout; unable to verify passively",
    checkedAt,
  };
}
