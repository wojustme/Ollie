# Ollie 远端 SSH 项目

在桌面端打开一台 Linux 开发机上已有的 Git 仓库。智能体 CLI 和 Git 都在开发机上运行。Ollie 在本机保存会话历史、审批与搜索索引。执行位置绑定项目，可以同时使用本机项目和不同开发机上的项目。

## 首次使用

1. 本机需要带 `KnownHostsCommand` 的 OpenSSH 8.5 或更新版本。可使用公钥或已配置的 Kerberos（GSSAPI）认证。带口令的密钥请先加载到本机 `ssh-agent`。使用 Kerberos 时，请先在本机登录并确保该目标的 SSH 配置已启用 GSSAPI。Ollie 禁用凭据委派，不把本机票据转交给远端。可以使用 `~/.ssh/config` 中的别名。只从可信来源配置本机 SSH。
2. 目标机需要 **Linux x86_64**、可写且允许运行程序的用户主目录、常用 shell 和 GNU 工具（含 `sha256sum`）以及 Git。**无需预装任何第三方智能体 CLI**：Ollie 会在连接时自动打包部署与桌面端版本一致的自带 `ollie-agent`（也可同时发现并使用远端已安装的 `codex`、`claude`、`agy` 或 `dsh`）。若使用 Codex，需支持 `app-server` 并通过 `codex login status`。仓库至少需要一次提交，账号需要能创建 Git 工作树和快照。
3. 选择「新建项目 → 远端 SSH」，也可以从命令面板选择「连接 SSH 主机…」。选取别名或手动填写主机、用户名、端口。留空用户名和端口时沿用 OpenSSH 配置。列表只显示主配置文件中的明确别名，其他别名可手动输入。
4. 如果出现「确认主机身份」，请从管理员或主机控制台独立核对完整指纹，再选择「信任并连接」。OpenSSH 将信任记录写入 `known_hosts`。如果已绑定的账号、地址、端口或密钥发生变化，连接会被阻止。
5. 如提示「安装远端 `ollie-agent`」，选择「安装并继续」后，桌面端会经 SSH 上传并校验统一静态二进制，安装到 `~/.ollie/remote/<版本>/ollie-agent`（同目录硬链接 `ollie-remote` 并在 `~/.ollie/bin/ollie-agent` 维护仅向高版本推进的软链），并自动保留最近 3 个历史版本目录。无需管理员权限。已有信任项目重连时若检测到桌面端升级导致版本或 SHA-256 摘要不一致，会自动静默同步至当前版本并弹出提示。Ollie 不代装 Git 或第三方 CLI。
6. 浏览远端目录或输入仓库根目录的绝对路径，选择「打开项目」。首次发送时为此会话创建独立的 Git 工作树。顶栏 SSH 按钮可查看实际目标、复制工作树路径、断开或重连。

下面以 Codex 为例检查和 Ollie 一样的非交互环境。请将 `dev-box` 换为自己的别名，也可将 Codex 检查替换为其他智能体的版本检查。

```sh
ssh -T -o BatchMode=yes dev-box 'uname -sm && git --version && codex --version && codex login status'
```

如果只有交互终端能找到 Codex，请让非交互 SSH 命令也能访问它。避免登录脚本向非交互会话的标准输出打印欢迎语。远端助手使用标准输入输出传输协议。

## 开发机不能直接访问模型服务时

在选择仓库时打开「远端 Codex 使用本机代理」。已有项目可以从顶栏 SSH 菜单进入「项目设置」。设置按项目保存，默认关闭，从下一轮对话生效。同一台远端机器上的项目可以分别选择网络。

- **Ollie 内置代理** 适合本机可以直接访问模型服务的情况。无需填写端口，也无需在开发机配置代理或修改 shell 启动文件。
- **本机 HTTP 代理** 适合本机需要额外代理软件的情况。填写软件在 `127.0.0.1` 上监听的 HTTP CONNECT 端口，范围为 1 到 65535。仅支持无需额外认证的 HTTP CONNECT 上游。纯 SOCKS 端口不可用。连接上游失败时不会自动改用直连。

任务开始时，Ollie 启动带临时认证的本机代理，通过 `ssh -R 127.0.0.1:0:127.0.0.1:<本机临时端口>` 让远端系统分配回环端口。助手仅为本轮 Codex 进程设置代理环境变量，子进程可能继承这些设置。Ollie 自身的 Git 操作和其他 SSH 会话沿用原网络。任务结束或连接关闭时释放隧道。代理只接受 [允许列表](../crates/ollie-engine/src/codex_proxy.rs) 中 OpenAI 和 ChatGPT 服务的 HTTPS CONNECT 请求。TLS 会话由远端 Codex 与服务端建立。仍需远端账号已登录。

