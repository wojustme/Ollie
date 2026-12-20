/**
 * @fileoverview 三端共享客户端游标同步投影仓库（`OllieClientSyncStore`）。
 *
 * 架构定位（参见 `docs/01-architecture-overview.md` 第 4~5 节）：
 * - 100% 同构复用于 `@ollie/tui`（终端）、`@ollie/web`（浏览器）与 `@ollie/desktop`（Tauri WebView）；
 * - 严格遵守「宿主机状态唯一归属」铁律：客户端绝不自行猜测或落盘业务状态，而是通过
 *   1. `workbench.bootstrap` / `thread.get` 读快照水合；
 *   2. 监听服务端推送的有序 `evt`（携带全局单调递增 `seq`）做幂等归约与游标快进；
 *   3. 断线重连时依据本地最大 `lastSeenSeq` 发起 `sub(afterSeq)` 补推对账，天然支持类 `tmux` 挂起续接。
 */

import type {
  AgentAccountRecord,
  ApprovalRecord,
  CommandEnvelope,
  CompactionCheckpointRecord,
  CustomAgentConfig,
  EventEnvelope,
  OllieCommand,
  ProjectRecord,
  RpcClientFrame,
  RpcServerFrame,
  SurfaceKind,
  ThreadDetailView,
  ThreadRecord,
  TurnArtifactFootprint,
  TurnPlanStep,
  TurnRecord,
  TurnToolActivity,
  UserQuestionRecord,
  WorkbenchBootstrapView,
  WorktreeRecord,
} from "@ollie/contracts";
import {
  buildAnswerQuestionCommand,
  buildApprovalDecisionCommand,
  buildCancelTurnCommand,
  buildDeleteAccountCommand,
  buildInputCommand,
  buildRegisterAccountCommand,
  buildRegisterCustomAgentCommand,
  buildRemoveCustomAgentCommand,
  buildSubscribeFrame,
  buildUpdateAccountCommand,
  buildUpdateApprovalAllowlistCommand,
  buildWorktreeApplyToMainCommand,
  buildWorktreeCommitCommand,
  buildWorktreeMergeCommand,
  buildWorktreeRevertFileCommand,
  type BuildAnswerQuestionCommandOptions,
  type BuildApprovalDecisionCommandOptions,
  type BuildCancelTurnCommandOptions,
  type BuildDeleteAccountCommandOptions,
  type BuildInputCommandOptions,
  type BuildRegisterAccountCommandOptions,
  type BuildRegisterCustomAgentCommandOptions,
  type BuildRemoveCustomAgentCommandOptions,
  type BuildUpdateAccountCommandOptions,
  type BuildUpdateApprovalAllowlistCommandOptions,
  type BuildWorktreeApplyToMainCommandOptions,
  type BuildWorktreeCommitCommandOptions,
  type BuildWorktreeMergeCommandOptions,
  type BuildWorktreeRevertFileCommandOptions,
} from "./command-builders.ts";

/**
 * TUI / Web / Desktop 三端共享的同构客户端投影 Store。
 *
 * 维护项目、会话、轮次、工具足迹、实时工具活动时间线、Cold L1 压缩检查点与待审审批的
 * 内存只读视图，并在每次快照水合或事件归约后通过轻量订阅者列表通知 UI 重渲染。
 */
