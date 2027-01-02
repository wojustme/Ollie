import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  AlertTriangle,
  ArrowRightLeft,
  AtSign,
  Bold,
  BookOpen,
  Check,
  Code,
  FileCode2,
  GitBranch,
  Italic,
  List,
  ListOrdered,
  Lock,
  Maximize,
  Minimize,
  Paperclip,
  Pencil,
  Quote,
  ScanSearch,
  Send,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Slash,
  SquareCode,
  X,
} from "lucide-react";
import "./composer.css";
import { detectMentionAtCaret, spliceMention } from "../utils/composeFormat";
import { Select } from "./Select";
import { ComposerPopover } from "./ComposerPopover";
import { ComposerPlusMenu } from "./ComposerPlusMenu";
import { OllieToolSelection } from "./OllieTools";
import { type SelectedSkill } from "./OllieSkillPicker";
import {
  isImplementationPrompt,
  prototypePrompt,
  requestsPrototype,
  targetedPrompt,
  type PrototypeTarget,
} from "../prototypes/model";
import type { PrototypeSummary } from "../ipc/generated";
import { ChatgptUsageButton } from "./ChatgptUsageButton";
import { ComputerScopePill } from "./ComputerScopePill";
import { ContextUsageRing } from "./ContextUsageRing";
import { ConversationConfig, useModelChoices } from "./ConversationConfig";
import {
  EMPTY_ACTIVE_FORMATS,
  RichMarkdownInput,
  type ActiveFormats,
  type RichFormatAction,
  type RichMarkdownInputHandle,
} from "./RichMarkdownInput";
import { QueuedMessages } from "./QueuedMessages";
import { AttachmentList } from "./AttachmentList";
import { isOllieDocument, MAX_ATTACHMENTS } from "../ipc/attachmentBatch";
import { prototypeAutoAvailable, toolDisabledReason, toolStateIssue } from "../ipc/ollieTools";
import { useComposerAttachments } from "./useComposerAttachments";
import { SshOffline, useSshOnline } from "./SshStatus";
import { useProjectAgents } from "./useProjectAgents";
import { sshLabel } from "../ipc/ssh";
import { useI18n } from "../i18n";
import { providerLabel } from "../ipc/llm";
import * as cmd from "../ipc/commands";
import { handoffFrom, reviewerFor } from "../ipc/collaboration";
import { builtinInputIssue, composerProjectGrant, findBuiltinModel, isBuiltinAgent, PROJECT_EXECUTION_VERSION, PROJECT_READ_VERSION, sharesHistoryWithNewProvider } from "../ipc/builtin";
import { composerDrafts } from "../ipc/drafts";
import {
  isDraftThreadId,
  pushToast,
  queueContext,
  queueContextChanged,
  storeActions,
  usePendingThreadUpdate,
  useStoreSelector,
} from "../ipc/store";
import type { AgentExecutionMode, OllieToolGrant, ProjectRecord, ThreadRecord } from "../ipc/types";
import {
  clampExecutionMode,
  executionModeOptions,
  formatModeLabel,
  getAgentMeta,
  resolveModelTiers,
  supportsQueuedSteering,
} from "../utils/agents";

const formatActions: ReadonlyArray<{
  kind: RichFormatAction;
  label:
    | "composeBold"
    | "composeItalic"
    | "composeCode"
    | "composeList"
    | "composeOrderedList"
    | "composeQuote"
    | "composeCodeBlock";
  icon: React.ComponentType<{ size?: number }>;
}> = [
  { kind: "bold", label: "composeBold", icon: Bold },
  { kind: "italic", label: "composeItalic", icon: Italic },
  { kind: "code", label: "composeCode", icon: Code },
  { kind: "bulletList", label: "composeList", icon: List },
  { kind: "orderedList", label: "composeOrderedList", icon: ListOrdered },
  { kind: "blockquote", label: "composeQuote", icon: Quote },
  { kind: "codeBlock", label: "composeCodeBlock", icon: SquareCode },
];
const mac = /Mac/.test(navigator.platform);
let lastConsumedFocusSeq = 0;

interface SlashItem {
  cmd: string;
  desc: string;
  run: () => void;
}

type MentionOption =
  | { kind: "git-branch"; label: string; desc: string }
  | { kind: "git-diff"; label: string; desc: string }
  | { kind: "file"; path: string };

