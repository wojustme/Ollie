# Ollie Desktop v1.0 Architecture

Ollie Desktop v1.0 is a pure-Rust, native multi-agent coding desktop client built on **Tauri v2**, an embedded Rust workspace engine, and a lightweight **React 19 + TypeScript + Vite** frontend. It targets **macOS 13.5+ (Apple Silicon `arm64` & Intel `x86_64`)** and **Windows 11 (`x86_64`)** as a single self-contained native binary per platform.

There is **no local HTTP/WebSocket daemon**, **no bundled Node.js runtime**, and **no external server dependency** at runtime. All state management, Git worktree isolation, hidden-ref snapshotting, SQLite persistence, credential lookup, and CLI agent orchestration execute in-process inside the native Tauri host.

---

## 1. System Overview

```text
+-------------------------------------------------------------------------+
|                    React 19 + TypeScript + Vite UI                      |
|  useSyncExternalStore (granular selectors) + rAF turn_delta coalescer   |
|  Warm Parchment Light / Deep Ink Dark | LRU-cached Markdown | zh/en     |
+------------------------------------+------------------------------------+
                                     |
       Tauri v2 In-Process IPC:      |  invoke(...)  [29 typed commands]
       Zero HTTP / Zero Loopback WS  |  listen("ollie://event")
                                     v
+-------------------------------------------------------------------------+
|                    src-tauri (Native Desktop Host)                      |
|  Command Router | Platform Layer (Keychain, Keep-Awake, IDE, Tray)      |
+------+--------------------+-----------------------+---------------------+
       |                    |                       |
       v                    v                       v
+--------------+  +-------------------+  +--------------------------------+
|  ollie-core  |  |   ollie-storage   |  |        ollie-workspace         |
|  Domain DTOs |  | Bundled SQLite    |  | Cross-platform async Git       |
|  Exec Modes  |  | WAL + FTS5 Search |  | WorktreeEngine (ollie/<id>)    |
|  Dual-Mode   |  | SHA-256 Blob Dir  |  | Hidden-ref pre/post snapshots  |
|  Context Eng |  | parking_lot Mutex |  | Diff, Revert & Land Worktree   |
|  BYOS Policy |  +-------------------+  +--------------------------------+
|  OlliePaths  |
+--------------+
       ^
       |
+------+------------------------------------------------------------------+
|                        ollie-agents (Tokio Runtime)                     |
|  Declarative Manifests | Strict Env Allowlist | Parallel Doctor (<300ms)|
|  Codex app-server (Warm Pool) | Claude stream-json | ACP v1 (Traex,     |
|  Antigravity, DSH) | DSH Headless & Custom Stdio | Fail-Closed Gates    |
+-------------------------------------------------------------------------+
```

For the full list of 29 Tauri commands and the `ollie://event` contract, see [docs/ipc-contract.md](ipc-contract.md).

---

## 2. Pure-Rust In-Process Engine

Ollie's backend is organized into four focused workspace crates plus the `src-tauri` desktop host:

| Crate | Responsibility |
| --- | --- |
| `crates/ollie-core` | Canonical domain types & IPC DTOs, `OllieError`, unified 4-tier execution modes (`Plan < Supervised < AcceptEdits < Auto`) with project ceiling clamping, dual-mode context compiler (`NativeResume` vs `ReplayFolded`), BYOS account selection/cooldown helpers, and cross-platform `OlliePaths`. |
| `crates/ollie-storage` | Thread-safe `OllieStore` wrapping `parking_lot::Mutex<rusqlite::Connection>` (`rusqlite` with `bundled` + `modern_sqlite`), idempotent schema migrations, WAL pragmas, FTS5 `search_index` with safe query sanitization and LIKE fallback, and SHA-256 content-addressed attachment blob staging. |
| `crates/ollie-workspace` | Async Git runner (`tokio::process::Command`), `WorktreeEngine` for per-thread isolation and GC, and zero-copy hidden-ref snapshot/diff/revert/land engine. |
| `crates/ollie-agents` | Async Tokio agent runtime, built-in and custom manifests, strict environment sanitization with BYOS isolation, protocol runners, Fail-Closed `PermissionGate` / `QuestionGate`, activity watchdog, and parallel `run_doctor`. |
| `src-tauri` | Tauri v2 application shell, IPC command handlers, OS Keychain integration (`keyring`), Keep-Awake controller, external IDE & file-manager launchers, native dialogs, notifications, and system tray. |

### SQLite Performance Configuration (`ollie-storage`)

`ollie-storage` opens `state/ollie.db` with production desktop pragmas applied on startup:

