import React, { useMemo, useState } from "react";
import { Command } from "lucide-react";
import { useI18n } from "../../i18n";
import { storeActions, useStoreSelector } from "../../ipc/store";
import { sshLabel } from "../../ipc/ssh";

interface PaletteAction {
  id: string;
  label: string;
  group: string;
  shortcut?: string;
  run: () => void;
}

export const CommandPalette: React.FC = () => {
  const { t, locale } = useI18n();
  const threads = useStoreSelector((s) => s.threads);
  const projects = useStoreSelector((s) => s.projects);
  const activeThreadId = useStoreSelector((s) => s.activeThreadId);
  const draftThread = useStoreSelector((s) => s.draftThread);
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);

  const actions = useMemo<PaletteAction[]>(() => {
    const activeThread =
      threads.find((th) => th.threadId === activeThreadId) ?? null;
    const activeScopeProjectId =
      activeThread?.projectId ?? draftThread?.projectId ?? null;
    const isDirectChat =
      (!!activeThread && activeThread.projectId === null) ||
      (!!draftThread && draftThread.projectId === null);
    const hideDiffTab = isDirectChat || !!draftThread;
    const activeProject =
      (activeScopeProjectId
        ? projects.find((p) => p.projectId === activeScopeProjectId)
        : null) ??
      projects[0] ??
      null;

    const base: PaletteAction[] = [
      {
        id: "new-direct-chat",
        label: t("newDirectChat"),
        group: "Action",
        shortcut: !activeScopeProjectId ? "⌘N" : undefined,
        run: () => {
          storeActions.startDraftThread(null);
        },
      },
      ...(activeProject
        ? [
            {
              id: "new-project-thread",
              label: `${t("newProjectThread")} · ${activeProject.name}` +
                (activeProject.ssh ? " · " + sshLabel(activeProject.ssh.target) : ""),
              group: "Action",
              shortcut: activeScopeProjectId ? "⌘N" : undefined,
              run: () => {
                storeActions.startDraftThread(activeProject.projectId);
              },
            },
          ]
        : []),
      {
        id: "new-project",
        label: t("newProject"),
        group: "Action",
        run: () => storeActions.openModal("project", null),
      },
      {
        id: "ssh-connect",
        label: t("sshCommand"),
        group: "Action",
        run: () => storeActions.openModal("ssh"),
      },
      {
        id: "tab-chat",
        label: `View: ${t("tabChat")}`,
        group: "View",
        run: () => storeActions.setActiveTab("chat"),
      },
      ...(!hideDiffTab
        ? [
            {
              id: "tab-diff",
              label: `View: ${t("tabDiff")}`,
              group: "View",
              run: () => storeActions.setActiveTab("diff"),
            },
          ]
        : []),
      {
        id: "tab-approvals",
        label: `View: ${t("tabApprovals")}`,
        group: "View",
        run: () => storeActions.setActiveTab("approvals"),
      },
      {
        id: "tab-arena",
        label: `View: ${t("tabArena")}`,
        group: "View",
        run: () => storeActions.setActiveTab("arena"),
      },
      {
        id: "open-search",
        label: t("search"),
        group: "Modal",
        shortcut: "⌘⇧F",
        run: () => storeActions.openModal("search"),
      },
      {
        id: "open-accounts",
        label: t("accounts"),
        group: "Modal",
        run: () => storeActions.openModal("accounts"),
      },
      {
        id: "open-agents",
        label: t("agentsManageTitle"),
        group: "View",
        run: () => storeActions.setActiveTab("agents"),
      },
      {
        id: "open-settings",
        label: t("settings"),
        group: "Modal",
        run: () => storeActions.openModal("settings"),
      },
      {
        id: "toggle-theme",
        label: `${t("theme")}: Light / Dark`,
        group: "Preference",
        run: () => {
          const isDark = document.documentElement.dataset.theme === "dark";
          void storeActions.updateSettings({ theme: isDark ? "light" : "dark" });
        },
      },
      {
        id: "toggle-lang",
        label: `${t("language")}: 中文 / English`,
        group: "Preference",
        run: () =>
          void storeActions.updateSettings({
            locale: locale === "zh-CN" ? "en-US" : "zh-CN",
          }),
      },
    ];

    const byProjectId = new Map(projects.map((p) => [p.projectId, p]));
    for (const th of threads.filter((x) => !x.archived)) {
      const ssh = th.projectId ? byProjectId.get(th.projectId)?.ssh : undefined;
      base.push({
        id: `thread_${th.threadId}`,
        label: ssh ? th.title + " · SSH · " + sshLabel(ssh.target) : th.title,
        group: "Thread",
        run: () => storeActions.selectThread(th.threadId, { tab: "chat" }),
      });
    }

    return activeScopeProjectId && activeProject?.ssh
      ? base.filter((action) => action.id !== "tab-arena")
      : base;
  }, [threads, projects, activeThreadId, draftThread, t, locale]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(
      (a) =>
        a.label.toLowerCase().includes(q) || a.group.toLowerCase().includes(q)
    );
  }, [actions, query]);

  const execute = (act: PaletteAction) => {
    storeActions.closeModal();
    act.run();
  };

  const handleKeyDown = (ev: React.KeyboardEvent) => {
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      setSelectedIdx((i) => Math.min(Math.max(0, filtered.length - 1), i + 1));
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      setSelectedIdx((i) => Math.max(0, i - 1));
    } else if (ev.key === "Enter" && filtered[selectedIdx]) {
      ev.preventDefault();
      execute(filtered[selectedIdx]!);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) storeActions.closeModal();
      }}
    >
      <div className="palette-dialog" onKeyDown={handleKeyDown}>
        <div className="palette-input-row">
          <Command size={16} style={{ color: "var(--accent)" }} />
          <input
            type="text"
            className="palette-input"
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIdx(0);
            }}
            placeholder={t("commandPlaceholder")}
          />
          <span className="kbd">ESC</span>
        </div>

        <div className="palette-list">
          {filtered.map((act, idx) => (
            <button
              key={act.id}
              type="button"
              className={`palette-item${idx === selectedIdx ? " selected" : ""}`}
              onMouseEnter={() => setSelectedIdx(idx)}
              onClick={() => execute(act)}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                <span className="badge badge-neutral">{act.group}</span>
                <span style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {act.label}
                </span>
              </div>
              {act.shortcut && <span className="kbd">{act.shortcut}</span>}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};
