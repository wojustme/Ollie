import { availableEfforts, modelKey, modelProviderLabel, providerLabel, supportedProvider, type LlmConfig, type LlmModel, type LlmProvider } from "./llm.ts";
import type { AgentExecutionMode, AgentModelDescriptor, AttachmentRef, CustomAgentConfig, ProjectRecord, SendMessageInput, TurnRecord } from "./types.ts";
import { isOllieDocument } from "./attachmentBatch.ts";

export const PROJECT_READ_VERSION = 2;
export const PROJECT_EXECUTION_VERSION = 3;

// Only the chat UI opts new messages into the effective session mode. Keep the
// wire default closed and never expand an older queued message's permissions.
type ProjectGrant = Pick<SendMessageInput, "allowProjectRead" | "projectReadVersion">;

export function composerProjectGrant(
  mode: AgentExecutionMode, enabled: boolean, queued?: ProjectGrant,
): ProjectGrant {
  if (!enabled || (queued && !queued.allowProjectRead)) return { allowProjectRead: false };
  if (queued && queued.projectReadVersion !== PROJECT_EXECUTION_VERSION) {
    return { allowProjectRead: true, projectReadVersion: queued.projectReadVersion };
  }
  return {
    allowProjectRead: true,
    projectReadVersion: mode === "plan" ? PROJECT_READ_VERSION : PROJECT_EXECUTION_VERSION,
  };
}

export function executionGrantMatches(
  input: SendMessageInput, model: string | null | undefined, mode: SendMessageInput["executionMode"],
) {
  const execution = input.projectReadVersion === PROJECT_EXECUTION_VERSION;
  if (input.toolGrants !== undefined && !Array.isArray(input.toolGrants)) return false;
  if (input.ollieSkill && (!input.ollieSkill.id || !input.ollieSkill.name || input.agentId !== "ollie" ||
    !input.modelId || input.modelId !== model || !input.executionMode)) return false;
  if (!execution && !input.toolGrants?.length) return true;
  return (!execution || !!input.allowProjectRead) && input.agentId === "ollie" && !!input.modelId && input.modelId === model &&
    input.executionMode === mode && (mode === "supervised" || mode === "accept_edits" || mode === "auto" ||
      (!execution && mode === "plan" && input.toolGrants?.every(group => group === "web") === true));
}

export function isBuiltinContextFull(message?: string | null) {
  return !!message && /^(?:invalid input:\s*)?\[ollie_context_full\]/i.test(message);
}

// A custom CLI created before the built-in agent shipped keeps its original identity.
export function isBuiltinAgent(agentId: string | undefined, customAgents: CustomAgentConfig[]) {
  return agentId === "ollie" && !customAgents.some((agent) => agent.agentId === "ollie");
}

export function builtinDefault(config: LlmConfig, project?: ProjectRecord): string | null {
  return (project?.defaultAgentId === "ollie" && project.defaultModelId) || config.primary || null;
}

export function builtinDefaultEffort(config: LlmConfig, project?: ProjectRecord): string | null {
  const effort = project?.defaultAgentId === "ollie" && project.defaultModelId
    ? project.defaultReasoningEffort : config.reasoningEffort;
  const target = findBuiltinModel(config, builtinDefault(config, project));
  return target && effort && availableEfforts(target.provider, target.model).includes(effort) ? effort : null;
}

export function builtinInputIssue(
  target: ReturnType<typeof findBuiltinModel>, files: readonly AttachmentRef[] = [], effort?: string | null,
) {
  if (!target) return "ollieModelMissing";
  if (effort && !availableEfforts(target.provider, target.model).includes(effort)) return "ollieEffortUnavailable";
  if (!files.length) return null;
  for (const file of files) {
    if (isOllieDocument(file)) continue;
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.mimeType)) return "ollieImageTypes";
    if (!target.model.vision) return "ollieNoAttachments";
    if (target.provider.protocol === "anthropic-messages" && file.sizeBytes > 7_500_000) return "ollieImageSize";
  }
  return null;
}

function parseKey(key?: string | null) {
  if (!key) return null;
  try {
    const parts: unknown = JSON.parse(key);
    return Array.isArray(parts) && parts.length === 3 && parts.every((part) => typeof part === "string")
      ? parts as [string, string, string] : null;
  } catch {
    return null;
  }
}

export function isChatgptModel(key?: string | null): boolean {
  return parseKey(key)?.[0] === "chatgpt";
}

export function limitedChatgptVersion(turn: TurnRecord, customAgents: CustomAgentConfig[]): string | null {
  if (turn.status !== "failed" || !isBuiltinAgent(turn.agentId, customAgents) ||
      !turn.errorMessage?.includes("subscription_sharing_usage_limit_exceeded")) return null;
  const parts = parseKey(turn.modelId);
  return parts?.[0] === "chatgpt" && parts[1] ? parts[1] : null;
}

export function isBuiltinProviderConnected(config: LlmConfig, provider: LlmProvider) {
  if (!supportedProvider(provider) || !provider.connected || !provider.version) return false;
  if (provider.id !== "chatgpt") return true;
  const status = config.chatgpt;
  return !!status?.accounts.some(account => account.id === status.activeId && account.signedIn && account.sharing);
}

// Only new selections may use the default. A missing or revised connection is never a fallback.
export function findBuiltinModel(config: LlmConfig, key?: string | null) {
  const parts = parseKey(key);
  if (!parts) return undefined;
  const [providerId, version, modelId] = parts;
  if (!version) return undefined;
  const provider = config.providers.find((p) => p.id === providerId && p.version === version && isBuiltinProviderConnected(config, p));
  const model = provider?.models.find((m) => m.enabled && m.id === modelId);
  return provider && model && modelKey(provider, model) === key ? { provider, model } : undefined;
}

function displayName(provider: LlmProvider, model: LlmModel) {
  return [modelProviderLabel(provider, model), model.name || model.id].filter(Boolean).join(" · ");
}

export function builtinModelName(config: LlmConfig, key?: string | null): string {
  const found = findBuiltinModel(config, key);
  if (found) return displayName(found.provider, found.model);
  const parts = parseKey(key);
  if (!parts) return "";
  const provider = config.providers.find((p) => p.id === parts[0]);
  return `${provider ? providerLabel(provider) : "Ollie"} · ${parts[2]}`;
}

// Match llm_history: stopped and failed turns can still have a visible reply.
export function sharesHistoryWithNewProvider(
  turns: TurnRecord[] | undefined, provider: LlmProvider, before?: number,
): boolean {
  if (!turns) return false;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!;
    if ((before !== undefined && turn.seq >= before) || turn.status === "running" ||
        !turn.assistantText.trim() || (!turn.prompt.trim() && !turn.attachments?.length && !turn.steeringNotes.some((note) => note.trim()))) continue;
    const key = parseKey(turn.modelId);
    return turn.agentId !== "ollie" || key?.[0] !== provider.id || key[1] !== provider.version;
  }
  return false;
}

export function builtinModels(config: LlmConfig): AgentModelDescriptor[] {
  return config.providers.flatMap((provider) => !isBuiltinProviderConnected(config, provider) ? [] :
    provider.models.filter((model) => model.enabled).map((model) => {
      const id = modelKey(provider, model);
      return {
        id,
        displayName: displayName(provider, model),
        contextWindow: model.context,
        isDefault: id === config.primary,
        supportedEfforts: availableEfforts(provider, model),
        supportedSpeeds: [],
      };
    })
  );
}
