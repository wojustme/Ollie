import * as cmd from '../commands';
import { composerDrafts, createDraftCache } from '../drafts';
import { IpcCommandError } from "../errors";
import { getLlmConfig } from '../llm';
import { createAccounts } from './accounts';
import { createAgents } from './agents';
import { createBootstrap } from './bootstrap';
import { createControls } from './controls';
import { createDrafts } from './drafts';
import { createEvents } from './events';
import { createHistory } from './history';
import { createKernel } from './kernel';
import { createMessages } from './messages';
import { createNavigation } from './navigation';
import { createNotifications } from './notifications';
import type { StoreActions, StoreContext } from './ports';
import { createSettings } from './settings';
import { createStream } from './stream';
import { createThreads } from './threads';

export interface StoreDependencies {
  api?: typeof cmd;
  getLlmConfig?: typeof getLlmConfig;
  composerDrafts?: typeof composerDrafts;
}

export function createOllieStore(dependencies: StoreDependencies = {}) {
  const api = dependencies.api ?? cmd;
  const kernel = createKernel(!api.isTauriRuntime());
  const guardedApi = new Proxy({} as typeof cmd, {
    get(_target, property) {
      const value: unknown = Reflect.get(api, property);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (kernel.isDisposed()) throw new IpcCommandError("cancelled", "Store disposed");
        return Reflect.apply(value, api, args);
      };
    },
  });
  const ctx: StoreContext = {
    get state() { return kernel.getState(); },
    get actions() { return actions; },
    api: guardedApi,
    getLlmConfig: dependencies.getLlmConfig ?? getLlmConfig,
    composerDrafts: dependencies.composerDrafts ?? createDraftCache(),
    setState: kernel.setState, getState: kernel.getState, setStreamingState: kernel.setStreamingState,
    isDisposed: kernel.isDisposed,
    get applyThreadUpdate() { return threads.applyThreadUpdate; },
    get buildFreshDraft() { return drafts.buildFreshDraft; },
    get currentComposerDraft() { return messages.currentComposerDraft; },
    get deriveEffortsFromModels() { return agents.deriveEffortsFromModels; },
    get deriveSpeedsFromModels() { return agents.deriveSpeedsFromModels; },
    get invalidateDiffCount() { return history.invalidateDiffCount; },
    get getDraftConfig() { return drafts.getDraftConfig; },
    get hasDraftConfig() { return drafts.hasDraftConfig; },
    get setDraftConfig() { return drafts.setDraftConfig; },
    get clearDraftConfig() { return drafts.clearDraftConfig; },
    get isDraftModified() { return drafts.isDraftModified; },
    get enqueueTurnDelta() { return stream.enqueueTurnDelta; },
    get forgetProjectDraft() { return drafts.forgetProjectDraft; },
    get forgetThreads() { return threads.forgetThreads; },
    get handleEngineEvent() { return events.handleEngineEvent; },
    get hasDraftContent() { return drafts.hasDraftContent; },
    get recordModelFetch() { return agents.recordModelFetch; },
    get invalidateTurnPages() { return history.invalidateTurnPages; },
    get pauseMessageQueue() { return messages.pauseMessageQueue; },
    get discardTurnDelta() { return stream.discardTurnDelta; },
    get discardOtherTurnDeltas() { return stream.discardOtherTurnDeltas; },
    get pushToast() { return notifications.pushToast; },
    get forgetQueueDrag() { return messages.forgetQueueDrag; },
    get forgetViewedThread() { return history.forgetViewedThread; },
    get requestPage() { return history.requestPage; },
    get resolveNewAgent() { return drafts.resolveNewAgent; },
    get restoreMessageQueues() { return messages.restoreMessageQueues; },
    get isScopeSaving() { return controls.isScopeSaving; },
    get scheduleNextMessage() { return messages.scheduleNextMessage; },
    get setMessageQueue() { return messages.setMessageQueue; },
    get syncMessageQueue() { return messages.syncMessageQueue; },
    get syncProjectDraftSettings() { return drafts.syncProjectDraftSettings; },
    get threadUpdates() { return threads.threadUpdates; },
    get touchThread() { return history.touchThread; },
    get trimTurnCache() { return history.trimTurnCache; },
    get updateOlliePause() { return messages.updateOlliePause; },
  };
  const notifications = createNotifications(ctx);
  const stream = createStream(ctx);
  const history = createHistory(ctx);
  const drafts = createDrafts(ctx);
  const threads = createThreads(ctx);
  const bootstrap = createBootstrap(ctx);
  const settings = createSettings(ctx);
  const agents = createAgents(ctx);
  const controls = createControls(ctx);
  const messages = createMessages(ctx);
  const navigation = createNavigation(ctx);
  const accounts = createAccounts(ctx);
  const events = createEvents(ctx);
  const actions: StoreActions = {
    ...notifications.actions,
    ...stream.actions,
    ...history.actions,
    ...drafts.actions,
    ...threads.actions,
    ...bootstrap.actions,
    ...settings.actions,
    ...agents.actions,
    ...controls.actions,
    ...messages.actions,
    ...navigation.actions,
    ...accounts.actions,
    ...events.actions,
  };
  kernel.setNormalizer(history.trimTurnCache);
  return {
    getState: kernel.getState, subscribe: kernel.subscribe, subscribeUi: kernel.subscribeUi,
    subscribeThreadTurns: kernel.subscribeThreadTurns,
    subscribeForgetThreads: threads.subscribeForgetThreads,
    actions, handleEngineEvent: (event: Parameters<typeof events.handleEngineEvent>[0]) => {
      if (!kernel.isDisposed()) events.handleEngineEvent(event);
    },
    dispose() {
      kernel.dispose();
      bootstrap.dispose();
      stream.dispose();
      history.dispose();
      threads.dispose();
      notifications.dispose();
    },
    pushToast: notifications.pushToast, dismissToast: notifications.dismissToast,
    currentComposerDraft: messages.currentComposerDraft, threadUpdates: threads.threadUpdates,
  };
}
