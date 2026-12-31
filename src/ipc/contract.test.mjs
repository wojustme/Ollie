import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import fixtures from "./fixtures.json" with { type: "json" };
import manifest from "./command-manifest.json" with { type: "json" };
import { invoke, checkedResponse, engineEvent, previewTransport } from "./transport.ts";
import { ipcError, isCancelled, IpcCommandError } from "./errors.ts";
import { wireMismatch } from "./validation.ts";
import { messageFromWire } from "./wire.ts";

test("Rust serde fixtures are valid for the generated native/preview wire schemas", () => {
  for (const [key, type] of Object.entries({
    bootstrap: "BootstrapState", thread: "ThreadRecord", turn: "TurnRecord",
    control: "ComputerControlStatus", llm: "LlmConfig", approval: "ApprovalRequest",
    cancelled: "IpcError", patchUnset: "UpdateThreadInput", patchNull: "UpdateThreadInput",
  })) assert.equal(wireMismatch(type, fixtures[key]), null, type);
  for (const event of fixtures.events) assert.deepEqual(engineEvent(event), event);
  assert.equal(Object.hasOwn(fixtures.patchUnset, "activeModelId"), false);
  assert.equal(fixtures.patchNull.activeModelId, null);
  const message = messageFromWire({ threadId: "fixture", prompt: "fixture", modelId: null, agentId: null });
  assert.equal(message.modelId, null, "a patch null is not an omission");
  assert.equal(message.agentId, undefined);
  assert.deepEqual(message.attachments, []);
});

test("every generated command is actually registered and raw byte commands retain their wire mode", () => {
  const native = readFileSync(new URL("../../src-tauri/src/lib.rs", import.meta.url), "utf8");
  const registration = native.match(/tauri::generate_handler!\[([\s\S]*?)\]\)/)[1];
  const names = [...registration.matchAll(/commands::\w+::(\w+)/g)].map((m) => m[1]).sort();
  assert.deepEqual(Object.keys(manifest).sort(), names);
  assert.equal(manifest.stage_attachment_bytes.raw, true);
  assert.equal(manifest.write_terminal.raw, false);
  assert.ok(manifest.write_terminal.args.some((arg) => arg.name === "data"));
  assert.equal(manifest.search_threads.args.find((arg) => arg.name === "archived").optional, true);
});

test("structured cancellation is language-independent; legacy text cannot claim a code or retry", () => {
  assert.equal(isCancelled(fixtures.cancelled), true);
  const misleading = ipcError("not actually cancelled");
  assert.equal(misleading.code, "unknown");
  assert.equal(misleading.retryable, false);
  assert.equal(isCancelled(misleading), false);
  assert.equal(ipcError({ code: "future-code", message: "opaque", retryable: true }).code, "invalid_response");
  assert.equal(ipcError({ code: "cancelled", message: "opaque" }).code, "invalid_response");
  assert.equal(ipcError({ code: "cancelled", message: "opaque", retryable: "yes" }).code, "invalid_response");
});

test("native calls validate arguments and responses, preserve false/null, and never auto-retry", async () => {
  const previous = globalThis.window;
  const calls = [];
  let response = [];
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (...args) => {
    calls.push(args);
    if (response instanceof Error) throw response;
    if (response?.failure) throw response.failure;
    return response;
  } } };
  try {
    await invoke("search_threads", { query: "fixture", archived: false, projectId: "" });
    assert.deepEqual(calls[0][1], { query: "fixture", archived: false, projectId: "" });
    response = structuredClone(fixtures.thread);
    await invoke("update_thread", { input: fixtures.patchNull });
    assert.equal(calls.at(-1)[1].input.activeModelId, null);
    const before = calls.length;
    await assert.rejects(invoke("send_message", {
      input: { threadId: 42, prompt: "private-prompt-never-in-errors" },
    }), (error) => error.code === "invalid_input" && !error.message.includes("private-prompt-never-in-errors"));
    await assert.rejects(invoke("cancel_turn", { thread_id: "fixture" }), (error) => error.code === "invalid_input");
    assert.equal(calls.length, before);
    response = { failure: { code: "io", message: "simulated temporary failure", retryable: true } };
    await assert.rejects(invoke("cancel_turn", { threadId: "fixture" }), (error) => error.code === "io" && error.retryable);
    assert.equal(calls.length, before + 1);
    response = "malformed response";
    await assert.rejects(invoke("bootstrap_state"), (error) => error.code === "invalid_response");
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});

test("native and preview reject the same malformed responses before a store can consume them", async () => {
  const wrong = { ...fixtures.control, queuedCount: "not a number" };
  const preview = previewTransport({ getComputerControlStatus: async () => wrong });
  assert.throws(() => checkedResponse("get_computer_control_status", wrong),
    (error) => error instanceof IpcCommandError && error.code === "invalid_response");
  await assert.rejects(preview.getComputerControlStatus(), (error) => error.code === "invalid_response");
  const good = previewTransport({ getComputerControlStatus: async () => structuredClone(fixtures.control) });
  assert.deepEqual(await good.getComputerControlStatus(), fixtures.control);
});

test("unknown or incomplete events, nonfinite meters and cyclic opaque details fail closed", () => {
  assert.throws(() => engineEvent({ type: "future_event" }), (error) => error.code === "invalid_response");
  assert.throws(() => engineEvent({ type: "turn_finished", turn: {} }), (error) => error.code === "invalid_response");
  assert.ok(wireMismatch("ComputerControlStatus", { ...fixtures.control, queuedCount: Infinity }));
  const cyclic = {}; cyclic.self = cyclic;
  assert.ok(wireMismatch("JsonValue", cyclic));
  assert.equal(wireMismatch("ApprovalRequest", { ...fixtures.approval, detail: null }), null);
});
