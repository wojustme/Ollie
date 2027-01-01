import React, { useMemo, useState } from "react";
import {
  ArrowRight,
  Compass,
  FileDiff,
  Keyboard,
  MessageSquare,
  PenLine,
  Search,
  X,
} from "lucide-react";
import { useI18n } from "../../i18n";
import {
  defaultEmergencyStopShortcut,
  parseShortcutDisplayKeys,
} from "../../ipc/computer";
import { useStoreSelector } from "../../ipc/store";
import type { SettingsSection } from "./SettingsWorkbench";

export interface ShortcutsSectionProps {
  onNavigateSection?: (section: SettingsSection) => void;
}

interface KeyCombo {
  keys: string[];
  joinWithPlus?: boolean;
}

interface ShortcutEntry {
  id: string;
  label: string;
  note?: string;
  combos: KeyCombo[];
}

interface ShortcutCategory {
  id: string;
  title: string;
  description: string;
  icon: React.ReactNode;
  items: ShortcutEntry[];
}

export const ShortcutsSection: React.FC<ShortcutsSectionProps> = ({
  onNavigateSection,
}) => {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";
  const platform = useStoreSelector((s) => s.platform);
  const sendShortcut = useStoreSelector((s) => s.settings.sendShortcut);
  const computerEmergencyShortcut = useStoreSelector(
    (s) => s.settings.computerUse?.emergencyStopShortcut ?? ""
  );
  const [query, setQuery] = useState("");

  const isMac =
    platform === "macos" ||
    (!platform &&
      typeof navigator !== "undefined" &&
      /Mac/i.test(navigator.platform));

  const modCombo = (...keys: string[]): KeyCombo =>
    isMac
      ? { keys: ["⌘", ...keys], joinWithPlus: false }
      : { keys: ["Ctrl", ...keys], joinWithPlus: true };

  const modShiftCombo = (...keys: string[]): KeyCombo =>
    isMac
      ? { keys: ["⌘", "⇧", ...keys], joinWithPlus: false }
      : { keys: ["Ctrl", "Shift", ...keys], joinWithPlus: true };

  const altCombo = (...keys: string[]): KeyCombo =>
    isMac
      ? { keys: ["⌥", ...keys], joinWithPlus: false }
      : { keys: ["Alt", ...keys], joinWithPlus: true };

  const shiftCombo = (...keys: string[]): KeyCombo =>
    isMac
      ? { keys: ["⇧", ...keys], joinWithPlus: false }
      : { keys: ["Shift", ...keys], joinWithPlus: true };

  const plainKey = (key: string): KeyCombo => ({
    keys: [key],
    joinWithPlus: false,
  });

  const categories = useMemo<ShortcutCategory[]>(() => {
    const enterKey = isMac ? "↵" : "Enter";

    return [
      {
        id: "navigation",
        title: isZh ? "导航与窗口" : "Navigation",
        description: isZh
          ? "全局面板切换、搜索与会话跳转"
          : "Global panes, search, and thread switching",
        icon: <Compass size={15} />,
        items: [
          {
            id: "cmd-palette",
            label: isZh ? "打开命令面板" : "Open Command Palette",
            combos: [modCombo("K")],
          },
          {
            id: "global-search",
            label: isZh ? "全局全文搜索" : "Search Threads & Turns",
            combos: [modShiftCombo("F")],
          },
          {
            id: "global-tasks",
            label: isZh ? "全局任务" : "All tasks",
            combos: [modShiftCombo("J")],
          },
          {
            id: "new-thread",
            label: isZh ? "新建对话 / 线程" : "New Chat / Thread",
            combos: [modCombo("N")],
          },
          {
            id: "move-thread",
            label: isZh ? "移动当前会话到项目 / 单聊" : "Move Current Conversation to Project / Direct Chat",
            combos: [modShiftCombo("M")],
          },
          {
            id: "toggle-sidebar",
            label: isZh ? "收起 / 展开侧边栏" : "Toggle Sidebar",
            combos: [modCombo("B")],
          },
          {
            id: "toggle-diff",
            label: isZh ? "切换变更对比面板" : "Toggle Diff Panel",
            combos: [modCombo("D")],
          },
          {
            id: "toggle-workbench",
            label: isZh ? "打开或关闭本地项目工作台" : "Toggle local project workbench",
            combos: [modCombo("5")],
          },
          {
            id: "open-settings",
            label: isZh ? "打开设置中心" : "Open Settings",
            combos: [modCombo(",")],
          },
          {
            id: "switch-tabs",
            label: isZh
              ? "切换主视图（对话 / 审批 / 竞技场 / 设置）"
              : "Switch Views (Chat / Approvals / Arena / Settings)",
            combos: [modCombo("1"), modCombo("4")],
            note: isZh ? "依次对应数字键 1–4" : "Keys 1 through 4",
          },
          {
            id: "cycle-threads",
            label: isZh ? "切换上一条 / 下一条会话" : "Previous / Next Thread",
            combos: [altCombo("↑"), altCombo("↓")],
          },
          {
            id: "close-modal",
            label: isZh ? "关闭弹窗或浮层" : "Close Dialog / Popover",
            combos: [plainKey("Esc")],
          },
          {
            id: "computer-emergency-stop",
            label: isZh
              ? "桌面操控全局急停 (Computer-Use)"
              : "Computer-Use Global Emergency Stop",
            note: isZh
              ? "全局生效，立即中止智能体桌面操控。可在「工具与 MCP → 内置工具 → 桌面操控」中自定义。"
              : "Stop desktop control system-wide. Customize in Tools & MCP → Built-in Tools → Computer Control.",
            combos: [
              parseShortcutDisplayKeys(
                computerEmergencyShortcut.trim() ||
                  defaultEmergencyStopShortcut(platform),
                isMac
              ),
            ],
          },
        ],
      },
      {
        id: "chat-approvals",
        title: isZh ? "对话与审批" : "Chat & Approvals",
        description: isZh
          ? "仅对已聚焦且目标可见的本地审批卡生效。Ollie Agent 授权、自动执行、高风险授权、额外沙箱权限和远端审批请使用卡片按钮。"
          : "Approval keys require a focused local card with a visible target. Use the buttons for Ollie Agent grants, Full access, high-risk grants, sandbox requests and SSH.",
        icon: <MessageSquare size={15} />,
        items: [
          {
            id: "approve-once",
            label: isZh ? "允许本次工具调用" : "Allow Tool Call Once",
            note: isZh ? "仅限当前审批卡支持的授权范围" : "Only for scopes offered on this card",
            combos: [plainKey("A")],
          },
          {
            id: "approve-turn",
            label: isZh ? "允许本轮所有工具调用" : "Allow All Tool Calls This Turn",
            combos: [plainKey("T")],
          },
          {
            id: "approve-always",
            label: isZh ? "始终允许（CLI 规则）" : "Allow Always (CLI Rule)",
            note: isZh ? "仅在 CLI 只提供持久授权时可用" : "Only when the CLI offers a persistent grant alone",
            combos: [shiftCombo("A")],
          },
          {
            id: "deny-approval",
            label: isZh ? "拒绝工具调用 / 权限请求" : "Deny Approval Request",
            combos: [plainKey("D")],
          },
          {
            id: "approvals-nav",
            label: isZh ? "在待审批列表中上下选择" : "Navigate Approvals Queue",
            combos: [plainKey("J"), plainKey("K")],
            note: isZh ? "也支持 ↑ / ↓ 方向键" : "Also supports ↑ / ↓ arrow keys",
          },
          {
            id: "turn-nav",
            label: isZh ? "轮次导航栏浏览并跳转" : "Browse & Jump in Turn Navigator",
            combos: [plainKey("↑"), plainKey("↓"), plainKey(enterKey)],
          },
          {
            id: "file-ref-ide",
            label: isZh ? "点击文件引用直达外部 IDE" : "Open File Reference in External IDE",
            combos: [modCombo(isZh ? "点击" : "Click")],
          },
        ],
      },
      {
        id: "diff-review",
        title: isZh ? "变更审查" : "Diff Review",
        description: isZh
          ? "在变更面板中跳转文件与代码块"
          : "Navigate files and hunks in the Diff panel",
        icon: <FileDiff size={15} />,
        items: [
          {
            id: "diff-toggle",
            label: isZh ? "打开 / 收起分屏变更面板" : "Toggle Split Diff Drawer",
            combos: [modCombo("D")],
          },
          {
            id: "diff-next-file",
            label: isZh ? "下一个变更文件" : "Next Changed File",
            note: isZh ? "全屏或焦点在变更分栏内" : "Full Diff or focused split panel",
            combos: [plainKey("J")],
          },
          {
            id: "diff-prev-file",
            label: isZh ? "上一个变更文件" : "Previous Changed File",
            note: isZh ? "全屏或焦点在变更分栏内" : "Full Diff or focused split panel",
            combos: [plainKey("K")],
          },
          {
            id: "diff-next-hunk",
            label: isZh ? "跳转到下一处改动块 (Hunk)" : "Next Diff Hunk",
            note: isZh ? "全屏或焦点在变更分栏内" : "Full Diff or focused split panel",
            combos: [plainKey("N")],
          },
          {
            id: "diff-prev-hunk",
            label: isZh ? "跳转到上一处改动块 (Hunk)" : "Previous Diff Hunk",
            note: isZh ? "全屏或焦点在变更分栏内" : "Full Diff or focused split panel",
            combos: [plainKey("P")],
          },
          {
            id: "diff-toggle-reviewed",
            label: isZh ? "切换当前文件已审阅状态" : "Toggle Current File Reviewed",
            note: isZh ? "全屏或焦点在变更分栏内" : "Full Diff or focused split panel",
            combos: [plainKey("R")],
          },
        ],
      },
      {
        id: "composer",
        title: isZh ? "编辑器与输入" : "Composer",
        description: isZh
          ? "消息发送、Markdown 富文本排版与快捷指令"
          : "Sending, Markdown formatting, mentions, and slash commands",
        icon: <PenLine size={15} />,
        items: [
          {
            id: "composer-send",
            label: isZh ? "发送消息或加入队列" : "Send or Queue a Message",
            note:
              sendShortcut === "enter"
                ? isZh
                  ? "当前模式：Enter 发送"
                  : "Current mode: Enter to send"
                : isZh
                  ? `当前模式：${isMac ? "⌘↵" : "Ctrl+Enter"} 发送`
                  : `Current mode: ${isMac ? "⌘↵" : "Ctrl+Enter"} to send`,
            combos:
              sendShortcut === "enter"
                ? [plainKey(enterKey)]
                : [modCombo(enterKey)],
          },
          {
            id: "composer-newline",
            label: isZh ? "插入换行" : "Insert Newline",
            combos:
              sendShortcut === "enter"
                ? [shiftCombo(enterKey)]
                : [plainKey(enterKey)],
          },
          {
            id: "composer-mention",
            label: isZh ? "引用工作区文件" : "Mention Workspace File",
            combos: [plainKey("@")],
          },
          {
            id: "composer-slash",
            label: isZh
              ? "唤出斜杠指令（/plan /diff /review /settings…）"
              : "Slash Commands (/plan, /diff, /review, /settings…)",
            combos: [plainKey("/")],
          },
          {
            id: "composer-bold-italic-code",
            label: isZh ? "加粗 / 斜体 / 行内代码" : "Bold / Italic / Inline Code",
            combos: [modCombo("B"), modCombo("I"), modCombo("E")],
          },
          {
            id: "composer-lists",
            label: isZh ? "无序列表 / 有序列表" : "Bulleted / Numbered List",
            combos: [modShiftCombo("8"), modShiftCombo("7")],
          },
          {
            id: "composer-codeblock",
            label: isZh ? "创建代码块" : "Start Fenced Code Block",
            combos: [{ keys: ["```", enterKey], joinWithPlus: true }],
          },
          {
            id: "composer-indent",
            label: isZh ? "列表缩进 / 取消缩进" : "Indent / Outdent List Item",
            combos: [plainKey("Tab"), shiftCombo("Tab")],
          },
          {
            id: "composer-undo-redo",
            label: isZh ? "撤销 / 重做编辑" : "Undo / Redo",
            combos: isMac
              ? [modCombo("Z"), modShiftCombo("Z")]
              : [modCombo("Z"), modCombo("Y")],
          },
        ],
      },
    ];
  }, [isMac, isZh, sendShortcut, computerEmergencyShortcut, platform]);

  const filteredCategories = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return categories;
    return categories
      .map((cat) => {
        if (
          cat.title.toLowerCase().includes(q) ||
          cat.description.toLowerCase().includes(q)
        ) {
          return cat;
        }
        const matchedItems = cat.items.filter((item) => {
          if (item.label.toLowerCase().includes(q)) return true;
          if (item.note && item.note.toLowerCase().includes(q)) return true;
          return item.combos.some((c) =>
            c.keys.join(" ").toLowerCase().includes(q)
          );
        });
        return { ...cat, items: matchedItems };
      })
      .filter((cat) => cat.items.length > 0);
  }, [categories, query]);

  const renderKeyCombo = (combo: KeyCombo, idx: number) => (
    <span key={idx} className="sw-kbd-group">
      {combo.keys.map((key, kIdx) => (
        <React.Fragment key={`${key}-${kIdx}`}>
          {kIdx > 0 && combo.joinWithPlus && (
            <span className="sw-kbd-sep" aria-hidden="true">
              +
            </span>
          )}
          <kbd className="sw-kbd">{key}</kbd>
        </React.Fragment>
      ))}
    </span>
  );

  return (
    <div className="sw-section-scroll">
      <div className="sw-section-inner">
        {/* Page Header */}
        <div className="sw-section-header">
          <div className="sw-section-titles">
            <h2 className="sw-section-title">
              {isZh ? "键盘快捷键" : "Keyboard Shortcuts"}
            </h2>
            <p className="sw-section-subtitle">
              {isZh
                ? "高频操作速查表，已根据当前操作系统自动适配修饰键。"
                : "Quick reference for Ollie desktop shortcuts, adapted to your operating system."}
            </p>
          </div>

          <div className="sw-shortcuts-controls">
            <span className="sw-os-pill">
              <Keyboard size={12} />
              <span>{isMac ? "macOS (⌘)" : "Windows / Linux (Ctrl+)"}</span>
            </span>
            <div className="sw-shortcuts-search-wrap">
              <Search size={13} className="sw-shortcuts-search-icon" />
              <input
                type="text"
                className="input sw-shortcuts-search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={isZh ? "筛选快捷键…" : "Filter shortcuts…"}
                aria-label={isZh ? "筛选快捷键" : "Filter shortcuts"}
              />
              {query && (
                <button
                  type="button"
                  className="icon-btn icon-btn-sm sw-shortcuts-clear"
                  aria-label={isZh ? "清空筛选" : "Clear filter"}
                  onClick={() => setQuery("")}
                >
                  <X size={12} />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Categorized Cards */}
        {filteredCategories.length === 0 ? (
          <div className="sw-shortcuts-empty">
            {isZh
              ? `未找到匹配「${query}」的快捷键`
              : `No shortcuts match “${query}”`}
          </div>
        ) : (
          <div className="sw-shortcuts-grid">
            {filteredCategories.map((cat) => (
              <section key={cat.id} className="sw-card">
                <div className="sw-card-head">
                  <div className="sw-card-head-left">
                    <div className="sw-card-icon">{cat.icon}</div>
                    <div className="sw-card-titles">
                      <h3 className="sw-card-title">{cat.title}</h3>
                      <p className="sw-card-desc">{cat.description}</p>
                    </div>
                  </div>
                  <span className="badge badge-neutral mono">
                    {cat.items.length}
                  </span>
                </div>

                <div className="sw-shortcut-list">
                  {cat.items.map((item) => (
                    <div key={item.id} className="sw-shortcut-row">
                      <div className="sw-shortcut-copy">
                        <span className="sw-shortcut-label">{item.label}</span>
                        {item.note && (
                          <span className="sw-shortcut-note">{item.note}</span>
                        )}
                      </div>
                      <div className="sw-shortcut-keys">
                        {item.combos.map((combo, idx) => (
                          <React.Fragment key={idx}>
                            {idx > 0 && (
                              <span className="sw-kbd-sep" aria-hidden="true">
                                {item.id === "switch-tabs" ? "–" : "/"}
                              </span>
                            )}
                            {renderKeyCombo(combo, idx)}
                          </React.Fragment>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}

        {/* Quick link to customize send shortcut */}
        {onNavigateSection && (
          <div className="sw-shortcut-tip-bar">
            <span>
              {isZh
                ? "想切换 Enter 与 Cmd/Ctrl+Enter 的发送行为？可在「常规与外观」中即时调整。"
                : "Want to switch between Enter and Cmd/Ctrl+Enter to send? Adjust it anytime in General & Appearance."}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onNavigateSection("general")}
            >
              <span>{isZh ? "前往常规设置" : "General Settings"}</span>
              <ArrowRight size={12} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
