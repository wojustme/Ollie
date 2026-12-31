import { createTranslator } from "../../i18n";
import {
  DEFAULT_THREAD_COMPUTER_SCOPE,
  saveDraftComputerScope
} from "../computer";
import type {
  ClearComputerScreenshotsResult,
  ComputerControlStatus,
  ComputerDoctorStatus,
  ComputerPermissionKind,
  EmergencyStopComputerResult,
  ThreadComputerScope
} from "../types";
import type { StoreContext } from './ports';
import { errorMessage, isDraftThreadId } from './shared';

/** Per-store controls state and effects; no import of the public store singleton. */
export function createControls(ctx: Pick<StoreContext, "actions" | "api" | "pushToast" | "setState" | "state">) {
  const savingComputerScopes = new Set<string>();

  let inFlightBrowserDoctor: Promise<void> | null = null;

  let browserRequestSeq = 0;

  let inFlightComputerDoctor: Promise<ComputerDoctorStatus | null> | null = null;

  let computerDoctorRequestSeq = 0;

  return {
    isScopeSaving: (id: string) => savingComputerScopes.has(id),

    actions: {
      async probeBrowserDoctor(): Promise<void> {
        if (inFlightBrowserDoctor) {
          return inFlightBrowserDoctor;
        }
        const reqSeq = ++browserRequestSeq;
        const task = (async () => {
          ctx.setState((prev) => ({ ...prev, browserLoading: true }));
          try {
            const status = await ctx.api.probeBrowserDoctor();
            if (reqSeq !== browserRequestSeq) return;
            ctx.setState((prev) => ({
              ...prev,
              browserStatus: status,
              browserLoading: false,
            }));
          } catch (err) {
            if (reqSeq !== browserRequestSeq) return;
            ctx.setState((prev) => ({ ...prev, browserLoading: false }));
            const t = createTranslator(ctx.state.settings.locale);
            ctx.pushToast(t("browserDoctorFailed", { reason: errorMessage(err) }), "error");
          } finally {
            inFlightBrowserDoctor = null;
          }
        })();
        inFlightBrowserDoctor = task;
        return task;
      },

      async closeManagedBrowser(): Promise<void> {
        const reqSeq = ++browserRequestSeq;
        ctx.setState((prev) => ({ ...prev, browserLoading: true }));
        const t = createTranslator(ctx.state.settings.locale);
        try {
          const status = await ctx.api.closeManagedBrowser();
          if (reqSeq !== browserRequestSeq) return;
          ctx.setState((prev) => ({
            ...prev,
            browserStatus: status,
            browserLoading: false,
          }));
          ctx.pushToast(t("browserClosedToast"), "info");
        } catch (err) {
          if (reqSeq !== browserRequestSeq) return;
          ctx.setState((prev) => ({ ...prev, browserLoading: false }));
          ctx.pushToast(t("browserCloseFailed", { reason: errorMessage(err) }), "error");
        }
      },

      async probeComputerDoctor(): Promise<ComputerDoctorStatus | null> {
        if (inFlightComputerDoctor) {
          return inFlightComputerDoctor;
        }
        const reqSeq = ++computerDoctorRequestSeq;
        const task = (async () => {
          ctx.setState((prev) => ({ ...prev, computerDoctorLoading: true }));
          try {
            const status = await ctx.api.probeComputerDoctor();
            if (reqSeq !== computerDoctorRequestSeq) return null;
            ctx.setState((prev) => ({
              ...prev,
              computerDoctor: status,
              computerDoctorLoading: false,
            }));
            return status;
          } catch (err) {
            if (reqSeq !== computerDoctorRequestSeq) return null;
            ctx.setState((prev) => ({ ...prev, computerDoctorLoading: false }));
            const t = createTranslator(ctx.state.settings.locale);
            ctx.pushToast(
              t("computerDoctorFailed", { reason: errorMessage(err) }),
              "error"
            );
            return null;
          } finally {
            inFlightComputerDoctor = null;
          }
        })();
        inFlightComputerDoctor = task;
        return task;
      },

      async requestComputerPermission(
        kind: ComputerPermissionKind
      ): Promise<ComputerDoctorStatus | null> {
        const reqSeq = ++computerDoctorRequestSeq;
        ctx.setState((prev) => ({ ...prev, computerDoctorLoading: true }));
        const t = createTranslator(ctx.state.settings.locale);
        try {
          const status = await ctx.api.requestComputerPermission(kind);
          if (reqSeq !== computerDoctorRequestSeq) return null;
          ctx.setState((prev) => ({
            ...prev,
            computerDoctor: status,
            computerDoctorLoading: false,
          }));
          return status;
        } catch (err) {
          if (reqSeq !== computerDoctorRequestSeq) return null;
          ctx.setState((prev) => ({ ...prev, computerDoctorLoading: false }));
          ctx.pushToast(
            t("computerPermissionRequestFailed", { reason: errorMessage(err) }),
            "error"
          );
          return null;
        }
      },

      async fetchThreadComputerScope(
        threadId: string
      ): Promise<ThreadComputerScope | null> {
        if (!threadId || isDraftThreadId(threadId)) {
          return (
            ctx.state.threadComputerScopes[threadId] ?? DEFAULT_THREAD_COMPUTER_SCOPE
          );
        }
        const before = ctx.state.threadComputerScopes[threadId];
        try {
          const scope = await ctx.api.getThreadComputerScope(threadId);
          if (!ctx.state.threads.some((thread) => thread.threadId === threadId)) return null;
          if (!savingComputerScopes.has(threadId) && ctx.state.threadComputerScopes[threadId] === before) {
            ctx.setState((prev) => ({
              ...prev,
              threadComputerScopes: {
                ...prev.threadComputerScopes,
                [threadId]: scope,
              },
            }));
          }
          return ctx.state.threadComputerScopes[threadId] ?? null;
        } catch (err) {
          ctx.pushToast(createTranslator(ctx.state.settings.locale)("computerScopeUpdateFailed", {
            reason: errorMessage(err),
          }), "error");
          return null;
        }
      },

      async setThreadComputerScope(
        threadId: string,
        scope: ThreadComputerScope
      ): Promise<ThreadComputerScope | null> {
        if (!threadId || savingComputerScopes.has(threadId)) return null;
        if (isDraftThreadId(threadId)) {
          if (ctx.state.preparingThreads[threadId]) return null;
          try {
            saveDraftComputerScope(threadId, scope);
          } catch (err) {
            ctx.pushToast(createTranslator(ctx.state.settings.locale)("computerScopeUpdateFailed", {
              reason: errorMessage(err),
            }), "error");
            return null;
          }
          ctx.setState((prev) => ({
            ...prev,
            threadComputerScopes: {
              ...prev.threadComputerScopes,
              [threadId]: scope,
            },
          }));
          return scope;
        }
        const before = ctx.state.threadComputerScopes[threadId];
        savingComputerScopes.add(threadId);
        try {
          const saved = await ctx.api.setThreadComputerScope(threadId, scope);
          if (!ctx.state.threads.some((thread) => thread.threadId === threadId)) return null;
          // A window can disappear between the host saving its lock and this
          // reply. Preserve any newer scope event (including a forced pause).
          if (ctx.state.threadComputerScopes[threadId] !== before) {
            return ctx.state.threadComputerScopes[threadId] ?? null;
          }
          ctx.setState((prev) => ({
            ...prev,
            threadComputerScopes: {
              ...prev.threadComputerScopes,
              [threadId]: saved,
            },
          }));
          return saved;
        } catch (err) {
          const t = createTranslator(ctx.state.settings.locale);
          ctx.pushToast(
            t("computerScopeUpdateFailed", { reason: errorMessage(err) }),
            "error"
          );
          return null;
        } finally {
          savingComputerScopes.delete(threadId);
        }
      },

      async refreshComputerControlStatus(): Promise<ComputerControlStatus | null> {
        try {
          const status = await ctx.api.getComputerControlStatus();
          ctx.setState((prev) => ({
            ...prev,
            computerControlStatus: status,
          }));
          return status;
        } catch {
          return null;
        }
      },

      async emergencyStopComputer(): Promise<EmergencyStopComputerResult | null> {
        const t = createTranslator(ctx.state.settings.locale);
        try {
          const res = await ctx.api.emergencyStopComputer();
          await ctx.actions.refreshComputerControlStatus();
          ctx.pushToast(
            res.stoppedThreadIds.length > 0
              ? t("computerEmergencyStoppedToast", {
                count: res.stoppedThreadIds.length,
              })
              : t("computerEmergencyStopIdleToast"),
            "warn"
          );
          return res;
        } catch (err) {
          ctx.pushToast(
            t("computerEmergencyStopFailed", { reason: errorMessage(err) }),
            "error"
          );
          return null;
        }
      },

      async clearComputerScreenshots(): Promise<ClearComputerScreenshotsResult | null> {
        const t = createTranslator(ctx.state.settings.locale);
        try {
          const res = await ctx.api.clearComputerScreenshots();
          ctx.pushToast(
            t("computerScreenshotsClearedToast", { count: res.deletedCount }),
            "info"
          );
          void ctx.actions.probeComputerDoctor();
          return res;
        } catch (err) {
          ctx.pushToast(
            t("computerScreenshotsClearFailed", { reason: errorMessage(err) }),
            "error"
          );
          return null;
        }
      }
    },
  };
}
