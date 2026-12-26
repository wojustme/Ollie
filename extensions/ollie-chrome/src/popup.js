// @ts-check

/**
 * @typedef {import("./background.js").BridgePublicState} BridgePublicState
 */

/**
 * @typedef {{
 *   title: string;
 *   pillConnected: string;
 *   pillLive: string;
 *   pillConnecting: string;
 *   pillOffline: string;
 *   pillDisabled: string;
 *   pillDisconnected: string;
 *   headlineConnected: string;
 *   headlineLive: string;
 *   headlineConnecting: string;
 *   headlineOffline: string;
 *   headlineDisabled: string;
 *   headlineDisconnected: string;
 *   detailStandby: (version: string | null, pid: number | null) => string;
 *   detailLive: (count: number, pid: number | null) => string;
 *   detailConnecting: string;
 *   detailOffline: string;
 *   detailDisabled: string;
 *   detailDisconnected: string;
 *   reconnect: string;
 *   labelEnabled: string;
 *   descEnabled: string;
 *   labelGroupTabs: string;
 *   descGroupTabs: string;
 *   labelDebugTabs: string;
 *   emptyDebugTabs: string;
 *   stopAll: string;
 *   labelExtId: string;
 *   copy: string;
 *   copied: string;
 *   untitledTab: string;
 * }} PopupStrings
 */

/** @type {{ en: PopupStrings; zh: PopupStrings }} */
const STRINGS = {
  en: {
    title: "Ollie Browser Bridge",
    pillConnected: "Standby",
    pillLive: "Debugging",
    pillConnecting: "Connecting",
    pillOffline: "Desktop Offline",
    pillDisabled: "Paused",
    pillDisconnected: "Disconnected",
    headlineConnected: "Connected to Ollie Desktop",
    headlineLive: "Agent debugging active",
    headlineConnecting: "Connecting to Ollie Desktop…",
    headlineOffline: "Ollie Desktop is offline",
    headlineDisabled: "Bridge is paused",
    headlineDisconnected: "Not connected to Ollie Desktop",
    detailStandby(version, pid) {
      const parts = [];
      if (version) parts.push(`Ollie v${version}`);
      if (pid !== null) parts.push(`PID ${pid}`);
      return parts.length > 0
        ? `${parts.join(" · ")} · Ready`
        : "Connected and standing by";
    },
    detailLive(count, pid) {
      const tabLabel = count === 1 ? "1 tab attached" : `${count} tabs attached`;
      return pid !== null ? `${tabLabel} · PID ${pid}` : tabLabel;
    },
    detailConnecting: "Handshaking over Native Messaging…",
    detailOffline: "Open Ollie Desktop to connect automatically.",
    detailDisabled: "Turn on Enable Bridge to resume auto-connect.",
    detailDisconnected: "Ensure Ollie Desktop is running and try reconnecting.",
    reconnect: "Reconnect",
    labelEnabled: "Enable Bridge",
    descEnabled: "Auto-connect to Ollie Desktop via Native Messaging",
    labelGroupTabs: 'Group new tabs in "Ollie"',
    descGroupTabs: "Place agent-opened tabs in a blue tab group",
    labelDebugTabs: "Active Debugging Tabs",
    emptyDebugTabs: "Standby — no tabs being debugged.",
    stopAll: "Stop all debugging",
    labelExtId: "Extension ID",
    copy: "Copy",
    copied: "Copied",
    untitledTab: "Untitled tab",
  },
  zh: {
    title: "Ollie 浏览器桥接",
    pillConnected: "待命",
    pillLive: "调试中",
    pillConnecting: "连接中",
    pillOffline: "桌面端离线",
    pillDisabled: "已暂停",
    pillDisconnected: "未连接",
    headlineConnected: "已连接至 Ollie 桌面端",
    headlineLive: "智能体正在操作网页",
    headlineConnecting: "正在连接 Ollie 桌面端…",
    headlineOffline: "Ollie 桌面端未启动",
    headlineDisabled: "桥接已暂停",
    headlineDisconnected: "未连接至 Ollie 桌面端",
    detailStandby(version, pid) {
      const parts = [];
      if (version) parts.push(`Ollie v${version}`);
      if (pid !== null) parts.push(`PID ${pid}`);
      return parts.length > 0
        ? `${parts.join(" · ")} · 静默待命`
        : "已连接并处于待命状态";
    },
    detailLive(count, pid) {
      const tabLabel = `已挂载 ${count} 个标签页`;
      return pid !== null ? `${tabLabel} · PID ${pid}` : tabLabel;
    },
    detailConnecting: "正在通过 Native Messaging 握手…",
    detailOffline: "打开 Ollie 桌面端后将自动接入。",
    detailDisabled: "开启「启用桥接」以恢复自动连接。",
    detailDisconnected: "请确认 Ollie 桌面端已启动并重试连接。",
    reconnect: "重连",
    labelEnabled: "启用桥接",
    descEnabled: "通过 Native Messaging 自动接入 Ollie 桌面端",
    labelGroupTabs: "新标签页归入 Ollie 标签组",
    descGroupTabs: "自动将智能体新建的标签页归入蓝色标签组",
    labelDebugTabs: "当前调试标签页",
    emptyDebugTabs: "待命状态 — 当前无调试标签页。",
    stopAll: "停止全部调试",
    labelExtId: "扩展 ID",
    copy: "复制",
    copied: "已复制",
    untitledTab: "未命名标签页",
  },
};

