import { Marked, type Tokens } from "marked";
import { parseWorkspacePathRef } from "./filePaths.ts";
import { escapeHtml, highlightCodeHtml } from "./syntax.ts";

function createConfiguredMarked(copyLabel: string, expandLabel: string) {
  let folded: string[] = [];
  const instance = new Marked({ gfm: true, breaks: true });

  instance.use({
    renderer: {
      codespan(token: Tokens.Codespan) {
        const ref = parseWorkspacePathRef(token.text);
        if (ref) {
          const lineAttr = ref.line ? ` data-file-line="${ref.line}"` : "";
          return `<code class="md-file-ref" data-file-ref="${escapeHtml(ref.path)}"${lineAttr}>${escapeHtml(token.text)}</code>`;
        }
        return `<code>${escapeHtml(token.text)}</code>`;
      },
      code(token: Tokens.Code) {
        const rawLang = (token.lang ?? "").trim() || "text";
        const lang = escapeHtml(rawLang);
        const fold = token.text.length > 8192 || token.text.split("\n", 81).length > 80;
        // Avoid escaping, parsing and laying out the body until expanded.
        // Keep raw text out of HTML attributes, including for the copy button.
        const attr = fold ? ` data-folded="${folded.push(token.text) - 1}" data-lang="${lang}"` : "";
        const body = fold ? "" : highlightCodeHtml(token.text, rawLang);
        const code = `<pre><code class="language-${lang}"${attr}>${body}</code></pre>`;
        return (
          '<div class="md-code-block"><div class="md-code-header">' +
          `<span>${lang}</span>` +
          `<button type="button" class="md-copy-btn" data-copy-code>${escapeHtml(copyLabel)}</button>` +
          "</div>" +
          (fold
            ? `<details><summary>${escapeHtml(expandLabel)}</summary>${code}</details>`
            : code) +
          "</div>"
        );
      },
      link(token: Tokens.Link) {
        const href = token.href ?? "";
        const safeHref = /^https?:\/\/|^mailto:/i.test(href) ? href : "#";
        const inner = this.parser.parseInline(token.tokens);
        return `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noreferrer">${inner}</a>`;
      },
      image(token: Tokens.Image) {
        const href = (token.href ?? "").trim();
        const alt = (token.text ?? "").trim();
        if (/^https?:\/\//i.test(href)) {
          const label = alt || href;
          const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : "";
          return `<a href="${escapeHtml(href)}"${titleAttr} target="_blank" rel="noreferrer">${escapeHtml(label)}</a>`;
        }
        return `<span>${escapeHtml(alt || "[image]")}</span>`;
      },
      html(token: Tokens.HTML | Tokens.Tag) {
        return escapeHtml(token.text);
      },
    },
  });

  return (source: string) => {
    try {
      return { html: instance.parse(source, { async: false }), folded };
    } finally {
      folded = [];
    }
  };
}

const markedByLabel = new Map<string, ReturnType<typeof createConfiguredMarked>>();
type Rendered = { html: string; folded: string[] };
const renderedCache = new Map<string, { result: Rendered; bytes: number }>();
const MAX_CACHE_BYTES = 2 * 1024 * 1024;
let cacheBytes = 0;

export function clearMarkdownCache() {
  renderedCache.clear();
  cacheBytes = 0;
}

export function renderMarkdownCached(
  source: string,
  copyLabel: string,
  expandLabel: string,
  cacheable: boolean
): Rendered {
  if (!source) return { html: "", folded: [] };
  const labels = `${copyLabel}\u0000${expandLabel}`;
  const key = cacheable ? `${labels}\u0000${source}` : "";
  if (cacheable) {
    const hit = renderedCache.get(key);
    if (hit) {
      renderedCache.delete(key);
      renderedCache.set(key, hit);
      return hit.result;
    }
  }

  let parse = markedByLabel.get(labels);
  if (!parse) {
    parse = createConfiguredMarked(copyLabel, expandLabel);
    markedByLabel.set(labels, parse);
  }
  const result = parse(source);
  if (!cacheable) return result;
  const bytes = 2 * (key.length + result.html.length +
    result.folded.reduce((sum, code) => sum + code.length, 0));
  if (bytes <= MAX_CACHE_BYTES) {
    while (cacheBytes + bytes > MAX_CACHE_BYTES || renderedCache.size >= 256) {
      const oldest = renderedCache.entries().next().value;
      if (!oldest) break;
      cacheBytes -= oldest[1].bytes;
      renderedCache.delete(oldest[0]);
    }
    renderedCache.set(key, { result, bytes });
    cacheBytes += bytes;
  }
  return result;
}

