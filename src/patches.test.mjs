import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDiffFileTree,
  buildFoldedSplitDiffRows,
  buildSplitDiffRows,
  computeIntralineMap,
  createPatchLoader,
  flattenDiffFileTree,
  foldContextRows,
  parseUnifiedPatch,
  patchWindow,
  ROW_HEIGHT,
  reviewKey,
} from "./ipc/patches.ts";

test("review marks follow both file revisions, independent of unrelated edits", () => {
  const file = { path: "name", oldPath: null, status: "modified", reviewKey: "before after" };
  const key = reviewKey(file, "main", "tree1");
  assert.equal(reviewKey(file, "main", "tree2"), key);
  assert.notEqual(reviewKey({ ...file, reviewKey: "before changed" }, "main", "tree2"), key);
  assert.notEqual(reviewKey({ ...file, oldPath: "old" }, "main", "tree1"), key);
  const legacy = { ...file, reviewKey: undefined };
  assert.notEqual(reviewKey(legacy, "main", "tree1"), reviewKey(legacy, "main", "tree2"));
});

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

test("foldContextRows leaves short context runs intact and collapses runs > 2*radius+2", () => {
  const shortPatch = [
    "@@ -1,10 +1,10 @@",
    "+before",
    ...Array.from({ length: 8 }, (_, i) => ` ctx-${i + 1}`),
    "+after",
  ].join("\n");
  const { rows: shortRows } = parseUnifiedPatch(shortPatch);
  const shortFolded = foldContextRows(shortRows, new Set(), 3);
  assert.equal(shortFolded.length, shortRows.length);
  assert.ok(shortFolded.every((item, idx) => item.kind === "row" && item.idx === idx));

  const longPatch = [
    "@@ -1,14 +1,14 @@",
    "+before",
    ...Array.from({ length: 9 }, (_, i) => ` ctx-${i + 1}`),
    "-old",
    "+new",
  ].join("\n");
  const { rows: longRows } = parseUnifiedPatch(longPatch);
  const longFolded = foldContextRows(longRows, new Set(), 3);
  const gaps = longFolded.filter((item) => item.kind === "gap");
  assert.equal(gaps.length, 1);
  assert.deepEqual(gaps[0], {
    kind: "gap",
    gapId: 0,
    startIdx: 5,
    endIdx: 8,
    count: 3,
  });
  // Rows after the gap still carry their original index in `longRows`
  const tailRows = longFolded.slice(longFolded.indexOf(gaps[0]) + 1);
  assert.deepEqual(
    tailRows.map((item) => (item.kind === "row" ? [item.idx, item.row.type, item.row.text] : null)),
    [
      [8, "ctx", " ctx-7"],
      [9, "ctx", " ctx-8"],
      [10, "ctx", " ctx-9"],
      [11, "del", "-old"],
      [12, "add", "+new"],
    ]
  );
});

test("foldContextRows expands individual gaps independently and respects custom contextRadius", () => {
  const patch = [
    "@@ -1,26 +1,26 @@",
    "+first",
    ...Array.from({ length: 12 }, (_, i) => ` a-${i + 1}`),
    "+middle",
    ...Array.from({ length: 11 }, (_, i) => ` b-${i + 1}`),
    "+last",
  ].join("\n");
  const { rows } = parseUnifiedPatch(patch);
  const allFolded = foldContextRows(rows, new Set(), 3);
  const initialGaps = allFolded.filter((item) => item.kind === "gap");
  assert.equal(initialGaps.length, 2);
  assert.equal(initialGaps[0].gapId, 0);
  assert.equal(initialGaps[0].count, 6);
  assert.equal(initialGaps[1].gapId, 1);
  assert.equal(initialGaps[1].count, 5);

  // Expanding only gap 0 restores its 6 rows while keeping gap 1 collapsed with the same gapId
  const expandFirst = foldContextRows(rows, new Set([0]), 3);
  const remainingGaps = expandFirst.filter((item) => item.kind === "gap");
  assert.equal(remainingGaps.length, 1);
  assert.equal(remainingGaps[0].gapId, 1);
  assert.equal(remainingGaps[0].count, 5);
  assert.equal(expandFirst.length, allFolded.length + 6 - 1);

  // Expanding both restores every original row in order
  const expandAll = foldContextRows(rows, new Set([0, 1]), 3);
  assert.equal(expandAll.length, rows.length);
  assert.ok(expandAll.every((item, idx) => item.kind === "row" && item.idx === idx));

  // Custom radius = 0 folds any contiguous ctx run of length >= 3 completely
  const zeroRadius = foldContextRows(
    parseUnifiedPatch(["@@ -1,5 +1,5 @@", "+x", " c1", " c2", " c3", "+y"].join("\n")).rows,
    new Set(),
    0
  );
  assert.deepEqual(
    zeroRadius.map((item) => (item.kind === "gap" ? ["gap", item.startIdx, item.endIdx, item.count] : [item.row.type, item.idx])),
    [
      ["hunk", 0],
      ["add", 1],
      ["gap", 2, 5, 3],
      ["add", 5],
    ]
  );
});

