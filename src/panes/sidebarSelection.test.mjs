import test from "node:test";
import assert from "node:assert/strict";
import {
  getBatchArchiveAction,
  getGroupSelectionState,
  pruneSelection,
  toggleGroupSelection,
  toggleThreadSelection,
} from "./sidebarSelection.ts";

test("pruneSelection drops removed thread IDs while preserving existing ones", () => {
  const selected = new Set(["a", "b", "c"]);
  const existing = new Set(["b", "c", "d"]);
  assert.deepEqual([...pruneSelection(selected, existing)], ["b", "c"]);
});

test("toggleThreadSelection toggles single item and updates anchor", () => {
  const order = ["t1", "t2", "t3", "t4"];
  const r1 = toggleThreadSelection(new Set(), "t2", order, null, false);
  assert.deepEqual([...r1.next], ["t2"]);
  assert.equal(r1.anchor, "t2");

  const r2 = toggleThreadSelection(r1.next, "t2", order, r1.anchor, false);
  assert.deepEqual([...r2.next], []);
  assert.equal(r2.anchor, "t2");
});

test("toggleThreadSelection supports Shift+Click range selection and deselection", () => {
  const order = ["t1", "t2", "t3", "t4", "t5"];
  // Anchor t2 is selected -> Shift+Click t4 selects t2..t4
  const r1 = toggleThreadSelection(new Set(["t2"]), "t4", order, "t2", true);
  assert.deepEqual([...r1.next].sort(), ["t2", "t3", "t4"]);
  assert.equal(r1.anchor, "t2");

  // Reverse direction: anchor t4 selected -> Shift+Click t1 selects t1..t4
  const r2 = toggleThreadSelection(new Set(["t4"]), "t1", order, "t4", true);
  assert.deepEqual([...r2.next].sort(), ["t1", "t2", "t3", "t4"]);

  // Anchor t2 is unselected -> Shift+Click t4 deselects t2..t4
  const r3 = toggleThreadSelection(
    new Set(["t1", "t3", "t4", "t5"]),
    "t4",
    order,
    "t2",
    true
  );
  assert.deepEqual([...r3.next].sort(), ["t1", "t5"]);

  // Missing anchor in visibleOrder falls back to normal toggle
  const r4 = toggleThreadSelection(new Set(["t1"]), "t3", order, "hidden", true);
  assert.deepEqual([...r4.next].sort(), ["t1", "t3"]);
  assert.equal(r4.anchor, "t3");
});

test("group selection helpers compute tri-state and toggle cleanly", () => {
  const group = ["a", "b", "c"];
  assert.equal(getGroupSelectionState(new Set(), group), "none");
  assert.equal(getGroupSelectionState(new Set(["a"]), group), "partial");
  assert.equal(getGroupSelectionState(new Set(["a", "b", "c"]), group), "all");
  assert.equal(getGroupSelectionState(new Set(["a"]), []), "none");

  const added = toggleGroupSelection(new Set(["a", "x"]), group);
  assert.deepEqual([...added].sort(), ["a", "b", "c", "x"]);

  const removed = toggleGroupSelection(added, group);
  assert.deepEqual([...removed].sort(), ["x"]);
});

test("getBatchArchiveAction archives active/mixed selections and restores all-archived selections", () => {
  assert.deepEqual(getBatchArchiveAction([]), {
    targetArchived: true,
    affectedIds: [],
  });

  assert.deepEqual(
    getBatchArchiveAction([
      { threadId: "a", archived: false },
      { threadId: "b", archived: false },
    ]),
    { targetArchived: true, affectedIds: ["a", "b"] }
  );

  // Mixed selection archives only the unarchived threads
  assert.deepEqual(
    getBatchArchiveAction([
      { threadId: "a", archived: false },
      { threadId: "b", archived: true },
    ]),
    { targetArchived: true, affectedIds: ["a"] }
  );

  // All-archived selection switches to Restore
  assert.deepEqual(
    getBatchArchiveAction([
      { threadId: "a", archived: true },
      { threadId: "b", archived: true },
    ]),
    { targetArchived: false, affectedIds: ["a", "b"] }
  );
});
