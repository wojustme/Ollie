import wireFixtures from "../../../ipc/fixtures.json" with { type: "json" };
import assert from "node:assert/strict";
import test from "node:test";
import { blankModel, deepseekProtocols, modelsForProbe, newModels, protocolLabel, providersForDisplay, usesProvider, validModel } from "./model.ts";
import {
  availableEfforts, disconnectLlmProvider, getLlmConfig, listLlmModels, modelKey, saveLlmProvider,
  providerLabel, setLlmDefaults, setSearchFallback, testLlmConnection,
} from "../../../ipc/llm.ts";
import {
  chatgptCancelSignIn, chatgptRefreshModels, chatgptSelect, chatgptSignIn, chatgptSignOut, openChatgptUsage,
} from "../../../ipc/chatgpt.ts";
import { builtinInputIssue, builtinModels, findBuiltinModel } from "../../../ipc/builtin.ts";
import { previewBackend as api } from "../../../ipc/preview.ts";

test("settings and chat only offer DeepSeek and ChatGPT, even with saved legacy connections", async () => {
  const config = await getLlmConfig();
  assert.deepEqual(config.providers.map(p => [p.id, p.protocol]), [
    ["deepseek", "openai-completions"], ["chatgpt", "openai-responses"],
  ]);
  const [deepseek] = config.providers;
  const [model] = deepseek.models;
  const key = crypto.randomUUID();
  for (const id of ["openai", "anthropic", "google", crypto.randomUUID()]) {
    // A saved gateway could share the preset's name and model IDs.
    const draft = { ...deepseek, id };
    const saved = { ...draft, connected: true, version: "old" };
    const providers = [saved, ...config.providers];
    const primary = modelKey(saved, model);
    const legacy = { ...config, providers, primary };
    assert.deepEqual(providersForDisplay(legacy), config.providers);
    assert.deepEqual(builtinModels(legacy), []);
    assert.equal(findBuiltinModel(legacy, primary), undefined);
    await assert.rejects(setLlmDefaults(primary));
    await assert.rejects(listLlmModels(draft, key));
    await assert.rejects(testLlmConnection(draft, key, model.id));
    await assert.rejects(saveLlmProvider(draft, key));
    await assert.rejects(disconnectLlmProvider(id));
  }
  assert.deepEqual(await getLlmConfig(), config);
});

test("verification binds the exact provider and credential without returning any secret", async () => {
  const { providers, primary } = await getLlmConfig();
  const [preset] = providers;
  assert.equal(primary, "");
  assert.equal(preset.connected, false);
  const [model] = preset.models;
  const valid = candidate => validModel(candidate, preset.protocol, preset.id);
  assert.equal(valid(model), true);
  for (const context of [0, 1023, 1024.5, 10000001]) assert.equal(valid({ ...model, context }), false);
  assert.equal(valid({ ...model, id: "bad id" }), false);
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
  const disconnected = await disconnectLlmProvider(preset.id);
  assert.deepEqual(disconnected.providers, providers);
  assert.equal(disconnected.primary, "");
});

async function connect(provider) {
  const key = crypto.randomUUID();
  const ticket = await testLlmConnection(provider, key, provider.models[0].id);
  return saveLlmProvider(provider, key, ticket);
}

test("model changes never silently replace the default or a chat target", async () => {
  const initial = await connect((await getLlmConfig()).providers[0]);
  const [saved] = initial.providers;
  const [first, second] = saved.models;
  const alternate = modelKey(saved, second);
  assert.notEqual(alternate, initial.primary);
  const chat = await api.createThread({ agentId: "ollie" });
  assert.equal(chat.activeModelId, initial.primary);
  const input = { threadId: chat.threadId, prompt: "test" };
  await setLlmDefaults(alternate);
  await assert.rejects(api.sendMessage({ ...input, allowProjectRead: true }));
  const turn = await api.sendMessage(input);
  assert.equal(turn.modelId, initial.primary);
  assert.equal(turn.contextMode, "replay_folded");
  await api.cancelTurn(chat.threadId);
  const disabled = await saveLlmProvider({ ...saved, models: [first, { ...second, enabled: false }] });
  assert.equal(disabled.primary, "");
  await assert.rejects(setLlmDefaults(alternate));
  const enabled = await saveLlmProvider(saved);
  assert.equal(enabled.primary, "");
  await setLlmDefaults(alternate);
  const updated = await connect(saved);
  assert.equal(updated.primary, "");
  const [reconnected] = updated.providers;
  assert.notEqual(reconnected.version, saved.version);
  assert.equal(findBuiltinModel(updated, alternate), undefined);
  assert.equal(usesProvider(reconnected, alternate), true);
  const newTarget = modelKey(reconnected, second);
  await setLlmDefaults(newTarget);
  await assert.rejects(api.sendMessage(input), /available model/);
  assert.equal((await api.listTurns(chat.threadId)).length, 1);
  const switched = await api.updateThread({ threadId: chat.threadId, activeModelId: newTarget });
  assert.equal(switched.activeModelId, newTarget);
  const disconnected = await disconnectLlmProvider(saved.id);
  assert.equal(disconnected.primary, "");
  await assert.rejects(api.sendMessage(input), /available model/);
  await api.deleteThread(chat.threadId);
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
  await disconnectLlmProvider("deepseek");
});

