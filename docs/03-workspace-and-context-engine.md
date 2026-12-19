# 03. `git worktree` 隐藏引用快照与双模上下文引擎设计

本章解决初代 Ollie 的两大工程痛点：
1. **多会话并发改代码踩踏 + 自研文件快照臃肿**：吸收 `stablyai/orca` 与 `pingdotgg/t3code` 的做法，改用 **原生 `git worktree` 并发池 + Git Hidden Refs 零拷贝快照**。
2. **每轮重建丢掉 Prompt Cache 且跨 Agent 切换失忆**：融合 Orca 的有状态续接与 Ollie 的三温区可审计回放，构建 **「默认原生续接 + 按需退回三温区回放 + 工具文件足迹微摘要」双模上下文引擎**。

---

## 1. Git Worktree 并发池与 Hidden Refs 快照引擎 (`@ollie/workspace`)

### 1.1 两种项目工作区模式

每个 `Project` 绑定宿主机上的一个本地目录 `repoRootPath`，支持两种隔离策略：

| 模式 | 行为 | 适用场景 |
| --- | --- | --- |
| `isolated_worktree`（推荐默认） | 每个新 `Thread`（无论是桌面新建还是某个飞书话题/企微群工单）首次触发改代码或启动时，自动在 `~/.ollie/worktrees/<projectSlug>/<threadShortId>` 创建独立 `git worktree` 与工作分支 `ollie/<threadShortId>`。 | 多群/多话题同时让多个 Agent 并行修 Bug、写需求，互不污染，随时对比 Diff 或直接提 PR。 |
| `shared_in_place` | 直接在 `repoRootPath` 原地执行，运行时通过 `worktree:<path>` 互斥锁保证同一时刻只有一个写任务在跑。 | 非 Git 目录，或开发者希望 Agent 直接操作自己当前正打开的唯一工作目录。 |

### 1.2 基于 `GIT_INDEX_FILE` + Hidden Refs 的无侵入每轮快照

无需把整个工作区拷贝进自定义 SHA-256 Blob 目录，也绝不改动用户工作区现有的 `.git/index` 暂存区或分支 `HEAD` 提交历史！

每轮 `Turn` 执行前（`pre`）和执行后（`post`），快照器执行以下 4 步纯 Git 底层对象操作（耗时通常 `< 30ms`）：

```bash
# 1. 创建独立临时 index 文件并复制当前 HEAD 树做基准
export GIT_INDEX_FILE="$(mktemp)"
git read-tree HEAD

# 2. 将当前工作区所有已跟踪修改与未忽略的新文件加入该临时 index（尊重 .gitignore）
git add --all -- .

# 3. 写入 Git Tree 对象并生成无分支污染的孤立快照 Commit 对象
TREE_SHA=$(git write-tree)
COMMIT_SHA=$(git commit-tree "$TREE_SHA" -p HEAD -m "ollie snapshot thread=$THREAD_ID turn=$SEQ phase=$PHASE")

# 4. 挂载到 Git 隐藏引用命名空间（git branch / git log 默认不可见，且防止 git gc 误删）
git update-ref "refs/ollie/threads/$THREAD_ID/turns/$SEQ/$PHASE" "$COMMIT_SHA"
rm -f "$GIT_INDEX_FILE"
```

### 1.3 瞬间 Diff 审阅与任意轮次一键回滚

因为所有快照都是标准 Git Tree/Commit 对象：
- **查看单轮改动 Diff**：`git diff refs/ollie/threads/<thId>/turns/<seq>/pre refs/ollie/threads/<thId>/turns/<seq>/post`
- **查看整个会话累计改动**：`git diff <baseCommitSha> refs/ollie/threads/<thId>/turns/<latestSeq>/post`
- **一键回滚到第 `K` 轮前/后状态**：先自动保存当前脏状态到 `refs/ollie/recovery/<timestamp>`（防误操作），随后用 `git read-tree` + `git checkout-index` 将目标 Hidden Ref 恢复到工作区，同时在 SQLite 事务内递增 `historyEpoch` 保证代码状态与对话历史严格对齐。

> **注：二进制输入附件与非代码产物（图片、PDF、导出报表）** 仍存入 `~/.ollie/state/blobs/<sha256[0..2]>/<sha256>`，并在需要跨 Agent 回放时以只读软链/硬链挂载到该轮的 `.ollie-run/inputs/` 目录。

---

## 2. 双模上下文引擎（Dual-Mode Context Engine）

### 2.1 模式判定决策树：何时原生续接，何时平台回放？

每次启动新 `Turn` 时，`ContextEngine` 计算当前会话的复用签名：

```text
expectedSessionKey = sha256(
  turn.agentId,
  turn.accountId,
  thread.worktreeId ?? project.repoRootPath,
  thread.historyEpoch,
  compiledPolicy.fingerprint
)
```

