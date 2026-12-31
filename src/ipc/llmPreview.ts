import { IpcCommandError } from "./errors.ts";
// In-memory browser backend. No network, local storage, or reusable credentials.
import type { ChatgptAccount, ChatgptResult, ChatgptStatus } from "./chatgpt.ts";
import { findBuiltinModel } from "./builtin.ts";
import { availableEfforts, deepseekFormats, modelKey, type LlmConfig, type LlmProvider } from "./llm.ts";
import { blankModel, deepseekModels, deepseekProtocols, validModel } from "../panes/settings/llm/model.ts";

const deepseek: LlmProvider = {
  id: "deepseek", name: "DeepSeek", protocol: "openai-completions", url: deepseekFormats["openai-completions"]!.url,
  connected: false, version: "", models: deepseekModels,
};
const chatgpt: LlmProvider = {
  id: "chatgpt", name: "ChatGPT", protocol: "openai-responses", url: "https://api.openai.com/v1",
  connected: false, version: "", models: [],
};
const accounts: ChatgptStatus = { accounts: [], activeId: null };
let config: LlmConfig = { searchFallback: null,  providers: [deepseek, chatgpt], primary: "", reasoningEffort: null, chatgpt: accounts };
let verification: { ticket: string; fingerprint: string; expires: number } | undefined;

export function getLlmConfig() {
  return structuredClone(config);
}

function publish(providers: LlmProvider[], primary = config.primary, reasoningEffort = config.reasoningEffort) {
  config = structuredClone({ providers, primary, reasoningEffort, chatgpt: accounts, searchFallback: config.searchFallback });
  const target = findBuiltinModel(config, primary);
  if (!target) config.primary = "";
  if (!target || !availableEfforts(target.provider, target.model).includes(reasoningEffort ?? "")) {
    config.reasoningEffort = null;
  }
  verification = undefined;
  return getLlmConfig();
}

function validate(provider: LlmProvider, apiKey: string | null) {
  if (provider.id === chatgpt.id) throw new IpcCommandError("invalid_input", "Use Continue with ChatGPT.");
  const existing = config.providers.find(p => p.id === provider.id);
  if (!existing || provider.id !== deepseek.id || provider.name !== deepseek.name ||
      !deepseekProtocols.includes(provider.protocol) || provider.url !== deepseekFormats[provider.protocol]?.url) {
    throw new IpcCommandError("invalid_input", "Invalid provider.");
  }
  if (provider.version !== existing.version || provider.connected !== existing.connected) {
    throw new IpcCommandError("invalid_input", "Provider changed. Reload and try again.");
  }
  if (provider.models.length > 128 || !provider.models.every(model => validModel(model, provider.protocol, provider.id)) ||
      new Set(provider.models.map(m => m.id)).size !== provider.models.length) {
    throw new IpcCommandError("invalid_input", "Invalid or duplicate model.");
  }
  if ((!existing.connected || provider.url !== existing.url || provider.protocol !== existing.protocol) && !apiKey) throw new IpcCommandError("invalid_input", "Enter a new API key.");
  if (apiKey !== null && (!apiKey || apiKey.length > 2000 || /[^!-~]/.test(apiKey))) throw new IpcCommandError("invalid_input", "Invalid API key.");
  return existing;
}