test("browser preview enables Ollie on SSH with 4-tier modes, auto-sync, and rejects unbound queue entries", async () => {
  const { executionModeOptions } = await import("../../../utils/agents.ts");
  const { supportsSshSteering } = await import("../../../ipc/ssh.ts");
  const { toolDisabledReason } = await import("../../../ipc/ollieTools.ts");
  const { createTranslator } = await import("../../../i18n/index.ts");
  const t = createTranslator("en-US");

  await assert.rejects(api.upsertCustomAgent({ agentId: "ollie", command: [] }), /Reserved/);
  const ssh = await api.connectSsh({ target: { host: "gpu-lab" } });
  assert.equal(ssh.state, "ready");
  assert.equal(ssh.ollieAgentVersion, "1.7.0");
  assert.equal(ssh.agentSync?.reason, "up_to_date");

  assert.equal(supportsSshSteering("ollie"), true);
  assert.deepEqual(
    executionModeOptions(t, null, { remote: true, agentId: "ollie" }).map((m) => m.value),
    ["plan", "supervised", "accept_edits", "auto"]
  );
  assert.equal(toolDisabledReason("browser", { browserUse: { enabled: true } }, "supervised", ssh), "ollieSshLocalToolOff");
  assert.equal(toolDisabledReason("computer", { computerUse: { enabled: true } }, "supervised", ssh), "ollieSshLocalToolOff");
  assert.equal(toolDisabledReason("mcp", {}, "supervised", ssh), "ollieSshMcpOff");
  assert.equal(toolDisabledReason("mcp", {}, "supervised", { ...ssh, mcpServers: [{ id: "srv", command: "mcp", args: [] }] }), null);

  const { projectId } = await api.createProject({
    name: "Remote", repoRootPath: "/home/lin/code/atlas-api", ssh,
  });
  const ollieThread = await api.createThread({ projectId, agentId: "ollie" });
  assert.equal(ollieThread.activeAgentId, "ollie");
  const { threadId } = await api.createThread({ projectId, agentId: "codex" });
  const switched = await api.updateThread({ threadId, activeAgentId: "ollie" });
  assert.equal(switched.activeAgentId, "ollie");
  await assert.rejects(api.mutateMessageQueue(threadId, {
    kind: "add", entry: { input: { threadId, agentId: "ollie", prompt: "test" } },
  }), /specific model/);
  await api.deleteProject(projectId);
  await api.disconnectSsh(ssh);
});

test("model discovery is explicit, additive and conservative about unknown capabilities", async () => {
  const config = await getLlmConfig();
  assert.equal(config.reasoningEffort, null);
  const [provider] = config.providers;
  await assert.rejects(listLlmModels(provider));
  const remote = await listLlmModels(provider, crypto.randomUUID());
  const future = blankModel("future");
  const additions = newModels(provider, [...remote, future, future, blankModel("bad id")]);
  assert.deepEqual(additions, [future]);
  assert.ok(!future.tools && !future.vision && !future.efforts.length && future.context === 8192);
  assert.deepEqual(await getLlmConfig(), config);
});

test("DeepSeek has a fixed endpoint, model limits and provider-specific reasoning levels", async () => {
  const { providers } = await getLlmConfig();
  const provider = providers.find(p => p.id === "deepseek");
  assert.equal(provider.url, "https://api.deepseek.com");
  assert.equal(providerLabel(provider), "DeepSeek");
  assert.deepEqual(deepseekProtocols, ["openai-completions", "anthropic-messages"]);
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
  const config = await getLlmConfig();
  const providers = config.providers.reverse();
  const original = providers.map(p => p.id);
  for (const connected of [true, false]) {
    const mixed = providers.map(p => ({ ...p, connected: p.id === "deepseek" ? connected : !connected }));
    const displayed = providersForDisplay({ ...config, providers: mixed });
    assert.equal(displayed[0].id, "deepseek");
    assert.deepEqual(displayed.slice(1).map(p => p.id), original.filter(id => id !== "deepseek"));
    assert.deepEqual(mixed.map(p => p.id), original);
  }
});