test("buildDiffFileTree compacts single-child directories, sorts dirs before files, and aggregates stats", () => {
  const entry = (path, additions = 1, deletions = 0, status = "modified") => ({
    path,
    oldPath: null,
    status,
    additions,
    deletions,
    patch: "",
  });

  const tree = buildDiffFileTree([
    entry("README.md", 2, 1),
    entry("src/panes/GitDiffPane.tsx", 30, 5),
    entry("crates/ollie-engine/src/runner.rs", 12, 4),
    entry("crates/ollie-engine/src/lib.rs", 8, 2),
    entry("src/ipc/internal/patches.ts", 40, 10),
    entry("docs/guide.md", 5, 0, "added"),
  ]);

  // Top level: dirs sorted alphabetically before root files
  assert.deepEqual(
    tree.map((n) => [n.kind, n.name, n.path]),
    [
      ["dir", "crates/ollie-engine/src", "crates/ollie-engine/src"],
      ["dir", "docs", "docs"],
      ["dir", "src", "src"],
      ["file", "README.md", "README.md"],
    ]
  );

  // Compacted crates/ollie-engine/src aggregates stats and sorts files
  const cratesDir = tree[0];
  assert.equal(cratesDir.kind, "dir");
  assert.equal(cratesDir.fileCount, 2);
  assert.equal(cratesDir.additions, 20);
  assert.equal(cratesDir.deletions, 6);
  assert.deepEqual(
    cratesDir.children.map((c) => c.name),
    ["lib.rs", "runner.rs"]
  );

  // Single file under docs/ does NOT merge the file into the dir
  const docsDir = tree[1];
  assert.equal(docsDir.kind, "dir");
  assert.equal(docsDir.children.length, 1);
  assert.equal(docsDir.children[0].kind, "file");
  assert.equal(docsDir.children[0].name, "guide.md");

  // Branching under src/ compacts nested single-child chains independently
  const srcDir = tree[2];
  assert.equal(srcDir.kind, "dir");
  assert.equal(srcDir.fileCount, 2);
  assert.equal(srcDir.additions, 70);
  assert.equal(srcDir.deletions, 15);
  assert.deepEqual(
    srcDir.children.map((c) => [c.kind, c.name, c.path]),
    [
      ["dir", "ipc/internal", "src/ipc/internal"],
      ["dir", "panes", "src/panes"],
    ]
  );

  // flattenDiffFileTree respects collapsed directories and tracks depth
  const openFlat = flattenDiffFileTree(tree, new Set());
  assert.deepEqual(
    openFlat.map((r) => [r.kind, r.node.name, r.depth]),
    [
      ["dir", "crates/ollie-engine/src", 0],
      ["file", "lib.rs", 1],
      ["file", "runner.rs", 1],
      ["dir", "docs", 0],
      ["file", "guide.md", 1],
      ["dir", "src", 0],
      ["dir", "ipc/internal", 1],
      ["file", "patches.ts", 2],
      ["dir", "panes", 1],
      ["file", "GitDiffPane.tsx", 2],
      ["file", "README.md", 0],
    ]
  );

  const collapsedFlat = flattenDiffFileTree(tree, new Set(["crates/ollie-engine/src", "src"]));
  assert.deepEqual(
    collapsedFlat.map((r) => [r.kind, r.node.name, r.kind === "dir" ? r.collapsed : null]),
    [
      ["dir", "crates/ollie-engine/src", true],
      ["dir", "docs", false],
      ["file", "guide.md", null],
      ["dir", "src", true],
      ["file", "README.md", null],
    ]
  );

  // Empty inputs and Windows backslash / relative `./` paths normalize cleanly
  assert.deepEqual(buildDiffFileTree([]), []);
  const winTree = buildDiffFileTree([entry(".\\pkg\\sub\\index.ts", 3, 1)]);
  assert.equal(winTree.length, 1);
  assert.equal(winTree[0].kind, "dir");
  assert.equal(winTree[0].name, "pkg/sub");
  assert.equal(winTree[0].path, "pkg/sub");
  assert.equal(winTree[0].children[0].name, "index.ts");
  assert.equal(winTree[0].children[0].path, ".\\pkg\\sub\\index.ts");
});

