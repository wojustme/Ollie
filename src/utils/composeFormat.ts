export type ComposeFormat = "bold" | "italic" | "code" | "list";

function toggleList(text: string, start: number, end: number) {
  const first = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
  // A selection ending at column zero doesn't include the next line.
  const next = text.indexOf("\n", end > start ? end - 1 : end);
  const stop = next === -1 ? text.length : next;
  const lines = text.slice(first, stop).split("\n");
  const bullet = /^[ \t]*[-+*][ \t]/;
  const remove = lines.every((line) => bullet.test(line));
  let offset = first;
  let from = start;
  let to = end;
  const body = lines.map((line) => {
    const indent = line.length - line.trimStart().length;
    const at = offset + indent;
    offset += line.length + 1;
    if (remove) {
      from -= Math.max(0, Math.min(2, start - at));
      to -= Math.max(0, Math.min(2, end - at));
      return line.slice(0, indent) + line.slice(indent + 2);
    }
    if (bullet.test(line)) return line;
    if (start >= at) from += 2;
    if (end >= at) to += 2;
    return line.slice(0, indent) + "- " + line.slice(indent);
  }).join("\n");
  return { text: text.slice(0, first) + body + text.slice(stop), start: from, end: to };
}

// Indices use the textarea's UTF-16 offsets. Keep the original content selected
// so typing replaces it and a second click removes the surrounding markers.
export function formatSelection(text: string, start: number, end: number, format: ComposeFormat) {
  if (format === "list") return toggleList(text, start, end);
  const selected = text.slice(start, end);
  let mark = format === "bold" ? "**" : "*";
  let pad = "";
  if (format === "code") {
    let width = 1;
    for (const run of selected.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
    mark = "`".repeat(width);
    if (selected.startsWith("`") || selected.endsWith("`")) pad = " ";
  } else if (selected.trim()) {
    start += selected.length - selected.trimStart().length;
    end -= selected.length - selected.trimEnd().length;
  }

  const before = text.slice(0, start);
  const after = text.slice(end);
  const open = mark + pad;
  const close = pad + mark;
  const boldOnly = format === "italic" && before.endsWith("**") && !before.endsWith("***");
  if (!boldOnly && before.endsWith(open) && after.startsWith(close)) {
    const unwrapped = before.slice(0, -open.length) + text.slice(start, end) + after.slice(close.length);
    return { text: unwrapped, start: start - open.length, end: end - open.length };
  }
  return {
    text: before + open + text.slice(start, end) + close + after,
    start: start + open.length,
    end: end + open.length,
  };
}

export interface DetectedMention {
  query: string;
  startIndex: number;
  endIndex: number;
}

/**
 * Detect an active `@query` mention at `caretOffset` (anywhere in the prompt),
 * falling back to the end of `text` when caret position is unavailable.
 */
export function detectMentionAtCaret(
  text: string,
  caretOffset?: number | null
): DetectedMention | null {
  const end =
    caretOffset != null && caretOffset >= 0 && caretOffset <= text.length
      ? caretOffset
      : text.length;
  const slice = text.slice(0, end);
  const m = /(?:^|[\s(])@([^\s@`]{0,64})$/.exec(slice);
  if (!m) return null;
  const query = m[1] ?? "";
  const startIndex = end - query.length - 1;
  return startIndex >= 0 && text[startIndex] === "@"
    ? { query, startIndex, endIndex: end }
    : null;
}

/**
 * Splice a mention replacement at `[startIndex, endIndex]` while preserving any trailing text.
 */
export function spliceMention(
  text: string,
  mention: Pick<DetectedMention, "startIndex" | "endIndex">,
  insertion: string
): string {
  const before = text.slice(0, mention.startIndex);
  const after = text.slice(mention.endIndex);
  const needsSpace = after.length === 0 || !/^\s/.test(after);
  return `${before}${insertion}${needsSpace ? " " : ""}${after}`;
}