async function fingerprint(provider: LlmProvider, apiKey: string | null) {
  const bytes = new TextEncoder().encode(JSON.stringify([provider, apiKey]));
  return String(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

export function listLlmModels(provider: LlmProvider, apiKey: string | null) {
  validate(provider, apiKey);
  if (apiKey === "invalid") throw new IpcCommandError("permission_denied", "API key rejected (browser preview).");
  return structuredClone(deepseekModels);
}

export async function testLlmConnection(provider: LlmProvider, apiKey: string | null, modelId: string) {
  validate(provider, apiKey);
  if (!provider.models.some(m => m.id === modelId)) throw new IpcCommandError("invalid_input", "Select a model to test.");
  if (apiKey === "invalid") throw new IpcCommandError("permission_denied", "API key rejected (browser preview).");
  const ticket = crypto.randomUUID();
  verification = { ticket, fingerprint: await fingerprint(provider, apiKey), expires: Date.now() + 600000 };
  return ticket;
}

export async function saveLlmProvider(provider: LlmProvider, apiKey: string | null, ticket: string | null) {
  const existing = validate(provider, apiKey);
  if (apiKey) {
    const digest = await fingerprint(provider, apiKey);
    if (!verification || verification.ticket !== ticket || verification.expires <= Date.now() ||
        verification.fingerprint !== digest) throw new IpcCommandError("invalid_input", "Test this connection before saving.");
  }
  const updated = { ...provider, connected: true, version: apiKey ? crypto.randomUUID() : provider.version };
  const providers = config.providers.map(p => p === existing ? updated : p);
  const initial = !config.providers.some(p => p.connected) && updated.models.find(m => m.enabled);
  return publish(providers, initial ? modelKey(updated, initial) : config.primary);
}

export function disconnectLlmProvider(id: string) {
  if (id === chatgpt.id) throw new IpcCommandError("invalid_input", "Sign out of ChatGPT instead.");
  if (!config.providers.some(p => p.id === id)) throw new IpcCommandError("not_found", "Provider not found.");
  return publish(config.providers.map(p => p.id === id ? { ...p, connected: false, version: "" } : p));
}

export function setLlmDefaults(primary: string, reasoningEffort: string | null = null) {
  const target = findBuiltinModel(config, primary);
  if (primary && !target) throw new IpcCommandError("invalid_input", "Model unavailable.");
  if (reasoningEffort !== null && (!target || !availableEfforts(target.provider, target.model).includes(reasoningEffort))) {
    throw new IpcCommandError("invalid_input", "Unsupported reasoning effort.");
  }
  return publish(config.providers, primary, reasoningEffort);
}

// This simulation never launches a browser, reads credentials or stores tokens.
let cancelLogin: (() => void) | undefined;
let welcomed = false;

function account(id: string): ChatgptAccount {
  const found = accounts.accounts.find(entry => entry.id === id);
  if (!found) throw new IpcCommandError("not_found", "Account not found.");
  return found;
}

function publishPlan(changeVersion: boolean): ChatgptResult {
  const active = accounts.activeId ? account(accounts.activeId) : null;
  const current = config.providers.find(p => p.id === chatgpt.id)!;
  const provider: LlmProvider = active?.signedIn && active.sharing ? {
    ...chatgpt, connected: true, version: changeVersion ? crypto.randomUUID() : current.version,
    models: [
      { ...blankModel("gpt-5.4-mini"), name: "GPT-5.4 mini", context: 400000, tools: true, vision: true, efforts: ["low", "medium", "high"] },
      { ...blankModel("gpt-5.4"), name: "GPT-5.4", context: 400000, tools: true, vision: true, efforts: ["low", "medium", "high"] },
    ],
  } : chatgpt;
  const initial = !config.providers.some(p => p.connected) && provider.models[0];
  const next = publish(config.providers.map(p => p.id === chatgpt.id ? provider : p),
    initial ? modelKey(provider, initial) : config.primary);
  const welcome = provider.connected && !welcomed;
  if (welcome) welcomed = true;
  return { config: next, welcome, warning: null };
}

export async function chatgptSignIn(accountId: string | null) {
  if (cancelLogin) throw new IpcCommandError("invalid_input", "Sign-in already pending.");
  const saved = accountId === null ? null : account(accountId);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 450);
      cancelLogin = () => {
        clearTimeout(timer);
        reject(new IpcCommandError("cancelled", "Sign-in cancelled."));
      };
    });
  } finally {
    cancelLogin = undefined;
  }
  const entry = saved ?? {
    id: crypto.randomUUID(), label: `preview@example.com · ${accounts.accounts.length + 1}`,
    signedIn: true, sharing: true,
  };
  if (!saved) accounts.accounts.push(entry);
  entry.signedIn = entry.sharing = true;
  accounts.activeId = entry.id;
  return publishPlan(true);
}

export function chatgptCancelSignIn() {
  cancelLogin?.();
}

export function chatgptSelect(accountId: string) {
  if (!account(accountId).signedIn) throw new IpcCommandError("invalid_input", "Sign in to the account first.");
  const changed = accounts.activeId !== accountId;
  accounts.activeId = accountId;
  return publishPlan(changed);
}

export function chatgptSignOut(accountId: string) {
  const entry = account(accountId);
  entry.signedIn = entry.sharing = false;
  if (accounts.activeId === accountId) accounts.activeId = null;
  return publishPlan(false);
}

export function chatgptRefreshModels() {
  if (!accounts.activeId || !account(accounts.activeId).sharing) throw new IpcCommandError("invalid_input", "Authorize ChatGPT plan usage first.");
  return publishPlan(false);
}
