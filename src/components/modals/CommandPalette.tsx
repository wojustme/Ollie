import React, { useMemo, useState } from "react";
import { Command } from "lucide-react";
import { useI18n } from "../../i18n";
import { pushToast, storeActions, useStoreSelector } from "../../ipc/store";
import { sshLabel } from "../../ipc/ssh";
import { requestPrototypeCanvasToggle, usePrototypeCanvasStatus } from "../../prototypes/canvasBridge";

interface PaletteAction {
  id: string;
  label: string;
  keywords?: string;
  group: string;
  shortcut?: string;
  run: () => void;
}

const isMacPlatform =
  typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);
const modKey = (k: string) => (isMacPlatform ? `⌘${k}` : `Ctrl+${k}`);

export const CommandPalette: React.FC = () => {
  const { t, locale } = useI18n();
  const threads = useStoreSelector((s) => s.threads);
  const projects = useStoreSelector((s) => s.projects);
  const activeThreadId = useStoreSelector((s) => s.activeThreadId);
  const draftThread = useStoreSelector((s) => s.draftThread);
  const activeTab = useStoreSelector((s) => s.activeTab);
  const diffDrawerOpen = useStoreSelector((s) => s.diffDrawerOpen);
  const preparingThreads = useStoreSelector((s) => s.preparingThreads);
  const forkingThreads = useStoreSelector((s) => s.forkingThreads);
  const protoStatus = usePrototypeCanvasStatus(activeThreadId);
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

    const grpAction = t("cmdGroupAction");
    const grpView = t("cmdGroupView");
    const grpModal = t("cmdGroupModal");
    const grpPref = t("cmdGroupPreference");
    const grpThread = t("cmdGroupThread");

    const base: PaletteAction[] = [
      {
        id: "new-direct-chat",
        label: t("newDirectChat"),
        group: grpAction,
        shortcut: !activeScopeProjectId ? modKey("N") : undefined,
        run: () => {
          storeActions.startDraftThread(null);
        },
      },
      ...(activeProject
        ? [
            {
              id: "new-project-thread",
              label:
                `${t("newProjectThread")} · ${activeProject.name}` +
                (activeProject.ssh ? " · " + sshLabel(activeProject.ssh.target) : ""),
              group: grpAction,
              shortcut: activeScopeProjectId ? modKey("N") : undefined,
              run: () => {
                storeActions.startDraftThread(activeProject.projectId);
              },
            },
          ]
        : []),
      {
        id: "new-project",
        label: t("newProject"),
        group: grpAction,
        run: () => storeActions.openModal("project", null),
      },
      ...(activeThread
        ? [
            {
              id: "move-active-thread",
              label: t("cmdMoveThread"),
              keywords: "move thread project direct chat 移动 会话 项目 单聊 转移",
              group: grpAction,
              shortcut: isMacPlatform ? "⌘⇧M" : "Ctrl+Shift+M",
              run: () => {
                const busy = Boolean(
                  preparingThreads[activeThread.threadId] ||
                  forkingThreads[activeThread.threadId] ||
                  ["running", "awaiting_approval", "awaiting_question"].includes(
                    activeThread.status
                  )
                );
                if (busy) {
                  pushToast(t("moveThreadBusyHint"), "warn");
                  return;
                }
                storeActions.openModal({
                  type: "move-threads",
                  threadIds: [activeThread.threadId],
                });
              },
            },
          ]
        : []),
      {
        id: "ssh-connect",
        label: t("sshCommand"),
        group: grpAction,
        run: () => storeActions.openModal("ssh"),
      },
      {
        id: "toggle-sidebar",
        label: t("collapseSidebar"),
        group: grpView,
        shortcut: modKey("B"),
        run: () => storeActions.toggleSidebar(),
      },
      {
        id: "tab-chat",
        label: t("cmdViewPrefix", { name: t("tabChat") }),
        group: grpView,
        shortcut: modKey("1"),
        run: () => storeActions.setActiveTab("chat"),
      },
      {
        id: "global-tasks",
        label: locale === "zh-CN" ? "全局任务" : "All tasks",
        keywords: "activity queue terminal checks reviews 终端 队列 审查",
        shortcut: isMacPlatform ? "⌘⇧J" : "Ctrl+Shift+J",
        group: grpView,
        run: () => storeActions.openModal("tasks"),
      },
      ...(activeProject && activeProject.projectId === activeScopeProjectId && !activeProject.ssh
        ? (["files", "terminal", "checks", "services"] as const).map((tool, i) => ({
            id: "workbench-" + tool,
            label: t("tabWorkbench") + " · " + (locale === "zh-CN"
              ? ["文件浏览", "内置终端", "测试中心", "开发服务器"][i]
              : ["Files", "Terminal", "Checks", "Dev servers"][i]),
            group: grpView,
            run: () => storeActions.openWorkbench(tool),
          }))
        : []),
      ...(activeThreadId
        ? [
            {
              id: "toggle-trajectory",
              label: t("trajectoryToggle"),
              keywords: "trajectory trace swimlane steps 轨迹 泳道 调用链",
              group: grpView,
              shortcut: isMacPlatform ? "⌘⇧T" : "Ctrl+Shift+T",
              run: () => storeActions.toggleConversationView(),
            },
          ]
        : []),
      ...(activeThreadId && protoStatus.count > 0
        ? [
            {
              id: "toggle-prototype-canvas",
              label: t("prototypeCanvasToggle"),
              keywords: "prototype canvas preview mockup 原型 画布 预览",
              group: grpView,
              shortcut: isMacPlatform ? "⌘⇧P" : "Ctrl+Shift+P",
              run: () => {
                const nextOpen = !(activeTab === "chat" && protoStatus.open);
                if (nextOpen) {
                  if (activeTab !== "chat") storeActions.setActiveTab("chat");
                  if (diffDrawerOpen) storeActions.toggleDiffDrawer(false);
                }
                requestPrototypeCanvasToggle(activeThreadId, nextOpen);
              },
            },
          ]
        : []),
      ...(!hideDiffTab
        ? [
            {
              id: "toggle-split-diff",
              label: t("splitDiffToggle"),
              group: grpView,
              shortcut: modKey("D"),
              run: () => storeActions.toggleDiffDrawer(),
            },
          ]
        : []),
      {
        id: "tab-approvals",
        label: t("cmdViewPrefix", { name: t("tabApprovals") }),
        group: grpView,
        shortcut: modKey("2"),
        run: () => storeActions.setActiveTab("approvals"),
      },
      {
        id: "tab-arena",
        label: t("cmdViewPrefix", { name: t("tabArena") }),
        group: grpView,
        shortcut: modKey("3"),
        run: () => storeActions.setActiveTab("arena"),
      },
      {
        id: "open-agents",
        label: t("agentsManageTitle"),
        group: grpView,
        shortcut: modKey("4"),
        run: () => storeActions.openSettings("agents"),
      },
      {
        id: "open-llm",
        label: t("llmSettings"),
        keywords: "LLM DeepSeek API Key ChatGPT Ollie Agent 模型配置 服务商",
        group: grpView,
        run: () => storeActions.openSettings("llm"),
      },
      {
        id: "open-mcp",
        label: t("agentsModeMcp"),
        keywords: [t("mcpBuiltinTools"), t("mcpExternal"), t("browserUseTitle"), t("computerUseTitle"), "browser-use computer-use"].join(" "),
        group: grpView,
        run: () => storeActions.openSettings("mcp"),
      },
      {
        id: "open-shortcuts",
        label: locale === "zh-CN" ? "快捷键参考" : "Keyboard Shortcuts",
        group: grpView,
        run: () => storeActions.openSettings("shortcuts"),
      },
      {
        id: "open-settings",
        label: t("settings"),
        group: grpView,
        shortcut: modKey(","),
        run: () => storeActions.openSettings("general"),
      },
      {
        id: "open-search",
        label: t("search"),
        group: grpModal,
        shortcut: isMacPlatform ? "⌘⇧F" : "Ctrl+Shift+F",
        run: () => storeActions.openModal("search"),
      },
      {
        id: "toggle-theme",
        label: `${t("theme")}: ${t("themeLight")} / ${t("themeDark")}`,
        group: grpPref,
        run: () => {
          const isDark = document.documentElement.dataset.theme === "dark";
          void storeActions.updateSettings({ theme: isDark ? "light" : "dark" });
        },
      },
      {
        id: "toggle-lang",
        label: `${t("language")}: 中文 / English`,
        group: grpPref,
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
        group: grpThread,
        run: () => storeActions.selectThread(th.threadId, { tab: "chat" }),
      });
    }

    return base;
  }, [threads, projects, activeThreadId, draftThread, activeTab, diffDrawerOpen, preparingThreads, forkingThreads, protoStatus.count, protoStatus.open, t, locale]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(
      (a) =>
        a.label.toLowerCase().includes(q) || a.group.toLowerCase().includes(q) ||
        a.keywords?.toLowerCase().includes(q)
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
