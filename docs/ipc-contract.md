# Ollie Desktop IPC Contract

All frontend-to-backend communication uses Tauri v2 `invoke(command, args)` and single event channel `listen<EngineEvent>("ollie://event")`. No HTTP/WS loopback server exists.

## Tauri Commands

### Bootstrap & Settings
- `bootstrap_state() -> BootstrapState`
- `update_settings(settings: AppSettings) -> AppSettings`
- `set_keep_awake_mode(mode: KeepAwakeMode) -> { active: boolean, mode: KeepAwakeMode }`

### Projects
- `create_project(input: CreateProjectInput) -> ProjectRecord`
- `update_project(input: UpdateProjectInput) -> ProjectRecord`
- `delete_project(projectId: string) -> void`

### Threads & Turns
- `create_thread(input: CreateThreadInput) -> ThreadRecord`
- `update_thread(input: UpdateThreadInput) -> ThreadRecord`
- `delete_thread(threadId: string) -> void`
- `fork_thread(threadId: string, throughSeq?: number | null) -> ThreadRecord`
- `list_turns(threadId: string) -> TurnRecord[]`
- `send_message(input: SendMessageInput) -> TurnRecord`
- `steer_turn(threadId: string, note: string) -> void`
- `cancel_turn(threadId: string) -> void`
- `stage_attachment(sourcePath: string) -> AttachmentRef`

### Approvals & QuestionGate
- `resolve_approval(approvalId: string, decision: ApprovalDecision, reason?: string | null) -> ApprovalRequest`
- `answer_question(questionId: string, answer: string) -> QuestionRequest`

### Git Worktree & Hidden-Ref Snapshots
- `get_thread_diff(threadId: string, turnSeq?: number | null) -> WorktreeDiffResponse`
- `revert_thread_to_turn(threadId: string, turnSeq: number) -> ThreadRecord`
- `land_worktree(threadId: string, targetBranch?: string | null, commitMessage?: string | null) -> LandWorktreeResult`

### Search (SQLite FTS5)
- `search_threads(query: string, limit?: number | null) -> SearchHit[]`

### Agents & Doctor
- `run_agent_doctor() -> AgentDoctorItem[]`
- `refresh_agent_models(agentId: string, force?: boolean) -> RefreshAgentModelsResponse`
- `upsert_custom_agent(config: CustomAgentConfig) -> CustomAgentConfig`
- `delete_custom_agent(agentId: string) -> void`

### BYOS Accounts & Keychain
- `create_account(input: CreateAccountInput) -> ByosAccount`
- `update_account(accountId: string, label?: string | null, priority?: number | null, enabled?: boolean | null) -> ByosAccount`
- `clear_account_cooldown(accountId: string) -> ByosAccount`
- `delete_account(accountId: string) -> void`
- `launch_account_login_terminal(accountId: string) -> void`

### Native OS Actions (macOS & Windows 11)
- `open_in_ide(path: string, ideId?: string | null) -> void`
- `reveal_in_file_manager(path: string) -> void`
