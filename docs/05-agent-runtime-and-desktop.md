# 05. 五大 Agent 运行时、BYOS 账号池、Tauri v2 桌面端与 Phase 2 蓝图

---

## 1. 五大 CLI Agent 统一驱动架构 (`@ollie/agent-sdk` & `@ollie/agents`)

延续初代 Ollie 已验证的协议经验，同时吸收 Orca / T3 Code 的标准化事件流与账号池能力，首期内置 5 款主力编程 Agent 驱动：

| Agent ID | 驱动协议模型 | 进程复用策略 | 上下文注入方式 | 权限拦截钩子 |
| --- | --- | --- | --- | --- |
| `codex` | App-Server JSON-RPC 协议 | `shared` / `per-session` | `native` (`additionalContext`) | `native` (结构化审批回调) |
| `traex` | App-Server JSON-RPC 协议 + 内部鉴权扩展 | `shared` / `per-session` | `native` (`additionalContext`) | `native` (结构化审批回调) |
| `claude` | Claude Code `stream-json` 双向流协议 | `per-session` (`--resume`) | `prompt` / 原生续接 | `native` (Permission Prompt Hook) |
| `antigravity` | ACP (Agent Communication Protocol) | `per-session` | `native` / `prompt` | `native` (ACP Permission Request) |
| `dsh` | DeepSeek Harness ACP 协议 | `per-session` | `prompt` / 原生续接 | `native` / `extension` |

### 1.1 安全执行边界铁律
1. **环境变量最小白名单（`envAllowlist`）**：子进程严禁直接继承 `ollied` 宿主进程的全部 `process.env`（防止泄漏飞书/钉钉/企微的 `AppSecret` 或其他 Agent 的 Token）。
2. **默认拒绝（Fail-Closed Approval）**：任何工具审批回调一旦出现超时、解析异常、子进程断连或通道未确认，**一律判定为 `deny`**，绝不允许因异常降级为自动放行。
3. **运行中丝滑插话（Live Steering）**：当 `Turn` 处于 `running` 状态时，用户在桌面端或 IM 群里追加消息，若驱动声明 `capabilities.steer = true`，立即通过 `driver.steer()` 注入正在运行的轮次，并记入受保护的 `turns.steering_json`；否则自动排入下一轮 `queued` 队列。

---

## 2. BYOS 多账号池与限流自动轮换（Account Pool & Quota Rotation）

针对团队共用工作台或重度并发开发者经常遇到单个 Claude Max / ChatGPT Pro / 内部凭据触发 5 小时滚动限流（`429 / usage limit reached`）的问题，`ollied` 内置 **BYOS（Bring Your Own Subscription）账号池**：

1. **物理隔离配置目录**：
   每个注册到账号池的凭据实例拥有独立宿主目录 `~/.ollie/accounts/<agentId>/<accountId>/`（通过覆写子进程的 `HOME` / `XDG_CONFIG_HOME` / `CODEX_HOME` / `CLAUDE_CONFIG_DIR` 实现多账号并行登录互不覆盖）。
2. **配额感知与健康度状态机**：
   - 每个账号维护状态：`healthy` | `cooldown`（记录驱动返回的 `resetAt` 恢复时间）| `auth_expired`。
   - 调度器优先选择**当前线程上次使用的账号**（以保持 `native_session_key` 不变，最大化原生续接缓存！）。
   - 一旦当前账号返回限流错误，调度器自动将该账号置入 `cooldown(resetAt)`，无缝切换到池中下一个 `healthy` 账号，并自动触发双模上下文引擎的 **Mode B（三温区回放 + 工具足迹微摘要）** 在新账号上续跑该轮任务，全程无需人工介入！

---

## 3. Tauri v2 桌面客户端架构 (`apps/desktop` + `apps/web`)

### 3.1 产品边界定位：「轻量常驻的 Agent 指挥台 + 多 Bot 宿主机」
不重复造重型代码编辑器去替代用户手里的 VS Code / Cursor / Antigravity，而是把 Tauri v2 的低内存（安装包 ~15MB）优势发挥到极致：

