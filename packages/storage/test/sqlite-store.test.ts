import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  DEFAULT_COMPACTION_POLICY,
  type ApprovalRecord,
  type CompactionCheckpointRecord,
  type ProjectRecord,
  type ThreadRecord,
  type TurnArtifactFootprint,
  type TurnAttachmentRef,
  type TurnRecord,
  type TurnToolActivity,
  type WorktreeRecord,
} from "@ollie/contracts";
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

    // Verify Reactor job leasing respects concurrency_key mutex, renewal, completion, and crash recovery
    const lease1 = store.leaseNextReactorJob("git_snapshot", "worker-1", 15_000, "2026-12-19T08:02:00.000Z");
    assert.ok(lease1);
    assert.equal(lease1.status, "leased");
    assert.equal(lease1.attempts, 1);

    // Enqueue second job with the same concurrencyKey -> blocked while lease1 is active
    store.commitDecision({
      idempotencyKey: "idem-job-2",
      commandType: "project.create",
      actorUserId: owner.userId,
      streamScope: "project:prj_1",
      now: "2026-12-19T08:02:01.000Z",
      events: [],
      reactorJobs: [
        {
          queueKind: "git_snapshot",
          concurrencyKey: "project:prj_1",
          payload: { action: "verify_repo_2" },
        },
      ],
    });
    const blocked = store.leaseNextReactorJob("git_snapshot", "worker-2", 15_000, "2026-12-19T08:02:05.000Z");
    assert.equal(blocked, null);

    // Renew and complete lease1 -> second job becomes leasable
    assert.equal(store.renewReactorLease(lease1.jobId, "worker-1", 15_000, "2026-12-19T08:02:06.000Z"), true);
    store.completeReactorJob(lease1.jobId, "2026-12-19T08:02:07.000Z");

    const lease2 = store.leaseNextReactorJob("git_snapshot", "worker-2", 5_000, "2026-12-19T08:02:08.000Z");
    assert.ok(lease2);
    assert.notEqual(lease2.jobId, lease1.jobId);

    // Crash recovery after lease expires
    const recovered = store.recoverStaleLeasedJobs("2026-12-19T08:03:00.000Z");
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]?.jobId, lease2.jobId);
  } finally {
    store.close();
  }
});

