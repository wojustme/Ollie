import type { ThreadRecord, UpdateThreadInput } from "./types.ts";

// Only the latest selection matters while a previous write is still in flight.
// Do not spread model settings across an agent boundary.
function combine(previous: UpdateThreadInput | undefined, input: UpdateThreadInput, agent?: string) {
  if (!previous) return input;
  if (input.activeAgentId && input.activeAgentId !== (previous.activeAgentId ?? agent)) {
    return {
      ...previous,
      activeModelId: null, reasoningEffort: null, inferenceSpeed: null,
      ...input,
    };
  }
  return { ...previous, ...input };
}

export function createThreadUpdates(
  write: (input: UpdateThreadInput) => Promise<void>,
  onError: (error: unknown) => void,
) {
  type Job = { next?: UpdateThreadInput; latest: UpdateThreadInput; done: Promise<boolean> };
  const jobs = new Map<string, Job>();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  return {
    enqueue(input: UpdateThreadInput, savedAgent?: string): Promise<boolean> {
      const id = input.threadId;
      const pending = jobs.get(id);
      if (pending) {
        const agent = pending.latest.activeAgentId ?? savedAgent;
        pending.next = combine(pending.next, input, agent);
        pending.latest = combine(pending.latest, input, agent);
        notify();
        return pending.done;
      }
      const job: Job = {
        next: input,
        latest: input,
        done: Promise.resolve().then(async () => {
          let saved = true;
          try {
            while (job.next) {
              const patch = job.next;
              job.next = undefined;
              try {
                await write(patch);
              } catch (error) {
                // Keep later edits, but don't start a waiting turn or fork on
                // preferences that may only have been partially persisted.
                saved = false;
                onError(error);
              }
            }
            return saved;
          } finally {
            jobs.delete(id);
            notify();
          }
        }),
      };
      jobs.set(id, job);
      notify();
      return job.done;
    },
    pending: (id: string) => jobs.get(id)?.done,
    latest: (id: string) => jobs.get(id)?.latest,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

// The host emits thread_updated in addition to returning the saved record.
// Both timestamps use the same UTC millisecond format. A same-ms update can
// still carry different fields, so only skip exact repeats in that case.
export function shouldApplyThreadUpdate(current: ThreadRecord, next: ThreadRecord) {
  if (next.updatedAt !== current.updatedAt) return next.updatedAt > current.updatedAt;
  return (Object.keys(next) as (keyof ThreadRecord)[]).some((key) => next[key] !== current[key]);
}
