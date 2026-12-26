import React, { useEffect, useMemo } from "react";
import { createTranslator, I18nContext } from "./i18n";
import { getState, storeActions, useStoreSelector } from "./ipc/store";
import { Sidebar } from "./panes/Sidebar";
import { Header } from "./panes/Header";
import { ConversationPane } from "./panes/ConversationPane";
import { GitDiffPane } from "./panes/GitDiffPane";
import { ApprovalsPane } from "./panes/ApprovalsPane";
import { ArenaPane } from "./panes/ArenaPane";
import { AgentsPane } from "./panes/AgentsPane";
import { ProjectModal } from "./components/modals/ProjectModal";
import { DeleteSshThread, DisconnectSsh, EditSshProject, SshModal } from "./components/modals/SshModal";
import "./components/ssh.css";
import { AccountsModal } from "./components/modals/AccountsModal";
import { SearchModal } from "./components/modals/SearchModal";
import { CommandPalette } from "./components/modals/CommandPalette";
import { SettingsModal } from "./components/modals/SettingsModal";
import { ToastHost } from "./components/ToastHost";
import { usePerformance } from "./usePerformance";

export const App: React.FC = () => {
  const locale = useStoreSelector((s) => s.settings.locale);
  const theme = useStoreSelector((s) => s.settings.theme);
  usePerformance();
  const activeThreadId = useStoreSelector((s) => s.activeThreadId);
  const activeTab = useStoreSelector((s) => s.activeTab);
  const activeModal = useStoreSelector((s) => s.activeModal);
  const modalProject = useStoreSelector((s) => s.projects.find((p) => p.projectId === s.editingProjectId));
  const sshOnline = useStoreSelector((s) => {
    const thread = s.threads.find((th) => th.threadId === s.activeThreadId);
    const ssh = s.projects.find((p) => p.projectId === thread?.projectId)?.ssh;
    return !ssh || s.connectedSsh.has(ssh.identity);
  });

  // Bootstrap state & engine event stream once on mount
  useEffect(() => {
    void storeActions.init();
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

  // Sync HTML lang attribute
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  // Global keyboard shortcuts: Cmd/Ctrl+K, Cmd/Ctrl+Shift+F, Cmd/Ctrl+N, Escape
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const isMod = ev.metaKey || ev.ctrlKey;

      if (ev.key === "Escape") {
        if (getState().activeModal !== null) {
          ev.preventDefault();
          storeActions.closeModal();
        }
        return;
      }

      if (!isMod) return;
      const lower = ev.key.toLowerCase();

      if (lower === "k" && !ev.shiftKey) {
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
        const activeThread = s.threads.find(
          (th) => th.threadId === s.activeThreadId
        );
        const targetProjectId =
          activeThread?.projectId ?? s.draftThread?.projectId ?? null;
        storeActions.startDraftThread(targetProjectId);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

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
          <div className="app-pane-body">
            {activeTab === "chat" && <ConversationPane />}
            {activeTab === "diff" && <GitDiffPane key={activeThreadId} />}
            {activeTab === "approvals" && <ApprovalsPane />}
            {activeTab === "arena" && <ArenaPane />}
            {activeTab === "agents" && <AgentsPane />}
          </div>
        </main>
      </div>

      {activeModal === "project" && (modalProject?.ssh
        ? <EditSshProject project={modalProject} />
        : <ProjectModal />)}
      {activeModal === "ssh" && <SshModal key={modalProject?.projectId} project={modalProject} />}
      {activeModal === "ssh-disconnect" && modalProject?.ssh && <DisconnectSsh ssh={modalProject.ssh} />}
      {activeModal && typeof activeModal === "object" && activeModal.type === "ssh-delete-thread" &&
        <DeleteSshThread threadId={activeModal.threadId} />}
      {activeModal === "accounts" && <AccountsModal />}
      {activeModal === "search" && <SearchModal />}
      {activeModal === "command" && <CommandPalette />}
      {activeModal === "settings" && <SettingsModal />}

      <ToastHost />
    </I18nContext.Provider>
  );
};
