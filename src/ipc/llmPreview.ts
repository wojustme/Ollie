// In-memory browser backend. No network, local storage, or reusable credentials.
import type { ChatgptAccount, ChatgptResult, ChatgptStatus } from "./chatgpt.ts";
import { findBuiltinModel } from "./builtin.ts";
import { availableEfforts, deepseekFormats, modelKey, supportedEfforts, type LlmConfig, type LlmProtocol, type LlmProvider } from "./llm.ts";
import { blankModel, deepseekModels, duplicateName, protocolsFor, validEndpoint, validModel } from "../panes/settings/llm/model.ts";

function preset(
  id: string, name: string, url: string, protocol: LlmProtocol,
  modelId: string, modelName: string, context: number,
): LlmProvider {
  return {
    id, name, url, protocol, version: "", connected: false,
    models: [{
      id: modelId, name: modelName, context, enabled: true,
      tools: true, vision: true, efforts: supportedEfforts(protocol),
    }],
  };
}
const chatgpt: LlmProvider = {
  id: "chatgpt", name: "ChatGPT", protocol: "openai-responses", url: "https://api.openai.com/v1",
  connected: false, version: "", models: [],
};
const presets: LlmProvider[] = [
  preset("openai", "OpenAI", "https://api.openai.com/v1", "openai-responses",
    "gpt-5.4-mini", "GPT-5.4 mini", 400000),
  preset("anthropic", "Anthropic", "https://api.anthropic.com/v1", "anthropic-messages",
    "claude-sonnet-4-6", "Claude Sonnet 4.6", 1000000),
  preset("google", "Google", "https://generativelanguage.googleapis.com/v1beta", "google-generative-ai",
    "gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite", 1048576),
  chatgpt,
  {
    id: "deepseek", name: "DeepSeek", protocol: "openai-completions", url: deepseekFormats["openai-completions"]!.url,
    connected: false, version: "", models: deepseekModels,
  },
];
const accounts: ChatgptStatus = { accounts: [], activeId: null };
let config: LlmConfig = { providers: presets, primary: "", reasoningEffort: null, chatgpt: accounts };
let verification: { ticket: string; fingerprint: string; expires: number } | undefined;

export function getLlmConfig() {
  return structuredClone(config);
}

function publish(providers: LlmProvider[], primary = config.primary, reasoningEffort = config.reasoningEffort) {
  config = structuredClone({ providers, primary, reasoningEffort, chatgpt: accounts });
  const target = findBuiltinModel(config, primary);
  if (!target) config.primary = "";
  if (!target || !availableEfforts(target.provider, target.model).includes(reasoningEffort ?? "")) {
    config.reasoningEffort = null;
  }
  verification = undefined;
  return getLlmConfig();
}

function validate(provider: LlmProvider, apiKey: string | null) {
  if (provider.id === chatgpt.id) throw new Error("Use Continue with ChatGPT.");
  const existing = config.providers.find(p => p.id === provider.id);
  const fixed = presets.find(p => p.id === provider.id);
  if (!protocolsFor(provider.id).includes(provider.protocol)) throw new Error("Unsupported protocol.");
  const fixedUrl = provider.id === "deepseek" ? deepseekFormats[provider.protocol]?.url : fixed?.url;
  if (fixed ? provider.name !== fixed.name || provider.url !== fixedUrl
    : !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(provider.id)) {
    throw new Error("Invalid provider.");
  }
  if (provider.version !== (existing?.version ?? "") || provider.connected !== !!existing?.connected) {
    throw new Error("Provider changed. Reload and try again.");
  }
  if (!provider.name.trim() || provider.name.length > 60 || !validEndpoint(provider.url) ||
      duplicateName(config.providers, provider)) {
    throw new Error("Invalid provider name or URL.");
  }
  if (provider.models.length > 128 || !provider.models.every(model => validModel(model, provider.protocol, provider.id)) ||
      new Set(provider.models.map(m => m.id)).size !== provider.models.length) {
    throw new Error("Invalid or duplicate model.");
  }
  if ((!existing?.connected || provider.url !== existing.url || provider.protocol !== existing.protocol) && !apiKey) throw new Error("Enter a new API key.");
  if (apiKey !== null && (!apiKey || apiKey.length > 2000 || /[^!-~]/.test(apiKey))) throw new Error("Invalid API key.");
  return existing;
}

