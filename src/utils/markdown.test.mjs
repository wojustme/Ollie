import test from "node:test";
import assert from "node:assert/strict";
import {
  clearMarkdownCache,
  renderMarkdownCached,
  updateMarkdownStream,
} from "./markdown.ts";

test("markdown image renderer blocks XSS, attribute injection, and unsafe URI schemes", () => {
  clearMarkdownCache();

  const xssPayloads = [
    '![x" onerror="alert(1)](x)',
    '![x"><iframe src=x>](x)',
    "![alt](javascript:alert(1))",
    "![alt](JAVASCRIPT:alert(1))",
    "![alt](data:image/svg+xml;base64,PHN2Zz4=)",
    "![alt](asset://localhost/foo)",
    "![alt](blob:https://example.com/123)",
    "![alt](file:///etc/passwd)",
    "![alt](./relative/image.png)",
    "![](relative.png)",
  ];

  for (const payload of xssPayloads) {
    const { html } = renderMarkdownCached(payload, "Copy", "Expand", false);
    assert.ok(!/<img\b/i.test(html), `must never emit <img> for ${payload}: ${html}`);
    assert.ok(!/<iframe\b/i.test(html), `must never emit <iframe> for ${payload}: ${html}`);
    assert.ok(!/<a\b/i.test(html), `must never emit <a> for non-http(s) image ${payload}: ${html}`);
    assert.ok(!/onerror\s*=\s*"/i.test(html), `must escape attribute breakout in ${payload}: ${html}`);
    assert.ok(!/javascript:/i.test(html), `must not leak javascript: URI in ${payload}: ${html}`);
    assert.ok(!/data:image/i.test(html), `must not leak data: URI in ${payload}: ${html}`);
    assert.ok(!/asset:\/\//i.test(html), `must not leak asset:// URI in ${payload}: ${html}`);
  }

  const escapedBreakout = renderMarkdownCached('![x" onerror="alert(1)](x)', "Copy", "Expand", false).html;
  assert.ok(escapedBreakout.includes("<span>x&quot; onerror=&quot;alert(1)</span>"), escapedBreakout);

  const emptyAlt = renderMarkdownCached("![](local.png)", "Copy", "Expand", false).html;
  assert.ok(emptyAlt.includes("<span>[image]</span>"), emptyAlt);

  const safeHttp = renderMarkdownCached("![diagram](https://example.com/a.png)", "Copy", "Expand", false).html;
  assert.ok(!/<img\b/i.test(safeHttp));
  assert.ok(
    safeHttp.includes('<a href="https://example.com/a.png" target="_blank" rel="noreferrer">diagram</a>'),
    safeHttp
  );

  const safeHttpNoAlt = renderMarkdownCached("![](https://example.com/pic.png)", "Copy", "Expand", false).html;
  assert.ok(
    safeHttpNoAlt.includes('<a href="https://example.com/pic.png" target="_blank" rel="noreferrer">https://example.com/pic.png</a>'),
    safeHttpNoAlt
  );

  const safeHttpWithEvilTitle = renderMarkdownCached(
    '![diagram](https://example.com/a.png "a\\" onclick=\\"alert(1)")',
    "Copy",
    "Expand",
    false
  ).html;
  assert.ok(!/<img\b/i.test(safeHttpWithEvilTitle));
  assert.ok(!/onclick="/i.test(safeHttpWithEvilTitle), safeHttpWithEvilTitle);
  assert.ok(safeHttpWithEvilTitle.includes('title="a&quot; onclick=&quot;alert(1)"'), safeHttpWithEvilTitle);
});

test("updateMarkdownStream stays linear across large streams and resets cleanly on replacement", () => {
  const chunk = "Line of streamed markdown output with `code` and **bold** text.\n";
  const blank = "\n";
  let source = "";
  let stream = null;
  let trustedStream = null;

  const start = performance.now();
  for (let i = 0; i < 1500; i++) {
    source += i % 6 === 5 ? blank : chunk;
    stream = updateMarkdownStream(stream, source);
    trustedStream = updateMarkdownStream(trustedStream, source, { appendOnly: true });
  }
  const elapsedMs = performance.now() - start;

  const fresh = updateMarkdownStream(null, source);
  assert.deepEqual(stream.blocks, fresh.blocks);
  assert.equal(stream.tail, fresh.tail);
  assert.deepEqual(trustedStream.blocks, fresh.blocks);
  assert.equal(trustedStream.tail, fresh.tail);
  assert.equal(updateMarkdownStream(stream, source), stream);
  assert.ok(elapsedMs < 2000, `expected linear streaming performance, took ${elapsedMs.toFixed(1)}ms`);

  // Replacing content with equal/longer text resets cleanly in both modes
  const replaced = "COMPLETELY_DIFFERENT_PREFIX\n" + source.slice(28) + "extra";
  const resetDefault = updateMarkdownStream(stream, replaced);
  const resetTrusted = updateMarkdownStream(trustedStream, replaced, { appendOnly: true });
  const expected = updateMarkdownStream(null, replaced);
  assert.deepEqual(resetDefault, expected);
  assert.deepEqual(resetTrusted, expected);
});
