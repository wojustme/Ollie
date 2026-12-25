import type { DiffFileEntry } from "./types";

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
