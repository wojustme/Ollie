import { findBuiltinModel, isBuiltinAgent } from "../ipc/builtin.ts";
import type { LlmConfig } from "../ipc/llm.ts";
import {
  BUILTIN_AGENT_IDS,
  type AgentDoctorItem,
  type AppSettings,
  type CustomAgentConfig,
} from "../ipc/types.ts";
import { isAgentEnabled, isAgentInstalled } from "./agents.ts";

/** Count the same agents as the settings roster, including disabled entries in the total. */
export function getAgentReadiness(
  doctorItems: AgentDoctorItem[],
  settings: Pick<AppSettings, "agentOverrides">,
  customAgents: CustomAgentConfig[],
  llmConfig: LlmConfig
) {
  const ids = new Set([...BUILTIN_AGENT_IDS, "ollie", ...customAgents.map((agent) => agent.agentId)]);
  let ready = 0;
  for (const id of ids) {
    if (!isAgentEnabled(id, settings, customAgents)) continue;
    const available = isBuiltinAgent(id, customAgents)
      ? findBuiltinModel(llmConfig, llmConfig.primary)
      : isAgentInstalled(id, doctorItems);
    if (available) ready++;
  }
  return { ready, total: ids.size };
}
