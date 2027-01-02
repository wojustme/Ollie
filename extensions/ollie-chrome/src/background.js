// @ts-check

import {
  ChunkReassembler,
  HEARTBEAT_INTERVAL_MS,
  NATIVE_HOST_NAME,
  createCdpMessage,
  createConfigMessage,
  createHelloMessage,
  createPingMessage,
  createPongMessage,
  encodeWireMessages,
} from "./protocol.js";
import { CdpRouter } from "./cdp-router.js";

const RECONNECT_ALARM_NAME = "ollie_bridge_reconnect";
const RECONNECT_ALARM_PERIOD_MINUTES = 0.5;
const HEARTBEAT_STALE_MS = HEARTBEAT_INTERVAL_MS * 3 + 5_000;

const STORAGE_KEY_ENABLED = "ollie_bridge_enabled";
const STORAGE_KEY_GROUP_TABS = "ollie_bridge_group_new_tabs";
const STORAGE_KEY_LOCALE = "ollie_bridge_locale";
const STORAGE_KEY_PEER_ID = "ollie_bridge_peer_id";

const BADGE_COLOR_STANDBY = "#2e7d32";
const BADGE_COLOR_LIVE = "#1d4ed8";
const BADGE_TEXT_COLOR = "#ffffff";

/**
 * @typedef {"disabled" | "disconnected" | "connecting" | "connected" | "desktop_offline"} ConnectionStatus
 */

/**
 * @typedef {{
 *   status: ConnectionStatus;
 *   enabled: boolean;
 *   groupNewTabs: boolean;
 *   locale: string;
 *   desktopVersion: string | null;
 *   desktopPid: number | null;
 *   extensionId: string;
 *   extensionVersion: string;
 *   lastError: string | null;
 *   attachedTabCount: number;
 *   sessionCount: number;
 *   attachedTabs: import("./cdp-router.js").ActiveDebugTabInfo[];
 * }} BridgePublicState
 */

/** @type {chrome.runtime.Port | null} */
let nativePort = null;

/** @type {Promise<void> | null} */
let connectPromise = null;

/** @type {ReturnType<typeof setInterval> | null} */
let heartbeatTimer = null;

/** @type {number} */
let lastInboundAt = 0;

/** @type {ConnectionStatus} */
let connectionStatus = "disconnected";

/** @type {string | null} */
let desktopVersion = null;

/** @type {number | null} */
let desktopPid = null;

/** @type {string | null} */
let lastError = null;

/** @type {boolean} */
let bridgeEnabled = true;

/** @type {boolean} */
let groupNewTabs = true;

/** @type {string} */
let activeLocale = detectDefaultLocale();

/** @type {string} */
let bridgePeerId = "";

/** @type {boolean} */
let settingsLoaded = false;

/** @type {boolean} */
let closingForDesktopOffline = false;

const reassembler = new ChunkReassembler();

const router = new CdpRouter({
  sendEvent(event) {
    sendWireMessage(createCdpMessage(event));
  },
  onStateChange() {
    void updateBadge();
    void broadcastState();
  },
  groupNewTabs,
});
router.registerChromeListeners();

/** @returns {string} */
function detectDefaultLocale() {
  try {
    const lang = chrome.i18n.getUILanguage();
    if (lang && lang.toLowerCase().startsWith("zh")) {
      return "zh-CN";
    }
  } catch {
    // Fallback to English.
  }
  return "en-US";
}

