import React, { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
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
  Lock,
  Maximize,
  Minimize,
  Paperclip,
  Plus,
  ScanSearch,
  Shield,
  Square,
  X,
} from "lucide-react";
import "./composer.css";
import { Select, type SelectOption } from "./Select";
import { ComposerPopover } from "./ComposerPopover";
import { ConversationConfig, useModelChoices } from "./ConversationConfig";
import { formatSelection, type ComposeFormat } from "../utils/composeFormat";
import { AttachmentList } from "./AttachmentList";
import { MAX_ATTACHMENTS } from "../ipc/attachmentBatch";
import { useComposerAttachments } from "./useComposerAttachments";
import { useI18n } from "../i18n";
import * as cmd from "../ipc/commands";
import { handoffFrom, reviewerFor } from "../ipc/collaboration";
import { composerDrafts } from "../ipc/drafts";
import { pushToast, storeActions, usePendingThreadUpdate, useStoreSelector } from "../ipc/store";
import type { AgentExecutionMode, ProjectRecord, ThreadRecord } from "../ipc/types";
import {
  clampExecutionMode,
  EXECUTION_MODE_ORDER,
  formatModeDescription,
  formatModeLabel,
  getAgentMeta,
  getSelectableAgents,
  isDoctorReady,
  isModeAllowedByCeiling,
  resolveModelTiers,
} from "../utils/agents";

const supportsFieldSizing = globalThis.CSS?.supports("field-sizing", "content");

// Older WebKit builds need a manual measurement. Keep the dock at its
// current height while measuring so the history doesn't temporarily expand
// and clamp the user's scroll position on each keystroke.
function fitDraft(editor: HTMLTextAreaElement) {
  const box = editor.parentElement;
  if (!box) return;
  box.style.minHeight = `${box.offsetHeight}px`;
  editor.style.height = "auto";
  editor.style.height = `${editor.scrollHeight}px`;
  box.style.removeProperty("min-height");
}

const formatActions = [
  { kind: "bold", label: "composeBold", icon: Bold },
  { kind: "italic", label: "composeItalic", icon: Italic },
  { kind: "code", label: "composeCode", icon: Code },
  { kind: "list", label: "composeList", icon: List },
] as const;
const mac = /Mac/.test(navigator.platform);
type EditorSize = "folded" | "normal" | "expanded";

interface ComposerProps {
  thread: ThreadRecord;
  project: ProjectRecord | undefined;
  isTurnRunning: boolean;
}

