import type { PrototypeRevision, PrototypeSummary, TurnRecord } from "../ipc/generated.ts";
import { selectionInPrompt } from "./model.ts";
import { prototypeFixture } from "./fixture.ts";

const revisions: PrototypeRevision[] = [];

export function previewPrototypes(threadId: string, turns: readonly TurnRecord[]): PrototypeSummary[] {
  const retained = new Set(turns.map(t => t.turnId));
  return revisions.filter(r => r.summary.threadId === threadId && retained.has(r.summary.turnId)).map(r => ({ ...r.summary }));
}

export function previewPrototype(threadId: string, prototypeId: string, version: number, turns: readonly TurnRecord[]): PrototypeRevision {
  const visible = previewPrototypes(threadId, turns);
  const item = revisions.find(r => r.summary.threadId === threadId && r.summary.prototypeId === prototypeId && r.summary.version === version &&
    visible.some(v => v.prototypeId === prototypeId && v.version === version));
  if (!item) throw new Error("Prototype version not found in this conversation.");
  return structuredClone(item);
}

export function publishPreviewPrototype(turn: TurnRecord, turns: readonly TurnRecord[]): PrototypeSummary {
  const items = previewPrototypes(turn.threadId, turns);
  const selection = selectionInPrompt(turn.prompt, items);
  const prior = items.filter(i => !selection || i.prototypeId === selection.target.item.prototypeId).at(-1);
  const summary: PrototypeSummary = {
    threadId: turn.threadId, turnId: turn.turnId,
    prototypeId: prior?.prototypeId ?? `proto_${crypto.randomUUID().replaceAll("-", "")}`,
    version: (prior?.version ?? 0) + 1, title: "Ollie 远程控制 · 交互概念", createdAt: new Date().toISOString(),
  };
  const dark = /深色|暗色|dark/i.test(turn.prompt);
  let html = prototypeFixture(dark);
  if (selection) {
    // The local fixture demonstrates scope, without interpreting arbitrary instructions.
    const { item } = selection.target;
    const original = previewPrototype(turn.threadId, item.prototypeId, item.version, turns);
    const accent = dark ? "#192031" : "#285bb4";
    const selectors = selection.targets.map(t => t.selector).join(",");
    html = original.html.replace("</head>", `<style>${selectors}{background:${accent}!important;color:white!important;box-shadow:0 0 0 3px #94b7f8}</style></head>`);
  }
  revisions.push({ summary, html });
  return summary;
}

export function forkPreviewPrototypes(sourceId: string, original: readonly TurnRecord[], copied: readonly TurnRecord[]) {
  for (const revision of [...revisions]) {
    if (revision.summary.threadId !== sourceId) continue;
    const seq = original.find(t => t.turnId === revision.summary.turnId)?.seq;
    const turn = copied.find(t => t.seq === seq);
    if (turn) revisions.push({ ...revision, summary: { ...revision.summary, threadId: turn.threadId, turnId: turn.turnId } });
  }
}

export function prunePreviewPrototypes(threadId: string, turns: readonly TurnRecord[]) {
  const retained = new Set(turns.map(t => t.turnId));
  for (let i = revisions.length - 1; i >= 0; i--) {
    const item = revisions[i]!;
    if (item.summary.threadId === threadId && !retained.has(item.summary.turnId)) revisions.splice(i, 1);
  }
}

export function restorePreviewPrototype(threadId: string, prototypeId: string, version: number, baseVersion: number, turns: readonly TurnRecord[]) {
  const source = previewPrototype(threadId, prototypeId, version, turns);
  const items = previewPrototypes(threadId, turns);
  const latest = items.filter(item => item.prototypeId === prototypeId).at(-1);
  const turn = turns.at(-1);
  if (!turn || version >= baseVersion || latest?.version !== baseVersion || items.length >= 512 ||
    turns.some(t => t.status === "running" || t.status === "pending")) throw new Error("Cannot restore this version.");
  const summary = { ...source.summary, turnId: turn.turnId, version: baseVersion + 1, restoredFrom: version, createdAt: new Date().toISOString() };
  revisions.push({ summary, html: source.html });
  return { ...summary };
}

export function renamePreviewPrototype(
  threadId: string,
  prototypeId: string,
  title: string,
  turns: readonly TurnRecord[],
): PrototypeSummary {
  const trimmed = title.trim();
  if (!trimmed || trimmed.length > 120) throw new Error("Prototype title must be 1–120 characters.");
  const retained = new Set(turns.map(t => t.turnId));
  let latest: PrototypeSummary | null = null;
  for (const rev of revisions) {
    if (rev.summary.threadId === threadId && rev.summary.prototypeId === prototypeId && retained.has(rev.summary.turnId)) {
      rev.summary.title = trimmed;
      if (!latest || rev.summary.version > latest.version) latest = rev.summary;
    }
  }
  if (!latest) throw new Error("Prototype not found in this conversation.");
  return { ...latest };
}

export function deletePreviewPrototype(
  threadId: string,
  prototypeId: string,
  turns: readonly TurnRecord[],
): number {
  if (turns.some(t => t.status === "running" || t.status === "pending")) {
    throw new Error("Wait for running or pending turns to finish before deleting a prototype.");
  }
  let removed = 0;
  for (let i = revisions.length - 1; i >= 0; i--) {
    const rev = revisions[i]!;
    if (rev.summary.threadId === threadId && rev.summary.prototypeId === prototypeId) {
      revisions.splice(i, 1);
      removed++;
    }
  }
  if (removed === 0) throw new Error("Prototype not found in this conversation.");
  return removed;
}

export function copyPreviewPrototypeToThread(
  sourceThreadId: string,
  prototypeId: string,
  version: number,
  sourceTurns: readonly TurnRecord[],
  targetThreadId: string,
  targetTurnId: string,
): PrototypeSummary {
  const source = previewPrototype(sourceThreadId, prototypeId, version, sourceTurns);
  const summary: PrototypeSummary = {
    threadId: targetThreadId,
    turnId: targetTurnId,
    prototypeId: `proto_${crypto.randomUUID().replaceAll("-", "")}`,
    version: 1,
    title: source.summary.title,
    createdAt: new Date().toISOString(),
  };
  revisions.push({ summary, html: source.html });
  return { ...summary };
}
