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
  FolderClosed,
  Italic,
  List,
  ListOrdered,
  Lock,
  Maximize,
  Minimize,
  Paperclip,
  Plus,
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
import { Select } from "./Select";
import { ComposerPopover } from "./ComposerPopover";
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
import { MAX_ATTACHMENTS } from "../ipc/attachmentBatch";
import { useComposerAttachments } from "./useComposerAttachments";
import { SshOffline, useSshOnline } from "./SshStatus";
import { useProjectAgents } from "./useProjectAgents";
import { sshLabel, supportsSshSteering } from "../ipc/ssh";
import { useI18n } from "../i18n";
import { providerLabel } from "../ipc/llm";
import * as cmd from "../ipc/commands";
import { handoffFrom, reviewerFor } from "../ipc/collaboration";
import { builtinInputIssue, findBuiltinModel, isBuiltinAgent, PROJECT_READ_VERSION, sharesHistoryWithNewProvider } from "../ipc/builtin";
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
import type { AgentExecutionMode, ProjectRecord, ThreadRecord } from "../ipc/types";
import {
  clampExecutionMode,
  executionModeOptions,
  formatModeLabel,
  getAgentMeta,
  resolveModelTiers,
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

function detectTrailingMention(text: string): { query: string; startIndex: number } | null {
  const m = /(?:^|[\s(])@([^\s@`]{0,64})$/.exec(text);
  if (!m) return null;
  const query = m[1] ?? "";
  const atOffset = text.lastIndexOf("@" + query);
  return atOffset >= 0 ? { query, startIndex: atOffset } : null;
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
}

export const Composer: React.FC<ComposerProps> = React.memo(({ thread, project, isTurnRunning }) => {
  const { t, locale } = useI18n();
  const ssh = project?.ssh;
  const online = useSshOnline(ssh);
  const sendShortcut = useStoreSelector((s) => s.settings.sendShortcut);
  const computerUseEnabled = useStoreSelector((s) =>
    Boolean(s.settings.computerUse?.enabled)
  );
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
    (!ssh || supportsSshSteering(lastTurnAgentId ?? agentId));
  const modelId = options.activeModelId ?? "";
  const choices = useModelChoices(agentId, modelId, ssh ? doctorItems : undefined);
  const { builtin, target } = choices;
  const composingBuiltin = !ssh && isBuiltinAgent(queueEdit?.settings.agentId ?? agentId, customAgents);
  const queuedTarget = useStoreSelector((s) => queueEdit && composingBuiltin ? s.llmConfig : undefined);
  const readTarget = queuedTarget ? findBuiltinModel(queuedTarget, queueEdit?.settings.modelId) : target;
  const usingChatgptPlan = composingBuiltin && readTarget?.provider.id === "chatgpt";
  const plan = useStoreSelector(s => usingChatgptPlan ? s.llmConfig.chatgpt : undefined);
  const planAccount = plan?.accounts.find(account => account.id === plan.activeId && account.signedIn);
  const attachmentPolicy = !composingBuiltin ? "all" : readTarget?.model.vision ? "images" : "none";
  const fileInput = useComposerAttachments(draft, forking || pickingFolder, attachmentPolicy);
  const attachmentLabel = t(composingBuiltin ? "ollieAttach" : queueEdit ? "queueAttach" : "attachFiles");
  const inputIssue = composingBuiltin && (readTarget || queueEdit)
    ? builtinInputIssue(readTarget, attachments, queueEdit ? queueEdit.input.reasoningEffort : options.reasoningEffort)
    : null;
  const canRead = !!project && !ssh && composingBuiltin && !!readTarget?.model.tools &&
    (!queueEdit || !queueContextChanged(queueEdit, thread, project));
  const readScope = JSON.stringify([thread.threadId, queueContext(thread, project),
    queueEdit?.id, queueEdit?.settings.modelId ?? modelId, reEdit?.turnSeq]);
  const [grant, setGrant] = useState<{ scope: string; version?: number } | null>(null);
  const allowProjectRead = canRead && grant?.scope === readScope;
  const projectReadVersion = allowProjectRead ? grant.version : undefined;
  const legacyRead = allowProjectRead && projectReadVersion !== PROJECT_READ_VERSION;
  useEffect(() => {
    // Editing or resuming an older queued prompt cannot expand its permission.
    setGrant(canRead && queueEdit?.input.allowProjectRead
      ? { scope: readScope, version: queueEdit.input.projectReadVersion } : null);
  }, [canRead, readScope, queueEdit?.input.allowProjectRead, queueEdit?.input.projectReadVersion]);
  const sharesHistory = useStoreSelector((s) => !!target && sharesHistoryWithNewProvider(
    s.turnsByThread[thread.threadId], target.provider, reEdit?.turnSeq,
  ));
  const effort = options.reasoningEffort ?? "";
  const speed = options.inferenceSpeed ?? "";
  const mode = clampExecutionMode(options.executionMode, project?.maxExecutionMode);
  const queueSettings = useMemo(() => ({
    agentId, modelId: modelId || null, executionMode: mode,
  }), [agentId, modelId, mode]);

  const canMentionWorkspace = Boolean(!ssh && project);
  const mentionHint = composingBuiltin && canMentionWorkspace
    ? t(allowProjectRead ? "ollieMentionRead" : canRead ? "ollieMentionGrant" : "ollieMentionPath")
    : null;
  const activeSlashQuery = useMemo(() => detectLeadingSlash(prompt), [prompt]);
  const activeMention = useMemo(
    () => (canMentionWorkspace && activeSlashQuery === null ? detectTrailingMention(prompt) : null),
    [canMentionWorkspace, activeSlashQuery, prompt]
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

  // Focus composer immediately whenever user opens or re-clicks a draft entry point
  useEffect(() => {
    if (!isDraft || composerFocusSeq <= lastConsumedFocusSeq) return;
    const frame = requestAnimationFrame(() => {
      lastConsumedFocusSeq = Math.max(lastConsumedFocusSeq, composerFocusSeq);
      editorRef.current?.focus("end");
    });
    return () => cancelAnimationFrame(frame);
  }, [composerFocusSeq, isDraft]);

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
    (!builtin || (!!target && !inputIssue)) &&
    !pickingFolder &&
    !unavailable &&
    !submitting &&
    !staging &&
    (!autoReview || reviewAvailable);
  const hasContent = !!prompt.trim() || attachments.length > 0;
  const canSubmit = hasContent && (queueEdit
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
    void storeActions.updateThread({ threadId: thread.threadId, executionMode: clamped });
  };

  const slashItems = useMemo<SlashItem[]>(() => {
    const items: SlashItem[] = builtin ? [] : [
      { cmd: "/plan", desc: t("slashPlanDesc"), run: () => handleModeChange("plan") },
      { cmd: "/supervised", desc: t("slashSupervisedDesc"), run: () => handleModeChange("supervised") },
    ];
    if (!ssh && !builtin) {
      items.push(
        { cmd: "/auto-edit", desc: t("slashAutoEditDesc"), run: () => handleModeChange("accept_edits") },
        { cmd: "/full-access", desc: t("slashFullAccessDesc"), run: () => handleModeChange("auto") }
      );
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
  ]);

  const handleStartNewChat = useCallback(
    () => storeActions.startDraftThread(project?.projectId ?? null),
    [project?.projectId]
  );

  const applyMention = (filePath: string) => {
    if (!activeMention) return;
    const before = prompt.slice(0, activeMention.startIndex);
    const reference = `\`${filePath}\``;
    draft.setPrompt(`${before}${reference} `);
    // A file reference is plain text. Only the separate checkbox grants access.
    setMention({ draft, reference });
    requestAnimationFrame(() => editorRef.current?.focus("end"));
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
      if (mentionFiles.length > 0) {
        if (ev.key === "ArrowDown") {
          ev.preventDefault();
          setSuggestIdx((i) => (i + 1) % mentionFiles.length);
          return true;
        }
        if (ev.key === "ArrowUp") {
          ev.preventDefault();
          setSuggestIdx((i) => (i - 1 + mentionFiles.length) % mentionFiles.length);
          return true;
        }
        if (ev.key === "Enter" || ev.key === "Tab") {
          const chosen = mentionFiles[Math.min(suggestIdx, mentionFiles.length - 1)];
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
      composingBuiltin ? { allowProjectRead, projectReadVersion } : undefined);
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
    let accepted = false;
    try {
      accepted = await storeActions.sendOrQueueMessage({
        threadId: thread.threadId,
        prompt: text ? current.prompt : "",
        agentId,
        modelId: modelId || null,
        ...resolveModelTiers(choices, effort, speed),
        executionMode: mode,
        attachments: attachments.length > 0 ? attachments : undefined,
        autoReview,
        ...(builtin && { allowProjectRead, projectReadVersion }),
        ...(current.reEdit ? { editFromSeq: current.reEdit.turnSeq } : {}),
      });
      if (accepted) {
        setAutoReview(false);
        setGrant(null);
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

  const modeOptions = useMemo(
    () => executionModeOptions(t, project?.maxExecutionMode, { remote: !!ssh, agentId }),
    [project?.maxExecutionMode, ssh, agentId, t]
  );
  const genericStdio = customAgents.some((a) => a.agentId === agentId && a.protocol === "generic-stdio");
  const permissionScope = genericStdio
    ? "modeStdioScope"
    : agentId === "dsh"
      ? "modeDshScope"
      : agentId === "antigravity"
        ? "modeAgyScope"
        : "modeScope";

  const modeIcon =
    mode === "plan" ? (
      <BookOpen size={13.5} />
    ) : mode === "accept_edits" ? (
      <ShieldCheck size={13.5} />
    ) : mode === "auto" ? (
      <ShieldAlert size={13.5} />
    ) : (
      <Shield size={13.5} />
    );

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
              {mentionFiles.length === 0 ? (
                <div className="composer-suggest-empty">
                  {mentionLoading ? t("mentionFilesLoading") : t("mentionFilesEmpty")}
                </div>
              ) : (
                mentionFiles.map((filePath, idx) => {
                  const { base, dir } = splitFilePath(filePath);
                  return (
                    <button
                      key={filePath}
                      type="button"
                      role="option"
                      aria-selected={idx === suggestIdx}
                      className={`composer-suggest-item${idx === suggestIdx ? " is-selected" : ""}`}
                      onMouseDown={(ev) => {
                        ev.preventDefault();
                        applyMention(filePath);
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
        {usingChatgptPlan && (
          <div className="collaboration-note chatgpt-plan-note">
            <strong>{t("chatgptUsingPlan")}</strong>
            {planAccount && <span title={planAccount.label}>{planAccount.label}</span>}
            <ChatgptUsageButton />
          </div>
        )}
        {target && sharesHistory && !queueEdit && (
          <div className="collaboration-note" role="status">
            <ArrowRightLeft size={13} />
            <span>{t("ollieHistory", { provider: providerLabel(target.provider, locale === "zh-CN") })}</span>
          </div>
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
            <Paperclip size={14} />{t("ollieImageScope", { provider: providerLabel(readTarget.provider, locale === "zh-CN") })}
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

        <RichMarkdownInput
          ref={editorRef}
          resetKey={queueEdit ? `queue:${queueEdit.id}` : thread.threadId}
          value={prompt}
          onChange={draft.setPrompt}
          onSubmit={() => void handleSubmit()}
          onBeforeKeyDown={handleBeforeKeyDown}
          onActiveFormatsChange={setActiveFormats}
          onEscape={handleEscape}
          sendShortcut={sendShortcut}
          placeholder={
            queueEdit ? t("queueEditPlaceholder")
              : queue?.paused ? t("queuePausedPlaceholder")
              : reviewing || preparing?.kind === "review" ? t("reviewDraft")
              : queueing ? t("queuePlaceholder")
              : composingBuiltin ? t("olliePlaceholder")
              : t(ssh ? "sshPrompt" : "composerPlaceholder")
          }
        />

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

        {mentionHint && !showMentionMenu && mention?.draft === draft && prompt.includes(mention.reference) && (
          <div className="collaboration-note" role="status"><AtSign size={13} />{mentionHint}</div>
        )}
        {canRead && readTarget && (
          <label className="ollie-project-read">
            <input type="checkbox" checked={allowProjectRead} disabled={!!pending || forking}
              onChange={(event) => setGrant(event.target.checked ? { scope: readScope, version: PROJECT_READ_VERSION } : null)} />
            <span>{t(legacyRead ? "ollieReadLegacy" : "ollieRead")}</span>
            <span className="field-hint">{t(legacyRead ? "ollieReadLegacyScope" : "ollieReadScope", {
              provider: providerLabel(readTarget.provider, locale === "zh-CN"),
            })}</span>
          </label>
        )}
        <div className="composer-toolbar">
          <div className="composer-controls">
            {attachmentPolicy !== "none" && <button
              type="button"
              className={queueEdit ? "btn btn-sm compose-queue-attach" : "icon-btn"}
              title={`${attachmentLabel} (${t("attachmentsLimit")})`}
              aria-label={attachmentLabel}
              disabled={forking || !!pending || attachments.length >= MAX_ATTACHMENTS}
              onClick={() => void fileInput.pickFiles()}
            >
              <Paperclip size={15} />
              {queueEdit && <span>{attachmentLabel}</span>}
            </button>}

            {queueEdit ? (
              <span className="compose-queue-attach-hint">{t(attachmentPolicy === "images" ? "ollieImages" : composingBuiltin ? "ollieTextOnly" : "queueAttachHint")}</span>
            ) : (
              <>
                {(canMentionWorkspace || (!ssh && !composingBuiltin) || reviewer) && (
                  <ComposerPopover
                    label={t("composeTools")}
                    panelClass="compose-tools-menu"
                    buttonClass={`icon-btn${autoReview ? " active" : ""}`}
                    trigger={autoReview ? <ScanSearch size={16} /> : <Plus size={17} />}
                  >
                    {(close) => (
                      <>
                        {canMentionWorkspace && (
                          <button type="button" className="compose-menu-item"
                            title={mentionHint ?? t("mentionButtonHint")}
                            disabled={busy || !!pending}
                            onClick={() => { close(); triggerMentionInsert(); }}>
                            <AtSign size={15} />{t("mentionButtonHint")}
                          </button>
                        )}
                        {!ssh && !composingBuiltin && (
                          <button type="button" className="compose-menu-item"
                            disabled={!!pending || pickingFolder}
                            onClick={() => { close(); void handleFolder(); }}>
                            <FolderClosed size={15} />{t("composeFolder")}
                          </button>
                        )}
                        {reviewer && (
                          <button type="button" className="compose-menu-item"
                            aria-pressed={autoReview}
                            disabled={busy || !!pending || (!autoReview && !reviewAvailable)}
                            title={t(reviewAvailable ? "reviewOnceDetail" : "reviewUnavailable", { agent: reviewerName })}
                            onClick={() => { close(); setAutoReview(v => !v); }}>
                            <ScanSearch size={15} />{t("reviewOnce")} · {reviewerName}
                            {autoReview && <Check size={14} className="compose-check" />}
                          </button>
                        )}
                      </>
                    )}
                  </ComposerPopover>
                )}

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
              </>
            )}
          </div>

          <div className="composer-actions">
            {!queueEdit && (
              <>
                {computerUseEnabled && !ssh && !builtin && (
                  <ComputerScopePill threadId={thread.threadId} />
                )}

                {!isDraft && (
                  <ContextUsageRing
                    thread={thread}
                    models={agentId === thread.activeAgentId && (modelId || null) === thread.activeModelId
                      ? choices.available : null}
                    selectedModelId={choices.current?.id ?? (modelId || null)}
                    onStartNewChat={handleStartNewChat}
                  />
                )}

                {!builtin && <Select
                  className={`compose-permissions mode-${mode}`}
                  size="compact"
                  prefix={modeIcon}
                  value={mode}
                  options={modeOptions}
                  disabled={busy || !!pending}
                  onChange={handleModeChange}
                  ariaLabel={`${t("composePermissions")} · ${formatModeLabel(mode, t)}`}
                  menuMinWidth={296}
                  footer={
                    <div className="compose-permission-scope">
                      {project?.maxExecutionMode &&
                        modeOptions.some((option) => option.locked) && (
                          <strong>
                            <Lock size={12} />
                            {t("modeCappedByProject")} ·{" "}
                            {formatModeLabel(project.maxExecutionMode, t)}
                          </strong>
                        )}
                      {t(permissionScope)}
                    </div>
                  }
                />}
              </>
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
    </div>
  );
});
