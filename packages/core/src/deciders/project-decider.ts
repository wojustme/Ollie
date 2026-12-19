/**
 * @fileoverview 项目聚合纯领域决策器（Project Deciders）。
 *
 * 架构定位（参见 `docs/01-architecture-overview.md` 第 1 节与 `docs/02-storage-and-event-engine.md`）：
 * - 严格无副作用、零 I/O：仅接收当前项目投影与命令信封，校验业务不变式并产出待落盘的 {@link DomainEvent}。
 * - 删除项目时不会销毁其名下会话，而是由存储层与内存投影将原会话转为无项目 Scratch 会话（`projectId = null`），
 *   以防误删项目配置导致用户的历史对话记录丢失。
 */

import {
  clampExecutionModeToCeiling,
  executionModeToLegacyApprovalPolicy,
  normalizeAgentExecutionMode,
  requireInvariant,
  resolveProjectDefaultExecutionMode,
  type AgentExecutionMode,
  type CommandEnvelope,
  type CompactionPolicy,
  type DomainEvent,
  type OllieCommand,
  type ProjectRecord,
} from "@ollie/contracts";

/**
 * 项目可变配置更新纯决策器（处理 `project.update` 命令）。
 *
 * 校验项与行为：
 * - 目标项目必须存在（否则抛 `not_found`）；
 * - 若显式传入 `name`，去空白后不可为空（否则抛 `invalid_input`）；
 * - `compaction` 按字段粒度局部合并，避免 `exactOptionalPropertyTypes` 下误覆盖未传入字段；
 * - 递增乐观版本号 `version` 并写入命令时间戳 `updatedAt`。
 */
export function decideProjectUpdate(
  project: ProjectRecord | null,
  envelope: CommandEnvelope<Extract<OllieCommand, { type: "project.update" }>>,
): DomainEvent[] {
  requireInvariant(project, "not_found", `Project ${envelope.command.projectId} not found`);
  const { command, issuedAt } = envelope;

  let nextName = project.name;
  if (command.name !== undefined) {
    const trimmed = command.name.trim();
    requireInvariant(trimmed.length > 0, "invalid_input", "Project name cannot be empty");
    nextName = trimmed;
  }

  let nextDefaultModel = project.defaultModel;
  if (command.defaultModel !== undefined) {
    const trimmed = command.defaultModel.trim();
    if (trimmed.length > 0) {
      nextDefaultModel = trimmed;
    }
  }

  // 逐项合并部分 CompactionPolicy，保留未修改的既有压缩水位配置
  const mergedCompaction: CompactionPolicy = command.compaction
    ? {
        ...project.compaction,
        ...(command.compaction.enabled !== undefined ? { enabled: command.compaction.enabled } : {}),
        ...(command.compaction.hotTailTurns !== undefined
          ? { hotTailTurns: command.compaction.hotTailTurns }
          : {}),
        ...(command.compaction.warmTailTurns !== undefined
          ? { warmTailTurns: command.compaction.warmTailTurns }
          : {}),
        ...(command.compaction.minHotTailTurns !== undefined
          ? { minHotTailTurns: command.compaction.minHotTailTurns }
          : {}),
        ...(command.compaction.asyncThresholdRatio !== undefined
          ? { asyncThresholdRatio: command.compaction.asyncThresholdRatio }
          : {}),
        ...(command.compaction.syncThresholdRatio !== undefined
          ? { syncThresholdRatio: command.compaction.syncThresholdRatio }
          : {}),
      }
    : project.compaction;

  const nextMaxExecutionMode: AgentExecutionMode | null =
    command.maxExecutionMode !== undefined
      ? command.maxExecutionMode === null
        ? null
        : normalizeAgentExecutionMode(command.maxExecutionMode)
      : project.maxExecutionMode ?? null;

  const requestedDefaultMode: AgentExecutionMode =
    command.defaultExecutionMode !== undefined
      ? normalizeAgentExecutionMode(command.defaultExecutionMode)
      : command.approvalPolicy !== undefined
        ? normalizeAgentExecutionMode(command.approvalPolicy)
        : resolveProjectDefaultExecutionMode(project);

  const nextDefaultExecutionMode = clampExecutionModeToCeiling(
    requestedDefaultMode,
    nextMaxExecutionMode,
  );
  const nextApprovalPolicy =
    command.defaultExecutionMode !== undefined || command.maxExecutionMode !== undefined
      ? executionModeToLegacyApprovalPolicy(nextDefaultExecutionMode)
      : command.approvalPolicy ?? project.approvalPolicy;

  const updated: ProjectRecord = {
    ...project,
    name: nextName,
    defaultAgent: command.defaultAgent ?? project.defaultAgent,
    defaultModel: nextDefaultModel,
    worktreePolicy: command.worktreePolicy ?? project.worktreePolicy,
    approvalPolicy: nextApprovalPolicy,
    defaultExecutionMode: nextDefaultExecutionMode,
    maxExecutionMode: nextMaxExecutionMode,
    systemPrompt: command.systemPrompt ?? project.systemPrompt,
    compaction: mergedCompaction,
    version: project.version + 1,
    updatedAt: issuedAt,
  };

  return [{ type: "project.updated", project: updated }];
}

/**
 * 项目删除纯决策器（处理 `project.delete` 命令）。
 *
 * 目标项目不存在时抛出 `not_found`；成功产出 `project.deleted` 事件，
 * 后续由单写事务投影将名下会话安全降级为无项目 Scratch 会话。
 */
export function decideProjectDelete(
  project: ProjectRecord | null,
  envelope: CommandEnvelope<Extract<OllieCommand, { type: "project.delete" }>>,
): DomainEvent[] {
  requireInvariant(project, "not_found", `Project ${envelope.command.projectId} not found`);
  return [{ type: "project.deleted", projectId: project.projectId }];
}
