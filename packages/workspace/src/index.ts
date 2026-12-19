/**
 * @module @ollie/workspace
 *
 * Git Worktree 并发隔离池与 Hidden Refs 零拷贝快照引擎统一出口。
 * 保持公开 API 向后兼容，内部按「底层 Git 命令执行」与「Worktree/快照引擎」清晰分层。
 */

export { buildHiddenSnapshotRef, type SnapshotPhase } from "./git-exec.ts";
export {
  DEFAULT_MAX_RECOVERY_AGE_MS,
  LocalGitWorkspaceEngine,
  type ApplyWorktreeResult,
  type CommitWorktreeResult,
  type HiddenRefEntry,
  type MergeWorktreeResult,
  type PruneOrphanHiddenRefsResult,
  type RemoveIsolatedWorktreeResult,
  type RevertFileResult,
  type RollbackResult,
  type SnapshotCaptureResult,
  type WorkspaceEngine,
  type WorktreeGitStatus,
} from "./worktree-engine.ts";
