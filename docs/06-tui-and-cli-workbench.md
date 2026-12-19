# 06. TUI 终端对话工作台与统一 `ollie` CLI 设计规范

## 1. 设计定位：三端平权（TUI · Web · Desktop 实时互通）

在 Phase 1 本地优先架构中，**TUI 终端对话工作台（`@ollie/tui`）** 与 **本地 Web（`@ollie/web`）**、**Tauri v2 桌面端（`@ollie/desktop`）** 处于完全平权的第一梯队，三者共用 `@ollie/client` 状态同步内核并连接同一个后台守护进程 `ollied`：

```mermaid
flowchart LR
    TUI["终端 TUI 工作台\n`ollie` / `ollie .`\n(SSH 开发机 / CloudIDE / 本地终端)"]
    Web["本地 Web 工作台\n`ollie web`\n(浏览器大屏审阅)"]
    Desktop["Tauri v2 桌面客户端\n(系统托盘 / 原生通知 / 唤起外部 IDE)"]

    ClientSDK["@ollie/client\n(统一 afterSeq 游标同步 Store + 命令构造器)"]
    Daemon["ollied 无头守护进程\n(node:sqlite WAL + git worktree + 双模上下文 + 5 大 Agent)"]

    TUI & Web & Desktop --> ClientSDK
    ClientSDK <-->|"Loopback / SSH WebSocket RPC"| Daemon
```

### 相比“直接裸跑单个 Agent CLI”的四大优势
1. **单一终端界面统管并热切 5 大 Agent**：无需在 `claude`、`codex`、`traex`、`agy`、`dsh` 五套命令与快捷键之间切换；同一会话中途输入 `/agent codex`，后台自动通过双模上下文引擎注入三温区历史与前序修改文件足迹（`TurnArtifactFootprint`）。
2. **类 `tmux` 的后台常驻与跨端无缝接力（Detach & Re-attach）**：
   - 终端输入 `Ctrl+D` 或 `/detach`（甚至 SSH 意外断线），仅断开 TUI 视图，后台 `ollied` 中的长耗时 Agent 任务继续执行；
   - 随时重新执行 `ollie` 通过 `afterSeq` 游标毫秒级追平增量流式输出，也可同时打开本地 Web 或桌面客户端协同查看、插话或审批**同一个 Thread**。
3. **内置多 Worktree 并行切换与 Git Hidden Refs Diff 审阅**：无需另开终端敲 `git diff`，在 TUI 内按 `/diff` 或 `Tab` 直接查看每轮精确的 `pre -> post` 隐藏引用代码变更，并支持一键 `/rollback`。
4. **运行中丝滑插话（Live Steering）与单键审批**：Agent 流式执行期间，底部输入框保持激活，回车自动转为 `turn.steer` 实时纠偏；遇到高危命令时弹出内联审批横幅，按 `Y` / `N` 单键放行或拦截。

---

## 2. 技术选型：纯 Node 26 + `Ink`（React for Terminal）

- **渲染层选型**：采用 **`Ink`（React 组件树 + Yoga Flexbox WASM 布局引擎）** 构建终端响应式分栏、流式 Markdown 高亮、虚拟滚动与键盘焦点管理。
- **零原生 C++ 编译负担**：`Ink` + Yoga WASM 与 `node:sqlite` 均在 **Node.js `>=26.15.0`** 下纯 JS/WASM 直跑，无需 `node-gyp`、Python 或 C/C++ 工具链，完美适配 npm 单包全局分发与精简 Linux 容器环境。
- **核心与视图分层**：所有会话状态机、游标续接、斜杠命令解析与快照构造沉淀在纯 TypeScript 的 `TuiWorkbenchSession`（见 `apps/tui/src/tui-workbench.ts`）与 `@ollie/client` 中，既能驱动 Ink 交互界面，也能在无 TTY 环境下做 100% 确定性帧快照单测。

---

## 3. 统一 `ollie` CLI 命令体系

安装或链接后，开发者只需记住一个顶层命令 `ollie`：

