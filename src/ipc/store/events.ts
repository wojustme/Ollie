import { createTranslator } from "../../i18n";
import {
  isAgentEnabled,
  mergeTurnMetadata
} from "../../utils/agents";
import { findBuiltinModel, isBuiltinAgent, limitedChatgptVersion } from "../builtin";
import { clearPreparing, isThreadRunning } from "../collaboration";
import { PAGE_SIZE } from "../history";
import { toolsAvailable } from "../ollieTools";
import { queueFromWire } from "../wire";
import type {
  EngineEvent,
  TurnRecord
} from "../types";
import type { StoreContext } from './ports';
import { upsertById } from './shared';
import type { ToastItem } from './state';

/** Per-store events state and effects; no import of the public store singleton. */
export function createEvents(ctx: Pick<StoreContext, "actions" | "applyThreadUpdate" | "composerDrafts" | "deriveEffortsFromModels" | "deriveSpeedsFromModels" | "discardOtherTurnDeltas" | "discardTurnDelta" | "enqueueTurnDelta" | "forgetProjectDraft" | "forgetThreads" | "invalidateDiffCount" | "invalidateTurnPages" | "isScopeSaving" | "pauseMessageQueue" | "pushToast" | "recordModelFetch" | "scheduleNextMessage" | "setState" | "state" | "syncMessageQueue" | "syncProjectDraftSettings" | "updateOlliePause">) {
  function handleEngineEvent(event: EngineEvent) {
    switch (event.type) {
      case "turn_save_failed": {
        const { turn } = event.failure;
        ctx.discardTurnDelta(turn.turnId);
        ctx.pauseMessageQueue(turn.threadId);
        ctx.setState((prev) => {
          let liveTrajectoryByTurn = prev.liveTrajectoryByTurn;
          if (turn.turnId in liveTrajectoryByTurn) {
            liveTrajectoryByTurn = { ...liveTrajectoryByTurn };
            delete liveTrajectoryByTurn[turn.turnId];
          }
          return {
            ...prev,
            liveTrajectoryByTurn,
            turnSaveFailures: { ...prev.turnSaveFailures, [turn.threadId]: event.failure },
            turnsByThread: {
              ...prev.turnsByThread,
              [turn.threadId]: upsertById(prev.turnsByThread[turn.threadId] ?? [], turn, (t) => t.turnId, false),
            },
            threads: prev.threads.map((thread) => thread.threadId === turn.threadId
              ? { ...thread, status: "error" } : thread),
          };
        });
        break;
      }
      case "ssh_status_changed":
        ctx.actions.setSshConnected(event.identity, event.connected, event.agents);
        break;
      case "project_updated":
        ctx.setState((prev) => ({
          ...prev,
          projects: upsertById(prev.projects, event.project, (p) => p.projectId),
        }));
        ctx.syncProjectDraftSettings(event.project);
        break;

      case "project_deleted":
        ctx.forgetProjectDraft(event.projectId);
        ctx.forgetThreads(new Set(ctx.state.threads
          .filter((thread) => thread.projectId !== null && thread.projectId === event.projectId)
          .map((thread) => thread.threadId)));
        ctx.setState((prev) => ({
          ...prev,
          projects: prev.projects.filter((p) => p.projectId !== event.projectId),
        }));
        break;

      case "thread_updated": {
        const { threadId, status } = event.thread;
        const wasBusy = ctx.state.messageQueues[threadId] && status === "idle" &&
          ctx.state.threads.some((thread) => thread.threadId === threadId && isThreadRunning(thread, undefined));
        ctx.applyThreadUpdate(event.thread);
        if (wasBusy) ctx.scheduleNextMessage(threadId);
        break;
      }

      case "thread_deleted":
        ctx.forgetThreads(new Set([event.threadId]));
        break;

      case "review_queued":
        ctx.setState((prev) => ({
          ...prev,
          preparingThreads: {
            ...prev.preparingThreads,
            [event.threadId]: { kind: "review", turnSeq: event.turnSeq, agentId: event.agentId },
          },
        }));
        break;

      case "review_skipped": {
        const job = ctx.state.preparingThreads[event.threadId];
        if (job?.kind === "review" && job.turnSeq === event.turnSeq) {
          ctx.setState((prev) => ({
            ...prev,
            preparingThreads: clearPreparing(prev.preparingThreads, event.threadId, job),
          }));
          if (!event.code || event.code === "cancelled") ctx.pauseMessageQueue(event.threadId);
          else ctx.scheduleNextMessage(event.threadId);
        }
        ctx.pushToast(createTranslator(ctx.state.settings.locale)("reviewSkipped", {
          seq: event.turnSeq, reason: event.reason,
        }), "warn");
        break;
      }

      case "turn_started": {
        const known = ctx.state.turnsByThread[event.turn.threadId]?.find((turn) => turn.turnId === event.turn.turnId);
        if (known) {
          // A repeated start is not a new execution and must not erase text or
          // resurrect a terminal result. A page can hydrate a running review
          // before its start event, so still clear that review's pending marker.
          const job = ctx.state.preparingThreads[event.turn.threadId];
          if ((known.status === "running" || known.status === "pending") &&
            job?.kind === "review" && job.turnSeq === event.turn.reviewOfSeq) {
            ctx.setState((prev) => ({
              ...prev,
              preparingThreads: clearPreparing(prev.preparingThreads, event.turn.threadId, job),
            }));
          }
          break;
        }
        ctx.discardOtherTurnDeltas(event.turn.threadId, event.turn.turnId);
        const prevCached = ctx.state.turnsByThread[event.turn.threadId];
        const truncated = !!prevCached?.some(
          (t) => t.seq >= event.turn.seq && t.turnId !== event.turn.turnId
        );
        if (truncated) {
          ctx.invalidateTurnPages(event.turn.threadId);
          ctx.invalidateDiffCount(event.turn.threadId);
        }
        const activeReEdit = ctx.composerDrafts.forThread(event.turn.threadId).read().reEdit;
        if (activeReEdit && activeReEdit.turnSeq >= event.turn.seq) {
          ctx.composerDrafts.forThread(event.turn.threadId).clearReEdit();
        }
        ctx.setState((prev) => {
          const { threadId, reviewOfSeq } = event.turn;
          const job = prev.preparingThreads[threadId];
          const reviewStarted = job?.kind === "review" && job.turnSeq === reviewOfSeq;
          const prevTurns = prev.turnsByThread[threadId] ?? [];
          const existing = prevTurns.filter(
            (t) => t.seq < event.turn.seq || t.turnId === event.turn.turnId
          );
          const updated = upsertById(existing, event.turn, (t) => t.turnId, false);
          const clearStaleDiffSeq =
            prev.activeThreadId === threadId &&
            prev.diffTurnSeq !== null &&
            prev.diffTurnSeq >= event.turn.seq;
          const nextLiveTrajectory = { ...prev.liveTrajectoryByTurn };
          if (truncated) {
            for (const t of prevTurns) {
              if (t.seq >= event.turn.seq && t.turnId !== event.turn.turnId) {
                delete nextLiveTrajectory[t.turnId];
              }
            }
          }
          nextLiveTrajectory[event.turn.turnId] = [];
          return {
            ...prev,
            preparingThreads: reviewStarted
              ? clearPreparing(prev.preparingThreads, threadId, job)
              : prev.preparingThreads,
            scrollToTurnSeq: reviewStarted && prev.activeThreadId === threadId
              ? event.turn.seq
              : prev.scrollToTurnSeq,
            diffTurnSeq: clearStaleDiffSeq ? null : prev.diffTurnSeq,
            turnsByThread: {
              ...prev.turnsByThread,
              [threadId]: updated.length > 4 * PAGE_SIZE
                ? updated.slice(-3 * PAGE_SIZE)
                : updated,
            },
            liveTrajectoryByTurn: nextLiveTrajectory,
            trajectoryVersionByThread: truncated
              ? {
                ...prev.trajectoryVersionByThread,
                [threadId]: (prev.trajectoryVersionByThread[threadId] ?? 0) + 1,
              }
              : prev.trajectoryVersionByThread,
          };
        });
        break;
      }

      case "turn_metadata_updated":
        ctx.setState((prev) => {
          const existing = prev.turnsByThread[event.threadId];
          if (!existing) return prev;
          const idx = existing.findIndex((t) => t.turnId === event.turnId);
          if (idx === -1) return prev;
          const turn = existing[idx]!;
          const updatedTurn = mergeTurnMetadata(turn, {
            modelId: event.modelId,
            reasoningEffort: event.reasoningEffort,
            inferenceSpeed: event.inferenceSpeed,
          });
          if (updatedTurn === turn) return prev;
          const nextArr = existing.slice();
          nextArr[idx] = updatedTurn;
          return {
            ...prev,
            turnsByThread: { ...prev.turnsByThread, [event.threadId]: nextArr },
          };
        });
        break;

      case "turn_delta":
        ctx.enqueueTurnDelta(
          event.threadId,
          event.turnId,
          event.textDelta,
          event.reasoningDelta
        );
        break;

      case "tool_call_updated":
        ctx.enqueueTurnDelta(event.threadId, event.turnId, null, null, event.toolCall);
        break;

      case "trajectory_step_added":
        ctx.enqueueTurnDelta(event.threadId, event.turnId, null, null, undefined, event.step);
        break;

      case "ollie_pause_changed":
        ctx.updateOlliePause(event.threadId, event.turnId, event.paused);
        break;

      case "plan_updated":
        ctx.setState((prev) => {
          const existing = prev.turnsByThread[event.threadId];
          if (!existing) return prev;
          const idx = existing.findIndex((t) => t.turnId === event.turnId);
          if (idx === -1) return prev;
          const turn = existing[idx]!;
          if (turn.status !== "running" && turn.status !== "pending") return prev;
          const nextArr = existing.slice();
          nextArr[idx] = { ...turn, planItems: event.planItems };
          return {
            ...prev,
            turnsByThread: { ...prev.turnsByThread, [event.threadId]: nextArr },
          };
        });
        break;

      case "turn_finished":
        // Drop any queued delta for this finished turn before committing canonical record
        ctx.discardTurnDelta(event.turn.turnId);
        ctx.setState((prev) => {
          const existing = prev.turnsByThread[event.turn.threadId] ?? [];
          const prevTurn = existing.find((t) => t.turnId === event.turn.turnId);
          const mergedTurn: TurnRecord = prevTurn
            ? {
              ...event.turn,
              modelId: event.turn.modelId?.trim() || prevTurn.modelId,
              reasoningEffort:
                event.turn.reasoningEffort?.trim() || prevTurn.reasoningEffort,
              inferenceSpeed:
                event.turn.inferenceSpeed?.trim() || prevTurn.inferenceSpeed || null,
            }
            : event.turn;
          const updated = upsertById(
            existing,
            mergedTurn,
            (t) => t.turnId,
            false
          );
          const { [event.turn.turnId]: _droppedLive, ...restLive } = prev.liveTrajectoryByTurn;
          const turnSaveFailures = { ...prev.turnSaveFailures };
          if (turnSaveFailures[event.turn.threadId]?.turn.turnId === event.turn.turnId) {
            delete turnSaveFailures[event.turn.threadId];
          }
          return {
            ...prev,
            turnSaveFailures,
            turnsByThread: {
              ...prev.turnsByThread,
              [event.turn.threadId]: updated,
            },
            liveTrajectoryByTurn: restLive,
            trajectoryVersionByThread: {
              ...prev.trajectoryVersionByThread,
              [event.turn.threadId]: (prev.trajectoryVersionByThread[event.turn.threadId] ?? 0) + 1,
            },
          };
        });
        // The same plan may have automated follow-ups in several chats. Pause
        // those queues together without applying an inferred reset time to them.
        const limited = limitedChatgptVersion(event.turn, ctx.state.customAgents);
        if (limited) {
          for (const [id, queue] of Object.entries(ctx.state.messageQueues)) {
            if (queue.items.some(({ settings }) => {
              if (!isBuiltinAgent(settings.agentId, ctx.state.customAgents)) return false;
              const provider = findBuiltinModel(ctx.state.llmConfig, settings.modelId)?.provider;
              return provider?.id === "chatgpt" && provider.version === limited;
            })) ctx.pauseMessageQueue(id);
          }
        }
        // Refresh diff file count badge for this thread
        if (event.turn.reviewOfSeq == null) {
          void ctx.actions.refreshDiffCount(event.turn.threadId, event.turn.seq);
        }
        if (ctx.state.turnsByThread[event.turn.threadId]?.at(-1)?.turnId === event.turn.turnId) {
          if (event.turn.status === "completed") ctx.scheduleNextMessage(event.turn.threadId);
          else ctx.pauseMessageQueue(event.turn.threadId);
        }
        break;

      case "turn_steered": {
        const trimmed = event.note.trim();
        if (!trimmed) break;
        ctx.setState((prev) => {
          const existing = prev.turnsByThread[event.threadId];
          if (!existing) return prev;
          const idx = existing.findIndex((t) => t.turnId === event.turnId);
          if (idx === -1) return prev;
          const turn = existing[idx]!;
          if (turn.status !== "running" && turn.status !== "pending") return prev;
          const nextArr = existing.slice();
          nextArr[idx] = { ...turn, steeringNotes: [...turn.steeringNotes, trimmed] };
          return {
            ...prev,
            turnsByThread: { ...prev.turnsByThread, [event.threadId]: nextArr },
          };
        });
        break;
      }

      case "queue_updated":
        ctx.syncMessageQueue(event.threadId, event.entries.map(queueFromWire), event.paused);
        break;

      case "approval_requested":
        ctx.setState((prev) => ({
          ...prev,
          pendingApprovals: upsertById(
            prev.pendingApprovals,
            event.approval,
            (a) => a.approvalId,
            false
          ),
        }));
        break;

      case "approval_resolved":
        ctx.setState((prev) => ({
          ...prev,
          pendingApprovals: prev.pendingApprovals.filter(
            (a) => a.approvalId !== event.approval.approvalId
          ),
        }));
        break;

      case "question_requested":
        ctx.setState((prev) => ({
          ...prev,
          pendingQuestions: upsertById(
            prev.pendingQuestions,
            event.question,
            (q) => q.questionId,
            false
          ),
        }));
        break;

      case "question_resolved":
        ctx.setState((prev) => ({
          ...prev,
          pendingQuestions: prev.pendingQuestions.filter(
            (q) => q.questionId !== event.question.questionId
          ),
        }));
        break;

      case "account_updated":
        ctx.setState((prev) => ({
          ...prev,
          accounts: upsertById(
            prev.accounts,
            event.account,
            (a) => a.accountId,
            false
          ),
        }));
        break;

      case "account_deleted":
        ctx.setState((prev) => ({
          ...prev,
          accounts: prev.accounts.filter((a) => a.accountId !== event.accountId),
        }));
        break;

      case "models_discovered":
        ctx.recordModelFetch(event.agentId, Date.now());
        ctx.setState((prev) => {
          const derivedEfforts = ctx.deriveEffortsFromModels(event.models);
          const hasSpeedMetadata = event.models.some(
            (m) => m.supportedSpeeds !== undefined
          );
          const derivedSpeeds = ctx.deriveSpeedsFromModels(event.models);
          const nextDoctorItems = prev.doctorItems.map((item) =>
            item.agentId === event.agentId
              ? {
                ...item,
                models: event.models,
                modelsLive: true,
                supportedEfforts:
                  derivedEfforts.length > 0 ? derivedEfforts : item.supportedEfforts,
                supportedSpeeds: hasSpeedMetadata
                  ? derivedSpeeds
                  : item.supportedSpeeds,
              }
              : item
          );
          return {
            ...prev,
            doctorItems: nextDoctorItems,
            discoveredModels: {
              ...prev.discoveredModels,
              [event.agentId]: event.models,
            },
            modelsLiveByAgent: {
              ...prev.modelsLiveByAgent,
              [event.agentId]: true,
            },
            modelsLoadingByAgent: {
              ...prev.modelsLoadingByAgent,
              [event.agentId]: false,
            },
          };
        });
        break;

      case "keep_awake_changed":
        ctx.setState((prev) => ({
          ...prev,
          keepAwakeActive: event.active,
          settings: { ...prev.settings, keepAwakeMode: event.mode },
        }));
        break;

      case "power_changed":
        ctx.setState((prev) => ({ ...prev, onBattery: event.onBattery }));
        break;

      case "settings_updated":
        ctx.setState((prev) => ({
          ...prev,
          settings: event.settings,
        }));
        if (isBuiltinAgent("ollie", ctx.state.customAgents)) {
          for (const [id, queue] of Object.entries(ctx.state.messageQueues)) {
            if (queue.items.some(({ settings, input }) => settings.agentId === "ollie" &&
              (!isAgentEnabled("ollie", event.settings) || !toolsAvailable(input, event.settings, true)))) ctx.pauseMessageQueue(id);
          }
        }
        break;

      case "chrome_status_changed":
        ctx.setState((prev) => ({
          ...prev,
          chromeStatus: event.status,
        }));
        break;

      case "computer_control_changed":
        ctx.setState((prev) => ({
          ...prev,
          computerControlStatus: event.status,
        }));
        break;

      case "thread_computer_scope_changed":
        if (event.scope.mode === "paused" &&
          ctx.state.threadComputerScopes[event.threadId]?.mode === "locked_window" &&
          !ctx.isScopeSaving(event.threadId)) {
          ctx.pushToast(createTranslator(ctx.state.settings.locale)("computerScopeWindowLost"), "warn");
        }
        ctx.setState((prev) => ({
          ...prev,
          threadComputerScopes: {
            ...prev.threadComputerScopes,
            [event.threadId]: event.scope,
          },
        }));
        break;

      case "prototype_changed":
        ctx.setState((prev) => ({
          ...prev,
          prototypeRevisionByThread: {
            ...prev.prototypeRevisionByThread,
            [event.threadId]: (prev.prototypeRevisionByThread[event.threadId] ?? 0) + 1,
          },
        }));
        break;

      case "system_notice": {
        const level: ToastItem["level"] =
          event.level === "error"
            ? "error"
            : event.level === "warn" || event.level === "warning"
              ? "warn"
              : "info";
        ctx.pushToast(event.message, level);
        break;
      }
      default: {
        const unhandled: never = event;
        throw new Error(`Unhandled engine event: ${String(unhandled)}`);
      }
    }
  }

  return {
    handleEngineEvent,
    actions: {

    },
  };
}
