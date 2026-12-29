import assert from "node:assert/strict";
import test from "node:test";
import { detectMentionAtCaret, formatSelection, spliceMention } from "./utils/composeFormat.ts";
import {
  createEditorMarkdownSerializer,
  domToMarkdown,
  editorHtmlToMarkdown,
  markdownToEditorHtml,
  parseEditorHtml,
  renderInlineMarkdown,
} from "./utils/composerMarkdown.ts";

function toggleTwice(text, start, end, format, expected) {
  const result = formatSelection(text, start, end, format);
  assert.deepEqual(result, expected);
  assert.deepEqual(formatSelection(result.text, result.start, result.end, format), { text, start, end });
}

test("emphasis keeps UTF-16 selection offsets and leaves outside spacing intact", () => {
  toggleTwice("🚀继续做", 2, 4, "bold", { text: "🚀**继续**做", start: 4, end: 6 });
  assert.deepEqual(formatSelection("A word B", 1, 7, "italic"), { text: "A *word* B", start: 3, end: 7 });
  toggleTwice("**word**", 2, 6, "italic", { text: "***word***", start: 3, end: 7 });
});

test("empty selections leave the cursor inside the new markers", () => {
  for (const [format, marker] of [["bold", "**"], ["italic", "*"], ["code", "`"]]) {
    toggleTwice("ab", 1, 1, format, {
      text: "a" + marker + marker + "b", start: 1 + marker.length, end: 1 + marker.length,
    });
  }
});

test("code spans use delimiters longer than embedded backticks", () => {
  toggleTwice("call(x)", 0, 7, "code", { text: "`call(x)`", start: 1, end: 8 });
  toggleTwice("`x``", 0, 4, "code", { text: "``` `x`` ```", start: 4, end: 8 });
});

test("list toggles act on touched lines, retain indentation and skip the following line", () => {
  toggleTwice("a\n  b\nc", 0, 6, "list", { text: "- a\n  - b\nc", start: 2, end: 10 });
  toggleTwice("abc", 1, 1, "list", { text: "- abc", start: 3, end: 3 });
  toggleTwice("a\n", 2, 2, "list", { text: "a\n- ", start: 4, end: 4 });
  assert.deepEqual(formatSelection("* a\nb", 0, 5, "list"), { text: "* a\n- b", start: 0, end: 7 });
  assert.deepEqual(formatSelection("* a\n+ b", 0, 7, "list"), { text: "a\nb", start: 0, end: 3 });
});

test("caret-aware @ mentions detect mid-sentence tokens and preserve trailing text on splice", () => {
  const text = "Check @src/app and explain why";
  // Caret right after `@src/app` (index 14)
  const mid = detectMentionAtCaret(text, 14);
  assert.deepEqual(mid, { query: "src/app", startIndex: 6, endIndex: 14 });
  assert.equal(
    spliceMention(text, mid, "`src/App.tsx`"),
    "Check `src/App.tsx` and explain why"
  );
  // Trailing mention when caret is omitted
  const end = detectMentionAtCaret("Inspect @git:di");
  assert.deepEqual(end, { query: "git:di", startIndex: 8, endIndex: 15 });
  assert.equal(spliceMention("Inspect @git:di", end, "`git:diff`"), "Inspect `git:diff` ");
  assert.equal(detectMentionAtCaret("email user@example.com", 22), null);
});

// ---------------------------------------------------------------------------
// WYSIWYG Composer Markdown <-> Editor HTML tests
// ---------------------------------------------------------------------------

function assertRoundTrip(md, expectedMd = md) {
  const html = markdownToEditorHtml(md);
  const back = editorHtmlToMarkdown(html);
  assert.equal(back, expectedMd);
  return html;
}

test("markdownToEditorHtml strictly escapes raw HTML to prevent XSS", () => {
  const payload = `<script>alert("xss")</script> & <img src=x onerror='alert(1)'> Array<string>`;
  const html = markdownToEditorHtml(payload);
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"));
  assert.ok(html.includes("&lt;img src=x onerror=&#39;alert(1)&#39;&gt;"));
  assert.equal(editorHtmlToMarkdown(html), payload);

  // Sanitize code block data-lang attribute against attribute breakout
  const codePayload = '```ts" onmouseover="alert(1)\n<div>safe</div>\n```';
  const codeHtml = markdownToEditorHtml(codePayload);
  assert.ok(!codeHtml.includes("onmouseover="));
  assert.ok(codeHtml.includes("&lt;div&gt;safe&lt;/div&gt;"));
});

