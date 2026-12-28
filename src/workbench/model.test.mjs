import test from "node:test";
import assert from "node:assert/strict";
import {
  activeTerminal, checkLabel, cleanLog, decodeCommands, failedCases, filterLog, latestChecks,
  mergeTaskLog, nextLogCursor, suggestCommands, taskExcerpt, testCounts,
} from "./model.ts";

test("terminal selection never restores an old checkout, even as the last fallback", () => {
  const old = { id: "old", cwd: "/project", stale: true };
  const first = { id: "first", cwd: "/worktree", stale: false };
  const next = { ...first, id: "next" };
  assert.equal(activeTerminal([old], old.id), undefined);
  assert.equal(activeTerminal([first, old], old.id), first);
  assert.equal(activeTerminal([first, next, old]), next);
  assert.equal(activeTerminal([first, next, old], first.id), first);
  assert.equal(activeTerminal([old], first.id), undefined);
});

test("command detection uses known script names and package managers only", () => {
  const scripts = { dev: "outside content", typecheck: "custom", "test:unit": "test", "build && other": "other" };
  assert.deepEqual(suggestCommands(["package.json", "pnpm-lock.yaml"], JSON.stringify({ scripts })), {
    server: "pnpm run dev", lint: "pnpm run typecheck", test: "pnpm run test:unit", setup: "pnpm install",
  });
  assert.deepEqual(suggestCommands(["package.json", "package-lock.json"], "oops"), { setup: "npm ci" });
  assert.equal(suggestCommands(["go.mod"]).test, "go test ./...");
  assert.equal(suggestCommands(["pyproject.toml", "uv.lock"]).test, "uv run pytest");
  assert.equal(suggestCommands(["Cargo.toml", "package.json"], JSON.stringify({ scripts })).test, "cargo test --workspace");
  assert.deepEqual(suggestCommands([]), {});
});

test("only valid project command overrides survive decoding", () => {
  assert.deepEqual(decodeCommands("corrupt"), {});
  assert.deepEqual(decodeCommands(JSON.stringify({
    test: "cargo test", other: "extra", lint: "foo\nbar", setup: "   ", build: "汉".repeat(2800), server: 77,
  })), { test: "cargo test" });
});

test("summaries aggregate Rust suites and parse node, pytest and JS runner output", () => {
  const rust = "test result: ok. 2 passed; 0 failed; 3 ignored;\ntest result: FAILED. 1 passed; 1 failed; 0 ignored;";
  assert.deepEqual(testCounts(rust), { passed: 3, failed: 1, skipped: 3 });
  assert.deepEqual(testCounts("ℹ pass 82\nℹ fail 1\nℹ skipped 2"), { passed: 82, failed: 1, skipped: 2 });
  assert.deepEqual(testCounts("=== 1 failed, 40 passed, 3 skipped in 0.26s ==="), { passed: 40, failed: 1, skipped: 3 });
  assert.deepEqual(testCounts("  Tests  12 passed (12)"), { passed: 12, failed: 0, skipped: 0 });
  assert.equal(testCounts("compiling"), null);
  assert.deepEqual(failedCases("test io::writes ... FAILED\n✖ saving (11ms)\n✖ saving\n--- FAIL: TestA (0.01s)"),
    ["io::writes", "saving", "TestA"]);
});

test("log snippets strip terminal controls, preserve fences and limit large output", () => {
  assert.equal(cleanLog("\x1b[31mwarn\x1b[0m\r\n\x1b]0;title\x07done"), "warn\ndone");
  const log = "X".repeat(15000) + "\n" + "`".repeat(3);
  const text = taskExcerpt({ command: "check", exitCode: 42, status: "failed" }, { log, start: 0 }, false);
  assert.ok(text.includes("Failed (42)") && text.length < 12500);
  assert.ok(text.endsWith("\n" + "`".repeat(4)));
});

