# 01. 总体架构、端云拓扑与 RPC 通信契约

## 1. 架构目标与核心铁律

Ollie v2从零构建的核心目标是：**用一套约 2~3 万行的精悍 TypeScript 内核，同时支撑「个人桌面零配置并发 Agent 指挥台」与「企业多 IM（飞书/钉钉/企微）团队协作及值班平台」。**

为此，全仓严格遵守以下 **四条架构铁律（Invariants）**：

1. **宿主机状态唯一归属原则（Daemon-Centric Ownership）**
   所有项目源码、`git worktree`、CLI Agent 子进程、BYOS 账号目录、SQLite 数据库与 IM Bot 长连接 100% 运行在无头守护进程 `ollied` 中。Web 浏览器、Tauri v2 桌面壳与 IM Bot 全部只是 `ollied` 的**控制面与投影视图**，绝不允许客户端越过 `ollied` 直接读写工作区状态。
2. **领域与核心层零通道污染（Zero Channel Leakage）**
   `@ollie/contracts` 与 `@ollie/core` 严禁出现任何特定 IM 厂商的数据结构、URL 规则或卡片协议（彻底根除 v1 中 `FeishuTopicInput`、`ou_` 正则、`CardDeliveryStage` 侵入领域层的耦合）。
3. **单写命令驱动与读写分离（Command -> Event + Projection）**
   任何状态变更（无论来自桌面点击、Web 操作还是企业微信群 `@Bot`）都必须转化为带 `idempotencyKey` 的标准 `Command`，由单写事务原子落盘 `DomainEvent` 并更新 SQLite 读投影与 Reactor 任务表。
4. **能力驱动而非名称分支（Capability-Driven Dispatch）**
   不论是对下层的 5 种 CLI Agent（`AgentCapabilities`），还是对上层的飞书/钉钉/企微通道（`ChannelCapabilities`），内核一律根据声明的能力位选择执行路径或降级路径，禁止在业务代码中写 `if (channel === "feishu")` 或 `if (agent === "claude")`。

---

## 2. 系统全局拓扑图

```mermaid
flowchart TB
    subgraph Surfaces["多端接入与协同层 (Control Surfaces)"]
        TUI["TUI 终端对话工作台 (`ollie`)\n(SSH 开发机 / 本地终端 · 类 tmux 挂起续接\n热切 Agent / 单键审批 / 终端 Diff)"]
        Desktop["Tauri v2 桌面客户端\n(Shared Web UI + DesktopBridge\n系统托盘 / Keychain / 原生通知 / 唤起外部 IDE)"]
        Web["本地 & 团队 Web 工作台\n(`ollie web` · Shared React UI)"]
        subgraph Bots["[Phase 2] 多 Bot 并发接入层"]
            Feishu["飞书 Bot 实例池\n(WS 长连接 + JSON 2.0 流式卡片)"]
            DingTalk["钉钉 Bot 实例池\n(Stream 模式 + AI 互动卡片)"]
            WeCom["企业微信/微信 Bot 实例池\n(智能机器人长连接 / Webhook / 网关)"]
        end
    end

    subgraph Daemon["ollied 核心无头守护进程 (Headless Daemon)"]
        RPC["HTTP REST + WebSocket RPC 网关\n(鉴权 / Command 路由 / 增量 Event 订阅推送)"]
        ChannelGW["Multi-Bot Channel Gateway\n(语义消息 IR / 自动降级渲染器 / 环形群消息缓存 / 群自动认领)"]
        Decider["Command Coordinator & Pure Deciders\n(幂等校验 / 权限矩阵 / 审批状态机 / 历史纪元控制)"]
        Store[("node:sqlite (WAL)\nevents + projections + reactor_jobs\n+ blobs (SHA-256 附件库)")]
        Reactors["Queue-Backed Reactors\n(AgentRun / ContextCompaction / ChannelDelivery / GitSnapshot)"]
        ContextEng["双模上下文引擎\n(Native Resume 判定 + Hot/L0/L1 三温区编译 + 工具足迹微摘要)"]
        WorktreeMgr["Workspace & Git Snapshot Engine\n(git worktree 并发池 + refs/ollie/* Hidden Refs)"]
        AccountPool["BYOS Agent Account Pool\n(隔离 HOME 目录 / 额度监控 / 限流自动轮换)"]
    end

    subgraph CLIs["宿主机 CLI Agents (Supervised Child Processes)"]
        Codex["Codex"]
        Claude["Claude Code"]
        Traex["Traex"]
        AGY["Antigravity"]
        DSH["DeepSeek Harness"]
    end

    TUI <-->|"Loopback / SSH WS RPC"| RPC
    Desktop <-->|"Loopback / Remote WS RPC"| RPC
    Web <-->|"HTTP(S) + WS RPC"| RPC
    Feishu & DingTalk & WeCom <--> ChannelGW
    ChannelGW <-->|"标准化 Command / 订阅语义 Event"| Decider
    RPC <--> Decider
    Decider <-->|"单事务原子写入"| Store
    Store <-->|"租约拉取任务 & 回写结果 Command"| Reactors
    Reactors --> ContextEng
    Reactors --> WorktreeMgr
    Reactors --> ChannelGW
    Reactors --> AccountPool
    AccountPool --> Codex & Claude & Traex & AGY & DSH
```

