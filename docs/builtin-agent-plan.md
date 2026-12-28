# Ollie 内置 Agent 与 LLM 接入开发计划

**进度**　P0 至 P3 已接入桌面端，见[使用步骤](../README.md#ollie-内置-agent)。四种协议、DeepSeek 预设和 ChatGPT 套餐请求已使用本机模拟服务验证。macOS 系统钥匙串已单独测试。浏览器预览仅模拟配置、登录和请求。DeepSeek Flash 的 OpenAI 格式已通过真实 API 验证。DeepSeek Anthropic 格式、ChatGPT 套餐、其他服务商和 Windows 桌面仍待实测。

**首版目标**　在没有安装任何智能体 CLI 的电脑上，用户可以配置一个模型，选择 **Ollie** 开始多轮对话。在本地项目里，用户还可以允许 Ollie 查找、读取文件，得到带文件路径和行号的回答。

## 一、先做一条能验收的用户路径

1. 打开「模型与服务商」，选择 OpenAI 并填写 API Key。也可以添加兼容 Chat Completions 的自定义网关，填写服务地址、API Key 和模型 ID。
2. 点击「测试连接」。界面明确提示会发送一条固定的短请求，可能产生费用。测试不带会话或项目内容。成功后保存，首个可用模型成为默认模型。
3. 新建直聊，选择「Ollie · 内置」。输入框显示实际的服务商和模型。发送问题，观察流式回复，点击停止，再发送一条追问。重启后可继续对话。
4. 打开本地项目，勾选「允许本轮只读访问项目」，提问「这个项目的启动命令定义在哪里？」工具卡显示查找、读取过程。回答引用实际读过的文件和行号，工作区没有被修改。

第 3 步完成即可内部试用。第 4 步把对话能力扩展为一个能自主调用工具的简单 Agent，是首版发布的验收条件。

## 二、版本范围

| 阶段 | 模型和认证 | Agent 能力 |
| --- | --- | --- |
| P0 首版 | 先实现一种协议 `openai-completions`。支持通过 API Key 连接 OpenAI API 或自定义兼容网关。预设仅开放通过实测的组合 | 文本多轮、流式回复、停止、历史、用量、模型切换、待发队列、本地项目只读工具 |
| P1 扩展模型 | 依次增加 OpenAI Responses、Anthropic Messages（Claude API Key）、Google Generative AI。DeepSeek、Kimi、OpenRouter 按实际兼容性逐项验证 | 按模型开放推理强度、图片输入和远端模型列表。各项能力单独验收 |
| P2 ChatGPT 套餐 | 通过 [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) 在系统浏览器授权。支持多档案、续期、取消登录和退出 | 账户专属模型目录、流式 Responses、用量提示和逐条授权的项目只读工具 |
| P2.1 可靠性 | 真实服务冒烟测试按已保存的协议和凭据执行 | 超窗预检先于编辑替换、待发回执和工作区准备。失败后保留草稿、历史和待发消息 |
| P3 项目理解 | 使用现有服务商的工具协议 | 代码正文搜索、大文件按行读取、Git 状态与差异、长对话摘录、上下文用量、文件引用提示 |
| 后续独立评估 | Claude 继续使用 API Key。内置 Agent 不读取 CLI 凭据 | 文件编辑、命令执行分别设计审批和隔离。MCP、电脑控制、SSH、Arena、互审和运行中追加指令另行排期 |

### P1 验收记录

| 项目 | 本地验证结果 | 外部验证 |
| --- | --- | --- |
| [OpenAI Responses](https://developers.openai.com/api/docs/guides/streaming-responses) | 测试连接、流式文本、用量、图片、推理、工具调用和取消通过。使用 `store: false`，按 `call_id` 关联输出 | 真实 API Key 待测 |
| [Anthropic Messages](https://platform.claude.com/docs/en/build-with-claude/streaming) | 独立认证头、分片 JSON、图片、用量和工具续接通过。对支持自适应思考和 effort 的模型开放档位 | Claude API Key 待测 |
| [Google Generative AI](https://ai.google.dev/api/generate-content) | SSE、图片、用量、终态和工具签名续接通过。Gemini 3 系列用 `thinkingLevel`，2.5 系列按输出预算近似映射低、中、高 | Gemini API Key 待测 |
| 模型列表 | 分页、去重、过滤、导入、保留原模型、失败回退手动添加通过。目录读取最多 20 秒、8 页、4 MiB、2048 个候选。未知窗口按 8192 处理 | 已核对 OpenRouter 公开目录的字段。各账户的实际访问权限待测 |
| 推理和图片 | 默认值、项目覆盖、自动档、队列固定、能力撤销、伪造回执、纯图片和历史省略通过。每张图预留约 2048 个上下文 token，实际消耗以服务商返回为准 | 真实图片计费、质量及各模型档位待测 |
| P0 升级 | 保留原协议、模型、凭据标识和连接版本。协议或地址变更后原队列不会自动改投 | Windows 系统凭据及升级待测 |

### P2 验收范围

- **登录和账户**　每个账户或工作区保留独立注册档案。登录成功后还需获得套餐使用权限。切换账户或重新授权会重新获取模型并更新连接版本。旧会话保留历史，旧队列不得自动改投。收到明确的套餐限额错误时，暂停使用同一账户连接的待发队列，提供「管理用量」入口。普通限流保留重试操作。续期与退出行为见[权限说明](permissions.md#ollie-内置-agent)。
- **模型和请求**　按[官方目录](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)顺序保留最多 128 个可见模型。缺少窗口信息时暂按 128000 token 估算。图片和推理档位依目录开放。项目工具按[预览限制](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)分组，只在单条消息获授权且模型未声明禁用工具时提供。
- **验证边界**　回环测试覆盖目录过滤、工具续接、退出中断和流式错误。正式发布前仍需用符合条件的真实账户验证浏览器授权、套餐用量、续期、切换和远端撤销。服务端限制和恢复方式见[官方错误说明](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery)。

### DeepSeek 独立预设

- 设置页将 DeepSeek 置顶并默认选中，保持原有默认模型。通信协议可选 [OpenAI 格式](https://api-docs.deepseek.com/api/create-chat-completion/)或 [Anthropic 格式](https://api-docs.deepseek.com/guides/anthropic_api/)，均使用 DeepSeek API Key，自动匹配固定地址。切换已保存的协议需重新输入密钥并测试，旧会话和待发消息不能自动改投。原有同名自定义网关保留自己的连接版本、模型和凭据。
- 按[模型目录](https://api-docs.deepseek.com/api/list-models/)预置 `deepseek-flash` 和 `deepseek-v4-pro`，上下文均为 1,048,576 token，支持工具调用。仅 Flash 开放图片。自动档使用服务端默认，其他选项对应 `none`、`low`、`high`、`max`。
- 连接测试关闭思考，最多输出 16 个 token。对话通过 `max_tokens` 设置输出上限，分别统计输入、输出和缓存命中。在[思考模式](https://api-docs.deepseek.com/guides/thinking_mode/)下启用项目工具时，OpenAI 格式引用旧对话的可见内容，Anthropic 格式保留原始对话角色。两种格式都只在本轮工具续接时回传私有推理字段，不写入会话历史。
- 本机模拟已验证模型导入、默认模型选择、余额不足提示、流式图片请求和连续工具调用。真实 DeepSeek Flash 的 OpenAI 格式已验证短请求、流式输出、搜索正文、工具续接和无授权追问。Anthropic 格式仍待实测。

### 兼容网关

以下均使用自定义 Chat Completions 连接。已按供应商公开接口核对请求字段并使用模拟数据测试，暂不作为实测预设。启用图片、工具和推理前，请确认所选模型支持该能力。

- [Kimi](https://platform.kimi.ai/docs/guide/tool-calling-best-practices) 使用 `max_tokens`，测试分片和最终用量。仅勾选模型明确支持的档位。
- [OpenRouter](https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties) 使用 `max_tokens` 和 `reasoning.effort`，保留本轮工具步骤的 `reasoning_details`。根据目录明确列出的图片输入和工具参数导入能力，不通过模型名推断。

## 三、沿用现有设置页

保留 [LlmSection](../src/panes/settings/llm/LlmSection.tsx) 的顶部默认值、左侧服务商、右侧连接与模型列表，以及 [Editors](../src/panes/settings/llm/Editors.tsx) 的弹窗。沿用双语、亮暗主题和窄窗口布局。

接入真实数据后，解除 [设置导航](../src/panes/settings/SettingsWorkbench.tsx) 和 [命令面板](../src/components/modals/CommandPalette.tsx) 的开发环境限制，保留页面按需加载。新配置的 OpenAI 预设默认使用 Responses，已保存的连接保留原协议。

| 位置 | 正式行为 |
| --- | --- |
| 首次进入 | 服务商列表置顶并默认选中 DeepSeek。点击「连接」可选择 OpenAI 或 Anthropic 格式，也可切换到其他服务商或点击「添加服务商」 |
| 服务商 | 保留搜索与分组。区分未配置、待验证、验证中、已验证和失败。连接失败可编辑、重试。状态展示上次测试结果，不在启动时自动请求 |
| 连接设置 | ChatGPT 使用专用授权面板。API Key 连接保留 Base URL 和协议，密钥支持输入、替换、清除。修改后重新测试。断开保留模型配置并清除密钥 |
| 模型列表 | ChatGPT 随账户刷新。API Key 连接支持手动添加、编辑、启停，展示上下文、图片、工具和推理能力 |
| 顶部默认值 | 默认模型只影响将来未指定模型的新会话。推理强度默认「自动」，协议和模型均支持时才展示其他档位。禁用默认模型时明确提示用户重新选择 |
| 会话输入框 | 在 Agent 下拉框中选择 Ollie 或 CLI，模型列表、推理强度和速度随选择更新。未配置时提供「去连接模型」，返回时保留草稿。切换服务商前提示将发送哪些历史内容 |

**发送目标**　已有会话、重试和待发消息按[服务商、连接版本和模型](../src/ipc/builtin.ts)精确匹配。原目标失效时停止发送，提示用户重新选择。

## 四、开发顺序与工作量

按一名熟悉项目的开发者估算，含联调和自动化测试，不含等待真实服务权限、供应商审核或后续协议开发。

| 顺序 | 工作包 | 预计人日 | 完成标志 |
| --- | --- | ---: | --- |
| 1 | 配置与凭据。定义 Rust/TS 类型、独立存储、凭据接口和脱敏 IPC，补空配置与升级测试 | 1–2 | 重启能恢复配置，前端读不到已保存的密钥，旧 CLI 账号不受影响 |
| 2 | 首个协议与设置页。完成短请求验证、流式解析、错误映射，替换原型状态并接通增删改 | 2 | 从设置页连通 OpenAI API 或自定义兼容网关，错误地址和错误密钥有明确反馈 |
| 3 | 接入会话。实现内置 Agent 选择、模型绑定、历史重放、流式发送、停止、失败收尾与队列校验 | 2–3 | **可内部试用**。零 CLI 环境完成直聊、停止、重启续聊，修改默认值不会改投待发消息 |
| 4 | 只读工具。共享工作台文件访问逻辑，增加工具调用循环、路径校验、预算和工具卡 | 2–3 | 能查找并引用项目文件，未授权或越界请求不会读到内容，循环可停止 |
| 5 | 发布回归。检查 macOS、Windows、旧配置升级、浏览器预览、现有 CLI 与 SSH 隔离，更新使用及 IPC 文档 | 1–2 | **首版可发布**。通过下方验收矩阵，正式构建无示例账号和模拟授权入口 |

预计 **5–7 人日可试用，8–12 人日完成首版**。第 1 步确定配置契约后，设置页和协议适配可并行。第 3 步通过后再启用自动工具调用，便于区分模型接入问题和工具执行问题。

## 五、实现要点

### 1. 配置、凭据和模型身份

- [Rust 类型](../crates/ollie-core/src/llm.rs) 和 [前端 IPC 类型](../src/ipc/llm.ts) 定义了 `LlmProvider`、`LlmModel`、`LlmConfig`。四种协议均支持 API Key。ChatGPT 通过独立的 OAuth 档案使用 Responses。
- [ollie-storage](../crates/ollie-storage/src/llm.rs) 在 `settings` 表使用独立的 `llm_config_v1` 键。首次启动提供未连接的 OpenAI、ChatGPT、Anthropic、Google 和 DeepSeek 预设。普通应用设置保存不覆盖 LLM 配置。浏览器通过 [llmPreview.ts](../src/ipc/llmPreview.ts) 模拟配置与测试。
- 通过 [系统凭据库](../crates/ollie-engine/src/llm/config.rs)，为内置服务商分配与 CLI 账号隔离的凭据标识。只在主动获取模型、测试或保存时接收新密钥。凭据写入失败则保留旧配置并报错，不将明文写入 SQLite、日志、事件、导出或浏览器存储。地址或协议变更后重新验证并要求重新提供密钥，禁止将旧密钥转发到新地址。
- [桌面 IPC](ipc-contract.md#built-in-ollie-agent) 分开管理 API Key 连接和 ChatGPT 档案。写操作返回脱敏后的配置，同步刷新会话候选，即使可用模型数变成零也要清空缓存。
- 模型用 `(providerId, modelId)` 标识。沿用现有字符串型 `activeModelId` / `modelId` 字段，为 Ollie 编码带版本的组合引用，包含连接版本。只在发请求时解出供应商原始模型 ID。模型同名、ID 含斜杠或服务商改名都不能串用。

### 2. 接入引擎和会话

[配置解析](../crates/ollie-engine/src/llm/config.rs)、[协议适配](../crates/ollie-engine/src/llm/runner/wire.rs)和[工具循环](../crates/ollie-engine/src/llm/runner.rs)均在 Rust 引擎内运行。服务商配置决定请求目的地和认证方式，模型决定可用能力，协议适配器负责请求格式和流式解析。网络请求由 Rust 发出。前端继续使用现有发送、停止和事件通道。

| 接入点 | 需要修改的行为 |
| --- | --- |
| [useProjectAgents](../src/components/useProjectAgents.ts)、[ConversationConfig](../src/components/ConversationConfig.tsx)、[store](../src/ipc/store.ts) | 本地增加独立的 Ollie 候选，模型取自 LLM 配置。绕开 CLI 安装检查和探测缓存。沿用用户原有默认 Agent。检查内置 ID 与既有自定义 Agent 的冲突，禁止静默覆盖 |
| [turns.rs](../crates/ollie-engine/src/turns.rs) 的 `send_inner` | 在创建工作区快照、改写历史或消费队列前检查目标、密钥和能力。内置路径不启动 CLI，不注入 MCP，不注册电脑控制。按模型验证图片和推理档位。SSH、非图片附件、自动审查和实时插话由前后端共同拦截 |
| [session_manager.rs](../crates/ollie-engine/src/session_manager.rs) | 使用 `ReplayFolded`，跳过 CLI 账号选择和原生会话恢复。[内置上下文构造](../crates/ollie-engine/src/llm/runner/context.rs)纳入项目指令、可见历史和当前问题，按上下文预算裁剪，预留输出空间。编辑重发只使用被编辑轮之前的历史，排除私有推理和原始工具输出 |
| [turns.rs](../crates/ollie-engine/src/turns.rs) 的 `execute_turn_task`、[events.rs](../crates/ollie-engine/src/events.rs) | 增加进程内执行分支，复用调度、取消令牌、有界事件通道和统一收尾。通过 `AgentRuntimeEvent` 发增量，用 `AgentTurnOutcome` 保存答案、工具记录、用量与终态。取消和中途断流保留已显示的文本，终态只写一次 |
| [queue.rs](../crates/ollie-storage/src/queue.rs) | 首发和入队前按会话选择、项目默认、全局默认的顺序解析具体目标，线程与消息保存相同引用。已指定但失效的目标不得回退。地址、协议或认证身份变化使原连接版本失效，暂停相关队列。重启后沿用现有手动恢复和回执去重 |

### 3. 首个协议和工具调用

- **传输**　默认只允许 HTTPS。仅在开发环境中允许通过 HTTP 访问回环地址。拒绝带凭据、查询参数或片段的地址，禁止跨地址转发认证信息。连接测试与实际发送共用请求构造器。处理 SSE 拆包、多字节文本、工具参数分片和结束标记，区分认证、模型不可用、限流、超时和断流。收到内容后禁止自动重发。
- **循环**　模型返回文本时持续展示。收到完整的工具调用后校验名称、参数和权限，按模型返回的索引顺序执行，按调用 ID 关联结果，再请求模型生成回答。每一步都能取消。上限为每轮 6 次模型请求、8 次工具调用、单次结果 16 KiB，超限明确提示。按实际返回累计用量，缺失时显示未知。
- **工具边界**　从 [工作台文件命令](../src-tauri/src/commands/files.rs) 抽取可复用的跨平台文件访问逻辑到 `ollie-workspace`。本轮授权后提供 `list_files`、`read_file`、`search_text`、`git_status` 和 `git_diff`，具体参数和限制见[权限说明](permissions.md#ollie-内置-agent)。根目录固定为本轮实际工作树。拒绝绝对路径、目录穿越、链接逃逸、二进制、`.git`、`.env*` 和已知凭据文件。列表与读取使用同一过滤规则。
- **用户控制**　直聊不提供文件工具。本地项目每轮默认关闭，启用时标明读取结果将发送给当前服务商。在 `SendMessageInput` 增加可选的 `allowProjectRead`，旧消息缺省为关闭。权限随该条消息保存，切换服务商或工作区后重新确认。工具卡展示相对路径、行范围、成功或失败和截断提示。当前授权需同时携带 `projectReadVersion: 2`。只有旧版授权的队列条目仍只能列目录和读文件。

## 六、P0 发布验收清单

- [x] **首次使用与恢复**　自动测试覆盖零 CLI 首发、追问、保留草稿、重启恢复和队列去重。
- [x] **配置与凭据**　模拟认证失败、凭据库不可用、替换失败、断开与删除。用临时测试值验证 macOS 钥匙串的读写、按地址隔离及清除。配置、事件和服务端错误文本均不回传密钥。
- [x] **流式与停止**　模拟中文拆包、限流、断流、工具调用中取消、重复结束事件。已生成文本可见，任务退出，下一轮可以发送，用量无重复。
- [x] **路由与历史**　配置两个含同名模型的服务商，入队后修改默认值、禁用旧模型或更换地址。验证消息不会发往另一目标。重启不自动重发，编辑历史后旧后缀不进入新请求。
- [x] **文件工具**　在隔离工作树和共享目录分别验证路径、行号和结果上限。未授权、越界、敏感路径、无效参数、模型反复调用时均能安全结束，工作区内容保持不变。
- [x] **兼容性**　原有 CLI 发现、登录、发送、审批、停止不受影响。SSH 不展示内置 Agent。未支持的能力不会被静默执行或丢弃。中英文、窄窗口及亮暗模式可用。
- [x] **真实服务验证**　DeepSeek Flash 在 macOS 上通过 OpenAI 格式完成短连接测试、工具续接和后续问答。
- [ ] **Windows 桌面**　验证系统凭据、工作区路径、链接过滤、流式输出和停止。

## 七、P2.1 与 P3 回归范围

| 场景 | 验收标准 |
| --- | --- |
| 编辑重发与队列 | 1024 token 窗口下发送 1500 个汉字，本地拒绝，不创建新轮次或回执。重新编辑第 2 轮时保留原来的 3 轮和草稿，待发消息可修改后手动恢复 |
| 长对话 | 1M 窗口连续 12 轮短对话，最后一次请求仍包含首轮。窗口紧张时优先保留最近完整问答，在原角色中保留较早问答的首尾摘录，最后才省略。只读入最多 4096 轮，正文预算按窗口估算且最多 8 MiB，边界轮可再保留一组短摘录。原始对话不变 |
| 用量 | 工具循环按最后一次模型请求展示上下文，整轮仍累计各步用量。服务商缺少输入统计时标为估算，估值不计入累计消耗 |
| 代码定位 | 文件名不含目标符号，定义在 256 KiB 之后。按正文搜索取得相对路径和行号，定向读取能命中对应行。越界路径、凭据和链接无法读取 |
| 变更检查 | 分开查看暂存与未暂存的差异，保留索引和工作区原状。Git 工具不可接收任意命令参数。无仓库时返回明确错误 |
| 授权 | `@文件` 只插入相对路径。授权随单条消息保存，旧授权不会自动扩大。下一轮关闭授权时不允许继续调用工具 |


### 复验命令

- `pnpm run check` 覆盖应用与扩展类型检查、测试、构建和 Rust 工作区。
- `cargo test --locked -p ollie-engine llm::` 使用本地模拟服务和测试凭证，覆盖连接探测、流式对话、工具调用和凭证隔离。
- `cargo test --locked -p ollie-engine mock_credential_roundtrip` 在内存中验证 API Key 和 ChatGPT 凭证的读写与删除。账号测试也使用内存凭证。以上测试均不访问系统钥匙串。

### 真实服务复验

[真实模型测试](../crates/ollie-engine/examples/builtin_live.rs)需要单独运行，并在本次命令中传入 `--use-keychain` 和服务标识。`cargo test` 只检查该入口的参数解析，即使加上 `--include-ignored` 也不会启动内置模型实测。旧的 `OLLIE_LIVE_BUILTIN` 环境变量不再生效。

只有用户明确要求实测时，才选择下面一条与当前配置匹配的命令。它会读取桌面端已验证连接的系统凭据，可能触发授权提示并消耗模型额度。测试使用临时项目、合成文件和内存数据库，不读取现有会话或项目。ChatGPT 可能续期登录凭证。DeepSeek 需要启用 Flash 和工具调用，切换协议需在设置页重新提供密钥并验证。

```bash
cargo run --locked -p ollie-engine --example builtin_live -- --use-keychain deepseek-openai
cargo run --locked -p ollie-engine --example builtin_live -- --use-keychain deepseek-anthropic
cargo run --locked -p ollie-engine --example builtin_live -- --use-keychain chatgpt
```
