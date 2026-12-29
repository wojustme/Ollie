import { useEffect, useRef, useState } from "react";
import { ChevronDown, Copy, FolderPlus, RefreshCw, Server, Settings2, Unplug } from "lucide-react";
import { useI18n } from "../i18n";
import { pushToast, storeActions, useStoreSelector } from "../ipc/store";
import { sshLabel } from "../ipc/ssh";
import type { ProjectRecord, SshBinding } from "../ipc/types";

export function useSshOnline(ssh?: SshBinding | null) {
  return useStoreSelector((s) => !ssh || s.connectedSsh.has(ssh.identity));
}

// Resolve the request's own thread, even in the global approvals inbox.
export function useThreadDestination(threadId: string) {
  const thread = useStoreSelector((s) => s.threads.find((th) => th.threadId === threadId));
  const project = useStoreSelector((s) => s.projects.find((p) => p.projectId === thread?.projectId));
  const ssh = project?.ssh;
  const connected = useSshOnline(ssh);
  const path = thread?.worktreePath;
  const ready = !!thread && (!thread.projectId || !!project) && connected && (!ssh || !!path);
  return { ssh, path, ready, thread, project };
}

export function SshLocation({ ssh, path, branch }: {
  ssh: SshBinding; path?: string | null; branch?: string | null;
}) {
  const { t } = useI18n();
  async function copy() {
    if (!path) return;
    try {
      await navigator.clipboard.writeText(path);
      pushToast(t("copied"));
    } catch (e) { pushToast(String(e), "error"); }
  }
  return (
    <div className="ssh-row ssh-location">
      <Server size={14} /><bdi dir="ltr" className="mono">{ssh.address}</bdi>
      {branch && <bdi className="mono ssh-path">{branch}</bdi>}
      {path && <>
        <bdi className="mono ssh-path" dir="ltr">{path}</bdi>
        <button className="icon-btn icon-btn-sm" type="button" onClick={() => void copy()}
          title={t("sshCopyPath")} aria-label={t("sshCopyPath")}><Copy size={12} /></button>
      </>}
    </div>
  );
}

export function SshOffline({ projectId, diff }: { projectId: string; diff?: boolean }) {
  const { t } = useI18n();
  return (
    <div className="ssh-row ssh-offline" role="status">
      <Unplug size={15} /><span>{t(diff ? "sshOfflineDiff" : "sshOfflineDraft")}</span>
      <button type="button" className="btn btn-sm" onClick={() => storeActions.openModal("ssh", projectId)}>
        <RefreshCw size={13} />{t("sshReconnect")}
      </button>
    </div>
  );
}

export function SshStatusMenu({ project, path }: { project: ProjectRecord; path?: string | null }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const ssh = project.ssh!;
  const online = useSshOnline(ssh);
  const label = t(online ? "sshReady" : "sshOffline") + " · " + ssh.address;

  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  return (
    <div className="dropdown-wrap ssh-status" ref={wrap}>
      <button type="button" className={online ? "ssh-tag" : "ssh-tag offline"}
        aria-expanded={open} title={label} aria-label={label} onClick={() => setOpen(!open)}>
        {online ? <Server size={13} /> : <Unplug size={13} />}
        <bdi>SSH · {sshLabel(ssh.target)}</bdi>
        <ChevronDown size={12} />
      </button>
      {open && (
        <div className="dropdown-menu">
          <div className="ssh-stack">
            <strong>{label}</strong>
            <div className="ssh-row spaced">
              <span>{t("sshProxy")}</span>
              <bdi dir="ltr">{!ssh.proxy ? t("sshProxyOff") : ssh.proxy.port != null
                ? `127.0.0.1:${ssh.proxy.port}` : t("sshProxyBuiltIn")}</bdi>
            </div>
            <div>{t("repoPath")}<bdi dir="ltr" className="mono ssh-path">{project.repoRootPath}</bdi></div>
            {path && <div>{t("sshWorktree")}<bdi dir="ltr" className="mono ssh-path">{path}</bdi></div>}
          </div>
          <div className="dropdown-divider" />
          <button type="button" className="dropdown-item"
            onClick={() => { setOpen(false); storeActions.openModal("project", project.projectId); }}>
            {t("projectSettings")}<Settings2 size={14} />
          </button>
          <button type="button" className="dropdown-item"
            onClick={() => { setOpen(false); storeActions.openModal("ssh"); }}>
            {t("newProject")}<FolderPlus size={14} />
          </button>
          <button type="button" className="dropdown-item" onClick={() => {
            setOpen(false);
            storeActions.openModal(online ? "ssh-disconnect" : "ssh", project.projectId);
          }}>
            {t(online ? "sshDisconnect" : "sshReconnect")}
            {online ? <Unplug size={14} /> : <RefreshCw size={14} />}
          </button>
        </div>
      )}
    </div>
  );
}
