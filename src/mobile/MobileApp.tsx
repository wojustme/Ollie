import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, RefreshCw, WifiOff } from "lucide-react";
import type {
  AgentDoctorItem,
  AgentExecutionMode,
  AgentModelDescriptor,
  PrototypeSummary,
  ThreadRecord,
  WorktreeDiffResponse,
} from "../ipc/types.ts";
import {
  appendSteeringNoteToTurns,
  applyCoalescedDeltasToTurns,
  applyControlEvent,
  applyMobileTheme,
  applyStreamEventToTurns,
  buildMobileDraftThread,
  canSelectModeOnMobile,
  canWriteToDesktop,
  createStreamingDeltaBuffer,
  doesEventMutateSnapshot,
  isEventFreshForSnapshot,
  isMobileDraftThreadId,
  isProjectInteractive,
  mergeFetchedTurns,
  mergeOlderTurnsPage,
  mobileDraftKey,
  readMobileThemePreference,
  type MobileConnectionState,
  type MobileThemePreference,
  type RemoteApprovalDecision,
  type RemoteBootstrapSnapshot,
  type SequencedControlEvent,
  type StreamingDeltaBuffer,
  type ThreadQueueState,
  type TurnsByThread,
} from "./model.ts";
import { clampExecutionMode } from "../utils/agents.ts";
import {
  connectPinnedHost,
  disconnectHost,
  discoverLanHosts,
  forgetPinnedHost,
  getMobileConnectionState,
  isMobileTauriRuntime,
  pairWithPin,
  pairWithQr,
  remoteApi,
  resumeConnection,
  scanQrNative,
  subscribeMobileDeepLinks,
  subscribeMobileEvents,
  type DiscoveredLanHost,
} from "./transport.ts";
import { GlobalInboxSheet } from "./GlobalInboxSheet.tsx";
import { HomeWorkspace, type HomeTabMode } from "./HomeWorkspace.tsx";
import { HostStatusSheet } from "./HostStatusSheet.tsx";
import {
  resolveMobileSelectableAgents,
  type MobileCatalogContext,
} from "./MobileConfigSheet.tsx";
import { PairingScreen } from "./PairingScreen.tsx";
import { ProjectThreadsView, type ProjectListScope } from "./ProjectThreadsView.tsx";
import { QrScannerModal } from "./QrScannerModal.tsx";
import { ThreadMetaSheet } from "./ThreadMetaSheet.tsx";
import { ThreadWorkspace } from "./ThreadWorkspace.tsx";
import {
  formatMobileError,
  INITIAL_CONN,
  loadPinnedHost,
  mergeConnectionState,
  savePinnedHost,
  type StoredPinnedHost,
} from "./utils.ts";

type MobileRoute =
  | { screen: "home" }
  | { screen: "project"; scope: ProjectListScope }
  | {
      screen: "thread";
      threadId: string;
      returnTo: { screen: "home" } | { screen: "project"; scope: ProjectListScope };
    };

interface ThreadDiffState {
  status: "idle" | "loaded" | "error";
  loading: boolean;
  error: string | null;
  stale: boolean;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === "string" ? reader.result : "";
      const idx = res.indexOf(",");
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(reader.error ?? new Error("无法读取图片文件"));
    reader.readAsDataURL(file);
  });
}

