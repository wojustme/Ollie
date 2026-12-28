import assert from "node:assert/strict";
import test from "node:test";
import { blankModel, duplicateName, modelsForProbe, newModels, protocolLabel, protocolsFor, providersForDisplay, usesProvider, validEndpoint, validModel, validModelId } from "./model.ts";
import {
  availableEfforts, deleteLlmProvider, disconnectLlmProvider, getLlmConfig, listLlmModels, modelKey, saveLlmProvider,
  providerLabel, setLlmDefaults, testLlmConnection,
} from "../../../ipc/llm.ts";
import {
  chatgptCancelSignIn, chatgptRefreshModels, chatgptSelect, chatgptSignIn, chatgptSignOut, openChatgptUsage,
} from "../../../ipc/chatgpt.ts";
import { builtinInputIssue, builtinModels, findBuiltinModel } from "../../../ipc/builtin.ts";
import { previewBackend as api } from "../../../ipc/preview.ts";

test("base URLs require HTTPS except on development loopback and disallow embedded credentials or parameters", () => {
  assert.equal(validEndpoint("https://gateway.test/api/v1/", false), true);
  for (const url of ["http://localhost:8080/v1", "http://[::1]:4000", "http://127.0.0.2"]) {
    assert.equal(validEndpoint(url, true), true, url);
    assert.equal(validEndpoint(url, false), false, url);
  }
  for (const url of [
    "", "host:123", "ftp://host", "https:///v1", "https://host:99999", "http://host name",
    "https://user:pass@host", "https://@host", "https://host/v1?key=value", "http://host#fragment",
    "http://host?", "https://host/#", "http://gateway.test", "http://127.evil.test", "http://localhost.evil",
    "https://h\\ost", "https://host/" + "x".repeat(2048),
  ]) {
    assert.equal(validEndpoint(url), false, url);
    assert.equal(validEndpoint(url, true), false, url);
  }
});

test("verification binds the exact provider and credential without returning any secret", async () => {
  const { providers, primary } = await getLlmConfig();
  const [preset] = providers;
  assert.equal(primary, "");
  assert.equal(preset.connected, false);
  const [model] = preset.models;
  assert.equal(validModel(model), true);
  for (const context of [0, 1023, 1024.5, 10000001]) assert.equal(validModel({ ...model, context }), false);
  assert.equal(validModel({ ...model, id: "bad id" }), false);
  const key = crypto.randomUUID();
  await assert.rejects(testLlmConnection(preset, null, model.id));
  await assert.rejects(testLlmConnection(preset, key, "missing"));
  await assert.rejects(saveLlmProvider(preset, key));
  const ticket = await testLlmConnection(preset, key, model.id);
  await assert.rejects(saveLlmProvider(preset, crypto.randomUUID(), ticket));
  await assert.rejects(saveLlmProvider({ ...preset, models: [] }, key, ticket));
  assert.deepEqual((await getLlmConfig()).providers, providers);
  const connected = await saveLlmProvider(preset, key, ticket);
  assert.equal(JSON.stringify(connected).includes(key), false);
  assert.equal(JSON.stringify(connected).includes(ticket), false);
  assert.equal(connected.primary, modelKey(connected.providers[0], model));
  await assert.rejects(saveLlmProvider(preset, key, ticket));
  await assert.rejects(deleteLlmProvider(preset.id));
  const disconnected = await disconnectLlmProvider(preset.id);
  assert.deepEqual(disconnected.providers, providers);
  assert.equal(disconnected.primary, "");
});

async function connect(provider) {
  const key = crypto.randomUUID();
  const ticket = await testLlmConnection(provider, key, provider.models[0].id);
  return saveLlmProvider(provider, key, ticket);
}

