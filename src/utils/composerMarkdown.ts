// Pure TypeScript Markdown <-> ContentEditable HTML engine for Ollie's Composer.
// Zero DOM runtime dependencies so Node unit tests can exercise both directions.

export const ZERO_WIDTH_SPACE = "\u200B";

export interface EditorNodeLike {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly textContent: string | null;
  readonly childNodes: ArrayLike<EditorNodeLike>;
  getAttribute?(name: string): string | null;
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

const BLOCK_TAGS = new Set([
  "P",
  "DIV",
  "UL",
  "OL",
  "LI",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "BLOCKQUOTE",
  "PRE",
]);

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function unescapeHtml(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, num: string) => {
      const code = Number(num);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&amp;/gi, "&");
}

export function stripZeroWidth(text: string): string {
  return text.replace(/\u200B/g, "");
}

function cleanEditorText(text: string): string {
  return text.replace(/\u200B/g, "").replace(/\u00A0/g, " ");
}

function maxBacktickRun(text: string): number {
  let max = 0;
  for (const match of text.matchAll(/`+/g)) {
    if (match[0].length > max) max = match[0].length;
  }
  return max;
}

export function formatInlineCodeMarkdown(raw: string): string {
  const cleaned = cleanEditorText(raw);
  if (!cleaned) return "";
  const width = maxBacktickRun(cleaned) + 1;
  const fence = "`".repeat(width);
  const needsPad =
    cleaned.startsWith("`") ||
    cleaned.endsWith("`") ||
    (cleaned.startsWith(" ") && cleaned.endsWith(" ") && cleaned.trim().length > 0);
  return needsPad ? `${fence} ${cleaned} ${fence}` : `${fence}${cleaned}${fence}`;
}

/**
 * Find the closing delimiter for **, ~~, or * while skipping inline code spans.
 */
function findClosingDelimiter(text: string, from: number, delimiter: string): number {
  let i = from;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "`") {
      // Skip inline code span
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === "`") runEnd++;
      const runLen = runEnd - i;
      const close = findClosingBackticks(text, runEnd, runLen);
      if (close !== -1) {
        i = close + runLen;
        continue;
      }
      i = runEnd;
      continue;
    }

    if (text.startsWith(delimiter, i)) {
      const prev = i > 0 ? text[i - 1] ?? "" : "";
      const next = text[i + delimiter.length] ?? "";
      // For single '*', do not match '**'
      if (delimiter === "*" && (prev === "*" || next === "*")) {
        i++;
        continue;
      }
      // Closing delimiter must not be immediately preceded by whitespace
      if (prev && !/\s/.test(prev) && i > from) {
        return i;
      }
    }
    i++;
  }
  return -1;
}

function findClosingBackticks(text: string, from: number, runLen: number): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === "`") {
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === "`") runEnd++;
      if (runEnd - i === runLen) return i;
      i = runEnd;
      continue;
    }
    i++;
  }
  return -1;
}

/**
 * Convert inline Markdown (outside fenced code blocks) to strictly escaped HTML.
 * Supports `code`, ***bold+italic***, **bold**, ~~strike~~, and *italic*.
 */
