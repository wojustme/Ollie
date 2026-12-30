import { useMemo } from "react";
import { useStoreSelector } from "../ipc/store";
import type { AgentDoctorItem, CustomAgentConfig, SshBinding } from "../ipc/types";
import { getSelectableAgents } from "../utils/agents";

const noAgents: AgentDoctorItem[] = [];
const noCustom: CustomAgentConfig[] = [];

// Remote CLI discovery is scoped to a verified SSH identity. Built-in `ollie-agent`
// is deployed and version-verified on every connected SSH host, while honoring the
// desktop's Ollie Agent enabled override.
export function useProjectAgents(
  ssh?: SshBinding | null,
  currentAgentId?: string,
  options?: { includeBuiltin?: boolean }
) {
  const doctorItems = useStoreSelector((s) =>
    ssh ? s.sshAgents.get(ssh.identity) ?? noAgents : s.doctorItems
  );
  const sshConnected = useStoreSelector((s) => !ssh || s.connectedSsh.has(ssh.identity));
  const rawOverrides = useStoreSelector((s) => s.settings.agentOverrides);
  const agentOverrides = useMemo(
    () => (ssh ? (rawOverrides?.ollie ? { ollie: rawOverrides.ollie } : undefined) : rawOverrides),
    [ssh, rawOverrides]
  );
  const customAgents = useStoreSelector((s) => ssh ? noCustom : s.customAgents);
  const allowBuiltin = options?.includeBuiltin ?? !!currentAgentId;
  const includeBuiltin = allowBuiltin && (!ssh || sshConnected || currentAgentId === "ollie");
  const selectableAgents = useMemo(
    () => getSelectableAgents({
      doctorItems, settings: { agentOverrides }, customAgents, currentAgentId,
      includeBuiltin,
    }),
    [doctorItems, agentOverrides, customAgents, currentAgentId, includeBuiltin]
  );
  const doctorReady = useStoreSelector((s) => !!ssh || s.doctorChecked);
  const available = selectableAgents.filter((agent) => agent.installed && !agent.unavailableReason);
  return {
    doctorItems, agentOverrides, customAgents, selectableAgents, doctorReady,
    noInstalledAgents: doctorReady && available.length === 0,
    unavailable: doctorReady && !!currentAgentId && !available.some((agent) => agent.id === currentAgentId),
  };
}
