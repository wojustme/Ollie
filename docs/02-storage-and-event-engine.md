# 02. `node:sqlite` 事件溯源、数据表 Schema 与 Reactor 状态机

## 1. 为什么放弃 TypeORM，转向 `node:sqlite` 单写事件溯源？

在初代 Ollie 中，`packages/storage` 为了同时兼容 SQLite / PostgreSQL / MySQL 引入了多层 schema 抽象，加上分散在各业务服务里的跨表事务更新，仅存储与基础状态协调就占用了数万行代码。

借鉴 `pingdotgg/t3code` 的 `statev2.sqlite` 实践，但**去掉陡峭的 `Effect-TS` 心智负担**，Ollie 直接基于 **Node 26 内置的 `node:sqlite`（`DatabaseSync` + WAL 模式）** 构建纯标准 TypeScript 的 **「Command -> Pure Decider -> Event Log + SQLite Projections + Reactor Outbox」** 内核：

1. **零外部数据库依赖**：单文件 `~/.ollie/state/ollie.db`（桌面模式）或 `<STATE_DIR>/ollie.db`（团队服务器模式），开箱即跑，备份只需 `VACUUM INTO`。
2. **天然杜绝写锁死锁**：SQLite WAL 支持高并发无锁读（`Query` 走只读连接或快照读），所有写操作进入内存单写串行管道，每条纯内存+本地 B-Tree 事务耗时仅 `0.1~0.5ms`（吞吐可达数千 TPS，远超多 Agent 协作需求）。
3. **100% 崩溃一致性与可回放审计**：事件日志、UI 读模型投影表和异步副作用任务（`reactor_jobs`）在**同一个 SQLite 事务**内提交。即使机器断电或 `ollied` 崩溃重启，也绝不会出现“状态改了但没拉起 Agent”或“Agent 跑完了但没发 IM 消息”的半成品状态。

---

## 2. SQLite 运行时调优参数

`ollied` 启动打开数据库时强制执行以下 PRAGMA：

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA cache_size = -32768; -- 32 MiB 页缓存
PRAGMA temp_store = MEMORY;
```

---

## 3. 单事务命令执行管线（Command Pipeline）

```mermaid
sequenceDiagram
    participant Caller as Web / Desktop / Bot Gateway
    participant Coord as Single-Writer Coordinator
    participant Decider as Pure Domain Decider
    participant SQLite as node:sqlite (WAL Tx)
    participant Bus as Live WS Subscriber Bus
    participant Reactor as Reactor Worker Loop

    Caller->>Coord: dispatch(Command { idempotencyKey, payload })
    Coord->>SQLite: 检查 command_receipts(idempotencyKey)
    alt 已执行过相同幂等键
        SQLite-->>Caller: 直接返回已缓存的 Receipt
    else 首次执行
        Coord->>SQLite: 读取决策所需的当前聚合投影状态
        Coord->>Decider: decide(currentState, command, now)
        Decider-->>Coord: { events[], projectionMutations[], reactorJobs[] }
        Coord->>SQLite: BEGIN IMMEDIATE
        Coord->>SQLite: 1. INSERT INTO events (...)
        Coord->>SQLite: 2. UPDATE/INSERT 读模型投影表 (threads, turns, approvals...)
        Coord->>SQLite: 3. INSERT INTO reactor_jobs (事务发件箱 Outbox)
        Coord->>SQLite: 4. INSERT INTO command_receipts
        Coord->>SQLite: COMMIT
        Coord-->>Bus: 广播已提交的 DomainEvent (带单调递增 seq)
        Coord-->>Reactor: 触发对应队列作用域的即时 Wakeup 信号
        Coord-->>Caller: 返回 { ok: true, lastEventSeq }
    end
```

---

## 4. 核心 SQLite 表结构设计（Phase 1 基线 Schema）

### 4.1 事件溯源与调度底座表

```sql
-- 1. 幂等命令回执表（防止网络重传或 IM Webhook 重复回调触发双跑）
CREATE TABLE command_receipts (
  idempotency_key TEXT PRIMARY KEY,
  command_type    TEXT NOT NULL,
  actor_user_id   TEXT NOT NULL,
  last_event_seq  INTEGER NOT NULL,
  response_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL
);

