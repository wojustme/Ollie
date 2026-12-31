import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, FolderOpen, Trash2 } from "lucide-react";
import { useI18n, type TranslationKey } from "../../i18n";
import { previewDeletion, revealInFileManager } from "../../ipc/commands";
import { pushToast, storeActions, useStoreSelector } from "../../ipc/store";
import type { DeletionEntry, ProjectRecord } from "../../ipc/types";
import { Switch } from "../Switch";
import { ExportThreadPatch } from "./ExportThreadPatch";
import { ModalShell } from "./ModalShell";

const statusLabels: Record<DeletionEntry["state"], TranslationKey> = {
  clean: "deleteClean",
  dirty: "deleteDirty",
  unmerged: "deleteUnmerged",
  dirty_unmerged: "deleteDirtyUnmerged",
  unknown: "deleteUnknown",
  shared: "deleteShared",
  remote: "deleteRemote",
  chat_empty: "deleteChatEmpty",
  chat_files: "deleteChatFiles",
};

const isProtected = (e: DeletionEntry) =>
  ["dirty", "unmerged", "dirty_unmerged", "unknown"].includes(e.state);

async function previewThreads(threadIds: string[]): Promise<DeletionEntry[]> {
  const entries: DeletionEntry[] = [];
  const chunkSize = 6;
  for (let i = 0; i < threadIds.length; i += chunkSize) {
    const batch = threadIds.slice(i, i + chunkSize);
    const results = await Promise.all(
      batch.map((id) => previewDeletion({ threadId: id }))
    );
    for (const items of results) {
      entries.push(...items);
    }
  }
  return entries;
}

