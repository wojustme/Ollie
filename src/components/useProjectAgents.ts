import { useMemo } from "react";
import { useStoreSelector } from "../ipc/store";
import type { AgentDoctorItem, CustomAgentConfig, SshBinding } from "../ipc/types";
import { getSelectableAgents } from "../utils/agents";

const noAgents: AgentDoctorItem[] = [];
const noCustom: CustomAgentConfig[] = [];

// Remote CLI discovery is scoped to a verified SSH identity. Never fill
// unavailable or offline remote options with the desktop's CLI settings.
export function useProjectAgents(
  ssh?: SshBinding | null,
  currentAgentId?: string,
  options?: { includeBuiltin?: boolean }
) {
  const doctorItems = useStoreSelector((s) =>
    ssh ? s.sshAgents.get(ssh.identity) ?? noAgents : s.doctorItems
  );
  const agentOverrides = useStoreSelector((s) => ssh ? undefined : s.settings.agentOverrides);
  const customAgents = useStoreSelector((s) => ssh ? noCustom : s.customAgents);
  const allowBuiltin = options?.includeBuiltin ?? !!currentAgentId;
  const selectableAgents = useMemo(
    () => getSelectableAgents({
      doctorItems, settings: { agentOverrides }, customAgents, currentAgentId,
      includeBuiltin: !ssh && allowBuiltin,
    }),
    [doctorItems, agentOverrides, customAgents, currentAgentId, ssh, allowBuiltin]
  );
  const doctorReady = useStoreSelector((s) => !!ssh || s.doctorChecked);
  const available = selectableAgents.filter((agent) => agent.installed && !agent.unavailableReason);
  return {
    doctorItems, agentOverrides, customAgents, selectableAgents, doctorReady,
    noInstalledAgents: doctorReady && available.length === 0,
    unavailable: doctorReady && !!currentAgentId && !available.some((agent) => agent.id === currentAgentId),
  };
}
