# Ollie Desktop IPC Contract

## Interactive prototypes

All prototype commands are main-window-only, use generated Rust wire DTOs, and
never evaluate HTML on the host:

- `list_prototypes(threadId) -> PrototypeSummary[]` returns conversation-owned
  revision metadata (including nullable `restoredFrom`), without source bodies.
- `get_prototype(threadId, prototypeId, version) -> PrototypeRevision` returns
  an immutable revision including HTML (resolved from deduplicated `prototype_blobs`).
- `restore_prototype(threadId, prototypeId, version, baseVersion) -> PrototypeSummary`
  verifies no active/unsaved turn conflicts and `baseVersion` matches the
  latest version, prefers the latest completed non-review turn that already
  owns a revision of `prototypeId`, and appends an immutable copy with
  `restoredFrom = version` sharing the content blob without rewriting historical revisions.
- `rename_prototype(threadId, prototypeId, title) -> PrototypeSummary` validates
  title length (1–120 chars), updates all revisions of `prototypeId` in the
  thread, and synchronizes FTS5 search documents.
- `delete_prototype(threadId, prototypeId) -> number` refuses deletion while
  turns are running or pending, removes all revisions of `prototypeId`, prunes
  unreferenced `prototype_blobs`, and updates FTS5 search documents.
- `promote_prototype_to_project(threadId, prototypeId, version, projectId, threadTitle?) -> PromotePrototypeResult`
  atomically creates a new project thread (inheriting Ollie Agent when the
  source thread used Ollie and clamping `executionMode` to the target project's
  ceiling), seeds a completed turn, copies the selected revision as V1 sharing
  the deduplicated `prototype_blobs` row, emits `thread_updated`, and returns
  `{ thread, prototype }`.
- `export_prototype(threadId, prototypeId, version, png?: string | null) -> boolean`
  verifies the saved revision, formats a safe title-slugged default filename
  (`<slug>-v<version>.html|png`, fallback `Ollie-v<version>`), validates any
  supplied PNG (≤6 MiB base64 and PNG magic header, captured up to 2x Retina
  with scroll offsets and rasterized `<canvas>`) or wraps the HTML and
  CSP-protected runner as base64 in the offline sandbox shell (`standalone.html`),
  and writes to the user-selected native save-dialog path.

Prototype tools (`list_prototypes`, `read_prototype` with optional `startLine` /
`endLine` / `search`, `publish_prototype`, and `patch_prototype`) are exposed on
all tool-capable built-in Ollie turns; `publish_prototype` and `patch_prototype`
are gated out during explicit prototype-to-code implementation turns, and
project write/shell tools are withheld only on deterministic prototype-only
turns (`<prototype-selection>`, leading `/prototype`, or explicit Ollie draft
headers), which also skip Git snapshots. Vision-capable prototype refinement
turns retain up to 3 recent deduplicated raster reference images from earlier
turns in the thread. During CLI handoff or CLI implementation turns, `peer_summary`
and `ReplayFolded` include published prototype metadata and the host materializes
referenced local prototypes into `<workspace>/.ollie/prototypes/<slug>-v<version>.html`
(added to `.git/info/exclude`; remote workspaces receive a bounded `<= 24 KiB`
`<prototype-html-reference>` block). Source bodies stay outside turn Markdown
and bootstrap metadata. See [interactive prototypes](interactive-prototypes.md)
for lifecycle, bounds, `MessageChannel` multi-element picking and the distinct,
non-IPC preview frame protocol.

All frontend-to-backend communication uses Tauri v2 `invoke(command, args)` and single event channel `listen<EngineEvent>("ollie://event")`. No HTTP/WS loopback server exists.

## Generated source of truth

Rust DTOs opt into `ts-rs` through the tooling-only `bindings` feature. The
headless `ipc_bindings` example exports their serde-compatible types and reads
the actual `#[tauri::command]` signatures; it never constructs an engine or
opens credentials. `scripts/generate-ipc.mjs` then builds the runtime shape
table from the generated TypeScript, failing on unsupported syntax.

- Run `pnpm generate:ipc` after changing a DTO, command or serde attribute.
- `pnpm check:ipc` and CI reject stale generated types, command metadata,
  serde fixtures or runtime schemas. They never silently rewrite them.
- `src/ipc/generated.ts` owns wire DTOs, `CommandArgs`, `CommandResults` and
  `PreviewApi`. `types.ts` retains only UI options/projections, including
  transient `olliePaused` and normalized composer inputs.
- Native calls use the typed `transport.ts` adapter. Arguments, results and
  incoming events are checked against generated shapes before consumption.
  Matching preview endpoints share result validation and error normalization.
  Native semantic checks (permissions, ownership, path and resource limits)
  remain authoritative.
- Unknown commands/arguments, malformed results/events, nonfinite numbers and
  oversized/cyclic validation traversals fail closed. Diagnostics contain
  schema paths, not argument values. Extra response fields remain compatible.
  Missing patch fields remain distinct from explicit `null`.

## Structured command errors

Command failures use `{ code, message, retryable }` (`ollie_core::IpcError`).
Codes are stable snake_case values; UI decisions such as cancellation use the
code, never localized message fragments. `message` remains display text.
`retryable` is advisory: the transport makes exactly one attempt and never
automatically replays a model request, tool action or other mutation.

Legacy framework/plugin strings normalize to `unknown`, non-retryable errors.
Malformed error envelopes and response-contract violations normalize to
`invalid_response`. CLI/SSH's existing internal error serialization is
unchanged. `review_skipped.code` carries the native cancellation reason;
unclassified legacy review skips pause the outbox rather than auto-dispatching.

## Tauri Commands

### Bootstrap & Settings
- `bootstrap_state() -> BootstrapState`
- `update_settings(settings: AppSettings) -> AppSettings`
- `set_keep_awake_mode(mode: KeepAwakeMode) -> { active: boolean, mode: KeepAwakeMode }`

The frontend subscribes before loading bootstrap data and buffers events until the snapshot is installed, then replays them in delivery order. Concurrent initialization shares one attempt. Failed attempts release the subscription and can be retried. The startup buffer is limited to 4096 events / approximately 8 MiB; an overflow requires a fresh snapshot instead of silently dropping events. `BootstrapState.unsavedTurns` contains in-memory executed results whose storage commit failed.

`AppSettings.performanceMode` accepts `eco`, `balanced` (default) and `performance`. The host reports `BootstrapState.onBattery` and subsequent `power_changed { onBattery }` events. On battery, Balanced uses Eco limits and keeps the saved preference unchanged.

`AppSettings.browserUse` configures the built-in pure-Rust CDP Browser-Use MCP server (`ollie_browser`):
- `enabled: boolean` (default `true`)
- `headless: boolean` (default `false`; visible managed window reusing `~/.ollie/browser/profile`)
- `binaryPath?: string | null` (optional override for local Chrome/Edge/Brave/Chromium binary)
- `cdpEndpoint?: string | null` (optional external `http://` or `ws://` remote debugging endpoint)
- `viewportWidth: number`, `viewportHeight: number` (default `1280 x 800`, clamped to `320..=7680` / `240..=7680`)