export const Composer: React.FC<ComposerProps> = React.memo(({ thread, project, isTurnRunning }) => {
  const { t } = useI18n();
  const sendShortcut = useStoreSelector((s) => s.settings.sendShortcut);
  const agentOverrides = useStoreSelector((s) => s.settings.agentOverrides);
  const doctorItems = useStoreSelector((s) => s.doctorItems);
  const doctorLoading = useStoreSelector((s) => s.doctorLoading);
  const customAgents = useStoreSelector((s) => s.customAgents);
  const preparing = useStoreSelector((s) => s.preparingThreads[thread.threadId]);
  const forking = useStoreSelector((s) => !!s.forkingThreads[thread.threadId]);
  const lastAgent = useStoreSelector((s) => s.turnsByThread[thread.threadId]?.at(-1)?.agentId);
  const reviewSeq = useStoreSelector((s) => s.turnsByThread[thread.threadId]?.at(-1)?.reviewOfSeq);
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
  const fileInput = useComposerAttachments(draft, busy || pickingFolder);
  const restoreSize = useRef<EditorSize>("normal");
  const folded = size === "folded" && !busy;
  const expanded = size === "expanded";
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const doctorRequestedRef = useRef(false);

  // A thread can be reopened while the previous composer is still saving.
  const pendingChoice = usePendingThreadUpdate(thread.threadId);
  const options = pendingChoice ? { ...thread, ...pendingChoice } : thread;
  const agentId = options.activeAgentId;
  const modelId = options.activeModelId ?? "";
  const effort = options.reasoningEffort ?? "";
  const speed = options.inferenceSpeed ?? "";
  const mode = clampExecutionMode(options.executionMode, project?.maxExecutionMode);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (supportsFieldSizing || !el || folded) return;
    if (expanded || !prompt) el.style.removeProperty("height");
    else fitDraft(el);
  }, [prompt, expanded, folded]);

  // WebKit retains a pixel offset when text rewraps. Keep the end visible
  // when resizing a long draft, unless the user scrolled away from it.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el?.parentElement) return;
    let atEnd = true;
    const rememberScroll = () => {
      if (el.clientHeight) atEnd = el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
    };
    let width = 0;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || !entry.contentRect.width || el.hidden) return;
      if (!supportsFieldSizing && width !== entry.contentRect.width &&
          el.value && !el.parentElement?.classList.contains("is-expanded")) {
        fitDraft(el);
      }
      width = entry.contentRect.width;
      if (atEnd && el.selectionEnd === el.value.length) el.scrollTop = el.scrollHeight;
    });
    el.addEventListener("scroll", rememberScroll);
    observer.observe(el, { box: "border-box" });
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", rememberScroll);
    };
  }, []);

  function resizeEditor(next: EditorSize) {
    if (next === "folded") restoreSize.current = size;
    setSize(next);
    if (next !== "folded") requestAnimationFrame(() => textareaRef.current?.focus());
  }

  function editPrompt(text: string, start: number, end = start) {
    if (folded) setSize(restoreSize.current);
    draft.setPrompt(text);
    requestAnimationFrame(() => {
      const editor = textareaRef.current;
      if (!editor || editor.value !== text) return;
      editor.focus();
      editor.setSelectionRange(start, end);
    });
  }

  function handleFormat(kind: ComposeFormat) {
    const editor = textareaRef.current;
    if (!editor) return;
    const result = formatSelection(prompt, editor.selectionStart, editor.selectionEnd, kind);
    editPrompt(result.text, result.start, result.end);
  }

  async function handleFolder() {
    const editor = textareaRef.current;
    if (!editor || pickingFolder) return;
    const { selectionStart: start, selectionEnd: end } = editor;
    setPickingFolder(true);
    try {
      const path = await cmd.pickDirectory(thread.worktreePath ?? project?.repoRootPath);
      if (!path || editor !== textareaRef.current || draft.read() !== snapshot) return;
      // A visible path reference only. Never stage a whole directory.
      const reference = formatSelection(path, 0, path.length, "code").text + " ";
      editPrompt(prompt.slice(0, start) + reference + prompt.slice(end), start + reference.length);
    } catch (err) {
      pushToast(String(err), "error");
    } finally {
      setPickingFolder(false);
    }
  }

  // Ensure doctor has run at least once
  useEffect(() => {
    if (doctorItems.length === 0 && !doctorLoading && !doctorRequestedRef.current) {
      doctorRequestedRef.current = true;
      void storeActions.runDoctor();
    }
  }, [doctorItems.length, doctorLoading]);

  const doctorReady = isDoctorReady(doctorItems);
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
  const reviewer = reviewerFor(agentId);
  const reviewAvailable =
    !!reviewer && selectableAgents.some((a) => a.id === reviewer && a.unavailableReason === null);
  const reviewerName = reviewer ? getAgentMeta(reviewer).name : "";
  const previousAgent = useStoreSelector((s) => handoffFrom(s.turnsByThread[thread.threadId], agentId));
  const handoff = previousAgent && !busy;
  const canSubmit =
    !pickingFolder &&
    !unavailable &&
    !submitting &&
    !staging &&
    (!autoReview || reviewAvailable) &&
    (!!prompt.trim() || attachments.length > 0);

  // Consent to a second call is specific to this author and this send.
  useEffect(() => setAutoReview(false), [agentId]);

  const choices = useModelChoices(agentId, modelId);
  const selected = useMemo(() => ({ agentId, modelId, effort, speed }), [agentId, modelId, effort, speed]);

  const handleModeChange = (nextMode: AgentExecutionMode) => {
    const clamped = clampExecutionMode(nextMode, project?.maxExecutionMode);
    void storeActions.updateThread({ threadId: thread.threadId, executionMode: clamped });
  };

  const handleSubmit = async () => {
    const text = prompt.trim();
    if (!text && attachments.length === 0) return;
    if (unavailable && !isTurnRunning) {
      pushToast(t("savedAgentMissingHint"), "warn");
      return;
    }
    if (submitting || preparing || forking || reviewing || staging || pickingFolder) return;
    if (!isTurnRunning && !canSubmit) return;
    if (isTurnRunning && !text) return;
    const finish = draft.begin(snapshot, isTurnRunning ? "steer" : "send");
    if (!finish) return;
    let accepted = false;
    try {
      if (isTurnRunning) {
        accepted = await storeActions.steerTurn(thread.threadId, text);
      } else {
        accepted = await storeActions.sendMessage({
          threadId: thread.threadId,
          prompt: text ? prompt : "",
          agentId,
          modelId: modelId || null,
          ...resolveModelTiers(choices, effort, speed),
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

  const handleKeyDown = (ev: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (ev.nativeEvent.isComposing || ev.keyCode === 229) return;
    if (ev.key === "Escape" && expanded) {
      ev.preventDefault();
      resizeEditor("normal");
      return;
    }
    const isMod = ev.metaKey || ev.ctrlKey;
    if (sendShortcut === "enter") {
      if (ev.key === "Enter" && !ev.shiftKey && !isMod) {
        ev.preventDefault();
        void handleSubmit();
      }
    } else {
      if (ev.key === "Enter" && isMod) {
        ev.preventDefault();
        void handleSubmit();
      }
    }
  };

  const modeOptions = useMemo<SelectOption<AgentExecutionMode>[]>(
    () =>
      EXECUTION_MODE_ORDER.map((m) => {
        const allowed = isModeAllowedByCeiling(m, project?.maxExecutionMode);
        return {
          value: m,
          label: formatModeLabel(m, t),
          description: formatModeDescription(m, t),
          disabled: !allowed,
          locked: !allowed,
        };
      }),
    [project?.maxExecutionMode, t]
  );

  return (
    <div className="composer-dock">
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
        {mode !== "supervised" && (
          <div className="compose-mode-note" title={formatModeDescription(mode, t)}>
            <Shield size={12} />
            {formatModeLabel(mode, t)}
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

        <textarea
          ref={textareaRef}
          className="composer-textarea"
          rows={1}
          hidden={folded}
          value={prompt}
          onChange={(e) => draft.setPrompt(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={
            reviewing || preparing?.kind === "review"
              ? t("reviewDraft")
              : isTurnRunning
                ? t("composerSteerPlaceholder")
                : t("composerPlaceholder")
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
            <ComposerPopover
              label={t("composeTools")}
              title={`${t("composeTools")} · ${formatModeLabel(mode, t)}`}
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
                  <div className="compose-permissions">
                    <div className="field-label">
                      {t("composePermissions")}
                      {project?.maxExecutionMode && (
                        <span
                          title={`${t("modeCappedByProject")} · ${formatModeLabel(project.maxExecutionMode, t)}`}
                        >
                          <Lock size={12} />
                        </span>
                      )}
                    </div>
                    <Select
                      prefix={<Shield size={13} />}
                      value={mode}
                      options={modeOptions}
                      onChange={handleModeChange}
                      ariaLabel={t("composePermissions")}
                      menuMinWidth={250}
                    />
                  </div>
                </>
              )}
            </ComposerPopover>

            <ComposerPopover
              label={t("composeFormat")}
              panelClass="compose-format-menu"
              trigger={<span className="compose-aa">Aa</span>}
            >
              {(close) => (
                <>
                  {formatActions.map(({ kind, label, icon: Icon }) => (
                    <button
                      key={kind}
                      type="button"
                      className="compose-menu-item"
                      onClick={() => {
                        close();
                        handleFormat(kind);
                      }}
                    >
                      <Icon size={15} /> {t(label)}
                    </button>
                  ))}
                </>
              )}
            </ComposerPopover>

            <button
              type="button"
              className="icon-btn"
              title={t("composeFolder")}
              aria-label={t("composeFolder")}
              disabled={!!pending || pickingFolder}
              onClick={() => void handleFolder()}
            >
              <FolderClosed size={15} strokeWidth={2.3} />
            </button>

            <ConversationConfig
              threadId={thread.threadId}
              value={selected}
              choices={choices}
              agents={selectableAgents}
              disabled={busy || submitting}
            />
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
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!prompt.trim() || submitting}
                    onClick={() => void handleSubmit()}
                  >
                    <Compass size={13} />
                    <span>{t("steer")}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => void storeActions.cancelTurn(thread.threadId)}
                >
                  <Square size={12} fill="currentColor" />
                  <span>{t("stop")}</span>
                </button>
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