/**
 * @template {HTMLElement} T
 * @param {string} id
 * @returns {T}
 */
function requireElement(id) {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing popup element #${id}`);
  }
  return /** @type {T} */ (el);
}

const elTitle = requireElement("title");
const elVersion = requireElement("ext-version");
const elStatusPill = requireElement("status-pill");
const elStatusDot = requireElement("status-dot");
const elStatusHeadline = requireElement("status-headline");
const elStatusDetail = requireElement("status-detail");
const elReconnectBtn = /** @type {HTMLButtonElement} */ (
  requireElement("reconnect-btn")
);
const elToggleEnabled = /** @type {HTMLInputElement} */ (
  requireElement("toggle-enabled")
);
const elToggleGroupTabs = /** @type {HTMLInputElement} */ (
  requireElement("toggle-group-tabs")
);
const elLabelEnabled = requireElement("label-enabled");
const elDescEnabled = requireElement("desc-enabled");
const elLabelGroupTabs = requireElement("label-group-tabs");
const elDescGroupTabs = requireElement("desc-group-tabs");
const elLabelDebugTabs = requireElement("label-debug-tabs");
const elDebugTabCount = requireElement("debug-tab-count");
const elDebugTabList = requireElement("debug-tab-list");
const elDebugTabEmpty = requireElement("debug-tab-empty");
const elStopAllBtn = /** @type {HTMLButtonElement} */ (
  requireElement("stop-all-btn")
);
const elLabelExtId = requireElement("label-ext-id");
const elExtIdValue = requireElement("ext-id-value");
const elCopyIdBtn = /** @type {HTMLButtonElement} */ (
  requireElement("copy-id-btn")
);

/** @type {BridgePublicState | null} */
let currentState = null;

/** @type {ReturnType<typeof setTimeout> | null} */
let copyResetTimer = null;

/**
 * @param {string | undefined} locale
 * @returns {PopupStrings}
 */
function resolveStrings(locale) {
  const raw = locale || chrome.i18n.getUILanguage() || "en";
  return raw.toLowerCase().startsWith("zh") ? STRINGS.zh : STRINGS.en;
}

/**
 * Send a command message to the background service worker.
 * @param {Record<string, unknown>} payload
 * @returns {Promise<BridgePublicState | null>}
 */
async function sendCommand(payload) {
  try {
    const response = /** @type {{ ok?: boolean; state?: BridgePublicState }} */ (
      await chrome.runtime.sendMessage(payload)
    );
    if (response && response.ok && response.state) {
      return response.state;
    }
  } catch {
    // Background worker may be waking up.
  }
  return null;
}

/**
 * Render the popup UI from the latest background bridge state.
 * @param {BridgePublicState} state
 */
