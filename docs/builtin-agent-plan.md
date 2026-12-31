# Ollie 内置 Agent 与 LLM 接入开发计划

**进度**　内置 Agent 暂时只开放 DeepSeek 和 ChatGPT 套餐，见[使用步骤](../README.md#ollie-内置-agent)。四种协议、DeepSeek 预设和 ChatGPT 套餐请求已使用本机模拟服务验证。macOS 系统钥匙串已单独测试。浏览器预览仅模拟配置、登录、请求和工具审批。DeepSeek Flash 的 OpenAI 格式已通过基础对话和只读工具的真实 API 验证。新增文件修改、命令、撤销、外部工具和文档解析使用本地模拟服务及合成样例验证。DeepSeek 的 Anthropic 格式、ChatGPT 套餐和 Windows 桌面仍待实测。

**首版目标**　在没有安装任何智能体 CLI 的电脑上，用户可以配置一个模型，选择 **Ollie** 开始多轮对话。在本地项目里，用户可逐条授权 Ollie 读取代码、修改文件或运行命令。单聊和本地项目均可添加文档，并按需启用联网、浏览器、电脑控制和 MCP。

## 一、先做一条能验收的用户路径

1. 打开「模型与服务商」，选择 DeepSeek，点击「连接」，填写 DeepSeek API Key，选择 `deepseek-flash`。
2. 点击「测试连接」。界面明确提示会发送一条固定的短请求，可能产生费用。测试不带会话或项目内容。成功后保存，首个可用模型成为默认模型。
3. 新建直聊，选择「Ollie Agent · 内置」。输入框显示实际的服务商和模型。发送问题，观察流式回复，点击停止，再发送一条追问。重启后可继续对话。
4. 打开本地项目，将执行模式设为「仅规划（只读）」，提问「这个项目的启动命令定义在哪里？」工具卡显示查找、读取过程。回答引用实际读过的文件和行号，工作区没有被修改。
5. 在临时 Git 项目中用模拟模型选择「每次确认」。核对补丁后批准一次，再核对命令和启动目录。拒绝后仍应保留已完成的修改。选择「撤销本轮文件更改」并确认，检查原来的未提交改动和聊天记录都还在。

## 二、版本范围

下表记录各阶段的开发范围和协议验证情况。OpenAI API Key、Anthropic、Google 和自定义网关暂不开放。升级后保留原有配置和凭据，停用相关默认模型和推理强度。已有会话和待发消息不会自动改投。

| 阶段 | 模型和认证 | Agent 能力 |
| --- | --- | --- |
| P0 首版 | 实现 `openai-completions` 协议和 API Key 连接验证 | 文本多轮、流式回复、停止、历史、用量、模型切换、待发队列、本地项目只读工具 |
| P1 扩展模型 | 依次增加 OpenAI Responses、Anthropic Messages（Claude API Key）、Google Generative AI。DeepSeek、Kimi、OpenRouter 按实际兼容性逐项验证 | 按模型开放推理强度、图片输入和远端模型列表。各项能力单独验收 |
| P2 ChatGPT 套餐 | 通过 [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) 在系统浏览器授权。支持多档案、续期、取消登录和退出 | 账户专属模型目录、流式 Responses、用量提示和逐条授权的项目只读工具 |
| P2.1 可靠性 | 真实服务冒烟测试按已保存的协议和凭据执行 | 超窗预检先于编辑替换、待发回执和工作区准备。失败后保留草稿、历史和待发消息 |
| P3 项目理解 | 使用现有服务商的工具协议 | 代码正文搜索、大文件按行读取、Git 状态与差异、长对话摘录、上下文用量、文件引用提示 |
| P0 核心执行 | 使用现有工具协议和本地模拟服务 | 逐条授权、计划更新、文件修改、补丁预览、命令执行、分级审批、Git 文件撤销、工具步骤压缩和续做 |
| P1 工具与附件 | 保持 DeepSeek 和 ChatGPT 两种连接。使用本地样例和模拟服务验收 | 网页搜索与读取、浏览器、电脑控制、stdio MCP 客户端、文档文字提取 |
| P2 智能体体验 | 沿用两种现有连接，使用本地模拟服务验收 | 计划和运行中干预、记忆、本地技能、并行子任务、用量和故障恢复 |
| 后续独立评估 | 其他服务商另行评估。模型连接独立于 CLI 凭据 | 终端沙箱隔离、SSH、Arena 和互审 |

### P1 验收记录

下表保留早期扩展模型阶段的协议验证记录。新增工具和附件的验收范围见[本地回归清单](#p1-工具与附件)。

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

- 设置页将 DeepSeek 置顶并默认选中，保持仍可用的默认模型。通信协议可选 [OpenAI 格式](https://api-docs.deepseek.com/api/create-chat-completion/)或 [Anthropic 格式](https://api-docs.deepseek.com/guides/anthropic_api/)，均使用 DeepSeek API Key，自动匹配固定地址。切换已保存的协议需重新输入密钥并测试，旧会话和待发消息不能自动改投。同名自定义网关的模型和凭据不会合并到 DeepSeek 预设。
- 按[模型目录](https://api-docs.deepseek.com/api/list-models/)预置 `deepseek-flash` 和 `deepseek-v4-pro`，上下文均为 1,048,576 token，支持工具调用。仅 Flash 开放图片。自动档使用服务端默认，其他选项对应 `none`、`low`、`high`、`max`。
- 连接测试关闭思考，最多输出 16 个 token。对话通过 `max_tokens` 设置输出上限，分别统计输入、输出和缓存命中。在[思考模式](https://api-docs.deepseek.com/guides/thinking_mode/)下启用项目工具时，OpenAI 格式引用旧对话的可见内容，Anthropic 格式保留原始对话角色。两种格式都只在本轮工具续接时回传私有推理字段，不写入会话历史。
- 本机模拟已验证模型导入、默认模型选择、余额不足提示、流式图片请求和连续工具调用。真实 DeepSeek Flash 的 OpenAI 格式已验证短请求、流式输出、搜索正文、工具续接和无授权追问。Anthropic 格式仍待实测。

### 兼容网关的历史验证记录

以下 Chat Completions 适配已按供应商公开接口核对请求字段并使用模拟数据测试。自定义网关当前停用。

- [Kimi](https://platform.kimi.ai/docs/guide/tool-calling-best-practices) 使用 `max_tokens`，测试分片和最终用量。
- [OpenRouter](https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties) 使用 `max_tokens` 和 `reasoning.effort`，保留本轮工具步骤的 `reasoning_details`。根据目录明确列出的图片输入和工具参数导入能力，不通过模型名推断。

## 三、沿用现有设置页

保留 [LlmSection](../src/panes/settings/llm/LlmSection.tsx) 的顶部默认值、左侧服务商、右侧连接与模型列表，以及 [Editors](../src/panes/settings/llm/Editors.tsx) 的弹窗。沿用双语、亮暗主题和窄窗口布局。

接入真实数据后，解除 [设置导航](../src/panes/settings/SettingsWorkbench.tsx) 和 [命令面板](../src/components/modals/CommandPalette.tsx) 的开发环境限制，保留页面按需加载。

| 位置 | 正式行为 |
| --- | --- |
| 首次进入 | 默认选中 DeepSeek。点击「连接」可选择 OpenAI 或 Anthropic 格式。选择 ChatGPT 可登录并授权使用套餐 |
| 服务商 | 保留搜索与分组。区分未配置、待验证、验证中、已验证和失败。连接失败可编辑、重试。状态展示上次测试结果，不在启动时自动请求 |
| 连接设置 | ChatGPT 使用专用授权面板。DeepSeek 的服务地址由协议决定，更换密钥或协议后重新测试。断开保留模型配置并清除密钥 |
| 模型列表 | ChatGPT 随账户刷新。DeepSeek 支持手动添加、编辑、启停，展示上下文、图片、工具和推理能力 |
| 顶部默认值 | 默认模型只影响将来未指定模型的新会话。推理强度默认「自动」，协议和模型均支持时才展示其他档位。禁用默认模型时明确提示用户重新选择 |
| 会话输入框 | 在 Agent 下拉框中选择 Ollie 或 CLI，模型列表、推理强度和速度随选择更新。未配置时提供「去连接模型」，返回时保留草稿。切换服务商前提示将发送哪些历史内容 |

**发送目标**　已有会话、重试和待发消息按[服务商、连接版本和模型](../src/ipc/builtin.ts)精确匹配。原目标失效时停止发送，提示用户重新选择。

## 四、开发顺序与工作量

按一名熟悉项目的开发者估算，含联调和自动化测试，不含等待真实服务权限、供应商审核或后续协议开发。

| 顺序 | 工作包 | 预计人日 | 完成标志 |
| --- | --- | ---: | --- |
| 1 | 配置与凭据。定义 Rust/TS 类型、独立存储、凭据接口和脱敏 IPC，补空配置与升级测试 | 1–2 | 重启能恢复配置，前端读不到已保存的密钥，旧 CLI 账号不受影响 |
| 2 | 首个协议与设置页。完成短请求验证、流式解析、错误映射，替换原型状态并接通增删改 | 2 | 从设置页连通 DeepSeek，密钥错误时有明确反馈 |
| 3 | 接入会话。实现内置 Agent 选择、模型绑定、历史重放、流式发送、停止、失败收尾与队列校验 | 2–3 | **可内部试用**。零 CLI 环境完成直聊、停止、重启续聊，修改默认值不会改投待发消息 |
| 4 | 只读工具。共享工作台文件访问逻辑，增加工具调用循环、路径校验、预算和工具卡 | 2–3 | 能查找并引用项目文件，未授权或越界请求不会读到内容，循环可停止 |
| 5 | 发布回归。检查 macOS、Windows、旧配置升级、浏览器预览、现有 CLI 与 SSH 隔离，更新使用及 IPC 文档 | 1–2 | **首版可发布**。通过下方验收矩阵，正式构建无示例账号和模拟授权入口 |

预计 **5–7 人日可试用，8–12 人日完成首版**。第 1 步确定配置契约后，设置页和协议适配可并行。第 3 步通过后再启用自动工具调用，便于区分模型接入问题和工具执行问题。

## 五、实现要点

### 1. 配置、凭据和模型身份

- [Rust 类型](../crates/ollie-core/src/llm.rs) 和 [前端 IPC 类型](../src/ipc/llm.ts) 定义了 `LlmProvider`、`LlmModel`、`LlmConfig`。DeepSeek 通过 API Key 连接。ChatGPT 通过独立的 OAuth 档案使用 Responses。
- [ollie-storage](../crates/ollie-storage/src/llm.rs) 在 `settings` 表使用独立的 `llm_config_v1` 键。首次启动提供未连接的 DeepSeek 和 ChatGPT 预设。普通应用设置保存不覆盖 LLM 配置。浏览器通过 [llmPreview.ts](../src/ipc/llmPreview.ts) 模拟配置与测试。
- 通过 [系统凭据库](../crates/ollie-engine/src/llm/config.rs)，为内置服务商分配与 CLI 账号隔离的凭据标识。只在主动获取模型、测试或保存时接收新密钥。凭据写入失败则保留旧配置并报错，不将明文写入 SQLite、日志、事件、导出或浏览器存储。地址或协议变更后重新验证并要求重新提供密钥，禁止将旧密钥转发到新地址。
- [桌面 IPC](ipc-contract.md#built-in-ollie-agent) 分开管理 API Key 连接和 ChatGPT 档案。写操作返回脱敏后的配置，同步刷新会话候选，即使可用模型数变成零也要清空缓存。
- 模型用 `(providerId, modelId)` 标识。沿用现有字符串型 `activeModelId` / `modelId` 字段，为 Ollie 编码带版本的组合引用，包含连接版本。只在发请求时解出供应商原始模型 ID。模型同名、ID 含斜杠或服务商改名都不能串用。

### 2. 接入引擎和会话

[配置解析](../crates/ollie-engine/src/llm/config.rs)、[协议适配](../crates/ollie-engine/src/llm/runner/wire.rs)和[工具循环](../crates/ollie-engine/src/llm/runner.rs)均在 Rust 引擎内运行。服务商配置决定请求目的地和认证方式，模型决定可用能力，协议适配器负责请求格式和流式解析。网络请求由 Rust 发出。前端继续使用现有发送、停止和事件通道。

| 接入点 | 需要修改的行为 |
| --- | --- |
| [useProjectAgents](../src/components/useProjectAgents.ts)、[ConversationConfig](../src/components/ConversationConfig.tsx)、[store](../src/ipc/store.ts) | Ollie Agent 与四个 CLI 在「智能体与账号」中并列。启用且默认模型可用时，Ollie Agent 可以设为桌面默认，无需 CLI 探测。初次打开保留原有默认值。检查内置 ID 与既有自定义 Agent 的冲突，禁止静默覆盖 |
| [turns.rs](../crates/ollie-engine/src/turns.rs) 的 `send_inner` | 在创建工作区快照、改写历史或消费队列前检查模型、密钥、推理档位、附件和工具授权。内置路径按本条消息选择工具，独立于 CLI 的 MCP 注入。SSH、自动审查和实时插话仍不可用 |
| [session_manager.rs](../crates/ollie-engine/src/session_manager.rs) | 使用 `ReplayFolded`，跳过 CLI 账号选择和原生会话恢复。[内置上下文构造](../crates/ollie-engine/src/llm/runner/context.rs)纳入项目指令、可见历史和当前问题，按上下文预算裁剪，预留输出空间。编辑重发只使用被编辑轮之前的历史，排除私有推理和原始工具输出 |
| [turns.rs](../crates/ollie-engine/src/turns.rs) 的 `execute_turn_task`、[events.rs](../crates/ollie-engine/src/events.rs) | 增加进程内执行分支，复用调度、取消令牌、有界事件通道和统一收尾。通过 `AgentRuntimeEvent` 发增量，用 `AgentTurnOutcome` 保存答案、工具记录、用量与终态。取消和中途断流保留已显示的文本，终态只写一次 |
| [queue.rs](../crates/ollie-storage/src/queue.rs) | 首发和入队前按会话选择、项目默认、全局默认的顺序解析具体目标，线程与消息保存相同引用。已指定但失效的目标不得回退。地址、协议或认证身份变化使原连接版本失效，暂停相关队列。重启后沿用现有手动恢复和回执去重 |

### 3. 首个协议和工具调用

- **模型传输**　默认只允许 HTTPS。仅在开发环境中允许通过 HTTP 访问回环地址。拒绝带凭据、查询参数或片段的地址，禁止跨地址转发认证信息。连接测试与实际发送共用请求构造器。处理 SSE 拆包、多字节文本、工具参数分片和结束标记，区分认证、模型不可用、限流、超时和断流。收到内容后禁止自动重发。
- **循环**　按响应顺序校验和执行工具，按调用 ID 关联结果。普通工具失败会反馈给模型，允许调整计划。拒绝审批则停止后续操作并请求总结。每轮最多 24 次请求、48 次工具调用，每次响应最多 8 个调用，单次参数和文本结果各限 16 KiB。
- **项目授权**　直聊无项目工具。协议层 `allowProjectRead` 默认关闭，由对话界面按当前会话执行模式自动映射。旧版授权只提供列目录和读取，`projectReadVersion: 2` 增加正文搜索和只读 Git 工具。版本 3 明确绑定智能体、模型和执行档位。规划模式的项目工具仍限制在只读范围。其余档位按[权限说明](permissions.md#项目工具权限)执行。
- **执行与撤销**　[文件工具](../crates/ollie-engine/src/llm/runner/tools/edit.rs)先生成完整补丁，确认后复核并写入。[终端工具](../crates/ollie-engine/src/llm/runner/tools/shell.rs)校验启动目录，支持超时、停止和输出截断。命令使用本机权限，无沙箱隔离。仅最新本地 Ollie 轮次可用 `before_turn` 恢复 Git 快照内的文件，保留聊天记录。
- **长任务**　模型可用 `update_plan` 更新进度。窗口紧张时在本机压缩较早的工具步骤。达到轮次预算后请求模型总结进展、验证结果与剩余任务，用户可据此生成续做草稿并重新授权。
- **工具与附件**　[文件解析](../crates/ollie-engine/src/llm/documents.rs)在本机完成，文字并入本轮用户消息并计入模型上下文。[工具目录](../crates/ollie-engine/src/llm/runner/tools/external.rs)根据 `toolGrants` 和本机配置生成。选择工具不会启动服务。模型提出具体调用后，引擎按当前审批范围决定是否显示目标与参数并等待确认。「允许本轮」只影响本轮，「完全访问」保存在当前会话。详见[权限和限制](permissions.md#附件与本轮工具)。

## 六、P0 发布验收清单

- [x] **首次使用与恢复**　自动测试覆盖零 CLI 首发、追问、保留草稿、重启恢复和队列去重。
- [x] **配置与凭据**　模拟认证失败、凭据库不可用、替换失败、断开与删除。用临时测试值验证 macOS 钥匙串的读写、按地址隔离及清除。配置、事件和服务端错误文本均不回传密钥。
- [x] **流式与停止**　模拟中文拆包、限流、断流、工具调用中取消、重复结束事件。已生成文本可见，任务退出，下一轮可以发送，用量无重复。
- [x] **路由与历史**　配置两个含同名模型的服务商，入队后修改默认值、禁用旧模型或更换地址。验证消息不会发往另一目标。重启不自动重发，编辑历史后旧后缀不进入新请求。
- [x] **只读工具**　在隔离工作树和共享目录分别验证路径、行号和结果上限。未授权、越界、敏感路径、无效参数、模型反复调用时均能安全结束，工作区内容保持不变。
- [x] **兼容性**　原有 CLI 发现、登录、发送、审批、停止不受影响。SSH 不展示内置 Agent。未支持的能力不会被静默执行或丢弃。中英文、窄窗口及亮暗模式可用。
- [x] **真实服务验证**　DeepSeek Flash 在 macOS 上通过 OpenAI 格式完成短连接测试、工具续接和后续问答。
- [ ] **Windows 桌面**　验证系统凭据、工作区路径、链接过滤、流式输出和停止。

## 七、项目理解与核心执行回归范围

| 场景 | 验收标准 |
| --- | --- |
| 编辑重发与队列 | 1024 token 窗口下发送 1500 个汉字，本地拒绝，不创建新轮次或回执。重新编辑第 2 轮时保留原来的 3 轮和草稿，待发消息可修改后手动恢复 |
| 长对话 | 1M 窗口连续 12 轮短对话，最后一次请求仍包含首轮。窗口紧张时优先保留最近完整问答，在原角色中保留较早问答的首尾摘录，最后才省略。只读入最多 4096 轮，正文预算按窗口估算且最多 8 MiB，边界轮可再保留一组短摘录。原始对话不变 |
| 用量 | 工具循环按最后一次模型请求展示上下文，整轮仍累计各步用量。服务商缺少输入统计时标为估算，估值不计入累计消耗 |
| 代码定位 | 文件名不含目标符号，定义在 256 KiB 之后。按正文搜索取得相对路径和行号，定向读取能命中对应行。越界路径、凭据和链接无法读取 |
| 变更检查 | 分开查看暂存与未暂存的差异，保留索引和工作区原状。Git 工具不可接收任意命令参数。无仓库时返回明确错误 |
| 授权 | `@文件` 只插入相对路径。授权随单条消息保存，旧授权不会自动扩大。下一轮关闭授权时不允许继续调用工具 |
| 执行 | 使用临时项目、模拟模型和内存凭据库检查审批前不落盘、拒绝后停止、操作失败后调整、命令超时和取消。降低项目上限后不得越权 |
| 恢复 | 最新本地 Git 轮次可恢复到执行前，保留原有改动和对话。若轮后已有新改动则拒绝覆盖 |
| 长任务 | 压缩时不拆开调用和结果，不纳入私有推理。达到上限时总结并提示继续，不自动发送或沿用执行授权 |

### P1 工具与附件

使用合成文件、回环模型、模拟 Chrome 连接和临时 stdio 服务检查下列行为。测试使用内存凭据库。真实模型、第三方搜索可用性、用户的浏览器登录态、桌面输入和外部 MCP 服务不在本次验证范围内。

| 场景 | 验收标准 |
| --- | --- |
| [逐条授权](../crates/ollie-engine/src/llm/external_tests.rs) | 单聊无项目权限也能单独开启联网。未选的按轮工具不能调用；启用桌面操控后在非规划且未暂停时自动提供电脑控制，仍受审批与范围保护。「允许本轮」在下一轮失效，「完全访问」自动批准同一会话后续各轮可用工具。规划只可选择联网。审批中更换 Chrome 连接或电脑控制范围时拒绝本次动作 |
| [网页](../crates/ollie-engine/src/llm/runner/tools/web/tests.rs) | 检查查询与链接、公开地址限制、结果提取和重定向。没有浏览器登录态，不运行脚本 |
| [MCP](../crates/ollie-engine/src/llm/runner/tools/mcp/tests.rs) | 临时进程检查握手、目录查询与调用。拒绝越权工具，限制响应大小，处理停止和超时 |
| [文档](../crates/ollie-engine/src/llm/documents/tests.rs)与[入队发送](../crates/ollie-engine/src/llm/input_tests.rs) | PDF、DOCX、XLSX、XLS、日志和 CSV 样例可提取。拒绝坏文档和超限压缩包。超过 128 KiB 总预算时不发出请求，不消费队列。非视觉模型可接收文字，下一轮不重放原文 |

### P2 任务计划与运行控制

在单聊或本地项目里提出分步要求，例如「先列出迁移计划，然后逐项检查风险」。支持工具调用的模型可通过 `update_plan` 发布 1–12 步清单，执行过程中同步进度。工具任务、分步请求和较长的提问会启用计划能力，普通短问答保留原有历史消息格式。是否发布清单由模型决定。

- 「暂停」在下一步前生效。当前请求、已启动的命令和并发批次可以完成。「继续」恢复本轮，执行前复核权限。
- 「追加指令」和「调整计划」只发送文字。调整计划时每行一步，保存后等待模型更新清单。新指令不扩大工具授权，尚未启动的旧操作会跳过。等待审批期间先处理审批，普通待发消息仍按队列顺序执行。
- 在「工具」中选择「并行子任务」可让同一模型独立分析不同问题。每轮最多一批，每批 2–3 项，每项最多 2,000 个字符。每个子任务只收到独立的任务文本和固定说明，不能访问其他会话消息、工具或发起嵌套委派。每项限时 90 秒，向主任务返回最多 1,024 个字符及截断状态。子任务触发限流或明确要求退避时，主任务也会停止请求。
- [记忆与技能](permissions.md#记忆与技能)由用户自行管理。全局偏好跨会话使用，项目记忆按项目隔离，导入的技能只在发送时选用。模型连接测试不携带这些信息。

[运行控制回归](../crates/ollie-engine/src/llm/coordination_tests.rs)用本地服务检查并发、计量、子任务隔离、暂停与取消、追加指令、审批后的权限变化及重试退避。[记忆与技能回归](../crates/ollie-engine/src/llm/memory_tests.rs)检查选择范围、删除和替换。

### P2 用量统计与故障恢复

在「智能体与账号 → Ollie Agent → 用量统计」中选择近 7 天、近 30 天或全部时间。统计来源是本机保留的已结束轮次，含失败和取消的轮次。按模型合并不同连接的记录，新版轮次按计量 ID 排除分支复制的记录。删除、截断历史会改变统计结果。耗时包含审批和暂停时间。请求数包含并行子任务和自动重试，旧记录没有请求计数时会标明统计覆盖轮数。

- 输入 Token 已含缓存命中部分，命中率按命中数除以输入总数计算。费用采用服务端明确上报的美元金额，缺失时标为未知。DeepSeek 可按未命中输入、缓存命中、输出分别填写每百万 Token 的美元单价，计算所选时段的估算值。单价仅保存在本机，估算值独立于已上报费用。
- ChatGPT 仅显示当前授权连接在所选时段内明确上报的套餐剩余百分比和重置时间。没有数据或已过重置时间时，可点击「管理用量」查看官方页面。不会按 Token 数推算套餐余额，也不会发起额外的模型请求。
- 主任务的模型请求在建立连接失败、超时或尚未收到响应正文即断流时，可在 600 毫秒后重试一次。DeepSeek 的 HTTP 408、500、502、503、504 同样可重试一次。收到响应正文、明确退避、限流或套餐错误时停止自动重试。连接测试和并行子任务不自动重试。重试只重发当前模型请求，可能额外消耗额度，已执行的工具不会自动重放。
- 失败或取消后，若已有回复、计划、追加指令或工具记录，选择「从中断处继续」生成可编辑草稿。草稿包含原任务、追加指令、附件、近期工具名称与状态，以及当前待核对步骤。先确认实际完成情况并重新选择权限，再发送。服务端给出有效的 `Retry-After` 时，失败卡显示可重试时间。

[本地模拟回归](../crates/ollie-engine/src/llm/runner/tests/recovery.rs)覆盖空响应恢复、部分结果保留、限流、计费去重、子任务合并及可选额度数据。[存储回归](../crates/ollie-storage/src/usage.rs)覆盖历史分支去重和连接版本隔离。实际套餐响应是否提供额度字段仍待真实服务复验。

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