export class OllieClientSyncStore {
  /** 客户端已消费的最大全局事件序号，用于断线补推（`afterSeq`）及重复事件幂等去重。 */
  private cursorSeq = 0;
  /** 本地单调递增命令序号，确保同一毫秒内构造多条默认幂等键不冲突。 */
  private cmdSeq = 0;
  readonly surface: SurfaceKind;
  readonly projects = new Map<string, ProjectRecord>();
  readonly threads = new Map<string, ThreadRecord>();
  readonly turnsByThread = new Map<string, TurnRecord[]>();
  readonly footprintsByTurn = new Map<string, TurnArtifactFootprint>();
  readonly pendingApprovals = new Map<string, ApprovalRecord>();
  readonly pendingQuestions = new Map<string, UserQuestionRecord>();
  readonly customAgents = new Map<string, CustomAgentConfig>();
  readonly planStepsByTurn = new Map<string, TurnPlanStep[]>();
  readonly checkpointsByThread = new Map<string, CompactionCheckpointRecord[]>();
  readonly toolActivitiesByTurn = new Map<string, TurnToolActivity[]>();
  readonly accounts = new Map<string, AgentAccountRecord>();
  readonly worktrees = new Map<string, WorktreeRecord>();
  activeThreadId: string | null = null;
  /** 是否由用户显式进入「新建草稿态」（`setActiveThread(null)`），防止远端事件或重连快照抢占焦点。 */
  private explicitBlankSelection = false;
  private readonly listeners = new Set<() => void>();

  constructor(surface: SurfaceKind = "web") {
    this.surface = surface;
  }

  /** 返回当前已安全消费的最大事件全局序号。 */
  get lastSeenSeq(): number {
    return this.cursorSeq;
  }

  /** 注册状态变更监听器（返回取消订阅函数）。 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  /** 切换当前激活会话并通知视图刷新（传 `null` 表示显式进入未落盘草稿会话态）。 */
  setActiveThread(threadId: string | null): void {
    this.explicitBlankSelection = threadId === null;
    if (this.activeThreadId !== threadId) {
      this.activeThreadId = threadId;
      this.notify();
    }
  }

  /**
   * 用 `workbench.bootstrap` 返回的工作台快照全量水合本地投影，并向前推进 `cursorSeq`。
   */
  applyBootstrap(view: WorkbenchBootstrapView): void {
    this.projects.clear();
    for (const project of view.projects) {
      this.projects.set(project.projectId, project);
    }
    this.threads.clear();
    for (const thread of view.recentThreads) {
      this.threads.set(thread.threadId, thread);
      if (!this.turnsByThread.has(thread.threadId)) {
        this.turnsByThread.set(thread.threadId, []);
      }
    }
    this.pendingApprovals.clear();
    for (const apr of view.pendingApprovals) {
      if (apr.status === "pending") {
        this.pendingApprovals.set(apr.approvalId, apr);
      }
    }
    this.pendingQuestions.clear();
    for (const qst of view.pendingQuestions ?? []) {
      if (qst.status === "pending") {
        this.pendingQuestions.set(qst.questionId, qst);
      }
    }
    if (view.customAgents) {
      this.customAgents.clear();
      for (const cfg of view.customAgents) {
        this.customAgents.set(cfg.agentId, cfg);
      }
    }
    if (view.checkpoints) {
      this.checkpointsByThread.clear();
      for (const ckpt of view.checkpoints) {
        const list = this.checkpointsByThread.get(ckpt.threadId) ?? [];
        list.push(ckpt);
        this.checkpointsByThread.set(ckpt.threadId, list);
      }
    }
    if (view.accounts) {
      this.accounts.clear();
      for (const account of view.accounts) {
        this.accounts.set(account.accountId, account);
      }
    }
    if (view.worktrees) {
      this.worktrees.clear();
      for (const wt of view.worktrees) {
        this.worktrees.set(wt.worktreeId, wt);
      }
    }
    if (this.explicitBlankSelection) {
      this.activeThreadId = null;
    } else if (!this.activeThreadId || !this.threads.has(this.activeThreadId)) {
      this.activeThreadId = view.recentThreads[0]?.threadId ?? null;
    }
    if (view.currentSeq > this.cursorSeq) {
      this.cursorSeq = view.currentSeq;
    }
    this.notify();
  }

