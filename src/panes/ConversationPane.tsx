import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { convertFileSrc } from "@tauri-apps/api/core";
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
  CheckCircle2,
  Circle,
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
  AlertCircle,
  ExternalLink,
  X,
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
import { pushToast, storeActions, useStoreSelector } from "../ipc/store";
import { approvalChoices } from "../ipc/approvals";
import { composerDrafts } from "../ipc/drafts";
import { builtinModelName, isBuiltinAgent, limitedChatgptVersion } from "../ipc/builtin";
import { ChatgptUsageButton } from "../components/ChatgptUsageButton";
import { historyActions, isThreadRunning, reviewerForTurn, shouldShowContextTag } from "../ipc/collaboration";
import {
  formatEffortLabel,
  getAgentMeta,
  isAgentEnabled,
  isAgentInstalled,
  resolveTurnHeaderMeta,
} from "../utils/agents";
import { extractFileRefFromSummary, joinWorkspacePath } from "../utils/filePaths";
import {
  resolveEffectiveToolCallStatus,
  summarizeTurnToolCalls,
} from "../utils/toolSummary";
import type {
  AgentDoctorItem,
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
import { ApprovalCard } from "../components/ApprovalCard";
import { QuestionCard } from "../components/QuestionCard";
import { TurnList } from "../components/TurnList";
import { Composer } from "../components/Composer";
import { QuickStartCards } from "../components/QuickStartCards";
import { useProjectAgents } from "../components/useProjectAgents";
import { useSshOnline } from "../components/SshStatus";

const EMPTY_TURNS: TurnRecord[] = [];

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
  turnStatus: TurnRecord["status"];
  isTurnRunning: boolean;
  onOpenFile?: (click: MarkdownFileClick) => void;
}> = React.memo(({ call, turnStatus, isTurnRunning, onOpenFile }) => {
  const { t } = useI18n();
  const effectiveStatus = resolveEffectiveToolCallStatus(
    call.status,
    turnStatus,
    isTurnRunning
  );
  const isProblem = effectiveStatus === "failed" || effectiveStatus === "denied";
  const [open, setOpen] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const activity = call.name === "subAgentActivity";
  const collaboration = call.name === "collabAgentToolCall";
  const label = activity ? t("subAgentActivity") : collaboration ? t("subAgentCollaboration") : call.name;
  const timestamp = open && formatTurnTimestamp(call.startedAt);
  const fileRef = useMemo(
    () => (onOpenFile ? extractFileRefFromSummary(call.inputSummary) : null),
    [call.inputSummary, onOpenFile]
  );
  const screenshotPath = useMemo(
    () => extractScreenshotPath(call.name, call.outputPreview),
    [call.name, call.outputPreview]
  );
  const screenshot = useToolScreenshotSrc(
    open || lightboxOpen ? screenshotPath : null
  );
  const showStatusBadge = effectiveStatus !== "completed";
  const [statusClass, statusText] = {
    completed: ["badge-neutral", t("turnStatusCompleted")],
    running: ["badge-running", t("turnStatusRunning")],
    failed: ["badge-danger", t("turnStatusFailed")],
    denied: ["badge-danger", t("toolDenied")],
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
  canStop: boolean;
  remote: boolean;
  busy: boolean;
  hasQueue: boolean;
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
  onOpenFile?: (click: MarkdownFileClick) => void;
}

const TurnView: React.FC<TurnViewProps> = React.memo(
  ({
    turn,
    canStop,
    remote,
    busy,
    hasQueue,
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
    onOpenFile,
  }) => {
    const { locale, t } = useI18n();
    const isRunning = turn.status === "running" || turn.status === "pending";
    const planLimit = limitedChatgptVersion(turn, customAgents) !== null;
    const hasThinking = Boolean(turn.reasoningText) || turn.planItems.length > 0;
    const showThinking = isRunning && hasThinking && !turn.assistantText;
    const [reasoningOpen, setReasoningOpen] = useState(showThinking);
    const userToggledReasoning = useRef(false);
    const [toolsOpen, setToolsOpen] = useState(false);
    const [copiedPrompt, setCopiedPrompt] = useState(false);
    const [copiedAnswer, setCopiedAnswer] = useState(false);
    const promptCopyTimer = useRef<number | null>(null);
    const answerCopyTimer = useRef<number | null>(null);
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
    const from = turn.handoffFromAgentId;
    const agentMeta = getAgentMeta(turn.agentId, customAgents);
    const builtinModel = useStoreSelector((s) =>
      isBuiltinAgent(turn.agentId, customAgents) ? builtinModelName(s.llmConfig, turn.modelId) : null
    );

    useEffect(() => {
      return () => {
        if (promptCopyTimer.current !== null) window.clearTimeout(promptCopyTimer.current);
        if (answerCopyTimer.current !== null) window.clearTimeout(answerCopyTimer.current);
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

    useEffect(() => {
      if (userToggledReasoning.current) return;
      setReasoningOpen(showThinking);
    }, [showThinking]);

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

    const completedPlans = turn.planItems.filter((p) => p.status === "completed").length;
    const {
      runningTools,
      failedTools,
      recoveredErrors,
      activePreviewTool,
    } = summarizeTurnToolCalls(turn.toolCalls, turn.status, isRunning);
    const compactTokenText = turn.usage
      ? `${formatTokenMetric(turn.usage.inputTokens + turn.usage.outputTokens)} tok`
      : null;

    const statusTone = isRunning
      ? "running"
      : turn.status === "completed"
        ? "completed"
        : turn.status === "cancelled"
          ? "cancelled"
          : "failed";
    const statusLabel = isRunning
      ? t("turnStatusRunning")
      : turn.status === "completed"
        ? t("turnStatusCompleted")
        : turn.status === "cancelled"
          ? t("turnStatusCancelled")
          : t("turnStatusFailed");

    const toolOpsLabel =
      turn.toolCalls.length === 1
        ? t("toolOperationsSingle")
        : t("toolOperationsCount", { count: turn.toolCalls.length });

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
            turn.prompt && (
              <>
                <div className="user-bubble">
                  <MarkdownView content={turn.prompt} />
                </div>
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
              </>
            )
          )}

          {turn.steeringNotes.length > 0 && (
            <div className="steering-pills">
              {turn.steeringNotes.map((note, idx) => (
                <div key={idx} className="steering-pill">
                  <span className="steering-label">
                    <Compass size={11} />
                    {t("steeringNote")}:
                  </span>
                  <MarkdownView content={note} />
                </div>
              ))}
            </div>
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
                </div>
              </div>
            </div>

            {statusTone !== "completed" && (
              <span className={`turn-status-pill ${statusTone}`}>
                <span className="turn-status-dot" aria-hidden="true" />
                <span>{statusLabel}</span>
              </span>
            )}
          </div>

          <div className="assistant-card-body">
            {/* Collapsible Thinking & Progress Timeline */}
            {hasThinking && (
              <div className="turn-inset-panel thinking-panel">
                <button
                  type="button"
                  className="turn-inset-header"
                  aria-expanded={reasoningOpen}
                  onClick={() => {
                    userToggledReasoning.current = true;
                    setReasoningOpen((v) => !v);
                  }}
                >
                  <span className="turn-inset-title">
                    {reasoningOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span>{t("thinkingAndProgress")}</span>
                  </span>
                  <span className="turn-inset-status">
                    {isRunning
                      ? t("thinkingLiveUpdating")
                      : turn.planItems.length > 0
                        ? `${completedPlans}/${turn.planItems.length}`
                        : t("thinkingProcessRecord")}
                  </span>
                </button>

                {reasoningOpen && (
                  <div className="turn-inset-body">
                    <div className="turn-inset-content">
                      {turn.reasoningText && (
                        <div className="thinking-section">
                          <div className="thinking-notes">{turn.reasoningText}</div>
                        </div>
                      )}

                      {turn.planItems.length > 0 && (
                        <div
                          className={`thinking-section${turn.reasoningText ? " with-sep" : ""}`}
                        >
                          <div className="turn-inset-sublabel-row">
                            <span className="turn-inset-sublabel">{t("taskPlan")}</span>
                            {isRunning && (
                              <span className="turn-inset-count mono">
                                {completedPlans}/{turn.planItems.length}
                              </span>
                            )}
                          </div>
                          <div className="thinking-plan-list">
                            {turn.planItems.map((item) => (
                              <div
                                key={item.id}
                                className={`plan-item${item.status === "completed" ? " completed" : ""}`}
                              >
                                {item.status === "completed" ? (
                                  <CheckCircle2
                                    size={13.5}
                                    style={{ color: "var(--status-ok)", flexShrink: 0 }}
                                  />
                                ) : item.status === "in_progress" ? (
                                  <Loader2
                                    size={13.5}
                                    className="spin"
                                    style={{ color: "var(--status-running)", flexShrink: 0 }}
                                  />
                                ) : (
                                  <Circle
                                    size={13.5}
                                    style={{ color: "var(--ink-muted)", flexShrink: 0 }}
                                  />
                                )}
                                <span>{item.title}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Collapsible Tool Operations Timeline with Live Rolling Preview */}
            {turn.toolCalls.length > 0 && (
              <div className="turn-inset-panel tool-ops-panel">
                <button
                  type="button"
                  className="turn-inset-header"
                  aria-expanded={toolsOpen}
                  onClick={() => setToolsOpen((v) => !v)}
                >
                  <span className="turn-inset-title">
                    {toolsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span>{toolOpsLabel}</span>
                    {!toolsOpen && activePreviewTool && (
                      <span className="tool-ops-live-preview mono">
                        <span className="tool-ops-preview-name">
                          {activePreviewTool.name === "subAgentActivity"
                            ? t("subAgentActivity")
                            : activePreviewTool.name === "collabAgentToolCall"
                              ? t("subAgentCollaboration")
                              : activePreviewTool.name}
                        </span>
                        {activePreviewTool.inputSummary && (
                          <span className="tool-ops-preview-arg">
                            {activePreviewTool.inputSummary}
                          </span>
                        )}
                      </span>
                    )}
                  </span>
                  <span className="tool-ops-header-badges">
                    {failedTools.length > 0 && (
                      <span
                        className={`badge ${recoveredErrors ? "badge-warn" : "badge-danger"}`}
                        title={recoveredErrors ? t("toolRecoveredErrorsHint") : undefined}
                      >
                        <AlertCircle size={11} />
                        <span>
                          {recoveredErrors
                            ? t("toolRecoveredErrorsCount", { count: failedTools.length })
                            : t("toolErrorsCount", { count: failedTools.length })}
                        </span>
                      </span>
                    )}
                    {runningTools.length > 0 && (
                      <span
                        className="tool-ops-active-badge"
                        title={runningTools.map((c) => c.name).join(", ")}
                      >
                        <span className="tool-ops-active-dot" aria-hidden="true" />
                        <span>
                          {t("toolsRunningCount", { count: runningTools.length })}
                        </span>
                      </span>
                    )}
                  </span>
                </button>

                {toolsOpen && (
                  <div className="turn-inset-body">
                    <div className="tool-ops-list">
                      {turn.toolCalls.map((call) => (
                        <ToolCallItem
                          key={call.callId}
                          call={call}
                          turnStatus={turn.status}
                          isTurnRunning={isRunning}
                          onOpenFile={onOpenFile}
                        />
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {turn.assistantText && (
              <MarkdownView
                content={turn.assistantText}
                streaming={isRunning}
                onOpenFile={onOpenFile}
              />
            )}

            {isRunning && (
              <div className={turn.assistantText ? "turn-meta-bar is-live" : "turn-working-indicator"}>
                <span className={turn.assistantText ? "turn-working-inline" : "turn-working-label"} role="status">
                  <span className="working-dots" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  <span>
                    {reviewSeq != null
                      ? t("reviewing", { agent: agentMeta.name, seq: reviewSeq })
                      : t(turn.assistantText ? "runningLabel" : "workingOnTask")}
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

            {turn.status === "failed" && turn.errorMessage && (
              <div className="turn-error-banner">
                <span className="turn-error-text" title={planLimit ? turn.errorMessage : undefined}>
                  {planLimit ? t("chatgptUsageLimit") : turn.errorMessage}
                </span>
                {planLimit ? <ChatgptUsageButton className="btn btn-xs btn-primary" /> : canRetry && (
                  <button
                    type="button"
                    className="btn btn-xs btn-danger turn-retry-btn"
                    disabled={busy}
                    title={t("retryTurnHint")}
                    onClick={() => onRetry(turn)}
                  >
                    <RotateCw size={12} />
                    <span>{t("retryTurn")}</span>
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
                  {canRetry && (
                      <button
                        type="button"
                        className="btn btn-xs turn-meta-retry-btn"
                        disabled={busy}
                        title={t("retryTurnHint")}
                        onClick={() => onRetry(turn)}
                      >
                        <RotateCw size={12} />
                        <span>{t("retryTurn")}</span>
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

                {(durationText || compactTokenText) && (
                  <div className="turn-meta-stats">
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

export const ConversationPane: React.FC = () => {
  const { t } = useI18n();
  const activeThreadId = useStoreSelector((s) => s.activeThreadId);
  const draftThread = useStoreSelector((s) => s.draftThread);
  const thread = useStoreSelector((s) =>
    s.threads.find((th) => th.threadId === s.activeThreadId)
  );
  const projects = useStoreSelector((s) => s.projects);
  const turns = useStoreSelector((s) =>
    s.activeThreadId ? s.turnsByThread[s.activeThreadId] ?? EMPTY_TURNS : EMPTY_TURNS
  );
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

  const isDirectChat = !!thread && thread.projectId === null;
  const project =
    thread && thread.projectId
      ? projects.find((p) => p.projectId === thread.projectId)
      : undefined;
  const { customAgents, doctorItems, agentOverrides } = useProjectAgents(project?.ssh);
  const draftProject =
    draftThread && draftThread.projectId
      ? projects.find((p) => p.projectId === draftThread.projectId)
      : undefined;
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

  const modalOpen = useStoreSelector((s) => s.activeModal !== null);
  const preferredIde = useStoreSelector((s) => s.settings.preferredIde);
  const [atBottom, setAtBottom] = useState(true);
  const [scrollBottomSignal, setScrollBottomSignal] = useState(0);

  const handleViewDiff = useCallback((seq: number) => {
    storeActions.toggleDiffDrawer(true, { turnSeq: seq });
  }, []);

  const handleRetry = useCallback(
    (turn: TurnRecord) => {
      if (!thread) return;
      if ((isBuiltinAgent(turn.agentId, customAgents) || isBuiltinAgent(thread.activeAgentId, customAgents)) &&
          (turn.agentId !== thread.activeAgentId || !turn.modelId || turn.modelId !== thread.activeModelId)) {
        pushToast(t("ollieRetryChanged"), "warn");
        return;
      }
      void storeActions.sendMessage({
        threadId: thread.threadId,
        prompt: turn.prompt,
        agentId: thread.activeAgentId,
        modelId: thread.activeModelId ?? null,
        reasoningEffort: isBuiltinAgent(turn.agentId, customAgents) ? turn.reasoningEffort : thread.reasoningEffort ?? null,
        inferenceSpeed: thread.inferenceSpeed ?? null,
        executionMode: thread.executionMode,
        attachments: turn.attachments.length > 0 ? turn.attachments : undefined,
      });
    },
    [thread, customAgents, t]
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

  // Inline Fail-Closed keyboard shortcuts when viewing Chat with a pending local approval
  useEffect(() => {
    if (modalOpen || threadApprovals.length === 0 || project?.ssh) return;
    const current = threadApprovals[0];
    if (!current) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const { profile, canAllow, canAllowTurn, canRemember } = approvalChoices(current);
      if (profile && ev.key !== "d") return;
      if (ev.key === "A" && ev.shiftKey && canRemember) {
        ev.preventDefault();
        void storeActions.resolveApproval(current.approvalId, "allow_always");
      } else if (ev.key === "t" && !ev.shiftKey && canAllowTurn) {
        ev.preventDefault();
        void storeActions.resolveApproval(current.approvalId, "allow_turn");
      } else if (ev.key === "a" && !ev.shiftKey && canAllow) {
        ev.preventDefault();
        void storeActions.resolveApproval(current.approvalId, "allow");
      } else if (ev.key === "d") {
        ev.preventDefault();
        void storeActions.resolveApproval(current.approvalId, "deny");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modalOpen, threadApprovals, project?.ssh]);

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
  const threadActiveModelId = thread?.activeModelId?.trim() || null;
  const online = useSshOnline(project?.ssh);
  const allowDiff = !isDirectChat && online;
  const historyFooter = useMemo(
    () =>
      threadApprovals.length > 0 || threadQuestions.length > 0 ? (
        <>
          {threadApprovals.map((appr, idx) => (
            <ApprovalCard key={appr.approvalId} approval={appr} focused={idx === 0} />
          ))}
          {threadQuestions.map((ques) => (
            <QuestionCard key={ques.questionId} question={ques} />
          ))}
        </>
      ) : undefined,
    [threadApprovals, threadQuestions]
  );
  const history = useMemo(() => activeThreadId && turns.length ? (
    <TurnList
      key={activeThreadId}
      threadId={activeThreadId}
      turns={turns}
      navigate
      targetSeq={scrollToTurnSeq}
      onAtBottomChange={setAtBottom}
      scrollToBottomSignal={scrollBottomSignal}
      renderTurn={(turn) => {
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
          <TurnView
            key={turn.turnId}
            turn={turn}
            canStop={turn === runningTurn}
            remote={!!project?.ssh}
            busy={busy || !online}
            hasQueue={hasQueue}
            allowDiff={allowDiff}
            {...historyActions(turn, turns, project, worktreePath)}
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
            onOpenFile={handleOpenFile}
          />
        );
      }}
      footer={historyFooter}
    />
  ) : null, [
    activeThreadId, turns, runningTurn, scrollToTurnSeq, scrollBottomSignal, busy, hasQueue, online, allowDiff, project, worktreePath,
    reEditSeq, customAgents, doctorItems, discoveredModels, agentOverrides, threadActiveAgentId, threadActiveModelId,
    handleFork, handleRevert, handleViewDiff, handleRetry, handleOpenFile, historyFooter,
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
          {projects.length === 0 && (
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
    <div className="conversation-shell">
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
        ) : history}
      </div>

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
              {threadApprovals.length > 0
                ? t("pendingApprovalBanner", { count: threadApprovals.length })
                : t("pendingQuestionBanner", { count: threadQuestions.length })}
            </span>
          </div>
          <button
            type="button"
            className="btn btn-xs btn-primary"
            onClick={() => setScrollBottomSignal((n) => n + 1)}
          >
            {t("jumpToApproval")}
          </button>
        </div>
      )}

      <Composer
        key={thread.threadId}
        thread={thread}
        project={project}
        isTurnRunning={isTurnRunning}
      />
    </div>
  );
};