`AppSettings.computerUse` configures the built-in Computer-Use MCP server (`ollie_computer`).
- `driver: "auto" | "native"` defaults to `"auto"`, including for existing settings. Auto selects the bundled Cua Driver on supported hosts with the required binaries. Native can also be selected explicitly.
- `enabled: boolean` (default `false`)
- `maxScreenshotDimension: number` (default `1280`; recommended `1024`, `1280`, or `1568`)
- `allowTerminalApps: boolean` (default `false`; blocks desktop terminal emulators unless explicitly unlocked)
- `customBlockedApps: string[]` (additional blocked app names, macOS bundle IDs, or executable names)
- `emergencyStopShortcut: string` (global emergency-stop hotkey; macOS default `"CommandOrControl+Shift+Escape"`, Windows default `"Alt+Shift+Escape"`)

`AppSettings.mcpServers` is a list of user-configured external stdio MCP servers (`McpServerConfig`):
- `id: string` (unique identifier; `"ollie_browser"` and `"ollie_computer"` are reserved and ignored if supplied)
- `name: string`
- `command: string` (blank commands are ignored)
- `args: string[]`
- `env: Record<string, string>`
- `enabled: boolean` (default `true`)

Enabled MCP servers are injected automatically into Codex (`-c mcp_servers.*`), Claude Code (`--mcp-config`), and ACP (`session/*` `mcpServers`) turns and native forks. Peer-review turns never receive MCP servers, and Plan mode enforces server-side read-only filtering on built-in tools.

### Built-in Ollie agent

The main desktop window owns the following commands. Only commands with an explicit `apiKey` argument accept new secrets. API keys and OAuth tokens stay out of responses, events and SQLite settings.

- `get_llm_config() -> LlmConfig` lists only `deepseek` and `chatgpt` as model providers. Other saved model connections and their credentials remain inactive. If the previous default used one of those connections, the host returns an empty `primary` and null `reasoningEffort`.
- `list_llm_models(provider: LlmProvider, apiKey: string | null) -> LlmModel[]` reads the model catalogue on demand. A null key requires an existing connection with matching generation, URL and protocol. Listing returns candidates without saving them or issuing a verification ticket.
- `test_llm_connection(provider: LlmProvider, apiKey: string | null, modelId: string) -> string` sends a short fixed prompt with no tools, history or project instructions. It returns a verification ticket valid for up to ten minutes.
- `save_llm_provider(provider: LlmProvider, apiKey: string | null, ticket: string | null) -> LlmConfig` updates the DeepSeek connection and its model list. Connecting, reconnecting, rotating credentials or switching formats requires the tested configuration and key. A catalog-only edit keeps the current generation.
- `disconnect_llm_provider(providerId: string) -> LlmConfig` removes the DeepSeek credential and retains the models.
- `set_llm_defaults(primary: string, reasoningEffort: string | null) -> LlmConfig` selects an enabled model and an advertised effort level. Null means automatic. Clear the selection with an empty string and null effort.
- `set_search_fallback(provider: "brave" | "tavily" | null, apiKey: string | null) -> LlmConfig` enables or replaces the fallback with a new key for the selected provider's fixed HTTPS endpoint. Pass null for both arguments to disable it and remove the key.
- `list_ollie_context(projectId: string | null, withContent: boolean) -> OllieContextItem[]` lists personal notes, notes from the matching local project and imported skills. Entries contain `id`, nullable `projectId` and `skillName`, and `content`. The composer requests metadata only, with empty content.
- `save_ollie_context_item(id: string | null, projectId: string | null, skillName: string | null, content: string)` stores a new note or updates one within its scope. A skill name creates a global, immutable SKILL.md snapshot with a new ID. The API accepts text, never a filesystem path.
- `delete_ollie_context_item(id: string)` removes a note or skill locally. Project removal cascades to project notes.

`SendMessageInput.ollieSkill?: { id: string, name: string }` selects a snapshot for this delivery only. The outbox stores the reference without its text. A missing or mismatched snapshot fails before history replacement or queue consumption. The built-in runner includes current scoped notes and that skill in the user message for context budgeting. The raw saved turn prompt stays unchanged.

`LlmConfig` contains `providers`, `primary`, `reasoningEffort`, `chatgpt` and `searchFallback`. The fallback is null by default or `{ provider: "brave" | "tavily", version: string }` when enabled. Model providers have `id`, `name`, `url`, `protocol`, `version`, `connected` and `models`. Only `deepseek` accepts a model API key. The host generates a fresh connection version on key or protocol changes. The `chatgpt` provider uses `openai-responses` with an authorized ChatGPT plan.

For `deepseek`, the only valid protocol and URL pairs are `openai-completions` with `https://api.deepseek.com` and `anthropic-messages` with `https://api.deepseek.com/anthropic/v1`. A change requires a fresh connection test with an explicitly supplied DeepSeek key. The old connection version remains invalid for queued messages after the switch.

Each model has `id`, `name`, `context` in tokens, `tools`, `enabled`, `vision` and `efforts`. The `deepseek` preset uses a subset of `none`, `low`, `high` and `max`. Here `none` disables thinking and null leaves the choice to the service. ChatGPT models support subsets of `low`, `medium` and `high`. Missing vision and effort fields default to false and an empty array. Changing defaults leaves existing threads and queued messages pinned to their original settings.

For the local `ollie` agent, `primary`, `activeModelId` and `modelId` use `JSON.stringify([provider.id, provider.version, model.id])`. Send this exact string when enqueuing. Invalid references stop dispatch before queue consumption. Only the raw model ID goes on the wire.

`SendMessageInput.allowProjectRead` defaults to false on the wire. Only a local project message using a tool-capable model can grant access. In the desktop chat UI, `composerProjectGrant` automatically maps new project messages to the thread's effective execution mode (`plan` → version 2 read-only; `supervised` / `accept_edits` / `auto` → version 3 execution), downgrading prototype-region edits (`<prototype-selection>`) to read-only (`plan`) and never expanding an older queued message's saved grant. Keep the grant with that message in the queue and clear it when changing recipient or workspace. The engine enforces both the grant and the project execution ceiling, and blocks `allow_actions` only on deterministic prototype-only turns (`<prototype-selection>`, leading `/prototype`, or explicit Ollie prototype draft headers)—normal coding prompts mentioning `"prototype"` or `"原型"` retain full project execution permissions.

| Granted `projectReadVersion` | Available tools |
| --- | --- |
| Absent or 1 | `list_files`, `read_file` |
| 2 | Also `search_text`, `git_status`, `git_diff` |
| 3 | Also `create_file`, `edit_file`, `delete_file`, `run_command` unless the effective mode is `plan`, which limits access to version 2 tools |

For tool-capable models, `update_plan` is available in direct chats and local projects independently of file permissions. A legacy read grant (absent version or 1 with `allowProjectRead: true`) retains only its two original tools. A plan update replaces the checklist with 1–12 steps, each with a title up to 160 characters. At most one step can be in progress.