```mermaid
flowchart TD
    Start["新 Turn 准备启动"] --> CheckCap{"驱动声明 capabilities.resume\n且 thread.nativeSessionRef 存在?"}
    CheckCap -- 否 --> Replay["进入 Mode B：三温区平台回放"]
    CheckCap -- 是 --> CheckKey{"thread.nativeSessionKey === expectedSessionKey\n且本轮无跨会话外部引用注入?"}
    CheckKey -- 否\n(换了 Agent / 切了账号 / 删改回滚过历史) --> Replay
    CheckKey -- 是 --> TryResume["进入 Mode A：尝试 ensureSession(nativeSessionRef)"]
    TryResume -- 握手成功 --> NativeRun["原生有状态续接执行\n(仅发送本轮增量 Prompt + 新增群聊补读 + 附件)\n100% 命中模型 KV Prompt Cache"]
    TryResume -- 进程已退出或远端会话过期 --> Replay
    Replay --> NewSession["ensureSession(null) 新建干净原生会话\n注入 [三温区历史 + 工具文件足迹 + 项目规则]\n成功后更新 nativeSessionRef 与 nativeSessionKey"]
```

### 2.2 解决跨 Agent 接力“失忆”：`TurnArtifactFootprint` 微摘要

初代 Ollie 在平台回放时只回放 `User` 与 `Assistant` 最终回答文本，导致当轮次 `T1` 用 Claude Code 查了 12 个文件但回答里只写了“已定位到鉴权中间件问题”，`T2` 切给 Codex 修复时，Codex 不知道具体改了或读了哪几个文件，只能重新全仓搜索。

在 Ollie 中，每轮结束时 `AgentRunReactor` 会从统一 `AgentEvent`（`tool.completed`）与 `pre/post` Git Hidden Ref Diff 中自动提炼一条极轻量的确定性足迹（通常仅 `80~200 tokens`）：

```text
[Turn #3 Footprint | agent=claude | diff=+42/-11]
- Modified: packages/core/src/auth-guard.ts (+38/-9), apps/ollied/src/rpc.ts (+4/-2)
- Inspected: packages/contracts/src/commands.ts, docs/02-storage.md
- Commands: `pnpm test --filter @ollie/core` (exit 0)
```

在平台回放路径中，这段足迹紧随该轮回答附上，让接力的异构 Agent 零探索成本直接切入目标文件！

---

## 3. 三温区分层压缩状态机（Hot / Warm L0 / Cold L1）

当走到 **Mode B（平台回放）** 或对话超过上下文窗口水位时，保留并升级 Ollie 标志性的可审计三温区引擎：

```text
|<--- Cold Zone (L1 增量摘要检查点) --->|<--- Warm Zone (L0 零成本确定性规则折叠) --->|<--- Hot Tail (最近 4 轮完整原文) --->|
  [Checkpoint #2: 覆盖 Turn 1..14]        [Turn 15..20: 代码块折叠 + 失败重试合并       [Turn 21..24: 完整 Prompt + Answer
  (带 sourceDigest 与 historyEpoch 校验)   + 工具足迹保留 + 用户 Steering 纠偏强制保留]    + 完整工具足迹 + 新增群聊环境消息]
```

### 3.1 各温区治理规则

1. **受保护不可丢弃层（Protected Invariants）**：
   - 系统安全规则、项目 `systemPrompt`、（Phase 2）Project Brain `CONSTITUTION.md`。
   - 用户在运行中发出的所有 **已采纳插话纠偏（Confirmed Steering）** 原文——防止模型摘要吞掉用户的关键否定指令（如“不要动数据库迁移文件”）。
2. **热尾区（Hot Tail）**：
   - 默认完整保留最近 `4` 轮（窗口极度紧张时最低缩至 `2` 轮）的原文问答与 `TurnArtifactFootprint`。
3. **温区（Warm · L0 确定性规则折叠，零 LLM 成本、微秒级完成）**：
   - 回答中超过 `24` 行的围栏代码块自动折叠为 `前 12 行 + ... [folded N lines] ... + 后 8 行`。
   - 超宽 Markdown 表格保留表头与前 5 行。
   - 已被后续重试轮次成功覆盖的 `failed` 轮次仅保留一行错误原因与足迹。
   - *(Phase 2)* 连续无变化的定时巡检轮次合并为 `[N consecutive unchanged checks]`。
4. **冷区（Cold · L1 异步/同步双水位检查点）**：
   - **60% 异步预热水位**：本轮结束后投递低优先级 `compaction` Reactor 任务，用轻量辅助模型把旧温区增量压缩为新代 `compaction_checkpoints`。若压缩后未产生净 Token 节省（`no_gain`），自动丢弃。
   - **90% 同步保护水位**：新轮次启动前若上下文已达 90%，限时等待正在运行的压缩任务或立即执行 L0 强折叠 + 二分裁剪超长单轮首尾。
   - **防幽灵回流（Anti-Ghost Reflow）**：任何历史删除、重编辑或快照回滚都会在同一 SQLite 事务中执行 `history_epoch = history_epoch + 1`，所有旧 `history_epoch` 的检查点与 `native_session_key` **瞬间失效**，彻底杜绝已撤回内容通过摘要或原生线程缓存重新进入模型。
