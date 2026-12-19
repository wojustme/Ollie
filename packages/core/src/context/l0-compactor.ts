/**
 * @fileoverview L0 确定性温区折叠器与跨 Agent 工具足迹格式化器（零 LLM 成本、纯函数）。
 *
 * 架构定位（参见 `docs/03-workspace-and-context-engine.md` 第 2.2 与 3.1 节）：
 * - 在双模上下文引擎进入 Mode B（平台三温区回放）时，用于压缩“温区（Warm Zone）”中冗长的
 *   围栏代码块，并提炼每轮文件读写与命令执行微摘要，避免异构 CLI Agent 切换时发生“代码探索失忆”。
 * - 严格保持 100% 纯函数与零外部 I/O，执行耗时在微秒级。
 */

import type { TurnArtifactFootprint } from "@ollie/contracts";

/**
 * L0 确定性温区围栏代码块折叠器（零 LLM 成本）。
 *
 * 规则：
 * - 对 Markdown 回答文本按行扫描围栏代码块（以 ` ``` ` 起止）；
 * - 若单个代码块主体超过 `maxLines`（默认 24 行），仅保留前 `headLines`（默认 12 行）与
 *   后 `tailLines`（默认 8 行），中间插入 `// ... [L0 folded N lines] ...` 折叠标记；
 * - 未闭合围栏在文本末尾自动收口，短代码块与普通段落原文无损保留。
 */
export function foldWarmTurnText(markdown: string, maxLines = 24, headLines = 12, tailLines = 8): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceHeader = "";
  let fenceBuffer: string[] = [];

  const flushFence = (closingLine?: string) => {
    out.push(fenceHeader);
    if (fenceBuffer.length > maxLines) {
      const omitted = fenceBuffer.length - headLines - tailLines;
      out.push(...fenceBuffer.slice(0, headLines));
      out.push(`// ... [L0 folded ${omitted} lines] ...`);
      out.push(...fenceBuffer.slice(-tailLines));
    } else {
      out.push(...fenceBuffer);
    }
    if (closingLine !== undefined) {
      out.push(closingLine);
    }
    fenceBuffer = [];
  };

  for (const line of lines) {
    if (!inFence && /^```/.test(line.trimStart())) {
      inFence = true;
      fenceHeader = line;
      fenceBuffer = [];
      continue;
    }
    if (inFence && /^```\s*$/.test(line.trimStart())) {
      flushFence(line);
      inFence = false;
      continue;
    }
    if (inFence) {
      fenceBuffer.push(line);
    } else {
      out.push(line);
    }
  }

  if (inFence) {
    flushFence();
  }
  return out.join("\n");
}

/**
 * 将单轮文件改动、读取轨迹与关键命令格式化为紧凑的确定性单行足迹（`[Footprint] ...`）。
 *
 * 在跨 Agent 接力（例如 Claude Code -> Codex）回放历史时紧随该轮回答注入，
 * 让接力 Agent 无需重复扫描仓库即可直达已修改/已排查的关键路径。
 */
export function formatTurnFootprint(footprint: TurnArtifactFootprint): string {
  const parts: string[] = [];
  if (footprint.filesChanged.length > 0) {
    const changed = footprint.filesChanged
      .map((f) => `${f.path} (+${f.insertions}/-${f.deletions})`)
      .join(", ");
    parts.push(`Modified: ${changed}`);
  }
  if (footprint.filesRead.length > 0) {
    // 上限裁剪至 8 个关键读取文件，防止足迹本身膨胀占用过多上下文窗口
    parts.push(`Inspected: ${footprint.filesRead.slice(0, 8).join(", ")}`);
  }
  if (footprint.commandsRun.length > 0) {
    const cmds = footprint.commandsRun
      .slice(0, 5)
      .map((c) => `\`${c.command}\` (exit ${c.exitCode})`)
      .join(", ");
    parts.push(`Commands: ${cmds}`);
  }
  return parts.length > 0 ? `[Footprint] ${parts.join(" | ")}` : "";
}