- `PRAGMA journal_mode = WAL;`
- `PRAGMA synchronous = NORMAL;`
- `PRAGMA foreign_keys = ON;`
- `PRAGMA busy_timeout = 5000;`
- `PRAGMA temp_store = MEMORY;`
- `PRAGMA cache_size = -16000;` (~16 MiB page cache)

Full-text search runs against an embedded FTS5 virtual table (`search_index`) kept in sync transactionally on thread and turn writes. Queries containing punctuation (`-`, `:`, `/`, etc.) are sanitized before hitting FTS5 and gracefully fall back to `LIKE` matching when needed.

---

## 3. Zero-Copy Git Worktrees & Hidden-Ref Snapshots

`crates/ollie-workspace` isolates parallel agent runs and captures turn-level checkpoints without mutating the user's active Git index or working tree state.

### Cross-Platform Git Execution
- Every Git invocation executes `git` directly via `tokio::process::Command` with explicit argument vectors (zero shell interpolation).
- Sets `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `LC_ALL=C`, and `GIT_OPTIONAL_LOCKS=0` on read-only queries so background Git calls never hang or contend with interactive Git operations.
- On Windows (`#[cfg(windows)]`), applies `CREATE_NO_WINDOW` (`0x08000000`) so subprocesses never flash console windows.

### Thread Worktree Isolation (`WorktreeEngine`)
- **`IsolatedWorktree` (default for Git repos)**: Creates a dedicated branch `ollie/<short_id>` and worktree at `<ollie_home>/worktrees/<project_slug>/<short_id>`. Existing valid worktrees are reused idempotently; repositories with an unborn `HEAD` fall back cleanly to in-place execution.
- **`SharedInPlace`**: Runs directly in the project root (also used automatically for non-Git directories).
- **Cleanup & GC**: Removing a thread cleans up its worktree (`git worktree remove --force`, `git worktree prune`), deletes the temporary branch when safe, and purges thread snapshot refs. `gc_orphaned_worktrees` prunes stale directories.

### Hidden-Ref Snapshots, Diff, Revert & Land
- **Index-free snapshotting**: `capture_snapshot` creates a temporary `GIT_INDEX_FILE` inside a `tempfile::TempDir`, stages the full working tree (including untracked non-ignored files), writes a Git tree + commit object, and updates:
  ```text
  refs/ollie/threads/<thread_id>/turns/<seq>/pre
  refs/ollie/threads/<thread_id>/turns/<seq>/post
  ```
  The user's real `.git/index`, staged files, and `HEAD` are never touched.
- **Per-turn & live diffs**: `compute_diff` compares `pre..post` for any completed turn or `base..working_tree` for live edits, parsing structured file entries (`A`/`M`/`D`/`R`, additions/deletions, hunks) with byte and line caps (`MAX_FILE_PATCH_BYTES`, `MAX_FILE_PATCH_LINES`, `MAX_RAW_DIFF_BYTES`) so giant generated or minified files never stall the UI.
- **Exact Revert**: `revert_to_snapshot` restores the working tree to the exact tree recorded at a turn's `pre` snapshot—restoring deleted files and removing untracked files introduced afterward while leaving `.git` intact.
- **Worktree Landing**: `land_worktree` commits pending worktree edits and merges/fast-forwards into the project's target branch, returning the merged commit SHA and changed file count or reporting conflicts cleanly.

---

## 4. Dual-Mode Context Engine

`crates/ollie-core/src/context.rs` lets users stay fast when continuing with the same agent while seamlessly switching agents, forking threads, or reverting turns without losing context.

```text
Incoming Turn Request
        |
        +--> Same agent_id AND thread has native_session_id
        |    AND history_epoch unchanged?
        |         |
        |        YES --> ContextPlan::NativeResume { session_id }
        |                (Zero replay overhead; resumes CLI native session)
        |
        |         NO --> ContextPlan::ReplayFolded {
        |                  system_handoff, turns_included,
        |                  checkpoint_used, estimated_tokens
        |                }
```

When `ReplayFolded` is selected (after switching agents, forking, or reverting a turn which bumps `history_epoch`), Ollie compiles a deterministic 3-tier temperature handoff:

1. **Cold Tier (L1)**: Latest persisted `ContextCheckpoint` summary (if present) plus a compact digest of older turns.
2. **Warm Tier (L0)**: Zero-cost rule-based folding (`fold_fenced_code_blocks`) that collapses large fenced code blocks and verbose tool outputs into compact placeholders (`[code block omitted: N lines, lang]`) while preserving file paths, architectural decisions, and `TurnArtifactFootprint` (files read/modified, commands run, one-line summary).
3. **Hot Tier**: Verbatim recent turns (default last 4 turns) plus protected `steering_notes` that are never pruned.

---