test("same model IDs stay distinct, and changes never silently replace the default or a chat target", async () => {
  const initial = await connect((await getLlmConfig()).providers[0]);
  const [openai] = initial.providers;
  const [first] = openai.models;
  const gateway = {
    ...openai, id: crypto.randomUUID(), name: "Gateway", url: "https://gateway.test/v1", connected: false, version: "",
  };
  const both = await connect(gateway);
  const saved = both.providers.find(p => p.id === gateway.id);
  const alternate = modelKey(saved, first);
  assert.equal(initial.primary, both.primary);
  assert.notEqual(alternate, both.primary);
  const chat = await api.createThread({ agentId: "ollie" });
  assert.equal(chat.activeModelId, initial.primary);
  const input = { threadId: chat.threadId, prompt: "test" };
  await setLlmDefaults(alternate);
  await assert.rejects(api.sendMessage({ ...input, allowProjectRead: true }));
  const turn = await api.sendMessage(input);
  assert.equal(turn.modelId, initial.primary);
  assert.equal(turn.contextMode, "replay_folded");
  await api.cancelTurn(chat.threadId);
  const disabled = await saveLlmProvider({ ...saved, models: [{ ...first, enabled: false }] });
  assert.equal(disabled.primary, "");
  await assert.rejects(setLlmDefaults(alternate));
  const enabled = await saveLlmProvider(saved);
  assert.equal(enabled.primary, "");
  await setLlmDefaults(alternate);
  const moved = { ...saved, url: "https://another.test/v1" };
  await assert.rejects(testLlmConnection(moved, null, first.id));
  await assert.rejects(saveLlmProvider(moved));
  const updated = await connect(moved);
  assert.equal(updated.primary, "");
  const updatedGateway = updated.providers.find(p => p.id === gateway.id);
  assert.notEqual(updatedGateway.version, saved.version);
  assert.equal(findBuiltinModel(updated, alternate), undefined);
  assert.equal(usesProvider(updatedGateway, alternate), true);
  const newTarget = modelKey(updatedGateway, first);
  await setLlmDefaults(newTarget);
  await connect(openai);
  await assert.rejects(api.sendMessage(input), /available model/);
  assert.equal((await api.listTurns(chat.threadId)).length, 1);
  const switched = await api.updateThread({ threadId: chat.threadId, activeModelId: newTarget });
  assert.equal(switched.activeModelId, newTarget);
  const deleted = await deleteLlmProvider(saved.id);
  assert.equal(deleted.primary, "");
  await assert.rejects(api.sendMessage(input), /available model/);
  await api.deleteThread(chat.threadId);
  await disconnectLlmProvider(openai.id);
});

test("browser preview keeps the project model on its agent and closes cancelled tool calls", async () => {
  const config = await connect((await getLlmConfig()).providers[0]);
  const { projectId } = await api.createProject({
    name: "Local", repoRootPath: "/tmp/local", defaultAgentId: "ollie", defaultModelId: config.primary,
  });
  const cli = await api.createThread({ projectId, agentId: "codex", modelId: null });
  assert.equal(cli.activeModelId, null);
  const { threadId, activeModelId } = await api.createThread({ projectId });
  assert.equal(activeModelId, config.primary);
  const started = await api.sendMessage({ threadId, prompt: "test", allowProjectRead: true });
  assert.equal(started.toolCalls[0].status, "running");
  await api.cancelTurn(threadId);
  const [cancelled] = await api.listTurnsPage(threadId, null, 1);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.toolCalls[0].status, "failed");
  assert.equal(cancelled.toolCalls[0].completedAt, cancelled.completedAt);
  assert.equal((await api.updateThread({ threadId, activeAgentId: "codex" })).activeModelId, null);
  await api.deleteProject(projectId);
  await disconnectLlmProvider("openai");
});

test("browser preview rejects Ollie on SSH and unbound messages in the queue", async () => {
  await assert.rejects(api.upsertCustomAgent({ agentId: "ollie", command: [] }), /Reserved/);
  const ssh = await api.connectSsh({ target: { host: "gpu-lab" } });
  const { projectId } = await api.createProject({
    name: "Remote", repoRootPath: "/home/lin/code/atlas-api", ssh,
  });
  await assert.rejects(api.createThread({ projectId, agentId: "ollie" }), /local projects/);
  const { threadId } = await api.createThread({ projectId, agentId: "codex" });
  await assert.rejects(api.updateThread({ threadId, activeAgentId: "ollie" }), /local projects/);
  await assert.rejects(api.mutateMessageQueue(threadId, {
    kind: "add", entry: { input: { threadId, agentId: "ollie", prompt: "test" } },
  }), /specific model/);
  await api.deleteProject(projectId);
  await api.disconnectSsh(ssh);
});

