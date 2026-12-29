# Ollie

Ollie 是一款面向 macOS 和 Windows 的多智能体编程桌面应用。你可以先让 **Ollie Agent** 读代码、解释实现，再切到 Codex 修改文件，最后切回 Ollie Agent 检查差异。整个过程可以在同一条会话、同一个工作区里完成。

| 想做什么 | 在哪里配置 | 谁来执行 |
| --- | --- | --- |
| 直接连接模型、分析附件、联网、操作浏览器或电脑、调用 MCP、读写项目和跑命令 | 应用设置 → 模型与服务商、工具与 MCP | 内置 **Ollie Agent**，在桌面进程内请求模型，无需安装智能体 CLI |
| 改代码、跑命令、使用 MCP 或远端开发机 | 本机用「智能体与账号」，远端用「新建项目 → 远端 SSH」 | **`ollie-agents`** 适配 Codex、Claude Code、Antigravity、DeepSeek Harness 和自定义 CLI |

在「应用设置 → 智能体与账号」里选中已就绪的智能体，点击「设为桌面默认」。点击列表只会查看详情。新建单聊使用桌面默认值，已有会话、含内容的草稿、待发消息和项目指定的智能体保留原选择。要停用当前默认智能体，请先选择其他默认智能体。

[快速开始](#ollie-内置-agent) · [内置架构](#ollie-agent-架构) · [CLI 架构](#ollie-agents-架构) · [跨 Agent 上下文](#跨-agent-上下文) · [本地存储](#本地存储) · [开发与测试](#开发与测试)

## Ollie 内置 Agent

从 [GitHub Releases](https://github.com/wojustme/Ollie/releases) 下载桌面端。macOS 13.5+ 支持 Apple Silicon 和 Intel，Windows 11 支持 x64。下面以 **DeepSeek Flash** 为例，走一遍从连接服务商到查询、修改代码的过程。

1. 打开「应用设置 → 模型与服务商」，选中 DeepSeek，点击「连接」。保留默认的「OpenAI 格式」，填写 DeepSeek API Key，选择 `deepseek-flash` 测试连接。测试会发出固定的短请求，可能产生费用，内容不含会话或项目数据。
2. 测试通过后保存。在模型列表中启用 DeepSeek Flash，设为「默认模型」，将「默认推理强度」设为「自动」。可以用「获取模型」导入目录，也可以手动添加模型。更改默认值只影响尚未指定模型的新会话，已有会话和待发消息保留原选择。
3. 打开本地项目，在「对话配置」中选择「Ollie Agent · 内置」和模型，将「本轮项目权限」设为「只读」。在 Ollie 源码仓库中可以试试下面这个问题。

   > 待发消息开始执行时，Ollie 如何避免重复创建轮次？请查找 `message_receipts`，给出文件、函数和行号。

   对照 [queue.rs 中的 `create_queued_turn`](crates/ollie-storage/src/queue.rs) 可以看到，创建轮次与记录消息回执在同一事务中完成。追问时若还要查文件，需再次授权。

4. 需要修改代码时，选择「请求批准」和「本轮项目权限 → 编辑与终端」。例如让 Ollie 为刚才的函数补一条回归测试并运行它。如果想逐项检查，可以在看完补丁后点击「允许本次」，再核对命令和工作目录。若最后一轮有完整的 Git 快照，可选择「撤销本轮文件更改」预览恢复范围，保留对话。

**终端命令以你的本机权限运行，没有沙箱隔离**，可以访问项目外的文件和网络。撤销只恢复 Git 快照覆盖的工作区文件，无法撤回命令造成的其他影响。

### 模型与服务商

内置 Agent 目前仅支持 **DeepSeek** 和 **ChatGPT 套餐**。DeepSeek 的「OpenAI 格式」和「Anthropic 格式」都连接到 DeepSeek 官方服务。

| 服务商或连接方式 | 协议 | Base URL | 追加路径 |
| --- | --- | --- | --- |
| DeepSeek · OpenAI 格式 | Chat Completions | `https://api.deepseek.com` | `/chat/completions` |
| DeepSeek · Anthropic 格式 | Anthropic Messages | `https://api.deepseek.com/anthropic/v1` | `/messages` |
| ChatGPT 套餐（预览） | OpenAI Responses | 限 OpenAI 官方地址 | `/responses` |

- **DeepSeek** 预置 `deepseek-flash` 和 `deepseek-v4-pro`。两者均可调用项目工具，推理强度可选自动、关闭、低、高、极限。图片输入仅对 Flash 开放。两种协议都使用 DeepSeek API Key，无需安装 DeepSeek Harness。
- **ChatGPT 套餐** 通过「Continue with ChatGPT」在系统浏览器登录，还需授权使用套餐。可以刷新模型、切换账户和查看用量。达到限额时不会自动改用 API Key。切换或退出账户会中断该账户的请求，历史保留，受影响的会话和待发消息需重新选择模型。

升级后，其他服务商和自定义网关的配置与凭据会保留，但暂不可用。如果默认模型来自这些连接，请重新选择默认模型。已有会话和待发消息不会自动切换服务商。

根据[验证记录](docs/builtin-agent-plan.md)，DeepSeek Flash 的 OpenAI 格式已通过对话和只读工具的真实 API 测试。新增项目执行、外部工具和文档附件使用本地样例与模拟服务验证。DeepSeek 的 Anthropic 格式、ChatGPT 套餐和 Windows 桌面仍待实测。

### 目前能做什么

| 场景 | 内置 Agent 的范围 |
| --- | --- |
| 无项目直聊 | 多轮对话、流式回复、停止、待发队列、按模型选择推理强度。可以添加附件或选择本轮工具，无项目文件和终端工具 |
| 附件 | 在本机提取文字型 PDF、Word（DOCX）、Excel（XLSX、XLS）、CSV、日志、文本和代码内容。视觉模型另支持 PNG、JPEG、WebP。每轮最多 8 个附件，单个最多 8 MiB，合计最多 12 MiB。Anthropic 格式单张图片另限 7.5 MB |
| 本轮工具 | 单聊和本地项目都可选择联网搜索与读取、浏览器、电脑控制、MCP 服务和并行子任务。模型需支持工具调用，规划模式仅开放联网搜索与读取 |
| 本地项目 | 模型支持工具时，每条消息可选择「关闭」「只读」或「编辑与终端」。规划模式最多只读。`@文件` 只插入路径 |
| 任务计划与干预 | 查看多步任务清单和进度，在输入框上方暂停、继续、追加指令或调整计划。暂停在下一步前生效 |
| 记忆与技能 | 在「智能体与账号 → Ollie Agent → 记忆与技能」添加或删除个人偏好与项目记忆，导入本地 `SKILL.md` 后可从输入框选用 |
| 用量与恢复 | 在「用量统计」查看请求数、Token、耗时、缓存命中和可用的费用与额度信息。遇到中断时可核对续做草稿 |
| 暂未支持 | SSH、推理速度覆盖、独立互审和新建 Arena 对比任务 |

### 在单聊或项目里使用工具

点击输入框的「工具」选择本条消息可用的工具。浏览器、电脑控制和 MCP 服务还需在「应用设置 → 工具与 MCP」中启用。**下一条消息需重新选择工具。**

收到审批卡时，核对目标和参数后选择[审批范围](docs/permissions.md#工具审批范围)。「允许本次」只放行当前调用。「允许本轮」放行这一轮的所有工具调用。「完全访问」从当前调用起自动批准本会话的工具请求，直到你在输入框切换权限。选择「拒绝」会停止内置 Agent 本轮剩余的工具调用。

| 选择 | 可以这样问 |
| --- | --- |
| 联网搜索与读取 | 查询新加坡未来七天的天气，列出预报日期和来源链接。也可以给出公开网址，请 Ollie 总结正文 |
| 浏览器 | 在[已连接的 Chrome](docs/architecture.md#connecting-to-an-existing-chrome-session) 中查看当前标签页，检查是否显示登录提示 |
| 电脑控制 | 在会话允许的应用或窗口中查找导出按钮 |
| MCP 服务 | 列出某个已启用的本地 stdio 服务提供的工具，再调用其中一个 |
| 并行子任务 | 让当前模型从两个角度分别评估一个方案，再汇总结果。每批额外调用模型 2–3 次 |

联网搜索默认使用 DuckDuckGo。需要备用服务时，打开「应用设置 → 工具与 MCP → 内置工具 → 备用搜索」，选择 Brave Search API 或 Tavily，填入 API Key 并保存。**备用搜索默认关闭。** 启用后，遇到人机验证或搜索服务不可用时，Ollie 会将同一搜索词发给所选服务，可能消耗其 API 额度。正常返回零条结果时不会切换。

工具结果、可能含登录信息的页面或截图、附件提取的文字会发给当前模型服务商。扫描件需先做文字识别。每个文档最多提供 64 KiB 的文字和标记，超长内容会注明截断，合计超过 128 KiB 时请分开发送。详见[附件与本轮工具权限](docs/permissions.md#附件与本轮工具)。

### 本地项目工具

| 项目工具 | 用法示例 |
| --- | --- |
| `list_files` | 哪些路径包含 `queue`？ |
| `search_text` | 按字面量搜索 `message_receipts`，区分大小写，列出文件和行号 |
| `read_file` | 请按行读取 `queue.rs` 中创建轮次的函数，标出事务边界 |
| `git_status` | 当前工作树有哪些已暂存、未暂存、未跟踪或冲突的文件？ |
| `git_diff` | 分别检查已暂存和未暂存的补丁。默认比较工作区与索引，`staged: true` 比较索引与 HEAD |
| `update_plan` | 把任务拆成定位、修复和验证三步，随进度更新计划 |
| `create_file`、`edit_file`、`delete_file` | 新建测试文件、精确替换一段代码或删除过时文本文件 |
| `run_command` | 在项目根目录运行测试，检查退出码和报错 |

项目工具结果可能包含源码、差异中已删除的文本和命令输出。文件工具会过滤常见凭据路径，无法识别所有敏感内容。选择「编辑与终端」后，「自动改码」默认询问删除和命令操作，「完全访问」会自动批准项目文件更改和终端命令。详见[项目授权与数据范围](docs/permissions.md#本轮项目权限)。

## Ollie Agent 架构

Ollie Desktop 使用 React 19、Tauri 2 和进程内 Rust 引擎。内置 Agent 的运行时 ID 是 `ollie`，实现位于 [`ollie-engine/src/llm`](crates/ollie-engine/src/llm/)。它在本机选择上下文、按授权调用项目与外部工具，通过 HTTP 直接请求模型服务商。模型接入无需启动智能体 CLI 或读取其登录凭据。

```mermaid
flowchart TB
    UI["React · 设置与对话"] <-->|Tauri IPC / ollie://event| E["ollie-engine · 轮次管理"]
    E <-->|配置与会话| DB[("ollie-storage · SQLite")]
    E --> C["config · 解析模型与连接"]
    C --> K["系统凭据库 / ChatGPT 授权"]
    C --> H["context · 历史与预算"]
    H --> R["Ollie Agent · 请求循环"]
    R <--> W["payload / wire · 协议适配"]
    R <--> T["tools · 本轮授权与审批"]
    W <-->|HTTPS / SSE| M["模型服务商"]
    T --> P["本轮工作区 · 文件与 Git"]
    T --> S["本机终端"]
    T --> X["公开网页、浏览器、电脑控制、stdio MCP"]
```

1. **选择连接。** [设置页](src/panes/settings/llm/LlmSection.tsx)管理连接和模型清单。[配置模块](crates/ollie-engine/src/llm/config.rs)用服务商 ID、连接版本和模型 ID 定位请求目标，按需读取 API Key 或 [ChatGPT 授权](crates/ollie-engine/src/llm/chatgpt/)并校验能力。旧连接失效时，已排队的请求不会自动投给新连接。
2. **构造首个请求。** [上下文模块](crates/ollie-engine/src/llm/runner/context.rs)先为系统与项目指令、本轮问题、附件文字、图片、工具定义和模型输出预留空间，再放入历史问答。[轮次引擎](crates/ollie-engine/src/turns.rs)在创建工作树、替换旧历史或确认待发消息前检查首个请求能否放入模型窗口。超出窗口时可以缩短消息或换用更大窗口的模型。
3. **执行工具循环。** [请求编码](crates/ollie-engine/src/llm/runner/payload.rs)适配各协议的角色、图片和工具格式，[流式解码](crates/ollie-engine/src/llm/runner/wire.rs)解析文本增量、工具调用和用量。[运行器](crates/ollie-engine/src/llm/runner.rs)在本机执行获准的工具，把结果与调用 ID 配对，重新计算预算后继续请求。
4. **完成轮次。** 引擎把文本增量和工具状态通过 [`ollie://event`](src-tauri/src/engine.rs) 推到界面，结束后保存回答、状态、工具摘要和用量。用户停止或连接中断时，内置 Agent 会保留已收到的部分回答。

### 一轮只读查询

以下是一条可能的执行路径。用户只发送了一条消息，模型先搜索符号，再读取函数，因此这一轮包含三次模型请求。

```mermaid
sequenceDiagram
    participant E as 轮次引擎
    participant A as Ollie Agent
    participant M as 模型服务商
    participant P as 本地工作区
    E->>A: 预检模型、历史、图片和本轮授权
    A-->>E: 首个请求已准备好
    E->>E: 准备工作区，写入运行中的轮次
    E->>A: 开始执行
    A->>M: 问题、选入的历史、只读工具定义
    M-->>A: 调用 search_text 查找 message_receipts
    A->>P: 在授权目录中搜索
    P-->>A: 文件路径、行号与片段
    A->>M: 带上搜索结果继续请求
    M-->>A: 调用 read_file 读取指定行
    A->>P: 校验路径并读取 queue.rs
    P-->>A: 带行号的代码
    A->>M: 带上读取结果继续请求
    M-->>A: 流式回答与用量
    A-->>E: 文本增量、工具记录与最终结果
    E->>E: 更新同一条轮次记录
```

每轮最多 **24 次模型请求、48 次工具调用**，单次模型响应最多 8 个调用，每个工具的文本结果最多 16 KiB。窗口紧张时会在本机压缩较早的工具步骤。达到轮次预算后，Ollie 会请求模型总结进展和待办。「继续任务」只填入草稿，核对后需重新授权并发送。工具卡保存操作摘要，原始结果只用于本轮续接。

## ollie-agents 架构

[`ollie-agents`](crates/ollie-agents/src/lib.rs) 是 Ollie 的 Rust CLI 运行时。桌面引擎负责选择工作区、账号、上下文和权限，把一次任务封装成 `AgentTurnRequest`。本地直接调用 `AgentRuntime`，远端通过 SSH 交给 [`ollie-remote`](crates/ollie-remote/src/turns.rs)，由开发机上的同一套运行时启动 CLI。

```mermaid
flowchart TB
    E["ollie-engine · 轮次与审批"] <-->|本机调用| R["ollie-agents · AgentRuntime"]
    E <-->|SSH| S["ollie-remote · Linux 助手"]
    S <--> R
    M["AgentManifest · 运行配置"] --> R
    R <--> C["Codex 适配器"]
    R <--> A["ACP 适配器"]
    R <--> L["Legacy 适配器"]
    C <-->|JSON-RPC| CX["Codex app-server"]
    A <-->|ACP v1| AX["Antigravity / DSH / 自定义"]
    L <-->|stream-json 或文本| LX["Claude Code / 通用 stdio"]
```

- **发现与启动。** [Agent Doctor](crates/ollie-agents/src/doctor.rs) 检查安装和版本。[Manifest](crates/ollie-agents/src/manifest.rs) 声明启动命令、协议、环境变量白名单和备用模型列表。[运行时](crates/ollie-agents/src/runtime.rs)按需探测模型，在 `run_controlled` 中按协议选择[适配器](crates/ollie-agents/src/adapter.rs)。Codex、Claude 和 ACP 可复用空闲进程。进程退出后能否续聊取决于持久化的会话绑定和 CLI 能力。
- **执行与回传。** [协议层](crates/ollie-agents/src/protocol/)处理子进程输入输出、取消、空闲超时和追加指令。审批和提问分别交给 `PermissionGate` 与 `QuestionGate`。内置 Agent 和 CLI 都用 `AgentRuntimeEvent` 报告进度，用 `AgentTurnOutcome` 返回结果。引擎统一[推送文本和工具事件](crates/ollie-engine/src/events.rs)，保存轮次记录。
- **账号与并发。** 本机多账号可分别设置 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`GEMINI_CLI_HOME` 或 `DSH_HOME`，保留系统用户主目录。遇到限流时，账号进入冷却，下一轮重新选择可用账号。[桌面调度器](crates/ollie-engine/src/scheduler.rs)在节能、均衡和高性能模式下分别允许 1、2、4 个并行任务，同一会话或同一工作区不能同时执行两轮。

### CLI 支持范围

先在执行任务的主机安装并登录相应 CLI。本地通过「应用设置 → 智能体与账号」检查状态或添加自定义命令。模型、附件类型和原生会话能力还取决于安装版本及协议握手，详见[兼容性记录](docs/cli-compatibility.md)。

| Agent | 入口与协议 | 执行位置 | 会话与控制能力 |
| --- | --- | --- | --- |
| Codex | [`codex app-server`](crates/ollie-agents/src/protocol/codex.rs) | 本地、SSH | 原生恢复、追加指令、跨轮补齐、互审、本地原生分叉 |
| Antigravity | [`agy acp`](crates/ollie-agents/src/protocol/acp.rs) | 本地、SSH | 支持与 Codex 双向交接和互审，按 ACP 能力恢复、追加与本地原生分叉 |
| Claude Code | [`claude -p --output-format stream-json`](crates/ollie-agents/src/protocol/claude.rs) | 本地、SSH | 双向控制流，可用 `--resume` 接续。运行中追加仅限本地 |
| DeepSeek Harness | `dsh --profile acp` | 本地、SSH | ACP 会话、追加指令和 [DSH 权限检查](crates/ollie-agents/src/protocol/acp/dsh_approvals.rs) |
| 自定义 ACP v1 | 用户指定启动命令 | 本地 | 共用 ACP 适配器，能否恢复会话、接收图片或音频取决于对端 |
| 自定义 Stdio | [通用标准输入输出](crates/ollie-agents/src/protocol/stdio.rs) | 本地 | 每轮写入一次提示词并关闭标准输入。可读取文本或逐行 JSON，无双向审批和运行中追加 |

**附件。** Codex 可接收本地图片与内联文本，ACP 按握手结果接收图片、音频和嵌入文本。格式不兼容或文本超过内联预算时，[附件适配器](crates/ollie-agents/src/protocol/attachments.rs)会提示改用文件路径，CLI 需要有权读取该路径。

**权限与工具。** 本地 CLI 提供「规划」「请求批准」「自动改码」「完全访问」四档，项目可以限制上限。「完全访问」会自动批准支持单次授权的本地工具、MCP 和本轮额外权限请求。Ollie 只能处理 CLI 上报的审批，具体沙箱和拒绝规则见[各 CLI 权限对照](docs/permissions.md)。

本地 Codex、Claude Code 和 ACP 可按轮注入已启用的 MCP 服务，包括 [`ollie-mcp`](crates/ollie-mcp/) 提供的[浏览器](crates/ollie-browser/)和[桌面操控](crates/ollie-computer/)，以及外部 stdio 服务。SSH 项目只允许「规划」或「请求批准」，仅传递按项目授权的外部 MCP 命令和参数。

## 跨 Agent 上下文

**一条 Ollie 会话有一份本地历史，每个 CLI 可以有自己的原生会话。** 切换 Agent 时，工作区和 `thread_id` 保持不变，模型、推理强度和速度按新 Agent 重新选择。引擎根据接手方和历史记录决定下一轮如何接续。

```mermaid
flowchart TB
    A{"本轮由谁接手？"}
    A -->|Ollie Agent| B["读取可见问答与追加说明"]
    B --> C["按模型窗口裁剪历史"]
    C --> D["直接请求所选模型"]
    A -->|CLI| F{"该 CLI 的绑定仍有效？"}
    F -->|否| G["从本地历史折叠重放"]
    F -->|是| H{"距绑定轮次的间隔"}
    H -->|没有间隔| I["恢复本 CLI 的原生会话"]
    H -->|可补齐的 1 至 10 轮| J["恢复并补入遗漏的对话"]
    H -->|其余情况| G
```

### 一个会话里的四轮交接

沿用前面的待发消息问题。假设会话 `thr_demo` 绑定同一个本地 Git 工作树，四轮均成功，Codex 返回的原生会话始终有效。

| 轮次 | 接手方 | 用户请求 | 接手方实际得到的上下文 |
| --- | --- | --- | --- |
| 1 | Ollie Agent · DeepSeek Flash | 查明消息回执如何防重 | 本轮问题和授权，搜索并读取 `queue.rs` |
| 2 | Codex | 为回执丢失的场景补一条回归测试 | 首次接手，从本地重建第 1 轮的问答。可在当前工作树中查代码、改测试 |
| 3 | Ollie Agent | 检查刚才的改动，看看是否遗漏了重启场景 | 按预算读取前两轮问答。再次授权后可用 `git_diff` 检查工作树里的实际改动 |
| 4 | Codex | 按刚才的建议调整测试 | 恢复第 2 轮创建的 Codex 会话，只补入第 3 轮的问题和回答，避免重发前两轮 |

第 3 轮能查到最新代码，是因为两个 Agent 使用同一个工作树。若没有授予项目读取权限，Ollie Agent 无法通过项目工具检查工作树。切换服务商前请确认可见文字适合共享，其中可能已经包含源码、图片描述或敏感信息。

### 接续规则

- **内置 Agent** 每次都从[可见历史](crates/ollie-storage/src/history.rs)构建请求，优先保留最近的完整问答，较早问答可只取首尾摘录，超出预算的部分省略。原始记录仍留在本机。历史附件只保留省略提示，旧图片、旧文档原文、原始工具输出和私有推理不会作为历史重新发送。
- **原生恢复 `native_resume`** 要求绑定指向成功的编写轮。引擎核对历史版本、工作区、项目指令和账号，还会检查之前指定的模型、推理强度或速度是否已清回默认值。只有 Codex 和 Antigravity 可跨过 **1 至 10 轮**恢复，期间不能有同一 Agent 的其他编写轮或未成功的编写轮。引擎通过 `peer_handoff` 补入已完成的可见问答、追加指令、审查意见、部分改动路径及附件名称、类型和大小。
- **折叠重放 `replay_folded`** 用于 CLI 首次接手、绑定失效、间隔不符合条件或编辑历史后重发。默认保留最近 4 轮的对话，再往前 6 轮折叠长代码和工具预览，更早内容使用本地滚动摘要，追加指令单独保留。其他 Agent 的原始工具记录、私有推理和附件原件不随交接发送。本地 CLI 仅在提交前明确报告原生会话不存在时才自动重放一次。
- **独立审查** 仅支持 Codex 与 Antigravity 互审。可以手动发起，或在发送前开启自动审查。每次审查会额外调用另一套 CLI，在独立临时目录用规划权限检查该轮请求、追加说明、回答、附件元数据和可用的限长补丁。审查不注入 MCP，也不更新编写会话的绑定。
- **分叉** 仅在本地选择最新位置且绑定有效时，才会尝试用 Codex 或 Antigravity 克隆原生会话。更早的分叉点和 SSH 分叉使用所选范围的历史。隔离工作树从对应快照恢复文件，共享目录沿用现有文件。

实现入口见[会话选择](crates/ollie-engine/src/session_manager.rs)、[历史折叠](crates/ollie-core/src/context.rs)、[独立审查](crates/ollie-engine/src/collaboration.rs)、[会话分叉](crates/ollie-engine/src/fork.rs)和[交接回归测试](crates/ollie-engine/src/collaboration_tests.rs)。

## 本地存储

会话正文、元数据和搜索索引保存在桌面端的 SQLite 数据库中。附件原件保存在文件系统，代码快照保存在项目的 Git 仓库。即使 CLI 进程已经退出，也可以打开 Ollie 查看历史。

排查日志时，可以在会话右上角的「…」菜单或侧栏会话的右键菜单中选择「复制会话 ID」，获取完整的 `thread_id`。点击回复标题旁的轮次按钮（如 `#4`）可复制该轮的完整 `turn_id`。执行中或已失败的轮次也能复制。

### 数据放在哪里

[数据根目录](crates/ollie-core/src/paths.rs)在 macOS 上默认为 `~/.ollie`，Windows 上默认为 `%LOCALAPPDATA%\Ollie`，可通过环境变量 `OLLIE_HOME` 覆盖。下面列出常用路径，部分目录或文件按需创建。

```text
<OLLIE_HOME>/
├── state/
│   ├── ollie.db                       会话、轮次、设置、队列和索引
│   ├── blobs/<前两位>/<SHA-256>.png    示例图片，按内容哈希存放
│   └── chatgpt.bin                    加密的 ChatGPT 账户注册信息和令牌
├── chats/<thread_id>/                 无项目直聊的独立工作目录
├── worktrees/<project_slug>/<short_id>/  本地隔离 Git 工作树
├── accounts/<agent_id>/<account_id>/  CLI 隔离账号目录
├── browser/                           浏览器配置、插件和截图
└── recovered/                         删除直聊时移出的文件和导出的补丁
```

- **工作区。** `chats/` 存放直聊产生的文件。共享目录、非 Git 项目和还没有提交的仓库直接使用项目目录。隔离工作树从已有提交创建，不会自动带入主目录的未提交修改。SSH 项目的工作树和快照留在开发机上。
- **Git 快照。** 以第 2 轮为例，普通 Git 编写轮的前后快照可对应 `refs/ollie/threads/thr_demo/turns/2/pre` 和 `…/post`。数据库只记录引用名。[快照引擎](crates/ollie-workspace/src/snapshot.rs)使用独立索引，保留用户的 HEAD 和暂存区。回滚前会另存 `refs/ollie/rescue/<commit>`。
- **凭证。** Ollie 管理的 API Key 和 `chatgpt.bin` 的加密密钥由 macOS 钥匙串或 Windows 凭据管理器保管。[ChatGPT 凭据文件](crates/ollie-engine/src/llm/chatgpt/vault.rs)与 SQLite 分开存放。会话正文、文件路径和附件仍可能含敏感内容，请勿直接分享整个数据目录。

### 会话和元数据如何关联

[`ollie-storage`](crates/ollie-storage/src/store.rs) 使用 SQLite WAL，当前[数据库迁移](crates/ollie-storage/src/schema.rs)为 v11。一次用户发送对应一条编写轮次，工具续接仍属于该轮。独立审查会新增一条轮次。

| SQLite 表 | 保存的数据及关联方式 |
| --- | --- |
| `projects`、`threads` | 项目保存仓库根目录、默认配置、项目指令和可选 SSH 信息。会话保存标题、当前 Agent 和模型、工作树路径、历史版本 `history_epoch` 及累计用量。直聊的 `project_id` 为空 |
| `turns` | 以 `turn_id` 标识轮次，同一 `thread_id` 内的 `seq` 唯一。保存请求、追加指令、回答、可用的推理文本与工具记录、状态、起止时间、交接来源和快照引用。审查轮用 `review_of_seq` 指向被审查轮 |
| `session_bindings` | 以 `(thread_id, agent_id)` 为主键，关联 CLI 原生会话 ID、最近成功绑定的轮次、账号、工作区和历史版本。内置 Agent 不创建原生会话绑定 |
| `context_checkpoints` | 保存 CLI 折叠重放所用的滚动摘要和覆盖到的轮次 `through_seq`，原始轮次仍在 `turns` 中 |
| `attachments` | 记录附件 ID、哈希、文件名、MIME、路径和大小。轮次的 `attachments_json` 保留引用，发送前会[校验暂存文件](crates/ollie-storage/src/attachments.rs) |
| `settings`、`accounts`、`custom_agents` | 应用设置和 `llm_config_v1` 模型配置保存在 `settings`。另两表记录 CLI 账号元数据和自定义命令配置 |
| `pending_messages`、`message_receipts` | 待发消息保留目标、参数和附件引用。开始执行时，在同一事务中创建轮次、移除待发项并写入 `request_id → turn_id` 回执，防止同一请求重复创建轮次 |
| `approvals`、`questions` | 保存内置 Agent 和 CLI 的审批记录、提问与处理结果，可追溯到会话和轮次 |
| `search_documents`、`search_index` | FTS5 索引覆盖标题、用户提问、追加指令和回答，排除私有推理与工具日志 |

以第 1 轮的 DeepSeek Flash 为例，`turns.model_id` 保存的[组合键](crates/ollie-core/src/llm.rs)形如 `["deepseek","<连接版本>","deepseek-flash"]`。假设三次请求分别使用 1,000、1,500、2,400 个输入 token，`usage_json.inputTokens` 记录整轮累计的 **4,900**，`footprint_json.builtinContext.inputTokens` 记录最后一次请求的 **2,400**。输入框旁的上下文占用使用后一个数，缺少服务商用量时显示估算值。

### 用 SQL 查看四轮交接

下例只查询元数据。以只读方式打开 `state/ollie.db`，把示例 ID 替换为要查看的 `thread_id`。`bound` 表示该轮是否仍被原生会话绑定指向。

```sql
SELECT t.seq, t.agent_id, t.context_mode, t.handoff_from_agent_id,
       b.turn_id IS NOT NULL AS bound
FROM turns AS t
LEFT JOIN session_bindings AS b
  ON b.thread_id = t.thread_id AND b.agent_id = t.agent_id AND b.turn_id = t.turn_id
WHERE t.thread_id = 'thr_demo'
ORDER BY t.seq;
```

| seq | agent_id | context_mode | handoff_from_agent_id | bound |
| --- | --- | --- | --- | --- |
| 1 | ollie | replay_folded | NULL | 0 |
| 2 | codex | replay_folded | ollie | 0 |
| 3 | ollie | replay_folded | codex | 0 |
| 4 | codex | native_resume | ollie | 1 |

第 4 轮完成后，Codex 的绑定从第 2 轮移到了第 4 轮。第 1、3 轮的 `replay_folded` 表示没有使用 CLI 原生会话，内置 Agent 实际使用的是按模型窗口计算的问答历史。

### 重启后会发生什么

- [普通草稿](src/ipc/drafts.ts)的文字缓存在 WebView 的 `localStorage`。未入队的附件选择只留在内存里，重启后需要重新添加。
- [待发队列](crates/ollie-storage/src/queue.rs)从 SQLite 恢复后默认暂停。确认接收方、模型、授权和工作区后再继续。请求回执只表示引擎已接收任务，模型执行结果以轮次状态为准。
- [启动恢复](crates/ollie-storage/src/history.rs)会将未完成的本地轮次标为取消，未确认的 SSH 轮次标为失败并保留待核对状态。未决审批过期，待答问题取消。升级前先处理旧版内存中的待发消息并退出旧版，避免同时写入数据库。

## 桌面工作流

- **并行比较与任务管理。** Arena 可以并排比较两个 CLI 会话。按 `Cmd/Ctrl+Shift+J` 打开[全局任务](docs/tasks.md)，查看等待原因、工作目录和输出，暂停队列或停止任务。按 `Cmd/Ctrl+Shift+F` 搜索历史，`Cmd/Ctrl+K` 打开命令面板。
- **工作台与合并。** 在本地项目按 `Cmd/Ctrl+5` 切换工作台，浏览文件、引用行号、使用终端、测试中心和开发服务器。工作台命令以当前系统用户权限运行，独立于 Agent 审批。合并预览覆盖整个工作树，可以按文件选择，在临时工作树中[执行合并前检查](docs/landing-checks.md)。
- **回滚与删除。** 回滚会移除轮次时，Ollie 先归档完整会话。可在 Diff 面板通过救援快照单独恢复文件。删除项目也会删除其归档会话，默认保留本地隔离工作树、分支和快照。需要保留记录时使用归档。详见[回滚与恢复](docs/recovery.md)。
- **远端 SSH。** 在「新建项目 → 远端 SSH」连接 Linux x86_64 开发机。需要本机 OpenSSH 8.5+，远端安装 Git 和可用 CLI，仓库至少有一次提交。核对主机指纹后按提示安装用户级助手。远端 Codex 可选用本机代理，详见[连接与构建指南](docs/remote-ssh.md)。
- **连接当前 Chrome。** 在「应用设置 → 工具与 MCP → 内置工具 → 浏览器操控 → 当前 Chrome 会话」打开插件目录，在 `chrome://extensions` 开启开发者模式，加载已解压的扩展。也可以使用 `chrome://inspect/#remote-debugging` 授权连接。详见[浏览器连接方式](docs/architecture.md#connecting-to-an-existing-chrome-session)。

## 开发与测试

需要 [Rust stable](rust-toolchain.toml)、Node.js 22、pnpm 10 和 Git。macOS 需要 Xcode Command Line Tools，Windows 11 需要 Visual Studio C++ Build Tools 和 WebView2。

```bash
pnpm install --frozen-lockfile
pnpm tauri:dev      # 桌面端开发模式
pnpm dev            # 单独预览浏览器界面，使用模拟数据，请勿输入真实密钥
pnpm tauri:build    # 构建当前平台的桌面安装包
```

```bash
# 内置 Agent 与跨 Agent 协作的模拟测试
cargo test --locked -p ollie-engine --lib -- llm:: collaboration_tests::

# 使用本地模拟 CLI 检查协议、MCP 注入、原生分叉和附件
cargo test --locked -p ollie-agents --test protocol_regression --test mcp_injection --test native_fork --test attachments

# 前端、Chrome 扩展、构建与 Rust 工作区测试
pnpm run check
cargo clippy --workspace --all-targets -- -D warnings
```

内置模型的日常测试使用模拟凭证和本地服务，不访问系统钥匙串。只有明确要求测试真实模型时，才运行[真实服务复验](docs/builtin-agent-plan.md#真实服务复验)。桌面应用仍使用系统凭据库。

涉及凭证的模拟测试放在 `crates/ollie-engine/src/` 的测试模块中，复用内存凭据库。[真实 CLI 测试](crates/ollie-engine/src/live_tests.rs)也只在明确要求时运行。模拟测试失败时不要自动调用真实服务重试。

### 构建与发布

[Release Desktop](.github/workflows/release-desktop.yml) 校验 `v<version>` 标签与 [package.json](package.json)、[Cargo.toml](Cargo.toml)、[Tauri 配置](src-tauri/tauri.conf.json)、[扩展清单](extensions/ollie-chrome/manifest.json) 的版本一致，构建 macOS 安装镜像、Windows 安装包、Chrome 扩展和 `SHA256SUMS.txt`。扩展也可通过[独立工作流](.github/workflows/chrome-extension.yml)验证与打包。

更多开发资料见[架构设计](docs/architecture.md)、[IPC 命令与事件](docs/ipc-contract.md)和[性能测试](docs/performance.md)。

## License

MIT