test("agent and provider settings only show current authorized connections, including when all models are disabled", async () => {
  const config = await getLlmConfig();
  const providers = config.providers.map(p => ({ ...p, connected: true, version: "current", models: [] }));
  const active = { id: "active", signedIn: true, sharing: true };
  const visible = (account, activeId = active.id) => providersForDisplay({
    ...config, providers, chatgpt: { accounts: [account], activeId },
  }).map(p => p.connected);
  assert.deepEqual(visible(active), [true, true]);
  assert.deepEqual(visible({ ...active, signedIn: false }), [true, false]);
  assert.deepEqual(visible({ ...active, sharing: false }), [true, false]);
  assert.deepEqual(visible(active, "other"), [true, false]);
  assert.ok(providers.every(p => p.connected));
  providers[0].version = "";
  assert.deepEqual(visible(active), [false, true]);
});

test("DeepSeek format changes bind each endpoint to a new verification and preserve both models", async () => {
  const provider = (await getLlmConfig()).providers.find(p => p.id === "deepseek");
  const configured = await connect(provider);
  const current = configured.providers.find(p => p.id === provider.id);
  const other = { ...current, protocol: "anthropic-messages", url: "https://api.deepseek.com/anthropic/v1" };
  assert.equal(protocolLabel(current.protocol, true), "OpenAI 格式");
  assert.equal(protocolLabel(other.protocol, true), "Anthropic 格式");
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

test("reasoning levels require model support and reset when removed", async () => {
  const provider = (await getLlmConfig()).providers[0];
  const config = await connect(provider);
  const original = config.providers[0];
  assert.deepEqual(availableEfforts(original, original.models[0]), ["none", "low", "high", "max"]);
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

test("backup search requires desktop credentials and a fresh key for every provider change", async () => {
  const original = await getLlmConfig();
  const key = crypto.randomUUID();
  await assert.rejects(setSearchFallback("brave", key), /desktop/);
  assert.deepEqual(await getLlmConfig(), original);

  const calls = [];
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (name, args) => {
    calls.push([name, args]);
    return { ...original, searchFallback: args.provider && { provider: args.provider, version: crypto.randomUUID() } };
  } } };
  try {
    await assert.rejects(setSearchFallback("brave", "  "));
    await assert.rejects(setSearchFallback("tavily", null));
    await assert.rejects(setSearchFallback(null, key));
    const first = await setSearchFallback("brave", key);
    assert.equal(first.searchFallback.provider, "brave");
    assert.ok(!JSON.stringify(first).includes(key));
    const replacement = crypto.randomUUID();
    const next = await setSearchFallback("tavily", replacement);
    assert.equal(next.searchFallback.provider, "tavily");
    assert.equal((await setSearchFallback(null, null)).searchFallback, null);
    assert.deepEqual(calls, [
      ["set_search_fallback", { provider: "brave", apiKey: key }],
      ["set_search_fallback", { provider: "tavily", apiKey: replacement }],
      ["set_search_fallback", { provider: null, apiKey: null }],
    ]);
  } finally {
    delete globalThis.window;
  }
});

test("native IPC sends keys only to discovery, test and save", async () => {
  const provider = (await getLlmConfig()).providers[0];
  const apiKey = crypto.randomUUID();
  const modelId = provider.models[0].id;
  const ticket = crypto.randomUUID();
  const calls = [];
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (name, args) => {
    calls.push([name, args]);
    if (name === "list_llm_models") return [];
    if (name === "test_llm_connection") return "fixture-ticket";
    if (["chatgpt_sign_in", "chatgpt_select", "chatgpt_sign_out", "chatgpt_refresh_models"].includes(name))
      return { config: structuredClone(wireFixtures.llm), welcome: false, warning: null };
    if (["open_chatgpt_usage", "chatgpt_cancel_sign_in"].includes(name)) return null;
    return structuredClone(wireFixtures.llm);
  } } };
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

test("Ollie imports only bounded UTF-8 SKILL.md text, without evaluating Markdown", async () => {
  const { readSkillFile } = await import("../../../ipc/ollieContext.ts");
  const text = '---\r\nname: "code-review"\r\n---\r\n# Review\nCheck tests.\n';
  const file = (content, name = "SKILL.md") => new File([content], name);
  assert.deepEqual(await readSkillFile(file(text)), { name: "code-review", content: text });
  assert.equal((await readSkillFile(file("# 总结\n"))).name, "总结");
  for (const input of [file(text, "README.md"), file("x".repeat(65537)),
    file(new Uint8Array([0xff, 0xd8])), file("\0"), file("   ")]) {
    await assert.rejects(readSkillFile(input), /SKILL.md/);
  }
});

test("Ollie preview filters private memories by project, omits picker text and pins skill recipient", async () => {
  const { executionGrantMatches } = await import("../../../ipc/builtin.ts");
  const { listOllieContext, saveOllieContextItem, deleteOllieContextItem } = await import("../../../ipc/ollieContext.ts");
  const personal = { id: null, projectId: null, skillName: null, content: "personal" };
  await saveOllieContextItem(personal);
  await saveOllieContextItem({ ...personal, projectId: "demo", content: "project" });
  await saveOllieContextItem({ ...personal, skillName: "review", content: "skill" });
  const items = await listOllieContext("demo", true);
  try {
    assert.deepEqual(items.map(item => item.content), ["personal", "project", "skill"]);
    assert.deepEqual((await listOllieContext("other", true)).map(item => item.content), ["personal", "skill"]);
    assert.ok((await listOllieContext(null, false)).every(item => item.content === ""));
    await assert.rejects(saveOllieContextItem({ ...personal, id: items[2].id }));
    const choice = { agentId: "ollie", modelId: "pinned", executionMode: "plan",
      ollieSkill: { id: items[2].id, name: items[2].skillName } };
    assert.equal(executionGrantMatches(choice, "pinned", "plan"), true);
    assert.equal(executionGrantMatches(choice, "new", "plan"), false);
    assert.equal(executionGrantMatches({ ...choice, agentId: "codex" }, "pinned", "plan"), false);
  } finally {
    for (const item of items) await deleteOllieContextItem(item.id);
  }
  assert.deepEqual(await listOllieContext("demo", true), []);
});

test("Ollie usage distinguishes missing prices, cached inputs and subscription tokens", async () => {
  const { estimateUsd, usageTotals } = await import("../../../ipc/ollieUsage.ts");
  const row = {
    provider: "deepseek", model: "fixture", turns: 2, reportedTurns: 1, failedTurns: 1,
    measuredTurns: 2, requests: 5, retries: 1, durationMs: 234, input: 1_000_000,
    cached: 600_000, output: 100_000, pricedTurns: 0, costUsd: null,
  };
  const rates = { input: "2", cached: ".5", output: "4" };
  assert.equal(estimateUsd(row, rates), 1.5);
  for (const invalid of ["", "-1", "Infinity", "1e999", "   ", "USD"]) {
    assert.equal(estimateUsd(row, { ...rates, input: invalid }), null);
  }
  assert.equal(estimateUsd({ ...row, provider: "chatgpt" }, rates), null);
  assert.equal(estimateUsd({ ...row, reportedTurns: 0 }, rates), null);
  assert.equal(usageTotals([row]).costUsd, null);
  const totals = usageTotals([row, { ...row, provider: "chatgpt", pricedTurns: 1, costUsd: 0 }]);
  assert.equal(totals.requests, 10);
  assert.equal(totals.costUsd, 0);
  assert.equal(totals.reported, 2);
  assert.equal(totals.retries, 2);
  assert.equal(totals.durationMs, 468);
});

test("Ollie interrupted steps produce an editable prompt without raw arguments, results or permissions", async () => {
  const { recoveryDraft } = await import("../../../ipc/ollieUsage.ts");
  const failed = {
    agentId: "ollie", status: "failed", prompt: "goal", steeringNotes: ["scope change"],
    assistantText: "", toolCalls: [
      { name: "edit_file", status: "completed", inputSummary: "private patch" },
      { name: "run_command", status: "failed", outputPreview: "private output" },
    ], planItems: [{ title: "check file", status: "in_progress" }],
    toolGrants: ["computer"], allowProjectRead: true,
  };
  const text = recoveryDraft(failed, false);
  assert.match(text, /goal\nscope change/);
  assert.match(text, /edit_file \(completed\)/);
  assert.match(text, /run_command \(verify\)/);
  assert.match(text, /check file/);
  assert.doesNotMatch(text, /private|computer|allowProjectRead/);
  assert.equal(recoveryDraft({ ...failed, status: "completed" }, true), null);
  assert.equal(recoveryDraft({ ...failed, agentId: "codex" }, true), null);
  assert.equal(recoveryDraft({ ...failed, toolCalls: [], steeringNotes: [], planItems: [] }, true), null);
});
