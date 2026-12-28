import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "./commands.ts";
import type { ChatgptStatus } from "./chatgpt.ts";

export type LlmProtocol =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export const deepseekFormats: Partial<Record<LlmProtocol, { name: string; url: string }>> = {
  "openai-completions": { name: "OpenAI", url: "https://api.deepseek.com" },
  "anthropic-messages": { name: "Anthropic", url: "https://api.deepseek.com/anthropic/v1" },
};

export interface LlmModel {
  id: string;
  name: string;
  context: number;
  tools: boolean;
  vision: boolean;
  efforts: string[];
  enabled: boolean;
}

export interface LlmProvider {
  id: string;
  name: string;
  url: string;
  protocol: LlmProtocol;
  version: string;
  connected: boolean;
  models: LlmModel[];
}

export interface LlmConfig {
  providers: LlmProvider[];
  primary: string;
  reasoningEffort: string | null;
  chatgpt?: ChatgptStatus;
}

export function providerLabel(provider: LlmProvider, zh = false): string {
  // A gateway saved before the preset was added may still use its name.
  return provider.id !== "deepseek" && provider.name.toLowerCase() === "deepseek"
    ? provider.name + (zh ? " · 自定义" : " · Custom") : provider.name;
}

export function modelProviderLabel(provider: LlmProvider, model: LlmModel, zh = false): string {
  // "DeepSeek Flash" identifies the official preset on its own. Keep the
  // provider visible on renamed models and on all third-party gateways.
  if (provider.id === "deepseek" && model.name.startsWith("DeepSeek ")) return "";
  return providerLabel(provider, zh);
}

export function supportedEfforts(protocol: LlmProtocol, providerId?: string): string[] {
  if (providerId === "deepseek") return deepseekFormats[protocol] ? ["none", "low", "high", "max"] : [];
  switch (protocol) {
    case "openai-completions":
    case "openai-responses":
    case "anthropic-messages":
    case "google-generative-ai":
      return ["low", "medium", "high"];
    default:
      return [];
  }
}

export function availableEfforts(provider: LlmProvider, model: LlmModel): string[] {
  return supportedEfforts(provider.protocol ?? "openai-completions", provider.id).filter(value => model.efforts?.includes(value));
}

// The version pins the endpoint and credential identity, even when a model ID
// survives a reconnect. Never split compound IDs on user-provided delimiters.
export function modelKey(provider: LlmProvider, model: LlmModel): string {
  return JSON.stringify([provider.id, provider.version, model.id]);
}

export async function getLlmConfig(): Promise<LlmConfig> {
  if (!isTauriRuntime()) return (await import("./llmPreview.ts")).getLlmConfig();
  return invoke("get_llm_config");
}

export async function listLlmModels(provider: LlmProvider, apiKey: string | null = null): Promise<LlmModel[]> {
  if (!isTauriRuntime()) return (await import("./llmPreview.ts")).listLlmModels(provider, apiKey);
  return invoke("list_llm_models", { provider, apiKey });
}

export async function testLlmConnection(provider: LlmProvider, apiKey: string | null, modelId: string): Promise<string> {
  if (!isTauriRuntime()) return (await import("./llmPreview.ts")).testLlmConnection(provider, apiKey, modelId);
  return invoke("test_llm_connection", { provider, apiKey, modelId });
}

export async function saveLlmProvider(provider: LlmProvider, apiKey: string | null = null, ticket: string | null = null): Promise<LlmConfig> {
  if (!isTauriRuntime()) return (await import("./llmPreview.ts")).saveLlmProvider(provider, apiKey, ticket);
  return invoke("save_llm_provider", { provider, apiKey, ticket });
}

export async function disconnectLlmProvider(providerId: string): Promise<LlmConfig> {
  if (!isTauriRuntime()) return (await import("./llmPreview.ts")).disconnectLlmProvider(providerId);
  return invoke("disconnect_llm_provider", { providerId });
}

export async function deleteLlmProvider(providerId: string): Promise<LlmConfig> {
  if (!isTauriRuntime()) return (await import("./llmPreview.ts")).deleteLlmProvider(providerId);
  return invoke("delete_llm_provider", { providerId });
}

export async function setLlmDefaults(primary: string, reasoningEffort: string | null = null): Promise<LlmConfig> {
  if (!isTauriRuntime()) return (await import("./llmPreview.ts")).setLlmDefaults(primary, reasoningEffort);
  return invoke("set_llm_defaults", { primary, reasoningEffort });
}
