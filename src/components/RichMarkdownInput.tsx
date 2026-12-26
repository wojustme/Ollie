import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from "react";
import {
  createEditorMarkdownSerializer,
  domToMarkdown,
  markdownToEditorHtml,
  renderInlineMarkdown,
  stripZeroWidth,
  ZERO_WIDTH_SPACE,
} from "../utils/composerMarkdown";

export type RichFormatAction =
  | "bold"
  | "italic"
  | "code"
  | "bulletList"
  | "orderedList"
  | "blockquote"
  | "codeBlock";

export interface ActiveFormats {
  bold: boolean;
  italic: boolean;
  code: boolean;
  bulletList: boolean;
  orderedList: boolean;
  blockquote: boolean;
  codeBlock: boolean;
}

export const EMPTY_ACTIVE_FORMATS: ActiveFormats = {
  bold: false,
  italic: false,
  code: false,
  bulletList: false,
  orderedList: false,
  blockquote: false,
  codeBlock: false,
};

export interface RichMarkdownInputHandle {
  focus: (position?: "end" | "preserve") => void;
  toggleFormat: (format: RichFormatAction) => void;
  insertInlineCode: (text: string, trailingSpace?: boolean) => void;
  getElement: () => HTMLDivElement | null;
  getMarkdown: () => string | null;
}

export interface RichMarkdownInputProps {
  value: string;
  onChange: (markdown: string) => void;
  onSubmit: () => void;
  onBeforeKeyDown?: (ev: React.KeyboardEvent<HTMLDivElement>) => boolean;
  onActiveFormatsChange?: (formats: ActiveFormats) => void;
  onEscape?: () => void;
  placeholder: string;
  sendShortcut: "enter" | "mod_enter";
  hidden?: boolean;
  disabled?: boolean;
  className?: string;
  resetKey?: string;
}

interface CaretPath {
  path: number[];
  offset: number;
}

interface HistorySnapshot {
  html: string;
  markdown: string;
  caret: CaretPath | null;
  revision: number;
}

interface PendingTypingSnapshot {
  markdown: string;
  revision: number;
}

const MAX_HISTORY = 100;
const TYPING_COALESCE_MS = 450;
const BLOCK_TAG_SET = new Set(["P", "UL", "OL", "H1", "H2", "H3", "BLOCKQUOTE", "PRE"]);
const INLINE_MARK_TAGS = ["STRONG", "B", "EM", "I", "CODE", "DEL", "S", "STRIKE"] as const;
const isMac = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);

function formatsEqual(a: ActiveFormats, b: ActiveFormats): boolean {
  return (
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.code === b.code &&
    a.bulletList === b.bulletList &&
    a.orderedList === b.orderedList &&
    a.blockquote === b.blockquote &&
    a.codeBlock === b.codeBlock
  );
}

function findClosestTag(
  node: Node | null,
  root: HTMLElement,
  tags: readonly string[]
): HTMLElement | null {
  let cur: Node | null = node;
  while (cur && cur !== root) {
    if (cur instanceof HTMLElement && tags.includes(cur.tagName)) {
      return cur;
    }
    cur = cur.parentNode;
  }
  return null;
}

function findTopLevelBlock(node: Node | null, root: HTMLElement): HTMLElement | null {
  let cur: Node | null = node;
  while (cur && cur.parentNode !== root) {
    cur = cur.parentNode;
  }
  return cur instanceof HTMLElement ? cur : null;
}

function isEditorDomEmpty(root: HTMLElement): boolean {
  // The normalized root contains one element per paragraph or rich block.
  if (root.childElementCount > 1) return false;
  if (root.querySelector("ul, ol, h1, h2, h3, blockquote, pre")) return false;
  return stripZeroWidth(root.textContent ?? "") === "";
}

function isElementVisuallyEmpty(el: HTMLElement, ignoreNestedLists = false): boolean {
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      if (stripZeroWidth(child.textContent ?? "") !== "") return false;
    } else if (child instanceof HTMLElement) {
      if (child.tagName === "BR") continue;
      if (ignoreNestedLists && (child.tagName === "UL" || child.tagName === "OL")) continue;
      if (!isElementVisuallyEmpty(child, ignoreNestedLists)) return false;
    }
  }
  return true;
}

function ensureEmptyBlockPlaceholder(el: HTMLElement, beforeNode: Node | null = null): void {
  const hasRealContent = Array.from(el.childNodes).some((child) => {
    if (child === beforeNode) return false;
    if (child.nodeType === Node.TEXT_NODE) return stripZeroWidth(child.textContent ?? "") !== "";
    if (child instanceof HTMLElement) {
      if (child.tagName === "UL" || child.tagName === "OL") return false;
      if (child.tagName === "BR") return true;
      return !isElementVisuallyEmpty(child);
    }
    return false;
  });
  if (!hasRealContent) {
    const br = document.createElement("br");
    if (beforeNode) el.insertBefore(br, beforeNode);
    else el.appendChild(br);
  }
}

function stripTrailingSentinelBr(el: HTMLElement, beforeNode: Node | null = null): void {
  const children = Array.from(el.childNodes).filter((c) => c !== beforeNode);
  if (children.length < 2) return;
  const last = children[children.length - 1];
  if (last instanceof HTMLElement && last.tagName === "BR") {
    last.remove();
  }
}

function getSelectionRangeInRoot(root: HTMLElement): Range | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) {
    return null;
  }
  return range;
}

function setSelectionRange(range: Range): void {
  const sel = window.getSelection();
  if (!sel) return;
  sel.removeAllRanges();
  sel.addRange(range);
}

function setCaret(node: Node, offset: number): Range {
  const range = document.createRange();
  const maxOffset =
    node.nodeType === Node.TEXT_NODE
      ? (node.textContent?.length ?? 0)
      : node.childNodes.length;
  range.setStart(node, Math.max(0, Math.min(offset, maxOffset)));
  range.collapse(true);
  setSelectionRange(range);
  return range;
}

function placeCaretAtStart(el: HTMLElement): Range {
  let cur: Node = el;
  while (cur.firstChild) {
    const first = cur.firstChild;
    if (first instanceof HTMLElement && (first.tagName === "BR" || first.tagName === "UL" || first.tagName === "OL")) {
      return setCaret(cur, 0);
    }
    if (first.nodeType === Node.TEXT_NODE) {
      return setCaret(first, 0);
    }
    cur = first;
  }
  return setCaret(cur, 0);
}

function placeCaretAtEnd(el: HTMLElement): Range {
  let cur: Node = el;
  while (cur.lastChild) {
    const last = cur.lastChild;
    if (last instanceof HTMLElement && last.tagName === "BR") {
      if (last.previousSibling) {
        cur = last.previousSibling;
        continue;
      }
      return setCaret(cur, 0);
    }
    cur = last;
  }
  if (cur.nodeType === Node.TEXT_NODE) {
    return setCaret(cur, cur.textContent?.length ?? 0);
  }
  return setCaret(cur, cur.childNodes.length);
}

function placeCaretAtEndOfBlock(block: HTMLElement): Range {
  if (block.tagName === "LI") {
    // Stop before any nested list child
    const nested = Array.from(block.children).find(
      (c) => c.tagName === "UL" || c.tagName === "OL"
    );
    if (nested) {
      let prev = nested.previousSibling;
      while (prev instanceof HTMLElement && prev.tagName === "BR") {
        prev = prev.previousSibling;
      }
      if (!prev) return setCaret(block, 0);
      if (prev.nodeType === Node.TEXT_NODE) {
        return setCaret(prev, prev.textContent?.length ?? 0);
      }
      if (prev instanceof HTMLElement) {
        return placeCaretAtEnd(prev);
      }
    }
  }
  return placeCaretAtEnd(block);
}

function caretPathsEqual(a: CaretPath | null, b: CaretPath | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.offset !== b.offset || a.path.length !== b.path.length) return false;
  for (let i = 0; i < a.path.length; i++) {
    if (a.path[i] !== b.path[i]) return false;
  }
  return true;
}

/**
 * Compute the child index of `target` inside `parent` as it will appear after
 * `innerHTML` serialization and reparsing (dropping 0-length `#text` nodes and
 * merging adjacent `#text` siblings into a single text node).
 */
function getParsedChildIndex(parent: Node, target: Node): number {
  let parsedIdx = 0;
  let inTextRun = false;
  let textRunLen = 0;

  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (child === target) {
      if (inTextRun && textRunLen > 0) parsedIdx++;
      return parsedIdx;
    }
    if (child.nodeType === Node.TEXT_NODE) {
      inTextRun = true;
      textRunLen += (child as Text).data.length;
    } else {
      if (inTextRun && textRunLen > 0) parsedIdx++;
      inTextRun = false;
      textRunLen = 0;
      if (child.nodeType === Node.ELEMENT_NODE) {
        parsedIdx++;
      }
    }
  }
  return -1;
}

function buildParsedElementPath(root: HTMLElement, node: Node): number[] | null {
  const path: number[] = [];
  let cur: Node | null = node;
  while (cur && cur !== root) {
    const parent: Node | null = cur.parentNode;
    if (!parent) return null;
    const idx = getParsedChildIndex(parent, cur);
    if (idx < 0) return null;
    path.push(idx);
    cur = parent;
  }
  if (cur !== root) return null;
  path.reverse();
  return path;
}

function rangesEqual(a: Range | null, b: Range | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.startContainer === b.startContainer &&
    a.startOffset === b.startOffset &&
    a.endContainer === b.endContainer &&
    a.endOffset === b.endOffset
  );
}

function captureCaretPath(root: HTMLElement, rangeOverride?: Range | null): CaretPath | null {
  const range =
    rangeOverride &&
    root.contains(rangeOverride.startContainer) &&
    root.contains(rangeOverride.endContainer)
      ? rangeOverride
      : getSelectionRangeInRoot(root);
  if (!range) return null;

  const container = range.startContainer;
  const rawOffset = range.startOffset;

  if (container.nodeType === Node.TEXT_NODE) {
    const parent = container.parentNode;
    if (!parent) return null;
    const parentPath = buildParsedElementPath(root, parent);
    if (!parentPath) return null;

    const children = Array.from(parent.childNodes);
    let parsedIdx = 0;
    let i = 0;
    while (i < children.length) {
      const child = children[i]!;
      if (child.nodeType === Node.TEXT_NODE) {
        let runEnd = i;
        let foundInRun = false;
        let textBefore = 0;
        let totalLen = 0;
        while (runEnd < children.length && children[runEnd]!.nodeType === Node.TEXT_NODE) {
          const tn = children[runEnd] as Text;
          if (tn === container) {
            foundInRun = true;
            textBefore = totalLen;
          }
          totalLen += tn.data.length;
          runEnd++;
        }
        if (foundInRun) {
          if (totalLen > 0) {
            return { path: [...parentPath, parsedIdx], offset: textBefore + rawOffset };
          }
          return { path: parentPath, offset: parsedIdx };
        }
        if (totalLen > 0) parsedIdx++;
        i = runEnd;
      } else {
        if (child.nodeType === Node.ELEMENT_NODE) parsedIdx++;
        i++;
      }
    }
    return null;
  }

  const containerPath = buildParsedElementPath(root, container);
  if (!containerPath) return null;

  const children = Array.from(container.childNodes);
  let parsedIdx = 0;
  let i = 0;
  while (i < children.length) {
    if (i === rawOffset) {
      return { path: containerPath, offset: parsedIdx };
    }
    const child = children[i]!;
    if (child.nodeType === Node.TEXT_NODE) {
      let runEnd = i;
      let totalLen = 0;
      let offsetInsideRun: number | null = null;
      while (runEnd < children.length && children[runEnd]!.nodeType === Node.TEXT_NODE) {
        if (runEnd === rawOffset && runEnd > i) {
          offsetInsideRun = totalLen;
        }
        totalLen += (children[runEnd] as Text).data.length;
        runEnd++;
      }
      if (offsetInsideRun !== null && totalLen > 0) {
        return { path: [...containerPath, parsedIdx], offset: offsetInsideRun };
      }
      if (totalLen > 0) parsedIdx++;
      i = runEnd;
    } else {
      if (child.nodeType === Node.ELEMENT_NODE) parsedIdx++;
      i++;
    }
  }

  return { path: containerPath, offset: parsedIdx };
}

