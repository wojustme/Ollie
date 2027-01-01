import React, { useEffect, useRef, useState } from "react";
import {
  Activity,
  AppWindow,
  GitBranch,
  PanelsTopLeft,
  MessageSquare,
  FileDiff,
  ShieldCheck,
  Swords,
  SlidersHorizontal,
  Code2,
  Folder,
  FolderInput,
  FolderOpen,
  Server,
  Coffee,
  Palette,
  Languages,
  Ellipsis,
  ChevronDown,
  Check,
  PanelLeftOpen,
  ArrowLeft,
} from "lucide-react";
import { useI18n } from "../i18n";
import { CopyThreadId } from "../components/ConversationIds";
import { SshStatusMenu, useSshOnline } from "../components/SshStatus";
import * as cmd from "../ipc/commands";
import {
  pushToast,
  storeActions,
  useStoreSelector,
} from "../ipc/store";
import { requestPrototypeCanvasToggle, usePrototypeCanvasStatus } from "../prototypes/canvasBridge";

const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);

function DisplayPreferences({
  threadId,
  onMoveThread,
  moveDisabled,
}: {
  threadId?: string;
  onMoveThread?: () => void;
  moveDisabled?: boolean;
}) {
  const { t, locale } = useI18n();
  const theme = useStoreSelector(s => s.settings.theme);
  const awake = useStoreSelector(s => s.settings.keepAwakeMode);
  const active = useStoreSelector(s => s.keepAwakeActive);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (ev: Event) => {
      if (!root.current?.contains(ev.target as Node)) setOpen(false);
    };
    const closeEscape = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    root.current?.querySelector<HTMLElement>('.dropdown-item, [aria-pressed="true"]')?.focus();
    document.addEventListener("pointerdown", closeOutside, true);
    document.addEventListener("focusin", closeOutside);
    document.addEventListener("keydown", closeEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside, true);
      document.removeEventListener("focusin", closeOutside);
      document.removeEventListener("keydown", closeEscape);
    };
  }, [open]);

  return (
    <div ref={root} className="dropdown-wrap">
      <button type="button" className="icon-btn header-more" ref={trigger}
        aria-label={t("moreActions")} title={t("moreActions")} aria-haspopup="dialog" aria-expanded={open}
        onClick={() => setOpen(v => !v)}>
        <Ellipsis size={18} />
      </button>
      {open && (
        <div className="dropdown-menu header-preferences" role="dialog" aria-label={t("moreActions")}>
          {threadId && <>
            {onMoveThread && (
              <button
                type="button"
                className="dropdown-item"
                disabled={moveDisabled}
                title={moveDisabled ? t("moveThreadBusyHint") : `${t("moveThreadToProject")} (${isMac ? "⌘⇧M" : "Ctrl+Shift+M"})`}
                onClick={() => {
                  setOpen(false);
                  onMoveThread();
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                  <FolderInput size={13} aria-hidden="true" />
                  <span>{t("moveThreadToProject")}</span>
                </span>
                <span className="kbd">{isMac ? "⌘⇧M" : "Ctrl+Shift+M"}</span>
              </button>
            )}
            <CopyThreadId threadId={threadId} placement="header" onClose={() => {
              setOpen(false);
              trigger.current?.focus();
            }} />
            <div className="dropdown-divider" />
          </>}
          <div className="preference-label"><Palette size={14} />{t("theme")}</div>
          <div role="group" aria-label={t("theme")}>
            {(["light", "dark", "system"] as const).map(value => (
              <button type="button" key={value} aria-pressed={theme === value}
                onClick={() => void storeActions.updateSettings({ theme: value })}>
                {t(value === "system" ? "themeSystem" : value === "light" ? "themeLight" : "themeDark")}
              </button>
            ))}
          </div>
          <div className="preference-label"><Languages size={14} />{t("language")}</div>
          <div role="group" aria-label={t("language")}>
            {(["zh-CN", "en-US"] as const).map(value => (
              <button type="button" key={value} aria-pressed={locale === value}
                onClick={() => void storeActions.updateSettings({ locale: value })}>
                {value === "zh-CN" ? "简体中文" : "English"}
              </button>
            ))}
          </div>
          <div className="preference-label"><Coffee size={14} />{t("keepAwake")}
            {active && <span className="badge badge-ok">{locale === "zh-CN" ? "生效中" : "Active"}</span>}
          </div>
          <div role="group" aria-label={t("keepAwake")}>
            {(["auto", "on", "off"] as const).map(value => (
              <button type="button" key={value} aria-pressed={awake === value}
                onClick={() => void storeActions.setKeepAwake(value)}>
                {t(value === "auto" ? "keepAwakeAuto" : value === "on" ? "keepAwakeOn" : "keepAwakeOff")}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export const Header: React.FC = () => {
  const { t, locale } = useI18n();
  const activeThreadId = useStoreSelector((s) => s.activeThreadId);
  const draftThread = useStoreSelector((s) => s.draftThread);
  const thread = useStoreSelector((s) =>
    s.activeThreadId ? s.threads.find((th) => th.threadId === s.activeThreadId) ?? null : null
  );
  const project = useStoreSelector((s) => {
    const active = s.activeThreadId
      ? s.threads.find((th) => th.threadId === s.activeThreadId) ?? null
      : null;
    const pid = active?.projectId ?? (active ? null : s.draftThread?.projectId ?? null);
    return pid ? s.projects.find((p) => p.projectId === pid) ?? null : null;
  });
  const activeTab = useStoreSelector((s) => s.activeTab);
  const conversationView = useStoreSelector((s) => s.conversationView);
  const settingsSection = useStoreSelector((s) => s.settingsSection);
  const sidebarCollapsed = useStoreSelector((s) => s.sidebarCollapsed);
  const diffDrawerOpen = useStoreSelector((s) => s.diffDrawerOpen);
  const diffCount = useStoreSelector((s) =>
    s.activeThreadId ? s.diffCountByThread[s.activeThreadId] ?? 0 : 0
  );
  const availableIdes = useStoreSelector((s) => s.availableIdes);
  const settings = useStoreSelector((s) => s.settings);
  const threadBusy = useStoreSelector((s) => {
    const id = s.activeThreadId;
    if (!id) return false;
    const th = s.threads.find((item) => item.threadId === id);
    return Boolean(
      s.preparingThreads[id] ||
      s.forkingThreads[id] ||
      (th && ["running", "awaiting_approval", "awaiting_question"].includes(th.status))
    );
  });

  const activeDraft = thread ? null : draftThread;
  const isThreadView = activeTab === "chat" || activeTab === "diff" || activeTab === "workbench";
  const isDirectChat =
    (!!thread && thread.projectId === null) ||
    (!!activeDraft && activeDraft.projectId === null);
  const hideDiff = isDirectChat || !!activeDraft || !thread;

  const openMoveCurrentThread = () => {
    if (!thread) return;
    if (threadBusy) {
      pushToast(t("moveThreadBusyHint"), "warn");
      return;
    }
    storeActions.openModal({ type: "move-threads", threadIds: [thread.threadId] });
  };

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [ideMenuOpen, setIdeMenuOpen] = useState(false);
  const ideWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setEditingTitle(false);
  }, [activeThreadId, activeTab]);

  useEffect(() => {
    if (!ideMenuOpen) return;
    const onDocClick = (ev: MouseEvent) => {
      if (ideWrapRef.current && !ideWrapRef.current.contains(ev.target as Node)) {
        setIdeMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [ideMenuOpen]);

  const online = useSshOnline(project?.ssh);
  const workspacePath =
    !isThreadView || project?.ssh
      ? null
      : thread?.worktreePath ?? project?.repoRootPath ?? null;

  const commitTitle = () => {
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (thread && trimmed && trimmed !== thread.title) {
      void storeActions.updateThread({
        threadId: thread.threadId,
        title: trimmed,
      });
    }
  };

  const handleOpenIde = async (ideId?: string) => {
    setIdeMenuOpen(false);
    if (!workspacePath) return;
    try {
      await cmd.openInIde(workspacePath, ideId ?? settings.preferredIde);
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : "Failed to open IDE",
        "error"
      );
    }
  };

  const handleRevealFolder = async () => {
    if (!workspacePath) return;
    try {
      await cmd.revealInFileManager(workspacePath);
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : "Failed to reveal folder",
        "error"
      );
    }
  };

  const settingsSectionLabel = {
    general: null,
    llm: t("llmSettings"),
    agents: t("agentsModeCli"),
    mcp: t("agentsModeMcp"),
    remote: locale === "zh-CN" ? "远程控制" : "Remote Control",
    shortcuts: locale === "zh-CN" ? "快捷键" : "Shortcuts",
  }[settingsSection];

  const globalViewMeta =
    activeTab === "approvals"
      ? { icon: <ShieldCheck size={15} style={{ color: "var(--accent)" }} />, title: t("tabApprovals") }
      : activeTab === "arena"
        ? { icon: <Swords size={15} style={{ color: "var(--accent)" }} />, title: t("arenaTitle") }
        : activeTab === "settings" || activeTab === "agents"
          ? {
              icon: <SlidersHorizontal size={15} style={{ color: "var(--accent)" }} />,
              title:
                activeTab === "agents"
                  ? `${t("settingsTitle")} · ${t("agentsModeCli")}`
                  : settingsSectionLabel
                    ? `${t("settingsTitle")} · ${settingsSectionLabel}`
                    : t("settingsTitle"),
            }
          : null;

  const isDiffActive = activeTab === "diff" || diffDrawerOpen;
  const protoStatus = usePrototypeCanvasStatus(thread?.threadId ?? null);
  const isProtoActive = activeTab === "chat" && protoStatus.open;

  return (
    <header
      className={`top-header${sidebarCollapsed ? " has-collapsed-sidebar" : ""}`}
      data-tauri-drag-region
    >
      <div className="header-left" data-tauri-drag-region>
        {sidebarCollapsed && (
          <button
            type="button"
            className="icon-btn header-sidebar-expand"
            title={`${t("expandSidebar")} (${isMac ? "⌘B" : "Ctrl+B"})`}
            aria-label={t("expandSidebar")}
            onClick={() => storeActions.toggleSidebar(false)}
          >
            <PanelLeftOpen size={15} />
          </button>
        )}

        {globalViewMeta ? (
          <div className="header-global-title" data-tauri-drag-region>
            {(thread || activeDraft) && (
              <button
                type="button"
                className="btn btn-ghost btn-sm header-back-btn"
                onClick={() => storeActions.setActiveTab("chat")}
                title={t("backToChat")}
              >
                <ArrowLeft size={13} />
                <span>{t("chatViewLabel")}</span>
              </button>
            )}
            <span className="header-global-heading">
              {globalViewMeta.icon}
              <span>{globalViewMeta.title}</span>
            </span>
          </div>
        ) : (
          <>
            {project?.ssh && (
              <SshStatusMenu
                key={thread?.threadId ?? project.projectId}
                project={project}
                path={thread?.worktreePath}
              />
            )}
            {thread ? (
              <>
                {editingTitle ? (
                  <input
                    type="text"
                    className="input header-title-input"
                    value={titleDraft}
                    autoFocus
                    onChange={(e) => setTitleDraft(e.target.value)}
                    onBlur={commitTitle}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") commitTitle();
                      if (e.key === "Escape") setEditingTitle(false);
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className="header-title-btn"
                    title={t("renameThreadHint")}
                    onClick={() => {
                      setTitleDraft(thread.title);
                      setEditingTitle(true);
                    }}
                  >
                    {thread.title}
                  </button>
                )}

                {isDirectChat ? (
                  <button
                    type="button"
                    className="branch-pill scope-pill direct-chat-pill"
                    title={threadBusy ? t("moveThreadBusyHint") : t("moveScopePillHint")}
                    onClick={openMoveCurrentThread}
                  >
                    <MessageSquare size={11} />
                    <span>{t("directChat")}</span>
                    <ChevronDown size={11} className="scope-pill-caret" />
                  </button>
                ) : (
                  <>
                    {project && (
                      <button
                        type="button"
                        className="branch-pill scope-pill project-scope-pill"
                        title={threadBusy ? t("moveThreadBusyHint") : `${project.repoRootPath} · ${t("moveScopePillHint")}`}
                        onClick={openMoveCurrentThread}
                      >
                        {project.ssh ? <Server size={11} /> : <Folder size={11} />}
                        <span>{project.name}</span>
                        <ChevronDown size={11} className="scope-pill-caret" />
                      </button>
                    )}
                    {thread.worktreeBranch && (
                      <span className="branch-pill" title={thread.worktreePath ?? ""}>
                        <GitBranch size={11} />
                        <span>{thread.worktreeBranch}</span>
                      </span>
                    )}
                  </>
                )}
              </>
            ) : activeDraft ? (
              <>
                <span className="header-title-static">
                  {activeDraft.projectId === null
                    ? t("draftDirectTitle")
                    : t("draftProjectTitle")}
                </span>

                {activeDraft.projectId === null ? (
                  <span
                    className="branch-pill direct-chat-pill"
                    title={t("directChatHint")}
                  >
                    <MessageSquare size={11} />
                    <span>{t("directChat")}</span>
                  </span>
                ) : (
                  project && (
                    <span
                      className="branch-pill draft-project-pill"
                      title={project.repoRootPath}
                    >
                      <Folder size={11} />
                      <span>{project.name}</span>
                    </span>
                  )
                )}
              </>
            ) : null}
          </>
        )}
      </div>

      <div className="header-right">
        {isThreadView && thread && (
          <div
            className="header-view-switch"
            role="tablist"
            aria-label={t("trajectoryToggle")}
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "chat" && conversationView === "chat"}
              className={`header-view-switch-btn${activeTab === "chat" && conversationView === "chat" ? " is-active" : ""}`}
              onClick={() => storeActions.setConversationView("chat")}
            >
              <MessageSquare size={12.5} />
              <span>{t("tabChat")}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "chat" && conversationView === "trajectory"}
              className={`header-view-switch-btn${activeTab === "chat" && conversationView === "trajectory" ? " is-active" : ""}`}
              title={`${t("trajectoryToggle")} (${isMac ? "⌘⇧T" : "Ctrl+Shift+T"})`}
              onClick={() => storeActions.setConversationView("trajectory")}
            >
              <Activity size={12.5} />
              <span>{t("tabTrajectory")}</span>
            </button>
          </div>
        )}
        {isThreadView && project && !project.ssh && (
          <button type="button"
            className={`btn btn-sm header-diff-btn${activeTab === "workbench" ? " is-active" : ""}`}
            aria-pressed={activeTab === "workbench"}
            title={`${t("tabWorkbench")} (${isMac ? "⌘5" : "Ctrl+5"})`}
            aria-label={t("tabWorkbench")}
            onClick={() => activeTab === "workbench" ? storeActions.setActiveTab("chat") : storeActions.openWorkbench()}>
            <PanelsTopLeft size={14} />
            <span className="header-workbench-label">{t("tabWorkbench")}</span>
          </button>
        )}
        {isThreadView && thread && protoStatus.count > 0 && (
          <button
            type="button"
            className={`btn btn-sm header-diff-btn header-proto-btn${isProtoActive ? " is-active" : ""}`}
            aria-pressed={isProtoActive}
            title={`${t("prototypeCanvasToggle")} (${isMac ? "⌘⇧P" : "Ctrl+Shift+P"})`}
            onClick={() => {
              const nextOpen = !isProtoActive;
              if (nextOpen) {
                if (activeTab !== "chat") storeActions.setActiveTab("chat");
                if (diffDrawerOpen) storeActions.toggleDiffDrawer(false);
              }
              requestPrototypeCanvasToggle(thread.threadId, nextOpen);
            }}
          >
            <AppWindow size={13} />
            <span className="header-diff-label">{t("tabPrototype")}</span>
            <span className="tab-count">
              {protoStatus.count > 1 ? protoStatus.count : `V${protoStatus.latestVersion}`}
            </span>
          </button>
        )}
        {isThreadView && !hideDiff && (
          <button
            type="button"
            className={`btn btn-sm header-diff-btn${isDiffActive ? " is-active" : ""}`}
            title={`${t("splitDiffToggle")} (${isMac ? "⌘D" : "Ctrl+D"})`}
            onClick={() => {
              if (activeTab === "diff") {
                storeActions.setActiveTab("chat");
              } else {
                storeActions.toggleDiffDrawer();
              }
            }}
          >
            <FileDiff size={13} />
            <span className="header-diff-label">{t("tabDiff")}</span>
            {online && diffCount > 0 && (
              <span className="tab-count">{diffCount}</span>
            )}
          </button>
        )}

        {isThreadView && !project?.ssh && workspacePath && (
          <>
            {/* External IDE Split Dropdown */}
            <div className="dropdown-wrap" ref={ideWrapRef}>
              <div className="btn-split-group">
                <button
                  type="button"
                  className="btn btn-sm btn-split-main"
                  title={t("openInIde")}
                  onClick={() => void handleOpenIde()}
                >
                  <Code2 size={13} />
                </button>
                <button
                  type="button"
                  className={`btn btn-sm btn-split-caret${ideMenuOpen ? " open" : ""}`}
                  onClick={() => setIdeMenuOpen((v) => !v)}
                  aria-label={locale === "zh-CN" ? "选择 IDE" : "Choose IDE"}
                  aria-expanded={ideMenuOpen}
                >
                  <ChevronDown size={12} />
                </button>
              </div>
              {ideMenuOpen && (
                <div className="dropdown-menu">
                  {availableIdes.map((ide) => (
                    <button
                      key={ide.id}
                      type="button"
                      className={`dropdown-item${ide.id === settings.preferredIde ? " active" : ""}`}
                      disabled={!ide.installed}
                      onClick={() => void handleOpenIde(ide.id)}
                    >
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 7,
                        }}
                      >
                        <span
                          className="ui-select-dot"
                          style={{
                            background: ide.installed
                              ? "var(--status-ok)"
                              : "var(--border-strong)",
                          }}
                        />
                        <span>{ide.name}</span>
                      </span>
                      {ide.id === settings.preferredIde && (
                        <Check size={13} style={{ color: "var(--accent)" }} />
                      )}
                    </button>
                  ))}
                  <div className="dropdown-divider" />
                  <button
                    type="button"
                    className="dropdown-item"
                    onClick={() => {
                      setIdeMenuOpen(false);
                      void handleRevealFolder();
                    }}
                  >
                    <span>{t("revealInFolder")}</span>
                    <FolderOpen size={13} style={{ color: "var(--ink-muted)" }} />
                  </button>
                </div>
              )}
            </div>

            {/* Reveal in File Manager */}
            <button
              type="button"
              className="icon-btn"
              title={t("revealInFolder")}
              onClick={() => void handleRevealFolder()}
            >
              <FolderOpen size={15} />
            </button>
          </>
        )}

        <DisplayPreferences
          threadId={isThreadView ? thread?.threadId : undefined}
          onMoveThread={isThreadView && thread ? openMoveCurrentThread : undefined}
          moveDisabled={threadBusy}
        />
      </div>
    </header>
  );
};