## 5. Multi-Agent Runtime & Protocols

`crates/ollie-agents` manages 5 built-in CLI coding agents plus user-registered custom agents over a unified async Tokio runtime.

| Agent ID | Display Name | CLI Command | Protocol | BYOS Home Env Key |
| --- | --- | --- | --- | --- |
| `codex` | Codex | `codex app-server` | `codex-app-server` (JSON-RPC + `CodexWarmPool`) | `CODEX_HOME` |
| `claude` | Claude Code | `claude -p --output-format stream-json --verbose` | `claude-stream-json` (bidirectional NDJSON) | `CLAUDE_CONFIG_DIR` |
| `traex` | Traex | `traex acp serve` | `acp` (JSON-RPC 2.0 ACP v1, `traex` dialect) | `TRAE_HOME` |
| `antigravity` | Antigravity | `agy acp` | `acp` (JSON-RPC 2.0 ACP v1, `antigravity` dialect) | `GEMINI_CLI_HOME` |
| `dsh` | DeepSeek Harness | `dsh --profile acp` | `acp` (JSON-RPC 2.0 ACP v1, `dsh` dialect) / `dsh-headless` | `DSH_HOME` |
| *(custom)* | User-defined | Custom argv | `acp` or `generic-stdio` | Optional custom env |

### Key Runtime Guarantees
- **Warm Process Pools (`CodexWarmPool`, `ClaudeWarmPool`, `AcpWarmPool`)**: Reuses live CLI agent sessions keyed by `(account_id, env_hash)` with idle TTL cleanup and graceful shutdown on app exit.
- **Unified 4-Tier Execution Modes**: `Plan` < `Supervised` < `AcceptEdits` < `Auto`, clamped against each project's optional `max_execution_mode` ceiling and translated into each CLI's native permission/sandbox flags.
- **Fail-Closed Safety Gates**: Both `PermissionGate` (`can_use_tool`, `session/request_permission`, Codex approval requests) and `QuestionGate` (`AskUserQuestion`, `requestUserInput`) block agent execution until explicitly resolved in the UI, defaulting to denial on channel drop or cancellation.
- **Activity Watchdog**: A 15-minute idle watchdog automatically pauses while awaiting user approval or `QuestionGate` responses so human think-time never triggers false timeouts.
- **Strict Environment Allowlist**: Spawned agent processes receive only `BASE_ENV_ALLOWLIST` (OS essentials + proxy vars) plus agent-specific keys—stripping unrelated host secrets—while enriching `PATH` with standard macOS and Windows CLI install locations.
- **Parallel Agent Doctor**: `run_doctor` probes binary resolution and `--version` concurrently across all built-in and custom agents with a 3-second per-agent timeout, typically completing in under 300 ms.

---

## 6. BYOS Account Pool & Credential Isolation

Ollie supports Bring-Your-Own-Subscription (BYOS) multi-account management per agent:

- **Isolated Account Homes**: Each account gets a dedicated config directory at `<ollie_home>/accounts/<agent_id>/<account_id>`, injected solely through the agent's home variable (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `TRAE_HOME`, `GEMINI_CLI_HOME`, `DSH_HOME`)—never overriding `HOME` or `USERPROFILE`.
- **Native OS Keychain Secrets**: Optional API keys are stored via `keyring` in **macOS Keychain** (`apple-native`) or **Windows Credential Manager** (`windows-native`), never in plain-text SQLite rows.
- **Priority Rotation & 429 Cooldown**: `select_best_account` chooses the highest-priority (lowest priority number), least-recently-used enabled account not currently in cooldown. When an agent hits an HTTP 429 rate limit, the account enters an automatic cooldown window (default 5 minutes, configurable backoff) and the next eligible account takes over.
- **Isolated Login Terminal**: Users can launch a pre-configured login terminal scoped to a specific BYOS account directory directly from the Accounts modal.

---

## 7. Cross-Platform Layer (macOS & Windows 11)

| Capability | macOS 13.5+ (`aarch64` & `x86_64`) | Windows 11 (`x86_64-pc-windows-msvc`) |
| --- | --- | --- |
| WebView Engine | Native WebKit (`WKWebView`) | Microsoft Edge WebView2 (`embedBootstrapper`) |
| Secret Storage | macOS Keychain (`keyring` `apple-native`) | Windows Credential Manager (`keyring` `windows-native`) |
| Keep-Awake (`Auto`/`On`/`Off`) | Managed `caffeinate -i -d` subprocess | Win32 `SetThreadExecutionState` (`windows-sys`) |
| Isolated Login Terminal | `Terminal.app` (`osascript`) | Windows Terminal (`wt.exe`) / PowerShell (`-NoExit`) |
| Subprocess Console Suppression | Native POSIX pipes | `CREATE_NO_WINDOW` (`0x08000000`) on Git & CLI spawns |
| Executable Resolution | `which` + Homebrew / `~/.local/bin` / `~/.cargo/bin` | `which` (`.exe`/`.cmd`/`.bat`) + `%APPDATA%\npm` / `%LOCALAPPDATA%\Programs` |
| File Manager Reveal | Finder (`open -R`) | File Explorer (`explorer.exe /select,`) |
| Distribution Format | `.dmg` (`arm64` & `x64`, optional Apple notarization or ad-hoc `-`) | NSIS `-setup.exe` (`currentUser`) |

