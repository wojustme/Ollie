# Ollie

**高性能纯 Rust 原生多智能体编程桌面客户端（macOS & Windows 11）**  
**High-Performance Native Multi-Agent Coding Desktop Client for macOS & Windows 11**

Ollie Desktop 使用 **Tauri v2、Rust 进程内引擎和 React 19**，通过系统 WebView 显示界面。既可以直接连接模型，也可以调用本地安装的 Git 和智能体 CLI。支持 macOS 13.5 及以上版本的 Intel 和 Apple Silicon，以及 Windows 11 x64。

Ollie runs a Rust engine inside Tauri v2, with a React 19 UI in the system WebView. It invokes local Git and agent CLIs directly. Remote SSH projects can optionally route Codex HTTPS traffic through a temporary loopback proxy on the desktop.

---

## 核心特性 / Key Features

- **[Ollie 内置 Agent](#ollie-内置-agent)**。无需安装智能体 CLI。可授权使用 ChatGPT 套餐，或通过 API Key 连接 OpenAI、Anthropic、Google、DeepSeek 和兼容网关。支持流式对话、推理强度、图片输入、长对话上下文管理，以及按消息授权的代码搜索、文件读取和 Git 变更检查。
- **纯 Rust 零 Sidecar 架构 / Pure-Rust Zero-Sidecar Architecture**  
  前端通过 Tauri IPC 和 `ollie://event` 连接独立的 `ollie-engine` 模块。聊天与 Arena 每次读取 40 轮，采用虚拟滚动和增量 Markdown 渲染。
- **MacBook 性能设置 / Performance modes**
  默认均衡模式可同时运行 2 个任务，在 Mac 使用电池时自动采用节能限制。节能模式运行 1 个任务，精简动画、缩小补丁缓存并在下次清理时释放空闲 CLI。高性能模式最多运行 4 个任务，窗口在前台时会提前探测已启用且已安装的 Codex 和 Antigravity 模型。在 Diff 中停留后还会预读下一份补丁。窗口失焦时，流式文本和工具输出合并为每秒约 4 次刷新，审批和终态仍即时处理。
- **内置 4 大 CLI 编程智能体 + 自定义扩展 / 4 Built-in CLI Agents + Custom ACP/Stdio**  
  原生适配 **Codex** (`codex app-server` 热进程池)、**Claude Code** (`stream-json` 双向控制流)、**Antigravity** (`agy acp`)、**DeepSeek Harness** (`dsh --profile acp`)，并支持注册任意自定义 ACP v1 或 Stdio CLI 智能体。**Agent Doctor** 并行检查安装状态和版本，默认按需加载模型列表。
- **Git Worktree 隔离与快照 / Isolated Git Worktrees & Hidden-Ref Snapshots**
  每个工作树复用加锁的私有 Git 索引。快照与回滚保留用户的暂存区，回滚前另存 `refs/ollie/rescue/<commit>`。Diff 首次打开会同时读取文件统计和所选文件的补丁。
- **双模上下文引擎 / Dual-Mode Context Engine**  
  Codex 与 Antigravity 分别保存原生会话。切换回来时，绑定有效且间隔不超过 10 轮，补充期间的可见对话和审查意见。会话失效、回滚或间隔过长时，使用本地摘要和近期对话恢复。
- **四级安全执行模式与 Fail-Closed 审批 / 4-Tier Execution Modes & Fail-Closed Gates**  
  在输入框右下角选择「规划」「请求批准」「自动改码」或「完全访问」，项目可设置上限。本地对话选择「完全访问」时免审批自动放行工具、MCP 与本轮额外沙箱权限申请；规划、独立审查与远端 SSH 仍严格受限。各 CLI 的沙箱与权限对照详见[四个智能体的权限对照](docs/permissions.md)。
- **内置 MCP 框架与纯 Rust Browser-Use / Built-in MCP & Pure-Rust CDP Browser-Use**  
  内置纯 Rust `ollie-mcp` stdio 服务（支持 MCP `2024-11-05` / `2025-03-26`，由主程序 `mcp-stdio` 子命令或同目录 `ollie-mcp` 二进制托管）与纯 Rust CDP 浏览器自动化引擎 `ollie-browser`（17 个浏览器工具、持久化独立 Profile、AXTree + DOM 交互快照、CAPTCHA/登录墙检测与外部 `http`/`ws` CDP 接入）。可在「应用设置 → 工具与 MCP → 外部 MCP」中管理外部 stdio MCP 服务，按轮次注入至 Codex、Claude Code 与 ACP 智能体，并在 `Plan` 模式下服务端拦截非只读工具。
- **无项目直聊与懒创建草稿 / Project-less Direct Chat & Lazy Drafts**  
  无需绑定 Git 仓库或文件夹即可发起独立直聊，每个直聊自动分配 `<OLLIE_HOME>/chats/<thread_id>` 隔离工作目录。新建对话在首次发送前仅保持前端懒草稿状态，避免产生空白历史会话。
- **BYOS 多账号池与系统钥匙串 / BYOS Multi-Account Pool & OS Keychain**  
  按智能体隔离账号配置目录（`CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`GEMINI_CLI_HOME`、`DSH_HOME`），不覆盖系统 `HOME`/`USERPROFILE`；可选 API Key 托管于 macOS Keychain / Windows Credential Manager，支持优先级轮询与 HTTP 429 自动冷却切换。
- **[全局任务](docs/tasks.md)**。按 `Cmd/Ctrl+Shift+J` 查看跨项目任务、等待原因和工作目录，可跳到对应会话或工作台输出、暂停待发队列、停止指定任务。
- **搜索和用量**。按 `Cmd/Ctrl+Shift+F` 可按项目或单聊、智能体和归档状态筛选。标题只显示一次，轮次可匹配提问、追加说明和回复。输入框旁的用量统计覆盖整个会话，部分轮次上报费用时会标出覆盖范围。上下文占用只估算当前编写会话，缺少可靠数据时显示未知。
- **原生桌面体验 / Native Desktop Experience**  
  嵌入式 SQLite WAL + FTS5 秒级全文检索（`Cmd/Ctrl+Shift+F`）、命令面板（`Cmd/Ctrl+K`）、实时所见即所得 Markdown 输入框、左侧刻度导航与悬停预览气泡、全新轮次卡片与 Markdown 表格样式、每轮耗时/Token 统计与生效模型/推理强度/速度标识、Arena 双线程同屏对比、防休眠（Keep-Awake）、一键外部 IDE 打开与 Finder/Explorer 定位、Warm Alabaster 浅色 / Obsidian Slate 暗色 WCAG AA 主题，以及完整中英双语界面。

---

## Ollie 内置 Agent

打开桌面端「应用设置 → 模型与服务商」，选择一种连接方式。浏览器预览只模拟登录和请求，请勿输入真实密钥。

- **ChatGPT 套餐（预览）**。选择 ChatGPT，点击「Continue with ChatGPT」，在系统浏览器登录并授权使用套餐。等待时可点「取消登录」。仅登录但未授权时，需再次授权才能使用模型。返回后可「刷新模型」或「切换或添加账户」。符合条件的请求消耗套餐额度或积分，可点「管理用量」查看 [ChatGPT 用量](https://chatgpt.com/settings/usage)。套餐与 OpenAI API Key 分开管理，达到限额不会自动切换计费方式。已用本地模拟服务验证，真实套餐尚未实测。可用范围见 [OpenAI 官方说明](https://developers.openai.com/siwc/token-sharing-open-source)。
- **API Key**。选择 DeepSeek、OpenAI、Anthropic、Google，或点击「添加服务商」并指定协议和 Base URL。填写密钥后，选择一个测试模型或手动输入模型 ID。点击「测试连接」会发送一条固定的短请求，可能产生少量费用。验证通过后点击「保存」，再从模型列表点击「获取模型」批量导入，或手动添加模型并设置能力。密钥保存在 macOS 钥匙串或 Windows 凭据管理器中。修改密钥、协议或地址需要重新验证。
- **DeepSeek**。「模型与服务商」默认选中顶部的 DeepSeek。打开连接设置，在「通信协议」下拉框选择「OpenAI 格式」（默认）或「[Anthropic 格式](https://api-docs.deepseek.com/guides/anthropic_api/)」。两种格式均使用 [DeepSeek 开放平台](https://platform.deepseek.com/api_keys) 的 API Key，地址自动填写。选择模型后点击「测试连接」，通过后保存。更换已保存的格式需重新输入密钥并验证。无需安装 DeepSeek Harness。预置 `deepseek-flash` 和 `deepseek-v4-pro`，都能使用项目工具。图片仅限 Flash。推理强度可选自动、关闭、低、高、极限。参见[模型能力](https://api-docs.deepseek.com/quick_start/pricing/)和[思考模式](https://api-docs.deepseek.com/guides/thinking_mode/)。

新建直聊或本地项目会话，在「对话配置」的 Agent 下拉框中选择「Ollie · 内置」，再选择模型。切换 Agent 时，模型列表、推理强度和推理速度会同步更新，只显示当前选择支持的选项。默认模型和推理强度只影响尚未选择模型的新会话。切换 ChatGPT 账户或退出当前账户会中断该账户的请求并保留历史。受影响的会话和待发消息需重新选择模型。

模型支持时，可选择推理强度，或用「添加图片」、粘贴和拖放发送 PNG、JPEG、WebP。原图仅随本轮请求发送。追问若需要再次查看原图，请重新添加。

在本地项目中，选择支持工具的模型并勾选「允许本轮只读访问项目」。可以问“消息队列在哪里入库？请给出文件和行号”或“比较已暂存和未暂存的改动，列出还缺哪些测试”。Ollie 能搜索正文、按行读取文件、检查 Git 状态和差异。这些工具的结果会发送给所选服务商。单独使用 `@文件` 只插入路径。详见[访问范围](docs/permissions.md#ollie-内置-agent)。

输入框旁的上下文圆环显示最近一次模型请求的输入用量，以及历史问答中完整保留、仅含摘录和已省略的轮数。窗口不足时在本机截取较早问答的首尾片段，完整记录仍可在会话内查看。首个请求若在本地预检时已超出窗口，编辑重发会保留原记录和草稿，待发消息会暂停并等待手动恢复。

| 连接协议 | Base URL 示例 | Ollie 追加的请求路径 |
| --- | --- | --- |
| OpenAI Responses | `https://api.openai.com/v1` | `/responses` |
| Chat Completions | `https://api.openai.com/v1` | `/chat/completions` |
| DeepSeek · OpenAI 格式 | `https://api.deepseek.com` | `/chat/completions` |
| DeepSeek · Anthropic 格式 | `https://api.deepseek.com/anthropic/v1` | `/messages` |
| Anthropic Messages | `https://api.anthropic.com/v1` | `/messages` |
| Google Generative AI | `https://generativelanguage.googleapis.com/v1beta` | `/models/{id}:streamGenerateContent?alt=sse` |

ChatGPT 套餐只使用 OpenAI 官方模型目录和 Responses 端点。新增 OpenAI API Key 预设默认用 Responses，旧连接继续用 Chat Completions。Google 模型 ID 请省略 `models/`。已有 DeepSeek 自定义连接继续使用原设置。Kimi 和 OpenRouter 可用自定义 Chat Completions 连接，兼容性验证进度见[开发计划](docs/builtin-agent-plan.md)。自定义服务地址须使用 HTTPS，开发版额外允许本机回环地址使用 HTTP。内置 Agent 不读取 CLI 登录凭据，暂不支持 SSH、运行中追加指令、写文件、执行命令、MCP 和自动审查。

## 保护工作成果与桌面控制范围

- **升级前**。首次启动会将本地数据库升级到 v11，新增待发消息和回执表。从 v9 及更早版本升级还会重建本地搜索索引。旧版保存在内存中的待发消息无法迁移。请先处理这些消息，等待执行中的任务结束，再退出旧版，避免两个版本同时写入同一数据库。
- **回滚与恢复**。回滚预览列出将改写的文件、最新快照后的变化、将移除的轮次和待发消息。如果回滚会移除轮次，Ollie 会先归档完整会话。文件可从 Diff 面板的「救援快照」单独恢复。详见[回滚与恢复](docs/recovery.md)。
- **删除前检查**。删除项目会列出所有会话，包括已归档的会话。删除记录时默认保留本地隔离工作树、分支与快照。只有确认工作树干净且已合入默认分支时，才可取消保留。有忽略文件、未合并提交、Git 锁或检查失败时，请保留工作树。删除非空直聊会把文件移到 `<OLLIE_HOME>/recovered/<thread_id>`。要保留对话历史，请使用归档功能。
- **导出补丁**。删除确认页可将本地隔离工作树从默认分支共同祖先到当前磁盘内容的差异写入 `<OLLIE_HOME>/recovered/patches/`。补丁支持二进制文件，不包含被忽略的未跟踪文件、独立的暂存版本或子模块内部文件。保留工作树可留存这些内容。
- **预览合并**。从任意一轮打开「合并 Worktree」，预览都覆盖整个当前工作树，按目标分支展示最终变化。文件默认未勾选。只选部分文件时，Ollie 在目标分支创建单独提交并保留原工作树。全选通常合并整个分支，若存在独立暂存版本会改用单独提交。发现冲突或预览过期后，请先处理并刷新。
- **桌面操控**。暂停和应用锁定会随会话保存。窗口关闭、身份变化或应用重启后，锁定窗口的会话暂停，需重新选窗。升级前已启用桌面操控的旧会话会先暂停。在桌面操控设置中展开「桌面操作历史」可从已保存的工具调用跳回对应轮次。

## 本地开发工作台 / Local Workbench

在本地项目中点击顶栏「工作台」，或按 `⌘5`（Windows 用 `Ctrl+5`）在工作台与对话之间切换。底栏显示实际路径，可在「当前会话」的工作树与「项目目录」之间切换。新对话草稿使用项目目录。若独立工作树尚未就绪，可主动选择「打开项目目录」。无项目直聊和远端 SSH 项目不支持工作台。

- **文件浏览**。按文件名或路径搜索，只读预览 UTF-8 文本的前 256 KiB。点击行号、按住 Shift 再点另一行可选取范围，点「引用到对话」将相对路径和行号加入草稿。
- **终端**。新建多个本地 Shell，切回对话后仍可运行。选中输出可复制或加入草稿。关闭终端会结束该 Shell。若会话切换到独立工作树，原目录的终端仍可关闭，但无法继续输入。请在新目录中另开终端。旧目录的运行中任务可单独停止，检查结果不会沿用。
- **测试中心**。确认或修改自动识别的测试、静态检查、构建与初始化命令后运行。点「新增测试」可按项目保存多条具名命令，分别查看结果、筛选和复制日志。
- **开发服务器**。输入前台运行的服务命令，点「启动服务」，在「本地端口」中选择端口打开浏览器预览。用完点「停止」。
- **任务日志**。只增量读取选中任务的输出，实时显示最近 128 KiB。任务结束后点「查看更多」最多可读 1 MiB。筛选时，「加入可见日志」只取匹配行，「加入末尾日志」取未筛选的输出。两者都将最后最多 12,000 个字符加入当前草稿。

终端和任务以当前系统用户权限执行，独立于智能体审批模式。自定义命令可按项目保存在本机，请勿写入密钥。加入草稿的内容需手动发送，发送前请检查敏感信息。删除项目或会话前，请先关闭相关终端并停止任务。

在本地「合并前检查」中勾选全部或部分文件，点「验证」并确认命令。Ollie 会在临时 Git 工作树里运行检查，结束后清理目录。目标分支、文件组合或命令变化后需重新验证。结果仅供参考，不阻止合并。详见[具名测试与合并验证](docs/landing-checks.md)。

## 连接 Linux 开发机 / Remote SSH

在「新建项目 → 远端 SSH」中选择主机别名或手动输入地址，也可从命令面板选择「连接 SSH 主机…」。本机需使用 OpenSSH 8.5+ 的公钥或 Kerberos（GSSAPI）认证，远端需有 Linux x86_64、Git、有提交记录的仓库，并安装和登录至少一种内置智能体 CLI。首次连接请核对指纹，按提示安装用户级助手，再选择仓库根目录。

开发机无法直接访问模型服务时，在创建或编辑 SSH 项目时打开「远端 Codex 使用本机代理」。选择「Ollie 内置代理」即可走本机网络。若本机需要额外代理软件，选择「本机 HTTP 代理」并填写其 HTTP CONNECT 端口。每轮对话单独建立 SSH 反向转发。

首次发送会在远端创建独立工作树。可选择开发机上的 Codex、Claude Code、Antigravity 或 DeepSeek，发送图片和附件，使用双智能体 Arena、Codex 与 Antigravity 互审、历史分叉、回滚以及按文件合并。审批卡会标明主机和路径。删除会话或项目时保留远端工作树。

「远端 MCP 工具」按项目授权，只有勾选的外部命令和参数会传到主机。请确认参数中没有密钥。首次连接或升级时可能需要安装匹配的远端助手。详细限制和源码构建步骤见 [SSH 使用与构建指南](docs/remote-ssh.md)。

## 连接当前 Chrome / Connect to current Chrome

### 方式一：Ollie Chrome 插件（推荐，自动连接 / Recommended Auto-Connect）

Ollie 内置 Manifest V3 **Ollie Browser Bridge** 插件，通过本地 Native Messaging（`com.ollie.browser_bridge`，零本地监听端口）与桌面端建立待命连接，直接复用日常已登录的 Chrome / Edge / Brave / Arc / Chromium 会话：

1. **安装插件**：在 Ollie 桌面端打开「应用设置 → 工具与 MCP → 内置工具 → 浏览器操控 → 当前 Chrome 会话 → 安装指引」，点击 **「打开本地插件目录」** 一键释放并定位至 `~/.ollie/browser/chrome-extension`（Windows 为 `%LOCALAPPDATA%\Ollie\browser\chrome-extension`，桌面端升级时自动同步更新）；也可从 GitHub Release 下载 `Ollie_<version>_chrome_extension.zip` 解压加载（或使用 `Ollie_<version>_chrome_extension.crx` 进行企业策略/离线分发）。
2. **加载至浏览器**：在 Chrome 地址栏打开 `chrome://extensions`，开启右上角 **开发者模式（Developer mode）**，点击 **加载已解压的扩展程序（Load unpacked）** 并选择上述目录。Ollie 启动时会自动为本机已安装的 Chromium 浏览器注册 Native Messaging 清单，插件加载后无需重启 Ollie 即可自动变为「已连接」。
3. **`Ollie` 标签组与按需调试**：
   - 默认在浏览器中自动创建归入蓝色 **`Ollie` 标签组** 的新标签页（不覆盖当前正在阅读的页面），智能体仍可按需列出或切换其他普通标签页；也可在设置下拉框中固定指定起始标签页。
   - 待命和读取标签列表仅使用 `chrome.tabs`，平时不显示 Chrome 黄色调试横幅；仅在智能体实际操作网页时按需挂载 `chrome.debugger`，并在回合释放或空闲 15 秒后自动卸载隐藏横幅。
4. **暂停与防误退**：点击「暂停连接」可暂时切回 Ollie 受管独立浏览器（`~/.ollie/browser/profile`）；若已连接的当前浏览器意外断开，Ollie 会明确提示重连，不会静默弹出未登录的独立 Chrome。

### 方式二：`chrome://inspect` 免插件备用连接 / Zero-Extension Remote Debugging Fallback

若不便安装扩展，可在「应用设置 → 工具与 MCP → 内置工具 → 浏览器操控 → 当前 Chrome 会话」中展开免插件远程调试入口：

1. 在 Chrome 地址栏打开 `chrome://inspect/#remote-debugging` 开启远程调试，然后点击「连接当前 Chrome」并在 Chrome 弹窗中确认授权。
2. 选择「起始标签页」指定智能体从哪一页开始操作（默认选择列表中的首个普通网页，切换起始页建议在两轮对话之间进行；所选页面关闭后请重新选页）。
3. 点击「断开连接」、退出 Ollie 或停用 Browser-Use 均可断开并保留 Chrome 及已打开的标签页；连接期间 Ollie 会在网页顶部绘制包含 **Ollie**、桌面端 PID 与当前状态的提示条（Chrome 自带的调试提示文案无法替换）。

## Codex 与 Antigravity 协作

- **交接**。在同一会话切换智能体，发送前会标明上下文来源。切换时清空上一智能体的模型、推理强度和速度选项。
- **待发消息**。队列逐条显示智能体、模型、权限和自动审查设置。接收方变化或权限收紧时，队列会暂停。可点「更新首条设置」后再「继续发送」，也可调整顺序或删除消息。切换智能体会关闭该条的自动审查。首发失败时，如果已经在写下一条，原消息会连同附件保留在暂停的队首。桌面端将待发消息和附件引用保存到本机 SQLite。重启后队列默认暂停，确认历史和工作区后再继续。消息开始执行时会记录请求回执，防止重复发送。追加指令的送达状态不明时，请核对轮次记录后移除该条。
- **审查**。发送前点「自动审查」，本轮成功后由另一套 CLI 额外调用一次模型。开关默认关闭，每次发送单独选择。也可从已完成的编写轮发起手动审查。审查会在独立临时目录运行，接收该轮请求、追加说明、回答和可用的限长补丁。原始附件、工具日志及其他轮次不会随审查请求发出。请在启用前确认这些内容适合共享给另一家服务商。
- **分叉**。最新编写轮与远端会话匹配时使用原生 Fork。编写后如果只有独立审查，最多可跨过 10 轮审查，子会话首次续聊时会补上审查意见。选择更早的轮次或 CLI 不支持时，从所选范围重建对话。隔离工作树从对应快照恢复文件，共享目录继续使用现有文件。
- **附件**。可在输入框粘贴图片、从访达拖入文件，或用「+」选择附件。同一会话切换智能体时会保留草稿和附件，文字草稿会在本机缓存，退出应用后需重新添加未发送的附件。Codex 可接收本地图片和文本。Antigravity 根据 ACP 握手结果接收图片、音频和嵌入文本。最多 8 个文件，单个不超过 8 MiB，总量不超过 12 MiB。无法直接发送的格式或超出内联预算的文本会改用本地路径并提示，CLI 需要有权读取该路径。
- **跨服务共享**。交接和审查可包含附件名、类型及大小，不自动转发原件。如果先前的提问、回答或代码补丁引用了附件内容，相应文字仍可能被另一套 CLI 看到。

## 平台支持 / Supported Platforms

| 平台 / Platform | 架构 / Target | 安装包 / Installer |
| --- | --- | --- |
| **macOS 13.5+ (Apple Silicon)** | `aarch64-apple-darwin` | `Ollie_<version>_macos_aarch64.dmg` |
| **macOS 13.5+ (Intel)** | `x86_64-apple-darwin` | `Ollie_<version>_macos_x64.dmg` |
| **Windows 11 (x64)** | `x86_64-pc-windows-msvc` | `Ollie_<version>_windows_x64-setup.exe` |
| **Chrome Extension (Chromium 116+)** | Manifest V3 | `Ollie_<version>_chrome_extension.zip` / `Ollie_<version>_chrome_extension.crx` |

运行时本地数据目录（可通过 `OLLIE_HOME` 环境变量覆盖）：
- **macOS**: `~/.ollie`
- **Windows 11**: `%LOCALAPPDATA%\Ollie`

---

## 本地开发与构建 / Local Development & Build

### 前置依赖 / Prerequisites

- **Rust** stable toolchain (`rustup`, matches [rust-toolchain.toml](rust-toolchain.toml))
- **pnpm 10** & **Node.js 22** *(仅用于前端 Vite 静态资源构建，不随桌面端打包 / build-time Vite bundling only, never shipped)*
- **Git**（用于 Worktree 与快照引擎 / required for worktree & snapshot engine）
- **macOS**: Xcode Command Line Tools (`xcode-select --install`)
- **Windows 11**: Visual Studio Build Tools (C++ MSVC) & WebView2（Windows 11 系统自带）

### 常用命令 / Commands

```bash
# 安装前端构建依赖 / Install frontend dependencies
pnpm install

# 启动完整原生桌面端开发模式（Tauri v2 + Vite HMR）/ Run native desktop app in dev mode
pnpm tauri:dev

# 仅启动浏览器 UI 预览模式（内置示例数据，无需 Tauri 宿主）/ Browser UI preview mode
pnpm dev

# 构建当前平台的原生安装包 / Build native desktop bundle for current OS
pnpm tauri:build

# 在 macOS 上构建 Intel 版本 / Build the Intel app on macOS
rustup target add x86_64-apple-darwin
MACOSX_DEPLOYMENT_TARGET=13.5 pnpm run tauri:build --bundles app --target x86_64-apple-darwin

# 运行全量检查（前端与插件 TypeScript 类型检查 + 前端与插件测试 + Vite 构建 + Chrome 插件打包 + Rust 全工作区测试）/ Full local check
pnpm run check

# 单独校验并打包 Chrome 插件（产物输出至 dist/）/ Typecheck, test, and package Chrome extension
pnpm run typecheck:extension && pnpm run test:extension && pnpm run build:extension
```

Rust 侧完整静态检查与测试：

```bash
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

### CLI 协议兼容性

执行 `uv run scripts/check-cli.py`，从本机 Codex 导出协议 Schema 并校验 Ollie 发出的测试请求，同时检查 Antigravity ACP 版本及能力声明。无需发送模型任务。详见[已验证版本和 CI 配置](docs/cli-compatibility.md)。

### 本机真实 CLI 验证

在 macOS 上安装并登录 `codex` 和 `agy` 后，可显式运行以下测试。测试通过 Ollie 引擎调用两套 CLI，使用临时 Git 仓库、独立 SQLite 数据库和合成附件。图片和语音样本由 Swift、`say` 和 `afconvert` 生成。测试会消耗模型额度，CLI 可能在自己的历史记录中保留测试对话。常规测试不会触发这些请求。

```bash
OLLIE_LIVE_TEST=1 cargo test --locked -p ollie-engine live_tests -- --ignored --nocapture --test-threads=1
```

用 `live_handoff`、`live_review_fork` 或 `live_media` 替换 `live_tests` 可分别验证双向交接、自动审查后原生分叉、附件识别和跨 CLI 文件名交接。分叉测试会退出空闲 CLI 进程，再验证子会话能恢复原生上下文，且新增文件只出现在子工作树。

---

## 发布流程 / Release Process

Ollie 使用 GitHub Actions（[.github/workflows/release-desktop.yml](.github/workflows/release-desktop.yml)）自动构建并发布桌面端原生安装包、Chrome 插件双格式安装包与 `SHA256SUMS.txt`；日常插件改动还会由独立工作流 [.github/workflows/chrome-extension.yml](.github/workflows/chrome-extension.yml) 快速验证并产出预览构建产物：

1. 确保以下四个清单文件的版本号保持一致 / Ensure version numbers match across all four manifests:
   - [package.json](package.json) (`version`)
   - [Cargo.toml](Cargo.toml) (`[workspace.package].version`)
   - [src-tauri/tauri.conf.json](src-tauri/tauri.conf.json) (`version`)
   - [extensions/ollie-chrome/manifest.json](extensions/ollie-chrome/manifest.json) (`version`)
2. （可选）配置仓库 Secret `CHROME_EXTENSION_PEM`（原始 PEM 或 Base64 编码的 RSA-2048 私钥）用于生成确定性签名的 `.crx` 安装包；未配置时流水线会自动使用临时 RSA-2048 密钥完成合法 CRX3 封装。
3. 创建并推送对应标签 / Tag and push the release:
   ```bash
   tag="v$(node -p 'require("./package.json").version')"
   git tag "$tag"
   git push origin "$tag"
   ```
4. `Release Desktop` 工作流会自动校验全部四个清单及标签版本号一致性，并在原生 Runner 上并行产出：
   - `Ollie_<version>_macos_aarch64.dmg`（`macos-15-intel`，交叉编译，支持 Apple 签名/公证 Secrets，未配置时自动使用 ad-hoc `-` 签名）
   - `Ollie_<version>_macos_x64.dmg`（`macos-15-intel`，原生编译）
   - `Ollie_<version>_windows_x64-setup.exe`（`windows-latest`，NSIS 安装包）
   - `Ollie_<version>_chrome_extension.zip`（`ubuntu-latest`，Manifest V3 解压加载包，推荐）
   - `Ollie_<version>_chrome_extension.crx`（`ubuntu-latest`，CRX3 签名包，支持可选 `CHROME_EXTENSION_PEM` Secret）
   - `SHA256SUMS.txt` 并自动发布至对应 GitHub Release（附带 Chrome 插件安装步骤）。

---

## 文档 / Documentation

- [内置 Agent 与 LLM 接入开发计划 / Built-in Agent roadmap](docs/builtin-agent-plan.md)
- [架构与性能设计文档 / Architecture Guide](docs/architecture.md)
- [macOS 原生性能压测与采样 / Native performance tests](docs/performance.md)
- [Tauri v2 IPC 命令与事件契约 / IPC Contract](docs/ipc-contract.md)

## License

MIT