test("task logs skip unchanged cursors, drain the final chunk and expand only completed runs", () => {
  const selected = { taskId: "active", status: "running", logCursor: 0 };
  const empty = { taskId: selected.taskId, start: 0, cursor: 0, log: "" };
  assert.equal(nextLogCursor(selected, empty, false), undefined);
  const first = { ...empty, log: "ok", cursor: 2 };
  const tick = { ...selected, logCursor: first.cursor };
  assert.equal(nextLogCursor(tick, empty, false), 0);
  assert.equal(nextLogCursor(tick, first, false), undefined);
  const done = { ...selected, status: "passed", logCursor: 9 };
  assert.equal(nextLogCursor(done, first, false), 2);
  const last = { ...first, start: first.cursor, log: "测试\n", cursor: done.logCursor };
  const full = mergeTaskLog(first, last);
  assert.deepEqual(full, { ...last, start: 0, log: "ok测试\n" });
  assert.equal(nextLogCursor(done, full, false), undefined);
  assert.equal(nextLogCursor(done, full, true), undefined);
  assert.equal(nextLogCursor(done, last, true), null);
  assert.equal(nextLogCursor({ ...done, status: "running" }, last, true), undefined);
  assert.equal(nextLogCursor({ ...done, stale: true }, first, false), undefined);
  assert.equal(nextLogCursor({ ...done, taskId: "different" }, first, false), undefined);
});

test("task log tails preserve UTF-8 on wrap and never merge stale, repeated or skipped bytes", () => {
  const cap = 128 * 1024;
  const current = { taskId: "a", start: 0, cursor: cap, log: "🙂" + "x".repeat(cap - 4) };
  const next = { taskId: "a", start: cap, cursor: cap + 1, log: "z" };
  const combined = mergeTaskLog(current, next);
  assert.equal(combined.start, 4);
  assert.equal(combined.log, "x".repeat(cap - 4) + "z");
  assert.equal(combined.start + Buffer.byteLength(combined.log), combined.cursor);
  assert.equal(mergeTaskLog(combined, next), combined);
  assert.equal(mergeTaskLog(combined, current), combined);
  const burst = { ...current, start: 2 * cap, cursor: 3 * cap };
  assert.equal(mergeTaskLog(combined, { ...burst, taskId: "b" }), combined);
  assert.equal(mergeTaskLog(combined, burst), burst);
});

test("matching-line drafts never include hidden output and tail drafts keep the original order", () => {
  const task = { command: "check", exitCode: 7, status: "failed" };
  const output = { log: "Private\n\x1b[31mERROR one\x1b[0m\r\nHidden\nerror TWO\n", start: 0 };
  const query = " error ";
  const visible = filterLog(cleanLog(output.log), query);
  assert.equal(visible, "ERROR one\nerror TWO");
  assert.equal(filterLog(output.log, "no such line"), "");
  const matching = taskExcerpt(task, output, true, query);
  assert.ok(matching.includes(visible));
  assert.doesNotMatch(matching, /Private|Hidden/);
  assert.match(taskExcerpt(task, output, true), /Private\nERROR one\nHidden\nerror TWO/);
  const excerpt = taskExcerpt(task, { log: "🙂" + "x".repeat(11999), start: 0 }, false);
  assert.ok(excerpt.isWellFormed());
});

test("the latest check must match the complete landing tree to be called passed", () => {
  const task = { kind: "test", startedAt: 2, status: "passed", revision: "tree" };
  const latest = { ...task, startedAt: 4, status: "running" };
  assert.deepEqual(latestChecks([task, { ...task, kind: "setup" }, latest, { ...task, kind: "server" }]), [latest]);
  assert.equal(checkLabel(task, "tree", false), "Passed");
  assert.equal(checkLabel(task, "modified", false), "Out of date");
  assert.equal(checkLabel({ ...task, revision: null }, "tree", false), "Unverified");
  assert.equal(checkLabel(latest, null, false), "Running");
  assert.equal(checkLabel({ ...task, status: "cancelled" }, null, false), "Stopped");
});
