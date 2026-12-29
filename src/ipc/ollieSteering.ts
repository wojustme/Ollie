// Plan revisions are user instructions. Only the runner can publish an
// updated checklist or mark steps completed.
const planHeaders = [
  "请按以下顺序调整本轮计划，保留已完成的进度，更新任务清单后继续执行。",
  "Revise this turn's plan in the order below. Keep completed work, update the checklist and continue.",
];

export const STEER_BYTES = 4096;

export function steeringInput(draft: string, plan: boolean, zh: boolean) {
  const lines = draft.split("\n").map(line => line.trim()).filter(Boolean);
  const note = plan ? [planHeaders[zh ? 0 : 1], ...lines].join("\n") : draft.trim();
  const bytes = new TextEncoder().encode(note).length;
  const issue = !lines.length ? "empty"
    : plan && (lines.length > 12 || lines.some(line => [...line].length > 160 || /\p{Cc}/u.test(line))) ? "steps"
    : bytes > STEER_BYTES ? "size" : null;
  return { note, bytes, issue };
}

export function previewRevision(note: string) {
  const [header, ...lines] = note.split("\n");
  return header && planHeaders.includes(header) ? lines : [];
}
