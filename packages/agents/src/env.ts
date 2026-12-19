/**
 * @module @ollie/agents/env
 *
 * 子进程安全环境隔离、BYOS 目录覆写与确定性 Prompt 上下文编译工具。
 *
 * 安全设计（对应 `docs/05-agent-runtime-and-desktop.md` 1.1 & 2 节）：
 * 1. `buildSanitizedAgentEnv()` 严格按 `manifest.envAllowlist` 裁剪宿主机 `process.env`，
 *    从根源阻断飞书/钉钉/企微 `AppSecret` 或跨模型供应商 API Key 泄漏给无关 CLI 子进程；
 * 2. 若本轮命中 BYOS 账号池记录且配置了 `isolatedHomePath`，自动覆写 `accountHomeEnvKeys`
 *    （如 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`DSH_HOME`、`HOME`），实现多订阅账号物理隔离；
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
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const key of manifest.envAllowlist) {
    const val = baseEnv[key];
    if (val !== undefined) {
      sanitized[key] = val;
    }
  }
  // BYOS 多账号隔离：统一将当前 Agent 的配置根目录指向独立账号目录，避免 OAuth 凭据互相覆盖
  if (account?.isolatedHomePath) {
    for (const homeKey of manifest.accountHomeEnvKeys) {
      sanitized[homeKey] = account.isolatedHomePath;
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