若 SSH 可以连接但发消息时提示反向转发失败，请确认服务器允许远程 TCP 转发、保留回环绑定，且助手可读取 Linux 的 `/proc/net/tcp` 和存在的 `tcp6`。若主机别名已有其他端口转发规则，请使用单独的 SSH 别名。不要为代理开启公网监听。「已连接」只确认 SSH 和助手可用，首次发消息才会建立代理并连接模型。

## 对话、审批和变更

- 连接时除发现远端第三方 CLI 外，自带的 **`Ollie Agent` (`ollie-agent`)** 开箱即用：桌面端持有模型密钥并直连模型服务，远端 `ollie-agent` 在隔离工作树执行文件读写/搜索/Git/补丁修改/终端命令与项目勾选的远端 MCP（禁用本机浏览器与桌面操控）。`Ollie Agent` 在 SSH 下支持全部四档执行权限（受项目最高权限上限约束）以及最新一轮的 `BeforeTurn` 单轮撤销；第三方 CLI 在 SSH 下仍只允许「规划」或「请求批准」。
- 远端终端也可以直接运行 `~/.ollie/bin/ollie-agent`（交互式轻量 REPL 或 `ollie-agent -p "..."` 非交互执行），通过环境变量或 `~/.ollie/agent.toml` 配置任意兼容 OpenAI / Anthropic / Gemini 的接口与自定义 Base URL。
- Codex、Antigravity 和 DeepSeek 支持在运行中追加指令。收到 CLI 回执后才记录为已送达。Claude Code 和独立审查轮次不支持追加。
- Arena 可让同一开发机上的两个不同智能体在独立工作树并行运行。Codex 和 Antigravity 可相互审查，需要两者均可用。审查使用新的临时目录、规划权限和有限的回答与补丁上下文，不复用写入会话或注入项目 MCP。
- 打开「变更」查看本轮或累计改动。合并前会重新预览整个工作树相对于目标分支的结果，可按文件选择。存在冲突或预览已过期时需要先处理、刷新再提交。
- 分叉使用选定轮次对应的编写快照建立新的远端工作树，重新传递历史上下文。回滚会比对最近的编写快照，遇到其他工具的独立改动会停止。审查轮次沿用前一编写轮的代码状态。删除项目或会话时保留远端工作树、分支和快照。
- 本机 IDE 和文件浏览不会直接打开 Linux 上的路径。工作树在远端 `~/.ollie/worktrees/`，可从 SSH 菜单复制路径，自行通过终端操作。

## 附件和 MCP

在发送前核对项目显示的目标主机。只有本轮显式附加的文件会上传，每轮最多 8 个，单个不超过 8 MiB，总计不超过 12 MiB。桌面端验证已暂存的文件，助手逐个校验内容摘要和文件类型，在独立临时目录生成副本，正常结束或通道关闭后清理。图片、音频和其他格式的使用方式取决于 CLI 和模型能力。历史交接和审查只带附件元数据。智能体本身可能将附件及内容写入历史、工作树或工具输出。

在创建项目或编辑项目时展开「远端 MCP 工具」，逐条确认命令和参数。默认关闭。可选项来自已启用的外部 stdio MCP，命令名需能由开发机的 PATH 解析。请不要把令牌、密码或本机私有路径放在参数中。修改命令、参数或停用配置后需要重新确认。不会向开发机传输本机账号池、MCP 环境变量、内置浏览器和桌面操控连接。远端 CLI 自身的配置仍会生效。

提示词、所需上下文、回答与审批决定在桌面和开发机之间传输。助手在远端 `~/.ollie/remote/turns/<turnId>.json` 保存任务结果，供断线后核对。删除本机历史不会清除该记录或远端 CLI 的历史。

## 断开与恢复

「已连接」表示桌面端当前已验证该目标。每次操作各自建立 SSH 通道，无需在目标机开放额外端口或保持常驻服务。同一目标的项目共享连接状态。断开前请先停止运行中的任务。应用重启后需主动重连。

离线时可查看本机历史并继续编辑当前窗口中的草稿，发送、审批和远端 Diff 需要连接。断线会撤销旧通道的交互请求。助手在通道关闭或心跳超时后尝试取消智能体。取消未收到回执时，不能假定远端没有写入。

如果在分叉、回滚或合并时断线，请核对远端工作树和分支后再操作。Git 写操作不会自动重试。

重连时 Ollie 重新校验目标，按原任务 ID 查询未确认的结果。收到终态后更新原轮次和快照，绝不自动重发。如果结果仍在运行或无法确认，原会话会继续阻止写入。稍后重连再检查，必要时通过「变更」和远端工作树核实实际文件。若助手意外退出且回执已丢失，需在核实后使用新会话，旧会话保留历史。

## 开发与验证