async function fingerprint(provider: LlmProvider, apiKey: string | null) {
  const bytes = new TextEncoder().encode(JSON.stringify([provider, apiKey]));
  return String(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

export function listLlmModels(provider: LlmProvider, apiKey: string | null) {
  validate(provider, apiKey);
  if (apiKey === "invalid") throw new Error("API key rejected (browser preview).");
  if (provider.id === "deepseek") return structuredClone(deepseekModels);
  const examples: Record<LlmProtocol, string[]> = {
    "openai-completions": ["gpt-5.4-mini", "gpt-4.1-mini", "gpt-4.1"],
    "openai-responses": ["gpt-5.4-mini", "gpt-5.4", "gpt-4.1-mini"],
    "anthropic-messages": ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"],
    "google-generative-ai": ["gemini-3.5-flash-lite", "gemini-2.5-flash", "gemini-2.5-pro"],
  };
  return examples[provider.protocol].map(blankModel);
}

export async function testLlmConnection(provider: LlmProvider, apiKey: string | null, modelId: string) {
  validate(provider, apiKey);
  if (!provider.models.some(m => m.id === modelId)) throw new Error("Select a model to test.");
  if (apiKey === "invalid") throw new Error("API key rejected (browser preview).");
  const ticket = crypto.randomUUID();
  verification = { ticket, fingerprint: await fingerprint(provider, apiKey), expires: Date.now() + 600000 };
  return ticket;
}

export async function saveLlmProvider(provider: LlmProvider, apiKey: string | null, ticket: string | null) {
  const existing = validate(provider, apiKey);
  if (apiKey) {
    const digest = await fingerprint(provider, apiKey);
    if (!verification || verification.ticket !== ticket || verification.expires <= Date.now() ||
        verification.fingerprint !== digest) throw new Error("Test this connection before saving.");
  }
  const updated = { ...provider, connected: true, version: apiKey ? crypto.randomUUID() : provider.version };
  const providers = existing ? config.providers.map(p => p === existing ? updated : p) : [...config.providers, updated];
  const initial = !config.providers.some(p => p.connected) && updated.models.find(m => m.enabled);
  return publish(providers, initial ? modelKey(updated, initial) : config.primary);
}

export function disconnectLlmProvider(id: string) {
  if (id === chatgpt.id) throw new Error("Sign out of ChatGPT instead.");
  if (!config.providers.some(p => p.id === id)) throw new Error("Provider not found.");
  return publish(config.providers.map(p => p.id === id ? { ...p, connected: false, version: "" } : p));
}

export function deleteLlmProvider(id: string) {
  if (presets.some(p => p.id === id) || !config.providers.some(p => p.id === id)) throw new Error("Cannot delete this provider.");
  return publish(config.providers.filter(p => p.id !== id));
}

export function setLlmDefaults(primary: string, reasoningEffort: string | null = null) {
  const target = findBuiltinModel(config, primary);
  if (primary && !target) throw new Error("Model unavailable.");
  if (reasoningEffort !== null && (!target || !availableEfforts(target.provider, target.model).includes(reasoningEffort))) {
    throw new Error("Unsupported reasoning effort.");
  }
  return publish(config.providers, primary, reasoningEffort);
}

// This simulation never launches a browser, reads credentials or stores tokens.
let cancelLogin: (() => void) | undefined;
let welcomed = false;

function account(id: string): ChatgptAccount {
  const found = accounts.accounts.find(entry => entry.id === id);
  if (!found) throw new Error("Account not found.");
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
  if (cancelLogin) throw new Error("Sign-in already pending.");
  const saved = accountId === null ? null : account(accountId);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 450);
      cancelLogin = () => {
        clearTimeout(timer);
        reject(new Error("Sign-in cancelled."));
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
  if (!account(accountId).signedIn) throw new Error("Sign in to the account first.");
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
  if (!accounts.activeId || !account(accounts.activeId).sharing) throw new Error("Authorize ChatGPT plan usage first.");
  return publishPlan(false);
}