function restoreCaretPath(root: HTMLElement, caret: CaretPath | null): void {
  if (!caret) {
    placeCaretAtEnd(root);
    return;
  }
  let cur: Node = root;
  for (const idx of caret.path) {
    const next = cur.childNodes[idx];
    if (!next) {
      placeCaretAtEnd(root);
      return;
    }
    cur = next;
  }
  setCaret(cur, caret.offset);
}

function isSelectionCoveringEntireEditor(root: HTMLElement, range: Range): boolean {
  if (range.collapsed) return false;
  if (
    range.startContainer === root &&
    range.startOffset === 0 &&
    range.endContainer === root &&
    range.endOffset === root.childNodes.length
  ) {
    return true;
  }

  // Nothing textual may lie before start or after end
  const beforeRange = document.createRange();
  beforeRange.setStart(root, 0);
  beforeRange.setEnd(range.startContainer, range.startOffset);
  if (stripZeroWidth(beforeRange.toString()) !== "") return false;

  const afterRange = document.createRange();
  afterRange.setStart(range.endContainer, range.endOffset);
  afterRange.setEnd(root, root.childNodes.length);
  if (stripZeroWidth(afterRange.toString()) !== "") return false;

  // Ensure start is at the beginning of the first editable block and end is at the end of the last
  const leafBlocks = Array.from(root.querySelectorAll<HTMLElement>("p, li, h1, h2, h3, pre"));
  if (leafBlocks.length === 0) return true;

  const firstBlock = leafBlocks[0]!;
  const lastBlock = leafBlocks[leafBlocks.length - 1]!;

  const startsAtBeginning =
    (range.startContainer === root && range.startOffset === 0) ||
    (range.startContainer === firstBlock.parentNode && range.startOffset === 0) ||
    (firstBlock.contains(range.startContainer) &&
      (() => {
        const startCollapsed = document.createRange();
        startCollapsed.setStart(range.startContainer, range.startOffset);
        startCollapsed.collapse(true);
        const startTarget =
          firstBlock.tagName === "PRE" ? firstBlock.querySelector("code") ?? firstBlock : firstBlock;
        return isCaretAtStartOfElement(startCollapsed, startTarget);
      })());

  if (!startsAtBeginning) return false;

  const endsAtEnd =
    (range.endContainer === root && range.endOffset === root.childNodes.length) ||
    (range.endContainer === lastBlock.parentNode &&
      range.endOffset === lastBlock.parentNode.childNodes.length) ||
    lastBlock.contains(range.endContainer);

  return endsAtEnd;
}

function exitInlineElement(inlineEl: HTMLElement): Range {
  const next = inlineEl.nextSibling;
  if (next && next.nodeType === Node.TEXT_NODE) {
    const text = next as Text;
    if (text.data.startsWith(ZERO_WIDTH_SPACE)) {
      return setCaret(text, 1);
    }
    text.data = ZERO_WIDTH_SPACE + text.data;
    return setCaret(text, 1);
  }
  const anchor = document.createTextNode(ZERO_WIDTH_SPACE);
  inlineEl.parentNode?.insertBefore(anchor, next);
  return setCaret(anchor, 1);
}

function isCaretAtStartOfElement(range: Range, el: HTMLElement): boolean {
  if (!range.collapsed || !el.contains(range.startContainer)) return false;
  const probe = document.createRange();
  probe.setStart(el, 0);
  probe.setEnd(range.startContainer, range.startOffset);
  if (stripZeroWidth(probe.toString()) !== "") return false;
  const frag = probe.cloneContents();
  if (frag.querySelector("br, ul, ol, pre, blockquote")) return false;
  return true;
}

function scrollCaretIntoView(root: HTMLElement): void {
  const range = getSelectionRangeInRoot(root);
  if (!range) return;
  const rect = range.getBoundingClientRect();
  const rootRect = root.getBoundingClientRect();
  if (!rect || (rect.top === 0 && rect.bottom === 0 && rect.height === 0)) {
    const el =
      range.startContainer instanceof HTMLElement
        ? range.startContainer
        : range.startContainer.parentElement;
    el?.scrollIntoView({ block: "nearest" });
    return;
  }
  if (rect.bottom > rootRect.bottom - 4) {
    root.scrollTop += rect.bottom - rootRect.bottom + 8;
  } else if (rect.top < rootRect.top + 4) {
    root.scrollTop -= rootRect.top - rect.top + 8;
  }
}

function computeActiveFormats(root: HTMLElement, range: Range | null): ActiveFormats {
  if (!range || !root.contains(range.startContainer)) {
    return EMPTY_ACTIVE_FORMATS;
  }
  let node: Node = range.startContainer;
  if (!range.collapsed && node instanceof HTMLElement && node.childNodes[range.startOffset]) {
    node = node.childNodes[range.startOffset]!;
  }
  const inPre = Boolean(findClosestTag(node, root, ["PRE"]));
  const nearestList = findClosestTag(node, root, ["UL", "OL"]);
  return {
    bold: !inPre && Boolean(findClosestTag(node, root, ["STRONG", "B"])),
    italic: !inPre && Boolean(findClosestTag(node, root, ["EM", "I"])),
    code: !inPre && Boolean(findClosestTag(node, root, ["CODE"])),
    bulletList: nearestList?.tagName === "UL",
    orderedList: nearestList?.tagName === "OL",
    blockquote: Boolean(findClosestTag(node, root, ["BLOCKQUOTE"])),
    codeBlock: inPre,
  };
}

function normalizeEditorRoot(root: HTMLElement): boolean {
  let mutated = false;

  if (
    root.childNodes.length === 0 ||
    (root.childNodes.length === 1 &&
      root.firstChild instanceof HTMLElement &&
      root.firstChild.tagName === "BR")
  ) {
    const p = document.createElement("p");
    p.appendChild(document.createElement("br"));
    root.replaceChildren(p);
    setCaret(p, 0);
    return true;
  }

  const savedRange = getSelectionRangeInRoot(root);
  const startContainer = savedRange?.startContainer ?? null;
  const startOffset = savedRange?.startOffset ?? 0;
  const endContainer = savedRange?.endContainer ?? null;
  const endOffset = savedRange?.endOffset ?? 0;

  let cur: ChildNode | null = root.firstChild;
  while (cur) {
    const next: ChildNode | null = cur.nextSibling;

    // Convert stray top-level <div> into <p>
    if (cur instanceof HTMLElement && cur.tagName === "DIV") {
      const p = document.createElement("p");
      while (cur.firstChild) p.appendChild(cur.firstChild);
      ensureEmptyBlockPlaceholder(p);
      root.replaceChild(p, cur);
      mutated = true;
      cur = next;
      continue;
    }

    const isBlock = cur instanceof HTMLElement && BLOCK_TAG_SET.has(cur.tagName);
    if (!isBlock) {
      const p = document.createElement("p");
      root.insertBefore(p, cur);
      while (cur && !(cur instanceof HTMLElement && BLOCK_TAG_SET.has(cur.tagName))) {
        const move = cur;
        cur = cur.nextSibling;
        p.appendChild(move);
      }
      ensureEmptyBlockPlaceholder(p);
      mutated = true;
      continue;
    }

    cur = next;
  }

  if (mutated && startContainer && endContainer && root.contains(startContainer) && root.contains(endContainer)) {
    const restored = document.createRange();
    try {
      restored.setStart(startContainer, startOffset);
      restored.setEnd(endContainer, endOffset);
      setSelectionRange(restored);
    } catch {
      placeCaretAtEnd(root);
    }
  }

  return mutated;
}

function cleanupZeroWidthNodes(root: HTMLElement): void {
  if (!root.textContent?.includes(ZERO_WIDTH_SPACE)) return;
  const range = getSelectionRangeInRoot(root);
  const caretNode = range?.collapsed ? range.startContainer : null;
  const caretOffset = range?.collapsed ? range.startOffset : 0;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const toProcess: Text[] = [];
  let node = walker.nextNode();
  while (node) {
    if (node.nodeType === Node.TEXT_NODE && (node as Text).data.includes(ZERO_WIDTH_SPACE)) {
      toProcess.push(node as Text);
    }
    node = walker.nextNode();
  }

  for (const textNode of toProcess) {
    if (textNode === caretNode) {
      // Once real text has been typed into a cursor-anchor text node, strip \u200B cleanly.
      if (textNode.data.length > 1) {
        const before = textNode.data.slice(0, caretOffset);
        const removedBefore = (before.match(/\u200B/g) ?? []).length;
        textNode.data = textNode.data.replace(/\u200B/g, "");
        setCaret(textNode, Math.max(0, caretOffset - removedBefore));
      }
    } else {
      const cleaned = textNode.data.replace(/\u200B/g, "");
      if (cleaned) {
        textNode.data = cleaned;
      } else {
        const parent = textNode.parentElement;
        textNode.remove();
        if (
          parent &&
          parent !== root &&
          (INLINE_MARK_TAGS as readonly string[]).includes(parent.tagName) &&
          !parent.textContent
        ) {
          parent.remove();
        }
      }
    }
  }
}

function extractInlineRest(block: HTMLElement, range: Range, stopBefore: Node | null = null): DocumentFragment {
  const afterRange = document.createRange();
  afterRange.setStart(range.startContainer, range.startOffset);
  if (stopBefore) {
    afterRange.setEndBefore(stopBefore);
  } else {
    afterRange.setEnd(block, block.childNodes.length);
  }
  const frag = afterRange.extractContents();
  // Remove empty inline wrappers and 0-length text nodes left when splitting at boundaries
  frag.querySelectorAll("strong, em, code, del, b, i, s").forEach((el) => {
    if (stripZeroWidth(el.textContent ?? "") === "") el.remove();
  });
  for (const child of Array.from(frag.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE && (child as Text).data === "") {
      child.remove();
    }
  }
  return frag;
}

