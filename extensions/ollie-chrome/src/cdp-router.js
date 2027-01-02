// @ts-check

export const CDP_PROTOCOL_VERSION = "1.3";
export const DEFAULT_IDLE_DETACH_MS = 15_000;
export const OLLIE_TAB_GROUP_TITLE = "Ollie";
export const OLLIE_TAB_GROUP_COLOR = "blue";

const AUTO_REENABLE_DOMAINS = ["Page.enable", "Runtime.enable", "Log.enable"];
const NEW_TAB_WAIT_TIMEOUT_MS = 5_000;
const NEW_TAB_ATTACH_RETRIES = 12;
const NEW_TAB_ATTACH_RETRY_DELAY_MS = 120;

/**
 * @typedef {{
 *   id: number;
 *   method: string;
 *   params?: Record<string, unknown>;
 *   sessionId?: string;
 * }} CdpRequest
 */

/**
 * @typedef {{
 *   id: number;
 *   result?: Record<string, unknown>;
 *   error?: { code: number; message: string };
 *   sessionId?: string;
 * }} CdpResponse
 */

/**
 * @typedef {{
 *   method: string;
 *   params: Record<string, unknown>;
 *   sessionId?: string;
 * }} CdpEventMessage
 */

/**
 * @typedef {{
 *   tabId: number;
 *   targetId: string;
 *   title: string;
 *   url: string;
 *   sessionCount: number;
 *   debuggerAttached: boolean;
 * }} ActiveDebugTabInfo
 */

/**
 * @typedef {{
 *   tabId: number;
 *   sessions: Set<string>;
 *   debuggerAttached: boolean;
 *   lazyPending: boolean;
 *   idleDetached: boolean;
 *   internalDetaching: boolean;
 *   inFlightCount: number;
 *   lastActivityAt: number;
 *   idleTimer: ReturnType<typeof setTimeout> | null;
 *   attachPromise: Promise<void> | null;
 *   detachPromise: Promise<void> | null;
 *   lazyAttachPromise: Promise<void> | null;
 *   enabledDomains: Set<string>;
 *   lastTitle: string;
 *   lastUrl: string;
 * }} TabAttachmentState
 */

/**
 * Structured CDP error matching JSON-RPC error objects.
 */
export class CdpRouterError extends Error {
  /** @type {number} */
  code;

  /**
   * @param {number} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = "CdpRouterError";
    this.code = code;
  }
}

/**
 * Format a numeric Chrome tabId as a virtual CDP targetId.
 * @param {number} tabId
 * @returns {string}
 */
export function formatTargetId(tabId) {
  return `tab-${tabId}`;
}

/**
 * Parse a virtual CDP targetId (`"tab-<tabId>"`) back to its integer tabId.
 * @param {unknown} targetId
 * @returns {number}
 */
export function parseTargetId(targetId) {
  if (typeof targetId !== "string") {
    throw new CdpRouterError(-32602, "targetId must be a string");
  }
  const match = /^tab-(\d+)$/.exec(targetId.trim());
  if (!match || !match[1]) {
    throw new CdpRouterError(-32602, `Invalid targetId format: ${targetId}`);
  }
  const tabId = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(tabId) || tabId < 0) {
    throw new CdpRouterError(-32602, `Invalid tabId in targetId: ${targetId}`);
  }
  return tabId;
}

/**
 * Return true if URL is a Chromium New Tab page eligible for lazy attach.
 * @param {string} url
 * @returns {boolean}
 */
export function isNewTabUrl(url) {
  const normalized = url.trim().toLowerCase();
  return (
    normalized === "" ||
    normalized === "chrome://newtab" ||
    normalized === "chrome://newtab/" ||
    normalized === "edge://newtab" ||
    normalized === "edge://newtab/" ||
    normalized === "brave://newtab" ||
    normalized === "brave://newtab/" ||
    normalized === "arc://newtab" ||
    normalized === "arc://newtab/"
  );
}

/**
 * Return true if a tab should be omitted from `Target.getTargets`.
 * @param {string} url
 * @returns {boolean}
 */
export function isHiddenTargetUrl(url) {
  const lower = url.trim().toLowerCase();
  return (
    lower.startsWith("devtools://") ||
    lower.startsWith("chrome-extension://") ||
    lower.startsWith("chrome-untrusted://")
  );
}

/**
 * Return true if Chrome refuses `chrome.debugger.attach` on this URL
 * (excluding new-tab pages which are handled via lazy attach).
 * @param {string} url
 * @returns {boolean}
 */
