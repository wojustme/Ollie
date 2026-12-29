import type { DiffTreeNode, FoldedDiffRow, ParsedDiffRow, SplitDiffRow } from "../ipc/patches";
import type { DiffFileEntry } from "../ipc/types";

export interface InlineReviewComment {
  id: string;
  path: string;
  line: number;
  text: string;
}

export function formatReviewCommentsPrompt(
  comments: readonly InlineReviewComment[],
  locale: string
): string {
  if (comments.length === 0) return "";
  const zh = locale === "zh-CN";
  const header = zh
    ? `请处理以下 ${comments.length} 条代码审阅批注：`
    : `Please address the following ${comments.length} code review comment(s):`;
  const lines = comments.map(
    (c, idx) => `${idx + 1}. \`${c.path}:L${c.line}\` — ${c.text.trim()}`
  );
  return `${header}\n${lines.join("\n")}`;
}

function normalizeWhitespaceForDiff(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Fold adjacent del/add blocks whose only differences are whitespace into neutral context lines
 * so reviewers can focus on semantic edits when "Ignore whitespace" is enabled.
 */
export function ignoreWhitespaceRows(rows: readonly ParsedDiffRow[]): ParsedDiffRow[] {
  const out: ParsedDiffRow[] = [];
  let i = 0;
  while (i < rows.length) {
    if (rows[i]!.type !== "del") {
      out.push(rows[i]!);
      i += 1;
      continue;
    }
    const delStart = i;
    while (i < rows.length && rows[i]!.type === "del") i += 1;
    const addStart = i;
    while (i < rows.length && rows[i]!.type === "add") i += 1;
    const dels = rows.slice(delStart, addStart);
    const adds = rows.slice(addStart, i);
    if (
      dels.length === adds.length &&
      dels.every(
        (d, idx) =>
          normalizeWhitespaceForDiff(d.text) === normalizeWhitespaceForDiff(adds[idx]!.text)
      )
    ) {
      for (let k = 0; k < adds.length; k += 1) {
        out.push({
          ...adds[k]!,
          type: "ctx",
          oldLine: dels[k]!.oldLine,
          newLine: adds[k]!.newLine,
        });
      }
    } else {
      out.push(...dels, ...adds);
    }
  }
  return out;
}

export interface DirectoryProgress {
  reviewed: number;
  total: number;
}

// Count every sibling in the original tree. Search results can hide unreviewed
// files or compress paths, so they cannot determine completion.
export function directoryProgress(tree: DiffTreeNode[], reviewed: ReadonlySet<string>) {
  const progress = new Map<string, DirectoryProgress>();
  function count(node: DiffTreeNode): number {
    if (node.kind === "file") return reviewed.has(node.path) ? 1 : 0;
    let done = 0;
    for (const child of node.children) done += count(child);
    progress.set(node.path, { reviewed: done, total: node.fileCount });
    return done;
  }
  for (const node of tree) count(node);
  return progress;
}

export function filterDiffFiles(
  files: DiffFileEntry[],
  query: string,
  reviewed: ReadonlySet<string>,
  unreviewedOnly: boolean
) {
  const needle = query.trim().toLowerCase();
  if (!needle && !unreviewedOnly) return files;
  return files.filter((file) =>
    !(unreviewedOnly && reviewed.has(file.path)) &&
    (!needle || file.path.toLowerCase().includes(needle) || file.oldPath?.toLowerCase().includes(needle))
  );
}

export function adjacentFile(files: DiffFileEntry[], selected: string | null, direction: 1 | -1) {
  if (files.length === 0) return null;
  const index = files.findIndex((file) => file.path === selected);
  const start = index >= 0 ? index : direction === 1 ? -1 : 0;
  return files[(start + direction + files.length) % files.length] ?? null;
}

// Retain the same path labels as the original tree even if filtering would
// otherwise collapse an entire chain of ancestors into one result.
export function visibleDiffTree(tree: DiffTreeNode[], visible: ReadonlySet<DiffFileEntry>): DiffTreeNode[] {
  const nodes: DiffTreeNode[] = [];
  for (const node of tree) {
    if (node.kind === "file") {
      if (visible.has(node.file)) nodes.push(node);
    } else {
      const children = visibleDiffTree(node.children, visible);
      if (children.length) nodes.push({ ...node, children });
    }
  }
  return nodes;
}

type DisplayRow = FoldedDiffRow | SplitDiffRow;

// Anchor to a source row rather than a display index. A replacement appears
// as two rows in a unified patch and as one row in a split patch.
export function remapPatchRow(previous: DisplayRow[], next: DisplayRow[], top: number) {
  if (top <= 0 || !next.length) return 0;
  for (let index = top; index < previous.length; index++) {
    const item = previous[index]!;
    const source = item.kind === "row" ? item.idx
      : item.kind === "gap" ? item.startIdx : item.right?.idx ?? item.left?.idx;
    if (source === undefined) continue; // Split hunk headers lack a source index.
    const found = next.findIndex((row) => {
      if (row.kind === "row") return row.idx === source;
      if (row.kind === "gap") return row.startIdx != null && row.endIdx != null &&
        source >= row.startIdx && source < row.endIdx;
      return row.left?.idx === source || row.right?.idx === source;
    });
    if (found >= 0) return Math.max(0, found - (index - top));
  }
  return Math.min(top, next.length - 1);
}
