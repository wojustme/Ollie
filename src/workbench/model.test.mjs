import test from "node:test";
import assert from "node:assert/strict";
import {
  activeTerminal, checkLabel, cleanLog, decodeCommands, failedCases, latestChecks, suggestCommands, taskExcerpt, testCounts,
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
  const text = taskExcerpt({ command: "check", log, exitCode: 42, status: "failed" }, false);
  assert.ok(text.includes("Failed (42)") && text.length < 12500);
  assert.ok(text.endsWith("\n" + "`".repeat(4)));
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