| 命令 | 行为说明 |
| --- | --- |
| `ollie` / `ollie <dir>` | **默认进入交互式 TUI 对话工作台**。若本机 `ollied` 未启动则自动在后台拉起，将 `<dir>`（默认当前目录 `.`）自动绑定或匹配为 `Project`，恢复或新建活跃 `Thread`。支持 `--agent <id>`、`--thread <id>`、`--server <wsUrl>`。 |
| `ollie web [dir]` | 确保后台 `ollied` 运行，注册目录并自动唤起系统浏览器打开本地 Web 工作台（`http://127.0.0.1:3410`）。 |
| `ollie start [--foreground]` | 显式启动后台（或前台）`ollied` 守护进程，支持 `--port`。 |
| `ollie stop` / `restart` / `status` | 通过本地控制通道请求优雅停机（等待活跃快照落盘）、重启或查看监听端口、SQLite 路径与活跃任务数。 |
| `ollie logs [-f]` | 查看 `~/.ollie/logs/` 按日轮转日志。 |
| `ollie doctor` | **本机环境一键体检**：探测 Node 26 `node:sqlite`、`git` 以及 `PATH` 上已安装的 `claude`、`codex`、`traex`、`agy`、`dsh` 路径与可用状态。 |

---

## 4. TUI 界面布局与交互热键规范

### 4.1 终端双模主视口布局

```text
╭─ Ollie TUI ── repo: payment-core (wt: ollie/th-8f2a) ── agent: claude/sonnet ── [Native Resume · seq=42] ─╮
│ Threads (Ctrl+T)     │ #1 User (claude): 排查 token 刷新并发竞态并补齐单测                                 │
│ ● 鉴权并发修复 [claude]│    ↳ [Live Steer]: 不要改动对外导出的函数签名                                      │
│ ⏳ 订单导出优化 [codex]│    ▸ Read src/auth/refresh.ts  ·  ▸ Edit src/auth/refresh.ts (+18/-4)             │
│ ○ 清理废弃配置 [traex]│    Assistant: 已引入 singleflight 复用刷新中的 Promise，正在运行测试验证...        │
│                      │─────────────────────────────────────────────────────────────────────────────────────│
│                      │ ⚠️ [待审批 #A104] bash: `pnpm test --filter auth`   -->   [Y] 允许执行   [N] 拒绝拦截 │
├──────────────────────┴─────────────────────────────────────────────────────────────────────────────────────┤
│ > [运行中可随时输入插话纠偏，或 /agent 切模型 · /diff 看变更 · /new 新建 Worktree 会话 · Ctrl+D 后台挂起]  │
╰────────────────────────────────────────────────────────────────────────────────────────────────────────────╯
```

### 4.2 TUI 内置斜杠命令与快捷键映射

| 斜杠命令 / 快捷键 | 触发动作 |
| --- | --- |
| 直接输入文本 + `Enter` | **智能双态输入**：当前线程空闲时发送 `turn.submit` 新轮次；当前线程运行中自动发送 `turn.steer` 实时插话纠偏！ |
| `Y` / `N`（有待审批横幅且输入框为空时）或 `/approve [code]` `/deny [code]` | 立即提交 `approval.decide`（`surface: "tui"`），同步解除 Web 与桌面端上的同一待审批阻塞。 |
| `/agent <claude\|codex\|traex\|antigravity\|dsh> [model]` | 中途热切换当前会话的默认执行 Agent 与模型，下一轮自动衔接双模上下文回放。 |
| `/new [会话标题]` | 在当前项目下新建独立 `Thread`（在 `isolated_worktree` 策略下自动分配新 `git worktree` 分支）并切换焦点。 |
| `/threads [threadId]` 或 `Ctrl+T` | 折叠/展开左侧并行会话抽屉，或直接跳到指定 `threadId`。 |
| `/diff [turnSeq]` 或 `Tab` | 在「对话流视图 (`chat`)」与「Git Hidden Refs 代码变更审阅视图 (`diff`)」之间切换。 |
| `/rollback [turnId]` | 回滚会话历史与工作区代码至指定轮次，原子递增 `historyEpoch` 作废旧会话缓存。 |
| `/detach` / `/quit` 或 `Ctrl+D` | 干净退出 TUI 终端界面，**保持后台 `ollied` 与运行中 Agent 任务继续执行**。 |