test("model discovery is explicit, additive and conservative about unknown capabilities", async () => {
  const config = await getLlmConfig();
  assert.deepEqual(config.providers.map(p => [p.id, p.protocol]), [
    ["openai", "openai-responses"], ["anthropic", "anthropic-messages"], ["google", "google-generative-ai"],
    ["chatgpt", "openai-responses"], ["deepseek", "openai-completions"],
  ]);
  assert.equal(config.reasoningEffort, null);
  for (const provider of config.providers) {
    await assert.rejects(deleteLlmProvider(provider.id));
    await assert.rejects(listLlmModels(provider));
    if (provider.id === "chatgpt" || provider.id === "deepseek") continue;
    const remote = await listLlmModels(provider, crypto.randomUUID());
    assert.ok(remote.length > 1);
    const additions = newModels(provider, [...remote, ...remote]);
    assert.equal(additions.length, remote.length - 1);
    assert.ok(additions.every(m => m.id !== provider.models[0].id));
    assert.ok(additions.every(m => !m.tools && !m.vision && !m.efforts.length && m.context === 8192));
    assert.equal(newModels(provider, [blankModel("bad id")]).length, 0);
    assert.deepEqual(await getLlmConfig(), config);
  }
  assert.equal(protocolsFor(crypto.randomUUID()).length, 4);
  const anthropic = config.providers[1];
  await assert.rejects(listLlmModels({ ...anthropic, protocol: "openai-responses" }, crypto.randomUUID()));
});

test("DeepSeek has a fixed endpoint, model limits and provider-specific reasoning levels", async () => {
  const { providers } = await getLlmConfig();
  const provider = providers.find(p => p.id === "deepseek");
  assert.equal(provider.url, "https://api.deepseek.com");
  assert.equal(providerLabel(provider), "DeepSeek");
  assert.deepEqual(protocolsFor(provider.id), ["openai-completions", "anthropic-messages"]);
  const [flash, pro] = provider.models;
  const efforts = ["none", "low", "high", "max"];
  assert.deepEqual(provider.models, [
    { id: "deepseek-flash", name: "DeepSeek Flash", context: 1_048_576, enabled: true, tools: true, vision: true, efforts },
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", context: 1_048_576, enabled: true, tools: true, vision: false, efforts },
  ]);
  const key = crypto.randomUUID();
  for (const change of [{ url: "https://gateway.test" }, { protocol: "openai-responses" }, { name: "Gateway" }]) {
    await assert.rejects(listLlmModels({ ...provider, ...change }, key));
  }
  const remote = await listLlmModels(provider, key);
  assert.deepEqual(newModels({ ...provider, models: [flash] }, remote), [pro]);
  const config = await connect(provider);
  const saved = config.providers.find(p => p.id === provider.id);
  assert.equal(config.primary, modelKey(saved, flash));
  assert.equal(config.reasoningEffort, null);
  for (const effort of efforts) assert.equal((await setLlmDefaults(config.primary, effort)).reasoningEffort, effort);
  await assert.rejects(setLlmDefaults(config.primary, "medium"));
  assert.equal((await setLlmDefaults(config.primary)).reasoningEffort, null);
  for (const invalid of [{ ...pro, vision: true }, { ...flash, context: 1_048_577 }, { ...pro, efforts: ["medium"] }]) {
    await assert.rejects(saveLlmProvider({ ...saved, models: [invalid] }));
  }
  const manual = { ...blankModel("future-model"), context: 2000000, vision: true, efforts: ["max"] };
  await saveLlmProvider({ ...saved, models: [{ ...flash, vision: false, context: 8192, efforts: ["none"] }, manual] });
  await saveLlmProvider(saved);
  await disconnectLlmProvider(provider.id);

  const legacy = { ...provider, id: crypto.randomUUID(), name: "DeepSeek" };
  assert.equal(duplicateName([...providers, legacy], legacy), false);
  assert.equal(duplicateName([...providers, legacy], provider), false);
  assert.equal(providerLabel(legacy, true), "DeepSeek · 自定义");
  assert.deepEqual(availableEfforts(legacy, { ...pro, efforts: [...efforts, "medium"] }), ["low", "medium", "high"]);
  assert.equal(validModel({ ...pro, vision: true, efforts: ["medium"] }, legacy.protocol, legacy.id), true);
});

