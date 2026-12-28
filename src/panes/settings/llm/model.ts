import { deepseekFormats, supportedEfforts, type LlmModel, type LlmProtocol, type LlmProvider } from "../../../ipc/llm.ts";

const protocolNames: Record<LlmProtocol, string> = {
  "openai-completions": "Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
  "google-generative-ai": "Google Generative AI",
};

export function protocolLabel(providerId: string, protocol: LlmProtocol, zh: boolean) {
  const format = providerId === "deepseek" && deepseekFormats[protocol];
  return format ? format.name + (zh ? " 格式" : " format") : protocolNames[protocol];
}

const presetProtocols: Record<string, LlmProtocol[]> = {
  openai: ["openai-responses", "openai-completions"],
  chatgpt: ["openai-responses"],
  anthropic: ["anthropic-messages"],
  google: ["google-generative-ai"],
  deepseek: Object.keys(deepseekFormats) as LlmProtocol[],
};

// Keep the preset at the top without changing stored order or the selected model.
export function providersForDisplay(providers: LlmProvider[]): LlmProvider[] {
  const rank = (p: LlmProvider) => p.id === "deepseek" ? 0 : p.connected ? 1 : 2;
  return [...providers].sort((a, b) => rank(a) - rank(b));
}

export function isPreset(id: string): boolean {
  return Object.hasOwn(presetProtocols, id);
}

export function protocolsFor(id: string): LlmProtocol[] {
  return isPreset(id) ? presetProtocols[id]! : Object.keys(protocolNames) as LlmProtocol[];
}

export function duplicateName(providers: LlmProvider[], draft: LlmProvider): boolean {
  // Older releases allowed custom providers whose names now match a preset.
  if (providers.some(provider => provider.id === draft.id && provider.name === draft.name)) return false;
  return providers.some(provider => provider.id !== draft.id && provider.name.toLowerCase() === draft.name.toLowerCase());
}

export function blankModel(id = ""): LlmModel {
  return { id, name: id.slice(0, 100), context: 8192, enabled: true, tools: false, vision: false, efforts: [] };
}

export const deepseekModels: LlmModel[] = [
  { id: "deepseek-flash", name: "DeepSeek Flash", vision: true },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", vision: false },
].map(model => ({
  ...model, context: 1_048_576, enabled: true, tools: true, efforts: supportedEfforts("openai-completions", "deepseek"),
}));

export function knownModel(providerId: string | undefined, id: string) {
  return providerId === "deepseek" ? deepseekModels.find(m => m.id === id.trim()) : undefined;
}

// The first enabled model becomes the default on the first connection.
// A preset can have several candidates, including the one chosen for testing.
export function modelsForProbe(provider: LlmProvider | undefined, probe: LlmModel) {
  const models = provider?.models ?? [];
  const id = probe.id.trim();
  if (!id) return models;
  const stored = models.find(model => model.id === id);
  if (provider?.connected) return stored ? models : [...models, { ...probe, id }];
  return [stored ?? { ...probe, id }, ...models.filter(model => model.id !== id)];
}

export function validEndpoint(value: string, development = import.meta.env?.DEV === true): boolean {
  // Reject empty userinfo, query and fragment delimiters too, before URL normalization.
  if (new TextEncoder().encode(value).length > 2048 || !/^https?:\/\/[^/@?#]+(?:\/.*)?$/i.test(value) || /[\s\\?#\p{Cc}]/u.test(value)) return false;
  try {
    const { protocol, hostname } = new URL(value);
    const loopback = hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
    return protocol === "https:" || (development && protocol === "http:" && loopback);
  } catch {
    return false;
  }
}

export function validModelId(id: string, protocol: LlmProtocol): boolean {
  if (!/^[^\s\p{Cc}]{1,200}$/u.test(id)) return false;
  return protocol !== "google-generative-ai" || (id !== "." && id !== ".." && /^[a-zA-Z0-9._-]+$/.test(id));
}

export function validModel(model: LlmModel, protocol: LlmProtocol = "openai-completions", providerId?: string): boolean {
  const supported = supportedEfforts(protocol, providerId);
  const known = knownModel(providerId, model.id);
  return validModelId(model.id, protocol) && model.name.trim() === model.name && /^[^\p{Cc}]{1,100}$/u.test(model.name) &&
    Number.isInteger(model.context) && model.context >= 1024 && model.context <= (known?.context ?? 10000000) &&
    !(known && model.vision && !known.vision) &&
    Array.isArray(model.efforts) && model.efforts.every(value => supported.includes(value)) &&
    new Set(model.efforts).size === model.efforts.length;
}

// Importing is additive. A provider's model listing must not overwrite local
// display names, capabilities or enabled states, even for duplicate IDs.
export function newModels(provider: LlmProvider, remote: LlmModel[]): LlmModel[] {
  const seen = new Set(provider.models.map(m => m.id));
  return remote.filter(model => {
    if (seen.has(model.id) || !validModel(model, provider.protocol, provider.id)) return false;
    seen.add(model.id);
    return true;
  });
}

export function usesProvider(provider: LlmProvider, modelId: string | null | undefined): boolean {
  if (!modelId) return false;
  try {
    const parts = JSON.parse(modelId);
    return Array.isArray(parts) && parts.length === 3 && parts[0] === provider.id;
  } catch {
    return false;
  }
}

export function effortLabels(zh: boolean): Record<string, string> {
  return zh ? { none: "关闭", low: "低", medium: "中", high: "高", max: "极限" }
    : { none: "Off", low: "Low", medium: "Medium", high: "High", max: "Max" };
}