发布工作流先生成 Linux x64 静态 `ollie-agent`，再用构建时环境变量 `OLLIE_BUNDLE_LINUX_X64_AGENT`（兼容 `OLLIE_BUNDLE_LINUX_HELPER`）将其嵌入 macOS 和 Windows 桌面程序。上传时校验 SHA-256 并运行 `--version --json` 自检（检测 `noexec` 挂载与版本协议一致性），每次启动均核对摘要与版本。未嵌入且未提供本地文件的开发版只能使用远端预装的同版本 `ollie-agent`，此时检查可执行性、版本号与协议版本（v4）。

在 macOS 开发机上，从仓库根目录构建后启动桌面应用。调试版会自动读取下列默认产物路径。使用其他路径时，在启动前将 `OLLIE_LINUX_X64_AGENT`（或 `OLLIE_LINUX_HELPER`）设为 Linux x64 可执行文件的绝对路径。

```sh
rustup target add x86_64-unknown-linux-musl
host=$(rustc -vV | awk '/^host: / {print $2}')
CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER="$(rustc --print sysroot)/lib/rustlib/$host/bin/rust-lld" \
  cargo build --locked --release --target x86_64-unknown-linux-musl -p ollie-remote --bin ollie-agent
pnpm tauri:dev
```

`pnpm dev` 使用浏览器模拟数据。验证真实连接请使用桌面应用。以下测试均不消耗在线模型额度。

```sh
cargo test --locked --workspace
pnpm run test:frontend
uv run scripts/check-ssh.py
# macOS 已安装 Codex CLI 时可额外运行
cargo build --locked -p ollie-remote --bin ollie-remote
python3 crates/ollie-remote/tests/offline_codex.py
```

[SSH 集成测试](../scripts/check-ssh.py) 使用系统 SSH、回环服务器、临时密钥和隔离 Git 仓库，以脚本模拟四种内置智能体，覆盖附件、MCP、自动互审、追加指令、审批、分叉、回滚和合并。Linux x64 流程覆盖上传安装，macOS 流程模拟目标平台并预置原生助手。[离线 Codex 测试](../crates/ollie-remote/tests/offline_codex.py) 使用真实 CLI 和本地模拟模型服务。两组测试分开验证传输和 CLI 协议。

## 实现索引

- [系统 SSH](../crates/ollie-engine/src/ssh_transport.rs) 负责指纹确认、每次连接的身份校验、环境筛选和安装。禁用密码登录、SSH agent 转发、X11 和本地命令。默认禁用端口转发，启用 Codex 代理时通过 `ssh -G` 检查只包含本轮所需的反向转发。
- [桌面端路由](../crates/ollie-engine/src/remote.rs) 管理连接、审批、心跳及重连核对。[SQLite v7](../crates/ollie-storage/src/schema.rs) 用 `projects.ssh_json` 保存目标，空值代表本机项目。`turns.ssh_pending` 在收到助手握手后、写出任务前置位，仅在获得明确结果后清除。
- [助手协议](../crates/ollie-remote/src/lib.rs) 使用协议 v3、每帧上限 16 MiB 的 NDJSON。旧版助手需要升级，版本号相同时仍会检查嵌入助手的内容摘要。路径、提示词和审批答复作为数据传递。[远端工作区](../crates/ollie-remote/src/workspace.rs) 负责仓库校验、隔离工作树、快照和 Diff。[执行器](../crates/ollie-remote/src/turns.rs) 用独占标记防止同一任务重复执行。

## 可选的在线实机测试

[SSH 实机测试](../crates/ollie-engine/src/ssh_live.rs) 使用真实的远端 Codex 账号和模型额度。请准备已核对主机密钥的别名和专用测试仓库，先创建一个空提交。测试会在远端新工作树中申请单次执行 `echo OLLIE_SSH_OK > ollie-ssh-check.txt`，仅允许符合预期的命令和工作目录。它会保留工作树，方便核对单轮快照和重连后的补丁。

```sh
cargo build --locked -p ollie-engine --example ssh-auth
OLLIE_LIVE_TEST=1 \
OLLIE_SSH_LIVE_HOST=dev-box \
OLLIE_SSH_LIVE_REPO=/home/dev/ollie_ssh_project \
OLLIE_SSH_LIVE_INSTALL=1 \
OLLIE_SSH_AUTH_BIN="$PWD/target/debug/examples/ssh-auth" \
OLLIE_LINUX_HELPER="$PWD/target/x86_64-unknown-linux-musl/release/ollie-remote" \
cargo test --locked -p ollie-engine --lib live_ssh_codex_approval_and_diff -- --ignored --nocapture
```

`OLLIE_SSH_LIVE_INSTALL=1` 允许上传匹配版本的助手。用户名可通过 `OLLIE_SSH_LIVE_USER` 指定。默认使用临时本机数据库，也可将 `OLLIE_SSH_LIVE_HOME` 指向全新的测试目录。需要反向转发时，加上 `OLLIE_SSH_LIVE_PROXY=builtin` 使用内置代理，或将该变量设为本机 HTTP CONNECT 端口号。省略时使用远端自身网络。