test("testing DeepSeek Pro first keeps Flash and exposes the correct conversation controls for each", async () => {
  const provider = (await getLlmConfig()).providers.find(p => p.id === "deepseek");
  const [flash, pro] = provider.models;
  const models = modelsForProbe(provider, blankModel(pro.id));
  assert.deepEqual(models, [pro, flash]);
  const config = await connect({ ...provider, models });
  const saved = config.providers.find(p => p.id === "deepseek");
  assert.equal(config.primary, modelKey(saved, pro));
  assert.deepEqual(modelsForProbe(saved, flash), [pro, flash]);
  const choices = builtinModels(config);
  assert.deepEqual(choices.map(m => m.displayName), ["DeepSeek V4 Pro", "DeepSeek Flash"]);
  const custom = { ...saved, id: crypto.randomUUID() };
  assert.equal(builtinModels({ ...config, providers: [custom] })[0].displayName, "DeepSeek · Custom · DeepSeek V4 Pro");
  assert.deepEqual(choices.map(m => m.supportedEfforts), [pro.efforts, flash.efforts]);
  const image = [{ mimeType: "image/png", sizeBytes: 2048 }];
  const proTarget = findBuiltinModel(config, config.primary);
  const flashTarget = findBuiltinModel(config, modelKey(saved, flash));
  assert.equal(builtinInputIssue(proTarget, image, "max"), "ollieNoAttachments");
  assert.equal(builtinInputIssue(flashTarget, image, "none"), null);
  assert.equal(builtinInputIssue(proTarget, [], "medium"), "ollieEffortUnavailable");
  await saveLlmProvider({ ...saved, models: provider.models });
  await disconnectLlmProvider(provider.id);
});

test("DeepSeek is first in settings regardless of connection state without reordering saved providers", async () => {
  const { providers } = await getLlmConfig();
  const original = providers.map(p => p.id);
  for (const connected of [true, false]) {
    const mixed = providers.map(p => ({ ...p, connected: p.id === "deepseek" ? connected : !connected }));
    const displayed = providersForDisplay(mixed);
    assert.equal(displayed[0].id, "deepseek");
    assert.deepEqual(displayed.slice(1).map(p => p.id), original.filter(id => id !== "deepseek"));
    assert.deepEqual(mixed.map(p => p.id), original);
  }
});

test("DeepSeek format changes bind each endpoint to a new verification and preserve both models", async () => {
  const provider = (await getLlmConfig()).providers.find(p => p.id === "deepseek");
  const configured = await connect(provider);
  const current = configured.providers.find(p => p.id === provider.id);
  const other = { ...current, protocol: "anthropic-messages", url: "https://api.deepseek.com/anthropic/v1" };
  assert.equal(protocolLabel(provider.id, current.protocol, true), "OpenAI 格式");
  assert.equal(protocolLabel(provider.id, other.protocol, true), "Anthropic 格式");
  assert.equal(protocolLabel("anthropic", other.protocol, true), "Anthropic Messages");
  const key = crypto.randomUUID();
  const modelId = current.models[0].id;
  for (const invalid of [{ ...current, url: other.url }, { ...other, url: current.url }, { ...other, url: "https://api.anthropic.com/v1" }]) {
    await assert.rejects(listLlmModels(invalid, key));
    await assert.rejects(testLlmConnection(invalid, key, modelId));
  }
  await assert.rejects(listLlmModels(other));
  await assert.rejects(testLlmConnection(other, null, modelId));
  await assert.rejects(saveLlmProvider(other));
  assert.deepEqual(await listLlmModels(other, key), provider.models);
  const previous = await testLlmConnection(current, key, modelId);
  await assert.rejects(saveLlmProvider(other, key, previous));
  const ticket = await testLlmConnection(other, key, modelId);
  const next = await saveLlmProvider(other, key, ticket);
  const saved = next.providers.find(p => p.id === provider.id);
  assert.equal(saved.url, other.url);
  assert.equal(saved.protocol, other.protocol);
  assert.notEqual(saved.version, current.version);
  assert.equal(findBuiltinModel(next, configured.primary), undefined);
  assert.deepEqual(saved.models, current.models);
  for (const model of saved.models) {
    assert.deepEqual(availableEfforts(saved, model), ["none", "low", "high", "max"]);
  }
  await connect({ ...saved, protocol: current.protocol, url: current.url });
  await disconnectLlmProvider(provider.id);
});

