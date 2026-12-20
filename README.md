# Ollie

[下载最新版 macOS 安装包](https://github.com/wojustme/Ollie/releases/latest) · [发布流程](#发布-macos-安装包)

支持 macOS 13.5 及以上版本。Apple Silicon 请选择 `aarch64.dmg`，Intel 请选择 `x64.dmg`。将 Ollie 拖入「应用程序」即可使用。自 v0.0.3 起，桌面版内置 Node.js 运行时，无需单独安装 Node.js、npm 或 pnpm。未配置开发者证书时，安装包使用临时签名，macOS 可能会阻止首次打开。

> **新一代本地优先（Local-First）、三端同构（本地 TUI 终端 + 本地 Web 工作台 + Tauri v2 桌面端）并预留多 Bot 协同扩展的多 Agent 编程指挥台。**

本仓库是从零设计的新一代 **Ollie（v2）**。它保留了初代 Ollie 在**跨异构 Agent 会话接力、可审计三温区上下文压缩与权限审批治理**上的核心优势，同时深度吸收了 `stablyai/orca` 与 `pingdotgg/t3code` 的工程精华，将原本 11 万行重耦合单体精简为一套边界清晰、零重型 ORM 依赖、**开箱免配 `.env` / 免 OAuth 即可本地直启**的现代化模块化架构。

---

## 一、核心设计哲学（为什么从零设计？）

| 维度 | 初代 Ollie (v1) | Orca / T3 Code | **新版 Ollie (v2)** |
| --- | --- | --- | --- |
| **本地上手与交互形态** | 纯 Web + 必须先配 `.env` 与飞书 OAuth 才能真跑 | Orca 重桌面 IDE；T3 Code 本地 Web/桌面/手机 | **`ollied` 本地守护进程 + TUI 终端 / 本地 Web / Tauri v2 桌面三端实时互通**（零配置开箱即用，支持类 `tmux` 后台挂起与多端接力） |
| **状态与存储内核** | TypeORM 跨三库兼容层 + HTTP `/changes` 轮询 | T3 Code 采用 `node:sqlite` 事件溯源（强绑 `Effect-TS`） | **原生 `node:sqlite` (WAL) 单写事件溯源 + Reactor 异步队列 + WebSocket RPC**（标准 TypeScript，零重型依赖） |
| **工作区与快照** | 自研 SHA-256 Blob 目录拷贝与清单 | `git worktree` + Git Hidden Refs | **原生 `git worktree` 并发池 + `refs/ollie/*` 隐藏引用零拷贝快照/Diff/回滚** |
| **上下文连续性** | 默认每轮新建进程重放问答，丢弃工具轨迹 | 默认原生会话常驻，仅切模型时注入历史 | **双模上下文引擎**：同 Agent 默认原生续接（吃满 Prompt Cache）；跨 Agent/改历史自动退回**三温区回放 + 工具/文件足迹微摘要** |
| **Agent 凭据管理** | 单机静态环境变量探测 | BYOS 多账号池与限流轮换 | **五大 CLI 驱动统一契约 + BYOS 多账号隔离目录与配额自动轮换** |
| **多 Bot 扩展性** | 全局单实例飞书，飞书语义侵入 `domain`/`core` | 专属手机 App 或依赖云端中继的个人 Slack 连接器 | **核心零通道污染**：Phase 1 预留 `@ollie/channel-sdk` 语义消息端口，Phase 2 零返工热插拔飞书/钉钉/微信系 Bot |

---

## 二、总体架构图与四层职责梳理

> 交互式高清架构图（支持深浅色主题切换、四层视角聚焦、动态数据流与 SVG/PNG 导出）：[`docs/diagrams/architecture-overview.html`](./docs/diagrams/architecture-overview.html)

```mermaid
flowchart LR
    subgraph Surfaces["1. 多端平权控制面 (Control Surfaces)"]
        TUI["TUI 终端工作台\n(@ollie/tui · Ink / ollie CLI)"]
        Web["本地 Web 工作台\n(@ollie/web · React)"]
        Desktop["Tauri v2 桌面客户端\n(@ollie/desktop · Sidecar + 托盘)"]
        IDE["外部主力 IDE\n(Cursor / VS Code / AGY)"]
        ClientSDK["三端共享同步层\n(@ollie/client · afterSeq 游标)"]
    end

    subgraph Phase2Bots["[Phase 2] 多 Bot 协同入口"]
        Bots["多 IM 机器人池\n(飞书 / 钉钉 / 企微·微信)"]
    end

    subgraph Daemon["2 & 3. ollied 本地无头守护进程 (@ollie/ollied · 免配置 local-owner)"]
        SQLite[("node:sqlite (WAL)\n(@ollie/storage)\nevents + 投影表 + outbox")]
        Decider["RPC 网关与纯函数决策器\n(@ollie/core · 单写幂等 + 审批)"]
        ChannelPort["通道语义扩展端口\n(@ollie/channel-sdk · 自动降级)"]
        ContextEng["双模上下文引擎\n(Native Resume + Hot/L0/L1\n+ 工具文件足迹微摘要)"]
        Reactor["Reactor 队列与 BYOS 账号池\n(@ollie/agents · 429 自动轮换)"]
        Worktree["Worktree 快照引擎\n(@ollie/workspace · GIT_INDEX_FILE)"]
    end

    subgraph HostEnv["4. 宿主机受控执行与代码层"]
        CLIs["五大 CLI Agents\n(Claude / Codex / Traex / AGY / DSH)"]
        GitRepo[("本地 Git 仓库\nWorktrees + refs/ollie/*")]
    end

    TUI & Web & Desktop --> ClientSDK
    Desktop -->|"一键打开 Worktree"| IDE
    ClientSDK <-->|"WebSocket RPC"| Decider
    Bots -.->|"Phase 2 热插拔"| ChannelPort
    ChannelPort -.->|"标准化 Command"| Decider
    Decider -->|"单事务原子落盘"| SQLite
    Decider -->|"Outbox 异步任务"| Reactor
    Reactor -->|"双模编译"| ContextEng
    Reactor -->|"执行前/后快照"| Worktree
    Reactor -->|"白名单环境 + 默认拒绝审批"| CLIs
    Worktree -->|"Hidden Refs 零拷贝快照"| GitRepo
```

### 四层核心架构职责

1. **多端平权控制面（`apps/tui` · `apps/web` · `apps/desktop` + `@ollie/client`）**
   - 终端界面绝不直接读写文件系统或拉起 Agent 子进程，统一通过 `@ollie/client` 的单调递增 `afterSeq` 游标订阅 `ollied` 的 WebSocket RPC 事件流。
   - **TUI 终端工作台**：基于纯 Node 26 + `Ink`，敲 `ollie` 直进对话，支持 `/agent` 中途热切模型、`Y`/`N` 单键审批、`/diff` 看变更，以及 `Ctrl+D` 类 `tmux` 后台挂起与重连秒级追平。
   - **本地 Web 与 Tauri v2 桌面端**：95% 共享 UI；桌面端通过 `DesktopBridge` 增强 Sidecar 托管、托盘常驻、系统级审批通知与一键唤起外部 IDE 打开对应 `git worktree`。
2. **单写事件溯源内核（`apps/ollied` + `@ollie/storage` + `@ollie/core`）**
   - **零配置免登录直启**：本地模式启动时自动在 SQLite 中初始化 `local-owner`，无需配置 `.env` 或飞书 OAuth。
   - **单事务原子状态机**：基于 Node 26 内置 `node:sqlite` (WAL)，每条写命令经纯函数 `Decider` 校验后，在**同一个 SQLite 事务**内原子写入 `events` 事件日志、读模型投影表、`command_receipts` 幂等回执与 `reactor_jobs` 副作用任务表。
3. **双模上下文与无侵入 Git 快照层（`@ollie/core` + `@ollie/workspace`）**
   - **双模上下文引擎**：同 Agent 连续对话且 `historyEpoch` 未变时默认走 **原生会话续接（`native_resume`）** 吃满模型 KV Cache；一旦中途切 Agent 或回滚删改历史（递增 `historyEpoch`），自动退回 **三温区回放（Cold L1 摘要检查点 + Warm L0 代码块零成本规则折叠 + Hot 原文 + 受保护 `Steering` 插话纠偏 + `TurnArtifactFootprint` 文件/命令足迹微摘要）**，消除换 Agent 后的“代码探索失忆”。
   - **Git Hidden Refs 快照**：支持每线程独立 `git worktree`，每轮执行前后通过临时 `GIT_INDEX_FILE` 将工作区树写入隐藏引用 `refs/ollie/threads/<id>/turns/<seq>/{pre,post}`，不污染用户当前 `HEAD` 与暂存区即可毫秒级算 Diff 与回滚。
4. **五大 Agent 运行时与渐进式扩展层（`@ollie/agent-sdk` · `@ollie/agents` · `@ollie/channel-sdk`）**
   - 统一纳管 `Claude Code`、`Codex`、`Traex`、`Antigravity`、`DSH`，执行严格环境变量白名单与默认拒绝（Fail-Closed）审批，支持 BYOS 多账号物理隔离与 `429` 限流自动冷却轮换。
   - `@ollie/channel-sdk` 预留零厂商耦合的语义通道端口，确保 Phase 2 挂载飞书、钉钉、企微/微信机器人时核心层零返工。

---

## 三、目录划分与模块依赖边界

新版 Ollie 的目录按 **「源码工程目录（Monorepo）」** 与 **「宿主机运行数据目录（`~/.ollie`）」** 两层划分。

### 3.1 源码工程目录划分（pnpm Monorepo）

仓库顶层分为 **`packages/`（纯能力与领域包，自底向上单向依赖）**、**`apps/`（四个可独立交付的运行端）** 和 **`docs/`（架构规范与图表）**：

```text
.
├── package.json / pnpm-workspace.yaml / tsconfig.base.json
├── docs/                           # 01~06 架构与模块详细设计规范
│   └── diagrams/                   # 独立可交互 HTML 架构总览图
│
├── packages/                       # ── 核心底座与共享 SDK（自底向上单向依赖）──
│   ├── contracts/                  # @ollie/contracts   零外部依赖：领域模型、Command/Event、WS RPC 帧、DesktopBridge 契约
│   ├── client/                     # @ollie/client      TUI / Web / Desktop 三端 100% 共用的 afterSeq 游标同步 Store 与命令构造器
│   ├── storage/                    # @ollie/storage     基于 Node 26 node:sqlite (WAL) 的单写事件日志、读模型投影与 Reactor 队列
│   ├── workspace/                  # @ollie/workspace   git worktree 并发池 + 临时 GIT_INDEX_FILE + refs/ollie/* 隐藏引用快照/Diff
│   ├── agent-sdk/                  # @ollie/agent-sdk   CLI Agent 驱动统一协议接口、能力声明校验、Fail-Closed 审批钩子契约
│   ├── agents/                     # @ollie/agents      五大驱动实现（claude / codex / traex / antigravity / dsh）与 BYOS 账号轮换池
│   ├── core/                       # @ollie/core        纯函数业务内核：命令决策器（Deciders）、双模上下文规划器、L0 规则折叠器
│   └── channel-sdk/                # @ollie/channel-sdk [Phase 2 扩展口] 零厂商耦合的语义消息 IR、能力矩阵与短码自动降级渲染器
│   │
│   ├── channels/                   # [Phase 2 新增] 飞书 (feishu) / 钉钉 (dingtalk) / 企微与微信 (wecom / wechat) 具体插件包
│   └── brain/                      # [Phase 3 新增] Project Brain 2.0 知识库渐进检索、代码锚点漂移检测与会后演进引擎
│
└── apps/                           # ── 四个可交付运行端（全部围绕 ollied 协同）──
    ├── ollied/                     # @ollie/ollied      无头守护进程宿主：组装 HTTP/WS RPC、SQLite、Reactor Worker 与驱动池
    ├── tui/                        # @ollie/tui         统一 `ollie` CLI + Ink 终端对话工作台（热切模型 / 单键审批 / 类 tmux 挂起）
    ├── web/                        # @ollie/web         本地与团队共享的 React Web 工作台（多 Worktree 看板、Diff 审阅、审批中心）
    └── desktop/                    # @ollie/desktop     Tauri v2 桌面端薄壳（src-tauri Sidecar 配置、托盘常驻、唤起外部 IDE 桥接）
```

### 3.2 宿主机运行时数据目录划分（`~/.ollie/`）

运行时**绝不在用户的业务 Git 仓库中写入杂乱状态文件**（代码快照使用原生 `.git/refs/ollie/*`），所有平台数据统一收敛在 `~/.ollie/`（可通过 `--home` 或 `OLLIE_HOME` 覆盖）下按职责物理隔离：

```text
~/.ollie/
├── config.toml                     # 可选全局配置（本地单人模式零配置即可启动，无需 .env）
├── run/
│   ├── ollied.sock                 # 本地控制 Unix Socket（供 `ollie stop/status/tui` 安全握手与优雅停机）
│   └── ollied.json                 # 当前活跃守护进程监听端口与实例元数据
├── state/
│   ├── ollie.db                    # node:sqlite 主库（WAL 模式：events + 读投影表 + reactor_jobs）
│   ├── ollie.db-wal / ollie.db-shm
│   └── blobs/                      # 输入图片/附件与非代码产物的 SHA-256 内容寻址归档（如 ab/ab39f...）
├── worktrees/
│   └── <project-slug>/
│       └── <thread-short-id>/      # 每个并行会话独立的 git worktree 工作目录（一键在外部 IDE 打开即此路径）
├── accounts/
│   └── <agent-id>/
│       └── <account-id>/           # BYOS 多账号物理隔离 HOME/CONFIG 目录（多套 Claude/Codex 订阅互不串号）
└── logs/
    └── ollied-YYYY-MM-DD.log       # 按日自动轮转与过期清理的守护进程及协议诊断日志
```

### 3.3 目录划分的三条防腐硬约束

1. **客户端禁碰宿主机 I/O**：`apps/tui`、`apps/web`、`apps/desktop`（除宿主窗口/外部 IDE 唤起桥接外）只依赖 `@ollie/contracts` 与 `@ollie/client`，严禁直接引用 `@ollie/storage` 或 `@ollie/workspace`。
2. **核心层纯函数化**：`@ollie/core` 只负责无副作用的命令状态决策与双模上下文拼装，不直接执行 SQL、不 `spawn` 子进程；外部 I/O 副作用一律由 `apps/ollied` 中的 Reactor 队列驱动。
3. **插件向内依赖、内核向外零感知**：后续在 `packages/channels/*` 接入飞书/钉钉/微信，或在 `packages/agents/*` 扩展新 CLI 驱动，只需实现对应 SDK 接口并注册到 `apps/ollied`，`contracts`、`storage`、`core` 无需修改。

---

## 四、详细架构设计文档导航

完整技术规范位于 [`docs/`](./docs/) 目录：

1. [01. 总体架构、端云拓扑与 RPC 通信契约](./docs/01-architecture-overview.md)
2. [02. `node:sqlite` 事件溯源、数据表 Schema 与 Reactor 状态机](./docs/02-storage-and-event-engine.md)
3. [03. `git worktree` 隐藏引用快照与双模上下文引擎设计](./docs/03-workspace-and-context-engine.md)
4. [04. [Phase 2 架构预留] 多 Bot 智能网关：飞书 / 钉钉 / 企业微信·微信适配与降级规范](./docs/04-multi-bot-channel-gateway.md)
5. [05. 五大 Agent 运行时、BYOS 账号池、Tauri v2 桌面端与后续演进蓝图](./docs/05-agent-runtime-and-desktop.md)
6. [06. TUI 终端对话工作台与统一 `ollie` CLI 设计规范](./docs/06-tui-and-cli-workbench.md)

---

## 五、分阶段演进路线图

### Phase 1：本地优先新内核 + 本地 TUI / 本地 Web / 本地桌面客户端（当前首期聚焦）
- [x] 顶层架构文档集（含 TUI 专项规范）、Monorepo 工程骨架与全链路 TypeScript 核心契约定义
- [x] **零配置免登录本地直启底座**：SQLite WAL 自动初始化 `local-owner`，免 `.env`、免 OAuth 直接驱动本机仓库与 CLI Agent
- [x] **三端共享同步内核 (`@ollie/client`) 与 TUI 控制器骨架 (`@ollie/tui`)**：支持 TUI / Web / Desktop 游标断线续接、中途热切 Agent、运行中插话纠偏与单键工具审批
- [x] 完善 `apps/ollied` HTTP + WebSocket RPC 服务端与 Reactor 循环连接真实 CLI 驱动子进程
- [x] 完善 `apps/tui` 基于 `Ink` 的终端交互渲染层（流式 Markdown、内联审批条、终端分栏 Diff 审阅）
- [x] 完善 `apps/web` 本地可视化工作台与 `apps/desktop` Tauri v2 壳（Sidecar 生命周期、系统托盘、一键打开外部 IDE）

### Phase 2：多 Bot 随身与团队协同网关（飞书 / 钉钉 / 企业微信·微信）
- [ ] 基于 `@ollie/channel-sdk` 零内核侵入接入飞书（WS + JSON 2.0 CardKit）、钉钉（Stream + AI 卡片）、企微/微信网关
- [ ] 落地能力矩阵自动降级渲染器、群聊环形消息缓存、值班群自动认领与远程团队多用户绑定

### Phase 3：团队知识大脑与自动化巡检
- [ ] **Project Brain 2.0**：Git 托管的项目知识库、渐进式按需导航、代码锚点防漂移与 Track A/B 会后演进
- [ ] **定时巡检与只读分享**：带 `stopCondition` 的周期巡检任务与脱敏快照分享页

---

## 六、开发与验证命令

从源码构建要求 **Node.js `>=26.15.0`**（原生启用 `node:sqlite` 与 `node:test`）与 **pnpm `>=10`**。

```bash
# 全仓 TypeScript 严格类型检查与编译
pnpm run typecheck

# 运行核心契约、node:sqlite 事件存储、Git 隐藏引用、双模上下文与 TUI 三端同步单元测试
pnpm test

# 一键执行类型检查 + 全量测试
pnpm run check
```

## 发布 macOS 安装包

构建时，`build:sidecar` 按目标架构下载 `.node-version` 指定的官方 Node.js，校验 SHA-256 并将运行时与许可证打入应用。升级 Node.js 时，请同时更新 `scripts/bundle-macos-node.sh` 中两个架构的校验值并核对最低 macOS 版本。

在已同步的 `main` 上执行 `pnpm run release:prepare next`，将所有清单的 `0.0.N` 递增一位。加上 `--dry-run` 可预览变更。检查差异，执行 `pnpm run release:check && pnpm run check`，提交并推送版本变更后，选择一种发布方式。

- **推送标签**。执行以下命令。[Release Desktop](https://github.com/wojustme/Ollie/actions/workflows/release-desktop.yml) 会校验版本，构建并挂载验证两种架构的 DMG，全部通过后自动发布。

  ```sh
  tag="v$(node -p 'require("./package.json").version')"
  git tag -a "$tag" -m "Release $tag"
  git push origin "$tag"
  ```

- **网页发布**。在 [New release](https://github.com/wojustme/Ollie/releases/new) 选择更新后的提交，创建对应的 `v0.0.N` 标签并发布。构建完成后，工作流将两个 DMG 加入该版本的 Assets，保留手写说明。

仅需试构建时，可在 Release Desktop 手动运行并留空 `tag`。填写已有标签会重新构建并替换该版本的 DMG。
