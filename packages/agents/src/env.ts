/**
 * @module @ollie/agents/env
 *
 * 子进程安全环境隔离、BYOS 目录覆写与确定性 Prompt 上下文编译工具。
 *
 * 安全设计：
 * 1. `buildSanitizedAgentEnv()` 严格按 `manifest.envAllowlist` 裁剪宿主机 `process.env`，
 *    从根源阻断飞书/钉钉/企微 `AppSecret` 或跨模型供应商 API Key 泄漏给无关 CLI 子进程；
 * 2. 若本轮命中 BYOS 账号池记录且配置了 `isolatedHomePath`，仅覆写厂商专属配置目录键
 *    （如 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`GEMINI_CLI_HOME`、`TRAE_HOME`、`DSH_HOME`），
 *    保留宿主机 `$HOME` 完整可用；对 Antigravity 自动注入 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`；
 * 3. `buildPromptWithContext()` 将双模上下文块与本地挂载附件路径确定性编译进提示词载荷。
 */

import { dirname } from "node:path";
import type { AgentManifest, AgentTurnInput, ContextHandoffBlock } from "@ollie/agent-sdk";
import type { AgentAccountRecord } from "@ollie/contracts";

/**
 * 为 CLI 子进程构造严格受白名单约束的环境变量字典，并按需应用 BYOS 账号物理目录隔离。
 */
export function buildSanitizedAgentEnv(
  manifest: AgentManifest,
  baseEnv: NodeJS.ProcessEnv = process.env,
  account?: AgentAccountRecord,
  extraEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const key of manifest.envAllowlist) {
    const val = baseEnv[key];
    if (val !== undefined) {
      sanitized[key] = val;
    }
  }
  // BYOS 多账号隔离：仅覆写当前 Agent 专属配置根目录，绝不覆写 $HOME 破坏 git/ssh/缓存
  if (account?.isolatedHomePath) {
    for (const homeKey of manifest.accountHomeEnvKeys) {
      sanitized[homeKey] = account.isolatedHomePath;
    }
    if (manifest.accountHomeEnvKeys.includes("GEMINI_CLI_HOME")) {
      sanitized.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
    }
  }
  // 注入宿主机受控的短期会话环境变量（如单会话 OLLIE_MCP_URL / OLLIE_MCP_TOKEN）
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v !== undefined) {
        sanitized[k] = v;
      }
    }
  }
  return sanitized;
}

/**
 * 将双模上下文引擎产出的交接块（`<ollie_context>`）、挂载附件列表（`<ollie_attachments>`）
 * 与本轮用户输入拼接为确定性提示词文本。
 *
 * 边界处理：当用户仅上传附件而未输入正文（attachment-only submit）时，自动补充可读指令引导模型检视附件。
 */
export function buildPromptWithContext(
  input: AgentTurnInput,
  contextBlocks: readonly ContextHandoffBlock[],
): string {
  const sections: string[] = [];
  for (const block of contextBlocks) {
    if (!block.content.trim()) continue;
    sections.push(`<ollie_context kind="${block.kind}" id="${block.blockId}">\n${block.content.trim()}\n</ollie_context>`);
  }
  if (input.attachments && input.attachments.length > 0) {
    const list = input.attachments
      .map((a) => `- ${a.name} (${a.mime}): ${a.mountedPath}`)
      .join("\n");
    sections.push(`<ollie_attachments>\n${list}\n</ollie_attachments>`);
  }
  if (input.promptText.trim()) {
    sections.push(input.promptText);
  } else if (sections.length > 0 && input.attachments && input.attachments.length > 0) {
    sections.push("Please inspect the attached files listed in <ollie_attachments>.");
  } else {
    sections.push(input.promptText);
  }
  return sections.join("\n\n");
}

/**
 * 当目标 Agent 协议不支持原生 Plan 模式时，构造确定性的只读规划策略上下文块。
 * 结合宿主机 `ApprovalGate` 在 `plan` 模式下对一切写入/变更操作的强拒拦截，形成双层兜底。
 */
export function buildPlanModeFallbackBlock(): ContextHandoffBlock {
  return {
    blockId: "ollie-plan-mode-policy",
    kind: "system_policy",
    content: [
      `<ollie_mode_policy mode="plan">`,
      "You are operating in PLAN (read-only) execution mode.",
      "- Inspect the codebase, run read-only diagnostics, and produce a concrete, actionable implementation plan.",
      "- Do NOT edit files, write patches, or execute mutating commands in this turn.",
      "- When ready, clearly summarize the proposed steps so the user can approve and trigger Execute Plan.",
      "</ollie_mode_policy>",
    ].join("\n"),
  };
}

/**
 * 提取本轮所有挂载附件所在的去重父目录路径，供 Claude Code / DSH 通过 `--add-dir` 授予文件读取权限。
 */
export function collectAttachmentDirs(attachments: AgentTurnInput["attachments"]): string[] {
  if (!attachments || attachments.length === 0) return [];
  const dirs = new Set<string>();
  for (const att of attachments) {
    const dir = dirname(att.mountedPath);
    if (dir && dir !== ".") {
      dirs.add(dir);
    }
  }
  return [...dirs];
}