test("previous provider names survive new presets and Google IDs are single model names", async () => {
  const { providers } = await getLlmConfig();
  const legacy = { ...providers[0], id: crypto.randomUUID(), name: "Google" };
  assert.equal(duplicateName(providers, legacy), true);
  assert.equal(duplicateName([...providers, legacy], legacy), false);
  assert.equal(duplicateName([...providers, legacy], providers[2]), false);
  assert.equal(duplicateName([...providers, legacy], { ...legacy, name: "anthropic" }), true);
  for (const id of [".", "..", "models/gemini", "team/model", "gemini:abc", "x%2fy"]) {
    assert.equal(validModelId(id, "google-generative-ai"), false);
    assert.equal(validModelId(id, "openai-completions"), true);
  }
  assert.equal(validModelId("a-b_c.0", "google-generative-ai"), true);
});

test("reasoning levels require model support and reset when removed", async () => {
  const provider = (await getLlmConfig()).providers[1];
  const config = await connect(provider);
  const original = config.providers[1];
  assert.deepEqual(availableEfforts(original, original.models[0]), ["low", "medium", "high"]);
  assert.deepEqual(availableEfforts(original, { ...original.models[0], efforts: undefined }), []);
  assert.deepEqual(availableEfforts({ protocol: "unknown" }, original.models[0]), []);
  await assert.rejects(setLlmDefaults(config.primary, "extreme"));
  await assert.rejects(setLlmDefaults("", "low"));
  assert.equal((await setLlmDefaults(config.primary, "high")).reasoningEffort, "high");
  const changed = { ...original, models: [{ ...original.models[0], efforts: ["low"] }] };
  const saved = await saveLlmProvider(changed);
  assert.equal(saved.primary, config.primary);
  assert.equal(saved.reasoningEffort, null);
  await assert.rejects(setLlmDefaults(config.primary, "high"));
  assert.equal((await setLlmDefaults(config.primary, "low")).reasoningEffort, "low");
  await saveLlmProvider(original);
  assert.equal((await disconnectLlmProvider(provider.id)).reasoningEffort, null);
});

test("switching protocols needs a new credential, a matching test and a fresh connection version", async () => {
  const openai = (await getLlmConfig()).providers[0];
  const config = await connect(openai);
  const connected = config.providers[0];
  assert.ok((await listLlmModels(connected)).length);
  const changed = { ...connected, protocol: "openai-completions" };
  const id = connected.models[0].id;
  await assert.rejects(listLlmModels(changed));
  await assert.rejects(testLlmConnection(changed, null, id));
  await assert.rejects(saveLlmProvider(changed));
  const key = crypto.randomUUID();
  const ticket = await testLlmConnection(connected, key, id);
  await assert.rejects(saveLlmProvider(changed, key, ticket));
  assert.deepEqual(await getLlmConfig(), config);
  const switched = await connect(changed);
  assert.equal(switched.primary, "");
  assert.equal(switched.providers[0].protocol, "openai-completions");
  assert.equal(findBuiltinModel(switched, config.primary), undefined);
  assert.notEqual(switched.providers[0].version, connected.version);
  await connect({ ...switched.providers[0], protocol: "openai-responses" });
  await disconnectLlmProvider("openai");
});

