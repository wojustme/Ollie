# Ollie

Ollie 是一款面向 macOS 和 Windows 的多智能体编程桌面应用，并配有局域网端到端加密的移动端远程控制客户端 **OllieMobile**（iOS / Android）。你可以先让 **Ollie Agent** 读代码、画交互原型、解释实现，再切到 Codex、Claude Code、Antigravity 或 DeepSeek Harness 修改文件，最后在执行轨迹与变更面板里核对差异并合并。整个过程可以在同一条会话、同一个工作区里完成。

**使用指南**　[安装与快速开始](#安装与快速开始) · [桌面工作流](#桌面工作流) · [手机远程控制](#手机远程控制) · [远端 SSH](#远端-ssh) · [内置 Agent](#ollie-内置-agent) · [CLI 支持范围](#cli-支持范围) · [工具与 MCP](#工具与-mcp)

**技术参考**　[内置 Agent 架构](#ollie-agent-架构) · [CLI 架构](#ollie-agents-架构) · [手机远程控制架构](#手机远程控制架构) · [跨 Agent 上下文](#跨-agent-上下文) · [本地存储](#本地存储) · [代码导航](#代码导航) · [开发与测试](#开发与测试)

## 安装与快速开始

从 [GitHub Releases](https://github.com/wojustme/Ollie/releases) 下载与平台匹配的安装包。下表中的 `<版本>` 对应发布标签去掉开头的 `v`。桌面端与移动端分别附带 `SHA256SUMS.txt` 与 `SHA256SUMS-mobile.txt` 校验文件。

| 平台 | 安装包 | 安装方式 |
| --- | --- | --- |
| macOS 13.5+ · Apple Silicon | `Ollie_<版本>_macos_aarch64.dmg` | 打开磁盘映像，将 Ollie 拖入「应用程序」 |
| macOS 13.5+ · Intel | `Ollie_<版本>_macos_x64.dmg` | 同上 |
| Windows 11 · x64 | `Ollie_<版本>_windows_x64-setup.exe` | 运行安装程序，安装到当前用户 |
| iOS 16+ · arm64（OllieMobile） | `Ollie_<版本>_ios_arm64.ipa`（或 `_unsigned.ipa`） | 签名包直接安装；未签名包通过 AltStore / SideStore / Sideloadly 等侧载 |
| Android 8.0+ · arm64-v8a（OllieMobile） | `Ollie_<版本>_android_arm64.apk`（或 `_adhoc.apk`） | 允许未知来源后直接安装 APK |

使用安装包无需搭建 Rust 或 Node.js 开发环境。要使用隔离工作树、变更对比和快照恢复，请在项目所在机器上安装 Git。如需复用已登录的 Chrome 标签页，可按[浏览器连接说明](#连接浏览器)加载随应用提供的扩展。

### 选择第一个智能体

| 你已有的条件 | 在哪里开始 | 如何确认配置 |
| --- | --- | --- |
| DeepSeek API Key 或 ChatGPT 套餐 | 「应用设置 → 内置智能体设置」连接并启用模型 | 新建单聊，在「对话配置」选「Ollie Agent · 内置」和模型。可先发一条纯文本消息，再试[只读查代码](#ollie-内置-agent) |
| 已安装并登录的本机 CLI | 「应用设置 → 智能体设置」选择 [Codex、Claude Code、Antigravity、DeepSeek Harness 或自定义 CLI](#cli-支持范围) | 核对可执行文件和版本。若终端里可用但界面显示未安装，在「路径与账号」指定可执行文件并保存，再检查模型列表 |
| Linux 开发机上的仓库（可选远端 CLI） | 「新建项目 → 远端 SSH」 | 核对主机指纹并安装 `ollie-agent`，即可使用远端 CLI 或直接用内置 Ollie Agent。详见[远端 SSH](#远端-ssh) |

在「应用设置 → 智能体设置」或「内置智能体设置」里选中已就绪的智能体，点击「设为桌面默认」。点击列表只会查看详情。新建单聊使用桌面默认值，已有会话、含内容的草稿、待发消息和项目指定的智能体保留原选择。要停用当前默认智能体，请先选择其他默认智能体。

首次试用本地项目时，可以选择「仅规划（只读）」，然后问「这个项目从哪里启动？请列出入口文件、启动命令和依据」。使用 Ollie Agent 且模型支持工具调用时，项目工具会自动沿用当前会话执行模式。只想体验界面、暂时没有模型或 CLI 时，可使用[浏览器模拟预览](#从源码启动)。

## 桌面工作流

### 选择工作区与移动会话

点「新建项目」选择仓库根目录。本地项目默认采用「每次确认」和「独立 Git Worktree」，可以另设默认智能体、权限上限和项目级系统提示词。

| 选择 | 智能体在哪里运行 | 适合什么情况 |
| --- | --- | --- |
| 单聊 | 每个会话有独立的 `chats/<thread_id>/` 目录，无项目 Git 快照 | 讨论需求、分析附件、起草原型。内置 Agent 在这里没有项目文件和终端工具 |
| 独立 Git Worktree（默认） | 首次执行时从基准提交创建 `ollie/<short_id>` 分支和工作树，后续轮次复用 | 并行开发、比较不同方案。原目录未提交的改动和未纳入 Git 的依赖不会自动带入 |
| 共享原地工作区 | 直接在所选项目目录运行。非 Git 目录和还没有首次提交的仓库也使用原目录 | 接着修改本机未提交的代码。多个会话会看到彼此的文件改动 |
| [远端 SSH](#远端-ssh) | 每个会话使用 Linux 开发机上的独立 Git 工作树 | 依赖和工具链已在远端配置好的项目 |

- **核对工作目录**　找不到刚改的文件时，在本地项目打开「工作台」，切换「当前会话」与「项目目录」即可对照。点击回答里可识别的文件路径会优先定位变更，按住 `Cmd/Ctrl` 点击可直接在本机 IDE 打开。
- **跨项目移动会话**　可通过顶栏作用域胶囊、`Mod+Shift+M`、命令面板、侧栏右键菜单、侧栏拖拽到目标项目标题，或侧栏多选批量操作，在「单聊 ↔ 项目」与「项目 A → 项目 B」（含 SSH 项目）之间移动空闲会话。移动仅迁移对话历史、轨迹与交互原型，原工作区代码改动保留在原地（脏或未合并的本地工作树会受保护），迁入 SSH 项目时自动按上限收紧权限并回退不可用的本地自定义 CLI；移动后支持顶栏 Toast 一键撤销。
- **侧栏多选批量管理**　点侧栏搜索框旁的「多选」按钮（或右键任意会话选「多选」）进入多选模式，支持 `Shift+Click` 区间选择、分组三态勾选和 `Esc` 退出，可批量移动、归档/恢复（支持撤销）或带工作树安全校验地批量删除。

### 发送、排队与中途调整

输入区整合为单行工具栏：左侧「`+`」菜单汇集 `@` 文件/Git 引用、本地目录选择、本轮自动审查、外部 MCP / 并行子任务与技能选择，紧邻独立附件按钮、智能体/模型配置及电脑控制范围胶囊；右侧依次为统一四档执行权限选择器、上下文占用环、格式排版、展开与发送按钮。

- **下一轮再做**　当前会话忙时，普通「发送」会加入待发队列，可拖动排序、重编辑或移除。当前轮和自动审查结束后按顺序发送。停止或失败会暂停队列；只点「暂停队列」时，当前轮继续运行。
- **现在改方向**　支持运行中追加的 CLI 可用「引导」，也可把匹配当前任务且无附件的待发文字转为引导。若提示送达状态未知，先核对轮次记录再移除该条。内置 Agent 用「追加指令」或「调整计划」，暂停在下一步前生效，已发出的请求和命令仍可能完成。
- **轮次状态胶囊**　每轮回复标题栏展示实时状态胶囊（`运行中`、`运行中 · 待审批/待回答/已暂停`、`运行成功`、`已取消`、`运行失败`）。处于待处理或失败状态时，点击胶囊可直接滚动并高亮对应的审批/提问卡片或错误横幅。
- **队列要求核对**　重启、切换智能体或模型、收紧权限、改变历史或工作区（含移动会话）后，先查看首条消息。「更新首条设置」会保留更严格的执行权限，并清除原有项目授权、工具和技能。需要这些能力时，先重编辑该条消息并重新选择，再点「继续发送」。
- **查找卡住的任务**　打开[全局任务](docs/tasks.md)（`Mod+Shift+J`），筛选「待我处理」，可直接跳到审批、提问或待核对的消息，也能定位终端、测试和开发服务器的输出。启用最小化到托盘或开启远程控制时，关闭主窗口后任务仍可继续。

### 执行轨迹

在任意已保存会话的顶栏切换 **对话 | 轨迹**（或按 `Mod+Shift+T` / 从命令面板切换），即可进入执行轨迹视图，逐层回放每一轮的系统提示、上下文变化、模型请求、推理文本、工具调用与子工具活动。

- **三轨时间泳道**　顶部固定展示 `输入` / `模型` / `工具` 三条泳道，超过 300 行时自动切换高 DPI Canvas 渲染，悬停查看摘要，点击直接跳到对应步骤。
- **分页、检索与异常筛选**　按 40 轮分页加载（`更早` / `较新` / `最新`），支持 `Mod+F` 全会话服务端搜索与「仅看异常」筛选；在筛选结果中点击「上下文」可回到完整时序中的对应位置。
- **细节检视与脱敏导出**　展开模型调用可分别查看解析后的消息上下文、声明工具列表（高亮实际调用的工具）和原始请求 JSON；展开工具记录可查看入参/出参、截图灯箱与本轮变更。支持将整条会话的轨迹导出为脱敏后的 Markdown 或 JSON（自动擦除本机用户路径与常见密钥/令牌模式）。

### 先看交互原型

**Ollie Agent · 内置**以及本地 **Codex、Claude Code、Antigravity、DeepSeek Harness**（通过内置 `ollie_prototype` stdio MCP 桥接）均支持生成和迭代可点击的交互原型。直接说「先给出效果图」或「做一个可交互原型」、点击空白对话的快速开始卡片，或输入 `/prototype` 快捷指令即可生成，也可在旧文字方案底部点击「生成交互原型」。

新生成的原型自动在右侧独立画布打开，随时可通过顶栏 **原型** 按钮（`Mod+Shift+P`）或命令面板开关。画布支持桌面/平板/手机尺寸与宽度偏好持久化、源码查看与一键复制、**HTML 差异对比**、重置、流式生成提示与一键「修复预览」、**多选元素点选修改（最多 5 个，支持 `↑`/`[` 选父级）**、**并排版本与跨方案对比**、**行内重命名/删除**、**不可变版本恢复**、**Retina 2x 滚动/Canvas 兼容 PNG 与按标题命名的离线 HTML 导出**，以及项目会话跨 Agent「按原型实现」（含规划模式一键切确认模式，CLI 自动物化只读参考到 `.ollie/prototypes/`）和直聊「选择项目实现」。

原型在严格 CSP 的 `ollie-prototype://` 沙盒中预览（单份 HTML 上限 256 KiB、每轮最多 8 份、单会话最多 512 个版本），按内容哈希去重保存于 SQLite（标题纳入全局 FTS5 搜索）。确定性纯原型轮次不授予项目写文件或终端权限且跳过 Git 快照，普通代码提问中提到 `prototype` 或「原型」不受影响。SSH 远端第三方 CLI 暂不支持生成原型（仅接收只读参考），可在 SSH 项目中使用内置 Ollie Agent。详见[交互原型说明](docs/interactive-prototypes.md)。

### 审查与比较

- **请另一位智能体复核**　在 Codex 或 Antigravity 会话中，发送前可在「`+`」菜单或用 `/review` 切换下一轮的自动审查。编写成功后，另一方会新增一轮独立审查。也可以选中已完成的编写轮手动发起。[审查上下文](#接续规则)与编写会话分开。
- **比较两个方案**　在「竞技场」（Arena）中选择两个未归档会话（可包含内置 Agent），或点「并行发起对比」把同一条问题交给两个不同智能体/模型，并支持底部统一追问同时发给两边。若要比较代码，使用同一个 Git 项目的不同工作树，等两边在线且任务结束后打开「文件对比」，按路径查看相对基准的补丁并分别预览合并。在 SSH 项目中新建对比需两种不同且已安装的远端智能体。

### 从变更到合并

1. 在「变更」中切换单轮快照与实时工作区。用 `J` / `K` 浏览文件、`N` / `P` 跳转变更块、`R` 标记已审阅。点行号旁的 `+` 将该处变更引用到对话中。若补丁显示截断，请在对应工作树用 Git 查看全文。
2. 在本地「工作台 → 测试中心」核对目录和命令。可运行初始化、测试、静态检查、构建，保存[具名测试](docs/landing-checks.md)，或把失败日志片段带回草稿。交互命令使用工作台终端，持续运行的服务使用「开发服务器」。
3. 在独立工作树点「合并 Worktree」，选择目标分支，勾选要合入的文件。**预览包含整个工作树相对目标分支的结果，包括尚未提交的改动。** 即使从单轮快照进入，也应检查全部路径。
4. 本地项目可点「验证 → 确认运行」。Ollie 为每条命令单独检出所选的合并结果，临时 Git 仓库不含工作区已安装的依赖。例如本仓库可用 `pnpm install --frozen-lockfile && pnpm run test:frontend`。目标、来源或勾选范围变化后，刷新预览并重新验证。
5. 确认无冲突后点「合并并落盘」。全选通常保留来源分支的提交历史。仅选部分文件，或同一文件同时有已暂存和未暂存改动时，Ollie 在目标分支单独提交所选结果，保留来源分支和暂存区。合并不会自动推送。

工作台、合并验证和内置 Agent 的终端命令都以当前系统用户权限运行，能访问目录外的文件和网络。工作台和合并验证由你直接启动，独立于 Agent 的工具审批。

### 修改历史与恢复文件

| 操作 | 对话记录 | 工作区文件 |
| --- | --- | --- |
| 重编辑后发送 | 先发送或移除待发消息。替换所选编写轮并舍弃之后的对话 | 从**当前文件**重新执行，旧改动仍在 |
| 分支 | 复制截至所选位置的历史，保留原会话。若原会话为「自动执行」，新分支改用「每次确认」 | 隔离工作树从对应编写轮的快照恢复。共享项目沿用当前目录，单聊新建空目录 |
| 回滚 | 保留至所选轮，也可选「首轮之前」。若会移除轮次，先把完整记录归档为 `Before rollback #N` | Git 项目恢复对应快照，审查轮沿用上一编写轮。单聊和从未使用 Git 的目录只调整历史 |
| 撤销本轮文件更改 | 保留对话，仅适用于最新一轮由 Ollie Agent 执行且快照完整的情况（含 SSH 远端 Ollie Agent） | 恢复到本轮开始前。检测到事后改动时会阻止撤销 |
| 变更 → 救援快照 → 恢复文件 | 保留当前对话，可找回回滚前的文件状态 | 对当前工作区恢复所选快照覆盖的全部文件，确认前检查目录和完整清单 |

打开回滚预览会暂停待发队列，取消后仍需手动继续发送。Git 快照覆盖已跟踪文件和未被忽略的新文件，恢复时保留 HEAD 和暂存区。被忽略的未跟踪文件、空目录、嵌套仓库内部文件和外部操作不在恢复范围内。详见[回滚与恢复](docs/recovery.md)。

只想收起会话时用「归档」。**删除项目会一并删除已归档的会话**，保留原项目目录。默认保留本地独立工作树、分支和快照。删除前可为本地独立工作树导出补丁，只有确认干净且已合并的工作树才能清理。若删除受阻，请在全局任务中检查关联的终端和工作台任务。删除单聊时，工作目录中的文件会移到 [`recovered/`](#数据放在哪里)。

### 常用快捷键

下表的 `Mod` 在 macOS 上为 `⌘`，在 Windows 上为 `Ctrl`。终端聚焦时，应用只保留工作台（`Mod+5`）和全局任务（`Mod+Shift+J`）快捷键。完整速查见「应用设置 → 快捷键」。

| 快捷键 | 操作 |
| --- | --- |
| `Enter` / `Shift+Enter` | 普通输入默认发送 / 换行（可在「常规与外观」改为 `Mod+Enter` 发送）；代码块内用 `Mod+Enter` 发送 |
| `Mod+K` / `Mod+Shift+F` | 打开命令面板 / 全局搜索（支持按项目、单聊、智能体与归档状态筛选，直达命中轮次） |
| `Mod+N` / `Mod+Shift+M` | 新建草稿 / 移动当前会话到其他项目或单聊 |
| `Alt` 或 `Option + ↑ / ↓` | 在非输入区切换上一个 / 下一个未归档会话 |
| `Mod+1` 至 `Mod+5` | 依次打开对话、审批与提问、竞技场、智能体设置、本地工作台 |
| `Mod+D` / `Mod+Shift+T` / `Mod+Shift+P` | 切换变更抽屉 / 切换执行轨迹视图 / 切换原型画布 |
| `Mod+Shift+J` / `Mod+B` / `Mod+,` | 打开全局任务 / 切换侧栏（富文本输入内为加粗） / 打开应用设置 |
| `A` / `T` / `Shift+A` / `D` | 聚焦本地审批卡时快捷响应：允许本次 / 允许本轮 / 始终允许 / 拒绝 |
| `J` / `K` / `N` / `P` / `R` | 变更视图中切换文件、跳转变更块、标记已审阅；轨迹视图中 `Mod+F` 聚焦检索 |

桌面端输入 `/` 查看可用的 11 条快捷指令：`/plan`、`/supervised`、`/auto-edit`、`/full-access`（切换四档权限）、`/prototype`（起草交互原型）、`/diff`（切换变更面板）、`/review`（切换本轮自动审查）、`/fork`（从最新轮次分支）、`/new`（新建草稿）、`/clear`（清空草稿）、`/settings`（打开设置）。

## 手机远程控制

通过配套应用 **OllieMobile**（iOS 16+ / Android 8.0+），你可以在同一局域网内用手机实时查看流式回复、审批高风险操作、发送追问、查看代码变更、预览交互原型并控制工作树合并或恢复。所有模型凭据、CLI 进程、Git 仓库和 SQLite 历史均留在桌面端，手机仅作为受控瘦客户端。

### 启用与配对

1. 在桌面端打开「应用设置 → 远程控制」，开启局域网远程控制开关（默认监听 TCP `51820` 端口，并在局域网通过 UDP `5354` 广播 `_ollie._tcp.local.` 服务元信息）。
2. 在手机打开 **OllieMobile**，选择两种配对方式之一：
   - **扫码配对（推荐）**：桌面端生成有效期 120 秒的一次性二维码（`ollie://pair?...#s=<secret>`），手机扫描即可自动连接（iOS 使用原生 AVFoundation 扫码）。
   - **局域网发现 + 6 位动态 PIN**：在手机端发现同局域网桌面主机后，输入桌面端显示的 6 位配对码（单 IP 每分钟最多 5 次失败尝试）。
3. 核对桌面与手机两端同时显示的 **6 位 SAS 安全核验码**（如 `123 · 456`），在桌面端为该设备勾选可见范围（本地项目、在线 SSH 项目、单聊、按项目排除列表）与操作能力（含 `workspaceActions`、`elevatePermissions` 等）后确认配对。单台桌面最多配对 **8 台**设备，可在设置中随时调整权限或一键吊销。

### 手机端支持的能力

- **双视图导航与全局收件箱**　首页可在「项目目录」（本地项目、在线/离线 SSH 项目、临时单聊、已归档）与「并行流」（`全部` / `待审批` / `运行中` / `已置顶`）间切换，支持下拉刷新与全局待审批/待提问收件箱。
- **实时对话与完整输入**　60fps 流式增量渲染、按页加载历史、工具时间线、内联审批与提问、运行中追加引导与二次确认停止、切换智能体/模型/推理强度/速度、四档权限切换、上传相册/相机图片、引用 `@git:diff` 与 `@git:branch`、支持 8 条移动端快捷指令（`/plan`、`/supervised`、`/edits`、`/auto`、`/diff`、`/git-diff`、`/git-branch`、`/new`）以及与桌面端基于 `expectedRevision` 同步的权威待发队列。
- **变更、原型与会话管理**　查看文件 Diff，两步预览并执行 Worktree 合并落盘与快照恢复，在沙盒画布中浏览会话交互原型，以及重命名、置顶、归档和带工作树安全检查的两步删除。

### 安全与电源策略

- **局域网端到端加密**　链路使用标准 `Noise_IK_25519_ChaChaPoly_SHA256` 协议承载于 WebSocket 二进制帧，手机端固定钉扎桌面公钥指纹（`ollie:XXXX:XXXX:XXXX:XXXX`）；IP 变动时仅在 Noise IK 证明为同一桌面私钥的前提下自动重连。不暴露全局设置、API Key、MCP 编辑或本地 PTY 终端。
- **电源与托盘**　开启远程控制时，关闭桌面主窗口会最小化到系统托盘；可在设置中配置接电源时保持唤醒（默认开启）及电池供电且有任务运行时保持唤醒（默认开启）。
- **权限边界**　默认开启 `elevatePermissions` 时，手机端享有与桌面一致的四档权限与审批范围（仍受项目上限与 SSH CLI 约束）；关闭该项后，手机端仅允许降级权限与单次审批。吊销设备会立即断开连接并清除手机端钉扎主机，不中断桌面正在运行的任务。详见[手机远程控制方案](docs/mobile-remote-control-plan.md)。

## 远端 SSH

1. 本机准备 OpenSSH 8.5+，使用公钥或已配置的 GSSAPI 登录。带口令的密钥先加载到本机 `ssh-agent`。远端需为 Linux x86_64，具备可写、可执行的用户主目录、GNU 工具、Git、已有提交的 Git 仓库（若使用第三方 CLI，还需在远端安装并登录相应[受支持 CLI](#cli-支持范围)）。
2. 在「新建项目 → 远端 SSH」选择 `~/.ssh/config` 中的别名，或手动输入主机、用户和端口。首次连接请向管理员或通过主机控制台独立核对指纹。按提示点击「安装并继续」，将统一的远端助手 `ollie-agent`（协议 v4）安装到远端 `~/.ollie/remote/<版本>/ollie-agent`（同目录硬链接 `ollie-remote`，并维护仅向前升级的符号链接 `~/.ollie/bin/ollie-agent`，自动清理旧版本并保留最近 3 个版本）。已信任主机重连时若版本或校验值变化会自动同步更新。
3. 选择远端仓库根目录。首次发送时在远端 `~/.ollie/worktrees/` 下创建工作树。通过顶栏 SSH 菜单复制路径、断开或重连。远端 Codex 可按项目启用本机代理，配置和网络要求见[连接与构建指南](docs/remote-ssh.md)。

- **内置 Ollie Agent 与第三方 CLI 分工**　SSH 项目同时支持**内置 Ollie Agent** 和已安装的远端第三方 CLI（Codex、Claude Code、Antigravity、DeepSeek Harness）。使用内置 Ollie Agent 时，模型凭据、提示词、上下文与审批界面留在桌面端，文件/Git/终端与项目授权的远端 stdio MCP 工具通过协议 v4 桥接到远端 `ollie-agent` 在工作树锁内执行；支持全部四档执行权限（受项目上限约束）及最新一轮文件撤销。远端第三方 CLI 仅支持「仅规划（只读）」和「每次确认」以及单次审批。
- **数据边界**　Git 和远端 CLI 在开发机运行，会话、审批和搜索留在桌面端。提示词、所需上下文和审批决定经 SSH 传输，附件仅上传本轮明确选择的文件。可按项目授权远端 `PATH` 中的外部 stdio MCP 命令和参数（最多 32 个）。本机账号池、MCP 环境变量、本机浏览器、桌面操控、自定义本地 CLI 与本地工作台不会转发到 SSH 项目。
- **断线恢复**　应用重启后需主动重连。Ollie 使用原轮次 ID 查询远端回执，不自动重发。状态未确认时，该会话暂停写入，远端文件可能已改变。若在分支、回滚或合并时断线，先检查远端工作树和分支。删除本机历史会保留远端工作树、快照和任务回执。

> 随包构建的 `ollie-agent` 为多入口二进制：除了由桌面端以 `ollie-agent remote-stdio` 调用外，也可在终端直接作为独立 CLI / REPL 使用（支持 `--version`、`-p/--prompt` 单次执行、交互式 `/mode`/`/model`/`/clear` 与 `$OLLIE_HOME/agent.toml` 配置）。

## Ollie 内置 Agent

下面以 **DeepSeek Flash** 为例，从连接服务商到查询、修改代码。只使用内置 Agent 时，无需安装任何第三方 CLI。

1. 打开「应用设置 → 内置智能体设置」，选中 DeepSeek，点击「连接」。保留默认的「OpenAI 格式」，填写 DeepSeek API Key，选择 `deepseek-flash` 测试连接。测试会发出固定的短请求，可能产生费用，内容不含会话或项目数据。
2. 测试通过后在 10 分钟内保存。在模型列表中启用 DeepSeek Flash，设为「默认模型」，将「默认推理强度」设为「自动」。可以用「获取模型」导入目录，也可以手动添加模型。更改默认值只影响尚未指定模型的新会话，已有会话和待发消息保留原选择。
3. 打开本地项目，在「对话配置」中选择「Ollie Agent · 内置」和模型，将右下角会话执行模式设为「仅规划（只读）」。在 Ollie 源码仓库中可以试试下面这个问题。

   > 待发消息开始执行时，Ollie 如何避免重复创建轮次？请查找 `message_receipts`，给出文件、函数和行号。

   对照 [queue.rs 中的 `create_queued_turn`](crates/ollie-storage/src/queue.rs) 可以看到，创建轮次与记录消息回执在同一事务中完成。

4. 需要修改代码时，将会话执行模式切换为「每次确认」（或按需选用「自动编辑」），项目工具会自动按当前模式启用。例如让 Ollie 为刚才的函数补一条回归测试并运行它。如果想逐项检查，可以在看完补丁后点击「允许本次」，再核对命令和工作目录。若最后一轮有完整的 Git 快照，可选择「撤销本轮文件更改」预览恢复范围，保留对话。

**终端命令以目标机器的用户权限运行，没有沙箱隔离**，可以访问项目外的文件和网络。撤销只恢复 Git 快照覆盖的工作区文件，无法撤回命令造成的其他影响。

### 模型与服务商

内置 Agent 目前支持 **DeepSeek** 和 **ChatGPT 套餐**。DeepSeek 的「OpenAI 格式」和「Anthropic 格式」都连接到 DeepSeek 官方服务。

| 服务商或连接方式 | 协议 | Base URL | 追加路径 |
| --- | --- | --- | --- |
| DeepSeek · OpenAI 格式 | Chat Completions | `https://api.deepseek.com` | `/chat/completions` |
| DeepSeek · Anthropic 格式 | Anthropic Messages | `https://api.deepseek.com/anthropic/v1` | `/messages` |
| ChatGPT 套餐（预览） | OpenAI Responses | 限 OpenAI 官方地址 | `/responses` |

- **DeepSeek** 预置 `deepseek-flash`（1M 上下文，支持工具与视觉）和 `deepseek-v4-pro`（1M 上下文，支持工具），推理强度可选自动、关闭、低、高、极限。两种协议都使用 DeepSeek API Key，无需安装 DeepSeek Harness。切换协议时需重新输入密钥并测试，原会话和待发消息需重选模型。
- **ChatGPT 套餐** 通过「Continue with ChatGPT」在系统浏览器登录并授权使用套餐。支持刷新模型目录、多账户切换和用量查看。达到限额时不会自动改用 API Key。切换或退出账户会中断该账户的请求，历史保留，受影响的会话和待发消息需重新选择模型。

历史版本中配置的其他服务商和自定义网关凭据会保留在本地但暂不可用，已有会话和待发消息不会自动切换服务商。根据[验证记录](docs/builtin-agent-plan.md)，DeepSeek Flash 的 OpenAI 格式已通过真实 API 实测，项目执行、外部工具和文档附件使用本地样例与模拟服务验证；DeepSeek Anthropic 格式、ChatGPT 套餐和 Windows 桌面仍待实测。

### 目前能做什么

| 场景 | 内置 Agent 的范围 |
| --- | --- |
| 无项目直聊 | 多轮对话、流式回复、停止、待发队列、按模型选择推理强度、交互原型。可添加附件或使用联网/浏览器/桌面操控/MCP/并行子任务，无项目文件和终端工具 |
| 附件 | 在本机提取文字型 PDF、Word（DOCX）、Excel（XLSX、XLS）、CSV、日志、文本和代码内容；视觉模型另支持 PNG、JPEG、WebP。每轮最多 8 个附件，单个最多 8 MiB，合计最多 12 MiB（Anthropic 格式单张图片另限 7.5 MB） |
| 外部工具 | 联网搜索与读取对支持工具调用的模型**自动提供**（含规划模式）；浏览器与电脑控制在全局启用、非规划、本地会话且就绪/未暂停时**自动提供**；外部 MCP 服务与并行子任务按消息在「`+`」菜单选用。内置默认工具优先级为 **联网 > 浏览器 > 桌面操控** |
| 本地与 SSH 项目 | 模型支持工具时，项目工具自动沿用会话执行模式：「仅规划（只读）」只读，其余档位开放编辑与终端并按档位审批；SSH 项目通过远端 `ollie-agent` 桥接文件、Git、终端与远端 stdio MCP |
| 任务计划与干预 | 通过 `ollie_tool_update_plan` 维护 1–12 步任务清单和进度，在输入框上方暂停、继续、追加指令或调整计划（暂停在下一步前生效） |
| 记忆与技能 | 在「内置智能体设置 → Ollie Agent → 记忆与技能」添加个人偏好与本地项目记忆，导入本地 `SKILL.md` 后可从输入框「`+`」菜单选用 |
| 用量与恢复 | 在「用量统计」查看请求数、Token、耗时、缓存命中和费用/额度信息；遇到中断或达到步数预算时可核对续做草稿 |
| 暂未支持 | SSH 下的本机浏览器/桌面操控、推理速度覆盖、独立互审 |

### 在单聊或项目里使用工具

本地和 SSH 项目的项目工具自动沿用会话执行模式并受项目上限约束。对支持工具调用的内置模型：**「联网搜索与读取」**自动可用（含规划模式）；**「浏览器」与「电脑控制」**在「应用设置 → 工具与 MCP」启用、本地非规划模式且已就绪/未暂停时自动提供；**「MCP 服务」与「并行子任务」**从输入框「`+`」菜单按条勾选，发送后自动清除（即使会话为「自动执行」，下一条消息仍需重新勾选）。系统提示默认约束调用顺序为 **联网 > 浏览器 > 桌面操控**，避免无必要地抢占前台窗口。

收到审批卡时，核对目标和参数后选择[审批范围](docs/permissions.md#工具审批范围)。「允许本次」只放行当前调用；「允许本轮」覆盖本轮等待中和后续的工具调用（含其他已开启工具）；「自动执行」从当前调用起自动批准本会话的工具请求，直到你在输入框切换权限；「拒绝」会停止内置 Agent 本轮剩余的工具调用。

| 类别 | 可以这样问 / 行为要点 |
| --- | --- |
| 联网搜索与读取 | `ollie_tool_web_search` 默认查 DuckDuckGo（单次最多 512 字符、1–10 条）；`ollie_tool_web_fetch` 读取公开标准端口 HTTP(S) 页面（限 1 MiB 未压缩 UTF-8、20 秒超时、DNS 钉扎防内网访问），**自动跟随最多 3 次安全同站规范重定向**（同域或根域 ↔ `www.`，禁止 HTTPS 降级），跨站重定向则交回模型再次请求。需要登录或 JS 渲染的页面改用浏览器 |
| 浏览器 | 在[已连接的 Chrome](#连接浏览器) 中查看当前标签页并交互；内置 Agent 不开放任意脚本执行、关闭标签页或关闭浏览器 |
| 桌面操控 | 在会话允许的桌面、应用或窗口范围内观察与操作，调用前按权限审批，可在输入框旁随时缩小范围或暂停 |
| MCP 服务 | 通过 `ollie_mcp_list_tools` 与 `ollie_mcp_call_tool` 调用已启用的外部 stdio 服务（SSH 项目中调用项目授权的远端 stdio MCP） |
| 并行子任务 | 通过 `ollie_tool_parallel_tasks` 从 2–3 个独立角度并行评估再汇总；每轮最多一批，子任务只收到各自文本，不继承历史、附件或工具 |

联网搜索默认使用 DuckDuckGo。需要备用服务时，打开「应用设置 → 工具与 MCP → 内置工具 → 备用搜索」，选择 Brave Search API 或 Tavily，填入 API Key 并保存。**备用搜索默认关闭。** 启用后，遇到人机验证、限流或服务错误时，Ollie 会将同一搜索词发给所选服务（可能消耗额度）；正常返回零条结果时不会切换。

工具结果和附件提取的文字会发给当前模型服务商，可能包含已登录页面中的信息；只有视觉模型会收到截图。PDF 仅提取未加密文档的文字层（最多 128 页，不做 OCR），DOCX 提取正文和表格，Excel 读取可见工作表及单元格位置（不执行宏或重算公式）。每个文档最多提供 64 KiB 文字与标记，合计超过 128 KiB 时请分开发送。详见[附件与本轮工具权限](docs/permissions.md#附件与本轮工具)。

### 计划、记忆与技能

- **计划**　可要求模型「先列出定位、修复和验证三步，再逐项更新进度」。支持工具调用的模型可在单聊或项目中通过 `ollie_tool_update_plan` 发布 1–12 步清单，无需额外审批。调整计划时每行写一步，追加说明只接收文字并沿用本轮权限。
- **记忆**　在「内置智能体设置 → Ollie Agent → 记忆与技能」手动添加。个人偏好用于所有内置对话，项目记忆只用于对应本地项目（不支持 SSH 项目）。每个范围最多 16 条、合计 8 KiB。待发消息在实际发送时读取当时的记忆。
- **技能**　导入本地 UTF-8 `SKILL.md` 后，Ollie 保存静态副本（每份最多 64 KiB，最多保存 32 份）。每条消息可从「`+`」菜单选用一个，不读取同目录脚本或跟踪源文件变化。

匹配的记忆与所选技能以全文发给模型，计入上下文且不增加工具权限。请先核对内容，避免填写密钥。详见[记忆与技能的数据范围](docs/permissions.md#记忆与技能)。

### 项目工具与命名约定

Ollie 所有内置工具在注册表与执行轨迹中统一使用 **`ollie_tool_`** 前缀（共 48 个规范工具：9 个工作区工具、2 个计划/并行工具、2 个联网工具、4 个原型工具、17 个浏览器工具、14 个桌面操控工具），外部 MCP 统一使用 **`ollie_mcp_`** 前缀。会话执行模式为「仅规划（只读）」时仅开放前五项只读工具；其余档位开放文件修改与终端命令并按档位审批。

| 项目工具 | 用法示例 |
| --- | --- |
| `ollie_tool_list_files` | 哪些路径包含 `queue`？ |
| `ollie_tool_search_text` | 按字面量搜索 `message_receipts`，区分大小写，列出文件和行号 |
| `ollie_tool_read_file` | 请按行读取 `queue.rs` 中创建轮次的函数，标出事务边界 |
| `ollie_tool_git_status` | 当前工作树有哪些已暂存、未暂存、未跟踪或冲突的文件？ |
| `ollie_tool_git_diff` | 分别检查已暂存和未暂存的补丁（默认比较工作区与索引，`staged: true` 比较索引与 HEAD） |
| `ollie_tool_create_file`、`edit_file`、`delete_file` | 新建测试文件、精确替换一段代码或删除过时文本文件 |
| `ollie_tool_run_command` | 在项目根目录运行测试，检查退出码和报错 |

| 会话执行权限 | 创建和编辑 | 删除文件、运行命令 | 外部工具 |
| --- | --- | --- | --- |
| 仅规划（只读） | 关闭 | 关闭 | 仅联网搜索与读取自动可用，调用前询问 |
| 每次确认 | 询问 | 询问 | 询问 |
| 自动编辑 | 自动 | 询问 | 询问 |
| 自动执行 | 自动 | 自动 | 自动 |

以上是未选择「允许本轮」时的默认行为。文件工具会过滤常见凭据路径，但无法识别所有敏感内容。修改限普通非隐藏 UTF-8 文件（单文件 ≤ 1 MiB、补丁 ≤ 64 KiB），审批后若文件已变化需重新生成补丁。`ollie_tool_run_command` 以非交互方式运行（macOS 使用 `/bin/sh`、Linux 远端使用 `/bin/sh`、Windows 使用 PowerShell），默认超时 30 秒，最长 120 秒。详见[项目授权与数据范围](docs/permissions.md#项目工具权限)。

### 用量与中断恢复

- 「内置智能体设置 → Ollie Agent → 用量统计」按模型汇总近 7 天、近 30 天或全部保留的已结束轮次（含失败和取消）。请求数包含并行子任务和自动重试，带计量 ID 的记录在分支间去重，缓存命中已包含在输入 Token 中。手动填写的单价仅用于本机估算。
- 主任务收到首段响应正文前若遇到临时网络故障，Ollie 最多自动重试当前请求一次，已完成工具不会重跑；收到部分内容、限流或明确退避要求时停止自动重试。
- 达到轮次预算时点「继续任务」，失败或取消后已有部分进展时可点「从中断处继续」；两者都填入可编辑草稿，先核对已改动文件再重新发送。

## CLI 支持范围

先在执行任务的主机安装并登录相应 CLI。本地通过「应用设置 → 智能体设置」检查状态或添加自定义命令。模型、附件类型和原生会话能力取决于安装版本及协议握手，详见[兼容性记录](docs/cli-compatibility.md)。

| Agent | 入口与协议 | 执行位置 | 会话与控制能力 |
| --- | --- | --- | --- |
| Codex | [`codex app-server`](crates/ollie-agents/src/protocol/codex.rs) | 本地、SSH | 原生恢复、追加指令、跨轮补齐、互审、本地原生分叉、速度档位 |
| Antigravity | [`agy acp`](crates/ollie-agents/src/protocol/acp.rs) | 本地、SSH | 支持与 Codex 双向交接和互审，按 ACP 能力恢复、追加与本地原生分叉 |
| Claude Code | [`claude -p --output-format stream-json --verbose`](crates/ollie-agents/src/protocol/claude.rs) | 本地、SSH | 双向控制流，可用 `--resume` 接续；运行中追加仅限本地 |
| DeepSeek Harness | `dsh --profile acp` | 本地、SSH | ACP 会话、追加指令和 [DSH 权限检查](crates/ollie-agents/src/protocol/acp/dsh_approvals.rs) |
| 自定义 ACP v1 | 用户指定启动命令 | 本地 | 共用 ACP 适配器，能否恢复会话、接收图片或音频取决于对端 |
| 自定义 Claude Stream JSON / Codex App-Server | 用户指定兼容的 CLI 命令 | 本地 | 走相应协议适配器，需匹配启动参数和消息格式 |
| 自定义 Stdio | [通用标准输入输出](crates/ollie-agents/src/protocol/stdio.rs) | 本地 | 每轮写入一次提示词并关闭标准输入，可读取文本或逐行 JSON，无双向审批和运行中追加 |

**附件**　Codex 可接收本地图片与内联文本，ACP 按握手结果接收图片、音频和嵌入文本。UTF-8 文本内联上限为单份 64 KiB、每轮 128 KiB。格式不兼容或超出内联预算时，[附件适配器](crates/ollie-agents/src/protocol/attachments.rs)会提示改用文件路径。Claude Code 和通用 Stdio 使用路径，需确保 CLI 有权读取。

**执行权限**　Ollie 将四档权限映射到各 CLI 的原生策略，只能处理 CLI 上报的审批。「允许本轮」不覆盖 Codex 额外沙箱权限申请；本地「自动执行」会自动批准符合条件的工具调用、MCP 和本轮额外权限请求。若 CLI 只提供永久授权，仍需单独确认。详见[各 CLI 权限对照](docs/permissions.md#cli-四档权限如何执行)。

### 路径与账号

1. 本机体检对可执行文件运行 `--version`，只确认能否找到并启动程序。若能看到版本却无法发消息，请在同一账号配置目录下检查 CLI 的登录状态与额度。
2. 默认沿用本机 CLI 的登录环境。需要隔离多个订阅时，在「路径与账号」添加 BYOS 账号，用「打开登录终端」完成对应账号的登录。Ollie 分别设置 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`GEMINI_CLI_HOME`（同时设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`）或 `DSH_HOME`，保留系统用户主目录。
3. 账号优先级数值越小越优先。优先级相同时，先沿用会话已绑定的可用账号，否则选择最久未使用的账号。遇到限流，账号进入冷却（默认 5 分钟），下一轮自动选择其他可用账号。

### 添加自定义 CLI

选择与程序匹配的协议。启动命令按空白拆分，环境变量白名单填逗号分隔的变量名。带空格的路径或复杂管道可封装到路径不含空格的脚本中。通用 Stdio 程序应读到标准输入结束，再将纯文本或 `{"type":"final","text":"完整答案"}` 这样的单行 JSON 写到标准输出。

## 工具与 MCP

在「应用设置 → 工具与 MCP」管理内置工具（浏览器操控、桌面操控、交互原型、备用搜索）和外部 stdio 服务。对内置 Agent，联网工具始终自动提供，浏览器与桌面操控在启用、非规划且本地会话就绪时自动提供（调用仍受审批保护），外部 stdio MCP 需在输入框「`+`」菜单为本条消息选用。本地 Codex、Claude Code 和 ACP 会按轮注入已启用的内置与外部 MCP 服务（其中 `ollie_prototype` 为本地 CLI 提供交互原型能力），独立审查不注入 MCP。

### 连接浏览器

| 场景 | 配置 |
| --- | --- |
| 使用单独的登录环境 | 「内置工具 → 浏览器操控」按需启动本机 Chrome、Edge、Brave 或 Chromium；托管浏览器复用 `browser/profile/`，也可指定浏览器路径或 CDP 地址 |
| 使用已有的 Chrome 登录态 | 在「当前 Chrome 会话」点「打开本地插件目录」。在 Chrome 116+ 打开 `chrome://extensions`，开启「开发者模式」，点「加载已解压的扩展程序」并选择该目录，返回 Ollie 点「检查插件」 |
| 通过远程调试连接 | 在 Chrome 支持时，打开 `chrome://inspect/#remote-debugging` 启用调试，在 Ollie 选择「通过远程调试连接」，按浏览器提示授权。详见[连接机制](docs/architecture.md#connecting-to-an-existing-chrome-session) |

随包 MV3 扩展通过原生消息主机 `com.ollie.browser_bridge` 与桌面通信；徽标 `ON` 表示待命，`LIVE` 表示已挂载调试器，空闲 15 秒后自动卸载。**起始标签页只决定从哪里开始，智能体仍可切换到其他标签页。** 断开不会关闭你的 Chrome。内置 Agent 不提供任意脚本执行、关闭标签页或关闭浏览器的工具。

### 桌面操控

「内置工具 → 桌面操控」默认关闭，启用后能发送真实键鼠输入。macOS 截图需要屏幕录制权限，读取界面和输入需要辅助功能权限。Windows 上通常无法操作权限更高的窗口。

- 「桌面驱动」默认选「自动」。macOS 14 及以上和 Windows x64 优先使用随包内置的 [Cua Driver 0.89.0](https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.89.0)，一次读取一个已授权窗口并在后台操作；缺少驱动或系统不支持时回退到原生后端（`xcap` + `enigo`）。需要整屏/区域截图或前台键鼠操作时可手动选「原生」。
- 自动模式下，智能体可通过 `ollie_tool_computer_open_app` 按名称打开已安装应用或直接使用已有窗口；`ollie_tool_computer_focus_window` 会主动置前并核验焦点。原生模式仅支持激活已有窗口。
- 当 Cua 明确拒绝一次无修饰键左键单击并报告目标被遮挡时，Ollie 会先置前目标窗口，再次核验窗口身份、截图指纹与坐标一致后，才通过原生后端执行单次前台点击；无法确认时停止操作。
- **安全与急停**　内置不可关闭的自我保护与系统安全界面拦截（Ollie 自身、TCC/UAC/系统隐私设置等），默认拦截密码管理器与终端应用，并支持检测人工移动鼠标接管（5 秒内移动超过 120px）。默认全局急停键为 macOS `⌘+Shift+Esc`、Windows `Alt+Shift+Esc`，触发或点击悬浮窗停止按钮会立即释放按键并取消当前与排队的控制轮次。可在对话底栏切换全桌面/应用/锁定窗口范围或暂停，并在设置中清理截图。

### 外部 stdio MCP

在「外部 MCP」点「添加服务」，填写服务 ID、名称、启动命令、参数和可选环境变量（每行一个 `KEY=VALUE`）。**`ollie_browser`、`ollie_computer` 和 `ollie_prototype` 是内置服务保留 ID**，注入时外部服务 ID 统一规范化为 `ollie_mcp_` 前缀。

只启用可信的服务。内置 Agent 每次列出或调用工具都会启动新进程，调用前复核工具列表，只转发文本或结构化结果。配置中的环境变量以明文保存在应用设置中，部分 CLI 会把配置放入进程参数。SSH 项目只转发已确认的命令和参数，修改后需重新授权。

## Ollie Agent 架构

Ollie Desktop 使用 React 19、Tauri 2 和进程内 Rust 引擎。内置 Agent 的运行时 ID 是 `ollie`，请求编排位于 [`ollie-engine/src/llm`](crates/ollie-engine/src/llm/)，并与 [`ollie-agent`](crates/ollie-agent/src/) 共用纯 Rust 工作区与 MCP 工具执行核心。模型请求由桌面端直连服务商，无需启动第三方 CLI 或读取其登录凭据。

```mermaid
flowchart TB
    UI["React · 设置、对话、轨迹与原型画布"] <-->|Tauri IPC / ollie://event| E["ollie-engine · 轮次、审批与轨迹"]
    E <-->|配置、历史与原型| DB[("ollie-storage · SQLite v19")]
    E --> C["config · 解析模型与连接"]
    C --> K["系统凭据库 / ChatGPT 授权"]
    C --> H["context · 历史与窗口预算"]
    H --> R["Ollie Agent · 请求循环"]
    R <--> W["payload / wire · 四协议适配"]
    R <--> T["tools · 授权、审批与命名归一化"]
    W <-->|HTTPS / SSE| M["模型服务商"]
    T --> P["ollie-agent · 本地工作区 / SSH 远端桥接"]
    T --> X["公开网页、浏览器、桌面操控、原型、stdio MCP"]
```

1. **选择连接**　[设置页](src/panes/settings/llm/LlmSection.tsx)管理连接和模型清单；[配置模块](crates/ollie-engine/src/llm/config.rs)按服务商 ID、连接版本和模型 ID 定位目标，按需读取系统凭据库或 [ChatGPT 授权](crates/ollie-engine/src/llm/chatgpt/)并校验能力。
2. **构造首个请求**　[上下文模块](crates/ollie-engine/src/llm/runner/context.rs)先为系统/项目指令、本轮问题、附件提取文字、图片、工具定义与模型输出预留空间，再放入历史问答。[轮次引擎](crates/ollie-engine/src/turns.rs)在创建工作树或消耗待发消息前检查首个请求能否放入窗口。
3. **执行工具循环**　[请求编码](crates/ollie-engine/src/llm/runner/payload.rs)与[流式解码](crates/ollie-engine/src/llm/runner/wire.rs)适配协议并解析文本增量、工具调用与用量；[运行器](crates/ollie-engine/src/llm/runner.rs)在本机或 SSH 远端 `ollie-agent` 会话中执行获准工具，配对调用 ID 后继续请求。
4. **原子提交与轨迹**　引擎通过 [`ollie://event`](src-tauri/src/engine.rs) 推送文本增量、工具状态与原型事件，结束时在单事务中原子提交回答、状态、`trajectory_json`、用量与会话绑定。

### 一轮只读查询

以下是一条典型执行路径：用户只发送一条消息，模型先搜索符号再读取函数，共包含三次模型请求。

```mermaid
sequenceDiagram
    participant E as 轮次引擎
    participant A as Ollie Agent
    participant M as 模型服务商
    participant P as 工作区（本地或 SSH）
    E->>A: 预检模型、历史、图片和本轮授权
    A-->>E: 首个请求已准备好
    E->>E: 准备工作区，写入运行中的轮次
    E->>A: 开始执行
    A->>M: 问题、选入的历史、只读工具定义
    M-->>A: 调用 ollie_tool_search_text 查找 message_receipts
    A->>P: 在授权目录中搜索
    P-->>A: 文件路径、行号与片段
    A->>M: 带上搜索结果继续请求
    M-->>A: 调用 ollie_tool_read_file 读取指定行
    A->>P: 校验路径并读取 queue.rs
    P-->>A: 带行号的代码
    A->>M: 带上读取结果继续请求
    M-->>A: 流式回答与用量
    A-->>E: 文本增量、工具记录、轨迹与最终结果
    E->>E: 单事务提交轮次、轨迹与用量
```

主循环每轮最多 **24 步**（最后一步强制预留给无工具总结），工具调用每轮最多 **48 次**，单次响应最多 **8 个**，单个工具文本结果上限 **16 KiB**（原型发布/补丁工具参数上限放宽至 **1 MiB**）。窗口紧张时在本机折叠较早的工具步骤。

## ollie-agents 架构

[`ollie-agents`](crates/ollie-agents/src/lib.rs) 是 Ollie 的 Rust CLI 运行时。桌面引擎负责选择工作区、账号、上下文和权限，把任务封装成 `AgentTurnRequest`。本地直接调用 `AgentRuntime`，远端通过 SSH 交给多入口 Linux 助手 [`ollie-remote` / `ollie-agent`](crates/ollie-remote/src/runtime.rs)（协议 v4），由开发机上的同一套运行时启动第三方 CLI 或托管内置 Ollie Agent 的工作区工具会话。

```mermaid
flowchart TB
    E["ollie-engine · 轮次与审批"] <-->|本机调用| R["ollie-agents · AgentRuntime"]
    E <-->|SSH 协议 v4| S["ollie-agent (remote-stdio) · Linux 助手"]
    S <--> R
    S <--> W["ollie-agent · 远端工作区工具会话"]
    M["AgentManifest · 运行配置"] --> R
    R <--> C["Codex 适配器"]
    R <--> A["ACP 适配器"]
    R <--> L["Legacy 适配器"]
    C <-->|JSON-RPC| CX["Codex app-server"]
    A <-->|ACP v1| AX["Antigravity / DSH / 自定义"]
    L <-->|stream-json 或文本| LX["Claude Code / 通用 stdio"]
```

- **发现、进程池与启动**　[Agent Doctor](crates/ollie-agents/src/doctor.rs) 检查安装与版本，[Manifest](crates/ollie-agents/src/manifest.rs) 声明命令、协议、环境变量白名单与模型列表，[运行时](crates/ollie-agents/src/runtime.rs)维护 Codex / Claude / ACP 空闲进程池（默认 10 分钟空闲回收）并在 `run_controlled` 中分发至[适配器](crates/ollie-agents/src/adapter.rs)。
- **执行与回传**　[协议层](crates/ollie-agents/src/protocol/)处理子进程 I/O、取消、空闲超时与追加指令；审批与提问分别交给 `PermissionGate` 与 `QuestionGate`；内置 Agent 与 CLI 统一通过 `AgentRuntimeEvent` / `AgentTurnOutcome` 汇报，由引擎[推送事件](crates/ollie-engine/src/events.rs)并持久化。
- **并发与功耗**　[桌面调度器](crates/ollie-engine/src/scheduler.rs)在节能、均衡、高性能模式下分别允许 1、2、4 个并行任务，同一会话或同一工作区不能并发两轮。macOS 电池供电时均衡模式自动按节能模式调度；窗口失焦时降低流式刷新率。

## 手机远程控制架构

移动端采用**瘦客户端 + 桌面权威状态**架构：[`src-mobile`](src-mobile/src/lib.rs) 仅依赖 `ollie-core` 与 `ollie-control-protocol`，不包含本地数据库、LLM 引擎或 Git 操作。

```mermaid
flowchart LR
    MUI["src/mobile · React 19 UI"] <--> MC["src-mobile · Tauri 移动壳 & 扫码"]
    MC <-->|LAN WebSocket + Noise_IK E2EE| SVC["ollie-control · LAN 服务 & mDNS"]
    SVC <--> RC["ollie-engine · remote_control RPC 白名单"]
    RC <--> DB[("ollie-storage · SQLite v19")]
```

- [`ollie-control-protocol`](crates/ollie-control-protocol/src/lib.rs) 定义 `Noise_IK_25519_ChaChaPoly_SHA256` 握手与分块 AEAD 帧（单片上限 65,000B，整帧上限 16 MiB）、mDNS 发现包与 31 个白名单 RPC 方法。
- [`ollie-control`](crates/ollie-control/src/service.rs) 负责桌面端局域网监听、私有网段校验、120 秒一次性邀请、PIN 速率限制、SAS 确认、设备吊销与连接代际保活（10s Ping / 5s Pong）。
- [`ollie-engine/src/remote_control.rs`](crates/ollie-engine/src/remote_control.rs) 执行设备作用域/能力检查、`remote_requests` 幂等去重与 `thread_queue_control` 的 `expectedRevision` 乐观并发控制。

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

假设会话 `thr_demo` 绑定同一个本地 Git 工作树，四轮均成功，Codex 返回的原生会话始终有效。

| 轮次 | 接手方 | 用户请求 | 接手方实际得到的上下文 |
| --- | --- | --- | --- |
| 1 | Ollie Agent · DeepSeek Flash | 查明消息回执如何防重 | 本轮问题和授权，搜索并读取 `queue.rs` |
| 2 | Codex | 为回执丢失的场景补一条回归测试 | 首次接手，从本地重建第 1 轮问答；在当前工作树查代码、改测试 |
| 3 | Ollie Agent | 检查刚才的改动，看看是否遗漏了重启场景 | 按预算读取前两轮问答，用 `ollie_tool_git_diff` 检查工作树里的实际改动 |
| 4 | Codex | 按刚才的建议调整测试 | 恢复第 2 轮创建的 Codex 会话，只补入第 3 轮的问答，避免重发前两轮 |

### 接续规则

- **内置 Agent**　每次从[可见历史](crates/ollie-storage/src/history.rs)按模型窗口裁剪构建请求，优先保留最近完整问答，较早问答取首尾摘录，历史附件只保留省略提示（原型精修轮次下视觉模型会附带近期最多 3 张去重参考图）。旧工具原始输出和私有推理不重发。
- **原生恢复 `native_resume`**　要求绑定指向成功的编写轮，并核对历史版本、工作区、项目指令、账号及覆盖项是否回退默认。只有 Codex 和 Antigravity 可跨过 **1 至 10 轮**恢复，通过 `peer_handoff` 补入期间已完成的可见问答、追加指令、审查意见、部分改动路径及附件元数据。
- **折叠重放 `replay_folded`**　用于 CLI 首次接手、绑定失效、间隔超限或编辑历史后重发。默认保留最近 4 轮原文，再往前 6 轮折叠长代码块与工具预览，更早内容使用本地滚动摘要。本地 CLI 仅在提交前明确报告原生会话不存在时才自动重放一次。
- **独立审查**　仅支持 Codex 与 Antigravity 互审。在独立临时目录以只读模式检查该轮请求、追加说明、回答、附件元数据和最多 48 KiB 的补丁，不注入 MCP，也不更新编写会话绑定。
- **分叉**　仅在本地最新位置且绑定有效时，尝试用 Codex 或 Antigravity 克隆原生会话（Claude Code 等走历史重放）。更早分叉点和 SSH 分叉使用所选范围历史，隔离工作树从对应快照恢复文件。

实现入口见[会话选择](crates/ollie-engine/src/session_manager.rs)、[历史折叠](crates/ollie-core/src/context.rs)、[独立审查](crates/ollie-engine/src/collaboration.rs)、[会话分叉](crates/ollie-engine/src/fork.rs)和[交接回归测试](crates/ollie-engine/src/collaboration_tests.rs)。

## 本地存储

会话正文、轨迹、原型、元数据和搜索索引保存在桌面端的 SQLite 数据库中。附件原件保存在文件系统，代码快照保存在项目 Git 仓库。即使 CLI 进程退出，也可以随时查看历史。

排查日志时，可在会话右上角「…」菜单或侧栏右键菜单选「复制会话 ID」获取完整 `thread_id`，点击回复标题旁的轮次按钮（如 `#4`）复制完整 `turn_id`。

### 数据放在哪里

[数据根目录](crates/ollie-core/src/paths.rs)在 macOS 默认为 `~/.ollie`，Windows 默认为 `%LOCALAPPDATA%\Ollie`，可通过 `OLLIE_HOME` 覆盖。

```text
<OLLIE_HOME>/
├── state/
│   ├── ollie.db                          SQLite 数据库（WAL）
│   ├── blobs/<前两位>/<SHA-256>.<ext>     按内容哈希存放的暂存附件
│   ├── window-state.json                 主窗口尺寸与位置状态
│   ├── remote_host_identity.json         桌面端远程控制 Noise IK 静态私钥（0600）
│   ├── chatgpt.bin / chatgpt.lock        加密的 ChatGPT 账户令牌与刷新锁
├── chats/<thread_id>/                    无项目直聊的独立工作目录
├── worktrees/<project_slug>/<short_id>/  本地隔离 Git 工作树
├── accounts/<agent_id>/<slug>/           CLI 隔离账号目录（BYOS）
├── browser/
│   ├── profile/                          托管浏览器的持久配置
│   ├── chrome-extension/                 可在 Chrome 中加载的本地扩展
│   ├── native-messaging/                 Native Messaging 主机清单
│   ├── endpoint.json / extension-bridge.json  运行时连接描述
│   └── screenshots/                      浏览器截图
├── computer/screenshots/                 桌面操控截图
├── recovered/
│   ├── <thread_id>/                      删除非空单聊时移出的文件
│   └── patches/                          手动导出的 Git 补丁
├── logs/                                 日志目录
└── agent.toml                            独立运行 ollie-agent CLI 时的默认配置
```

- **Git 快照**　普通编写轮的前后快照对应 `refs/ollie/threads/<id>/turns/<seq>/{pre,post}`，数据库只记录引用名。[快照引擎](crates/ollie-workspace/src/snapshot.rs)使用独立索引，保留用户 HEAD 和暂存区。重编辑替换轮使用 `…/edits/<turn_id>/{pre,post}`，回滚/恢复实际改写文件前另存 `refs/ollie/rescue/<commit>`。
- **远端与移动端路径**　SSH 远端开发机使用 `~/.ollie/{remote/<ver>/,bin/ollie-agent,worktrees/}`；手机端 OllieMobile 在系统应用本地数据目录保存 `mobile_noise_identity.json` 与 `mobile_pinned_host.json`（权限 `0600`）。
- **凭证与敏感数据**　API Key 与 `chatgpt.bin` 解密密钥由 macOS 钥匙串或 Windows 凭据管理器保管。会话正文、记忆、技能和外部 MCP 配置以明文存储；附件、截图和浏览器配置可能含敏感信息，请勿直接分享整个数据目录。

### 会话和元数据如何关联

[`ollie-storage`](crates/ollie-storage/src/store.rs) 使用 SQLite WAL（独立只读连接 + 单写连接），当前[数据库迁移版本](crates/ollie-storage/src/schema.rs)为 **v19**。

| SQLite 表 | 保存的数据及关联方式 |
| --- | --- |
| `projects`、`threads` | 项目保存仓库根目录、默认配置、项目指令与可选 SSH 绑定；会话保存标题、当前 Agent/模型、工作树路径、`history_epoch`、桌面操控范围与累计用量（直聊 `project_id` 为空） |
| `turns` | 以 `turn_id` 标识轮次，同会话 `seq` 唯一；保存提问、追加指令、回答、推理文本、工具记录、计划、用量与 `trajectory_json` 轨迹数据、交接来源与快照引用；`review_of_seq` 指向被审查轮，`ssh_pending` 标记待核对远端执行 |
| `trajectory_metrics` | 物化的每轮轨迹汇总指标（耗时、调用数、子调用、模型步数、错误数、Token），由触发器维护，支撑轨迹分页统计免解析历史 JSON |
| `prototype_revisions`、`prototype_blobs` | 不可变交互原型版本、`restored_from` 恢复来源与按 SHA-256 去重的 HTML 内容块；支持重命名、删除并回收孤立块，标题同步写入 FTS5 搜索索引 |
| `session_bindings`、`context_checkpoints` | `(thread_id, agent_id)` 关联 CLI 原生会话绑定与覆盖标记；`context_checkpoints` 保存折叠重放所用滚动摘要 |
| `attachments`、`ollie_context` | `attachments` 记录暂存附件哈希与路径供发送前[校验](crates/ollie-storage/src/attachments.rs)；`ollie_context` 保存[个人偏好、本地项目记忆与技能静态副本](crates/ollie-storage/src/ollie_context.rs) |
| `settings`、`accounts`、`custom_agents` | `settings` 存储 `app_settings`、`llm_config_v1`、`remote_control_settings`；另两表记录 BYOS 账号元数据与自定义 CLI 配置 |
| `pending_messages`、`message_receipts`、`thread_queue_control` | 待发队列、防重回执（同一事务创建轮次并写入 `request_id → turn_id`），以及桌面与移动端共享的队列暂停/编辑锁与 `revision` 版本控制 |
| `remote_devices`、`remote_requests` | 已配对的手机设备公钥、作用域、能力、授权版本与吊销时间，以及移动端写 RPC 的幂等去重台账 |
| `approvals`、`questions` | 保存内置 Agent 与 CLI 的审批记录、提问与处理结果 |
| `search_documents`、`search_index` | FTS5 全文索引覆盖会话标题、提问、追加指令、回答与交互原型标题，排除私有推理、工具日志与原型源码 |

以 DeepSeek Flash 为例，`turns.model_id` 保存[组合键](crates/ollie-core/src/llm.rs) `["deepseek","<连接版本>","deepseek-flash"]`。若一轮三次请求输入分别为 1,000、1,500、2,400 token，`usage_json.inputTokens` 记录整轮累计的 **4,900**，`footprint_json.builtinContext.inputTokens` 记录末次请求的 **2,400**（输入框旁的上下文环使用后一个值）。

### 用 SQL 查看四轮交接

以只读方式打开 `state/ollie.db`，把示例 ID 替换为目标 `thread_id`：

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

第 4 轮完成后，Codex 绑定从第 2 轮前移至第 4 轮。

### 重启后会发生什么

- [普通草稿](src/ipc/drafts.ts)文字和[项目命令与具名测试](src/workbench/projectChecks.ts)保存在 WebView 的 `localStorage`；未入队的附件选择与运行日志仅在本次启动期间保留。
- [待发队列](crates/ollie-storage/src/queue.rs)从 SQLite 恢复后默认暂停，需核对接收方、模型、授权和工作区后再继续；处于不确定状态的引导项不会自动重发。
- [启动恢复](crates/ollie-storage/src/history.rs)将未完成的本地轮次标为取消，未确认的 SSH 轮次标为失败并保留待核对状态；未决审批过期，待答问题取消。

## 开发与测试

### 从源码启动

准备 [Rust stable](rust-toolchain.toml)、Node.js 22、pnpm 10 和 Git。macOS 需要 Xcode Command Line Tools，Windows 11 需要 Visual Studio C++ Build Tools 和 WebView2。

```bash
pnpm install --frozen-lockfile
pnpm tauri:dev
```

[桌面开发命令](src-tauri/tauri.conf.json)会自动启动 Vite，使用原生 IPC、系统凭据库和实际文件系统。只调试界面时，可单独运行 `pnpm dev` 打开 `http://localhost:1420`（使用[模拟数据](src/ipc/preview.ts)，请勿输入真实密钥）。两者共用同一[固定端口](vite.config.ts)，切换前先停止已运行的开发服务器。

### 代码导航

| 要查看或修改的功能 | 入口 |
| --- | --- |
| 桌面界面、轨迹、原型画布与工作台 | [React 入口](src/App.tsx)、[页面](src/panes/)、[轨迹视图](src/panes/trajectory/)、[原型画布](src/prototypes/)、[组件](src/components/)、[工作台](src/workbench/)、[全局任务](src/tasks/)、[中英文文案](src/i18n/) |
| 移动端远程控制（OllieMobile） | [移动壳](src-mobile/src/lib.rs)、[移动 UI](src/mobile/)、[控制协议](crates/ollie-control-protocol/src/)、[桌面控制服务](crates/ollie-control/src/)、[RPC 分发](crates/ollie-engine/src/remote_control.rs) |
| IPC 契约生成、校验与模块化 Store | [Rust 绑定生成](src-tauri/src/bindings.rs)、[契约脚本](scripts/generate-ipc.mjs)、[命令与校验](src/ipc/)、[状态 Store](src/ipc/store/) ↔ [Tauri 命令](src-tauri/src/commands/)、[事件桥接](src-tauri/src/engine.rs) |
| 领域模型、执行引擎与内置 Agent | [ollie-core](crates/ollie-core/src/) 定义类型、工具名、原型与折叠策略；[ollie-engine](crates/ollie-engine/src/) 处理轮次、移动会话、审批、调度、原型 MCP 桥与[内置 Agent](#ollie-agent-架构) |
| 共享工作区工具、CLI 与远端 SSH | [ollie-agent](crates/ollie-agent/src/) 提供共享工作区/MCP 工具与独立 CLI；[ollie-agents](crates/ollie-agents/src/) 适配多 CLI；[ollie-remote](crates/ollie-remote/src/) 实现 SSH 协议 v4 与 Linux 助手 |
| 历史、队列、工作树与快照 | [ollie-storage](crates/ollie-storage/src/) 管理 SQLite v19 与附件；[ollie-workspace](crates/ollie-workspace/src/) 负责 Git、差异、恢复和合并 |
| MCP、浏览器与桌面操控 | [ollie-mcp](crates/ollie-mcp/src/) 注册 3 套内置 MCP（35 工具）；[ollie-browser](crates/ollie-browser/src/) 与 [Chrome 扩展](extensions/ollie-chrome/)；[ollie-computer](crates/ollie-computer/src/) |

修改任意 Tauri 命令签名或共享 Rust DTO 后，运行 `pnpm run generate:ipc` 重新生成 `src/ipc/generated.ts`、`command-manifest.json`、`fixtures.json` 与 `contract-schema.json`，并用 `pnpm run check:ipc` 校验无漂移。详见 [IPC 命令与事件](docs/ipc-contract.md)。

### 本地检查

前端与扩展使用 Node.js 内置测试运行器，Rust 的模型与 CLI 回归使用本地模拟替身。

```bash
# IPC 契约漂移、桌面前端与 Chrome 扩展
pnpm run check:ipc
pnpm run typecheck
pnpm run typecheck:extension
pnpm run test:frontend
pnpm run test:extension

# 原型画布离线浏览器校验（需本机 Chromium）
pnpm run test:prototypes:browser

# 内置 Agent 与跨 Agent 协作的模拟测试
cargo test --locked -p ollie-engine --lib -- llm:: collaboration_tests::

# 本地模拟 CLI 协议、MCP 注入、原生分叉与附件
cargo test --locked -p ollie-agents --test protocol_regression --test mcp_injection --test native_fork --test attachments

# 数据库迁移、队列、工作树、MCP 与远程控制协议
cargo test --locked -p ollie-storage --lib
cargo test --locked -p ollie-workspace --test workspace_engine
cargo test --locked -p ollie-mcp --test stdio_subprocess subprocess_initialize_lists_17_tools_and_enforces_plan_mode
cargo test --locked -p ollie-agent -p ollie-control-protocol -p ollie-control

# 全量检查（含 check:ipc、类型检查、前端/扩展测试与构建、Rust clippy -D warnings 与全工作区测试）
pnpm run check
```

[SSH 集成测试](scripts/check-ssh.py)可在 macOS 或 Linux x86_64 上用 `uv run scripts/check-ssh.py` 单独运行，通过回环 SSH、临时密钥、隔离 Git 仓库和模拟 CLI 验证远端工作流。

按 [AGENTS.md](AGENTS.md) 约定，涉及凭证的模拟测试放在 `crates/ollie-engine/src/` 的测试模块中以复用内存凭据库；`tests/` 下的独立集成测试链接未启用 `cfg(test)` 的引擎库，直接使用桌面引擎可能访问系统钥匙串。

只有用户明确要求实测时，才对指定服务运行[内置模型实测](docs/builtin-agent-plan.md#真实服务复验)或[真实 CLI 测试](crates/ollie-engine/src/live_tests.rs)。[CLI 协议复验](scripts/check-cli.py)和[离线 Codex 测试](crates/ollie-remote/tests/offline_codex.py)也会启动真实 CLI。模拟测试失败时不要自动切换到真实服务。

### 构建与发布

- **桌面端**　`pnpm run build` 将桌面与移动前端双入口构建到 `dist/`；`pnpm tauri:build` 自动执行前端构建，安装包位于 `target/release/bundle/`。
- **Cua Driver**　`pnpm tauri:dev`、`pnpm tauri:build` 和 `pnpm tauri bundle` 通过[构建脚本](scripts/cua-driver.mjs)按目标平台准备 Cua Driver `0.89.0`（缓存于 `target/cua-driver/` 并校验 SHA-256）。直接运行 `pnpm exec tauri` 会跳过此步骤。
- **Chrome 扩展**　`pnpm run build:extension` 在 `dist/` 生成 ZIP 和 CRX3。未设置 `CHROME_EXTENSION_PEM` 时，[打包脚本](scripts/build-chrome-extension.mjs)使用临时签名密钥。
- **Linux 远端助手嵌入**　正式桌面包会嵌入静态编译的 Linux x86_64 `ollie-agent`。自行构建时，编译前将 `OLLIE_BUNDLE_LINUX_X64_AGENT`（兼容旧名 `OLLIE_BUNDLE_LINUX_HELPER`）指向助手绝对路径；运行时也可用 `OLLIE_LINUX_X64_AGENT`（兼容 `OLLIE_LINUX_HELPER`）指定。交叉编译命令见 [SSH 开发与验证](docs/remote-ssh.md#开发与验证)。
- **移动端（OllieMobile）**　使用 `tauri ios init` + [iOS 准备脚本](scripts/prepare-mobile-ios.mjs)（注入原生 AVFoundation 扫码与权限）构建 `.ipa`，使用 `tauri android init` + [Android 准备脚本](scripts/prepare-mobile-android.mjs) 构建 `.apk`。

#### macOS 本地签名与安装

`pnpm tauri:build`、`pnpm tauri build` 和 `pnpm tauri bundle` 在生成磁盘映像前自动签名，默认从钥匙串选择唯一有效的 `Apple Development` 或 `Ollie Local Signing` 身份。可用 `security find-identity -v -p codesigning` 查看证书并通过 `OLLIE_SIGNING_IDENTITY` 指定指纹（显式传入的 `APPLE_SIGNING_IDENTITY` 或 `APPLE_CERTIFICATE` 仍由 Tauri 处理）。

```bash
# 构建并安装到 /Applications/Ollie.app，更新前请先完全退出 Ollie
pnpm tauri:install:mac

# 如果已用 pnpm tauri:build 打包，可直接校验并安装现有应用
pnpm tauri:install:mac --skip-build
```

从临时签名切换后，首次启动安装版可能需要重新授予屏幕录制和辅助功能权限，授权后按 `⌘Q` 退出重开。后续更新保持同一签名身份即可保留系统授权。

#### 发布工作流

- [Release Desktop](.github/workflows/release-desktop.yml) 与 [Release Mobile](.github/workflows/release-mobile.yml) 均校验 `v<version>` 标签与 [package.json](package.json)、[Cargo.toml](Cargo.toml)、[桌面 Tauri 配置](src-tauri/tauri.conf.json)、[移动 Tauri 配置](src-mobile/tauri.conf.json)、[扩展清单](extensions/ollie-chrome/manifest.json) 五处版本一致，分别构建并发布 macOS/Windows 安装包 + Chrome 扩展 + `SHA256SUMS.txt`，以及 iOS IPA / Android APK + `SHA256SUMS-mobile.txt`。
- 扩展也可通过[独立工作流](.github/workflows/chrome-extension.yml)验证与打包。更多资料见[架构设计](docs/architecture.md)、[持续集成配置](.github/workflows/ci.yml)和[性能测试](docs/performance.md)。

## License

MIT