-- 2. 全局不可变事件日志表（单调递增 seq 作为 WS 同步游标）
CREATE TABLE events (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id        TEXT NOT NULL UNIQUE,
  stream_scope    TEXT NOT NULL, -- e.g. 'thread:th_123', 'bot:bot_01', 'project:prj_1'
  event_type      TEXT NOT NULL, -- e.g. 'turn.queued', 'turn.approval_requested', 'bot.status_changed'
  actor_id        TEXT NOT NULL,
  causation_key   TEXT NOT NULL, -- 关联 command.idempotencyKey 或 reactor jobId
  payload_json    TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX idx_events_scope_seq ON events(stream_scope, seq);

-- 3. 异步副作用任务队列（Queue-Backed Reactors + 租约防重入）
CREATE TABLE reactor_jobs (
  job_id          TEXT PRIMARY KEY,
  queue_kind      TEXT NOT NULL, -- 'agent_run' | 'git_snapshot' | 'channel_outbound' | 'compaction'
  concurrency_key TEXT NOT NULL, -- 同一 threadId 的 agent_run 严格互斥串行
  status          TEXT NOT NULL, -- 'pending' | 'leased' | 'completed' | 'failed' | 'cancelled'
  priority        INTEGER NOT NULL DEFAULT 100,
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 3,
  lease_owner     TEXT,
  lease_until     TEXT,
  run_after       TEXT NOT NULL,
  payload_json    TEXT NOT NULL,
  last_error      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX idx_reactor_poll ON reactor_jobs(status, queue_kind, run_after, priority);
CREATE INDEX idx_reactor_mutex ON reactor_jobs(concurrency_key, status);
```

### 4.2 独立身份与权限表（彻底解耦飞书强绑定）

```sql
-- 4. 工作台独立用户表（桌面单机自动初始化 local-owner；团队模式支持密码/OIDC）
CREATE TABLE users (
  user_id         TEXT PRIMARY KEY,
  handle          TEXT NOT NULL UNIQUE,
  display_name    TEXT NOT NULL,
  role            TEXT NOT NULL, -- 'owner' | 'admin' | 'member' | 'viewer'
  status          TEXT NOT NULL, -- 'active' | 'disabled'
  created_at      TEXT NOT NULL
);

-- 5. 多平台外部 IM 身份映射表（1 个工作台用户可绑定 N 个飞书/钉钉/企微身份）
CREATE TABLE external_identities (
  identity_id     TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(user_id),
  platform        TEXT NOT NULL, -- 'feishu' | 'dingtalk' | 'wecom'
  bot_or_tenant   TEXT NOT NULL, -- 区分同一平台不同租户/应用作用域（如飞书 appId:tenantKey）
  external_uid    TEXT NOT NULL, -- feishu open_id / dingtalk staffId / wecom userid
  external_name   TEXT NOT NULL,
  verified_via    TEXT NOT NULL, -- 'oauth' | 'bind_code' | 'admin_whitelist'
  created_at      TEXT NOT NULL,
  UNIQUE(platform, bot_or_tenant, external_uid)
);
```

### 4.3 项目、Git Worktree 与双模对话投影表

```sql
-- 6. 项目配置表
CREATE TABLE projects (
  project_id      TEXT PRIMARY KEY,
  slug            TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  repo_root_path  TEXT NOT NULL, -- 宿主机本地目录路径
  worktree_policy TEXT NOT NULL, -- 'isolated_worktree' (推荐) | 'shared_in_place'
  default_agent   TEXT NOT NULL, -- 'claude' | 'codex' | 'traex' | 'antigravity' | 'dsh'
  default_model   TEXT NOT NULL,
  approval_policy TEXT NOT NULL, -- 'on_request' | 'strict' | 'workspace_auto'
  system_prompt   TEXT NOT NULL DEFAULT '',
  compaction_json TEXT NOT NULL, -- 继承或覆盖的三温区压缩阈值配置
  version         INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

-- 7. Git Worktree 实例池表
CREATE TABLE worktrees (
  worktree_id     TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL REFERENCES projects(project_id),
  thread_id       TEXT UNIQUE,
  path            TEXT NOT NULL,
  branch_name     TEXT NOT NULL, -- e.g. 'ollie/th-8f2a-fix-login'
  base_commit_sha TEXT NOT NULL,
  head_commit_sha TEXT NOT NULL,
  dirty_files     INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL, -- 'active' | 'archived' | 'cleaned'
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

-- 8. 会话线程表（统一承载 Web、桌面与各 IM 群/话题/单聊对话）
CREATE TABLE threads (
  thread_id          TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL REFERENCES projects(project_id),
  worktree_id        TEXT REFERENCES worktrees(worktree_id),
  title              TEXT NOT NULL,
  source_surface     TEXT NOT NULL, -- 'tui' | 'web' | 'desktop' | 'feishu' | 'dingtalk' | 'wecom'
  active_turn_id     TEXT,          -- 当前最新的分支叶节点 Turn
  running_turn_id    TEXT,          -- 当前正在执行的 Turn（空表示空闲）
  preferred_agent    TEXT NOT NULL,
  preferred_model    TEXT NOT NULL,
  history_epoch      INTEGER NOT NULL DEFAULT 1, -- 删改/重编辑历史时递增，立即作废旧检查点与原生会话
  native_session_ref TEXT,          -- 当前绑定的原生会话引用
  native_session_key TEXT,          -- sha256(driverId, accountId, worktreeId, historyEpoch, policyHash)
  version            INTEGER NOT NULL DEFAULT 1,
  created_by         TEXT NOT NULL REFERENCES users(user_id),
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

-- 9. 轮次表（支持树状分支 parent_turn_id、排队、插话引导与 Git 隐藏引用锚点）
CREATE TABLE turns (
  turn_id            TEXT PRIMARY KEY,
  thread_id          TEXT NOT NULL REFERENCES threads(thread_id),
  parent_turn_id     TEXT,
  seq                INTEGER NOT NULL,
  state              TEXT NOT NULL, -- 'queued' | 'running' | 'awaiting_approval' | 'completed' | 'failed' | 'cancelled' | 'discarded'
  agent_id           TEXT NOT NULL,
  account_id         TEXT,          -- 实际调度的 BYOS 账号池实例
  model_id           TEXT NOT NULL,
  execution_mode     TEXT NOT NULL, -- 'native_resume' | 'platform_replay'
  prompt_text        TEXT NOT NULL,
  steering_json      TEXT NOT NULL DEFAULT '[]', -- 运行中用户追加的受保护纠偏指令列表
  ambient_json       TEXT NOT NULL DEFAULT '[]', -- 触发前从群聊环形缓存/话题补读的环境消息快照
  answer_text        TEXT NOT NULL DEFAULT '',
  pre_git_ref        TEXT,          -- refs/ollie/threads/<thId>/turns/<seq>/pre
  post_git_ref       TEXT,          -- refs/ollie/threads/<thId>/turns/<seq>/post
  usage_json         TEXT,          -- 输入/输出/缓存命中 Token 与耗时遥测
  failure_reason     TEXT,
  created_by         TEXT NOT NULL REFERENCES users(user_id),
  created_at         TEXT NOT NULL,
  started_at         TEXT,
  completed_at       TEXT
);
CREATE INDEX idx_turns_thread_seq ON turns(thread_id, seq);

-- 10. 轮次工具与文件足迹微摘要表（解决跨 Agent 切换时的“代码探索失忆”痛点）
CREATE TABLE turn_footprints (
  turn_id            TEXT PRIMARY KEY REFERENCES turns(turn_id),
  files_read_json    TEXT NOT NULL, -- 重点读取过的文件路径列表（上限裁剪）
  files_changed_json TEXT NOT NULL, -- 新增/修改/删除的文件路径与行数统计
  commands_run_json  TEXT NOT NULL, -- 执行的关键命令与退出码摘要
  summary_line       TEXT NOT NULL  -- 确定性提取的单行变更指纹
);

-- 11. 工具权限审批表（支持 Web、桌面通知、IM 卡片按钮、IM 文本短码四端联动审批）
CREATE TABLE approvals (
  approval_id        TEXT PRIMARY KEY,
  short_code         TEXT NOT NULL UNIQUE, -- 如 'A104'，供微信/企微纯文本回复 '/approve A104'
  thread_id          TEXT NOT NULL REFERENCES threads(thread_id),
  turn_id            TEXT NOT NULL REFERENCES turns(turn_id),
  tool_name          TEXT NOT NULL,
  target_summary     TEXT NOT NULL,
  risk_detail_json   TEXT NOT NULL,
  status             TEXT NOT NULL, -- 'pending' | 'allowed' | 'denied' | 'expired'
  decided_by         TEXT REFERENCES users(user_id),
  decision_surface   TEXT,          -- 'tui' | 'desktop_toast' | 'web' | 'bot_card' | 'bot_text'
  decision_reason    TEXT,
  expires_at         TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  decided_at         TEXT
);

-- 12. L1 冷区上下文压缩检查点表
CREATE TABLE compaction_checkpoints (
  checkpoint_id      TEXT PRIMARY KEY,
  thread_id          TEXT NOT NULL REFERENCES threads(thread_id),
  history_epoch      INTEGER NOT NULL,
  covered_to_turn_id TEXT NOT NULL REFERENCES turns(turn_id),
  covered_turn_count INTEGER NOT NULL,
  source_digest      TEXT NOT NULL,
  summary_markdown   TEXT NOT NULL,
  saved_tokens       INTEGER NOT NULL,
  status             TEXT NOT NULL, -- 'active' | 'disabled' | 'superseded'
  created_at         TEXT NOT NULL
);
```

### 4.4 多 Bot 注册中心与群聊环形缓存表

```sql
-- 13. 动态多 Bot 实例注册表（支持同时在线多个飞书、钉钉、企微机器人）
CREATE TABLE bot_instances (
  bot_id             TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  platform           TEXT NOT NULL, -- 'feishu' | 'dingtalk' | 'wecom'
  adapter_mode       TEXT NOT NULL, -- 'feishu_ws' | 'dingtalk_stream' | 'wecom_aibot_ws' | 'wecom_app_webhook'
  default_project_id TEXT REFERENCES projects(project_id),
  config_json        TEXT NOT NULL, -- 非敏感配置（appId、触发策略、群自动认领正则等）
  secret_ref         TEXT NOT NULL, -- 指向系统 Keychain 或本地 AES-256-GCM 加密凭据库的引用
  enabled            INTEGER NOT NULL DEFAULT 1,
  connection_state   TEXT NOT NULL DEFAULT 'disconnected',
  status_detail      TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

-- 14. 外部聊天会话绑定与补读游标表
CREATE TABLE channel_bindings (
  binding_id         TEXT PRIMARY KEY,
  bot_id             TEXT NOT NULL REFERENCES bot_instances(bot_id),
  platform           TEXT NOT NULL,
  external_chat_id   TEXT NOT NULL,
  external_thread_id TEXT NOT NULL DEFAULT '', -- 飞书话题 ID；无原生话题的平台为空串
  chat_kind          TEXT NOT NULL, -- 'direct' | 'group_topic' | 'group_shared'
  project_id         TEXT NOT NULL REFERENCES projects(project_id),
  thread_id          TEXT REFERENCES threads(thread_id),
  last_read_cursor   TEXT,          -- 上次送入 Agent 上下文的消息时间戳/ID 游标
  auto_claimed_rule  TEXT,          -- 若由值班群名规则自动认领，记录命中规则
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  UNIQUE(bot_id, external_chat_id, external_thread_id)
);

-- 15. 群聊环境环形旁路缓存表（为钉钉/企微等无法调 API 拉群历史的通道提供上下文补读）
CREATE TABLE ambient_messages (
  bot_id             TEXT NOT NULL,
  external_chat_id   TEXT NOT NULL,
  external_thread_id TEXT NOT NULL DEFAULT '',
  message_id         TEXT NOT NULL,
  sender_uid         TEXT NOT NULL,
  sender_name        TEXT NOT NULL,
  content_text       TEXT NOT NULL,
  media_refs_json    TEXT NOT NULL DEFAULT '[]',
  sent_at            TEXT NOT NULL,
  PRIMARY KEY (bot_id, external_chat_id, message_id)
);
CREATE INDEX idx_ambient_window ON ambient_messages(bot_id, external_chat_id, external_thread_id, sent_at);
```

---

## 5. Reactor 异步执行与崩溃恢复机制

所有耗时或有外部 I/O 的动作绝不阻塞单写命令协调器，而是拆分为 4 类独立并发度受控的 **Queue-Backed Reactors**：

| Reactor 队列 (`queue_kind`) | 并发互斥键 (`concurrency_key`) | 核心职责 |
| --- | --- | --- |
| `agent_run` | `thread:<threadId>` | 按线程严格串行：拉取/恢复 Worktree -> 拍 `pre` Git 快照 -> 编译双模上下文 -> 分配 BYOS 账号运行 CLI 驱动 -> 流式推送事件 -> 拍 `post` Git 快照 -> 提交 `TurnCompleted`。 |
| `channel_outbound` | `binding:<bindingId>` | 消费语义消息帧，调用对应 Bot 插件发送/更新流式卡片或降级文本，记录远端 `remoteMessageId` 回执与指数退避重试。 |
| `git_snapshot` | `worktree:<worktreeId>` | 执行 Worktree 创建、回滚检出、分支清理与孤儿引用 GC。 |
| `compaction` | `compaction:<threadId>` | 当会话超过 60% 异步水位时，在后台调用轻量辅助模型生成 L1 冷区摘要检查点，校验 `historyEpoch` 未变后提交。 |

### 租约防重入与启动自愈（Lease & Crash Fencing）
- 每个运行中的 Reactor 任务每 `5s` 续期 `lease_until`（租期 `15s`）。
- 若 `ollied` 进程被 `SIGKILL` 或断电重启，启动自检扫描所有处于 `running` 的 `turns` 与过期的 `leased` 任务：
  - 对无存活子进程的运行轮次统一提交 `turn.interrupted` 事件（绝不静默卡死队列），并向关联 IM 群发送可一键 `/retry` 的恢复提示。