/** @returns {Promise<void>} */
async function ensureSettingsLoaded() {
  if (settingsLoaded) {
    return;
  }
  const stored = await chrome.storage.local.get({
    [STORAGE_KEY_ENABLED]: true,
    [STORAGE_KEY_GROUP_TABS]: true,
    [STORAGE_KEY_LOCALE]: activeLocale,
    [STORAGE_KEY_PEER_ID]: "",
  });

  bridgeEnabled = stored[STORAGE_KEY_ENABLED] !== false;
  groupNewTabs = stored[STORAGE_KEY_GROUP_TABS] !== false;
  if (
    typeof stored[STORAGE_KEY_LOCALE] === "string" &&
    stored[STORAGE_KEY_LOCALE].length > 0
  ) {
    activeLocale = stored[STORAGE_KEY_LOCALE];
  }
  if (
    typeof stored[STORAGE_KEY_PEER_ID] === "string" &&
    stored[STORAGE_KEY_PEER_ID].length > 0
  ) {
    bridgePeerId = stored[STORAGE_KEY_PEER_ID];
  } else {
    bridgePeerId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `peer_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    void chrome.storage.local.set({ [STORAGE_KEY_PEER_ID]: bridgePeerId });
  }
  router.setGroupNewTabs(groupNewTabs);
  if (!bridgeEnabled) {
    connectionStatus = "disabled";
  }
  settingsLoaded = true;
}

/** @returns {Promise<void>} */
async function ensureReconnectAlarm() {
  try {
    const existing = await chrome.alarms.get(RECONNECT_ALARM_NAME);
    if (!existing) {
      await chrome.alarms.create(RECONNECT_ALARM_NAME, {
        periodInMinutes: RECONNECT_ALARM_PERIOD_MINUTES,
      });
    }
  } catch {
    // Best-effort alarm scheduling.
  }
}

/** @returns {Promise<void>} */
async function updateBadge() {
  try {
    if (connectionStatus === "connected") {
      const attached = router.getAttachedTabCount();
      if (attached > 0) {
        await chrome.action.setBadgeText({ text: "LIVE" });
        await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR_LIVE });
      } else {
        await chrome.action.setBadgeText({ text: "ON" });
        await chrome.action.setBadgeBackgroundColor({
          color: BADGE_COLOR_STANDBY,
        });
      }
      if (typeof chrome.action.setBadgeTextColor === "function") {
        await chrome.action.setBadgeTextColor({ color: BADGE_TEXT_COLOR });
      }
    } else {
      await chrome.action.setBadgeText({ text: "" });
    }
  } catch {
    // Ignore action API errors during worker teardown.
  }
}

/** @returns {Promise<BridgePublicState>} */
async function buildPublicState() {
  await ensureSettingsLoaded();
  const manifest = chrome.runtime.getManifest();
  const attachedTabs = await router.getActiveDebugTabs();
  return {
    status: connectionStatus,
    enabled: bridgeEnabled,
    groupNewTabs,
    locale: activeLocale,
    desktopVersion,
    desktopPid,
    extensionId: chrome.runtime.id,
    extensionVersion: manifest.version,
    lastError,
    attachedTabCount: router.getAttachedTabCount(),
    sessionCount: router.getSessionCount(),
    attachedTabs,
  };
}

/** @returns {Promise<void>} */
async function broadcastState() {
  try {
    const state = await buildPublicState();
    await chrome.runtime.sendMessage({
      type: "bridge:stateChanged",
      state,
    });
  } catch {
    // Popup is not open; ignore missing receiver error.
  }
}

/**
 * Send one logical wire message over the active native port (auto-chunked > 512 KiB),
 * reporting whether any frames were already written before a failure occurred.
 * @param {import("./protocol.js").WireMessage} message
 * @returns {{ ok: boolean; partial: boolean; error: string | null }}
 */
function sendWireMessageDetailed(message) {
  if (!nativePort) {
    return { ok: false, partial: false, error: "Native port is not connected" };
  }
  let sentFrames = 0;
  try {
    const frames = encodeWireMessages(message);
    for (const frame of frames) {
      nativePort.postMessage(frame);
      sentFrames += 1;
    }
    return { ok: true, partial: false, error: null };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    lastError = errMsg;
    return { ok: false, partial: sentFrames > 0, error: errMsg };
  }
}

/**
 * Send one logical wire message over the active native port (auto-chunked > 512 KiB).
 * @param {import("./protocol.js").WireMessage} message
 * @returns {boolean}
 */
function sendWireMessage(message) {
  return sendWireMessageDetailed(message).ok;
}

function stopHeartbeat() {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeat() {
  stopHeartbeat();
  lastInboundAt = Date.now();
  heartbeatTimer = setInterval(() => {
    if (!nativePort || connectionStatus !== "connected") {
      stopHeartbeat();
      return;
    }
    if (Date.now() - lastInboundAt > HEARTBEAT_STALE_MS) {
      void disconnectNative({ nextStatus: "disconnected", error: "Heartbeat timeout" });
      return;
    }
    sendWireMessage(createPingMessage());
  }, HEARTBEAT_INTERVAL_MS);
}

/**
 * Disconnect the native messaging port and detach any active debuggers.
 * @param {{ nextStatus: ConnectionStatus; error?: string | null; offlineClose?: boolean }} options
 * @returns {Promise<void>}
 */
async function disconnectNative(options) {
  stopHeartbeat();
  reassembler.clear();
  desktopVersion = null;
  desktopPid = null;
  lastError = options.error ?? null;
  connectionStatus = options.nextStatus;

  const port = nativePort;
  nativePort = null;
  if (port) {
    closingForDesktopOffline = Boolean(options.offlineClose);
    try {
      port.disconnect();
    } catch {
      // Ignore already disconnected port.
    } finally {
      closingForDesktopOffline = false;
    }
  }

  await router.detachAll();
  await updateBadge();
  await broadcastState();
}

/**
 * Connect to Ollie Desktop via Native Messaging if bridge is enabled and idle.
 * Serialized via an in-flight `connectPromise` so concurrent cold-start triggers
 * (`onStartup`, `onInstalled`, `onAlarm`, `popup:getState`, top-level) never
 * spawn duplicate Native Messaging hosts or leak ports.
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<void>}
 */
async function connectNative(options = {}) {
  if (connectPromise) {
    if (!options.force) {
      return connectPromise;
    }
    await connectPromise.catch(() => {});
  }

  const promise = connectNativeInner(options);
  connectPromise = promise;
  try {
    await promise;
  } finally {
    if (connectPromise === promise) {
      connectPromise = null;
    }
  }
}

/**
 * @param {{ force?: boolean }} options
 * @returns {Promise<void>}
 */
async function connectNativeInner(options) {
  await ensureSettingsLoaded();
  if (!bridgeEnabled) {
    connectionStatus = "disabled";
    await updateBadge();
    return;
  }

  if (nativePort && !options.force) {
    return;
  }
  if (nativePort && options.force) {
    await disconnectNative({ nextStatus: "disconnected", error: null });
  }

  connectionStatus = "connecting";
  lastError = null;
  reassembler.clear();
  await updateBadge();
  await broadcastState();

  // Re-check in case settings were disabled while awaiting badge/state broadcast.
  if (!bridgeEnabled) {
    connectionStatus = "disabled";
    await updateBadge();
    return;
  }

  /** @type {chrome.runtime.Port} */
  let port;
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  } catch (err) {
    connectionStatus = "disconnected";
    lastError = err instanceof Error ? err.message : String(err);
    await updateBadge();
    await broadcastState();
    return;
  }

  nativePort = port;
  lastInboundAt = Date.now();

  port.onMessage.addListener((rawMessage) => {
    if (nativePort !== port) {
      return;
    }
    void handleNativeFrame(port, rawMessage);
  });

  port.onDisconnect.addListener(() => {
    const errMsg = chrome.runtime.lastError?.message ?? null;
    if (nativePort !== port) {
      return;
    }
    nativePort = null;
    stopHeartbeat();
    reassembler.clear();
    desktopVersion = null;
    desktopPid = null;

    if (closingForDesktopOffline) {
      connectionStatus = "desktop_offline";
      lastError = null;
    } else if (!bridgeEnabled) {
      connectionStatus = "disabled";
      lastError = null;
    } else {
      connectionStatus = "disconnected";
      lastError = errMsg;
    }

    void router.detachAll().finally(() => {
      void updateBadge();
      void broadcastState();
    });
  });

  const manifest = chrome.runtime.getManifest();
  sendWireMessage(
    createHelloMessage({
      extensionId: chrome.runtime.id,
      extensionVersion: manifest.version,
      peerId: bridgePeerId,
      force: Boolean(options.force),
    }),
  );
}

/**
 * Handle one raw message delivered by `port.onMessage`.
 * @param {chrome.runtime.Port} port
 * @param {unknown} rawMessage
 * @returns {Promise<void>}
 */
async function handleNativeFrame(port, rawMessage) {
  lastInboundAt = Date.now();

  /** @type {{ complete: true; message: import("./protocol.js").WireMessage } | { complete: false }} */
  let assembled;
  try {
    assembled = reassembler.push(rawMessage);
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
    return;
  }

  if (!assembled.complete || nativePort !== port) {
    return;
  }

  const msg = assembled.message;
  switch (msg.type) {
    case "welcome": {
      connectionStatus = "connected";
      desktopVersion =
        typeof msg["desktopVersion"] === "string" ? msg["desktopVersion"] : null;
      desktopPid = typeof msg["pid"] === "number" ? msg["pid"] : null;
      lastError = null;

      /** @type {Record<string, unknown>} */
      const storageUpdates = {};
      if (typeof msg["locale"] === "string" && msg["locale"].length > 0) {
        activeLocale = msg["locale"];
        storageUpdates[STORAGE_KEY_LOCALE] = activeLocale;
      }
      if (typeof msg["groupNewTabs"] === "boolean") {
        groupNewTabs = msg["groupNewTabs"];
        router.setGroupNewTabs(groupNewTabs);
        storageUpdates[STORAGE_KEY_GROUP_TABS] = groupNewTabs;
      }
      if (Object.keys(storageUpdates).length > 0) {
        await chrome.storage.local.set(storageUpdates);
      }

      startHeartbeat();
      await updateBadge();
      await broadcastState();
      break;
    }

    case "status": {
      if (msg["state"] === "desktop_offline") {
        // Desktop is not running: disconnect cleanly and wait for the 30s alarm
        // or next popup open without busy-looping.
        await disconnectNative({
          nextStatus: "desktop_offline",
          error: null,
          offlineClose: true,
        });
      }
      break;
    }

    case "ping": {
      const ts = typeof msg["ts"] === "number" ? msg["ts"] : Date.now();
      sendWireMessage(createPongMessage(ts));
      break;
    }

    case "pong": {
      // `lastInboundAt` already refreshed above.
      break;
    }

    case "config": {
      /** @type {Record<string, unknown>} */
      const updates = {};
      if (typeof msg["locale"] === "string" && msg["locale"].length > 0) {
        activeLocale = msg["locale"];
        updates[STORAGE_KEY_LOCALE] = activeLocale;
      }
      if (typeof msg["groupNewTabs"] === "boolean") {
        groupNewTabs = msg["groupNewTabs"];
        router.setGroupNewTabs(groupNewTabs);
        updates[STORAGE_KEY_GROUP_TABS] = groupNewTabs;
      }
      if (Object.keys(updates).length > 0) {
        await chrome.storage.local.set(updates);
        await broadcastState();
      }
      break;
    }

    case "cdp": {
      const payload = msg["payload"];
      if (
        typeof payload === "object" &&
        payload !== null &&
        !Array.isArray(payload)
      ) {
        const response = await router.handleMessage(
          /** @type {Record<string, unknown>} */ (payload),
        );
        if (response && nativePort === port) {
          const sendResult = sendWireMessageDetailed(createCdpMessage(response));
          if (!sendResult.ok && nativePort === port) {
            if (sendResult.partial) {
              // Partial chunk transmission corrupts reassembly; reset the port so
              // ollie-browser fails pending CDP commands fast instead of hanging 30s.
              await disconnectNative({
                nextStatus: "disconnected",
                error: sendResult.error ?? "Failed sending chunked CDP response",
              });
            } else if (typeof response.id === "number") {
              /** @type {import("./cdp-router.js").CdpResponse} */
              const compactError = {
                id: response.id,
                error: {
                  code: -32000,
                  message: `Failed sending CDP response: ${sendResult.error ?? "unknown error"}`,
                },
              };
              if (response.sessionId) {
                compactError.sessionId = response.sessionId;
              }
              const fallback = sendWireMessageDetailed(
                createCdpMessage(compactError),
              );
              if (!fallback.ok && nativePort === port) {
                await disconnectNative({
                  nextStatus: "disconnected",
                  error:
                    fallback.error ??
                    sendResult.error ??
                    "Failed sending CDP error response",
                });
              }
            }
          }
        }
      }
      break;
    }

    default:
      break;
  }
}

/**
 * Handle commands sent from the extension popup UI.
 * @param {unknown} rawMessage
 * @returns {Promise<BridgePublicState>}
 */
async function handlePopupCommand(rawMessage) {
  await ensureSettingsLoaded();
  const msg =
    typeof rawMessage === "object" && rawMessage !== null
      ? /** @type {Record<string, unknown>} */ (rawMessage)
      : {};
  const command = typeof msg["type"] === "string" ? msg["type"] : "";

  switch (command) {
    case "popup:getState": {
      if (
        bridgeEnabled &&
        !nativePort &&
        (connectionStatus === "disconnected" ||
          connectionStatus === "desktop_offline")
      ) {
        void connectNative();
      }
      return buildPublicState();
    }

    case "popup:setEnabled": {
      const nextEnabled = Boolean(msg["enabled"]);
      bridgeEnabled = nextEnabled;
      await chrome.storage.local.set({ [STORAGE_KEY_ENABLED]: bridgeEnabled });
      if (!bridgeEnabled) {
        await disconnectNative({ nextStatus: "disabled", error: null });
      } else {
        await connectNative({ force: true });
      }
      return buildPublicState();
    }

    case "popup:setGroupNewTabs": {
      groupNewTabs = Boolean(msg["groupNewTabs"]);
      router.setGroupNewTabs(groupNewTabs);
      await chrome.storage.local.set({
        [STORAGE_KEY_GROUP_TABS]: groupNewTabs,
      });
      if (nativePort && connectionStatus === "connected") {
        sendWireMessage(
          createConfigMessage({ locale: activeLocale, groupNewTabs }),
        );
      }
      await broadcastState();
      return buildPublicState();
    }

    case "popup:detachAll": {
      await router.detachAll();
      return buildPublicState();
    }

    case "popup:reconnect": {
      if (bridgeEnabled) {
        await connectNative({ force: true });
      }
      return buildPublicState();
    }

    default:
      return buildPublicState();
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void ensureReconnectAlarm();
  void connectNative();
});

chrome.runtime.onStartup.addListener(() => {
  void ensureReconnectAlarm();
  void connectNative();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== RECONNECT_ALARM_NAME) {
    return;
  }
  void (async () => {
    await ensureSettingsLoaded();
    if (bridgeEnabled && !nativePort) {
      await connectNative();
    }
  })();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (
    typeof message !== "object" ||
    message === null ||
    typeof (/** @type {Record<string, unknown>} */ (message)["type"]) !==
      "string" ||
    !(/** @type {string} */ (
      /** @type {Record<string, unknown>} */ (message)["type"]
    ).startsWith("popup:"))
  ) {
    return false;
  }

  void handlePopupCommand(message)
    .then((state) => {
      sendResponse({ ok: true, state });
    })
    .catch((err) => {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  return true;
});

// Initialize on service worker cold start.
void ensureReconnectAlarm();
void connectNative();