export function isRestrictedDebugUrl(url) {
  if (isNewTabUrl(url)) {
    return false;
  }
  const lower = url.trim().toLowerCase();
  if (
    lower.startsWith("chrome://") ||
    lower.startsWith("edge://") ||
    lower.startsWith("brave://") ||
    lower.startsWith("arc://") ||
    lower.startsWith("devtools://") ||
    lower.startsWith("chrome-extension://") ||
    lower.startsWith("chrome-untrusted://")
  ) {
    return true;
  }
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host === "chromewebstore.google.com") {
      return true;
    }
    if (
      host === "chrome.google.com" &&
      parsed.pathname.toLowerCase().startsWith("/webstore")
    ) {
      return true;
    }
  } catch {
    // Non-standard URLs such as about:blank are allowed.
  }
  return false;
}

/**
 * Extract a structured CDP error from a thrown Chrome API or router error.
 * @param {unknown} err
 * @returns {{ code: number; message: string }}
 */
function normalizeError(err) {
  if (err instanceof CdpRouterError) {
    return { code: err.code, message: err.message };
  }
  const rawMessage = err instanceof Error ? err.message : String(err);
  try {
    const parsed = JSON.parse(rawMessage);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof parsed.message === "string"
    ) {
      const code = typeof parsed.code === "number" ? parsed.code : -32000;
      return { code, message: parsed.message };
    }
  } catch {
    // Raw message is plain text.
  }
  return { code: -32000, message: rawMessage || "Unknown CDP error" };
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Virtual CDP v1.3 router bridging Ollie's `CdpClient` to Chrome Extension APIs
 * (`chrome.tabs`, `chrome.tabGroups`, and on-demand `chrome.debugger`).
 */
export class CdpRouter {
  /** @type {typeof chrome} */
  #chrome;

  /** @type {(event: CdpEventMessage) => void} */
  #sendEvent;

  /** @type {() => void} */
  #onStateChange;

  /** @type {boolean} */
  #groupNewTabs;

  /** @type {number} */
  #idleTimeoutMs;

  /** @type {() => number} */
  #now;

  /** @type {number} */
  #nextSessionSeq = 0;

  /** @type {Map<number, TabAttachmentState>} */
  #tabStates = new Map();

  /** @type {Map<string, number>} */
  #sessionToTab = new Map();

  /** @type {boolean} */
  #listenersRegistered = false;

  /** @type {(source: chrome.Debuggee, method: string, params?: Record<string, unknown>) => void} */
  #boundOnDebuggerEvent;

  /** @type {(source: chrome.Debuggee, reason: string) => void} */
  #boundOnDebuggerDetach;

  /** @type {(tabId: number) => void} */
  #boundOnTabRemoved;