function DeletionDialog({ project, threadId, threadIds, onCancel }: {
  project?: ProjectRecord;
  threadId?: string;
  threadIds?: string[];
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const threads = useStoreSelector((s) => s.threads);
  const preparingThreads = useStoreSelector((s) => s.preparingThreads);
  const [remainingIds, setRemainingIds] = useState<string[] | undefined>(threadIds);
  const [entries, setEntries] = useState<DeletionEntry[] | null>(null);
  const [failedById, setFailedById] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [keep, setKeep] = useState(true);
  const [busy, setBusy] = useState(false);
  const projectId = project?.projectId;
  const isBatch = Array.isArray(remainingIds);

  useEffect(() => {
    let current = true;
    setEntries(null);
    setKeep(true);
    setError("");
    const load = projectId
      ? previewDeletion({ projectId })
      : remainingIds
        ? previewThreads(remainingIds)
        : previewDeletion({ threadId: threadId! });
    void load
      .then((items) => { if (current) setEntries(items); })
      .catch((err) => { if (current) setError(String(err)); });
    return () => { current = false; };
  }, [threadId, projectId, remainingIds, revision]);

  const busyThreadIds = useMemo(() => {
    if (!isBatch || !remainingIds) return new Set<string>();
    const map = new Map(threads.map((th) => [th.threadId, th]));
    const active = new Set<string>();
    for (const id of remainingIds) {
      const th = map.get(id);
      if (
        preparingThreads[id] ||
        (th && ["running", "awaiting_approval", "awaiting_question"].includes(th.status))
      ) {
        active.add(id);
      }
    }
    return active;
  }, [isBatch, remainingIds, threads, preparingThreads]);

  const mustKeep = entries?.some(isProtected) ?? false;
  const hasLocalWorktrees = mustKeep || entries?.some((e) => e.state === "clean");
  const hasRemote = entries?.some((e) => e.state === "remote") ?? false;
  const keepWorkspaces = mustKeep || keep;
  const targetCount = entries?.length ?? remainingIds?.length ?? 1;

  const confirm = async () => {
    if (!entries || busy) return;
    setBusy(true);
    if (isBatch) {
      const { deletedIds, failed } = await storeActions.deleteThreads(
        entries.map((e) => e.threadId),
        keepWorkspaces
      );
      const deletedSet = new Set(deletedIds);
      const recoveredPaths = entries
        .filter((e) => deletedSet.has(e.threadId) && e.recoveryPath)
        .map((e) => e.recoveryPath!);
      if (recoveredPaths.length === 1) {
        pushToast(t("deleteRecovered", { path: recoveredPaths[0]! }));
      } else if (recoveredPaths.length > 1) {
        pushToast(t("deleteRecoveredMany", { count: recoveredPaths.length }));
      }
      if (failed.length === 0) {
        if (deletedIds.length > 1) {
          pushToast(t("batchDeletedToast", { count: deletedIds.length }));
        }
        storeActions.closeModal();
        return;
      }
      if (deletedIds.length > 0) {
        pushToast(
          t("batchDeletePartialFailed", {
            deleted: deletedIds.length,
            failed: failed.length,
          }),
          "warn"
        );
      }
      const nextFailed: Record<string, string> = {};
      for (const item of failed) {
        nextFailed[item.threadId] = item.error;
      }
      setFailedById(nextFailed);
      setRemainingIds(failed.map((f) => f.threadId));
      setRevision((v) => v + 1);
      setBusy(false);
      return;
    }

    const deleted = projectId
      ? await storeActions.deleteProject(projectId, keepWorkspaces, entries.map((e) => e.threadId))
      : await storeActions.deleteThread(threadId!, keepWorkspaces);
    if (deleted) {
      const path = entries[0]?.recoveryPath;
      if (path) pushToast(t("deleteRecovered", { path }));
      storeActions.closeModal();
    } else {
      // A new turn or an external edit may have invalidated this preview.
      setRevision((v) => v + 1);
      setBusy(false);
    }
  };

  const modalTitle = project
    ? t("deleteProjectTitle")
    : isBatch && targetCount > 1
      ? t("deleteThreadsTitle", { count: targetCount })
      : t("deleteThreadTitle");

  const confirmLabel = hasLocalWorktrees && keepWorkspaces
    ? t(project ? "deleteProjectKeep" : "deleteHistoryOnly")
    : isBatch && targetCount > 1
      ? t("deleteThreadsConfirm", { count: targetCount })
      : t("deleteThreadConfirm");

  return (
    <ModalShell
      title={<>
        <Trash2 size={16} style={{ color: "var(--status-danger)" }} />
        {modalTitle}
      </>}
      onClose={() => { if (!busy) onCancel(); }}
      footer={<>
        <button type="button" className="btn btn-sm" disabled={busy} onClick={onCancel}>
          {t("cancel")}
        </button>
        <button type="button" className="btn btn-danger btn-sm" disabled={busy || !entries || entries.length === 0}
          onClick={() => void confirm()}>
          <Trash2 size={13} />
          {confirmLabel}
        </button>
      </>}
    >
      {project && <strong style={{ overflowWrap: "anywhere" }}>
        <bdi>{project.name}</bdi>{project.ssh && <> · <bdi>{project.ssh.address}</bdi></>}
      </strong>}
      {error ? (
        <div role="alert" className="card-row">
          <span className="agent-error-text">{error}</span>
          <button type="button" className="btn btn-sm" onClick={() => setRevision((v) => v + 1)}>
            {t("retryLoad")}
          </button>
        </div>
      ) : !entries ? (
        <span role="status">{t("deleteChecking")}</span>
      ) : (
        <>
          <div style={{ fontSize: 13, lineHeight: 1.55, color: "var(--ink-secondary)" }}>
            {project
              ? t("deleteProjectHint", { count: entries.length })
              : isBatch && entries.length > 1
                ? t("deleteThreadsHint", { count: entries.length })
                : t("deleteThreadHint")}
            {(project?.ssh || (isBatch && hasRemote)) && <> {t("sshDeleteHint")}</>}
          </div>
          {isBatch && busyThreadIds.size > 0 && (
            <div role="alert" className="delete-batch-warning">
              <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{t("deleteThreadsBusyWarning", { count: busyThreadIds.size })}</span>
            </div>
          )}
          {hasLocalWorktrees && <Switch checked={keepWorkspaces} onChange={setKeep}
            disabled={busy || mustKeep} label={t("deleteKeep")}
            description={mustKeep ? t("deleteKeepRequired") : keep ? undefined : t("deleteCleanup")} />}
          <div style={{ display: "grid", gap: 8, maxHeight: "43vh", overflowY: "auto" }}>
            {entries.map((entry) => {
              const isolated = isProtected(entry) || entry.state === "clean";
              const path = entry.recoveryPath ?? entry.path;
              const entryError = failedById[entry.threadId];
              return (
                <div key={entry.threadId} className="card-item" style={{ minWidth: 0, fontSize: 13 }}>
                  <div className="card-row">
                    <strong style={{ overflowWrap: "anywhere" }}><bdi>{entry.title}</bdi></strong>
                    {isolated && entry.path && <ExportThreadPatch threadId={entry.threadId} />}
                  </div>
                  <span style={{ color: isProtected(entry) ? "var(--status-danger)" : "var(--ink-secondary)" }}>
                    {t(statusLabels[entry.state])}
                  </span>
                  {entryError && (
                    <span className="agent-error-text" style={{ fontSize: 12 }}>
                      {entryError}
                    </span>
                  )}
                  {path && entry.state !== "chat_empty" && (
                    <div className="agent-path-row">
                      <bdi className="mono" dir="ltr" style={{ fontSize: 11.5, overflowWrap: "anywhere", userSelect: "text" }}>
                        {entry.branch ? `${entry.branch} · ` : ""}{path}
                      </bdi>
                      {isolated && <button type="button" className="icon-btn" title={t("revealInFolder")}
                        aria-label={t("revealInFolder")}
                        onClick={() => void revealInFileManager(path).catch((e) => pushToast(String(e), "error"))}>
                        <FolderOpen size={15} />
                      </button>}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </ModalShell>
  );
}

export function DeleteThreadModal({ threadId }: { threadId: string }) {
  return <DeletionDialog key={threadId} threadId={threadId} onCancel={storeActions.closeModal} />;
}

export function DeleteThreadsModal({ threadIds }: { threadIds: string[] }) {
  return <DeletionDialog key={threadIds.join(",")} threadIds={threadIds} onCancel={storeActions.closeModal} />;
}

export function DeleteProjectModal({ project, onCancel }: {
  project: ProjectRecord;
  onCancel: () => void;
}) {
  return <DeletionDialog key={project.projectId} project={project} onCancel={onCancel} />;
}