test("unordered and ordered lists including nested indentation round-trip cleanly", () => {
  const bulletHtml = assertRoundTrip("- hello\n- ok");
  assert.equal(bulletHtml, "<ul><li>hello</li><li>ok</li></ul>");

  // Alternate markers normalize to canonical '-'
  assert.equal(
    markdownToEditorHtml("* alpha\n+ beta"),
    "<ul><li>alpha</li><li>beta</li></ul>"
  );
  assert.equal(editorHtmlToMarkdown(markdownToEditorHtml("* alpha\n+ beta")), "- alpha\n- beta");

  const nestedMd = "- parent\n  - child 1\n    - grandchild\n  - child 2\n- sibling";
  const nestedHtml = assertRoundTrip(nestedMd);
  assert.equal(
    nestedHtml,
    "<ul><li>parent<ul><li>child 1<ul><li>grandchild</li></ul></li><li>child 2</li></ul></li><li>sibling</li></ul>"
  );

  const orderedMd = "1. one\n2. two\n3. three";
  const orderedHtml = assertRoundTrip(orderedMd);
  assert.equal(orderedHtml, "<ol><li>one</li><li>two</li><li>three</li></ol>");

  const mixedNested = "1. first\n  - sub a\n  - sub b\n2. second";
  assertRoundTrip(mixedNested);
});

test("editing a nested list invalidates enclosing quotes and reuses unaffected items", () => {
  const root = parseEditorHtml(
    "<p>标题</p><blockquote><ol><li>甲<ul><li><strong>旧</strong></li><li>乙</li></ul></li></ol></blockquote>"
  );
  function connect(node) {
    for (const child of node.childNodes) {
      child.parentNode = node;
      connect(child);
    }
  }
  connect(root);
  const [title, quote] = root.childNodes;
  const [item, sibling] = quote.childNodes[0].childNodes[0].childNodes[1].childNodes;
  const text = item.childNodes[0].childNodes[0];
  const editor = createEditorMarkdownSerializer(root);
  assert.equal(editor.read(), "标题\n> 1. 甲\n>   - **旧**\n>   - 乙");
  text.textContent = "新";
  const expected = domToMarkdown(root);
  for (const node of [title, sibling]) {
    Object.defineProperty(node, "childNodes", { get() { assert.fail("revisited an unchanged block"); } });
  }
  editor.invalidate([{ type: "characterData", target: text }]);
  assert.equal(editor.read(), expected);
});

test("language changes and structural edits refresh code, blanks and list numbering", () => {
  const root = parseEditorHtml('<pre data-lang="ts"><code>x</code></pre><p><br></p><ol><li>A</li><li>B</li></ol>');
  const [pre, , list] = root.childNodes;
  const editor = createEditorMarkdownSerializer(root);
  assert.equal(editor.read(), domToMarkdown(root));
  pre.attrs["data-lang"] = "js";
  editor.invalidate([{ type: "attributes", target: pre }]);
  assert.equal(editor.read(), domToMarkdown(root));
  list.childNodes.reverse();
  list.childNodes[1].childNodes[0].textContent = "changed while detached";
  editor.invalidate([{ type: "childList", target: list }]);
  assert.equal(editor.read(), domToMarkdown(root));
  root.childNodes.length = 0;
  editor.invalidate([{ type: "childList", target: root }]);
  assert.equal(editor.read(), "");
});