function readEditorCaretOffset(root: HTMLDivElement | null, fallbackLen: number): number | null {
  if (!root || typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;
  const node = sel.anchorNode;
  if (!node || !root.contains(node)) return null;
  try {
    const range = document.createRange();
    range.setStart(root, 0);
    range.setEnd(node, sel.anchorOffset);
    const len = range.toString().replace(/\u200b/g, "").length;
    return Math.max(0, Math.min(len, fallbackLen));
  } catch {
    return null;
  }
}

function detectLeadingSlash(text: string): string | null {
  if (!text.startsWith("/") || text.includes("\n") || text.includes(" ")) return null;
  return text.slice(1).toLowerCase();
}

function splitFilePath(filePath: string): { base: string; dir: string } {
  const idx = filePath.lastIndexOf("/");
  if (idx < 0) return { base: filePath, dir: "" };
  return { base: filePath.slice(idx + 1), dir: filePath.slice(0, idx) };
}

interface ComposerProps {
  thread: ThreadRecord;
  project: ProjectRecord | undefined;
  isTurnRunning: boolean;
  prototypeTarget?: PrototypeTarget | null;
  prototypeTargets?: readonly PrototypeTarget[];
  removePrototypeTarget?: (selectorOrIndex: string | number) => void;
  clearPrototypeTarget?: () => void;
  activePrototypePanel?: PrototypeSummary | null;
  prototypeCount?: number;
  prototypeLatestVersion?: number;
}

const modeIcons = { plan: BookOpen, supervised: Shield, accept_edits: ShieldCheck, auto: ShieldAlert };

const ollieModeHints = {
  plan: "olliePlanScope",
  supervised: "ollieSupervisedScope",
  accept_edits: "ollieEditsScope",
  auto: "ollieAutoScope",
} as const;

export const Composer: React.FC<ComposerProps> = React.memo(({
  thread,
  project,
  isTurnRunning,
  prototypeTarget,
  prototypeTargets,
  removePrototypeTarget,
  clearPrototypeTarget,
  activePrototypePanel,
  prototypeCount,
  prototypeLatestVersion,
}) => {
  const { t, locale } = useI18n();
  const ssh = project?.ssh;
  const online = useSshOnline(ssh);
  const settings = useStoreSelector((s) => s.settings);
  const sendShortcut = settings.sendShortcut;
  const controlsComputer = useStoreSelector((s) => s.computerControlStatus?.active &&
    s.computerControlStatus.threadId === thread.threadId);
  const doctorLoading = useStoreSelector((s) => s.doctorLoading);
  const preparing = useStoreSelector((s) => s.preparingThreads[thread.threadId]);
  const queue = useStoreSelector((s) => s.messageQueues[thread.threadId]);
  const forking = useStoreSelector((s) => !!s.forkingThreads[thread.threadId]);
  const lastTurnSeq = useStoreSelector(
    (s) => s.turnsByThread[thread.threadId]?.at(-1)?.seq ?? null
  );
  const lastTurnAgentId = useStoreSelector(
    (s) => s.turnsByThread[thread.threadId]?.at(-1)?.agentId ?? null
  );
  const lastTurnReviewOfSeq = useStoreSelector(
    (s) => s.turnsByThread[thread.threadId]?.at(-1)?.reviewOfSeq ?? null
  );
  const composerFocusSeq = useStoreSelector((s) => s.composerFocusSeq);
  const isDraft = isDraftThreadId(thread.threadId);
  const busy = !!preparing || isTurnRunning || forking;
  const reviewing = isTurnRunning && lastTurnReviewOfSeq != null;
  const queueing = !!queue || !!preparing || isTurnRunning;

  const queueEdit = queue?.items.find((item) => item.editDraft);
  const threadDraft = useMemo(() => composerDrafts.forThread(thread.threadId), [thread.threadId]);
  const draft = queueEdit?.editDraft ?? threadDraft;
  const snapshot = useSyncExternalStore(draft.subscribe, draft.read);
  const { prompt, attachments, reEdit, pending } = snapshot;
  const staging = pending?.kind === "stage";
  const submitting = !!pending && !staging;
  const [autoReview, setAutoReview] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [pickingFolder, setPickingFolder] = useState(false);
  const [activeFormats, setActiveFormats] = useState<ActiveFormats>(EMPTY_ACTIVE_FORMATS);
  const editorRef = useRef<RichMarkdownInputHandle | null>(null);
  const doctorRequestedRef = useRef(false);

  useEffect(() => {
    if (queueEdit) editorRef.current?.focus("end");
  }, [queueEdit]);

  // @ file mention & / slash command autocomplete state
  const [suggestDismissed, setSuggestDismissed] = useState<string | null>(null);
  const [suggestIdx, setSuggestIdx] = useState(0);
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [mention, setMention] = useState<{ draft: typeof draft; reference: string } | null>(null);

  const pendingChoice = usePendingThreadUpdate(thread.threadId);
  const options = pendingChoice ? { ...thread, ...pendingChoice } : thread;
  const agentId = options.activeAgentId;
  const { doctorItems, customAgents, selectableAgents, noInstalledAgents, unavailable } =
    useProjectAgents(ssh, agentId);
  const canSteerQueued = online && isTurnRunning && !reviewing && !preparing &&
    !isBuiltinAgent(lastTurnAgentId ?? agentId, customAgents) &&
    !queue?.items.some((item) => item.steering) &&
    supportsQueuedSteering(lastTurnAgentId ?? agentId, customAgents, Boolean(ssh));
  const modelId = options.activeModelId ?? "";
  const choices = useModelChoices(agentId, modelId, ssh ? doctorItems : undefined);
  const { builtin, target } = choices;
  const composingBuiltin = isBuiltinAgent(queueEdit?.settings.agentId ?? agentId, customAgents);
  const queuedTarget = useStoreSelector((s) => queueEdit && composingBuiltin ? s.llmConfig : undefined);
  const readTarget = queuedTarget ? findBuiltinModel(queuedTarget, queueEdit?.settings.modelId) : target;
  const usingChatgptPlan = composingBuiltin && readTarget?.provider.id === "chatgpt";
  const plan = useStoreSelector(s => usingChatgptPlan ? s.llmConfig.chatgpt : undefined);
  const planAccount = plan?.accounts.find(account => account.id === plan.activeId && account.signedIn);
  const attachmentPolicy = !composingBuiltin ? "all" : readTarget?.model.vision ? "documentsAndImages" : "documents";
  const fileInput = useComposerAttachments(draft, forking || pickingFolder, attachmentPolicy);
  const attachmentLabel = t(composingBuiltin ? "ollieAttach" : queueEdit ? "queueAttach" : "attachFiles");
  const attachmentHint = t(attachmentPolicy === "documentsAndImages" ? "ollieAllFiles" : "ollieDocuments");
  const inputIssue = composingBuiltin && (readTarget || queueEdit)
    ? builtinInputIssue(readTarget, attachments, queueEdit ? queueEdit.input.reasoningEffort : options.reasoningEffort)
    : null;
  const toolsSupported = composingBuiltin && !!readTarget?.model.tools &&
    (!queueEdit || !queueContextChanged(queueEdit, thread, project));
  const prototypeSupported = prototypeAutoAvailable(
    settings,
    toolsSupported,
    queueEdit?.settings.agentId ?? agentId,
    ssh,
  );
  const canRead = !!project && toolsSupported;
  const mode = clampExecutionMode(options.executionMode, project?.maxExecutionMode);
  const canUseTools = toolsSupported && !pendingChoice &&
    (!queueEdit || (queueEdit.settings.executionMode === mode && queueEdit.settings.modelId === modelId && builtin));
  const toolScope = JSON.stringify([thread.threadId, queueContext(thread, project),
    queueEdit?.id, queueEdit?.settings.modelId, reEdit?.turnSeq, agentId, modelId, mode, composerFocusSeq]);
  const [external, setExternal] = useState<{ scope: string; groups: OllieToolGrant[] } | null>(null);
  const [pickedSkill, setPickedSkill] = useState<{ scope: string; skill: SelectedSkill } | null>(null);
  const canPickSkill = composingBuiltin && !!readTarget && !pendingChoice && (!queueEdit ||
    (builtin && queueEdit.settings.modelId === modelId && !queueContextChanged(queueEdit, thread, project)));
  const ollieSkill = canPickSkill && pickedSkill?.scope === toolScope ? pickedSkill.skill : undefined;
  useEffect(() => { if (!ollieSkill) setPickedSkill(null); }, [ollieSkill]);
  // Nothing carries over when switching conversation, model, access tier, or queue editor.
  const validExternal = canUseTools && external?.scope === toolScope &&
    external.groups.every(group => !toolDisabledReason(group, settings, mode, ssh));
  const selectedTools = validExternal ? external.groups : [];
  const toolGrants = selectedTools.length ? selectedTools : undefined;
  const currentScope = useStoreSelector(s => s.threadComputerScopes[thread.threadId]);
  const toolIssue = useStoreSelector(s => toolStateIssue(toolGrants, s.chromeStatus, s.threadComputerScopes[thread.threadId]));
  const checkingScope = !isDraft && selectedTools.includes("computer") && !currentScope;
  const computerSelected = selectedTools.includes("computer") || queue?.items.some(item => item.input.toolGrants?.includes("computer"));
  useEffect(() => { if (!validExternal) setExternal(null); }, [validExternal]);
  const toggleTool = (group: OllieToolGrant) => {
    if ((group === "web" || group === "browser" || group === "computer") && !selectedTools.includes(group)) return;
    if (!canUseTools || toolDisabledReason(group, settings, mode, ssh)) return;
    setExternal({ scope: toolScope, groups: selectedTools.includes(group)
      ? selectedTools.filter(g => g !== group) : [...selectedTools, group] });
  };
  const toolOptions = { selected: selectedTools, toggle: toggleTool, disabled: !canUseTools || !!pending || forking };
  const rawTargets = prototypeTargets ?? (prototypeTarget ? [prototypeTarget] : []);
  const activeTargets = !queueEdit && !reEdit
    ? rawTargets.filter(item => item.item.threadId === thread.threadId)
    : [];
  const region = activeTargets[0] ?? null;
  const { allowProjectRead, projectReadVersion } = composerProjectGrant(
    region ? "plan" : mode, !!project && canUseTools, queueEdit?.input,
  );
  const executing = projectReadVersion === PROJECT_EXECUTION_VERSION;
  const legacyRead = allowProjectRead && !executing && projectReadVersion !== PROJECT_READ_VERSION;
  const sharesHistory = useStoreSelector((s) => !!target && sharesHistoryWithNewProvider(
    s.turnsByThread[thread.threadId], target.provider, reEdit?.turnSeq,
  ));
  const effort = options.reasoningEffort ?? "";
  const speed = options.inferenceSpeed ?? "";
  const queueSettings = useMemo(() => ({
    agentId, modelId: modelId || null, executionMode: mode,
  }), [agentId, modelId, mode]);

  const [caretOffset, setCaretOffset] = useState<number | null>(null);
  const canMentionWorkspace = Boolean(!ssh && project);
  const mentionHint = composingBuiltin && canMentionWorkspace
    ? t(allowProjectRead ? "ollieMentionRead" : "ollieMentionPath")
    : null;
  const activeSlashQuery = useMemo(() => detectLeadingSlash(prompt), [prompt]);
  const activeMention = useMemo(
    () => (canMentionWorkspace && activeSlashQuery === null ? detectMentionAtCaret(prompt, caretOffset) : null),
    [canMentionWorkspace, activeSlashQuery, prompt, caretOffset]
  );

  useEffect(() => {
    const onSelectionChange = () => {
      const next = readEditorCaretOffset(editorRef.current?.getElement() ?? null, prompt.length);
      if (next !== null) setCaretOffset(next);
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [prompt.length]);

  const gitMentionOptions = useMemo<MentionOption[]>(() => {
    if (!project?.isGitRepo || !activeMention) return [];
    const q = activeMention.query.toLowerCase();
    const branchName = thread.worktreeBranch ?? project.defaultBranch ?? "HEAD";
    const items: Array<Extract<MentionOption, { kind: "git-branch" | "git-diff" }>> = [
      {
        kind: "git-diff",
        label: "git:diff",
        desc: locale === "zh-CN" ? "引用当前未提交变更文件摘要" : "Insert summary of current uncommitted diff",
      },
      {
        kind: "git-branch",
        label: "git:branch",
        desc: locale === "zh-CN" ? `当前分支 ${branchName}` : `Current branch ${branchName}`,
      },
    ];
    if (!q) return items;
    return items.filter(
      (item) => item.label.includes(q) || item.desc.toLowerCase().includes(q)
    );
  }, [project?.isGitRepo, project?.defaultBranch, thread.worktreeBranch, activeMention, locale]);

  const mentionOptions = useMemo<MentionOption[]>(
    () => [
      ...gitMentionOptions,
      ...mentionFiles.map((path): MentionOption => ({ kind: "file", path })),
    ],
    [gitMentionOptions, mentionFiles]
  );

  // Clear dismissal whenever the user edits the trigger string
  useEffect(() => {
    if (suggestDismissed !== null && suggestDismissed !== prompt) {
      setSuggestDismissed(null);
    }
  }, [prompt, suggestDismissed]);

  const showSlashMenu =
    activeSlashQuery !== null && suggestDismissed !== prompt && !busy && !queueEdit;
  const showMentionMenu =
    activeMention !== null && suggestDismissed !== prompt && !busy;

  useEffect(() => {
    setSuggestIdx(0);
  }, [activeSlashQuery, activeMention?.query, showSlashMenu, showMentionMenu]);

  // Fetch matching workspace files when `@query` is active
  useEffect(() => {
    if (!showMentionMenu || !activeMention) return;
    let live = true;
    setMentionLoading(true);
    const timer = window.setTimeout(() => {
      void cmd
        .listWorkspaceFiles({
          threadId: isDraft ? null : thread.threadId,
          projectId: project?.projectId ?? null,
          query: activeMention.query,
          limit: 30,
        })
        .then((files) => {
          if (live) setMentionFiles(files);
        })
        .catch(() => {
          if (live) setMentionFiles([]);
        })
        .finally(() => {
          if (live) setMentionLoading(false);
        });
    }, 80);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [showMentionMenu, activeMention?.query, isDraft, thread.threadId, project?.projectId]);

  function handleFormat(kind: RichFormatAction) {
    editorRef.current?.toggleFormat(kind);
  }

  async function handleFolder() {
    const editor = editorRef.current;
    if (ssh || !editor || pickingFolder) return;
    setPickingFolder(true);
    try {
      const path = await cmd.pickDirectory(thread.worktreePath ?? project?.repoRootPath);
      if (!path || editor !== editorRef.current || draft.read() !== snapshot) return;
      editor.insertInlineCode(path, true);
    } catch (err) {
      pushToast(String(err), "error");
    } finally {
      setPickingFolder(false);
    }
  }

  // Ensure doctor has run at least once
  useEffect(() => {
    if (!ssh && doctorItems.length === 0 && !doctorLoading && !doctorRequestedRef.current) {
      doctorRequestedRef.current = true;
      void storeActions.runDoctor();
    }
  }, [doctorItems.length, doctorLoading, ssh]);

  // Explicit draft entry points and task continuation request focus.
  useEffect(() => {
    if (composerFocusSeq <= lastConsumedFocusSeq) return;
    const frame = requestAnimationFrame(() => {
      lastConsumedFocusSeq = Math.max(lastConsumedFocusSeq, composerFocusSeq);
      editorRef.current?.focus("end");
    });
    return () => cancelAnimationFrame(frame);
  }, [composerFocusSeq]);

  const reviewer = reviewerFor(agentId);
  const reviewAvailable =
    online && !!reviewer && selectableAgents.some((a) => a.id === reviewer && a.installed && !a.unavailableReason);
  const reviewerName = reviewer ? getAgentMeta(reviewer).name : "";
  const previousAgent = useStoreSelector((s) => {
    const allTurns = s.turnsByThread[thread.threadId];
    if (!reEdit || !allTurns) return handoffFrom(allTurns, agentId);
    return handoffFrom(
      allTurns.filter((turn) => turn.seq < reEdit.turnSeq),
      agentId
    );
  });
  const handoff = previousAgent && !busy && !queueEdit;
  const discardedAfter =
    reEdit && lastTurnSeq != null ? Math.max(0, lastTurnSeq - reEdit.turnSeq) : 0;

  useEffect(() => {
    if (reEdit && !busy && !pending && lastTurnSeq != null && reEdit.turnSeq > lastTurnSeq) {
      draft.cancelReEdit();
    }
  }, [busy, draft, lastTurnSeq, pending, reEdit]);
  const readyToSend =
    online &&
    (!builtin || (!!target && !inputIssue && !pendingChoice)) &&
    !pickingFolder &&
    !unavailable &&
    !submitting &&
    !staging &&
    (!autoReview || reviewAvailable);
  const hasContent = !!prompt.trim() || attachments.length > 0;
  const canSubmit = (!region || (prototypeSupported && !!prompt.trim())) && hasContent && !toolIssue && !checkingScope && (queueEdit
    ? !pending && !pickingFolder && !inputIssue
    : readyToSend && !forking && !(queueing && (reEdit || isDraft)));

  useEffect(() => setAutoReview(false), [agentId]);

  const selected = useMemo(
    () => ({ agentId, modelId, effort, speed }),
    [agentId, modelId, effort, speed]
  );

  const handleModeChange = (nextMode: AgentExecutionMode) => {
    if (nextMode === mode) return;
    const clamped = clampExecutionMode(nextMode, project?.maxExecutionMode);
    setExternal(null);
    void storeActions.updateThread({ threadId: thread.threadId, executionMode: clamped });
  };

  const slashItems = useMemo<SlashItem[]>(() => {
    const items: SlashItem[] = builtin && !canRead ? [] : [
      { cmd: "/plan", desc: t("slashPlanDesc"), run: () => handleModeChange("plan") },
      { cmd: "/supervised", desc: t("slashSupervisedDesc"), run: () => handleModeChange("supervised") },
    ];
    if (!ssh && (!builtin || canRead)) {
      items.push(
        { cmd: "/auto-edit", desc: t("slashAutoEditDesc"), run: () => handleModeChange("accept_edits") },
        { cmd: "/full-access", desc: t("slashFullAccessDesc"), run: () => handleModeChange("auto") }
      );
    }
    if (prototypeSupported) {
      items.push({
        cmd: "/prototype",
        desc: t("slashPrototypeDesc"),
        run: () => draft.setPrompt(prototypePrompt(locale === "zh-CN")),
      });
    }
    if (!isDraft && thread.projectId !== null) {
      items.push({
        cmd: "/diff",
        desc: t("slashDiffDesc"),
        run: () => storeActions.toggleDiffDrawer(),
      });
    }
    if (reviewer && reviewAvailable) {
      items.push({
        cmd: "/review",
        desc: t("slashReviewDesc"),
        run: () => setAutoReview((v) => !v),
      });
    }
    if (!isDraft && online && lastTurnSeq != null) {
      items.push({
        cmd: "/fork",
        desc: t("slashForkDesc"),
        run: () => void storeActions.forkThread(thread.threadId, lastTurnSeq),
      });
    }
    items.push(
      {
        cmd: "/new",
        desc: t("slashNewDesc"),
        run: () => storeActions.startDraftThread(project?.projectId ?? null),
      },
      {
        cmd: "/clear",
        desc: t("slashClearDesc"),
        run: () => draft.setPrompt(""),
      },
      {
        cmd: "/settings",
        desc: t("slashSettingsDesc"),
        run: () => storeActions.openSettings("general"),
      }
    );
    if (activeSlashQuery == null) return items;
    const q = activeSlashQuery.trim();
    if (!q) return items;
    return items.filter(
      (item) => item.cmd.slice(1).includes(q) || item.desc.toLowerCase().includes(q)
    );
  }, [
    activeSlashQuery,
    builtin,
    canRead,
    draft,
    isDraft,
    lastTurnSeq,
    online,
    mode,
    project?.maxExecutionMode,
    project?.projectId,
    reviewAvailable,
    reviewer,
    ssh,
    t,
    thread.projectId,
    thread.threadId,
    toolsSupported,
    locale,
  ]);

  const handleStartNewChat = useCallback(
    () => storeActions.startDraftThread(project?.projectId ?? null),
    [project?.projectId]
  );

  const applyMention = (option: MentionOption) => {
    if (!activeMention) return;
    if (option.kind === "file") {
      const reference = `\`${option.path}\``;
      draft.setPrompt(spliceMention(prompt, activeMention, reference));
      // A path mention never changes the session mode.
      setMention({ draft, reference });
      requestAnimationFrame(() => editorRef.current?.focus("end"));
      return;
    }
    if (option.kind === "git-branch") {
      const branchName = thread.worktreeBranch ?? project?.defaultBranch ?? "HEAD";
      const reference = `\`git:branch (${branchName})\``;
      draft.setPrompt(spliceMention(prompt, activeMention, reference));
      requestAnimationFrame(() => editorRef.current?.focus("end"));
      return;
    }
    // git-diff: summarize changed paths asynchronously when a live thread exists.
    const snapshotMention = activeMention;
    const basePrompt = prompt;
    if (isDraft) {
      draft.setPrompt(spliceMention(basePrompt, snapshotMention, "`git:diff`"));
      requestAnimationFrame(() => editorRef.current?.focus("end"));
      return;
    }
    const before = draft.read();
    void cmd
      .getThreadDiffSummary(thread.threadId, null, undefined, { includeStats: true })
      .then((summary) => {
        if (draft.read() !== before) return;
        const files = summary.files.slice(0, 12);
        const ref =
          files.length === 0
            ? "`git:diff (clean)`"
            : `\`git:diff\` (${summary.files.length} files, +${summary.totalAdditions}/-${summary.totalDeletions}: ${files.map((f) => f.path).join(", ")}${summary.files.length > files.length ? ", …" : ""})`;
        draft.setPrompt(spliceMention(basePrompt, snapshotMention, ref));
        requestAnimationFrame(() => editorRef.current?.focus("end"));
      })
      .catch(() => {
        if (draft.read() !== before) return;
        draft.setPrompt(spliceMention(basePrompt, snapshotMention, "`git:diff`"));
        requestAnimationFrame(() => editorRef.current?.focus("end"));
      });
  };

  const applySlash = (item: SlashItem) => {
    draft.setPrompt("");
    item.run();
    requestAnimationFrame(() => editorRef.current?.focus("end"));
  };

  const triggerMentionInsert = () => {
    if (!canMentionWorkspace) {
      void handleFolder();
      return;
    }
    const needsSpace = prompt.length > 0 && !/\s$/.test(prompt);
    draft.setPrompt(`${prompt}${needsSpace ? " " : ""}@`);
    requestAnimationFrame(() => editorRef.current?.focus("end"));
  };

  const handleBeforeKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>): boolean => {
    if (showSlashMenu && slashItems.length > 0) {
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        setSuggestIdx((i) => (i + 1) % slashItems.length);
        return true;
      }
      if (ev.key === "ArrowUp") {
        ev.preventDefault();
        setSuggestIdx((i) => (i - 1 + slashItems.length) % slashItems.length);
        return true;
      }
      if (ev.key === "Enter" || ev.key === "Tab") {
        const chosen = slashItems[Math.min(suggestIdx, slashItems.length - 1)];
        if (chosen) {
          ev.preventDefault();
          applySlash(chosen);
          return true;
        }
      }
      if (ev.key === "Escape") {
        ev.preventDefault();
        setSuggestDismissed(prompt);
        return true;
      }
    }

    if (showMentionMenu) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        setSuggestDismissed(prompt);
        return true;
      }
      if (mentionOptions.length > 0) {
        if (ev.key === "ArrowDown") {
          ev.preventDefault();
          setSuggestIdx((i) => (i + 1) % mentionOptions.length);
          return true;
        }
        if (ev.key === "ArrowUp") {
          ev.preventDefault();
          setSuggestIdx((i) => (i - 1 + mentionOptions.length) % mentionOptions.length);
          return true;
        }
        if (ev.key === "Enter" || ev.key === "Tab") {
          const chosen = mentionOptions[Math.min(suggestIdx, mentionOptions.length - 1)];
          if (chosen) {
            ev.preventDefault();
            applyMention(chosen);
            return true;
          }
        }
      }
    }

    return false;
  };

  const finishQueuedEdit = (save: boolean) => {
    if (!queueEdit) return;
    storeActions.finishQueuedEdit(thread.threadId, queueEdit.id, save,
      composingBuiltin ? { allowProjectRead, projectReadVersion, toolGrants, ollieSkill } : undefined);
    setPickedSkill(null);
    setExternal(null);
    setExpanded(false);
    editorRef.current?.focus("end");
  };

  const handleSubmit = async () => {
    const current = draft.read();
    if (current.attachments !== attachments || current.prompt !== editorRef.current?.getMarkdown()) return;
    const text = current.prompt.trim();
    if (!text && attachments.length === 0) return;
    if (queueEdit) {
      if (canSubmit) finishQueuedEdit(true);
      return;
    }
    if (unavailable) {
      pushToast(t(ssh ? "sshAgentMissing" : "savedAgentMissingHint"), "warn");
      return;
    }
    if (!canSubmit) return;
    const finish = draft.begin(current, "send");
    if (!finish) return;
    setPickedSkill(null);
    setExternal(null);
    let accepted = false;
    let outgoingPrompt = text ? current.prompt : "";
    if (region) {
      outgoingPrompt = targetedPrompt(
        locale === "zh-CN",
        activeTargets.length === 1 ? activeTargets[0]! : activeTargets,
        current.prompt,
      );
    } else if (
      text &&
      builtin &&
      canUseTools &&
      activePrototypePanel &&
      activePrototypePanel.threadId === thread.threadId &&
      ((prototypeCount ?? 1) > 1 ||
        (prototypeLatestVersion != null && activePrototypePanel.version < prototypeLatestVersion)) &&
      requestsPrototype(text) &&
      !isImplementationPrompt(text) &&
      !text.includes(activePrototypePanel.prototypeId)
    ) {
      const ctx = locale === "zh-CN"
        ? `[当前画布：${activePrototypePanel.title}（${activePrototypePanel.prototypeId} V${activePrototypePanel.version}）]\n`
        : `[Active canvas: "${activePrototypePanel.title}" (${activePrototypePanel.prototypeId} V${activePrototypePanel.version})]\n`;
      outgoingPrompt = ctx + current.prompt;
    }
    try {
      accepted = await storeActions.sendOrQueueMessage({
        threadId: thread.threadId,
        prompt: outgoingPrompt,
        agentId,
        modelId: modelId || null,
        ...resolveModelTiers(choices, effort, speed),
        executionMode: mode,
        attachments: attachments.length > 0 ? attachments : undefined,
        autoReview,
        ...(builtin && { allowProjectRead, projectReadVersion, toolGrants, ollieSkill }),
        ...(current.reEdit ? { editFromSeq: current.reEdit.turnSeq } : {}),
      });
      if (accepted) {
        if (region) clearPrototypeTarget?.();
        setAutoReview(false);
        setMention(null);
      }
    } finally {
      finish(accepted);
    }
  };

  const handleEscape = () => {
    if (expanded) setExpanded(false);
    else if (queueEdit) finishQueuedEdit(false);
    else if (reEdit && !pending) draft.cancelReEdit();
  };

  const modeOptions = useMemo(() => {
    const items = executionModeOptions(t, project?.maxExecutionMode, {
      remote: !!ssh,
      agentId,
      direct: !project && mode !== "accept_edits",
    });
    return canRead ? items.map(item => ({ ...item, description: t(ollieModeHints[item.value]) })) : items;
  }, [project, ssh, agentId, canRead, mode, t]);
  const genericStdio = customAgents.some((a) => a.agentId === agentId && a.protocol === "generic-stdio");
  const ModeIcon = modeIcons[mode];
  const permissionScope = builtin ? "ollieDirectPermissionScope" : genericStdio
    ? "modeStdioScope"
    : agentId === "dsh"
      ? "modeDshScope"
      : agentId === "antigravity"
        ? "modeAgyScope"
        : "modeScope";

  return (
    <div className="composer-dock">
      {project && !online && <SshOffline projectId={project.projectId} />}
      <div
        ref={fileInput.box}
        onPaste={fileInput.onPaste}
        onKeyDown={(event) => {
          if (!queueEdit || event.key !== "Escape" || event.defaultPrevented ||
              event.nativeEvent.isComposing || event.keyCode === 229 ||
              (event.target as Element).closest(".composer-rich-editor, .composer-popover")) return;
          event.preventDefault();
          handleEscape();
        }}
        className={`composer-box${expanded ? " is-expanded" : ""}${queueEdit || (reEdit && !isTurnRunning) ? " is-reediting" : ""}`}
      >
        {/* @ File Mention & / Slash Command Floating Autocomplete */}
        {showSlashMenu && slashItems.length > 0 && (
          <div className="composer-suggest-popover" role="listbox" aria-label={t("slashMenuTitle")}>
            <div className="composer-suggest-header">
              <Slash size={11.5} />
              <span>{t("slashMenuTitle")}</span>
            </div>
            <div className="composer-suggest-list">
              {slashItems.map((item, idx) => (
                <button
                  key={item.cmd}
                  type="button"
                  role="option"
                  aria-selected={idx === suggestIdx}
                  className={`composer-suggest-item${idx === suggestIdx ? " is-selected" : ""}`}
                  onMouseDown={(ev) => {
                    ev.preventDefault();
                    applySlash(item);
                  }}
                  onMouseEnter={() => setSuggestIdx(idx)}
                >
                  <span className="mono composer-suggest-primary">{item.cmd}</span>
                  <span className="composer-suggest-desc">{item.desc}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {showMentionMenu && (
          <div className="composer-suggest-popover" role="listbox" aria-label={t("mentionButtonHint")}>
            <div className="composer-suggest-header">
              <AtSign size={11.5} />
              <span>
                {mentionHint ?? (mentionLoading ? t("mentionFilesLoading") : t("mentionFilesPlaceholder"))}
              </span>
            </div>
            <div className="composer-suggest-list">
              {mentionOptions.length === 0 ? (
                <div className="composer-suggest-empty">
                  {mentionLoading ? t("mentionFilesLoading") : t("mentionFilesEmpty")}
                </div>
              ) : (
                mentionOptions.map((option, idx) => {
                  if (option.kind !== "file") {
                    return (
                      <button
                        key={option.label}
                        type="button"
                        role="option"
                        aria-selected={idx === suggestIdx}
                        className={`composer-suggest-item${idx === suggestIdx ? " is-selected" : ""}`}
                        onMouseDown={(ev) => {
                          ev.preventDefault();
                          applyMention(option);
                        }}
                        onMouseEnter={() => setSuggestIdx(idx)}
                      >
                        <GitBranch size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
                        <span className="mono composer-suggest-primary">@{option.label}</span>
                        <span className="composer-suggest-desc">{option.desc}</span>
                      </button>
                    );
                  }
                  const { base, dir } = splitFilePath(option.path);
                  return (
                    <button
                      key={option.path}
                      type="button"
                      role="option"
                      aria-selected={idx === suggestIdx}
                      className={`composer-suggest-item${idx === suggestIdx ? " is-selected" : ""}`}
                      onMouseDown={(ev) => {
                        ev.preventDefault();
                        applyMention(option);
                      }}
                      onMouseEnter={() => setSuggestIdx(idx)}
                    >
                      <FileCode2 size={13} style={{ color: "var(--ink-muted)", flexShrink: 0 }} />
                      <span className="mono composer-suggest-primary">{base}</span>
                      {dir && <span className="mono composer-suggest-desc">{dir}</span>}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}

        {queue && (
          <QueuedMessages
            threadId={thread.threadId}
            queue={queue}
            current={queueSettings}
            canSteer={canSteerQueued}
            canResume={!busy && online && !pendingChoice && (!builtin || !!target)}
            canEdit={!forking && !pending && !pickingFolder && !reEdit}
          />
        )}

        {reEdit && !isTurnRunning && (
          <div className="collaboration-note reedit-banner" role="status">
            <Pencil size={13} />
            <span className="reedit-banner-text">
              {discardedAfter > 0
                ? t("reEditBannerWithSubsequent", {
                    seq: reEdit.turnSeq,
                    count: discardedAfter,
                  })
                : t("reEditBannerSingle", { seq: reEdit.turnSeq })}
            </span>
            <button
              type="button"
              className="icon-btn reedit-banner-close"
              disabled={!!pending}
              onClick={draft.cancelReEdit}
              title={t("reEditCancel")}
              aria-label={t("reEditCancel")}
            >
              <X size={14} />
            </button>
          </div>
        )}

        {handoff && !builtin && (
          <div className="collaboration-note" role="status">
            <ArrowRightLeft size={13} />
            {t("handoffPending", {
              from: getAgentMeta(previousAgent, customAgents).name,
              to: getAgentMeta(agentId, customAgents).name,
            })}
          </div>
        )}

        {builtin && !queueEdit && !target && (
          <div className="collaboration-note ollie-model-warning" role="status">
            <AlertTriangle size={14} />
            <span>{t("ollieModelMissing")}</span>
            <button type="button" className="config-link-btn" onClick={() => storeActions.openSettings("llm")}>
              {t(choices.available.length ? "llmSettings" : "ollieConnect")}
            </button>
          </div>
        )}
        {target && sharesHistory && !queueEdit && (
          <div className="collaboration-note" role="status">
            <ArrowRightLeft size={13} />
            <span>{t("ollieHistory", { provider: providerLabel(target.provider, locale === "zh-CN") })}</span>
          </div>
        )}
        {executing && mode === "auto" && (
          <div className="ollie-access-info ollie-auto-warning" role="status">{t("ollieAutoWarning")}</div>
        )}
        {inputIssue ? (
          <div className="collaboration-note ollie-model-warning" role="status">
            <AlertTriangle size={14} />{t(inputIssue)}
            {!queueEdit && inputIssue === "ollieEffortUnavailable" && (
              <button className="config-link-btn" type="button" disabled={!!pending || !!pendingChoice}
                onClick={() => void storeActions.updateThread({
                  threadId: thread.threadId, activeAgentId: agentId, activeModelId: modelId, reasoningEffort: null,
                })}>{t("ollieAuto")}</button>
            )}
          </div>
        ) : composingBuiltin && readTarget && !!attachments.length && (
          <div className="collaboration-note" role="status">
            <Paperclip size={14} />{t(attachments.some(isOllieDocument) ? "ollieDocumentScope" : "ollieImageScope",
              { provider: providerLabel(readTarget.provider, locale === "zh-CN") })}
          </div>
        )}
        {toolIssue && (
          <div className="collaboration-note ollie-model-warning" role="status">
            <AlertTriangle size={14} /><span>{t(toolIssue)}</span>
            {toolIssue !== "ollieComputerPaused" && (
              <button className="config-link-btn" type="button" onClick={() => storeActions.openSettings("mcp")}>
                {t("ollieToolSettings")}
              </button>
            )}
          </div>
        )}

        {ssh && attachments.length > 0 && (
          <div className="collaboration-note" role="status">
            <Server size={13} />
            <span>{t("sshFiles", { host: ssh.address })}</span>
          </div>
        )}
        <AttachmentList
          key={queueEdit?.id ?? "draft"}
          files={attachments}
          agentId={queueEdit?.input.agentId ?? agentId}
          onRemove={!forking && !pending ? draft.remove : undefined}
        />

        {region && (
          <div
            className="proto-reference"
            title={activeTargets.length === 1 ? region.selector : activeTargets.map(x => x.selector).join(", ")}
          >
            <SquareCode size={14} />
            <strong>
              V{region.item.version} · {
                region.device === "phone"
                  ? (locale === "zh-CN" ? "手机" : "Phone")
                  : region.device === "tablet"
                    ? (locale === "zh-CN" ? "平板" : "Tablet")
                    : (locale === "zh-CN" ? "桌面" : "Desktop")
              }
            </strong>
            {activeTargets.length === 1 ? (
              <code>{region.label ? `${region.selector.split(" > ").at(-1)} · ${region.label}` : region.selector.split(" > ").at(-1)}</code>
            ) : (
              <div className="proto-reference-list">
                {activeTargets.map((item, idx) => (
                  <span key={`${item.selector}:${idx}`} className="proto-reference-chip" title={item.selector}>
                    <code>{item.label || item.selector.split(" > ").at(-1)}</code>
                    {removePrototypeTarget && (
                      <button
                        type="button"
                        disabled={!!pending}
                        aria-label={locale === "zh-CN" ? "移除此元素" : "Remove element"}
                        onClick={() => removePrototypeTarget(idx)}
                      >
                        <X size={11} />
                      </button>
                    )}
                  </span>
                ))}
              </div>
            )}
            {!prototypeSupported && <span>{t("olliePrototypeOff")}</span>}
            <button
              type="button"
              className="icon-btn"
              disabled={!!pending}
              onClick={clearPrototypeTarget}
              aria-label={locale === "zh-CN" ? "移除区域引用" : "Remove selection"}
            >
              <X size={14} />
            </button>
          </div>
        )}

        {autoReview && !busy && !queueEdit && (
          <div role="status" className="collaboration-note">
            <ScanSearch size={14} />
            <span>
              <strong>
                {t(reviewAvailable ? "reviewOnceDetail" : "reviewUnavailable", {
                  agent: reviewerName,
                })}
              </strong>{" "}
              {t("reviewScope")}
            </span>
            <button
              type="button"
              className="icon-btn"
              onClick={() => setAutoReview(false)}
              aria-label={t("cancel")}
            >
              <X size={14} />
            </button>
          </div>
        )}
        {toolGrants && readTarget ? (
          <OllieToolSelection {...toolOptions} provider={providerLabel(readTarget.provider, locale === "zh-CN")} />
        ) : queueEdit?.input.toolGrants?.length ? (
          <div className="ollie-access-info ollie-tool-edit">{t("ollieToolsEdit")}</div>
        ) : null}
        {ollieSkill ? (
          <div className="ollie-access-row ollie-tool-selection ollie-picked-skill">
            <button type="button" disabled={!!pending || forking} onClick={() => setPickedSkill(null)}>
              <BookOpen size={13} /><bdi>{ollieSkill.name}</bdi><X size={12} />
            </button>
            <span>{locale === "zh-CN" ? "完整技能文字将随本条消息发给模型。" : "The full skill text goes to the model with this message."}</span>
          </div>
        ) : queueEdit?.input.ollieSkill ? (
          <div className="ollie-access-info ollie-tool-edit">{locale === "zh-CN" ? "编辑后如需使用原技能，请重新选择。" : "Reselect a skill to include it in this edit."}</div>
        ) : null}
        {queueEdit && composingBuiltin && project && readTarget && !executing && (
          <div className="ollie-access-info" role="status">
            {t(legacyRead ? "ollieReadLegacyScope" : allowProjectRead ? "ollieReadScope" : "ollieQueuedNoAccess",
              { provider: providerLabel(readTarget.provider, locale === "zh-CN") })}
          </div>
        )}

        <RichMarkdownInput
          ref={editorRef}
          resetKey={queueEdit ? `queue:${queueEdit.id}` : thread.threadId}
          value={prompt}
          onChange={draft.setPrompt}
          onSubmit={() => void handleSubmit()}
          onBeforeKeyDown={handleBeforeKeyDown}
          onActiveFormatsChange={setActiveFormats}
          onEscape={handleEscape}
          sendShortcut={sendShortcut === "mod_enter" ? "mod_enter" : "enter"}
          placeholder={
            region ? (locale === "zh-CN" ? "想怎样修改选中的区域？" : "What should change in this region?")
              : queueEdit ? t("queueEditPlaceholder")
              : queue?.paused ? t("queuePausedPlaceholder")
              : reviewing || preparing?.kind === "review" ? t("reviewDraft")
              : queueing ? t("queuePlaceholder")
              : composingBuiltin ? t("olliePlaceholder")
              : t(ssh ? "sshPrompt" : "composerPlaceholder")
          }
        />

        {mentionHint && !showMentionMenu && mention?.draft === draft && prompt.includes(mention.reference) && (
          <div className="collaboration-note" role="status"><AtSign size={13} />{mentionHint}</div>
        )}

        <div className="composer-toolbar">
          <div className="composer-controls">
            <ComposerPlusMenu
              disabled={forking || !!pending}
              busy={busy}
              queueEdit={!!queueEdit}
              composingBuiltin={composingBuiltin}
              agentId={queueEdit?.settings.agentId ?? agentId}
              ssh={ssh}
              canMentionWorkspace={canMentionWorkspace}
              mentionHint={mentionHint}
              onMentionInsert={triggerMentionInsert}
              pickingFolder={pickingFolder}
              onPickFolder={() => void handleFolder()}
              reviewerName={reviewer ? reviewerName : null}
              reviewAvailable={reviewAvailable}
              autoReview={autoReview}
              onToggleAutoReview={() => setAutoReview((v) => !v)}
              toolsSupported={toolsSupported}
              selectedTools={selectedTools}
              toolsDisabled={toolOptions.disabled}
              onToggleTool={toggleTool}
              settings={settings}
              mode={mode}
              computerScope={currentScope}
              projectId={thread.projectId}
              canPickSkill={canPickSkill && !pending && !forking}
              selectedSkill={ollieSkill}
              onPickSkill={(skill) => setPickedSkill(skill ? { scope: toolScope, skill } : null)}
            />

            <button
              type="button"
              className={queueEdit ? "btn btn-sm compose-queue-attach" : "icon-btn composer-attach-btn"}
              title={`${attachmentLabel} · ${composingBuiltin ? attachmentHint + "\n" : ""}${t("attachmentsLimit")}`}
              aria-label={attachmentLabel}
              disabled={forking || !!pending || attachments.length >= MAX_ATTACHMENTS}
              onClick={() => void fileInput.pickFiles()}
            >
              <Paperclip size={15} />
              {queueEdit && <span>{attachmentLabel}</span>}
            </button>

            {queueEdit ? (
              <>
                <span className="compose-queue-attach-hint">{composingBuiltin ? attachmentHint : t("queueAttachHint")}</span>
                {settings.computerUse?.enabled && !ssh && (controlsComputer || computerSelected) && (
                  <ComputerScopePill threadId={thread.threadId} />
                )}
              </>
            ) : (
              <>
                {ssh && (
                  <span className={online ? "ssh-tag" : "ssh-tag offline"} title={ssh.address}>
                    <Server size={13} />
                    <bdi>{sshLabel(ssh.target)}</bdi>
                  </span>
                )}
                <ConversationConfig
                  threadId={thread.threadId}
                  value={selected}
                  choices={choices}
                  agents={selectableAgents}
                  remote={!!ssh}
                  disabled={busy || submitting || !online}
                />

                {online && ssh && noInstalledAgents && <span className="field-hint">{t("sshAgentMissing")}</span>}
                {!ssh && noInstalledAgents && (
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => storeActions.openSettings("agents")}
                    title={t("noInstalledAgentsHint")}
                  >
                    <AlertTriangle size={12} /> {t("openAgentsManager")}
                  </button>
                )}

                {settings.computerUse?.enabled && !ssh && ((!builtin || toolsSupported) || controlsComputer || computerSelected) && (
                  <>
                    <span className="composer-toolbar-divider" aria-hidden="true" />
                    <ComputerScopePill threadId={thread.threadId} />
                  </>
                )}
              </>
            )}
          </div>

          <div className="composer-actions">
            {!queueEdit && (!builtin || toolsSupported) && (
              <Select
                className={`compose-permissions mode-${mode}`}
                size="compact"
                prefix={<ModeIcon size={13.5} />}
                value={mode}
                options={modeOptions}
                disabled={busy || !!pending}
                onChange={handleModeChange}
                ariaLabel={`${t("composePermissions")} · ${formatModeLabel(mode, t)}`}
                menuMinWidth={340}
                menuAlign="right"
                footer={
                  <div className="compose-permission-scope">
                    {project?.maxExecutionMode && modeOptions.some(option => option.locked) && (
                      <strong>
                        <Lock size={12} />{t("modeCappedByProject")} · {formatModeLabel(project.maxExecutionMode, t)}
                      </strong>
                    )}
                    {canRead && readTarget ? (
                      <>
                        {t(mode === "plan" ? "ollieReadScope" : "ollieExecuteScope",
                          { provider: providerLabel(readTarget.provider, locale === "zh-CN") })}
                        {mode !== "plan" && !project.isGitRepo && <strong>{t("ollieNoUndo")}</strong>}
                      </>
                    ) : t(permissionScope)}
                  </div>
                }
              />
            )}

            {!queueEdit && !isDraft && (
              <ContextUsageRing
                thread={thread}
                models={agentId === thread.activeAgentId && (modelId || null) === thread.activeModelId
                  ? choices.available : null}
                selectedModelId={choices.current?.id ?? (modelId || null)}
                onStartNewChat={handleStartNewChat}
              />
            )}

            <ComposerPopover
              label={t("composeFormat")}
              panelClass="compose-format-menu"
              alignRight
              trigger={<span className="compose-aa">Aa</span>}
            >
              {(close) => (
                <>
                  {formatActions.map(({ kind, label, icon: Icon }) => {
                    const active = activeFormats[kind];
                    return (
                      <button
                        key={kind}
                        type="button"
                        className="compose-menu-item"
                        aria-pressed={active}
                        onClick={() => {
                          close();
                          handleFormat(kind);
                        }}
                      >
                        <Icon size={15} /> {t(label)}
                        {active && <Check size={14} className="compose-check" />}
                      </button>
                    );
                  })}
                </>
              )}
            </ComposerPopover>

            {(!busy || queueEdit) && !staging && (
              <button
                type="button"
                className="icon-btn"
                aria-label={t(expanded ? "composeRestore" : "composeMaximize")}
                title={t(expanded ? "composeRestore" : "composeMaximize")}
                onClick={() => setExpanded((v) => !v)}
              >
                {expanded ? <Minimize size={15} /> : <Maximize size={15} />}
              </button>
            )}

            {queueEdit && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => finishQueuedEdit(false)}
              >
                {t("cancel")}
              </button>
            )}
            {forking || staging || (isDraft && preparing) ? (
              <span role="status" className="badge badge-neutral">
                {t(forking ? "forking" : staging ? "stagingFiles" : "preparingTurn")}
              </span>
            ) : (
              <button
                type="button"
                className="btn btn-primary btn-sm compose-send-single"
                disabled={!canSubmit}
                title={
                  queueEdit ? t("queueSave")
                    : unavailable ? t(ssh ? "sshAgentMissing" : "savedAgentMissingHint")
                    : queueing ? t("queueSendHint")
                    : t(sendShortcut === "enter" ? "shortcutEnter" : "shortcutModEnter")
                }
                aria-label={t(queueEdit ? "queueSave" : "send")}
                onMouseDown={(event) => event.preventDefault()}
                onClick={(event) => {
                  // A double-click on Save must not send the restored draft.
                  if (event.detail <= 1) void handleSubmit();
                }}
              >
                {queueEdit ? <Check size={14} /> : <Send size={13} />}
                <span>{t(queueEdit ? "queueSave" : "send")}</span>
                <kbd className="compose-send-kbd">
                  {sendShortcut === "enter" ? "↵" : mac ? "⌘↵" : "Ctrl↵"}
                </kbd>
              </button>
            )}
          </div>
        </div>
      </div>
      {usingChatgptPlan && (
        <div className="composer-plan-footer">
          <span>{t("chatgptUsingPlan")}</span>
          {planAccount && <span className="composer-plan-account" title={planAccount.label}>{planAccount.label}</span>}
          <ChatgptUsageButton />
        </div>
      )}
    </div>
  );
});
