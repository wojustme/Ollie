import React from "react";
import { useStoreSelector } from "../ipc/store";
import { getAgentMeta } from "../utils/agents";

interface AgentIconProps {
  agentId: string;
  size?: "sm" | "md";
}

export const AgentIcon: React.FC<AgentIconProps> = React.memo(
  ({ agentId, size = "md" }) => {
    const customAgents = useStoreSelector((s) => s.customAgents);
    const meta = getAgentMeta(agentId, customAgents);
    const px = size === "sm" ? 11 : 13;

    return (
      <span
        className={`agent-icon-wrap${size === "sm" ? " sm" : ""}`}
        style={{ ["--agent-color" as string]: meta.colorVar }}
        title={meta.name}
      >
        <svg
          width={px}
          height={px}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          {agentId === "codex" ? (
            <path
              d="M3 5l3 3-3 3M8.5 11H13"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ) : agentId === "claude" ? (
            <path
              d="M8 2v12M2.8 5l10.4 6M13.2 5L2.8 11"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          ) : agentId === "traex" ? (
            <path
              d="M3 4h10M8 4v9M5.5 13h5"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            />
          ) : agentId === "antigravity" ? (
            <path
              d="M8 2.2L13 13H9.8L8 9.2 6.2 13H3L8 2.2z"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
          ) : agentId === "dsh" ? (
            <path
              d="M3.5 3.5h4.2a4.5 4.5 0 0 1 0 9H3.5v-9z"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinejoin="round"
            />
          ) : (
            <circle
              cx="8"
              cy="8"
              r="4.5"
              stroke="currentColor"
              strokeWidth="1.7"
            />
          )}
        </svg>
      </span>
    );
  }
);

interface AgentBadgeProps {
  agentId: string;
}

export const AgentBadge: React.FC<AgentBadgeProps> = React.memo(
  ({ agentId }) => {
    const customAgents = useStoreSelector((s) => s.customAgents);
    const meta = getAgentMeta(agentId, customAgents);

    return (
      <span
        className="agent-pill"
        style={{ ["--agent-color" as string]: meta.colorVar }}
      >
        <span>{meta.name}</span>
      </span>
    );
  }
);