test("computeIntralineMap highlights paired changes, skips full rewrites, and handles uneven blocks", () => {
  const { rows } = parseUnifiedPatch(
    [
      "@@ -1,6 +1,7 @@",
      " unchanged",
      "-const total = oldCount + 1;",
      "-completely unrelated old text xyz",
      "+const total = newCount + 1;",
      "+999999999999999999999999999999999",
      "+extra added line",
    ].join("\n")
  );
  const map = computeIntralineMap(rows);

  // First del/add pair shares prefix & suffix, emphasizing only "old" vs "new"
  assert.deepEqual(map.get(2), [
    { text: "const total = ", emphasized: false },
    { text: "old", emphasized: true },
    { text: "Count + 1;", emphasized: false },
  ]);
  assert.deepEqual(map.get(4), [
    { text: "const total = ", emphasized: false },
    { text: "new", emphasized: true },
    { text: "Count + 1;", emphasized: false },
  ]);

  // Second pair shares almost nothing -> no emphasis
  assert.deepEqual(map.get(3), [{ text: "completely unrelated old text xyz", emphasized: false }]);
  assert.deepEqual(map.get(5), [{ text: "999999999999999999999999999999999", emphasized: false }]);

  // Unpaired extra add line and context lines are not in the map
  assert.equal(map.has(1), false);
  assert.equal(map.has(6), false);

  // Blocks larger than 64 pairs are skipped for performance
  const hugeRows = parseUnifiedPatch(
    [
      "@@ -1,65 +1,65 @@",
      ...Array.from({ length: 65 }, (_, i) => `-let value_${i} = old_${i};`),
      ...Array.from({ length: 65 }, (_, i) => `+let value_${i} = new_${i};`),
    ].join("\n")
  ).rows;
  assert.equal(computeIntralineMap(hugeRows).size, 0);
});

test("buildSplitDiffRows pairs uneven blocks and buildFoldedSplitDiffRows preserves gaps and original indices", () => {
  const { rows } = parseUnifiedPatch(
    [
      "diff --git a/f.ts b/f.ts",
      "@@ -1,14 +1,16 @@",
      "-oldA",
      "-oldB",
      "+newA",
      ...Array.from({ length: 10 }, (_, i) => ` ctx-${i + 1}`),
      "+soloAdd",
      "-finalOld",
      "+finalNew",
    ].join("\n")
  );

  // Standard buildSplitDiffRows
  const split = buildSplitDiffRows(rows);
  assert.equal(split[0].kind, "meta");
  assert.equal(split[1].kind, "hunk");
  assert.equal(split[2].kind, "pair");
  assert.equal(split[2].left?.row.text, "-oldA");
  assert.equal(split[2].right?.row.text, "+newA");
  assert.equal(split[3].kind, "pair");
  assert.equal(split[3].left?.row.text, "-oldB");
  assert.equal(split[3].right, undefined);

  // Folded split rows preserve gap and keep original row indices aligned with computeIntralineMap
  const intraline = computeIntralineMap(rows);
  const folded = foldContextRows(rows, new Set(), 3);
  const foldedSplit = buildFoldedSplitDiffRows(folded);
  const gapRow = foldedSplit.find((r) => r.kind === "gap");
  assert.ok(gapRow);
  assert.equal(gapRow.gapId, 0);
  assert.equal(gapRow.count, 4);

  // Standalone add after folded gap has left=undefined, right=soloAdd
  const soloRow = foldedSplit.find((r) => r.kind === "pair" && r.right?.row.text === "+soloAdd");
  assert.ok(soloRow);
  assert.equal(soloRow.left, undefined);

  // Final del/add pair after gap retains exact indices into `rows` and `intraline`
  const finalPair = foldedSplit.at(-1);
  assert.equal(finalPair?.kind, "pair");
  assert.equal(finalPair?.left?.row.text, "-finalOld");
  assert.equal(finalPair?.right?.row.text, "+finalNew");
  assert.equal(rows[finalPair.left.idx].text, "-finalOld");
  assert.equal(rows[finalPair.right.idx].text, "+finalNew");
  assert.ok(intraline.has(finalPair.left.idx));
  assert.ok(intraline.has(finalPair.right.idx));
});
