import type { AttachmentRef } from "./types.ts";

type Operation = "stage" | "send" | "steer";

export interface ReEditTarget {
  turnSeq: number;
  previousPrompt: string;
  previousAttachments: AttachmentRef[];
}

export interface Draft {
  prompt: string;
  revision: number;
  attachments: AttachmentRef[];
  reEdit?: ReEditTarget;
  pending?: { kind: Operation };
}

const EMPTY: Draft = { prompt: "", revision: 0, attachments: [] };

// Only retain text and attachment receipts in memory. When a storageKey is
// supplied in a browser/WebView runtime, unsent prompt texts are also debounced
// to localStorage so restarting the desktop app does not lose work in progress.
export function createDraftCache(
  maxDrafts = 32,
  maxChars = 2 * 1024 * 1024,
  storageKey?: string
) {
  const entries = new Map<string, Draft>();
  const listeners = new Map<string, Set<() => void>>();
  let saveTimer: ReturnType<typeof setTimeout> | null = null;

  const storage =
    storageKey && typeof window !== "undefined" ? window.localStorage : null;

  if (storage) {
    try {
      const raw = storage.getItem(storageKey!);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") {
          for (const [id, prompt] of Object.entries(parsed)) {
            if (typeof prompt === "string" && prompt) {
              entries.set(id, { prompt, revision: 0, attachments: [] });
            }
          }
        }
      }
    } catch {
      // ignore corrupted or inaccessible storage
    }
  }

  function persistSoon() {
    if (!storage || !storageKey) return;
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        const serialized: Record<string, string> = {};
        let total = 0;
        let count = 0;
        for (const [id, draft] of [...entries].reverse()) {
          const persistedPrompt = draft.reEdit ? draft.reEdit.previousPrompt : draft.prompt;
          if (!persistedPrompt) continue;
          if (count >= maxDrafts || total + persistedPrompt.length > 256 * 1024) break;
          serialized[id] = persistedPrompt;
          total += persistedPrompt.length;
          count++;
        }
        if (count === 0) storage.removeItem(storageKey);
        else storage.setItem(storageKey, JSON.stringify(serialized));
      } catch {
        // ignore quota or storage restrictions
      }
    }, 250);
  }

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
    if (next.prompt || next.attachments.length || next.reEdit || next.pending) entries.set(id, next);
    const active = listeners.get(id);
    if (active) active.forEach((listener) => listener());
    else trim();
    persistSoon();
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
      // A failed send owns its prompt and files as one unit. Never append
      // its files to a newer draft, even an attachment-only one.
      restoreIfEmpty(prompt: string, attachments: AttachmentRef[] = []) {
        if (read() !== EMPTY) return false;
        write(id, { prompt, revision: 1, attachments: [...attachments] });
        return true;
      },
      remove(file: AttachmentRef) {
        const draft = read();
        if (!draft.pending) write(id, { ...draft, attachments: draft.attachments.filter((f) => f !== file) });
      },
      beginReEdit(turnSeq: number, prompt: string, attachments: AttachmentRef[] = []) {
        const draft = read();
        if (draft.pending) return;
        if (draft.reEdit?.turnSeq === turnSeq) return;
        const previousPrompt = draft.reEdit ? draft.reEdit.previousPrompt : draft.prompt;
        const previousAttachments = draft.reEdit
          ? draft.reEdit.previousAttachments
          : draft.attachments;
        write(id, {
          ...draft,
          prompt,
          attachments: [...attachments],
          revision: draft.revision + 1,
          reEdit: { turnSeq, previousPrompt, previousAttachments },
        });
      },
      cancelReEdit() {
        const draft = read();
        if (draft.pending || !draft.reEdit) return;
        const { previousPrompt, previousAttachments } = draft.reEdit;
        write(id, {
          ...draft,
          prompt: previousPrompt,
          attachments: previousAttachments,
          revision: draft.revision + 1,
          reEdit: undefined,
        });
      },
      clearReEdit() {
        const draft = read();
        if (draft.pending || !draft.reEdit) return;
        write(id, { ...draft, reEdit: undefined });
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
            if (kind === "send") {
              next.attachments = [];
              next.reEdit = undefined;
            }
            if (kind !== "stage" && current.revision === snapshot.revision) next.prompt = "";
          }
          write(id, next);
        };
      },
    };
  }

  return { forThread, discard: (id: string) => write(id, EMPTY) };
}

export const composerDrafts = createDraftCache(32, 2 * 1024 * 1024, "ollie:drafts:v1");
