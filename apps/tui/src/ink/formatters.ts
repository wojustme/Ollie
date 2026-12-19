/**
 * @fileoverview Ink TUI 纯终端格式化工具模块。
 *
 * 将守护进程 `ollied` 返回的 Git Hidden Ref 差异视图与流式 Markdown 回答
 * 转换为适合终端彩色逐行渲染的结构化数据，不依赖 Ink/React 运行时，便于单元测试复用。
 */
import type { ThreadDiffView } from "@ollie/contracts";

/**
 * 终端 Diff 视图的单行着色模型。
 */
export interface RenderedDiffLine {
  /** 终端展示文本 */
  readonly text: string;
  /** 语义色调：文件/头部、Hunk 定位、新增行、删除行或上下文行 */
  readonly tone: "header" | "hunk" | "add" | "del" | "context";
}

/**
 * 将 `ollied` 返回的 `ThreadDiffView` 格式化为带色调标记的终端 Diff 行序列。
 *
 * 单个文件补丁最多截取前 80 行，避免超大变更阻塞窄终端视口。
 */
export function formatTerminalDiffLines(diff: ThreadDiffView | null): RenderedDiffLine[] {
  if (!diff || diff.files.length === 0) {
    return [
      {
        text: "No Git Hidden Ref changes captured for this thread yet. Run a turn that edits files and press Tab or /diff.",
        tone: "context",
      },
    ];
  }

  const lines: RenderedDiffLine[] = [
    {
      text: `Diff: ${diff.fromRef || "HEAD"} -> ${diff.toRef || "worktree"} (${diff.files.length} file${diff.files.length === 1 ? "" : "s"})`,
      tone: "header",
    },
  ];

  for (const file of diff.files) {
    lines.push({
      text: `── ${file.path} [${file.status}] (+${file.insertions}/-${file.deletions})`,
      tone: "header",
    });
    const patchLines = file.patch.split("\n").slice(0, 80);
    for (const raw of patchLines) {
      if (raw.startsWith("@@")) {
        lines.push({ text: raw, tone: "hunk" });
      } else if (raw.startsWith("+") && !raw.startsWith("+++")) {
        lines.push({ text: raw, tone: "add" });
      } else if (raw.startsWith("-") && !raw.startsWith("---")) {
        lines.push({ text: raw, tone: "del" });
      } else {
        lines.push({ text: raw, tone: "context" });
      }
    }
  }
  return lines;
}

/**
 * 流式 Markdown 切分后的终端渲染段落。
 */
export interface MarkdownSegment {
  /** 段落类型：普通正文、标题或围栏代码块 */
  readonly kind: "text" | "heading" | "code";
  /** 段落文本内容 */
  readonly content: string;
  /** 围栏代码块声明的语言标识（可选） */
  readonly lang?: string;
}

/**
 * 将流式 Markdown 回答切分为标题、正文与围栏代码块段落，供 Ink 终端视图分层渲染。
 *
 * 兼容流式输出尚未闭合的代码围栏（未闭合尾部仍按 `code` 段落渲染，避免画面抖动）。
 */
export function parseStreamingMarkdownBlocks(markdown: string): MarkdownSegment[] {
  const lines = markdown.split("\n");
  const segments: MarkdownSegment[] = [];
  let inCode = false;
  let codeLang = "";
  let buffer: string[] = [];

  const flushText = () => {
    if (buffer.length > 0) {
      segments.push({ kind: "text", content: buffer.join("\n") });
      buffer = [];
    }
  };

  for (const line of lines) {
    if (!inCode && line.trimStart().startsWith("```")) {
      flushText();
      inCode = true;
      codeLang = line.trimStart().slice(3).trim();
      continue;
    }
    if (inCode && line.trimStart().startsWith("```")) {
      segments.push({
        kind: "code",
        content: buffer.join("\n"),
        ...(codeLang ? { lang: codeLang } : {}),
      });
      buffer = [];
      inCode = false;
      codeLang = "";
      continue;
    }
    if (!inCode && /^#{1,3}\s+/.test(line)) {
      flushText();
      segments.push({ kind: "heading", content: line.replace(/^#{1,3}\s+/, "") });
      continue;
    }
    buffer.push(line);
  }

  // 兜底刷新未消费的缓冲区（兼容流式尚未闭合的 ``` 代码块）
  if (buffer.length > 0) {
    segments.push(
      inCode
        ? { kind: "code", content: buffer.join("\n"), ...(codeLang ? { lang: codeLang } : {}) }
        : { kind: "text", content: buffer.join("\n") },
    );
  }

  return segments;
}
