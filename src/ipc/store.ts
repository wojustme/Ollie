/** Stable UI facade. Business state/effects live in per-instance store domains. */
import { useCallback, useSyncExternalStore } from 'react';
import * as cmd from './commands.ts';
import { composerDrafts } from './drafts.ts';
import { createOllieStore } from './store/create.ts';
import type { OllieState } from './store/state.ts';
import type { TurnRecord } from './types.ts';
export type * from './store/state.ts';
export { DRAFT_THREAD_PREFIX, DEFAULT_BROWSER_USE_SETTINGS, DEFAULT_COMPUTER_USE_SETTINGS, DEFAULT_PROTOTYPE_USE_SETTINGS } from './store/state.ts';
export { draftKeyForProject, isDraftThreadId, queueNeedsReview, queueContext, queueContextChanged } from './store/shared.ts';
export { createOllieStore } from './store/create.ts';

const store = createOllieStore({ api: cmd, composerDrafts });
if (import.meta.hot) import.meta.hot.dispose(() => store.dispose());
export const storeActions = store.actions;
export const { getState, subscribe, subscribeUi, subscribeThreadTurns, subscribeForgetThreads, handleEngineEvent, pushToast, dismissToast, currentComposerDraft } = store;
const EMPTY_THREAD_TURNS: TurnRecord[] = [];
export function useStoreSelector<T>(selector: (s: OllieState) => T): T {
  return useSyncExternalStore(subscribeUi, () => selector(getState()), () => selector(getState()));
}
export function useThreadTurns(threadId: string | null): TurnRecord[] {
  const subscribeForThread = useCallback((listener: () => void) => subscribeThreadTurns(threadId, listener), [threadId]);
  return useSyncExternalStore(subscribeForThread,
    () => threadId ? getState().turnsByThread[threadId] ?? EMPTY_THREAD_TURNS : EMPTY_THREAD_TURNS,
    () => threadId ? getState().turnsByThread[threadId] ?? EMPTY_THREAD_TURNS : EMPTY_THREAD_TURNS);
}
export function usePendingThreadUpdate(threadId: string) {
  return useSyncExternalStore(store.threadUpdates.subscribe, () => store.threadUpdates.latest(threadId));
}
