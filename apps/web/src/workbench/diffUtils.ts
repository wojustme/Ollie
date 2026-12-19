/**
 * Git Diff 解析、并排分栏对齐、轻量代码语法着色与引用片段生成工具（`diffUtils.ts`）。
 *
 * 零外部依赖，既服务 `GitDiffPane` 的统一/分栏双视图渲染，也可在 Node 单测中直接验证。
 */

export type DiffLineType = "meta" | "hunk" | "context" | "add" | "del";

export interface ParsedDiffLine {
  index: number;
  type: DiffLineType;
  oldLine: number | null;
  newLine: number | null;
  /** 去掉行首 `+` / `-` / ` ` 差异前缀后的代码正文（meta / hunk 保持原样）。 */
  content: string;
  raw: string;
}

export interface SplitDiffCell {
  type: "context" | "add" | "del" | "empty";
  lineNumber: number | null;
  content: string;
  raw: string;
}

export type SplitDiffRow =
  | {
      kind: "hunk";
      raw: string;
      index: number;
    }
  | {
      kind: "meta";
      raw: string;
      index: number;
    }
  | {
      kind: "pair";
      index: number;
      left: SplitDiffCell;
      right: SplitDiffCell;
    };

export type CodeTokenKind =
  | "plain"
  | "keyword"
  | "string"
  | "comment"
  | "number"
  | "type"
  | "punctuation";

export interface CodeToken {
  kind: CodeTokenKind;
  text: string;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

/**
 * 将统一格式（Unified）Git Patch 解析为带新旧行号的结构化行数组。
 */
export function parseUnifiedPatch(patch: string): ParsedDiffLine[] {
  if (!patch) return [];
  const rawLines = patch.split("\n");
  // 移除末尾因 trailing newline 产生的单个空元素
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const parsed: ParsedDiffLine[] = [];
  let oldNum = 0;
  let newNum = 0;
  let inHunk = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i] ?? "";
    const hunkMatch = HUNK_HEADER_RE.exec(raw);
    if (hunkMatch) {
      oldNum = Number.parseInt(hunkMatch[1] ?? "0", 10);
      newNum = Number.parseInt(hunkMatch[2] ?? "0", 10);
      inHunk = true;
      parsed.push({
        index: i,
        type: "hunk",
        oldLine: null,
        newLine: null,
        content: raw,
        raw,
      });
      continue;
    }

    if (
      !inHunk ||
      raw.startsWith("diff --git") ||
      raw.startsWith("index ") ||
      raw.startsWith("--- ") ||
      raw.startsWith("+++ ") ||
      raw.startsWith("new file mode") ||
      raw.startsWith("deleted file mode") ||
      raw.startsWith("rename from ") ||
      raw.startsWith("rename to ") ||
      raw.startsWith("\\ No newline")
    ) {
      parsed.push({
        index: i,
        type: "meta",
        oldLine: null,
        newLine: null,
        content: raw,
        raw,
      });
      continue;
    }

    if (raw.startsWith("+")) {
      parsed.push({
        index: i,
        type: "add",
        oldLine: null,
        newLine: newNum,
        content: raw.slice(1),
        raw,
      });
      newNum += 1;
    } else if (raw.startsWith("-")) {
      parsed.push({
        index: i,
        type: "del",
        oldLine: oldNum,
        newLine: null,
        content: raw.slice(1),
        raw,
      });
      oldNum += 1;
    } else {
      parsed.push({
        index: i,
        type: "context",
        oldLine: oldNum,
        newLine: newNum,
        content: raw.startsWith(" ") ? raw.slice(1) : raw,
        raw,
      });
      oldNum += 1;
      newNum += 1;
    }
  }

  return parsed;
}

const EMPTY_CELL: SplitDiffCell = {
  type: "empty",
  lineNumber: null,
  content: "",
  raw: "",
};

/**
 * 将解析后的统一差异行转换为并排（Split Side-by-Side）审阅行数组：
 * 连续的删除块与紧随其后的新增块按索引逐行配对，不齐部分自动补空单元格。
 */
