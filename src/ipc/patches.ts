import type { DiffFileEntry } from "./types.ts";

// Never identify an edit by path or by a truncated patch. A newer Git helper
// returns both blob IDs and modes. For older helpers, scope marks to the tree.
export function reviewKey(file: DiffFileEntry, base: string, head: string) {
  return JSON.stringify([file.oldPath, file.status, file.reviewKey ?? [base, head]]);
}

interface Selection {
  file: DiffFileEntry;
  show: (patch: string) => void;
  fail: (error: unknown) => void;
}

// One loader per immutable summary. Keep at most 8 × 128 KiB of Git output
// and one IPC in flight. While Git is busy, only the latest selection matters.
export function createPatchLoader(load: (file: DiffFileEntry) => Promise<string>) {
  const cache = new Map<DiffFileEntry, string>();
  let selected: Selection | null = null;
  let busy = false;
  let capacity = 8;

  function trim() {
    while (cache.size > capacity) cache.delete(cache.keys().next().value!);
  }

  function cached(file: DiffFileEntry) {
    const hit = cache.get(file);
    if (hit !== undefined) {
      cache.delete(file);
      cache.set(file, hit);
    }
    return hit;
  }

  async function pump(file: DiffFileEntry) {
    const hit = cached(file);
    if (hit !== undefined) {
      if (selected?.file === file) {
        const { show } = selected;
        selected = null;
        show(hit);
      }
      return;
    }
    if (busy) return;
    busy = true;
    try {
      const text = await load(file);
      cache.set(file, text);
      trim();
      if (selected?.file === file) selected.show(text);
    } catch (error) {
      if (selected?.file === file) selected.fail(error);
    } finally {
      busy = false;
      if (selected?.file === file) selected = null;
      if (selected) void pump(selected.file);
    }
  }

  function select(selection: Selection) {
    selected = selection;
    void pump(selection.file);
    return () => {
      if (selected === selection) selected = null;
    };
  }
  select.cached = cached;
  select.peek = (file: DiffFileEntry) => cache.get(file);
  select.setCapacity = (files: number) => {
    capacity = Math.max(0, Math.min(8, files));
    trim();
  };
  select.preload = (file: DiffFileEntry) => {
    if (!busy && capacity && !file.patch && !cache.has(file)) void pump(file);
  };
  return select;
}

export interface ParsedDiffRow {
  type: "hunk" | "add" | "del" | "ctx" | "meta";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

// A virtualized table cannot use the currently mounted cells to determine
// horizontal scroll range. Reserve the longest line across the whole patch.
function columns(text: string) {
  if (!/[\t\u1100-\uffff]/.test(text)) return text.length;
  let width = 0;
  for (const ch of text) {
    if (ch === "\t") width += 4 - width % 4;
    else width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7af\uf900-\ufaff\uff01-\uff60]/.test(ch)
      ? 2 : ch.length;
  }
  return width;
}

export function parseUnifiedPatch(patch: string) {
  const rows: ParsedDiffRow[] = [];
  let oldNum = 0;
  let newNum = 0;
  let width = 0;
  let inHunk = false;
  for (const text of patch.split("\n")) {
    width = Math.max(width, columns(text));
    if (text.startsWith("diff --git ")) inHunk = false;
    if (text.startsWith("@@")) {
      const m = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
      if (m) {
        oldNum = Number(m[1]);
        newNum = Number(m[2]);
        inHunk = true;
      }
      rows.push({ type: "hunk", oldLine: null, newLine: null, text });
    } else if (!inHunk || !/^[+\- ]/.test(text)) {
      rows.push({ type: "meta", oldLine: null, newLine: null, text });
    } else if (text.startsWith("+")) {
      rows.push({ type: "add", oldLine: null, newLine: newNum++, text });
    } else if (text.startsWith("-")) {
      rows.push({ type: "del", oldLine: oldNum++, newLine: null, text });
    } else {
      rows.push({ type: "ctx", oldLine: oldNum++, newLine: newNum++, text });
    }
  }
  return { rows, width };
}

