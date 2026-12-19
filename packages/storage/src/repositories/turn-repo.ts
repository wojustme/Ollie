/**
 * @fileoverview 轮次、文件足迹、工具审批与 L1 压缩检查点仓储（Turn Artifacts Repository）。
 *
 * 架构定位：
 * - 统一管理与单轮执行强关联的四张投影表：
 *   1. `turns`：完整持久化轮次状态、提示词、附件引用（`attachments_json`）、工具活动时间线
 *      （`tool_activities_json`）、思考过程（`thinking_text`）、回答文本、Git 快照与 Token 遥测；
 *   2. `turn_footprints`：跨 Agent 接力所需的确定性文件/命令足迹微摘要；
 *   3. `approvals`：多端联动工具权限审批单；
 *   4. `compaction_checkpoints`：Cold L1 异步历史摘要检查点及同纪元旧检查点替代逻辑。
 */

import type { DatabaseSync } from "node:sqlite";
import type {
  AmbientMessage,
  ApprovalOption,
  ApprovalRecord,
  CompactionCheckpointRecord,
  DecisionSurface,
  TokenUsage,
  TurnArtifactFootprint,
  TurnAttachmentRef,
  TurnPlanStep,
  TurnRecord,
  TurnToolActivity,
  UserQuestionItem,
  UserQuestionRecord,
} from "@ollie/contracts";

