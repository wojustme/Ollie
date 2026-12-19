# 04. [Phase 2 架构预留] 多 Bot 智能网关：飞书 / 钉钉 / 企业微信·微信适配与降级规范

> **实施节奏说明**：根据当前演进规划，**Phase 1 聚焦打磨「本地守护进程 (`ollied`) + 本地 Web 工作台 + 本地 Tauri v2 桌面客户端」闭环**；飞书、钉钉、企业微信及微信网关等具体 Bot 插件放在 **Phase 2** 落地。
> 之所以在顶层设计阶段先行固化 `@ollie/channel-sdk` 扩展端口，是为了保证 Phase 1 的 `contracts`、`storage` 与 `core` **彻底保持通道无关性（Zero Channel Leakage）**——等到 Phase 2 接入任意 Bot 时，核心状态机与表结构零返工、即插即用。

本章定义 Phase 2 多 Bot 协同层的设计规范：**无需安装专门的手机 App，开发者或团队成员直接通过日常使用的飞书、钉钉、企业微信/微信，即可随时随地协同调度宿主机上的多 Agent 舰队。**

---

## 1. 三大平台能力差异与统一抽象矩阵

飞书、钉钉、企业微信（含智能机器人与自建应用两种形态）在底层协议上差异巨大。`@ollie/channel-sdk` 通过 **显式能力声明（`ChannelCapabilities`）** 将差异收敛到插件边界：

| 能力维度 | 飞书 (`feishu_ws`) | 钉钉 (`dingtalk_stream`) | 企微智能机器人 (`wecom_aibot_ws`) | 企微自建应用 (`wecom_app_webhook`) |
| --- | --- | --- | --- | --- |
| **入站连接方式** | 官方 SDK WebSocket 长连接（**免公网 IP**） | 官方 Stream WebSocket 长连接（**免公网 IP**） | 长连接 / 流式回调（**免公网或轻量隧道**） | HTTP Webhook（需公网 URL / 内网穿透） |
| **原生话题隔离** | **支持**（原生话题群 `thread_id`） | 不支持（单聊 / 普通群） | 不支持（单聊 / 普通群） | 不支持（单聊 / 普通群） |
| **流式输出渲染** | **CardKit JSON 2.0 原生流式更新** | **AI 互动卡片流式更新** | **原生流式消息分片推送** | **不支持流式改消息**（走自动降级引擎） |
| **交互式按钮审批** | 卡片按钮回调 `card.action.trigger` | 互动卡片按钮回调 | 模板卡片交互 / 快捷指令 | 模板卡片按钮回调（或文本指令降级） |
| **源消息表情状态** | 支持（`DONE` / `Alarm` / `OK` 等 Reaction） | 受限（以卡片头部状态徽标代替） | 不支持（以流式首包状态头代替） | 不支持（以轻量收到提示代替） |
| **群历史 API 拉取** | **支持**（已授权绑定群可拉话题/群历史） | **不支持主动回溯**（走本地环形缓存） | **不支持主动回溯**（走本地环形缓存） | **不支持主动回溯**（走本地环形缓存） |

---

## 2. 身份解耦与多 Bot 并发实例池（`BotRegistry`）

1. **彻底打破“一个工作台只能配一个飞书 Bot”的限制**：
   `bot_instances` 表支持动态增删启停任意数量的机器人实例。例如，同一台 `ollied` 可以同时在线：
   - `飞书-核心研发助手`（绑定主仓库，默认 Claude Code）
   - `飞书-CIS 值班机器人`（开启群名正则 `^\[Oncall\]` 自动认领工单群，默认 Traex）
   - `钉钉-前端协同机器人`（绑定前端 Monorepo，默认 Codex）
   - `企微-架构组随身 Bot`（个人或小组移动办公随时提问与审批）
2. **统一身份解析与触发权限链**：
   入站消息到达后，`ChannelGateway` 按以下顺序验证发送者身份：
   - **Step 1**：查 `external_identities(platform, botOrTenant, externalUid)` -> 若已通过 OAuth 或自助绑定码（如工作台生成一次性 `/bind 839201` 发给 Bot 完成双向绑定）关联工作台用户，直接映射为该 `User`。
   - **Step 2**：若未关联正式账号，检查项目级/全局级触发白名单 -> 若命中白名单，映射为受限协作者身份（可触发问答，但默认无高危审批放行权，除非显式授予 `oncall_approver`）。
   - **Step 3**：均未命中 -> 静默忽略或返回可配置的绑定引导提示，绝不触发任何 Agent 子进程。

---

## 3. 语义消息中间层（Semantic Message IR）与自动降级渲染器

`@ollie/core` 与 `AgentRunReactor` 对外只发射与平台无关的 **`SemanticDeliveryFrame`**：

```typescript
// 核心层输出的平台无关语义投递帧（示意）
type SemanticDeliveryFrame =
  | { kind: "ack"; turnId: string; state: "queued" | "running" | "steered" }
  | {
      kind: "progress";
      turnId: string;
      revision: number;
      agentName: string;
      modelId: string;
      streamingMarkdown: string;
      activeTools: { name: string; summary: string; status: "running" | "done" }[];
    }
  | {
      kind: "approval_prompt";
      turnId: string;
      approvalId: string;
      shortCode: string; // e.g. "A104"
      toolName: string;
      targetSummary: string;
      expiresAt: string;
      status: "pending" | "allowed" | "denied" | "expired";
    }
  | {
      kind: "final_result";
      turnId: string;
      status: "completed" | "failed" | "cancelled";
      answerMarkdown: string;
      diffSummary?: { changedFiles: number; insertions: number; deletions: number };
      artifacts: { name: string; mime: string; blobSha256: string; sizeBytes: number }[];
      webThreadUrl?: string;
    };
```