1. **多会话 & Worktree 全局指挥看板**：一屏看清当前本机或远程团队服务器上正在运行的 Web 会话、飞书话题、钉钉群和企微群任务状态。
2. **高颜值 Git Diff 审阅器 & 一键跳外部 IDE**：内置基于 Git Hidden Refs 的跨轮次/整分支文件树 Diff 审阅；需要深改代码时，点击「在 Cursor / VS Code / Antigravity / 终端中打开」瞬间唤起外部工具直达该会话专属的 `git worktree` 目录。
3. **系统托盘（Tray）常驻与免公网多 Bot 宿主**：
   - 窗口关闭时自动退驻菜单栏/系统托盘，保持 Sidecar `ollied` 与飞书/钉钉/企微长连接不断线（可选开启“有活跃任务/在线 Bot 时阻止系统休眠”）。
   - 在桌面端可视化添加飞书/钉钉/企微 Bot 凭据，敏感密钥直接存入 macOS Keychain / Windows Credential Manager / Linux Secret Service。
4. **原生级实时审批弹窗**：当后台 Agent 请求高危命令权限时，即使未打开主窗口，桌面端也能弹出原生通知横幅，支持快捷键或一键点击「允许 / 拒绝」。

### 3.2 `DesktopBridge` 同构解耦契约
`apps/web` 通过 `@ollie/contracts` 中的 `DesktopBridge` 接口探测当前运行容器：
- 在普通浏览器中：`window.__OLLIE_DESKTOP__` 未注入，隐藏“退驻托盘 / 本机唤起 IDE / 系统钥匙串”等宿主专属控件，所有核心对话、Diff 审阅、多 Bot 管理 100% 可用。
- 在 Tauri v2 WebView 中：注入 `TauriDesktopBridge` 实现，提供宿主能力增强，实现 **95%+ 前端代码零分叉复用**。

---

## 4. Phase 2 演进架构预留（知识大脑与自动化巡检）

为了确保 Phase 1 新内核上线后无需返工表结构与核心协议，Phase 1 在架构边界上已为 Phase 2 预留标准扩展槽位：

### 4.1 Project Brain 2.0（Git 托管的团队项目知识库）
- **扩展挂载点**：`ContextEngine` 编译请求时预留 `ContextProvider` 插件链。Phase 2 接入 `BrainContextProvider`：
  - **渐进式按需导航**：仅内联 `CONSTITUTION.md` + 显式引用文档 + 高置信匹配摘录，其余输出目录索引（Hints）并将知识库快照以只读目录 `$OLLIE_BRAIN_ROOT` 传给 `SessionOpts.additionalRoots`。
  - **代码锚点防漂移（Code Anchor Drift）**：对比知识文档 Frontmatter 绑定的源码路径与当前 Worktree `HEAD` 树哈希，发生漂移自动降级为仅提示不内联。
  - **会后双轨演进**：新增 `brain_evolution` Reactor 队列，会话完结后提炼有效排障经验走 Track A（小改动直提 + 负面遥测自动 `git revert`）或 Track B（`evolve/*` 分支人工审阅）。

### 4.2 轻量级 Bot Persona 与成员偏好记忆
- 吸收 Orca `~/.orca/bots/<name>/SOUL.md` & `MEMORY.md` 的轻量体验，每个 `bot_instance` 可配置专属人设提示词，并支持按用户维度记住常用分支命名、回复详略风格等轻量偏好。

### 4.3 定时巡检（Scheduled Polling）与只读快照分享
- **定时巡检**：在 `reactor_jobs` 基础上复用 `run_after` 延时调度机制，新增 `polling_tasks` 表与 `stopCondition` 结构化评估器；连续无变化巡检直接复用 L0 温区折叠器。
- **快照分享**：基于 `turns` 的不可变回答快照与 `pre/post` Git Diff 快照导出静态签名 Bundle，通过 `GET /v2/shares/:token` 提供零权限泄漏的只读排障复盘页。