export const MobileApp: React.FC = () => {
  const [conn, setConn] = useState<MobileConnectionState>(INITIAL_CONN);
  const [pinnedHost, setPinnedHost] = useState<StoredPinnedHost | null>(() => loadPinnedHost());
  const [discoveredHosts, setDiscoveredHosts] = useState<DiscoveredLanHost[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [qrModalOpen, setQrModalOpen] = useState(false);

  const [snapshot, setSnapshot] = useState<RemoteBootstrapSnapshot | null>(null);
  const [turnsByThread, setTurnsByThread] = useState<TurnsByThread>({});
  const [loadingTurnsByThread, setLoadingTurnsByThread] = useState<Record<string, boolean>>({});
  const [hasOlderByThread, setHasOlderByThread] = useState<Record<string, boolean>>({});
  const [diffByThread, setDiffByThread] = useState<Record<string, WorktreeDiffResponse>>({});
  const [diffStateByThread, setDiffStateByThread] = useState<Record<string, ThreadDiffState>>({});
  const [prototypesByThread, setPrototypesByThread] = useState<Record<string, PrototypeSummary[]>>(
    {}
  );

  // Synced desktop Agent & model catalog
  const [doctorItems, setDoctorItems] = useState<AgentDoctorItem[]>([]);
  const [discoveredModels, setDiscoveredModels] = useState<Record<string, AgentModelDescriptor[]>>(
    {}
  );
  const [modelsLiveByAgent, setModelsLiveByAgent] = useState<Record<string, boolean>>({});

  // Archived threads (fetched lazily when opening Archived view)
  const [archivedThreads, setArchivedThreads] = useState<ThreadRecord[]>([]);
  const [archivedLoading, setArchivedLoading] = useState(false);

  // Navigation & overlays
  const [homeMode, setHomeMode] = useState<HomeTabMode>("directory");
  const [route, setRoute] = useState<MobileRoute>({ screen: "home" });
  const [draftThreads, setDraftThreads] = useState<Record<string, ThreadRecord>>({});
  const [hostSheetOpen, setHostSheetOpen] = useState(false);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [menuThread, setMenuThread] = useState<ThreadRecord | null>(null);
  const [metaBusy, setMetaBusy] = useState(false);
  const [resyncing, setResyncing] = useState(false);
  const [steeringRequestByThread, setSteeringRequestByThread] = useState<Record<string, string>>({});
  const [reorderingByThread, setReorderingByThread] = useState<Record<string, boolean>>({});

  const [toast, setToast] = useState<{ text: string; isError: boolean } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const [themePref, setThemePref] = useState<MobileThemePreference>(() =>
    readMobileThemePreference()
  );

  const snapshotRef = useRef<RemoteBootstrapSnapshot | null>(null);
  const connRef = useRef<MobileConnectionState>(conn);
  const cursorRef = useRef<number>(0);
  const routeRef = useRef<MobileRoute>(route);
  const diffStateRef = useRef<Record<string, ThreadDiffState>>({});
  const inFlightDiffRef = useRef<Map<string, Promise<void>>>(new Map());
  const diffSeqRef = useRef<Record<string, number>>({});
  const deltaBufferRef = useRef<StreamingDeltaBuffer | null>(null);
  const bootstrapPromiseRef = useRef<Promise<boolean> | null>(null);
  const mountedAtRef = useRef<number>(Date.now());
  const lastResumeAtRef = useRef<number>(0);

  useEffect(() => {
    connRef.current = conn;
  }, [conn]);

  useEffect(() => {
    snapshotRef.current = snapshot;
    if (snapshot) cursorRef.current = snapshot.cursor;
  }, [snapshot]);

  useEffect(() => {
    routeRef.current = route;
  }, [route]);

  useEffect(() => {
    diffStateRef.current = diffStateByThread;
  }, [diffStateByThread]);

  // Theme application + system preference listener
  useEffect(() => {
    applyMobileTheme(themePref);
    if (themePref !== "system" || typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = () => applyMobileTheme("system");
    mq.addEventListener?.("change", listener);
    return () => mq.removeEventListener?.("change", listener);
  }, [themePref]);

  const notify = useCallback((text: string, isError = false) => {
    setToast({ text, isError });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), isError ? 4000 : 2400);
  }, []);

  const upsertQueueState = useCallback((q: ThreadQueueState) => {
    setSnapshot((prev) =>
      prev
        ? {
            ...prev,
            queues: [...prev.queues.filter((x) => x.threadId !== q.threadId), q],
          }
        : prev
    );
  }, []);

  const loadThreadTurns = useCallback(
    async (threadId: string, beforeSeq?: number | null) => {
      setLoadingTurnsByThread((prev) => ({ ...prev, [threadId]: true }));
      try {
        const fetched = await remoteApi.turnsPage(threadId, beforeSeq ?? null, 30);
        setTurnsByThread((prev) => {
          const existing = prev[threadId] ?? [];
          const merged = beforeSeq
            ? mergeOlderTurnsPage(existing, fetched)
            : mergeFetchedTurns(existing, fetched);
          return { ...prev, [threadId]: merged };
        });
        setHasOlderByThread((prev) => ({ ...prev, [threadId]: fetched.length >= 30 }));
      } catch (err) {
        notify(formatMobileError(err), true);
      } finally {
        setLoadingTurnsByThread((prev) => ({ ...prev, [threadId]: false }));
      }
    },
    [notify]
  );

  const loadThreadPrototypes = useCallback(async (threadId: string) => {
    try {
      const list = await remoteApi.listPrototypes(threadId);
      setPrototypesByThread((prev) => ({ ...prev, [threadId]: list }));
    } catch {
      // non-fatal
    }
  }, []);

  const patchThreadDiffState = useCallback(
    (
      threadId: string,
      updater: (prev: ThreadDiffState | undefined) => ThreadDiffState | null
    ) => {
      const nextEntry = updater(diffStateRef.current[threadId]);
      if (nextEntry === null) {
        if (threadId in diffStateRef.current) {
          const copy = { ...diffStateRef.current };
          delete copy[threadId];
          diffStateRef.current = copy;
        }
        setDiffStateByThread((prev) => {
          if (!(threadId in prev)) return prev;
          const next = { ...prev };
          delete next[threadId];
          return next;
        });
        return;
      }
      diffStateRef.current = { ...diffStateRef.current, [threadId]: nextEntry };
      setDiffStateByThread((prev) => ({ ...prev, [threadId]: nextEntry }));
    },
    []
  );

  const refreshDiffForThread = useCallback(
    async (threadId: string, opts?: { force?: boolean; silent?: boolean }) => {
      if (!threadId || isMobileDraftThreadId(threadId) || !connRef.current.controlReady) {
        return;
      }

      const existingFlight = inFlightDiffRef.current.get(threadId);
      if (existingFlight) {
        return existingFlight;
      }

      const cur = diffStateRef.current[threadId];
      if (!opts?.force && cur && (cur.status === "loaded" || cur.status === "error") && !cur.stale) {
        return;
      }

      const seq = (diffSeqRef.current[threadId] ?? 0) + 1;
      diffSeqRef.current[threadId] = seq;

      patchThreadDiffState(threadId, (prev) => ({
        status: prev?.status ?? "idle",
        loading: true,
        error: prev?.error ?? null,
        stale: prev?.stale ?? false,
      }));

      const task = (async () => {
        try {
          const res = await remoteApi.workspaceDiff(threadId);
          if (diffSeqRef.current[threadId] !== seq) return;
          setDiffByThread((prev) => ({ ...prev, [threadId]: res.diff }));
          patchThreadDiffState(threadId, () => ({
            status: "loaded",
            loading: false,
            error: null,
            stale: false,
          }));
        } catch (err) {
          if (diffSeqRef.current[threadId] !== seq) return;
          const msg = formatMobileError(err);
          patchThreadDiffState(threadId, () => ({
            status: "error",
            loading: false,
            error: msg,
            stale: false,
          }));
          if (!opts?.silent) {
            notify(msg, true);
          }
        } finally {
          if (diffSeqRef.current[threadId] === seq) {
            inFlightDiffRef.current.delete(threadId);
          }
        }
      })();

      inFlightDiffRef.current.set(threadId, task);
      return task;
    },
    [notify, patchThreadDiffState]
  );

  const handleEnsureDiff = useCallback(
    (threadId: string) => {
      void refreshDiffForThread(threadId, { force: false, silent: true });
    },
    [refreshDiffForThread]
  );

  const handleRefreshDiff = useCallback(
    (threadId: string) => {
      void refreshDiffForThread(threadId, { force: true, silent: false });
    },
    [refreshDiffForThread]
  );

  const syncAgentsCatalog = useCallback(async () => {
    try {
      const cat = await remoteApi.agentsCatalog();
      setDoctorItems(cat.doctorItems ?? []);
      setSnapshot((prev) =>
        prev
          ? {
              ...prev,
              customAgents: cat.customAgents,
              agentOverrides: cat.agentOverrides,
              llmConfig: cat.llmConfig,
              sshAgents: cat.sshAgents,
            }
          : prev
      );
    } catch {
      // Fallback to bootstrap metadata silently
    }
  }, []);

  const performBootstrap = useCallback((): Promise<boolean> => {
    if (bootstrapPromiseRef.current) return bootstrapPromiseRef.current;
    const task = (async () => {
      setResyncing(true);
      try {
        const snap = await remoteApi.bootstrap();
        snapshotRef.current = snap;
        cursorRef.current = snap.cursor;
        setSnapshot(snap);
        setConn((prev) => ({
          ...prev,
          phase: prev.linkReady ? "ready" : prev.phase,
          controlReady: true,
          host: snap.host,
          deviceId: snap.device.deviceId,
          serverEpoch: snap.serverEpoch,
          lastCursor: snap.cursor,
        }));
        // Mark any previously cached diffs stale after a full resync/reconnect
        const cachedDiffEntries = Object.entries(diffStateRef.current);
        if (cachedDiffEntries.length > 0) {
          const nextDiffStates: Record<string, ThreadDiffState> = {};
          for (const [key, entry] of cachedDiffEntries) {
            nextDiffStates[key] = { ...entry, stale: true };
          }
          diffStateRef.current = nextDiffStates;
          setDiffStateByThread(nextDiffStates);
        }
        // Reload active thread turns if currently inside a persisted thread
        const curRoute = routeRef.current;
        if (curRoute.screen === "thread" && !isMobileDraftThreadId(curRoute.threadId)) {
          void loadThreadTurns(curRoute.threadId);
          void loadThreadPrototypes(curRoute.threadId);
        }
        // Non-blocking sync of full desktop CLI doctor & SSH agent catalog
        void syncAgentsCatalog();
        return true;
      } catch (err) {
        notify(formatMobileError(err), true);
        return false;
      } finally {
        bootstrapPromiseRef.current = null;
        setResyncing(false);
      }
    })();
    bootstrapPromiseRef.current = task;
    return task;
  }, [loadThreadTurns, loadThreadPrototypes, syncAgentsCatalog, notify]);

  const loadArchivedThreads = useCallback(
    async (showLoading = true): Promise<boolean> => {
      if (showLoading) setArchivedLoading(true);
      try {
        const list = await remoteApi.threadsList(null, true);
        setArchivedThreads(list.filter((t) => t.archived));
        return true;
      } catch (err) {
        notify(formatMobileError(err), true);
        return false;
      } finally {
        if (showLoading) setArchivedLoading(false);
      }
    },
    [notify]
  );

  // 60fps StreamingDeltaBuffer (preserved from V1)
  useEffect(() => {
    const buf = createStreamingDeltaBuffer({
      isHidden: () => typeof document !== "undefined" && document.hidden,
      onFlush: (deltas) => {
        if (deltas.length === 0) return;
        setTurnsByThread((prev) => applyCoalescedDeltasToTurns(prev, deltas));
      },
    });
    deltaBufferRef.current = buf;
    return () => {
      buf.dispose(false);
      deltaBufferRef.current = null;
    };
  }, []);

  // Handle sequenced control events from Desktop over Noise IK WS
  const handleControlEvent = useCallback(
    (ev: SequencedControlEvent) => {
      const currentSnap = snapshotRef.current;
      if (!currentSnap) return;

      if (!isEventFreshForSnapshot({ serverEpoch: currentSnap.serverEpoch, cursor: cursorRef.current }, ev)) {
        if (ev.serverEpoch !== currentSnap.serverEpoch) {
          void performBootstrap();
        }
        return;
      }

      cursorRef.current = Math.max(cursorRef.current, ev.cursor);

      // High-frequency streaming events go through the 60fps rAF buffer
      const buffered = deltaBufferRef.current?.enqueueEvent(ev) ?? false;
      if (!buffered) {
        if (ev.payload.type === "turn_finished" || ev.payload.type === "turn_started") {
          deltaBufferRef.current?.flush();
        }
        setTurnsByThread((prev) => applyStreamEventToTurns(prev, ev));
      }

      if (ev.payload.type === "turn_finished") {
        const finishedTid = ev.payload.turn.threadId;
        const existingDiffState = diffStateRef.current[finishedTid];
        if (existingDiffState && !existingDiffState.stale) {
          patchThreadDiffState(finishedTid, (prev) =>
            prev ? { ...prev, stale: true } : null
          );
        }
        const curRoute = routeRef.current;
        if (curRoute.screen === "thread" && curRoute.threadId === finishedTid) {
          const threadRec = snapshotRef.current?.threads.find((t) => t.threadId === finishedTid);
          if (threadRec?.projectId) {
            void refreshDiffForThread(finishedTid, { force: true, silent: true });
          }
        }
      }

      if (ev.payload.type === "thread_deleted") {
        const deletedId = ev.payload.thread_id;
        inFlightDiffRef.current.delete(deletedId);
        delete diffSeqRef.current[deletedId];
        setArchivedThreads((prev) => prev.filter((t) => t.threadId !== deletedId));
        setDiffByThread((prev) => {
          if (!(deletedId in prev)) return prev;
          const next = { ...prev };
          delete next[deletedId];
          return next;
        });
        patchThreadDiffState(deletedId, () => null);
        setPrototypesByThread((prev) => {
          if (!(deletedId in prev)) return prev;
          const next = { ...prev };
          delete next[deletedId];
          return next;
        });
        setLoadingTurnsByThread((prev) => {
          if (!(deletedId in prev)) return prev;
          const next = { ...prev };
          delete next[deletedId];
          return next;
        });
        setHasOlderByThread((prev) => {
          if (!(deletedId in prev)) return prev;
          const next = { ...prev };
          delete next[deletedId];
          return next;
        });
        setMenuThread((prev) => (prev?.threadId === deletedId ? null : prev));
        setRoute((prev) =>
          prev.screen === "thread" && prev.threadId === deletedId ? prev.returnTo : prev
        );
      }

      if (ev.payload.type === "prototype_changed") {
        const { thread_id, prototype } = ev.payload;
        setPrototypesByThread((prev) => {
          const list = prev[thread_id] ?? [];
          const idx = list.findIndex((p) => p.prototypeId === prototype.prototypeId);
          const next = list.slice();
          if (idx >= 0) next[idx] = prototype;
          else next.unshift(prototype);
          return { ...prev, [thread_id]: next };
        });
      }

      if (doesEventMutateSnapshot(ev)) {
        setSnapshot((prev) => {
          if (!prev) return prev;
          const res = applyControlEvent(prev, ev);
          if (res.revokedReason) {
            savePinnedHost(null);
            setPinnedHost(null);
            setConn((c) => ({ ...c, phase: "revoked", linkReady: false, controlReady: false }));
          } else if (res.needsResync) {
            void performBootstrap();
          }
          return res.snapshot;
        });
      }
    },
    [performBootstrap, refreshDiffForThread, patchThreadDiffState]
  );

  const handleStateUpdate = useCallback(
    (incoming: MobileConnectionState) => {
      setConn((prev) => {
        const merged = mergeConnectionState(prev, incoming);
        if (merged.host && merged.activeEndpoint && merged.phase !== "unpaired" && merged.phase !== "revoked") {
          const nextPinned: StoredPinnedHost = {
            host: merged.host,
            endpoints: [merged.activeEndpoint],
          };
          savePinnedHost(nextPinned);
          setPinnedHost(nextPinned);
        }
        if (merged.phase === "revoked") {
          savePinnedHost(null);
          setPinnedHost(null);
        }
        return merged;
      });
    },
    []
  );

  const handleRefreshList = useCallback(
    async (opts?: { includeArchived?: boolean }): Promise<boolean> => {
      if (!connRef.current.linkReady) {
        try {
          const st = await resumeConnection();
          handleStateUpdate(st);
          if (!st.linkReady) {
            notify("局域网尚未连接，正在重连桌面主机", true);
            return false;
          }
        } catch (err) {
          notify(formatMobileError(err), true);
          return false;
        }
      }
      const snapOk = await performBootstrap();
      if (!snapOk) return false;
      if (opts?.includeArchived) {
        return loadArchivedThreads(false);
      }
      return true;
    },
    [handleStateUpdate, performBootstrap, loadArchivedThreads, notify]
  );

  // Trigger bootstrap whenever transport reports linkReady & needs sync
  useEffect(() => {
    if (conn.linkReady && (conn.phase === "resyncing" || (conn.phase === "ready" && !snapshot))) {
      void performBootstrap();
    }
  }, [conn.linkReady, conn.phase, snapshot, performBootstrap]);

  // Subscribe to native Tauri LAN transport events & initial state
  useEffect(() => {
    if (!isMobileTauriRuntime()) return;
    let disposed = false;
    let unlistenEvents: (() => void) | null = null;
    let unlistenDeepLinks: (() => void) | null = null;

    void getMobileConnectionState()
      .then((st) => {
        if (disposed) return;
        handleStateUpdate(st);
        if (st.phase === "unpaired" && !st.reconnecting && !st.host) {
          const saved = loadPinnedHost();
          if (saved && saved.endpoints.length > 0) {
            void connectPinnedHost(saved.host, saved.endpoints)
              .then((nextSt) => !disposed && handleStateUpdate(nextSt))
              .catch(() => {});
          } else {
            setDiscovering(true);
            void discoverLanHosts(1500)
              .then((hosts) => !disposed && setDiscoveredHosts(hosts))
              .catch(() => {})
              .finally(() => !disposed && setDiscovering(false));
          }
        }
      })
      .catch(() => {});

    void subscribeMobileEvents(handleControlEvent, handleStateUpdate)
      .then((fn) => {
        if (disposed) fn();
        else unlistenEvents = fn;
      })
      .catch(() => {});

    void subscribeMobileDeepLinks((uri) => {
      if (disposed) return;
      setPairingError(null);
      setPairingBusy(true);
      void pairWithQr(uri)
        .then((st) => handleStateUpdate(st))
        .catch((err) => setPairingError(formatMobileError(err)))
        .finally(() => setPairingBusy(false));
    }).then((fn) => {
      if (disposed) fn();
      else unlistenDeepLinks = fn;
    });

    // iOS foreground resume probe (debounced, skipped during cold start or when idle on PairingScreen)
    let resumeTimer: number | null = null;
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - mountedAtRef.current < 2000 || now - lastResumeAtRef.current < 2000) return;
      const cur = connRef.current;
      const hasLiveContext = Boolean(snapshotRef.current || cur.linkReady || cur.reconnecting);
      if (!hasLiveContext) return;
      if (resumeTimer) window.clearTimeout(resumeTimer);
      resumeTimer = window.setTimeout(() => {
        lastResumeAtRef.current = Date.now();
        void resumeConnection()
          .then((st) => !disposed && handleStateUpdate(st))
          .catch(() => {});
      }, 300);
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      disposed = true;
      if (resumeTimer) window.clearTimeout(resumeTimer);
      document.removeEventListener("visibilitychange", onVisibility);
      unlistenEvents?.();
      unlistenDeepLinks?.();
    };
  }, [handleControlEvent, handleStateUpdate]);

  // Load turns, prototypes & initial project diff whenever entering a persisted thread
  useEffect(() => {
    if (
      route.screen !== "thread" ||
      !snapshot ||
      !conn.controlReady ||
      isMobileDraftThreadId(route.threadId)
    ) {
      return;
    }
    void loadThreadTurns(route.threadId);
    void loadThreadPrototypes(route.threadId);
    const threadRec = snapshot.threads.find((t) => t.threadId === route.threadId);
    if (threadRec?.projectId) {
      void refreshDiffForThread(route.threadId, { force: false, silent: true });
    }
  }, [
    route.screen === "thread" ? route.threadId : null,
    Boolean(snapshot),
    conn.controlReady,
    loadThreadTurns,
    loadThreadPrototypes,
    refreshDiffForThread,
  ]);

  // Load archived threads lazily when entering Archived scope
  useEffect(() => {
    if (route.screen !== "project" || route.scope.kind !== "archived" || !snapshot) return;
    void loadArchivedThreads(true);
  }, [
    route.screen === "project" ? route.scope.kind : null,
    Boolean(snapshot),
    loadArchivedThreads,
  ]);

  const handleDiscoverLan = useCallback(async () => {
    setDiscovering(true);
    setPairingError(null);
    try {
      const hosts = await discoverLanHosts(1500);
      setDiscoveredHosts(hosts);
    } catch (err) {
      setPairingError(formatMobileError(err));
    } finally {
      setDiscovering(false);
    }
  }, []);

  const handleSubmitQrUri = useCallback(
    async (uri: string) => {
      setPairingError(null);
      setPairingBusy(true);
      try {
        const st = await pairWithQr(uri);
        handleStateUpdate(st);
      } catch (err) {
        setPairingError(formatMobileError(err));
      } finally {
        setPairingBusy(false);
      }
    },
    [handleStateUpdate]
  );

  const handleStartQrScan = useCallback(async () => {
    setPairingError(null);
    const nativeRes = await scanQrNative();
    if (nativeRes.status === "scanned") {
      await handleSubmitQrUri(nativeRes.uri);
      return;
    }
    if (nativeRes.status === "cancelled") return;
    // Fallback to WebView QrScannerModal
    setQrModalOpen(true);
  }, [handleSubmitQrUri]);

  const handlePairPin = useCallback(
    async (endpoint: string, hostPubkeyB64: string, pin: string) => {
      setPairingError(null);
      setPairingBusy(true);
      try {
        const st = await pairWithPin(endpoint, hostPubkeyB64, pin);
        handleStateUpdate(st);
      } catch (err) {
        setPairingError(formatMobileError(err));
      } finally {
        setPairingBusy(false);
      }
    },
    [handleStateUpdate]
  );

  const handleReconnectPinned = useCallback(async () => {
    if (!pinnedHost) return;
    setPairingError(null);
    setPairingBusy(true);
    try {
      const st = await connectPinnedHost(pinnedHost.host, pinnedHost.endpoints);
      handleStateUpdate(st);
    } catch (err) {
      setPairingError(formatMobileError(err));
    } finally {
      setPairingBusy(false);
    }
  }, [pinnedHost, handleStateUpdate]);

  const handleDisconnect = useCallback(async () => {
    try {
      await disconnectHost();
      const latest = await getMobileConnectionState();
      setConn(latest);
    } catch {
      setConn((prev) => ({
        ...INITIAL_CONN,
        connectionGeneration: prev.connectionGeneration,
      }));
    }
    setSnapshot(null);
    inFlightDiffRef.current.clear();
    diffSeqRef.current = {};
    diffStateRef.current = {};
    setDiffByThread({});
    setDiffStateByThread({});
    setRoute({ screen: "home" });
  }, []);

  const handleForgetPinned = useCallback(async () => {
    savePinnedHost(null);
    setPinnedHost(null);
    setPairingError(null);
    try {
      await forgetPinnedHost();
      const latest = await getMobileConnectionState();
      setConn(latest);
    } catch {
      setConn((prev) => ({
        ...INITIAL_CONN,
        connectionGeneration: prev.connectionGeneration,
      }));
    }
    setSnapshot(null);
    inFlightDiffRef.current.clear();
    diffSeqRef.current = {};
    diffStateRef.current = {};
    setDiffByThread({});
    setDiffStateByThread({});
    setRoute({ screen: "home" });
  }, []);

  const catalog: MobileCatalogContext = useMemo(
    () => ({
      doctorItems,
      sshAgents: snapshot?.sshAgents ?? {},
      customAgents: snapshot?.customAgents ?? [],
      agentOverrides: snapshot?.agentOverrides ?? {},
      llmConfig: snapshot?.llmConfig,
      discoveredModels,
      modelsLiveByAgent,
    }),
    [
      doctorItems,
      snapshot?.sshAgents,
      snapshot?.customAgents,
      snapshot?.agentOverrides,
      snapshot?.llmConfig,
      discoveredModels,
      modelsLiveByAgent,
    ]
  );

  // Align with Desktop `startDraftThread`: open a local draft immediately without creating a DB thread
  // until the user actually sends the first message.
  const handleStartDraftThread = useCallback(
    (
      projectId: string | null,
      returnTo: { screen: "home" } | { screen: "project"; scope: ProjectListScope }
    ) => {
      const snap = snapshotRef.current;
      const project =
        projectId && snap
          ? snap.projects.find((p) => p.projectId === projectId) ?? null
          : null;
      const key = mobileDraftKey(project?.projectId ?? null);

      setDraftThreads((prev) => {
        const existing = prev[key];
        if (existing) {
          const clampedMode = clampExecutionMode(existing.executionMode, project?.maxExecutionMode);
          return existing.executionMode === clampedMode
            ? prev
            : { ...prev, [key]: { ...existing, executionMode: clampedMode } };
        }
        const sshConnected = isProjectInteractive(project, snap?.connectedSshIdentities ?? []);
        const selectable = resolveMobileSelectableAgents(
          catalog,
          project,
          sshConnected,
          project?.defaultAgentId ?? ""
        );
        const preferredAgent = project?.defaultAgentId ?? "codex";
        const agentId =
          selectable.find((a) => a.id === preferredAgent && a.installed && !a.unavailableReason)
            ?.id ??
          selectable.find((a) => a.installed && !a.unavailableReason)?.id ??
          preferredAgent;
        const baseMode: AgentExecutionMode = project?.defaultExecutionMode ?? "supervised";
        let executionMode = clampExecutionMode(baseMode, project?.maxExecutionMode);
        if (project?.ssh && agentId !== "ollie" && executionMode !== "plan" && executionMode !== "supervised") {
          executionMode = "supervised";
        }
        const useProjectDefaults = project && project.defaultAgentId === agentId;
        const draft = buildMobileDraftThread({
          project,
          agentId,
          modelId: useProjectDefaults ? project.defaultModelId ?? null : null,
          reasoningEffort: useProjectDefaults ? project.defaultReasoningEffort ?? null : null,
          inferenceSpeed: useProjectDefaults ? project.defaultInferenceSpeed ?? null : null,
          executionMode,
        });
        return { ...prev, [key]: draft };
      });

      setRoute({ screen: "thread", threadId: key, returnTo });
    },
    [catalog]
  );

  const handleUpdateThreadMeta = useCallback(
    async (threadId: string, patch: { title?: string; pinned?: boolean; archived?: boolean }) => {
      setMetaBusy(true);
      try {
        const updated = await remoteApi.updateThreadMeta(threadId, patch);
        setSnapshot((prev) => {
          if (!prev) return prev;
          const rest = prev.threads.filter((t) => t.threadId !== updated.threadId);
          return {
            ...prev,
            threads: updated.archived ? rest : [updated, ...rest],
          };
        });
        setArchivedThreads((prev) => {
          const rest = prev.filter((t) => t.threadId !== updated.threadId);
          return updated.archived ? [updated, ...rest] : rest;
        });
        if (patch.archived === true) notify("会话已归档");
        else if (patch.archived === false) notify("会话已恢复");
        else if (patch.pinned !== undefined) notify(patch.pinned ? "已置顶" : "已取消置顶");
        else if (patch.title) notify("已更新标题");
      } catch (err) {
        notify(formatMobileError(err), true);
      } finally {
        setMetaBusy(false);
      }
    },
    [notify]
  );

  const handlePreviewDeleteThread = useCallback(async (threadId: string) => {
    return remoteApi.previewDeleteThread(threadId);
  }, []);

  const handleDeleteThread = useCallback(
    async (threadId: string, keepWorkspaces: boolean, recoveryPath?: string | null) => {
      setMetaBusy(true);
      try {
        await remoteApi.deleteThread(threadId, keepWorkspaces);
        deltaBufferRef.current?.discardThread(threadId);
        setSnapshot((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            threads: prev.threads.filter((t) => t.threadId !== threadId),
            runningTurns: prev.runningTurns.filter((r) => r.threadId !== threadId),
            pendingApprovals: prev.pendingApprovals.filter((a) => a.threadId !== threadId),
            pendingQuestions: prev.pendingQuestions.filter((q) => q.threadId !== threadId),
            queues: prev.queues.filter((q) => q.threadId !== threadId),
          };
        });
        setArchivedThreads((prev) => prev.filter((t) => t.threadId !== threadId));
        setTurnsByThread((prev) => {
          if (!(threadId in prev)) return prev;
          const next = { ...prev };
          delete next[threadId];
          return next;
        });
        inFlightDiffRef.current.delete(threadId);
        delete diffSeqRef.current[threadId];
        setDiffByThread((prev) => {
          if (!(threadId in prev)) return prev;
          const next = { ...prev };
          delete next[threadId];
          return next;
        });
        patchThreadDiffState(threadId, () => null);
        setPrototypesByThread((prev) => {
          if (!(threadId in prev)) return prev;
          const next = { ...prev };
          delete next[threadId];
          return next;
        });
        setLoadingTurnsByThread((prev) => {
          if (!(threadId in prev)) return prev;
          const next = { ...prev };
          delete next[threadId];
          return next;
        });
        setHasOlderByThread((prev) => {
          if (!(threadId in prev)) return prev;
          const next = { ...prev };
          delete next[threadId];
          return next;
        });
        setRoute((prev) =>
          prev.screen === "thread" && prev.threadId === threadId ? prev.returnTo : prev
        );
        notify(
          recoveryPath ? `会话已删除，文件已保留至 ${recoveryPath}` : "会话已删除"
        );
      } catch (err) {
        notify(formatMobileError(err), true);
        throw err;
      } finally {
        setMetaBusy(false);
      }
    },
    [notify, patchThreadDiffState]
  );

  const handleRefreshAgentModels = useCallback(
    async (agentId: string, force = false) => {
      try {
        const res = await remoteApi.refreshAgentModels(agentId, force);
        setDiscoveredModels((prev) => ({ ...prev, [agentId]: res.models }));
        setModelsLiveByAgent((prev) => ({ ...prev, [agentId]: res.live }));
      } catch (err) {
        notify(formatMobileError(err), true);
      }
    },
    [notify]
  );

  const handleResolveApproval = useCallback(
    async (
      approvalId: string,
      decision: RemoteApprovalDecision,
      expectedTurnId: string
    ) => {
      try {
        await remoteApi.resolveApproval(approvalId, decision, expectedTurnId);
        setSnapshot((prev) =>
          prev
            ? {
                ...prev,
                pendingApprovals: prev.pendingApprovals.filter(
                  (a) => a.approvalId !== approvalId
                ),
              }
            : prev
        );
        notify(decision === "deny" ? "已拒绝操作" : "已批准执行");
      } catch (err) {
        notify(formatMobileError(err), true);
      }
    },
    [notify]
  );

  const handleAnswerQuestion = useCallback(
    async (questionId: string, answer: string) => {
      try {
        await remoteApi.answerQuestion(questionId, answer);
        setSnapshot((prev) =>
          prev
            ? {
                ...prev,
                pendingQuestions: prev.pendingQuestions.filter(
                  (q) => q.questionId !== questionId
                ),
              }
            : prev
        );
        notify("已回复 Agent");
      } catch (err) {
        notify(formatMobileError(err), true);
      }
    },
    [notify]
  );

  const canWrite = canWriteToDesktop(conn);

  // Locate active thread & project if inside a thread route (supports local draft threads)
  const activeThread = useMemo(() => {
    if (route.screen !== "thread") return null;
    if (isMobileDraftThreadId(route.threadId)) {
      return draftThreads[route.threadId] ?? null;
    }
    return (
      snapshot?.threads.find((t) => t.threadId === route.threadId) ??
      archivedThreads.find((t) => t.threadId === route.threadId) ??
      null
    );
  }, [route, draftThreads, snapshot?.threads, archivedThreads]);

  const activeProject = useMemo(() => {
    if (!activeThread?.projectId || !snapshot) return null;
    return snapshot.projects.find((p) => p.projectId === activeThread.projectId) ?? null;
  }, [activeThread?.projectId, snapshot]);

  const activeRunningTurnId = useMemo(() => {
    if (!activeThread || !snapshot) return null;
    return (
      snapshot.runningTurns.find((r) => r.threadId === activeThread.threadId)?.turnId ?? null
    );
  }, [activeThread, snapshot]);

  const activeQueue = useMemo(() => {
    if (!activeThread || !snapshot) return null;
    return snapshot.queues.find((q) => q.threadId === activeThread.threadId) ?? null;
  }, [activeThread, snapshot]);

  const activeApprovals = useMemo(() => {
    if (!activeThread || !snapshot) return [];
    return snapshot.pendingApprovals.filter((a) => a.threadId === activeThread.threadId);
  }, [activeThread, snapshot]);

  const activeQuestions = useMemo(() => {
    if (!activeThread || !snapshot) return [];
    return snapshot.pendingQuestions.filter((q) => q.threadId === activeThread.threadId);
  }, [activeThread, snapshot]);

  const showPairing =
    !snapshot &&
    (conn.phase === "unpaired" ||
      conn.phase === "pairing_pending" ||
      conn.phase === "revoked" ||
      conn.phase === "offline" ||
      conn.phase === "connecting");

  return (
    <div className="om-shell">
      {showPairing ? (
        <PairingScreen
          conn={conn}
          pinnedHost={pinnedHost}
          discoveredHosts={discoveredHosts}
          discovering={discovering}
          busy={pairingBusy}
          errorText={pairingError ?? conn.lastError?.message ?? null}
          themePref={themePref}
          onChangeTheme={setThemePref}
          onReconnectPinned={() => void handleReconnectPinned()}
          onForgetPinned={() => void handleForgetPinned()}
          onStopReconnect={() => void handleDisconnect()}
          onStartQrScan={() => void handleStartQrScan()}
          onSubmitQrUri={(uri) => void handleSubmitQrUri(uri)}
          onDiscoverLan={() => void handleDiscoverLan()}
          onPairPin={(ep, pk, pin) => void handlePairPin(ep, pk, pin)}
          onCancelPending={() => void handleDisconnect()}
        />
      ) : !snapshot ? (
        <div className="om-empty-state" style={{ margin: "auto" }}>
          <Loader2 size={24} className="om-spin" color="var(--om-blue)" />
          <div className="om-empty-title">正在与桌面主机同步状态…</div>
          <div className="om-empty-sub">Noise IK 加密通道已建立，正在加载项目与会话快照。</div>
        </div>
      ) : (
        <>
          {/* Live Reconnection / Offline Banner */}
          {!canWrite && (
            <div className={`om-conn-banner ${conn.phase === "offline" ? "error" : "info"}`}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {conn.phase === "offline" ? (
                  <WifiOff size={13} />
                ) : (
                  <Loader2 size={13} className="om-spin" />
                )}
                <span>
                  {conn.phase === "offline"
                    ? "局域网连接已断开，写入已暂停"
                    : "正在与桌面重新同步增量事件…"}
                </span>
              </span>
              <button
                type="button"
                className="om-btn sm ghost"
                style={{ minHeight: 24, padding: "0 8px", color: "inherit" }}
                onClick={() => void resumeConnection().then(handleStateUpdate).catch(() => {})}
              >
                <RefreshCw size={12} />
                <span>重连</span>
              </button>
            </div>
          )}

          {/* Screen Router: Home -> ProjectThreads -> ThreadWorkspace */}
          {route.screen === "home" ? (
            <HomeWorkspace
              conn={conn}
              snapshot={snapshot}
              homeMode={homeMode}
              onChangeHomeMode={setHomeMode}
              onOpenHostSheet={() => setHostSheetOpen(true)}
              onOpenInbox={() => setInboxOpen(true)}
              onOpenProject={(projectId) =>
                setRoute({ screen: "project", scope: { kind: "project", projectId } })
              }
              onOpenDirectChats={() => setRoute({ screen: "project", scope: { kind: "direct" } })}
              onOpenArchived={() => setRoute({ screen: "project", scope: { kind: "archived" } })}
              onOpenThread={(threadId) =>
                setRoute({ screen: "thread", threadId, returnTo: { screen: "home" } })
              }
              onOpenThreadMenu={(th) => setMenuThread(th)}
              onQuickCreateDirectThread={() => handleStartDraftThread(null, { screen: "home" })}
              onRefresh={() => handleRefreshList()}
              canWrite={canWrite}
            />
          ) : route.screen === "project" ? (
            <ProjectThreadsView
              scope={route.scope}
              snapshot={snapshot}
              archivedThreads={archivedThreads}
              archivedLoading={archivedLoading}
              onBack={() => setRoute({ screen: "home" })}
              onOpenThread={(threadId) =>
                setRoute({
                  screen: "thread",
                  threadId,
                  returnTo: { screen: "project", scope: route.scope },
                })
              }
              onCreateThread={(projectId) =>
                handleStartDraftThread(projectId, { screen: "project", scope: route.scope })
              }
              onOpenThreadMenu={(th) => setMenuThread(th)}
              onRestoreArchived={(th) => void handleUpdateThreadMeta(th.threadId, { archived: false })}
              onRefresh={() =>
                handleRefreshList({ includeArchived: route.scope.kind === "archived" })
              }
              creating={false}
              canWrite={canWrite}
            />
          ) : activeThread ? (
            <ThreadWorkspace
              thread={activeThread}
              project={activeProject}
              turns={turnsByThread[activeThread.threadId] ?? []}
              loadingTurns={Boolean(loadingTurnsByThread[activeThread.threadId])}
              hasOlderTurns={Boolean(hasOlderByThread[activeThread.threadId])}
              runningTurnId={activeRunningTurnId}
              approvals={activeApprovals}
              questions={activeQuestions}
              queue={activeQueue}
              diff={diffByThread[activeThread.threadId] ?? null}
              diffLoading={Boolean(diffStateByThread[activeThread.threadId]?.loading)}
              diffError={diffStateByThread[activeThread.threadId]?.error ?? null}
              prototypes={prototypesByThread[activeThread.threadId] ?? []}
              sshConnected={isProjectInteractive(activeProject, snapshot.connectedSshIdentities)}
              canWrite={canWrite}
              canApprove={snapshot.device.capabilities.approveOnce}
              allowElevation={snapshot.device.capabilities.elevatePermissions}
              canAnswer={snapshot.device.capabilities.answer}
              canControl={snapshot.device.capabilities.control}
              canManageThread={snapshot.device.capabilities.manageThreads}
              canWorkspaceActions={snapshot.device.capabilities.workspaceActions}
              canUploadImages={snapshot.device.capabilities.uploadAttachments}
              steeringRequestId={steeringRequestByThread[activeThread.threadId] ?? null}
              reorderingQueue={Boolean(reorderingByThread[activeThread.threadId])}
              catalog={catalog}
              onBack={() => setRoute(route.returnTo)}
              onOpenThreadMenu={() => setMenuThread(activeThread)}
              onLoadOlderTurns={() => {
                const list = turnsByThread[activeThread.threadId] ?? [];
                const oldestSeq = list[0]?.seq ?? null;
                if (oldestSeq != null) void loadThreadTurns(activeThread.threadId, oldestSeq);
              }}
              onEnsureDiff={handleEnsureDiff}
              onRefreshDiff={handleRefreshDiff}
              onSend={async (prompt, attachments) => {
                try {
                  if (isMobileDraftThreadId(activeThread.threadId)) {
                    // Materialize real Desktop thread on first message (matching Desktop sendDraftMessage)
                    const draftKey = activeThread.threadId;
                    let created = await remoteApi.createThread(
                      activeThread.projectId ?? null,
                      undefined,
                      activeThread.activeAgentId,
                      activeThread.activeModelId ?? null
                    );
                    const needsConfigSync =
                      (activeThread.reasoningEffort ?? null) !== (created.reasoningEffort ?? null) ||
                      (activeThread.inferenceSpeed ?? null) !== (created.inferenceSpeed ?? null) ||
                      activeThread.executionMode !== created.executionMode;
                    if (needsConfigSync) {
                      const canSetMode = canSelectModeOnMobile(
                        created.executionMode,
                        activeThread.executionMode,
                        activeProject,
                        activeThread.activeAgentId,
                        snapshot.device.capabilities.elevatePermissions
                      );
                      created = await remoteApi.updateThreadConfig(created.threadId, {
                        reasoningEffort: activeThread.reasoningEffort ?? null,
                        inferenceSpeed: activeThread.inferenceSpeed ?? null,
                        executionMode: canSetMode ? activeThread.executionMode : undefined,
                      });
                    }
                    setSnapshot((prev) =>
                      prev
                        ? {
                            ...prev,
                            threads: [
                              created,
                              ...prev.threads.filter((t) => t.threadId !== created.threadId),
                            ],
                          }
                        : prev
                    );
                    setDraftThreads((prev) => {
                      const next = { ...prev };
                      delete next[draftKey];
                      return next;
                    });
                    setRoute((prev) =>
                      prev.screen === "thread" && prev.threadId === draftKey
                        ? { ...prev, threadId: created.threadId }
                        : prev
                    );
                    const reqId = crypto.randomUUID();
                    await remoteApi.sendMessage(
                      reqId,
                      created.threadId,
                      prompt,
                      attachments,
                      created.historyEpoch,
                      undefined,
                      created.executionMode
                    );
                    return;
                  }

                  const reqId = crypto.randomUUID();
                  await remoteApi.sendMessage(
                    reqId,
                    activeThread.threadId,
                    prompt,
                    attachments,
                    activeThread.historyEpoch,
                    undefined,
                    activeThread.executionMode
                  );
                } catch (err) {
                  notify(formatMobileError(err), true);
                  throw err;
                }
              }}
              onUploadImage={async (file) => {
                try {
                  const b64 = await readFileAsBase64(file);
                  return await remoteApi.uploadImage(file.name || "photo.jpg", b64);
                } catch (err) {
                  notify(formatMobileError(err), true);
                  throw err;
                }
              }}
              onUpdateConfig={async (patch: {
                agentId?: string;
                modelId?: string | null;
                reasoningEffort?: string | null;
                inferenceSpeed?: string | null;
                executionMode?: AgentExecutionMode;
              }) => {
                if (isMobileDraftThreadId(activeThread.threadId)) {
                  const draftKey = activeThread.threadId;
                  setDraftThreads((prev) => {
                    const cur = prev[draftKey] ?? activeThread;
                    const agentChanged =
                      patch.agentId !== undefined && patch.agentId !== cur.activeAgentId;
                    const nextAgent = patch.agentId ?? cur.activeAgentId;
                    let nextMode = patch.executionMode ?? cur.executionMode;
                    if (
                      activeProject?.ssh &&
                      nextAgent !== "ollie" &&
                      nextMode !== "plan" &&
                      nextMode !== "supervised"
                    ) {
                      nextMode = "supervised";
                    }
                    nextMode = clampExecutionMode(nextMode, activeProject?.maxExecutionMode);
                    return {
                      ...prev,
                      [draftKey]: {
                        ...cur,
                        activeAgentId: nextAgent,
                        activeModelId:
                          patch.modelId !== undefined
                            ? patch.modelId
                            : agentChanged
                              ? null
                              : cur.activeModelId,
                        reasoningEffort:
                          patch.reasoningEffort !== undefined
                            ? patch.reasoningEffort
                            : agentChanged
                              ? null
                              : cur.reasoningEffort,
                        inferenceSpeed:
                          patch.inferenceSpeed !== undefined
                            ? patch.inferenceSpeed
                            : agentChanged
                              ? null
                              : cur.inferenceSpeed,
                        executionMode: nextMode,
                      },
                    };
                  });
                  return;
                }
                try {
                  const updated = await remoteApi.updateThreadConfig(activeThread.threadId, patch);
                  setSnapshot((prev) => {
                    if (!prev) return prev;
                    return {
                      ...prev,
                      threads: prev.threads.map((t) =>
                        t.threadId === updated.threadId ? updated : t
                      ),
                    };
                  });
                } catch (err) {
                  notify(formatMobileError(err), true);
                }
              }}
              onRefreshModels={handleRefreshAgentModels}
              onResolveApproval={handleResolveApproval}
              onAnswerQuestion={handleAnswerQuestion}
              onSteerTurn={async (tid, turnId, note) => {
                const beforeCount =
                  turnsByThread[tid]?.find((t) => t.turnId === turnId)?.steeringNotes.length;
                try {
                  await remoteApi.steerTurn(tid, turnId, note);
                  setTurnsByThread((prev) =>
                    appendSteeringNoteToTurns(prev, tid, turnId, note, beforeCount)
                  );
                  notify("已向本轮追加指令");
                } catch (err) {
                  notify(formatMobileError(err), true);
                  throw err;
                }
              }}
              onSetOlliePaused={async (tid, turnId, paused) => {
                try {
                  await remoteApi.setOlliePaused(tid, turnId, paused);
                  setTurnsByThread((prev) => {
                    const list = prev[tid];
                    if (!list) return prev;
                    const idx = list.findIndex((t) => t.turnId === turnId);
                    if (idx < 0 || list[idx]!.status !== "running") return prev;
                    const next = list.slice();
                    next[idx] = { ...list[idx]!, olliePaused: paused };
                    return { ...prev, [tid]: next };
                  });
                } catch (err) {
                  notify(formatMobileError(err), true);
                }
              }}
              onCancelTurn={async (tid, turnId) => {
                try {
                  await remoteApi.cancelTurn(tid, turnId);
                  notify("已发送停止信号");
                } catch (err) {
                  notify(formatMobileError(err), true);
                }
              }}
              onPauseQueue={async () => {
                if (!activeQueue) return;
                try {
                  const q = await remoteApi.pauseQueue(activeThread.threadId, activeQueue.revision);
                  upsertQueueState(q);
                } catch (err) {
                  notify(formatMobileError(err), true);
                }
              }}
              onResumeQueue={async () => {
                if (!activeQueue) return;
                try {
                  const q = await remoteApi.resumeQueue(activeThread.threadId, activeQueue.revision);
                  upsertQueueState(q);
                } catch (err) {
                  notify(formatMobileError(err), true);
                }
              }}
              onRemoveQueued={async (targetRequestId) => {
                if (!activeQueue) return;
                try {
                  const q = await remoteApi.removeQueued(
                    activeThread.threadId,
                    targetRequestId,
                    activeQueue.revision
                  );
                  upsertQueueState(q);
                } catch (err) {
                  notify(formatMobileError(err), true);
                }
              }}
              onReorderQueue={async (requestIds) => {
                if (!activeQueue) return;
                const tid = activeThread.threadId;
                const previousQueue = activeQueue;
                const byId = new Map(previousQueue.entries.map((e) => [e.requestId, e]));
                const optimisticEntries = requestIds
                  .map((id) => byId.get(id))
                  .filter((e): e is NonNullable<typeof e> => Boolean(e));
                if (optimisticEntries.length === previousQueue.entries.length) {
                  upsertQueueState({ ...previousQueue, entries: optimisticEntries });
                }
                setReorderingByThread((prev) => ({ ...prev, [tid]: true }));
                try {
                  const q = await remoteApi.reorderQueue(tid, requestIds, previousQueue.revision);
                  upsertQueueState(q);
                } catch (err) {
                  upsertQueueState(previousQueue);
                  notify(formatMobileError(err), true);
                } finally {
                  setReorderingByThread((prev) => {
                    if (!(tid in prev)) return prev;
                    const next = { ...prev };
                    delete next[tid];
                    return next;
                  });
                }
              }}
              onSteerQueued={async (targetRequestId) => {
                if (!activeQueue || !activeRunningTurnId) return;
                const tid = activeThread.threadId;
                const turnId = activeRunningTurnId;
                const beforeCount =
                  turnsByThread[tid]?.find((t) => t.turnId === turnId)?.steeringNotes.length;
                setSteeringRequestByThread((prev) => ({ ...prev, [tid]: targetRequestId }));
                try {
                  const res = await remoteApi.steerQueued(
                    tid,
                    targetRequestId,
                    turnId,
                    activeQueue.revision
                  );
                  upsertQueueState(res.queue);
                  setTurnsByThread((prev) =>
                    appendSteeringNoteToTurns(prev, tid, turnId, res.note, beforeCount)
                  );
                  notify("已用该条消息引导当前任务");
                } catch (err) {
                  notify(formatMobileError(err), true);
                } finally {
                  setSteeringRequestByThread((prev) => {
                    if (prev[tid] !== targetRequestId) return prev;
                    const next = { ...prev };
                    delete next[tid];
                    return next;
                  });
                }
              }}
              onReplaceQueued={async (targetRequestId, prompt, attachments) => {
                if (!activeQueue) return;
                try {
                  const q = await remoteApi.replaceQueued(
                    activeThread.threadId,
                    targetRequestId,
                    prompt,
                    attachments,
                    activeQueue.revision
                  );
                  upsertQueueState(q);
                  notify("已更新排队消息");
                } catch (err) {
                  notify(formatMobileError(err), true);
                  throw err;
                }
              }}
              onApplyQueueSettings={async (targetRequestId) => {
                if (!activeQueue) return;
                try {
                  const q = await remoteApi.applyQueueSettings(
                    activeThread.threadId,
                    targetRequestId,
                    activeQueue.revision
                  );
                  upsertQueueState(q);
                  notify("已更新首条消息设置");
                } catch (err) {
                  notify(formatMobileError(err), true);
                }
              }}
              onCreateNewThread={() =>
                handleStartDraftThread(activeThread.projectId ?? null, route.returnTo)
              }
              onNotify={notify}
            />
          ) : (
            <div className="om-empty-state" style={{ margin: "auto" }}>
              <div className="om-empty-title">该会话已不可见</div>
              <button
                type="button"
                className="om-btn primary"
                onClick={() => setRoute({ screen: "home" })}
              >
                返回首页
              </button>
            </div>
          )}

          {/* Global Modals & Bottom Sheets */}
          <HostStatusSheet
            open={hostSheetOpen}
            onClose={() => setHostSheetOpen(false)}
            conn={conn}
            snapshot={snapshot}
            themePref={themePref}
            onChangeTheme={setThemePref}
            onResync={() => void performBootstrap()}
            onDisconnect={() => void handleDisconnect()}
            resyncing={resyncing}
          />

          <GlobalInboxSheet
            open={inboxOpen}
            onClose={() => setInboxOpen(false)}
            snapshot={snapshot}
            canWrite={canWrite}
            onJumpToThread={(threadId) =>
              setRoute({ screen: "thread", threadId, returnTo: { screen: "home" } })
            }
            onResolveApproval={handleResolveApproval}
            onAnswerQuestion={handleAnswerQuestion}
          />

          <ThreadMetaSheet
            thread={menuThread}
            isRunning={
              menuThread
                ? snapshot.runningTurns.some((r) => r.threadId === menuThread.threadId)
                : false
            }
            canWrite={canWrite}
            canWorkspaceActions={snapshot.device.capabilities.workspaceActions}
            busy={metaBusy}
            onClose={() => setMenuThread(null)}
            onRename={(tid, title) => handleUpdateThreadMeta(tid, { title })}
            onTogglePin={(tid, pinned) => handleUpdateThreadMeta(tid, { pinned })}
            onToggleArchive={(tid, archived) => handleUpdateThreadMeta(tid, { archived })}
            onPreviewDelete={handlePreviewDeleteThread}
            onDelete={handleDeleteThread}
          />
        </>
      )}

      {/* Fallback WebView QR Scanner Modal (used when native AVFoundation scanner is unavailable) */}
      <QrScannerModal
        open={qrModalOpen}
        onClose={() => setQrModalOpen(false)}
        onScanned={(uri) => {
          setQrModalOpen(false);
          void handleSubmitQrUri(uri);
        }}
      />

      {toast && (
        <div className={`om-toast${toast.isError ? " error" : ""}`} role="status">
          {toast.text}
        </div>
      )}
    </div>
  );
};
