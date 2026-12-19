/**
 * @fileoverview 多端结构化交互提问门闸（QuestionGate，Fail-Closed 安全设计）。
 *
 * 对应 Claude `AskUserQuestion`、Codex `requestUserInput` 与 ACP 提问请求：
 * 分配 `Q100+` 短码，通过单写管线广播 `turn.question_requested`，等待任意端回答或取消。
 */

import { randomUUID } from "node:crypto";
import type { AgentQuestionOutcome, AgentQuestionRequest } from "@ollie/agent-sdk";
import type { DaemonRuntimeContext } from "./types.ts";

export interface PendingQuestionWaiter {
  readonly threadId: string;
  readonly turnId: string;
  readonly resolve: (outcome: AgentQuestionOutcome) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class QuestionGate {
  private readonly waiters = new Map<string, PendingQuestionWaiter>();
  private nextShortCodeSeq = 100;

  setNextShortCodeSeq(seq: number): void {
    if (Number.isFinite(seq) && seq > this.nextShortCodeSeq) {
      this.nextShortCodeSeq = seq;
    }
  }

  requestQuestion(
    ctx: DaemonRuntimeContext,
    threadId: string,
    turnId: string,
    req: AgentQuestionRequest,
  ): Promise<AgentQuestionOutcome> {
    const questionId = `qst_${randomUUID().slice(0, 10)}`;
    const shortCode = `Q${this.nextShortCodeSeq++}`;
    const timeoutMs = ctx.config.approvalTimeoutMs ?? 5 * 60 * 1000;
    const expiresAt = req.expiresAt ?? new Date(Date.now() + timeoutMs).toISOString();

    ctx.dispatchInternalCommand(
      {
        type: "turn.request_question",
        questionId,
        shortCode,
        threadId,
        turnId,
        questions: [...req.questions],
        expiresAt,
      },
      `qst-req-${questionId}`,
    );

    return new Promise<AgentQuestionOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(questionId);
        ctx.state.pendingQuestions.delete(questionId);
        resolve({ status: "cancelled", answers: {} });
      }, timeoutMs);
      timer.unref();
      this.waiters.set(questionId, { threadId, turnId, resolve, timer });
    });
  }

  resolveAnswer(
    questionId: string,
    status: "answered" | "cancelled",
    answers: Record<string, string | string[]> | null,
  ): void {
    const waiter = this.waiters.get(questionId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.waiters.delete(questionId);
    const normalized: Record<string, string[]> = {};
    if (answers) {
      for (const [k, v] of Object.entries(answers)) {
        normalized[k] = Array.isArray(v) ? v : [v];
      }
    }
    waiter.resolve({
      status,
      answers: normalized,
    });
  }

  cancelWhere(predicate: (waiter: PendingQuestionWaiter) => boolean): void {
    for (const [questionId, waiter] of this.waiters) {
      if (!predicate(waiter)) continue;
      clearTimeout(waiter.timer);
      this.waiters.delete(questionId);
      waiter.resolve({ status: "cancelled", answers: {} });
    }
  }

  shutdownAll(): void {
    for (const waiter of this.waiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ status: "cancelled", answers: {} });
    }
    this.waiters.clear();
  }
}