  /**
   * 用 `thread.get` 返回的单会话详情水合轮次列表、历史工具活动、足迹、待审审批及 L1 检查点。
   */
  applyThreadDetail(detail: ThreadDetailView): void {
    this.threads.set(detail.thread.threadId, detail.thread);
    this.turnsByThread.set(detail.thread.threadId, [...detail.turns]);
    for (const turn of detail.turns) {
      // 仅当持久化轮次携带工具活动时覆写，避免运行中拉取详情时误清空内存中的实时流式活动
      if (turn.toolActivities && turn.toolActivities.length > 0) {
        this.toolActivitiesByTurn.set(turn.turnId, [...turn.toolActivities]);
      }
      if (turn.planSteps && turn.planSteps.length > 0) {
        this.planStepsByTurn.set(turn.turnId, [...turn.planSteps]);
      }
    }
    for (const [turnId, fp] of Object.entries(detail.footprints)) {
      this.footprintsByTurn.set(turnId, fp);
    }
    for (const apr of detail.pendingApprovals) {
      if (apr.status === "pending") {
        this.pendingApprovals.set(apr.approvalId, apr);
      }
    }
    for (const qst of detail.pendingQuestions ?? []) {
      if (qst.status === "pending") {
        this.pendingQuestions.set(qst.questionId, qst);
      }
    }
    for (const child of detail.childThreads ?? []) {
      this.threads.set(child.threadId, child);
      if (!this.turnsByThread.has(child.threadId)) {
        this.turnsByThread.set(child.threadId, []);
      }
    }
    if (detail.checkpoints) {
      this.checkpointsByThread.set(detail.thread.threadId, [...detail.checkpoints]);
    }
    if (detail.worktree) {
      this.worktrees.set(detail.worktree.worktreeId, detail.worktree);
    }
    this.notify();
  }

  /** 获取指定父会话派生的所有委托子会话列表。 */
  getChildThreads(parentThreadId: string): ThreadRecord[] {
    return [...this.threads.values()].filter((t) => t.parentThreadId === parentThreadId);
  }

  /** 获取指定会话当前绑定的 Git Worktree 记录（未绑定时返回 `null`）。 */
  getThreadWorktree(threadId: string): WorktreeRecord | null {
    const thread = this.threads.get(threadId);
    if (thread?.worktreeId) {
      const byId = this.worktrees.get(thread.worktreeId);
      if (byId) return byId;
    }
    for (const wt of this.worktrees.values()) {
      if (wt.threadId === threadId && wt.status === "active") {
        return wt;
      }
    }
    return null;
  }

  /** 用 `accounts.list` 查询返回的全量 BYOS 账号快照替换本地投影并通知订阅者。 */
  applyAccountsList(accounts: readonly AgentAccountRecord[]): void {
    this.accounts.clear();
    for (const account of accounts) {
      this.accounts.set(account.accountId, account);
    }
    this.notify();
  }

  /** 构造携带当前 `lastSeenSeq` 的 `sub` 订阅帧，用于建连或重连后的增量事件补推。 */
  buildSubscribeFrame(requestId: string, scopes: string[] = ["workbench"]): RpcClientFrame {
    return buildSubscribeFrame(this.cursorSeq, requestId, scopes);
  }

  /**
   * 构造用户输入命令：若目标会话正处于运行中自动构造 `turn.steer`，否则构造 `turn.submit`。
   */
  buildInputCommand(options: BuildInputCommandOptions): CommandEnvelope<OllieCommand> {
    const thread = this.threads.get(options.threadId);
    return buildInputCommand(options, thread?.runningTurnId ?? null);
  }

  /** 构造中止指定轮次的 `turn.cancel` 命令信封。 */
  buildCancelTurnCommand(
    threadId: string,
    turnId: string,
    reason = "Cancelled by user",
    options?: BuildCancelTurnCommandOptions,
  ): CommandEnvelope<Extract<OllieCommand, { type: "turn.cancel" }>> {
    this.cmdSeq += 1;
    const fallbackKey = `cancel_${turnId}_${Date.now()}_${this.cmdSeq}`;
    return buildCancelTurnCommand(threadId, turnId, reason, options, fallbackKey);
  }

  /** 构造多端审批裁决命令（`approval.decide`）。 */
  buildApprovalDecisionCommand(
    options: BuildApprovalDecisionCommandOptions,
  ): CommandEnvelope<OllieCommand> {
    return buildApprovalDecisionCommand(options);
  }

