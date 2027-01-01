import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Folder,
  FolderGit2,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Info,
  MessageSquare,
  Search,
  Server,
  ShieldAlert,
  X,
} from "lucide-react";
import { useI18n, type TranslationKey } from "../../i18n";
import { previewDeletion, revealInFileManager } from "../../ipc/commands";
import { sshLabel } from "../../ipc/ssh";
import { pushToast, storeActions, useStoreSelector } from "../../ipc/store";
import type {
  AgentDoctorItem,
  CustomAgentConfig,
  DeletionEntry,
  ProjectRecord,
} from "../../ipc/types";
import {
  clampExecutionMode,
  formatModeLabel,
  getAgentMeta,
} from "../../utils/agents";
import { AgentIcon } from "../AgentBadge";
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

const isProtected = (entry: DeletionEntry) =>
  ["dirty", "unmerged", "dirty_unmerged", "unknown"].includes(entry.state);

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

function isAgentIncompatibleWithSsh(
  agentId: string,
  target: ProjectRecord,
  customAgents: CustomAgentConfig[],
  connectedSsh: ReadonlySet<string>,
  sshAgents: ReadonlyMap<string, AgentDoctorItem[]>
): boolean {
  if (!target.ssh) return false;
  if (customAgents.some((a) => a.agentId === agentId)) return true;
  if (agentId === "ollie") return false;
  if (!connectedSsh.has(target.ssh.identity)) return false;
  const remote = sshAgents.get(target.ssh.identity);
  if (!remote || remote.length === 0) return false;
  return !remote.some((a) => a.agentId === agentId && a.installed);
}

interface DestinationOption {
  key: string;
  projectId: string | null;
  project?: ProjectRecord;
  name: string;
  subtitle: string;
  disabled: boolean;
  isCurrent: boolean;
}