// Fixed 20px lines. Recycle a viewport plus a small guard band rather than
// allocating a new set of table cells for every line crossed while scrolling.
export const ROW_HEIGHT = 20;
export function patchWindow(count: number, scroll: number, height: number) {
  const size = Math.min(count, Math.ceil(height / ROW_HEIGHT) + 16);
  const first = Math.max(0, Math.min(count - size, Math.floor(scroll / ROW_HEIGHT / 8) * 8 - 4));
  return { first, end: first + size };
}

export interface DiffSegment {
  text: string;
  emphasized: boolean;
}

function diffPairSegments(oldText: string, newText: string): [DiffSegment[], DiffSegment[]] {
  if (oldText === newText) {
    return [[{ text: oldText, emphasized: false }], [{ text: newText, emphasized: false }]];
  }
  const minLen = Math.min(oldText.length, newText.length);
  let prefix = 0;
  while (prefix < minLen && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldText.charCodeAt(oldText.length - 1 - suffix) ===
      newText.charCodeAt(newText.length - 1 - suffix)
  ) {
    suffix++;
  }
  // Skip highlighting if the two lines share almost nothing (completely rewritten line)
  if (prefix + suffix < Math.min(4, Math.floor(minLen * 0.2))) {
    return [
      [{ text: oldText, emphasized: false }],
      [{ text: newText, emphasized: false }],
    ];
  }
  const build = (str: string): DiffSegment[] => {
    const segs: DiffSegment[] = [];
    if (prefix > 0) segs.push({ text: str.slice(0, prefix), emphasized: false });
    const midEnd = str.length - suffix;
    if (midEnd > prefix) segs.push({ text: str.slice(prefix, midEnd), emphasized: true });
    if (suffix > 0) segs.push({ text: str.slice(midEnd), emphasized: false });
    return segs;
  };
  return [build(oldText), build(newText)];
}

/**
 * Compute intraline emphasis segments for paired deletion/addition blocks.
 * Operates on the body text (without the leading '+'/'-' marker).
 */
export function computeIntralineMap(rows: ParsedDiffRow[]): Map<number, DiffSegment[]> {
  const map = new Map<number, DiffSegment[]>();
  let i = 0;
  while (i < rows.length) {
    if (rows[i]!.type !== "del") {
      i++;
      continue;
    }
    const delStart = i;
    while (i < rows.length && rows[i]!.type === "del") i++;
    const addStart = i;
    while (i < rows.length && rows[i]!.type === "add") i++;
    const delCount = addStart - delStart;
    const addCount = i - addStart;
    const pairs = Math.min(delCount, addCount);
    if (pairs > 0 && pairs <= 64) {
      for (let p = 0; p < pairs; p++) {
        const delIdx = delStart + p;
        const addIdx = addStart + p;
        const delBody = rows[delIdx]!.text.slice(1);
        const addBody = rows[addIdx]!.text.slice(1);
        const [delSegs, addSegs] = diffPairSegments(delBody, addBody);
        map.set(delIdx, delSegs);
        map.set(addIdx, addSegs);
      }
    }
  }
  return map;
}

export type FoldedDiffRow =
  | { kind: "row"; row: ParsedDiffRow; idx: number }
  | { kind: "gap"; gapId: number; startIdx: number; endIdx: number; count: number };

/**
 * Collapse long contiguous runs (> 2 * contextRadius + 2) of unchanged `ctx` rows
 * into single expandable gap markers while preserving original row indices.
 */
