import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_COMPACTION_POLICY, type ProjectRecord } from "@ollie/contracts";
import { LOCAL_OWNER_USER_ID, SqliteStateStore } from "../src/index.ts";

test("SqliteStateStore seeds local-owner, commits atomic events+jobs, deduplicates, and replays cursor", () => {
  const store = new SqliteStateStore(":memory:");
  try {
    const owner = store.ensureLocalOwner("2026-12-19T08:00:00.000Z");
    assert.equal(owner.userId, LOCAL_OWNER_USER_ID);
    assert.equal(owner.role, "owner");

    const project: ProjectRecord = {
      projectId: "prj_1",
      slug: "ollie",
      name: "Ollie",
      repoRootPath: "/tmp/ollie",
      worktreePolicy: "isolated_worktree",
      defaultAgent: "claude",
      defaultModel: "claude-sonnet",
      approvalPolicy: "on_request",
      systemPrompt: "",
      compaction: DEFAULT_COMPACTION_POLICY,
      autoClaimPatterns: [],
      version: 1,
      createdAt: "2026-12-19T08:01:00.000Z",
      updatedAt: "2026-12-19T08:01:00.000Z",
    };

    const first = store.commitDecision({
      idempotencyKey: "idem-prj-1",
      commandType: "project.create",
      actorUserId: owner.userId,
      streamScope: "project:prj_1",
      now: "2026-12-19T08:01:00.000Z",
      events: [{ type: "project.created", project }],
      reactorJobs: [
        {
          queueKind: "git_snapshot",
          concurrencyKey: "project:prj_1",
          payload: { action: "verify_repo" },
        },
      ],
    });

    assert.equal(first.deduplicated, false);
    assert.equal(first.receipt.lastEventSeq, 1);
    assert.equal(first.committedEvents.length, 1);

    // Duplicate idempotencyKey must be short-circuited without writing duplicate events
    const duplicate = store.commitDecision({
      idempotencyKey: "idem-prj-1",
      commandType: "project.create",
      actorUserId: owner.userId,
      streamScope: "project:prj_1",
      now: "2026-12-19T08:01:05.000Z",
      events: [{ type: "project.created", project }],
    });
    assert.equal(duplicate.deduplicated, true);
    assert.equal(duplicate.receipt.lastEventSeq, 1);
    assert.equal(store.getCurrentSeq(), 1);

    const replayed = store.readEventsAfter(0);
    assert.equal(replayed.length, 1);
    assert.equal(replayed[0]?.event.type, "project.created");
  } finally {
    store.close();
  }
});
