import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { pushToast } from "../ipc/store";
import {
  decodeCommands, decodeNamedTests, suggestCommands,
  type Commands, type NamedTest, type Scope, type TaskKind,
} from "./model";

const changes = new EventTarget();
function subscribe(refresh: () => void) {
  window.addEventListener("storage", refresh);
  changes.addEventListener("saved", refresh);
  return () => {
    changes.removeEventListener("saved", refresh);
    window.removeEventListener("storage", refresh);
  };
}

function usePreference<T>(key: string, decode: (raw: string | null) => T) {
  const raw = useSyncExternalStore(subscribe, () => {
    try { return localStorage.getItem(key); } catch { return null; }
  });
  const saved = useMemo(() => decode(raw), [raw, decode]);
  function save(next: T) {
    try {
      localStorage.setItem(key, JSON.stringify(next));
      changes.dispatchEvent(new Event("saved"));
      return true;
    } catch (e) {
      pushToast(String(e), "error");
      return false;
    }
  }
  return [saved, save] as const;
}

export function useCommandSettings({ projectId, threadId }: Scope) {
  const [saved, saveCommands] = usePreference("ollie:commands:v1:" + projectId, decodeCommands);
  const [tests, saveTests] = usePreference("ollie:tests:v1:" + projectId, decodeNamedTests);
  const [edits, setEdits] = useState<Commands>({});
  const [detected, setDetected] = useState<Commands>({});
  const [discovering, setDiscovering] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void import("./FilesPanel").then(({ discoverProjectFiles }) => discoverProjectFiles({ projectId, threadId }))
      .then(({ names, packageJson }) => {
        if (live) setDetected(suggestCommands(names, packageJson));
      }).catch((e) => { if (live) setError(String(e)); })
      .finally(() => { if (live) setDiscovering(false); });
    return () => { live = false; };
  }, [projectId, threadId]);

  function save(kind: TaskKind, command?: string) {
    const next = { ...saved };
    if (command) next[kind] = command;
    else delete next[kind];
    if (saveCommands(next)) setEdits((prev) => ({ ...prev, [kind]: undefined }));
  }

  function updateTest(previous: string | undefined, next?: NamedTest) {
    const updated = tests.filter((entry) => entry.name !== previous);
    if (next) updated.splice(previous ? tests.findIndex((entry) => entry.name === previous) : updated.length, 0, next);
    return saveTests(updated);
  }

  return { saved, tests, updateTest, edits, setEdits, detected, discovering, error, save };
}
