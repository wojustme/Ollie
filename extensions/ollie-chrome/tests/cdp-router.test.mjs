import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CdpRouter,
  formatTargetId,
  isNewTabUrl,
  isRestrictedDebugUrl,
  parseTargetId,
} from "../src/cdp-router.js";

/**
 * Create a lightweight Event emitter matching Chrome's `chrome.events.Event`.
 */
function createEventBus() {
  /** @type {Set<(...args: any[]) => void>} */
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

/**
 * Create a realistic mock of the subset of `chrome.*` APIs used by `CdpRouter`.
 */
function createMockChrome(initialTabs = []) {
  let nextTabId = 100;
  let nextGroupId = 1;

  /** @type {Map<number, any>} */
  const tabs = new Map();
  for (const t of initialTabs) {
    tabs.set(t.id, {
      windowId: 1,
      index: tabs.size,
      active: false,
      title: "",
      url: "about:blank",
      groupId: -1,
      ...t,
    });
    nextTabId = Math.max(nextTabId, t.id + 1);
  }

  /** @type {Map<number, any>} */
  const groups = new Map();
  /** @type {Set<number>} */
  const attachedTabs = new Set();

  const onDebuggerEvent = createEventBus();
  const onDebuggerDetach = createEventBus();
  const onTabRemoved = createEventBus();
  const onTabUpdated = createEventBus();

  const calls = {
    attach: [],
    detach: [],
    sendCommand: [],
    tabsCreate: [],
    tabsUpdate: [],
    tabsRemove: [],
    tabsGroup: [],
    tabGroupsUpdate: [],
    windowsUpdate: [],
  };

  let sendCommandHandler = async (_tabId, method, params) => ({
    echoMethod: method,
    echoParams: params,
  });

  const chromeApi = {
    tabs: {
      async query() {
        return Array.from(tabs.values()).map((t) => ({ ...t }));
      },
      async get(tabId) {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        return { ...tab };
      },
      async create(props) {
        calls.tabsCreate.push(props);
        const id = nextTabId++;
        const tab = {
          id,
          windowId: props.windowId ?? 1,
          index: tabs.size,
          active: props.active ?? true,
          title: "",
          url: props.url ?? "about:blank",
          groupId: -1,
        };
        tabs.set(id, tab);
        return { ...tab };
      },
      async update(tabId, props) {
        calls.tabsUpdate.push({ tabId, props });
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        if (props.active !== undefined) tab.active = props.active;
        if (props.url !== undefined) {
          tab.url = props.url;
          onTabUpdated.emit(tabId, { url: props.url, status: "complete" }, { ...tab });
        }
        return { ...tab };
      },
      async remove(tabId) {
        calls.tabsRemove.push(tabId);
        const tab = tabs.get(tabId);
        tabs.delete(tabId);
        attachedTabs.delete(tabId);
        if (tab) {
          onTabRemoved.emit(tabId, { windowId: tab.windowId, isWindowClosing: false });
        }
      },
      async group(opts) {
        calls.tabsGroup.push(opts);
        const ids = Array.isArray(opts.tabIds) ? opts.tabIds : [opts.tabIds];
        let groupId = opts.groupId;
        if (groupId === undefined) {
          groupId = nextGroupId++;
          groups.set(groupId, {
            id: groupId,
            windowId: opts.createProperties?.windowId ?? 1,
            title: "",
            color: "grey",
            collapsed: false,
          });
        }
        for (const id of ids) {
          const tab = tabs.get(id);
          if (tab) tab.groupId = groupId;
        }
        return groupId;
      },
      onRemoved: onTabRemoved,
      onUpdated: onTabUpdated,
    },
    tabGroups: {
      async query(info) {
        return Array.from(groups.values())
          .filter((g) => {
            if (info.windowId !== undefined && g.windowId !== info.windowId) return false;
            if (info.title !== undefined && g.title !== info.title) return false;
            return true;
          })
          .map((g) => ({ ...g }));
      },
      async update(groupId, props) {
        calls.tabGroupsUpdate.push({ groupId, props });
        const group = groups.get(groupId);
        if (!group) throw new Error(`No group with id: ${groupId}`);
        Object.assign(group, props);
        return { ...group };
      },
    },
    windows: {
      async update(windowId, info) {
        calls.windowsUpdate.push({ windowId, info });
        return { id: windowId, ...info };
      },
    },
    debugger: {
      async attach(target, version) {
        const tab = tabs.get(target.tabId);
        if (!tab) throw new Error(`No tab ${target.tabId}`);
        if (String(tab.url).startsWith("chrome://")) {
          throw new Error("Cannot access a chrome:// URL");
        }
        if (attachedTabs.has(target.tabId)) {
          throw new Error("Another debugger is already attached to this tab");
        }
        attachedTabs.add(target.tabId);
        calls.attach.push({ tabId: target.tabId, version });
      },
      async detach(target) {
        if (!attachedTabs.has(target.tabId)) {
          throw new Error("Debugger is not attached");
        }
        attachedTabs.delete(target.tabId);
        calls.detach.push({ tabId: target.tabId });
      },
      async sendCommand(target, method, params) {
        if (!attachedTabs.has(target.tabId)) {
          throw new Error("Debugger is not attached to the tab");
        }
        calls.sendCommand.push({ tabId: target.tabId, method, params });
        return sendCommandHandler(target.tabId, method, params);
      },
      onEvent: onDebuggerEvent,
      onDetach: onDebuggerDetach,
    },
  };

  return {
    chromeApi,
    tabs,
    groups,
    attachedTabs,
    calls,
    setSendCommandHandler(fn) {
      sendCommandHandler = fn;
    },
    emitDebuggerEvent(tabId, method, params) {
      onDebuggerEvent.emit({ tabId }, method, params);
    },
    emitExternalDetach(tabId, reason = "canceled_by_user") {
      attachedTabs.delete(tabId);
      onDebuggerDetach.emit({ tabId }, reason);
    },
    emitTabRemoved(tabId) {
      tabs.delete(tabId);
      attachedTabs.delete(tabId);
      onTabRemoved.emit(tabId, { windowId: 1, isWindowClosing: false });
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("cdp-router target helpers", () => {
  it("formats/parses targetIds and classifies URLs", () => {
    assert.equal(formatTargetId(42), "tab-42");
    assert.equal(parseTargetId("tab-42"), 42);
    assert.throws(() => parseTargetId("not-a-tab"), /Invalid targetId/);

    assert.equal(isNewTabUrl("chrome://newtab/"), true);
    assert.equal(isNewTabUrl("edge://newtab/"), true);
    assert.equal(isRestrictedDebugUrl("chrome://newtab/"), false);
    assert.equal(isRestrictedDebugUrl("chrome://settings"), true);
    assert.equal(isRestrictedDebugUrl("chrome-extension://abcdef"), true);
    assert.equal(isRestrictedDebugUrl("https://chromewebstore.google.com/detail/foo"), true);
    assert.equal(isRestrictedDebugUrl("https://github.com"), false);
  });
});

describe("CdpRouter browser & session routing", () => {
  it("lists targets via chrome.tabs without attaching debugger and skips devtools/extension pages", async () => {
    const mock = createMockChrome([
      { id: 1, title: "GitHub", url: "https://github.com" },
      { id: 2, title: "DevTools", url: "devtools://devtools/bundled/inspector.html" },
      { id: 3, title: "Ext Popup", url: "chrome-extension://ibljclceabclpfcnffhfimhpcbcddmon/src/popup.html" },
      { id: 4, title: "New Tab", url: "chrome://newtab/" },
    ]);
    const events = [];
    const router = new CdpRouter({
      chromeApi: mock.chromeApi,
      sendEvent: (e) => events.push(e),
      idleTimeoutMs: 1000,
    });

    const resp = await router.handleMessage({ id: 1, method: "Target.getTargets" });
    assert.equal(resp.error, undefined);
    assert.equal(mock.calls.attach.length, 0);
    assert.deepEqual(resp.result.targetInfos, [
      { targetId: "tab-1", type: "page", title: "GitHub", url: "https://github.com", attached: false },
      { targetId: "tab-4", type: "page", title: "New Tab", url: "chrome://newtab/", attached: false },
    ]);
    router.dispose();
  });

  it("creates tabs in a reusable blue 'Ollie' tab group when groupNewTabs is enabled", async () => {
    const mock = createMockChrome();
    const router = new CdpRouter({
      chromeApi: mock.chromeApi,
      sendEvent: () => {},
      groupNewTabs: true,
    });

    const r1 = await router.handleMessage({
      id: 1,
      method: "Target.createTarget",
      params: { url: "https://example.com" },
    });
    assert.equal(r1.error, undefined);
    assert.equal(r1.result.targetId, "tab-100");
    assert.equal(mock.calls.tabsCreate[0].active, false);
    assert.equal(mock.groups.size, 1);
    const group = mock.groups.get(1);
    assert.equal(group.title, "Ollie");
    assert.equal(group.color, "blue");
    assert.equal(group.collapsed, false);

    // Second tab in same window reuses the existing Ollie group.
    const r2 = await router.handleMessage({
      id: 2,
      method: "Target.createTarget",
      params: { url: "about:blank" },
    });
    assert.equal(r2.result.targetId, "tab-101");
    assert.equal(mock.groups.size, 1);
    assert.equal(mock.tabs.get(101).groupId, 1);

    // Disabling groupNewTabs skips grouping.
    router.setGroupNewTabs(false);
    const r3 = await router.handleMessage({
      id: 3,
      method: "Target.createTarget",
      params: { url: "https://example.org" },
    });
    assert.equal(r3.result.targetId, "tab-102");
    assert.equal(mock.tabs.get(102).groupId, -1);

    // Activate & close target
    const act = await router.handleMessage({
      id: 4,
      method: "Target.activateTarget",
      params: { targetId: "tab-100" },
    });
    assert.equal(act.error, undefined);
    assert.equal(mock.tabs.get(100).active, true);
    assert.deepEqual(mock.calls.windowsUpdate[0], { windowId: 1, info: { focused: true } });

    const closed = await router.handleMessage({
      id: 5,
      method: "Target.closeTarget",
      params: { targetId: "tab-100" },
    });
    assert.equal(closed.result.success, true);
    assert.equal(mock.tabs.has(100), false);
    router.dispose();
  });

  it("ref-counts multiple virtual sessions per tab and fans out debugger events", async () => {
    const mock = createMockChrome([
      { id: 10, title: "Docs", url: "https://docs.example.com" },
    ]);
    const events = [];
    const router = new CdpRouter({
      chromeApi: mock.chromeApi,
      sendEvent: (e) => events.push(e),
      idleTimeoutMs: 5000,
    });
    router.registerChromeListeners();

    const a1 = await router.handleMessage({
      id: 1,
      method: "Target.attachToTarget",
      params: { targetId: "tab-10", flatten: true },
    });
    const a2 = await router.handleMessage({
      id: 2,
      method: "Target.attachToTarget",
      params: { targetId: "tab-10", flatten: true },
    });

    const sess1 = a1.result.sessionId;
    const sess2 = a2.result.sessionId;
    assert.notEqual(sess1, sess2);
    assert.equal(mock.calls.attach.length, 1, "should attach chrome.debugger only once");
    assert.equal(mock.calls.attach[0].version, "1.3");
    assert.equal(router.getAttachedTabCount(), 1);
    assert.equal(router.getSessionCount(), 2);

    // Debugger event fans out to both virtual sessions.
    mock.emitDebuggerEvent(10, "Runtime.consoleAPICalled", { type: "log" });
    assert.equal(events.length, 2);
    assert.deepEqual(
      events.map((e) => e.sessionId).sort(),
      [sess1, sess2].sort(),
    );

    // Detaching first session keeps chrome.debugger attached.
    await router.handleMessage({
      id: 3,
      method: "Target.detachFromTarget",
      params: { sessionId: sess1 },
    });
    assert.equal(mock.calls.detach.length, 0);
    assert.equal(router.getAttachedTabCount(), 1);

    // Detaching last session detaches chrome.debugger.
    await router.handleMessage({
      id: 4,
      method: "Target.detachFromTarget",
      params: { sessionId: sess2 },
    });
    assert.equal(mock.calls.detach.length, 1);
    assert.equal(router.getAttachedTabCount(), 0);
    assert.equal(router.getSessionCount(), 0);

    router.dispose();
  });

  it("rejects restricted URLs on attach and supports lazy attach + Page.navigate on chrome://newtab/", async () => {
    const mock = createMockChrome([
      { id: 20, title: "Settings", url: "chrome://settings" },
      { id: 21, title: "Web Store", url: "https://chromewebstore.google.com/detail/test" },
      { id: 22, title: "New Tab", url: "chrome://newtab/" },
    ]);
    const router = new CdpRouter({
      chromeApi: mock.chromeApi,
      sendEvent: () => {},
      idleTimeoutMs: 5000,
    });
    router.registerChromeListeners();

    const err1 = await router.handleMessage({
      id: 1,
      method: "Target.attachToTarget",
      params: { targetId: "tab-20", flatten: true },
    });
    assert.ok(err1.error);
    assert.match(err1.error.message, /restricted URL/i);

    const err2 = await router.handleMessage({
      id: 2,
      method: "Target.attachToTarget",
      params: { targetId: "tab-21", flatten: true },
    });
    assert.ok(err2.error);
    assert.match(err2.error.message, /restricted URL/i);

    // Attach to chrome://newtab/ succeeds lazily without calling chrome.debugger.attach yet.
    const lazyAttach = await router.handleMessage({
      id: 3,
      method: "Target.attachToTarget",
      params: { targetId: "tab-22", flatten: true },
    });
    assert.equal(lazyAttach.error, undefined);
    const sid = lazyAttach.result.sessionId;
    assert.equal(mock.calls.attach.length, 0);
    assert.equal(router.getAttachedTabCount(), 0);

    // Page.enable / Runtime.enable / Log.enable succeed lazily before navigation.
    for (const method of ["Page.enable", "Runtime.enable", "Log.enable"]) {
      const res = await router.handleMessage({ id: 4, method, sessionId: sid });
      assert.equal(res.error, undefined);
    }
    assert.equal(mock.calls.attach.length, 0);

    // Page.navigate leaves chrome://newtab/ via chrome.tabs.update, then attaches debugger & re-enables domains.
    const nav = await router.handleMessage({
      id: 5,
      method: "Page.navigate",
      params: { url: "https://github.com/ollie" },
      sessionId: sid,
    });
    assert.equal(nav.error, undefined);
    assert.equal(mock.calls.tabsUpdate.length, 1);
    assert.equal(mock.calls.tabsUpdate[0].props.url, "https://github.com/ollie");
    assert.equal(mock.calls.attach.length, 1);
    assert.equal(router.getAttachedTabCount(), 1);
    assert.deepEqual(
      mock.calls.sendCommand.map((c) => c.method),
      ["Page.enable", "Runtime.enable", "Log.enable"],
    );

    // Subsequent Runtime.evaluate goes directly through chrome.debugger.sendCommand.
    const evalRes = await router.handleMessage({
      id: 6,
      method: "Runtime.evaluate",
      params: { expression: "1 + 1" },
      sessionId: sid,
    });
    assert.equal(evalRes.error, undefined);
    assert.equal(evalRes.result.echoMethod, "Runtime.evaluate");

    router.dispose();
  });

  it("auto-detaches debugger after idle timeout and transparently re-attaches on next command", async () => {
    const mock = createMockChrome([
      { id: 30, title: "App", url: "https://app.example.com" },
    ]);
    const events = [];
    let stateChanges = 0;
    const router = new CdpRouter({
      chromeApi: mock.chromeApi,
      sendEvent: (e) => events.push(e),
      onStateChange: () => {
        stateChanges += 1;
      },
      idleTimeoutMs: 45,
    });
    router.registerChromeListeners();

    const attached = await router.handleMessage({
      id: 1,
      method: "Target.attachToTarget",
      params: { targetId: "tab-30", flatten: true },
    });
    const sid = attached.result.sessionId;
    assert.equal(router.isTabDebuggerAttached(30), true);
    assert.equal(router.getAttachedTabCount(), 1);

    // Wait past idle timeout — chrome.debugger should auto-detach while session stays alive.
    await sleep(90);
    assert.equal(router.isTabDebuggerAttached(30), false);
    assert.equal(router.getAttachedTabCount(), 0);
    assert.equal(router.getSessionCount(), 1, "virtual session must stay preserved");
    assert.equal(mock.calls.detach.length, 1);
    assert.equal(
      events.length,
      0,
      "idle auto-detach must NOT emit Target.detachedFromTarget",
    );

    // Next command transparently re-attaches debugger, re-enables Page/Runtime/Log, and executes!
    const evalRes = await router.handleMessage({
      id: 2,
      method: "Runtime.evaluate",
      params: { expression: "document.title" },
      sessionId: sid,
    });
    assert.equal(evalRes.error, undefined);
    assert.equal(evalRes.result.echoMethod, "Runtime.evaluate");
    assert.equal(mock.calls.attach.length, 2);
    assert.equal(router.isTabDebuggerAttached(30), true);
    assert.equal(router.getAttachedTabCount(), 1);
    assert.deepEqual(
      mock.calls.sendCommand.map((c) => c.method),
      ["Page.enable", "Runtime.enable", "Log.enable", "Runtime.evaluate"],
    );
    assert.ok(stateChanges >= 3);

    router.dispose();
  });

  it("handles external onDetach, tabs.onRemoved, getActiveDebugTabs, and detachAll panic button", async () => {
    const mock = createMockChrome([
      { id: 40, title: "Tab A", url: "https://a.example.com" },
      { id: 41, title: "Tab B", url: "https://b.example.com" },
      { id: 42, title: "Tab C", url: "https://c.example.com" },
    ]);
    const events = [];
    const router = new CdpRouter({
      chromeApi: mock.chromeApi,
      sendEvent: (e) => events.push(e),
      idleTimeoutMs: 5000,
    });
    router.registerChromeListeners();

    const sA = (
      await router.handleMessage({
        id: 1,
        method: "Target.attachToTarget",
        params: { targetId: "tab-40", flatten: true },
      })
    ).result.sessionId;
    const sB = (
      await router.handleMessage({
        id: 2,
        method: "Target.attachToTarget",
        params: { targetId: "tab-41", flatten: true },
      })
    ).result.sessionId;
    const sC = (
      await router.handleMessage({
        id: 3,
        method: "Target.attachToTarget",
        params: { targetId: "tab-42", flatten: true },
      })
    ).result.sessionId;

    const activeTabs = await router.getActiveDebugTabs();
    assert.equal(activeTabs.length, 3);
    assert.equal(activeTabs[0].title, "Tab A");

    // External detach (user clicks Cancel on yellow bar) on tab 40
    mock.emitExternalDetach(40, "canceled_by_user");
    assert.deepEqual(events[0], {
      method: "Target.detachedFromTarget",
      params: { sessionId: sA, targetId: "tab-40" },
    });
    const staleCmd = await router.handleMessage({
      id: 4,
      method: "Runtime.evaluate",
      sessionId: sA,
    });
    assert.ok(staleCmd.error);

    // Tab closed by user on tab 41
    mock.emitTabRemoved(41);
    assert.deepEqual(events[1], {
      method: "Target.detachedFromTarget",
      params: { sessionId: sB, targetId: "tab-41" },
    });

    // Panic button detachAll() detaches remaining tab 42
    await router.detachAll();
    assert.equal(router.getAttachedTabCount(), 0);
    assert.equal(router.getSessionCount(), 0);
    assert.deepEqual(events[2], {
      method: "Target.detachedFromTarget",
      params: { sessionId: sC, targetId: "tab-42" },
    });

    router.dispose();
  });

  it("detaches immediately if detachAll or Target.detachFromTarget races an in-flight attach", async () => {
    const mock = createMockChrome([
      { id: 50, title: "Slow Attach A", url: "https://a.example.com" },
      { id: 51, title: "Slow Attach B", url: "https://b.example.com" },
    ]);

    /** @type {Map<number, () => void>} */
    const releaseAttach = new Map();
    const origAttach = mock.chromeApi.debugger.attach;
    mock.chromeApi.debugger.attach = async (target, version) => {
      await new Promise((resolve) => {
        releaseAttach.set(target.tabId, () => resolve(undefined));
      });
      return origAttach(target, version);
    };

    const events = [];
    const router = new CdpRouter({
      chromeApi: mock.chromeApi,
      sendEvent: (e) => events.push(e),
      idleTimeoutMs: 5000,
    });
    router.registerChromeListeners();

    // Case 1: detachAll() while attach is in flight on tab 50
    const attachA = router.handleMessage({
      id: 1,
      method: "Target.attachToTarget",
      params: { targetId: "tab-50", flatten: true },
    });
    // Wait until attach is blocked inside chrome.debugger.attach
    while (!releaseAttach.has(50)) {
      await sleep(5);
    }
    const detachAllPromise = router.detachAll();
    releaseAttach.get(50)?.();

    const attachARes = await attachA;
    await detachAllPromise;
    assert.ok(attachARes.error, "attach raced by detachAll must abort");
    assert.equal(mock.attachedTabs.has(50), false, "tab 50 must be detached immediately");
    assert.equal(router.getAttachedTabCount(), 0);
    assert.equal(router.getSessionCount(), 0);

    // Case 2: Target.detachFromTarget while attach is in flight on tab 51
    const attachB = router.handleMessage({
      id: 2,
      method: "Target.attachToTarget",
      params: { targetId: "tab-51", flatten: true },
    });
    while (!releaseAttach.has(51)) {
      await sleep(5);
    }
    // Find the sessionId just registered before attach completed by targeting ext-sess-2
    const detachB = router.handleMessage({
      id: 3,
      method: "Target.detachFromTarget",
      params: { sessionId: "ext-sess-2" },
    });
    releaseAttach.get(51)?.();

    const [attachBRes, detachBRes] = await Promise.all([attachB, detachB]);
    assert.ok(attachBRes.error, "attach raced by Target.detachFromTarget must abort");
    assert.equal(detachBRes.error, undefined);
    assert.equal(mock.attachedTabs.has(51), false, "tab 51 must be detached immediately");
    assert.equal(router.getAttachedTabCount(), 0);

    router.dispose();
  });

  it("serializes idle auto-detach with concurrent re-attach without overlapping debugger calls", async () => {
    const mock = createMockChrome([
      { id: 60, title: "Idle Race", url: "https://idle.example.com" },
    ]);

    /** @type {(() => void) | null} */
    let releaseDetach = null;
    const origDetach = mock.chromeApi.debugger.detach;
    mock.chromeApi.debugger.detach = async (target) => {
      await new Promise((resolve) => {
        releaseDetach = () => resolve(undefined);
      });
      return origDetach(target);
    };

    const router = new CdpRouter({
      chromeApi: mock.chromeApi,
      sendEvent: () => {},
      idleTimeoutMs: 30,
    });
    router.registerChromeListeners();

    const attached = await router.handleMessage({
      id: 1,
      method: "Target.attachToTarget",
      params: { targetId: "tab-60", flatten: true },
    });
    const sid = attached.result.sessionId;

    // Wait until idle detach enters chrome.debugger.detach and blocks
    while (!releaseDetach) {
      await sleep(10);
    }

    // Issue a command while idle detach is STILL in-flight!
    const evalPromise = router.handleMessage({
      id: 2,
      method: "Runtime.evaluate",
      params: { expression: "42" },
      sessionId: sid,
    });
    await sleep(10);
    // Attach must NOT have started while detach is still in-flight
    assert.equal(mock.calls.attach.length, 1);

    releaseDetach();
    const evalRes = await evalPromise;
    assert.equal(evalRes.error, undefined, `unexpected error: ${JSON.stringify(evalRes.error)}`);
    assert.equal(evalRes.result.echoMethod, "Runtime.evaluate");
    assert.equal(mock.calls.attach.length, 2);
    assert.equal(router.isTabDebuggerAttached(60), true);

    router.dispose();
  });

  it("resets lazyPending cleanly if attach fails while tab remains on chrome://newtab/", async () => {
    const mock = createMockChrome([
      { id: 70, title: "New Tab", url: "chrome://newtab/" },
    ]);

    // Simulate tabs.update failing to navigate away from chrome://newtab/ on the first attempt
    let blockFirstNav = true;
    const origUpdate = mock.chromeApi.tabs.update;
    mock.chromeApi.tabs.update = async (tabId, props) => {
      if (blockFirstNav && props.url) {
        blockFirstNav = false;
        const tab = mock.tabs.get(tabId);
        // Stay on chrome://newtab/ and emit complete so wait finishes immediately
        mock.chromeApi.tabs.onUpdated.emit(
          tabId,
          { url: "chrome://newtab/", status: "complete" },
          { ...tab },
        );
        return { ...tab };
      }
      return origUpdate(tabId, props);
    };

    const router = new CdpRouter({
      chromeApi: mock.chromeApi,
      sendEvent: () => {},
      idleTimeoutMs: 5000,
    });
    router.registerChromeListeners();

    const attached = await router.handleMessage({
      id: 1,
      method: "Target.attachToTarget",
      params: { targetId: "tab-70", flatten: true },
    });
    const sid = attached.result.sessionId;

    // First Page.navigate fails because tab stayed on chrome://newtab/
    const nav1 = await router.handleMessage({
      id: 2,
      method: "Page.navigate",
      params: { url: "https://example.com" },
      sessionId: sid,
    });
    assert.ok(nav1.error, "first navigate should fail while stuck on chrome://newtab/");

    // Because lazyPending was cleanly restored, Page.enable still works lazily
    // and a second Page.navigate succeeds cleanly!
    const reEnable = await router.handleMessage({
      id: 3,
      method: "Page.enable",
      sessionId: sid,
    });
    assert.equal(reEnable.error, undefined);

    const nav2 = await router.handleMessage({
      id: 4,
      method: "Page.navigate",
      params: { url: "https://example.com" },
      sessionId: sid,
    });
    assert.equal(nav2.error, undefined);
    assert.equal(router.isTabDebuggerAttached(70), true);

    router.dispose();
  });
});