  /** 构造结构化用户追问作答命令（`question.answer`）。 */
  buildAnswerQuestionCommand(
    options: BuildAnswerQuestionCommandOptions,
  ): CommandEnvelope<Extract<OllieCommand, { type: "question.answer" }>> {
    return buildAnswerQuestionCommand(options);
  }

  /** 构造注册自定义本地 Agent 命令（`agent.register_custom`）。 */
  buildRegisterCustomAgentCommand(
    options: BuildRegisterCustomAgentCommandOptions,
  ): CommandEnvelope<Extract<OllieCommand, { type: "agent.register_custom" }>> {
    return buildRegisterCustomAgentCommand(options);
  }

  /** 构造移除自定义本地 Agent 命令（`agent.remove_custom`）。 */
  buildRemoveCustomAgentCommand(
    options: BuildRemoveCustomAgentCommandOptions,
  ): CommandEnvelope<Extract<OllieCommand, { type: "agent.remove_custom" }>> {
    return buildRemoveCustomAgentCommand(options);
  }

  /** 构造 BYOS 账号注册命令（`account.register`）。 */
  buildRegisterAccountCommand(
    options: BuildRegisterAccountCommandOptions,
  ): CommandEnvelope<Extract<OllieCommand, { type: "account.register" }>> {
    return buildRegisterAccountCommand(options);
  }

  /** 构造 BYOS 账号更新命令（`account.update`）。 */
  buildUpdateAccountCommand(
    options: BuildUpdateAccountCommandOptions,
  ): CommandEnvelope<Extract<OllieCommand, { type: "account.update" }>> {
    return buildUpdateAccountCommand(options);
  }

  /** 构造 BYOS 账号删除命令（`account.delete`）。 */
  buildDeleteAccountCommand(
    options: BuildDeleteAccountCommandOptions,
  ): CommandEnvelope<Extract<OllieCommand, { type: "account.delete" }>> {
    return buildDeleteAccountCommand(options);
  }

  /** 构造将 Worktree 补丁应用回主工作区命令（`worktree.apply_to_main`）。 */
  buildWorktreeApplyToMainCommand(
    options: BuildWorktreeApplyToMainCommandOptions,
  ): CommandEnvelope<Extract<OllieCommand, { type: "worktree.apply_to_main" }>> {
    return buildWorktreeApplyToMainCommand(options);
  }

  /** 构造提交 Worktree 改动命令（`worktree.commit`）。 */
  buildWorktreeCommitCommand(
    options: BuildWorktreeCommitCommandOptions,
  ): CommandEnvelope<Extract<OllieCommand, { type: "worktree.commit" }>> {
    return buildWorktreeCommitCommand(options);
  }

  /** 构造合并 Worktree 分支命令（`worktree.merge`）。 */
  buildWorktreeMergeCommand(
    options: BuildWorktreeMergeCommandOptions,
  ): CommandEnvelope<Extract<OllieCommand, { type: "worktree.merge" }>> {
    return buildWorktreeMergeCommand(options);
  }

  /** 构造回退单文件改动命令（`worktree.revert_file`）。 */
  buildWorktreeRevertFileCommand(
    options: BuildWorktreeRevertFileCommandOptions,
  ): CommandEnvelope<Extract<OllieCommand, { type: "worktree.revert_file" }>> {
    return buildWorktreeRevertFileCommand(options);
  }

  /** 构造更新会话级自动审批白名单命令（`thread.update_approval_allowlist`）。 */
  buildUpdateApprovalAllowlistCommand(
    options: BuildUpdateApprovalAllowlistCommandOptions,
  ): CommandEnvelope<Extract<OllieCommand, { type: "thread.update_approval_allowlist" }>> {
    return buildUpdateApprovalAllowlistCommand(options);
  }

  /**
   * 处理从 WebSocket RPC 收到的服务端帧：
   * - `evt`：交给 {@link applyEvent} 执行幂等去重与投影归约；
   * - `sub_ack`：同步服务端最新水位 `currentSeq`，确保后续重连游标准确。
   */
  applyServerFrame(frame: RpcServerFrame): void {
    if (frame.type === "evt") {
      this.applyEvent(frame.envelope);
    } else if (frame.type === "sub_ack") {
      if (frame.currentSeq > this.cursorSeq) {
        this.cursorSeq = frame.currentSeq;
        this.notify();
      }
    }
  }

