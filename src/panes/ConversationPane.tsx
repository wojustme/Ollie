import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { convertFileSrc } from "@tauri-apps/api/core";
import { ErrorBoundary } from "../components/ErrorBoundary";
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Pencil,
  Terminal,
  Search,
  Globe,
  Cpu,
  Wrench,
  Check,
  Square,
  Copy,
  Loader2,
  GitFork,
  RotateCcw,
  RotateCw,
  FileDiff,
  ScanSearch,
  Compass,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  MessageSquare,
  Sparkles,
  Server,
  Plus,
  FolderPlus,
  Users,
  ShieldAlert,
  HelpCircle,
  ExternalLink,
  X,
  XCircle,
  MinusCircle,
  PauseCircle,
  ZoomIn,
} from "lucide-react";
import {
  formatTokenMetric,
  formatTurnDuration,
  formatTurnTimestamp,
  formatTurnUsageTooltip,
  useI18n,
} from "../i18n";
import * as cmd from "../ipc/commands";
import { extractScreenshotPath, getScreenshotFileName } from "../ipc/computer";
import { getState, pushToast, storeActions, subscribeForgetThreads, usePendingThreadUpdate, useStoreSelector, useThreadTurns } from "../ipc/store";
import { composerDrafts } from "../ipc/drafts";
import { builtinModelName, composerProjectGrant, findBuiltinModel, isBuiltinAgent, isBuiltinContextFull, limitedChatgptVersion } from "../ipc/builtin";
import { hasInterruptedSteps } from "../ipc/ollieUsage";
import { ChatgptUsageButton } from "../components/ChatgptUsageButton";
import { historyActions, isThreadRunning, reviewerForTurn, shouldShowContextTag } from "../ipc/collaboration";
import {
  clampExecutionMode,
  formatEffortLabel,
  getAgentMeta,
  isAgentEnabled,
  isAgentInstalled,
  resolveTurnHeaderMeta,
} from "../utils/agents";
import { extractFileRefFromSummary, joinWorkspacePath } from "../utils/filePaths";
import {
  resolveEffectiveToolCallStatus,
  toolDisplayName,
} from "../utils/toolSummary";
import type {
  AgentDoctorItem,
  AgentExecutionMode,
  AgentModelDescriptor,
  AgentOverrideConfig,
  CustomAgentConfig,
  ThreadRecord,
  ToolCallKind,
  ToolCallRecord,
  TurnRecord,
} from "../ipc/types";
import { AgentBadge, AgentIcon } from "../components/AgentBadge";
import { AttachmentList } from "../components/AttachmentList";
import { MarkdownView, type MarkdownFileClick } from "../components/MarkdownView";
import { PendingRequests } from "../components/PendingRequests";
import { TurnList } from "../components/TurnList";
import { CopyTurnId } from "../components/ConversationIds";
import { TurnTimeline } from "../components/TurnTimeline";
import { resolveTurnHeaderStatus, turnWaitLabel, turnWaitState } from "../utils/turnTimeline";
import { Composer } from "../components/Composer";
import { OllieTurnControls } from "../components/OllieTurnControls";
import { QuickStartCards } from "../components/QuickStartCards";
import { ComputerPipPreview } from "../components/ComputerPipPreview";
import { useProjectAgents } from "../components/useProjectAgents";
import { useSshOnline } from "../components/SshStatus";
import type { PrototypeSummary } from "../ipc/generated";
import { prototypeAutoAvailable } from "../ipc/ollieTools";
import { PrototypeCard, draftPrototype } from "../prototypes/PrototypeCard";
import { prototypePrompt, prototypesForTurn, selectionInPrompt } from "../prototypes/model";
import { PrototypeCanvas } from "../prototypes/PrototypeCanvas";
import { usePrototypes } from "../prototypes/usePrototypes";
import {
  consumePendingPrototypeCanvasOpen,
  forgetPrototypeCanvasStatus,
  publishPrototypeCanvasStatus,
  subscribePrototypeCanvasToggle,
} from "../prototypes/canvasBridge";

subscribeForgetThreads((ids) => {
  for (const id of ids) forgetPrototypeCanvasStatus(id);
});

const TrajectoryView = lazy(() => import("./trajectory/TrajectoryView"));

function toolKindIcon(kind: ToolCallKind) {
  switch (kind) {
    case "read":
      return <FileText size={13} />;
    case "edit":
      return <Pencil size={13} />;
    case "shell":
      return <Terminal size={13} />;
    case "search":
      return <Search size={13} />;
    case "web":
      return <Globe size={13} />;
    case "mcp":
      return <Cpu size={13} />;
    default:
      return <Wrench size={13} />;
  }
}

const MAX_TOOL_SCREENSHOT_CACHE = 32;
const toolScreenshotCache = new Map<string, string>();

function cacheToolScreenshot(path: string, url: string) {
  toolScreenshotCache.delete(path);
  toolScreenshotCache.set(path, url);
  while (toolScreenshotCache.size > MAX_TOOL_SCREENSHOT_CACHE) {
    const oldest = toolScreenshotCache.keys().next().value;
    if (oldest !== undefined) toolScreenshotCache.delete(oldest);
    else break;
  }
}

