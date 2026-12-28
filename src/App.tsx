import React, { Suspense, lazy, useEffect, useMemo, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { createTranslator, I18nContext } from "./i18n";
import { isTauriRuntime } from "./ipc/commands";
import { getState, storeActions, useStoreSelector } from "./ipc/store";
import { Sidebar } from "./panes/Sidebar";
import { Header } from "./panes/Header";
import { ConversationPane } from "./panes/ConversationPane";
import "./components/ssh.css";
import { ToastHost } from "./components/ToastHost";
import { usePerformance } from "./usePerformance";

const Workbench = lazy(() => import("./workbench/Workbench"));
const TaskOverview = lazy(() => import("./tasks/TaskOverview"));
const GitDiffPane = lazy(() =>
  import("./panes/GitDiffPane").then((m) => ({ default: m.GitDiffPane }))
);
const ApprovalsPane = lazy(() =>
  import("./panes/ApprovalsPane").then((m) => ({ default: m.ApprovalsPane }))
);
const ArenaPane = lazy(() =>
  import("./panes/ArenaPane").then((m) => ({ default: m.ArenaPane }))
);
const SettingsWorkbench = lazy(() =>
  import("./panes/settings/SettingsWorkbench")
);
const ProjectModal = lazy(() =>
  import("./components/modals/ProjectModal").then((m) => ({ default: m.ProjectModal }))
);
const SshModal = lazy(() =>
  import("./components/modals/SshModal").then((m) => ({ default: m.SshModal }))
);
const EditSshProject = lazy(() =>
  import("./components/modals/SshModal").then((m) => ({ default: m.EditSshProject }))
);
const DisconnectSsh = lazy(() =>
  import("./components/modals/SshModal").then((m) => ({ default: m.DisconnectSsh }))
);
const DeleteSshThread = lazy(() =>
  import("./components/modals/SshModal").then((m) => ({ default: m.DeleteSshThread }))
);
const RecoveryModal = lazy(() => import("./components/modals/RecoveryModal"));
const DeleteThreadModal = lazy(() =>
  import("./components/modals/DeleteThreadModal").then((m) => ({
    default: m.DeleteThreadModal,
  }))
);
const SearchModal = lazy(() =>
  import("./components/modals/SearchModal").then((m) => ({ default: m.SearchModal }))
);
const CommandPalette = lazy(() =>
  import("./components/modals/CommandPalette").then((m) => ({
    default: m.CommandPalette,
  }))
);

const paneFallback = (
  <div className="empty-state">
    <p>…</p>
  </div>
);

export const App: React.FC = () => {
  const locale = useStoreSelector((s) => s.settings.locale);
  const theme = useStoreSelector((s) => s.settings.theme);
  const platform = useStoreSelector((s) => s.platform);
  usePerformance();
  const activeThreadId = useStoreSelector((s) => s.activeThreadId);
  const activeTab = useStoreSelector((s) => s.activeTab);
  const workbenchLaunch = useStoreSelector((s) => s.workbenchLaunch);
  const settingsSection = useStoreSelector((s) => s.settingsSection);
  const diffDrawerOpen = useStoreSelector((s) => s.diffDrawerOpen);
  const diffDrawerWidth = useStoreSelector((s) => s.diffDrawerWidth);
  const activeModal = useStoreSelector((s) => s.activeModal);
  const modalProject = useStoreSelector((s) => s.projects.find((p) => p.projectId === s.editingProjectId));
  const activeThread = useStoreSelector((s) =>
    s.threads.find((th) => th.threadId === s.activeThreadId) ?? null
  );
  const sshOnline = useStoreSelector((s) => {
    const thread = s.threads.find((th) => th.threadId === s.activeThreadId);
    const ssh = s.projects.find((p) => p.projectId === thread?.projectId)?.ssh;
    return !ssh || s.connectedSsh.has(ssh.identity);
  });

  const showSplitDiff =
    activeTab === "chat" &&
    diffDrawerOpen &&
    Boolean(activeThread && activeThread.projectId !== null);

  const splitDrawerRef = useRef<HTMLDivElement | null>(null);
  const splitDragRef = useRef<{ pointerId: number; startX: number; startW: number } | null>(null);

  // Bootstrap state & engine event stream once on mount
  useEffect(() => {
    void storeActions.init();
    if (import.meta.env.DEV && !isTauriRuntime() && new URLSearchParams(location.search).get("settings") === "llm") {
      storeActions.openSettings("llm");
    }
  }, []);

  useEffect(() => {
    if (!activeThreadId) return;
    void storeActions.loadTurns(activeThreadId);
    if (sshOnline) void storeActions.refreshDiffCount(activeThreadId);
  }, [activeThreadId, sshOnline]);

  // Theme resolution (Light / Dark / System)
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const resolved =
        theme === "system" ? (mq.matches ? "dark" : "light") : theme;
      document.documentElement.dataset.theme = resolved;
      try {
        localStorage.setItem("ollie:theme", theme);
      } catch {
        // ignore storage restrictions
      }
    };
    apply();
    if (theme === "system") {
      mq.addEventListener("change", apply);
      return () => mq.removeEventListener("change", apply);
    }
    return undefined;
  }, [theme]);

  // Sync HTML lang and native overlay titlebar markers
  useEffect(() => {
    document.documentElement.lang = locale;
    try {
      localStorage.setItem("ollie:locale", locale);
    } catch {
      // ignore storage restrictions
    }
  }, [locale]);

  useEffect(() => {
    document.documentElement.dataset.platform = platform;
    document.documentElement.dataset.nativeOverlay =
      isTauriRuntime() && platform === "macos" ? "true" : "false";
  }, [platform]);

  // Listen to native macOS Application Menu events
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<string>("ollie://menu", (ev) => {
      const action = ev.payload;
      const s = getState();
      if (action === "settings") {
        if (
          s.activeTab === "settings" &&
          s.settingsSection === "general" &&
          s.activeModal === null
        ) {
          storeActions.setActiveTab("chat");
        } else {
          storeActions.openSettings("general");
        }
      } else if (action === "new_chat") {
        const th = s.threads.find((item) => item.threadId === s.activeThreadId);
        storeActions.startDraftThread(th?.projectId ?? s.draftThread?.projectId ?? null);
      } else if (action === "new_project") {
        storeActions.openModal("project", null);
      } else if (action === "toggle_sidebar") {
        storeActions.toggleSidebar();
      } else if (action === "toggle_diff") {
        const th = s.threads.find((item) => item.threadId === s.activeThreadId);
        if (!th || th.projectId === null) return;
        if (s.activeTab === "diff") storeActions.setActiveTab("chat");
        else storeActions.toggleDiffDrawer();
      } else if (action === "search") {
        if (s.activeModal === "search") storeActions.closeModal();
        else storeActions.openModal("search");
      } else if (action === "command_palette") {
        if (s.activeModal === "command") storeActions.closeModal();
        else storeActions.openModal("command");
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // Global desktop keyboard shortcuts:
  // Cmd/Ctrl+K, Cmd/Ctrl+Shift+F, Cmd/Ctrl+N, Cmd/Ctrl+B, Cmd/Ctrl+D,
  // Cmd/Ctrl+,, Cmd/Ctrl+1..5, Alt+Up/Down, Escape
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const isMod = ev.metaKey || ev.ctrlKey;
      const toggleWorkbench = isMod && ev.key === "5" && !ev.shiftKey && !ev.altKey;
      const toggleTasks = isMod && ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === "j";
      if (ev.target instanceof Element && ev.target.closest(".xterm") && !toggleWorkbench && !toggleTasks) return;

      if (ev.key === "Escape") {
        if (getState().activeModal !== null) {
          ev.preventDefault();
          storeActions.closeModal();
        }
        return;
      }

      // Alt+Up / Alt+Down: switch active thread quickly
      if (ev.altKey && !isMod && (ev.key === "ArrowUp" || ev.key === "ArrowDown")) {
        const target = ev.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable)
        ) {
          return;
        }
        const s = getState();
        if (s.activeModal !== null) return;
        const visible = s.threads.filter((th) => !th.archived);
        if (visible.length === 0) return;
        ev.preventDefault();
        const idx = visible.findIndex((th) => th.threadId === s.activeThreadId);
        const delta = ev.key === "ArrowDown" ? 1 : -1;
        const nextIdx =
          idx < 0 ? 0 : (idx + delta + visible.length) % visible.length;
        const nextThread = visible[nextIdx];
        if (nextThread) storeActions.selectThread(nextThread.threadId, { tab: "chat" });
        return;
      }

      if (!isMod) return;
      const lower = ev.key.toLowerCase();

      if (toggleTasks) {
        ev.preventDefault();
        const cur = getState().activeModal;
        if (cur === "tasks") storeActions.closeModal();
        else if (!cur) storeActions.openModal("tasks");
      } else if (toggleWorkbench && !getState().activeModal) {
        ev.preventDefault();
        if (getState().activeTab === "workbench") storeActions.setActiveTab("chat");
        else storeActions.openWorkbench();
      } else if (lower === "k" && !ev.shiftKey) {
        ev.preventDefault();
        const cur = getState().activeModal;
        if (cur === "command") storeActions.closeModal();
        else storeActions.openModal("command");
      } else if (lower === "f" && ev.shiftKey) {
        ev.preventDefault();
        const cur = getState().activeModal;
        if (cur === "search") storeActions.closeModal();
        else storeActions.openModal("search");
      } else if (lower === "n" && !ev.shiftKey) {
        ev.preventDefault();
        const s = getState();
        const thread = s.threads.find((th) => th.threadId === s.activeThreadId);
        const targetProjectId =
          thread?.projectId ?? s.draftThread?.projectId ?? null;
        storeActions.startDraftThread(targetProjectId);
      } else if (lower === "b" && !ev.shiftKey && !ev.altKey) {
        const target = ev.target as HTMLElement | null;
        // Preserve Cmd/Ctrl+B bold shortcut when focus is inside the rich Markdown editor
        if (target?.closest(".composer-rich-editor")) return;
        ev.preventDefault();
        storeActions.toggleSidebar();
      } else if (lower === "d" && !ev.shiftKey && !ev.altKey) {
        const s = getState();
        if (s.activeModal !== null) return;
        const thread = s.threads.find((th) => th.threadId === s.activeThreadId);
        if (!thread || thread.projectId === null) return;
        ev.preventDefault();
        if (s.activeTab === "diff") storeActions.setActiveTab("chat");
        else storeActions.toggleDiffDrawer();
      } else if (ev.key === "," && !ev.shiftKey && !ev.altKey) {
        ev.preventDefault();
        const s = getState();
        if (
          s.activeTab === "settings" &&
          s.settingsSection === "general" &&
          s.activeModal === null
        ) {
          storeActions.setActiveTab("chat");
        } else {
          storeActions.openSettings("general");
        }
      } else if (!ev.shiftKey && !ev.altKey && (ev.key === "1" || ev.key === "2" || ev.key === "3" || ev.key === "4")) {
        if (getState().activeModal !== null) return;
        ev.preventDefault();
        if (ev.key === "4") {
          storeActions.openSettings("agents");
        } else {
          const map = { "1": "chat", "2": "approvals", "3": "arena" } as const;
          storeActions.setActiveTab(map[ev.key]);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleSplitPointerDown = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (splitDragRef.current || ev.button !== 0 || !ev.isPrimary) return;
    ev.preventDefault();
    ev.currentTarget.setPointerCapture(ev.pointerId);
    splitDragRef.current = {
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startW: diffDrawerWidth,
    };
  };

  const handleSplitPointerMove = (ev: React.PointerEvent<HTMLDivElement>) => {
    const drag = splitDragRef.current;
    if (!drag || drag.pointerId !== ev.pointerId || !splitDrawerRef.current) return;
    const maxW = Math.max(420, Math.round(window.innerWidth * 0.65));
    const next = Math.max(360, Math.min(maxW, Math.round(drag.startW + (drag.startX - ev.clientX))));
    splitDrawerRef.current.style.width = `${next}px`;
    if (ev.type === "pointerup") {
      splitDragRef.current = null;
      storeActions.setDiffDrawerWidth(next);
    }
  };

  const handleSplitCancel = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (splitDragRef.current?.pointerId !== ev.pointerId) return;
    splitDragRef.current = null;
    if (splitDrawerRef.current) {
      splitDrawerRef.current.style.width = `${diffDrawerWidth}px`;
    }
  };

  const i18nValue = useMemo(
    () => ({
      locale,
      t: createTranslator(locale),
    }),
    [locale]
  );

  return (
    <I18nContext.Provider value={i18nValue}>
      <div className="app-shell">
        <Sidebar />
        <main className="app-main">
          <Header />
          <div className={`app-pane-body${showSplitDiff ? " has-split-diff" : ""}`}>
            {activeTab === "chat" && (
              <>
                <div className="app-chat-column">
                  <ConversationPane />
                </div>
                {showSplitDiff && (
                  <>
                    <div
                      className="split-diff-resizer"
                      onPointerDown={handleSplitPointerDown}
                      onPointerMove={handleSplitPointerMove}
                      onPointerUp={handleSplitPointerMove}
                      onPointerCancel={handleSplitCancel}
                      onLostPointerCapture={handleSplitCancel}
                    />
                    <div
                      ref={splitDrawerRef}
                      className="split-diff-drawer"
                      style={{ width: diffDrawerWidth }}
                    >
                      <Suspense fallback={paneFallback}>
                        <GitDiffPane key={`split_${activeThreadId}`} mode="drawer" />
                      </Suspense>
                    </div>
                  </>
                )}
              </>
            )}
            {activeTab === "diff" && (
              <Suspense fallback={paneFallback}>
                <GitDiffPane key={activeThreadId} mode="full" />
              </Suspense>
            )}
            {activeTab === "workbench" && (
              <Suspense fallback={paneFallback}>
                <Workbench key={JSON.stringify([activeThreadId, workbenchLaunch])} />
              </Suspense>
            )}
            {activeTab === "approvals" && (
              <Suspense fallback={paneFallback}>
                <ApprovalsPane />
              </Suspense>
            )}
            {activeTab === "arena" && (
              <Suspense fallback={paneFallback}>
                <ArenaPane />
              </Suspense>
            )}
            {(activeTab === "settings" || activeTab === "agents") && (
              <Suspense fallback={paneFallback}>
                <SettingsWorkbench
                  section={activeTab === "agents" ? "agents" : settingsSection}
                  onSectionChange={(next) => storeActions.setSettingsSection(next)}
                />
              </Suspense>
            )}
          </div>
        </main>
      </div>

      <Suspense fallback={null}>
        {activeModal === "project" && (modalProject?.ssh
          ? <EditSshProject project={modalProject} />
          : <ProjectModal />)}
        {activeModal === "ssh" && <SshModal key={modalProject?.projectId} project={modalProject} />}
        {activeModal === "ssh-disconnect" && modalProject?.ssh && <DisconnectSsh ssh={modalProject.ssh} />}
        {activeModal && typeof activeModal === "object" && activeModal.type === "ssh-delete-thread" &&
          <DeleteSshThread threadId={activeModal.threadId} />}
        {activeModal && typeof activeModal === "object" && activeModal.type === "delete-thread" &&
          <DeleteThreadModal threadId={activeModal.threadId} />}
        {activeModal && typeof activeModal === "object" && activeModal.type === "recovery" &&
          <RecoveryModal key={`${activeModal.threadId}:${activeModal.seq}`} {...activeModal} />}
        {activeModal === "search" && <SearchModal />}
        {activeModal === "tasks" && <TaskOverview />}
        {activeModal === "command" && <CommandPalette />}
      </Suspense>

      <ToastHost />
    </I18nContext.Provider>
  );
};
