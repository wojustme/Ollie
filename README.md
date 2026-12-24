# Ollie

**高性能纯 Rust 原生多智能体编程桌面客户端（macOS & Windows 11）**  
**High-Performance Native Multi-Agent Coding Desktop Client for macOS & Windows 11**

Ollie Desktop v1.0 采用 **Tauri v2 + 纯 Rust 内置引擎 + 轻量 React 19 / Vite 前端** 从零构建。每个平台编译为单一原生二进制应用——**零内置运行时开销、零本地监听服务**，直接通过 Tauri 进程内 IPC 驱动嵌入式 SQLite、Git Worktree 隔离、零拷贝隐藏引用快照与多 CLI 编程智能体运行时。

Built from scratch on **Tauri v2 + pure Rust in-process engine + React 19 / Vite**, Ollie ships as a single native binary per platform—**zero sidecar runtime, zero local server**—running embedded SQLite WAL/FTS5, Git worktree isolation, zero-copy hidden-ref snapshots, and an async Tokio multi-agent runtime directly inside the desktop host.

---

## 核心特性 / Key Features

- **纯 Rust 零 Sidecar 架构 / Pure-Rust Zero-Sidecar Architecture**  
  无独立后台进程、无外部运行环境依赖；前端通过 29 个强类型 Tauri IPC 命令与单一 `ollie://event` 事件通道直连内核，辅以 `useSyncExternalStore` 细粒度订阅与 `requestAnimationFrame` 60fps 流式合帧。
- **内置 5 大 CLI 编程智能体 + 自定义扩展 / 5 Built-in CLI Agents + Custom ACP/Stdio**  
  原生适配 **Codex** (`codex app-server` 热进程池)、**Claude Code** (`stream-json` 双向控制流)、**Traex** (`traex acp serve`)、**Antigravity** (`agy acp`)、**DeepSeek Harness** (`dsh --profile acp`)，并支持注册任意自定义 ACP v1 或 Stdio CLI 智能体；内置并行 **Agent Doctor**（<300ms 检测本地安装状态、版本与模型目录）。
- **Git Worktree 隔离与零拷贝隐藏引用快照 / Isolated Git Worktrees & Zero-Copy Hidden-Ref Snapshots**  
  支持按线程自动创建隔离分支与 Worktree（`ollie/<short_id>`）；每轮对话前后通过临时 `GIT_INDEX_FILE` 将完整工作区写入 `refs/ollie/threads/<id>/turns/<seq>/{pre,post}`，**绝不污染用户真实的 `.git/index`、暂存区或 `HEAD`**。内置每轮/实时 Diff 查看器、一键精准回滚（Revert）与分支合入（Land Worktree）。
- **双模上下文引擎 / Dual-Mode Context Engine**  
  同一智能体且历史未失效时自动走 **Native Resume**（零重放开销）；跨智能体切换、Fork 或 Revert 后自动编译 **Replay Folded** 三温区上下文（Cold 检查点摘要 + Warm 代码块规则折叠 + Hot 近期完整对话与受保护的 Steering 指令）。
- **四级安全执行模式与 Fail-Closed 审批 / 4-Tier Execution Modes & Fail-Closed Gates**  
  统一提供 `Plan` < `Supervised` < `Accept Edits` < `Auto` 四级权限，支持项目级上限锁定（`max_execution_mode`）；工具权限审批与 `QuestionGate` 提问均采用 Fail-Closed 阻塞机制，并支持运行中实时 Steering 纠偏。
- **BYOS 多账号池与系统钥匙串 / BYOS Multi-Account Pool & OS Keychain**  
  按智能体隔离账号配置目录（`CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`TRAE_HOME`、`GEMINI_CLI_HOME`、`DSH_HOME`），不覆盖系统 `HOME`/`USERPROFILE`；可选 API Key 托管于 macOS Keychain / Windows Credential Manager，支持优先级轮询与 HTTP 429 自动冷却切换。
- **原生桌面体验 / Native Desktop Experience**  
  嵌入式 SQLite WAL + FTS5 秒级全文检索（`Cmd/Ctrl+Shift+F`）、命令面板（`Cmd/Ctrl+K`）、Arena 双线程同屏对比、防休眠（Keep-Awake）、一键外部 IDE 打开与 Finder/Explorer 定位、暖羊皮纸浅色 / 深墨暗色主题，以及完整中英双语界面。

---

## 平台支持 / Supported Platforms

| 平台 / Platform | 架构 / Target | 安装包 / Installer |
| --- | --- | --- |
| **macOS 13.5+ (Apple Silicon)** | `aarch64-apple-darwin` | `Ollie_<version>_macos_aarch64.dmg` |
| **macOS 13.5+ (Intel)** | `x86_64-apple-darwin` | `Ollie_<version>_macos_x64.dmg` |
| **Windows 11 (x64)** | `x86_64-pc-windows-msvc` | `Ollie_<version>_windows_x64-setup.exe` |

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

# 运行全量检查（TypeScript 类型检查 + Vite 构建 + Rust 全工作区测试）/ Full local check
pnpm run check
```

Rust 侧完整静态检查与测试：

```bash
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

---

## 发布流程 / Release Process

Ollie 使用 GitHub Actions（[.github/workflows/release-desktop.yml](.github/workflows/release-desktop.yml)）自动构建并发布三平台原生安装包与 `SHA256SUMS.txt`：

1. 确保以下三个文件的版本号保持一致 / Ensure version numbers match across all three manifests:
   - [package.json](package.json) (`version`)
   - [Cargo.toml](Cargo.toml) (`[workspace.package].version`)
   - [src-tauri/tauri.conf.json](src-tauri/tauri.conf.json) (`version`)
2. 创建并推送对应标签 / Tag and push the release:
   ```bash
   git tag v1.0.0
   git push origin v1.0.0
   ```
3. `Release Desktop` 工作流会自动校验版本号一致性，并在原生 Runner 上并行产出：
   - `Ollie_<version>_macos_aarch64.dmg`（`macos-15`，支持 Apple 签名/公证 Secrets，未配置时自动使用 ad-hoc `-` 签名）
   - `Ollie_<version>_macos_x64.dmg`（`macos-15`，交叉编译 `x86_64-apple-darwin`）
   - `Ollie_<version>_windows_x64-setup.exe`（`windows-latest`，NSIS 安装包）
   - `SHA256SUMS.txt` 并自动发布至对应 GitHub Release。

---

## 文档 / Documentation

- [架构与性能设计文档 / Architecture Guide](docs/architecture.md)
- [Tauri v2 IPC 命令与事件契约 / IPC Contract](docs/ipc-contract.md)

## License

MIT