  /**
   * 领域事件投影归约器。
   *
   * 幂等去重不变式：所有 `envelope.seq <= this.cursorSeq` 的历史/重复推送事件一律直接忽略，
   * 防止重连补推与实时广播交叠时出现流式文本重复拼接或状态回退。
   */
  private applyEvent(envelope: EventEnvelope): void {
    if (envelope.seq <= this.cursorSeq) {
      return;
    }
    this.cursorSeq = envelope.seq;

    const { event, createdAt, actorId } = envelope;
    switch (event.type) {
      case "project.created":
      case "project.updated":
        this.projects.set(event.project.projectId, event.project);
        break;

      case "project.deleted": {
        this.projects.delete(event.projectId);
        // 与服务端 SQLite 投影保持一致：删除项目后将归属会话保留并转为无项目 Scratch 会话
        for (const [threadId, thread] of this.threads) {
          if (thread.projectId === event.projectId) {
            this.threads.set(threadId, {
              ...thread,
              projectId: null,
              worktreeId: null,
              updatedAt: createdAt,
            });
          }
        }
        break;
      }

      case "thread.created":
        this.threads.set(event.thread.threadId, event.thread);
        if (!this.turnsByThread.has(event.thread.threadId)) {
          this.turnsByThread.set(event.thread.threadId, []);
        }
        if (!this.activeThreadId && !this.explicitBlankSelection) {
          this.activeThreadId = event.thread.threadId;
        }
        break;

      case "thread.agent_switched": {
        const current = this.threads.get(event.threadId);
        if (current) {
          this.threads.set(event.threadId, {
            ...current,
            preferredAgent: event.agentId,
            preferredModel: event.modelId,
            ...(event.reasoningEffort !== undefined
              ? { preferredReasoningEffort: event.reasoningEffort }
              : {}),
            ...(event.agentMode !== undefined ? { preferredAgentMode: event.agentMode } : {}),
            ...(event.previousBuildMode !== undefined
              ? { previousBuildMode: event.previousBuildMode }
              : {}),
            version: event.version,
            updatedAt: createdAt,
          });
        }
        break;
      }

      case "thread.project_assigned": {
        const current = this.threads.get(event.threadId);
        if (current) {
          this.threads.set(event.threadId, {
            ...current,
            projectId: event.projectId,
            worktreeId: null,
            version: event.version,
            updatedAt: createdAt,
          });
        }
        break;
      }

      case "thread.renamed": {
        const current = this.threads.get(event.threadId);
        if (current) {
          this.threads.set(event.threadId, {
            ...current,
            title: event.title,
            version: event.version,
            updatedAt: createdAt,
          });
        }
        break;
      }

      case "thread.deleted": {
        // 清理该会话关联的所有子表投影并自动切换激活会话，防止 UI 引用悬空 threadId
        const removedTurns = this.turnsByThread.get(event.threadId) ?? [];
        for (const turn of removedTurns) {
          this.footprintsByTurn.delete(turn.turnId);
          this.toolActivitiesByTurn.delete(turn.turnId);
          this.planStepsByTurn.delete(turn.turnId);
        }
        for (const [approvalId, apr] of this.pendingApprovals) {
          if (apr.threadId === event.threadId) {
            this.pendingApprovals.delete(approvalId);
          }
        }
        for (const [questionId, qst] of this.pendingQuestions) {
          if (qst.threadId === event.threadId) {
            this.pendingQuestions.delete(questionId);
          }
        }
        for (const [worktreeId, wt] of this.worktrees) {
          if (wt.threadId === event.threadId) {
            this.worktrees.delete(worktreeId);
          }
        }
        this.threads.delete(event.threadId);
        this.turnsByThread.delete(event.threadId);
        this.checkpointsByThread.delete(event.threadId);
        if (this.activeThreadId === event.threadId) {
          const next = this.threads.values().next().value as ThreadRecord | undefined;
          this.activeThreadId = next?.threadId ?? null;
        }
        break;
      }

      case "thread.worktree_bound": {
        this.worktrees.set(event.worktree.worktreeId, event.worktree);
        const current = this.threads.get(event.threadId);
        if (current) {
          this.threads.set(event.threadId, {
            ...current,
            worktreeId: event.worktree.worktreeId,
            updatedAt: createdAt,
          });
        }
        break;
      }

      case "thread.approval_allowlist_updated": {
        const current = this.threads.get(event.threadId);
        if (current) {
          this.threads.set(event.threadId, {
            ...current,
            approvalAllowlist: [...event.patterns],
            version: event.version,
            updatedAt: createdAt,
          });
        }
        break;
      }

      case "thread.compaction_created": {
        // 新代检查点生效时，立即将同会话、同历史纪元的旧活跃检查点标记为 superseded
        const existing = this.checkpointsByThread.get(event.checkpoint.threadId) ?? [];
        const updated = existing
          .filter((c) => c.checkpointId !== event.checkpoint.checkpointId)
          .map((c) =>
            c.status === "active" && c.historyEpoch === event.checkpoint.historyEpoch
              ? { ...c, status: "superseded" as const }
              : c,
          );
        updated.unshift(event.checkpoint);
        this.checkpointsByThread.set(event.checkpoint.threadId, updated);
        break;
      }

      case "thread.history_rolled_back": {
        const current = this.threads.get(event.threadId);
        if (current) {
          this.threads.set(event.threadId, {
            ...current,
            activeTurnId: event.targetTurnId,
            historyEpoch: event.newHistoryEpoch,
            nativeSessionKey: null,
            nativeSessionRef: null,
            updatedAt: createdAt,
          });
        }
        const turns = this.turnsByThread.get(event.threadId) ?? [];
        const discarded = new Set(event.discardedTurnIds);
        this.turnsByThread.set(
          event.threadId,
          turns.map((t) => (discarded.has(t.turnId) ? { ...t, state: "discarded" } : t)),
        );
        // 防幽灵回流：同步在客户端令旧 historyEpoch 的 L1 压缩检查点失效
        const ckpts = this.checkpointsByThread.get(event.threadId);
        if (ckpts) {
          this.checkpointsByThread.set(
            event.threadId,
            ckpts.map((c) =>
              c.status === "active" && c.historyEpoch < event.newHistoryEpoch
                ? { ...c, status: "superseded" }
                : c,
            ),
          );
        }
        break;
      }

      case "turn.queued": {
        const list = [...(this.turnsByThread.get(event.threadId) ?? [])];
        if (!list.some((t) => t.turnId === event.turnId)) {
          list.push({
            turnId: event.turnId,
            threadId: event.threadId,
            parentTurnId: event.parentTurnId,
            seq: event.seq,
            state: "queued",
            agentId: event.agentId,
            accountId: null,
            modelId: event.modelId,
            ...(event.reasoningEffort !== undefined
              ? { reasoningEffort: event.reasoningEffort }
              : {}),
            ...(event.agentMode !== undefined ? { agentMode: event.agentMode } : {}),
            executionMode: "platform_replay",
            promptText: event.promptText,
            steering: [],
            ambientMessages: event.ambientMessages,
            ...(event.attachments && event.attachments.length > 0
              ? { attachments: event.attachments }
              : {}),
            answerText: "",
            preGitRef: null,
            postGitRef: null,
            usage: null,
            failureReason: null,
            createdBy: actorId,
            createdAt,
            startedAt: null,
            completedAt: null,
          });
        }
        this.turnsByThread.set(event.threadId, list);
        const th = this.threads.get(event.threadId);
        if (th) {
          this.threads.set(event.threadId, { ...th, activeTurnId: event.turnId, updatedAt: createdAt });
        }
        break;
      }

      case "turn.started": {
        this.updateTurn(event.threadId, event.turnId, (turn) => ({
          ...turn,
          state: "running",
          accountId: event.accountId,
          executionMode: event.executionMode,
          preGitRef: event.preGitRef,
          startedAt: createdAt,
        }));
        const th = this.threads.get(event.threadId);
        if (th) {
          this.threads.set(event.threadId, {
            ...th,
            runningTurnId: event.turnId,
            nativeSessionRef: event.nativeSessionRef,
            nativeSessionKey: event.nativeSessionKey,
            updatedAt: createdAt,
          });
        }
        break;
      }

      case "turn.steered": {
        this.updateTurn(event.threadId, event.turnId, (turn) => ({
          ...turn,
          steering: [...turn.steering, event.steeringText],
        }));
        break;
      }

      case "turn.stream_delta": {
        this.updateTurn(event.threadId, event.turnId, (turn) => ({
          ...turn,
          answerText: turn.answerText + event.deltaText,
        }));
        break;
      }

      case "turn.thinking_delta": {
        this.updateTurn(event.threadId, event.turnId, (turn) => ({
          ...turn,
          thinkingText: (turn.thinkingText ?? "") + event.deltaText,
        }));
        break;
      }

      case "turn.tool_activity": {
        // 按 callId 幂等 Upsert，将工具调用从 running 平滑过渡到 completed / failed 而不产生重复项
        const current = [...(this.toolActivitiesByTurn.get(event.turnId) ?? [])];
        const idx = current.findIndex((a) => a.callId === event.activity.callId);
        if (idx >= 0) {
          current[idx] = event.activity;
        } else {
          current.push(event.activity);
        }
        this.toolActivitiesByTurn.set(event.turnId, current);
        break;
      }

      case "turn.tool_output_delta": {
        const current = [...(this.toolActivitiesByTurn.get(event.turnId) ?? [])];
        const idx = current.findIndex((a) => a.callId === event.callId);
        if (idx >= 0) {
          const prev = current[idx]!;
          current[idx] = {
            ...prev,
            outputPreview: `${prev.outputPreview ?? ""}${event.deltaText}`.slice(-4000),
          };
          this.toolActivitiesByTurn.set(event.turnId, current);
        }
        break;
      }

      case "turn.plan_updated": {
        this.planStepsByTurn.set(event.turnId, [...event.steps]);
        this.updateTurn(event.threadId, event.turnId, (turn) => ({
          ...turn,
          planSteps: [...event.steps],
        }));
        break;
      }

      case "turn.question_requested": {
        this.pendingQuestions.set(event.question.questionId, event.question);
        this.updateTurn(event.question.threadId, event.question.turnId, (turn) => ({
          ...turn,
          state: "awaiting_question",
        }));
        break;
      }

      case "turn.question_answered": {
        this.pendingQuestions.delete(event.questionId);
        this.updateTurn(event.threadId, event.turnId, (turn) =>
          turn.state === "awaiting_question" ? { ...turn, state: "running" } : turn,
        );
        break;
      }

      case "turn.cooldown_waiting": {
        this.updateTurn(event.threadId, event.turnId, (turn) => ({
          ...turn,
          state: "cooldown_waiting",
          cooldownResetAt: event.resetAt,
          failureReason: event.reason,
        }));
        break;
      }

      case "turn.approval_requested": {
        this.pendingApprovals.set(event.approval.approvalId, event.approval);
        this.updateTurn(event.approval.threadId, event.approval.turnId, (turn) => ({
          ...turn,
          state: "awaiting_approval",
        }));
        break;
      }

      case "turn.approval_decided": {
        this.pendingApprovals.delete(event.approvalId);
        this.updateTurn(event.threadId, event.turnId, (turn) => ({
          ...turn,
          state: "running",
        }));
        break;
      }

      case "turn.completed": {
        if (event.toolActivities !== undefined) {
          this.toolActivitiesByTurn.set(event.turnId, [...event.toolActivities]);
        }
        if (event.planSteps !== undefined) {
          this.planStepsByTurn.set(event.turnId, [...event.planSteps]);
        }
        const finalActivities = event.toolActivities ?? this.toolActivitiesByTurn.get(event.turnId);
        const finalPlanSteps = event.planSteps ?? this.planStepsByTurn.get(event.turnId);
        this.updateTurn(event.threadId, event.turnId, (turn) => ({
          ...turn,
          state: "completed",
          answerText: event.answerText,
          ...(event.thinkingText !== undefined ? { thinkingText: event.thinkingText } : {}),
          postGitRef: event.postGitRef,
          usage: event.usage,
          ...(finalActivities !== undefined ? { toolActivities: [...finalActivities] } : {}),
          ...(finalPlanSteps !== undefined ? { planSteps: [...finalPlanSteps] } : {}),
          cooldownResetAt: null,
          completedAt: createdAt,
        }));
        if (event.footprint) {
          this.footprintsByTurn.set(event.turnId, event.footprint);
        }
        const th = this.threads.get(event.threadId);
        if (th && th.runningTurnId === event.turnId) {
          this.threads.set(event.threadId, { ...th, runningTurnId: null, updatedAt: createdAt });
        }
        break;
      }

      case "turn.failed": {
        if (event.toolActivities !== undefined) {
          this.toolActivitiesByTurn.set(event.turnId, [...event.toolActivities]);
        }
        if (event.planSteps !== undefined) {
          this.planStepsByTurn.set(event.turnId, [...event.planSteps]);
        }
        const finalActivities = event.toolActivities ?? this.toolActivitiesByTurn.get(event.turnId);
        const finalPlanSteps = event.planSteps ?? this.planStepsByTurn.get(event.turnId);
        this.updateTurn(event.threadId, event.turnId, (turn) => ({
          ...turn,
          state: "failed",
          failureReason: event.failureReason,
          ...(event.thinkingText !== undefined ? { thinkingText: event.thinkingText } : {}),
          postGitRef: event.postGitRef,
          ...(finalActivities !== undefined ? { toolActivities: [...finalActivities] } : {}),
          ...(finalPlanSteps !== undefined ? { planSteps: [...finalPlanSteps] } : {}),
          cooldownResetAt: null,
          completedAt: createdAt,
        }));
        const th = this.threads.get(event.threadId);
        if (th && th.runningTurnId === event.turnId) {
          this.threads.set(event.threadId, { ...th, runningTurnId: null, updatedAt: createdAt });
        }
        break;
      }

      case "turn.cancelled": {
        for (const [approvalId, apr] of this.pendingApprovals) {
          if (apr.turnId === event.turnId) {
            this.pendingApprovals.delete(approvalId);
          }
        }
        for (const [questionId, qst] of this.pendingQuestions) {
          if (qst.turnId === event.turnId) {
            this.pendingQuestions.delete(questionId);
          }
        }
        this.updateTurn(event.threadId, event.turnId, (turn) => ({
          ...turn,
          state: "cancelled",
          failureReason: event.reason,
          cooldownResetAt: null,
          completedAt: createdAt,
        }));
        const th = this.threads.get(event.threadId);
        if (th && th.runningTurnId === event.turnId) {
          this.threads.set(event.threadId, { ...th, runningTurnId: null, updatedAt: createdAt });
        }
        break;
      }

      case "agent.custom_registered":
        this.customAgents.set(event.agent.agentId, event.agent);
        break;

      case "agent.custom_removed":
        this.customAgents.delete(event.agentId);
        break;

      case "account.registered":
      case "account.updated":
        this.accounts.set(event.account.accountId, event.account);
        break;

      case "account.deleted":
        this.accounts.delete(event.accountId);
        break;

      default:
        break;
    }

    this.notify();
  }

  private updateTurn(
    threadId: string,
    turnId: string,
    updater: (turn: TurnRecord) => TurnRecord,
  ): void {
    const list = this.turnsByThread.get(threadId);
    if (!list) return;
    this.turnsByThread.set(
      threadId,
      list.map((t) => (t.turnId === turnId ? updater(t) : t)),
    );
  }
}
