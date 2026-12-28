import React, { useEffect, useRef, useState } from "react";
import {
  GitBranch,
  PanelsTopLeft,
  MessageSquare,
  FileDiff,
  ShieldCheck,
  Swords,
  SlidersHorizontal,
  Code2,
  Folder,
  FolderOpen,
  Coffee,
  Sun,
  Moon,
  ChevronDown,
  Check,
  PanelLeftOpen,
  ArrowLeft,
} from "lucide-react";
import { useI18n } from "../i18n";
import { SshStatusMenu, useSshOnline } from "../components/SshStatus";
import * as cmd from "../ipc/commands";
import {
  pushToast,
  storeActions,
  useStoreSelector,
} from "../ipc/store";
import type { KeepAwakeMode } from "../ipc/types";

const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);

export const Header: React.FC = () => {
  const { t, locale } = useI18n();
  const activeThreadId = useStoreSelector((s) => s.activeThreadId);
  const draftThread = useStoreSelector((s) => s.draftThread);
  const threads = useStoreSelector((s) => s.threads);
  const projects = useStoreSelector((s) => s.projects);
  const activeTab = useStoreSelector((s) => s.activeTab);
  const settingsSection = useStoreSelector((s) => s.settingsSection);
  const sidebarCollapsed = useStoreSelector((s) => s.sidebarCollapsed);
  const diffDrawerOpen = useStoreSelector((s) => s.diffDrawerOpen);
  const diffCount = useStoreSelector((s) =>
    s.activeThreadId ? s.diffCountByThread[s.activeThreadId] ?? 0 : 0
  );
  const availableIdes = useStoreSelector((s) => s.availableIdes);
  const settings = useStoreSelector((s) => s.settings);
  const keepAwakeActive = useStoreSelector((s) => s.keepAwakeActive);

  const thread = threads.find((th) => th.threadId === activeThreadId) ?? null;
  const activeDraft = thread ? null : draftThread;
  const isThreadView = activeTab === "chat" || activeTab === "diff" || activeTab === "workbench";
  const isDirectChat =
    (!!thread && thread.projectId === null) ||
    (!!activeDraft && activeDraft.projectId === null);
  const hideDiff = isDirectChat || !!activeDraft || !thread;
  const projectId = thread?.projectId ?? activeDraft?.projectId ?? null;
  const project = projectId
    ? projects.find((p) => p.projectId === projectId) ?? null
    : null;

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

  const cycleKeepAwake = () => {
    const order: KeepAwakeMode[] = ["auto", "on", "off"];
    const next = order[(order.indexOf(settings.keepAwakeMode) + 1) % order.length]!;
    void storeActions.setKeepAwake(next);
  };

  const toggleTheme = () => {
    const isDark = document.documentElement.dataset.theme === "dark";
    void storeActions.updateSettings({ theme: isDark ? "light" : "dark" });
  };

  const toggleLocale = () => {
    void storeActions.updateSettings({
      locale: locale === "zh-CN" ? "en-US" : "zh-CN",
    });
  };

  const keepAwakeLabel =
    settings.keepAwakeMode === "on"
      ? t("keepAwakeOn")
      : settings.keepAwakeMode === "off"
        ? t("keepAwakeOff")
        : t("keepAwakeAuto");

  const settingsSectionLabel =
    settingsSection === "agents"
      ? t("agentsModeCli")
      : settingsSection === "mcp"
        ? t("agentsModeMcp")
        : settingsSection === "shortcuts"
          ? locale === "zh-CN"
            ? "快捷键"
            : "Shortcuts"
          : null;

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
                  <span
                    className="branch-pill direct-chat-pill"
                    title={t("directChatHint")}
                  >
                    <MessageSquare size={11} />
                    <span>{t("directChat")}</span>
                  </span>
                ) : (
                  thread.worktreeBranch && (
                    <span className="branch-pill" title={thread.worktreePath ?? ""}>
                      <GitBranch size={11} />
                      <span>{thread.worktreeBranch}</span>
                    </span>
                  )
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
                  aria-label="Choose IDE"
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

        {/* Keep Awake Tri-State Toggle */}
        <button
          type="button"
          className={`btn btn-sm${keepAwakeActive ? "" : " btn-ghost"}`}
          style={
            keepAwakeActive
              ? { borderColor: "var(--accent-border)", color: "var(--accent)" }
              : undefined
          }
          title={`${t("keepAwake")}: ${keepAwakeLabel}`}
          onClick={cycleKeepAwake}
        >
          <Coffee size={13} />
          <span className="keep-awake-label">{keepAwakeLabel}</span>
        </button>

        {/* Theme Toggle */}
        <button
          type="button"
          className="icon-btn"
          title={t("theme")}
          onClick={toggleTheme}
        >
          {settings.theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
        </button>

        {/* Language Toggle */}
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          style={{ fontWeight: 700, padding: "4px 7px" }}
          onClick={toggleLocale}
          title={t("language")}
        >
          {locale === "zh-CN" ? "EN" : "中"}
        </button>
      </div>
    </header>
  );
};
