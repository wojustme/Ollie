# Ollie Desktop v1.0 Architecture

Ollie targets macOS 13.5+ (Intel and Apple Silicon) and Windows 11 x64. The Tauri v2 host embeds a React 19 UI and runs the Rust engine in process. It invokes Git and locally installed CLI agents as subprocesses. The desktop UI requires no bundled Node.js runtime or HTTP server.

## 1. System Overview

```text
React UI → Tauri commands → HostBridge / ollie-engine
   ↑                               ├─ ollie-core       Domain, context and settings
   └──── ollie://event ────────────┤
                                   ├─ ollie-storage    SQLite (v18), prototypes and attachments
                                   ├─ ollie-remote     SSH protocol and Linux helper
                                   ├─ ollie-workspace  Git, snapshots and diffs
                                   ├─ ollie-mcp        Stdio MCP framework & tool suites
                                   ├─ ollie-browser    Pure-Rust CDP Browser-Use engine
                                   └─ ollie-agents     Adapters, pools, MCP injection & protocols
```

See the [IPC contract](ipc-contract.md) for command signatures and event ordering.

## 2. Pure-Rust In-Process Engine

Ollie's backend is organized into eight workspace crates plus the `src-tauri` desktop host:

| Crate | Responsibility |
| --- | --- |
| `crates/ollie-core` | Canonical domain types & IPC DTOs (including MCP/Browser-Use settings and project-less chats), `OllieError`, unified 4-tier execution modes (`Plan < Supervised < AcceptEdits < Auto`) with project ceiling clamping, dual-mode context compiler (`NativeResume` vs `ReplayFolded`), BYOS account selection/cooldown helpers, and cross-platform `OlliePaths`. |
| `crates/ollie-storage` | Thread-safe `OllieStore` wrapping `parking_lot::Mutex<rusqlite::Connection>` (`rusqlite` with `bundled` + `modern_sqlite`), idempotent schema migrations (v1–v18), WAL pragmas, FTS5 `search_index` with safe query sanitization, prototype title indexing and LIKE fallback, deduplicated immutable conversation prototype revisions (`prototype_blobs` + restore lineage), and SHA-256 content-addressed attachment blob staging. |
| `crates/ollie-remote` | Versioned SSH frames and the on-demand Linux helper for the four built-in CLIs, approvals, attachments and isolated Git operations. |
| `crates/ollie-workspace` | Async Git runner (`tokio::process::Command`), `WorktreeEngine` for per-thread isolation and GC, and hidden-ref snapshots, diffs, revert and land operations. |
| `crates/ollie-mcp` | Transport-agnostic MCP tool & suite traits (`McpTool`, `McpToolSuite`, `ToolRegistry`), fail-closed Plan-mode enforcement, newline-delimited JSON-RPC 2.0 stdio server (`2024-11-05` / `2025-03-26`), the 17-tool `BrowserToolSuite`, and the `ollie-mcp` CLI entrypoint. |
| `crates/ollie-browser` | Pure-Rust Chrome DevTools Protocol (CDP) Browser-Use engine with cross-platform Chromium discovery, zero-dependency async RFC 6455 WebSocket & HTTP/1.1 localhost client, multiplexed CDP RPC, managed persistent-profile launching or external `http`/`ws` CDP attachment, AXTree + DOM interactive snapshots with CAPTCHA/login-wall detection, and high-level browser automation actions. |
| `crates/ollie-agents` | Async Tokio agent runtime, built-in and custom manifests, strict environment sanitization with BYOS isolation, multi-CLI stdio MCP injection, protocol runners, Fail-Closed `PermissionGate` / `QuestionGate`, activity watchdog, and parallel `run_doctor`. |
| `crates/ollie-engine` | Headless turn orchestration, MCP/Browser-Use resolution, session bindings, scheduling, event batching, permission gates, account selection and platform helpers. Tests supply a mock `HostBridge`. |
| `src-tauri` | Command routing, self-hosted `mcp-stdio` subcommand dispatch, native dialogs, notifications, tray, host lifecycle and UI event delivery. |

### In-process Ollie agent

The local `ollie` execution path is independent of CLI installation and model probing. Legacy custom CLIs with that ID retain their identity. The settings catalog is stored under the separate SQLite key `llm_config_v1`. Each model API key entry in the OS credential store is scoped to the provider, exact URL, protocol and connection generation. Older Chat Completions entries retain the original credential identifier.

The engine exposes only `deepseek` and `chatgpt` as model providers. It preserves other saved connections and credentials but excludes them from model selection and dispatch. A default bound to an unavailable provider becomes unset. Existing threads and queued messages retain their original targets.

The [Rust model adapters](../crates/ollie-engine/src/llm/runner/) handle Chat Completions, Responses, Anthropic Messages and Google Generative AI. Probes and turns use the same payload builder, authentication and bounded SSE transport. The [catalogue reader](../crates/ollie-engine/src/llm/catalog.rs) uses the same credential policy and never follows redirects or server-supplied pagination URLs. Importing models is explicit.

Only the current message supplies user attachments. The host verifies staging receipts and content hashes, then runs the [document reader](../crates/ollie-engine/src/llm/documents.rs) on a blocking worker. It extracts text from PDF, Word, Excel and supported UTF-8 files directly from verified bytes. It bounds decompression and text size and labels names and contents as untrusted user data. The first context check includes the extracted text. Invalid documents fail before queue acknowledgement. The next turn replays visible history without reopening earlier attachments.