export function MoveThreadModal({
  threadIds,
  preselectProjectId,
}: {
  threadIds: string[];
  preselectProjectId?: string | null;
}) {
  const { t } = useI18n();
  const threads = useStoreSelector((s) => s.threads);
  const projects = useStoreSelector((s) => s.projects);
  const customAgents = useStoreSelector((s) => s.customAgents);
  const connectedSsh = useStoreSelector((s) => s.connectedSsh);
  const sshAgents = useStoreSelector((s) => s.sshAgents);
  const preparingThreads = useStoreSelector((s) => s.preparingThreads);
  const forkingThreads = useStoreSelector((s) => s.forkingThreads);

  const [remainingIds, setRemainingIds] = useState<string[]>(() =>
    Array.from(new Set(threadIds))
  );
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(() => {
    if (preselectProjectId === undefined) return null;
    return preselectProjectId === null ? "__direct__" : preselectProjectId;
  });
  const [entries, setEntries] = useState<DeletionEntry[] | null>(null);
  const [failedById, setFailedById] = useState<Record<string, string>>({});
  const [previewError, setPreviewError] = useState("");
  const [revision, setRevision] = useState(0);
  const [keepClean, setKeepClean] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const threadById = useMemo(
    () => new Map(threads.map((th) => [th.threadId, th])),
    [threads]
  );
  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.projectId, p])),
    [projects]
  );

  const targetThreads = useMemo(
    () =>
      remainingIds
        .map((id) => threadById.get(id))
        .filter((th): th is NonNullable<typeof th> => Boolean(th)),
    [remainingIds, threadById]
  );

  const isBatch = targetThreads.length > 1;

  // Fetch previewDeletion to inspect source worktree / chat_files / remote states
  useEffect(() => {
    let active = true;
    setEntries(null);
    setPreviewError("");
    if (remainingIds.length === 0) {
      setEntries([]);
      return;
    }
    void previewThreads(remainingIds)
      .then((items) => {
        if (active) setEntries(items);
      })
      .catch((err) => {
        if (active) setPreviewError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [remainingIds, revision]);

  // Focus search input after mount
  useEffect(() => {
    searchInputRef.current?.focus({ preventScroll: true });
  }, []);

  const busyThreads = useMemo(
    () =>
      targetThreads.filter(
        (th) =>
          Boolean(preparingThreads[th.threadId]) ||
          Boolean(forkingThreads[th.threadId]) ||
          ["running", "awaiting_approval", "awaiting_question"].includes(th.status)
      ),
    [targetThreads, preparingThreads, forkingThreads]
  );

  const hasBusyThreads = busyThreads.length > 0;
  const hasArchivedThreads = useMemo(
    () => targetThreads.some((th) => th.archived),
    [targetThreads]
  );

  const destinations = useMemo<DestinationOption[]>(() => {
    const allInTargetWithoutArchived = (destProjectId: string | null) =>
      targetThreads.length > 0 &&
      targetThreads.every(
        (th) => th.projectId === destProjectId && !th.archived
      );

    const directCurrent = allInTargetWithoutArchived(null);
    const items: DestinationOption[] = [
      {
        key: "__direct__",
        projectId: null,
        name: t("moveTargetDirect"),
        subtitle: t("directChatHint"),
        disabled: directCurrent,
        isCurrent: directCurrent,
      },
    ];

    for (const proj of projects) {
      const current = allInTargetWithoutArchived(proj.projectId);
      items.push({
        key: proj.projectId,
        projectId: proj.projectId,
        project: proj,
        name: proj.name,
        subtitle: proj.repoRootPath,
        disabled: current,
        isCurrent: current,
      });
    }
    return items;
  }, [projects, targetThreads, t]);

  const filteredDestinations = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return destinations;
    return destinations.filter((item) => {
      if (item.projectId === null) {
        const directHay =
          `${item.name} ${item.subtitle} direct chat standalone 单聊 独立单聊`.toLowerCase();
        return directHay.includes(q);
      }
      const sshText = item.project?.ssh
        ? `${item.project.ssh.address} ${sshLabel(item.project.ssh.target)}`
        : "";
      const hay = `${item.name} ${item.subtitle} ${sshText}`.toLowerCase();
      return hay.includes(q);
    });
  }, [destinations, query]);

  const enabledFiltered = useMemo(
    () => filteredDestinations.filter((item) => !item.disabled),
    [filteredDestinations]
  );

  // Keep selectedKey valid within enabled filtered options
  const effectiveSelected = useMemo(() => {
    if (selectedKey !== null) {
      const match = enabledFiltered.find((item) => item.key === selectedKey);
      if (match) return match;
    }
    return enabledFiltered[0] ?? null;
  }, [selectedKey, enabledFiltered]);

  const mustKeep = useMemo(
    () => entries?.some(isProtected) ?? false,
    [entries]
  );
  const hasCleanWorktree = useMemo(
    () => entries?.some((e) => e.state === "clean") ?? false,
    [entries]
  );
  const hasLocalWorktrees = mustKeep || hasCleanWorktree;
  const keepWorkspaces = hasLocalWorktrees ? mustKeep || keepClean : true;

  const notableEntries = useMemo(
    () =>
      (entries ?? []).filter(
        (e) =>
          isProtected(e) ||
          e.state === "clean" ||
          e.state === "chat_files" ||
          e.state === "remote" ||
          e.state === "shared"
      ),
    [entries]
  );

  // Dynamic adaptation notices for the currently selected destination
  const adaptationNotices = useMemo(() => {
    const notices: { id: string; tone: "warn" | "info"; text: string }[] = [];
    const targetProject = effectiveSelected?.project;

    if (targetProject) {
      const effectiveCeiling = targetProject.ssh
        ? clampExecutionMode(
            targetProject.maxExecutionMode ?? "supervised",
            "supervised"
          )
        : targetProject.maxExecutionMode;
      if (effectiveCeiling) {
        const clamped = targetThreads.some(
          (th) =>
            clampExecutionMode(th.executionMode, effectiveCeiling) !==
            th.executionMode
        );
        if (clamped) {
          notices.push({
            id: "mode-clamp",
            tone: "warn",
            text: t("moveAdaptModeClamp", {
              mode: formatModeLabel(effectiveCeiling, t),
            }),
          });
        }
      }
    }

    if (targetProject?.ssh) {
      const incompatible = targetThreads.some((th) =>
        isAgentIncompatibleWithSsh(
          th.activeAgentId,
          targetProject,
          customAgents,
          connectedSsh,
          sshAgents
        )
      );
      if (incompatible) {
        notices.push({
          id: "ssh-agent",
          tone: "warn",
          text: t("moveAdaptSshAgent", {
            agent: getAgentMeta(targetProject.defaultAgentId, customAgents).name,
          }),
        });
      }
    }

    if (hasArchivedThreads) {
      notices.push({
        id: "unarchive",
        tone: "info",
        text: t("moveAdaptUnarchive"),
      });
    }

    return notices;
  }, [
    effectiveSelected,
    targetThreads,
    customAgents,
    connectedSsh,
    sshAgents,
    hasArchivedThreads,
    t,
  ]);

  const canConfirm =
    !submitting &&
    !hasBusyThreads &&
    !previewError &&
    entries !== null &&
    targetThreads.length > 0 &&
    effectiveSelected !== null;

  const confirmMove = async (destination: DestinationOption | null = effectiveSelected) => {
    if (
      !destination ||
      destination.disabled ||
      submitting ||
      hasBusyThreads ||
      entries === null ||
      targetThreads.length === 0
    ) {
      return;
    }
    setSubmitting(true);
    try {
      const idsToMove = targetThreads.map((th) => th.threadId);
      const { failed } = await storeActions.moveThreads(
        idsToMove,
        destination.projectId,
        keepWorkspaces
      );
      if (failed.length === 0) {
        storeActions.closeModal();
        return;
      }
      const nextFailed: Record<string, string> = {};
      for (const item of failed) {
        nextFailed[item.threadId] = item.error;
      }
      setFailedById(nextFailed);
      setRemainingIds(failed.map((f) => f.threadId));
      setRevision((v) => v + 1);
      setSubmitting(false);
    } catch {
      setSubmitting(false);
    }
  };

  const handleCreateProjectAndMove = () => {
    if (submitting || hasBusyThreads || entries === null || targetThreads.length === 0) return;
    storeActions.beginCreateProjectForMove(
      targetThreads.map((th) => th.threadId),
      keepWorkspaces
    );
  };

  const handleKeyDown = (ev: React.KeyboardEvent) => {
    if (ev.key === "ArrowDown") {
      if (enabledFiltered.length === 0) return;
      ev.preventDefault();
      const idx = effectiveSelected
        ? enabledFiltered.findIndex((item) => item.key === effectiveSelected.key)
        : -1;
      const next = enabledFiltered[(idx + 1) % enabledFiltered.length];
      if (next) setSelectedKey(next.key);
    } else if (ev.key === "ArrowUp") {
      if (enabledFiltered.length === 0) return;
      ev.preventDefault();
      const idx = effectiveSelected
        ? enabledFiltered.findIndex((item) => item.key === effectiveSelected.key)
        : 0;
      const next =
        enabledFiltered[(idx - 1 + enabledFiltered.length) % enabledFiltered.length];
      if (next) setSelectedKey(next.key);
    } else if (ev.key === "Enter") {
      const target = ev.target as HTMLElement | null;
      if (target && target.tagName === "BUTTON") return;
      if (canConfirm) {
        ev.preventDefault();
        void confirmMove();
      }
    }
  };

  const singleThread = !isBatch ? targetThreads[0] ?? null : null;
  const singleProject = singleThread?.projectId
    ? projectById.get(singleThread.projectId) ?? null
    : null;

  const modalTitle = isBatch
    ? t("moveThreadsTitle", { count: targetThreads.length })
    : t("moveThreadTitle");

  const confirmLabel = isBatch
    ? t("moveThreadsConfirm", { count: targetThreads.length })
    : t("moveThreadConfirm");

  return (
    <ModalShell
      className="move-thread-modal"
      title={
        <>
          <FolderInput size={16} style={{ color: "var(--accent)" }} />
          <span>{modalTitle}</span>
        </>
      }
      onClose={() => {
        if (!submitting) storeActions.closeModal();
      }}
      footer={
        <>
          <span className="move-modal-footer-hint">
            {t("moveTargetDoubleClickHint")}
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={submitting}
              onClick={() => storeActions.closeModal()}
            >
              {t("cancel")}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!canConfirm}
              onClick={() => void confirmMove()}
            >
              <FolderInput size={13} />
              <span>{confirmLabel}</span>
            </button>
          </div>
        </>
      }
    >
      <div className="move-modal-body" onKeyDown={handleKeyDown}>
        {/* Source Summary */}
        {singleThread ? (
          <div className="move-source-card">
            <AgentIcon agentId={singleThread.activeAgentId} size="sm" />
            <div className="move-source-main">
              <div className="move-source-title">
                <bdi>{singleThread.title}</bdi>
              </div>
              <div className="move-source-meta">
                <span className="move-source-pill">
                  {singleProject ? (
                    <>
                      {singleProject.ssh ? <Server size={11} /> : <Folder size={11} />}
                      <bdi>{singleProject.name}</bdi>
                    </>
                  ) : (
                    <>
                      <MessageSquare size={11} />
                      <span>{t("moveTargetDirect")}</span>
                    </>
                  )}
                </span>
                {singleThread.archived && (
                  <span className="badge badge-neutral">
                    {t("moveArchivedBadge")}
                  </span>
                )}
                <span className="move-source-mode">
                  {formatModeLabel(singleThread.executionMode, t)}
                </span>
              </div>
            </div>
          </div>
        ) : (
          <div className="move-source-card batch">
            <div className="move-source-main">
              <div className="move-source-title">
                {t("moveSourceBatchSummary", { count: targetThreads.length })}
              </div>
              <div className="move-source-batch-list">
                {targetThreads.slice(0, 3).map((th) => (
                  <span key={th.threadId} className="move-source-pill">
                    <bdi>{th.title}</bdi>
                  </span>
                ))}
                {targetThreads.length > 3 && (
                  <span className="move-source-more">
                    {t("moveSourceMore", { count: targetThreads.length - 3 })}
                  </span>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Busy Thread Blocker */}
        {hasBusyThreads && (
          <div role="alert" className="delete-batch-warning">
            <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>
              {isBatch
                ? t("moveThreadsBusyWarning", { count: busyThreads.length })
                : t("moveThreadBusyHint")}
            </span>
          </div>
        )}

        {/* Destination Search */}
        <div className="move-search-wrap">
          <Search size={13} className="move-search-icon" />
          <input
            ref={searchInputRef}
            type="text"
            className="input move-search-input"
            value={query}
            onChange={(ev) => setQuery(ev.target.value)}
            placeholder={t("moveTargetSearchPlaceholder")}
            aria-label={t("moveTargetSearchPlaceholder")}
          />
          {query && (
            <button
              type="button"
              className="icon-btn icon-btn-sm move-search-clear"
              aria-label={t("cancel")}
              onClick={() => setQuery("")}
            >
              <X size={11} />
            </button>
          )}
        </div>

        {/* Destination List */}
        <div className="move-target-list" role="listbox" aria-label={modalTitle}>
          {filteredDestinations.length === 0 ? (
            <div className="move-target-empty">{t("moveTargetNoMatch")}</div>
          ) : (
            filteredDestinations.map((item) => {
              const selected = effectiveSelected?.key === item.key;
              const ssh = item.project?.ssh;
              const sshOnline = ssh ? connectedSsh.has(ssh.identity) : false;
              return (
                <button
                  key={item.key}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={item.disabled}
                  className={`move-target-item${selected ? " selected" : ""}${item.disabled ? " is-current" : ""}`}
                  onClick={() => {
                    if (!item.disabled) setSelectedKey(item.key);
                  }}
                  onDoubleClick={() => {
                    if (!item.disabled) void confirmMove(item);
                  }}
                >
                  <span className="move-target-icon">
                    {item.projectId === null ? (
                      <MessageSquare size={15} />
                    ) : ssh ? (
                      <Server size={15} />
                    ) : (
                      <FolderGit2 size={15} />
                    )}
                  </span>
                  <div className="move-target-content">
                    <div className="move-target-head">
                      <span className="move-target-name">
                        <bdi>{item.name}</bdi>
                      </span>
                      {item.isCurrent && (
                        <span className="badge badge-neutral">
                          {t("moveTargetCurrent")}
                        </span>
                      )}
                      {ssh && (
                        <span className={sshOnline ? "ssh-tag" : "ssh-tag offline"}>
                          <Server size={10} />
                          <bdi>{sshLabel(ssh.target)}</bdi>
                        </span>
                      )}
                    </div>
                    <div className="move-target-path">
                      <bdi
                        dir={item.projectId === null ? undefined : "ltr"}
                        className={item.projectId === null ? undefined : "mono"}
                      >
                        {item.subtitle}
                      </bdi>
                    </div>
                    {item.project && (() => {
                      const effectiveCeiling = item.project.ssh
                        ? clampExecutionMode(
                            item.project.maxExecutionMode ?? "supervised",
                            "supervised"
                          )
                        : item.project.maxExecutionMode;
                      return (
                        <div className="move-target-tags">
                          <span className="move-meta-tag">
                            {t(
                              item.project.worktreePolicy === "isolated_worktree"
                                ? "moveWorktreeIsolatedTag"
                                : "moveWorktreeSharedTag"
                            )}
                          </span>
                          {effectiveCeiling && (
                            <span className="move-meta-tag warn">
                              {t("moveMaxModeTag", {
                                mode: formatModeLabel(effectiveCeiling, t),
                              })}
                            </span>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                  <span className="move-target-check" aria-hidden="true">
                    {selected && <Check size={14} />}
                  </span>
                </button>
              );
            })
          )}
        </div>

        {/* + Create New Project & Move */}
        <button
          type="button"
          className="move-create-project-btn"
          disabled={submitting || hasBusyThreads || entries === null}
          onClick={handleCreateProjectAndMove}
        >
          <FolderPlus size={14} />
          <span>{t("moveCreateNewProject")}</span>
        </button>

        {/* Workspace Safety Section */}
        {previewError ? (
          <div role="alert" className="card-row">
            <span className="agent-error-text">{previewError}</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setRevision((v) => v + 1)}
            >
              {t("retryLoad")}
            </button>
          </div>
        ) : entries === null ? (
          <div role="status" className="move-workspace-loading">
            {t("moveWorkspaceChecking")}
          </div>
        ) : (
          (hasLocalWorktrees || notableEntries.length > 0) && (
            <div className={`move-workspace-card${mustKeep ? " is-protected" : ""}`}>
              <div className="move-workspace-head">
                {mustKeep ? (
                  <ShieldAlert size={14} style={{ color: "var(--status-danger)" }} />
                ) : (
                  <Info size={14} style={{ color: "var(--ink-secondary)" }} />
                )}
                <span>{t("moveWorkspaceSectionTitle")}</span>
              </div>

              {hasLocalWorktrees && (
                <Switch
                  checked={keepWorkspaces}
                  onChange={setKeepClean}
                  disabled={submitting || mustKeep}
                  label={t("moveKeepWorktreeLabel")}
                  description={
                    mustKeep
                      ? t("moveKeepWorktreeRequired")
                      : keepClean
                        ? t("moveKeepWorktreeCleanOn")
                        : t("moveKeepWorktreeCleanOff")
                  }
                />
              )}

              {notableEntries.length > 0 && (
                <div className="move-workspace-entries">
                  {notableEntries.map((entry) => {
                    const entryProtected = isProtected(entry);
                    const isolated = entryProtected || entry.state === "clean";
                    const canReveal = Boolean(entry.path) && entry.state !== "remote";
                    const entryError = failedById[entry.threadId];
                    const stateNote =
                      entry.state === "chat_files"
                        ? t("moveChatFilesPreserved")
                        : entry.state === "remote"
                          ? t("moveRemotePreserved")
                          : entry.state === "shared"
                            ? t("moveSharedPreserved")
                            : t(statusLabels[entry.state]);

                    return (
                      <div key={entry.threadId} className="move-workspace-entry">
                        <div className="card-row">
                          <span
                            className="move-workspace-entry-title"
                            style={{
                              color: entryProtected
                                ? "var(--status-danger)"
                                : "var(--ink-primary)",
                            }}
                          >
                            {isBatch ? (
                              <>
                                <bdi>{entry.title}</bdi> · {stateNote}
                              </>
                            ) : (
                              stateNote
                            )}
                          </span>
                          {entryProtected && entry.path && (
                            <ExportThreadPatch threadId={entry.threadId} />
                          )}
                        </div>
                        {entryError && (
                          <span className="agent-error-text" style={{ fontSize: 12 }}>
                            {entryError}
                          </span>
                        )}
                        {entry.path && (
                          <div className="agent-path-row">
                            <bdi
                              className="mono"
                              dir="ltr"
                              style={{
                                fontSize: 11.5,
                                overflowWrap: "anywhere",
                                userSelect: "text",
                              }}
                            >
                              {entry.branch ? `${entry.branch} · ` : ""}
                              {entry.path}
                            </bdi>
                            {(isolated || canReveal) && entry.state !== "remote" && (
                              <button
                                type="button"
                                className="icon-btn icon-btn-sm"
                                title={t("revealInFolder")}
                                aria-label={t("revealInFolder")}
                                onClick={() =>
                                  void revealInFileManager(entry.path!).catch((e) =>
                                    pushToast(String(e), "error")
                                  )
                                }
                              >
                                <FolderOpen size={14} />
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )
        )}

        {/* Adaptation & History Continuity Notices */}
        <div className="move-notices">
          {adaptationNotices.map((notice) => (
            <div
              key={notice.id}
              className={`move-notice-row${notice.tone === "warn" ? " warn" : ""}`}
            >
              {notice.tone === "warn" ? (
                <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 1 }} />
              ) : (
                <Info size={13} style={{ flexShrink: 0, marginTop: 1 }} />
              )}
              <span>{notice.text}</span>
            </div>
          ))}
          <div className="move-notice-row">
            <Info size={13} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>{t("moveHistoryNotice")}</span>
          </div>
        </div>
      </div>
    </ModalShell>
  );
}