function render(state) {
  currentState = state;
  const t = resolveStrings(state.locale);
  document.documentElement.lang = state.locale.toLowerCase().startsWith("zh")
    ? "zh-CN"
    : "en";

  elTitle.textContent = t.title;
  elVersion.textContent = `v${state.extensionVersion}`;
  elLabelEnabled.textContent = t.labelEnabled;
  elDescEnabled.textContent = t.descEnabled;
  elLabelGroupTabs.textContent = t.labelGroupTabs;
  elDescGroupTabs.textContent = t.descGroupTabs;
  elLabelDebugTabs.textContent = t.labelDebugTabs;
  elDebugTabEmpty.textContent = t.emptyDebugTabs;
  elStopAllBtn.textContent = t.stopAll;
  elLabelExtId.textContent = t.labelExtId;
  elReconnectBtn.textContent = t.reconnect;
  if (copyResetTimer === null) {
    elCopyIdBtn.textContent = t.copy;
  }

  elToggleEnabled.checked = state.enabled;
  elToggleGroupTabs.checked = state.groupNewTabs;
  elExtIdValue.textContent = state.extensionId;
  elExtIdValue.title = state.extensionId;

  const isLive = state.status === "connected" && state.attachedTabCount > 0;

  if (isLive) {
    elStatusPill.textContent = t.pillLive;
    elStatusPill.className = "status-pill status-live";
    elStatusDot.className = "status-dot dot-live";
    elStatusHeadline.textContent = t.headlineLive;
    elStatusDetail.textContent = t.detailLive(
      state.attachedTabCount,
      state.desktopPid,
    );
    elReconnectBtn.hidden = true;
  } else if (state.status === "connected") {
    elStatusPill.textContent = t.pillConnected;
    elStatusPill.className = "status-pill status-ok";
    elStatusDot.className = "status-dot dot-ok";
    elStatusHeadline.textContent = t.headlineConnected;
    elStatusDetail.textContent = t.detailStandby(
      state.desktopVersion,
      state.desktopPid,
    );
    elReconnectBtn.hidden = true;
  } else if (state.status === "connecting") {
    elStatusPill.textContent = t.pillConnecting;
    elStatusPill.className = "status-pill status-warn";
    elStatusDot.className = "status-dot dot-warn";
    elStatusHeadline.textContent = t.headlineConnecting;
    elStatusDetail.textContent = t.detailConnecting;
    elReconnectBtn.hidden = true;
  } else if (state.status === "desktop_offline") {
    elStatusPill.textContent = t.pillOffline;
    elStatusPill.className = "status-pill status-warn";
    elStatusDot.className = "status-dot dot-warn";
    elStatusHeadline.textContent = t.headlineOffline;
    elStatusDetail.textContent = t.detailOffline;
    elReconnectBtn.hidden = !state.enabled;
  } else if (state.status === "disabled") {
    elStatusPill.textContent = t.pillDisabled;
    elStatusPill.className = "status-pill status-idle";
    elStatusDot.className = "status-dot dot-idle";
    elStatusHeadline.textContent = t.headlineDisabled;
    elStatusDetail.textContent = t.detailDisabled;
    elReconnectBtn.hidden = true;
  } else {
    elStatusPill.textContent = t.pillDisconnected;
    elStatusPill.className = "status-pill status-idle";
    elStatusDot.className = "status-dot dot-idle";
    elStatusHeadline.textContent = t.headlineDisconnected;
    elStatusDetail.textContent = state.lastError || t.detailDisconnected;
    elReconnectBtn.hidden = !state.enabled;
  }

  elDebugTabCount.textContent = String(state.attachedTabs.length);
  elDebugTabList.replaceChildren();
  for (const tab of state.attachedTabs) {
    const li = document.createElement("li");
    li.className = "tab-item";

    const titleEl = document.createElement("div");
    titleEl.className = "tab-item-title";
    titleEl.textContent = tab.title || t.untitledTab;
    titleEl.title = tab.title || t.untitledTab;

    const urlEl = document.createElement("div");
    urlEl.className = "tab-item-url";
    urlEl.textContent = tab.url || tab.targetId;
    urlEl.title = tab.url || tab.targetId;

    li.append(titleEl, urlEl);
    elDebugTabList.append(li);
  }

  elDebugTabEmpty.hidden = state.attachedTabs.length > 0;
  elStopAllBtn.disabled =
    state.attachedTabs.length === 0 && state.sessionCount === 0;
}

elToggleEnabled.addEventListener("change", () => {
  void sendCommand({
    type: "popup:setEnabled",
    enabled: elToggleEnabled.checked,
  }).then((state) => {
    if (state) render(state);
  });
});

elToggleGroupTabs.addEventListener("change", () => {
  void sendCommand({
    type: "popup:setGroupNewTabs",
    groupNewTabs: elToggleGroupTabs.checked,
  }).then((state) => {
    if (state) render(state);
  });
});

elStopAllBtn.addEventListener("click", () => {
  elStopAllBtn.disabled = true;
  void sendCommand({ type: "popup:detachAll" }).then((state) => {
    if (state) render(state);
  });
});

elReconnectBtn.addEventListener("click", () => {
  void sendCommand({ type: "popup:reconnect" }).then((state) => {
    if (state) render(state);
  });
});

elCopyIdBtn.addEventListener("click", () => {
  const id = currentState?.extensionId || chrome.runtime.id;
  if (!id) {
    return;
  }
  const t = resolveStrings(currentState?.locale);
  void navigator.clipboard
    .writeText(id)
    .then(() => {
      elCopyIdBtn.textContent = t.copied;
      if (copyResetTimer !== null) {
        clearTimeout(copyResetTimer);
      }
      copyResetTimer = setTimeout(() => {
        copyResetTimer = null;
        elCopyIdBtn.textContent = resolveStrings(currentState?.locale).copy;
      }, 1500);
    })
    .catch(() => {});
});

chrome.runtime.onMessage.addListener((message) => {
  if (
    typeof message === "object" &&
    message !== null &&
    (/** @type {Record<string, unknown>} */ (message)["type"]) ===
      "bridge:stateChanged" &&
    (/** @type {Record<string, unknown>} */ (message)["state"])
  ) {
    render(
      /** @type {BridgePublicState} */ (
        /** @type {Record<string, unknown>} */ (message)["state"]
      ),
    );
  }
});

void sendCommand({ type: "popup:getState" }).then((state) => {
  if (state) {
    render(state);
  }
});