export interface MarkdownStream {
  source: string;
  lineStart: number;
  fence: string;
  readonly blocks: readonly string[];
  tail: string;
}

export interface MarkdownStreamOptions {
  /** Caller guarantees monotonic append within the same streaming turn; uses O(1) bounded prefix verification. */
  appendOnly?: boolean;
}

const EXACT_PREFIX_LIMIT = 4096;
const BOUNDARY_SAMPLE_LEN = 64;
const INTERIOR_SAMPLE_LEN = 16;

function isStreamPrefix(
  previous: MarkdownStream,
  source: string,
  appendOnly: boolean
): boolean {
  const prevSource = previous.source;
  const prevLen = prevSource.length;
  if (source.length < prevLen) return false;
  if (prevLen === 0) return true;
  if (!appendOnly && prevLen <= EXACT_PREFIX_LIMIT) {
    return source.startsWith(prevSource);
  }
  if (prevLen <= BOUNDARY_SAMPLE_LEN * 2) {
    return source.startsWith(prevSource);
  }
  // O(1) bounded verification: check head, tail, active tail boundary, and interior anchors.
  if (
    source.slice(0, BOUNDARY_SAMPLE_LEN) !==
      prevSource.slice(0, BOUNDARY_SAMPLE_LEN) ||
    source.slice(prevLen - BOUNDARY_SAMPLE_LEN, prevLen) !==
      prevSource.slice(prevLen - BOUNDARY_SAMPLE_LEN, prevLen)
  ) {
    return false;
  }
  const activeTailStart = prevLen - previous.tail.length;
  if (
    activeTailStart >= BOUNDARY_SAMPLE_LEN &&
    activeTailStart + INTERIOR_SAMPLE_LEN <= prevLen - BOUNDARY_SAMPLE_LEN &&
    source.slice(activeTailStart, activeTailStart + INTERIOR_SAMPLE_LEN) !==
      prevSource.slice(activeTailStart, activeTailStart + INTERIOR_SAMPLE_LEN)
  ) {
    return false;
  }
  for (let k = 1; k <= 4; k++) {
    const pos = Math.floor((prevLen * k) / 5);
    if (
      source.slice(pos, pos + INTERIOR_SAMPLE_LEN) !==
      prevSource.slice(pos, pos + INTERIOR_SAMPLE_LEN)
    ) {
      return false;
    }
  }
  return true;
}

// Only inspect new complete lines. Preserve blank lines inside fenced code,
// and leave the last partial block mutable. The final render always parses the
// complete document to resolve cross-block lists and link references.
export function updateMarkdownStream(
  previous: MarkdownStream | null,
  source: string,
  options?: MarkdownStreamOptions
): MarkdownStream {
  if (previous && source === previous.source) return previous;
  const prior =
    previous && isStreamPrefix(previous, source, Boolean(options?.appendOnly))
      ? previous
      : null;
  // Keep the completed prefix stable across tail updates. Each snapshot may
  // still be in use by React, so copy only on the first new block.
  let blocks: string[] | undefined;
  let lineStart = prior?.lineStart ?? 0;
  let fence = prior?.fence ?? "";
  let from = prior ? prior.source.length - prior.tail.length : 0;
  let end = source.indexOf("\n", prior?.source.length ?? 0);
  while (end !== -1) {
    const line = source.slice(lineStart, end).replace(/\r$/, "");
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    let blockEnd = from;
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) {
        fence = "";
        blockEnd = end + 1;
      }
    } else if (marker?.[1]) {
      fence = marker[1];
      blockEnd = lineStart;
    } else if (end - from >= 256 && !line.trim()) {
      // Group short paragraphs to limit the number of React components.
      blockEnd = end + 1;
    }
    lineStart = end + 1;
    if (blockEnd > from) {
      blocks ??= prior?.blocks.slice() ?? [];
      blocks.push(source.slice(from, blockEnd));
      from = blockEnd;
    }
    end = source.indexOf("\n", lineStart);
  }
  return { source, lineStart, fence, blocks: blocks ?? prior?.blocks ?? [], tail: source.slice(from) };
}
