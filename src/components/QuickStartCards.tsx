import React, { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  AppWindow,
  Bug,
  Code2,
  Compass,
  FileText,
  FlaskConical,
  GitCompareArrows,
  Globe2,
  History,
  Layers,
  PanelsTopLeft,
  Play,
  Terminal,
} from "lucide-react";
import "./quick-start.css";
import { useI18n, type Locale } from "../i18n";
import { composerDrafts } from "../ipc/drafts";
import { builtinInputIssue } from "../ipc/builtin";
import {
  isDraftThreadId,
  pushToast,
  storeActions,
  usePendingThreadUpdate,
  useStoreSelector,
} from "../ipc/store";
import type { ProjectRecord, ThreadRecord } from "../ipc/types";
import {
  clampExecutionMode,
  resolveModelTiers,
} from "../utils/agents";
import { prototypePrompt } from "../prototypes/model";
import { useModelChoices } from "./ConversationConfig";
import { useProjectAgents } from "./useProjectAgents";
import { useSshOnline } from "./SshStatus";

type CardTone = "accent" | "teal" | "amber" | "violet";

interface QuickStartCardItem {
  id: string;
  tone: CardTone;
  icon: React.ComponentType<{ size?: number }>;
  title: string;
  description: string;
  prompt: string;
}

export interface QuickStartCardsProps {
  thread: ThreadRecord;
  project?: ProjectRecord;
  busy?: boolean;
}

