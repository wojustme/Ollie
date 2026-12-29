import assert from "node:assert/strict";
import test from "node:test";
import { buildDiffFileTree, buildFoldedSplitDiffRows, foldContextRows, parseUnifiedPatch } from "../ipc/patches.ts";
import { preferredDiffWidth, diffLayout, diffFilesLayout } from "../ipc/diffLayout.ts";
import {
  adjacentFile,
  directoryProgress,
  filterDiffFiles,
  formatReviewCommentsPrompt,
  ignoreWhitespaceRows,
  remapPatchRow,
  visibleDiffTree,
} from "./diffReview.ts";

test("missing or invalid drawer preferences use 540px; saved sizes are bounded", () => {
  for (const raw of [null, "", "  ", "malformed", "Infinity", NaN]) {
    assert.equal(preferredDiffWidth(raw), 540);
  }
  assert.equal(preferredDiffWidth("360"), 420);
  assert.equal(preferredDiffWidth("682.5"), 683);
  assert.equal(preferredDiffWidth(1200), 960);
});

test("the actual workspace width controls fallback and clamps without changing the saved preference", () => {
  const available = 1380 - 276;
  assert.equal(diffLayout(available, 540).width, 540);
  assert.deepEqual(diffLayout(available, 900), { canSplit: true, max: 584, width: 584 });
  assert.equal(diffLayout(1280 - 420, 540).canSplit, false);
  assert.equal(diffLayout(1280, 540).width, 540);
  assert.equal(diffLayout(939, 540).canSplit, false);
  assert.equal(diffLayout(940, 540).width, 420);
  assert.equal(diffFilesLayout(719, 248).canDock, false);
  assert.equal(diffFilesLayout(720, 440).width, 220);
  assert.equal(diffFilesLayout(950, 440).width, 440);
});

const files = [
  { path: "lib/a/open.ts" },
  { path: "lib/b/done.ts", oldPath: "old/name.ts" },
  { path: "lib/other.ts" },
  { path: "README" }
];
const reviewed = new Set(["lib/b/done.ts"]);

test("an unreviewed sibling never skips completed directories or changes the global denominator", () => {
  const progress = directoryProgress(buildDiffFileTree(files), reviewed);
  assert.deepEqual(progress.get("lib/b"), { reviewed: 1, total: 1 });
  assert.deepEqual(progress.get("lib/a"), { reviewed: 0, total: 1 });
  assert.deepEqual(progress.get("lib"), { reviewed: 1, total: 3 });
  const onlyDone = filterDiffFiles(files, "DONE", reviewed, false);
  const [filteredDir] = visibleDiffTree(buildDiffFileTree(files), new Set(onlyDone));
  assert.equal(filteredDir.path, "lib");
  assert.equal(filteredDir.children.length, 1);
  assert.equal(filteredDir.children[0].path, "lib/b");
  assert.deepEqual(progress.get(filteredDir.path), { reviewed: 1, total: 3 });
});

test("file filters include old paths and combine with review state; empty results stay empty", () => {
  assert.equal(filterDiffFiles(files, " Old/NAME ", reviewed, false)[0], files[1]);
  const pending = filterDiffFiles(files, "lib/", reviewed, true);
  assert.deepEqual(pending, [files[0], files[2]]);
  assert.equal(adjacentFile(pending, files[0].path, 1), files[2]);
  assert.equal(adjacentFile(pending, files[2].path, 1), files[0]);
  assert.equal(adjacentFile(pending, null, -1), files[2]);
  const empty = filterDiffFiles(files, "old", reviewed, true);
  assert.deepEqual(empty, []);
  assert.equal(adjacentFile(empty, null, 1), null);
});

test("split view, unified view and folded context stay on the same source line", () => {
  const { rows } = parseUnifiedPatch([
    "@@ -1,14 +1,14 @@", "-a", "-b", "+A", "+B",
    ...Array(11).fill(" context"), "+end"
  ].join("\n"));
  const unified = foldContextRows(rows, new Set([0]));
  const folded = foldContextRows(rows, new Set());
  const split = buildFoldedSplitDiffRows(folded);
  assert.equal(remapPatchRow(unified, split, 4), 2);
  assert.equal(remapPatchRow(split, unified, 2), 4);
  const gap = split.findIndex((item) => item.kind === "gap");
  assert.equal(remapPatchRow(unified, split, 9), gap);
  assert.equal(remapPatchRow(split, unified, gap), 8);
  assert.equal(remapPatchRow(unified, folded, 16), folded.length - 1);
});

test("inline review comments format cleanly and ignoreWhitespace collapses formatting-only blocks", () => {
  const prompt = formatReviewCommentsPrompt(
    [
      { id: "1", path: "src/app.ts", line: 42, text: "Check null guard" },
      { id: "2", path: "src/lib.rs", line: 10, text: "Use read_conn" },
    ],
    "en-US"
  );
  assert.match(prompt, /2 code review comment/);
  assert.match(prompt, /`src\/app\.ts:L42` — Check null guard/);
  assert.match(prompt, /`src\/lib\.rs:L10` — Use read_conn/);

  const rows = [
    { type: "del", text: "  const  x = 1;", oldLine: 5, newLine: null },
    { type: "add", text: "const x = 1;", oldLine: null, newLine: 5 },
    { type: "del", text: "const y = 2;", oldLine: 6, newLine: null },
    { type: "add", text: "const y = 3;", oldLine: null, newLine: 6 },
  ];
  const folded = ignoreWhitespaceRows(rows);
  assert.equal(folded.length, 3);
  assert.equal(folded[0].type, "ctx");
  assert.equal(folded[0].oldLine, 5);
  assert.equal(folded[0].newLine, 5);
  assert.equal(folded[1].type, "del");
  assert.equal(folded[2].type, "add");
});