export function buildSplitDiffRows(lines: readonly ParsedDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.type === "hunk") {
      rows.push({ kind: "hunk", raw: line.raw, index: line.index });
      i += 1;
      continue;
    }
    if (line.type === "meta") {
      rows.push({ kind: "meta", raw: line.raw, index: line.index });
      i += 1;
      continue;
    }
    if (line.type === "context") {
      rows.push({
        kind: "pair",
        index: line.index,
        left: {
          type: "context",
          lineNumber: line.oldLine,
          content: line.content,
          raw: line.raw,
        },
        right: {
          type: "context",
          lineNumber: line.newLine,
          content: line.content,
          raw: line.raw,
        },
      });
      i += 1;
      continue;
    }

    // 收集连续删除与新增块，逐行配对展示
    const dels: ParsedDiffLine[] = [];
    const adds: ParsedDiffLine[] = [];
    const startIndex = line.index;

    while (i < lines.length && lines[i]!.type === "del") {
      dels.push(lines[i]!);
      i += 1;
    }
    while (i < lines.length && lines[i]!.type === "add") {
      adds.push(lines[i]!);
      i += 1;
    }

    const pairCount = Math.max(dels.length, adds.length);
    for (let k = 0; k < pairCount; k += 1) {
      const delLine = dels[k];
      const addLine = adds[k];
      rows.push({
        kind: "pair",
        index: startIndex + k,
        left: delLine
          ? {
              type: "del",
              lineNumber: delLine.oldLine,
              content: delLine.content,
              raw: delLine.raw,
            }
          : EMPTY_CELL,
        right: addLine
          ? {
              type: "add",
              lineNumber: addLine.newLine,
              content: addLine.content,
              raw: addLine.raw,
            }
          : EMPTY_CELL,
      });
    }
  }

  return rows;
}

const CODE_KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "def",
  "default",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "fn",
  "for",
  "from",
  "function",
  "if",
  "impl",
  "import",
  "in",
  "interface",
  "let",
  "match",
  "mut",
  "new",
  "null",
  "package",
  "private",
  "pub",
  "public",
  "readonly",
  "return",
  "static",
  "struct",
  "switch",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "use",
  "var",
  "void",
  "while",
]);

const TOKEN_RE =
  /(\/\/.*$|#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Z][A-Za-z0-9_]*\b|\b[a-z_][A-Za-z0-9_]*\b|[{}()[\].,:;?+\-*/=<>!&|]+)/gm;

/**
 * 面向多语言（TS/JS/Rust/Python/Go/JSON）的轻量词法高亮器，
 * 避免引入重型语法包影响首屏与离线桌面包体积。
 */
export function tokenizeCodeLine(line: string): CodeToken[] {
  if (!line) return [];
  const tokens: CodeToken[] = [];
  let cursor = 0;
  TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = TOKEN_RE.exec(line)) !== null) {
    if (match.index > cursor) {
      tokens.push({ kind: "plain", text: line.slice(cursor, match.index) });
    }
    const text = match[0];
    let kind: CodeTokenKind = "plain";
    if (text.startsWith("//") || text.startsWith("#")) {
      kind = "comment";
    } else if (
      text.startsWith('"') ||
      text.startsWith("'") ||
      text.startsWith("`")
    ) {
      kind = "string";
    } else if (/^\d/.test(text)) {
      kind = "number";
    } else if (/^[A-Z]/.test(text)) {
      kind = "type";
    } else if (CODE_KEYWORDS.has(text)) {
      kind = "keyword";
    } else if (/^[{}()[\].,:;?+\-*/=<>!&|]+$/.test(text)) {
      kind = "punctuation";
    }
    tokens.push({ kind, text });
    cursor = match.index + text.length;
  }

  if (cursor < line.length) {
    tokens.push({ kind: "plain", text: line.slice(cursor) });
  }
  return tokens;
}

/**
 * 将选中的 Diff 行构造为可插入 Composer 输入框的 Markdown 引用代码块。
 */
export function buildDiffLineQuote(
  filePath: string,
  lineNumber: number | null,
  content: string,
): string {
  const loc = lineNumber !== null ? `${filePath}:${lineNumber}` : filePath;
  const trimmed = content.trimEnd();
  return `Regarding \`${loc}\`:\n\`\`\`\n${trimmed}\n\`\`\`\n`;
}

/** 根据文件扩展名返回单字母状态标签，用于侧边文件树展示。 */
export function formatDiffStatusShort(
  status: "added" | "modified" | "deleted" | "renamed",
): string {
  switch (status) {
    case "added":
      return "A";
    case "modified":
      return "M";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
  }
}
