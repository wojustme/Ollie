import assert from "node:assert/strict";
import test from "node:test";
import { SqliteStateStore } from "../src/index.ts";

test("leaseNextReactorJob enforces strict mutual exclusion on concurrency_key, ISO timestamp normalization, FIFO ordering, and non-blocking parallel keys", () => {
  const store = new SqliteStateStore(":memory:");
  try {
    const sharedKey = "worktree:/tmp/shared-repo";
    const isoKeyA = "thread:th_a";
    const isoKeyB = "thread:th_b";

    // Enqueue two jobs with same concurrency_key and identical created_at (without milliseconds!)
    const j1 = store.enqueueReactorJob(
      {
        queueKind: "agent_run",
        concurrencyKey: sharedKey,
        payload: { turnId: "t1" },
      },
      "2026-12-19T10:00:00Z",
    );
    const j2 = store.enqueueReactorJob(
      {
        queueKind: "agent_run",
        concurrencyKey: sharedKey,
        payload: { turnId: "t2" },
      },
      "2026-12-19T10:00:00Z",
    );
    // Enqueue two isolated threads that should be leased concurrently
    const jA = store.enqueueReactorJob(
      {
        queueKind: "agent_run",
        concurrencyKey: isoKeyA,
        payload: { turnId: "tA" },
      },
      "2026-12-19T10:00:00Z",
    );
    const jB = store.enqueueReactorJob(
      {
        queueKind: "agent_run",
        concurrencyKey: isoKeyB,
        payload: { turnId: "tB" },
      },
      "2026-12-19T10:00:00Z",
    );
    assert.ok(j1 && j2 && jA && jB);

    // Lease at 10:00:00.500Z (verifies run_after without ms <= nowIso with ms!)
    const leased1 = store.leaseNextReactorJob(
      "agent_run",
      "worker-1",
      15_000,
      "2026-12-19T10:00:00.500Z",
    );
    assert.equal(leased1?.jobId, j1, "FIFO order must pick j1 before j2");

    // Second lease skips blocked j2 (same sharedKey) and leases jA immediately
    const leasedA = store.leaseNextReactorJob(
      "agent_run",
      "worker-1",
      15_000,
      "2026-12-19T10:00:00.500Z",
    );
    assert.equal(leasedA?.jobId, jA);

    // Third lease picks jB concurrently
    const leasedB = store.leaseNextReactorJob(
      "agent_run",
      "worker-1",
      15_000,
      "2026-12-19T10:00:00.500Z",
    );
    assert.equal(leasedB?.jobId, jB);

    // Fourth lease MUST return null because j2 shares concurrencyKey with active leased j1
    // Also test with nowIso lacking milliseconds (10:00:01Z) while lease_until has milliseconds!
    const blocked = store.leaseNextReactorJob(
      "agent_run",
      "worker-2",
      15_000,
      "2026-12-19T10:00:01Z",
    );
    assert.equal(blocked, null);

    // Cross-queue mutual exclusion: a git_snapshot job with the same concurrencyKey is also blocked
    const crossQueueJob = store.enqueueReactorJob(
      {
        queueKind: "git_snapshot",
        concurrencyKey: sharedKey,
        payload: { action: "gc_orphan_refs" },
      },
      "2026-12-19T10:00:00Z",
    );
    assert.ok(crossQueueJob);
    assert.equal(
      store.leaseNextReactorJob("git_snapshot", "worker-2", 15_000, "2026-12-19T10:00:01Z"),
      null,
    );

    // Even if a leased row has lease_until = NULL, mutual exclusion MUST still hold
    store.db
      .prepare("UPDATE reactor_jobs SET lease_until = NULL WHERE job_id = ?")
      .run(j1);
    assert.equal(
      store.leaseNextReactorJob("agent_run", "worker-2", 15_000, "2026-12-19T10:00:05Z"),
      null,
    );

    // Completing j1 immediately unblocks j2
    store.completeReactorJob(j1, "2026-12-19T10:00:06.000Z");
    const leased2 = store.leaseNextReactorJob(
      "agent_run",
      "worker-2",
      15_000,
      "2026-12-19T10:00:06.100Z",
    );
    assert.equal(leased2?.jobId, j2);

    // enqueueReactorJob with deduplicateActive=true avoids duplicate active jobs
    const gc1 = store.enqueueReactorJob(
      {
        queueKind: "git_snapshot",
        concurrencyKey: "git_gc:/tmp/repo",
        payload: { action: "gc_orphan_refs" },
      },
      "2026-12-19T10:00:07.000Z",
      true,
    );
    const gc2 = store.enqueueReactorJob(
      {
        queueKind: "git_snapshot",
        concurrencyKey: "git_gc:/tmp/repo",
        payload: { action: "gc_orphan_refs" },
      },
      "2026-12-19T10:00:08.000Z",
      true,
    );
    assert.ok(gc1);
    assert.equal(gc2, null);
  } finally {
    store.close();
  }
});
