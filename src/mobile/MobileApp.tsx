import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  BatteryCharging,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  FileDiff,
  GitBranch,
  Image as ImageIcon,
  KeyRound,
  Laptop,
  Layers,
  Lock,
  MessageSquare,
  Monitor,
  Moon,
  PanelLeft,
  Plus,
  QrCode,
  Radio,
  RefreshCw,
  RotateCcw,
  ScanLine,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Wifi,
  X,
} from "lucide-react";
import type {
  AgentExecutionMode,
  ApprovalRequest,
  AttachmentRef,
  DiffFileStatus,
  LandingPreview,
  PrototypeSummary,
  QuestionRequest,
  ThreadRecord,
  TurnRecord,
  WorktreeDiffResponse,
} from "../ipc/types.ts";
import {
  applyCoalescedDeltasToTurns,
  applyControlEvent,
  applyStreamEventToTurns,
  canLowerModeTo,
  canWriteToDesktop,
  createStreamingDeltaBuffer,
  doesEventMutateSnapshot,
  EXECUTION_MODE_ORDER,
  isProjectInteractive,
  isTurnActive,
  mergeFetchedTurns,
  mergeReceiptStage,
  type MessageSendReceipt,
  type MobileConnectionState,
  type RemoteBootstrapSnapshot,
  type StreamingDeltaBuffer,
  type TurnsByThread,
} from "./model.ts";
import {
  connectPinnedHost,
  disconnectHost,
  discoverLanHosts,
  getMobileConnectionState,
  isMobileTauriRuntime,
  mobileRpc,
  pairWithPin,
  pairWithQr,
  remoteApi,
  resumeConnection,
  subscribeMobileDeepLinks,
  subscribeMobileEvents,
  type DiscoveredLanHost,
} from "./transport.ts";
import { MobileMarkdown } from "./MobileMarkdown.tsx";
import { OllieMark } from "./OllieMark.tsx";
import { QrScannerModal } from "./QrScannerModal.tsx";
import { SessionDrawer } from "./SessionDrawer.tsx";
import { ToolTimeline } from "./ToolTimeline.tsx";

const PINNED_HOST_KEY = "ollie:mobile:pinnedHost";
const THEME_STORAGE_KEY = "ollie:theme";

type MobileTheme = "light" | "dark";
type AuthedTab = "chat" | "pending" | "diff" | "device";

interface MobileNotice {
  tone: "error" | "warn" | "ok";
  title?: string;
  text: string;
}

interface StoredPinnedHost {
  host: NonNullable<MobileConnectionState["host"]>;
  endpoints: string[];
}

function formatCodedError(code: string | null, detail: string): string {
  switch (code) {
    case "host_offline":
      return `无法连接桌面端（${detail}）。请确认 iPhone 与 Mac 在同一 Wi-Fi、Mac 已开启「设置 → 远程控制」，并已在系统设置中允许 Ollie Mobile 访问「本地网络」。`;
    case "invalid_input":
      return `配对码无效或格式错误（${detail}），请在桌面端重新生成配对二维码后再试。`;
    case "identity_changed":
      return `桌面公钥认证失败（${detail}），请重新扫码配对。`;
    case "unauthorized":
    case "forbidden":
      return `桌面端拒绝了连接或配对码已过期（${detail}），请在桌面端重新生成配对码。`;
    case "delivery_unknown":
    case "resync_required":
      return `局域网同步中断（${detail}），请稍后重试。`;
    default:
      return code && detail ? `[${code}] ${detail}` : detail;
  }
}

function formatMobileError(err: unknown): string {
  if (err == null) return "未知错误，请稍后重试。";
  if (typeof err === "string") {
    const trimmed = err.trim();
    if (!trimmed) return "请求失败，请重试。";
    const m = trimmed.match(/^\[([a-z_]+)\]\s*(.*)$/i);
    if (m) return formatCodedError(m[1]?.toLowerCase() ?? null, m[2] ?? trimmed);
    return trimmed;
  }
  if (err instanceof Error) {
    const rawMsg = (err.message || String(err)).trim();
    const codeProp =
      "code" in err && typeof (err as { code?: unknown }).code === "string"
        ? (err as { code: string }).code
        : null;
    if (codeProp) return formatCodedError(codeProp, rawMsg);
    const m = rawMsg.match(/^\[([a-z_]+)\]\s*(.*)$/i);
    if (m) return formatCodedError(m[1]?.toLowerCase() ?? null, m[2] ?? rawMsg);
    return rawMsg;
  }
  if (typeof err === "object") {
    const obj = err as Record<string, unknown>;
    const inner =
      obj.error && typeof obj.error === "object"
        ? (obj.error as Record<string, unknown>)
        : obj;
    const code = typeof inner.code === "string" ? inner.code : null;
    const msg = typeof inner.message === "string" ? inner.message : null;
    if (code || msg) {
      return formatCodedError(code, msg ?? code ?? "");
    }
    try {
      return JSON.stringify(err);
    } catch {
      return "请求发生异常，请重试。";
    }
  }
  return String(err);
}

const FORWARD_PHASE_RANK: Partial<Record<MobileConnectionState["phase"], number>> = {
  connecting: 1,
  pairing_pending: 2,
  resyncing: 3,
  ready: 4,
};

/** Monotonic merge preventing stale invoke returns from overwriting newer state events. */
function mergeConnectionState(
  prev: MobileConnectionState,
  next: MobileConnectionState
): MobileConnectionState {
  if (next.connectionGeneration < prev.connectionGeneration) {
    return prev;
  }
  if (next.connectionGeneration === prev.connectionGeneration) {
    const prevRank = FORWARD_PHASE_RANK[prev.phase];
    const nextRank = FORWARD_PHASE_RANK[next.phase];
    if (
      prevRank !== undefined &&
      nextRank !== undefined &&
      prevRank >= 3 &&
      nextRank < 3
    ) {
      return prev;
    }
    if (prev.phase === "revoked" && nextRank !== undefined && nextRank < 3) {
      return prev;
    }
  }
  return next;
}

function loadPinnedHost(): StoredPinnedHost | null {
  try {
    const raw = localStorage.getItem(PINNED_HOST_KEY);
    return raw ? (JSON.parse(raw) as StoredPinnedHost) : null;
  } catch {
    return null;
  }
}

function savePinnedHost(val: StoredPinnedHost | null) {
  try {
    if (val) localStorage.setItem(PINNED_HOST_KEY, JSON.stringify(val));
    else localStorage.removeItem(PINNED_HOST_KEY);
  } catch {
    // ignore storage limits
  }
}

function resolveInitialTheme(): MobileTheme {
  try {
    const attr = document.documentElement.dataset.theme;
    if (attr === "dark" || attr === "light") return attr;
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "dark" || saved === "light") return saved;
    if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) {
      return "dark";
    }
  } catch {
    // ignore storage/media errors
  }
  return "light";
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function getAgentColorVar(agentId: string): string {
  switch (agentId) {
    case "codex":
      return "var(--agent-codex)";
    case "claude":
      return "var(--agent-claude)";
    case "antigravity":
      return "var(--agent-antigravity)";
    case "dsh":
      return "var(--agent-dsh)";
    case "ollie":
      return "var(--accent)";
    default:
      return "var(--agent-custom)";
  }
}

function formatAgentName(agentId: string): string {
  switch (agentId) {
    case "codex":
      return "Codex";
    case "claude":
      return "Claude";
    case "antigravity":
      return "Antigravity";
    case "ollie":
      return "Ollie";
    case "dsh":
      return "DSH";
    default:
      return agentId;
  }
}

function diffStatusGlyph(status: DiffFileStatus): string {
  switch (status) {
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    default:
      return "M";
  }
}

function classifyPatchLine(line: string): "add" | "del" | "hunk" | "meta" | "ctx" {
  if (line.startsWith("@@")) return "hunk";
  if (
    line.startsWith("diff --git") ||
    line.startsWith("index ") ||
    line.startsWith("--- ") ||
    line.startsWith("+++ ") ||
    line.startsWith("new file mode") ||
    line.startsWith("deleted file mode") ||
    line.startsWith("rename ")
  ) {
    return "meta";
  }
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "ctx";
}

function pickInitialThreadId(snap: RemoteBootstrapSnapshot): string | null {
  if (snap.threads.length === 0) return null;
  const threadIds = new Set(snap.threads.map((t) => t.threadId));
  for (const ap of snap.pendingApprovals) {
    if (threadIds.has(ap.threadId)) return ap.threadId;
  }
  for (const q of snap.pendingQuestions) {
    if (threadIds.has(q.threadId)) return q.threadId;
  }
  for (const rt of snap.runningTurns) {
    if (threadIds.has(rt.threadId)) return rt.threadId;
  }
  return snap.threads[0]?.threadId ?? null;
}

const MODE_LABELS: Record<AgentExecutionMode, string> = {
  plan: "Plan",
  supervised: "Supervised",
  accept_edits: "AcceptEdits",
  auto: "Auto",
};

