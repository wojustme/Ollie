import React, { useState } from "react";
import { Trash2 } from "lucide-react";
import { useI18n } from "../../i18n";
import { storeActions, useStoreSelector } from "../../ipc/store";
import { ModalShell } from "./ModalShell";

export const DeleteThreadModal: React.FC<{ threadId: string }> = ({ threadId }) => {
  const { t } = useI18n();
  const thread = useStoreSelector((s) =>
    s.threads.find((th) => th.threadId === threadId)
  );
  const [busy, setBusy] = useState(false);

  if (!thread) return null;

  const hasWorktree = Boolean(thread.worktreePath);

  const confirmDelete = async () => {
    setBusy(true);
    try {
      await storeActions.deleteThread(threadId);
      storeActions.closeModal();
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell
      title={
        <>
          <Trash2 size={16} style={{ color: "var(--status-danger)" }} />
          <span>{t("deleteThreadTitle")}</span>
        </>
      }
      onClose={() => {
        if (!busy) storeActions.closeModal();
      }}
      footer={
        <>
          <span
            style={{
              fontSize: 12,
              color: "var(--ink-muted)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              maxWidth: 280,
            }}
            title={thread.title}
          >
            {thread.title}
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() => storeActions.closeModal()}
            >
              {t("cancel")}
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={busy}
              onClick={() => void confirmDelete()}
            >
              <Trash2 size={13} />
              <span>{t("deleteThreadConfirm")}</span>
            </button>
          </div>
        </>
      }
    >
      <div style={{ fontSize: 13, lineHeight: 1.55, color: "var(--ink-secondary)" }}>
        {t("deleteThreadHint", {
          worktree: hasWorktree ? t("deleteThreadWorktreeHint") : "",
        })}
      </div>
      {thread.worktreeBranch && (
        <div className="agent-path-row">
          <span className="mono agent-path-text" title={thread.worktreePath ?? ""}>
            {thread.worktreeBranch}
            {thread.worktreePath ? ` · ${thread.worktreePath}` : ""}
          </span>
        </div>
      )}
    </ModalShell>
  );
};