/** SQLite `turns` 表原始行结构。 */
type TurnRow = {
  turn_id: string;
  thread_id: string;
  parent_turn_id: string | null;
  seq: number;
  state: TurnRecord["state"];
  agent_id: string;
  account_id: string | null;
  model_id: string;
  reasoning_effort: string | null;
  agent_mode: string | null;
  execution_mode: TurnRecord["executionMode"];
  prompt_text: string;
  steering_json: string;
  ambient_json: string;
  attachments_json: string | null;
  tool_activities_json: string | null;
  plan_steps_json: string | null;
  cooldown_reset_at: string | null;
  thinking_text: string | null;
  answer_text: string;
  pre_git_ref: string | null;
  post_git_ref: string | null;
  usage_json: string | null;
  failure_reason: string | null;
  created_by: string;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

const TURN_SELECT_COLUMNS = `
  turn_id, thread_id, parent_turn_id, seq, state, agent_id, account_id, model_id,
  reasoning_effort, agent_mode,
  execution_mode, prompt_text, steering_json, ambient_json, attachments_json, tool_activities_json,
  plan_steps_json, cooldown_reset_at,
  thinking_text, answer_text, pre_git_ref, post_git_ref, usage_json, failure_reason,
  created_by, created_at, started_at, completed_at
`;

/** 将 SQLite 原始轮次行反序列化为领域 {@link TurnRecord} 对象。 */
function mapTurnRow(r: TurnRow): TurnRecord {
  const attachments = JSON.parse(r.attachments_json || "[]") as TurnAttachmentRef[];
  const toolActivities = JSON.parse(r.tool_activities_json || "[]") as TurnToolActivity[];
  const planSteps = JSON.parse(r.plan_steps_json || "[]") as TurnPlanStep[];
  return {
    turnId: r.turn_id,
    threadId: r.thread_id,
    parentTurnId: r.parent_turn_id,
    seq: Number(r.seq),
    state: r.state,
    agentId: r.agent_id,
    accountId: r.account_id,
    modelId: r.model_id,
    reasoningEffort: r.reasoning_effort,
    agentMode: r.agent_mode,
    executionMode: r.execution_mode,
    promptText: r.prompt_text,
    steering: JSON.parse(r.steering_json) as string[],
    ambientMessages: JSON.parse(r.ambient_json) as AmbientMessage[],
    attachments,
    toolActivities,
    ...(planSteps.length > 0 ? { planSteps } : {}),
    ...(r.cooldown_reset_at ? { cooldownResetAt: r.cooldown_reset_at } : {}),
    thinkingText: r.thinking_text ?? "",
    answerText: r.answer_text,
    preGitRef: r.pre_git_ref,
    postGitRef: r.post_git_ref,
    usage: r.usage_json ? (JSON.parse(r.usage_json) as TokenUsage) : null,
    failureReason: r.failure_reason,
    createdBy: r.created_by,
    createdAt: r.created_at,
    startedAt: r.started_at,
    completedAt: r.completed_at,
  };
}

/** 新增或按 `turn_id` 幂等更新对话轮次投影（完整持久化附件、工具活动、计划步骤与思考过程）。 */
export function upsertTurn(db: DatabaseSync, turn: TurnRecord): void {
  db.prepare(
    `INSERT INTO turns (
      turn_id, thread_id, parent_turn_id, seq, state, agent_id, account_id, model_id,
      reasoning_effort, agent_mode,
      execution_mode, prompt_text, steering_json, ambient_json, attachments_json, tool_activities_json,
      plan_steps_json, cooldown_reset_at,
      thinking_text, answer_text, pre_git_ref, post_git_ref, usage_json, failure_reason, created_by, created_at, started_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(turn_id) DO UPDATE SET
      state = excluded.state,
      account_id = excluded.account_id,
      reasoning_effort = excluded.reasoning_effort,
      agent_mode = excluded.agent_mode,
      execution_mode = excluded.execution_mode,
      steering_json = excluded.steering_json,
      attachments_json = excluded.attachments_json,
      tool_activities_json = excluded.tool_activities_json,
      plan_steps_json = excluded.plan_steps_json,
      cooldown_reset_at = excluded.cooldown_reset_at,
      thinking_text = excluded.thinking_text,
      answer_text = excluded.answer_text,
      pre_git_ref = excluded.pre_git_ref,
      post_git_ref = excluded.post_git_ref,
      usage_json = excluded.usage_json,
      failure_reason = excluded.failure_reason,
      started_at = excluded.started_at,
      completed_at = excluded.completed_at`,
  ).run(
    turn.turnId,
    turn.threadId,
    turn.parentTurnId,
    turn.seq,
    turn.state,
    turn.agentId,
    turn.accountId,
    turn.modelId,
    turn.reasoningEffort ?? null,
    turn.agentMode ?? null,
    turn.executionMode,
    turn.promptText,
    JSON.stringify(turn.steering),
    JSON.stringify(turn.ambientMessages),
    JSON.stringify(turn.attachments ?? []),
    JSON.stringify(turn.toolActivities ?? []),
    JSON.stringify(turn.planSteps ?? []),
    turn.cooldownResetAt ?? null,
    turn.thinkingText ?? "",
    turn.answerText,
    turn.preGitRef,
    turn.postGitRef,
    turn.usage ? JSON.stringify(turn.usage) : null,
    turn.failureReason,
    turn.createdBy,
    turn.createdAt,
    turn.startedAt,
    turn.completedAt,
  );
}

/** 加载全库轮次投影（按 `thread_id ASC, seq ASC` 排序，用于守护进程启动水合）。 */
export function listAllTurns(db: DatabaseSync): TurnRecord[] {
  const rows = db
    .prepare(`SELECT ${TURN_SELECT_COLUMNS} FROM turns ORDER BY thread_id ASC, seq ASC`)
    .all() as TurnRow[];
  return rows.map(mapTurnRow);
}

/** 按 `seq ASC` 顺序查询指定会话下的全部轮次投影。 */
export function listTurnsByThread(db: DatabaseSync, threadId: string): TurnRecord[] {
  const rows = db
    .prepare(`SELECT ${TURN_SELECT_COLUMNS} FROM turns WHERE thread_id = ? ORDER BY seq ASC`)
    .all(threadId) as TurnRow[];
  return rows.map(mapTurnRow);
}

/** 新增或更新单轮文件与命令足迹微摘要。 */
export function upsertFootprint(db: DatabaseSync, footprint: TurnArtifactFootprint): void {
  db.prepare(
    `INSERT INTO turn_footprints (
      turn_id, files_read_json, files_changed_json, commands_run_json, summary_line
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(turn_id) DO UPDATE SET
      files_read_json = excluded.files_read_json,
      files_changed_json = excluded.files_changed_json,
      commands_run_json = excluded.commands_run_json,
      summary_line = excluded.summary_line`,
  ).run(
    footprint.turnId,
    JSON.stringify(footprint.filesRead),
    JSON.stringify(footprint.filesChanged),
    JSON.stringify(footprint.commandsRun),
    footprint.summaryLine,
  );
}

/** 加载全库轮次足迹微摘要列表。 */
export function listAllFootprints(db: DatabaseSync): TurnArtifactFootprint[] {
  const rows = db
    .prepare(
      "SELECT turn_id, files_read_json, files_changed_json, commands_run_json, summary_line FROM turn_footprints",
    )
    .all() as {
    turn_id: string;
    files_read_json: string;
    files_changed_json: string;
    commands_run_json: string;
    summary_line: string;
  }[];

  return rows.map((r) => ({
    turnId: r.turn_id,
    filesRead: JSON.parse(r.files_read_json) as string[],
    filesChanged: JSON.parse(r.files_changed_json) as TurnArtifactFootprint["filesChanged"],
    commandsRun: JSON.parse(r.commands_run_json) as TurnArtifactFootprint["commandsRun"],
    summaryLine: r.summary_line,
  }));
}

/** 新增或更新多端工具权限审批单投影。 */
export function upsertApproval(db: DatabaseSync, approval: ApprovalRecord): void {
  db.prepare(
    `INSERT INTO approvals (
      approval_id, short_code, thread_id, turn_id, tool_name, target_summary, risk_detail_json,
      options_json, status, decided_by, decision_surface, decision_reason, selected_option_id, expires_at, created_at, decided_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(approval_id) DO UPDATE SET
      status = excluded.status,
      decided_by = excluded.decided_by,
      decision_surface = excluded.decision_surface,
      decision_reason = excluded.decision_reason,
      selected_option_id = excluded.selected_option_id,
      decided_at = excluded.decided_at`,
  ).run(
    approval.approvalId,
    approval.shortCode,
    approval.threadId,
    approval.turnId,
    approval.toolName,
    approval.targetSummary,
    JSON.stringify(approval.riskDetail),
    JSON.stringify(approval.options ?? []),
    approval.status,
    approval.decidedBy,
    approval.decisionSurface,
    approval.decisionReason,
    approval.selectedOptionId ?? null,
    approval.expiresAt,
    approval.createdAt,
    approval.decidedAt,
  );
}

/** 按创建时间升序加载所有待决（`status = 'pending'`）的工具权限审批单。 */
export function listPendingApprovals(db: DatabaseSync): ApprovalRecord[] {
  const rows = db
    .prepare(
      `SELECT approval_id, short_code, thread_id, turn_id, tool_name, target_summary, risk_detail_json,
              options_json, status, decided_by, decision_surface, decision_reason, selected_option_id, expires_at, created_at, decided_at
       FROM approvals WHERE status = 'pending' ORDER BY created_at ASC`,
    )
    .all() as {
    approval_id: string;
    short_code: string;
    thread_id: string;
    turn_id: string;
    tool_name: string;
    target_summary: string;
    risk_detail_json: string;
    options_json: string | null;
    status: ApprovalRecord["status"];
    decided_by: string | null;
    decision_surface: ApprovalRecord["decisionSurface"];
    decision_reason: string | null;
    selected_option_id: string | null;
    expires_at: string;
    created_at: string;
    decided_at: string | null;
  }[];

  return rows.map((r) => {
    const options = JSON.parse(r.options_json || "[]") as ApprovalOption[];
    return {
      approvalId: r.approval_id,
      shortCode: r.short_code,
      threadId: r.thread_id,
      turnId: r.turn_id,
      toolName: r.tool_name,
      targetSummary: r.target_summary,
      riskDetail: JSON.parse(r.risk_detail_json) as Record<string, unknown>,
      ...(options.length > 0 ? { options } : {}),
      status: r.status,
      decidedBy: r.decided_by,
      decisionSurface: r.decision_surface,
      decisionReason: r.decision_reason,
      selectedOptionId: r.selected_option_id ?? null,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      decidedAt: r.decided_at,
    };
  });
}

/** 新增或更新结构化用户追问投影记录。 */
export function upsertQuestion(db: DatabaseSync, question: UserQuestionRecord): void {
  db.prepare(
    `INSERT INTO questions (
      question_id, short_code, thread_id, turn_id, title, questions_json,
      status, answers_json, answered_by, decision_surface, expires_at, created_at, answered_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(question_id) DO UPDATE SET
      status = excluded.status,
      answers_json = excluded.answers_json,
      answered_by = excluded.answered_by,
      decision_surface = excluded.decision_surface,
      answered_at = excluded.answered_at`,
  ).run(
    question.questionId,
    question.shortCode,
    question.threadId,
    question.turnId,
    question.title ?? null,
    JSON.stringify(question.questions),
    question.status,
    question.answers ? JSON.stringify(question.answers) : null,
    question.answeredBy ?? null,
    question.decisionSurface ?? null,
    question.expiresAt,
    question.createdAt,
    question.answeredAt ?? null,
  );
}

/** 按创建时间升序加载所有待作答的结构化用户追问。 */
export function listPendingQuestions(db: DatabaseSync): UserQuestionRecord[] {
  const rows = db
    .prepare(
      `SELECT question_id, short_code, thread_id, turn_id, title, questions_json,
              status, answers_json, answered_by, decision_surface, expires_at, created_at, answered_at
       FROM questions WHERE status = 'pending' ORDER BY created_at ASC`,
    )
    .all() as {
    question_id: string;
    short_code: string;
    thread_id: string;
    turn_id: string;
    title: string | null;
    questions_json: string;
    status: UserQuestionRecord["status"];
    answers_json: string | null;
    answered_by: string | null;
    decision_surface: DecisionSurface | null;
    expires_at: string;
    created_at: string;
    answered_at: string | null;
  }[];

  return rows.map((r) => ({
    questionId: r.question_id,
    shortCode: r.short_code,
    threadId: r.thread_id,
    turnId: r.turn_id,
    ...(r.title ? { title: r.title } : {}),
    questions: JSON.parse(r.questions_json) as UserQuestionItem[],
    status: r.status,
    answers: r.answers_json
      ? (JSON.parse(r.answers_json) as Record<string, string | string[]>)
      : null,
    answeredBy: r.answered_by,
    decisionSurface: r.decision_surface,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
    answeredAt: r.answered_at,
  }));
}

/** 新增或更新 Cold L1 历史摘要检查点记录。 */
export function upsertCheckpoint(db: DatabaseSync, checkpoint: CompactionCheckpointRecord): void {
  db.prepare(
    `INSERT INTO compaction_checkpoints (
      checkpoint_id, thread_id, history_epoch, covered_to_turn_id, covered_turn_count,
      source_digest, summary_markdown, saved_tokens, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(checkpoint_id) DO UPDATE SET
      status = excluded.status,
      summary_markdown = excluded.summary_markdown,
      saved_tokens = excluded.saved_tokens`,
  ).run(
    checkpoint.checkpointId,
    checkpoint.threadId,
    checkpoint.historyEpoch,
    checkpoint.coveredToTurnId,
    checkpoint.coveredTurnCount,
    checkpoint.sourceDigest,
    checkpoint.summaryMarkdown,
    checkpoint.savedTokens,
    checkpoint.status,
    checkpoint.createdAt,
  );
}

/** 将同一会话与历史纪元下的旧活跃检查点批量标记为 `superseded`（生成新代 L1 检查点前调用）。 */
export function supersedeCheckpoints(
  db: DatabaseSync,
  threadId: string,
  historyEpoch: number,
): void {
  db.prepare(
    `UPDATE compaction_checkpoints
     SET status = 'superseded'
     WHERE thread_id = ? AND history_epoch = ? AND status = 'active'`,
  ).run(threadId, historyEpoch);
}

/** 查询当前处于活跃态（`status = 'active'`）的 Cold L1 检查点（支持按 `threadId` 过滤）。 */
export function listActiveCheckpoints(
  db: DatabaseSync,
  threadId?: string,
): CompactionCheckpointRecord[] {
  const rows = (
    threadId
      ? db
          .prepare(
            `SELECT checkpoint_id, thread_id, history_epoch, covered_to_turn_id, covered_turn_count,
                    source_digest, summary_markdown, saved_tokens, status, created_at
             FROM compaction_checkpoints WHERE status = 'active' AND thread_id = ? ORDER BY created_at DESC`,
          )
          .all(threadId)
      : db
          .prepare(
            `SELECT checkpoint_id, thread_id, history_epoch, covered_to_turn_id, covered_turn_count,
                    source_digest, summary_markdown, saved_tokens, status, created_at
             FROM compaction_checkpoints WHERE status = 'active' ORDER BY created_at DESC`,
          )
          .all()
  ) as {
    checkpoint_id: string;
    thread_id: string;
    history_epoch: number;
    covered_to_turn_id: string;
    covered_turn_count: number;
    source_digest: string;
    summary_markdown: string;
    saved_tokens: number;
    status: CompactionCheckpointRecord["status"];
    created_at: string;
  }[];

  return rows.map((r) => ({
    checkpointId: r.checkpoint_id,
    threadId: r.thread_id,
    historyEpoch: Number(r.history_epoch),
    coveredToTurnId: r.covered_to_turn_id,
    coveredTurnCount: Number(r.covered_turn_count),
    sourceDigest: r.source_digest,
    summaryMarkdown: r.summary_markdown,
    savedTokens: Number(r.saved_tokens),
    status: r.status,
    createdAt: r.created_at,
  }));
}