---

## 3. 两种运行形态的无缝统一

依靠 `ollied` 与前端的彻底解耦，同一套二进制与前端代码天然支持两种运行模式：

### 模式 A：本机单人/随身宿主机模式（Local Solo Mode）
1. 用户安装并打开 **Tauri v2 桌面客户端**。
2. Rust 主进程自动以 Sidecar 方式在 `127.0.0.1:<ephemeral_port>` 拉起本机 `ollied`，生成每实例随机 Loopback Bearer Token 注入前端内存。
3. **零配置开箱即用**：自动创建默认本地所有者账号（`local-owner`），自动探测本机 `PATH` 中已安装的 `claude`、`codex`、`traex`、`agy`、`dsh`，无需配置 `.env` 或任何 OAuth 即可选本地 Git 仓库开聊。
4. **随身多 Bot 网关**：用户在桌面端填入飞书/钉钉/企微智能机器人的长连接凭据（加密存入系统 Keychain），最小化到托盘后，无需公网 IP 即可在外出时通过手机飞书/钉钉/企业微信遥控本机 Agent 改代码、审 Diff、批权限。

### 模式 B：远程团队工作台模式（Team Server Mode）
1. 团队在内网开发机或云主机运行 `ollied serve --config ollie.toml`。
2. 启用多成员身份认证（本地账号密码 / 企业 OIDC / OAuth 插件），成员在个人设置中自助绑定各自的飞书、钉钉、企微身份。
3. 成员既可通过浏览器访问 Web 工作台，也可在自己电脑的 **Tauri v2 桌面客户端**中添加该远程服务器地址（支持多 Profile 切换），直接获得远程工作台的系统级审批通知与流畅桌面体验。

---

## 4. 包依赖分层（Monorepo Dependency DAG）

严禁循环依赖与反向依赖，各包依赖方向严格自底向上（其中具体 IM 机器人插件位于 **Phase 2** 按需接入，**Phase 1** 仅保留 `@ollie/channel-sdk` 纯契约端口确保内核零通道耦合）：

