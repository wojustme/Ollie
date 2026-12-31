import assert from "node:assert/strict";
import test from "node:test";
import { copyPromisedText } from "./clipboard.ts";

test("asynchronous exports start clipboard writes synchronously and await their complete text", async () => {
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const originalItem = globalThis.ClipboardItem;
  let release, calls = 0, copied;
  const text = new Promise((resolve) => { release = resolve; });
  globalThis.ClipboardItem = class { constructor(data) { this.data = data; } };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    clipboard: { write: async ([item]) => {
      calls++;
      copied = await (await item.data["text/plain"]).text();
    } },
  } });
  try {
    const pending = copyPromisedText(text);
    assert.equal(calls, 1, "write must start before awaiting IPC data");
    assert.equal(copied, undefined);
    release("complete sanitized export");
    await pending;
    assert.equal(copied, "complete sanitized export");
  } finally {
    if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    else delete globalThis.navigator;
    if (originalItem) globalThis.ClipboardItem = originalItem;
    else delete globalThis.ClipboardItem;
  }
});
