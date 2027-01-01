import { preferredDiffWidth } from "../diffLayout";
import type { StoreContext } from './ports';
import type { ActiveModal, ActiveTab, ConversationViewMode, SettingsSection, WorkbenchTarget, WorkbenchTool } from './state';

/** Per-store navigation state and effects; no import of the public store singleton. */
export function createNavigation(ctx: Pick<StoreContext, "setState" | "state">) {

  return {
    actions: {
      selectThread(threadId: string, opts?: { tab?: ActiveTab; turnSeq?: number | null; }) {
        ctx.setState((prev) => {
          const target = prev.threads.find((th) => th.threadId === threadId);
          let nextTab = opts?.tab ?? prev.activeTab;
          let nextSettingsSection = prev.settingsSection;
          if (nextTab === "agents") {
            nextTab = "settings";
            nextSettingsSection = "agents";
          }
          const isDirect = !!target && target.projectId === null;
          if ((isDirect && nextTab === "diff") ||
            (nextTab === "workbench" && !prev.projects.some((p) => p.projectId === target?.projectId && !p.ssh))) {
            nextTab = "chat";
          }
          return {
            ...prev,
            activeThreadId: threadId,
            draftThread: null,
            activeTab: nextTab,
            settingsSection: nextSettingsSection,
            diffDrawerOpen: isDirect ? false : prev.diffDrawerOpen,
            diffSelectedFile: null,
            scrollToTurnSeq: opts?.turnSeq ?? null,
            diffTurnSeq: null,
          };
        });
      },

      clearScrollTarget() {
        ctx.setState((prev) =>
          prev.scrollToTurnSeq === null ? prev : { ...prev, scrollToTurnSeq: null }
        );
      },

      openWorkbench(tool?: WorkbenchTool, target?: WorkbenchTarget) {
        const thread = ctx.state.threads.find((th) => th.threadId === ctx.state.activeThreadId);
        const pid = thread ? thread.projectId : ctx.state.draftThread?.projectId;
        if (!pid || !ctx.state.projects.some((p) => p.projectId === pid && !p.ssh)) return;
        ctx.setState((prev) => ({
          ...prev,
          activeTab: "workbench",
          workbenchTool: tool ?? prev.workbenchTool,
          workbenchTarget: target ? { ...target, projectId: pid, threadId: thread?.threadId } : undefined,
          workbenchLaunch: target ? prev.workbenchLaunch + 1 : prev.workbenchLaunch,
          activeModal: null,
          editingProjectId: null,
          diffDrawerOpen: false,
        }));
      },

      setActiveTab(tab: ActiveTab, diffTurnSeq?: number | null) {
        ctx.setState((prev) => {
          if (tab === "diff" && !prev.activeThreadId && prev.draftThread) {
            return prev;
          }
          if (tab === "agents") {
            return {
              ...prev,
              activeTab: "settings",
              settingsSection: "agents",
              agentSettingsTab: undefined,
              activeModal: null,
              editingProjectId: null,
            };
          }
          return {
            ...prev,
            activeTab: tab,
            diffDrawerOpen: tab === "diff" ? false : prev.diffDrawerOpen,
            diffTurnSeq: diffTurnSeq !== undefined ? diffTurnSeq : prev.diffTurnSeq,
          };
        });
      },

      setConversationView(view: ConversationViewMode, turnSeq?: number | null) {
        ctx.setState((prev) => ({
          ...prev,
          activeTab: "chat",
          conversationView: view,
          scrollToTurnSeq: turnSeq !== undefined ? turnSeq : prev.scrollToTurnSeq,
        }));
      },

      toggleConversationView() {
        ctx.setState((prev) => ({
          ...prev,
          activeTab: "chat",
          conversationView: prev.conversationView === "trajectory" ? "chat" : "trajectory",
        }));
      },

      openSettings(section: SettingsSection = "general", agentSettingsTab?: "context") {
        ctx.setState((prev) => ({
          ...prev,
          activeTab: "settings",
          settingsSection: section,
          agentSettingsTab,
          activeModal: null,
          editingProjectId: null,
        }));
      },

      setSettingsSection(section: SettingsSection) {
        ctx.setState((prev) =>
          prev.settingsSection === section && prev.activeTab === "settings"
            ? prev
            : { ...prev, activeTab: "settings", settingsSection: section, agentSettingsTab: undefined }
        );
      },

      toggleSidebar(collapsed?: boolean) {
        ctx.setState((prev) => {
          const next = collapsed !== undefined ? collapsed : !prev.sidebarCollapsed;
          try {
            if (typeof window !== "undefined") {
              window.localStorage.setItem("ollie:sidebarCollapsed", next ? "1" : "0");
            }
          } catch {
            // ignore storage restrictions
          }
          return { ...prev, sidebarCollapsed: next };
        });
      },

      toggleDiffDrawer(
        open?: boolean,
        opts?: { turnSeq?: number | null; filePath?: string | null; }
      ) {
        ctx.setState((prev) => {
          const thread = prev.threads.find((th) => th.threadId === prev.activeThreadId);
          if (!thread || thread.projectId === null) return prev;
          // Store the user's intent. App measures the available width and can
          // restore the drawer after a temporary full-page presentation.
          const nextOpen = open ?? !(prev.activeTab === "diff" || (prev.activeTab === "chat" && prev.diffDrawerOpen));
          return {
            ...prev,
            activeTab: nextOpen || prev.activeTab === "diff" ? "chat" : prev.activeTab,
            diffDrawerOpen: nextOpen,
            diffTurnSeq: opts?.turnSeq !== undefined ? opts.turnSeq : prev.diffTurnSeq,
            diffSelectedFile: opts?.filePath !== undefined ? opts.filePath : prev.diffSelectedFile,
          };
        });
      },

      setDiffDrawerWidth(width: number) {
        const clamped = preferredDiffWidth(width);
        try {
          if (typeof window !== "undefined") {
            window.localStorage.setItem("ollie:diffDrawerWidth", String(clamped));
          }
        } catch {
          // ignore storage restrictions
        }
        ctx.setState((prev) =>
          prev.diffDrawerWidth === clamped ? prev : { ...prev, diffDrawerWidth: clamped }
        );
      },

      setDiffSelectedFile(filePath: string | null) {
        ctx.setState((prev) =>
          prev.diffSelectedFile === filePath ? prev : { ...prev, diffSelectedFile: filePath }
        );
      },

      setDiffTurnSeq(turnSeq: number | null) {
        ctx.setState((prev) => ({ ...prev, diffTurnSeq: turnSeq }));
      },

      openModal(modal: ActiveModal, editingProjectId: string | null = null) {
        ctx.setState((prev) => ({
          ...prev,
          activeModal: modal,
          editingProjectId,
          pendingMoveAfterCreateProject:
            (modal === "project" || modal === "ssh") && !editingProjectId
              ? prev.pendingMoveAfterCreateProject
              : null,
        }));
      },

      closeModal() {
        ctx.setState((prev) => ({
          ...prev,
          activeModal: null,
          editingProjectId: null,
          pendingMoveAfterCreateProject: null,
        }));
      },

      beginCreateProjectForMove(threadIds: string[], keepWorkspaces: boolean) {
        ctx.setState((prev) => ({
          ...prev,
          activeModal: "project",
          editingProjectId: null,
          pendingMoveAfterCreateProject: {
            threadIds: [...threadIds],
            keepWorkspaces,
          },
        }));
      },

      clearPendingMoveAfterCreateProject() {
        ctx.setState((prev) =>
          prev.pendingMoveAfterCreateProject === null
            ? prev
            : { ...prev, pendingMoveAfterCreateProject: null }
        );
      },

      setArenaThreads(leftId: string | null, rightId: string | null) {
        ctx.setState((prev) => ({
          ...prev,
          arenaLeftThreadId: leftId,
          arenaRightThreadId: rightId,
        }));
      }
    },
  };
}
