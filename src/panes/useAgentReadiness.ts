import { useMemo } from "react";
import { useStoreSelector } from "../ipc/store";
import { getAgentReadiness } from "../utils/agentReadiness";

export function useAgentReadiness() {
  const checked = useStoreSelector((s) => s.doctorChecked);
  const doctorItems = useStoreSelector((s) => s.doctorItems);
  const agentOverrides = useStoreSelector((s) => s.settings.agentOverrides);
  const customAgents = useStoreSelector((s) => s.customAgents);
  const llmConfig = useStoreSelector((s) => s.llmConfig);
  return useMemo(
    () => checked ? getAgentReadiness(doctorItems, { agentOverrides }, customAgents, llmConfig) : null,
    [checked, doctorItems, agentOverrides, customAgents, llmConfig]
  );
}