Vision models receive user images and can receive the latest eligible browser or computer screenshot as a transient observation on the next tool continuation. Each image reserves an estimated 2,048 tokens. Screenshots, native tool continuations, private reasoning blocks and signatures stay out of the transcript.

The engine resolves the selected target before preparing a turn. The [context builder](../crates/ollie-engine/src/llm/runner/context.rs) prepares the first payload on a blocking worker before the engine commits edits, acknowledges an outbox entry or creates a workspace. It reads visible exchanges newest first using a SQLite projection that excludes reasoning and raw tool results. It budgets by model capacity, reserves output and tool space, and recomputes the budget on each continuation. The recent suffix stays intact. Older exchanges may retain labelled head and tail excerpts in their original roles. The scan bounds retained text at 8 MiB plus a boundary excerpt and at most 4096 exchanges. Usage for the final request is recorded separately from the cumulative meter. A missing input meter produces a labelled estimate. The default format preserves the original user and assistant roles. It trims older complete exchanges to fit the model context, reserves output space and excludes superseded turns during edits. It never resumes a native CLI session. The runner emits standard deltas and tool events, then returns the partial or complete answer, usage and access records to the existing turn finalizer. Cancellation drops the HTTP operation. No partial response is retried automatically.

Project tools require a per-message grant and a local project. The runner checks the grant when declaring tools and before executing a batch. Legacy grants allow file listing and reading. Version 2 adds bounded literal search and read-only Git operations. A private Git view disables external filters and compares permitted blobs and pinned file reads.

Version 3 pins the recipient, model and execution mode. Outside Plan, it adds plan updates, file creation, exact text replacement, deletion and command execution. The [permission gate](../crates/ollie-engine/src/permissions.rs) prompts for changes and commands by default in Supervised mode. Accept Edits automatically permits creation and replacement. The gate rechecks the current thread mode and project ceiling before granting an action. File tools recheck the previewed source and directory before committing. Commands start in a validated directory with a timeout, bounded output and process cleanup. They run as the desktop user without an OS sandbox. See [access rules](permissions.md). Browser previews simulate execution in memory.

The [external tool catalog](../crates/ollie-engine/src/llm/runner/tools/external.rs) combines per-message `toolGrants` with model capabilities, local settings and the thread's control scope. For tool-capable models outside Plan mode (excluding legacy v1 read-only grants), Computer-Use is automatically exposed whenever enabled globally and unpaused for the thread; all other external groups remain per-message opt-in. It works in direct chats as well as local projects, independently of the project grant. Plan permits only the web group. Building the catalog starts no servers. The host rechecks the requested target and permissions before execution.

