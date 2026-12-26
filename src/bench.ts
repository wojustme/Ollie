// Test-only render workload. Not part of normal builds. Only generated fixtures
// are accepted. No model requests, user input, or access to production content.
import { emit } from "@tauri-apps/api/event";
import { bootstrapState, getThreadDiffSummary, getThreadFileDiff } from "./ipc/commands";
import { getState, storeActions as actions } from "./ipc/store";

const threadId = "thr_perf_long";
const now = () => performance.now();
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const report = (data: object) => emit("ollie://bench", { at: Date.now(), ...data });
const query = (s: string) => document.querySelector(s);
async function waitFor(ready: () => boolean, what: string) {
  const start = now();
  while (!ready()) {
    if (now() - start > 10000) throw new Error("Timeout " + what);
    await frame();
  }
}
function stats(data: number[]) {
  const sorted = [...data].sort((a, b) => a - b);
  const q = (p: number) => +(sorted[Math.max(0, Math.ceil(data.length * p) - 1)] ?? 0).toFixed(2);
  return { n: data.length, median: q(0.5), p95: q(0.95), max: q(1) };
}
async function phase(name: string, work: (samples: number[]) => Promise<void>) {
  await report({ start: name });
  const samples: number[] = [],
    gaps: number[] = [];
  let nodes = 0,
    patchRows = 0,
    last = now(),
    id = 0,
    hidden = false;
  const start = last;
  function tick() {
    const t = now();
    gaps.push(t - last);
    last = t;
    hidden ||= document.hidden;
    id = requestAnimationFrame(tick);
  }
  id = requestAnimationFrame(tick);
  const capture = () => {
    nodes = Math.max(nodes, document.getElementsByTagName("*").length);
    patchRows = Math.max(patchRows, document.getElementsByClassName("diff-line-code").length);
  };
  const timer = setInterval(capture, 200);
  await work(samples);
  await frame();
  cancelAnimationFrame(id);
  clearInterval(timer);
  capture();
  await report({
    end: name,
    ms: Math.round(now() - start),
    frames: stats(gaps),
    over50: gaps.filter((g) => g > 50).length,
    over100: gaps.filter((g) => g > 100).length,
    operations: stats(samples),
    hidden,
    nodes,
    patchRows,
    history: getState().turnsByThread[threadId]?.length,
    files: getState().diffCountByThread[threadId],
  });
}
async function run() {
  await actions.init();
  if (
    getState().activeThreadId !== threadId ||
    !getState().projects.some((p) => p.projectId === "proj_perf")
  )
    return;
  await waitFor(() => !!query('[data-turn-seq="5000"]'), "startup");
  await report({ ready: Math.round(now()) });
  await delay(1300);
  await phase("idle", async () => delay(2500));
  for (let round = 1; round <= 3; round++) {
    await phase("history" + round, async (samples) => {
      for (let n = 1; n <= 30; n++) {
        const seq = n === 30 ? 5000 : 1 + ((n * 733) % 4900);
        const t = now();
        actions.selectThread(threadId, { turnSeq: seq });
        await waitFor(() => !!query('[data-turn-seq="' + seq + '"]'), "turn " + seq);
        await frame();
        samples.push(now() - t);
        await delay(35);
      }
    });
    await phase("switch" + round, async (samples) => {
      for (let n = 0; n < 100; n++) {
        const activeAgentId = n % 2 ? "codex" : "antigravity";
        const t = now();
        await actions.updateThread({
          threadId,
          activeAgentId,
          activeModelId: null,
          reasoningEffort: null,
          inferenceSpeed: null,
        });
        await frame();
        if (getState().threads.find((t) => t.threadId === threadId)?.activeAgentId !== activeAgentId)
          throw new Error("wrong agent");
        samples.push(now() - t);
        await delay(22);
      }
    });
    await phase("diff" + round, async (samples) => {
      for (let i = 0; i < 4; i++) {
        const t = now();
        actions.setActiveTab("diff");
        await waitFor(() => !!query(".diff-viewer-wrap .diff-line-code"), "patch");
        await frame();
        if (!query(".diff-line-code")?.textContent?.includes("0000-large.ts"))
          throw new Error("wrong initial file");
        samples.push(now() - t);
        await delay(270);
        if (i !== 3) {
          actions.setActiveTab("approvals");
          await frame();
          await frame();
        }
      }
    });
    await phase("files" + round, async (samples) => {
      for (let i = 0; i < 36; i++) {
        const idx = (i + 1) % 6;
        const t = now();
        const path = document
          .querySelectorAll(":is(.diff-tree-file-btn, .diff-file-select-btn)[title]")
          [idx]?.getAttribute("title");
        if (!path || !window.ollieBenchSelect) throw new Error("missing patch");
        window.ollieBenchSelect(path);
        await waitFor(
          () =>
            !!query(".diff-viewer-wrap .diff-line-code") &&
            query(
              ":is(.diff-tree-file-row.active .diff-tree-file-btn, .diff-file-row.active .diff-file-select-btn)[title]",
            )?.getAttribute("title") === path,
          "file",
        );
        await frame();
        if (!query(".diff-line-code")?.textContent?.includes(path)) throw new Error("stale patch");
        samples.push(now() - t);
        await delay(32);
      }
    });
    await phase("scroll" + round, async (samples) => {
      const pane = query(".diff-viewer-wrap")!;
      const height = pane.scrollHeight - pane.clientHeight;
      if (height < 20000) throw new Error("unexpected patch height");
      for (let i = 1; i <= 180; i++) {
        const t = now();
        pane.scrollTop = height * (1 - Math.abs(90 - i) / 90);
        await frame();
        samples.push(now() - t);
        if (i === 90)
          await waitFor(() => !!pane.textContent?.includes("diff truncated"), "end of patch");
      }
      await waitFor(
        () => !!query(".diff-line-code")?.textContent?.includes("0000-large.ts"),
        "top of patch",
      );
    });
    actions.setActiveTab("chat");
    await waitFor(() => !!query('[data-turn-seq="5000"]'), "return");
    await delay(450);
  }
  await phase("burst", async (samples) => {
    for (let n = 0; n < 60; n++) {
      const t = now();
      const writes = Array.from({ length: 21 }, (_, i) =>
        actions.updateThread({
          threadId,
          activeAgentId: (n + i) % 2 ? "codex" : "antigravity",
          activeModelId: null,
          reasoningEffort: null,
          inferenceSpeed: null,
        }),
      );
      await Promise.all(writes);
      await frame();
      if (
        getState().threads.find((t) => t.threadId === threadId)?.activeAgentId !==
        (n % 2 ? "codex" : "antigravity")
      )
        throw new Error("stale selection");
      samples.push(now() - t);
      await delay(20);
    }
    if ((await bootstrapState()).threads.find((t) => t.threadId === threadId)?.activeAgentId !== "codex")
      throw new Error("preference not saved");
  });
  await phase("settled", async () => delay(2500));
  // Paired native IPC comparison, independent of panel rendering. Alternate
  // order to avoid consistently giving one variant a warmer Git cache.
  const separate: number[] = [],
    combined: number[] = [];
  for (let n = 0; n < 6; n++) {
    const results: string[] = [];
    for (const preview of [!!(n % 2), !(n % 2)]) {
      const t = now();
      const diff = await getThreadDiffSummary(threadId, null, preview ? "" : undefined);
      const file = diff.files[0]!;
      const text = preview
        ? file.patch
        : (await getThreadFileDiff(threadId, null, file.path, file.oldPath, diff.headRef, true))
            .files[0]!.patch;
      (preview ? combined : separate).push(now() - t);
      results.push(text);
    }
    if (!results[0] || results[0] !== results[1]) throw new Error("preview mismatch");
  }
  await report({ separate: stats(separate), combined: stats(combined) });
  const details = query('[data-turn-seq="5000"] details') as HTMLDetailsElement | null;
  const code = details?.querySelector("code[data-folded]");
  if (!details || !code || code.textContent) throw new Error("folded code was eagerly mounted");
  details.open = true;
  await waitFor(() => !!code.textContent?.includes("case_05000_087"), "expanded body");
  details.open = false;
  await waitFor(() => !code.textContent, "release collapsed body");
  await report({ lazyCode: true });
  // Only the isolated fixture can opt into provider discovery. No model
  // prompts, and restore the original preference even on a failed check.
  if (import.meta.env.VITE_OLLIE_POLICY_BENCH === "1") {
    const saved = getState().settings.performanceMode;
    try {
      await actions.updateSettings({ performanceMode: "eco" });
      actions.setActiveTab("diff");
      await waitFor(() => !!query(".diff-line-code"), "Eco diff");
      await delay(1000);
      if (window.ollieBenchCached?.(1)) throw new Error("unexpected Eco preload");
      await actions.updateSettings({ performanceMode: "performance" });
      await waitFor(() => !!window.ollieBenchCached?.(1), "idle patch preload");
      for (const id of ["codex", "antigravity"]) {
        if (!getState().doctorItems.some((x) => x.agentId === id && x.installed)) continue;
        await waitFor(() => !!getState().modelsLiveByAgent[id], id + " model discovery");
      }
      await report({ preload: true, modelsLive: getState().modelsLiveByAgent });
      actions.setActiveTab("chat");
    } finally {
      await actions.updateSettings({ performanceMode: saved });
    }
  }
  await report({ done: true });
}
void run().catch((e) => report({ failed: String(e) }));
