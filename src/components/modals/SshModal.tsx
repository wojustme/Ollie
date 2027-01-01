import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import {
  AlertTriangle, ArrowLeft, ArrowRight, ArrowUp, Check, CheckCircle2, ChevronRight,
  Download, FileText, Fingerprint, Folder, FolderGit2, Home, Loader2, Monitor, Package,
  Plus, Server, ShieldCheck, SquareTerminal, Trash2, Unplug,
} from "lucide-react";
import { useI18n } from "../../i18n";
import * as cmd from "../../ipc/commands";
import {
  confirmSshProbe, parseSshProxy, parseSshTarget, remoteChild, remoteParent, sshBinding, sshLabel, sshProxyDraft,
} from "../../ipc/ssh";
import { pushToast, storeActions, useStoreSelector } from "../../ipc/store";
import type { ConnectSshInput, ProjectRecord, RemoteDirs, SshBinding, SshProbe } from "../../ipc/types";
import { Select } from "../Select";
import { useProjectAgents } from "../useProjectAgents";
import { formatModeLabel, toAgentSelectOption } from "../../utils/agents";
import { SshLocation, useThreadDestination } from "../SshStatus";
import { Switch } from "../Switch";
import { useSshMcp } from "./SshMcpFields";
import { ModalShell } from "./ModalShell";
import { DeleteProjectModal } from "./DeleteThreadModal";

const close = () => storeActions.closeModal();
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

function ProjectLocation({ remote, prepareHosts }: { remote: boolean; prepareHosts: () => void }) {
  const { t } = useI18n();
  return (
    <div className="ssh-switch" role="group" aria-label={t("sshLocation")}>
      <button type="button" aria-pressed={!remote} onClick={() => storeActions.openModal("project")}>
        <Monitor size={15} />{t("sshLocal")}
      </button>
      <button type="button" aria-pressed={remote} onPointerDown={prepareHosts}
        onClick={() => storeActions.openModal("ssh")}>
        <SquareTerminal size={15} />{t("sshRemote")}
      </button>
    </div>
  );
}

function SshError({ error }: { error: string }) {
  return error ? <div role="alert" className="ssh-error"><AlertTriangle size={15} /> <bdi>{error}</bdi></div> : null;
}

function Destination({ ssh }: { ssh: SshBinding }) {
  return (
    <div className="ssh-row">
      <Server size={16} /><strong><bdi>{sshLabel(ssh.target)}</bdi></strong>
      <bdi dir="ltr" className="mono ssh-subtle">{ssh.address}</bdi>
    </div>
  );
}

