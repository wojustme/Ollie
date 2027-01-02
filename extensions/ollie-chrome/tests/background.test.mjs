import assert from "node:assert/strict";
import { describe, it } from "node:test";

function createEventBus() {
  const listeners = new Set();
  return {
    addListener(fn) {
      listeners.add(fn);
    },
    removeListener(fn) {
      listeners.delete(fn);
    },
    emit(...args) {
      for (const fn of [...listeners]) {
        fn(...args);
      }
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("background.js native connect guard and CDP send failure recovery", () => {
  it("coalesces concurrent connectNative triggers and sends compact CDP error on postMessage failure", async () => {
    const storage = new Map();
    const ports = [];
    const onInstalled = createEventBus();
    const onStartup = createEventBus();
    const onAlarm = createEventBus();
    const onMessage = createEventBus();
    const onDebuggerEvent = createEventBus();
    const onDebuggerDetach = createEventBus();
    const onTabRemoved = createEventBus();
    const onTabUpdated = createEventBus();

    let failFirstBigPost = false;

    const createPort = () => {
      const port = {
        posted: [],
        disconnected: false,
        onMessage: createEventBus(),
        onDisconnect: createEventBus(),
        postMessage(frame) {
          if (
            failFirstBigPost &&
            frame?.type === "cdp" &&
            frame?.payload?.result?.big
          ) {
            failFirstBigPost = false;
            throw new Error("Message length exceeded maximum allowed size");
          }
          port.posted.push(frame);
        },
        disconnect() {
          port.disconnected = true;
        },
      };
      ports.push(port);
      return port;
    };

    // Simulate async storage delay so concurrent cold-start triggers overlap before connectNative() finishes.
    globalThis.chrome = {
      i18n: {
        getUILanguage: () => "en-US",
      },
      storage: {
        local: {
          async get(defaults) {
            await sleep(25);
            const out = { ...defaults };
            for (const [k, v] of storage.entries()) {
              out[k] = v;
            }
            return out;
          },
          async set(updates) {
            for (const [k, v] of Object.entries(updates)) {
              storage.set(k, v);
            }
          },
        },
      },
      alarms: {
        async get() {
          return null;
        },
        async create() {},
        onAlarm,
      },
      action: {
        async setBadgeText() {},
        async setBadgeBackgroundColor() {},
        async setBadgeTextColor() {},
      },
      runtime: {
        id: "test-ext-id",
        lastError: null,
        getManifest: () => ({ version: "1.0.0" }),
        connectNative: () => createPort(),
        async sendMessage() {},
        onInstalled,
        onStartup,
        onMessage,
      },
      tabs: {
        async query() {
          return [
            {
              id: 1,
              title: "Example",
              url: "https://example.com",
            },
          ];
        },
        async get(tabId) {
          return {
            id: tabId,
            title: "Example",
            url: "https://example.com",
          };
        },
        onRemoved: onTabRemoved,
        onUpdated: onTabUpdated,
      },
      debugger: {
        async attach() {},
        async detach() {},
        async sendCommand() {
          return { big: true };
        },
        onEvent: onDebuggerEvent,
        onDetach: onDebuggerDetach,
      },
    };

    // Import triggers top-level connectNative()
    await import("../src/background.js");
    // Immediately fire overlapping lifecycle triggers before storage.local.get resolves
    onInstalled.emit({});
    onStartup.emit();
    onAlarm.emit({ name: "ollie_bridge_reconnect" });

    // Wait for the coalesced connectNative() promise to settle
    await sleep(80);
    assert.equal(
      ports.length,
      1,
      `expected exactly 1 native port despite 4 concurrent cold-start triggers, got ${ports.length}`,
    );

    const port = ports[0];
    // Complete welcome handshake
    port.onMessage.emit({
      type: "welcome",
      desktopVersion: "1.8.2",
      pid: 1234,
    });
    await sleep(20);

    // Attach to tab 1
    port.onMessage.emit({
      type: "cdp",
      payload: {
        id: 10,
        method: "Target.attachToTarget",
        params: { targetId: "tab-1", flatten: true },
      },
    });
    await sleep(20);
    const attachReply = port.posted.find(
      (m) => m.type === "cdp" && m.payload?.id === 10,
    );
    assert.ok(attachReply?.payload?.result?.sessionId);
    const sid = attachReply.payload.result.sessionId;

    // Trigger postMessage failure on response for id=11 -> background.js must reply with compact CDP error
    failFirstBigPost = true;
    port.onMessage.emit({
      type: "cdp",
      payload: {
        id: 11,
        method: "Runtime.evaluate",
        sessionId: sid,
        params: { expression: "big()" },
      },
    });
    await sleep(30);

    const fallbackReply = port.posted.find(
      (m) => m.type === "cdp" && m.payload?.id === 11,
    );
    assert.ok(
      fallbackReply,
      "expected compact CDP error response to be sent when postMessage fails",
    );
    assert.equal(fallbackReply.payload.sessionId, sid);
    assert.equal(fallbackReply.payload.error.code, -32000);
    assert.match(
      fallbackReply.payload.error.message,
      /Message length exceeded/,
    );

    // Disconnect native port so background heartbeat interval & idle timers are cleaned up.
    port.onDisconnect.emit();
    await sleep(20);
  });
});
