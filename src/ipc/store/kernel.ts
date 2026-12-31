import { initialState, type OllieState } from "./state";

type Listener = () => void;

/** Owns snapshots and subscriptions only. It knows nothing about IPC or queues. */
export function createKernel(preview: boolean) {
  let state = initialState(preview);
  let disposed = false;
  let normalize = (next: OllieState) => next;
  const all = new Set<Listener>();
  const ui = new Set<Listener>();
  const deltas = new Map<string, Set<Listener>>();
  const notify = (listeners: Set<Listener>) => {
    for (const listener of listeners) listener();
  };
  const subscribeTo = (listeners: Set<Listener>, listener: Listener) => {
    if (disposed) return () => { };
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };

  return {
    getState: () => state,
    isDisposed: () => disposed,
    dispose() { disposed = true; all.clear(); ui.clear(); deltas.clear(); },
    setNormalizer(fn: (state: OllieState) => OllieState) { normalize = fn; },
    setState(update: (state: OllieState) => OllieState) {
      if (disposed) return;
      const next = update(state);
      if (next === state) return;
      state = next.turnsByThread === state.turnsByThread ? next : normalize(next);
      notify(all);
      notify(ui);
    },
    setStreamingState(next: OllieState, threads: Set<string>) {
      if (disposed) return;
      state = normalize(next);
      notify(all);
      for (const id of threads) {
        const listeners = deltas.get(id);
        if (listeners) notify(listeners);
      }
    },
    subscribe: (listener: Listener) => subscribeTo(all, listener),
    subscribeUi: (listener: Listener) => subscribeTo(ui, listener),
    subscribeThreadTurns(threadId: string | null, listener: Listener) {
      const unsubscribeUi = subscribeTo(ui, listener);
      if (!threadId) return unsubscribeUi;
      const listeners = deltas.get(threadId) ?? new Set<Listener>();
      deltas.set(threadId, listeners);
      const unsubscribeDeltas = subscribeTo(listeners, listener);
      return () => {
        unsubscribeUi();
        unsubscribeDeltas();
        if (!listeners.size) deltas.delete(threadId);
      };
    },
  };
}
