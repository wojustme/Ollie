import { isBuiltinProviderConnected } from "../../../ipc/builtin.ts";
import { deepseekFormats, supportedEfforts, supportedProvider, type LlmConfig, type LlmModel, type LlmProtocol, type LlmProvider } from "../../../ipc/llm.ts";

export const deepseekProtocols = Object.keys(deepseekFormats) as LlmProtocol[];

export function protocolLabel(protocol: LlmProtocol, zh: boolean) {
  const format = deepseekFormats[protocol];
  return format ? format.name + (zh ? " 格式" : " format") : protocol;
}

// Both settings pages must agree with chat on the active account and sharing grant.
export function providersForDisplay(config: LlmConfig): LlmProvider[] {
  return config.providers.filter(supportedProvider)
    .map(p => p.connected && !isBuiltinProviderConnected(config, p) ? { ...p, connected: false } : p)
    .sort((a, b) => Number(b.id === "deepseek") - Number(a.id === "deepseek"));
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

export function knownModel(providerId: string, id: string) {
  return providerId === "deepseek" ? deepseekModels.find(m => m.id === id.trim()) : undefined;
}

// The first enabled model becomes the default on the first connection.
// A preset can have several candidates, including the one chosen for testing.
export function modelsForProbe(provider: LlmProvider, probe: LlmModel) {
  const models = provider.models;
  const id = probe.id.trim();
  if (!id) return models;
  const stored = models.find(model => model.id === id);
  if (provider.connected) return stored ? models : [...models, { ...probe, id }];
  return [stored ?? { ...probe, id }, ...models.filter(model => model.id !== id)];
}

export function validModelId(id: string): boolean {
  return /^[^\s\p{Cc}]{1,200}$/u.test(id);
}

export function validModel(model: LlmModel, protocol: LlmProtocol, providerId: string): boolean {
  const supported = supportedEfforts(protocol, providerId);
  const known = knownModel(providerId, model.id);
  return validModelId(model.id) && model.name.trim() === model.name && /^[^\p{Cc}]{1,100}$/u.test(model.name) &&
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
