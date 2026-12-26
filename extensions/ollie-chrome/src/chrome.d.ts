declare namespace chrome {
  namespace events {
    interface Event<T extends (...args: never[]) => unknown> {
      addListener(callback: T): void;
      removeListener(callback: T): void;
      hasListener?(callback: T): boolean;
    }
  }

  interface Debuggee {
    tabId?: number;
    extensionId?: string;
    targetId?: string;
  }

  namespace runtime {
    interface LastError {
      message?: string;
    }

    interface Manifest {
      manifest_version: number;
      name: string;
      version: string;
      key?: string;
    }

    interface MessageSender {
      id?: string;
      url?: string;
      tab?: chrome.tabs.Tab;
    }

    interface Port {
      name: string;
      postMessage(message: unknown): void;
      disconnect(): void;
      onMessage: chrome.events.Event<(message: unknown, port: Port) => void>;
      onDisconnect: chrome.events.Event<(port: Port) => void>;
    }
  }

  namespace tabs {
    interface Tab {
      id?: number;
      windowId: number;
      index: number;
      active: boolean;
      title?: string;
      url?: string;
      pendingUrl?: string;
      status?: string;
      groupId?: number;
    }

    interface QueryInfo {
      active?: boolean;
      windowId?: number;
      groupId?: number;
    }

    interface CreateProperties {
      url?: string;
      active?: boolean;
      windowId?: number;
    }

    interface UpdateProperties {
      url?: string;
      active?: boolean;
    }

    interface GroupOptions {
      groupId?: number;
      tabIds: number | number[];
      createProperties?: {
        windowId?: number;
      };
    }

    interface ChangeInfo {
      status?: string;
      url?: string;
      title?: string;
    }
  }

  namespace tabGroups {
    type ColorEnum =
      | "grey"
      | "blue"
      | "red"
      | "yellow"
      | "green"
      | "pink"
      | "purple"
      | "cyan"
      | "orange";

    interface TabGroup {
      id: number;
      windowId: number;
      collapsed: boolean;
      color: ColorEnum;
      title?: string;
    }

    interface QueryInfo {
      collapsed?: boolean;
      color?: ColorEnum;
      title?: string;
      windowId?: number;
    }

    interface UpdateProperties {
      collapsed?: boolean;
      color?: ColorEnum;
      title?: string;
    }
  }

  namespace storage {
    interface StorageArea {
      get<T extends Record<string, unknown> = Record<string, unknown>>(
        keys?: string | string[] | Partial<T> | null,
      ): Promise<T>;
      set(items: Record<string, unknown>): Promise<void>;
    }
  }

  namespace alarms {
    interface Alarm {
      name: string;
      scheduledTime: number;
      periodInMinutes?: number;
    }

    interface AlarmCreateInfo {
      delayInMinutes?: number;
      periodInMinutes?: number;
    }
  }
}

interface ChromeGlobalApi {
  readonly runtime: {
    readonly id: string;
    readonly lastError: chrome.runtime.LastError | undefined;
    getManifest(): chrome.runtime.Manifest;
    connectNative(application: string): chrome.runtime.Port;
    sendMessage<M = unknown, R = unknown>(message: M): Promise<R>;
    readonly onInstalled: chrome.events.Event<
      (details: { reason: string; previousVersion?: string }) => void
    >;
    readonly onStartup: chrome.events.Event<() => void>;
    readonly onMessage: chrome.events.Event<
      (
        message: unknown,
        sender: chrome.runtime.MessageSender,
        sendResponse: (response?: unknown) => void,
      ) => boolean | void
    >;
  };

  readonly debugger: {
    attach(target: chrome.Debuggee, requiredVersion: string): Promise<void>;
    detach(target: chrome.Debuggee): Promise<void>;
    sendCommand(
      target: chrome.Debuggee,
      method: string,
      commandParams?: Record<string, unknown>,
    ): Promise<Record<string, unknown> | undefined>;
    readonly onEvent: chrome.events.Event<
      (
        source: chrome.Debuggee,
        method: string,
        params?: Record<string, unknown>,
      ) => void
    >;
    readonly onDetach: chrome.events.Event<
      (source: chrome.Debuggee, reason: string) => void
    >;
  };

  readonly tabs: {
    query(queryInfo: chrome.tabs.QueryInfo): Promise<chrome.tabs.Tab[]>;
    get(tabId: number): Promise<chrome.tabs.Tab>;
    create(createProperties: chrome.tabs.CreateProperties): Promise<chrome.tabs.Tab>;
    update(
      tabId: number,
      updateProperties: chrome.tabs.UpdateProperties,
    ): Promise<chrome.tabs.Tab | undefined>;
    remove(tabIds: number | number[]): Promise<void>;
    group(options: chrome.tabs.GroupOptions): Promise<number>;
    readonly onRemoved: chrome.events.Event<
      (
        tabId: number,
        removeInfo: { windowId: number; isWindowClosing: boolean },
      ) => void
    >;
    readonly onUpdated: chrome.events.Event<
      (
        tabId: number,
        changeInfo: chrome.tabs.ChangeInfo,
        tab: chrome.tabs.Tab,
      ) => void
    >;
  };

  readonly tabGroups: {
    query(
      queryInfo: chrome.tabGroups.QueryInfo,
    ): Promise<chrome.tabGroups.TabGroup[]>;
    update(
      groupId: number,
      updateProperties: chrome.tabGroups.UpdateProperties,
    ): Promise<chrome.tabGroups.TabGroup>;
  };

  readonly windows: {
    update(
      windowId: number,
      updateInfo: { focused?: boolean },
    ): Promise<unknown>;
  };

  readonly storage: {
    readonly local: chrome.storage.StorageArea;
  };

  readonly alarms: {
    create(name: string, alarmInfo: chrome.alarms.AlarmCreateInfo): Promise<void>;
    get(name: string): Promise<chrome.alarms.Alarm | undefined>;
    clear(name: string): Promise<boolean>;
    readonly onAlarm: chrome.events.Event<(alarm: chrome.alarms.Alarm) => void>;
  };

  readonly action: {
    setBadgeText(details: { text?: string; tabId?: number }): Promise<void>;
    setBadgeBackgroundColor(details: {
      color: string;
      tabId?: number;
    }): Promise<void>;
    setBadgeTextColor?(details: {
      color: string;
      tabId?: number;
    }): Promise<void>;
  };

  readonly i18n: {
    getMessage(
      messageName: string,
      substitutions?: string | string[],
    ): string;
    getUILanguage(): string;
  };
}

declare const chrome: ChromeGlobalApi;