```mermaid
flowchart BT
    contracts["@ollie/contracts\n(零运行时重依赖：领域类型 / Command / Event / RPC / DesktopBridge)"]
    client["@ollie/client\n(TUI / Web / Desktop 三端共享游标同步 Store & 命令构造器)"]
    agent_sdk["@ollie/agent-sdk\n(AgentDriver / AgentManifest / AccountPool 契约)"]
    channel_sdk["@ollie/channel-sdk\n(Phase 2 扩展端口：ChannelPlugin / Message IR / Fallback)"]
    storage["@ollie/storage\n(node:sqlite WAL 事件存储 / 投影事务 / Reactor 队列)"]
    workspace["@ollie/workspace\n(git worktree 池 / refs/ollie/* 隐藏引用快照与 Diff)"]
    core["@ollie/core\n(纯函数 Deciders / 双模上下文引擎 / L0 折叠器)"]
    agents["@ollie/agents\n(codex / claude / traex / antigravity / dsh 清单与账号池)"]
    ollied["@ollie/ollied\n(本地优先守护进程：Loopback WS RPC + Reactor Runner + Channel 插槽)"]
    tui["@ollie/tui\n(交互式终端 TUI 对话工作台 + 统一 `ollie` CLI)"]
    web["@ollie/web\n(Local Web & Desktop 共享可视化前端)"]
    desktop["@ollie/desktop\n(Tauri v2 桌面薄壳 + Sidecar + 唤起外部 IDE)"]
    ch_bots["[Phase 2 插件] channels/feishu · dingtalk · wecom · wechat"]

    contracts --> client
    contracts --> agent_sdk
    contracts --> channel_sdk
    contracts --> storage
    contracts --> workspace
    contracts & agent_sdk & channel_sdk --> core
    agent_sdk --> agents
    contracts & channel_sdk & storage & workspace & core & agents --> ollied
    channel_sdk -.->|"Phase 2 热插拔实现"| ch_bots
    ch_bots -.->|"Phase 2 注册到 ollied"| ollied
    contracts & client & agents --> tui
    contracts & client --> web
    contracts & web --> desktop
```

---

## 5. WebSocket RPC 与实时事件同步协议

为彻底替代初代 Ollie 高延迟、高开销的 `/v1/changes` HTTP 轮询，Ollie 采用单一多路复用的 **WebSocket RPC + 游标事件流协议**（同时保留少量 REST 端点用于大文件/附件上传下载、Webhook 接收与健康检查）。

### 5.1 帧类型（Frame Envelope）

所有客户端（Web、Tauri Desktop）连接 `ws(s)://<host>/v2/rpc` 后交互四类 JSON 帧：

1. **`cmd`（写命令请求）**：携带 `requestId`、`idempotencyKey`、`expectedVersion`（可选乐观锁）及具体 `CommandPayload`。
2. **`qry`（读查询请求）**：携带 `requestId` 与具体 `QueryPayload`（读取 SQLite 读模型投影或 Git Diff）。
3. **`res`（命令/查询响应）**：对应 `requestId`，返回 `{ ok: true, data, lastEventSeq }` 或结构化错误 `{ ok: false, error: { code, message, retryable } }`。
4. **`evt`（服务端实时推送事件）**：携带全局单调递增的整数序号 `seq`、`streamId`（如 `thread:<id>`、`project:<id>`、`bot:<id>`）与 `DomainEvent`。

### 5.2 断线重连零丢失对账（Cursor Catch-up）

- 客户端本地维护已消费的最大 `lastSeenSeq`。
- 网络闪断或桌面休眠唤醒重连时，发送 `{ type: "sub", afterSeq: lastSeenSeq, scopes: ["workbench"] }`。
-- 若 `lastSeenSeq` 仍在 `events` 保留窗口内，`ollied` 直接按序补推 `(lastSeenSeq, currentSeq]` 的增量事件，前端 Store 无缝快进，无需整页刷新。
- 若落后跨度超过阈值（如离线数天），服务端返回 `{ type: "reset_required", currentSeq }`，客户端自动重拉一次当前激活视图的读投影快照。

### 5.3 HTTP REST 辅助端点（仅限流媒体与外部回调）

| 路径 | 用途 |
| --- | --- |
| `GET /healthz` | 守护进程存活、SQLite 状态、活跃 Worktree 与在线 Bot 健康摘要 |
| `POST /v2/blobs` / `GET /v2/blobs/:sha256` | 大附件、截图与产物文件的二进制流式上传与带鉴权下载 |
| `POST /v2/webhooks/:platform/:botId` | 接收需 HTTP 回调的通道事件（如企业微信自建应用消息与卡片回调） |
| `GET /v2/shares/:shareToken` | *(Phase 2)* 免登录只读会话与 Diff 快照分享读取 |