export function useSshConnection(active: boolean, binding?: SshBinding) {
  const { t } = useI18n();
  const [hosts, setHosts] = useState<string[] | null>(null);
  const [alias, setAlias] = useState("");
  const [manual, setManual] = useState(false);
  const [host, setHost] = useState("");
  const [user, setUser] = useState("");
  const [port, setPort] = useState("");
  const [probe, setProbe] = useState<SshProbe | null>(null);
  const [busy, setBusy] = useState<ConnectSshInput | null>(null);
  const [error, setError] = useState("");
  const hostsRequested = useRef(false);
  const mounted = useRef(false);
  const focusHost = useCallback((input: HTMLInputElement | null) => {
    if (active) input?.focus({ preventScroll: true });
  }, [active]);

  async function connect(input: ConnectSshInput) {
    setError("");
    setBusy(input);
    try {
      const result = await cmd.connectSsh(input);
      if (!mounted.current) return;
      if ((input.expectedIdentity && input.expectedIdentity !== result.identity) ||
          (binding && result.state === "untrusted")) {
        setError(t("sshMismatch"));
        return;
      }
      if (result.state === "ready") {
        storeActions.setSshConnected(result.identity, true, result.agents);
        if (result.agentSync?.autoUpdated) {
          pushToast(t("sshAgentAutoUpdated", { version: result.agentSync.desktopVersion }));
        }
        if (binding) {
          close();
          return;
        }
      }
      setProbe(result);
    } catch (e) {
      if (mounted.current) setError(errorText(e));
    } finally {
      if (mounted.current) setBusy(null);
    }
  }

  // Read local aliases once per dialog, even if the user switches back mid-read.
  function prepareHosts() {
    if (binding || hostsRequested.current) return;
    hostsRequested.current = true;
    void cmd.listSshHosts().then((list) => {
      setHosts(list);
      setAlias(list[0] ?? "");
      if (!list.length) setManual(true);
    }).catch((e) => {
      setError(errorText(e));
      setManual(true);
      setHosts([]);
    });
  }

  const start = useEffectEvent(() => {
    if (binding) void connect({ target: binding.target, expectedIdentity: binding.identity });
    else prepareHosts();
  });
  useEffect(() => {
    if (!active) return;
    mounted.current = true;
    // React StrictMode replays mount effects. Only issue one SSH request.
    const timer = window.setTimeout(start, 0);
    return () => {
      window.clearTimeout(timer);
      mounted.current = false;
    };
  }, [active]);

  if (active && probe?.state === "ready") {
    return { dialog: <RemoteRepository ssh={sshBinding(probe)} onBack={() => setProbe(null)} /> };
  }

  const trust = probe?.state === "untrusted";
  const isUpdate = probe?.state === "install_required" &&
    (probe.agentSync?.reason === "version_mismatch" || probe.agentSync?.reason === "checksum_mismatch");
  const confirm = probe && confirmSshProbe(probe, binding);
  const back = () => {
    setError("");
    if (probe) setProbe(null);
    else setManual(false);
  };
  const submit = () => {
    if (busy) return;
    if (confirm) void connect(confirm);
    else if (binding) void connect({ target: binding.target, expectedIdentity: binding.identity });
    else {
      const target = manual ? parseSshTarget(host, user, port) : alias && { host: alias };
      if (target) void connect({ target });
      else setError(t("sshInvalid"));
    }
  };
  const footer = (
    <>
      {!busy && !binding && (probe || (manual && !!hosts?.length)) ? (
        <button className="btn btn-ghost" onClick={back}><ArrowLeft size={14} />{t("sshBack")}</button>
      ) : <span className="ssh-subtle">{!probe && !busy && !binding && t("sshProjectHint")}</span>}
      <div className="ssh-row">
        <button className="btn" onClick={close}>{t("cancel")}</button>
        {!busy && (!probe || confirm) && (
          <button className="btn btn-primary" onClick={submit}
            disabled={!probe && !binding && (manual ? !host.trim() : !alias)}>
            {probe && !trust && <Download size={14} />}
            {t(probe ? trust ? "sshTrust" : isUpdate ? "sshUpdate" : "sshInstall" : binding ? "sshReconnect" : "sshConnect")}
            {!probe && <ArrowRight size={14} />}
          </button>
        )}
      </div>
    </>
  );
  const fields = (
    <>
      {busy ? (
        <div className="ssh-progress" role="status">
          <Loader2 className="spin" size={22} />
          <strong><bdi>{sshLabel(busy.target)}</bdi></strong>
          <span>{t(busy.install ? (isUpdate ? "sshUpdating" : "sshInstalling") : "sshConnecting")}</span>
        </div>
      ) : probe ? (
        <>
          <Destination ssh={probe} />
          {trust && probe.fingerprint && (
            <div className="ssh-inset">
              <strong>{t("sshFingerprint")}</strong>
              <bdi dir="ltr" className="mono ssh-path">{probe.fingerprint}</bdi>
            </div>
          )}
          {probe.message && <bdi className="ssh-subtle">{probe.message}</bdi>}
          {confirm
            ? <div className="ssh-note"><ShieldCheck size={16} />{t(trust ? "sshTrustHint" : "sshInstallHint")}</div>
            : <SshError error={t("sshMismatch")} />}
        </>
      ) : binding ? <Destination ssh={binding} /> : (
        <>
          {manual ? (
            <form className="ssh-stack" autoComplete="off" onSubmit={(ev) => { ev.preventDefault(); submit(); }}>
              <label className="field-group">
                <span className="field-label">{t("sshHost")}</span>
                <input className="input mono" ref={focusHost} value={host} placeholder="dev.example.com"
                  spellCheck={false} onChange={(ev) => setHost(ev.target.value)} />
              </label>
              <div className="form-grid-2">
                <label className="field-group">
                  <span className="field-label">{t("sshUser")}</span>
                  <input className="input mono" value={user} placeholder={t("sshDefault")}
                    spellCheck={false} onChange={(ev) => setUser(ev.target.value)} />
                </label>
                <label className="field-group">
                  <span className="field-label">{t("sshPort")}</span>
                  <input className="input mono" value={port} placeholder={t("sshDefault")}
                    inputMode="numeric" onChange={(ev) => setPort(ev.target.value)} />
                </label>
              </div>
              <span className="ssh-subtle">{t("sshAuthHint")}</span>
              <button type="submit" hidden />
            </form>
          ) : (
            <>
              <div className="ssh-row spaced">
                <strong>{t("sshHostList")}</strong>
                <button className="btn btn-ghost btn-sm" onClick={() => { setManual(true); setError(""); }}>
                  <Plus size={14} />{t("sshManual")}
                </button>
              </div>
              <div className="ssh-options">
                {hosts === null && <Loader2 size={16} className="spin" />}
                {hosts?.map((item) => (
                  <button className="ssh-host" key={item} aria-pressed={item === alias} onClick={() => setAlias(item)}>
                    <span className="ssh-server"><Server size={18} /></span>
                    <bdi>{item}</bdi>
                    <span className="ssh-check">{item === alias && <Check size={12} />}</span>
                  </button>
                ))}
              </div>
              <div className="ssh-row ssh-subtle"><FileText size={14} />{t("sshConfig")}</div>
            </>
          )}
        </>
      )}
      <SshError error={error} />
    </>
  );

  if (!active || (!binding && !busy && !probe)) {
    return { toolbar: <ProjectLocation remote={active} prepareHosts={prepareHosts} />, fields, footer };
  }

  const title = probe ? trust
    ? <><Fingerprint size={17} />{t("sshVerify")}</>
    : <><Package size={17} />{t(isUpdate ? "sshUpdateTitle" : "sshInstallTitle")}</>
    : binding ? <><Server size={17} />{t("sshReconnect")}</>
    : <><FolderGit2 size={16} />{t("createProject")}</>;
  return { dialog: <ModalShell onClose={close} title={title} footer={footer}>{fields}</ModalShell> };
}