Version 3 requires `allowProjectRead: true`, an explicit `agentId: "ollie"`, a versioned `modelId` and an explicit `executionMode`. Never upgrade a saved read-only or off grant on an existing queued message. See [permission tiers and tool limits](permissions.md#项目工具权限).

`SendMessageInput.toolGrants` is an optional array of distinct strings. An absent or empty array grants no opt-in external tools (`web`, `browser`, `mcp`, `parallel`); however, for tool-capable built-in Ollie models outside Plan mode (excluding legacy v1 read-only grants), `computer` is exposed automatically whenever global `computerUse.enabled` is true and the thread's control scope is not `paused`, still subject to the active [approval scope](#approvals--questiongate). A nonempty `toolGrants` array requires an explicit `agentId: "ollie"`, a versioned `modelId`, a tool-capable model and an explicit `executionMode`. It is independent of `allowProjectRead` and works in direct chats and local projects. Save it with the individual queued message. Clear the selection after submission and require fresh consent when editing. Only `web` is available in effective Plan mode. The [approval scope](#approvals--questiongate) controls prompts for tools enabled on that message.

| Grant | Available calls | Additional checks |
| --- | --- | --- |
| `web` | `web_search` takes `query` and optional `limit` (1–10, default 5). `web_fetch` takes `url` | Public HTTP(S) pages, standard ports, no automatic redirects or browser credentials |
| `browser` | Filtered `browser_*` suite | Browser-Use enabled and browser binding current. Tab selection requires a full `target_id` |
| `computer` | Filtered `computer_*` suite | Exposed automatically when Computer-Use is enabled, outside Plan mode, and the thread's control scope is unpaused; explicit `computer` grants still fail closed when unavailable. Scope is rechecked before every call |
| `mcp` | `mcp_list_tools` takes `server`. `mcp_call_tool` takes `server`, `tool` and an `arguments` object | Enabled, user-configured stdio servers only. Each operation starts a fresh session and reads the current tool catalog |
| `parallel` | `parallel_tasks` takes an array of 2–3 distinct task strings in `tasks` | One batch per turn. Each task makes a separate model request without tools |

The `web_search` approval lists the possible recipients of the query. If configured, the fallback may receive that same query once when DuckDuckGo requires verification or fails to return a usable page. A normal zero-result response and `web_fetch` never use the fallback. The host checks the configured search provider and credential version before sending a fallback request.

The host constructs the first request before creating a turn, replacing a history suffix, taking a snapshot or consuming a pending message. On local budget rejection, the error code is `invalid_input` and the message contains `[ollie_context_full]`. Retain the draft and pause an affected queue. Failures after dispatch still finalize the started turn.

The engine reuses `send_message`, `cancel_turn` and the standard turn events. It rejects peer review and speed overrides. Pass only staged receipts in `attachments`. All models accept text extracted locally from text-layer PDF, DOCX, XLSX, XLS and [supported UTF-8 files](../crates/ollie-core/src/attachments.rs), including CSV, logs and source code. Only vision-enabled models accept PNG, JPEG and WebP. The combined count and raw byte limits apply across all formats. The extracted text and its labels are capped at 64 KiB per file with an explicit truncation marker. More than 128 KiB combined or an unreadable document rejects the send before a turn is created. The next turn never automatically loads old attachments.

#### Built-in usage and interrupted requests

`builtin_usage(days: number) -> { models, plan }` is a main-window, read-only projection over retained, finished Ollie turns. The UI requests 7, 30 or 0 days (all history). Each model row includes `provider`, `model`, `turns`, `reportedTurns`, `failedTurns`, `measuredTurns`, `requests`, `retries`, `durationMs`, `input`, `cached`, `output`, `pricedTurns` and nullable `costUsd`. Counts span connections and include failed and cancelled turns. Use `reportedTurns`, `measuredTurns` and `pricedTurns` for token, request and price coverage respectively. Cached tokens are included in input. Only explicitly reported USD amounts contribute to cost. Optional local price estimates stay in the desktop UI.

`plan` is null or the latest snapshot matching the currently authorized ChatGPT connection version for the selected period. It contains `observedAt` and nullable `primary` and `secondary` windows. A window includes `remainingPercent` and nullable `resetAt`. Omit expired windows. If no valid window is available, use `open_chatgpt_usage`. This projection performs no network operation.

The optional `TurnRecord.footprint.builtinMeter` carries a stable `id` for fork deduplication, `requests`, `retries`, `meteredRequests`, `pricedRequests`, `rateLimited`, optional `retryAfter` (RFC 3339) and optional `plan`. Request totals include parallel subtasks and retries. A transient failure before the first streaming body byte can trigger one retry of the current main-model request. A rate limit, explicit backoff, subscription HTTP error or partial response ends automatic recovery. A manual continuation after partial work restores an editable draft without tool grants.

#### ChatGPT accounts

Use the dedicated commands below for `chatgpt`. The API key commands cannot edit, test or disconnect this provider. OAuth runs entirely in the desktop engine and system browser. The WebView receives an opaque local account ID and a display label.

- `chatgpt_sign_in(accountId: string | null) -> ChatgptResult` registers a new profile for null or reauthorizes the selected profile.
- `chatgpt_cancel_sign_in() -> void` cancels the pending sign-in. Use `cancel_turn` to stop generation.
- `chatgpt_select(accountId: string) -> ChatgptResult` selects a signed-in profile and loads its available models when authorized.
- `chatgpt_refresh_models() -> ChatgptResult` refreshes the active account's catalogue.
- `chatgpt_sign_out(accountId: string) -> ChatgptResult` attempts remote revocation and clears the local tokens even if revocation cannot be confirmed. The registration remains available for sign-in.
- `open_chatgpt_usage() -> void` opens the fixed [ChatGPT usage page](https://chatgpt.com/settings/usage).

`LlmConfig.chatgpt` contains `activeId: string | null` and `accounts: ChatgptAccount[]`. Each account has `id`, `label`, `signedIn` and `sharing`. Sign-in alone does not enable inference. The active account must grant plan usage and have a selectable model. `ChatgptResult` returns `config`, `welcome: boolean` for the first plan usage notice and `warning: string | null`. Apply the returned configuration even with a warning. After an error, reload `get_llm_config` because registration or renewal may have changed local state.

### Projects
- `create_project(input: CreateProjectInput) -> ProjectRecord`
- `update_project(input: UpdateProjectInput) -> ProjectRecord`
- `preview_deletion(projectId?: string, threadId?: string) -> DeletionEntry[]`
- `delete_project(projectId: string, keepWorkspaces: boolean, expectedThreadIds: string[]) -> void`

Supply exactly one ID to preview. A project preview includes archived conversations. Each entry has `threadId`, `title`, nullable `path`, `branch` and `recoveryPath`, and a `state` of `clean`, `dirty`, `unmerged`, `dirty_unmerged`, `unknown`, `remote`, `shared`, `chat_files` or `chat_empty`. Confirm with the exact set of previewed IDs. The UI defaults to keeping local worktrees and requires retention if any are dirty, unmerged or unverifiable. Git cleanup never targets the main repository or a remote checkout.

### Remote SSH projects

- `list_ssh_hosts() -> string[]` lists explicit local SSH aliases without connecting.
- `connect_ssh(target: SshTarget, fingerprint?: string, install?: boolean, expectedIdentity?: string) -> SshProbe`
- `list_remote_dirs(ssh: SshBinding, path: string) -> { path: string, entries: { name: string, isGit: boolean }[], truncated: boolean }`
- `ssh_status(ssh: SshBinding) -> boolean` reads the in-memory session state.
- `ssh_agents(ssh: SshBinding) -> AgentDoctorItem[]` returns the verified session’s available built-in agents and their fallback model lists.
- `disconnect_ssh(ssh: SshBinding) -> void` affects all projects on the same identity and rejects busy sessions.

`SshTarget` contains `host` and optional `user` and `port`. A probe returns the target, resolved `address`, opaque `identity`, `state`, `message` and optional `fingerprint` and `home`. A ready probe includes `agents`. On `untrusted`, confirm the fingerprint and repeat with both `fingerprint` and `expectedIdentity`. On `install_required`, obtain installation consent and repeat with `install: true` and `expectedIdentity`. Only `ready` allows project creation. Reconnect with the saved identity.

`CreateProjectInput.ssh` and `ProjectRecord.ssh` are optional `SshBinding` values containing immutable `target`, `address`, `identity` and an optional per-project `proxy`. Omitted or null `ssh` means local. Existing turn, approval and diff commands resolve the endpoint from the stored thread. Remote projects support available built-in agents in Plan and Supervised modes. Attachment staging, review, fork, revert, preview and landing use the existing thread APIs. Steering is supported for Codex, Antigravity and DeepSeek writers. The engine rejects persistent approval grants and offline execution. A reconnect can deliver a corrected `turn_finished` for the original turn ID.

Optional `ssh.mcpServers` holds the exact approved commands as `{ id, command, args }[]`. Use `UpdateProjectInput.sshMcpServers` to replace these grants and an empty list to clear them. Omission preserves existing grants. The engine rejects local paths as executable names, built-in servers and stale grants. No desktop environment or local account is forwarded.

An absent or null `ssh.proxy` disables forwarding. `{ "port": null }` uses the built-in desktop relay. A number from 1 through 65535 selects an HTTP CONNECT upstream on desktop loopback. In `UpdateProjectInput`, omit `sshProxy` to preserve the current value, send null to disable it, or send a proxy object to enable it for subsequent turns. Local projects reject this field. SSH connection state is shared by identity, while proxy selection and credentials are scoped to the project and turn respectively.

### Threads & Turns
- `create_thread(input: CreateThreadInput, computerScope?: ThreadComputerScope | null, requestId?: string) -> ThreadRecord`
- `update_thread(input: UpdateThreadInput) -> ThreadRecord`
- `delete_thread(threadId: string, keepWorkspaces: boolean) -> void`
- `fork_thread(threadId: string, throughSeq?: number | null) -> ThreadRecord`
- `list_turns(threadId: string) -> TurnRecord[]` (compatibility)
- `list_turns_page(threadId: string, beforeSeq?: number | null, limit?: number) -> TurnRecord[]`
- `get_thread_trajectory(threadId: string) -> ThreadTrajectoryResponse` (dedicated read-only WAL projection returning aggregated metrics and chronological `TrajectoryStep[]` per turn; regular `list_turns_page` skips `turns.trajectory_json` for zero Chat/Arena overhead, and legacy turns synthesize fallback steps automatically)
- `get_thread_trajectory_page(threadId: string, beforeSeq?: number | null, limit?: number, query?: string, onlyErrors?: boolean) -> ThreadTrajectoryPage` (40 turns by default, clamped to 1–100; exclusive sequence cursor, `hasMore`, `historyEpoch`, and full-thread `summary` from one WAL snapshot)
- `retry_turn_save(threadId: string, turnId: string) -> void` (retries only the retained storage transaction; never invokes an agent)
- `thread_usage(threadId: string) -> ThreadUsage`
- `list_pending_messages(threadId?: string) -> QueueEntry[]`
- `mutate_message_queue(threadId: string, change: QueueMutation) -> void`
- `queue_receipt(threadId: string, requestId: string) -> string | null`
- `send_message(input: SendMessageInput, requestId?: string) -> TurnRecord`
- `review_turn(threadId: string, turnSeq: number) -> TurnRecord`
- `steer_turn(threadId: string, note: string, requestId?: string, turnId?: string) -> void`
- `get_ollie_paused(threadId: string, turnId: string) -> boolean`
- `set_ollie_paused(threadId: string, turnId: string, paused: boolean) -> void`
- `cancel_turn(threadId: string) -> void`
- `stage_attachment(sourcePath: string) -> AttachmentRef`
- `stage_attachment_bytes(raw body, x-ollie-filename header) -> AttachmentRef` accepts a clipboard file as binary data. The header contains a percent-encoded UTF-8 filename without a path.

`CreateThreadInput.projectId?: string | null` and `ThreadRecord.projectId: string | null` support both project-scoped threads and **standalone project-less Direct Chats**:
- When `projectId` is omitted, `null`, or blank, `create_thread` creates a standalone chat (`ThreadRecord.projectId = null`) inheriting `AppSettings.defaultAgentId` (fallback `"codex"`), default execution mode `supervised`, and default title `"New Chat"`.
- For new direct chats with no explicit agent or model, CLI defaults come from `AppSettings.agentOverrides[agentId].defaultModelId` and `defaultReasoningEffort`. An explicit CLI selection carries the draft's own model and effort. Ollie Agent resolves its versioned model and effort from the provider configuration. Changing the desktop default leaves projects, existing chats and pending messages unchanged.
- Setting `agentOverrides.ollie.enabled` to false prevents new Ollie Agent submissions and queue dispatch. Stored conversations and pending items keep their original selections. An existing custom CLI named `ollie` retains its CLI identity.
- Standalone chats execute inside an isolated per-thread scratch workspace (`~/.ollie/chats/<threadId>`) with no project `maxExecutionMode` ceiling, no Git worktree, and no Git snapshots. Deleting a standalone thread removes empty scratch directories and moves nonempty ones to `<OLLIE_HOME>/recovered/<threadId>`. Existing recovery directories are never overwritten.
- Deleting a project cascades only threads belonging to that project; standalone chats (`projectId: null`) and their search index entries are never affected.

A page contains the last 40 turns by default, in ascending sequence order. The navigator uses a 12-turn neighbourhood for explicit jumps. Pass the first sequence as the exclusive `beforeSeq` cursor. Limits are clamped to 1–200. On project and thread edits or message submission, omitting a model, reasoning or speed override preserves the previous selection for the same agent. Explicit `null` clears it.

Use `ThreadRecord.totalInputTokens` and `totalOutputTokens` for cumulative usage across all pages. `ThreadUsage` returns `{ finishedTurns, pricedTurns, totalCostUsd, context }`. Cost covers only finished turns that reported a price, including reviews. A null cost means no price was reported. A non-null `context` contains `{ modelId, inputTokens, cacheReadTokens }` from the active native session or the latest completed Ollie writer turn on the same model reference. For Ollie, `context.builtin` includes `estimated`, `historyTurns`, `compactedTurns` and `omittedTurns`. The three counts cover disjoint earlier exchanges. Within the current turn, `compactedSteps` counts summarized groups of tool calls and results. A true `canContinue` indicates a budget stop. Offer a continuation draft for the latest turn without sending it or inheriting access. Older records default to zero and false. `inputTokens` and `cacheReadTokens` refer to the last individual request of the tool loop. The optional `footprint.builtinContext` records these values without a native session ID. The estimate does not contribute to billed usage. A null context means the current window usage is unknown.

`QueueEntry` contains a unique `requestId`, the effective `input` (including explicit agent, nullable model and execution mode), `historyEpoch`, project and workspace identity, and an `uncertain` flag. Queue changes are tagged by `kind` as `add { entry, front }`, `replace { entry }`, `remove { requestId }` or `order { requestIds }`. The UI restores all pending entries paused. A failed draft creation uses the key `__draft__:<projectId or direct>`. Pass its request ID to `create_thread` on retry to move the original to the new thread atomically.

For a queued send, `requestId` selects the stored head. The engine rechecks its delivery context and records the turn, queue removal and receipt together. Repeating the same request returns the existing turn or fails if the turn was removed. A queued steer requires the expected active `turnId`. If delivery cannot be confirmed, the entry is marked uncertain and can only be removed after inspection.

`send_message` can wait in a cancellable queue. A cancelled queued request rejects without creating a turn. After `turn_started`, `cancel_turn` signals the runner and `turn_finished` supplies the final state. Codex and ACP steering only succeeds after a remote acknowledgement.

Normal turns and reviews atomically commit their initial turn/thread state. Finalization atomically commits the result, trajectory, thread state, usage and optional session binding. `turn_finished` is emitted only after that commit succeeds. On failure, `turn_save_failed { failure: { turn, error } }` retains the visible result, pauses the outbox and blocks further execution/history mutations for that thread. Save-only retry is idempotent and does not resume the paused queue. A WebView reload restores the unsaved result from bootstrap; a process crash cannot recover an in-memory result that was never saved.

The trajectory viewer reads one page, searches/filter candidates across the conversation before pagination, and filters individual rows within the returned page. Full-history retrieval is reserved for explicit export. `historyEpoch` changes invalidate page navigation after a history edit. The page header uses materialized full-thread metrics; completed row projections are reused while the active turn streams.

For a running Ollie turn, pass the exact `turnId` to `steer_turn` and omit `requestId`. The desktop keeps queued messages separate. Steering accepts plain text with the current message's permissions. A trimmed instruction can contain up to 4,096 UTF-8 bytes, with up to 16 instructions pending and 16,384 bytes total per turn. Plan edits use the same command. Display the model's `plan_updated` list once it arrives. A successful acknowledgement confirms local acceptance and persistence, without guaranteeing model compliance.

Pause takes effect before the next step. A request or command already in progress can still finish. While paused, the user can submit new text, resume or cancel. For an outstanding approval, show the approval first and keep steering disabled until it is resolved. A granted operation still waits for resume. On mounting a running turn, check `get_ollie_paused`. A more recent `ollie_pause_changed { threadId, turnId, paused }` takes precedence. Discard this transient state on `turn_finished`.

For a non-review turn, `SendMessageInput.editFromSeq` selects the 1-based sequence to replace. The engine prepares a separate Git snapshot and replays only turns before that sequence. A single SQLite transaction removes the superseded history, invalidates affected checkpoints and session bindings, advances `historyEpoch`, and inserts the replacement at the same sequence. Cancellation or failure before commit preserves the original history and snapshots. The replacement starts from the current working files.

### Collaboration

- `SendMessageInput.autoReview?: boolean` defaults to false. A true value schedules one peer call only when the writing turn completes successfully. Manual reviews accept completed Codex or Antigravity writing turns. Each reviewer gets a fresh Plan session and its own working directory. On standalone direct chats (where no Git snapshot pair exists), reviews evaluate the prompt and response without a diff patch.
- A review turn has `reviewOfSeq` set to the source sequence. Other turns use null. `handoffFromAgentId` indicates the source agent. Writers keep their selected model and native session when a review finishes. Reviews accept cancellation but reject steering and nested review.
- `review_queued { threadId, turnSeq, agentId }` precedes the writer's `turn_finished`. Keep the review pending until `turn_started` identifies that source or `review_skipped { threadId, turnSeq, reason, code }` arrives. The automatic queue and both runners share one cancellation token.
- `fork_thread` returns a new thread (preserving `projectId: null` and creating an isolated `~/.ollie/chats/<childThreadId>` workspace for standalone chats). A nonempty `nativeSessionId` indicates that the CLI fork succeeded. A null ID selects replay on the next send. The local fork always stops at the inclusive `throughSeq` when supplied.
- Attachments must be unmodified receipts from `stage_attachment` or `stage_attachment_bytes`. Send up to eight files (8 MiB each, 12 MiB total). Native payloads are built in Rust after capability negotiation. CLI agents may fall back to local paths with a warning. The built-in agent never sends a local path as a fallback.

### Approvals & QuestionGate
- `resolve_approval(approvalId: string, decision: ApprovalDecision, reason?: string | null) -> ApprovalRequest`
  - For local Ollie tool calls and local CLI tool calls that support single use, offer `allow`, `allow_turn`, `allow_session` and `deny`. `allow` and `deny` resolve the current request. `allow_turn` also approves other eligible pending and subsequent calls across all tools in the same turn. Each CLI response uses the single-use option.
  - `allow_session` approves the request and switches the current thread's `executionMode` to `auto` (Full access). This applies immediately and across later turns until the mode changes. Auto approves eligible tool calls and valid Codex sandbox expansions. It preserves per-message selections, project ceilings and CLI restrictions. Exclude `allow_session` in Plan and when the project ceiling is below Auto.
  - SSH approvals remain single-use. CLI Plan and peer reviews reject permission requests. If a local CLI offers only a persistent grant, show its native `allow_always` option and `deny`. Neither a turn grant nor Auto can select the persistent option. See the [per-agent permission matrix](permissions.md).
  - For Ollie `detail.ollieAction: "external"`, display `toolName`, `detail.category` (one of the grants above), `detail.target` and the complete `detail.arguments` object. For project actions, show `detail.workspaceRoot` and either `path` and `diff` for `ollieAction: "edit"` or `command`, `cwd` and `timeoutMs` for `ollieAction: "shell"`. Reject incomplete previews. The live event and bootstrap carry the preview in memory. Only the action type persists in the approval detail. The tool record retains up to 240 characters of an approved command. Denial stops remaining calls for the turn, including siblings in the same response.
  - For Codex `item/permissions/requestApproval`, show `detail.cwd`, any environment and reason, `read` and `write` paths, and `network`. When prompted, offer only `allow` and `deny` on this card. `allow_turn` does not cover this request. Disable general approval shortcuts. Any granted sandbox profile expires at the end of the turn.
- `answer_question(questionId: string, answer: string) -> QuestionRequest`

### Git Worktree & Hidden-Ref Snapshots
- `list_snapshot_seqs(threadId: string) -> number[]` (ascending, complete snapshot pairs only)
- `get_thread_diff(threadId: string, turnSeq?: number | null) -> WorktreeDiffResponse`
- `get_thread_diff_count(threadId: string, afterTurnSeq?: number | null) -> number`
- `get_thread_diff_summary(threadId: string, turnSeq?: number | null, previewPath?: string) -> WorktreeDiffResponse`
- `get_thread_file_diff(threadId: string, turnSeq: number | null, path: string, oldPath?: string | null, headRef?: string | null, omitRawDiff?: boolean) -> WorktreeDiffResponse`
- `list_rescues(threadId: string) -> Rescue[]` lists repository-wide rescue commits.
- `preview_recovery(threadId: string, target: RecoveryTarget) -> RecoveryPreview` accepts `{ kind: "turn", seq }`, `{ kind: "rescue", commit }` or `{ kind: "before_turn", seq }`. Review the file changes, edits since the latest snapshot, history range and pending request IDs.
  - `before_turn` is available only for the latest local Ollie Agent turn with both Git snapshots. The current tree must still match the post-turn snapshot. Applying restores the pre-turn working files and preserves the transcript and index. The operation cannot undo side effects outside the snapshot.
- `apply_recovery(stamp: RecoveryStamp) -> ThreadRecord` requires the unchanged stamp from the [recovery preview](recovery.md).
- `export_thread_patch(threadId: string) -> string | null` saves a binary-capable patch under `<OLLIE_HOME>/recovered/patches/` and returns its path, or null for an empty diff.
- `preview_land_worktree(threadId: string, targetBranch: string) -> LandingPreview`
- `landing_file_patch(threadId: string, baseRef: string, headRef: string, path: string, oldPath?: string | null) -> string`
- `land_worktree(threadId: string, request: LandingRequest) -> LandWorktreeResult`

A landing preview always considers the current local worktree across all turns. It returns `{ targetBranch, revision, hasUncommitted, preserveSource, diff }`. The diff compares the destination commit with the proposed merged tree and includes a bounded preview of the first patch. Use its immutable `baseRef` and `headRef` to inspect other files. Per-file review marks use `reviewKey` (both blob IDs, modes and status) and the before/after paths. Older helper versions may omit the key.

Confirm with `{ targetBranch, revision, selectedPaths, commitMessage }` from the preview. Paths start unchecked. The engine checks both branches, the index, the working tree and the resulting merged tree again under the workspace leases. Missing, empty, duplicate, unknown and stale selections are rejected. Selecting all files normally commits pending edits and merges the source history. A subset or a staged version that differs from both HEAD and the working file produces a separate commit on the target, preserving the source branch, files and index. A rename includes both paths. Merge conflicts require resolution and a fresh preview.

The badge uses the file count. `afterTurnSeq` allows reuse of the completed turn's post snapshot for the cumulative count. The file list uses the summary, then passes its `headRef` and any rename's `oldPath` when expanding a file. For a per-turn diff, use the same `turnSeq` in both calls. Reverting to sequence 0 restores the first pre snapshot. Reverting to a positive sequence preserves that turn and restores its post snapshot.

Omitting `previewPath` returns metadata alone. An empty string requests a bounded preview of the first file. A path selects the matching entry or falls back to the first file if it has disappeared. The summary keeps `rawDiff` empty. If the preview fails the viewer can retry with the per-file command.

The file viewer sets `omitRawDiff` to `true` to receive an empty `rawDiff` while retaining the bounded patch in `files[].patch`. Omitting the flag preserves the original response. The viewer caches up to eight additional patches per summary, two in Eco. Refreshing, changing scope or losing focus invalidates cached patches. In Performance, a stable selection can warm the next patch using the same immutable summary.

For standalone direct chats (`ThreadRecord.projectId === null`):
- `get_thread_diff`, `get_thread_diff_summary`, and `get_thread_file_diff` return an empty `WorktreeDiffResponse` cleanly without error; `get_thread_diff_count` returns `0`.
- `apply_recovery` skips Git snapshot restoration, saves an archived copy before truncating turn history to `target.seq`, bumps `historyEpoch`, clears any native session binding, and emits `thread_updated`.
- `land_worktree` rejects with an invalid-input error (`"standalone chat does not use a Git worktree"`).

### Global tasks

The main window uses [All tasks](tasks.md) to combine active native jobs with conversation, approval, question and message queue metadata in the UI.

- `list_global_tasks() -> { chatsDir, scheduled, workbench, terminals }` returns active metadata only. Scheduled entries carry `{ threadId, taskId, waiting, autoReview, stopping }`. Workbench entries carry `{ projectId, threadId, taskId, kind, cwd, stopping, ports, checkName, landingTarget }`. Terminals carry `{ projectId, threadId, id, cwd, shell }`. A null process `threadId` denotes the project folder. Output and commands are excluded. Selecting a process opens the scoped workbench view.
- `stop_scheduled_task(threadId: string, taskId: string) -> boolean` requests cancellation only if the scheduler still owns that exact job. The ID changes when a writer hands off to automatic review. A stale ID returns `false`. Workbench tasks and terminals use the existing scoped stop and close commands.

### Local development workbench

The main window opens the workbench with `⌘5` on macOS or `Ctrl+5` on Windows. All commands use the stored local `projectId`. Supply a matching `threadId` for the conversation workspace or omit it for the project folder. An unavailable isolated worktree requires an explicit switch to the project folder. Standalone chats and SSH projects are unsupported. The project, conversation and canonical launch directory identify a terminal or task. If a conversation changes workspace, the workbench keeps controls for closing old terminals and stopping old tasks even while the new worktree is unavailable. Active terminals or tasks block deletion of the corresponding thread or project.

#### Files

- `list_workbench_files(projectId: string, path: string, threadId?: string | null, query?: string | null) -> Listing`
- `read_workbench_file(projectId: string, path: string, threadId?: string | null) -> Preview`

Use relative paths separated by `/` and `""` for the root listing. Paths and queries are limited to 4,096 bytes each. The browser excludes `.git`, traversal components and symbolic links. `Listing` returns `{ entries: { path, directory }[], truncated }` with up to 2,000 entries. A nonblank query searches file paths recursively, case-insensitively, skipping common dependency and build directories. Search stops at 200 matches, 2,000 directories or 30,000 entries. `Preview` returns `{ size, text, truncated }` with the file size in bytes and the first 256 KiB of UTF-8 text. Binary or invalid UTF-8 previews have `text: null`.

#### Terminals

- `list_terminals(projectId: string, threadId?: string | null) -> TerminalInfo[]`
- `open_terminal(projectId: string, cols: number, rows: number, threadId?: string | null) -> TerminalInfo`
- `read_terminal(projectId: string, id: string, cursor: number, threadId?: string | null) -> TerminalData`
- `write_terminal(projectId: string, id: string, data: string, threadId?: string | null) -> void`
- `resize_terminal(projectId: string, id: string, cols: number, rows: number, threadId?: string | null) -> void`
- `close_terminal(projectId: string, id: string, threadId?: string | null) -> void`

`TerminalInfo` returns `{ id, cwd, shell, exitCode, stale }`. The directory is the shell’s initial working directory. Lists mark a tab as `stale` if its original directory is no longer bound to the selected scope. Input to such a tab is rejected, and closing it remains allowed. Up to 24 PTY tabs can remain open across view changes. Dimensions are clamped to 2–1,000 columns and 1–500 rows. `TerminalData` returns `{ data, cursor, truncated, exitCode }`. Start at byte cursor 0 and pass the returned cursor to the next read. Reads wait up to two seconds. Both directions use standard base64 with up to 64 KiB of raw bytes per call. Each terminal retains the last 1 MiB. A cursor outside this window is clamped and sets `truncated`. Reads return a non-null exit code only after the remaining output has drained.

#### Checks and development servers

- `start_workbench_task(projectId: string, kind: TaskKind, command: string, threadId?: string | null) -> WorkbenchTask`
- `start_project_check(projectId: string, check: ProjectCheck, threadId?: string | null) -> WorkbenchTask`
- `list_workbench_tasks(projectId: string, threadId?: string | null) -> WorkbenchTask[]`
- `read_workbench_log(projectId: string, taskId: string, threadId?: string | null, cursor?: number | null) -> TaskLog`
- `stop_workbench_task(projectId: string, taskId: string, threadId?: string | null) -> void`
- `workbench_revision(projectId: string, threadId?: string | null) -> string | null`
- `open_workbench_port(projectId: string, taskId: string, port: number, threadId?: string | null) -> void`

`TaskKind` is `test | lint | build | setup | server`. A nonblank command of up to 8,192 bytes without NUL runs with closed stdin under `/bin/sh -c` on macOS or `cmd.exe` on Windows. Terminals and tasks run as the local user independently of agent approval modes. Only one task of each kind may run per canonical directory, with eight active tasks across the app.

`WorkbenchTask` returns metadata only, `{ taskId, kind, command, cwd, status, exitCode, startedAt, finishedAt, logCursor, ports, revision, stale }`. Lists exclude completed tasks from earlier directories and mark active ones as `stale`. The UI offers a stop action for these tasks and excludes them from current checks and port previews. Log reads require the current directory binding. Status is `running | stopping | passed | failed | cancelled`. Timestamps are Unix milliseconds. `finishedAt`, `exitCode` and `revision` are nullable. In-memory history is newest first, capped at 10 tasks per scope and 48 overall.

`TaskLog` returns `{ taskId, start, cursor, log }`. The offsets and `logCursor` count UTF-8 bytes of sanitized, combined output from launch. Read only the selected task when `logCursor` advances, including on the final status update. Begin at cursor 0 and pass the returned cursor for the next read. Each incremental reply covers `[start, cursor)` and contains at most the latest 128 KiB. If `start` differs from the requested position, replace the displayed tail because output was skipped or the cursor was invalid. A null or omitted cursor requests the full retained tail, up to 1 MiB, for the explicit “Show more” action. A positive start in that response indicates older output was evicted.

`workbench_revision` returns the current Git tree ID, including uncommitted changes, or null when unavailable. Completed tests, lint and builds retain a revision only if the tree matches before and after execution. Setup and server tasks have no revision. An ordinary workspace check can match only a complete merge tree. Checks never block landing.

`ProjectCheck` accepts `{ kind, command, name?, landing? }`. The command is a single line. `kind` is `test | lint | build`. Only tests accept a name, limited to 128 UTF-8 bytes without control characters. An optional `landing` is a `LandingRequest` from a confirmed local preview and requires a matching isolated thread. The backend reconstructs and validates the selected tree. IPC accepts no path for the temporary checkout. `WorkbenchTask` may also carry `checkName` and `landing: { targetBranch, revision, fileCount, selectedIndices }`. This nested revision binds the preview and ordered file list. Indices are zero-based and increasing. The top-level `revision` represents the checked tree. The task’s `cwd` points to the disposable checkout while ownership, log access and concurrency still use the original workbench binding. See [merge checks](landing-checks.md).

Run servers in the foreground. `ports` lists up to 16 detected local ports. macOS checks the server process group's TCP listeners again before opening a port. Windows uses local addresses reported in the log. The opener accepts a listed port on a running server and constructs an HTTP(S) loopback origin.

### Search (SQLite FTS5)
- `search_threads(query: string, limit?: number | null, projectId?: string | null, agentId?: string | null, archived?: boolean | null) -> SearchHit[]`

Omit filters or pass null to include all results. An empty `projectId` selects standalone chats, which return `SearchHit.projectId = null`. A nonempty project ID restricts the query to that project. The agent filter matches the current agent for titles and the actual author for turns. Set `archived` to true for archived conversations or false for unarchived ones. Each title appears at most once. Turn matches come from the prompt, steering notes or reply. The result limit defaults to 20 and is clamped to 1–200.

### Agents, Doctor & Browser-Use MCP
- `run_agent_doctor() -> AgentDoctorItem[]`
- `refresh_agent_models(agentId: string, force?: boolean) -> RefreshAgentModelsResponse`
- `upsert_custom_agent(config: CustomAgentConfig) -> CustomAgentConfig`
- `delete_custom_agent(agentId: string) -> void`
- `probe_browser_doctor() -> BrowserDoctorStatus`
- `close_managed_browser() -> BrowserDoctorStatus`
- `connect_current_chrome() -> CurrentChromeStatus`
- `current_chrome_status() -> CurrentChromeStatus`
- `select_chrome_tab(targetId: string) -> CurrentChromeStatus`
- `disconnect_current_chrome() -> CurrentChromeStatus`

`CurrentChromeStatus` contains `state` (`disconnected`, `connecting`, `connected`, or `lost`), `tabs` (an array of `{ targetId, title, url }`), and `selectedTargetId` (string or null). The picker omits browser UI pages and strips credentials, queries and fragments from URLs. It refreshes the target list on demand without launching or activating Chrome. A selected ID that disappears from the list means the user should choose another tab.

Connecting waits for Chrome approval and a successful target query. Disconnecting also cancels a pending request. A lost connection suspends the built-in browser tools until the user reconnects or disconnects. Connection details and tab choices live only in the desktop process. These commands leave the existing `AppSettings.browserUse` values intact.

`BrowserDoctorStatus` reports local Chromium discovery and managed CDP runtime status:
- `installed: boolean`
- `browserName: string | null`
- `binaryPath: string | null`
- `version: string | null`
- `managedRunning: boolean`
- `managedHeadless: boolean | null`
- `activeEndpoint: string | null`
- `profileDir: string`
- `error: string | null`

`probe_browser_doctor` inspects browser availability and any live managed/external CDP endpoint without launching a browser. `close_managed_browser` closes an active managed Chromium session via CDP `Browser.close`, removes `endpoint.json`, and returns the refreshed `BrowserDoctorStatus`.

### Computer-Use (Desktop Automation)
- `probe_computer_doctor() -> ComputerDoctorStatus`
- `request_computer_permission(kind: "screen_recording" | "accessibility") -> ComputerDoctorStatus`
- `list_desktop_windows() -> DesktopWindowInfo[]`
- `list_computer_activity(before: [number, number] | null, limit: number) -> ComputerActivity[]` pages through desktop calls in saved turns. Use the last cursor for older calls. Results only contain tool names, status, time, agent and conversation references.
- `get_thread_computer_scope(threadId: string) -> ThreadComputerScope`
- `set_thread_computer_scope(threadId: string, scope: ThreadComputerScope) -> ThreadComputerScope`
- `get_computer_control_status() -> ComputerControlStatus`
- `emergency_stop_computer() -> { stoppedThreadIds: string[] }`
- `clear_computer_screenshots() -> { deletedCount: number }`

`ComputerDoctorStatus.cuaAvailable` indicates platform and bundled file availability. It does not launch the driver or validate permissions. `computer_status.driver` reports the selected backend as `"cua"` or `"native"`.

`probe_computer_doctor` performs a silent, non-prompting OS permission check (macOS Screen Recording & Accessibility, displays, screenshot cache stats, and global shortcut registration state). `request_computer_permission` triggers the OS permission prompt only on explicit user action.

`ThreadComputerScope` is saved with each thread, including at first send. SQLite v8 stores `full_desktop`, `locked_app` with `appName`, or `paused`. The active `locked_window` scope carries `windowId`, `pid`, `appName` and `title` in memory and persists as `paused`. Reopening Ollie, losing the window, or receiving an inconsistent window identity requires a new selection. Existing threads start paused on upgrade if Computer-Use was enabled. Changing scope preserves warm CLI sessions.

Ollie injects `ollie_computer` only into local non-review turns with desktop control enabled. The MCP suite exposes five read-only tools permitted in Plan mode and nine interactive tools gated by an exclusive lease. The built-in agent additionally excludes `computer_batch`. Interactive tools accept `capture_after` (`"none" | "screenshot" | "snapshot" | "both"`) and `settle_ms`.

- `computer_open_app` accepts an exact application name. Cua selects an in-scope window without requesting focus. Native mode activates an existing window. Cua can also launch a unique installed app after inventory and policy checks unless the scope is locked to a window. Launch arguments, paths and URLs are excluded. `windowReady: false` means a launch was requested and a window is still pending. `computer_focus_window` requests foreground activation and checks focus.
- Cua targets a single authorized window. Use the full element ref from the latest observation or pixel coordinates from a fresh screenshot. Coordinate actions consume their screenshot. Only `capture_scope: "window"` is supported. Open, focus, click and type default to a follow-up snapshot. Submissions and unconfirmed input request evidence even without an explicit capture. `treeChanged` and `imageChanged` describe comparable observations and cannot certify business outcomes such as message delivery.
- A refused, unmodified single left coordinate click with `target_occluded` may trigger one foreground native click after activation, a matching screenshot, exact hit testing and renewed scope checks. Any ambiguity stops recovery. An unverified edit with `submitted: false` means Enter was withheld. A failed follow-up read returns `captureError` alongside the original receipt. Built-in tool cards persist selected metadata such as `code`, `route`, `verified`, `sessionReset` and numeric window IDs. Raw driver replies, window titles and typed text are excluded from those receipts.
- Native retains AX/UIA refs, foreground input, region capture and `capture_scope: "window" | "display"` with scope-dependent fallback.

While a local turn holds an interactive desktop-control lease, the host lazily displays a borderless, non-focusable always-on-top HUD window (`computer-hud`, loading `index.html?hud=computer`) that hides during native screenshot capture and exposes a clickable Stop button invoking `emergency_stop_computer`. Native mouse clicks also trigger a transient, non-activating click-through ripple overlay (`computer-ripple`, loading `index.html?hud=click-ripple`) centered at the clicked logical coordinates via targeted `"ollie://click-ripple"` (`{ button, clicks, seq }`) events; it auto-hides after ~420ms and hides synchronously alongside `computer-hud` during screenshot capture. Pressing the configured global `emergencyStopShortcut` also invokes `emergency_stop_computer`, releasing held inputs, revoking active/queued leases, hiding the HUD, and cancelling affected turns.

### BYOS Accounts & Keychain
- `create_account(input: CreateAccountInput) -> ByosAccount`
- `update_account(accountId: string, label?: string | null, priority?: number | null, enabled?: boolean | null) -> ByosAccount`
- `clear_account_cooldown(accountId: string) -> ByosAccount`
- `delete_account(accountId: string) -> void`
- `launch_account_login_terminal(accountId: string) -> void`

### Native OS Actions (macOS & Windows 11)
- `open_in_ide(path: string, ideId?: string | null) -> void`
- `reveal_in_file_manager(path: string) -> void`

## Events

`ssh_status_changed { identity, connected, agents }` updates every project sharing that verified login and host. A disconnected session requires explicit reconnection.

`computer_control_changed { status: ComputerControlStatus }` reports live desktop-control lease ownership, target app/window, latest persisted screenshot path (`latestScreenshotPath` for live PiP preview), queued turns, and active emergency shortcut to both the main window and the floating `computer-hud` window. `thread_computer_scope_changed { threadId, scope: ThreadComputerScope }` notifies UI components whenever a thread's desktop target scope changes. In addition to `"ollie://event"`, the host emits targeted `"ollie://click-ripple"` (`{ button, clicks, seq }`) events exclusively to the `computer-ripple` overlay window.

The [TypeScript union](../src/ipc/generated.ts) and [Rust enum](../crates/ollie-core/src/types.rs) describe the `type`-tagged messages. Match streaming updates on both `threadId` and `turnId`. Append `turn_delta` text and reasoning, merge `tool_call_updated` by tool ID, and replace the plan on `plan_updated`. Deliver `turn_metadata_updated { threadId, turnId, modelId, reasoningEffort, inferenceSpeed }` immediately once a runner resolves the turn's effective model, reasoning effort, or inference speed (including CLI defaults when thread settings are `null`); merge non-null fields onto the active turn. The `turn_finished` record supersedes buffered updates and includes any backfilled `modelId`, `reasoningEffort`, and `inferenceSpeed` persisted on completion. Deliver approval and question events immediately.