---

## 8. 60fps Frontend UI Architecture

The frontend (`src/`) is built for sustained high-throughput token streaming without UI jank:

- **Granular `useSyncExternalStore` Store (`src/ipc/store.ts`)**: Panes subscribe via `useStoreSelector` to only the slices they render, preventing sidebar, header, or inactive pane re-renders during streaming.
- **`requestAnimationFrame` Delta Coalescing**: Incoming `turn_delta` events from `ollie://event` are buffered in a `pendingDeltas` map and flushed at most once per animation frame (`<= 60 Hz`), coalescing bursty LLM token chunks into a single immutable turn update.
- **Memoized Markdown & Completed Turns**: `src/utils/markdown.ts` wraps `marked` with an LRU render cache and one-click code copy controls; completed turn items stay memoized while only the active streaming tail updates.
- **Bilingual & Dual-Theme Design System**: Ships with Warm Parchment & Ink light theme (`#f5f1e7` canvas), Deep Ink dark theme (`#161411` canvas), System theme sync, distinct 5-agent brand tokens, and complete `zh-CN` / `en-US` localization (`src/i18n/`).
- **Zero-Backend Preview Mode**: When `window.__TAURI_INTERNALS__` is absent (such as `pnpm dev` in a browser), `src/ipc/preview.ts` provides a realistic in-memory dataset and simulated streaming so every pane, modal, diff, and approval flow can be iterated on rapidly.

---

## 9. Repository & Runtime Directory Layout

### Repository Layout

```text
Ollie/
├── Cargo.toml                      # Root Rust workspace (release LTO + symbol strip)
├── package.json                    # Frontend scripts & Vite/Tauri CLI devDeps
├── vite.config.ts                  # Code-split Vite 6 build -> dist/
├── docs/
│   ├── architecture.md             # This document
│   └── ipc-contract.md             # Typed Tauri v2 command & event contract
├── .github/workflows/
│   ├── ci.yml                      # macOS arm64/x64 + Windows 11 CI matrix
│   └── release-desktop.yml         # 3-target native installer release pipeline
├── crates/
│   ├── ollie-core/                 # Domain types, context engine, BYOS, paths
│   ├── ollie-storage/              # Bundled SQLite WAL + FTS5 + blob store
│   ├── ollie-workspace/            # Cross-platform Git worktrees & hidden-ref snapshots
│   └── ollie-agents/               # Tokio agent runtime, protocols, warm pool, Doctor
├── src-tauri/                      # Tauri v2 native desktop host & platform layer
│   ├── tauri.conf.json             # App metadata, CSP, macOS/Windows bundle config
│   └── src/                        # Command handlers, platform modules, tray
└── src/                            # React 19 + TypeScript UI
    ├── ipc/                        # commands.ts, store.ts, types.ts, preview.ts
    ├── panes/                      # Sidebar, Header, Conversation, GitDiff, Approvals, Arena
    ├── components/                 # Composer, MarkdownView, ApprovalCard, QuestionCard, modals/
    ├── i18n/                       # zh-CN & en-US dictionaries
    └── utils/                      # Agent metadata & LRU-cached Markdown renderer
```

### Runtime Data Directory Layout

Ollie resolves its local data root via `OlliePaths::resolve()`:
- **Override**: `OLLIE_HOME` environment variable (if set and non-empty).
- **macOS**: `~/.ollie`
- **Windows 11**: `%LOCALAPPDATA%\Ollie` (falling back to local app data or `~/.ollie`)

```text
<OLLIE_HOME>/
├── config.toml                     # Optional local configuration overrides
├── state/
│   ├── ollie.db                    # Embedded SQLite WAL database + FTS5 search_index
│   └── blobs/                      # SHA-256 content-addressed staged attachments
├── worktrees/
│   └── <project_slug>/<short_id>/  # Isolated per-thread Git worktrees
├── accounts/
│   └── <agent_id>/<account_id>/    # Isolated BYOS CLI account config directories
└── logs/                           # Desktop host diagnostics logs
```