function useToolScreenshotSrc(screenshotPath: string | null): {
  src: string | null;
  failed: boolean;
  markFailed: () => void;
} {
  const [previewSrc, setPreviewSrc] = useState<string | null>(() =>
    screenshotPath ? toolScreenshotCache.get(screenshotPath) ?? null : null
  );
  const [usedAssetFallback, setUsedAssetFallback] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    setUsedAssetFallback(false);
    if (!screenshotPath) {
      setPreviewSrc(null);
      return;
    }
    const cached = toolScreenshotCache.get(screenshotPath);
    if (cached) {
      setPreviewSrc(cached);
      return;
    }

    let live = true;
    setPreviewSrc(null);
    void cmd
      .readAttachmentDataUrl(screenshotPath)
      .then((url) => {
        if (!live) return;
        if (url) {
          cacheToolScreenshot(screenshotPath, url);
          setPreviewSrc(url);
          return;
        }
        if (cmd.isTauriRuntime()) {
          try {
            setUsedAssetFallback(true);
            setPreviewSrc(convertFileSrc(screenshotPath));
            return;
          } catch {
            // fall through to unavailable state
          }
        }
        setPreviewSrc(null);
        setFailed(true);
      })
      .catch(() => {
        if (!live) return;
        if (cmd.isTauriRuntime()) {
          try {
            setUsedAssetFallback(true);
            setPreviewSrc(convertFileSrc(screenshotPath));
            return;
          } catch {
            // fall through to unavailable state
          }
        }
        setPreviewSrc(null);
        setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [screenshotPath]);

  const markFailed = useCallback(() => {
    if (screenshotPath && !usedAssetFallback && cmd.isTauriRuntime()) {
      try {
        setUsedAssetFallback(true);
        setPreviewSrc(convertFileSrc(screenshotPath));
        return;
      } catch {
        // fall through to unavailable state
      }
    }
    setFailed(true);
  }, [screenshotPath, usedAssetFallback]);

  return { src: previewSrc, failed, markFailed };
}

const ToolScreenshotLightbox: React.FC<{
  path: string;
  src: string | null;
  failed: boolean;
  onImageError: () => void;
  onClose: () => void;
}> = ({ path, src, failed, onImageError, onClose }) => {
  const { t } = useI18n();
  const fileName = getScreenshotFileName(path);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  return createPortal(
    <div
      className="lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={fileName}
      onMouseDown={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <div className="lightbox-frame">
        <div className="lightbox-header">
          <div className="lightbox-title">
            <span className="attachment-name">{fileName}</span>
            <span className="mono lightbox-size" title={path}>
              {path}
            </span>
          </div>
          <div className="lightbox-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                void cmd.revealInFileManager(path).catch((err) => {
                  pushToast(String(err), "error");
                });
              }}
            >
              <FolderOpen size={13} />
              <span>{t("lightboxReveal")}</span>
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label={t("lightboxClose")}
              onClick={onClose}
            >
              <X size={16} />
            </button>
          </div>
        </div>
        <div className="lightbox-stage">
          {src && !failed ? (
            <img
              src={src}
              alt={fileName}
              className="lightbox-image"
              onError={onImageError}
            />
          ) : (
            <div className="tool-screenshot-fallback">
              <ImageIcon size={24} />
              <span>{t("toolScreenshotUnavailable")}</span>
              <span className="mono">{path}</span>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};

const ToolCallDetails: React.FC<{
  call: ToolCallRecord;
  screenshotPath: string | null;
  screenshotSrc: string | null;
  screenshotFailed: boolean;
  onScreenshotError: () => void;
  onOpenScreenshot: () => void;
}> = ({
  call,
  screenshotPath,
  screenshotSrc,
  screenshotFailed,
  onScreenshotError,
  onOpenScreenshot,
}) => {
  const { t } = useI18n();
  const activity = call.name === "subAgentActivity";
  const hasInput = !!call.inputSummary.trim();
  const hasOutput = !!call.outputPreview.trim();
  const hint = call.status === "running" ? t("toolWaiting")
    : !hasInput ? t("toolNoDetails")
    : activity ? t("subAgentActivityHint")
    : t("toolNoOutput");

  return (
    <div className="tool-card-details">
      {screenshotPath && (
        <div className="tool-screenshot-card">
          {screenshotSrc && !screenshotFailed ? (
            <button
              type="button"
              className="tool-screenshot-thumb-btn"
              onClick={onOpenScreenshot}
              aria-label={t("toolViewScreenshot")}
              title={screenshotPath}
            >
              <img
                src={screenshotSrc}
                alt={getScreenshotFileName(screenshotPath)}
                className="tool-screenshot-thumb-img"
                onError={onScreenshotError}
              />
              <span className="tool-screenshot-zoom-badge" aria-hidden="true">
                <ZoomIn size={13} />
              </span>
            </button>
          ) : (
            <div className="tool-screenshot-missing">
              <ImageIcon size={15} />
              <span>{t("toolScreenshotUnavailable")}</span>
            </div>
          )}
          <div className="tool-screenshot-meta">
            <span className="mono tool-screenshot-path" title={screenshotPath}>
              {getScreenshotFileName(screenshotPath)}
            </span>
            <div className="tool-screenshot-actions">
              {screenshotSrc && !screenshotFailed && (
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={onOpenScreenshot}
                >
                  <ImageIcon size={11.5} />
                  <span>{t("toolViewScreenshot")}</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => {
                  void cmd.revealInFileManager(screenshotPath).catch((err) => {
                    pushToast(String(err), "error");
                  });
                }}
              >
                <FolderOpen size={11.5} />
                <span>{t("lightboxReveal")}</span>
              </button>
            </div>
          </div>
        </div>
      )}
      {hasInput && (
        <div>
          {!activity && <div className="turn-inset-sublabel">{t("toolInputSummary")}</div>}
          <pre className="tool-card-output">{call.inputSummary}</pre>
        </div>
      )}
      {hasOutput ? (
        <div>
          <div className="turn-inset-sublabel">{t("toolOutputPreview")}</div>
          <pre className="tool-card-output">{call.outputPreview}</pre>
        </div>
      ) : (
        <span className="tool-card-hint">{hint}</span>
      )}
    </div>
  );
};

const ToolCallItem: React.FC<{
  call: ToolCallRecord;
  builtin: boolean;
  turnStatus: TurnRecord["status"];
  isTurnRunning: boolean;
  onOpenFile?: (click: MarkdownFileClick) => void;
}> = React.memo(({ call, builtin, turnStatus, isTurnRunning, onOpenFile }) => {
  const { t } = useI18n();
  const effectiveStatus = resolveEffectiveToolCallStatus(
    call.status,
    turnStatus,
    isTurnRunning
  );
  const isProblem = effectiveStatus === "failed";
  const [open, setOpen] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const activity = call.name === "subAgentActivity";
  const collaboration = call.name === "collabAgentToolCall";
  const label = toolDisplayName(call.name, builtin, t);
  const timestamp = open && formatTurnTimestamp(call.startedAt);
  const fileRef = useMemo(
    () => (onOpenFile ? extractFileRefFromSummary(call.inputSummary) : null),
    [call.inputSummary, onOpenFile]
  );
  const screenshotPath = useMemo(
    () => extractScreenshotPath(call.name, call.outputPreview),
    [call.name, call.outputPreview]
  );
  const isPermissionDenied =
    (call.name.startsWith("ollie_tool_computer_") || call.name.startsWith("computer_")) &&
    call.outputPreview.includes("code=permission_denied");
  const screenshot = useToolScreenshotSrc(
    open || lightboxOpen ? screenshotPath : null
  );
  const showStatusBadge = effectiveStatus !== "completed";
  const [statusClass, statusText] = {
    completed: ["badge-neutral", t("turnStatusCompleted")],
    running: ["badge-running", t("turnStatusRunning")],
    failed: ["badge-danger", t("turnStatusFailed")],
    denied: ["badge-neutral", t("toolDenied")],
    cancelled: ["badge-neutral", t("turnStatusCancelled")],
  }[effectiveStatus];

  return (
    <div className={`tool-card${isProblem ? " is-problem" : ""}${effectiveStatus === "running" ? " is-running" : ""}`}>
      <div className="tool-card-row">
        <button
          type="button"
          className="tool-card-header"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? <ChevronDown size={12} className="tool-card-chevron" /> : <ChevronRight size={12} className="tool-card-chevron" />}
          <span className="tool-card-kind-icon">
            {activity || collaboration ? <Users size={12.5} /> : toolKindIcon(call.kind)}
          </span>
          <span className="tool-card-name" title={call.name}>{label}</span>
          <span className="tool-card-summary">
            {open ? (label !== call.name && call.name) : call.inputSummary}
          </span>
          {timestamp && <time className="turn-inset-count mono" dateTime={call.startedAt}>{timestamp}</time>}
          {showStatusBadge && <span className={`badge ${statusClass}`}>{statusText}</span>}
        </button>
        {isPermissionDenied && (
          <button
            type="button"
            className="tool-card-screenshot-chip"
            onClick={(ev) => {
              ev.stopPropagation();
              storeActions.openSettings("mcp");
            }}
          >
            <span>{t("computerGrantPermissionsAction")}</span>
          </button>
        )}
        {screenshotPath && (
          <button
            type="button"
            className="tool-card-screenshot-chip"
            title={screenshotPath}
            onClick={(ev) => {
              ev.stopPropagation();
              setLightboxOpen(true);
            }}
          >
            <ImageIcon size={11.5} />
            <span>{t("toolViewScreenshot")}</span>
          </button>
        )}
        {fileRef && onOpenFile && (
          <button
            type="button"
            className="icon-btn icon-btn-sm tool-card-open-file"
            title={`${fileRef.path} · ${t("fileRefClickHint")}`}
            aria-label={fileRef.path}
            onClick={(ev) => {
              ev.stopPropagation();
              onOpenFile({
                path: fileRef.path,
                line: fileRef.line,
                openExternal: ev.metaKey || ev.ctrlKey,
              });
            }}
          >
            <ExternalLink size={11.5} />
          </button>
        )}
      </div>
      {open && (
        <ToolCallDetails
          call={call}
          screenshotPath={screenshotPath}
          screenshotSrc={screenshot.src}
          screenshotFailed={screenshot.failed}
          onScreenshotError={screenshot.markFailed}
          onOpenScreenshot={() => setLightboxOpen(true)}
        />
      )}
      {lightboxOpen && screenshotPath && (
        <ToolScreenshotLightbox
          path={screenshotPath}
          src={screenshot.src}
          failed={screenshot.failed}
          onImageError={screenshot.markFailed}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </div>
  );
});

const LiveTurnElapsed = React.memo(
  ({ startedAt }: { startedAt: string }) => {
    const { locale, t } = useI18n();
    const [nowMs, setNowMs] = useState<number>(() => Date.now());

    useEffect(() => {
      let intervalId: number | null = null;

      const stop = () => {
        if (intervalId !== null) {
          window.clearInterval(intervalId);
          intervalId = null;
        }
      };

      const start = () => {
        if (intervalId !== null || document.hidden) return;
        setNowMs(Date.now());
        intervalId = window.setInterval(() => {
          setNowMs(Date.now());
        }, 1000);
      };

      const onVisibilityChange = () => {
        if (document.hidden) {
          stop();
        } else {
          start();
        }
      };

      start();
      document.addEventListener("visibilitychange", onVisibilityChange);
      return () => {
        stop();
        document.removeEventListener("visibilitychange", onVisibilityChange);
      };
    }, [startedAt]);

    const duration = formatTurnDuration(startedAt, null, locale, nowMs);
    if (!duration) return null;

    return (
      <span className="turn-meta-stat turn-meta-duration" aria-live="off">
        {t("turnElapsed", { duration })}
      </span>
    );
  }
);

function StopTurnButton({ threadId }: { threadId: string }) {
  const { t } = useI18n();
  const [stopping, setStopping] = useState(false);

  return (
    <button
      type="button"
      className="btn btn-danger btn-sm turn-stop-btn"
      disabled={stopping}
      onClick={async () => {
        setStopping(true);
        try {
          await storeActions.cancelTurn(threadId);
        } finally {
          setStopping(false);
        }
      }}
    >
      {stopping ? <Loader2 size={12} className="spin" /> : <Square size={12} fill="currentColor" />}
      <span>{t("stop")}</span>
    </button>
  );
}

interface TurnViewProps {
  turn: TurnRecord;
  prototypes: PrototypeSummary[];
  canEditPrototype: boolean;
  openCanvas: (item: PrototypeSummary) => void;
  canvasOpen: boolean;
  canStop: boolean;
  remote: boolean;
  busy: boolean;
  hasQueue: boolean;
  latest: boolean;
  allowDiff: boolean;
  canFork: boolean;
  canRevert: boolean;
  reEditState: "editing" | "will-discard" | null;
  customAgents: CustomAgentConfig[];
  doctorItems: AgentDoctorItem[];
  discoveredModels: Record<string, AgentModelDescriptor[]>;
  agentOverrides: Record<string, AgentOverrideConfig> | undefined;
  threadFallbackModelId: string | null;
  onFork: (seq: number) => void;
  onRevert: (seq: number) => void;
  onViewDiff: (seq: number) => void;
  onRetry: (turn: TurnRecord) => void;
  onJumpToPending: () => void;
  onOpenFile?: (click: MarkdownFileClick) => void;
}

const TurnView: React.FC<TurnViewProps> = React.memo(
  ({
    turn,
    prototypes,
    canEditPrototype, openCanvas, canvasOpen,
    canStop,
    remote,
    busy,
    hasQueue,
    latest,
    allowDiff,
    canFork,
    canRevert,
    reEditState,
    customAgents,
    doctorItems,
    discoveredModels,
    agentOverrides,
    threadFallbackModelId,
    onFork,
    onRevert,
    onViewDiff,
    onRetry,
    onJumpToPending,
    onOpenFile,
  }) => {
    const { locale, t } = useI18n();
    const selection = useMemo(() => selectionInPrompt(turn.prompt, prototypes), [turn.prompt, prototypes]);
    const turnPrototypes = useMemo(() => prototypesForTurn(prototypes, turn.turnId), [prototypes, turn.turnId]);
    const isRunning = turn.status === "running" || turn.status === "pending";
    const planLimit = limitedChatgptVersion(turn, customAgents) !== null;
    const waitState = useStoreSelector((s) =>
      turnWaitState(turn, s.pendingApprovals, s.pendingQuestions)
    );
    const waiting = turnWaitLabel(waitState, locale) ??
      (isRunning && turn.olliePaused ? (locale === "zh-CN" ? "已设置暂停" : "Pause requested") : null);
    const hasTimeline = !!(turn.reasoningText || turn.planItems.length || turn.toolCalls.length ||
      turn.footprint?.filesModified.length);
    const [copiedPrompt, setCopiedPrompt] = useState(false);
    const [copiedAnswer, setCopiedAnswer] = useState(false);
    const [highlightError, setHighlightError] = useState(false);
    const promptCopyTimer = useRef<number | null>(null);
    const answerCopyTimer = useRef<number | null>(null);
    const errorHighlightTimer = useRef<number | null>(null);
    const errorBannerRef = useRef<HTMLDivElement>(null);
    const [confirmingReview, setConfirmingReview] = useState(false);
    const reviewPanel = useRef<HTMLDivElement>(null);
    const reviewer = reviewerForTurn(turn);
    const reviewerName = reviewer ? getAgentMeta(reviewer, customAgents).name : "";
    const reviewAvailable =
      !!reviewer &&
      isAgentInstalled(reviewer, doctorItems) &&
      isAgentEnabled(reviewer, { agentOverrides });
    const reviewSeq = turn.reviewOfSeq;
    const canRetry = !planLimit && (turn.status === "failed" || turn.status === "cancelled") &&
      reviewSeq == null && (!!turn.prompt.trim() || turn.attachments.length > 0);
    const meter = turn.footprint?.builtinMeter;
    const resume = canRetry && hasInterruptedSteps(turn) && isBuiltinAgent(turn.agentId, customAgents);
    const backoff = useRetryAfter(canRetry ? meter?.retryAfter ?? null : null);
    const retryDisabled = busy || !!backoff || (resume && hasQueue);
    const from = turn.handoffFromAgentId;
    const agentMeta = getAgentMeta(turn.agentId, customAgents);
    const builtinModel = useStoreSelector((s) =>
      isBuiltinAgent(turn.agentId, customAgents) ? builtinModelName(s.llmConfig, turn.modelId) : null
    );

    useEffect(() => {
      return () => {
        if (promptCopyTimer.current !== null) window.clearTimeout(promptCopyTimer.current);
        if (answerCopyTimer.current !== null) window.clearTimeout(answerCopyTimer.current);
        if (errorHighlightTimer.current !== null) window.clearTimeout(errorHighlightTimer.current);
      };
    }, []);

    useEffect(() => {
      if (busy) {
        setConfirmingReview(false);
      }
    }, [busy]);

    useEffect(() => {
      if (!confirmingReview) return;
      const frame = requestAnimationFrame(() => {
        reviewPanel.current?.scrollIntoView({ block: "nearest" });
      });
      return () => cancelAnimationFrame(frame);
    }, [confirmingReview]);

    const handleCopyPrompt = useCallback(() => {
      if (!turn.prompt) return;
      void navigator.clipboard?.writeText(turn.prompt).then(() => {
        setCopiedPrompt(true);
        if (promptCopyTimer.current !== null) window.clearTimeout(promptCopyTimer.current);
        promptCopyTimer.current = window.setTimeout(() => {
          promptCopyTimer.current = null;
          setCopiedPrompt(false);
        }, 1500);
      }).catch(() => {});
    }, [turn.prompt]);

    const handleCopyAnswer = useCallback(() => {
      if (!turn.assistantText) return;
      void navigator.clipboard?.writeText(turn.assistantText).then(() => {
        setCopiedAnswer(true);
        if (answerCopyTimer.current !== null) window.clearTimeout(answerCopyTimer.current);
        answerCopyTimer.current = window.setTimeout(() => {
          answerCopyTimer.current = null;
          setCopiedAnswer(false);
        }, 1500);
      }).catch(() => {});
    }, [turn.assistantText]);

    const handleReEdit = useCallback(() => {
      if (busy || hasQueue || isRunning || (!turn.prompt && turn.attachments.length === 0)) return;
      const threadDraft = composerDrafts.forThread(turn.threadId);
      threadDraft.beginReEdit(turn.seq, turn.prompt, turn.attachments);
      const focusComposer = () => {
        const editor = document.querySelector<HTMLElement>(".composer-textarea");
        if (!editor || editor.hidden) return;
        editor.focus();
        if (editor instanceof HTMLTextAreaElement) {
          const end = editor.value.length;
          editor.setSelectionRange(end, end);
        } else if (editor.isContentEditable) {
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
          requestAnimationFrame(focusComposer);
        } else {
          focusComposer();
        }
      });
    }, [busy, hasQueue, isRunning, turn.attachments, turn.prompt, turn.seq, turn.threadId]);

    const timestampText = formatTurnTimestamp(turn.startedAt);
    const durationText = isRunning
      ? null
      : formatTurnDuration(turn.startedAt, turn.completedAt, locale);
    const durationTooltip =
      !isRunning && turn.completedAt
        ? `${formatTurnTimestamp(turn.startedAt)} → ${formatTurnTimestamp(turn.completedAt)}`
        : undefined;
    const tokenStatsText = turn.usage
      ? t("turnTokenStats", {
          input: formatTokenMetric(turn.usage.inputTokens),
          output: formatTokenMetric(turn.usage.outputTokens),
          total: formatTokenMetric(
            turn.usage.inputTokens + turn.usage.outputTokens
          ),
        })
      : null;
    const tokenStatsTooltip = turn.usage
      ? formatTurnUsageTooltip(turn.usage, locale)
      : undefined;
    const hasSnapshot = allowDiff && !!(turn.preSnapshotRef && turn.postSnapshotRef);
    const latestBuiltin = latest && builtinModel !== null && !isRunning && !remote;
    const canUndoFiles = latestBuiltin && hasSnapshot && (!!turn.footprint?.filesModified.length ||
      turn.toolCalls.some((call) => (call.kind === "edit" || call.kind === "shell") && call.status !== "denied"));
    const snapshotShortRef = (turn.postSnapshotRef ?? turn.preSnapshotRef ?? "").slice(-7);
    const headerMeta = useMemo(
      () => {
        if (builtinModel !== null) {
          const parts = [builtinModel || t("modelDefault")];
          if (turn.reasoningEffort) parts.push(formatEffortLabel(turn.reasoningEffort, t));
          return { parts, text: parts.join(" · ") };
        }
        if (remote) {
          const parts = [turn.modelId || t("modelDefault"), turn.reasoningEffort, turn.inferenceSpeed].filter(Boolean);
          return { parts, text: parts.join(" · ") };
        }
        return resolveTurnHeaderMeta(
          turn,
          doctorItems,
          discoveredModels,
          agentOverrides,
          threadFallbackModelId
            ? {
                activeAgentId: turn.agentId,
                activeModelId: threadFallbackModelId,
              }
            : null,
          t
        );
      },
      [
        builtinModel,
        remote,
        turn.agentId,
        turn.modelId,
        turn.reasoningEffort,
        turn.inferenceSpeed,
        turn.reviewOfSeq,
        doctorItems,
        discoveredModels,
        agentOverrides,
        threadFallbackModelId,
        t,
      ]
    );

    const compactTokenText = turn.usage
      ? `${formatTokenMetric(turn.usage.inputTokens + turn.usage.outputTokens)} tok`
      : null;

    const displayError =
      turn.status === "failed" && turn.errorMessage
        ? planLimit
          ? t("chatgptUsageLimit")
          : builtinModel !== null && isBuiltinContextFull(turn.errorMessage)
            ? t("ollieContextFull")
            : meter?.rateLimited
              ? t("ollieRateLimit")
              : turn.errorMessage
        : null;

    const headerStatus = useMemo(
      () =>
        resolveTurnHeaderStatus(turn, waitState, {
          locale,
          builtin: builtinModel !== null,
          t,
          durationText,
          displayError,
        }),
      [turn, waitState, locale, builtinModel, t, durationText, displayError]
    );

    const handleStatusClick = useCallback(() => {
      if (headerStatus.action === "jump_pending") {
        onJumpToPending();
        return;
      }
      if (headerStatus.action === "jump_error") {
        const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        errorBannerRef.current?.scrollIntoView({
          behavior: reducedMotion ? "auto" : "smooth",
          block: "nearest",
        });
        setHighlightError(true);
        if (errorHighlightTimer.current !== null) {
          window.clearTimeout(errorHighlightTimer.current);
        }
        errorHighlightTimer.current = window.setTimeout(() => {
          errorHighlightTimer.current = null;
          setHighlightError(false);
        }, 850);
      }
    }, [headerStatus.action, onJumpToPending]);

    const statusIcon =
      headerStatus.tone === "running" ? (
        <span className="turn-status-dot" aria-hidden="true" />
      ) : headerStatus.tone === "waiting" ? (
        <PauseCircle size={12} className="turn-status-icon" aria-hidden="true" />
      ) : headerStatus.tone === "completed" ? (
        <Check size={12} strokeWidth={2.4} className="turn-status-icon" aria-hidden="true" />
      ) : headerStatus.tone === "cancelled" ? (
        <MinusCircle size={12} className="turn-status-icon" aria-hidden="true" />
      ) : (
        <XCircle size={12} className="turn-status-icon" aria-hidden="true" />
      );

    const turnBlockClass =
      reEditState === "editing"
        ? "turn-block is-reediting"
        : reEditState === "will-discard"
          ? "turn-block is-reedit-discarded"
          : "turn-block";

    return (
      <article className={turnBlockClass} data-turn-seq={turn.seq}>
        {/* User Prompt Bubble */}
        <div className="user-bubble-wrap">
          <AttachmentList files={turn.attachments} agentId={turn.agentId} />
          {reviewSeq != null ? (
            <button
              type="button"
              className="btn btn-sm review-source"
              title={t("sourceTurn", { seq: reviewSeq })}
              onClick={() => storeActions.selectThread(turn.threadId, { turnSeq: reviewSeq })}
            >
              <ScanSearch size={13} />
              {t("reviewOf", { seq: reviewSeq })}
              <AgentBadge agentId={turn.agentId} />
            </button>
          ) : (
            (turn.prompt || turn.steeringNotes.length > 0) && (
              <>
                <div className={`user-bubble${turn.steeringNotes.length > 0 ? " has-steering" : ""}`}>
                  {turn.prompt && (
                    <div className={turn.steeringNotes.length > 0 ? "user-bubble-body" : undefined}>
                      {selection && <details className="proto-sent">
                        <summary>
                          {locale === "zh-CN" ? "局部修改" : "Selection"} · V{selection.target.item.version} · {
                            selection.targets.length > 1
                              ? (locale === "zh-CN"
                                ? `${selection.targets.length} 处区域 (${selection.targets.map(t => t.label || t.selector.split(" > ").at(-1)).join("、")})`
                                : `${selection.targets.length} regions (${selection.targets.map(t => t.label || t.selector.split(" > ").at(-1)).join(", ")})`)
                              : (selection.target.label
                                ? `${selection.target.selector.split(" > ").at(-1)} · ${selection.target.label}`
                                : selection.target.selector.split(" > ").at(-1))
                          }
                        </summary>
                        <pre>{selection.context}</pre>
                      </details>}
                      <MarkdownView content={selection?.text ?? turn.prompt} />
                    </div>
                  )}
                  {turn.steeringNotes.length > 0 && (
                    <div className={`steering-addendum${turn.prompt ? "" : " is-standalone"}`}>
                      {turn.steeringNotes.map((note, idx) => (
                        <div key={idx} className="steering-item">
                          <span className="steering-badge">
                            <Compass size={11} aria-hidden="true" />
                            <span>
                              {t("steer")}
                              {turn.steeringNotes.length > 1 ? ` ${idx + 1}` : ""}
                            </span>
                          </span>
                          <div className="steering-body">
                            <MarkdownView content={note} />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                {turn.prompt && (
                  <div className="user-bubble-hoverbar">
                    {timestampText && (
                      <time className="user-bubble-time" dateTime={turn.startedAt}>
                        {timestampText}
                      </time>
                    )}
                    <button
                      type="button"
                      className="user-bubble-action"
                      onClick={handleCopyPrompt}
                    >
                      {copiedPrompt ? <Check size={12} /> : <Copy size={12} />}
                      <span>{copiedPrompt ? t("copied") : t("copyCode")}</span>
                    </button>
                    <button
                      type="button"
                      className={`user-bubble-action${reEditState === "editing" ? " is-active" : ""}`}
                      aria-pressed={reEditState === "editing"}
                      title={hasQueue ? t("queueBlocksEdit") : undefined}
                      disabled={busy || hasQueue || isRunning}
                      onClick={handleReEdit}
                    >
                      <Pencil size={12} />
                      <span>{reEditState === "editing" ? t("reEditEditingBadge") : t("reEdit")}</span>
                    </button>
                  </div>
                )}
              </>
            )
          )}
        </div>

        {/* Assistant Execution Stream (Flat Editorial Layout) */}
        <div className={`assistant-card has-header is-editorial${isRunning ? " running" : ""}`}>
          {/* Compact Single-Line Identity Header */}
          <div className="assistant-card-header">
            <div className="assistant-card-identity">
              <AgentIcon agentId={turn.agentId} size="md" />
              <div className="assistant-card-titles">
                <div className="assistant-card-name-row">
                  <span className="assistant-card-name">{agentMeta.name}</span>
                  {from && (
                    <span className="badge badge-info">
                      {t("handoffFrom", { agent: getAgentMeta(from, customAgents).name })}
                    </span>
                  )}
                  {headerMeta.parts.length > 0 && (
                    <div className="assistant-card-meta" title={headerMeta.text}>
                      {headerMeta.parts.map((part, idx) => (
                        <span key={idx} className="assistant-card-meta-part">
                          {idx > 0 && (
                            <span className="assistant-card-meta-sep" aria-hidden="true">
                              ·
                            </span>
                          )}
                          <span className="assistant-card-meta-item">{part}</span>
                        </span>
                      ))}
                    </div>
                  )}
                  <CopyTurnId turn={turn} />
                </div>
              </div>
            </div>

            {headerStatus.action ? (
              <button
                type="button"
                className={`turn-status-pill ${headerStatus.tone} is-clickable`}
                title={headerStatus.tooltip}
                aria-label={`${headerStatus.label} — ${headerStatus.tooltip}`}
                onClick={handleStatusClick}
              >
                {statusIcon}
                <span className="turn-status-text">{headerStatus.label}</span>
              </button>
            ) : (
              <span
                className={`turn-status-pill ${headerStatus.tone}`}
                title={headerStatus.tooltip}
              >
                {statusIcon}
                <span className="turn-status-text">{headerStatus.label}</span>
              </span>
            )}
          </div>

          <div className="assistant-card-body">
            {hasTimeline && (
              <TurnTimeline
                key={isRunning ? "live" : turn.postSnapshotRef ?? "finished"}
                turn={turn}
                live={isRunning}
                waiting={waiting}
                builtin={builtinModel !== null}
                hasSnapshot={hasSnapshot}
                renderTool={(call) => (
                  <ToolCallItem
                    key={call.callId}
                    call={call}
                    builtin={builtinModel !== null}
                    turnStatus={turn.status}
                    isTurnRunning={isRunning}
                    onOpenFile={onOpenFile}
                  />
                )}
              />
            )}

            {turn.assistantText && (
              <MarkdownView
                content={turn.assistantText}
                streaming={isRunning && !waiting}
                onOpenFile={onOpenFile}
              />
            )}

            {turnPrototypes.map(item => <PrototypeCard
              key={`${item.prototypeId}:${item.version}`}
              item={item}
              versions={prototypes.filter(v => v.prototypeId === item.prototypeId)}
              autoOpen={latest && !canvasOpen}
              openCanvas={openCanvas}
              canvasOpen={canvasOpen}
              canEdit={canEditPrototype}
            />)}

            {latestBuiltin && turn.footprint?.builtinContext?.builtin?.canContinue && (
              <div className="turn-meta-bar">
                <span>{t("ollieContinueHint")}</span>
                <button type="button" className="btn btn-primary btn-sm" disabled={busy || hasQueue}
                  onClick={() => storeActions.prepareContinuation(turn)}>{t("ollieContinue")}</button>
              </div>
            )}

            {isRunning && (
              <div className={turn.assistantText ? "turn-meta-bar is-live" : "turn-working-indicator"}>
                <span className={`${turn.assistantText ? "turn-working-inline" : "turn-working-label"}${waiting ? " is-waiting" : ""}`} role="status">
                  {!waiting && (
                    <span className="working-dots" aria-hidden="true">
                      <span />
                      <span />
                      <span />
                    </span>
                  )}
                  <span>
                    {waiting ?? (reviewSeq != null
                      ? t("reviewing", { agent: agentMeta.name, seq: reviewSeq })
                      : t(turn.assistantText ? "runningLabel" : "workingOnTask"))}
                  </span>
                </span>
                <div className="turn-meta-stats turn-live-stats">
                  <LiveTurnElapsed startedAt={turn.startedAt} />
                  {turn.assistantText && tokenStatsText && (
                    <span
                      className="turn-meta-stat turn-meta-tokens"
                      title={tokenStatsTooltip}
                    >
                      {tokenStatsText}
                    </span>
                  )}
                  {canStop && <StopTurnButton threadId={turn.threadId} />}
                </div>
              </div>
            )}

            {displayError && (
              <div
                ref={errorBannerRef}
                className={`turn-error-banner${highlightError ? " is-highlighted" : ""}`}
              >
                <span className="turn-error-text" title={planLimit || meter?.rateLimited ? turn.errorMessage ?? undefined : undefined}>
                  {displayError}
                  {backoff && <> {t("ollieBackoff", { time: backoff })}</>}
                </span>
                {planLimit ? <ChatgptUsageButton className="btn btn-xs btn-primary" /> : canRetry && (
                  <button
                    type="button"
                    className="btn btn-xs btn-danger turn-retry-btn"
                    disabled={retryDisabled}
                    title={t(resume ? "ollieResumeHint" : "retryTurnHint")}
                    onClick={() => onRetry(turn)}
                  >
                    <RotateCw size={12} />
                    <span>{t(resume ? "ollieResumeDraft" : "retryTurn")}</span>
                  </button>
                )}
              </div>
            )}

            {/* Footer Actions & Stats Bar (hidden while running) */}
            {!isRunning && (
              <div
                className={`turn-meta-bar${confirmingReview ? " is-confirming" : ""}`}
              >
                <div className="turn-meta-actions">
                  {canRetry && (turn.status !== "failed" || !turn.errorMessage) && (
                      <button
                        type="button"
                        className="btn btn-xs turn-meta-retry-btn"
                        disabled={retryDisabled}
                        title={t(resume ? "ollieResumeHint" : "retryTurnHint")}
                        onClick={() => onRetry(turn)}
                      >
                        <RotateCw size={12} />
                        <span>{t(resume ? "ollieResumeDraft" : "retryTurn")}</span>
                      </button>
                    )}

                  {turn.assistantText && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs turn-meta-action-btn"
                      onClick={handleCopyAnswer}
                    >
                      {copiedAnswer ? <Check size={12.5} /> : <Copy size={12.5} />}
                      <span>{copiedAnswer ? t("copied") : t("copyReply")}</span>
                    </button>
                  )}
                  {turn.assistantText && !turnPrototypes.length && reviewSeq == null && (
                    <button type="button" className="btn btn-ghost btn-xs turn-meta-action-btn"
                      disabled={!canEditPrototype}
                      title={locale === "zh-CN" ? "将方案带入草稿，生成可交互模拟原型；不会直接发送或修改项目" : "Prepare a draft to generate an interactive UI mockup; no automatic send or project edits"}
                      onClick={() => draftPrototype(turn.threadId,
                        prototypePrompt(locale === "zh-CN", undefined, turn.seq) +
                        `\n<reference-proposal>\n${turn.assistantText.slice(0, 24000)}${turn.assistantText.length > 24000 ? "\n[reference truncated]" : ""}\n</reference-proposal>`)}>
                      <Sparkles size={12.5} /><span>{locale === "zh-CN" ? "生成交互原型" : "Create prototype"}</span>
                    </button>
                  )}

                  {hasSnapshot && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs turn-meta-action-btn"
                      title={
                        snapshotShortRef
                          ? `${t("viewTurnDiff")} (${snapshotShortRef})`
                          : t("viewTurnDiff")
                      }
                      onClick={() => onViewDiff(turn.seq)}
                    >
                      <FileDiff size={12.5} />
                      <span>Diff</span>
                    </button>
                  )}

                  {canUndoFiles && (
                    <button type="button" className="btn btn-ghost btn-xs turn-meta-action-btn"
                      title={t("ollieUndoHint")} disabled={busy}
                      onClick={() => storeActions.openModal({
                        type: "recovery", threadId: turn.threadId, seq: turn.seq, undoFiles: true,
                      })}>
                      <RotateCcw size={12.5} />
                      <span>{t("ollieUndoFiles")}</span>
                    </button>
                  )}
                  <span className="turn-meta-secondary">
                    {reviewer && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-xs turn-meta-action-btn"
                        title={t(reviewAvailable ? "reviewBy" : "reviewUnavailable", {
                          agent: reviewerName,
                          seq: turn.seq,
                        })}
                        aria-expanded={confirmingReview}
                        disabled={busy || !reviewAvailable}
                        onClick={() => {
                          setConfirmingReview((value) => !value);
                        }}
                      >
                        <ScanSearch size={12.5} />
                        <span>{t("review")}</span>
                      </button>
                    )}

                    <button
                      type="button"
                      className="btn btn-ghost btn-xs turn-meta-action-btn"
                      onClick={() => onFork(turn.seq)}
                      disabled={busy || isRunning || !canFork}
                      title={t(canFork ? remote ? "sshForkDetail" : "forkDetail" : "snapshotUnavailable")}
                    >
                      <GitFork size={12.5} />
                      <span>{t("forkFromTurn")}</span>
                    </button>

                    {reviewSeq == null && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-xs turn-meta-action-btn"
                        disabled={busy || isRunning || !canRevert}
                        onClick={() => {
                          setConfirmingReview(false);
                          onRevert(turn.seq);
                        }}
                        title={t(canRevert ? "revertToTurn" : "snapshotUnavailable")}
                      >
                        <RotateCcw size={12.5} />
                        <span>{t("revertToTurn")}</span>
                      </button>
                    )}

                    {shouldShowContextTag(turn) && (
                      <span
                        className={`turn-context-tag ${turn.contextMode === "native_resume" ? "is-native" : "is-replay"}`}
                      >
                        {turn.contextMode === "native_resume"
                          ? t("nativeResume")
                          : t("replayFolded")}
                      </span>
                    )}
                  </span>
                </div>

                {(durationText || compactTokenText || meter) && (
                  <div className="turn-meta-stats">
                    {meter && meter.requests > 1 && (
                      <span className="turn-meta-stat">
                        {t("ollieRequests", { count: meter.requests })}
                        {meter.retries > 0 && <> · {t("ollieRetries", { count: meter.retries })}</>}
                      </span>
                    )}
                    {durationText && (
                      <span
                        className="turn-meta-stat turn-meta-duration"
                        title={durationTooltip}
                      >
                        {durationText}
                      </span>
                    )}
                    {compactTokenText && (
                      <span
                        className="turn-meta-stat turn-meta-tokens mono"
                        title={tokenStatsTooltip}
                      >
                        {compactTokenText}
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

            {confirmingReview && reviewer && !busy && (
              <div ref={reviewPanel} className="collaboration-note review-confirm">
                <div>
                  <strong>{t("reviewBy", { agent: reviewerName, seq: turn.seq })}</strong>
                  <div>{t("reviewScope")}</div>
                </div>
                <div className="turn-meta-right">
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => setConfirmingReview(false)}
                  >
                    {t("cancel")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-xs"
                    disabled={!reviewAvailable}
                    onClick={() => {
                      setConfirmingReview(false);
                      void storeActions.reviewTurn(turn);
                    }}
                  >
                    {t("reviewStart")}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </article>
    );
  }
);

function useRetryAfter(iso: string | null) {
  const [, refresh] = useState(0);
  const ms = iso ? Date.parse(iso) - Date.now() : 0;
  useEffect(() => {
    if (!(ms > 0)) return;
    const handle = window.setTimeout(() => refresh(n => n + 1), Math.min(ms + 1, 2_000_000_000));
    return () => window.clearTimeout(handle);
  }, [ms]);
  return iso && ms > 0 ? formatTurnTimestamp(iso) : null;
}

export const ConversationPane: React.FC = () => {
  const { t, locale } = useI18n();
  const activeThreadId = useStoreSelector((s) => s.activeThreadId);
  const draftThread = useStoreSelector((s) => s.draftThread);
  const thread = useStoreSelector((s) =>
    s.threads.find((th) => th.threadId === s.activeThreadId)
  );
  const project = useStoreSelector((s) => {
    const active = s.threads.find((th) => th.threadId === s.activeThreadId);
    return active?.projectId
      ? s.projects.find((p) => p.projectId === active.projectId)
      : undefined;
  });
  const draftProject = useStoreSelector((s) =>
    s.draftThread?.projectId
      ? s.projects.find((p) => p.projectId === s.draftThread!.projectId)
      : undefined
  );
  const hasProjects = useStoreSelector((s) => s.projects.length > 0);
  const turns = useThreadTurns(activeThreadId);
  const prototypes = usePrototypes(activeThreadId, turns);
  const saveFailure = useStoreSelector((s) => activeThreadId ? s.turnSaveFailures[activeThreadId] : undefined);
  const pendingApprovals = useStoreSelector((s) => s.pendingApprovals);
  const pendingQuestions = useStoreSelector((s) => s.pendingQuestions);
  const scrollToTurnSeq = useStoreSelector((s) => s.scrollToTurnSeq);
  const preparing = useStoreSelector((s) => {
    const id = s.activeThreadId ?? s.draftThread?.draftKey;
    return id ? s.preparingThreads[id] : undefined;
  });
  const forking = useStoreSelector((s) => !!s.activeThreadId && !!s.forkingThreads[s.activeThreadId]);
  const editingQueue = useStoreSelector((s) =>
    !!s.activeThreadId && !!s.messageQueues[s.activeThreadId]?.items.some((item) => item.editDraft)
  );
  const hasQueue = useStoreSelector((s) => !!s.activeThreadId && !!s.messageQueues[s.activeThreadId]);
  const loaded = useStoreSelector((s) =>
    s.activeThreadId ? s.loadedTurnThreads[s.activeThreadId] : undefined
  );
  const discoveredModels = useStoreSelector((s) => s.discoveredModels);
  const conversationView = useStoreSelector((s) => s.conversationView);

  const isDirectChat = !!thread && thread.projectId === null;
  const { customAgents, doctorItems, agentOverrides } = useProjectAgents(project?.ssh);
  const virtualDraftThread = useMemo<ThreadRecord | null>(() => {
    if (!draftThread) return null;
    return {
      threadId: draftThread.draftKey,
      projectId: draftThread.projectId,
      title:
        draftThread.projectId === null
          ? t("draftDirectTitle")
          : t("draftProjectTitle"),
      status: "idle",
      activeAgentId: draftThread.activeAgentId,
      activeModelId: draftThread.activeModelId,
      reasoningEffort: draftThread.reasoningEffort,
      inferenceSpeed: draftThread.inferenceSpeed,
      executionMode: draftThread.executionMode,
      nativeSessionId: null,
      nativeSessionAgentId: null,
      historyEpoch: 0, // Matches the pre-creation queue context for this draft.
      pinned: false,
      archived: false,
      worktreePath: null,
      worktreeBranch: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      createdAt: "",
      updatedAt: "",
    };
  }, [draftThread, t]);

  const threadApprovals = useMemo(
    () =>
      activeThreadId
        ? pendingApprovals.filter((a) => a.threadId === activeThreadId)
        : [],
    [pendingApprovals, activeThreadId]
  );

  const threadQuestions = useMemo(
    () =>
      activeThreadId
        ? pendingQuestions.filter((q) => q.threadId === activeThreadId)
        : [],
    [pendingQuestions, activeThreadId]
  );

  const lastTurn = turns.at(-1);
  const runningTurn = lastTurn?.status === "running" || lastTurn?.status === "pending" ? lastTurn : null;
  const isTurnRunning = !!thread && isThreadRunning(thread, lastTurn);

  const handleFork = useCallback(
    (seq: number) => {
      if (!activeThreadId) return;
      void storeActions.forkThread(activeThreadId, seq);
    },
    [activeThreadId]
  );

  const handleRevert = useCallback(
    (seq: number) => {
      if (!activeThreadId) return;
      storeActions.openModal({ type: "recovery", threadId: activeThreadId, seq });
    },
    [activeThreadId]
  );

  const preferredIde = useStoreSelector((s) => s.settings.preferredIde);
  const [atBottom, setAtBottom] = useState(true);
  const [scrollBottomSignal, setScrollBottomSignal] = useState(0);
  const [pendingHighlightSignal, setPendingHighlightSignal] = useState(0);

  const handleJumpToPending = useCallback(() => {
    setScrollBottomSignal((n) => n + 1);
    setPendingHighlightSignal((n) => n + 1);
  }, []);

  const handleViewDiff = useCallback((seq: number) => {
    storeActions.toggleDiffDrawer(true, { turnSeq: seq });
  }, []);

  const handleRetry = useCallback(
    (turn: TurnRecord) => {
      if (!thread) return;
      const builtin = isBuiltinAgent(turn.agentId, customAgents);
      if ((builtin || isBuiltinAgent(thread.activeAgentId, customAgents)) &&
          (turn.agentId !== thread.activeAgentId || !turn.modelId || turn.modelId !== thread.activeModelId)) {
        pushToast(t("ollieRetryChanged"), "warn");
        return;
      }
      if (hasInterruptedSteps(turn) && builtin) {
        storeActions.prepareInterruptedTurn(turn);
        return;
      }
      const mode = clampExecutionMode(thread.executionMode, project?.maxExecutionMode);
      const tools = builtin && !!project && !!findBuiltinModel(getState().llmConfig, thread.activeModelId)?.model.tools;
      void storeActions.sendMessage({
        threadId: thread.threadId,
        prompt: turn.prompt,
        agentId: thread.activeAgentId,
        modelId: thread.activeModelId ?? null,
        reasoningEffort: builtin ? turn.reasoningEffort : thread.reasoningEffort ?? null,
        inferenceSpeed: thread.inferenceSpeed ?? null,
        executionMode: mode,
        ...(builtin && composerProjectGrant(mode, tools)),
        attachments: turn.attachments.length > 0 ? turn.attachments : undefined,
      });
    },
    [thread, project, customAgents, t]
  );

  const workspaceRoot =
    project && !project.ssh ? (thread?.worktreePath ?? project.repoRootPath) : null;

  const handleOpenFile = useMemo<((click: MarkdownFileClick) => void) | undefined>(() => {
    if (!thread || !project) return undefined;
    return ({ path, openExternal }) => {
      if (project.ssh) {
        storeActions.toggleDiffDrawer(true, { filePath: path });
        return;
      }
      if (!workspaceRoot) return;
      const fullPath = joinWorkspacePath(workspaceRoot, path);
      if (openExternal) {
        void cmd.openInIde(fullPath, preferredIde).catch((err) => {
          pushToast(err instanceof Error ? err.message : String(err), "error");
        });
        return;
      }
      // Prefer inspecting modified files in Split Diff Drawer; fall back to opening directly in IDE
      void cmd
        .getThreadDiffSummary(thread.threadId, null)
        .then((summary) => {
          const matched = summary.files.find(
            (f) => f.path === path || f.path.endsWith(`/${path}`)
          );
          if (matched) {
            storeActions.toggleDiffDrawer(true, { filePath: matched.path });
            return;
          }
          return cmd.openInIde(fullPath, preferredIde);
        })
        .catch(() => {
          void cmd.openInIde(fullPath, preferredIde).catch((err) => {
            pushToast(err instanceof Error ? err.message : String(err), "error");
          });
        });
    };
  }, [thread, project, workspaceRoot, preferredIde]);

  const activeDraft = useMemo(
    () => (activeThreadId ? composerDrafts.forThread(activeThreadId) : null),
    [activeThreadId]
  );
  const reEditSeq = useSyncExternalStore(
    useCallback(
      (listener) => (activeDraft ? activeDraft.subscribe(listener) : () => {}),
      [activeDraft]
    ),
    useCallback(() => activeDraft?.read().reEdit?.turnSeq ?? null, [activeDraft]),
    () => null
  );

  // Switching a CLI or model should not re-render the two virtualized lists
  // or re-run their scroll effects. No thread settings affect history here.
  const busy = !!preparing || forking || isTurnRunning || editingQueue;
  const worktreePath = thread?.worktreePath ?? null;
  const threadActiveAgentId = thread?.activeAgentId ?? null;
  const pendingChoice = usePendingThreadUpdate(activeThreadId ?? "");
  const effectiveAgentId = pendingChoice?.activeAgentId ?? threadActiveAgentId;
  const effectiveModelId = pendingChoice && "activeModelId" in pendingChoice
    ? pendingChoice.activeModelId
    : thread?.activeModelId ?? null;
  const effectiveIsBuiltin = isBuiltinAgent(effectiveAgentId ?? "", customAgents);
  const effectiveExecutionMode = clampExecutionMode(
    pendingChoice?.executionMode ?? thread?.executionMode ?? "plan",
    project?.maxExecutionMode,
  );
  const builtinToolsSupported = useStoreSelector((s) =>
    effectiveIsBuiltin &&
    !!findBuiltinModel(s.llmConfig, effectiveModelId)?.model.tools
  );
  const prototypeMcpAvailable = useStoreSelector((s) =>
    prototypeAutoAvailable(s.settings, builtinToolsSupported, effectiveAgentId ?? "", project?.ssh)
  );
  const canEditPrototype = !busy && reEditSeq == null && !pendingChoice && prototypeMcpAvailable;
  const canImplementPrototype = !busy && reEditSeq == null && !pendingChoice;
  const diffDrawerOpen = useStoreSelector((s) => s.diffDrawerOpen);
  const canvasOpen = !!prototypes.panel;
  const prevPanels = useRef({ diff: diffDrawerOpen, canvas: canvasOpen });
  useEffect(() => {
    const prev = prevPanels.current;
    prevPanels.current = { diff: diffDrawerOpen, canvas: canvasOpen };
    if (canvasOpen && !prev.canvas && diffDrawerOpen) {
      storeActions.toggleDiffDrawer(false);
    } else if (diffDrawerOpen && !prev.diff && canvasOpen) {
      prototypes.open(null);
    }
  }, [canvasOpen, diffDrawerOpen, prototypes.open]);

  useEffect(() => {
    if (!activeThreadId) return;
    publishPrototypeCanvasStatus({
      threadId: activeThreadId,
      count: prototypes.latestByPrototype.length,
      latestVersion: prototypes.latestItem?.version ?? 0,
      latestTitle: prototypes.latestItem?.title ?? "",
      open: canvasOpen,
    });
  }, [activeThreadId, prototypes.latestByPrototype.length, prototypes.latestItem, canvasOpen]);

  useEffect(() => {
    if (!activeThreadId || !prototypes.latestItem) return;
    const pending = consumePendingPrototypeCanvasOpen(activeThreadId);
    if (!pending) return;
    storeActions.toggleDiffDrawer(false);
    const match = pending.item
      ? prototypes.items.find(i => i.prototypeId === pending.item!.prototypeId && i.version === pending.item!.version)
      : undefined;
    prototypes.open(match ?? prototypes.latestItem);
  }, [activeThreadId, prototypes.items, prototypes.latestItem, prototypes.open]);

  useEffect(() => {
    if (!activeThreadId) return;
    return subscribePrototypeCanvasToggle((req) => {
      if (req.threadId && req.threadId !== activeThreadId) return;
      const shouldOpen = req.open ?? !canvasOpen;
      if (shouldOpen) {
        const chosen = req.item
          ? prototypes.items.find(i => i.prototypeId === req.item!.prototypeId && i.version === req.item!.version) ?? prototypes.latestItem
          : prototypes.panel ?? prototypes.latestItem;
        if (chosen) {
          storeActions.toggleDiffDrawer(false);
          prototypes.open(chosen);
        }
      } else {
        prototypes.open(null);
      }
    });
  }, [activeThreadId, canvasOpen, prototypes.items, prototypes.latestItem, prototypes.panel, prototypes.open]);

  const openCanvas = useCallback((item: PrototypeSummary) => {
    storeActions.toggleDiffDrawer(false);
    prototypes.open(item);
  }, [prototypes.open]);
  const handleSwitchMode = useCallback((nextMode: AgentExecutionMode) => {
    if (!activeThreadId) return;
    void storeActions.updateThread({
      threadId: activeThreadId,
      executionMode: clampExecutionMode(nextMode, project?.maxExecutionMode),
    });
  }, [activeThreadId, project?.maxExecutionMode]);
  const threadActiveModelId = thread?.activeModelId?.trim() || null;
  const online = useSshOnline(project?.ssh);
  const allowDiff = !isDirectChat && online;
  const historyFooter = useMemo(
    () =>
      threadApprovals.length > 0 || threadQuestions.length > 0 ? (
        <PendingRequests
          approvals={threadApprovals}
          questions={threadQuestions}
          highlightSignal={pendingHighlightSignal}
        />
      ) : undefined,
    [threadApprovals, threadQuestions, pendingHighlightSignal]
  );
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  const runningTurnId = runningTurn?.turnId ?? null;
  const lastTurnId = lastTurn?.turnId ?? null;
  const turnsStructureKey = `${turns.length}:${turns[0]?.turnId ?? ""}:${lastTurnId ?? ""}:${lastTurn?.status ?? ""}`;
  const renderTurn = useCallback((turn: TurnRecord) => {
    const threadFallbackModelId =
      !turn.modelId?.trim() &&
      turn.reviewOfSeq == null &&
      threadActiveAgentId === turn.agentId
        ? threadActiveModelId
        : null;
    const reEditState =
      reEditSeq == null
        ? null
        : turn.seq === reEditSeq
          ? "editing"
          : turn.seq > reEditSeq
            ? "will-discard"
            : null;
    return (
      <ErrorBoundary key={turn.turnId} scope={`turn #${turn.seq}`} resetKey={`${turn.turnId}:${turn.status}`} compact>
        <TurnView
          turn={turn}
          prototypes={prototypes.items}
          canEditPrototype={canEditPrototype}
          openCanvas={openCanvas}
          canvasOpen={canvasOpen}
          canStop={turn.turnId === runningTurnId}
          remote={!!project?.ssh}
          busy={busy || !online}
          hasQueue={hasQueue}
          latest={turn.turnId === lastTurnId}
          allowDiff={allowDiff}
          {...historyActions(turn, turnsRef.current, project, worktreePath)}
          reEditState={reEditState}
          customAgents={customAgents}
          doctorItems={doctorItems}
          discoveredModels={discoveredModels}
          agentOverrides={agentOverrides}
          threadFallbackModelId={threadFallbackModelId}
          onFork={handleFork}
          onRevert={handleRevert}
          onViewDiff={handleViewDiff}
          onRetry={handleRetry}
          onJumpToPending={handleJumpToPending}
          onOpenFile={handleOpenFile}
        />
      </ErrorBoundary>
    );
  }, [
    turnsStructureKey, prototypes.items, canEditPrototype, openCanvas, canvasOpen, runningTurnId, lastTurnId,
    project, worktreePath, busy, online, hasQueue, allowDiff, reEditSeq, customAgents, doctorItems,
    discoveredModels, agentOverrides, threadActiveAgentId, threadActiveModelId,
    handleFork, handleRevert, handleViewDiff, handleRetry, handleJumpToPending, handleOpenFile,
  ]);
  const history = useMemo(() => activeThreadId && turns.length ? (
    <TurnList
      key={activeThreadId}
      threadId={activeThreadId}
      turns={turns}
      navigate
      targetSeq={scrollToTurnSeq}
      onAtBottomChange={setAtBottom}
      scrollToBottomSignal={scrollBottomSignal}
      renderTurn={renderTurn}
      footer={historyFooter}
    />
  ) : null, [
    activeThreadId, turns, scrollToTurnSeq, scrollBottomSignal, renderTurn, historyFooter,
  ]);

  if (!thread && draftThread && virtualDraftThread) {
    const isDraftDirect = draftThread.projectId === null;
    return (
      <div className="conversation-shell">
        <div className="conversation-body-wrap">
          <div className="empty-state empty-state-chat">
            <div className="empty-state-inner">
              <div className="empty-state-hero">
                <div className="empty-state-icon">
                  {draftProject?.ssh ? <Server size={22} /> : <Sparkles size={22} />}
                </div>
                {isDraftDirect ? (
                  <span className="branch-pill direct-chat-pill" title={t("directChatHint")}>
                    <MessageSquare size={11} />
                    <span>{t("directChat")}</span>
                  </span>
                ) : draftProject ? (
                  <span className="branch-pill draft-project-pill" title={draftProject.repoRootPath}>
                    <Folder size={11} />
                    <span>{draftProject.name}</span>
                  </span>
                ) : null}
                <h3>
                  {isDraftDirect
                    ? t("emptyDirectChatTitle")
                    : draftProject
                      ? t("emptyProjectDraftTitle", { project: draftProject.name })
                      : t("emptyChatTitle")}
                </h3>
                <p>
                  {draftProject?.ssh
                    ? t("sshEmpty", { host: draftProject.ssh.address })
                    : isBuiltinAgent(draftThread.activeAgentId, customAgents)
                    ? t(isDraftDirect ? "ollieDirectHint" : "ollieProjectHint")
                    : isDraftDirect
                    ? t("emptyDirectChatSubtitle")
                    : t("emptyChatSubtitle")}
                </p>
                {draftProject?.ssh && (
                  <bdi dir="ltr" className="mono ssh-path">
                    {draftProject.repoRootPath}
                    {draftProject.defaultBranch && " · " + draftProject.defaultBranch}
                  </bdi>
                )}
              </div>

              <QuickStartCards thread={virtualDraftThread} project={draftProject} />
            </div>
          </div>
        </div>

        {preparing && (
          <div className="conversation-column">
            <div className="turn-working-indicator">
              <span className="turn-working-label" role="status">
                <Loader2 size={14} className="spin" />{t("preparingTurn")}
              </span>
              <StopTurnButton threadId={virtualDraftThread.threadId} />
            </div>
          </div>
        )}
        <Composer
          key={virtualDraftThread.threadId}
          thread={virtualDraftThread}
          project={draftProject}
          isTurnRunning={false}
        />
      </div>
    );
  }

  if (!thread) {
    return (
      <div className="empty-state">
        <div className="empty-state-icon">
          <Sparkles size={22} />
        </div>
        <h3>{t("noThreadSelectedTitle")}</h3>
        <p>{t("noThreadSelectedSubtitle")}</p>
        <div className="empty-state-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => storeActions.startDraftThread(null)}
          >
            <Plus size={14} />
            <span>{t("newChat")}</span>
          </button>
          {!hasProjects && (
            <button
              type="button"
              className="btn"
              onClick={() => storeActions.openModal("project", null)}
            >
              <FolderPlus size={14} />
              <span>{t("newProject")}</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="proto-layout">
    <div className="conversation-shell">
      <ComputerPipPreview threadId={thread.threadId} />
      {prototypes.error && <div className="prototype-error" role="status">
        <span>{locale === "zh-CN" ? "原型列表读取失败：" : "Cannot load prototypes: "}{prototypes.error}</span>
        <button type="button" className="btn btn-xs" onClick={prototypes.reload}>{t("retryLoad")}</button>
      </div>}
      <div className="conversation-body-wrap">
        {!loaded && turns.length === 0 ? (
          <div className="empty-state">
            {loaded === false ? (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void storeActions.loadTurns(thread.threadId)}
              >
                {t("retryLoad")}
              </button>
            ) : (
              <p>{t("loadingHistory")}</p>
            )}
          </div>
        ) : turns.length === 0 ? (
          <div className="empty-state empty-state-chat">
            <div className="empty-state-inner">
              <div className="empty-state-hero">
                <div className="empty-state-icon">
                  {project?.ssh ? <Server size={22} /> : <Sparkles size={22} />}
                </div>
                {isDirectChat ? (
                  <span className="branch-pill direct-chat-pill" title={t("directChatHint")}>
                    <MessageSquare size={11} />
                    <span>{t("directChat")}</span>
                  </span>
                ) : project ? (
                  <span className="branch-pill draft-project-pill" title={project.repoRootPath}>
                    <Folder size={11} />
                    <span>{project.name}</span>
                  </span>
                ) : null}
                <h3>
                  {isDirectChat
                    ? t("emptyDirectChatTitle")
                    : project
                      ? t("emptyProjectDraftTitle", { project: project.name })
                      : t("emptyChatTitle")}
                </h3>
                <p>
                  {project?.ssh
                    ? t("sshEmpty", { host: project.ssh.address })
                    : isBuiltinAgent(thread.activeAgentId, customAgents)
                    ? t(isDirectChat ? "ollieDirectHint" : "ollieProjectHint")
                    : isDirectChat
                    ? t("emptyDirectChatSubtitle")
                    : t("emptyChatSubtitle")}
                </p>
                {project?.ssh && (
                  <bdi dir="ltr" className="mono ssh-path">
                    {project.repoRootPath}
                    {project.defaultBranch && " · " + project.defaultBranch}
                  </bdi>
                )}
              </div>

              <QuickStartCards thread={thread} project={project} busy={busy} />
            </div>
          </div>
        ) : conversationView === "trajectory" ? (
          <ErrorBoundary scope="trajectory" resetKey={thread.threadId}>
            <Suspense fallback={<div className="empty-state"><p>{t("loadingHistory")}</p></div>}>
              <TrajectoryView
                threadId={thread.threadId}
                threadTitle={thread.title}
                turns={turns}
                allowDiff={allowDiff}
                onViewDiff={handleViewDiff}
                onOpenFile={handleOpenFile}
                onAtBottomChange={setAtBottom}
                footer={historyFooter}
              />
            </Suspense>
          </ErrorBoundary>
        ) : history}
      </div>

      {saveFailure && (
        <div className="pending-gate-banner" role="alert">
          <span>{locale === "zh-CN"
            ? "本轮已执行，但结果尚未保存。队列已暂停，请勿关闭应用。"
            : "This turn ran but its result is not saved. The queue is paused; keep the app open."}
            {" "}{saveFailure.error}</span>
          <button className="btn" onClick={() => void storeActions.retryTurnSave(thread.threadId)}>
            {locale === "zh-CN" ? "重试保存（不重新执行）" : "Retry save (no rerun)"}
          </button>
        </div>
      )}

      {!runningTurn && (preparing || (isTurnRunning && !loaded)) && (
        <div className="conversation-column">
          <div className="turn-working-indicator">
            <span className="turn-working-label" role="status">
              <Loader2 size={14} className="spin" />
              {preparing?.kind === "review"
                ? t("reviewQueued", {
                    agent: getAgentMeta(preparing.agentId, customAgents).name,
                    seq: preparing.turnSeq,
                  })
                : t("preparingTurn")}
            </span>
            <StopTurnButton threadId={thread.threadId} />
          </div>
        </div>
      )}

      {!atBottom && (threadApprovals.length > 0 || threadQuestions.length > 0) && (
        <div className="pending-gate-banner" role="alert">
          <div className="pending-gate-banner-copy">
            {threadApprovals.length > 0 ? (
              <ShieldAlert size={14} />
            ) : (
              <HelpCircle size={14} />
            )}
            <span>
              {[
                threadApprovals.length && t("pendingApprovalBanner", { count: threadApprovals.length }),
                threadQuestions.length && t("pendingQuestionBanner", { count: threadQuestions.length }),
              ].filter(Boolean).join(" · ")}
            </span>
          </div>
          <button
            type="button"
            className="btn btn-xs btn-primary"
            onClick={handleJumpToPending}
          >
            {t("jumpToApproval")}
          </button>
        </div>
      )}

      <OllieTurnControls
        key={"control-" + thread.threadId}
        threadId={thread.threadId}
        turn={runningTurn?.status === "running" && isBuiltinAgent(runningTurn.agentId, customAgents)
          ? runningTurn : null}
        awaitingApproval={threadApprovals.some(gate => gate.turnId === runningTurn?.turnId)}
      />
      <Composer
        key={thread.threadId}
        thread={thread}
        project={project}
        isTurnRunning={isTurnRunning}
        prototypeTarget={prototypes.target}
        prototypeTargets={prototypes.targets}
        removePrototypeTarget={prototypes.removeTarget}
        clearPrototypeTarget={prototypes.clearTargets}
        activePrototypePanel={prototypes.panel}
        prototypeCount={prototypes.latestByPrototype.length}
        prototypeLatestVersion={
          prototypes.panel
            ? prototypes.latestByPrototype.find(p => p.prototypeId === prototypes.panel!.prototypeId)?.version
            : undefined
        }
      />
    </div>
    {prototypes.panel && <PrototypeCanvas
      key={JSON.stringify([thread.threadId, prototypes.panel.prototypeId])}
      catalog={prototypes}
      item={prototypes.panel}
      busy={busy || reEditSeq != null}
      project={project}
      canEdit={canEditPrototype}
      canImplement={canImplementPrototype}
      isBuiltin={effectiveIsBuiltin || prototypeMcpAvailable}
      executionMode={effectiveExecutionMode}
      onSwitchMode={handleSwitchMode}
    />}
    </div>
  );
};