function splitListAroundItem(li: HTMLElement, replacement: HTMLElement): void {
  const list = li.parentElement;
  if (!list || (list.tagName !== "UL" && list.tagName !== "OL")) return;

  const afterItems: HTMLElement[] = [];
  let sibling = li.nextElementSibling;
  while (sibling) {
    const next = sibling.nextElementSibling;
    if (sibling instanceof HTMLElement) afterItems.push(sibling);
    sibling = next;
  }

  // Detach nested sub-list inside this item so it survives cleanly
  const nestedLists = Array.from(li.children).filter(
    (c): c is HTMLElement => c instanceof HTMLElement && (c.tagName === "UL" || c.tagName === "OL")
  );
  nestedLists.forEach((nl) => nl.remove());

  li.remove();

  const parent = list.parentNode;
  if (!parent) return;

  const insertAfterRef: Node | null = list.nextSibling;
  const listHasBefore = list.children.length > 0;

  if (!listHasBefore) {
    parent.replaceChild(replacement, list);
  } else {
    parent.insertBefore(replacement, insertAfterRef);
  }

  let anchor: Node = replacement;
  for (const nl of nestedLists) {
    parent.insertBefore(nl, anchor.nextSibling);
    anchor = nl;
  }

  if (afterItems.length > 0) {
    const afterList = document.createElement(list.tagName.toLowerCase());
    afterItems.forEach((item) => afterList.appendChild(item));
    parent.insertBefore(afterList, anchor.nextSibling);
  }
}

function unwrapListItemToParagraph(li: HTMLElement): HTMLParagraphElement {
  const p = document.createElement("p");
  const children = Array.from(li.childNodes);
  for (const child of children) {
    if (child instanceof HTMLElement && (child.tagName === "UL" || child.tagName === "OL")) {
      continue;
    }
    p.appendChild(child);
  }
  stripTrailingSentinelBr(p);
  ensureEmptyBlockPlaceholder(p);
  splitListAroundItem(li, p);
  return p;
}

function outdentListItem(li: HTMLElement): boolean {
  const parentList = li.parentElement;
  if (!parentList || (parentList.tagName !== "UL" && parentList.tagName !== "OL")) return false;
  const outerLi = parentList.parentElement;
  if (!outerLi || outerLi.tagName !== "LI" || !outerLi.parentElement) return false;

  // Move any following siblings in parentList into a nested sub-list inside li
  const following: Element[] = [];
  let sib = li.nextElementSibling;
  while (sib) {
    following.push(sib);
    sib = sib.nextElementSibling;
  }

  if (following.length > 0) {
    const existingSub = Array.from(li.children).find(
      (c) => c.tagName === parentList.tagName
    );
    const subList = existingSub ?? document.createElement(parentList.tagName.toLowerCase());
    following.forEach((f) => subList.appendChild(f));
    if (!existingSub) li.appendChild(subList);
  }

  outerLi.parentElement.insertBefore(li, outerLi.nextSibling);
  if (parentList.children.length === 0) parentList.remove();
  return true;
}

function indentListItem(li: HTMLElement): boolean {
  const parentList = li.parentElement;
  if (!parentList || (parentList.tagName !== "UL" && parentList.tagName !== "OL")) return false;
  const prevLi = li.previousElementSibling;
  if (!prevLi || prevLi.tagName !== "LI") return false;

  const lastChild = prevLi.lastElementChild;
  if (lastChild && lastChild.tagName === parentList.tagName) {
    lastChild.appendChild(li);
  } else {
    const subList = document.createElement(parentList.tagName.toLowerCase());
    subList.appendChild(li);
    prevLi.appendChild(subList);
  }
  return true;
}

function unwrapElementKeepChildren(el: HTMLElement): Node[] {
  const parent = el.parentNode;
  if (!parent) return [];
  const moved: Node[] = [];
  while (el.firstChild) {
    const child = el.firstChild;
    moved.push(child);
    parent.insertBefore(child, el);
  }
  el.remove();
  return moved;
}

function selectNodes(nodes: Node[]): void {
  if (nodes.length === 0) return;
  const range = document.createRange();
  range.setStartBefore(nodes[0]!);
  range.setEndAfter(nodes[nodes.length - 1]!);
  setSelectionRange(range);
}

function getSelectedTopBlocks(root: HTMLElement, range: Range): HTMLElement[] {
  const blocks: HTMLElement[] = [];
  for (const child of Array.from(root.children)) {
    if (!(child instanceof HTMLElement)) continue;
    if (range.intersectsNode(child)) {
      blocks.push(child);
    }
  }
  if (blocks.length === 0) {
    const top = findTopLevelBlock(range.startContainer, root);
    if (top) blocks.push(top);
  }
  return blocks;
}

function getCodeBlockText(codeEl: HTMLElement): string {
  const clone = codeEl.cloneNode(true) as HTMLElement;
  // Strip single trailing sentinel <br>
  const last = clone.lastChild;
  if (last instanceof HTMLElement && last.tagName === "BR") {
    last.remove();
  }
  let text = "";
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      text += stripZeroWidth(node.textContent ?? "").replace(/\u00A0/g, " ");
    } else if (node instanceof HTMLElement) {
      if (node.tagName === "BR") text += "\n";
      else node.childNodes.forEach(walk);
    }
  };
  clone.childNodes.forEach(walk);
  return text;
}

