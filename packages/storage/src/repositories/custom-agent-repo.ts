/**
 * @fileoverview 自定义本地 Agent 注册表与被动式动态模型目录缓存仓储。
 */

import type { DatabaseSync } from "node:sqlite";
import type { CustomAgentConfig } from "@ollie/contracts";

export interface CachedModelCatalogRecord {
  agentId: string;
  models: {
    id: string;
    displayName: string;
    contextWindow: number | null;
    isDefault?: boolean;
    supportedReasoningEfforts?: string[];
    defaultReasoningEffort?: string;
  }[];
  updatedAt: string;
}

export function upsertCustomAgent(
  db: DatabaseSync,
  agent: CustomAgentConfig,
  updatedAt = new Date().toISOString(),
): void {
  db.prepare(
    `INSERT INTO custom_agents (agent_id, config_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(agent_id) DO UPDATE SET
       config_json = excluded.config_json,
       updated_at = excluded.updated_at`,
  ).run(agent.agentId, JSON.stringify({ ...agent, source: agent.source ?? "registered" }), updatedAt);
}

export function listCustomAgents(db: DatabaseSync): CustomAgentConfig[] {
  const rows = db
    .prepare("SELECT config_json FROM custom_agents ORDER BY agent_id ASC")
    .all() as { config_json: string }[];
  return rows.map((r) => JSON.parse(r.config_json) as CustomAgentConfig);
}

export function deleteCustomAgent(db: DatabaseSync, agentId: string): boolean {
  const info = db.prepare("DELETE FROM custom_agents WHERE agent_id = ?").run(agentId);
  return Number(info.changes ?? 0) > 0;
}

export function upsertAgentModelCatalog(
  db: DatabaseSync,
  agentId: string,
  models: CachedModelCatalogRecord["models"],
  updatedAt = new Date().toISOString(),
): void {
  db.prepare(
    `INSERT INTO agent_model_catalogs (agent_id, models_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(agent_id) DO UPDATE SET
       models_json = excluded.models_json,
       updated_at = excluded.updated_at`,
  ).run(agentId, JSON.stringify(models), updatedAt);
}

export function listAgentModelCatalogs(db: DatabaseSync): CachedModelCatalogRecord[] {
  const rows = db
    .prepare("SELECT agent_id, models_json, updated_at FROM agent_model_catalogs ORDER BY agent_id ASC")
    .all() as { agent_id: string; models_json: string; updated_at: string }[];
  return rows.map((r) => ({
    agentId: r.agent_id,
    models: JSON.parse(r.models_json) as CachedModelCatalogRecord["models"],
    updatedAt: r.updated_at,
  }));
}