export function foldContextRows(
  rows: ParsedDiffRow[],
  expandedGapIds: ReadonlySet<number>,
  contextRadius = 3
): FoldedDiffRow[] {
  const radius = Math.max(0, Math.floor(contextRadius));
  const minRunToFold = 2 * radius + 2;
  const out: FoldedDiffRow[] = [];
  let nextGapId = 0;
  let i = 0;

  while (i < rows.length) {
    const row = rows[i]!;
    if (row.type !== "ctx") {
      out.push({ kind: "row", row, idx: i });
      i++;
      continue;
    }

    const runStart = i;
    while (i < rows.length && rows[i]!.type === "ctx") i++;
    const runEnd = i;
    const runLen = runEnd - runStart;

    if (runLen <= minRunToFold) {
      for (let j = runStart; j < runEnd; j++) {
        out.push({ kind: "row", row: rows[j]!, idx: j });
      }
      continue;
    }

    const gapId = nextGapId++;
    const startIdx = runStart + radius;
    const endIdx = runEnd - radius;
    const count = endIdx - startIdx;

    for (let j = runStart; j < startIdx; j++) {
      out.push({ kind: "row", row: rows[j]!, idx: j });
    }

    if (expandedGapIds.has(gapId)) {
      for (let j = startIdx; j < endIdx; j++) {
        out.push({ kind: "row", row: rows[j]!, idx: j });
      }
    } else {
      out.push({ kind: "gap", gapId, startIdx, endIdx, count });
    }

    for (let j = endIdx; j < runEnd; j++) {
      out.push({ kind: "row", row: rows[j]!, idx: j });
    }
  }

  return out;
}

export interface SplitDiffRow {
  kind: "hunk" | "meta" | "pair" | "gap";
  text?: string;
  left?: { row: ParsedDiffRow; idx: number };
  right?: { row: ParsedDiffRow; idx: number };
  gapId?: number;
  startIdx?: number;
  endIdx?: number;
  count?: number;
}

export function buildFoldedSplitDiffRows(folded: FoldedDiffRow[]): SplitDiffRow[] {
  const out: SplitDiffRow[] = [];
  let i = 0;
  while (i < folded.length) {
    const item = folded[i]!;
    if (item.kind === "gap") {
      out.push({
        kind: "gap",
        gapId: item.gapId,
        startIdx: item.startIdx,
        endIdx: item.endIdx,
        count: item.count,
      });
      i++;
      continue;
    }
    const { row, idx } = item;
    if (row.type === "hunk" || row.type === "meta") {
      out.push({ kind: row.type, text: row.text });
      i++;
    } else if (row.type === "ctx") {
      out.push({ kind: "pair", left: { row, idx }, right: { row, idx } });
      i++;
    } else if (row.type === "del") {
      const dels: { row: ParsedDiffRow; idx: number }[] = [];
      while (i < folded.length) {
        const cur = folded[i]!;
        if (cur.kind !== "row" || cur.row.type !== "del") break;
        dels.push({ row: cur.row, idx: cur.idx });
        i++;
      }
      const adds: { row: ParsedDiffRow; idx: number }[] = [];
      while (i < folded.length) {
        const cur = folded[i]!;
        if (cur.kind !== "row" || cur.row.type !== "add") break;
        adds.push({ row: cur.row, idx: cur.idx });
        i++;
      }
      const total = Math.max(dels.length, adds.length);
      for (let k = 0; k < total; k++) {
        out.push({
          kind: "pair",
          left: k < dels.length ? dels[k] : undefined,
          right: k < adds.length ? adds[k] : undefined,
        });
      }
    } else {
      // Standalone add line
      out.push({ kind: "pair", right: { row, idx } });
      i++;
    }
  }
  return out;
}

export function buildSplitDiffRows(rows: ParsedDiffRow[]): SplitDiffRow[] {
  return buildFoldedSplitDiffRows(rows.map((row, idx) => ({ kind: "row", row, idx })));
}

export interface DiffTreeDirNode {
  kind: "dir";
  name: string;
  path: string;
  children: DiffTreeNode[];
  fileCount: number;
  additions: number;
  deletions: number;
}

export interface DiffTreeFileNode {
  kind: "file";
  name: string;
  path: string;
  file: DiffFileEntry;
}