export const RichMarkdownInput = forwardRef<RichMarkdownInputHandle, RichMarkdownInputProps>(
  function RichMarkdownInput(
    {
      value,
      onChange,
      onSubmit,
      onBeforeKeyDown,
      onActiveFormatsChange,
      onEscape,
      placeholder,
      sendShortcut,
      hidden = false,
      disabled = false,
      className,
      resetKey,
    },
    ref
  ) {
    const editorRef = useRef<HTMLDivElement | null>(null);
    const lastEmittedMarkdownRef = useRef<string | null>(null);
    const lastResetKeyRef = useRef<string | undefined>(resetKey);
    const isComposingRef = useRef(false);
    const savedRangeRef = useRef<Range | null>(null);
    const savedRangeRevisionRef = useRef<number>(-1);
    const activeFormatsRef = useRef<ActiveFormats>(EMPTY_ACTIVE_FORMATS);

    const domRevisionRef = useRef<number>(0);
    const flushMutationsRef = useRef<() => number>(() => domRevisionRef.current);
    const serializeRef = useRef<(root: HTMLElement) => string>(domToMarkdown);
    useLayoutEffect(() => {
      const root = editorRef.current;
      if (!root) return;
      const serializer = createEditorMarkdownSerializer(root);
      const handleMutations = (records: readonly MutationRecord[]) => {
        if (records.length === 0) return;
        domRevisionRef.current += 1;
        serializer.invalidate(records);
      };
      const observer = new MutationObserver(handleMutations);
      observer.observe(root, {
        subtree: true, childList: true, characterData: true, attributeFilter: ["data-lang"],
      });
      flushMutationsRef.current = () => {
        // Input, selectionchange, and submit can run before the observer's microtask.
        handleMutations(observer.takeRecords());
        return domRevisionRef.current;
      };
      serializeRef.current = () => {
        handleMutations(observer.takeRecords());
        return serializer.read();
      };
      return () => {
        observer.disconnect();
        flushMutationsRef.current = () => domRevisionRef.current;
        serializeRef.current = domToMarkdown;
      };
    }, []);

    // Lightweight snapshot-based undo/redo history with deferred coalesced typing snapshots
    const historyRef = useRef<HistorySnapshot[]>([]);
    const historyIndexRef = useRef<number>(-1);
    const pendingTypingRef = useRef<PendingTypingSnapshot | null>(null);
    const coalesceTimerRef = useRef<number | null>(null);

    const cancelCoalesceTimer = useCallback(() => {
      if (coalesceTimerRef.current !== null) {
        window.clearTimeout(coalesceTimerRef.current);
        coalesceTimerRef.current = null;
      }
    }, []);

    useEffect(() => cancelCoalesceTimer, [cancelCoalesceTimer]);

    const commitHistorySnapshot = useCallback(
      (el: HTMLElement, rev: number, markdown?: string, rangeOverride?: Range | null) => {
        const stack = historyRef.current;
        const idx = historyIndexRef.current;
        const current = idx >= 0 ? stack[idx] : undefined;
        const range = rangeOverride ?? getSelectionRangeInRoot(el) ?? savedRangeRef.current;
        const caret = captureCaretPath(el, range);

        if (
          current &&
          current.revision === rev &&
          (markdown === undefined || current.markdown === markdown)
        ) {
          current.caret = caret;
          return;
        }

        const html = el.innerHTML;
        const md = markdown ?? (isEditorDomEmpty(el) ? "" : serializeRef.current(el));
        if (current && current.html === html && current.markdown === md) {
          current.caret = caret;
          current.revision = rev;
          return;
        }

        if (idx < stack.length - 1) {
          stack.length = idx + 1;
        }
        stack.push({ html, markdown: md, caret, revision: rev });
        if (stack.length > MAX_HISTORY) {
          stack.shift();
        }
        historyIndexRef.current = stack.length - 1;
      },
      []
    );

    const flushPendingTypingSnapshot = useCallback(
      (rangeOverride?: Range | null) => {
        cancelCoalesceTimer();
        const pending = pendingTypingRef.current;
        if (!pending) return;
        pendingTypingRef.current = null;
        const el = editorRef.current;
        if (!el) return;
        const rev = flushMutationsRef.current();
        const md =
          rev === pending.revision
            ? pending.markdown
            : isEditorDomEmpty(el)
              ? ""
              : serializeRef.current(el);
        commitHistorySnapshot(el, rev, md, rangeOverride);
      },
      [cancelCoalesceTimer, commitHistorySnapshot]
    );

    const notifyActiveFormats = useCallback(
      (range: Range | null) => {
        const el = editorRef.current;
        if (!el || !onActiveFormatsChange) return;
        const next = computeActiveFormats(el, range);
        if (!formatsEqual(activeFormatsRef.current, next)) {
          activeFormatsRef.current = next;
          onActiveFormatsChange(next);
        }
      },
      [onActiveFormatsChange]
    );

    const syncCurrentHistoryCaret = useCallback(
      (el: HTMLElement, rev: number, range: Range) => {
        const pending = pendingTypingRef.current;
        if (pending) {
          if (pending.revision === rev) {
            // Caret moved without mutating DOM during a typing burst: commit burst with new caret
            flushPendingTypingSnapshot(range);
          }
          return;
        }
        const idx = historyIndexRef.current;
        const current = idx >= 0 ? historyRef.current[idx] : undefined;
        if (!current || current.revision !== rev) return;
        const nextCaret = captureCaretPath(el, range);
        if (nextCaret && !caretPathsEqual(current.caret, nextCaret)) {
          current.caret = nextCaret;
        }
      },
      [flushPendingTypingSnapshot]
    );

    const saveCurrentSelection = useCallback(() => {
      if (isComposingRef.current) return;
      const el = editorRef.current;
      if (!el) return;
      const range = getSelectionRangeInRoot(el);
      if (!range) return;
      const rev = flushMutationsRef.current();
      if (
        savedRangeRevisionRef.current === rev &&
        rangesEqual(savedRangeRef.current, range)
      ) {
        return;
      }
      savedRangeRef.current = range.cloneRange();
      savedRangeRevisionRef.current = rev;
      syncCurrentHistoryCaret(el, rev, range);
      notifyActiveFormats(range);
    }, [notifyActiveFormats, syncCurrentHistoryCaret]);

    const pushHistory = useCallback(
      (forceNewEntry = false, markdown?: string, rangeOverride?: Range | null) => {
        const el = editorRef.current;
        if (!el) return;
        const rev = flushMutationsRef.current();

        if (forceNewEntry) {
          flushPendingTypingSnapshot(rangeOverride);
          commitHistorySnapshot(el, flushMutationsRef.current(), markdown, rangeOverride);
          return;
        }

        const stack = historyRef.current;
        const idx = historyIndexRef.current;
        const current = idx >= 0 ? stack[idx] : undefined;
        if (
          !pendingTypingRef.current &&
          current &&
          current.revision === rev &&
          (markdown === undefined || current.markdown === markdown)
        ) {
          return;
        }

        // Discard redo branch as soon as user starts typing after undo
        if (idx < stack.length - 1) {
          stack.length = idx + 1;
        }

        pendingTypingRef.current = {
          markdown: markdown ?? (isEditorDomEmpty(el) ? "" : serializeRef.current(el)),
          revision: rev,
        };
        cancelCoalesceTimer();
        coalesceTimerRef.current = window.setTimeout(() => {
          coalesceTimerRef.current = null;
          flushPendingTypingSnapshot();
        }, TYPING_COALESCE_MS);
      },
      [cancelCoalesceTimer, commitHistorySnapshot, flushPendingTypingSnapshot]
    );

    const resetHistory = useCallback(
      (el: HTMLElement, markdown: string, rev: number) => {
        cancelCoalesceTimer();
        pendingTypingRef.current = null;
        historyRef.current = [
          {
            html: el.innerHTML,
            markdown,
            caret: captureCaretPath(el),
            revision: rev,
          },
        ];
        historyIndexRef.current = 0;
      },
      [cancelCoalesceTimer]
    );

    const emitChange = useCallback(
      (recordHistory: "coalesce" | "force" = "coalesce") => {
        const el = editorRef.current;
        if (!el) return;
        const empty = isEditorDomEmpty(el);
        const emptyFlag = String(empty);
        if (el.dataset.empty !== emptyFlag) el.dataset.empty = emptyFlag;
        const md = empty ? "" : serializeRef.current(el);
        const rev = flushMutationsRef.current();
        lastEmittedMarkdownRef.current = md;
        const range = getSelectionRangeInRoot(el);
        if (range) {
          savedRangeRef.current = range.cloneRange();
          savedRangeRevisionRef.current = rev;
          notifyActiveFormats(range);
        }
        pushHistory(recordHistory === "force", md, range);
        onChange(md);
      },
      [onChange, pushHistory, notifyActiveFormats]
    );

    // Sync external value changes (thread switch, clear after send, Re-edit) without caret jumps
    useLayoutEffect(() => {
      const el = editorRef.current;
      if (!el) return;
      const keyChanged = lastResetKeyRef.current !== resetKey;
      lastResetKeyRef.current = resetKey;

      if (!keyChanged && lastEmittedMarkdownRef.current === value) return;

      lastEmittedMarkdownRef.current = value;
      const html = markdownToEditorHtml(value);
      el.innerHTML = html || "<p><br></p>";
      const rev = flushMutationsRef.current();
      el.dataset.empty = isEditorDomEmpty(el) ? "true" : "false";
      savedRangeRef.current = null;
      savedRangeRevisionRef.current = -1;
      if (document.activeElement === el) {
        const range = placeCaretAtEnd(el);
        savedRangeRef.current = range.cloneRange();
        savedRangeRevisionRef.current = rev;
      }
      resetHistory(el, value, rev);
      if (onActiveFormatsChange && !formatsEqual(activeFormatsRef.current, EMPTY_ACTIVE_FORMATS)) {
        activeFormatsRef.current = EMPTY_ACTIVE_FORMATS;
        onActiveFormatsChange(EMPTY_ACTIVE_FORMATS);
      }
    }, [value, resetKey, resetHistory, onActiveFormatsChange]);

    // Track selection changes inside the editor so toolbar Aa popover knows active formats
    useEffect(() => {
      const onSelectionChange = () => {
        if (!isComposingRef.current) saveCurrentSelection();
      };
      document.addEventListener("selectionchange", onSelectionChange);
      return () => document.removeEventListener("selectionchange", onSelectionChange);
    }, [saveCurrentSelection]);

    const restoreSavedOrFocusEnd = useCallback((): Range | null => {
      const el = editorRef.current;
      if (!el) return null;
      el.focus({ preventScroll: true });
      const live = getSelectionRangeInRoot(el);
      if (live) return live;
      const saved = savedRangeRef.current;
      if (saved && el.contains(saved.startContainer) && el.contains(saved.endContainer)) {
        const cloned = saved.cloneRange();
        setSelectionRange(cloned);
        return cloned;
      }
      return placeCaretAtEnd(el);
    }, []);

    const applyUndoRedo = useCallback(
      (delta: -1 | 1) => {
        const el = editorRef.current;
        if (!el) return;
        flushPendingTypingSnapshot();
        const nextIndex = historyIndexRef.current + delta;
        const snap = historyRef.current[nextIndex];
        if (!snap) return;
        historyIndexRef.current = nextIndex;
        el.innerHTML = snap.html;
        const rev = flushMutationsRef.current();
        snap.revision = rev;
        el.dataset.empty = isEditorDomEmpty(el) ? "true" : "false";
        restoreCaretPath(el, snap.caret);
        lastEmittedMarkdownRef.current = snap.markdown;
        const range = getSelectionRangeInRoot(el);
        if (range) {
          if (!snap.caret) {
            snap.caret = captureCaretPath(el, range);
          }
          savedRangeRef.current = range.cloneRange();
          savedRangeRevisionRef.current = rev;
          notifyActiveFormats(range);
        } else {
          savedRangeRef.current = null;
          savedRangeRevisionRef.current = -1;
        }
        onChange(snap.markdown);
        scrollCaretIntoView(el);
      },
      [flushPendingTypingSnapshot, notifyActiveFormats, onChange]
    );

    // Live block input rules (run ONLY when not IME composing)
    const tryBlockInputRule = useCallback(
      (el: HTMLElement): boolean => {
        const range = getSelectionRangeInRoot(el);
        if (!range || !range.collapsed) return false;
        if (range.startContainer instanceof Text && range.startOffset > 0) {
          const last = range.startContainer.data[range.startOffset - 1];
          if (last !== " " && last !== "\u00A0") return false;
        }
        if (findClosestTag(range.startContainer, el, ["PRE", "LI", "H1", "H2", "H3", "BLOCKQUOTE"])) {
          return false;
        }
        const p = findTopLevelBlock(range.startContainer, el);
        if (!p || p.tagName !== "P") return false;

        // Gather text before caret in <p>, ensuring no rich elements precede the caret
        const beforeRange = document.createRange();
        beforeRange.setStart(p, 0);
        beforeRange.setEnd(range.startContainer, range.startOffset);
        const beforeFrag = beforeRange.cloneContents();
        if (beforeFrag.querySelector("*")) return false;
        const prefix = stripZeroWidth(beforeRange.toString());

        const extractRemainder = (): DocumentFragment => {
          const rest = extractInlineRest(p, range);
          return rest;
        };

        const fillFromFragment = (target: HTMLElement, frag: DocumentFragment) => {
          target.appendChild(frag);
          stripTrailingSentinelBr(target);
          ensureEmptyBlockPlaceholder(target);
        };

        // 1. Unordered list: "- ", "* ", "+ "
        if (/^[-*+][\x20\u00A0]$/.test(prefix)) {
          pushHistory(true);
          const rest = extractRemainder();
          const li = document.createElement("li");
          fillFromFragment(li, rest);
          const prev = p.previousElementSibling;
          if (prev instanceof HTMLElement && prev.tagName === "UL") {
            prev.appendChild(li);
            p.remove();
          } else {
            const ul = document.createElement("ul");
            ul.appendChild(li);
            p.replaceWith(ul);
          }
          placeCaretAtStart(li);
          return true;
        }

        // 2. Ordered list: "1. ", "2. ", etc.
        if (/^\d+\.[\x20\u00A0]$/.test(prefix)) {
          pushHistory(true);
          const rest = extractRemainder();
          const li = document.createElement("li");
          fillFromFragment(li, rest);
          const prev = p.previousElementSibling;
          if (prev instanceof HTMLElement && prev.tagName === "OL") {
            prev.appendChild(li);
            p.remove();
          } else {
            const ol = document.createElement("ol");
            ol.appendChild(li);
            p.replaceWith(ol);
          }
          placeCaretAtStart(li);
          return true;
        }

        // 3. Headings: "# ", "## ", "### "
        const headingMatch = prefix.match(/^(#{1,3})[\x20\u00A0]$/);
        if (headingMatch) {
          pushHistory(true);
          const level = headingMatch[1]!.length;
          const rest = extractRemainder();
          const heading = document.createElement(`h${level}`);
          fillFromFragment(heading, rest);
          p.replaceWith(heading);
          placeCaretAtStart(heading);
          return true;
        }

        // 4. Blockquote: "> "
        if (/^>[\x20\u00A0]$/.test(prefix)) {
          pushHistory(true);
          const rest = extractRemainder();
          const bq = document.createElement("blockquote");
          const innerP = document.createElement("p");
          fillFromFragment(innerP, rest);
          bq.appendChild(innerP);
          p.replaceWith(bq);
          placeCaretAtStart(innerP);
          return true;
        }

        // 5. Fenced code block on Space: "``` " or "```lang "
        const fenceMatch = prefix.match(/^```([a-zA-Z0-9_+#.-]*)[\x20\u00A0]$/);
        if (fenceMatch) {
          const afterRange = document.createRange();
          afterRange.setStart(range.startContainer, range.startOffset);
          afterRange.setEnd(p, p.childNodes.length);
          if (stripZeroWidth(afterRange.toString()).trim() === "") {
            pushHistory(true);
            const lang = fenceMatch[1] ?? "";
            const pre = document.createElement("pre");
            if (lang) pre.setAttribute("data-lang", lang);
            const code = document.createElement("code");
            code.appendChild(document.createElement("br"));
            pre.appendChild(code);
            p.replaceWith(pre);
            setCaret(code, 0);
            return true;
          }
        }

        return false;
      },
      [pushHistory]
    );

    // Live inline input rules (run ONLY when not IME composing, outside <pre>/<code>)
    const tryInlineInputRule = useCallback(
      (el: HTMLElement): boolean => {
        const range = getSelectionRangeInRoot(el);
        if (!range || !range.collapsed) return false;
        if (range.startContainer.nodeType !== Node.TEXT_NODE) return false;
        if (findClosestTag(range.startContainer, el, ["PRE", "CODE"])) return false;

        const textNode = range.startContainer as Text;
        const offset = range.startOffset;
        const last = textNode.data[offset - 1];
        if (last !== "`" && last !== "*" && last !== "~") return false;
        const before = textNode.data.slice(0, offset);

        const applyInlineMatch = (
          tag: "code" | "strong" | "del" | "em",
          fullToken: string,
          innerText: string
        ): boolean => {
          pushHistory(true);
          const prefixText = before.slice(0, before.length - fullToken.length);
          const parent = textNode.parentNode;
          if (!parent) return false;

          if (prefixText) {
            parent.insertBefore(document.createTextNode(prefixText), textNode);
          }
          const inlineEl = document.createElement(tag);
          inlineEl.textContent = innerText;
          parent.insertBefore(inlineEl, textNode);

          // Reuse textNode with leading zero-width anchor so caret is cleanly OUTSIDE the tag
          textNode.data = ZERO_WIDTH_SPACE + textNode.data.slice(offset);
          setCaret(textNode, 1);
          return true;
        };

        // 1. Inline code: `code` (not preceded by another backtick so ``` fence still works)
        const codeMatch = before.match(/(?:^|[^`])(`([^`\n]+)`)$/);
        if (codeMatch && codeMatch[1] && codeMatch[2]) {
          return applyInlineMatch("code", codeMatch[1], codeMatch[2]);
        }

        // 2. Bold: **text**
        if (!findClosestTag(textNode, el, ["STRONG", "B"])) {
          const boldMatch = before.match(/(?:^|[^*])(\*\*([^*\n]+?)\*\*)$/);
          if (boldMatch && boldMatch[1] && boldMatch[2] && !/^\s|\s$/.test(boldMatch[2])) {
            return applyInlineMatch("strong", boldMatch[1], boldMatch[2]);
          }
        }

        // 3. Strikethrough: ~~text~~
        if (!findClosestTag(textNode, el, ["DEL", "S"])) {
          const strikeMatch = before.match(/(?:^|[^~])(~~([^~\n]+?)~~)$/);
          if (strikeMatch && strikeMatch[1] && strikeMatch[2] && !/^\s|\s$/.test(strikeMatch[2])) {
            return applyInlineMatch("del", strikeMatch[1], strikeMatch[2]);
          }
        }

        // 4. Italic: *text* (single *, never matching **bold*)
        if (!findClosestTag(textNode, el, ["EM", "I"])) {
          const italicMatch = before.match(/(?:^|[^*])(\*([^*\n]+?)\*)$/);
          if (italicMatch && italicMatch[1] && italicMatch[2] && !/^\s|\s$/.test(italicMatch[2])) {
            return applyInlineMatch("em", italicMatch[1], italicMatch[2]);
          }
        }

        return false;
      },
      [pushHistory]
    );

    const toggleInlineMark = useCallback(
      (el: HTMLElement, kind: "bold" | "italic" | "code", range: Range) => {
        if (findClosestTag(range.startContainer, el, ["PRE"])) return;

        const tagMap = {
          bold: { create: "strong", match: ["STRONG", "B"] },
          italic: { create: "em", match: ["EM", "I"] },
          code: { create: "code", match: ["CODE"] },
        } as const;
        const spec = tagMap[kind];

        pushHistory(true);

        if (range.collapsed) {
          const existing = findClosestTag(range.startContainer, el, spec.match);
          if (existing) {
            if (stripZeroWidth(existing.textContent ?? "") === "") {
              const parent = existing.parentNode;
              if (parent) {
                const idx = Array.prototype.indexOf.call(parent.childNodes, existing);
                existing.remove();
                setCaret(parent, idx);
              }
            } else {
              exitInlineElement(existing);
            }
            emitChange("force");
            return;
          }

          // Insert an active empty inline mark so user immediately types formatted text
          const mark = document.createElement(spec.create);
          const zw = document.createTextNode(ZERO_WIDTH_SPACE);
          mark.appendChild(zw);
          range.insertNode(mark);
          setCaret(zw, 1);
          emitChange("force");
          return;
        }

        // Non-collapsed selection: if entirely inside existing mark, unwrap selected portion
        let ancestorMark = findClosestTag(range.commonAncestorContainer, el, spec.match);
        if (
          !ancestorMark &&
          range.startContainer === range.endContainer &&
          range.startContainer instanceof HTMLElement &&
          range.endOffset === range.startOffset + 1
        ) {
          const sole = range.startContainer.childNodes[range.startOffset];
          if (sole instanceof HTMLElement && (spec.match as readonly string[]).includes(sole.tagName)) {
            ancestorMark = sole;
            range = document.createRange();
            range.selectNodeContents(sole);
          }
        }
        if (ancestorMark) {
          // Extract right-to-left so afterRange is never shifted by beforeRange mutation
          const beforeRange = document.createRange();
          beforeRange.setStart(ancestorMark, 0);
          beforeRange.setEnd(range.startContainer, range.startOffset);

          const afterRange = document.createRange();
          afterRange.setStart(range.endContainer, range.endOffset);
          afterRange.setEnd(ancestorMark, ancestorMark.childNodes.length);

          const afterFrag = afterRange.extractContents();
          const beforeFrag = beforeRange.extractContents();

          const parent = ancestorMark.parentNode;
          if (parent) {
            if (stripZeroWidth(beforeFrag.textContent ?? "") !== "") {
              const beforeEl = document.createElement(spec.create);
              beforeEl.appendChild(beforeFrag);
              parent.insertBefore(beforeEl, ancestorMark);
            }
            const unwrapped = unwrapElementKeepChildren(ancestorMark);
            const lastMoved = unwrapped[unwrapped.length - 1];
            if (stripZeroWidth(afterFrag.textContent ?? "") !== "") {
              const afterEl = document.createElement(spec.create);
              afterEl.appendChild(afterFrag);
              if (lastMoved?.parentNode) {
                lastMoved.parentNode.insertBefore(afterEl, lastMoved.nextSibling);
              }
            }
            selectNodes(unwrapped);
          }
          emitChange("force");
          return;
        }

        // Wrap non-collapsed selection
        if (kind === "code") {
          const plain = stripZeroWidth(range.toString());
          if (!plain) return;
          range.deleteContents();
          const codeEl = document.createElement("code");
          codeEl.textContent = plain;
          range.insertNode(codeEl);
          const selRange = document.createRange();
          selRange.selectNodeContents(codeEl);
          setSelectionRange(selRange);
          emitChange("force");
          return;
        }

        // Single-block inline wrap for bold/italic
        const startBlock = findTopLevelBlock(range.startContainer, el);
        const endBlock = findTopLevelBlock(range.endContainer, el);
        if (startBlock && startBlock === endBlock) {
          const frag = range.extractContents();
          // Avoid nested duplicate tags
          frag.querySelectorAll(spec.match.join(",").toLowerCase()).forEach((dup) => {
            if (dup instanceof HTMLElement) unwrapElementKeepChildren(dup);
          });
          const mark = document.createElement(spec.create);
          mark.appendChild(frag);
          range.insertNode(mark);
          const selRange = document.createRange();
          selRange.selectNodeContents(mark);
          setSelectionRange(selRange);
        } else {
          // Multi-block selection: wrap text nodes inside each touched block
          const blocks = getSelectedTopBlocks(el, range);
          for (const block of blocks) {
            if (block.tagName === "PRE") continue;
            const textNodes: Text[] = [];
            const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
            let n = walker.nextNode();
            while (n) {
              if (n.nodeType === Node.TEXT_NODE && range.intersectsNode(n)) {
                textNodes.push(n as Text);
              }
              n = walker.nextNode();
            }
            for (const tn of textNodes) {
              if (findClosestTag(tn, el, spec.match)) continue;
              const startOff = tn === range.startContainer ? range.startOffset : 0;
              const endOff = tn === range.endContainer ? range.endOffset : tn.data.length;
              if (endOff <= startOff) continue;
              const mid = tn.splitText(startOff);
              mid.splitText(endOff - startOff);
              const mark = document.createElement(spec.create);
              mid.parentNode?.insertBefore(mark, mid);
              mark.appendChild(mid);
            }
          }
        }
        emitChange("force");
      },
      [emitChange, pushHistory]
    );

    const toggleListFormat = useCallback(
      (el: HTMLElement, listTag: "ul" | "ol", range: Range) => {
        pushHistory(true);
        const targetUpper = listTag.toUpperCase();

        // Check if caret is inside an existing list item
        const startLi = findClosestTag(range.startContainer, el, ["LI"]);
        const endLi = findClosestTag(range.endContainer, el, ["LI"]);
        if (startLi && startLi === endLi && startLi.parentElement) {
          const parentList = startLi.parentElement;
          if (parentList.tagName === targetUpper) {
            const p = unwrapListItemToParagraph(startLi);
            placeCaretAtEnd(p);
            emitChange("force");
            return;
          }
          // Switch list type (UL <-> OL) on this list
          const newList = document.createElement(listTag);
          while (parentList.firstChild) newList.appendChild(parentList.firstChild);
          parentList.replaceWith(newList);
          placeCaretAtEndOfBlock(startLi);
          emitChange("force");
          return;
        }

        const blocks = getSelectedTopBlocks(el, range);
        if (blocks.length === 0) return;

        // If every touched top block is already the target list, unwrap them all to paragraphs
        if (blocks.every((b) => b.tagName === targetUpper)) {
          let lastP: HTMLParagraphElement | null = null;
          for (const listEl of blocks) {
            const items = Array.from(listEl.children).filter(
              (c): c is HTMLElement => c instanceof HTMLElement && c.tagName === "LI"
            );
            for (const li of items) {
              lastP = unwrapListItemToParagraph(li);
            }
          }
          if (lastP) placeCaretAtEnd(lastP);
          emitChange("force");
          return;
        }

        const newList = document.createElement(listTag);
        const firstBlock = blocks[0]!;
        firstBlock.parentNode?.insertBefore(newList, firstBlock);

        let lastLi: HTMLLIElement | null = null;
        for (const block of blocks) {
          if (block.tagName === "UL" || block.tagName === "OL") {
            while (block.firstChild) {
              const child = block.firstChild;
              if (child instanceof HTMLLIElement) lastLi = child;
              newList.appendChild(child);
            }
            block.remove();
          } else if (block.tagName === "BLOCKQUOTE") {
            const innerPs = Array.from(block.children);
            if (innerPs.length === 0) {
              const li = document.createElement("li");
              li.appendChild(document.createElement("br"));
              newList.appendChild(li);
              lastLi = li;
            } else {
              for (const inner of innerPs) {
                const li = document.createElement("li");
                while (inner.firstChild) li.appendChild(inner.firstChild);
                ensureEmptyBlockPlaceholder(li);
                newList.appendChild(li);
                lastLi = li;
              }
            }
            block.remove();
          } else if (block.tagName === "PRE") {
            const codeEl = block.querySelector("code") ?? block;
            const lines = getCodeBlockText(codeEl).split("\n");
            for (const line of lines) {
              const li = document.createElement("li");
              if (line) li.textContent = line;
              else li.appendChild(document.createElement("br"));
              newList.appendChild(li);
              lastLi = li;
            }
            block.remove();
          } else {
            const li = document.createElement("li");
            while (block.firstChild) li.appendChild(block.firstChild);
            ensureEmptyBlockPlaceholder(li);
            newList.appendChild(li);
            lastLi = li;
            block.remove();
          }
        }

        if (lastLi) placeCaretAtEndOfBlock(lastLi);
        emitChange("force");
      },
      [emitChange, pushHistory]
    );

    const toggleBlockquoteFormat = useCallback(
      (el: HTMLElement, range: Range) => {
        pushHistory(true);
        const existingBq = findClosestTag(range.startContainer, el, ["BLOCKQUOTE"]);
        if (existingBq) {
          const moved: HTMLElement[] = [];
          while (existingBq.firstChild) {
            const child = existingBq.firstChild;
            if (child instanceof HTMLElement && child.tagName === "P") {
              moved.push(child);
              existingBq.parentNode?.insertBefore(child, existingBq);
            } else {
              const p = document.createElement("p");
              p.appendChild(child);
              ensureEmptyBlockPlaceholder(p);
              moved.push(p);
              existingBq.parentNode?.insertBefore(p, existingBq);
            }
          }
          existingBq.remove();
          const last = moved[moved.length - 1];
          if (last) placeCaretAtEnd(last);
          emitChange("force");
          return;
        }

        const blocks = getSelectedTopBlocks(el, range);
        if (blocks.length === 0) return;

        const bq = document.createElement("blockquote");
        blocks[0]!.parentNode?.insertBefore(bq, blocks[0]!);
        let lastP: HTMLParagraphElement | null = null;

        for (const block of blocks) {
          if (block.tagName === "UL" || block.tagName === "OL") {
            const items = Array.from(block.querySelectorAll("li"));
            for (const li of items) {
              const p = document.createElement("p");
              for (const c of Array.from(li.childNodes)) {
                if (c instanceof HTMLElement && (c.tagName === "UL" || c.tagName === "OL")) continue;
                p.appendChild(c);
              }
              ensureEmptyBlockPlaceholder(p);
              bq.appendChild(p);
              lastP = p;
            }
            block.remove();
          } else if (block.tagName === "PRE") {
            const codeEl = block.querySelector("code") ?? block;
            for (const line of getCodeBlockText(codeEl).split("\n")) {
              const p = document.createElement("p");
              if (line) p.textContent = line;
              else p.appendChild(document.createElement("br"));
              bq.appendChild(p);
              lastP = p;
            }
            block.remove();
          } else {
            const p = document.createElement("p");
            while (block.firstChild) p.appendChild(block.firstChild);
            ensureEmptyBlockPlaceholder(p);
            bq.appendChild(p);
            lastP = p;
            block.remove();
          }
        }

        if (lastP) placeCaretAtEnd(lastP);
        emitChange("force");
      },
      [emitChange, pushHistory]
    );

    const toggleCodeBlockFormat = useCallback(
      (el: HTMLElement, range: Range) => {
        pushHistory(true);
        const existingPre = findClosestTag(range.startContainer, el, ["PRE"]);
        if (existingPre) {
          const codeEl = existingPre.querySelector("code") ?? existingPre;
          const lines = getCodeBlockText(codeEl).split("\n");
          let lastP: HTMLParagraphElement | null = null;
          for (const line of lines) {
            const p = document.createElement("p");
            if (line) p.textContent = line;
            else p.appendChild(document.createElement("br"));
            existingPre.parentNode?.insertBefore(p, existingPre);
            lastP = p;
          }
          existingPre.remove();
          if (lastP) placeCaretAtEnd(lastP);
          emitChange("force");
          return;
        }

        const blocks = getSelectedTopBlocks(el, range);
        if (blocks.length === 0) return;

        const lines: string[] = [];
        for (const block of blocks) {
          const md = domToMarkdown({
            nodeType: 1,
            nodeName: "DIV",
            textContent: block.textContent,
            childNodes: [block],
          });
          lines.push(md);
        }
        const rawCode = lines.join("\n").replace(/^\s*$/, "");

        const pre = document.createElement("pre");
        const code = document.createElement("code");
        if (rawCode) {
          code.textContent = rawCode;
        } else {
          code.appendChild(document.createElement("br"));
        }
        pre.appendChild(code);

        const first = blocks[0]!;
        first.parentNode?.insertBefore(pre, first);
        blocks.forEach((b) => b.remove());

        if (rawCode) placeCaretAtEnd(code);
        else setCaret(code, 0);
        emitChange("force");
      },
      [emitChange, pushHistory]
    );

    const toggleFormat = useCallback(
      (format: RichFormatAction) => {
        const el = editorRef.current;
        if (!el || disabled) return;
        const range = restoreSavedOrFocusEnd();
        if (!range) return;

        switch (format) {
          case "bold":
          case "italic":
          case "code":
            toggleInlineMark(el, format, range);
            break;
          case "bulletList":
            toggleListFormat(el, "ul", range);
            break;
          case "orderedList":
            toggleListFormat(el, "ol", range);
            break;
          case "blockquote":
            toggleBlockquoteFormat(el, range);
            break;
          case "codeBlock":
            toggleCodeBlockFormat(el, range);
            break;
        }
        scrollCaretIntoView(el);
      },
      [
        disabled,
        restoreSavedOrFocusEnd,
        toggleBlockquoteFormat,
        toggleCodeBlockFormat,
        toggleInlineMark,
        toggleListFormat,
      ]
    );

    const insertInlineCode = useCallback(
      (text: string, trailingSpace = true) => {
        const el = editorRef.current;
        if (!el || disabled || !text) return;
        let range = restoreSavedOrFocusEnd();
        if (!range) return;

        pushHistory(true);
        if (!range.collapsed) {
          range.deleteContents();
        }

        const pre = findClosestTag(range.startContainer, el, ["PRE"]);
        if (pre) {
          const insertStr = trailingSpace ? `${text} ` : text;
          const tn = document.createTextNode(insertStr);
          range.insertNode(tn);
          setCaret(tn, tn.data.length);
          emitChange("force");
          scrollCaretIntoView(el);
          return;
        }

        // If cursor is inside an existing inline <code>, step outside it first
        const existingCode = findClosestTag(range.startContainer, el, ["CODE"]);
        if (existingCode) {
          range = exitInlineElement(existingCode);
        }

        normalizeEditorRoot(el);
        const liveRange = getSelectionRangeInRoot(el) ?? range;
        const codeEl = document.createElement("code");
        codeEl.textContent = text;
        liveRange.insertNode(codeEl);

        const afterNode = document.createTextNode(trailingSpace ? " " : ZERO_WIDTH_SPACE);
        codeEl.parentNode?.insertBefore(afterNode, codeEl.nextSibling);
        setCaret(afterNode, 1);

        // Remove stale placeholder <br> inside the same block if content now exists
        const block = findClosestTag(codeEl, el, ["P", "LI", "H1", "H2", "H3"]);
        if (block) stripTrailingSentinelBr(block);

        emitChange("force");
        scrollCaretIntoView(el);
      },
      [disabled, emitChange, pushHistory, restoreSavedOrFocusEnd]
    );

    useImperativeHandle(
      ref,
      () => ({
        focus(position = "preserve") {
          const el = editorRef.current;
          if (!el) return;
          el.focus({ preventScroll: true });
          if (position === "end") {
            placeCaretAtEnd(el);
            saveCurrentSelection();
          } else {
            restoreSavedOrFocusEnd();
          }
        },
        toggleFormat,
        insertInlineCode,
        getElement: () => editorRef.current,
        getMarkdown: () => isComposingRef.current ? null : lastEmittedMarkdownRef.current,
      }),
      [insertInlineCode, restoreSavedOrFocusEnd, saveCurrentSelection, toggleFormat]
    );

    const handleInput = useCallback(() => {
      const el = editorRef.current;
      if (!el) return;

      if (isComposingRef.current) {
        el.dataset.empty = "false";
        return;
      }

      normalizeEditorRoot(el);
      cleanupZeroWidthNodes(el);

      const transformedBlock = tryBlockInputRule(el);
      const transformedInline = transformedBlock ? false : tryInlineInputRule(el);

      emitChange(transformedBlock || transformedInline ? "force" : "coalesce");
      scrollCaretIntoView(el);
    }, [emitChange, tryBlockInputRule, tryInlineInputRule]);

    const handleCompositionStart = useCallback(() => {
      isComposingRef.current = true;
      const el = editorRef.current;
      if (el) el.dataset.empty = "false";
    }, []);

    const handleCompositionEnd = useCallback(() => {
      isComposingRef.current = false;
      const el = editorRef.current;
      if (!el) return;
      normalizeEditorRoot(el);
      cleanupZeroWidthNodes(el);
      const transformedInline = tryInlineInputRule(el);
      emitChange(transformedInline ? "force" : "coalesce");
    }, [emitChange, tryInlineInputRule]);

    const handleEnterInCodeBlock = useCallback(
      (el: HTMLElement, pre: HTMLElement, range: Range) => {
        pushHistory(true);
        const codeEl = pre.querySelector("code") ?? pre;

        if (!range.collapsed) {
          range.deleteContents();
        }

        // Measure text before and after caret inside <code>, preserving any <br> as newline
        const serializeCodeFrag = (frag: DocumentFragment): string => {
          let out = "";
          const walk = (n: Node) => {
            if (n.nodeType === Node.TEXT_NODE) {
              out += stripZeroWidth(n.textContent ?? "").replace(/\u00A0/g, " ");
            } else if (n instanceof HTMLElement) {
              if (n.tagName === "BR") out += "\n";
              else n.childNodes.forEach(walk);
            }
          };
          frag.childNodes.forEach(walk);
          return out;
        };

        const beforeRange = document.createRange();
        beforeRange.setStart(codeEl, 0);
        beforeRange.setEnd(range.startContainer, range.startOffset);
        const beforeText = serializeCodeFrag(beforeRange.cloneContents());

        const afterRange = document.createRange();
        afterRange.setStart(range.startContainer, range.startOffset);
        afterRange.setEnd(codeEl, codeEl.childNodes.length);
        const afterFrag = afterRange.cloneContents();
        if (afterFrag.lastChild instanceof HTMLElement && afterFrag.lastChild.tagName === "BR") {
          afterFrag.lastChild.remove();
        }
        const afterText = serializeCodeFrag(afterFrag);

        // Pressing Enter at the end of a code block with two trailing empty lines exits cleanly
        if (afterText === "" && beforeText.endsWith("\n\n")) {
          const trimmed = beforeText.slice(0, -2);
          codeEl.replaceChildren();
          if (trimmed) {
            codeEl.appendChild(document.createTextNode(trimmed));
          } else {
            codeEl.appendChild(document.createElement("br"));
          }
          const p = document.createElement("p");
          p.appendChild(document.createElement("br"));
          pre.parentNode?.insertBefore(p, pre.nextSibling);
          setCaret(p, 0);
          emitChange("force");
          scrollCaretIntoView(el);
          return;
        }

        // Insert a literal newline and maintain a trailing sentinel <br> so the cursor moves down
        const nextText = `${beforeText}\n${afterText}`;
        const caretIndex = beforeText.length + 1;
        codeEl.replaceChildren();
        const tn = document.createTextNode(nextText);
        codeEl.appendChild(tn);
        if (nextText.endsWith("\n")) {
          codeEl.appendChild(document.createElement("br"));
        }
        setCaret(tn, caretIndex);
        emitChange("force");
        scrollCaretIntoView(el);
      },
      [emitChange, pushHistory]
    );

    const handleNewlineBlockSplit = useCallback(
      (el: HTMLElement, range: Range) => {
        pushHistory(true);

        if (!range.collapsed) {
          range.deleteContents();
          normalizeEditorRoot(el);
          const fresh = getSelectionRangeInRoot(el);
          if (!fresh) return;
          range = fresh;
        }

        // 1. Inside <li>: continue list or exit on empty <li>
        const li = findClosestTag(range.startContainer, el, ["LI"]);
        if (li) {
          if (isElementVisuallyEmpty(li, true)) {
            if (outdentListItem(li)) {
              placeCaretAtStart(li);
            } else {
              const p = unwrapListItemToParagraph(li);
              setCaret(p, 0);
            }
            emitChange("force");
            scrollCaretIntoView(el);
            return;
          }

          const nestedList = Array.from(li.children).find(
            (c) => c.tagName === "UL" || c.tagName === "OL"
          ) ?? null;
          const rest = extractInlineRest(li, range, nestedList);
          stripTrailingSentinelBr(li, nestedList);
          ensureEmptyBlockPlaceholder(li, nestedList);

          const newLi = document.createElement("li");
          newLi.appendChild(rest);
          stripTrailingSentinelBr(newLi);
          ensureEmptyBlockPlaceholder(newLi);

          li.parentNode?.insertBefore(newLi, li.nextSibling);
          placeCaretAtStart(newLi);
          emitChange("force");
          scrollCaretIntoView(el);
          return;
        }

        // 2. Inside <h1> / <h2> / <h3>: split out into a normal <p>
        const heading = findClosestTag(range.startContainer, el, ["H1", "H2", "H3"]);
        if (heading) {
          const rest = extractInlineRest(heading, range);
          stripTrailingSentinelBr(heading);
          ensureEmptyBlockPlaceholder(heading);

          const p = document.createElement("p");
          p.appendChild(rest);
          stripTrailingSentinelBr(p);
          ensureEmptyBlockPlaceholder(p);

          heading.parentNode?.insertBefore(p, heading.nextSibling);
          placeCaretAtStart(p);
          emitChange("force");
          scrollCaretIntoView(el);
          return;
        }

        // 3. Inside <blockquote>: split inner <p> or exit blockquote on empty <p>
        const bq = findClosestTag(range.startContainer, el, ["BLOCKQUOTE"]);
        if (bq) {
          const innerP = findClosestTag(range.startContainer, bq, ["P"]);
          if (innerP && isElementVisuallyEmpty(innerP)) {
            const afterPs: HTMLElement[] = [];
            let sib = innerP.nextElementSibling;
            while (sib) {
              const next = sib.nextElementSibling;
              if (sib instanceof HTMLElement) afterPs.push(sib);
              sib = next;
            }
            innerP.remove();
            const exitP = document.createElement("p");
            exitP.appendChild(document.createElement("br"));

            if (bq.children.length === 0) {
              bq.replaceWith(exitP);
            } else {
              bq.parentNode?.insertBefore(exitP, bq.nextSibling);
            }
            if (afterPs.length > 0) {
              const afterBq = document.createElement("blockquote");
              afterPs.forEach((ap) => afterBq.appendChild(ap));
              exitP.parentNode?.insertBefore(afterBq, exitP.nextSibling);
            }
            setCaret(exitP, 0);
            emitChange("force");
            scrollCaretIntoView(el);
            return;
          }

          if (innerP) {
            const rest = extractInlineRest(innerP, range);
            stripTrailingSentinelBr(innerP);
            ensureEmptyBlockPlaceholder(innerP);

            const nextP = document.createElement("p");
            nextP.appendChild(rest);
            stripTrailingSentinelBr(nextP);
            ensureEmptyBlockPlaceholder(nextP);

            innerP.parentNode?.insertBefore(nextP, innerP.nextSibling);
            placeCaretAtStart(nextP);
            emitChange("force");
            scrollCaretIntoView(el);
            return;
          }
        }

        // 4. Inside regular <p>
        const p = findTopLevelBlock(range.startContainer, el);
        if (p && p.tagName === "P") {
          const rest = extractInlineRest(p, range);
          stripTrailingSentinelBr(p);
          ensureEmptyBlockPlaceholder(p);

          const nextP = document.createElement("p");
          nextP.appendChild(rest);
          stripTrailingSentinelBr(nextP);
          ensureEmptyBlockPlaceholder(nextP);

          p.parentNode?.insertBefore(nextP, p.nextSibling);
          placeCaretAtStart(nextP);
          emitChange("force");
          scrollCaretIntoView(el);
        }
      },
      [emitChange, pushHistory]
    );

    const handleSmartBackspace = useCallback(
      (ev: React.KeyboardEvent<HTMLDivElement>, el: HTMLElement, range: Range): boolean => {
        if (!range.collapsed) return false;

        // Avoid dead keypress when caret sits on a trailing zero-width escape anchor
        if (
          range.startContainer.nodeType === Node.TEXT_NODE &&
          range.startOffset === 1 &&
          (range.startContainer as Text).data === ZERO_WIDTH_SPACE
        ) {
          const zwNode = range.startContainer as Text;
          const prev = zwNode.previousSibling;
          if (
            prev instanceof HTMLElement &&
            (INLINE_MARK_TAGS as readonly string[]).includes(prev.tagName)
          ) {
            ev.preventDefault();
            pushHistory(true);
            zwNode.remove();
            const text = prev.textContent ?? "";
            if (text.length <= 1) {
              const parent = prev.parentNode;
              if (parent) {
                const idx = Array.prototype.indexOf.call(parent.childNodes, prev);
                prev.remove();
                const block = findClosestTag(parent, el, ["P", "LI", "H1", "H2", "H3"]);
                if (block) ensureEmptyBlockPlaceholder(block);
                setCaret(parent, Math.min(idx, parent.childNodes.length));
              }
            } else {
              placeCaretAtEnd(prev);
              const r = getSelectionRangeInRoot(el);
              if (r && r.startContainer.nodeType === Node.TEXT_NODE && r.startOffset > 0) {
                const tn = r.startContainer as Text;
                tn.deleteData(r.startOffset - 1, 1);
                setCaret(tn, r.startOffset - 1);
              }
            }
            emitChange("force");
            return true;
          }
        }

        // 1. Inside empty <pre><code>: unwrap back to <p>
        const pre = findClosestTag(range.startContainer, el, ["PRE"]);
        if (pre) {
          const codeEl = pre.querySelector("code") ?? pre;
          const raw = getCodeBlockText(codeEl);
          if (raw === "" || isCaretAtStartOfElement(range, codeEl)) {
            if (raw === "") {
              ev.preventDefault();
              pushHistory(true);
              const p = document.createElement("p");
              p.appendChild(document.createElement("br"));
              pre.replaceWith(p);
              setCaret(p, 0);
              emitChange("force");
              return true;
            }
          }
          return false;
        }

        // 2. At start of <li>: outdent if nested, otherwise unwrap to <p>
        const li = findClosestTag(range.startContainer, el, ["LI"]);
        if (li && isCaretAtStartOfElement(range, li)) {
          ev.preventDefault();
          pushHistory(true);
          if (outdentListItem(li)) {
            placeCaretAtStart(li);
          } else {
            const p = unwrapListItemToParagraph(li);
            placeCaretAtStart(p);
          }
          emitChange("force");
          return true;
        }

        // 3. At start of <h1> / <h2> / <h3>: unwrap to <p>
        const heading = findClosestTag(range.startContainer, el, ["H1", "H2", "H3"]);
        if (heading && isCaretAtStartOfElement(range, heading)) {
          ev.preventDefault();
          pushHistory(true);
          const p = document.createElement("p");
          while (heading.firstChild) p.appendChild(heading.firstChild);
          stripTrailingSentinelBr(p);
          ensureEmptyBlockPlaceholder(p);
          heading.replaceWith(p);
          placeCaretAtStart(p);
          emitChange("force");
          return true;
        }

        // 4. At start of <blockquote>'s first paragraph: unwrap out of blockquote
        const bq = findClosestTag(range.startContainer, el, ["BLOCKQUOTE"]);
        if (bq) {
          const innerP = findClosestTag(range.startContainer, bq, ["P"]);
          if (innerP && innerP === bq.firstElementChild && isCaretAtStartOfElement(range, innerP)) {
            ev.preventDefault();
            pushHistory(true);
            bq.parentNode?.insertBefore(innerP, bq);
            if (bq.children.length === 0) bq.remove();
            placeCaretAtStart(innerP);
            emitChange("force");
            return true;
          }
        }

        // 5. At start of <p> right after <pre>: jump caret cleanly to end of <pre><code>
        const topP = findTopLevelBlock(range.startContainer, el);
        if (topP && topP.tagName === "P" && isCaretAtStartOfElement(range, topP)) {
          const prev = topP.previousElementSibling;
          if (prev instanceof HTMLElement && prev.tagName === "PRE") {
            ev.preventDefault();
            pushHistory(true);
            const codeEl = prev.querySelector("code") ?? prev;
            if (isElementVisuallyEmpty(topP)) {
              topP.remove();
            }
            placeCaretAtEnd(codeEl);
            emitChange("force");
            return true;
          }
        }

        return false;
      },
      [emitChange, pushHistory]
    );

    const handleKeyDown = useCallback(
      (ev: React.KeyboardEvent<HTMLDivElement>) => {
        // Strict IME composition guard
        if (ev.nativeEvent.isComposing || isComposingRef.current || ev.keyCode === 229) {
          return;
        }

        if (onBeforeKeyDown?.(ev)) {
          return;
        }

        const el = editorRef.current;
        if (!el) return;

        if (ev.key === "Escape") {
          onEscape?.();
          return;
        }

        const isMod = ev.metaKey || ev.ctrlKey;
        const lowerKey = ev.key.toLowerCase();

        // Undo / Redo
        if (isMod && !ev.altKey && lowerKey === "z") {
          ev.preventDefault();
          applyUndoRedo(ev.shiftKey ? 1 : -1);
          return;
        }
        if (!isMac && ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey && lowerKey === "y") {
          ev.preventDefault();
          applyUndoRedo(1);
          return;
        }

        // Formatting shortcuts
        if (isMod && !ev.altKey) {
          if (!ev.shiftKey && lowerKey === "b") {
            ev.preventDefault();
            toggleFormat("bold");
            return;
          }
          if (!ev.shiftKey && lowerKey === "i") {
            ev.preventDefault();
            toggleFormat("italic");
            return;
          }
          if (!ev.shiftKey && lowerKey === "e") {
            ev.preventDefault();
            toggleFormat("code");
            return;
          }
          if (ev.shiftKey && (ev.code === "Digit8" || ev.key === "8" || ev.key === "*")) {
            ev.preventDefault();
            toggleFormat("bulletList");
            return;
          }
          if (ev.shiftKey && (ev.code === "Digit7" || ev.key === "7" || ev.key === "&")) {
            ev.preventDefault();
            toggleFormat("orderedList");
            return;
          }
        }

        const range = getSelectionRangeInRoot(el);

        // Skip over internal zero-width anchor on ArrowLeft / ArrowRight
        if (
          range?.collapsed &&
          range.startContainer.nodeType === Node.TEXT_NODE &&
          (range.startContainer as Text).data === ZERO_WIDTH_SPACE
        ) {
          if (ev.key === "ArrowLeft" && range.startOffset === 1) {
            const prev = range.startContainer.previousSibling;
            if (prev instanceof HTMLElement) {
              ev.preventDefault();
              placeCaretAtEnd(prev);
              saveCurrentSelection();
              return;
            }
          } else if (ev.key === "ArrowRight" && range.startOffset === 0) {
            const next = range.startContainer.nextSibling;
            if (next) {
              ev.preventDefault();
              if (next.nodeType === Node.TEXT_NODE) setCaret(next, 0);
              else if (next instanceof HTMLElement) placeCaretAtStart(next);
              saveCurrentSelection();
              return;
            }
          }
        }

        // Smart Tab / Shift+Tab inside <li> or <pre><code>
        if (ev.key === "Tab" && range) {
          const li = findClosestTag(range.startContainer, el, ["LI"]);
          if (li) {
            ev.preventDefault();
            pushHistory(true);
            if (ev.shiftKey) {
              if (outdentListItem(li)) {
                placeCaretAtEndOfBlock(li);
              } else {
                const p = unwrapListItemToParagraph(li);
                placeCaretAtEnd(p);
              }
            } else if (indentListItem(li)) {
              placeCaretAtEndOfBlock(li);
            }
            emitChange("force");
            return;
          }

          const pre = findClosestTag(range.startContainer, el, ["PRE"]);
          if (pre && !ev.shiftKey) {
            ev.preventDefault();
            pushHistory(true);
            if (!range.collapsed) range.deleteContents();
            const spaces = document.createTextNode("  ");
            range.insertNode(spaces);
            setCaret(spaces, 2);
            emitChange("force");
            return;
          }
        }

        // Deleting a selection covering the entire editor resets cleanly to an empty paragraph in one keypress
        if ((ev.key === "Backspace" || ev.key === "Delete") && range && !range.collapsed) {
          if (isSelectionCoveringEntireEditor(el, range)) {
            ev.preventDefault();
            pushHistory(true);
            const p = document.createElement("p");
            p.appendChild(document.createElement("br"));
            el.replaceChildren(p);
            setCaret(p, 0);
            emitChange("force");
            return;
          }
        }

        // Smart Backspace
        if (ev.key === "Backspace" && range) {
          if (handleSmartBackspace(ev, el, range)) return;
        }

        // Enter / Shift+Enter / Mod+Enter
        if (ev.key === "Enter") {
          const pre = range ? findClosestTag(range.startContainer, el, ["PRE"]) : null;

          // Inside <pre><code>: Cmd/Ctrl+Enter submits; Enter inserts literal newline (or exits on two trailing empty lines)
          if (pre && range) {
            if (isMod) {
              ev.preventDefault();
              onSubmit();
              return;
            }
            ev.preventDefault();
            handleEnterInCodeBlock(el, pre, range);
            return;
          }

          // Fenced code trigger on Enter: ``` or ```lang at end of a plain <p>
          if (!isMod && range?.collapsed) {
            const topP = findTopLevelBlock(range.startContainer, el);
            if (topP && topP.tagName === "P") {
              const pText = stripZeroWidth(topP.textContent ?? "");
              const fenceMatch = pText.match(/^```([a-zA-Z0-9_+#.-]*)$/);
              if (fenceMatch) {
                ev.preventDefault();
                pushHistory(true);
                const lang = fenceMatch[1] ?? "";
                const newPre = document.createElement("pre");
                if (lang) newPre.setAttribute("data-lang", lang);
                const code = document.createElement("code");
                code.appendChild(document.createElement("br"));
                newPre.appendChild(code);
                topP.replaceWith(newPre);
                setCaret(code, 0);
                emitChange("force");
                scrollCaretIntoView(el);
                return;
              }
            }
          }

          // Send vs Newline according to sendShortcut
          if (sendShortcut === "enter") {
            if (!ev.shiftKey && !isMod) {
              ev.preventDefault();
              onSubmit();
              return;
            }
          } else {
            if (isMod) {
              ev.preventDefault();
              onSubmit();
              return;
            }
          }

          // Otherwise insert structured newline / split current block
          ev.preventDefault();
          if (range) {
            handleNewlineBlockSplit(el, range);
          }
        }
      },
      [
        applyUndoRedo,
        emitChange,
        handleEnterInCodeBlock,
        handleNewlineBlockSplit,
        handleSmartBackspace,
        onEscape,
        onSubmit,
        pushHistory,
        saveCurrentSelection,
        sendShortcut,
        toggleFormat,
      ]
    );

    const handlePaste = useCallback(
      (ev: React.ClipboardEvent<HTMLDivElement>) => {
        // Leave file/image pastes completely untouched so fileInput.onPaste handles attachments
        const dt = ev.clipboardData;
        if (dt.files.length > 0) return;
        for (const item of Array.from(dt.items)) {
          if (item.kind === "file") return;
        }

        const rawText = dt.getData("text/plain");
        if (!rawText) return;

        // Strip external HTML styling and handle Markdown/plain text cleanly
        ev.preventDefault();

        const el = editorRef.current;
        if (!el || disabled) return;

        const range = getSelectionRangeInRoot(el) ?? restoreSavedOrFocusEnd();
        if (!range) return;

        pushHistory(true);
        if (!range.collapsed) {
          range.deleteContents();
          normalizeEditorRoot(el);
        }

        const normalized = stripZeroWidth(rawText).replace(/\r\n?/g, "\n");
        const liveRange = getSelectionRangeInRoot(el) ?? placeCaretAtEnd(el);

        // Inside <pre><code>: insert raw text verbatim
        const pre = findClosestTag(liveRange.startContainer, el, ["PRE"]);
        if (pre) {
          const tn = document.createTextNode(normalized);
          liveRange.insertNode(tn);
          setCaret(tn, tn.data.length);
          emitChange("force");
          scrollCaretIntoView(el);
          return;
        }

        const isBlockPaste =
          normalized.includes("\n") ||
          /^(?:[-*+] |\d+\. |#{1,3} |> ?|```)/.test(normalized);

        if (!isBlockPaste) {
          // Single-line inline paste
          const temp = document.createElement("div");
          temp.innerHTML = renderInlineMarkdown(normalized);
          const frag = document.createDocumentFragment();
          let lastInserted: Node | null = null;
          while (temp.firstChild) {
            lastInserted = temp.firstChild;
            frag.appendChild(temp.firstChild);
          }
          if (lastInserted) {
            liveRange.insertNode(frag);
            if (lastInserted.nodeType === Node.TEXT_NODE) {
              setCaret(lastInserted, lastInserted.textContent?.length ?? 0);
            } else if (lastInserted instanceof HTMLElement) {
              exitInlineElement(lastInserted);
            }
          }
          const block = findClosestTag(liveRange.startContainer, el, ["P", "LI", "H1", "H2", "H3"]);
          if (block) stripTrailingSentinelBr(block);
          emitChange("force");
          scrollCaretIntoView(el);
          return;
        }

        // Multi-line or block Markdown paste
        const parsed = document.createElement("div");
        parsed.innerHTML = markdownToEditorHtml(normalized);
        const pastedBlocks = Array.from(parsed.children).filter(
          (c): c is HTMLElement => c instanceof HTMLElement
        );
        if (pastedBlocks.length === 0) return;

        const topBlock = findTopLevelBlock(liveRange.startContainer, el);
        if (!topBlock) {
          el.replaceChildren(...pastedBlocks);
          placeCaretAtEnd(pastedBlocks[pastedBlocks.length - 1]!);
          emitChange("force");
          scrollCaretIntoView(el);
          return;
        }

        // If pasting into an empty top-level <p>, replace it cleanly
        if (topBlock.tagName === "P" && isElementVisuallyEmpty(topBlock)) {
          const parent = topBlock.parentNode!;
          for (const block of pastedBlocks) {
            parent.insertBefore(block, topBlock);
          }
          topBlock.remove();
          const lastBlock = pastedBlocks[pastedBlocks.length - 1]!;
          const lastChild = lastBlock.lastElementChild;
          if (
            lastBlock.tagName === "P" &&
            lastChild instanceof HTMLElement &&
            (INLINE_MARK_TAGS as readonly string[]).includes(lastChild.tagName) &&
            lastChild === lastBlock.lastChild
          ) {
            exitInlineElement(lastChild);
          } else {
            placeCaretAtEnd(lastBlock);
          }
          emitChange("force");
          scrollCaretIntoView(el);
          return;
        }

        // Non-empty block: split at caret and splice pasted blocks cleanly
        const rest =
          topBlock.tagName === "P" ? extractInlineRest(topBlock, liveRange) : null;
        if (topBlock.tagName === "P") {
          stripTrailingSentinelBr(topBlock);
        }

        let insertAfter: HTMLElement = topBlock;
        let firstIdx = 0;

        // Merge first pasted <p> inline into the current <p> when possible
        if (
          topBlock.tagName === "P" &&
          pastedBlocks[0]?.tagName === "P" &&
          !isElementVisuallyEmpty(pastedBlocks[0])
        ) {
          while (pastedBlocks[0].firstChild) {
            topBlock.appendChild(pastedBlocks[0].firstChild);
          }
          firstIdx = 1;
        }

        for (let i = firstIdx; i < pastedBlocks.length; i++) {
          const block = pastedBlocks[i]!;
          insertAfter.parentNode?.insertBefore(block, insertAfter.nextSibling);
          insertAfter = block;
        }

        const caretTarget = insertAfter;
        const hasRest = Boolean(rest && stripZeroWidth(rest.textContent ?? "") !== "");
        if (hasRest && rest) {
          if (insertAfter.tagName === "P" && !isElementVisuallyEmpty(insertAfter)) {
            placeCaretAtEnd(insertAfter);
            insertAfter.appendChild(rest);
          } else {
            const tailP = document.createElement("p");
            tailP.appendChild(rest);
            stripTrailingSentinelBr(tailP);
            ensureEmptyBlockPlaceholder(tailP);
            insertAfter.parentNode?.insertBefore(tailP, insertAfter.nextSibling);
            placeCaretAtEnd(caretTarget);
          }
        } else {
          placeCaretAtEnd(caretTarget);
        }

        emitChange("force");
        scrollCaretIntoView(el);
      },
      [disabled, emitChange, pushHistory, restoreSavedOrFocusEnd]
    );

    const handleBlur = useCallback(() => {
      saveCurrentSelection();
      flushPendingTypingSnapshot();
    }, [flushPendingTypingSnapshot, saveCurrentSelection]);

    const classes = ["composer-textarea", "composer-rich-editor", className]
      .filter(Boolean)
      .join(" ");

    return (
      <div
        ref={editorRef}
        role="textbox"
        aria-multiline="true"
        aria-label={placeholder}
        aria-disabled={disabled || undefined}
        contentEditable={!disabled}
        suppressContentEditableWarning
        spellCheck
        hidden={hidden}
        data-placeholder={placeholder}
        data-empty={value === "" ? "true" : "false"}
        className={classes}
        onInput={handleInput}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onKeyUp={saveCurrentSelection}
        onMouseUp={saveCurrentSelection}
        onBlur={handleBlur}
      />
    );
  }
);