Project actions and external tools share the same [approval scopes](ipc-contract.md#approvals--questiongate). A single approval covers one invocation. A turn grant covers all pending and subsequent tool requests in the current turn. Full access switches the current thread to Auto immediately. Auto approves enabled tools across turns until the mode changes. All scopes preserve per-message selection for opt-in tools (`web`, `browser`, `mcp`, `parallel`) and project access.

- The [web client](../crates/ollie-engine/src/llm/runner/tools/web.rs) validates destinations, pins resolved public IPs, disables proxy inheritance and automatic redirects, and limits each request to 1 MiB and 20 seconds. It runs no page scripts. Public document fetches never trigger a search.
- Search starts with DuckDuckGo. The client checks the page for a human verification challenge even on HTTP 2xx and skips DuckDuckGo for the rest of that turn after a challenge. An optional fallback sends the same query once to the approved Brave Search API or Tavily endpoint on a challenge, rate limit, network or service failure, or unrecognized result page. A valid empty result ends the search. The fallback defaults to off. SQLite stores only the selected search provider and credential version. The API key stays in the OS credential store.
- Browser-Use and Computer-Use run through the in-process tool registry. Browser calls reuse an authorized Chrome connection or the configured browser manager. Computer calls use the desktop coordinator and its per-thread lease. The catalog excludes script evaluation, closing tabs or browsers, and batched desktop actions.
- Desktop sessions share the same driver selection across the built-in agent and local CLI bridges. Ollie retains window discovery, scope and denylist checks, the HUD, cancellation and the emergency stop. The [Cua adapter](../crates/ollie-mcp/src/suites/computer/cua/mod.rs) maps allowed tools to window observations and background actions over a private MCP connection per thread. macOS uses an embedded service with a private Unix socket. Windows uses direct stdio with the adjacent UIA helper. Scope changes, cancellation and turn completion invalidate the session. An ordinary refusal invalidates stale references and keeps the connection alive. Disconnects, malformed protocol frames and timeouts discard the transport. The native implementation remains available for compatibility and standalone MCP use.
- [Window recovery](../crates/ollie-mcp/src/suites/computer/cua/recovery.rs) runs under the original input lease. Only an explicitly refused single left pixel click with an occluded target is eligible. The adapter checks a fresh screenshot against the original and validates foreground identity and mouse takeover. macOS additionally checks that the Accessibility element at the pointer belongs to the target when an untitled Lark overlay covers the same bounds. A mismatch prevents dispatch. No uncertain input is replayed.
- The [stdio MCP client](../crates/ollie-engine/src/llm/runner/tools/mcp.rs) starts a fresh configured process for each approved request. It negotiates the protocol and checks the server's tool list in that session before dispatch. A catalog is limited to 16 pages and 512 tools. The client bounds the transport to 256 messages, 1 MiB per frame and 4 MiB in total. It forwards bounded text and structured results and releases the process group on completion, timeout or cancellation.

The [runner](../crates/ollie-engine/src/llm/runner.rs) allows up to 24 model requests and 48 tool calls per turn, with at most 8 calls per response. When space runs low, the context builder summarizes older groups of calls and results together. The runner reserves a tool-free final request to report progress on reaching a limit or after a declined action. Only a budget stop offers a continuation draft. Sending it is a new turn with fresh permissions.

#### DeepSeek API access

The settings page initially selects `deepseek` without changing a valid default model. The OpenAI format uses [Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/) with bearer authentication at `/chat/completions`. The [Anthropic format](https://api-docs.deepseek.com/guides/anthropic_api/) uses Messages with `x-api-key` at `/anthropic/v1/messages`. Both use the DeepSeek API key and the same [model catalogue](https://api-docs.deepseek.com/api/list-models/) at `GET /models` on `https://api.deepseek.com`. The connection test disables thinking and limits the reply to 16 tokens. For ordinary requests Ollie reserves up to 16,384 output tokens with thinking enabled and 4,096 with thinking disabled, always within a quarter of the configured window.

DeepSeek Chat Completions [requires the original reasoning fields](https://api-docs.deepseek.com/guides/thinking_mode/) for assistant messages when both thinking and tools are enabled. In this case Ollie quotes the visible transcript as context in the user message. The Anthropic format retains native message roles and replays the complete assistant content blocks during tool calls. In both formats, native reasoning fields stay in memory for the current tool loop only.

#### ChatGPT plan access

The [ChatGPT session manager](../crates/ollie-engine/src/llm/chatgpt/mod.rs) implements the [official sign-in flow](https://developers.openai.com/siwc/token-sharing-open-source/sign-in). Rust starts an OAuth flow with PKCE in the system browser, receives the callback on a temporary loopback port and validates the state, signed identity and nonce. When a retained ID token is available for reauthorization, a single-use loopback redirect delivers the hint to the OpenAI authorization endpoint and keeps it out of the browser launch arguments. Each profile binds an issued client ID to a verified subject. Only a grant with `chatgpt.tokens.use.direct` permits plan usage.

The [encrypted vault](../crates/ollie-engine/src/llm/chatgpt/vault.rs) keeps registrations and tokens in `chatgpt.bin`, with a separate AES-256-GCM key in the OS credential store. A file lock serializes renewal across app instances. SQLite holds the account picker metadata and active catalogue.

The `chatgpt` provider uses only [OpenAI's public endpoints](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) for `GET /v1/models` and `POST /v1/responses`. Each request carries the required history, `instructions`, `store: false` and `stream: true`. Authorized project functions share the `ollie_project` namespace. Switching profiles, reauthorizing or signing out of the active account interrupts its requests and invalidates previous delivery targets. Ordinary token renewal preserves the connection generation. Failures never redirect a turn to an API key or a CLI session. Local fixtures cover this path. Real plan usage is still unverified.

### Resource policy

| Mode | Concurrent turns | Idle CLIs retained across pools | Idle timeout | Streaming target |
| --- | ---: | ---: | ---: | ---: |
| Eco | 1 | 0 | Next sweep | 15 Hz |
| Balanced (default) | 2 | 1 | 120 s | 30 Hz |
| Performance | 4 | 2 | 600 s | 60 Hz |

On macOS, Balanced uses Eco limits on battery. A single maintenance task checks pools every 10 seconds. Excess turns queue in order. Each reservation covers preparation through cancellation and the final Git snapshot. Overlapping writes to the same canonical working directory are rejected. Each stream hop holds at most 128 events. CLI stdin holds 32 messages, stdout routes hold 256, and steering admits 16 queued and up to 16 outstanding requests per turn. Full control queues return explicit errors. Non-UI callers must drain the event receiver concurrently or drop it. Cancellation can stop forwarding to a stalled consumer while the adapter still collects the final result.

The first text delta is immediate. On losing window focus the engine batches text, reasoning and tool previews every 250 ms or 64 KiB of accumulated text and reasoning. Regaining focus wakes the flusher. Approvals, turn completion and the CLI's execution budget remain independent of window focus. A native macOS power-source check keeps scheduler and UI policy synchronized without persisting temporary battery limits.

### SQLite Performance Configuration (`ollie-storage`)

`ollie-storage` opens `state/ollie.db` with production desktop pragmas applied on startup:

- `PRAGMA journal_mode = WAL;`
- `PRAGMA synchronous = NORMAL;`
- `PRAGMA foreign_keys = ON;`
- `PRAGMA busy_timeout = 5000;`
- `PRAGMA temp_store = MEMORY;`
- `PRAGMA cache_size = -16000;` (~16 MiB page cache)

Full-text search stores each conversation title once and each turn's prompt, steering notes and answer together. SQLite triggers keep `search_documents` and its external-content FTS5 table `search_index` in sync within the source transaction. A stable integer key addresses each FTS row. Renaming a thread changes only its title document. Cascading deletes remove the affected documents when history is truncated. The FTS query and the escaped substring fallback both apply scope filters before limiting results.

Schema migrations run idempotently through **v18**.

- **v5 (`nullable_thread_project_id`)** rebuilds `threads` with a nullable `project_id` and validates foreign keys so standalone Direct Chats can coexist with project threads.
- **v6 (`session_binding_override_flags`)** adds `has_model_override`, `has_effort_override`, and `has_speed_override` columns to `session_bindings` to preserve explicit overrides when recording the effective model, effort and speed for a turn.
- **v7 (`ssh_project_and_pending_turn`)** adds nullable `projects.ssh_json` and a partial unique index limiting each thread to one unconfirmed `turns.ssh_pending` dispatch.
- **v8 (`thread_computer_scope`)** persists the desktop control scope for each conversation.
- **v9 (`unfinished_turns`)** indexes running and pending turns for startup recovery. Archiving changes visibility only. Startup closes stale local turns and gates in a transaction, preserving unconfirmed SSH dispatches for reconciliation.
- **v10 (`search_documents`)** rebuilds the search index once from the original conversations and installs the synchronization triggers. Quit older clients before migration. Their search commands expect the earlier FTS table layout.
- **v11 (`pending_messages`)** stores ordered, per-thread messages and their delivery context. A failed first submission can also be stored against a project draft or the standalone draft. The retry moves it into the new conversation in the thread creation transaction. Delivery receipts survive history truncation and are deleted with the conversation.
- **v14 (`turn_trajectory`)** stores chronological execution steps alongside each turn.
- **v15 (`trajectory_metrics`)** materializes small per-turn counters with transactional triggers, including migration backfill, fork and cascading history deletion. Paginated trajectory reads aggregate these counters without loading historical text. Only explicit exports load the full trajectory.
- **v16 (`interactive_prototypes`)** stores immutable, turn-bound HTML revisions outside Markdown. Publishing is conversation-scoped and compare-and-append; fork remaps owning turns transactionally and history deletion cascades. The frontend loads metadata separately and executes previews only in an opaque-origin sandbox served by a dedicated, non-IPC custom protocol with its own CSP.
- **v17 (`prototype_restore`)** adds nullable `restored_from` to `prototype_revisions` for immutable compare-and-append restores without rewriting history.
- **v18 (`prototype_blobs`)** normalizes prototype HTML into a SHA-256 deduplicated `prototype_blobs` table referenced by `prototype_revisions.blob_sha256` (backfilling existing inline HTML and pruning unreferenced blobs on delete/truncation), and extends `search_turns` + prototype triggers so distinct prototype titles are indexed in FTS5 `search_documents`. Built-in prototype tools (`list_prototypes`, `read_prototype` with line slices/search, `publish_prototype`, and `patch_prototype`) are attached on all tool-capable built-in turns with early streaming `ToolCallStarted` emission, deterministic-only permission gating (`is_prototype_only_turn`), cross-turn reference image retention (up to 3 images), and Git snapshot skipping on pure prototype turns. Cross-agent handoff surfaces published prototypes in `peer_summary` / `ReplayFolded` and materializes local references to `.ollie/prototypes/` (excluded via `.git/info/exclude`). The desktop UI pairs this with a right-side split canvas (`PrototypeCanvas`), Header `原型` toggle (`⌘⇧P`/`Ctrl+Shift+P`), Tablet viewport & persisted preferences, multi-element `MessageChannel` picking (up to 5) with parent climbing, one-click `修复预览` & generating banner, side-by-side & cross-prototype comparison, HTML line diff + Source copy, inline rename/delete, Direct Chat `选择项目实现` (`promote_prototype_to_project`), and Retina 2x scroll/`<canvas>`-aware PNG + title-slugged standalone HTML export. See [interactive prototypes](interactive-prototypes.md).

### Turn durability and shutdown

`OllieStore::start_turn` and `finish_turn` provide atomic lifecycle boundaries. Final results, trajectories, native session bindings, thread state and usage are committed together. Repeating a successful finish does not increment usage twice. A failed commit retains the executed result in the engine, blocks new operations on its thread and offers a storage-only retry; it never resends the model request.

Turn workers are tracked, including automatic reviews. Shutdown closes admissions, cancels work and waits for preparation leases and finalizers before retrying retained saves. The desktop intercepts `ExitRequested` and keeps the UI open if draining times out or persistence fails. The user can retry saving and then quit again. These safeguards do not make an unsaved in-memory result recoverable after forced process termination or power loss.

---

### Remote SSH execution

[Remote projects](remote-ssh.md) store an immutable SSH binding and a Linux repository path. The engine routes operations before local path resolution. It namespaces the workspace lock and native session binding by verified SSH identity. Projects can share a verified login. Each operation starts a system SSH subprocess with host verification and a one-shot Linux helper. The desktop retains history, search and approvals. The helper invokes Git and built-in agent CLIs on the remote host. Credentials stay on their respective hosts. Only explicitly selected external MCP command names and arguments may be sent. The engine compares each grant with current settings before preparing a turn.

Protocol v3 carries the selected snapshot versions for edits. It accepts a separate bounded frame for each staged attachment after the handshake. The helper checks each digest, verifies the ordered manifest and owns the temporary files for the lifetime of the CLI. Remote review uses a separate Plan session in a fresh temporary directory. The helper rejects steering and permission grants for reviews. For writers, acknowledged steering notes are persisted in stream order before the final receipt. Forks replay history in a new checkout. Revert and landing revalidate the Git state on the remote host.

Projects can opt into a fresh desktop CONNECT relay for each Codex turn. The engine checks the effective OpenSSH forwarding rules, requests a dynamically allocated remote loopback port and sends the port and one-time password over SSH stdin. The Linux helper verifies the listener before applying proxy variables to the Codex child. The relay permits selected OpenAI and ChatGPT hosts on port 443, either directly or through a configured local HTTP upstream. Dropping the turn stops the relay and its active tunnels. Proxy preferences are independent of the shared SSH identity.

The desktop waits for a stream handshake before recording dispatch, sends heartbeats during execution and relays interactive gates on that same channel. The remote helper reserves the turn ID exclusively and stores its final result. When the response is lost, reconnect queries the original ID. An unresolved turn blocks further writes to that thread. Deleting a thread leaves its remote worktree intact.

## 3. Git Worktrees & Hidden-Ref Snapshots

`crates/ollie-workspace` isolates parallel agent runs and captures turn-level checkpoints without mutating the user's active Git index or working tree state.

### Cross-Platform Git Execution
- Every Git invocation executes `git` directly via `tokio::process::Command` with explicit argument vectors (zero shell interpolation).
- Sets `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `LC_ALL=C`, and `GIT_OPTIONAL_LOCKS=0` on read-only queries so background Git calls never hang or contend with interactive Git operations.
- On Windows (`#[cfg(windows)]`), applies `CREATE_NO_WINDOW` (`0x08000000`) so subprocesses never flash console windows.

### Thread Worktree Isolation (`WorktreeEngine`)
- **`IsolatedWorktree` (default for Git repos)**: Creates a dedicated branch `ollie/<short_id>` and worktree at `<ollie_home>/worktrees/<project_slug>/<short_id>`. Existing valid worktrees are reused idempotently; repositories with an unborn `HEAD` fall back cleanly to in-place execution.
- **`SharedInPlace`**: Runs directly in the project root (also used automatically for non-Git directories).
- **Standalone Direct Chat (`project_id = None`)**: Runs in an isolated scratch workspace at `<ollie_home>/chats/<thread_id>` without creating Git worktrees or snapshot refs. Ollie Agent can use attachments and explicitly granted external tools here. Its project file and shell tools require a local project.
- **Cleanup and recovery**. The desktop previews each conversation and defaults to keeping local worktrees, branches and snapshot refs. A keep marker outside the checkout protects it from orphan cleanup. Explicit cleanup checks branch ownership, merge ancestry, Git locks, index flags, ignored files and working tree status. The project transaction checks the exact set of threads before cascading. Non-force Git cleanup follows the database commit and rechecks each checkout. Standalone chat files move to `<ollie_home>/recovered/<thread_id>` before deletion.


### Hidden-Ref Snapshots, Diff, Revert & Land
- **Private index**. `capture_snapshot` reuses a locked `ollie-snapshot.index` in the worktree's Git directory. Before staging the working tree, Ollie compares the paths matching Git ignore rules in the real and private indexes. If those paths differ or the cache is corrupt, Ollie rebuilds the private index and seeds it with the exact ignored entries tracked by Git. Snapshots capture the working copies of tracked files, including those under ignored directories, plus non-ignored untracked files. Ignored untracked files stay out of the snapshot. Ordinary turns use these refs.
  ```text
  refs/ollie/threads/<thread_id>/turns/<seq>/pre
  refs/ollie/threads/<thread_id>/turns/<seq>/post
  ```
  The user's real index, including partial staging and unresolved merge conflicts, and `HEAD` remain unchanged.
- **Re-editing**. A replacement keeps its visible sequence and writes new refs under `refs/ollie/threads/<thread_id>/turns/<seq>/edits/<turn_id>/{pre,post}`. Local and SSH operations resolve the pair recorded for the active turn. The engine builds replay context from earlier turns, then replaces the suffix, invalidates native sessions, updates search and inserts the new turn in one SQLite transaction. A failed or cancelled preparation leaves the old history and its refs intact.
- **Diff**. The UI fetches a count, summary and individual patches separately. A post snapshot can supply the count immediately after a turn. Byte and line caps bound patch payloads.
- **Revert**. Sequence 0 selects the first pre snapshot. Positive sequences select the corresponding post snapshot. Git workspaces require a matching ref. Linked worktrees also require a matching repository, branch and registration. Ollie saves current files under `refs/ollie/rescue/<commit>` and restores files through the private index before trimming history. An isolated fork pins its own pair of refs at the selected writing turn. Its worktree branches from the base commit and restores the post snapshot. A shared project keeps using its current files.
- **[Recovery preview](recovery.md)** binds the selected snapshot, current and latest trees, HEAD, history revision and pending messages to the confirmation. A transaction copies the conversation into an archived thread before truncation. Restoring a rescue snapshot changes files and preserves conversation history. For the latest local Ollie Agent turn, `before_turn` restores the pre-turn files without truncating history. It requires both snapshots and refuses to overwrite changes since the post-turn snapshot.
- **Worktree landing**. Ollie previews the entire worktree using a copy of the source index. Diverged branches use Git's `merge-tree --write-tree` to calculate the merged tree and report conflicts before any branch updates. The engine validates the preview and selected paths again at confirmation. A complete selection normally retains source history. Partial selections and overlapping staged edits use a separate commit built from the target and chosen paths, keeping the source branch and user index intact. The target advances by fast-forward or an expected-old-value ref update. [Named checks](landing-checks.md) can run against the same selected tree in a disposable Git repository. The result is scoped to the branch, preview revision, selection, check name and command. See the [IPC contract](ipc-contract.md#git-worktree--hidden-ref-snapshots).

---

## 4. Dual-Mode Context Engine

Schema v4–v6 stores a native cursor per thread and agent together with explicit override flags (`has_model_override`, `has_effort_override`, `has_speed_override`). Each cursor must match a completed writing turn, account, workspace, project instructions and history epoch. Effective model, reasoning effort, and inference speed are resolved by the engine/adapters, emitted live during streaming, and persisted on each turn alongside duration and token metrics. Clearing an override prevents stale CLI settings from being reused. Codex and Antigravity can resume across up to ten intervening peer turns. Only the missing visible requests, steering, replies and changed paths accompany that resume. A failed or interrupted writing turn invalidates the earlier cursor.

A definitive missing-session error before submission triggers one replay. Authentication and transport errors are surfaced to avoid duplicate prompts. Native Fork requires a cursor at the exact thread tip. The engine checks the child ID from Codex `thread/fork` or ACP `session/fork`. Historical forks copy the selected prefix and its search index in SQLite without loading the full conversation into memory.

Replay reads the most recent ten turns plus a rolling digest. Existing conversations with no binding also use this path on first send.

1. **Cold Tier (L1)**: Latest persisted `ContextCheckpoint` summary (if present) plus a compact digest of older turns.
2. **Warm Tier (L0)**: Rule-based folding (`fold_fenced_code_blocks`) that collapses large fenced code blocks and verbose tool outputs into compact placeholders (`[code block omitted: N lines, lang]`) while preserving file paths, architectural decisions, and `TurnArtifactFootprint` (files read/modified, commands run, one-line summary).
3. **Hot Tier**: Verbatim recent turns (default last 4 turns) plus protected `steering_notes` that are never pruned.

---

## 5. Multi-Agent Runtime & Protocols

`crates/ollie-agents` manages 4 built-in CLI coding agents plus user-registered custom agents over a unified async Tokio runtime.

| Agent ID | Display Name | CLI Command | Protocol | BYOS Home Env Key |
| --- | --- | --- | --- | --- |
| `codex` | Codex | `codex app-server` | `codex-app-server` (JSON-RPC + `CodexWarmPool`) | `CODEX_HOME` |
| `claude` | Claude Code | `claude -p --output-format stream-json --verbose` | `claude-stream-json` (bidirectional NDJSON) | `CLAUDE_CONFIG_DIR` |
| `antigravity` | Antigravity | `agy acp` | `acp` (JSON-RPC 2.0 ACP v1, `antigravity` dialect) | `GEMINI_CLI_HOME` |
| `dsh` | DeepSeek Harness | `dsh --profile acp` | `acp` (JSON-RPC 2.0 ACP v1, `dsh` dialect) / `dsh-headless` | `DSH_HOME` |
| *(custom)* | User-defined | Custom argv | `acp` or `generic-stdio` | Optional custom env |

### Built-in MCP, Browser-Use & External MCP Servers

Ollie bundles a pure-Rust stdio MCP framework (`crates/ollie-mcp`) and a pure-Rust CDP Browser-Use engine (`crates/ollie-browser`) alongside user-configured external stdio MCP Servers:

- **CLI Server Resolution**: `resolve_mcp_servers` in `ollie-engine` builds the effective server list per turn. When Browser-Use is enabled, it registers the reserved `ollie_browser` server using either the sibling `ollie-mcp` executable or the self-hosted `<app> mcp-stdio --suite browser` entrypoint with the turn's effective `execution_mode`, headless/headed preference, viewport size, and optional custom Chromium binary or `http`/`ws` CDP endpoint. Enabled external stdio MCP Servers are appended and deduplicated.
- **Multi-CLI Injection & Warm Pool Isolation**: `ollie-agents` injects resolved servers natively per protocol—Codex via `-c mcp_servers.<id>.*` TOML CLI overrides, Claude Code via `--mcp-config` JSON, and ACP agents via `mcpServers` in `session/new` and `session/load`. Warm process pools incorporate `compute_mcp_signature` into their pool keys so server or mode changes recycle CLI processes cleanly.
- **Browser-Use Engine (`ollie-browser`)**: Discovers local Chromium/Chrome/Edge/Brave binaries or attaches to a validated `http`/`ws` CDP endpoint, launches a managed browser backed by `<ollie_home>/browser/profile` and `endpoint.json`, captures combined AXTree + DOM interactive element snapshots with CAPTCHA/login-wall detection, and exposes 17 tools through `BrowserToolSuite`.
- **Plan-Mode & Review Defense-in-Depth**: Independent peer reviews receive an empty MCP list. Inside `ollie-mcp`, `ToolRegistry` fails closed in `Plan` mode, permitting only tools annotated with `readOnlyHint = true` and refusing mutating browser actions before execution.

### Connecting to an existing Chrome session

The desktop locates the default Chrome profile's `DevToolsActivePort` or the loopback debugging port 9222. On macOS it checks the conventional port first to avoid an unnecessary profile access prompt. Chrome's approval mode can return HTTP 404 for `/json/version`. Ollie requires a matching Chrome listener or Chrome profile metadata before trying the browser WebSocket in that case. The desktop waits up to 60 seconds for approval and verifies the connection with `Target.getTargets`.

An in-memory session temporarily overrides the saved browser settings for subsequent turns. Each execution mode has its own local MCP endpoint and session key. The desktop hosts the tool registry and shares the authorized CDP client. The `mcp-stdio --browser-bridge` child relays messages through a Unix socket inside a private directory or a local Windows named pipe. Each client maintains its own tab and element references. Agents start on the chosen tab and can explicitly switch to other tabs. Selecting another starting tab retires the old endpoints and changes the warm-process signature.

Chrome owns the remote debugging banner. On ordinary pages, the desktop also shows its name, process ID and activity in a non-interactive badge. One coordinator per approved connection follows the selected or most recently used tab and any parallel work. It draws in an isolated world in the main frame with a closed shadow root. The badge is excluded from tool snapshots and hidden for the duration of concurrent screenshot requests. The page can hide this UI, so it is not an authentication mechanism.

Disconnecting, disabling Browser-Use or exiting Ollie retires the local endpoints and releases CDP without sending `Browser.close` to the user's Chrome. The desktop revokes tool access immediately and attempts to remove the badge before closing the socket. If the connection drops, the page removes the badge after six seconds without a refresh or when a suspended page resumes. The existing managed-browser lifecycle is independent.

### Peer reviews and native attachments

The composer can request a single review of the next successful turn by the opposite CLI. Manual reviews can also reference a completed historical writing turn. A fresh process runs in a temporary directory under Plan policy. Codex uses an ephemeral read-only thread with approvals disabled. ACP must accept the configured Plan mode. The engine denies additional permission requests and releases review processes on completion. These controls do not provide an OS sandbox for third-party executables.

The review receives bounded task text, steering, answer and an optional patch from the source snapshot pair (48 KiB patch budget). Common credential filenames are excluded as a precaution. Text and other source files may still contain sensitive data. No prior conversation, raw attachments or tool logs are included. Without a snapshot pair the review is limited to the supplied response. The review is stored as its own turn, without changing the writer's native cursor, model or checkout.

Only one automatic review runs at once, within the normal concurrency budget. A waiting automatic review yields its slot to interactive work, with a turn after three waiting interactive admissions. The thread stays reserved between writing and review. Cancel, shutdown and disabled-reviewer checks stop a queued job before prompting.

Staged attachment receipts are verified against SQLite and the content hash. Codex uses `localImage` for image-capable models. ACP uses advertised image, audio and embedded resource support. UTF-8 text may be inlined up to 64 KiB per file and 128 KiB per turn. Unsupported inputs fall back to a local path with a warning. Binary payloads never enter the UI event stream.

### Key Runtime Guarantees
- **Warm Process Pools (`CodexWarmPool`, `ClaudeWarmPool`, `AcpWarmPool`)**: Process reuse is separate from the persisted session decision. The runtime trims excess idle processes across all three pools and shuts them down on exit.
- **Protocol controls**. Codex uses the server-issued turn ID. ACP negotiates session capabilities and waits for configuration responses. Both validate steering acknowledgements, wait for cancellation to settle, and reject unavailable approval options. A Codex `item/permissions/requestApproval` requires a separate decision even with a turn-wide tool grant. Local Auto mode approves valid requests automatically. The card exposes network access and up to 32 literal, absolute file paths. A grant echoes the requested profile with `scope: "turn"`. Plan, Review, cancellation, mismatched turn IDs, unsupported or overly broad profiles and unknown restrictions return an empty grant. See the [CLI compatibility matrix](cli-compatibility.md).
- **Unified 4-Tier Execution Modes**: `Plan` < `Supervised` < `AcceptEdits` < `Auto`, clamped against each project's optional `max_execution_mode` ceiling and translated into each CLI's native permission/sandbox flags.
- **Fail-closed safety gates**. When a tool needs approval, `PermissionGate` waits for the user. `QuestionGate` waits for replies to `AskUserQuestion` and `requestUserInput`. Both default to denial on channel drop or cancellation.
- **Activity Watchdog**: A 15-minute idle watchdog automatically pauses while awaiting user approval or `QuestionGate` responses so human think-time never triggers false timeouts.
- **Strict Environment Allowlist**: Spawned agent processes receive only `BASE_ENV_ALLOWLIST` (OS essentials + proxy vars) plus agent-specific keys—stripping unrelated host secrets—while enriching `PATH` with standard macOS and Windows CLI install locations.
- **Parallel Agent Doctor**: `run_doctor` probes binary resolution and `--version` concurrently across all built-in and custom agents with a 3-second per-agent timeout. Model discovery runs on demand in Eco and Balanced. After 800 ms in the foreground, Performance warms installed, enabled Codex and Antigravity catalogs serially using the same request deduplication and freshness checks as the picker.

---

## 6. BYOS Account Pool & Credential Isolation

Ollie supports Bring-Your-Own-Subscription (BYOS) multi-account management per agent:

- **Isolated Account Homes**: Each account gets a dedicated config directory at `<ollie_home>/accounts/<agent_id>/<account_id>`, injected solely through the agent's home variable (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GEMINI_CLI_HOME`, `DSH_HOME`)—never overriding `HOME` or `USERPROFILE`.
- **Native OS Keychain Secrets**: Optional API keys are stored via `keyring` in **macOS Keychain** (`apple-native`) or **Windows Credential Manager** (`windows-native`), never in plain-text SQLite rows.
- **Priority Rotation & 429 Cooldown**: `select_best_account` chooses the highest-priority (lowest priority number), least-recently-used enabled account not currently in cooldown. When an agent hits an HTTP 429 rate limit, the account enters an automatic cooldown window (default 5 minutes, configurable backoff) and the next eligible account takes over.
- **Isolated Login Terminal**: Users can launch a pre-configured login terminal scoped to a specific BYOS account directory directly from the Accounts modal.

---

## 7. Cross-Platform Layer (macOS & Windows 11)

| Capability | macOS 13.5+ (`aarch64` & `x86_64`) | Windows 11 (`x86_64-pc-windows-msvc`) |
| --- | --- | --- |
| WebView Engine | Native WebKit (`WKWebView`) | Microsoft Edge WebView2 (`embedBootstrapper`) |
| Secret Storage | macOS Keychain (`keyring` `apple-native`) | Windows Credential Manager (`keyring` `windows-native`) |
| Keep-Awake (`Auto`/`On`/`Off`) | Managed `caffeinate -i` subprocess | Win32 `SetThreadExecutionState` (`windows-sys`) |
| Isolated Login Terminal | `Terminal.app` (`osascript`) | Windows Terminal (`wt.exe`) / PowerShell (`-NoExit`) |
| Subprocess Console Suppression | Native POSIX pipes | `CREATE_NO_WINDOW` (`0x08000000`) on Git & CLI spawns |
| Executable Resolution | `which` + Homebrew / `~/.local/bin` / `~/.cargo/bin` | `which` (`.exe`/`.cmd`/`.bat`) + `%APPDATA%\npm` / `%LOCALAPPDATA%\Programs` |
| File Manager Reveal | Finder (`open -R`) | File Explorer (`explorer.exe /select,`) |
| Distribution Format | `.dmg` (`arm64` & `x64`, optional Apple notarization or ad-hoc `-`) | NSIS `-setup.exe` (`currentUser`) |

---

## 8. Frontend UI Architecture

Conversation and Arena views use virtualized lists with 40-turn pages and 12-turn reads around explicit jump targets. After three seconds out of focus the store drops inactive histories while preserving the active conversation, visible Arena threads, unfinished turns and drafts. Markdown rendering reuses completed blocks while the last block streams. The 2 MiB render cache is cleared on sustained focus loss. Collapsed code stays outside the DOM until opened. Copy reads the raw text and collapsing releases the DOM text.

The patch table reuses a fixed-height viewport plus 16 guard rows. Eco caches two additional patches and Balanced and Performance retain up to eight. Switching away from the window clears that cache. Only Performance preloads the next file after 300 ms of stable selection. A new summary, scope or thread creates a fresh loader.

- **Granular `useSyncExternalStore` Store (`src/ipc/store.ts`)**: Panes subscribe via `useStoreSelector` to only the slices they render, preventing sidebar, header, or inactive pane re-renders during streaming.
- **`requestAnimationFrame` Delta Coalescing**: Incoming `turn_delta` events from `ollie://event` are buffered in a `pendingDeltas` map and flushed at most once per animation frame (`<= 60 Hz`), coalescing bursty LLM token chunks into a single immutable turn update.
- **Memoized Markdown & Completed Turns**: `src/utils/markdown.ts` wraps `marked` with an LRU render cache and one-click code copy controls; completed turn items stay memoized while only the active streaming tail updates.
- **Live WYSIWYG Markdown Composer (`src/components/RichMarkdownInput.tsx`, `src/utils/composerMarkdown.ts`)**: Renders Markdown formatting (headings, lists, blockquotes, inline code, links, fenced blocks) live inside the composer while preserving canonical Markdown serialization, undo/redo caret paths, and staged attachments.
- **[Global tasks](tasks.md)**. While the overview is open, it combines scheduler, terminal and process metadata with the current approvals, questions and queues. Output stays in the owning view. A scheduler task ID identifies one stage of a conversation, so stopping a writer cannot accidentally stop its automatic review.
- **Lazy draft threads**. The first submission creates the thread. While creation or launch is pending, later edits stay with the next draft. If either step fails, the complete submission returns to the empty editor or to the head of a paused queue when another draft or message already exists.
- **Message queue**. The desktop saves each entry before clearing the draft. Reopening the webview restores queues paused. The engine checks the recipient, model, permission ceiling, attachment receipts, history epoch and workspace. It commits the turn, request receipt and removal of the pending entry together. Unconfirmed steering notes stay blocked. The store waits for outstanding setting writes and checks the current thread and project limits before dispatch. A different recipient, model or lower permission ceiling pauses delivery for confirmation. Stopping a local preparation cancels only that submission. After dispatch, the native scheduler handles cancellation.
- **Conversation Cards, Left Tick Navigator & Turn Telemetry**: Redesigned user bubbles and assistant execution cards with auto-collapsing thinking/progress panels and styled Markdown tables; a left-edge tick rail (`src/components/TurnList.tsx`) with hover preview popovers and keyboard navigation; and per-turn headers/footers displaying resolved model, reasoning effort, inference speed, turn duration, and token stats (also aligned cleanly in narrow Arena columns).
- **Unified Dual-Theme Design System (WCAG AA)**: Ships with **Warm Alabaster & Slate-Cobalt** light theme (`#f6f5f0` canvas) and **Obsidian Slate** dark theme (`#121417` canvas), System theme sync, WCAG AA contrast tokens across surfaces and controls, distinct 4-agent brand tokens, and complete `zh-CN` / `en-US` localization (`src/i18n/`).
- **Browser preview**. The first browser IPC call dynamically imports `src/ipc/preview.ts`. Concurrent commands and listeners share one in-memory database. The desktop, computer HUD and click indicator use native IPC and skip the preview module.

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
│   ├── ollie-engine/               # Scheduler, turn lifecycle, MCP resolution, sessions & host bridge
│   ├── ollie-core/                 # Domain types, context engine, BYOS, paths
│   ├── ollie-remote/               # SSH transport protocol + remote helper
│   ├── ollie-storage/              # Bundled SQLite WAL (v18) + prototype blobs + FTS5 + blob store
│   ├── ollie-workspace/            # Cross-platform Git worktrees & hidden-ref snapshots
│   ├── ollie-mcp/                  # Pure-Rust stdio MCP framework & BrowserToolSuite
│   ├── ollie-browser/              # Pure-Rust CDP Browser-Use engine
│   └── ollie-agents/               # Tokio agent runtime, protocols, MCP injection, warm pool, Doctor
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
├── chats/
│   └── <thread_id>/                # Isolated scratch workspaces for standalone direct chats
├── browser/
│   ├── profile/                    # Persistent managed Chromium profile
│   ├── endpoint.json               # Active managed CDP endpoint descriptor
│   └── screenshots/                # Captured Browser-Use screenshots
├── accounts/
│   └── <agent_id>/<account_id>/    # Isolated BYOS CLI account config directories
└── logs/                           # Desktop host diagnostics logs
```
