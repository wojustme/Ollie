# Ollie

Ollie 是一款面向 macOS 和 Windows 的多智能体编程桌面应用。你可以先让 **Ollie Agent** 读代码、解释实现，再切到 Codex 修改文件，最后切回 Ollie Agent 检查差异。整个过程可以在同一条会话、同一个工作区里完成。

**使用指南**　[安装与快速开始](#安装与快速开始) · [桌面工作流](#桌面工作流) · [远端 SSH](#远端-ssh) · [内置 Agent](#ollie-内置-agent) · [CLI 支持范围](#cli-支持范围) · [工具与 MCP](#工具与-mcp)

**技术参考**　[内置 Agent 架构](#ollie-agent-架构) · [CLI 架构](#ollie-agents-架构) · [跨 Agent 上下文](#跨-agent-上下文) · [本地存储](#本地存储) · [代码导航](#代码导航) · [开发与测试](#开发与测试)

## 安装与快速开始

从 [GitHub Releases](https://github.com/wojustme/Ollie/releases) 下载与系统和处理器匹配的安装包。下表中的 `<版本>` 对应发布标签去掉开头的 `v`。同一版本的 `SHA256SUMS.txt` 列出了各文件的校验值。

| 系统 | 安装包 | 安装方式 |
| --- | --- | --- |
| macOS 13.5+ · Apple Silicon | `Ollie_<版本>_macos_aarch64.dmg` | 打开磁盘映像，将 Ollie 拖入「应用程序」 |
| macOS 13.5+ · Intel | `Ollie_<版本>_macos_x64.dmg` | 同上 |
| Windows 11 · x64 | `Ollie_<版本>_windows_x64-setup.exe` | 运行安装程序，安装到当前用户 |

使用桌面安装包无需搭建 Rust 或 Node.js 开发环境。要使用隔离工作树、变更对比和快照恢复，请在项目所在的机器上安装 Git。如需复用已登录的 Chrome 标签页，可按[浏览器连接说明](#连接浏览器)加载随应用提供的扩展。

### 选择第一个智能体

| 你已有的条件 | 在哪里开始 | 如何确认配置 |
| --- | --- | --- |
| DeepSeek API Key 或 ChatGPT 套餐 | 「应用设置 → 模型与服务商」连接并启用模型 | 新建单聊，在「对话配置」选「Ollie Agent · 内置」和模型。可先发一条纯文本消息，再试[只读查代码](#ollie-内置-agent) |
| 已安装并登录的本机 CLI | 「应用设置 → 智能体与账号」选择 [Codex、Claude Code、Antigravity、DeepSeek Harness 或自定义 CLI](#cli-支持范围) | 核对可执行文件和版本。若终端里可用但界面显示未安装，在「路径与账号」指定可执行文件并保存，再检查模型列表 |
| Linux 开发机上的 CLI 和 Git 仓库 | 「新建项目 → 远端 SSH」 | 核对主机身份，选择远端仓库和该主机上的智能体。详见[远端 SSH](#远端-ssh) |

在「应用设置 → 智能体与账号」里选中已就绪的智能体，点击「设为桌面默认」。点击列表只会查看详情。新建单聊使用桌面默认值，已有会话、含内容的草稿、待发消息和项目指定的智能体保留原选择。要停用当前默认智能体，请先选择其他默认智能体。

首次试用本地项目时，可以选择「规划」，然后问「这个项目从哪里启动？请列出入口文件、启动命令和依据」。使用 Ollie Agent 且模型支持工具调用时，项目工具会自动沿用当前会话执行模式（「规划」为只读）。只想体验界面、暂时没有模型或 CLI 时，可使用[浏览器模拟预览](#从源码启动)。

## 桌面工作流

### 选择工作区

点「新建项目」选择仓库根目录。本地项目默认采用「请求批准」和「独立 Git Worktree」，可以另设默认智能体、权限上限和项目级系统提示词。

| 选择 | 智能体在哪里运行 | 适合什么情况 |
| --- | --- | --- |
| 单聊 | 每个会话有独立的 `chats/<thread_id>/` 目录，无项目 Git 快照 | 讨论需求、分析附件。内置 Agent 在这里没有项目文件和终端工具 |
| 独立 Git Worktree（默认） | 首次执行时从基准提交创建 `ollie/<short_id>` 分支和工作树，后续轮次复用 | 并行开发、比较不同方案。原目录未提交的改动和未纳入 Git 的依赖不会自动带入 |
| 共享原地工作区 | 直接在所选项目目录运行。非 Git 目录和还没有首次提交的仓库也使用原目录 | 接着修改本机未提交的代码。多个会话会看到彼此的文件改动 |
| [远端 SSH](#远端-ssh) | 每个会话使用 Linux 开发机上的独立 Git 工作树 | 依赖和工具链已在远端配置好的项目 |

**找不到刚改的文件时，先核对工作目录。** 在本地项目打开「工作台」，切换「当前会话」与「项目目录」即可对照。独立工作树尚未创建时，可以先查看项目目录。点回答里可识别的文件路径会优先定位变更，按住 `Cmd/Ctrl` 点击可直接在本机 IDE 打开。

### 发送、排队与中途调整

- **下一轮再做**　当前会话忙时，普通「发送」会加入待发队列。可以拖动排序、重编辑或移除。当前轮和自动审查结束后按顺序发送。停止或失败会暂停队列。只点「暂停队列」时，当前轮会继续运行。
- **现在改方向**　支持运行中追加的 CLI 可用「引导」，也可把匹配当前任务且无附件的待发文字转为引导。若提示送达状态未知，先核对轮次记录再移除该条。内置 Agent 用「追加指令」或「调整计划」，暂停在下一步前生效，已发出的请求和命令仍可能完成。
- **队列要求核对**　重启、切换智能体或模型、收紧权限、改变历史或工作区后，先查看首条消息。「更新首条设置」会保留更严格的执行权限，并清除原有项目授权、工具和技能。需要这些能力时，先重编辑该条消息并重新选择，再点「继续发送」。
- **查找卡住的任务**　打开[全局任务](docs/tasks.md)，筛选「待我处理」，可直接跳到审批、提问或待核对的消息。列表也能定位终端、测试和开发服务器的输出。启用最小化到托盘时，关闭主窗口后任务仍可继续。

### 先看交互原型

使用 **Ollie Agent · 内置** 和支持工具调用的模型时，直接说「先给出效果图」或「做一个可交互原型」、点击空白对话的快速开始卡片，或输入 `/prototype` 快捷指令即可生成（输入框工具栏不单设「交互原型」按钮），也可在旧文字方案底部点击「生成交互原型」。新生成的原型会自动在右侧独立画布打开，随时可通过顶栏 **原型** 按钮（`⌘⇧P` / `Ctrl+Shift+P`）或命令面板开关。画布支持桌面/平板/手机尺寸与宽度偏好持久化、源码查看与一键复制、**HTML 差异对比**、重置、流式生成提示与一键「修复预览」、**多选元素点选修改（最多 5 个，支持 `↑`/`[` 选父级）**、**并排版本与跨方案对比**、**行内重命名/删除**、**不可变版本恢复**、**Retina 2x 滚动/Canvas 兼容 PNG 与按标题命名的离线 HTML 导出**、以及项目会话跨 Agent「按原型实现」（含规划模式一键切监督模式，CLI 自动物化只读参考到 `.ollie/prototypes/`）和直聊「选择项目实现」。

原型按内容哈希去重保存于 SQLite（标题纳入全局 FTS5 搜索），桌面重启后可重开；纯原型轮次不授予项目写文件或终端权限且跳过 Git 快照，普通代码提问中提到 `prototype` 或「原型」不受影响。支持自包含 HTML/CSS/JS，不连接真实设备或服务，不支持 React/CDN 依赖或真实 API。详见[交互原型说明](docs/interactive-prototypes.md)。

### 审查与比较

- **请另一位智能体复核**　在 Codex 或 Antigravity 会话中，发送前用 `/review` 切换下一轮的自动审查。编写成功后，另一方会新增一轮独立审查。也可以选中已完成的编写轮手动发起。[审查上下文](#接续规则)与编写会话分开。
- **比较两个方案**　在「竞技场」（Arena）中选择两个未归档会话，可包含内置 Agent。也可点「并行发起对比」，把同一条问题交给两个 CLI。若要比较代码，使用同一个 Git 项目的不同工作树，等两边都在线且任务结束后打开「文件对比」，按路径查看各自相对基准的补丁，再分别预览合并。在 SSH 项目中新建对比需两种不同且已安装的远端 CLI。

### 从变更到合并

1. 在「变更」中切换单轮快照与实时工作区。用 `J` / `K` 浏览文件、`N` / `P` 跳转变更块、`R` 标记已审阅。点行号旁的 `+` 将该处变更引用到对话中。若补丁显示截断，请在对应工作树用 Git 查看全文。
2. 在本地「工作台 → 测试中心」核对目录和命令。可运行初始化、测试、静态检查、构建，保存[具名测试](docs/landing-checks.md)，或把失败日志片段带回草稿。交互命令使用工作台终端，需要持续运行的服务使用「开发服务器」。
3. 在独立工作树点「合并 Worktree」，选择目标分支，勾选要合入的文件。**预览包含整个工作树相对目标分支的结果，包括尚未提交的改动。** 即使从单轮快照进入，也应检查全部路径。
4. 本地项目可点「验证 → 确认运行」。Ollie 为每条命令单独检出所选的合并结果，临时 Git 仓库不含工作区已安装的依赖。例如本仓库可用 `pnpm install --frozen-lockfile && pnpm run test:frontend`。目标、来源或勾选范围变化后，刷新预览并重新验证。
5. 确认无冲突后点「合并并落盘」。全选通常保留来源分支的提交历史。仅选部分文件，或同一文件同时有已暂存和未暂存改动时，Ollie 在目标分支单独提交所选结果，保留来源分支和暂存区。合并不会自动推送。

工作台、合并验证和内置 Agent 的终端命令都以当前系统用户权限运行，能访问目录外的文件和网络。工作台和合并验证由你直接启动，独立于 Agent 的工具审批。

### 修改历史与恢复文件

| 操作 | 对话记录 | 工作区文件 |
| --- | --- | --- |
| 重编辑后发送 | 先发送或移除待发消息。替换所选编写轮并舍弃之后的对话 | 从**当前文件**重新执行，旧改动仍在 |
| 分支 | 复制截至所选位置的历史，保留原会话。若原会话为「完全访问」，新分支改用「请求批准」 | 隔离工作树从对应编写轮的快照恢复。共享项目沿用当前目录，单聊新建空目录 |
| 回滚 | 保留至所选轮，也可选「首轮之前」。若会移除轮次，先把完整记录归档为 `Before rollback #N` | Git 项目恢复对应快照，审查轮沿用上一编写轮。单聊和从未使用 Git 的目录只调整历史 |
| 撤销本轮文件更改 | 保留对话，仅适用于最新一轮由本地 Ollie Agent 执行且快照完整的情况 | 恢复到本轮开始前。检测到事后改动时会阻止撤销 |
| 变更 → 救援快照 → 恢复文件 | 保留当前对话，可找回回滚前的文件状态 | 对当前工作区恢复所选快照覆盖的全部文件，确认前检查目录和完整清单 |

打开回滚预览会暂停待发队列，取消后仍需手动继续发送。Git 快照覆盖已跟踪文件和未被忽略的新文件，恢复时保留 HEAD 和暂存区。被忽略的未跟踪文件、空目录、嵌套仓库内部文件和外部操作不在恢复范围内。详见[回滚与恢复](docs/recovery.md)。

只想收起会话时用「归档」。**删除项目会一并删除已归档的会话**，保留原项目目录。默认保留本地独立工作树、分支和快照。删除前可为本地独立工作树导出补丁，只有确认干净且已合并的工作树才能清理。若删除受阻，请在全局任务中检查关联的终端和工作台任务。删除单聊时，工作目录中的文件会移到 [`recovered/`](#数据放在哪里)。

### 常用快捷键

下表的 `Mod` 在 macOS 上为 `⌘`，在 Windows 上为 `Ctrl`。终端聚焦时，应用只保留工作台和全局任务快捷键。

| 快捷键 | 操作 |
| --- | --- |
| `Enter` / `Shift+Enter` | 普通输入默认发送 / 换行。可在设置中改为 `Mod+Enter` 发送。代码块内用 `Mod+Enter` 发送 |
| `Mod+K` / `Mod+Shift+F` | 打开命令面板 / 全局搜索。可按项目、单聊、智能体和归档状态筛选，跳到命中的轮次 |
| `Mod+N` / `Alt 或 Option + ↑ / ↓` | 在当前项目或单聊新建草稿 / 在非输入区切换未归档会话 |
| `Mod+1` 至 `Mod+5` | 依次打开对话、审批与提问、竞技场、智能体与账号、工作台 |
| `Mod+D` / `Mod+Shift+P` / `Mod+Shift+J` | 切换项目变更 / 切换原型画布 / 打开全局任务 |
| `Mod+B` / `Mod+,` | 切换侧栏 / 打开通用设置。富文本输入框内 `Mod+B` 用于加粗 |

输入 `/` 查看当前可用的快捷指令。`/new` 新建草稿，`/clear` 仅清空输入文字，`/diff` 切换变更面板，`/prototype` 快速起草交互原型，`/fork` 从最新轮次创建分支，`/settings` 打开设置。支持切换权限时还可以用 `/plan`、`/supervised`、`/auto-edit` 和 `/full-access`。

## 远端 SSH

1. 本机准备 OpenSSH 8.5+，使用公钥或已配置的 GSSAPI 登录。带口令的密钥先加载到本机 `ssh-agent`。远端需为 Linux x86_64，具备可写、可执行的用户主目录、GNU 工具、Git、至少一个已登录的[受支持 CLI](#cli-支持范围) 和已有提交的 Git 仓库。
2. 在「新建项目 → 远端 SSH」选择 `~/.ssh/config` 中的别名，或手动输入主机、用户和端口。首次连接请向管理员或通过主机控制台独立核对指纹。按提示点击「安装并继续」，将助手安装到远端 `~/.ollie/remote/<版本>/ollie-remote`。
3. 选择远端仓库根目录。首次发送时在远端 `~/.ollie/worktrees/` 下创建工作树。通过顶栏 SSH 菜单复制路径、断开或重连。远端 Codex 可按项目启用本机代理，配置和网络要求见[连接与构建指南](docs/remote-ssh.md)。

Git 和 CLI 在开发机上运行，会话、审批和搜索留在桌面端。SSH 只允许「规划」和「请求批准」，仅支持单次审批。提示词、所需上下文和审批决定会经 SSH 传输，附件仅上传本轮明确选择的文件。可按项目授权远端 PATH 中的外部 MCP 命令和参数。本机账号池、MCP 环境变量、浏览器和桌面控制不会随之转发。SSH 项目不支持 Ollie Agent、自定义 CLI 和本地工作台。

**断线后先重连核对结果。** 应用重启后需主动重连。Ollie 使用原轮次 ID 查询远端回执，不自动重发。状态未确认时，该会话暂停写入，远端文件可能已改变。若在分支、回滚或合并时断线，先检查远端工作树和分支。删除本机历史会保留远端工作树、快照和任务回执。

## Ollie 内置 Agent

下面以 **DeepSeek Flash** 为例，从连接服务商到查询、修改代码。只使用内置 Agent 时，无需安装智能体 CLI。

1. 打开「应用设置 → 模型与服务商」，选中 DeepSeek，点击「连接」。保留默认的「OpenAI 格式」，填写 DeepSeek API Key，选择 `deepseek-flash` 测试连接。测试会发出固定的短请求，可能产生费用，内容不含会话或项目数据。
2. 测试通过后在 10 分钟内保存。在模型列表中启用 DeepSeek Flash，设为「默认模型」，将「默认推理强度」设为「自动」。可以用「获取模型」导入目录，也可以手动添加模型。更改默认值只影响尚未指定模型的新会话，已有会话和待发消息保留原选择。
3. 打开本地项目，在「对话配置」中选择「Ollie Agent · 内置」和模型，将左下角会话执行模式设为「规划」（只读）。在 Ollie 源码仓库中可以试试下面这个问题。

   > 待发消息开始执行时，Ollie 如何避免重复创建轮次？请查找 `message_receipts`，给出文件、函数和行号。

   对照 [queue.rs 中的 `create_queued_turn`](crates/ollie-storage/src/queue.rs) 可以看到，创建轮次与记录消息回执在同一事务中完成。

4. 需要修改代码时，将会话执行模式切换为「请求批准」（或按需选用「自动改码」），项目工具会自动按当前模式启用。例如让 Ollie 为刚才的函数补一条回归测试并运行它。如果想逐项检查，可以在看完补丁后点击「允许本次」，再核对命令和工作目录。若最后一轮有完整的 Git 快照，可选择「撤销本轮文件更改」预览恢复范围，保留对话。

**终端命令以你的本机权限运行，没有沙箱隔离**，可以访问项目外的文件和网络。撤销只恢复 Git 快照覆盖的工作区文件，无法撤回命令造成的其他影响。

### 模型与服务商

内置 Agent 目前仅支持 **DeepSeek** 和 **ChatGPT 套餐**。DeepSeek 的「OpenAI 格式」和「Anthropic 格式」都连接到 DeepSeek 官方服务。

| 服务商或连接方式 | 协议 | Base URL | 追加路径 |
| --- | --- | --- | --- |
| DeepSeek · OpenAI 格式 | Chat Completions | `https://api.deepseek.com` | `/chat/completions` |
| DeepSeek · Anthropic 格式 | Anthropic Messages | `https://api.deepseek.com/anthropic/v1` | `/messages` |
| ChatGPT 套餐（预览） | OpenAI Responses | 限 OpenAI 官方地址 | `/responses` |

- **DeepSeek** 预置 `deepseek-flash` 和 `deepseek-v4-pro`。两者均可调用项目工具，推理强度可选自动、关闭、低、高、极限。图片输入仅对 Flash 开放。两种协议都使用 DeepSeek API Key，无需安装 DeepSeek Harness。切换协议时需重新输入密钥并测试，原会话和待发消息需重选模型。
- **ChatGPT 套餐** 通过「Continue with ChatGPT」在系统浏览器登录，还需授权使用套餐。可以刷新模型、切换账户和查看用量。达到限额时不会自动改用 API Key。切换或退出账户会中断该账户的请求，历史保留，受影响的会话和待发消息需重新选择模型。

升级后，其他服务商和自定义网关的配置与凭据会保留，但暂不可用。如果默认模型来自这些连接，请重新选择默认模型。已有会话和待发消息不会自动切换服务商。

根据[验证记录](docs/builtin-agent-plan.md)，DeepSeek Flash 的 OpenAI 格式已通过对话和只读工具的真实 API 测试。新增项目执行、外部工具和文档附件使用本地样例与模拟服务验证。DeepSeek 的 Anthropic 格式、ChatGPT 套餐和 Windows 桌面仍待实测。

### 目前能做什么

| 场景 | 内置 Agent 的范围 |
| --- | --- |
| 无项目直聊 | 多轮对话、流式回复、停止、待发队列、按模型选择推理强度。可以添加附件或选择本轮工具，无项目文件和终端工具 |
| 附件 | 在本机提取文字型 PDF、Word（DOCX）、Excel（XLSX、XLS）、CSV、日志、文本和代码内容。视觉模型另支持 PNG、JPEG、WebP。每轮最多 8 个附件，单个最多 8 MiB，合计最多 12 MiB。Anthropic 格式单张图片另限 7.5 MB |
| 本轮工具 | 单聊和本地项目都可按需选择联网搜索与读取、浏览器、MCP 服务和并行子任务；启用「桌面操控」后，在非规划模式且会话未暂停时会自动提供电脑控制，调用时按执行权限审批。模型需支持工具调用。规划模式下仅可选择联网搜索与读取 |
| 本地项目 | 模型支持工具时，项目工具自动沿用会话执行模式：「规划」只读，其余档位开放编辑与终端并按档位审批。`@文件` 只插入路径 |
| 任务计划与干预 | 查看多步任务清单和进度，在输入框上方暂停、继续、追加指令或调整计划。暂停在下一步前生效 |
| 记忆与技能 | 在「智能体与账号 → Ollie Agent → 记忆与技能」添加或删除个人偏好与项目记忆，导入本地 `SKILL.md` 后可从输入框选用 |
| 用量与恢复 | 在「用量统计」查看请求数、Token、耗时、缓存命中和可用的费用与额度信息。遇到中断时可核对续做草稿 |
| 暂未支持 | SSH、推理速度覆盖、独立互审和新建 Arena 对比任务 |

### 在单聊或项目里使用工具

本地项目的项目工具自动沿用「会话执行模式」（「规划」为只读，其余档位开放文件编辑与终端并受项目上限约束）；「工具」控制联网、浏览器、MCP 和并行子任务等按消息授权的能力。浏览器、电脑控制和 MCP 服务还需在[工具与 MCP](#工具与-mcp) 中启用。其中**电脑控制在全局启用、非规划模式且当前会话未暂停时会自动提供**，并由审批卡与会话控制范围兜底；联网、浏览器、MCP 和并行子任务等本轮外部工具**即使会话设为「完全访问」，下一条消息仍需重新选择。**

收到审批卡时，核对目标和参数后选择[审批范围](docs/permissions.md#工具审批范围)。「允许本次」只放行当前调用。「允许本轮」覆盖本轮等待中和后续的工具调用，包括其他已选工具。「完全访问」从当前调用起自动批准本会话的工具请求，直到你在输入框切换权限。选择「拒绝」会停止内置 Agent 本轮剩余的工具调用。

| 选择 | 可以这样问 |
| --- | --- |
| 联网搜索与读取 | 查询新加坡未来七天的天气，列出预报日期和来源链接。也可以给出公开网址，请 Ollie 总结正文 |
| 浏览器 | 在[已连接的 Chrome](#连接浏览器) 中查看当前标签页，检查是否显示登录提示 |
| 电脑控制 | 在会话允许的应用或窗口中查找导出按钮 |
| MCP 服务 | 列出某个已启用的本地 stdio 服务提供的工具，再调用其中一个 |
| 并行子任务 | 让当前模型从两个角度分别评估一个方案，再汇总结果。每轮最多一批，额外请求 2–3 次。子任务只收到各自的任务文字，不继承历史、附件或工具 |

读取公开网页用 `web_fetch`，只支持标准端口的 HTTP(S) 和最多 1 MiB 的未压缩 UTF-8 内容，不带登录态、不运行脚本、不自动跟随重定向。需要登录或依赖 JavaScript 的页面可改用浏览器。

联网搜索默认使用 DuckDuckGo。需要备用服务时，打开「应用设置 → 工具与 MCP → 内置工具 → 备用搜索」，选择 Brave Search API 或 Tavily，填入 API Key 并保存。**备用搜索默认关闭。** 启用后，遇到人机验证或搜索服务不可用时，Ollie 会将同一搜索词发给所选服务，可能消耗其 API 额度。正常返回零条结果时不会切换。

工具结果和附件提取的文字会发给当前模型服务商，可能包含已登录页面中的信息。只有视觉模型会收到截图。

PDF 仅提取未加密文档的文字层，最多 128 页，扫描件需先做文字识别。DOCX 提取正文和表格，Excel 读取可见工作表及单元格位置，不执行宏或重算公式。每个文档最多提供 64 KiB 的文字和标记，超长内容会注明截断，合计超过 128 KiB 时请分开发送。详见[附件与本轮工具权限](docs/permissions.md#附件与本轮工具)。

### 计划、记忆与技能

- **计划**　可要求模型「先列出定位、修复和验证三步，再逐项更新进度」。支持工具调用的模型可以在单聊或项目中通过 `update_plan` 发布 1–12 步清单，无需项目文件权限。调整计划时每行写一步。追加说明只接收文字，沿用本轮权限。有待审批的操作时先处理审批。
- **记忆**　在「智能体与账号 → Ollie Agent → 记忆与技能」手动添加。例如个人偏好写「用中文解释」，项目记忆写「用 pnpm 管理依赖」。个人偏好用于所有内置对话，项目记忆只用于对应项目。每个范围最多 16 条、合计 8 KiB。待发消息在实际发送时读取当时的记忆。
- **技能**　导入本地 UTF-8 `SKILL.md` 后，Ollie 保存一份静态副本，每份最多 64 KiB，最多保存 32 份。每条消息可选一个，不读取同目录的脚本或跟踪源文件变化。

匹配的记忆与所选技能会以全文发给模型，计入上下文，不增加工具权限。请先核对内容，避免填写密钥。连接测试不包含这些文字。详见[记忆与技能的数据范围](docs/permissions.md#记忆与技能)。

### 本地项目工具

会话执行模式为「规划」时可用下表前五项（只读）；非「规划」档位开放文件修改与终端命令并按档位审批。会话执行权限不能超过项目上限。

| 项目工具 | 用法示例 |
| --- | --- |
| `list_files` | 哪些路径包含 `queue`？ |
| `search_text` | 按字面量搜索 `message_receipts`，区分大小写，列出文件和行号 |
| `read_file` | 请按行读取 `queue.rs` 中创建轮次的函数，标出事务边界 |
| `git_status` | 当前工作树有哪些已暂存、未暂存、未跟踪或冲突的文件？ |
| `git_diff` | 分别检查已暂存和未暂存的补丁。默认比较工作区与索引，`staged: true` 比较索引与 HEAD |
| `create_file`、`edit_file`、`delete_file` | 新建测试文件、精确替换一段代码或删除过时文本文件 |
| `run_command` | 在项目根目录运行测试，检查退出码和报错 |

| 会话执行权限 | 创建和编辑 | 删除文件、运行命令 | 所选外部工具 |
| --- | --- | --- | --- |
| 规划 | 关闭 | 关闭 | 只可选联网搜索与读取，调用前询问 |
| 请求批准 | 询问 | 询问 | 询问 |
| 自动改码 | 自动 | 询问 | 询问 |
| 完全访问 | 自动 | 自动 | 自动 |

以上是未选择「允许本轮」时的默认行为。项目工具结果可能包含源码、差异中已删除的文本和命令输出。文件工具会过滤常见凭据路径，无法识别所有敏感内容。详见[项目授权与数据范围](docs/permissions.md#项目工具权限)。

- 查新文件时先用 `git_status` 定位，再用 `read_file` 查看。`git_diff` 只提供已跟踪文本的差异。
- 文件改动限普通非隐藏 UTF-8 文件，单文件不超过 1 MiB，补丁不超过 64 KiB。创建时父目录需已存在，编辑时原文必须唯一匹配。审批后若文件已变化，需重新生成补丁。
- `run_command` 以非交互方式运行，macOS 使用 `/bin/sh`，Windows 使用 PowerShell。默认超时 30 秒，最长 120 秒。

### 用量与中断恢复

- 「智能体与账号 → Ollie Agent → 用量统计」按模型汇总近 7 天、近 30 天或全部保留的已结束轮次，含失败和取消。请求数包含并行子任务和自动重试，因此可能超过[主循环步数](#一轮只读查询)。带计量 ID 的记录在分支间去重。缓存命中已包含在输入 Token 中。服务商未报告的费用显示为未知，手动填写的单价仅用于本机估算。
- 主任务收到首段响应正文前若遇到临时网络故障，Ollie 最多自动重试当前请求一次，已完成的工具不会自动重跑。收到部分内容、限流或明确的退避要求时停止自动重试。若显示可重试时间，请等到该时间后再发送。
- 达到轮次预算时点「继续任务」。失败或取消后已有部分进展时，可点「从中断处继续」。两者都会填入可编辑草稿。先检查已改动的文件和已执行的操作，再重新授权并发送。

## CLI 支持范围

先在执行任务的主机安装并登录相应 CLI。本地通过「应用设置 → 智能体与账号」检查状态或添加自定义命令。模型、附件类型和原生会话能力还取决于安装版本及协议握手，详见[兼容性记录](docs/cli-compatibility.md)。

| Agent | 入口与协议 | 执行位置 | 会话与控制能力 |
| --- | --- | --- | --- |
| Codex | [`codex app-server`](crates/ollie-agents/src/protocol/codex.rs) | 本地、SSH | 原生恢复、追加指令、跨轮补齐、互审、本地原生分叉 |
| Antigravity | [`agy acp`](crates/ollie-agents/src/protocol/acp.rs) | 本地、SSH | 支持与 Codex 双向交接和互审，按 ACP 能力恢复、追加与本地原生分叉 |
| Claude Code | [`claude -p --output-format stream-json`](crates/ollie-agents/src/protocol/claude.rs) | 本地、SSH | 双向控制流，可用 `--resume` 接续。运行中追加仅限本地 |
| DeepSeek Harness | `dsh --profile acp` | 本地、SSH | ACP 会话、追加指令和 [DSH 权限检查](crates/ollie-agents/src/protocol/acp/dsh_approvals.rs) |
| 自定义 ACP v1 | 用户指定启动命令 | 本地 | 共用 ACP 适配器，能否恢复会话、接收图片或音频取决于对端 |
| 自定义 Claude Stream JSON / Codex App-Server | 用户指定兼容的 CLI 命令 | 本地 | 走相应协议适配器，需匹配启动参数和消息格式 |
| 自定义 Stdio | [通用标准输入输出](crates/ollie-agents/src/protocol/stdio.rs) | 本地 | 每轮写入一次提示词并关闭标准输入。可读取文本或逐行 JSON，无双向审批和运行中追加 |

**附件**　Codex 可接收本地图片与内联文本，ACP 按握手结果接收图片、音频和嵌入文本。UTF-8 文本内联上限为单份 64 KiB、每轮 128 KiB。格式不兼容或超出内联预算时，[附件适配器](crates/ollie-agents/src/protocol/attachments.rs)会提示改用文件路径。Claude Code 和通用 Stdio 使用路径，需确保 CLI 有权读取。

**执行权限**　Ollie 将「规划」「请求批准」「自动改码」「完全访问」四档映射到各 CLI 的原生策略，只能处理 CLI 上报的审批。「允许本轮」不覆盖 Codex 额外沙箱权限申请，本地「完全访问」会自动批准符合条件的工具调用、MCP 和本轮额外权限请求。若 CLI 只提供永久授权，仍需单独确认。详见[各 CLI 权限对照](docs/permissions.md#cli-四档权限如何执行)。

### 路径与账号

1. 本机体检对可执行文件运行 `--version`，只确认能否找到并启动程序。模型列表可能来自协议探测、缓存或预设。若能看到版本却无法发消息，请在同一账号配置目录下检查 CLI 的登录状态与额度。
2. 默认沿用本机 CLI 的登录环境。需要隔离多个订阅时，在「路径与账号」添加 BYOS 账号，用「打开登录终端」完成对应账号的登录。Ollie 分别设置 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`GEMINI_CLI_HOME` 或 `DSH_HOME`，保留系统用户主目录。
3. 账号优先级数值越小越优先。优先级相同时，先沿用会话已绑定的可用账号，否则选择最久未使用的账号。遇到限流，账号进入冷却，下一轮再选择可用账号。若已启用的账号都在冷却，请等待恢复或检查账号状态。

### 添加自定义 CLI

选择与程序匹配的协议。启动命令按空白拆分，环境变量白名单填逗号分隔的变量名。带空格的路径或复杂管道可封装到路径不含空格的脚本中。通用 Stdio 程序应读到标准输入结束，再将纯文本或 `{"type":"final","text":"完整答案"}` 这样的单行 JSON 写到标准输出。

## 工具与 MCP

在「应用设置 → 工具与 MCP」管理浏览器、桌面操控和外部 stdio 服务。对内置 Agent，桌面操控在启用、非规划模式且会话未暂停时会自动提供（调用仍受审批保护），浏览器和外部 stdio MCP 则需在输入框为本条消息选用。本地 Codex、Claude Code 和 ACP 会按轮注入已启用的服务，独立审查不注入 MCP。不同智能体能调用的工具范围有所不同。

### 连接浏览器

| 场景 | 配置 |
| --- | --- |
| 使用单独的登录环境 | 「内置工具 → 浏览器操控」可按需启动本机 Chrome、Edge、Brave 或 Chromium。托管浏览器复用 `browser/profile/`，也可指定浏览器路径或 CDP 地址 |
| 使用已有的 Chrome 登录态 | 在「当前 Chrome 会话」点「打开本地插件目录」。在 Chrome 116+ 打开 `chrome://extensions`，开启「开发者模式」，点「加载已解压的扩展程序」并选择该目录。返回 Ollie 点「检查插件」 |
| 通过远程调试连接 | 在 Chrome 支持时，打开 `chrome://inspect/#remote-debugging` 启用调试，在 Ollie 选择「通过远程调试连接」，按浏览器提示授权。详见[连接机制](docs/architecture.md#connecting-to-an-existing-chrome-session) |

插件徽标 `ON` 表示待命，`LIVE` 表示已挂载调试器，空闲 15 秒后自动卸载。**起始标签页只决定从哪里开始，智能体仍可切换到其他标签页。** 连接意外中断时浏览器工具会暂停，重新连接或主动断开即可恢复相应配置。断开不会关闭你的 Chrome。内置 Agent 不提供任意脚本执行、关闭标签页或关闭浏览器的工具。

### 桌面操控

「内置工具 → 桌面操控」默认关闭，启用后能发送真实键鼠输入。macOS 截图需要屏幕录制权限，读取界面和输入需要辅助功能权限。Windows 上通常无法操作权限更高的窗口。

- 「桌面驱动」默认选「自动」。macOS 14 及以上和 Windows x64 优先使用内置 [Cua Driver](https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.89.0)，一次读取一个已授权窗口，在后台操作。缺少随包驱动或系统不支持时使用原生后端。需要整屏、区域截图或前台键鼠操作时可手动选「原生」。
- 自动模式下，智能体可以通过 `computer_open_app` 按名称打开已安装的应用，或直接使用已有窗口。Cua 默认在后台打开或选中窗口，应用自身仍可能置前。`computer_focus_window` 会主动置前并核验焦点。原生模式只支持激活已有窗口。
- Cua 明确拒绝一次无修饰键的鼠标左键单击并报告目标被遮挡时，Ollie 可以将目标窗口置前。只有再次确认窗口身份、截图和点击位置后，才会通过原生后端移动鼠标并单击一次。飞书同尺寸的无标题覆盖层还需要系统无障碍检查确认命中主窗口。无法确认时停止操作。
- 输入或提交结果不确定时，先核对界面再继续。Ollie 不会自动重发文字或回车。内置智能体的工具记录保留错误码、窗口编号和验证结果等诊断信息，不记录输入内容或窗口标题。
- 先核对全局急停键已注册。默认组合键为 macOS `⌘+Shift+Esc`、Windows `Alt+Shift+Esc`。出现意外操作时，按急停键或点击悬浮窗的停止按钮，释放按键并取消正在控制和排队等待控制的轮次。
- 在对话中检查「电脑控制」范围。新会话默认全桌面，可限定应用、锁定窗口或暂停。应用范围包括该应用的所有窗口。锁定窗口失效或重启 Ollie 后需重新选择窗口。
- 默认拦截已识别的终端、密码管理器等敏感应用。截图仍可能含其他窗口的信息，请先移开敏感内容。可在设置中清理电脑截图。

### 外部 stdio MCP

在「外部 MCP」点「添加服务」，填写服务 ID 和名称，再分别填写启动命令、参数和可选的环境变量。多个参数可每行一个，单行参数可用引号分组。环境变量每行一个 `KEY=VALUE`。`ollie_browser` 和 `ollie_computer` 是保留 ID。

只启用可信的服务。内置 Agent 每次列出或调用工具都会启动新进程，调用前重新核对工具列表，只转发文本或结构化结果。服务可能读写文件或联网。配置中的环境变量以明文保存在应用设置中，部分 CLI 会把配置放入进程参数。SSH 项目只转发已确认的命令和参数，修改后需重新授权。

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

主循环每轮最多 **24 步**，最后一步预留给总结。工具调用每轮最多 48 次，单次响应最多 8 个，每个工具的文本结果最多 16 KiB。窗口紧张时在本机压缩较早的工具步骤。工具卡保存操作摘要，原始结果只用于本轮续接。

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
- **并发与功耗。** [桌面调度器](crates/ollie-engine/src/scheduler.rs)在节能、均衡和高性能模式下分别允许 1、2、4 个并行任务，同一会话或同一工作区不能同时执行两轮。macOS 使用电池时，均衡模式暂按节能模式调度。窗口失焦会降低流式刷新频率，任务继续运行。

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
- **独立审查** 仅支持 Codex 与 Antigravity 互审。可以手动发起，或在发送前开启自动审查。每次审查会额外调用另一套 CLI，在独立临时目录用规划权限检查该轮请求、追加说明、回答、附件元数据和最多 48 KiB 的补丁。缺少快照时只能根据请求和回答审查。审查不注入 MCP，也不更新编写会话的绑定。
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
├── accounts/<agent_id>/<slug>/        CLI 隔离账号，目录名由规范化的标签和随机后缀组成
├── browser/
│   ├── profile/                       托管浏览器的持久配置
│   ├── chrome-extension/              可在 Chrome 中加载的本地扩展
│   └── screenshots/                   浏览器截图
├── computer/screenshots/              桌面操控截图
└── recovered/
    ├── <thread_id>/                   删除单聊时移出的文件
    └── patches/                       手动导出的 Git 补丁
```

- **Git 快照。** 以第 2 轮为例，普通 Git 编写轮的前后快照可对应 `refs/ollie/threads/thr_demo/turns/2/pre` 和 `…/post`。数据库只记录引用名。[快照引擎](crates/ollie-workspace/src/snapshot.rs)使用独立索引，保留用户的 HEAD 和暂存区。重编辑后的替换轮使用 `…/turns/<seq>/edits/<turn_id>/{pre,post}`。回滚或恢复实际改写文件前会另存 `refs/ollie/rescue/<commit>`。
- **凭证。** Ollie 管理的 API Key 和 `chatgpt.bin` 的加密密钥由 macOS 钥匙串或 Windows 凭据管理器保管。[ChatGPT 凭据文件](crates/ollie-engine/src/llm/chatgpt/vault.rs)与 SQLite 分开存放。会话正文、记忆、技能和外部 MCP 配置以明文存储。附件副本、截图与浏览器配置也可能含敏感数据，请勿直接分享整个数据目录。

### 会话和元数据如何关联

[`ollie-storage`](crates/ollie-storage/src/store.rs) 使用 SQLite WAL，当前[数据库迁移版本](crates/ollie-storage/src/schema.rs)为 **v18**。一次用户发送对应一条编写轮次，工具续接仍属于该轮。独立审查会新增一条轮次。

| SQLite 表 | 保存的数据及关联方式 |
| --- | --- |
| `projects`、`threads` | 项目保存仓库根目录、默认配置、项目指令和可选 SSH 信息。会话保存标题、当前 Agent 和模型、工作树路径、历史版本 `history_epoch`、桌面操控范围和累计用量。直聊的 `project_id` 为空 |
| `turns` | 以 `turn_id` 标识轮次，同一 `thread_id` 内的 `seq` 唯一。保存请求、追加指令、回答、可用的推理文本与工具记录、状态、起止时间、交接来源和快照引用。审查轮用 `review_of_seq` 指向被审查轮，`ssh_pending` 标记待核对的远端执行 |
| `prototype_revisions`、`prototype_blobs` | 保存会话内交互原型的不可变版本、恢复来源 `restored_from` 与按 SHA-256 去重的完整 HTML 内容块，绑定生成轮次；支持重命名、删除并回收未引用内容块、直聊晋升到项目与跨 Agent 参考物化，原型标题同步写入 FTS5 搜索索引。源码不混入 Markdown 正文 |
| `session_bindings` | 以 `(thread_id, agent_id)` 为主键，关联 CLI 原生会话 ID、最近成功绑定的轮次、账号、工作区和历史版本。内置 Agent 不创建原生会话绑定 |
| `context_checkpoints` | 保存 CLI 折叠重放所用的滚动摘要和覆盖到的轮次 `through_seq`，原始轮次仍在 `turns` 中 |
| `attachments` | 记录附件 ID、哈希、文件名、MIME、路径和大小。轮次的 `attachments_json` 保留引用，发送前会[校验暂存文件](crates/ollie-storage/src/attachments.rs) |
| `ollie_context` | [个人偏好、项目记忆与技能副本](crates/ollie-storage/src/ollie_context.rs)。删除项目会同时删除该项目的记忆。待发消息只保存选中技能的 ID 和名称 |
| `settings`、`accounts`、`custom_agents` | `app_settings` 应用设置和 `llm_config_v1` 模型配置保存在 `settings`。另两表记录 CLI 账号元数据和自定义命令配置 |
| `pending_messages`、`message_receipts` | 待发消息保留目标、参数和附件引用。开始执行时，在同一事务中创建轮次、移除待发项并写入 `request_id → turn_id` 回执，防止同一请求重复创建轮次。回执保留至会话删除 |
| `approvals`、`questions` | 保存内置 Agent 和 CLI 的审批记录、提问与处理结果，可追溯到会话和轮次。内置 Agent 的完整审批预览仅在内存中传递 |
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

- [普通草稿](src/ipc/drafts.ts)的文字缓存在 WebView 的 `localStorage`。未入队的附件选择只留在内存里，重启后需要重新添加。[项目命令和具名测试](src/workbench/projectChecks.ts)也保存在本机的 `localStorage`，运行日志仅在本次启动期间保留。
- [待发队列](crates/ollie-storage/src/queue.rs)从 SQLite 恢复后默认暂停。确认接收方、模型、授权和工作区后再继续。请求回执只表示引擎已接收任务，模型执行结果以轮次状态为准。
- [启动恢复](crates/ollie-storage/src/history.rs)会将未完成的本地轮次标为取消，未确认的 SSH 轮次标为失败并保留待核对状态。未决审批过期，待答问题取消。升级前先处理旧版内存中的待发消息并退出旧版，避免同时写入数据库。

## 开发与测试

### 从源码启动

准备 [Rust stable](rust-toolchain.toml)、Node.js 22、pnpm 10 和 Git。macOS 需要 Xcode Command Line Tools，Windows 11 需要 Visual Studio C++ Build Tools 和 WebView2。进入仓库根目录，安装锁定版本的依赖。

```bash
pnpm install --frozen-lockfile
pnpm tauri:dev
```

[桌面开发命令](src-tauri/tauri.conf.json)会自动启动 Vite，使用原生 IPC、系统凭据库和实际文件系统。只调试界面时，可单独运行 `pnpm dev`，打开 `http://localhost:1420`。浏览器预览使用[模拟数据](src/ipc/preview.ts)，请勿输入真实密钥。两种模式使用同一[固定端口](vite.config.ts)，切换前先停止已运行的开发服务器。

### 代码导航

| 要查看或修改的功能 | 入口 |
| --- | --- |
| 桌面布局、会话、工作台与任务 | [React 入口](src/App.tsx)、[页面](src/panes/)、[组件](src/components/)、[工作台](src/workbench/)、[全局任务](src/tasks/)、[中英文文案](src/i18n/) |
| 前后端命令与事件 | [TypeScript 命令](src/ipc/commands.ts)、[消息类型](src/ipc/types.ts)、[状态管理](src/ipc/store.ts) ↔ [Tauri 命令注册](src-tauri/src/lib.rs)、[命令实现](src-tauri/src/commands/)、[事件桥接](src-tauri/src/engine.rs) |
| 数据类型、上下文和执行流程 | [ollie-core](crates/ollie-core/src/) 定义领域类型和历史折叠，[ollie-engine](crates/ollie-engine/src/) 处理轮次、审批、调度和[内置 Agent](#ollie-agent-架构) |
| CLI 和远端执行 | [ollie-agents](crates/ollie-agents/src/) 适配 CLI 协议，[ollie-remote](crates/ollie-remote/src/) 实现 SSH 通信协议和 Linux 助手 |
| 历史、队列、工作树与快照 | [ollie-storage](crates/ollie-storage/src/) 管理 SQLite 和附件，[ollie-workspace](crates/ollie-workspace/src/) 负责 Git、差异、恢复和合并 |
| MCP、浏览器和桌面操控 | [ollie-mcp](crates/ollie-mcp/src/) 注册工具，[ollie-browser](crates/ollie-browser/src/) 处理 CDP，[Chrome 扩展](extensions/ollie-chrome/) 连接现有标签页，[ollie-computer](crates/ollie-computer/src/) 调用系统接口 |

跟踪一次发送时，可从前端的 `sendMessage` 沿 `send_message` 命令找到 [Tauri 处理函数](src-tauri/src/commands/threads.rs)，再跟到[轮次引擎](crates/ollie-engine/src/turns.rs)。返回的 `ollie://event` 按会话和轮次 ID 合并增量，`turn_finished` 给出最终记录。详见 [IPC 命令与事件](docs/ipc-contract.md)。

### 本地检查

按修改范围选用以下命令。前端和扩展使用 Node.js 测试，Rust 的模型与 CLI 回归使用本地替身。

```bash
# 桌面前端和 Chrome 扩展
pnpm run typecheck
pnpm run typecheck:extension
pnpm run test:frontend
pnpm run test:extension

# 内置 Agent 与跨 Agent 协作的模拟测试
cargo test --locked -p ollie-engine --lib -- llm:: collaboration_tests::

# 使用本地模拟 CLI 检查协议、MCP 注入、原生分叉和附件
cargo test --locked -p ollie-agents --test protocol_regression --test mcp_injection --test native_fork --test attachments

# 数据库迁移、队列、Git 工作树与 MCP 规划模式
cargo test --locked -p ollie-storage --lib
cargo test --locked -p ollie-workspace --test workspace_engine
cargo test --locked -p ollie-mcp --test stdio_subprocess subprocess_initialize_lists_17_tools_and_enforces_plan_mode

# 全量类型检查、前端和扩展测试及构建、Rust 工作区测试。Clippy 单独运行
pnpm run check
cargo clippy --workspace --all-targets -- -D warnings
```

[SSH 集成测试](scripts/check-ssh.py)可在 macOS 或 Linux x86_64 用 `uv run scripts/check-ssh.py` 单独运行。它通过回环 SSH、临时密钥、隔离 Git 仓库和模拟 CLI 验证远端工作流。

按 [AGENTS.md](AGENTS.md) 的约定，涉及凭证的模拟测试放在 `crates/ollie-engine/src/` 的测试模块中，复用内存凭据库。`tests/` 下的独立集成测试链接的是未启用 `cfg(test)` 的引擎库，直接使用桌面引擎可能访问系统钥匙串。

只有用户明确要求实测时，才对指定服务运行[内置模型实测](docs/builtin-agent-plan.md#真实服务复验)或[真实 CLI 测试](crates/ollie-engine/src/live_tests.rs)。[CLI 协议复验](scripts/check-cli.py)和[离线 Codex 测试](crates/ollie-remote/tests/offline_codex.py)也会启动真实 CLI。模拟测试失败时不要自动切换到真实服务。

### 构建与发布

- `pnpm run build` 将前端构建到 `dist/`。`pnpm tauri:build` 会自动执行前端构建，当前平台的桌面安装包默认在 `target/release/bundle/` 下。
- `pnpm tauri:dev`、`pnpm tauri:build` 和 `pnpm tauri bundle` 通过[构建脚本](scripts/cua-driver.mjs)按目标平台准备 Cua Driver 0.89.0。首次构建需要联网下载，后续复用 `target/cua-driver/` 中的压缩包，每次解压前校验 SHA-256。macOS arm64、x64 和 Windows x64 构建会打入驱动与许可证。直接运行 `pnpm exec tauri` 会跳过这一步。
- `pnpm run build:extension` 在 `dist/` 生成 ZIP 和 CRX3。未设置 `CHROME_EXTENSION_PEM` 时，[打包脚本](scripts/build-chrome-extension.mjs)使用临时签名密钥，CRX 的 ID 可能与预期不符。本地调试可直接加载桌面端提供的已解压目录。
- 正式桌面包会嵌入 Linux x64 静态助手。自行构建时，在编译前将 `OLLIE_BUNDLE_LINUX_HELPER` 指向助手的绝对路径。也可以在运行时用 `OLLIE_LINUX_HELPER` 指定本地文件。交叉编译命令见 [SSH 开发与验证](docs/remote-ssh.md#开发与验证)。

#### macOS 本地签名与安装

`pnpm tauri:build`、`pnpm tauri build` 和 `pnpm tauri bundle` 在生成磁盘映像前签名。默认从钥匙串选择唯一有效的 `Apple Development` 或 `Ollie Local Signing` 身份。没有匹配项或有多个候选时，构建会停止。用 `security find-identity -v -p codesigning` 查看可用证书，将选定的指纹设为环境变量 `OLLIE_SIGNING_IDENTITY`。显式传入的 `APPLE_SIGNING_IDENTITY` 或 `APPLE_CERTIFICATE` 仍由 Tauri 处理。直接运行 `pnpm exec tauri` 会跳过项目的自动选择逻辑。

```bash
# 构建并安装到 /Applications/Ollie.app，更新前请先完全退出 Ollie
pnpm tauri:install:mac

# 如果已用 pnpm tauri:build 打包，可直接校验并安装现有应用
pnpm tauri:install:mac --skip-build
```

从临时签名切换后，首次启动安装版可能需要重新授予屏幕录制和辅助功能权限。授权后按 ⌘Q 退出再重新打开。后续更新请保持同一签名身份，安装脚本默认保留系统授权记录。

[Release Desktop](.github/workflows/release-desktop.yml) 校验 `v<version>` 标签与 [package.json](package.json)、[Cargo.toml](Cargo.toml)、[Tauri 配置](src-tauri/tauri.conf.json)、[扩展清单](extensions/ollie-chrome/manifest.json) 的版本一致，构建 macOS 安装镜像、Windows 安装包、Chrome 扩展和 `SHA256SUMS.txt`。扩展也可通过[独立工作流](.github/workflows/chrome-extension.yml)验证与打包。

更多开发资料见[架构设计](docs/architecture.md)、[持续集成配置](.github/workflows/ci.yml)和[性能测试](docs/performance.md)。

## License

MIT
