import type { AttachmentRef } from "./types";

type Operation = "stage" | "send" | "steer";

interface Draft {
  prompt: string;
  revision: number;
  attachments: AttachmentRef[];
  pending?: { kind: Operation };
}

const EMPTY: Draft = { prompt: "", revision: 0, attachments: [] };

// Only retain text and attachment receipts in memory. The review toggle and
// CLI settings belong to the current composer, not to a saved draft.
export function createDraftCache(maxDrafts = 32, maxChars = 2 * 1024 * 1024) {
  const entries = new Map<string, Draft>();
  const listeners = new Map<string, Set<() => void>>();

  // Never evict an open editor or the target of an outstanding IPC reply.
  function trim() {
    let count = 0;
    let chars = 0;
    for (const [id, draft] of [...entries].reverse()) {
      if (listeners.has(id) || draft.pending) continue;
      if (count >= maxDrafts || chars + draft.prompt.length > maxChars) {
        entries.delete(id);
      } else {
        count++;
        chars += draft.prompt.length;
      }
    }
  }

  function write(id: string, next: Draft) {
    entries.delete(id);
    if (next.prompt || next.attachments.length || next.pending) entries.set(id, next);
    const active = listeners.get(id);
    if (active) active.forEach((listener) => listener());
    else trim();
  }

  function forThread(id: string) {
    const read = () => entries.get(id) ?? EMPTY;
    return {
      read,
      subscribe(listener: () => void) {
        const active = listeners.get(id) ?? new Set();
        listeners.set(id, active);
        active.add(listener);
        const current = entries.get(id);
        if (current) {
          entries.delete(id);
          entries.set(id, current);
        }
        return () => {
          active.delete(listener);
          if (!active.size) {
            listeners.delete(id);
            trim();
          }
        };
      },
      setPrompt(prompt: string) {
        const draft = read();
        write(id, { ...draft, prompt, revision: draft.revision + 1 });
      },
      remove(file: AttachmentRef) {
        const draft = read();
        if (!draft.pending) write(id, { ...draft, attachments: draft.attachments.filter((f) => f !== file) });
      },
      // Bind completion to the exact snapshot shown at invocation. An old
      // picker or IPC acknowledgement cannot resurrect a deleted draft.
      begin(snapshot: Draft, kind: Operation) {
        if (snapshot !== read() || snapshot.pending) return;
        const pending = { kind };
        write(id, { ...snapshot, pending });
        return (accepted: boolean, added: AttachmentRef[] = []) => {
          const current = read();
          if (current.pending !== pending) return;
          const next = { ...current, pending: undefined };
          if (accepted) {
            if (kind === "stage") next.attachments = [...current.attachments, ...added];
            if (kind === "send") next.attachments = [];
            if (kind !== "stage" && current.revision === snapshot.revision) next.prompt = "";
          }
          write(id, next);
        };
      },
    };
  }

  return { forThread, discard: (id: string) => write(id, EMPTY) };
}

export const composerDrafts = createDraftCache();
