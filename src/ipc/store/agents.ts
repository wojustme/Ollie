import {
  isAgentInstalled,
  isDoctorReady
} from "../../utils/agents";
import { isBuiltinAgent } from "../builtin";
import type {
  AgentModelDescriptor,
  CustomAgentConfig
} from "../types";
import type { StoreContext } from './ports';
import { errorMessage, upsertById } from './shared';

/** Per-store agents state and effects; no import of the public store singleton. */
export function createAgents(ctx: Pick<StoreContext, "actions" | "api" | "buildFreshDraft" | "hasDraftContent" | "isDraftModified" | "pushToast" | "setDraftConfig" | "setState" | "state">) {
  let inFlightDoctor: Promise<void> | null = null;

  const inFlightModelRefreshes = new Map<string, Promise<void>>();

  const lastModelFetchAt = new Map<string, number>();

  const MODEL_REFRESH_TTL_MS = 60_000;

  function deriveEffortsFromModels(models: AgentModelDescriptor[]): string[] {
    const order = [
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
      "persistent",
    ];
    const seen = new Set<string>();
    const extra: string[] = [];
    for (const m of models) {
      if (!m.supportedEfforts) continue;
      for (const ef of m.supportedEfforts) {
        const norm = ef.trim().toLowerCase();
        if (!norm || seen.has(norm)) continue;
        seen.add(norm);
        if (!order.includes(norm)) extra.push(norm);
      }
    }
    const ordered = order.filter((ef) => seen.has(ef));
    return [...ordered, ...extra];
  }

  function deriveSpeedsFromModels(models: AgentModelDescriptor[]): string[] {
    const order = ["standard", "fast"];
    const seen = new Set<string>();
    const extra: string[] = [];
    for (const m of models) {
      if (!m.supportedSpeeds) continue;
      for (const sp of m.supportedSpeeds) {
        const raw = sp.trim().toLowerCase();
        const norm = raw === "priority" ? "fast" : raw;
        if (!norm || seen.has(norm)) continue;
        seen.add(norm);
        if (!order.includes(norm)) extra.push(norm);
      }
    }
    const ordered = order.filter((sp) => seen.has(sp));
    return [...ordered, ...extra];
  }

  return {
    recordModelFetch: (id: string, time: number) => { lastModelFetchAt.set(id, time); },
    deriveEffortsFromModels, deriveSpeedsFromModels,
    actions: {
      async runDoctor(): Promise<void> {
        if (inFlightDoctor) {
          return inFlightDoctor;
        }
        const task = (async () => {
          ctx.setState((prev) => ({ ...prev, doctorLoading: true }));
          try {
            const items = await ctx.api.runAgentDoctor();
            const now = Date.now();
            ctx.setState((prev) => {
              const nextDiscovered = { ...prev.discoveredModels };
              const nextLive = { ...prev.modelsLiveByAgent };
              for (const item of items) {
                if (item.modelsLive && item.models.length > 0) {
                  nextDiscovered[item.agentId] = item.models;
                  nextLive[item.agentId] = true;
                  lastModelFetchAt.set(item.agentId, now);
                }
              }
              let nextDraftThread = prev.draftThread;
              if (
                nextDraftThread &&
                !nextDraftThread.projectId &&
                !ctx.isDraftModified(nextDraftThread.draftKey) &&
                !ctx.hasDraftContent(nextDraftThread.draftKey) &&
                !isBuiltinAgent(nextDraftThread.activeAgentId, prev.customAgents) &&
                !isAgentInstalled(nextDraftThread.activeAgentId, items)
              ) {
                const fresh = ctx.buildFreshDraft(nextDraftThread.projectId, items);
                if (fresh.activeAgentId !== nextDraftThread.activeAgentId) {
                  nextDraftThread = { ...fresh, executionMode: nextDraftThread.executionMode };
                  ctx.setDraftConfig(nextDraftThread.draftKey, nextDraftThread);
                }
              }
              return {
                ...prev,
                doctorItems: items,
                doctorChecked: true,
                discoveredModels: nextDiscovered,
                modelsLiveByAgent: nextLive,
                doctorLoading: false,
                draftThread: nextDraftThread,
              };
            });
          } catch (err) {
            ctx.setState((prev) => ({ ...prev, doctorLoading: false }));
            ctx.pushToast(`Doctor failed: ${errorMessage(err)}`, "error");
          } finally {
            inFlightDoctor = null;
          }
        })();
        inFlightDoctor = task;
        return task;
      },

      async refreshAgentModels(agentId: string, force = false): Promise<void> {
        if (!agentId || isBuiltinAgent(agentId, ctx.state.customAgents)) return;
        if (
          isDoctorReady(ctx.state.doctorItems) &&
          !isAgentInstalled(agentId, ctx.state.doctorItems)
        ) {
          return;
        }
        if (!force) {
          const last = lastModelFetchAt.get(agentId) ?? 0;
          if (ctx.state.modelsLiveByAgent[agentId] && Date.now() - last < MODEL_REFRESH_TTL_MS) {
            return;
          }
        }
        const existing = inFlightModelRefreshes.get(agentId);
        if (existing) {
          return existing;
        }

        const task = (async () => {
          ctx.setState((prev) => ({
            ...prev,
            modelsLoadingByAgent: {
              ...prev.modelsLoadingByAgent,
              [agentId]: true,
            },
          }));
          try {
            const res = await ctx.api.refreshAgentModels(agentId, force);
            ctx.setState((prev) => {
              const nextDiscovered =
                res.live && res.models.length > 0
                  ? { ...prev.discoveredModels, [agentId]: res.models }
                  : prev.discoveredModels;
              const nextLive = res.live
                ? { ...prev.modelsLiveByAgent, [agentId]: true }
                : prev.modelsLiveByAgent;
              const derivedSpeeds = deriveSpeedsFromModels(res.models);
              const hasSpeedMetadata = res.models.some(
                (m) => m.supportedSpeeds !== undefined
              );
              const nextDoctorItems =
                res.live && res.models.length > 0
                  ? prev.doctorItems.map((item) =>
                    item.agentId === agentId
                      ? {
                        ...item,
                        models: res.models,
                        modelsLive: true,
                        supportedEfforts:
                          res.supportedEfforts.length > 0
                            ? res.supportedEfforts
                            : item.supportedEfforts,
                        supportedSpeeds:
                          res.supportedSpeeds && res.supportedSpeeds.length > 0
                            ? res.supportedSpeeds
                            : hasSpeedMetadata
                              ? derivedSpeeds
                              : res.supportedSpeeds !== undefined
                                ? res.supportedSpeeds
                                : item.supportedSpeeds,
                      }
                      : item
                  )
                  : prev.doctorItems;
              if (res.live && res.models.length > 0) {
                lastModelFetchAt.set(agentId, Date.now());
              }
              return {
                ...prev,
                doctorItems: nextDoctorItems,
                discoveredModels: nextDiscovered,
                modelsLiveByAgent: nextLive,
                modelsLoadingByAgent: {
                  ...prev.modelsLoadingByAgent,
                  [agentId]: false,
                },
              };
            });
          } catch (err) {
            ctx.setState((prev) => ({
              ...prev,
              modelsLoadingByAgent: {
                ...prev.modelsLoadingByAgent,
                [agentId]: false,
              },
            }));
            if (force) {
              ctx.pushToast(`Refresh models failed: ${errorMessage(err)}`, "error");
            }
          } finally {
            inFlightModelRefreshes.delete(agentId);
          }
        })();

        inFlightModelRefreshes.set(agentId, task);
        return task;
      },

      async upsertCustomAgent(config: CustomAgentConfig) {
        try {
          const saved = await ctx.api.upsertCustomAgent(config);
          ctx.setState((prev) => ({
            ...prev,
            customAgents: upsertById(
              prev.customAgents,
              saved,
              (c) => c.agentId,
              false
            ),
          }));
          void ctx.actions.runDoctor();
        } catch (err) {
          ctx.pushToast(`Register custom agent failed: ${errorMessage(err)}`, "error");
        }
      },

      async deleteCustomAgent(agentId: string) {
        try {
          await ctx.api.deleteCustomAgent(agentId);
          ctx.setState((prev) => ({
            ...prev,
            customAgents: prev.customAgents.filter((c) => c.agentId !== agentId),
          }));
          void ctx.actions.runDoctor();
        } catch (err) {
          ctx.pushToast(`Delete custom agent failed: ${errorMessage(err)}`, "error");
        }
      }
    },
  };
}