type ProxyDraft = ReturnType<typeof sshProxyDraft>;

function SshProxyFields({ draft, onChange, disabled }: {
  draft: ProxyDraft; onChange: (value: ProxyDraft) => void; disabled: boolean;
}) {
  const { t } = useI18n();
  const invalid = parseSshProxy(draft) === undefined;
  return (
    <div className="ssh-stack ssh-proxy">
      <Switch checked={draft.enabled} disabled={disabled} label={t("sshProxyToggle")}
        description={draft.enabled ? t("sshProxyHint") : undefined}
        onChange={(enabled) => onChange({ ...draft, enabled })} />
      {draft.enabled && <>
        <div className="ssh-switch" role="group" aria-label={t("sshProxy")}>
          <button type="button" disabled={disabled} aria-pressed={!draft.custom}
            onClick={() => onChange({ ...draft, custom: false })}>{t("sshProxyBuiltIn")}</button>
          <button type="button" disabled={disabled} aria-pressed={draft.custom}
            onClick={() => onChange({ ...draft, custom: true })}>{t("sshProxyCustom")}</button>
        </div>
        {draft.custom ? (
          <label className="field-group">
            <span className="field-label">{t("sshProxyPort")}</span>
            <span className="ssh-row">
              <bdi className="mono" dir="ltr">127.0.0.1</bdi>
              <input className="input mono" autoFocus inputMode="numeric" autoComplete="off"
                aria-label={t("sshProxyPort")} placeholder="7890" value={draft.port}
                disabled={disabled} aria-invalid={invalid}
                aria-describedby={invalid ? "ssh-proxy-error" : undefined}
                onChange={(e) => onChange({ ...draft, port: e.target.value })} />
            </span>
            {invalid && <span className="field-hint" role="alert" id="ssh-proxy-error">{t("sshProxyInvalid")}</span>}
          </label>
        ) : <span className="ssh-subtle">{t("sshProxyBuiltInHint")}</span>}
      </>}
    </div>
  );
}