test("SqliteStateStore persists turn attachments & toolActivities, migrates legacy DB, and deletes threads/projects safely", () => {
  const dir = mkdtempSync(join(tmpdir(), "ollie-storage-test-"));
  const dbPath = join(dir, "legacy.sqlite");
  try {
    // 1. Simulate a legacy database whose `turns` table lacks `attachments_json` and `tool_activities_json`
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE users (
        user_id TEXT PRIMARY KEY,
        handle TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE projects (
        project_id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        repo_root_path TEXT NOT NULL,
        worktree_policy TEXT NOT NULL,
        default_agent TEXT NOT NULL,
        default_model TEXT NOT NULL,
        approval_policy TEXT NOT NULL,
        system_prompt TEXT NOT NULL DEFAULT '',
        compaction_json TEXT NOT NULL,
        auto_claim_json TEXT NOT NULL DEFAULT '[]',
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(project_id),
        worktree_id TEXT,
        title TEXT NOT NULL,
        source_surface TEXT NOT NULL,
        active_turn_id TEXT,
        running_turn_id TEXT,
        preferred_agent TEXT NOT NULL,
        preferred_model TEXT NOT NULL,
        history_epoch INTEGER NOT NULL DEFAULT 1,
        native_session_ref TEXT,
        native_session_key TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        created_by TEXT NOT NULL REFERENCES users(user_id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE turns (
        turn_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(thread_id),
        parent_turn_id TEXT,
        seq INTEGER NOT NULL,
        state TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        account_id TEXT,
        model_id TEXT NOT NULL,
        execution_mode TEXT NOT NULL,
        prompt_text TEXT NOT NULL,
        steering_json TEXT NOT NULL DEFAULT '[]',
        ambient_json TEXT NOT NULL DEFAULT '[]',
        answer_text TEXT NOT NULL DEFAULT '',
        pre_git_ref TEXT,
        post_git_ref TEXT,
        usage_json TEXT,
        failure_reason TEXT,
        created_by TEXT NOT NULL REFERENCES users(user_id),
        created_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT
      );
      INSERT INTO users VALUES ('usr_local_owner', 'local', 'Local Owner', 'owner', 'active', '2026-12-19T00:00:00Z');
      INSERT INTO threads (thread_id, project_id, worktree_id, title, source_surface, preferred_agent, preferred_model, created_by, created_at, updated_at)
      VALUES ('th_legacy', NULL, NULL, 'Legacy Thread', 'web', 'codex', 'gpt-5', 'usr_local_owner', '2026-12-19T00:00:00Z', '2026-12-19T00:00:00Z');
      INSERT INTO turns (turn_id, thread_id, seq, state, agent_id, model_id, execution_mode, prompt_text, created_by, created_at)
      VALUES ('t_legacy', 'th_legacy', 1, 'completed', 'codex', 'gpt-5', 'platform_replay', 'hi', 'usr_local_owner', '2026-12-19T00:00:00Z');
    `);
    legacy.close();

    // 2. Open with SqliteStateStore -> safe additive migration adds attachments_json & tool_activities_json
    const store = new SqliteStateStore(dbPath);
    try {
      const legacyTurns = store.listTurnsByThread("th_legacy");
      assert.equal(legacyTurns.length, 1);
      assert.deepEqual(legacyTurns[0]?.attachments, []);
      assert.deepEqual(legacyTurns[0]?.toolActivities, []);
      assert.equal(legacyTurns[0]?.thinkingText, "");

      // 3. Create project, worktree, two threads, turns with attachments & toolActivities, footprints, approvals, checkpoints
      const project: ProjectRecord = {
        projectId: "prj_alpha",
        slug: "alpha",
        name: "Alpha",
        repoRootPath: "/tmp/alpha",
        worktreePolicy: "isolated_worktree",
        defaultAgent: "claude",
        defaultModel: "claude-sonnet-4-5",
        approvalPolicy: "on_request",
        systemPrompt: "Prompt",
        compaction: { ...DEFAULT_COMPACTION_POLICY },
        autoClaimPatterns: [],
        version: 1,
        createdAt: "2026-12-19T08:00:00Z",
        updatedAt: "2026-12-19T08:00:00Z",
      };
      store.upsertProject(project);
      store.updateProject({ ...project, name: "Alpha Updated", version: 2 });
      assert.equal(store.listProjects()[0]?.name, "Alpha Updated");

      const wt1: WorktreeRecord = {
        worktreeId: "wt_1",
        projectId: "prj_alpha",
        threadId: "th_1",
        path: "/tmp/alpha-wt-1",
        branchName: "ollie/1",
        baseCommitSha: "aaa",
        headCommitSha: "aaa",
        dirtyFiles: 0,
        status: "active",
        createdAt: "2026-12-19T08:00:00Z",
        updatedAt: "2026-12-19T08:00:00Z",
      };
      const wt2: WorktreeRecord = { ...wt1, worktreeId: "wt_2", threadId: "th_2", path: "/tmp/alpha-wt-2" };
      store.upsertWorktree(wt1);
      store.upsertWorktree(wt2);

      const th1: ThreadRecord = {
        threadId: "th_1",
        projectId: "prj_alpha",
        worktreeId: "wt_1",
        title: "Thread 1",
        sourceSurface: "web",
        activeTurnId: "t_1",
        runningTurnId: null,
        preferredAgent: "claude",
        preferredModel: "claude-sonnet-4-5",
        historyEpoch: 1,
        nativeSessionRef: null,
        nativeSessionKey: null,
        version: 1,
        createdBy: LOCAL_OWNER_USER_ID,
        createdAt: "2026-12-19T08:01:00Z",
        updatedAt: "2026-12-19T08:01:00Z",
      };
      const th2: ThreadRecord = { ...th1, threadId: "th_2", worktreeId: "wt_2", title: "Thread 2", activeTurnId: null };
      store.upsertThread(th1);
      store.upsertThread(th2);

      const attachments: TurnAttachmentRef[] = [
        { name: "spec.md", mime: "text/markdown", sizeBytes: 256, blobSha256: "sha_spec" },
      ];
      const activities: TurnToolActivity[] = [
        {
          callId: "call_1",
          toolName: "bash",
          status: "completed",
          summary: "pnpm test",
          outputPreview: "all green",
          startedAt: "2026-12-19T08:01:01Z",
          finishedAt: "2026-12-19T08:01:03Z",
        },
      ];
      const turn1: TurnRecord = {
        turnId: "t_1",
        threadId: "th_1",
        parentTurnId: null,
        seq: 1,
        state: "completed",
        agentId: "claude",
        accountId: null,
        modelId: "claude-sonnet-4-5",
        executionMode: "platform_replay",
        promptText: "Check spec",
        steering: [],
        ambientMessages: [],
        attachments,
        toolActivities: activities,
        thinkingText: "Step 1: inspect spec.md\nStep 2: run pnpm test",
        answerText: "Done",
        preGitRef: null,
        postGitRef: null,
        usage: null,
        failureReason: null,
        createdBy: LOCAL_OWNER_USER_ID,
        createdAt: "2026-12-19T08:01:00Z",
        startedAt: "2026-12-19T08:01:01Z",
        completedAt: "2026-12-19T08:01:04Z",
      };
      store.upsertTurn(turn1);

      const fetchedTurns = store.listTurnsByThread("th_1");
      assert.equal(fetchedTurns.length, 1);
      assert.deepEqual(fetchedTurns[0]?.attachments, attachments);
      assert.deepEqual(fetchedTurns[0]?.toolActivities, activities);
      assert.equal(fetchedTurns[0]?.thinkingText, "Step 1: inspect spec.md\nStep 2: run pnpm test");

      const fp: TurnArtifactFootprint = {
        turnId: "t_1",
        filesRead: ["spec.md"],
        filesChanged: [],
        commandsRun: [{ command: "pnpm test", exitCode: 0 }],
        summaryLine: "Checked spec",
      };
      store.upsertFootprint(fp);

      const apr: ApprovalRecord = {
        approvalId: "apr_1",
        shortCode: "A101",
        threadId: "th_1",
        turnId: "t_1",
        toolName: "bash",
        targetSummary: "pnpm test",
        riskDetail: {},
        status: "pending",
        decidedBy: null,
        decisionSurface: null,
        decisionReason: null,
        expiresAt: "2026-12-19T09:00:00Z",
        createdAt: "2026-12-19T08:01:01Z",
        decidedAt: null,
      };
      store.upsertApproval(apr);

      const ckpt1: CompactionCheckpointRecord = {
        checkpointId: "ckpt_1",
        threadId: "th_1",
        historyEpoch: 1,
        coveredToTurnId: "t_1",
        coveredTurnCount: 1,
        sourceDigest: "d1",
        summaryMarkdown: "Old summary",
        savedTokens: 200,
        status: "active",
        createdAt: "2026-12-19T08:02:00Z",
      };
      store.upsertCompactionCheckpoint(ckpt1);
      store.supersedeCheckpoints("th_1", 1);
      assert.equal(store.listActiveCheckpoints("th_1").length, 0);

      const ckpt2: CompactionCheckpointRecord = { ...ckpt1, checkpointId: "ckpt_2", summaryMarkdown: "New summary" };
      store.upsertCompactionCheckpoint(ckpt2);
      assert.equal(store.listActiveCheckpoints("th_1").length, 1);

      // Insert bot & channel binding referencing project and thread to exercise FK cleanup
      store.db
        .prepare(
          `INSERT INTO bot_instances (bot_id, name, platform, adapter_mode, default_project_id, config_json, secret_ref, created_at, updated_at)
           VALUES ('bot_1', 'Feishu', 'feishu', 'feishu_ws', 'prj_alpha', '{}', 'sec', '2026-12-19T08:00:00Z', '2026-12-19T08:00:00Z')`,
        )
        .run();
      store.db
        .prepare(
          `INSERT INTO channel_bindings (binding_id, bot_id, platform, external_chat_id, external_thread_id, chat_kind, project_id, thread_id, created_at, updated_at)
           VALUES ('bind_1', 'bot_1', 'feishu', 'oc_1', '', 'direct', 'prj_alpha', 'th_1', '2026-12-19T08:00:00Z', '2026-12-19T08:00:00Z')`,
        )
        .run();

      // 4. Delete th_1 inside commitDecision (nested savepoint inside BEGIN IMMEDIATE!)
      store.commitDecision({
        idempotencyKey: "idem-del-th1",
        commandType: "thread.delete",
        actorUserId: LOCAL_OWNER_USER_ID,
        streamScope: "thread:th_1",
        now: "2026-12-19T08:05:00Z",
        events: [{ type: "thread.deleted", threadId: "th_1" }],
        applyProjections: (db) => {
          store.deleteThread("th_1", db);
        },
      });

      assert.equal(store.listTurnsByThread("th_1").length, 0);
      assert.equal(store.listAllFootprints().length, 0);
      assert.equal(store.listPendingApprovals().length, 0);
      assert.equal(store.listActiveCheckpoints("th_1").length, 0);
      assert.equal(store.listThreads().some((t) => t.threadId === "th_1"), false);
      assert.equal(store.listWorktrees().find((w) => w.worktreeId === "wt_1")?.threadId, null);

      // 5. Delete prj_alpha inside commitDecision -> th_2 preserved as Scratch (projectId=null, worktreeId=null)
      store.commitDecision({
        idempotencyKey: "idem-del-prj",
        commandType: "project.delete",
        actorUserId: LOCAL_OWNER_USER_ID,
        streamScope: "project:prj_alpha",
        now: "2026-12-19T08:06:00Z",
        events: [{ type: "project.deleted", projectId: "prj_alpha" }],
        applyProjections: (db) => {
          store.deleteProject("prj_alpha", db);
        },
      });

      assert.equal(store.listProjects().length, 0);
      assert.equal(store.listWorktrees().length, 0);
      const preservedTh2 = store.listThreads().find((t) => t.threadId === "th_2");
      assert.ok(preservedTh2);
      assert.equal(preservedTh2.projectId, null);
      assert.equal(preservedTh2.worktreeId, null);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
