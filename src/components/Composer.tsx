import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  AlertTriangle,
  ArrowRightLeft,
  Bold,
  Check,
  ChevronDown,
  ChevronUp,
  Code,
  Compass,
  FolderClosed,
  Italic,
  List,
  ListOrdered,
  Lock,
  Maximize,
  Minimize,
  Paperclip,
  Plus,
  Quote,
  ScanSearch,
  Server,
  Shield,
  ShieldAlert,
  Square,
  SquareCode,
  X,
} from "lucide-react";
import "./composer.css";
import { Select } from "./Select";
import { ComposerPopover } from "./ComposerPopover";
import { ConversationConfig, useModelChoices } from "./ConversationConfig";
import {
  EMPTY_ACTIVE_FORMATS,
  RichMarkdownInput,
  type ActiveFormats,
  type RichFormatAction,
  type RichMarkdownInputHandle,
} from "./RichMarkdownInput";
import { AttachmentList } from "./AttachmentList";
import { MAX_ATTACHMENTS } from "../ipc/attachmentBatch";
import { useComposerAttachments } from "./useComposerAttachments";
import { SshOffline, useSshOnline } from "./SshStatus";
import { sshLabel } from "../ipc/ssh";
import { useI18n } from "../i18n";
import * as cmd from "../ipc/commands";
import { handoffFrom, reviewerFor } from "../ipc/collaboration";
import { composerDrafts } from "../ipc/drafts";
import {
  isDraftThreadId,
  pushToast,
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
  getSelectableAgents,
  isDoctorReady,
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
type EditorSize = "folded" | "normal" | "expanded";

interface ComposerProps {
  thread: ThreadRecord;
  project: ProjectRecord | undefined;
  isTurnRunning: boolean;
}

export const Composer: React.FC<ComposerProps> = React.memo(({ thread, project, isTurnRunning }) => {
  const { t } = useI18n();
  const ssh = project?.ssh;
  const online = useSshOnline(ssh);
  const sendShortcut = useStoreSelector((s) => s.settings.sendShortcut);
  const agentOverrides = useStoreSelector((s) => s.settings.agentOverrides);
  const doctorItems = useStoreSelector((s) => s.doctorItems);
  const doctorLoading = useStoreSelector((s) => s.doctorLoading);
  const customAgents = useStoreSelector((s) => s.customAgents);
  const preparing = useStoreSelector((s) => s.preparingThreads[thread.threadId]);
  const forking = useStoreSelector((s) => !!s.forkingThreads[thread.threadId]);
  const lastAgent = useStoreSelector((s) => s.turnsByThread[thread.threadId]?.at(-1)?.agentId);
  const reviewSeq = useStoreSelector((s) => s.turnsByThread[thread.threadId]?.at(-1)?.reviewOfSeq);
  const composerFocusSeq = useStoreSelector((s) => s.composerFocusSeq);
  const isDraft = isDraftThreadId(thread.threadId);
  const busy = !!preparing || isTurnRunning || forking;
  const reviewing = isTurnRunning && reviewSeq != null;

  const draft = useMemo(() => composerDrafts.forThread(thread.threadId), [thread.threadId]);
  const snapshot = useSyncExternalStore(draft.subscribe, draft.read);
  const { prompt, attachments, pending } = snapshot;
  const staging = pending?.kind === "stage";
  const submitting = !!pending && !staging;
  const [autoReview, setAutoReview] = useState(false);
  const [size, setSize] = useState<EditorSize>("normal");
  const [pickingFolder, setPickingFolder] = useState(false);
  const [activeFormats, setActiveFormats] = useState<ActiveFormats>(EMPTY_ACTIVE_FORMATS);
  const fileInput = useComposerAttachments(draft, busy || pickingFolder, !!ssh);
  const restoreSize = useRef<EditorSize>("normal");
  const folded = size === "folded" && !busy;
  const expanded = size === "expanded";
  const editorRef = useRef<RichMarkdownInputHandle | null>(null);
  const doctorRequestedRef = useRef(false);

  // A thread can be reopened while the previous composer is still saving.
  const pendingChoice = usePendingThreadUpdate(thread.threadId);
  const options = pendingChoice ? { ...thread, ...pendingChoice } : thread;
  const agentId = options.activeAgentId;
  const modelId = options.activeModelId ?? "";
  const effort = options.reasoningEffort ?? "";
  const speed = options.inferenceSpeed ?? "";
  const mode = clampExecutionMode(options.executionMode, project?.maxExecutionMode);

  function resizeEditor(next: EditorSize) {
    if (next === "folded") restoreSize.current = size;
    setSize(next);
    if (next !== "folded") requestAnimationFrame(() => editorRef.current?.focus("preserve"));
  }

  function handleFormat(kind: RichFormatAction) {
    if (folded) {
      setSize(restoreSize.current);
      requestAnimationFrame(() => editorRef.current?.toggleFormat(kind));
      return;
    }
    editorRef.current?.toggleFormat(kind);
  }

  async function handleFolder() {
    const editor = editorRef.current;
    if (ssh || !editor || pickingFolder) return;
    setPickingFolder(true);
    try {
      const path = await cmd.pickDirectory(thread.worktreePath ?? project?.repoRootPath);
      if (!path || editor !== editorRef.current || draft.read() !== snapshot) return;
      // A visible path reference only. Never stage a whole directory.
      if (folded) {
        setSize(restoreSize.current);
        requestAnimationFrame(() => editorRef.current?.insertInlineCode(path, true));
      } else {
        editor.insertInlineCode(path, true);
      }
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
    setSize((cur) => (cur === "folded" ? restoreSize.current : cur));
    const frame = requestAnimationFrame(() => {
      lastConsumedFocusSeq = Math.max(lastConsumedFocusSeq, composerFocusSeq);
      editorRef.current?.focus("end");
    });
    return () => cancelAnimationFrame(frame);
  }, [composerFocusSeq, isDraft]);

  const doctorReady = !ssh && isDoctorReady(doctorItems);
  const selectableAgents = useMemo(
    () =>
      getSelectableAgents({
        doctorItems,
        settings: { agentOverrides },
        customAgents,
        currentAgentId: agentId,
      }),
    [doctorItems, agentOverrides, customAgents, agentId]
  );

  const noInstalledAgents = useMemo(
    () => doctorReady && selectableAgents.every((a) => a.unavailableReason !== null),
    [doctorReady, selectableAgents]
  );
  const unavailable =
    doctorReady &&
    !selectableAgents.some((agent) => agent.id === agentId && agent.unavailableReason === null);
  const reviewer = ssh ? null : reviewerFor(agentId);
  const reviewAvailable =
    !!reviewer && selectableAgents.some((a) => a.id === reviewer && a.unavailableReason === null);
  const reviewerName = reviewer ? getAgentMeta(reviewer).name : "";
  const previousAgent = useStoreSelector((s) => handoffFrom(s.turnsByThread[thread.threadId], agentId));
  const handoff = previousAgent && !busy;
  const readyToSend =
    online &&
    (!ssh || !attachments.length) &&
    !pickingFolder &&
    !unavailable &&
    !submitting &&
    !staging &&
    (!autoReview || reviewAvailable);
  const canSubmit = readyToSend && (!!prompt.trim() || attachments.length > 0);

  // Consent to a second call is specific to this author and this send.
  useEffect(() => setAutoReview(false), [agentId]);

  const choices = useModelChoices(agentId, modelId);
  const selected = useMemo(() => ({ agentId, modelId, effort, speed }), [agentId, modelId, effort, speed]);

  const handleModeChange = (nextMode: AgentExecutionMode) => {
    if (nextMode === mode) return;
    const clamped = clampExecutionMode(nextMode, project?.maxExecutionMode);
    void storeActions.updateThread({ threadId: thread.threadId, executionMode: clamped });
  };

  const handleSubmit = async () => {
    if (!online || (ssh && isTurnRunning)) return;
    // Input may have updated the draft before React commits the new props.
    // Only submit the text visible in this editor with the same attachments.
    const current = draft.read();
    if (current.attachments !== attachments || current.prompt !== editorRef.current?.getMarkdown()) return;
    const text = current.prompt.trim();
    if (!text && attachments.length === 0) return;
    if (unavailable && !isTurnRunning) {
      pushToast(t("savedAgentMissingHint"), "warn");
      return;
    }
    if (submitting || preparing || forking || reviewing || staging || pickingFolder) return;
    if (!isTurnRunning && !readyToSend) return;
    if (isTurnRunning && !text) return;
    const finish = draft.begin(current, isTurnRunning ? "steer" : "send");
    if (!finish) return;
    let accepted = false;
    try {
      if (isTurnRunning) {
        accepted = await storeActions.steerTurn(thread.threadId, text);
      } else {
        accepted = await storeActions.sendMessage({
          threadId: thread.threadId,
          prompt: text ? current.prompt : "",
          agentId,
          modelId: modelId || null,
          ...(ssh ? { reasoningEffort: null, inferenceSpeed: null } : resolveModelTiers(choices, effort, speed)),
          executionMode: mode,
          attachments: attachments.length > 0 ? attachments : undefined,
          autoReview,
        });
        if (accepted) setAutoReview(false);
      }
    } finally {
      finish(accepted);
    }
  };

  const handleEscape = () => {
    if (expanded) resizeEditor("normal");
  };

  const modeOptions = useMemo(
    () => executionModeOptions(t, project?.maxExecutionMode, { remote: !!ssh, agentId }),
    [project?.maxExecutionMode, ssh, agentId, t]
  );
  const genericStdio = customAgents.some((a) => a.agentId === agentId && a.protocol === "generic-stdio");
  const permissionScope = genericStdio ? "modeStdioScope"
    : agentId === "dsh" ? "modeDshScope"
    : agentId === "antigravity" ? "modeAgyScope"
    : "modeScope";

  return (
    <div className="composer-dock">
      {project && !online && <SshOffline projectId={project.projectId} />}
      <div
        ref={fileInput.box}
        onPaste={fileInput.onPaste}
        className={`composer-box${expanded ? " is-expanded" : ""}${folded ? " is-folded" : ""}`}
      >
        {handoff && (
          <div className="collaboration-note" role="status">
            <ArrowRightLeft size={13} />
            {t("handoffPending", {
              from: getAgentMeta(previousAgent, customAgents).name,
              to: getAgentMeta(agentId, customAgents).name,
            })}
          </div>
        )}
        {folded ? (
          (prompt || attachments.length > 0) && (
            <button type="button" className="compose-summary" onClick={() => resizeEditor(restoreSize.current)}>
              <span>{prompt.trimStart().slice(0, 160) || t("composeExpand")}</span>
              {attachments.length > 0 && (
                <strong><Paperclip size={13} />{t("attachmentCount", { count: attachments.length })}</strong>
              )}
            </button>
          )
        ) : (
          <AttachmentList
            files={attachments}
            agentId={agentId}
            onRemove={!busy && !pending ? draft.remove : undefined}
          />
        )}

        <RichMarkdownInput
          ref={editorRef}
          resetKey={thread.threadId}
          hidden={folded}
          value={prompt}
          onChange={draft.setPrompt}
          onSubmit={() => void handleSubmit()}
          onActiveFormatsChange={setActiveFormats}
          onEscape={handleEscape}
          sendShortcut={sendShortcut}
          placeholder={
            reviewing || preparing?.kind === "review"
              ? t("reviewDraft")
              : isTurnRunning
                ? t(ssh ? "sshNext" : "composerSteerPlaceholder")
                : t(ssh ? "sshPrompt" : "composerPlaceholder")
          }
        />

        {autoReview && !busy && (
          <div role="status" className="collaboration-note">
            <ScanSearch size={14} />
            <span>
              <strong>
                {t(reviewAvailable ? "reviewOnceDetail" : "reviewUnavailable", { agent: reviewerName })}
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
        <div className="composer-toolbar">
          <div className="composer-controls">
            {!ssh && <ComposerPopover
              label={t("composeTools")}
              panelClass="compose-tools-menu"
              disabled={busy || !!pending}
              trigger={<Plus size={19} strokeWidth={1.9} />}
            >
              {(close) => (
                <>
                  <button
                    type="button"
                    className="compose-menu-item"
                    title={t("attachmentsLimit")}
                    disabled={attachments.length >= MAX_ATTACHMENTS}
                    onClick={() => {
                      close();
                      void fileInput.pickFiles();
                    }}
                  >
                    <Paperclip size={15} /> {t("attachFiles")}
                  </button>
                  {reviewer && (
                    <button
                      type="button"
                      className="compose-menu-item"
                      aria-pressed={autoReview}
                      disabled={!autoReview && !reviewAvailable}
                      title={t(reviewAvailable ? "reviewOnceDetail" : "reviewUnavailable", {
                        agent: reviewerName,
                      })}
                      onClick={() => {
                        setAutoReview(!autoReview);
                        close();
                      }}
                    >
                      <ScanSearch size={15} /> {t("reviewOnce")}
                      {autoReview && <Check size={14} className="compose-check" />}
                    </button>
                  )}
                </>
              )}
            </ComposerPopover>}

            <ComposerPopover
              label={t("composeFormat")}
              panelClass="compose-format-menu"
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

            {!ssh && <button
              type="button"
              className="icon-btn"
              title={t("composeFolder")}
              aria-label={t("composeFolder")}
              disabled={!!pending || pickingFolder}
              onClick={() => void handleFolder()}
            >
              <FolderClosed size={15} strokeWidth={2.3} />
            </button>}

            {ssh ? (
              <span className={online ? "ssh-tag" : "ssh-tag offline"} title={ssh.address}>
                <Server size={13} /><bdi>Codex · {sshLabel(ssh.target)}</bdi>
              </span>
            ) : <ConversationConfig
              threadId={thread.threadId}
              value={selected}
              choices={choices}
              agents={selectableAgents}
              disabled={busy || submitting}
            />}
            {noInstalledAgents && (
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => storeActions.setActiveTab("agents")}
                title={t("noInstalledAgentsHint")}
              >
                <AlertTriangle size={12} /> {t("openAgentsManager")}
              </button>
            )}
          </div>
          <div className="composer-actions">
            <Select
              className={`compose-permissions mode-${mode}`}
              size="compact"
              prefix={mode === "auto" ? <ShieldAlert size={14} /> : <Shield size={14} />}
              value={mode}
              options={modeOptions}
              disabled={busy || !!pending}
              onChange={handleModeChange}
              ariaLabel={`${t("composePermissions")} · ${formatModeLabel(mode, t)}`}
              menuMinWidth={296}
              footer={
                <div className="compose-permission-scope">
                  {project?.maxExecutionMode && modeOptions.some((option) => option.locked) && (
                    <strong>
                      <Lock size={12} />
                      {t("modeCappedByProject")} · {formatModeLabel(project.maxExecutionMode, t)}
                    </strong>
                  )}
                  {t(permissionScope)}
                </div>
              }
            />
            {!busy && !staging && (
              <>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm compose-fold"
                  aria-expanded={!folded}
                  aria-label={t(folded ? "composeExpand" : "collapse")}
                  onClick={() => resizeEditor(folded ? restoreSize.current : "folded")}
                >
                  <span>{t(folded ? "composeExpand" : "collapse")}</span>
                  {folded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={t(expanded ? "composeRestore" : "composeMaximize")}
                  title={t(expanded ? "composeRestore" : "composeMaximize")}
                  onClick={() => resizeEditor(expanded ? "normal" : "expanded")}
                >
                  {expanded ? <Minimize size={18} /> : <Maximize size={18} />}
                </button>
              </>
            )}
            {forking || (staging && !busy) ? (
              <span role="status" className="badge badge-neutral">
                {t(forking ? "forking" : "stagingFiles")}
              </span>
            ) : busy ? (
              <>
                {preparing?.kind === "review" ? (
                  <span role="status" className="badge badge-info">
                    {t("reviewQueued", {
                      agent: getAgentMeta(preparing.agentId).name,
                      seq: preparing.turnSeq,
                    })}
                  </span>
                ) : reviewing && lastAgent ? (
                  <span role="status" className="badge badge-info">
                    {t("reviewing", { agent: getAgentMeta(lastAgent).name, seq: reviewSeq })}
                  </span>
                ) : preparing && !isTurnRunning ? (
                  <span role="status" className="badge badge-neutral">
                    {t("preparingTurn")}
                  </span>
                ) : !ssh ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!prompt.trim() || submitting}
                    onClick={() => void handleSubmit()}
                  >
                    <Compass size={13} />
                    <span>{t("steer")}</span>
                  </button>
                ) : null}
                {!isDraft && (
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => void storeActions.cancelTurn(thread.threadId)}
                  >
                    <Square size={12} fill="currentColor" />
                    <span>{t("stop")}</span>
                  </button>
                )}
              </>
            ) : (
              <div className="btn-split-group compose-send">
                <button
                  type="button"
                  className="btn btn-primary btn-split-main compose-send-main"
                  disabled={!canSubmit}
                  title={
                    unavailable
                      ? t("savedAgentMissingHint")
                      : t(sendShortcut === "enter" ? "shortcutEnter" : "shortcutModEnter")
                  }
                  aria-label={t("send")}
                  onClick={() => void handleSubmit()}
                >
                  <span>{t("send")}</span>
                  <kbd>{sendShortcut === "enter" ? "Enter" : mac ? "⌘ Enter" : "Ctrl+Enter"}</kbd>
                </button>
                <ComposerPopover
                  buttonClass="btn btn-split-caret compose-send-toggle"
                  label={t("sendShortcut")}
                  trigger={<ChevronDown size={15} className="compose-chevron" />}
                  alignRight
                  panelClass="compose-shortcuts"
                >
                  {(close) => (
                    <>
                      {(["enter", "mod_enter"] as const).map((key) => (
                        <button
                          type="button"
                          key={key}
                          className="compose-menu-item"
                          aria-pressed={sendShortcut === key}
                          onClick={() => {
                            close();
                            if (sendShortcut !== key)
                              void storeActions.updateSettings({ sendShortcut: key });
                          }}
                        >
                          {t(key === "enter" ? "shortcutEnter" : "shortcutModEnter")}
                          {sendShortcut === key && <Check size={14} className="compose-check" />}
                        </button>
                      ))}
                    </>
                  )}
                </ComposerPopover>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