test("headings, blockquotes, paragraphs, and blank lines round-trip cleanly", () => {
  const hHtml = assertRoundTrip("# Title\n## Subtitle\n### Section");
  assert.equal(hHtml, "<h1>Title</h1><h2>Subtitle</h2><h3>Section</h3>");

  // Level 4+ stays plain paragraph and round-trips losslessly
  assertRoundTrip("#### Plain");

  const bqHtml = assertRoundTrip("> quote line 1\n> quote **bold** line 2");
  assert.equal(
    bqHtml,
    "<blockquote><p>quote line 1</p><p>quote <strong>bold</strong> line 2</p></blockquote>"
  );

  const multiParaHtml = assertRoundTrip("line one\nline two\n\nparagraph two");
  assert.equal(multiParaHtml, "<p>line one</p><p>line two</p><p><br></p><p>paragraph two</p>");

  const pasteMd = "- item 1\n- item 2\n\n**summary**";
  const pasteHtml = assertRoundTrip(pasteMd);
  assert.equal(
    pasteHtml,
    "<ul><li>item 1</li><li>item 2</li></ul><p><br></p><p><strong>summary</strong></p>"
  );
});

test("fenced code blocks preserve raw text, language tags, and embedded backticks", () => {
  const tsMd = "```ts\nconst x = a < b && c > d;\n// **not bold**\n```";
  const tsHtml = assertRoundTrip(tsMd);
  assert.equal(
    tsHtml,
    '<pre data-lang="ts"><code>const x = a &lt; b &amp;&amp; c &gt; d;\n// **not bold**</code></pre>'
  );

  const plainMd = "```\nplain code\n```";
  const plainHtml = assertRoundTrip(plainMd);
  assert.equal(plainHtml, "<pre><code>plain code</code></pre>");

  const emptyCodeMd = "```rust\n```";
  const emptyCodeHtml = assertRoundTrip(emptyCodeMd);
  assert.equal(emptyCodeHtml, '<pre data-lang="rust"><code><br></code></pre>');

  // Code body containing triple backticks uses a 4-backtick outer fence on serialization
  const nestedTicks = domToMarkdown(
    parseEditorHtml('<pre data-lang="md"><code>```js\nhi\n```</code></pre>')
  );
  assert.equal(nestedTicks, "````md\n```js\nhi\n```\n````");
});

test("inline formatting handles code, bold, italic, strike, nesting, and non-markers", () => {
  assert.equal(
    renderInlineMarkdown("Use `const *x* = **1**` for **bold**, *italic*, and ~~old~~"),
    "Use <code>const *x* = **1**</code> for <strong>bold</strong>, <em>italic</em>, and <del>old</del>"
  );
  assertRoundTrip("Use `code` with **bold**, *italic*, and ~~strike~~");
  assertRoundTrip("**bold with *italic* inside**");
  assertRoundTrip("***bold and italic***");

  // Math / loose asterisks must not falsely italicize
  assert.equal(renderInlineMarkdown("a * b * c"), "a * b * c");
  assertRoundTrip("a * b * c");

  // Multi-backtick inline code spans preserve embedded backticks
  assertRoundTrip("``a ` b``");
  assertRoundTrip("``` `x`` ```");
});

test("domToMarkdown strips zero-width helpers, handles browser quirks, and empty DOMs strictly return empty string", () => {
  for (const emptyHtml of [
    "",
    "<br>",
    "<p><br></p>",
    "<p></p>",
    "<div><br></div>",
    "<p>\u200B</p>",
    "<p>\u200B<br></p>",
  ]) {
    assert.equal(editorHtmlToMarkdown(emptyHtml), "", `expected empty for ${JSON.stringify(emptyHtml)}`);
  }

  // Zero-width spaces and non-breaking spaces must never leak
  assert.equal(
    editorHtmlToMarkdown("<p><strong>bold</strong>\u200B&nbsp;plain\u200B</p>"),
    "**bold** plain"
  );
  assert.equal(
    editorHtmlToMarkdown("<ul><li>hello\u200B<br></li><li>ok<br></li></ul>"),
    "- hello\n- ok"
  );

  // Browser legacy tags & trailing sentinel <br> vs explicit mid-paragraph <br>
  assert.equal(
    editorHtmlToMarkdown("<div><b>one</b> and <i>two</i> and <s>three</s><br></div>"),
    "**one** and *two* and ~~three~~"
  );
  assert.equal(
    editorHtmlToMarkdown("<p>first line<br>second line<br></p>"),
    "first line\nsecond line"
  );

  // CRLF normalization
  assertRoundTrip("- hello\r\n- ok", "- hello\n- ok");
});