### 3.1 高能力通道原生渲染规范
- **飞书 (`@ollie/channel-feishu`)**：
  - **强制统一使用飞书卡片 JSON 2.0（`schema: "2.0"`、`body.elements`）**，流式阶段与终态共享同一张卡片生命周期（通过 CardKit 流式文本组件高频平滑推流，终态闭合流式开关并附加 Diff 摘要、模型用量脚注与「在工作台打开」按钮），严禁回退或混用废弃的 JSON 1.0 `action`/`note` 结构。
- **钉钉 (`@ollie/channel-dingtalk`)**：
  - 基于钉钉 Stream SDK 接收群 `@`、单聊与卡片回调，使用钉钉 AI 互动卡片流式接口（`streamingUpdate`）实时刷新 Markdown 内容与内联「允许 / 拒绝」审批按钮。
- **企业微信智能机器人 (`wecom_aibot_ws`)**：
  - 利用企微智能机器人原生流式响应协议分片推送 `streamingMarkdown`，工具审批渲染按钮卡片并同步附带文本短码兜底。

### 3.2 低能力通道自动降级引擎（`FallbackDeliveryRenderer`）
当通道插件声明 `capabilities.streamingUpdate = false` 或 `capabilities.interactiveButtons = false`（如企微普通自建应用，或未来扩展的纯文本微信网关）时，`@ollie/channel-sdk` 内置的降级器自动接管，无需各插件重复造轮子：
1. **流式降级**：抑制中间高频 `progress` 帧，仅在 `Turn` 启动超过 3 秒尚未结束时发一条极简提示（`⏳ [Claude] 正在处理，需要审批或完成后将立即通知...`），待 `final_result` 到达后一次性发出排版良好的终态 Markdown/纯文本消息（超长内容自动分段或转为完整 `.md` 附件发送）。
2. **审批降级（双向联动短码）**：无法渲染按钮回调时，自动发送文本审批卡片：
   ```text
   ⚠️ [待审批 #A104] Agent 请求执行命令
   工具：bash
   目标：git push origin ollie/th-8f2a
   有效期：5 分钟内
   👉 直接在本群/私聊回复「允许 A104」或「/approve A104」放行；回复「拒绝 A104」拦截。
   （若当前仅 1 条待审批，直接回复「允许」或「拒绝」即可）
   ```
   而且**四端状态实时同步**：一旦用户在桌面通知或飞书/企微任意一端批准了 `#A104`，其他端上的卡片会自动更新为「已批准」。

---

## 4. 群聊环境消息环形缓存（Ambient Channel Buffer）与群自动认领

### 4.1 跨平台统一的群聊上下文补读
在真实研发群或 On-Call 故障群中，往往是群成员先发了报错截图和十几条排查讨论，最后才 `@Ollie 帮我看下上面这个问题`。
- **飞书话题群**：具备 `capabilities.fetchThreadHistory = true`，首轮被 `@` 时按已授权范围通过 OpenAPI 拉取该话题根帖至当前提问前的历史消息。
- **钉钉群 / 企业微信群**（平台不提供机器人主动拉取群历史消息 API）：
  - 当群已绑定项目（或开启入站旁路缓存）且机器人在群内可见消息时，网关自动将消息写入 SQLite `ambient_messages` **固定容量环形窗口**（默认每群保留最近 `100` 条或 `24 小时` 内消息，自动淘汰旧消息）。
  - 当有人 `@Bot` 触发任务时，网关根据 `channel_bindings.last_read_cursor` 截取上次游标之后的新增群友讨论，统一组装为平台无关的 `AmbientMessage[]` 快照存入 `turns.ambient_json`，并推进游标！

### 4.2 群对话路由与值班群自动认领（On-Call Auto-Claim）
- **三种会话隔离粒度**：
  1. `direct`（私聊）：默认续接当前活跃 `Thread`，发送 `/new` 开启新 `Thread`（自动切换新 `git worktree`）。
  2. `group_topic`（飞书话题群）：`1 个话题 = 1 个独立 Thread (+ 独立 Worktree)`，群内同时开 10 个话题排查 10 个线上告警完全并行不串台。
  3. `group_shared`（钉钉群 / 企微群 / 飞书普通群）：默认按群绑定活跃 `Thread`；也支持通过 `/topic <名称>` 或按引用回复链（Reply-Chain）拆分子线程。
- **通用命令集（三端一致）**：
  `/help`、`/new [标题]`、`/agent <claude|codex|traex|agy|dsh>`、`/status`、`/diff`、`/cancel`、`/approve [code]`、`/deny [code]`、`/bind <projectSlug>`。
- **值班工单群自动认领**：
  项目可配置群名匹配规则（如前缀 `[Oncall-支付]` 或正则）。当任何已授权的飞书/钉钉/企微 Bot 被拉入匹配的新建故障群时，自动将该群绑定到对应项目、分配隔离 Worktree 并发送就绪提示卡片。