export function renderInlineMarkdown(text: string): string {
  if (!text) return "";
  let out = "";
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;

    // 1. Inline code: `...` or ``...``
    if (ch === "`") {
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === "`") runEnd++;
      const runLen = runEnd - i;
      const closeIdx = findClosingBackticks(text, runEnd, runLen);
      if (closeIdx !== -1) {
        let code = text.slice(runEnd, closeIdx);
        if (
          code.length >= 2 &&
          code.startsWith(" ") &&
          code.endsWith(" ") &&
          code.trim().length > 0
        ) {
          code = code.slice(1, -1);
        }
        out += `<code>${escapeHtml(code)}</code>`;
        i = closeIdx + runLen;
        continue;
      }
      out += escapeHtml(text.slice(i, runEnd));
      i = runEnd;
      continue;
    }

    // 2. Bold + Italic: ***text***
    if (text.startsWith("***", i)) {
      const next = text[i + 3] ?? "";
      if (next && !/\s/.test(next) && next !== "*") {
        const closeIdx = findClosingDelimiter(text, i + 3, "***");
        if (closeIdx !== -1) {
          const inner = text.slice(i + 3, closeIdx);
          out += `<strong><em>${renderInlineMarkdown(inner)}</em></strong>`;
          i = closeIdx + 3;
          continue;
        }
      }
    }

    // 3. Bold: **text**
    if (text.startsWith("**", i)) {
      const next = text[i + 2] ?? "";
      if (next && !/\s/.test(next) && next !== "*") {
        const closeIdx = findClosingDelimiter(text, i + 2, "**");
        if (closeIdx !== -1) {
          const inner = text.slice(i + 2, closeIdx);
          out += `<strong>${renderInlineMarkdown(inner)}</strong>`;
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // 4. Strikethrough: ~~text~~
    if (text.startsWith("~~", i)) {
      const next = text[i + 2] ?? "";
      if (next && !/\s/.test(next) && next !== "~") {
        const closeIdx = findClosingDelimiter(text, i + 2, "~~");
        if (closeIdx !== -1) {
          const inner = text.slice(i + 2, closeIdx);
          out += `<del>${renderInlineMarkdown(inner)}</del>`;
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // 5. Italic: *text* (single *, not part of **)
    if (ch === "*" && text[i + 1] !== "*" && (i === 0 || text[i - 1] !== "*")) {
      const next = text[i + 1] ?? "";
      if (next && !/\s/.test(next)) {
        const closeIdx = findClosingDelimiter(text, i + 1, "*");
        if (closeIdx !== -1) {
          const inner = text.slice(i + 1, closeIdx);
          out += `<em>${renderInlineMarkdown(inner)}</em>`;
          i = closeIdx + 1;
          continue;
        }
      }
    }

    out += escapeHtml(ch);
    i++;
  }

  return out;
}

interface ListFrame {
  tag: "ul" | "ol";
  indent: number;
  hasOpenLi: boolean;
}

function normalizeIndentWidth(rawIndent: string): number {
  return rawIndent.replace(/\t/g, "  ").length;
}

function sanitizeCodeLang(raw: string): string {
  return raw.trim().replace(/[^a-zA-Z0-9_+#.-]/g, "");
}

/**
 * Convert canonical Markdown into safe contentEditable HTML.
 * Strictly HTML-escapes all raw text to prevent XSS.
 */
export function markdownToEditorHtml(markdown: string): string {
  if (!markdown) return "";
  const normalized = stripZeroWidth(markdown).replace(/\r\n?/g, "\n");
  if (!normalized) return "";

  const lines = normalized.split("\n");
  const out: string[] = [];
  const listStack: ListFrame[] = [];

  const closeLists = () => {
    while (listStack.length > 0) {
      const top = listStack.pop()!;
      if (top.hasOpenLi) out.push("</li>");
      out.push(`</${top.tag}>`);
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    // 1. Fenced code block: ```lang ... ```
    const fenceOpen = line.match(/^(`{3,})([^\n`]*)$/);
    if (fenceOpen) {
      closeLists();
      const fence = fenceOpen[1]!;
      const lang = sanitizeCodeLang(fenceOpen[2] ?? "");
      const codeLines: string[] = [];
      i++;
      while (i < lines.length) {
        const cur = lines[i]!;
        if (cur.trimEnd() === fence || (cur.startsWith(fence) && cur.slice(fence.length).trim() === "" && /^`+$/.test(cur.trim()))) {
          i++;
          break;
        }
        codeLines.push(cur);
        i++;
      }
      const codeBody = codeLines.join("\n");
      const langAttr = lang ? ` data-lang="${escapeHtml(lang)}"` : "";
      const inner = codeBody ? escapeHtml(codeBody) : "<br>";
      out.push(`<pre${langAttr}><code>${inner}</code></pre>`);
      continue;
    }

    // 2. Unordered or ordered list item (supports nested 2-space indent)
    const ulMatch = line.match(/^([ \t]*)[-*+] (.*)$/);
    const olMatch = ulMatch ? null : line.match(/^([ \t]*)\d+\. (.*)$/);
    if (ulMatch || olMatch) {
      const tag: "ul" | "ol" = ulMatch ? "ul" : "ol";
      const indent = normalizeIndentWidth((ulMatch ? ulMatch[1] : olMatch![1]) ?? "");
      const content = (ulMatch ? ulMatch[2] : olMatch![2]) ?? "";

      while (listStack.length > 0 && indent < listStack[listStack.length - 1]!.indent) {
        const top = listStack.pop()!;
        if (top.hasOpenLi) out.push("</li>");
        out.push(`</${top.tag}>`);
      }

      const currentTop = listStack[listStack.length - 1];
      if (!currentTop) {
        out.push(`<${tag}>`);
        listStack.push({ tag, indent, hasOpenLi: false });
      } else if (indent > currentTop.indent) {
        if (!currentTop.hasOpenLi) {
          out.push("<li>");
          currentTop.hasOpenLi = true;
        }
        out.push(`<${tag}>`);
        listStack.push({ tag, indent, hasOpenLi: false });
      } else if (currentTop.tag !== tag) {
        if (currentTop.hasOpenLi) out.push("</li>");
        out.push(`</${currentTop.tag}>`);
        listStack.pop();
        out.push(`<${tag}>`);
        listStack.push({ tag, indent, hasOpenLi: false });
      } else if (currentTop.hasOpenLi) {
        out.push("</li>");
        currentTop.hasOpenLi = false;
      }

      const rendered = content ? renderInlineMarkdown(content) : "<br>";
      out.push(`<li>${rendered}`);
      listStack[listStack.length - 1]!.hasOpenLi = true;
      i++;
      continue;
    }

    closeLists();

    // 3. Headings (#, ##, ###)
    const headingMatch = line.match(/^(#{1,3}) (.*)$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const content = headingMatch[2] ?? "";
      const rendered = content ? renderInlineMarkdown(content) : "<br>";
      out.push(`<h${level}>${rendered}</h${level}>`);
      i++;
      continue;
    }

    // 4. Blockquote (> ...)
    const quoteMatch = line.match(/^> ?(.*)$/);
    if (quoteMatch) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const m = lines[i]!.match(/^> ?(.*)$/);
        if (!m) break;
        quoteLines.push(m[1] ?? "");
        i++;
      }
      const paragraphs = quoteLines
        .map((ql) => `<p>${ql ? renderInlineMarkdown(ql) : "<br>"}</p>`)
        .join("");
      out.push(`<blockquote>${paragraphs}</blockquote>`);
      continue;
    }

    // 5. Blank line -> empty paragraph
    if (line === "") {
      out.push("<p><br></p>");
      i++;
      continue;
    }

    // 6. Regular paragraph
    out.push(`<p>${renderInlineMarkdown(line)}</p>`);
    i++;
  }

  closeLists();
  return out.join("");
}

function wrapInlineMarker(content: string, marker: string): string {
  if (!content) return "";
  if (!content.trim()) return content;
  const leading = content.match(/^\s*/)?.[0] ?? "";
  const trailing = content.match(/\s*$/)?.[0] ?? "";
  const core = content.slice(leading.length, content.length - trailing.length);
  if (!core) return content;
  return `${leading}${marker}${core}${marker}${trailing}`;
}

function isBrNode(node: EditorNodeLike): boolean {
  return node.nodeType === ELEMENT_NODE && node.nodeName.toUpperCase() === "BR";
}

function isEmptyTextNode(node: EditorNodeLike): boolean {
  return node.nodeType === TEXT_NODE && stripZeroWidth(node.textContent ?? "") === "";
}

function serializeInlineChildren(nodes: EditorNodeLike[]): string {
  // Trim a single trailing sentinel <br> (browsers place one at the end of editable blocks)
  let end = nodes.length;
  while (end > 0 && isEmptyTextNode(nodes[end - 1]!)) {
    end--;
  }
  if (end > 0 && isBrNode(nodes[end - 1]!)) {
    end--;
  }

  let out = "";
  for (let i = 0; i < end; i++) {
    out += serializeInlineNode(nodes[i]!);
  }
  return out;
}

function serializeInlineNode(node: EditorNodeLike): string {
  if (node.nodeType === TEXT_NODE) {
    return cleanEditorText(node.textContent ?? "");
  }
  if (node.nodeType !== ELEMENT_NODE) return "";

  const tag = node.nodeName.toUpperCase();
  if (tag === "BR") return "\n";

  const children = Array.from(node.childNodes);

  if (tag === "CODE") {
    const raw = collectRawText(node);
    return formatInlineCodeMarkdown(raw);
  }
  if (tag === "STRONG" || tag === "B") {
    return wrapInlineMarker(serializeInlineChildren(children), "**");
  }
  if (tag === "EM" || tag === "I") {
    return wrapInlineMarker(serializeInlineChildren(children), "*");
  }
  if (tag === "DEL" || tag === "S" || tag === "STRIKE") {
    return wrapInlineMarker(serializeInlineChildren(children), "~~");
  }

  // Generic inline wrapper (<span>, <font>, etc.)
  let out = "";
  for (const child of children) {
    out += serializeInlineNode(child);
  }
  return out;
}

function collectRawText(node: EditorNodeLike): string {
  if (node.nodeType === TEXT_NODE) {
    return cleanEditorText(node.textContent ?? "");
  }
  if (node.nodeType !== ELEMENT_NODE) return "";
  const children = Array.from(node.childNodes);
  let end = children.length;
  while (end > 0 && isEmptyTextNode(children[end - 1]!)) {
    end--;
  }
  if (end > 0 && isBrNode(children[end - 1]!)) {
    end--;
  }
  let out = "";
  for (let i = 0; i < end; i++) {
    const child = children[i]!;
    if (child.nodeType === TEXT_NODE) {
      out += cleanEditorText(child.textContent ?? "");
    } else if (isBrNode(child)) {
      out += "\n";
    } else if (child.nodeType === ELEMENT_NODE) {
      out += collectRawText(child);
    }
  }
  return out;
}

function serializePreBlock(pre: EditorNodeLike): string {
  const lang = sanitizeCodeLang(pre.getAttribute?.("data-lang") ?? "");
  const children = Array.from(pre.childNodes);
  const codeNode = children.find(
    (c) => c.nodeType === ELEMENT_NODE && c.nodeName.toUpperCase() === "CODE"
  );
  const raw = collectRawText(codeNode ?? pre).replace(/\r\n?/g, "\n");
  const fenceLen = Math.max(3, maxBacktickRun(raw) + 1);
  const fence = "`".repeat(fenceLen);
  if (!raw) {
    return `${fence}${lang}\n${fence}`;
  }
  return `${fence}${lang}\n${raw}\n${fence}`;
}

type EditorBlockCache = WeakMap<EditorNodeLike, string>;

/** One cache per mounted editor. No references to removed blocks are retained. */
export function createEditorMarkdownSerializer(root: EditorNodeLike) {
  let cache: EditorBlockCache = new WeakMap();
  return {
    read: () => domToMarkdown(root, cache),
    invalidate(mutations: readonly Pick<MutationRecord, "target" | "type">[]) {
      for (const { target, type } of mutations) {
        // A pasted or moved subtree may have been edited outside the editor.
        if (type === "childList") {
          cache = new WeakMap();
          return;
        }
        // Text and language edits affect the item, enclosing lists and quotes.
        for (let node: Node | null = target; node && node !== root; node = node.parentNode) {
          cache.delete(node);
        }
      }
    },
  };
}

function serializeList(listEl: EditorNodeLike, depth: number, cache?: EditorBlockCache): string[] {
  const isOrdered = listEl.nodeName.toUpperCase() === "OL";
  const indent = "  ".repeat(depth);
  const lines: string[] = [];
  let orderIndex = 1;

  for (const child of Array.from(listEl.childNodes)) {
    if (child.nodeType !== ELEMENT_NODE) continue;
    const tag = child.nodeName.toUpperCase();

    if (tag === "UL" || tag === "OL") {
      // Handle malformed browser-nested lists placed directly inside <ul>/<ol>
      lines.push(...serializeList(child, depth + 1, cache));
      continue;
    }
    if (tag !== "LI") continue;

    const prefix = isOrdered ? `${indent}${orderIndex}. ` : `${indent}- `;
    orderIndex++;

    // Only the item body is reusable. Its marker depends on position and depth.
    const cached = cache?.get(child);
    if (cached !== undefined) {
      lines.push(prefix + cached);
      continue;
    }

    const inlineParts: EditorNodeLike[] = [];
    const nestedLists: EditorNodeLike[] = [];

    for (const liChild of Array.from(child.childNodes)) {
      if (
        liChild.nodeType === ELEMENT_NODE &&
        (liChild.nodeName.toUpperCase() === "UL" || liChild.nodeName.toUpperCase() === "OL")
      ) {
        nestedLists.push(liChild);
      } else {
        inlineParts.push(liChild);
      }
    }

    // If the LI wraps its inline text in a single <p>/<div>, serialize its children cleanly
    let itemText = "";
    if (
      inlineParts.length === 1 &&
      inlineParts[0]!.nodeType === ELEMENT_NODE &&
      (inlineParts[0]!.nodeName.toUpperCase() === "P" ||
        inlineParts[0]!.nodeName.toUpperCase() === "DIV")
    ) {
      itemText = serializeInlineChildren(Array.from(inlineParts[0]!.childNodes));
    } else {
      itemText = serializeInlineChildren(inlineParts);
    }

    if (nestedLists.length === 0) cache?.set(child, itemText);
    lines.push(`${prefix}${itemText}`);
    for (const nested of nestedLists) {
      lines.push(...serializeList(nested, depth + 1, cache));
    }
  }

  return lines;
}

function serializeBlockquote(blockquote: EditorNodeLike, cache?: EditorBlockCache): string {
  const children = Array.from(blockquote.childNodes);
  const innerBlocks = serializeBlockList(children, cache);
  if (innerBlocks.length === 0) return "> ";
  const innerLines = innerBlocks.join("\n").split("\n");
  return innerLines.map((line) => `> ${line}`).join("\n");
}

function serializeBlockList(nodes: EditorNodeLike[], cache?: EditorBlockCache): string[] {
  const blocks: string[] = [];
  let pendingInline: EditorNodeLike[] = [];

  const flushInline = () => {
    if (pendingInline.length === 0) return;
    const text = serializeInlineChildren(pendingInline);
    pendingInline = [];
    blocks.push(text);
  };

  for (const node of nodes) {
    if (node.nodeType === TEXT_NODE) {
      const cleaned = stripZeroWidth(node.textContent ?? "");
      if (cleaned !== "" || pendingInline.length > 0) {
        pendingInline.push(node);
      }
      continue;
    }
    if (node.nodeType !== ELEMENT_NODE) continue;

    const tag = node.nodeName.toUpperCase();
    if (!BLOCK_TAGS.has(tag)) {
      pendingInline.push(node);
      continue;
    }

    flushInline();

    const cached = cache?.get(node);
    if (cached !== undefined) {
      blocks.push(cached);
      continue;
    }

    const start = blocks.length;
    if (tag === "UL" || tag === "OL") {
      const listLines = serializeList(node, 0, cache);
      if (listLines.length > 0) blocks.push(listLines.join("\n"));
    } else if (tag === "H1" || tag === "H2" || tag === "H3") {
      const level = Number(tag[1]);
      const content = serializeInlineChildren(Array.from(node.childNodes));
      blocks.push(`${"#".repeat(level)} ${content}`);
    } else if (tag === "BLOCKQUOTE") {
      blocks.push(serializeBlockquote(node, cache));
    } else if (tag === "PRE") {
      blocks.push(serializePreBlock(node));
    } else {
      // P, DIV, H4-H6, stray LI
      const children = Array.from(node.childNodes);
      // If a browser nested block elements inside a <div>, recurse cleanly
      const hasChildBlock = children.some(
        (c) => c.nodeType === ELEMENT_NODE && BLOCK_TAGS.has(c.nodeName.toUpperCase())
      );
      if (hasChildBlock) {
        blocks.push(...serializeBlockList(children, cache));
      } else {
        blocks.push(serializeInlineChildren(children));
      }
    }
    if (cache && blocks.length === start + 1) cache.set(node, blocks[start]!);
  }

  flushInline();
  return blocks;
}

/**
 * Serialize a contentEditable root element (or mock EditorNodeLike) back to canonical Markdown.
 * A live editor can reuse blocks by invalidating changed nodes and their ancestors before each read.
 */
export function domToMarkdown(root: EditorNodeLike, cache?: EditorBlockCache): string {
  const children = Array.from(root.childNodes);
  if (children.length === 0) return "";

  const blocks = serializeBlockList(children, cache);
  if (blocks.length === 0) return "";
  if (blocks.length === 1 && blocks[0] === "") return "";

  return stripZeroWidth(blocks.join("\n"));
}

// ---------------------------------------------------------------------------
// Lightweight pure HTML parser for Node tests (round-trips without jsdom)
// ---------------------------------------------------------------------------

interface MockNode extends EditorNodeLike {
  readonly childNodes: MockNode[];
  attrs?: Record<string, string>;
}

const VOID_TAGS = new Set(["BR", "HR", "IMG", "INPUT", "META", "LINK"]);

function createMockElement(tagName: string, attrs: Record<string, string>): MockNode {
  const children: MockNode[] = [];
  const node: MockNode = {
    nodeType: ELEMENT_NODE,
    nodeName: tagName.toUpperCase(),
    get textContent() {
      return children.map((c) => c.textContent ?? "").join("");
    },
    childNodes: children,
    attrs,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name]! : null;
    },
  };
  return node;
}

function createMockText(text: string): MockNode {
  return {
    nodeType: TEXT_NODE,
    nodeName: "#text",
    textContent: text,
    childNodes: [],
  };
}

export function parseEditorHtml(html: string): EditorNodeLike {
  const root = createMockElement("DIV", {});
  const stack: MockNode[] = [root];
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      const text = unescapeHtml(html.slice(i));
      if (text) stack[stack.length - 1]!.childNodes.push(createMockText(text));
      break;
    }

    if (lt > i) {
      const text = unescapeHtml(html.slice(i, lt));
      if (text) stack[stack.length - 1]!.childNodes.push(createMockText(text));
    }

    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) {
      const text = unescapeHtml(html.slice(lt));
      if (text) stack[stack.length - 1]!.childNodes.push(createMockText(text));
      break;
    }

    const rawTag = html.slice(lt + 1, gt).trim();
    i = gt + 1;

    if (!rawTag || rawTag.startsWith("!")) continue;

    if (rawTag.startsWith("/")) {
      const closeName = rawTag.slice(1).trim().toUpperCase();
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s]!.nodeName === closeName) {
          stack.length = s;
          break;
        }
      }
      continue;
    }

    const selfClosing = rawTag.endsWith("/");
    const tagBody = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spaceIdx = tagBody.search(/\s/);
    const tagName = (spaceIdx === -1 ? tagBody : tagBody.slice(0, spaceIdx)).toUpperCase();
    const attrStr = spaceIdx === -1 ? "" : tagBody.slice(spaceIdx + 1);
    const attrs: Record<string, string> = {};

    for (const m of attrStr.matchAll(/([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
      const key = m[1];
      if (!key) continue;
      const val = m[2] ?? m[3] ?? m[4] ?? "";
      attrs[key] = unescapeHtml(val);
    }

    const el = createMockElement(tagName, attrs);
    stack[stack.length - 1]!.childNodes.push(el);

    if (!selfClosing && !VOID_TAGS.has(tagName)) {
      stack.push(el);
    }
  }

  return root;
}

export function editorHtmlToMarkdown(html: string): string {
  return domToMarkdown(parseEditorHtml(html));
}
