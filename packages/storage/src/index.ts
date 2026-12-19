/**
 * @fileoverview `@ollie/storage` SQLite 存储层统一导出入口。
 *
 * 模块划分（参见 `docs/02-storage-and-event-engine.md`）：
 * - `schema/`：基线 DDL、WAL PRAGMA 调优与存量库平滑迁移器；
 * - `repositories/`：事件账本、项目/Worktree、会话、轮次产物与 Reactor 队列仓储；
 * - `sqlite-store.ts`：聚合对外门面 {@link SqliteStateStore}。
 */

export { BASELINE_SCHEMA_SQL, LOCAL_OWNER_USER_ID, configureSqlitePragmas } from "./schema/baseline.ts";
export { migrateSqliteSchema } from "./schema/migrations.ts";
export type {
  AtomicDecisionCommitResult,
  AtomicDecisionInput,
  ReactorJobDraft,
} from "./repositories/event-store.ts";
export type { CachedModelCatalogRecord } from "./repositories/custom-agent-repo.ts";
export { SqliteStateStore } from "./sqlite-store.ts";
