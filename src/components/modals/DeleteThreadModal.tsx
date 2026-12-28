import { useEffect, useState } from "react";
import { FolderOpen, Trash2 } from "lucide-react";
import { useI18n, type TranslationKey } from "../../i18n";
import { previewDeletion, revealInFileManager } from "../../ipc/commands";
import { pushToast, storeActions } from "../../ipc/store";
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

function DeletionDialog({ project, threadId, onCancel }: {
  project?: ProjectRecord;
  threadId?: string;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [entries, setEntries] = useState<DeletionEntry[] | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [keep, setKeep] = useState(true);
  const [busy, setBusy] = useState(false);
  const projectId = project?.projectId;

  useEffect(() => {
    let current = true;
    setEntries(null);
    setKeep(true);
    setError("");
    void previewDeletion(projectId ? { projectId } : { threadId: threadId! })
      .then((items) => { if (current) setEntries(items); })
      .catch((err) => { if (current) setError(String(err)); });
    return () => { current = false; };
  }, [threadId, projectId, revision]);

  const mustKeep = entries?.some(isProtected) ?? false;
  const hasLocalWorktrees = mustKeep || entries?.some((e) => e.state === "clean");
  const keepWorkspaces = mustKeep || keep;
  const confirm = async () => {
    if (!entries || busy) return;
    setBusy(true);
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

  return (
    <ModalShell
      title={<>
        <Trash2 size={16} style={{ color: "var(--status-danger)" }} />
        {t(project ? "deleteProjectTitle" : "deleteThreadTitle")}
      </>}
      onClose={() => { if (!busy) onCancel(); }}
      footer={<>
        <button type="button" className="btn btn-sm" disabled={busy} onClick={onCancel}>
          {t("cancel")}
        </button>
        <button type="button" className="btn btn-danger btn-sm" disabled={busy || !entries}
          onClick={() => void confirm()}>
          <Trash2 size={13} />
          {hasLocalWorktrees && keepWorkspaces
            ? t(project ? "deleteProjectKeep" : "deleteHistoryOnly")
            : t("deleteThreadConfirm")}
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
            {project ? t("deleteProjectHint", { count: entries.length }) : t("deleteThreadHint")}
            {project?.ssh && <> {t("sshDeleteHint")}</>}
          </div>
          {hasLocalWorktrees && <Switch checked={keepWorkspaces} onChange={setKeep}
            disabled={busy || mustKeep} label={t("deleteKeep")}
            description={mustKeep ? t("deleteKeepRequired") : keep ? undefined : t("deleteCleanup")} />}
          <div style={{ display: "grid", gap: 8, maxHeight: "43vh", overflowY: "auto" }}>
            {entries.map((entry) => {
              const isolated = isProtected(entry) || entry.state === "clean";
              const path = entry.recoveryPath ?? entry.path;
              return (
                <div key={entry.threadId} className="card-item" style={{ minWidth: 0, fontSize: 13 }}>
                  <div className="card-row">
                    <strong style={{ overflowWrap: "anywhere" }}><bdi>{entry.title}</bdi></strong>
                    {isolated && entry.path && <ExportThreadPatch threadId={entry.threadId} />}
                  </div>
                  <span style={{ color: isProtected(entry) ? "var(--status-danger)" : "var(--ink-secondary)" }}>
                    {t(statusLabels[entry.state])}
                  </span>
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

export function DeleteProjectModal({ project, onCancel }: {
  project: ProjectRecord;
  onCancel: () => void;
}) {
  return <DeletionDialog key={project.projectId} project={project} onCancel={onCancel} />;
}
