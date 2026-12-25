import assert from "node:assert/strict";
import test from "node:test";
import { createPatchLoader, parseUnifiedPatch, patchWindow, ROW_HEIGHT } from "./ipc/patches.ts";

test("patch rows keep line numbers across headers, marker lines and multiple hunks", () => {
  const { rows } = parseUnifiedPatch([
    "diff --git a/a b/a", "--- a/a", "+++ b/a", "@@ -10,2 +12,2 @@",
    "--- removed", "\\ No newline at end of file", "+++ inserted", " context",
    "@@ -88 +90 @@", " last", "... [diff truncated for performance]",
  ].join("\n"));
  assert.deepEqual(rows.map(({ type, oldLine, newLine }) => [type, oldLine, newLine]), [
    ["meta", null, null], ["meta", null, null], ["meta", null, null],
    ["hunk", null, null], ["del", 10, null], ["meta", null, null],
    ["add", null, 12], ["ctx", 11, 13], ["hunk", null, null],
    ["ctx", 88, 90], ["meta", null, null],
  ]);
});

test("the whole patch determines the virtual table width, including offscreen tabs and CJK", () => {
  const lines = Array(1499).fill("+example");
  lines[1377] = "+\t" + "界".repeat(200);
  const { rows, width } = parseUnifiedPatch(["@@ -0,0 +1,1499 @@", ...lines].join("\n"));
  assert.equal(width, 404);
  assert.equal(rows.length, 1500);
  assert.equal(rows.at(-1).newLine, 1499);
});

function loaderFixture() {
  const requests = [];
  const shown = [];
  const errors = [];
  const load = createPatchLoader((file) => new Promise((resolve, reject) => {
    requests.push({ file, resolve, reject });
  }));
  const select = (file) => load({
    file, show: (patch) => shown.push(patch), fail: (error) => errors.push(error),
  });
  return { requests, shown, errors, select, load };
}

test("rapid selections dispatch only the latest pending request and hide stale responses", async () => {
  const { select, requests, shown, errors } = loaderFixture();
  const files = Array.from({ length: 50 }, (_, i) => ({ path: String(i) }));
  for (const file of files) select(file);
  assert.equal(requests.length, 1);
  requests[0].resolve("first");
  await Promise.resolve();
  assert.deepEqual(requests.map((r) => r.file), [files[0], files.at(-1)]);
  assert.deepEqual(shown, []);
  select(files[0]); // Cache hits need not wait for the in-flight request.
  assert.deepEqual(shown, ["first"]);
  requests[1].reject(new Error("stale"));
  await Promise.resolve();
  assert.deepEqual(errors, []);
  assert.equal(requests.length, 2);
});

test("re-selecting an in-flight file shares work, failures can retry and unmount cancels pending work", async () => {
  const { select, requests, shown, errors } = loaderFixture();
  const a = { path: "a" };
  const b = { path: "b" };
  const release = select(a);
  select(b);
  select(a);
  release();
  requests[0].reject(new Error("retry"));
  await Promise.resolve();
  assert.equal(errors.length, 1);
  assert.equal(requests.length, 1);
  select(a);
  const unmount = select(b);
  unmount();
  requests[1].resolve("stale");
  await Promise.resolve();
  assert.equal(requests.length, 2);
  assert.deepEqual(shown, []);
});

test("the eight-file LRU caches empty patches and misses on new summary entries", async () => {
  const requested = [];
  const load = createPatchLoader(async (file) => {
    requested.push(file.path);
    return "";
  });
  const select = (file) => new Promise((show, fail) => load({ file, show, fail }));
  const files = Array.from({ length: 9 }, (_, i) => ({ path: String(i) }));
  for (const file of files.slice(0, 8)) await select(file);
  assert.equal(await select(files[0]), "");
  await select(files[8]);
  await select(files[0]);
  await select(files[1]);
  await select({ ...files[0] });
  assert.deepEqual(requested, [...files.map((f) => f.path), "1", "0"]);
});

test("a speculative load is shared, never replaces the focused patch and yields to user selections", async () => {
  const { select, load, requests, shown, errors } = loaderFixture();
  const [a, b, c] = ["a", "b", "c"].map((path) => ({ path }));
  load.preload(a);
  select(a);
  load.preload(b);
  assert.equal(requests.length, 1);
  requests[0].resolve("A");
  await Promise.resolve();
  assert.deepEqual(shown, ["A"]);
  load.preload(a);
  load.preload(b);
  select(c);
  requests[1].reject(new Error("speculative failure"));
  await Promise.resolve();
  assert.deepEqual(requests.map(({ file }) => file.path), ["a", "b", "c"]);
  assert.deepEqual(errors, []);
  requests[2].resolve("C");
  await Promise.resolve();
  assert.deepEqual(shown, ["A", "C"]);
  load.preload(b);
  requests[3].resolve("B");
  await Promise.resolve();
  assert.equal(load.peek(b), "B");
  assert.deepEqual(shown, ["A", "C"]);
  load.setCapacity(2);
  assert.equal(load.peek(a), undefined);
  assert.equal(load.peek(c), "C");
  load.setCapacity(0);
  assert.equal(load.peek(c), undefined);
  load.preload(a);
  assert.equal(requests.length, 4);
});

test("trimming the background cache during a fetch cannot retain a late patch or trigger a retry", async () => {
  const { select, load, requests, shown } = loaderFixture();
  const a = { path: "a" };
  select(a);
  load.setCapacity(0);
  requests[0].resolve("A");
  await Promise.resolve();
  assert.equal(load.peek(a), undefined);
  assert.deepEqual(shown, ["A"]);
  assert.equal(requests.length, 1);
});

test("fixed diff rows always cover the viewport including trackpad overscroll and resizing", () => {
  for (const count of [0, 1, 18, 1501]) {
    for (const height of [0, 401, 716, 1400]) {
      for (let scroll = -30; scroll < count * ROW_HEIGHT + 100; scroll += 37) {
        const { first, end } = patchWindow(count, scroll, height);
        assert.ok(0 <= first && first <= end && end <= count);
        assert.ok(first * ROW_HEIGHT <= Math.max(0, scroll));
        assert.ok(end * ROW_HEIGHT >= Math.min(count * ROW_HEIGHT, scroll + height));
        assert.ok(end - first <= Math.ceil(height / ROW_HEIGHT) + 16);
      }
    }
  }
});

test("an immediate file click promotes a warmed patch but a background inspection does not", async () => {
  const { requests, load, shown } = loaderFixture();
  const [a, b, c] = ["a", "b", "c"].map((path) => ({ path }));
  load.setCapacity(2);
  for (const [i, file] of [a, b, c].entries()) {
    if (file === c) {
      assert.equal(load.cached(a), "a");
      assert.equal(load.peek(b), "b");
    }
    load.preload(file);
    requests[i].resolve(file.path);
    await Promise.resolve();
  }
  assert.equal(load.cached(a), "a");
  assert.equal(load.cached(b), undefined);
  assert.equal(load.cached(c), "c");
  assert.deepEqual(shown, []);
});