export type DiffTreeNode = DiffTreeDirNode | DiffTreeFileNode;

interface MutableDirNode {
  name: string;
  path: string;
  dirs: Map<string, MutableDirNode>;
  files: DiffTreeFileNode[];
}

function compareNames(a: string, b: string): number {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  if (al < bl) return -1;
  if (al > bl) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function finalizeDirNode(dir: MutableDirNode): DiffTreeDirNode {
  const childDirs = Array.from(dir.dirs.values())
    .map(finalizeDirNode)
    .sort((a, b) => compareNames(a.name, b.name));
  const childFiles = [...dir.files].sort((a, b) => compareNames(a.name, b.name));
  const children: DiffTreeNode[] = [...childDirs, ...childFiles];

  if (children.length === 1 && children[0]!.kind === "dir") {
    const only = children[0]!;
    return {
      kind: "dir",
      name: `${dir.name}/${only.name}`,
      path: only.path,
      children: only.children,
      fileCount: only.fileCount,
      additions: only.additions,
      deletions: only.deletions,
    };
  }

  let fileCount = 0;
  let additions = 0;
  let deletions = 0;
  for (const child of children) {
    if (child.kind === "dir") {
      fileCount += child.fileCount;
      additions += child.additions;
      deletions += child.deletions;
    } else {
      fileCount += 1;
      additions += child.file.additions;
      deletions += child.file.deletions;
    }
  }

  return {
    kind: "dir",
    name: dir.name,
    path: dir.path,
    children,
    fileCount,
    additions,
    deletions,
  };
}

/**
 * Build a sorted, collapsible directory tree from changed diff files,
 * compacting single-child directory chains (e.g. `crates/ollie-engine/src`).
 */
export function buildDiffFileTree(files: DiffFileEntry[]): DiffTreeNode[] {
  const root: MutableDirNode = {
    name: "",
    path: "",
    dirs: new Map(),
    files: [],
  };

  for (const file of files) {
    const normalized = file.path.replace(/\\/g, "/");
    const rawSegs = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
    const segs = rawSegs.length > 0 ? rawSegs : [file.path];
    const fileName = segs[segs.length - 1]!;
    let cursor = root;

    for (let d = 0; d < segs.length - 1; d++) {
      const seg = segs[d]!;
      let next = cursor.dirs.get(seg);
      if (!next) {
        const nextPath = cursor.path ? `${cursor.path}/${seg}` : seg;
        next = { name: seg, path: nextPath, dirs: new Map(), files: [] };
        cursor.dirs.set(seg, next);
      }
      cursor = next;
    }

    cursor.files.push({
      kind: "file",
      name: fileName,
      path: file.path,
      file,
    });
  }

  const topDirs = Array.from(root.dirs.values())
    .map(finalizeDirNode)
    .sort((a, b) => compareNames(a.name, b.name));
  const topFiles = [...root.files].sort((a, b) => compareNames(a.name, b.name));
  return [...topDirs, ...topFiles];
}

export type FlatDiffTreeRow =
  | { kind: "dir"; node: DiffTreeDirNode; depth: number; collapsed: boolean }
  | { kind: "file"; node: DiffTreeFileNode; depth: number };

export function flattenDiffFileTree(
  nodes: DiffTreeNode[],
  collapsedDirs: ReadonlySet<string>
): FlatDiffTreeRow[] {
  const out: FlatDiffTreeRow[] = [];
  const walk = (list: DiffTreeNode[], depth: number) => {
    for (const node of list) {
      if (node.kind === "dir") {
        const collapsed = collapsedDirs.has(node.path);
        out.push({ kind: "dir", node, depth, collapsed });
        if (!collapsed) {
          walk(node.children, depth + 1);
        }
      } else {
        out.push({ kind: "file", node, depth });
      }
    }
  };
  walk(nodes, 0);
  return out;
}
