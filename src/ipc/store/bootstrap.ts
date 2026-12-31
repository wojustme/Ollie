import type {
  AgentDoctorItem,
  EngineEvent
} from "../types";
import type { StoreContext } from './ports';
import { errorMessage } from './shared';

/** Per-store bootstrap state and effects; no import of the public store singleton. */
export function createBootstrap(ctx: Pick<StoreContext, "actions" | "api" | "getLlmConfig" | "handleEngineEvent" | "isDisposed" | "pushToast" | "restoreMessageQueues" | "setState" | "state">) {
  let initTask: Promise<void> | null = null;
  let generation = 0;
  let disconnect: (() => void) | undefined;

  const pendingSshRestore = new Set<string>();

  async function bootstrap() {
    const epoch = ++generation;
    // Listen before reading the snapshot, but do not apply events until it has
    // been installed. In particular a WebView reload can observe a running
    // turn completing while the configuration/keychain reads are still pending.
    let buffering = true;
    let disposed = false;
    const events: EngineEvent[] = [];
    let bufferedBytes = 0;
    let overflow = false;
    function checkBuffer() {
      if (overflow) throw new Error("Startup event buffer exceeded its limit. Please retry.");
    }
    ctx.setState((prev) => ({ ...prev, bootstrapError: null }));
    try {
      const unlisten = await ctx.api.subscribeEngineEvents((event) => {
        if (disposed || ctx.isDisposed() || epoch !== generation) return;
        if (!buffering) return ctx.handleEngineEvent(event);
        if (overflow) return;
        bufferedBytes += JSON.stringify(event).length * 2;
        if (events.length >= 4096 || bufferedBytes > 8 * 1024 * 1024) {
          overflow = true;
          return;
        }
        events.push(event);
      });
      if (ctx.isDisposed() || epoch !== generation) { unlisten(); return; }
      disconnect = unlisten;
      const [boot, pending, llmConfig] = await Promise.all([
        ctx.api.bootstrapState(), ctx.api.listPendingMessages(),
        ctx.getLlmConfig().catch((error) => {
          ctx.pushToast(`LLM configuration: ${errorMessage(error)}`, "error");
          return ctx.state.llmConfig;
        }),
      ]);
      if (ctx.isDisposed() || epoch !== generation) return;
      checkBuffer();
      const firstThread = boot.threads.find((t) => !t.archived) ?? null;
      const arenaThreads = boot.threads.filter((th) => !th.archived);

      ctx.setState((prev) => ({
        ...prev,
        isPreviewMode: !ctx.api.isTauriRuntime(),
        platform: boot.platform,
        arch: boot.arch,
        appVersion: boot.appVersion,
        settings: boot.settings,
        llmConfig,
        projects: boot.projects,
        threads: boot.threads,
        messageQueues: ctx.restoreMessageQueues(pending),
        pendingApprovals: boot.pendingApprovals,
        pendingQuestions: boot.pendingQuestions,
        accounts: boot.accounts,
        customAgents: boot.customAgents,
        keepAwakeActive: boot.keepAwakeActive,
        onBattery: boot.onBattery,
        availableIdes: boot.availableIdes,
        activeThreadId: prev.draftThread
          ? null
          : (prev.activeThreadId ?? firstThread?.threadId ?? null),
        arenaLeftThreadId: prev.arenaLeftThreadId ?? arenaThreads[0]?.threadId ?? null,
        arenaRightThreadId:
          prev.arenaRightThreadId ?? arenaThreads[1]?.threadId ?? null,
      }));

      // Replay synchronously in delivery order. Snapshot entities are upserts;
      // deletions and resolved gates must win over an older snapshot. Keep
      // buffering during replay in case a subscriber synchronously emits.
      for (const failure of boot.unsavedTurns ?? []) ctx.handleEngineEvent({ type: "turn_save_failed", failure });
      for (let index = 0; index < events.length && !overflow; index++) {
        if (ctx.isDisposed() || epoch !== generation) return;
        ctx.handleEngineEvent(events[index]!);
      }
      // Installing the snapshot and replaying it can synchronously emit more events.
      checkBuffer();
      if (ctx.isDisposed() || epoch !== generation) return;
      events.length = 0;
      buffering = false;
      ctx.setState((prev) => ({ ...prev, bootstrapped: true }));

      // A webview reload may keep the native session alive. This only queries
      // the engine's in-memory status and never initiates SSH during startup.
      const targets = new Map(boot.projects.flatMap(({ ssh }) => ssh ? [[ssh.identity, ssh] as const] : []));
      for (const [identity, ssh] of targets) {
        if (ctx.state.connectedSsh.has(identity)) continue;
        pendingSshRestore.add(identity);
        void ctx.api.sshAgents(ssh).then((agents) => {
          // Disconnected hosts return no agents. A newer connection event
          // invalidates this in-flight lookup for that identity only.
          if (pendingSshRestore.has(identity) && agents.length) {
            ctx.actions.setSshConnected(identity, true, agents);
          }
        }).catch(() => { }).finally(() => pendingSshRestore.delete(identity));
      }
      // The mounted chat/arena pane requests its own history. Doctor only
      // checks executable availability; model probing follows the UI policy.
      void ctx.actions.runDoctor();
      void ctx.actions.refreshComputerControlStatus();
    } catch (err) {
      disposed = true;
      if (ctx.isDisposed() || epoch !== generation) return;
      disconnect?.();
      disconnect = undefined;
      events.length = 0;
      ctx.setState((prev) => ({
        ...prev, bootstrapped: false, bootstrapError: errorMessage(err),
      }));
    }
  }

  return {
    dispose() { generation++; disconnect?.(); disconnect = undefined; pendingSshRestore.clear(); },
    actions: {
      init() {
        if (initTask) return initTask;
        // Publish the shared promise before bootstrap synchronously notifies subscribers.
        let start!: () => void;
        const attempt = new Promise<void>((resolve, reject) => {
          start = () => bootstrap().then(resolve, reject);
        });
        const task = attempt.finally(() => {
          if (!ctx.state.bootstrapped && initTask === task) initTask = null;
        });
        initTask = task;
        start();
        return task;
      },

      setSshConnected(identity: string, connected: boolean, agents: AgentDoctorItem[] = []) {
        pendingSshRestore.delete(identity);
        ctx.setState((prev) => {
          const connectedSsh = new Set(prev.connectedSsh);
          const sshAgents = new Map(prev.sshAgents);
          if (connected) {
            connectedSsh.add(identity);
            sshAgents.set(identity, agents);
          } else {
            connectedSsh.delete(identity);
            sshAgents.delete(identity);
          }
          return { ...prev, connectedSsh, sshAgents };
        });
      }
    },
  };
}