test("native IPC sends keys only to discovery, test and save", async () => {
  const provider = (await getLlmConfig()).providers[0];
  const apiKey = crypto.randomUUID();
  const modelId = provider.models[0].id;
  const ticket = crypto.randomUUID();
  const calls = [];
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (name, args) => calls.push([name, args]) } };
  try {
    await getLlmConfig();
    await listLlmModels(provider, apiKey);
    await listLlmModels(provider);
    await testLlmConnection(provider, apiKey, modelId);
    await saveLlmProvider(provider, apiKey, ticket);
    await saveLlmProvider(provider);
    await setLlmDefaults("");
    await setLlmDefaults("selected", "medium");
    await disconnectLlmProvider(provider.id);
    await deleteLlmProvider(provider.id);
    await chatgptSignIn();
    await chatgptSignIn("saved");
    await chatgptCancelSignIn();
    await chatgptSelect("saved");
    await chatgptSignOut("saved");
    await chatgptRefreshModels();
    await openChatgptUsage();
    assert.deepEqual(calls, [
      ["get_llm_config", {}],
      ["list_llm_models", { provider, apiKey }],
      ["list_llm_models", { provider, apiKey: null }],
      ["test_llm_connection", { provider, apiKey, modelId }],
      ["save_llm_provider", { provider, apiKey, ticket }],
      ["save_llm_provider", { provider, apiKey: null, ticket: null }],
      ["set_llm_defaults", { primary: "", reasoningEffort: null }],
      ["set_llm_defaults", { primary: "selected", reasoningEffort: "medium" }],
      ["disconnect_llm_provider", { providerId: provider.id }],
      ["delete_llm_provider", { providerId: provider.id }],
      ["chatgpt_sign_in", { accountId: null }],
      ["chatgpt_sign_in", { accountId: "saved" }],
      ["chatgpt_cancel_sign_in", {}],
      ["chatgpt_select", { accountId: "saved" }],
      ["chatgpt_sign_out", { accountId: "saved" }],
      ["chatgpt_refresh_models", {}],
      ["open_chatgpt_usage", {}],
    ]);
  } finally {
    delete globalThis.window;
  }
});

test("ChatGPT uses its own sign-in and model catalog, separate from key-based provider commands", async () => {
  const initial = await getLlmConfig();
  const provider = initial.providers.find(p => p.id === "chatgpt");
  assert.equal(provider.connected, false);
  assert.deepEqual(provider.models, []);
  const key = crypto.randomUUID();
  await assert.rejects(listLlmModels(provider, key));
  await assert.rejects(testLlmConnection(provider, key, "any"));
  await assert.rejects(saveLlmProvider(provider, key));
  await assert.rejects(deleteLlmProvider(provider.id));
  await assert.rejects(disconnectLlmProvider(provider.id));
  await assert.rejects(chatgptRefreshModels());
  const pending = assert.rejects(chatgptSignIn(), /cancelled/);
  await new Promise(resolve => setImmediate(resolve));
  await chatgptCancelSignIn();
  await pending;
  assert.deepEqual(await getLlmConfig(), initial);
});

test("plan switches pin a fresh target, refresh preserves it, and sign-out retains only the registration", async () => {
  const first = await chatgptSignIn();
  assert.equal(first.welcome, true);
  const a = first.config.chatgpt.activeId;
  const key = first.config.primary;
  assert.equal(findBuiltinModel(first.config, key).provider.id, "chatgpt");
  assert.equal((await chatgptRefreshModels()).config.primary, key);
  const second = await chatgptSignIn();
  const b = second.config.chatgpt.activeId;
  assert.notEqual(a, b);
  assert.equal(second.welcome, false);
  assert.equal(second.config.primary, "");
  assert.equal(findBuiltinModel(second.config, key), undefined);
  const selected = await chatgptSelect(a);
  assert.equal(selected.config.chatgpt.activeId, a);
  assert.equal(findBuiltinModel(selected.config, key), undefined);
  const partial = await chatgptSignOut(b);
  assert.equal(partial.config.chatgpt.activeId, a);
  const signedOut = await chatgptSignOut(a);
  assert.equal(signedOut.config.chatgpt.activeId, null);
  assert.equal(signedOut.config.providers.find(p => p.id === "chatgpt").connected, false);
  assert.deepEqual(signedOut.config.chatgpt.accounts.map(account => account.signedIn), [false, false]);
  await assert.rejects(chatgptSelect(a));
  const restored = await chatgptSignIn(a);
  assert.equal(restored.config.chatgpt.accounts.length, 2);
  assert.equal(restored.config.chatgpt.activeId, a);
  assert.equal(restored.welcome, false);
  assert.notEqual(restored.config.primary, key);
  assert.doesNotMatch(JSON.stringify(restored.config), /access.token|refresh.token|id.token|client.id|authorization.code/i);
  await chatgptSignOut(a);
});