export const MobileApp: React.FC = () => {
  const [theme, setTheme] = useState<MobileTheme>(() => resolveInitialTheme());
  const [conn, setConn] = useState<MobileConnectionState>({
    phase: "unpaired",
    linkReady: false,
    controlReady: false,
    connectionGeneration: 0,
    host: null,
    deviceId: null,
    activeEndpoint: null,
    serverEpoch: null,
    lastCursor: 0,
    latencyMs: null,
    reconnecting: false,
    reconnectAttempt: 0,
    sasCode: null,
    lastError: null,
  });
  const [snapshot, setSnapshot] = useState<RemoteBootstrapSnapshot | null>(null);
  const [activeTab, setActiveTab] = useState<AuthedTab>("chat");
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [turnsByThread, setTurnsByThread] = useState<TurnsByThread>({});
  const [diffByThread, setDiffByThread] = useState<Record<string, WorktreeDiffResponse>>({});
  const [collapsedDiffFiles, setCollapsedDiffFiles] = useState<Record<string, boolean>>({});
  const [prototypesByThread, setPrototypesByThread] = useState<Record<string, PrototypeSummary[]>>({});
  const [receipts, setReceipts] = useState<Record<string, MessageSendReceipt>>({});

  // Pairing states — default to LAN discovery ("mdns")
  const [pairMode, setPairMode] = useState<"mdns" | "qr" | "ip">("mdns");
  const [scannerOpen, setScannerOpen] = useState(false);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [recheckingPairing, setRecheckingPairing] = useState(false);
  const [qrInput, setQrInput] = useState("");
  const [discovered, setDiscovered] = useState<DiscoveredLanHost[]>([]);
  const [scanning, setScanning] = useState(false);
  const [manualEndpoint, setManualEndpoint] = useState("");
  const [manualPubkey, setManualPubkey] = useState("");
  const [pinInput, setPinInput] = useState("");
  const [notice, setNotice] = useState<MobileNotice | null>(null);

  // Thread composer, attachments, queue, auto-scroll, sheets
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [draft, setDraft] = useState("");
  const [stagedAttachments, setStagedAttachments] = useState<AttachmentRef[]>([]);
  const [queueExpanded, setQueueExpanded] = useState(false);
  const [stopArmed, setStopArmed] = useState(false);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const [prolongedDisconnect, setProlongedDisconnect] = useState(false);
  const [resumingNow, setResumingNow] = useState(false);
  const [sheet, setSheet] = useState<null | "actions" | "new_thread" | "prototype">(null);
  const [prototypePreview, setPrototypePreview] = useState<{ title: string; html: string } | null>(null);
  const [landPreview, setLandPreview] = useState<LandingPreview | null>(null);
  const [recoveryPreview, setRecoveryPreview] = useState<{
    stamp: unknown;
    changes: Array<{ path: string; status: string }>;
  } | null>(null);
  const [newThreadProject, setNewThreadProject] = useState<string | null>(null);
  const [newThreadAgent, setNewThreadAgent] = useState("codex");
  const [targetSeenMap, setTargetSeenMap] = useState<Record<string, boolean>>({});
  const [questionAnswers, setQuestionAnswers] = useState<Record<string, string[]>>({});
  const [questionFreeText, setQuestionFreeText] = useState<Record<string, string>>({});

  const photoInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const diffFileRefs = useRef<Record<string, HTMLElement | null>>({});
  const protoIframeRef = useRef<HTMLIFrameElement>(null);
  const sasCardRef = useRef<HTMLElement>(null);

  const pinnedBottomRef = useRef(true);
  const autoScannedRef = useRef(false);
  const activeEndpointRef = useRef<string | null>(null);
  const bootstrappingRef = useRef(false);
  const snapshotMetaRef = useRef<{ serverEpoch: string; cursor: number } | null>(null);
  const deltaBufferRef = useRef<StreamingDeltaBuffer | null>(null);
  const activeThreadIdRef = useRef<string | null>(null);
  activeThreadIdRef.current = activeThreadId;
  const hasSnapshotRef = useRef(false);
  hasSnapshotRef.current = snapshot !== null;
  const resumeTimerRef = useRef<number | null>(null);

  const writable = canWriteToDesktop(conn);
  const pinnedHost = useMemo(() => loadPinnedHost(), [snapshot, conn.phase]);

  const showError = useCallback((err: unknown, title = "连接失败") => {
    setNotice({ tone: "error", title, text: formatMobileError(err) });
  }, []);

  const showWarn = useCallback((text: string) => {
    setNotice({ tone: "warn", text });
  }, []);

  const showOk = useCallback((text: string) => {
    setNotice({ tone: "ok", text });
  }, []);

  const applyConnState = useCallback((incoming: MobileConnectionState) => {
    if (incoming.activeEndpoint) {
      activeEndpointRef.current = incoming.activeEndpoint;
    }
    if (incoming.host && incoming.activeEndpoint) {
      savePinnedHost({ host: incoming.host, endpoints: [incoming.activeEndpoint] });
    }
    setConn((prev) => mergeConnectionState(prev, incoming));
  }, []);

  const applyTheme = useCallback((next: MobileTheme) => {
    setTheme(next);
    try {
      document.documentElement.dataset.theme = next;
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  const toggleTheme = useCallback(() => {
    applyTheme(theme === "dark" ? "light" : "dark");
  }, [theme, applyTheme]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // Auto-disarm 2-tap stop button after 4 seconds
  useEffect(() => {
    if (!stopArmed) return;
    const timer = window.setTimeout(() => setStopArmed(false), 4000);
    return () => window.clearTimeout(timer);
  }, [stopArmed]);

  // Auto-grow multiline composer textarea up to ~5 lines (128px) without clipping empty placeholder
  useEffect(() => {
    const ta = composerTextareaRef.current;
    if (!ta) return;
    if (!draft) {
      ta.style.height = "38px";
      ta.style.overflowY = "hidden";
      return;
    }
    ta.style.height = "auto";
    const nextH = Math.min(ta.scrollHeight, 128);
    ta.style.height = `${Math.max(38, nextH)}px`;
    ta.style.overflowY = ta.scrollHeight > 128 ? "auto" : "hidden";
  }, [draft, activeTab]);

  const refreshDiffForThread = useCallback((threadId: string) => {
    void remoteApi
      .workspaceDiff(threadId)
      .then((res) => {
        setDiffByThread((prev) => ({ ...prev, [threadId]: res.diff }));
      })
      .catch(() => {});
  }, []);

  const hydrateBootstrap = useCallback(
    async (endpointOverride?: string | null, opts?: { silent?: boolean }) => {
      if (bootstrappingRef.current) return;
      bootstrappingRef.current = true;
      try {
        const snap = await remoteApi.bootstrap();
        snapshotMetaRef.current = {
          serverEpoch: snap.serverEpoch,
          cursor: snap.cursor,
        };
        setSnapshot(snap);
        const currentTid = activeThreadIdRef.current;
        const resolvedTid =
          currentTid && snap.threads.some((t) => t.threadId === currentTid)
            ? currentTid
            : pickInitialThreadId(snap);
        if (resolvedTid !== currentTid) {
          setActiveThreadId(resolvedTid);
        }

        // Catch up active thread turns & diff silently after initial connect or background reconnect
        if (resolvedTid) {
          void remoteApi
            .turnsPage(resolvedTid, null, 30)
            .then((fetched) => {
              setTurnsByThread((prev) => ({
                ...prev,
                [resolvedTid]: mergeFetchedTurns(prev[resolvedTid], fetched),
              }));
            })
            .catch(() => {});
          refreshDiffForThread(resolvedTid);
        }

        const ep = endpointOverride ?? activeEndpointRef.current;
        if (snap.host && ep) {
          savePinnedHost({ host: snap.host, endpoints: [ep] });
        }
        setNotice((prev) => (prev?.tone === "error" ? null : prev));
      } catch (err) {
        if (!opts?.silent) {
          showError(err, "同步桌面状态失败");
        }
      } finally {
        bootstrappingRef.current = false;
      }
    },
    [refreshDiffForThread, showError]
  );

  const handleScanDiscover = useCallback(
    async (silentEmpty = false) => {
      setScanning(true);
      try {
        const hosts = await discoverLanHosts(1500);
        setDiscovered(hosts);
        if (hosts.length === 0 && !silentEmpty) {
          showWarn("未在当前 Wi-Fi 发现桌面 Ollie.app，可改用扫码连接或手动输入 IP:端口。");
        }
      } catch (err) {
        if (!silentEmpty) {
          showError(err, "局域网扫描失败");
        }
      } finally {
        setScanning(false);
      }
    },
    [showError, showWarn]
  );

  // Automatically trigger LAN discovery once on mount when unpaired inside the native shell
  useEffect(() => {
    if (autoScannedRef.current) return;
    if (snapshot || conn.phase !== "unpaired") return;
    if (!isMobileTauriRuntime()) return;
    autoScannedRef.current = true;
    void handleScanDiscover(true);
  }, [snapshot, conn.phase, handleScanDiscover]);

  // Subscribe ONCE to Rust mobile shell events and state transitions + 60fps rAF streaming buffer
  useEffect(() => {
    if (!isMobileTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;

    const deltaBuf = createStreamingDeltaBuffer({
      onFlush: (deltas) => {
        if (disposed) return;
        setTurnsByThread((prev) => applyCoalescedDeltasToTurns(prev, deltas));
      },
    });
    deltaBufferRef.current = deltaBuf;

    void getMobileConnectionState()
      .then((st) => {
        if (disposed) return;
        applyConnState(st);
        if (st.lastError) {
          showError(st.lastError);
        }
        if (st.linkReady && (st.phase === "resyncing" || st.phase === "ready")) {
          void hydrateBootstrap(st.activeEndpoint);
        }
      })
      .catch(() => {});

    void subscribeMobileEvents(
      (ev) => {
        if (disposed) return;
        const meta = snapshotMetaRef.current;
        if (!meta) return;

        if (ev.serverEpoch !== meta.serverEpoch) {
          deltaBuf.flush();
          void hydrateBootstrap();
          return;
        }
        if (ev.payload.type === "device_revoked") {
          showError(`访问授权已被桌面端撤销：${ev.payload.reason}`, "授权已撤销");
          return;
        }
        if (ev.payload.type === "scope_changed") {
          setSnapshot((prev) => {
            if (!prev) return prev;
            const res = applyControlEvent(prev, ev);
            if (res.needsResync) void hydrateBootstrap();
            return res.snapshot;
          });
          return;
        }
        if (ev.cursor <= meta.cursor) {
          return;
        }
        meta.cursor = ev.cursor;

        // 1. Update snapshot only when snapshot-level fields actually change (skip pure turn_delta!)
        if (doesEventMutateSnapshot(ev)) {
          setSnapshot((prev) => {
            if (!prev) return prev;
            const res = applyControlEvent(prev, ev);
            if (res.revokedReason) {
              showError(`访问授权已被桌面端撤销：${res.revokedReason}`, "授权已撤销");
            } else if (res.needsResync) {
              void hydrateBootstrap();
            }
            return res.snapshot;
          });
        }

        // 2. Feed 60fps streaming turn reducer / rAF delta coalescer
        if (!deltaBuf.enqueueEvent(ev)) {
          setTurnsByThread((prev) => applyStreamEventToTurns(prev, ev));
        }

        // 3. Keep prototypes & diff counts fresh on real-time events
        if (ev.payload.type === "prototype_changed") {
          const { thread_id, prototype } = ev.payload;
          setPrototypesByThread((prev) => {
            const list = prev[thread_id] ?? [];
            const idx = list.findIndex((p) => p.prototypeId === prototype.prototypeId);
            const nextList = list.slice();
            if (idx >= 0) nextList[idx] = prototype;
            else nextList.unshift(prototype);
            return { ...prev, [thread_id]: nextList };
          });
        } else if (ev.payload.type === "turn_finished") {
          if (ev.payload.turn.threadId === activeThreadIdRef.current) {
            refreshDiffForThread(ev.payload.turn.threadId);
          }
        }
      },
      (nextConn) => {
        if (disposed) return;
        applyConnState(nextConn);
        if (nextConn.phase === "revoked") {
          snapshotMetaRef.current = null;
          setSnapshot(null);
          savePinnedHost(null);
          showError(
            nextConn.lastError ?? "此手机的局域网访问授权已被桌面端撤销，请重新扫码配对。",
            "授权已撤销"
          );
          return;
        }
        if (nextConn.phase === "unpaired") {
          snapshotMetaRef.current = null;
          setSnapshot(null);
        }
        // Stay calm during brief automatic reconnects; surface errors only when not auto-reconnecting
        if (nextConn.lastError && !(hasSnapshotRef.current && nextConn.reconnecting)) {
          showError(nextConn.lastError);
        } else if (nextConn.phase === "ready" || nextConn.phase === "pairing_pending") {
          setNotice((prev) => (prev?.tone === "error" ? null : prev));
        }
        if (nextConn.linkReady && (nextConn.phase === "resyncing" || !nextConn.controlReady)) {
          void hydrateBootstrap(nextConn.activeEndpoint, { silent: hasSnapshotRef.current });
        }
      }
    )
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch((err) => {
        if (!disposed) {
          showError(err, "移动端状态监听初始化失败");
        }
      });

    return () => {
      disposed = true;
      deltaBuf.dispose(false);
      deltaBufferRef.current = null;
      unlisten?.();
    };
  }, [applyConnState, hydrateBootstrap, refreshDiffForThread, showError]);

  // Safety-net: ensure bootstrap runs if link converged before snapshot populated
  useEffect(() => {
    if (!isMobileTauriRuntime()) return;
    if (!snapshot && conn.linkReady && (conn.phase === "resyncing" || conn.phase === "ready")) {
      void hydrateBootstrap(conn.activeEndpoint);
    }
  }, [snapshot, conn.linkReady, conn.phase, conn.activeEndpoint, hydrateBootstrap]);

  // Defense-in-depth polling while awaiting Desktop confirmation or initial bootstrap
  useEffect(() => {
    if (!isMobileTauriRuntime() || snapshot) return;
    if (
      conn.phase !== "pairing_pending" &&
      conn.phase !== "connecting" &&
      conn.phase !== "resyncing"
    ) {
      return;
    }
    let cancelled = false;
    const poll = () => {
      void getMobileConnectionState()
        .then((st) => {
          if (cancelled) return;
          applyConnState(st);
          if (st.lastError && st.phase !== "pairing_pending") {
            showError(st.lastError);
          }
          if (st.linkReady && (st.phase === "resyncing" || st.phase === "ready")) {
            void hydrateBootstrap(st.activeEndpoint);
          }
        })
        .catch(() => {});
    };
    const timer = window.setInterval(poll, 1200);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [snapshot, conn.phase, applyConnState, hydrateBootstrap, showError]);

  // Smoothly scroll the 6-digit SAS verification card into view once pairing connects
  useEffect(() => {
    if (conn.phase === "pairing_pending" && conn.sasCode) {
      sasCardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [conn.phase, conn.sasCode]);

  // Keep UI calm during brief (<1.5s) automatic reconnects; expand alert strip only if prolonged
  useEffect(() => {
    if (!snapshot) {
      setProlongedDisconnect(false);
      return;
    }
    const isTransient =
      conn.phase === "offline" ||
      conn.phase === "connecting" ||
      conn.phase === "resyncing" ||
      Boolean(conn.reconnecting);

    if (!isTransient || conn.phase === "ready") {
      setProlongedDisconnect(false);
      return;
    }

    const timer = window.setTimeout(() => {
      setProlongedDisconnect(true);
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [snapshot, conn.phase, conn.reconnecting]);

  // iOS Foreground & Network Wake Hooks -> immediately probe / wake Rust reconnect supervisor
  useEffect(() => {
    if (!isMobileTauriRuntime()) return;
    const isPairedOrLive =
      Boolean(snapshot) ||
      Boolean(conn.host) ||
      Boolean(conn.reconnecting) ||
      conn.phase === "ready" ||
      conn.phase === "resyncing" ||
      conn.phase === "offline" ||
      conn.phase === "connecting";

    if (!isPairedOrLive || conn.phase === "revoked" || conn.phase === "unpaired" || conn.phase === "pairing_pending") {
      return;
    }

    const scheduleResume = () => {
      if (resumeTimerRef.current !== null) {
        window.clearTimeout(resumeTimerRef.current);
      }
      resumeTimerRef.current = window.setTimeout(() => {
        resumeTimerRef.current = null;
        void resumeConnection()
          .then((st) => {
            applyConnState(st);
            if (st.linkReady && (st.phase === "resyncing" || st.phase === "ready")) {
              void hydrateBootstrap(st.activeEndpoint, { silent: hasSnapshotRef.current });
            }
          })
          .catch(() => {});
      }, 300);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        scheduleResume();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", scheduleResume);
    window.addEventListener("online", scheduleResume);
    window.addEventListener("pageshow", scheduleResume);

    return () => {
      if (resumeTimerRef.current !== null) {
        window.clearTimeout(resumeTimerRef.current);
        resumeTimerRef.current = null;
      }
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", scheduleResume);
      window.removeEventListener("online", scheduleResume);
      window.removeEventListener("pageshow", scheduleResume);
    };
  }, [snapshot, conn.host, conn.phase, conn.reconnecting, applyConnState, hydrateBootstrap]);

  // Ensure activeThreadId remains valid when threads update
  useEffect(() => {
    if (!snapshot) return;
    if (activeThreadId && snapshot.threads.some((t) => t.threadId === activeThreadId)) {
      return;
    }
    const nextId = pickInitialThreadId(snapshot);
    if (nextId !== activeThreadId) {
      setActiveThreadId(nextId);
    }
  }, [snapshot, activeThreadId]);

  const activeThread: ThreadRecord | null = useMemo(
    () => snapshot?.threads.find((t) => t.threadId === activeThreadId) ?? null,
    [snapshot, activeThreadId]
  );

  const activeProject = useMemo(
    () =>
      activeThread?.projectId
        ? snapshot?.projects.find((p) => p.projectId === activeThread.projectId) ?? null
        : null,
    [snapshot, activeThread]
  );

  const activeThreadSshOnline = useMemo(
    () => isProjectInteractive(activeProject, snapshot?.connectedSshIdentities ?? []),
    [activeProject, snapshot]
  );

  const activeRunningTurn = useMemo(
    () => snapshot?.runningTurns.find((r) => r.threadId === activeThreadId) ?? null,
    [snapshot, activeThreadId]
  );

  const activeQueue = useMemo(
    () => snapshot?.queues.find((q) => q.threadId === activeThreadId) ?? null,
    [snapshot, activeThreadId]
  );

  const activeDiff = activeThread ? diffByThread[activeThread.threadId] : undefined;
  const activeTurns = activeThread ? (turnsByThread[activeThread.threadId] ?? []) : [];
  const activePrototypes = activeThread ? (prototypesByThread[activeThread.threadId] ?? []) : [];

  const activeThreadApprovals = useMemo(
    () =>
      activeThread
        ? (snapshot?.pendingApprovals ?? []).filter((a) => a.threadId === activeThread.threadId)
        : [],
    [snapshot?.pendingApprovals, activeThread]
  );

  const activeThreadQuestions = useMemo(
    () =>
      activeThread
        ? (snapshot?.pendingQuestions ?? []).filter((q) => q.threadId === activeThread.threadId)
        : [],
    [snapshot?.pendingQuestions, activeThread]
  );

  const runningThreadIds = useMemo(
    () => new Set((snapshot?.runningTurns ?? []).map((r) => r.threadId)),
    [snapshot?.runningTurns]
  );

  const pendingThreadIds = useMemo(() => {
    const ids = new Set<string>();
    for (const a of snapshot?.pendingApprovals ?? []) ids.add(a.threadId);
    for (const q of snapshot?.pendingQuestions ?? []) ids.add(q.threadId);
    return ids;
  }, [snapshot?.pendingApprovals, snapshot?.pendingQuestions]);

  // Fetch turns (using mergeFetchedTurns!), prototypes, and diff summary when switching thread
  useEffect(() => {
    deltaBufferRef.current?.flush();
    pinnedBottomRef.current = true;
    setShowJumpLatest(false);
    setStopArmed(false);
    setQueueExpanded(false);
    if (!activeThreadId || !writable) return;

    let cancelled = false;
    void remoteApi
      .turnsPage(activeThreadId, null, 30)
      .then((fetched) => {
        if (cancelled) return;
        setTurnsByThread((prev) => ({
          ...prev,
          [activeThreadId]: mergeFetchedTurns(prev[activeThreadId], fetched),
        }));
      })
      .catch(() => {});

    void remoteApi
      .listPrototypes(activeThreadId)
      .then((list) => {
        if (!cancelled) {
          setPrototypesByThread((prev) => ({ ...prev, [activeThreadId]: list }));
        }
      })
      .catch(() => {});

    refreshDiffForThread(activeThreadId);

    return () => {
      cancelled = true;
    };
  }, [activeThreadId, writable, refreshDiffForThread]);

  // Refresh diff when explicitly entering Diff tab
  useEffect(() => {
    if (!activeThreadId || activeTab !== "diff" || !writable) return;
    refreshDiffForThread(activeThreadId);
  }, [activeThreadId, activeTab, writable, refreshDiffForThread]);

  // Sticky smart auto-scroll during 60fps streaming (never fights manual scroll-up!)
  const handleChatScroll = useCallback(() => {
    const el = chatScrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= 72;
    pinnedBottomRef.current = nearBottom;
    setShowJumpLatest(!nearBottom);
  }, []);

  const jumpToLatest = useCallback(() => {
    const el = chatScrollRef.current;
    if (!el) return;
    pinnedBottomRef.current = true;
    setShowJumpLatest(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, []);

  useEffect(() => {
    if (activeTab !== "chat" || !pinnedBottomRef.current) return;
    const el = chatScrollRef.current;
    if (!el) return;
    const raf = window.requestAnimationFrame(() => {
      if (pinnedBottomRef.current && chatScrollRef.current) {
        chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [
    activeTab,
    activeThreadId,
    activeTurns,
    activeThreadApprovals.length,
    activeThreadQuestions.length,
    activePrototypes.length,
  ]);

  // Post prototype HTML safely into the isolated `ollie-prototype://localhost/frame` sandbox
  useEffect(() => {
    if (sheet !== "prototype" || !prototypePreview || !protoIframeRef.current) return;
    const frame = protoIframeRef.current;
    const pushHtml = () => {
      frame.contentWindow?.postMessage(
        { type: "ollie-prototype:render", html: prototypePreview.html },
        "*"
      );
    };
    frame.addEventListener("load", pushHtml);
    pushHtml();
    return () => frame.removeEventListener("load", pushHtml);
  }, [sheet, prototypePreview]);

  const handlePairQrUri = useCallback(
    async (rawUri: string) => {
      const trimmed = rawUri.trim();
      if (!trimmed) {
        showWarn("请先扫描桌面配对二维码或粘贴配对 URI。");
        return;
      }
      setQrInput(trimmed);
      setPairingBusy(true);
      setNotice(null);
      setSnapshot(null);
      snapshotMetaRef.current = null;
      window.scrollTo({ top: 0, behavior: "smooth" });
      try {
        const st = await pairWithQr(trimmed);
        applyConnState(st);
        if (st.linkReady && (st.phase === "resyncing" || st.phase === "ready")) {
          void hydrateBootstrap(st.activeEndpoint);
        }
      } catch (err) {
        showError(err, "扫码连接桌面失败");
      } finally {
        setPairingBusy(false);
      }
    },
    [applyConnState, hydrateBootstrap, showError, showWarn]
  );

  const handleCloseScanner = useCallback(() => {
    setScannerOpen(false);
  }, []);

  const handleQrScanned = useCallback(
    (uri: string) => {
      void handlePairQrUri(uri);
    },
    [handlePairQrUri]
  );

  const handlePairQr = async () => {
    await handlePairQrUri(qrInput);
  };

  // Subscribe to iOS System Camera `ollie://pair?...#s=...` deep links
  useEffect(() => {
    if (!isMobileTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void subscribeMobileDeepLinks((uri) => {
      if (disposed) return;
      setScannerOpen(false);
      void handlePairQrUri(uri);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [handlePairQrUri]);

  const handlePairPin = async (endpoint: string, pubkey: string) => {
    setPairingBusy(true);
    setNotice(null);
    setSnapshot(null);
    snapshotMetaRef.current = null;
    window.scrollTo({ top: 0, behavior: "smooth" });
    try {
      const st = await pairWithPin(endpoint.trim(), pubkey.trim(), pinInput.trim());
      applyConnState(st);
      if (st.linkReady && (st.phase === "resyncing" || st.phase === "ready")) {
        void hydrateBootstrap(st.activeEndpoint);
      }
    } catch (err) {
      showError(err, "动态码配对失败");
    } finally {
      setPairingBusy(false);
    }
  };

  const handleReconnectPinned = async () => {
    const pinned = loadPinnedHost();
    if (!pinned) {
      showWarn("暂无已配对桌面记录，请先扫码或通过局域网发现配对。");
      return;
    }
    setPairingBusy(true);
    setNotice(null);
    window.scrollTo({ top: 0, behavior: "smooth" });
    try {
      const st = await connectPinnedHost(pinned.host, pinned.endpoints);
      applyConnState(st);
      if (st.linkReady && (st.phase === "resyncing" || st.phase === "ready")) {
        void hydrateBootstrap(st.activeEndpoint);
      }
    } catch (err) {
      showError(err, "重连已绑定电脑失败");
    } finally {
      setPairingBusy(false);
    }
  };

  const handleResumeNow = async () => {
    setResumingNow(true);
    try {
      const st = await resumeConnection();
      applyConnState(st);
      if (st.linkReady && (st.phase === "resyncing" || st.phase === "ready")) {
        await hydrateBootstrap(st.activeEndpoint, { silent: false });
      } else if (st.phase === "unpaired") {
        await handleReconnectPinned();
      }
    } catch (err) {
      showError(err, "立即重连失败");
    } finally {
      setResumingNow(false);
    }
  };

  const handleRecheckPairing = async () => {
    setRecheckingPairing(true);
    setNotice(null);
    try {
      const st = await getMobileConnectionState();
      applyConnState(st);
      if (st.linkReady && (st.phase === "resyncing" || st.phase === "ready")) {
        await hydrateBootstrap(st.activeEndpoint);
        return;
      }
      const targetHost = st.host ?? conn.host ?? loadPinnedHost()?.host ?? null;
      const targetEndpoint =
        st.activeEndpoint ?? conn.activeEndpoint ?? loadPinnedHost()?.endpoints[0] ?? null;
      if (targetHost && targetEndpoint) {
        const reconnected = await connectPinnedHost(targetHost, [targetEndpoint]);
        applyConnState(reconnected);
        if (
          reconnected.linkReady &&
          (reconnected.phase === "resyncing" || reconnected.phase === "ready")
        ) {
          await hydrateBootstrap(reconnected.activeEndpoint);
        }
      } else {
        showWarn("尚未检测到桌面确认，请先在 Mac 端点击「确认绑定」或重新扫码。");
      }
    } catch (err) {
      showError(err, "检测连接失败");
    } finally {
      setRecheckingPairing(false);
    }
  };

  const handleImagePicked = async (files: FileList | null) => {
    const file = files?.item(0);
    if (!file || !writable) return;
    try {
      const b64 = arrayBufferToBase64(await file.arrayBuffer());
      const ref = await remoteApi.uploadImage(file.name || "photo.jpg", b64);
      setStagedAttachments((prev) => [...prev, ref]);
    } catch (err) {
      showError(err, "上传图片失败");
    }
  };

  const submitMessageOrSteer = async (explicitText?: string) => {
    if (!activeThread || !writable || !activeThreadSshOnline) return;
    const text = (explicitText ?? draft).trim();
    const attachmentsToSend = explicitText !== undefined ? [] : stagedAttachments;
    if (!text && attachmentsToSend.length === 0) return;

    pinnedBottomRef.current = true;
    setShowJumpLatest(false);

    // Steering fast-path while a turn is actively running (without image attachments)
    if (activeRunningTurn && attachmentsToSend.length === 0 && text) {
      try {
        const steered = await mobileRpc<{ steered?: boolean }>("turns_steer", {
          thread_id: activeThread.threadId,
          expected_turn_id: activeRunningTurn.turnId,
          note: text,
        });
        if (steered?.steered !== false) {
          if (explicitText === undefined) setDraft("");
          showOk("已向运行中回合发送中途插话 (Steering)");
          return;
        }
      } catch {
        // Fallback to authoritative sendMessage if turn completed mid-flight or steering rejected
      }
    }

    const requestId = crypto.randomUUID();
    try {
      const receipt = await remoteApi.sendMessage(
        requestId,
        activeThread.threadId,
        text,
        attachmentsToSend,
        activeThread.historyEpoch,
        activeQueue?.revision
      );
      setReceipts((prev) => ({
        ...prev,
        [requestId]: {
          ...receipt,
          stage: prev[requestId]
            ? mergeReceiptStage(prev[requestId].stage, receipt.stage)
            : receipt.stage,
        },
      }));
      if (explicitText === undefined) {
        setDraft("");
        setStagedAttachments([]);
      }
    } catch (err) {
      showError(err, "发送消息失败");
    }
  };

  const handleStopTurn = async () => {
    if (!activeThreadId || !activeRunningTurn || !writable) return;
    if (!stopArmed) {
      setStopArmed(true);
      return;
    }
    setStopArmed(false);
    try {
      await remoteApi.cancelTurn(activeThreadId, activeRunningTurn.turnId);
    } catch (err) {
      showError(err, "停止任务失败");
    }
  };

  const handleLowerMode = async (mode: AgentExecutionMode) => {
    if (!activeThread || !writable || !canLowerModeTo(activeThread.executionMode, mode)) return;
    try {
      const updated = await remoteApi.updateThreadConfig(activeThread.threadId, {
        executionMode: mode,
      });
      setSnapshot((prev) =>
        prev
          ? {
              ...prev,
              threads: prev.threads.map((t) => (t.threadId === updated.threadId ? updated : t)),
            }
          : prev
      );
      showOk(`已切换执行模式为 ${MODE_LABELS[mode]}`);
    } catch (err) {
      showError(err, "更新执行模式失败");
    }
  };

  const handleSwitchAgent = async (agentId: string) => {
    if (!activeThread || !writable || activeThread.activeAgentId === agentId) return;
    try {
      const updated = await remoteApi.updateThreadConfig(activeThread.threadId, { agentId });
      setSnapshot((prev) =>
        prev
          ? {
              ...prev,
              threads: prev.threads.map((t) => (t.threadId === updated.threadId ? updated : t)),
            }
          : prev
      );
    } catch (err) {
      showError(err, "切换 Agent 失败");
    }
  };

  const handleResolveApproval = async (
    ap: ApprovalRequest,
    decision: "allow_once" | "deny"
  ) => {
    if (!writable) return;
    try {
      await remoteApi.resolveApproval(ap.approvalId, decision, ap.turnId);
    } catch (err) {
      showError(err, decision === "allow_once" ? "审批放行失败" : "拒绝审批失败");
    }
  };

  const handleSubmitQuestion = async (q: QuestionRequest) => {
    if (!writable) return;
    const selected = questionAnswers[q.questionId] ?? [];
    const free = (questionFreeText[q.questionId] ?? "").trim();
    const answer = free || selected.join(", ");
    if (!answer) return;
    try {
      await remoteApi.answerQuestion(q.questionId, answer);
      setQuestionAnswers((prev) => {
        const next = { ...prev };
        delete next[q.questionId];
        return next;
      });
      setQuestionFreeText((prev) => {
        const next = { ...prev };
        delete next[q.questionId];
        return next;
      });
    } catch (err) {
      showError(err, "提交回答失败");
    }
  };

  const handlePreviewLand = async () => {
    if (!activeThread || !writable) return;
    const branch = activeProject?.defaultBranch ?? "main";
    try {
      const preview = await remoteApi.previewLandWorktree(activeThread.threadId, branch);
      setLandPreview(preview);
      setRecoveryPreview(null);
    } catch (err) {
      showError(err, "预览合并失败");
    }
  };

  const handleConfirmLand = async () => {
    if (!activeThread || !landPreview || !writable) return;
    try {
      await remoteApi.landWorktree(activeThread.threadId, {
        targetBranch: landPreview.targetBranch,
        revision: landPreview.revision,
        selectedPaths: landPreview.diff.files.map((f) => f.path),
        commitMessage: `Land ${activeThread.title}`,
      });
      setLandPreview(null);
      setSheet(null);
      refreshDiffForThread(activeThread.threadId);
      showOk(`已合并 Worktree 到 ${landPreview.targetBranch}`);
    } catch (err) {
      showError(err, "合并 Worktree 失败");
    }
  };

  const handlePreviewRecovery = async () => {
    if (!activeThread || !writable) return;
    const turns = turnsByThread[activeThread.threadId] ?? [];
    const targetSeq = turns.length > 1 ? (turns[turns.length - 2]?.seq ?? 1) : 1;
    try {
      const preview = await remoteApi.previewRecovery(activeThread.threadId, targetSeq);
      setRecoveryPreview(preview);
      setLandPreview(null);
    } catch (err) {
      showError(err, "预览快照回滚失败");
    }
  };

  const handleApplyRecovery = async () => {
    if (!activeThread || !recoveryPreview || !writable) return;
    try {
      await remoteApi.applyRecovery(activeThread.threadId, recoveryPreview.stamp);
      setRecoveryPreview(null);
      setSheet(null);
      await hydrateBootstrap();
      showOk("快照回滚完成（原改动已备份至 Rescue 快照）");
    } catch (err) {
      showError(err, "快照回滚失败");
    }
  };

  const openPrototypeSandbox = async (proto: PrototypeSummary) => {
    if (!activeThreadId) return;
    try {
      const rev = await remoteApi.getPrototype(activeThreadId, proto.prototypeId, proto.version);
      setPrototypePreview({ title: rev.title, html: rev.html });
      setSheet("prototype");
    } catch (err) {
      showError(err, "打开原型沙箱失败");
    }
  };

  const handlePinChange = (raw: string) => {
    setPinInput(raw.replace(/\D/g, "").slice(0, 6));
  };

  const pendingCount =
    (snapshot?.pendingApprovals.length ?? 0) + (snapshot?.pendingQuestions.length ?? 0);

  const showSlimAlertStrip =
    conn.phase === "pairing_pending" ||
    conn.phase === "revoked" ||
    (!snapshot && (conn.phase === "resyncing" || conn.phase === "offline")) ||
    (Boolean(snapshot) &&
      prolongedDisconnect &&
      (conn.phase === "offline" ||
        conn.phase === "connecting" ||
        conn.phase === "resyncing" ||
        Boolean(conn.reconnecting)));

  const alertStripTone: "warn" | "danger" =
    conn.phase === "resyncing" ||
    conn.phase === "pairing_pending" ||
    conn.phase === "connecting" ||
    Boolean(conn.reconnecting)
      ? "warn"
      : "danger";

  const alertStripMessage =
    conn.phase === "resyncing"
      ? "链路已连 · 正在重同步最新状态…"
      : conn.phase === "pairing_pending"
        ? `等待桌面确认 · 核对码 ${conn.sasCode ?? ""}`
        : conn.phase === "revoked"
          ? "授权已被桌面撤销，请重新配对"
          : conn.reconnecting || conn.phase === "connecting"
            ? `正在自动重连桌面${
                conn.reconnectAttempt && conn.reconnectAttempt > 1
                  ? `（第 ${conn.reconnectAttempt} 次）`
                  : ""
              }…`
            : "局域网连接已断开";

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of snapshot?.projects ?? []) {
      map.set(p.projectId, p.name);
    }
    return map;
  }, [snapshot?.projects]);

  const threadTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const th of snapshot?.threads ?? []) {
      map.set(th.threadId, th.title);
    }
    return map;
  }, [snapshot?.threads]);

  const filteredThreads = useMemo(() => {
    const list = snapshot?.threads ?? [];
    return list.filter((t) =>
      projectFilter === "all"
        ? true
        : projectFilter === "direct"
          ? t.projectId === null
          : t.projectId === projectFilter
    );
  }, [snapshot?.threads, projectFilter]);

  const activeReceipts = useMemo(
    () =>
      activeThread
        ? Object.values(receipts)
            .filter((r) => r.threadId === activeThread.threadId)
            .slice(-3)
        : [],
    [receipts, activeThread]
  );

  // Partition active-thread approvals/questions into turn-attached vs orphan-fallback
  const loadedTurnIds = useMemo(() => new Set(activeTurns.map((t) => t.turnId)), [activeTurns]);
  const unmatchedThreadApprovals = useMemo(
    () => activeThreadApprovals.filter((a) => !loadedTurnIds.has(a.turnId)),
    [activeThreadApprovals, loadedTurnIds]
  );
  const unmatchedThreadQuestions = useMemo(
    () => activeThreadQuestions.filter((q) => !loadedTurnIds.has(q.turnId)),
    [activeThreadQuestions, loadedTurnIds]
  );

  const renderSlimAlertStrip = () =>
    showSlimAlertStrip ? (
      <div className={`om-alert-strip ${alertStripTone}`} role="status">
        <span className="om-alert-strip-text">
          <Wifi size={13} />
          <span>{alertStripMessage}</span>
        </span>
        {(conn.phase === "offline" ||
          conn.phase === "connecting" ||
          Boolean(conn.reconnecting)) && (
          <button
            type="button"
            className="om-alert-action"
            disabled={resumingNow}
            onClick={() => void handleResumeNow()}
          >
            {resumingNow ? "重连中…" : "立即重连"}
          </button>
        )}
      </div>
    ) : null;

  const renderThemeToggle = () => (
    <button
      type="button"
      className="om-icon-btn"
      onClick={toggleTheme}
      aria-label={theme === "dark" ? "切换至浅色主题" : "切换至深色主题"}
      title={theme === "dark" ? "浅色主题" : "深色主题"}
    >
      {theme === "dark" ? <Sun size={18} /> : <Moon size={18} />}
    </button>
  );

  const renderNotice = () =>
    notice ? (
      <div className={`om-notice ${notice.tone}`} role="alert">
        <div className="om-notice-body">
          {notice.tone === "ok" ? <CheckCircle2 size={17} /> : <ShieldAlert size={17} />}
          <div className="om-notice-copy">
            {notice.title && <span className="om-notice-title">{notice.title}</span>}
            <span>{notice.text}</span>
          </div>
        </div>
        <button
          type="button"
          className="om-notice-close"
          onClick={() => setNotice(null)}
          aria-label="关闭提示"
        >
          <X size={16} />
        </button>
      </div>
    ) : null;

  const renderConnectingCard = () =>
    pairingBusy || conn.phase === "connecting" ? (
      <section className="om-connecting-card" aria-live="polite">
        <div className="om-connecting-icon" aria-hidden="true">
          <RefreshCw size={19} className="om-spin" />
        </div>
        <div className="om-connecting-copy">
          <span className="om-connecting-title">正在加密连接桌面 Ollie…</span>
          <span className="om-connecting-desc">正在探测局域网端点并执行 Noise IK 公钥握手</span>
        </div>
      </section>
    ) : null;

  const renderSasCard = () => {
    if (conn.phase !== "pairing_pending" || !conn.sasCode) return null;
    const digits = conn.sasCode.replace(/\s+/g, "");
    const first = digits.slice(0, 3).split("");
    const second = digits.slice(3, 6).split("");
    return (
      <section ref={sasCardRef} className="om-sas-card" aria-live="polite">
        <div className="om-sas-header">
          <span className="om-pulse-beacon" aria-hidden="true" />
          <span>已连上桌面 · 请在 Mac 端确认绑定</span>
        </div>
        {(conn.host?.displayName || conn.activeEndpoint) && (
          <div className="om-sas-host-pill">
            <Laptop size={13} />
            <span>
              {conn.host?.displayName ?? "Ollie.app"}
              {conn.activeEndpoint ? ` · ${conn.activeEndpoint}` : ""}
            </span>
          </div>
        )}
        {digits.length === 6 ? (
          <div className="om-sas-tiles" aria-label={`安全核对码 ${digits}`}>
            {first.map((ch, idx) => (
              <span key={`sas-a-${idx}`} className="om-sas-tile">
                {ch}
              </span>
            ))}
            <span className="om-sas-sep" aria-hidden="true">
              –
            </span>
            {second.map((ch, idx) => (
              <span key={`sas-b-${idx}`} className="om-sas-tile">
                {ch}
              </span>
            ))}
          </div>
        ) : (
          <div
            className="mono"
            style={{
              fontSize: 26,
              fontWeight: 760,
              color: "var(--accent)",
              letterSpacing: "0.14em",
            }}
          >
            {conn.sasCode}
          </div>
        )}
        <div className="om-sas-hint">
          请在 Mac 桌面端「设置 → 远程控制」核对相同 6 位码，并点击「确认绑定」即可自动进入会话。
        </div>
        <button
          type="button"
          className="om-btn om-btn-secondary om-btn-compact om-btn-full"
          disabled={recheckingPairing}
          onClick={() => void handleRecheckPairing()}
        >
          <RefreshCw size={14} className={recheckingPairing ? "om-spin" : ""} />
          <span>{recheckingPairing ? "正在检测连接…" : "桌面已确认？重新检测连接"}</span>
        </button>
      </section>
    );
  };

  /**
   * Inline PermissionGate Approval Card (strictly `allow_once` / `deny` only!).
   * High-risk actions require checking the confirmation box before enabling `允许本次`.
   */
  const renderInlineApprovalGate = (ap: ApprovalRequest, showThreadLink = false) => {
    const isHigh = ap.riskLevel === "high";
    const confirmed = isHigh ? Boolean(targetSeenMap[ap.approvalId]) : true;
    return (
      <div key={ap.approvalId} className="om-inline-gate">
        <div className="om-inline-gate-head">
          <span className="om-inline-gate-title">
            PermissionGate · {ap.toolName}
          </span>
          <span className={`badge ${isHigh ? "badge-danger" : "badge-warn"}`}>
            {isHigh ? "高危待确认" : "等待确认"}
          </span>
        </div>

        <div className="om-inline-gate-sub">
          单次授权 · 编号 <span className="mono">{ap.shortCode}</span>
          {showThreadLink && threadTitleById.get(ap.threadId) && (
            <>
              {" · "}
              <button
                type="button"
                style={{
                  border: 0,
                  background: "transparent",
                  padding: 0,
                  color: "var(--accent)",
                  fontWeight: 620,
                  fontSize: "inherit",
                  cursor: "pointer",
                }}
                onClick={() => {
                  setActiveThreadId(ap.threadId);
                  setActiveTab("chat");
                }}
              >
                {threadTitleById.get(ap.threadId)}
              </button>
            </>
          )}
        </div>

        <div className="om-inline-gate-cmd">{ap.targetSummary}</div>

        {isHigh && (
          <label className="om-check-row">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) =>
                setTargetSeenMap((prev) => ({
                  ...prev,
                  [ap.approvalId]: e.target.checked,
                }))
              }
            />
            <span>已核对完整目标参数（手机仅开放单次授权）</span>
          </label>
        )}

        <div className="om-inline-gate-actions">
          <button
            type="button"
            className="om-gate-allow-btn"
            disabled={!writable || !confirmed}
            onClick={() => void handleResolveApproval(ap, "allow_once")}
          >
            允许本次
          </button>
          <button
            type="button"
            className="om-gate-deny-btn"
            disabled={!writable}
            onClick={() => void handleResolveApproval(ap, "deny")}
          >
            拒绝
          </button>
        </div>
      </div>
    );
  };

  const renderInlineQuestionGate = (q: QuestionRequest, showThreadLink = false) => {
    const selected = questionAnswers[q.questionId] ?? [];
    const free = questionFreeText[q.questionId] ?? "";
    const canSubmit = writable && (selected.length > 0 || free.trim().length > 0);
    return (
      <div key={q.questionId} className="om-inline-gate question">
        <div className="om-inline-gate-head">
          <span className="om-inline-gate-title">
            {formatAgentName(q.agentId)} 提问
          </span>
          <span className="badge badge-accent">等待回答</span>
        </div>

        {showThreadLink && threadTitleById.get(q.threadId) && (
          <div className="om-inline-gate-sub">
            会话：
            <button
              type="button"
              style={{
                border: 0,
                background: "transparent",
                padding: 0,
                color: "var(--accent)",
                fontWeight: 620,
                fontSize: "inherit",
                cursor: "pointer",
              }}
              onClick={() => {
                setActiveThreadId(q.threadId);
                setActiveTab("chat");
              }}
            >
              {threadTitleById.get(q.threadId)}
            </button>
          </div>
        )}

        <div style={{ fontWeight: 660, fontSize: 14.5, lineHeight: 1.48 }}>{q.prompt}</div>

        <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
          {q.options.map((opt) => {
            const isSelected = selected.includes(opt.label);
            return (
              <label
                key={opt.id}
                className={`om-question-option${isSelected ? " selected" : ""}`}
              >
                <input
                  type={q.allowMultiple ? "checkbox" : "radio"}
                  name={q.questionId}
                  checked={isSelected}
                  onChange={() => {
                    setQuestionAnswers((prev) => {
                      const cur = prev[q.questionId] ?? [];
                      if (q.allowMultiple) {
                        const next = cur.includes(opt.label)
                          ? cur.filter((x) => x !== opt.label)
                          : [...cur, opt.label];
                        return { ...prev, [q.questionId]: next };
                      }
                      return { ...prev, [q.questionId]: [opt.label] };
                    });
                  }}
                />
                <span className="om-question-option-copy">
                  <span className="om-question-option-label">{opt.label}</span>
                  {opt.description && (
                    <span className="om-question-option-desc">{opt.description}</span>
                  )}
                </span>
              </label>
            );
          })}
        </div>

        {q.allowFreeText && (
          <input
            type="text"
            className="input"
            value={free}
            onChange={(e) =>
              setQuestionFreeText((prev) => ({ ...prev, [q.questionId]: e.target.value }))
            }
            placeholder="或直接输入自定义回复…"
          />
        )}

        <div className="om-inline-gate-actions">
          <button
            type="button"
            className="om-gate-allow-btn"
            disabled={!canSubmit}
            onClick={() => void handleSubmitQuestion(q)}
          >
            提交回答
          </button>
        </div>
      </div>
    );
  };

  const hostDisplayName = conn.host?.displayName ?? snapshot?.host.displayName ?? "Ollie.app";
  const isReconnecting =
    conn.phase === "connecting" || Boolean(conn.reconnecting);
  const linkSubtitle =
    conn.phase === "ready"
      ? `${hostDisplayName} · 局域网 ${conn.latencyMs != null ? `${conn.latencyMs}ms` : "直连"}`
      : conn.phase === "resyncing"
        ? `${hostDisplayName} · 同步中…`
        : isReconnecting
          ? `${hostDisplayName} · 重连中…`
          : conn.phase === "offline"
            ? `${hostDisplayName} · 已断开`
            : hostDisplayName;
  const linkDotTone =
    conn.phase === "ready"
      ? "ok"
      : conn.phase === "resyncing" || isReconnecting
        ? "warn"
        : "danger";

  return (
    <div className={`om-shell${snapshot ? " is-authed" : ""}`}>
      {/* ====================================================================
          UNPAIRED / PAIRING VIEW
          ==================================================================== */}
      {!snapshot && (
        <>
          <div className="om-chrome-top">
            <header className="om-topbar">
              <div className="om-topbar-left">
                <div className="om-brand-mini">
                  <span className="om-brand-mini-mark">
                    <OllieMark size={21} />
                  </span>
                  <span className="om-brand-mini-name">Ollie Mobile</span>
                </div>
                {conn.phase === "ready" ? (
                  <span className="om-conn-pill ok">
                    <span className="om-status-dot ok" aria-hidden="true" />
                    <span>{conn.host?.displayName ?? "LAN 就绪"}</span>
                  </span>
                ) : conn.phase === "connecting" ? (
                  <span className="om-conn-pill warn">
                    <span className="om-status-dot running" aria-hidden="true" />
                    <span>连接中…</span>
                  </span>
                ) : (
                  <span className="om-conn-pill">
                    <span className="om-status-dot" aria-hidden="true" />
                    <span>LAN 直连</span>
                  </span>
                )}
              </div>
              <div className="om-topbar-right">{renderThemeToggle()}</div>
            </header>
            {renderSlimAlertStrip()}
          </div>

          {renderNotice()}

          <main className="om-main om-main-pairing">
            {/* Hero Header */}
            <section className="om-hero">
              <div className="om-hero-emblem" aria-hidden="true">
                <OllieMark size={47} />
              </div>
              <h1 className="om-hero-title">连接桌面 Ollie</h1>
              <div className="om-hero-pill">
                <ShieldCheck size={13} />
                <span>Noise IK · 零自签证书</span>
              </div>
              <p className="om-hero-desc">
                同一 Wi-Fi 端到端加密直连电脑，随时查看任务进度、审阅 Diff 与审批操作。
              </p>
            </section>

            {/* Primary 1-Tap Native QR Scanner CTA */}
            <button
              type="button"
              className="om-scan-hero-btn"
              disabled={pairingBusy}
              onClick={() => setScannerOpen(true)}
            >
              <ScanLine size={20} />
              <span>{pairingBusy ? "正在加密连接…" : "扫码连接桌面"}</span>
              <span className="om-scan-hero-badge">推荐</span>
            </button>

            {renderConnectingCard()}
            {renderSasCard()}

            {/* Full-Width 3-Segment Pairing Mode Switcher */}
            <div className="om-segmented om-segmented-full" role="tablist" aria-label="配对方式">
              <button
                type="button"
                role="tab"
                aria-selected={pairMode === "mdns"}
                className={pairMode === "mdns" ? "active" : ""}
                onClick={() => setPairMode("mdns")}
              >
                局域网发现
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={pairMode === "qr"}
                className={pairMode === "qr" ? "active" : ""}
                onClick={() => setPairMode("qr")}
              >
                扫码 / URI
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={pairMode === "ip"}
                className={pairMode === "ip" ? "active" : ""}
                onClick={() => setPairMode("ip")}
              >
                手动 IP
              </button>
            </div>

            {/* MODE 1: LAN mDNS DISCOVERY (DEFAULT) */}
            {pairMode === "mdns" && (
              <>
                <div className="om-card om-pin-card">
                  <div className="om-field-label">
                    <label htmlFor="om-mdns-pin">6 位动态配对码</label>
                    <span className="om-field-hint">桌面「设置 → 远程控制」</span>
                  </div>
                  <input
                    id="om-mdns-pin"
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    maxLength={6}
                    autoComplete="one-time-code"
                    value={pinInput}
                    onChange={(e) => handlePinChange(e.target.value)}
                    placeholder="000000"
                    className="om-pin-input"
                  />
                </div>

                <div className="om-section-row">
                  <span className="om-section-label">
                    <Radio size={14} />
                    <span>局域网发现的电脑</span>
                    {discovered.length > 0 && (
                      <span className="badge badge-accent">{discovered.length}</span>
                    )}
                  </span>
                  <button
                    type="button"
                    className="om-btn om-btn-secondary om-btn-compact"
                    disabled={scanning}
                    onClick={() => void handleScanDiscover(false)}
                  >
                    <RefreshCw size={14} className={scanning ? "om-spin" : ""} />
                    <span>{scanning ? "扫描中…" : "扫描局域网"}</span>
                  </button>
                </div>

                {discovered.length === 0 ? (
                  <div className="om-empty-card">
                    <div className="om-empty-icon">
                      <Wifi size={20} />
                    </div>
                    <div className="om-empty-title">
                      {scanning ? "正在搜索同一 Wi-Fi 下的 Mac…" : "尚未发现局域网桌面 Ollie"}
                    </div>
                    <div className="om-empty-desc">
                      在电脑端打开「设置 → 远程控制」开启局域网接入并生成 6 位配对码，再点击「扫描局域网」。
                    </div>
                  </div>
                ) : (
                  discovered.map((h) => (
                    <div key={h.hostPubkeyB64} className="om-host-card">
                      <div className="om-host-head">
                        <div className="om-host-badge">
                          <Laptop size={20} />
                          <span className="om-host-badge-dot" aria-hidden="true" />
                        </div>
                        <div className="om-host-copy">
                          <div className="om-host-name-row">
                            <span className="om-host-name">{h.hostName}</span>
                            <span className="badge badge-ok">Wi-Fi</span>
                          </div>
                          <div className="om-host-meta">
                            <span className="om-host-chip">
                              <KeyRound size={11} />
                              <span>{h.hostFingerprint}</span>
                            </span>
                            {h.endpoints[0] && (
                              <span className="om-host-chip">{h.endpoints[0]}</span>
                            )}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="om-btn om-btn-primary om-btn-full"
                        onClick={() => void handlePairPin(h.endpoints[0] ?? "", h.hostPubkeyB64)}
                      >
                        <ShieldCheck size={16} />
                        <span>使用动态码配对</span>
                      </button>
                    </div>
                  ))
                )}
              </>
            )}

            {/* MODE 2: PAIRING QR / URI */}
            {pairMode === "qr" && (
              <div className="om-card">
                <button
                  type="button"
                  className="om-btn om-btn-primary om-btn-full"
                  disabled={pairingBusy}
                  onClick={() => setScannerOpen(true)}
                >
                  <Camera size={17} />
                  <span>打开相机扫描配对二维码</span>
                </button>
                <div className="om-divider-label">
                  <span>或手动粘贴配对 URI</span>
                </div>
                <div className="om-field-group">
                  <div className="om-field-label">
                    <label htmlFor="om-qr-uri">配对二维码 URI</label>
                    <span className="om-field-hint">支持粘贴桌面复制的 URI</span>
                  </div>
                  <textarea
                    id="om-qr-uri"
                    rows={3}
                    value={qrInput}
                    onChange={(e) => setQrInput(e.target.value)}
                    placeholder="粘贴或扫码传入 ollie://pair?...#s=... 配对二维码内容"
                    className="input mono"
                  />
                </div>
                <button
                  type="button"
                  className="om-btn om-btn-secondary om-btn-full"
                  disabled={pairingBusy}
                  onClick={() => void handlePairQr()}
                >
                  <QrCode size={17} />
                  <span>使用 URI 发起加密配对</span>
                </button>
              </div>
            )}

            {/* MODE 3: MANUAL IP + PUBKEY + PIN */}
            {pairMode === "ip" && (
              <div className="om-card">
                <div className="om-field-group">
                  <label className="om-field-label" htmlFor="om-manual-ep">
                    桌面局域网 IP:端口
                  </label>
                  <input
                    id="om-manual-ep"
                    type="text"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    value={manualEndpoint}
                    onChange={(e) => setManualEndpoint(e.target.value)}
                    placeholder="如 192.168.31.42:51820"
                    className="input mono"
                  />
                </div>

                <div className="om-field-group">
                  <label className="om-field-label" htmlFor="om-manual-pk">
                    桌面公钥 (hostPubkeyB64)
                  </label>
                  <input
                    id="om-manual-pk"
                    type="text"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    value={manualPubkey}
                    onChange={(e) => setManualPubkey(e.target.value)}
                    placeholder="从桌面设置复制完整公钥"
                    className="input mono"
                  />
                </div>

                <div className="om-field-group">
                  <label className="om-field-label" htmlFor="om-manual-pin">
                    6 位动态配对码
                  </label>
                  <input
                    id="om-manual-pin"
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    maxLength={6}
                    autoComplete="one-time-code"
                    value={pinInput}
                    onChange={(e) => handlePinChange(e.target.value)}
                    placeholder="000000"
                    className="om-pin-input"
                  />
                </div>

                <button
                  type="button"
                  className="om-btn om-btn-primary om-btn-full"
                  onClick={() => void handlePairPin(manualEndpoint, manualPubkey)}
                >
                  <Wifi size={16} />
                  <span>直连配对</span>
                </button>
              </div>
            )}

            {/* Reconnect Previously Bound Host */}
            <button
              type="button"
              className="om-reconnect-card"
              onClick={() => void handleReconnectPinned()}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                <Laptop size={17} />
                <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                  <span style={{ fontSize: 14, fontWeight: 620, color: "var(--ink-primary)" }}>
                    重连上次已绑定电脑
                  </span>
                  {pinnedHost && (
                    <span
                      className="mono"
                      style={{
                        fontSize: 11.5,
                        color: "var(--ink-muted)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {pinnedHost.host.displayName} ·{" "}
                      {pinnedHost.endpoints[0] ?? pinnedHost.host.fingerprint}
                    </span>
                  )}
                </span>
              </span>
              <ChevronRight size={16} />
            </button>
          </main>
        </>
      )}

      {/* ====================================================================
          AUTHENTICATED — CHAT-FIRST SHELL + 4-ICON BOTTOM BAR (#50 + #51)
          ==================================================================== */}
      {snapshot && (
        <>
          {/* Sticky Frosted Header matching reference screenshot */}
          <div className="om-chrome-top">
            <header className="om-topbar">
              <div className="om-topbar-left">
                <button
                  type="button"
                  className="om-icon-btn"
                  aria-label="打开会话与项目列表"
                  onClick={() => setDrawerOpen(true)}
                >
                  <PanelLeft size={19} />
                </button>

                <button
                  type="button"
                  className="om-header-identity"
                  onClick={() => setDrawerOpen(true)}
                >
                  <span className="om-header-title">
                    {activeTab === "pending"
                      ? `审批与提问${pendingCount > 0 ? ` (${pendingCount})` : ""}`
                      : activeTab === "device"
                        ? "会话与设备"
                        : activeThread
                          ? activeThread.title
                          : "Ollie Mobile"}
                  </span>
                  <span className="om-header-sub">
                    <span className={`om-status-dot ${linkDotTone}`} aria-hidden="true" />
                    <span className="om-header-sub-text">
                      {linkSubtitle}
                      {activeTab === "chat" && activeThread && !activeThreadSshOnline
                        ? " · SSH 离线"
                        : ""}
                    </span>
                  </span>
                </button>
              </div>

              <div className="om-topbar-right">
                {(activeTab === "chat" || activeTab === "diff") && activeThread ? (
                  <>
                    {activeRunningTurn && (
                      <button
                        type="button"
                        className={`om-stop-pill${stopArmed ? " armed" : ""}`}
                        disabled={!writable}
                        onClick={() => void handleStopTurn()}
                      >
                        <span className="om-stop-square" aria-hidden="true" />
                        <span>{stopArmed ? "确认停止" : "急停"}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="om-icon-btn"
                      aria-label="会话操作与工作区"
                      onClick={() => {
                        setLandPreview(null);
                        setRecoveryPreview(null);
                        setSheet("actions");
                      }}
                    >
                      <Ellipsis size={20} />
                    </button>
                  </>
                ) : (
                  <>
                    {renderThemeToggle()}
                    <button
                      type="button"
                      className="om-icon-btn"
                      aria-label="刷新同步状态"
                      onClick={() => void hydrateBootstrap()}
                    >
                      <RefreshCw size={17} />
                    </button>
                  </>
                )}
              </div>
            </header>
            {renderSlimAlertStrip()}
          </div>

          {renderNotice()}

          {/* Middle Flex Viewport */}
          <div className="om-viewport">
            {/* TAB 1: LIVE STREAMING CHAT */}
            {activeTab === "chat" && (
              <>
                <div
                  ref={chatScrollRef}
                  className="om-scroll"
                  onScroll={handleChatScroll}
                >
                  <main className="om-main om-main-chat">
                    {!activeThread ? (
                      <div className="om-empty-card" style={{ marginTop: 24 }}>
                        <div className="om-empty-icon">
                          <MessageSquare size={20} />
                        </div>
                        <div className="om-empty-title">暂无活跃会话</div>
                        <div className="om-empty-desc">
                          创建一个远程协同会话，立即在手机端实时接收桌面 OllieEngine 的流式输出。
                        </div>
                        <button
                          type="button"
                          className="om-btn om-btn-primary om-btn-compact"
                          style={{ marginTop: 6 }}
                          disabled={!writable}
                          onClick={() => setSheet("new_thread")}
                        >
                          <Plus size={15} />
                          <span>新建会话</span>
                        </button>
                      </div>
                    ) : (
                      <div className="om-chat-stream">
                        {activeTurns.length === 0 && (
                          <div className="om-empty-card">
                            <div className="om-empty-icon">
                              <MessageSquare size={20} />
                            </div>
                            <div className="om-empty-title">准备就绪</div>
                            <div className="om-empty-desc">
                              发送指令或点击下方快捷操作，实时查看桌面端工具步骤与流式输出。
                            </div>
                          </div>
                        )}

                        {activeTurns.map((turn: TurnRecord) => {
                          const isRunning =
                            isTurnActive(turn) || activeRunningTurn?.turnId === turn.turnId;
                          const agentId = turn.agentId || activeThread.activeAgentId;
                          const turnApprovals = activeThreadApprovals.filter(
                            (a) => a.turnId === turn.turnId
                          );
                          const turnQuestions = activeThreadQuestions.filter(
                            (q) => q.turnId === turn.turnId
                          );
                          const isGated = turnApprovals.length > 0 || turnQuestions.length > 0;
                          const hasAssistantCardContent = Boolean(
                            turn.assistantText ||
                              turn.reasoningText ||
                              turn.toolCalls.length > 0 ||
                              turn.planItems.length > 0 ||
                              turn.errorMessage ||
                              isRunning ||
                              isGated
                          );

                          return (
                            <div key={turn.turnId} className="om-turn-pair">
                              {/* Right-aligned User Bubble */}
                              <div className="om-user-bubble">
                                <div>{turn.prompt}</div>
                                {turn.attachments.length > 0 && (
                                  <div className="om-user-attachments">
                                    {turn.attachments.map((att) => (
                                      <span key={att.attachmentId} className="om-user-att-chip">
                                        <ImageIcon size={11} />
                                        <span>{att.name}</span>
                                      </span>
                                    ))}
                                  </div>
                                )}
                                {turn.steeringNotes.length > 0 && (
                                  <div className="om-steering-chips">
                                    {turn.steeringNotes.map((note, idx) => (
                                      <span key={idx} className="om-steering-chip">
                                        ↳ 插话：{note}
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </div>

                              {/* Editorial Assistant Turn Card */}
                              {hasAssistantCardContent && (
                                <article className={`om-turn-card${isRunning ? " running" : ""}`}>
                                  <div className="om-turn-head">
                                    <span className="om-turn-agent">
                                      <span
                                        className="om-agent-dot"
                                        style={{ background: getAgentColorVar(agentId) }}
                                      />
                                      <span>{formatAgentName(agentId)}</span>
                                      {turn.modelId && (
                                        <span className="om-turn-model">{turn.modelId}</span>
                                      )}
                                    </span>

                                    {isGated ? (
                                      <span className="om-turn-status-pill warn">等待确认</span>
                                    ) : isRunning ? (
                                      <span className="om-turn-status-pill running">
                                        <span className="om-status-dot running" aria-hidden="true" />
                                        <span>执行中</span>
                                      </span>
                                    ) : turn.status === "failed" ? (
                                      <span className="om-turn-status-pill danger">失败</span>
                                    ) : turn.status === "cancelled" ? (
                                      <span className="om-turn-status-pill neutral">已停止</span>
                                    ) : (
                                      <span className="om-turn-status-pill completed">已完成</span>
                                    )}
                                  </div>

                                  {/* Tool Steps + Reasoning + Plan */}
                                  <ToolTimeline
                                    toolCalls={turn.toolCalls}
                                    reasoningText={turn.reasoningText}
                                    planItems={turn.planItems}
                                    isRunning={isRunning}
                                    hasAssistantText={Boolean(turn.assistantText)}
                                  />

                                  {/* Streaming Markdown Output */}
                                  {turn.assistantText ? (
                                    <MobileMarkdown
                                      content={turn.assistantText}
                                      streaming={isRunning}
                                    />
                                  ) : isRunning &&
                                    !turn.reasoningText &&
                                    turn.toolCalls.length === 0 ? (
                                    <div className="om-turn-working">
                                      <span className="om-status-dot running" aria-hidden="true" />
                                      <span>正在同步流式响应…</span>
                                    </div>
                                  ) : null}

                                  {turn.errorMessage && (
                                    <div className="om-turn-error">{turn.errorMessage}</div>
                                  )}

                                  {/* Inline PermissionGate & QuestionGate inside Active Turn Card */}
                                  {turnApprovals.map((ap) => renderInlineApprovalGate(ap, false))}
                                  {turnQuestions.map((q) => renderInlineQuestionGate(q, false))}
                                </article>
                              )}
                            </div>
                          );
                        })}

                        {/* Orphaned thread-scoped approvals/questions fallback */}
                        {unmatchedThreadApprovals.map((ap) => renderInlineApprovalGate(ap, false))}
                        {unmatchedThreadQuestions.map((q) => renderInlineQuestionGate(q, false))}

                        {/* Embedded Prototype Preview Cards */}
                        {activePrototypes.map((proto) => (
                          <div key={proto.prototypeId} className="om-proto-card">
                            <div className="om-proto-info">
                              <div className="om-proto-icon">
                                <Layers size={18} />
                              </div>
                              <div style={{ minWidth: 0 }}>
                                <div className="om-proto-title">{proto.title}</div>
                                <div
                                  className="mono"
                                  style={{ fontSize: 11.5, color: "var(--ink-muted)" }}
                                >
                                  ollie-prototype:// v{proto.version}
                                </div>
                              </div>
                            </div>
                            <button
                              type="button"
                              className="om-btn om-btn-primary om-btn-compact"
                              onClick={() => void openPrototypeSandbox(proto)}
                            >
                              全屏预览
                            </button>
                          </div>
                        ))}

                        {/* Authoritative Delivery Receipts */}
                        {activeReceipts.length > 0 && (
                          <div className="om-receipts">
                            {activeReceipts.map((r) => (
                              <div key={r.requestId} className="om-receipt-pill">
                                <span>回执 {r.requestId.slice(0, 8)}</span>
                                <span>·</span>
                                <span>{r.stage}</span>
                                <span>(rev.{r.queueRevision})</span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </main>
                </div>

                {/* Floating ↓ 回到最新 Pill */}
                {showJumpLatest && activeThread && (
                  <button
                    type="button"
                    className="om-jump-latest"
                    onClick={jumpToLatest}
                  >
                    {activeRunningTurn && (
                      <span className="om-status-dot running" aria-hidden="true" />
                    )}
                    <ArrowDown size={14} />
                    <span>{activeRunningTurn ? "实时输出中 · 回到最新" : "回到最新"}</span>
                  </button>
                )}

                {/* Quick Action Chips + Floating Multiline Composer Capsule */}
                {activeThread && (
                  <div className="om-composer-dock">
                    {/* Compact Server Queue Strip */}
                    {activeQueue && activeQueue.entries.length > 0 && (
                      <div className="om-queue-strip">
                        <div className="om-queue-strip-head">
                          <span>
                            待发队列 {activeQueue.entries.length} 条 · rev.{activeQueue.revision}
                            {activeQueue.paused ? " (已暂停)" : ""}
                          </span>
                          <div className="om-queue-strip-actions">
                            <button
                              type="button"
                              className="om-queue-mini-btn"
                              disabled={!writable}
                              onClick={() =>
                                void (activeQueue.paused
                                  ? remoteApi.resumeQueue(
                                      activeThread.threadId,
                                      activeQueue.revision
                                    )
                                  : remoteApi.pauseQueue(
                                      activeThread.threadId,
                                      activeQueue.revision
                                    ))
                              }
                            >
                              {activeQueue.paused ? "恢复" : "暂停"}
                            </button>
                            <button
                              type="button"
                              className="om-queue-mini-btn"
                              onClick={() => setQueueExpanded((v) => !v)}
                            >
                              {queueExpanded ? "收起" : "展开"}
                            </button>
                          </div>
                        </div>
                        {queueExpanded &&
                          activeQueue.entries.map((item) => (
                            <div key={item.requestId} className="om-queue-item">
                              <span className="om-queue-prompt">{item.input.prompt}</span>
                              <button
                                type="button"
                                className="om-queue-remove"
                                disabled={!writable}
                                onClick={() =>
                                  void remoteApi.removeQueued(
                                    activeThread.threadId,
                                    item.requestId,
                                    activeQueue.revision
                                  )
                                }
                              >
                                撤回
                              </button>
                            </div>
                          ))}
                      </div>
                    )}

                    {/* Staged Image Attachment Pills */}
                    {stagedAttachments.length > 0 && (
                      <div className="om-pills">
                        {stagedAttachments.map((att) => (
                          <span key={att.attachmentId} className="om-pill om-pill-sm active">
                            <span>{att.name}</span>
                            <button
                              type="button"
                              aria-label={`移除 ${att.name}`}
                              style={{
                                border: 0,
                                background: "transparent",
                                color: "inherit",
                                padding: 2,
                                display: "inline-flex",
                                alignItems: "center",
                              }}
                              onClick={() =>
                                setStagedAttachments((prev) =>
                                  prev.filter((x) => x.attachmentId !== att.attachmentId)
                                )
                              }
                            >
                              <X size={12} />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}

                    {/* Horizontal Quick Action Chips (matching screenshot #50) */}
                    <div className="om-quick-chips" aria-label="快捷操作">
                      <button
                        type="button"
                        className="om-quick-chip"
                        disabled={!writable || !activeThreadSshOnline}
                        onClick={() => void submitMessageOrSteer("继续并运行测试验证")}
                      >
                        继续并跑测试
                      </button>
                      <button
                        type="button"
                        className="om-quick-chip"
                        disabled={!writable || !activeThreadSshOnline}
                        onClick={() => void submitMessageOrSteer("请简要总结当前改动和验证结果")}
                      >
                        总结改动
                      </button>
                      {activeThread.executionMode !== "plan" ? (
                        <button
                          type="button"
                          className="om-quick-chip"
                          disabled={!writable}
                          onClick={() => void handleLowerMode("plan")}
                        >
                          切到 Plan 模式
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="om-quick-chip"
                          onClick={() => setActiveTab("diff")}
                        >
                          查看 Diff
                        </button>
                      )}
                      <button
                        type="button"
                        className="om-quick-chip"
                        onClick={() => {
                          setLandPreview(null);
                          setRecoveryPreview(null);
                          setSheet("actions");
                        }}
                      >
                        <span
                          className="om-agent-dot"
                          style={{
                            width: 7,
                            height: 7,
                            background: getAgentColorVar(activeThread.activeAgentId),
                          }}
                        />
                        <span>
                          {formatAgentName(activeThread.activeAgentId)} ·{" "}
                          {MODE_LABELS[activeThread.executionMode]}
                        </span>
                        <ChevronDown size={12} />
                      </button>
                    </div>

                    <input
                      ref={cameraInputRef}
                      type="file"
                      accept="image/*"
                      capture="environment"
                      style={{ display: "none" }}
                      onChange={(e) => void handleImagePicked(e.target.files)}
                    />
                    <input
                      ref={photoInputRef}
                      type="file"
                      accept="image/*"
                      style={{ display: "none" }}
                      onChange={(e) => void handleImagePicked(e.target.files)}
                    />

                    {/* Floating Multiline Composer Capsule */}
                    <div className="om-composer-capsule">
                      <button
                        type="button"
                        className="om-composer-action"
                        disabled={!writable || !activeThreadSshOnline}
                        onClick={() => cameraInputRef.current?.click()}
                        title="拍照附图"
                        aria-label="拍照附图"
                      >
                        <Camera size={18} />
                      </button>
                      <button
                        type="button"
                        className="om-composer-action"
                        disabled={!writable || !activeThreadSshOnline}
                        onClick={() => photoInputRef.current?.click()}
                        title="相册选图"
                        aria-label="相册选图"
                      >
                        <ImageIcon size={18} />
                      </button>
                      <textarea
                        ref={composerTextareaRef}
                        rows={1}
                        value={draft}
                        onChange={(e) => setDraft(e.target.value)}
                        placeholder={
                          !writable
                            ? "离线或重同步中（保留草稿）"
                            : !activeThreadSshOnline
                              ? "桌面 SSH 未连接，请在电脑端重连"
                              : activeRunningTurn
                                ? "发送指令或中途插话…"
                                : "发送指令到 Ollie…"
                        }
                        className="om-composer-textarea"
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                            e.preventDefault();
                            void submitMessageOrSteer();
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="om-send-btn"
                        disabled={
                          !writable ||
                          !activeThreadSshOnline ||
                          (!draft.trim() && stagedAttachments.length === 0)
                        }
                        onClick={() => void submitMessageOrSteer()}
                        aria-label="发送指令"
                      >
                        <ArrowUp size={18} />
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}

            {/* TAB 2: CROSS-THREAD PENDING APPROVALS & QUESTIONS */}
            {activeTab === "pending" && (
              <div className="om-scroll">
                <main className="om-main">
                  {pendingCount === 0 && (
                    <div className="om-empty-card">
                      <div className="om-empty-icon ok">
                        <CheckCircle2 size={21} />
                      </div>
                      <div className="om-empty-title">全部已处理</div>
                      <div className="om-empty-desc">
                        当前没有待审批工具请求或 Agent 提问，桌面任务正在顺畅运行。
                      </div>
                    </div>
                  )}

                  {snapshot.pendingApprovals.map((ap) => renderInlineApprovalGate(ap, true))}
                  {snapshot.pendingQuestions.map((q) => renderInlineQuestionGate(q, true))}
                </main>
              </div>
            )}

            {/* TAB 3: READ-ONLY GIT DIFF WITH FILE JUMP CHIPS */}
            {activeTab === "diff" && (
              <div className="om-scroll">
                <main className="om-main">
                  {!activeThread ? (
                    <div className="om-empty-card">
                      <div className="om-empty-icon">
                        <FileDiff size={20} />
                      </div>
                      <div className="om-empty-title">请先选择会话</div>
                      <div className="om-empty-desc">打开左侧会话列表选择一个会话以审阅 Diff。</div>
                    </div>
                  ) : (activeDiff?.files ?? []).length === 0 ? (
                    <div className="om-empty-card">
                      <div className="om-empty-icon">
                        <FileDiff size={20} />
                      </div>
                      <div className="om-empty-title">暂无未提交改动</div>
                      <div className="om-empty-desc">当前会话工作区干净，没有可审阅的 Git Diff。</div>
                      <button
                        type="button"
                        className="om-btn om-btn-secondary om-btn-compact"
                        style={{ marginTop: 4 }}
                        disabled={!writable}
                        onClick={() => refreshDiffForThread(activeThread.threadId)}
                      >
                        <RefreshCw size={14} />
                        <span>刷新 Diff</span>
                      </button>
                    </div>
                  ) : (
                    <>
                      {activeDiff && (
                        <div className="om-diff-summary">
                          <span style={{ fontWeight: 660, color: "var(--ink-primary)" }}>
                            共 {activeDiff.files.length} 个变更文件
                          </span>
                          <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
                            <span className="om-diff-stats">
                              <span className="om-diff-add-stat">+{activeDiff.totalAdditions}</span>
                              <span className="om-diff-del-stat">-{activeDiff.totalDeletions}</span>
                            </span>
                            <button
                              type="button"
                              className="om-icon-btn"
                              style={{ minWidth: 34, minHeight: 34, padding: 0 }}
                              aria-label="刷新 Diff"
                              onClick={() => refreshDiffForThread(activeThread.threadId)}
                            >
                              <RefreshCw size={15} />
                            </button>
                          </div>
                        </div>
                      )}

                      {/* Horizontal File Jump Chips */}
                      {activeDiff && activeDiff.files.length > 1 && (
                        <div className="om-pills" aria-label="快速跳转到文件">
                          {activeDiff.files.map((f) => {
                            const shortName = f.path.split("/").pop() ?? f.path;
                            return (
                              <button
                                key={f.path}
                                type="button"
                                className="om-pill om-pill-sm mono"
                                onClick={() => {
                                  setCollapsedDiffFiles((prev) => ({ ...prev, [f.path]: false }));
                                  diffFileRefs.current[f.path]?.scrollIntoView({
                                    behavior: "smooth",
                                    block: "start",
                                  });
                                }}
                              >
                                <span>{shortName}</span>
                                <span className="om-diff-add-stat">+{f.additions}</span>
                              </button>
                            );
                          })}
                        </div>
                      )}

                      {(activeDiff?.files ?? []).map((f) => {
                        const patchLines = f.patch ? f.patch.split("\n") : [];
                        const collapsed = Boolean(collapsedDiffFiles[f.path]);
                        return (
                          <article
                            key={f.path}
                            ref={(el) => {
                              diffFileRefs.current[f.path] = el;
                            }}
                            className="om-diff-file"
                          >
                            <button
                              type="button"
                              className="om-diff-file-head"
                              aria-expanded={!collapsed}
                              onClick={() =>
                                setCollapsedDiffFiles((prev) => ({
                                  ...prev,
                                  [f.path]: !prev[f.path],
                                }))
                              }
                            >
                              <div className="om-diff-path-wrap">
                                <span className={`om-diff-status-tag ${f.status}`}>
                                  {diffStatusGlyph(f.status)}
                                </span>
                                <span className="om-diff-path" title={f.path}>
                                  {f.path}
                                </span>
                              </div>
                              <span className="om-diff-stats">
                                <span className="om-diff-add-stat">+{f.additions}</span>
                                <span className="om-diff-del-stat">-{f.deletions}</span>
                                {collapsed ? (
                                  <ChevronRight size={14} color="var(--ink-muted)" />
                                ) : (
                                  <ChevronDown size={14} color="var(--ink-muted)" />
                                )}
                              </span>
                            </button>
                            {!collapsed && patchLines.length > 0 && (
                              <div className="om-diff-scroll">
                                <div className="om-diff-lines">
                                  {patchLines.map((line, idx) => (
                                    <div
                                      key={`${f.path}-${idx}`}
                                      className={`om-diff-line ${classifyPatchLine(line)}`}
                                    >
                                      {line || " "}
                                    </div>
                                  ))}
                                </div>
                              </div>
                            )}
                          </article>
                        );
                      })}
                    </>
                  )}
                </main>
              </div>
            )}

            {/* TAB 4: SESSIONS FLEET + DEVICE & LAN TELEMETRY */}
            {activeTab === "device" && (
              <div className="om-scroll">
                <main className="om-main">
                  {/* Connected Host Telemetry Card */}
                  <div className="om-card">
                    <div className="om-host-head">
                      <div className="om-host-badge">
                        <Laptop size={21} />
                        <span className="om-host-badge-dot" aria-hidden="true" />
                      </div>
                      <div className="om-host-copy">
                        <div className="om-host-name">{snapshot.host.displayName}</div>
                        <span
                          className={`badge ${conn.phase === "ready" ? "badge-ok" : "badge-warn"}`}
                          style={{ width: "fit-content" }}
                        >
                          {conn.phase === "ready"
                            ? `Noise IK · 局域网 ${conn.latencyMs != null ? `${conn.latencyMs}ms` : "直连"}`
                            : conn.phase}
                        </span>
                      </div>
                    </div>

                    <div className="om-kv-list">
                      <div className="om-kv-row">
                        <span className="om-kv-label">主机公钥指纹</span>
                        <span className="om-kv-val mono">{snapshot.host.fingerprint}</span>
                      </div>
                      <div className="om-kv-row">
                        <span className="om-kv-label">活跃端点</span>
                        <span className="om-kv-val mono">{conn.activeEndpoint ?? "—"}</span>
                      </div>
                      <div className="om-kv-row">
                        <span className="om-kv-label">实时延迟</span>
                        <span className="om-kv-val mono">
                          {conn.latencyMs != null ? `${conn.latencyMs} ms` : "测量中"}
                        </span>
                      </div>
                      <div className="om-kv-row">
                        <span className="om-kv-label">桌面电源</span>
                        <span
                          className="om-kv-val"
                          style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
                        >
                          <BatteryCharging size={14} />
                          <span>
                            {snapshot.desktopOnBattery ? "电池供电" : "外接电源"} ·{" "}
                            {snapshot.desktopKeepAwakeActive ? "防休眠生效中" : "允许空闲休眠"}
                          </span>
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Full Sessions & Projects Fleet Overview */}
                  <div className="om-section-row">
                    <span className="om-section-label">
                      <MessageSquare size={14} />
                      <span>所有会话 ({snapshot.threads.length})</span>
                    </span>
                    <button
                      type="button"
                      className="om-btn om-btn-primary om-btn-pill"
                      style={{ minHeight: 34, padding: "0 12px", fontSize: 12.5 }}
                      disabled={!writable}
                      onClick={() => setSheet("new_thread")}
                    >
                      <Plus size={14} />
                      <span>新建会话</span>
                    </button>
                  </div>

                  <div className="om-pills" role="tablist" aria-label="按项目筛选会话">
                    <button
                      type="button"
                      className={`om-pill om-pill-sm ${projectFilter === "all" ? "active" : ""}`}
                      onClick={() => setProjectFilter("all")}
                    >
                      全部 ({snapshot.threads.length})
                    </button>
                    {snapshot.projects.map((p) => {
                      const online = isProjectInteractive(p, snapshot.connectedSshIdentities);
                      return (
                        <button
                          key={p.projectId}
                          type="button"
                          className={`om-pill om-pill-sm ${projectFilter === p.projectId ? "active" : ""}`}
                          onClick={() => setProjectFilter(p.projectId)}
                        >
                          {p.ssh && (
                            <span className={`om-ssh-dot ${online ? "online" : "offline"}`} />
                          )}
                          <span>{p.name}</span>
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      className={`om-pill om-pill-sm ${projectFilter === "direct" ? "active" : ""}`}
                      onClick={() => setProjectFilter("direct")}
                    >
                      单聊
                    </button>
                  </div>

                  <div className="om-session-list">
                    {filteredThreads.map((th) => {
                      const running = runningThreadIds.has(th.threadId);
                      const pendingHere = pendingThreadIds.has(th.threadId);
                      const projectName = th.projectId ? projectNameById.get(th.projectId) : null;
                      return (
                        <button
                          key={th.threadId}
                          type="button"
                          className={`om-session-card${th.threadId === activeThreadId ? " active" : ""}`}
                          onClick={() => {
                            setActiveThreadId(th.threadId);
                            setActiveTab("chat");
                          }}
                        >
                          <div className="om-session-body">
                            <div className="om-session-top">
                              <span
                                className="om-agent-dot"
                                style={{ background: getAgentColorVar(th.activeAgentId) }}
                              />
                              <span className="om-session-title">{th.title}</span>
                            </div>
                            <div className="om-session-meta">
                              <span>{formatAgentName(th.activeAgentId)}</span>
                              {projectName && (
                                <>
                                  <span>·</span>
                                  <span className="om-meta-tag">
                                    <span className="om-ellipsis">{projectName}</span>
                                  </span>
                                </>
                              )}
                              <span>·</span>
                              <span className="om-meta-tag mono">
                                <GitBranch size={11} />
                                <span className="om-ellipsis">{th.worktreeBranch ?? "direct"}</span>
                              </span>
                            </div>
                          </div>

                          <div className="om-session-trail">
                            {pendingHere ? (
                              <span className="badge badge-warn">待审批</span>
                            ) : running ? (
                              <span className="badge badge-running">执行中</span>
                            ) : (
                              <span className="badge badge-neutral">
                                {MODE_LABELS[th.executionMode]}
                              </span>
                            )}
                            <ChevronRight size={16} />
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {/* Appearance Theme Card */}
                  <div className="om-card">
                    <div className="om-section-row">
                      <span className="om-section-label">外观主题</span>
                      <span className="om-field-hint">
                        {theme === "dark" ? "Obsidian Slate" : "Warm Alabaster"}
                      </span>
                    </div>
                    <div className="om-segmented om-segmented-two" role="group" aria-label="外观主题">
                      <button
                        type="button"
                        className={theme === "light" ? "active" : ""}
                        onClick={() => applyTheme("light")}
                      >
                        <Sun size={15} />
                        <span>浅色</span>
                      </button>
                      <button
                        type="button"
                        className={theme === "dark" ? "active" : ""}
                        onClick={() => applyTheme("dark")}
                      >
                        <Moon size={15} />
                        <span>深色</span>
                      </button>
                    </div>
                  </div>

                  <button
                    type="button"
                    className="om-btn om-btn-danger om-btn-full"
                    onClick={() => {
                      void disconnectHost();
                      snapshotMetaRef.current = null;
                      setSnapshot(null);
                    }}
                  >
                    断开局域网连接
                  </button>
                </main>
              </div>
            )}
          </div>

          {/* Clean 4-Icon Sticky Frosted Bottom Navigation Bar (matches Screenshot #50) */}
          <nav className="om-tabbar" aria-label="主导航">
            <button
              type="button"
              className={activeTab === "chat" ? "active" : ""}
              onClick={() => setActiveTab("chat")}
            >
              <MessageSquare size={20} />
              <span>对话</span>
            </button>
            <button
              type="button"
              className={activeTab === "pending" ? "active" : ""}
              onClick={() => setActiveTab("pending")}
            >
              <ShieldAlert size={20} />
              <span>审批</span>
              {pendingCount > 0 && <span className="om-tab-badge">{pendingCount}</span>}
            </button>
            <button
              type="button"
              className={activeTab === "diff" ? "active" : ""}
              onClick={() => setActiveTab("diff")}
            >
              <FileDiff size={20} />
              <span>Diff</span>
              {(activeDiff?.files.length ?? 0) > 0 && (
                <span className="om-tab-badge info">{activeDiff?.files.length}</span>
              )}
            </button>
            <button
              type="button"
              className={activeTab === "device" ? "active" : ""}
              onClick={() => setActiveTab("device")}
            >
              <Monitor size={20} />
              <span>设备</span>
            </button>
          </nav>

          {/* Left Slide-Over Session & Project Drawer */}
          <SessionDrawer
            open={drawerOpen}
            onClose={() => setDrawerOpen(false)}
            hostName={hostDisplayName}
            latencyMs={conn.latencyMs}
            desktopKeepAwakeActive={snapshot.desktopKeepAwakeActive}
            desktopOnBattery={snapshot.desktopOnBattery}
            projects={snapshot.projects}
            connectedSshIdentities={snapshot.connectedSshIdentities}
            threads={snapshot.threads}
            runningThreadIds={runningThreadIds}
            pendingThreadIds={pendingThreadIds}
            activeThreadId={activeThreadId}
            projectFilter={projectFilter}
            onSelectProjectFilter={setProjectFilter}
            onSelectThread={(threadId) => {
              setActiveThreadId(threadId);
              setActiveTab("chat");
            }}
            onNewThread={() => setSheet("new_thread")}
            writable={writable}
            theme={theme}
            onToggleTheme={toggleTheme}
          />
        </>
      )}

      {/* ====================================================================
          BOTTOM SHEET: '⋯' SESSION ACTIONS
          (Lower-Only Mode Ratchet, Agent Switcher, Worktree Landing, Recovery)
          ==================================================================== */}
      {sheet === "actions" && activeThread && (
        <div className="om-sheet-backdrop" onClick={() => setSheet(null)}>
          <div className="om-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="om-grabber" />
            <div className="om-sheet-head">
              <strong className="om-sheet-title">会话操作与工作区</strong>
              <button
                type="button"
                className="om-icon-btn"
                aria-label="关闭面板"
                onClick={() => setSheet(null)}
              >
                <X size={18} />
              </button>
            </div>

            <div className="om-field-group">
              <div className="om-field-label">
                <span>执行模式棘轮</span>
                <span className="om-field-hint">手机仅可维持或调低</span>
              </div>
              <div className="om-mode-grid">
                {EXECUTION_MODE_ORDER.map((m) => {
                  const allowed = canLowerModeTo(activeThread.executionMode, m);
                  const active = activeThread.executionMode === m;
                  return (
                    <button
                      key={m}
                      type="button"
                      className={`om-mode-btn${active ? " active" : ""}${!allowed ? " locked" : ""}`}
                      disabled={!writable || !allowed}
                      onClick={() => void handleLowerMode(m)}
                    >
                      {!allowed && <Lock size={13} />}
                      <span>{MODE_LABELS[m]}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="om-field-group">
              <div className="om-field-label">
                <span>当前会话 Agent</span>
              </div>
              <div className="om-segmented om-segmented-full">
                {["codex", "claude", "ollie"].map((ag) => (
                  <button
                    key={ag}
                    type="button"
                    className={activeThread.activeAgentId === ag ? "active" : ""}
                    disabled={!writable}
                    onClick={() => void handleSwitchAgent(ag)}
                  >
                    <span
                      className="om-agent-dot"
                      style={{ background: getAgentColorVar(ag) }}
                    />
                    <span>{formatAgentName(ag)}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="om-action-grid">
              <button
                type="button"
                className="om-btn om-btn-secondary"
                disabled={!writable}
                onClick={() => void handlePreviewLand()}
              >
                <GitBranch size={16} />
                <span>合并 Worktree</span>
              </button>
              <button
                type="button"
                className="om-btn om-btn-secondary"
                disabled={!writable}
                onClick={() => void handlePreviewRecovery()}
              >
                <RotateCcw size={16} />
                <span>快照回滚</span>
              </button>
            </div>

            {landPreview && (
              <div className="om-preview-card">
                <div className="om-section-row">
                  <strong style={{ fontSize: 14 }}>
                    合并至 <span className="mono">{landPreview.targetBranch}</span>
                  </strong>
                  <span className="om-diff-stats">
                    <span className="om-diff-add-stat">+{landPreview.diff.totalAdditions}</span>
                    <span className="om-diff-del-stat">-{landPreview.diff.totalDeletions}</span>
                  </span>
                </div>
                <div style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>
                  共 {landPreview.diff.files.length} 个变更文件
                </div>
                {landPreview.diff.files.length > 0 && (
                  <div className="om-preview-file-list">
                    {landPreview.diff.files.slice(0, 6).map((f) => (
                      <div key={f.path} className="om-preview-file-row">
                        <span>{f.path}</span>
                        <span className="om-diff-add-stat">+{f.additions}</span>
                      </div>
                    ))}
                  </div>
                )}
                <button
                  type="button"
                  className="om-btn om-btn-primary om-btn-full"
                  onClick={() => void handleConfirmLand()}
                >
                  <Check size={16} />
                  <span>确认合并 Worktree</span>
                </button>
              </div>
            )}

            {recoveryPreview && (
              <div className="om-preview-card">
                <strong style={{ fontSize: 14 }}>
                  将还原 {recoveryPreview.changes.length} 项文件变更
                </strong>
                <div style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>
                  当前工作区改动会自动保存至 Rescue 快照，支持随时找回。
                </div>
                {recoveryPreview.changes.length > 0 && (
                  <div className="om-preview-file-list">
                    {recoveryPreview.changes.slice(0, 6).map((ch) => (
                      <div key={`${ch.status}-${ch.path}`} className="om-preview-file-row">
                        <span>{ch.path}</span>
                        <span className="badge badge-neutral">{ch.status}</span>
                      </div>
                    ))}
                  </div>
                )}
                <button
                  type="button"
                  className="om-btn om-btn-danger om-btn-full"
                  onClick={() => void handleApplyRecovery()}
                >
                  <RotateCcw size={15} />
                  <span>凭 RecoveryStamp 确认回滚</span>
                </button>
              </div>
            )}

            <div className="om-section-row" style={{ paddingTop: 2 }}>
              <span className="om-section-label">外观主题</span>
              <button
                type="button"
                className="om-btn om-btn-secondary om-btn-pill"
                onClick={toggleTheme}
              >
                {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
                <span>{theme === "dark" ? "切至浅色" : "切至深色"}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ====================================================================
          BOTTOM SHEET: ISOLATED OLLIE_PROTOTYPE SANDBOX PREVIEW
          ==================================================================== */}
      {sheet === "prototype" && prototypePreview && (
        <div className="om-sheet-backdrop" onClick={() => setSheet(null)}>
          <div className="om-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="om-grabber" />
            <div className="om-sheet-head">
              <strong className="om-sheet-title">{prototypePreview.title}</strong>
              <button
                type="button"
                className="om-icon-btn"
                aria-label="关闭沙箱预览"
                onClick={() => setSheet(null)}
              >
                <X size={18} />
              </button>
            </div>
            <iframe
              ref={protoIframeRef}
              title={prototypePreview.title}
              src={
                isMobileTauriRuntime()
                  ? "ollie-prototype://localhost/frame"
                  : "/prototype-frame.html"
              }
              className="om-proto-frame"
              sandbox="allow-scripts"
            />
          </div>
        </div>
      )}

      {/* ====================================================================
          BOTTOM SHEET: NEW REMOTE THREAD
          ==================================================================== */}
      {sheet === "new_thread" && snapshot && (
        <div className="om-sheet-backdrop" onClick={() => setSheet(null)}>
          <div className="om-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="om-grabber" />
            <div className="om-sheet-head">
              <strong className="om-sheet-title">新建会话</strong>
              <button
                type="button"
                className="om-icon-btn"
                aria-label="关闭新建面板"
                onClick={() => setSheet(null)}
              >
                <X size={18} />
              </button>
            </div>

            <div className="om-field-group">
              <div className="om-field-label">
                <span>目标项目</span>
                <span className="om-field-hint">继承项目默认执行模式</span>
              </div>
              <div className="om-pills">
                <button
                  type="button"
                  className={`om-pill om-pill-sm ${newThreadProject === null ? "active" : ""}`}
                  onClick={() => setNewThreadProject(null)}
                >
                  无项目单聊
                </button>
                {snapshot.projects.map((p) => {
                  const online = isProjectInteractive(p, snapshot.connectedSshIdentities);
                  return (
                    <button
                      key={p.projectId}
                      type="button"
                      className={`om-pill om-pill-sm ${newThreadProject === p.projectId ? "active" : ""}`}
                      disabled={!online}
                      onClick={() => setNewThreadProject(p.projectId)}
                    >
                      {p.ssh && (
                        <span className={`om-ssh-dot ${online ? "online" : "offline"}`} />
                      )}
                      <span>{p.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="om-field-group">
              <div className="om-field-label">
                <span>默认 Agent</span>
              </div>
              <div className="om-segmented om-segmented-full">
                {["codex", "claude", "ollie"].map((ag) => (
                  <button
                    key={ag}
                    type="button"
                    className={newThreadAgent === ag ? "active" : ""}
                    onClick={() => setNewThreadAgent(ag)}
                  >
                    <span
                      className="om-agent-dot"
                      style={{ background: getAgentColorVar(ag) }}
                    />
                    <span>{formatAgentName(ag)}</span>
                  </button>
                ))}
              </div>
            </div>

            <button
              type="button"
              className="om-btn om-btn-primary om-btn-full"
              onClick={async () => {
                try {
                  const created = await remoteApi.createThread(
                    newThreadProject,
                    undefined,
                    newThreadAgent
                  );
                  setSheet(null);
                  await hydrateBootstrap();
                  setActiveThreadId(created.threadId);
                  setActiveTab("chat");
                } catch (err) {
                  showError(err, "创建会话失败");
                }
              }}
            >
              <Plus size={16} />
              <span>创建并进入会话</span>
            </button>
          </div>
        </div>
      )}

      {/* UNIFIED QR SCANNER MODAL (Native iOS AVFoundation + WebView Fallback) */}
      <QrScannerModal
        open={scannerOpen}
        onClose={handleCloseScanner}
        onScanned={handleQrScanned}
      />
    </div>
  );
};