function RemoteAgentField({ ssh, value, onChange, disabled }: {
  ssh: SshBinding; value: string; onChange: (id: string) => void; disabled: boolean;
}) {
  const { t } = useI18n();
  const { selectableAgents, unavailable } = useProjectAgents(ssh, value, { includeBuiltin: true });
  return (
    <div className="field-group">
      <span className="field-label">{t("defaultAgent")}</span>
      <Select value={value} ariaLabel={t("defaultAgent")} disabled={disabled} onChange={onChange}
        placeholder={t("noInstalledAgents")}
        options={selectableAgents.map((item) => ({ ...toAgentSelectOption(item, t), disabled: !item.installed }))} />
      {!disabled && (unavailable || !value) && <span className="field-hint">{t("sshAgentMissing")}</span>}
    </div>
  );
}

function RemoteRepository({ ssh, onBack }: { ssh: SshBinding; onBack: () => void }) {
  const { t } = useI18n();
  const [listing, setListing] = useState<RemoteDirs | null>(null);
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const [proxyDraft, setProxyDraft] = useState(() => sshProxyDraft(ssh.proxy));
  const proxy = parseSshProxy(proxyDraft);
  const mcp = useSshMcp();
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const connected = useStoreSelector((s) => s.connectedSsh.has(ssh.identity));
  const desktopDefaultAgent = useStoreSelector((s) => s.settings.defaultAgentId);
  const pendingMove = useStoreSelector((s) => s.pendingMoveAfterCreateProject);
  const { selectableAgents } = useProjectAgents(ssh, undefined, { includeBuiltin: true });
  const [selection, setSelection] = useState("");
  const preferredDefault =
    selectableAgents.find((a) => a.id === desktopDefaultAgent && a.installed)?.id ??
    selectableAgents.find((a) => a.installed)?.id ??
    selectableAgents[0]?.id ?? "";
  const agentId = selectableAgents.find((a) => a.id === selection)?.id ?? preferredDefault;
  const mounted = useRef(false);
  const selected = listing?.entries.find((entry) => remoteChild(listing.path, entry.name) === path);

  function choose(next: string) {
    setPath(next);
    setName(next.split("/").filter(Boolean).at(-1) ?? "");
    setError("");
  }

  async function browse(next: string) {
    setBusy(true);
    setError("");
    try {
      const result = await cmd.listRemoteDirs(ssh, next);
      setListing(result);
      choose(result.path);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const loadHome = useEffectEvent(() => void browse(""));
  useEffect(() => {
    mounted.current = true;
    const timer = window.setTimeout(loadHome, 0);
    return () => { mounted.current = false; window.clearTimeout(timer); };
  }, []);

  async function openProject() {
    if (proxy === undefined || !agentId) return;
    setSaving(true);
    const created = await storeActions.createProject({
      name: name.trim(),
      repoRootPath: path,
      ssh: { ...ssh, proxy, mcpServers: mcp.servers },
      defaultAgentId: agentId,
      defaultExecutionMode: "supervised",
      maxExecutionMode: null,
      worktreePolicy: "isolated_worktree",
    });
    if (created && mounted.current) {
      const move = pendingMove;
      if (move && move.threadIds.length > 0) {
        try {
          await storeActions.moveThreads(
            move.threadIds,
            created.projectId,
            move.keepWorkspaces
          );
        } finally {
          close();
        }
      } else {
        storeActions.startDraftThread(created.projectId);
        close();
      }
    } else setSaving(false);
  }

  const disabled = busy || saving || !connected;
  return (
    <ModalShell onClose={close} title={<><FolderGit2 size={17} />{t("sshRepoTitle")}</>}
      footer={
        <>
          <button className="btn btn-ghost" disabled={saving} onClick={onBack}>
            <ArrowLeft size={14} />{t("sshChangeHost")}
          </button>
          <div className="ssh-row">
            <button className="btn" onClick={close}>{t("cancel")}</button>
            <button className="btn btn-primary" onClick={() => void openProject()}
              disabled={disabled || !agentId || !path.startsWith("/") || !name.trim() || selected?.isGit === false || proxy === undefined}>
              {saving ? <Loader2 size={14} className="spin" /> : <ArrowRight size={14} />}
              {t("sshOpen")}
            </button>
          </div>
        </>
      }
    >
      <Destination ssh={ssh} />
      {pendingMove && pendingMove.threadIds.length > 0 && (
        <div className="move-pending-banner">
          <span>
            {t("movePendingProjectBanner", {
              count: pendingMove.threadIds.length,
            })}
          </span>
        </div>
      )}
      <div className="field-group">
        <label htmlFor="ssh-path" className="field-label">{t("repoPath")}</label>
        <div className="ssh-row">
          <input className="input mono" id="ssh-path" value={path} placeholder="/home/dev/repo"
            spellCheck={false} disabled={disabled} onChange={(ev) => choose(ev.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void browse(path); }} />
          <button className="btn" onClick={() => void browse(path)} disabled={disabled}>{t("sshBrowse")}</button>
        </div>
      </div>
      <div className="ssh-inset">
        <div className="ssh-row">
          <button className="icon-btn" title={t("sshHome")} disabled={disabled} onClick={() => void browse("")}>
            <Home size={15} />
          </button>
          <button className="icon-btn" title={t("sshParent")} disabled={disabled || !listing || listing.path === "/"}
            onClick={() => listing && void browse(remoteParent(listing.path))}><ArrowUp size={15} /></button>
          <bdi dir="ltr" className="mono ssh-path">{listing?.path}</bdi>
          {busy && <Loader2 className="spin" size={14} />}
        </div>
        <div className="ssh-dirs" key={listing?.path}>
          {listing?.entries.map((entry) => {
            const item = remoteChild(listing.path, entry.name);
            return (
              <button className="ssh-dir" key={entry.name} disabled={disabled}
                aria-pressed={entry.isGit ? item === path : undefined}
                title={t(entry.isGit ? "sshChoose" : "sshBrowse")}
                onClick={() => entry.isGit ? choose(item) : void browse(item)}>
                {entry.isGit ? <FolderGit2 size={16} /> : <Folder size={16} />}
                <bdi>{entry.name}</bdi>
                {entry.isGit ? item === path ? <CheckCircle2 size={15} /> : "Git" : <ChevronRight size={15} />}
              </button>
            );
          })}
          {!busy && listing?.entries.length === 0 && <span className="ssh-subtle">{t("sshNoDir")}</span>}
          {listing?.truncated && <span className="ssh-subtle">{t("sshTruncated")}</span>}
        </div>
      </div>
      <label className="field-group">
        <span className="field-label">{t("projectName")}</span>
        <input className="input" value={name} disabled={disabled} onChange={(ev) => setName(ev.target.value)} />
      </label>
      <RemoteAgentField ssh={ssh} value={agentId} onChange={setSelection} disabled={disabled} />
      <SshProxyFields draft={proxyDraft} onChange={setProxyDraft} disabled={disabled} />
      {mcp.fields(disabled)}
      <div className="ssh-row ssh-subtle">
        <span className={connected ? "badge badge-ok" : "badge badge-warn"}>{t(connected ? "sshReady" : "sshOffline")}</span>
        {formatModeLabel("supervised", t)} · {t("sshIsolated")}
      </div>
      <SshError error={error} />
    </ModalShell>
  );
}

export function DeleteSshThread({ threadId }: { threadId: string }) {
  const { t } = useI18n();
  const { ssh, thread, path } = useThreadDestination(threadId);
  return (
    <ModalShell onClose={close} title={t("sshDeleteThread")} footer={
      <>
        <button className="btn" onClick={close}>{t("cancel")}</button>
        <button className="btn btn-danger" disabled={!ssh} onClick={() => {
          void storeActions.deleteThread(threadId);
          close();
        }}>{t("deleteThread")}</button>
      </>
    }>
      <strong><bdi>{thread?.title}</bdi></strong>
      {ssh && <SshLocation ssh={ssh} path={path} branch={thread?.worktreeBranch} />}
      <div className="ssh-subtle">{t("sshDeleteHint")}</div>
    </ModalShell>
  );
}

export function EditSshProject({ project }: { project: ProjectRecord }) {
  const { t } = useI18n();
  const [name, setName] = useState(project.name);
  const [agentId, setAgentId] = useState(project.defaultAgentId);
  const connected = useStoreSelector((s) => !!project.ssh && s.connectedSsh.has(project.ssh.identity));
  const [proxyDraft, setProxyDraft] = useState(() => sshProxyDraft(project.ssh?.proxy));
  const sshProxy = parseSshProxy(proxyDraft);
  const mcp = useSshMcp(project.ssh?.mcpServers);
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  if (confirm) return <DeleteProjectModal project={project} onCancel={() => setConfirm(false)} />;
  const save = async () => {
    if (sshProxy === undefined) return;
    setSaving(true);
    const saved = await storeActions.updateProject({
      projectId: project.projectId, name: name.trim(), sshProxy, sshMcpServers: mcp.servers,
      ...(connected && agentId !== project.defaultAgentId ? { defaultAgentId: agentId } : {}),
    });
    if (saved) close();
    else setSaving(false);
  };
  return (
    <ModalShell onClose={close} title={<><Server size={16} />{t("editProject")}</>}
      footer={
        <>
          <button className="btn btn-danger btn-sm" disabled={saving} onClick={() => setConfirm(true)}>
            <Trash2 size={14} />{t("deleteProject")}
          </button>
          <div className="ssh-row">
            <button className="btn" onClick={close}>{t("cancel")}</button>
            <button className="btn btn-primary" disabled={!name.trim() || saving || sshProxy === undefined}
              onClick={() => void save()}>{t("saveChanges")}</button>
          </div>
        </>
      }>
      <Destination ssh={project.ssh!} />
      <bdi className="mono ssh-path" dir="ltr">{project.repoRootPath}</bdi>
      <label className="field-group">
        <span className="field-label">{t("projectName")}</span>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      {connected && <RemoteAgentField ssh={project.ssh!} value={agentId} onChange={setAgentId} disabled={saving} />}
      <SshProxyFields draft={proxyDraft} onChange={setProxyDraft} disabled={saving} />
      {mcp.fields(saving)}
      <div className="ssh-subtle">{t("sshDeleteHint")}</div>
    </ModalShell>
  );
}

export function DisconnectSsh({ ssh }: { ssh: SshBinding }) {
  const { t } = useI18n();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const projects = useStoreSelector((s) => s.projects).filter((p) => p.ssh?.identity === ssh.identity);
  const preparing = useStoreSelector((s) => s.preparingThreads);
  const running = useStoreSelector((s) => s.threads).filter((th) =>
    (preparing[th.threadId] || ["running", "awaiting_question", "awaiting_approval"].includes(th.status)) &&
    projects.some((p) => p.projectId === th.projectId)
  );
  async function disconnect() {
    setBusy(true);
    try {
      await cmd.disconnectSsh(ssh);
      storeActions.setSshConnected(ssh.identity, false);
      close();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }
  return (
    <ModalShell onClose={close} title={<><Unplug size={17} />{t("sshDisconnectTitle", { host: sshLabel(ssh.target) })}</>}
      footer={<><button className="btn" onClick={close}>{t("cancel")}</button>
        <button className="btn btn-danger" disabled={busy || running.length > 0} onClick={() => void disconnect()}>{t("sshDisconnect")}</button></>}>
      <div className="ssh-subtle">{t("sshDisconnectHint")}</div>
      <div className="ssh-inset">{projects.map((p) =>
        <div className="ssh-row" key={p.projectId}><FolderGit2 size={15} /><bdi>{p.name}</bdi><bdi className="mono ssh-subtle">{p.repoRootPath}</bdi></div>
      )}</div>
      <SshError error={running.length ? t("sshBusy") : error} />
      {running.map((th) => (
        <div className="ssh-row spaced" key={th.threadId}>
          <bdi>{th.title}</bdi>
          <button className="btn btn-danger btn-sm" onClick={() => void storeActions.cancelTurn(th.threadId)}>
            {t("stop")}
          </button>
        </div>
      ))}
    </ModalShell>
  );
}
