/**
 * @fileoverview L0 确定性温区折叠器与跨 Agent 工具足迹格式化器（零 LLM 成本、纯函数）。
 *
 * 架构定位（参见 `docs/03-workspace-and-context-engine.md` 第 2.2 与 3.1 节）：
 * - 在双模上下文引擎进入 Mode B（平台三温区回放）时，用于压缩“温区（Warm Zone）”中冗长的
 *   围栏代码块、超长 Markdown 表格及已被后续成功轮次覆盖的失败轮次，并提炼每轮文件读写与命令执行微摘要，
 *   避免异构 CLI Agent 切换时发生“代码探索失忆”。
 * - 严格保持 100% 纯函数与零外部 I/O，执行耗时在微秒级。
 */

import type { TurnArtifactFootprint, TurnRecord } from "@ollie/contracts";

/**
 * 粗略估算文本 Token 数（按英文/代码混合平均约 4 字符 ≈ 1 Token），
 * 用于 90% 同步保护水位、60% 异步预热水位判断与 `savedTokens` 估算，无需引入分词器依赖。
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * 对超长单段文本执行首尾保留裁剪（Head/Tail Truncation），用于 90% 同步保护水位。
 *
 * 当文本长度超过 `maxChars` 时，保留前半段与后半段原文，并在中间插入清晰的裁剪标记；
 * 若预算极小不足以容纳完整标记，则优雅退化为前缀截断。
 */
export function truncateTextHeadTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const markerPrefix = "\n... [Sync watermark truncated ";
  const markerSuffix = " chars] ...\n";
  const maxDigits = String(text.length).length;
  const reservedForMarker = markerPrefix.length + markerSuffix.length + maxDigits;

  if (maxChars <= reservedForMarker + 16) {
    const keep = Math.max(0, maxChars - 1);
    return keep > 0 ? `${text.slice(0, keep)}…` : "";
  }

  const available = maxChars - reservedForMarker;
  const headChars = Math.ceil(available / 2);
  const tailChars = Math.floor(available / 2);
  const omitted = text.length - headChars - tailChars;
  if (omitted <= 0) return text;

  const head = text.slice(0, headChars);
  const tail = tailChars > 0 ? text.slice(text.length - tailChars) : "";
  return `${head}${markerPrefix}${omitted}${markerSuffix}${tail}`;
}

/** 判断某行是否为 GFM / Markdown 表格对齐分隔行（如 `| --- | :---: | ---: |` 或 `--- | ---`）。 */
function isMarkdownTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells = inner.split("|");
  if (cells.length === 0) return false;
  return cells.every((cell) => /^\s*:?-{1,}:?\s*$/.test(cell));
}

/** 判断某行是否为 Markdown 表格表头行候选（包含 `|`、非空、非围栏且自身不是分隔行）。 */
function isMarkdownTableHeader(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes("|") || /^```/.test(trimmed)) return false;
  return !isMarkdownTableSeparator(line);
}

/** 判断某行是否为紧跟在表格分隔行后的表格数据行。 */
function isMarkdownTableRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || /^```/.test(trimmed)) return false;
  return trimmed.includes("|");
}

/**
 * L0 确定性温区内容折叠器（零 LLM 成本）：
 *
 * 1. **围栏代码块折叠**：
 *    - 扫描以 ` ``` ` 起止的围栏代码块；
 *    - 若代码块主体超过 `maxLines`（默认 24 行），保留前 `headLines`（默认 12 行）与
 *      后 `tailLines`（默认 8 行），中间插入 `// ... [L0 folded N lines] ...`；
 *    - 未闭合围栏在文本末尾自动收口，短代码块原文无损保留。
 * 2. **超长/超宽 Markdown 表格截断**（仅对围栏代码块之外的 Markdown 表格生效）：
 *    - 识别「表头行 + 对齐分隔行 + 连续数据行」构成的管道表格；
 *    - 若数据行超过 `maxTableRows`（默认 5 行），保留表头、分隔行与前 `maxTableRows` 行数据，
 *      其余数据行折叠为 `| ... [L0 folded N table rows] ... |`。
 */
export function foldWarmTurnText(
  markdown: string,
  maxLines = 24,
  headLines = 12,
  tailLines = 8,
  maxTableRows = 5,
): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceHeader = "";
  let fenceBuffer: string[] = [];

  const flushFence = (closingLine?: string) => {
    out.push(fenceHeader);
    const omitted = fenceBuffer.length - headLines - tailLines;
    if (fenceBuffer.length > maxLines && omitted > 0) {
      out.push(...fenceBuffer.slice(0, headLines));
      out.push(`// ... [L0 folded ${omitted} lines] ...`);
      if (tailLines > 0) {
        out.push(...fenceBuffer.slice(-tailLines));
      }
    } else {
      out.push(...fenceBuffer);
    }
    if (closingLine !== undefined) {
      out.push(closingLine);
    }
    fenceBuffer = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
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
      continue;
    }

    // 围栏外部：识别 GFM 管道表格并按 maxTableRows 截断超出数据行
    const nextLine = lines[i + 1];
    if (
      nextLine !== undefined &&
      isMarkdownTableHeader(line) &&
      isMarkdownTableSeparator(nextLine)
    ) {
      const dataRows: string[] = [];
      let j = i + 2;
      while (j < lines.length && isMarkdownTableRow(lines[j]!)) {
        dataRows.push(lines[j]!);
        j += 1;
      }
      out.push(line, nextLine);
      if (dataRows.length > maxTableRows) {
        const keepRows = Math.max(0, maxTableRows);
        const omittedRows = dataRows.length - keepRows;
        out.push(...dataRows.slice(0, keepRows));
        out.push(`| ... [L0 folded ${omittedRows} table rows] ... |`);
      } else {
        out.push(...dataRows);
      }
      i = j - 1;
      continue;
    }

    out.push(line);
  }

  if (inFence) {
    flushFence();
  }
  return out.join("\n");
}

/**
 * 判断某轮是否为「已被后续成功轮次覆盖的失败轮次」。
 *
 * 在温区（Warm Zone）中，若一个 `failed` 轮次之后已存在更高序号的 `completed` 轮次，
 * 说明该失败已被后续重试恢复，可安全折叠为单行错误原因 + 工具足迹。
 */
export function isSupersededFailedTurn(
  turn: TurnRecord,
  laterTurns: readonly TurnRecord[],
): boolean {
  if (turn.state !== "failed") return false;
  return laterTurns.some((later) => later.state === "completed" && later.seq > turn.seq);
}

/**
 * 将已被后续成功轮次覆盖的失败轮次折叠为单行错误原因与工具足迹摘要（不包含完整 Prompt/Answer）。
 */
export function formatSupersededFailedTurn(
  turn: TurnRecord,
  footprint?: TurnArtifactFootprint,
): string {
  const rawReason = turn.failureReason?.replace(/\s+/g, " ").trim();
  const reason = rawReason
    ? rawReason.length > 200
      ? `${rawReason.slice(0, 199)}…`
      : rawReason
    : "unknown error";
  const fpText = footprint ? formatTurnFootprint(footprint) : "";
  const header = `[Turn #${turn.seq} failed (superseded) | agent=${turn.agentId} | error: ${reason}]`;
  return fpText ? `${header} ${fpText}` : header;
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