export function focusComposerTextarea() {
  const focusEditor = () => {
    const editor = document.querySelector<HTMLElement>(".composer-textarea");
    if (!editor || editor.hidden) return;
    editor.focus();
    if (editor instanceof HTMLTextAreaElement) {
      const end = editor.value.length;
      editor.setSelectionRange(end, end);
      return;
    }
    if (editor.isContentEditable) {
      let node: Node = editor;
      while (node.lastChild) {
        const last = node.lastChild;
        if (last instanceof HTMLElement && last.tagName === "BR") {
          if (last.previousSibling) {
            node = last.previousSibling;
            continue;
          }
          break;
        }
        node = last;
      }
      const range = document.createRange();
      if (node.nodeType === Node.TEXT_NODE) {
        range.setStart(node, node.textContent?.length ?? 0);
      } else {
        const offset =
          node.childNodes.length === 1 &&
          node.firstChild instanceof HTMLElement &&
          node.firstChild.tagName === "BR"
            ? 0
            : node.childNodes.length;
        range.setStart(node, offset);
      }
      range.collapse(true);
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
  };

  requestAnimationFrame(() => {
    const foldBtn = document.querySelector<HTMLButtonElement>(
      ".composer-box.is-folded .compose-fold"
    );
    if (foldBtn) {
      foldBtn.click();
      requestAnimationFrame(focusEditor);
    } else {
      focusEditor();
    }
  });
}

function readOnlyCards(zh: boolean): QuickStartCardItem[] {
  return [
    {
      id: "startup", tone: "accent", icon: Terminal,
      title: zh ? "查找启动命令" : "Find the start command",
      description: zh ? "从项目说明和配置中找到启动方式" : "Check the README and project configuration",
      prompt: zh ? "这个项目的启动命令定义在哪里？请引用文件路径和行号。"
        : "Where is the start command defined? Cite file paths and line numbers.",
    },
    {
      id: "modules", tone: "teal", icon: Layers,
      title: zh ? "梳理模块结构" : "Map the project",
      description: zh ? "了解入口文件和目录职责" : "Locate entry points and explain the directories",
      prompt: zh ? "请根据项目文件说明核心模块和主要入口，给出对应路径和行号。"
        : "Explain the main modules and entry points. Cite the paths and lines you used.",
    },
    {
      id: "tests", tone: "amber", icon: FlaskConical,
      title: zh ? "定位测试用例" : "Locate tests",
      description: zh ? "找到测试文件并解释覆盖范围" : "Find test files and explain what they cover",
      prompt: zh ? "请查找测试文件，选一个例子说明它验证的行为，并引用文件路径和行号。"
        : "Find the tests and explain one example, with file and line references.",
    },
    {
      id: "changes", tone: "violet", icon: GitCompareArrows,
      title: zh ? "检查当前改动" : "Review changes",
      description: zh ? "查看 Git 状态和差异，找出潜在风险" : "Check Git status and diffs for risks",
      prompt: zh ? "请查看 Git 状态和差异，概括当前工作区的改动，指出潜在风险并引用具体文件和行号。"
        : "Check Git status and diffs in this workspace. Summarize the changes and flag risks with file and line references.",
    },
    {
      id: "prototype-ui", tone: "accent", icon: AppWindow,
      title: zh ? "画一个可点击界面原型" : "Mock up an interactive UI",
      description: zh ? "在右侧隔离画布里直接预览并点选调整" : "Preview and refine a clickable mockup in the split canvas",
      prompt: prototypePrompt(zh),
    },
  ];
}

function directToolCards(zh: boolean): QuickStartCardItem[] {
  return [
    {
      id: "direct-web", tone: "accent", icon: Globe2,
      title: zh ? "查询一周天气" : "Look up the forecast",
      description: zh ? "选择联网搜索，查看天气与出行建议" : "Select web search to check the weather",
      prompt: zh ? "请联网查询新加坡未来七天的天气，列出日期、气温和降雨情况，附上来源链接。"
        : "Search the web for Singapore’s seven-day forecast. List dates, temperatures and rain chances with source links.",
    },
    {
      id: "direct-document", tone: "teal", icon: FileText,
      title: zh ? "提炼文档要点" : "Summarize a document",
      description: zh ? "添加 PDF、Word 或 Excel 附件" : "Attach a PDF, Word file or spreadsheet",
      prompt: zh ? "请总结附件中的主要结论和关键数据，列出值得进一步核对的问题。"
        : "Summarize the main conclusions and figures in the attachment. Flag anything that needs verification.",
    },
    {
      id: "direct-browser", tone: "violet", icon: PanelsTopLeft,
      title: zh ? "整理 Chrome 标签页" : "Review Chrome tabs",
      description: zh ? "连接 Chrome 并选择浏览器工具" : "Connect Chrome and select Browser",
      prompt: zh ? "请只读查看当前 Chrome 已打开的标签页，按主题归类并列出标题，不要关闭或切换页面。"
        : "List the titles of my open Chrome tabs by topic. Do not switch or close any tabs.",
    },
    {
      id: "direct-log", tone: "amber", icon: Terminal,
      title: zh ? "排查日志错误" : "Diagnose a log file",
      description: zh ? "添加日志或粘贴异常堆栈" : "Attach logs or paste a stack trace",
      prompt: zh ? "请从日志中找出首个关键错误，按可能性列出原因和验证步骤。"
        : "Identify the first significant error in the log, rank likely causes and suggest how to check each one.",
    },
    {
      id: "direct-prototype", tone: "accent", icon: AppWindow,
      title: zh ? "画一个可点击界面原型" : "Mock up an interactive UI",
      description: zh ? "用模拟数据生成可交互界面，随时点选修改" : "Build a clickable mock UI with inline selection edits",
      prompt: prototypePrompt(zh),
    },
  ];
}

function buildQuickStartCards(
  locale: Locale,
  isDirect: boolean,
  projectName: string,
  isSsh: boolean
): QuickStartCardItem[] {
  const isZh = locale === "zh-CN";

  if (isDirect) {
    if (isZh) {
      return [
        {
          id: "direct-refactor",
          tone: "accent",
          icon: Code2,
          title: "审查与重构代码片段",
          description: "贴入代码片段，优化可读性、边界条件与性能",
          prompt:
            "请帮我审查并重构下面这段代码，重点关注可读性、边界条件、性能与类型安全：\n",
        },
        {
          id: "direct-architecture",
          tone: "teal",
          icon: Compass,
          title: "架构与技术方案讨论",
          description: "对比多种实现方案的取舍、接口边界与风险",
          prompt:
            "我想针对以下需求做一次架构与技术方案讨论，请帮我对比 2–3 种可行方案的优缺点、核心接口边界与潜在风险：\n",
        },
        {
          id: "direct-helper",
          tone: "violet",
          icon: FlaskConical,
          title: "编写测试 / 正则 / SQL",
          description: "快速生成单元测试、复杂查询或正则匹配表达式",
          prompt:
            "请帮我编写以下场景的单元测试（或正则表达式 / SQL 查询），并附带边界样例与简明说明：\n",
        },
        {
          id: "direct-debug",
          tone: "amber",
          icon: Terminal,
          title: "排查报错日志与堆栈",
          description: "粘贴异常日志或堆栈，定位根因与排查步骤",
          prompt:
            "请帮我分析下面这段报错日志或堆栈信息，定位最可能的根本原因，并给出按步骤执行的排查与修复建议：\n",
        },
      ];
    }

    return [
      {
        id: "direct-refactor",
        tone: "accent",
        icon: Code2,
        title: "Review & refactor snippet",
        description: "Paste code for clarity, edge-case & perf improvements",
        prompt:
          "Please review and refactor the code snippet below, focusing on clarity, edge cases, performance, and type safety:\n",
      },
      {
        id: "direct-architecture",
        tone: "teal",
        icon: Compass,
        title: "Architecture brainstorm",
        description: "Compare trade-offs, clean boundaries & design options",
        prompt:
          "Let's brainstorm the architecture for the problem below. Compare 2–3 viable approaches with trade-offs, core interfaces, and key risks:\n",
      },
      {
        id: "direct-helper",
        tone: "violet",
        icon: FlaskConical,
        title: "Tests, regex & SQL helper",
        description: "Generate unit tests, tricky SQL queries or regex rules",
        prompt:
          "Help me write unit tests (or a regex / SQL query) for the scenario below, including edge-case examples and a concise explanation:\n",
      },
      {
        id: "direct-debug",
        tone: "amber",
        icon: Terminal,
        title: "Debug error or stack trace",
        description: "Paste logs or traces to pinpoint root cause & fixes",
        prompt:
          "Please analyze the error log or stack trace below, explain the most likely root causes, and provide step-by-step debugging and fix instructions:\n",
      },
    ];
  }

  const trimmedProject = projectName.trim();
  if (isZh) {
    const repoRef = trimmedProject ? `「${trimmedProject}」仓库` : "当前仓库";
    const workspaceScope = isSsh ? "当前远程工作区" : "当前工作区";
    return [
      {
        id: "project-review-changes",
        tone: "accent",
        icon: GitCompareArrows,
        title: "审查当前工作区改动",
        description: isSsh
          ? "检查远程 diff 中的潜在缺陷、边界条件与代码质量"
          : "检查 diff 中的潜在缺陷、边界条件与代码质量",
        prompt: `请审查${workspaceScope}中尚未提交的改动（检查 git status 和 git diff），指出潜在的 bug、边界条件遗漏、安全或性能风险，并按优先级给出修复建议。`,
      },
      {
        id: "project-explain-arch",
        tone: "teal",
        icon: Layers,
        title: "梳理仓库模块架构",
        description: "快速理解目录职责、入口点与核心数据流",
        prompt: `请梳理${repoRef}的整体架构：说明核心目录职责、主要入口、关键数据流以及模块之间的依赖关系，帮我快速上手代码库。`,
      },
      {
        id: "project-fix-tests",
        tone: "amber",
        icon: Bug,
        title: "排查并修复测试失败",
        description: "运行测试套件、定位根因并提出最小化修复方案",
        prompt:
          "请运行当前仓库的测试套件，定位失败的测试用例或构建错误，分析根本原因并给出清晰、最小化的修复方案。",
      },
      {
        id: "project-recent-commits",
        tone: "violet",
        icon: History,
        title: "总结近期提交与变更",
        description: "按主题回顾最近 commit 的关键改动与影响范围",
        prompt:
          "请查看最近 10 次 Git 提交记录，按功能与修复主题总结近期关键变更、涉及的核心模块以及需要注意的潜在影响。",
      },
    ];
  }

  const repoRef = trimmedProject ? `the "${trimmedProject}" repository` : "this repository";
  const workspaceScope = isSsh ? "the remote workspace" : "the current workspace";
  return [
    {
      id: "project-review-changes",
      tone: "accent",
      icon: GitCompareArrows,
      title: "Review uncommitted changes",
      description: isSsh
        ? "Audit remote diff for bugs, edge cases & code quality"
        : "Audit local diff for bugs, edge cases & code quality",
      prompt: `Review all uncommitted changes in ${workspaceScope} (check git status and git diff). Call out potential bugs, missed edge cases, security or performance risks, and suggest prioritized fixes.`,
    },
    {
      id: "project-explain-arch",
      tone: "teal",
      icon: Layers,
      title: "Explain repo architecture",
      description: "Map directory layout, entry points & core data flow",
      prompt: `Explain the overall architecture of ${repoRef}: outline key directories, entry points, core data flow, and how major modules interact so I can get oriented quickly.`,
    },
    {
      id: "project-fix-tests",
      tone: "amber",
      icon: Bug,
      title: "Diagnose & fix tests",
      description: "Run the test suite, trace root causes & propose fixes",
      prompt:
        "Run the test suite in this repository, identify any failing tests or build errors, trace their root causes, and propose minimal, verified fixes.",
    },
    {
      id: "project-recent-commits",
      tone: "violet",
      icon: History,
      title: "Summarize recent commits",
      description: "Group recent git history by theme, scope & impact",
      prompt:
        "Inspect the 10 most recent Git commits and summarize the key changes grouped by theme, highlighting touched modules and any notable behavioral impacts.",
    },
  ];
}

export const QuickStartCards: React.FC<QuickStartCardsProps> = React.memo(
  ({ thread, project, busy = false }) => {
    const { locale, t } = useI18n();
    const isZh = locale === "zh-CN";
    const isDirect = thread.projectId === null;
    const ssh = project?.ssh;
    const online = useSshOnline(ssh);

    const preparing = useStoreSelector((s) => !!s.preparingThreads[thread.threadId]);
    const forking = useStoreSelector((s) => !!s.forkingThreads[thread.threadId]);

    const draft = useMemo(
      () => composerDrafts.forThread(thread.threadId),
      [thread.threadId]
    );
    const snapshot = useSyncExternalStore(draft.subscribe, draft.read);

    const pendingChoice = usePendingThreadUpdate(thread.threadId);
    const options = pendingChoice ? { ...thread, ...pendingChoice } : thread;
    const agentId = options.activeAgentId;
    const modelId = options.activeModelId ?? "";
    const effort = options.reasoningEffort ?? "";
    const speed = options.inferenceSpeed ?? "";
    const mode = clampExecutionMode(options.executionMode, project?.maxExecutionMode);
    const { doctorItems, unavailable } = useProjectAgents(ssh, agentId);
    const choices = useModelChoices(agentId, modelId, ssh ? doctorItems : undefined);

    const isBusy = Boolean(busy || preparing || forking || snapshot.pending);
    // Tool suggestions only populate the draft. Selecting a card never grants access.
    const readOnly = !isDirect && !!choices.target?.model.tools;
    const directTools = isDirect && !!choices.target?.model.tools;
    const canSendNow = online && !unavailable && !isBusy &&
      (!choices.builtin || (!readOnly && !directTools && !builtinInputIssue(choices.target, snapshot.attachments, effort)));

    const cards = useMemo(
      () => readOnly ? readOnlyCards(isZh) : directTools ? directToolCards(isZh)
        : buildQuickStartCards(locale, isDirect || choices.builtin, project?.name ?? "", Boolean(ssh)),
      [locale, isDirect, project?.name, ssh, readOnly, directTools, isZh, choices.builtin]
    );

    const knownPrompts = useMemo(() => new Set(cards.map((c) => c.prompt)), [cards]);

    const populateComposer = useCallback(
      (promptText: string) => {
        const threadDraft = composerDrafts.forThread(thread.threadId);
        const prevPrompt = threadDraft.read().prompt;
        threadDraft.setPrompt(promptText);
        if (
          prevPrompt.trim() &&
          prevPrompt !== promptText &&
          !knownPrompts.has(prevPrompt)
        ) {
          pushToast(
            isZh ? "已替换当前输入框草稿" : "Replaced current composer draft",
            "info",
            {
              label: isZh ? "撤销" : "Undo",
              onClick: () => {
                threadDraft.setPrompt(prevPrompt);
                focusComposerTextarea();
              },
            }
          );
        }
        focusComposerTextarea();
      },
      [isZh, knownPrompts, thread.threadId]
    );

    const sendImmediately = useCallback(
      async (card: QuickStartCardItem) => {
        if (isBusy) return;
        if (!online || (choices.builtin && !canSendNow)) {
          populateComposer(card.prompt);
          return;
        }
        if (unavailable) {
          pushToast(t(ssh ? "sshAgentMissing" : "savedAgentMissingHint"), "warn");
          populateComposer(card.prompt);
          return;
        }
        const threadDraft = composerDrafts.forThread(thread.threadId);
        const current = threadDraft.read();
        if (current.pending) return;
        const finish = threadDraft.begin(current, "send");
        if (!finish) return;

        const promptText = card.prompt.trim();
        let accepted = false;
        try {
          accepted = await storeActions.sendMessage({
            threadId: thread.threadId,
            prompt: promptText,
            agentId,
            modelId: modelId || null,
            ...resolveModelTiers(choices, effort, speed),
            executionMode: mode,
            attachments: current.attachments.length > 0 ? current.attachments : undefined,
          });
        } finally {
          finish(accepted);
        }

        if (!accepted && !isDraftThreadId(thread.threadId) && !threadDraft.read().prompt) {
          threadDraft.setPrompt(card.prompt);
          focusComposerTextarea();
        }
      },
      [
        agentId,
        choices,
        effort,
        isBusy,
        mode,
        modelId,
        online,
        populateComposer,
        canSendNow,
        speed,
        ssh,
        t,
        thread.threadId,
        unavailable,
      ]
    );

    const handleCardClick = useCallback(
      (card: QuickStartCardItem, ev: React.MouseEvent<HTMLButtonElement>) => {
        if (ev.shiftKey && !isBusy) {
          void sendImmediately(card);
          return;
        }
        populateComposer(card.prompt);
      },
      [isBusy, populateComposer, sendImmediately]
    );

    const headingLabel = isZh ? "快速开始" : "Quick start";
    const hintLabel = canSendNow
      ? isZh
        ? "点击填入 · Shift+点击直接发送"
        : "Click to fill · Shift+Click to send"
      : readOnly ? (isZh ? "点击填入，项目权限沿用当前执行模式" : "Click to fill using the current session mode")
      : isZh
        ? "点击填入输入框"
        : "Click to fill composer";
    const sendNowLabel = isZh ? "立即发送" : "Send now";
    const cardTooltipSuffix = canSendNow
      ? isZh
        ? "（点击填入，Shift+点击直接发送）"
        : " (Click to fill, Shift+Click to send)"
      : isZh
        ? "（点击填入输入框）"
        : " (Click to fill composer)";

    return (
      <section className="quick-start-section" aria-label={headingLabel}>
        <div className="quick-start-header">
          <span className="quick-start-heading">{headingLabel}</span>
          <span className="quick-start-hint">{hintLabel}</span>
        </div>

        <div className="quick-start-grid">
          {cards.map((card) => {
            const Icon = card.icon;
            const isSelected = snapshot.prompt === card.prompt;
            return (
              <div
                key={card.id}
                className={`quick-start-card${isSelected ? " is-selected" : ""}${!canSendNow ? " no-quick-send" : ""}`}
                data-tone={card.tone}
              >
                <button
                  type="button"
                  className="quick-start-card-main"
                  title={`${card.title}${cardTooltipSuffix}`}
                  onClick={(ev) => handleCardClick(card, ev)}
                >
                  <span className="quick-start-icon" aria-hidden="true">
                    <Icon size={15} />
                  </span>
                  <span className="quick-start-copy">
                    <span className="quick-start-title">{card.title}</span>
                    <span className="quick-start-desc">{card.description}</span>
                  </span>
                </button>

                {canSendNow && (
                  <button
                    type="button"
                    className="quick-start-send-btn"
                    disabled={isBusy}
                    title={sendNowLabel}
                    aria-label={`${sendNowLabel}: ${card.title}`}
                    onClick={() => void sendImmediately(card)}
                  >
                    <Play size={11} fill="currentColor" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </section>
    );
  }
);