  /**
   * @param {{
   *   chromeApi?: typeof chrome;
   *   sendEvent: (event: CdpEventMessage) => void;
   *   onStateChange?: () => void;
   *   groupNewTabs?: boolean;
   *   idleTimeoutMs?: number;
   *   now?: () => number;
   * }} options
   */
  constructor(options) {
    this.#chrome = options.chromeApi ?? chrome;
    this.#sendEvent = options.sendEvent;
    this.#onStateChange = options.onStateChange ?? (() => {});
    this.#groupNewTabs = options.groupNewTabs ?? true;
    this.#idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_DETACH_MS;
    this.#now = options.now ?? (() => Date.now());

    this.#boundOnDebuggerEvent = (source, method, params) => {
      this.#handleDebuggerEvent(source, method, params);
    };
    this.#boundOnDebuggerDetach = (source, reason) => {
      this.#handleDebuggerDetach(source, reason);
    };
    this.#boundOnTabRemoved = (tabId) => {
      this.#handleTabRemoved(tabId);
    };
  }

  /** Register Chrome debugger and tab lifecycle listeners. */
  registerChromeListeners() {
    if (this.#listenersRegistered) {
      return;
    }
    this.#chrome.debugger.onEvent.addListener(this.#boundOnDebuggerEvent);
    this.#chrome.debugger.onDetach.addListener(this.#boundOnDebuggerDetach);
    this.#chrome.tabs.onRemoved.addListener(this.#boundOnTabRemoved);
    this.#listenersRegistered = true;
  }

  /** Unregister Chrome listeners and clear timers. */
  dispose() {
    for (const state of this.#tabStates.values()) {
      this.#clearIdleTimer(state);
    }
    if (!this.#listenersRegistered) {
      return;
    }
    this.#chrome.debugger.onEvent.removeListener(this.#boundOnDebuggerEvent);
    this.#chrome.debugger.onDetach.removeListener(this.#boundOnDebuggerDetach);
    this.#chrome.tabs.onRemoved.removeListener(this.#boundOnTabRemoved);
    this.#listenersRegistered = false;
  }

  /**
   * Update whether `Target.createTarget` groups new tabs into the `"Ollie"` tab group.
   * @param {boolean} enabled
   */
  setGroupNewTabs(enabled) {
    this.#groupNewTabs = Boolean(enabled);
  }

  /** @returns {boolean} */
  get groupNewTabs() {
    return this.#groupNewTabs;
  }

  /**
   * Count of tabs that currently have an active `chrome.debugger` attachment
   * (drives the `"LIVE"` vs `"ON"` toolbar badge).
   * @returns {number}
   */
  getAttachedTabCount() {
    let count = 0;
    for (const state of this.#tabStates.values()) {
      if (state.debuggerAttached) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Total count of active virtual CDP sessions (including idle-detached sessions).
   * @returns {number}
   */
  getSessionCount() {
    return this.#sessionToTab.size;
  }

  /**
   * Check whether a specific tab currently has `chrome.debugger` attached.
   * @param {number} tabId
   * @returns {boolean}
   */
  isTabDebuggerAttached(tabId) {
    return this.#tabStates.get(tabId)?.debuggerAttached ?? false;
  }

  /**
   * Return metadata for tabs currently attached to `chrome.debugger` for the popup UI.
   * @returns {Promise<ActiveDebugTabInfo[]>}
   */
  async getActiveDebugTabs() {
    /** @type {ActiveDebugTabInfo[]} */
    const tabs = [];
    for (const [tabId, state] of this.#tabStates) {
      if (!state.debuggerAttached) {
        continue;
      }
      let title = state.lastTitle;
      let url = state.lastUrl;
      try {
        const live = await this.#chrome.tabs.get(tabId);
        title = live.title ?? title;
        url = live.url ?? live.pendingUrl ?? url;
        state.lastTitle = title;
        state.lastUrl = url;
      } catch {
        // Tab may have just closed; keep cached info until onRemoved fires.
      }
      tabs.push({
        tabId,
        targetId: formatTargetId(tabId),
        title,
        url,
        sessionCount: state.sessions.size,
        debuggerAttached: state.debuggerAttached,
      });
    }
    return tabs;
  }

  /**
   * Immediately detach `chrome.debugger` from every tab and invalidate all virtual sessions.
   * Used by the popup panic button and on Native Messaging disconnect.
   * @returns {Promise<void>}
   */
  async detachAll() {
    const entries = Array.from(this.#tabStates.entries());
    if (entries.length === 0) {
      return;
    }

    this.#tabStates.clear();
    this.#sessionToTab.clear();

    for (const [tabId, state] of entries) {
      this.#clearIdleTimer(state);
      if (state.attachPromise) {
        await state.attachPromise.catch(() => {});
      }
      if (state.detachPromise) {
        await state.detachPromise.catch(() => {});
      }
      if (state.debuggerAttached) {
        state.internalDetaching = true;
        state.debuggerAttached = false;
        try {
          await this.#chrome.debugger.detach({ tabId });
        } catch {
          // Tab or debugger may already be gone.
        } finally {
          state.internalDetaching = false;
        }
      }
      const targetId = formatTargetId(tabId);
      for (const sessionId of state.sessions) {
        this.#sendEvent({
          method: "Target.detachedFromTarget",
          params: { sessionId, targetId },
        });
      }
    }

    this.#onStateChange();
  }

  /**
   * Handle a single CDP JSON-RPC request from Ollie Desktop and return its response.
   * @param {Record<string, unknown>} rawRequest
   * @returns {Promise<CdpResponse | null>}
   */
  async handleMessage(rawRequest) {
    const id = rawRequest["id"];
    const method = rawRequest["method"];
    if (typeof id !== "number" || typeof method !== "string") {
      return null;
    }

    const params =
      typeof rawRequest["params"] === "object" &&
      rawRequest["params"] !== null &&
      !Array.isArray(rawRequest["params"])
        ? /** @type {Record<string, unknown>} */ (rawRequest["params"])
        : {};
    const sessionId =
      typeof rawRequest["sessionId"] === "string" &&
      rawRequest["sessionId"].length > 0
        ? rawRequest["sessionId"]
        : undefined;

    try {
      const result = sessionId
        ? await this.#handleSessionCommand(sessionId, method, params)
        : await this.#handleBrowserCommand(method, params);
      /** @type {CdpResponse} */
      const response = { id, result: result ?? {} };
      if (sessionId) {
        response.sessionId = sessionId;
      }
      return response;
    } catch (err) {
      /** @type {CdpResponse} */
      const response = { id, error: normalizeError(err) };
      if (sessionId) {
        response.sessionId = sessionId;
      }
      return response;
    }
  }

  /**
   * Dispatch browser-level CDP commands (no `sessionId`).
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async #handleBrowserCommand(method, params) {
    switch (method) {
      case "Target.getTargets":
        return this.#targetGetTargets();
      case "Target.createTarget":
        return this.#targetCreateTarget(params);
      case "Target.activateTarget":
        return this.#targetActivateTarget(params);
      case "Target.closeTarget":
        return this.#targetCloseTarget(params);
      case "Target.attachToTarget":
        return this.#targetAttachToTarget(params);
      case "Target.detachFromTarget":
        return this.#targetDetachFromTarget(params);
      case "Browser.getVersion":
        return {
          protocolVersion: CDP_PROTOCOL_VERSION,
          product: "Ollie-Chrome-Extension",
          userAgent:
            typeof navigator !== "undefined" ? navigator.userAgent : "Chrome",
        };
      default:
        throw new CdpRouterError(
          -32601,
          `Unsupported browser-level CDP method: ${method}`,
        );
    }
  }

  /** @returns {Promise<Record<string, unknown>>} */
  async #targetGetTargets() {
    const tabs = await this.#chrome.tabs.query({});
    /** @type {Record<string, unknown>[]} */
    const targetInfos = [];

    for (const tab of tabs) {
      if (typeof tab.id !== "number") {
        continue;
      }
      const url = tab.url ?? tab.pendingUrl ?? "";
      if (isHiddenTargetUrl(url)) {
        continue;
      }
      const state = this.#tabStates.get(tab.id);
      targetInfos.push({
        targetId: formatTargetId(tab.id),
        type: "page",
        title: tab.title ?? "",
        url,
        attached: Boolean(state && state.sessions.size > 0),
      });
    }

    return { targetInfos };
  }

  /**
   * @param {Record<string, unknown>} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async #targetCreateTarget(params) {
    const rawUrl = typeof params["url"] === "string" ? params["url"].trim() : "";
    const safeUrl = rawUrl.length > 0 ? rawUrl : "about:blank";
    if (isRestrictedDebugUrl(safeUrl)) {
      throw new CdpRouterError(
        -32602,
        `Cannot create target for restricted URL: ${safeUrl}`,
      );
    }

    const tab = await this.#chrome.tabs.create({
      url: safeUrl,
      active: false,
    });
    if (typeof tab.id !== "number") {
      throw new CdpRouterError(-32000, "Chrome did not return a tab ID");
    }

    if (this.#groupNewTabs) {
      await this.#groupTabIntoOllie(tab.id, tab.windowId);
    }

    return { targetId: formatTargetId(tab.id) };
  }

  /**
   * Place `tabId` into an existing or newly created blue `"Ollie"` tab group in `windowId`.
   * @param {number} tabId
   * @param {number | undefined} windowId
   * @returns {Promise<void>}
   */
  async #groupTabIntoOllie(tabId, windowId) {
    if (!this.#chrome.tabGroups || typeof this.#chrome.tabs.group !== "function") {
      return;
    }
    try {
      const queryInfo =
        typeof windowId === "number"
          ? { windowId, title: OLLIE_TAB_GROUP_TITLE }
          : { title: OLLIE_TAB_GROUP_TITLE };
      const existingGroups = await this.#chrome.tabGroups.query(queryInfo);
      const existing = existingGroups.find((g) => g.title === OLLIE_TAB_GROUP_TITLE);

      /** @type {number} */
      let groupId;
      if (existing) {
        groupId = await this.#chrome.tabs.group({
          groupId: existing.id,
          tabIds: [tabId],
        });
      } else {
        const groupOptions =
          typeof windowId === "number"
            ? { tabIds: [tabId], createProperties: { windowId } }
            : { tabIds: [tabId] };
        groupId = await this.#chrome.tabs.group(groupOptions);
      }

      await this.#chrome.tabGroups.update(groupId, {
        title: OLLIE_TAB_GROUP_TITLE,
        color: OLLIE_TAB_GROUP_COLOR,
        collapsed: false,
      });
    } catch {
      // Grouping is best-effort (e.g., popup windows or browsers without tabGroups).
    }
  }

  /**
   * @param {Record<string, unknown>} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async #targetActivateTarget(params) {
    const tabId = parseTargetId(params["targetId"]);
    const tab = await this.#chrome.tabs.update(tabId, { active: true });
    const windowId = tab?.windowId;
    if (
      typeof windowId === "number" &&
      this.#chrome.windows &&
      typeof this.#chrome.windows.update === "function"
    ) {
      await this.#chrome.windows.update(windowId, { focused: true });
    }
    return {};
  }

  /**
   * @param {Record<string, unknown>} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async #targetCloseTarget(params) {
    const tabId = parseTargetId(params["targetId"]);
    const state = this.#tabStates.get(tabId);
    if (state) {
      this.#clearIdleTimer(state);
      this.#tabStates.delete(tabId);
      for (const sid of state.sessions) {
        this.#sessionToTab.delete(sid);
      }
      if (state.attachPromise) {
        await state.attachPromise.catch(() => {});
      }
      if (state.detachPromise) {
        await state.detachPromise.catch(() => {});
      }
      if (state.debuggerAttached) {
        state.internalDetaching = true;
        state.debuggerAttached = false;
        try {
          await this.#chrome.debugger.detach({ tabId });
        } catch {
          // Ignore detach failure if tab is already closing.
        } finally {
          state.internalDetaching = false;
        }
      }
      const targetId = formatTargetId(tabId);
      for (const sid of state.sessions) {
        this.#sendEvent({
          method: "Target.detachedFromTarget",
          params: { sessionId: sid, targetId },
        });
      }
      this.#onStateChange();
    }

    await this.#chrome.tabs.remove(tabId);
    return { success: true };
  }

  /**
   * @param {Record<string, unknown>} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async #targetAttachToTarget(params) {
    const tabId = parseTargetId(params["targetId"]);

    /** @type {chrome.tabs.Tab} */
    let tab;
    try {
      tab = await this.#chrome.tabs.get(tabId);
    } catch {
      throw new CdpRouterError(-32000, `Tab ${tabId} not found`);
    }

    const currentUrl = tab.url ?? tab.pendingUrl ?? "";
    if (isRestrictedDebugUrl(currentUrl)) {
      throw new CdpRouterError(
        -32000,
        `Cannot attach debugger to restricted URL: ${currentUrl}`,
      );
    }

    let state = this.#tabStates.get(tabId);
    const createdState = !state;
    if (!state) {
      state = {
        tabId,
        sessions: new Set(),
        debuggerAttached: false,
        lazyPending: isNewTabUrl(currentUrl),
        idleDetached: false,
        internalDetaching: false,
        inFlightCount: 0,
        lastActivityAt: this.#now(),
        idleTimer: null,
        attachPromise: null,
        detachPromise: null,
        lazyAttachPromise: null,
        enabledDomains: new Set(),
        lastTitle: tab.title ?? "",
        lastUrl: currentUrl,
      };
      this.#tabStates.set(tabId, state);
    } else {
      state.lastTitle = tab.title ?? state.lastTitle;
      state.lastUrl = currentUrl || state.lastUrl;
    }

    const sessionId = `ext-sess-${++this.#nextSessionSeq}`;
    state.sessions.add(sessionId);
    this.#sessionToTab.set(sessionId, tabId);

    if (!state.lazyPending && !state.debuggerAttached) {
      try {
        await this.#ensureDebuggerAttached(state, {
          reenableDomains: state.idleDetached,
        });
      } catch (err) {
        state.sessions.delete(sessionId);
        this.#sessionToTab.delete(sessionId);
        if (
          this.#tabStates.get(tabId) === state &&
          (createdState || state.sessions.size === 0)
        ) {
          this.#clearIdleTimer(state);
          this.#tabStates.delete(tabId);
        }
        throw err;
      }
    } else if (state.debuggerAttached) {
      this.#touchActivity(state);
    }

    return { sessionId };
  }

  /**
   * @param {Record<string, unknown>} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async #targetDetachFromTarget(params) {
    const sessionId =
      typeof params["sessionId"] === "string" ? params["sessionId"] : undefined;

    if (!sessionId) {
      throw new CdpRouterError(-32602, "Target.detachFromTarget requires sessionId");
    }

    const tabId = this.#sessionToTab.get(sessionId);
    if (tabId === undefined) {
      return {};
    }

    this.#sessionToTab.delete(sessionId);
    const state = this.#tabStates.get(tabId);
    if (!state) {
      return {};
    }

    state.sessions.delete(sessionId);
    if (state.sessions.size > 0) {
      return {};
    }

    this.#clearIdleTimer(state);
    this.#tabStates.delete(tabId);

    let changed = false;
    if (state.attachPromise) {
      await state.attachPromise.catch(() => {});
      changed = true;
    }
    if (state.detachPromise) {
      await state.detachPromise.catch(() => {});
      changed = true;
    }
    if (state.debuggerAttached) {
      state.internalDetaching = true;
      state.debuggerAttached = false;
      try {
        await this.#chrome.debugger.detach({ tabId });
      } catch {
        // Ignore already-detached error.
      } finally {
        state.internalDetaching = false;
      }
      changed = true;
    }
    if (changed) {
      this.#onStateChange();
    }

    return {};
  }

  /**
   * Dispatch a session-level CDP command, transparently handling lazy attach from
   * `chrome://newtab/` and transparent re-attach after 15s idle auto-detach.
   *
   * @param {string} sessionId
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async #handleSessionCommand(sessionId, method, params) {
    const tabId = this.#sessionToTab.get(sessionId);
    if (tabId === undefined) {
      throw new CdpRouterError(-32000, `Unknown CDP sessionId: ${sessionId}`);
    }
    const state = this.#tabStates.get(tabId);
    if (!state) {
      this.#sessionToTab.delete(sessionId);
      throw new CdpRouterError(-32000, `Session ${sessionId} is no longer attached`);
    }

    if (method.endsWith(".enable")) {
      state.enabledDomains.add(method);
    }

    // Increment inFlightCount BEFORE awaiting any attach/navigation so idle auto-detach
    // never races with an active command or re-attach transition.
    state.inFlightCount += 1;
    try {
      while (state.lazyAttachPromise) {
        await state.lazyAttachPromise.catch(() => {});
      }
      if (this.#tabStates.get(tabId) !== state) {
        throw new CdpRouterError(
          -32000,
          `Session ${sessionId} is no longer attached`,
        );
      }

      if (state.lazyPending) {
        if (AUTO_REENABLE_DOMAINS.includes(method)) {
          return {};
        }
        if (method === "Page.navigate") {
          return await this.#navigateFromNewTabAndAttach(state, params);
        }
        // Check if the user manually navigated the new-tab page to a regular site.
        const tab = await this.#chrome.tabs.get(tabId);
        const liveUrl = tab.url ?? tab.pendingUrl ?? "";
        if (isNewTabUrl(liveUrl)) {
          throw new CdpRouterError(
            -32000,
            `Cannot execute '${method}' on chrome://newtab/ before navigating to a web page`,
          );
        }
        if (isRestrictedDebugUrl(liveUrl)) {
          throw new CdpRouterError(
            -32000,
            `Cannot attach debugger to restricted URL: ${liveUrl}`,
          );
        }
        await this.#ensureDebuggerAttached(state, { reenableDomains: true });
      } else if (!state.debuggerAttached) {
        // Idle auto-detached (or waiting on attach): check whether tab is currently on newtab.
        if (method === "Page.navigate") {
          try {
            const tab = await this.#chrome.tabs.get(tabId);
            const liveUrl = tab.url ?? tab.pendingUrl ?? "";
            if (isNewTabUrl(liveUrl)) {
              return await this.#navigateFromNewTabAndAttach(state, params);
            }
          } catch {
            throw new CdpRouterError(-32000, `Tab ${tabId} not found`);
          }
        }
        await this.#ensureDebuggerAttached(state, { reenableDomains: true });
      }

      if (this.#tabStates.get(tabId) !== state || !state.debuggerAttached) {
        throw new CdpRouterError(
          -32000,
          `Session ${sessionId} is no longer attached`,
        );
      }

      this.#touchActivity(state);
      const result = await this.#chrome.debugger.sendCommand(
        { tabId },
        method,
        params,
      );
      return result ?? {};
    } finally {
      state.inFlightCount = Math.max(0, state.inFlightCount - 1);
      if (this.#tabStates.get(tabId) === state && state.debuggerAttached) {
        this.#touchActivity(state);
      }
    }
  }

  /**
   * Leave `chrome://newtab/` via `chrome.tabs.update` before attaching `chrome.debugger`.
   * Serialized via `state.lazyAttachPromise` so concurrent commands never race the
   * `lazyPending` transition, and restores `lazyPending = true` cleanly if attach fails
   * while the tab is still on a New Tab page.
   *
   * @param {TabAttachmentState} state
   * @param {Record<string, unknown>} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async #navigateFromNewTabAndAttach(state, params) {
    const rawUrl = typeof params["url"] === "string" ? params["url"].trim() : "";
    if (!rawUrl) {
      throw new CdpRouterError(-32602, "Page.navigate requires a non-empty url");
    }
    if (isRestrictedDebugUrl(rawUrl)) {
      throw new CdpRouterError(
        -32602,
        `Cannot navigate to restricted URL: ${rawUrl}`,
      );
    }

    const doNavigateAndAttach = async () => {
      const updated = await this.#chrome.tabs.update(state.tabId, { url: rawUrl });
      const immediateUrl = updated?.url ?? "";
      if (!immediateUrl || isNewTabUrl(immediateUrl)) {
        await this.#waitForTabToLeaveNewTab(state.tabId, NEW_TAB_WAIT_TIMEOUT_MS);
      }

      if (this.#tabStates.get(state.tabId) !== state) {
        throw new CdpRouterError(
          -32000,
          `Tab ${state.tabId} was detached while navigating from new tab`,
        );
      }

      state.lastUrl = rawUrl;

      // Retry briefly in case Chrome is still transitioning the renderer off chrome://newtab/.
      /** @type {unknown} */
      let lastError = null;
      for (let attempt = 0; attempt < NEW_TAB_ATTACH_RETRIES; attempt += 1) {
        if (this.#tabStates.get(state.tabId) !== state) {
          throw new CdpRouterError(
            -32000,
            `Tab ${state.tabId} was detached while attaching debugger`,
          );
        }
        try {
          await this.#ensureDebuggerAttached(state, { reenableDomains: true });
          lastError = null;
          break;
        } catch (err) {
          lastError = err;
          const msg = err instanceof Error ? err.message : String(err);
          const transientChromeUrl =
            /chrome:\/\//i.test(msg) || /cannot access/i.test(msg);
          if (!transientChromeUrl || attempt === NEW_TAB_ATTACH_RETRIES - 1) {
            break;
          }
          await sleep(NEW_TAB_ATTACH_RETRY_DELAY_MS);
        }
      }

      if (lastError) {
        // Restore lazyPending cleanly if the tab is still sitting on chrome://newtab/.
        try {
          const liveTab = await this.#chrome.tabs.get(state.tabId);
          const liveUrl = liveTab.url ?? liveTab.pendingUrl ?? "";
          if (isNewTabUrl(liveUrl)) {
            state.lazyPending = true;
          }
        } catch {
          // Tab closed or unavailable.
        }
        throw lastError;
      }
    };

    const promise = doNavigateAndAttach();
    state.lazyAttachPromise = promise;
    try {
      await promise;
    } finally {
      if (state.lazyAttachPromise === promise) {
        state.lazyAttachPromise = null;
      }
    }

    return { frameId: "main" };
  }

  /**
   * Wait until `chrome.tabs.onUpdated` reports a non-newtab URL or timeout elapses.
   * @param {number} tabId
   * @param {number} timeoutMs
   * @returns {Promise<void>}
   */
  #waitForTabToLeaveNewTab(tabId, timeoutMs) {
    const onUpdated = this.#chrome.tabs.onUpdated;
    if (!onUpdated || typeof onUpdated.addListener !== "function") {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      let settled = false;
      /** @type {ReturnType<typeof setTimeout>} */
      const timer = setTimeout(() => {
        finish();
      }, timeoutMs);

      /**
       * @param {number} updatedTabId
       * @param {chrome.tabs.ChangeInfo} changeInfo
       * @param {chrome.tabs.Tab} tab
       */
      const listener = (updatedTabId, changeInfo, tab) => {
        if (updatedTabId !== tabId) {
          return;
        }
        const candidateUrl = changeInfo.url ?? tab.url ?? "";
        if (
          (candidateUrl && !isNewTabUrl(candidateUrl)) ||
          changeInfo.status === "complete"
        ) {
          finish();
        }
      };

      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        onUpdated.removeListener(listener);
        resolve();
      };

      onUpdated.addListener(listener);
    });
  }

  /**
   * Attach `chrome.debugger` to `state.tabId` (serialized across concurrent callers)
   * and optionally re-enable core CDP domains after transparent re-attach.
   *
   * @param {TabAttachmentState} state
   * @param {{ reenableDomains: boolean }} options
   * @returns {Promise<void>}
   */
  async #ensureDebuggerAttached(state, options) {
    while (state.detachPromise) {
      await state.detachPromise.catch(() => {});
    }
    if (this.#tabStates.get(state.tabId) !== state) {
      throw new CdpRouterError(
        -32000,
        `Tab ${state.tabId} is no longer attached`,
      );
    }
    if (state.debuggerAttached) {
      this.#touchActivity(state);
      return;
    }
    if (state.attachPromise) {
      await state.attachPromise;
      return;
    }

    const doAttach = async () => {
      while (state.detachPromise) {
        await state.detachPromise.catch(() => {});
      }
      if (this.#tabStates.get(state.tabId) !== state) {
        throw new CdpRouterError(
          -32000,
          `Tab ${state.tabId} was detached before debugger attach started`,
        );
      }

      const tab = await this.#chrome.tabs.get(state.tabId);
      if (this.#tabStates.get(state.tabId) !== state) {
        throw new CdpRouterError(
          -32000,
          `Tab ${state.tabId} was detached before debugger attach started`,
        );
      }
      const currentUrl = tab.url ?? tab.pendingUrl ?? "";
      if (isRestrictedDebugUrl(currentUrl)) {
        throw new CdpRouterError(
          -32000,
          `Cannot attach debugger to restricted URL: ${currentUrl}`,
        );
      }
      state.lastTitle = tab.title ?? state.lastTitle;
      state.lastUrl = currentUrl || state.lastUrl;

      await this.#chrome.debugger.attach(
        { tabId: state.tabId },
        CDP_PROTOCOL_VERSION,
      );

      // If detachAll / Target.detachFromTarget / tab removal evicted `state` while
      // `chrome.debugger.attach` was in flight, immediately detach and abort.
      if (this.#tabStates.get(state.tabId) !== state) {
        state.internalDetaching = true;
        state.debuggerAttached = false;
        try {
          await this.#chrome.debugger.detach({ tabId: state.tabId });
        } catch {
          // Tab or debugger may already be gone.
        } finally {
          state.internalDetaching = false;
        }
        throw new CdpRouterError(
          -32000,
          `Tab ${state.tabId} was detached while debugger attach was in progress`,
        );
      }

      this.#clearIdleTimer(state);
      state.debuggerAttached = true;
      state.idleDetached = false;
      state.lazyPending = false;
      this.#onStateChange();

      if (options.reenableDomains) {
        const domains = new Set([
          ...AUTO_REENABLE_DOMAINS,
          ...state.enabledDomains,
        ]);
        for (const domainMethod of domains) {
          if (this.#tabStates.get(state.tabId) !== state || !state.debuggerAttached) {
            break;
          }
          try {
            await this.#chrome.debugger.sendCommand(
              { tabId: state.tabId },
              domainMethod,
              {},
            );
          } catch {
            // Non-fatal: individual domain enable may not apply on transitional frames.
          }
        }
      }

      // Defer idle timer arming until after domain re-enable finishes.
      if (this.#tabStates.get(state.tabId) === state && state.debuggerAttached) {
        this.#touchActivity(state);
      }
    };

    const promise = doAttach();
    state.attachPromise = promise;
    try {
      await promise;
    } finally {
      if (state.attachPromise === promise) {
        state.attachPromise = null;
      }
    }
  }

  /**
   * Record activity on `state` and reschedule its idle auto-detach timer.
   * @param {TabAttachmentState} state
   */
  #touchActivity(state) {
    state.lastActivityAt = this.#now();
    this.#clearIdleTimer(state);

    if (this.#idleTimeoutMs <= 0 || !state.debuggerAttached) {
      return;
    }

    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      void this.#maybeIdleDetach(state);
    }, this.#idleTimeoutMs);
  }

  /** @param {TabAttachmentState} state */
  #clearIdleTimer(state) {
    if (state.idleTimer !== null) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }

  /**
   * Automatically detach `chrome.debugger` after idle timeout while keeping virtual
   * sessions alive so multi-turn agent sessions seamlessly re-attach on the next command.
   * @param {TabAttachmentState} state
   * @returns {Promise<void>}
   */
  async #maybeIdleDetach(state) {
    if (
      this.#tabStates.get(state.tabId) !== state ||
      !state.debuggerAttached ||
      state.detachPromise
    ) {
      return;
    }
    if (state.inFlightCount > 0) {
      this.#touchActivity(state);
      return;
    }
    const elapsed = this.#now() - state.lastActivityAt;
    if (elapsed < this.#idleTimeoutMs) {
      const remaining = Math.max(1, this.#idleTimeoutMs - elapsed);
      state.idleTimer = setTimeout(() => {
        state.idleTimer = null;
        void this.#maybeIdleDetach(state);
      }, remaining);
      return;
    }

    const doDetach = async () => {
      state.internalDetaching = true;
      state.debuggerAttached = false;
      state.idleDetached = true;
      try {
        await this.#chrome.debugger.detach({ tabId: state.tabId });
      } catch {
        // Tab may already be detached or closed.
      } finally {
        state.internalDetaching = false;
      }
      if (this.#tabStates.get(state.tabId) === state) {
        this.#onStateChange();
      }
    };

    const promise = doDetach();
    state.detachPromise = promise;
    try {
      await promise;
    } finally {
      if (state.detachPromise === promise) {
        state.detachPromise = null;
      }
    }
  }

  /**
   * Forward Chrome debugger events to all virtual sessions bound to `source.tabId`.
   * @param {chrome.Debuggee} source
   * @param {string} method
   * @param {Record<string, unknown> | undefined} params
   */
  #handleDebuggerEvent(source, method, params) {
    if (typeof source.tabId !== "number") {
      return;
    }
    const state = this.#tabStates.get(source.tabId);
    if (!state || state.sessions.size === 0) {
      return;
    }
    const safeParams = params ?? {};
    for (const sessionId of state.sessions) {
      this.#sendEvent({
        method,
        params: safeParams,
        sessionId,
      });
    }
  }

  /**
   * Handle external debugger detach (e.g., user clicked Cancel in Chrome's infobar).
   * @param {chrome.Debuggee} source
   * @param {string} _reason
   */
  #handleDebuggerDetach(source, _reason) {
    if (typeof source.tabId !== "number") {
      return;
    }
    const state = this.#tabStates.get(source.tabId);
    if (!state || state.internalDetaching) {
      return;
    }
    this.#evictTabAndEmitDetached(source.tabId, state);
  }

  /**
   * Handle tab closure by cleaning up all sessions on `tabId`.
   * @param {number} tabId
   */
  #handleTabRemoved(tabId) {
    const state = this.#tabStates.get(tabId);
    if (!state) {
      return;
    }
    this.#evictTabAndEmitDetached(tabId, state);
  }

  /**
   * @param {number} tabId
   * @param {TabAttachmentState} state
   */
  #evictTabAndEmitDetached(tabId, state) {
    this.#clearIdleTimer(state);
    this.#tabStates.delete(tabId);
    const targetId = formatTargetId(tabId);
    for (const sessionId of state.sessions) {
      this.#sessionToTab.delete(sessionId);
      this.#sendEvent({
        method: "Target.detachedFromTarget",
        params: { sessionId, targetId },
      });
    }
    this.#onStateChange();
  }
}
