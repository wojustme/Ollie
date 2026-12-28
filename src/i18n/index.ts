import { createContext, useContext } from "react";
import type { AppSettings, TokenUsage } from "../ipc/types";

export type Locale = AppSettings["locale"];

const enUS = {
  appTitle: "Ollie",
  previewMode: "Preview",
  // Sidebar
  newChat: "New Chat",
  newDirectChat: "New Direct Chat",
  newProjectThread: "New Project Thread",
  newThread: "New Thread",
  draftDirectTitle: "New Chat",
  draftProjectTitle: "New Thread",
  newProject: "New Project",
  sshLocation: "Project location",
  sshLocal: "Local",
  sshRemote: "Remote SSH",
  sshCommand: "Connect to SSH host…",
  sshHostList: "Select an SSH host",
  sshManual: "Enter manually",
  sshConfig: "Host aliases from ~/.ssh/config",
  sshProjectHint: "Git and your selected agent will run on the remote host.",
  sshProxy: "Codex proxy",
  sshProxyToggle: "Use a local proxy for remote Codex",
  sshProxyHint: "During each turn, SSH forwards HTTPS traffic for OpenAI and ChatGPT only. Codex credentials stay on the remote host. Git uses its own network settings.",
  sshProxyBuiltIn: "Built-in proxy",
  sshProxyBuiltInHint: "Ollie connects through this computer’s network. No proxy app is required.",
  sshProxyCustom: "Local HTTP proxy",
  sshProxyPort: "HTTP CONNECT port on this computer",
  sshProxyInvalid: "Enter a port number from 1 to 65535.",
  sshProxyOff: "Off",
  sshHost: "Host name, IP or SSH alias",
  sshUser: "User",
  sshPort: "Port",
  sshDefault: "SSH default",
  sshAuthHint: "Uses OpenSSH keys, ssh-agent or configured Kerberos (GSSAPI). Leave user and port blank to inherit your SSH configuration.",
  sshInvalid: "Check the host, user and port (1–65535).",
  sshConnect: "Connect",
  sshConnecting: "Connecting and checking the Linux environment…",
  sshVerify: "Verify host identity",
  sshFingerprint: "Host key fingerprint",
  sshTrustHint: "Check the complete fingerprint with your administrator or server console before trusting this host.",
  sshTrust: "Trust and connect",
  sshMismatch: "Host identity could not be verified. Check the host with your administrator and retry using system SSH.",
  sshInstall: "Install and continue",
  sshInstallTitle: "Set up the remote helper",
  sshInstallHint: "Install the Ollie helper in the remote user’s home directory to manage Git worktrees and run agents over SSH. No administrator access is needed.",
  sshInstalling: "Installing the remote helper…",
  sshRepoTitle: "Open a remote repository",
  sshChangeHost: "Switch host",
  sshBrowse: "Browse",
  sshParent: "Parent directory",
  sshHome: "Home directory",
  sshNoDir: "No subdirectories. You can also enter an absolute repository path.",
  sshTruncated: "Showing part of the directory. Enter the full path if your repository is missing.",
  sshChoose: "Select repository",
  sshOpen: "Open project",
  sshIsolated: "Isolated Git worktree",
  sshReady: "Connected",
  sshOffline: "Disconnected",
  sshOfflineDraft: "SSH is disconnected. You can keep editing your draft.",
  sshOfflineDiff: "Reconnect to view remote changes.",
  sshReconnect: "Reconnect",
  sshDisconnect: "Disconnect",
  sshDisconnectTitle: "Disconnect from {host}?",
  sshDisconnectHint: "These projects will go offline. History and drafts in this window will remain available.",
  sshBusy: "Stop running tasks on this host before disconnecting.",
  sshWorktree: "Remote worktree",
  sshCopyPath: "Copy remote path",
  sshEmpty: "Ollie will create an isolated Git worktree on {host} when you send your first message.",
  sshFiles: "Sending this message uploads these files to {host}.",
  sshAgentMissing: "Select an agent installed on this host or reconnect after installing one.",
  sshArenaAgents: "Arena needs two different agents installed on this host.",
  sshForkDetail: "Create an isolated remote worktree and replay the conversation through this turn.",
  sshRevert: "Restore the remote worktree to turn #{seq} and discard later conversation history?",
  sshDeleteHint: "Deleting a project or thread leaves its Git worktrees on the remote host.",
  sshDeleteConfirm: "Remove this project and all its conversation history?",
  sshDeleteThread: "Delete this conversation?",
  sshBack: "Back",
  sshNext: "Draft the next message…",
  sshPrompt: "Describe a task for the agent on this host…",
  directChats: "Direct Chats",
  directChat: "Direct Chat",
  directChatHint: "Standalone chat without a bound Git project",
  noDirectChats: "No direct chats yet",
  projects: "Projects",
  noProjects: "No projects yet",
  noProjectsCompactHint: "Add a project to bind a Git repo & worktrees",
  noThreadsInProject: "No active threads",
  archivedThreads: "Archived",
  pinThread: "Pin",
  unpinThread: "Unpin",
  archiveThread: "Archive",
  unarchiveThread: "Restore",
  deleteThread: "Delete",
  projectSettings: "Project Settings",
  search: "Search",
  commandPalette: "Command Palette",
  accounts: "Accounts (BYOS)",
  agentsDoctor: "Agents & Doctor",
  settings: "Settings",
  // Header & Tabs
  tabChat: "Chat",
  tabDiff: "Diff",
  tabApprovals: "Approvals",
  tabArena: "Arena",
  tabAgents: "Agents",
  openInIde: "Open in IDE",
  revealInFolder: "Reveal in File Manager",
  keepAwake: "Keep Awake",
  keepAwakeAuto: "Auto",
  keepAwakeOn: "On",
  keepAwakeOff: "Off",
  themeLight: "Light",
  themeDark: "Dark",
  themeSystem: "System",
  renameThreadHint: "Click to rename thread",
  // Conversation
  emptyChatTitle: "Start a multi-agent session",
  emptyProjectDraftTitle: "Start a session in {project}",
  emptyChatSubtitle:
    "Pick an agent, model, and execution mode below. Switch agents mid-thread with automatic Native Resume or Replay Folded handoff.",
  emptyDirectChatTitle: "Start a direct chat",
  emptyDirectChatSubtitle:
    "Chat directly with any installed agent without binding a repository. Attachments, MCP tools, Browser-Use, and mid-chat agent switching all work here.",
  noThreadSelectedTitle: "Select or create a thread",
  noThreadSelectedSubtitle:
    "Start a Direct Chat right away or pick a project thread from the sidebar to collaborate with Codex, Claude, Antigravity, or DSH.",
  jumpToBottom: "Jump to bottom",
  performanceMode: "Performance mode",
  eco: "Energy saver",
  ecoDetail: "1 task, 15 updates/s. Reduced motion and smaller diff cache.",
  balanced: "Balanced",
  balancedDetail: "2 tasks, 30 updates/s. Uses Eco on Mac battery power.",
  performance: "High performance",
  performanceDetail: "4 tasks, 60 updates/s. Preload models and the next diff.",
  loadingHistory: "Loading conversation…",
  preparingTurn: "Queued or preparing…",
  sendFailed: "Could not send. {reason}",
  handoffPending: "{to} will receive conversation context from {from} on send.",
  handoffFrom: "Context from {agent}",
  review: "Review",
  reviewBy: "Ask {agent} for a read-only review of #{seq}",
  reviewOf: "Read-only review of #{seq}",
  reviewScope: "The reviewer receives this turn’s request, follow-ups, answer, attachment names, types and sizes, and a limited patch if available. Original files and tool logs are excluded.",
  reviewOnce: "Auto-review",
  reviewOnceDetail: "After this turn succeeds, call {agent} once for a read-only review.",
  reviewUnavailable: "Install and enable {agent} to review this turn.",
  reviewQueued: "{agent} review of #{seq} queued…",
  reviewing: "{agent} reviewing #{seq} in read-only mode…",
  reviewSkipped: "Skipped review of #{seq}. {reason}",
  reviewFailed: "Could not start review. {reason}",
  reviewStart: "Start review",
  reviewDraft: "Draft a follow-up for the author while the review runs…",
  sourceTurn: "Go to turn #{seq}",
  retryLoad: "Retry loading",
  loadingDiff: "Loading changes…",
  unrenderablePatch: "No text preview for this file",
  expandBlock: "Expand code",
  reasoning: "Reasoning",
  toolCalls: "Tool Calls",
  planProgress: "Plan Progress",
  userSpeaker: "You",
  reEdit: "Re-edit",
  turnReasoningMeta: "Reasoning {effort}",
  turnReasoningDefault: "Reasoning default",
  turnSpeedMeta: "Speed {speed}",
  turnSpeedDefault: "Speed default",
  turnStatusRunning: "Running",
  turnStatusCompleted: "Completed",
  turnStatusCancelled: "Cancelled",
  turnStatusFailed: "Failed",
  turnNavigator: "Turn Navigator",
  turnNavCounter: "Turn {seq} / {total}",
  turnNavClickHint: "Click tick to jump",
  turnNavKeyHint: "↑ ↓ Browse turns",
  turnNavLoading: "Loading turn preview…",
  turnNavEmptyPrompt: "(No message text)",
  thinkingAndProgress: "Thinking & Progress",
  thinkingLiveUpdating: "Live updating",
  thinkingProcessRecord: "Process log",
  processNotes: "Process Notes",
  taskPlan: "Plan",
  toolOperationsSingle: "1 tool operation",
  toolOperationsCount: "{count} tool operations",
  toolsRunningCount: "{count} running",
  toolInputSummary: "Input summary",
  toolOutputPreview: "Output preview",
  toolRecorded: "Recorded",
  toolDenied: "Denied",
  toolWaiting: "Waiting for details…",
  toolNoDetails: "No details were saved for this operation.",
  toolNoOutput: "No output was recorded.",
  subAgentActivity: "Subagent activity",
  subAgentActivityHint: "This event records a status change. It contains no task text or result.",
  subAgentCollaboration: "Subagent collaboration",
  workingOnTask: "Working on task...",
  nativeResume: "Native Resume",
  replayFolded: "Replay Folded",
  forkFromTurn: "Fork",
  forkDetail: "Fork through this turn. Use a native session when possible or replay the selected history.",
  forking: "Creating fork…",
  nativeForkCreated: "Created native fork “{title}”.",
  replayForkCreated: "Created “{title}”. The new thread will replay the selected history.",
  forkFailed: "Could not fork this thread. {reason}",
  revertToTurn: "Revert",
  snapshotUnavailable: "The Git snapshot required for this action is unavailable at this point.",
  confirmRevert: "Confirm Revert?",
  cancel: "Cancel",
  confirm: "Confirm",
  steeringNote: "Steer",
  cancelledLabel: "Cancelled",
  runningLabel: "Running…",
  viewTurnDiff: "View turn diff",
  copyCode: "Copy",
  copyReply: "Copy reply",
  copied: "Copied",
  turnElapsed: "Elapsed {duration}",
  turnTokenStats: "In {input} · Out {output} · Total {total} tokens",
  turnStatsTooltip: "Input: {input} · Output: {output} · Total: {total} tokens{cache}{cost}",
  turnStatsTooltipCacheRead: " · Cache read: {count}",
  turnStatsTooltipCacheWrite: " · Cache write: {count}",
  turnStatsTooltipCost: " · Cost: {cost}",
  // Composer
  composerPlaceholder: "Describe your task, reference a folder, or attach files…",
  chatConfig: "Chat settings",
  chatConfigFlow: "Agent → Model → Reasoning effort / Speed",
  chatConfigModels: "Model and reasoning",
  chatConfigCount: "{count} models available",
  chatConfigFollowing: "Follows agent",
  chatConfigUnlisted: "Not listed by CLI",
  chatConfigMissing: "The CLI did not list this saved model. Check its ID or choose another model.",
  chatConfigEffort: "Reasoning effort",
  chatConfigSpeed: "Inference speed",
  chatConfigEffortHelp: "How much effort the model spends reasoning",
  chatConfigSpeedHelp: "Speed tiers offered by the provider",
  chatConfigDefault: "Model default",
  chatConfigAuto: "Default effort",
  chatConfigAutoSpeed: "Default speed",
  chatConfigUnsupported: "Not supported",
  chatConfigRecommended: "Recommended",
  chatConfigApply: "Apply",
  chatConfigClose: "Close chat settings",
  chatConfigScope: "Saved for future messages in this chat only",
  composeTools: "Attachments and review",
  composePermissions: "Permissions",
  composeFolder: "Insert folder path",
  composeFormat: "Format text",
  composeBold: "Bold",
  composeItalic: "Italic",
  composeCode: "Inline code",
  composeList: "Bulleted list",
  composeOrderedList: "Numbered list",
  composeQuote: "Quote",
  composeCodeBlock: "Code block",
  composeExpand: "Expand",
  composeMaximize: "Expand editor",
  composeRestore: "Restore editor",
  composerSteerPlaceholder: "Turn is running — send a steering note to guide the agent…",
  send: "Send",
  steer: "Steer",
  stop: "Stop",
  attachFiles: "Attach files",
  attachmentCount: "Attachments ({count})",
  attachBusy: "Wait for the current operation to finish before attaching files.",
  attachmentsLimit: "Up to 8 files, 8 MiB each, 12 MiB total.",
  attachmentFailed: "Could not attach files. {reason}",
  removeAttachment: "Remove {name}",
  imageAttachment: "Image",
  audioAttachment: "Audio",
  mediaViaPath: "Sent as a file path",
  mediaByCapability: "Sent as media when supported by the CLI",
  stagingFiles: "Attaching files…",
  modePlan: "Plan",
  modeSupervised: "Ask for approval",
  modeAcceptEdits: "Accept edits",
  modeAuto: "Full access",
  modePlanDesc: "Read-only research & planning",
  modeSupervisedDesc: "Ask before edits and restricted commands",
  modeAcceptEditsDesc: "Auto-allow workspace file edits",
  modeAutoDesc: "Auto-approve tools, MCP, and extra permissions",
  modeAcpEditsDesc: "Edit workspace files, ask before commands",
  modeAcpAutoDesc: "Auto-approve edits, commands, and MCP tools",
  modeScope: "In Full access, local tool, MCP, and turn permission requests are auto-approved. Plan, reviews, and SSH remain restricted.",
  modeAgyScope: "In Full access, local tool and MCP approvals are granted automatically. Explicit CLI deny rules still apply.",
  modeDshScope: "In Full access, local tool and MCP approvals are granted automatically. In other modes, commands require approval when network isolation is unavailable.",
  modeStdioScope: "This custom command does not support interactive approvals. Its own settings apply.",
  modeCappedByProject: "Project limit",
  effortAuto: "Thinking: Auto",
  effortDefault: "Follow Agent Default",
  effortNone: "Off (None)",
  effortLow: "Low",
  effortMedium: "Medium",
  effortHigh: "High",
  effortXhigh: "Extra High",
  effortMax: "Max",
  effortUltra: "Ultra",
  effortPersistent: "Persistent",
  speedAuto: "Speed: Auto",
  speedDefault: "Follow Agent Default",
  speedStandard: "Standard",
  speedFast: "Fast",
  modelDefault: "Default model",
  modelFollowAgent: "Follow Agent Default",
  customModelOption: "Custom model ID…",
  customModelPlaceholder: "Enter custom model ID…",
  // Approvals & Questions
  approvalsInbox: "Pending Approvals",
  questionsInbox: "Pending Questions",
  noApprovalsTitle: "All clear",
  noApprovalsSubtitle:
    "No pending tool approvals or agent questions. Fail-closed gates will appear here and inline in the active thread.",
  riskLow: "Low Risk",
  riskMedium: "Medium Risk",
  riskHigh: "High Risk",
  allowOnce: "Allow once",
  allowAllTurn: "Allow all this turn",
  allowAllTurnHint: "Allow this tool call and all remaining tool calls in the current turn",
  allowAlways: "Allow Always",
  allowTurn: "Allow for this turn",
  turnPermissions: "Additional permissions",
  turnPermissionHint: "Applies to all remaining actions in this turn. Directories include their contents.",
  turnPermissionReason: "Agent’s reason",
  turnPermissionEnvironment: "Environment",
  turnPermissionCwd: "Working directory",
  turnPermissionRead: "Read",
  turnPermissionWrite: "Read and write",
  turnPermissionNetwork: "Network access to any destination",
  deny: "Deny",
  showDetails: "Details",
  hideDetails: "Hide Details",
  questionSubmit: "Submit Answer",
  freeTextPlaceholder: "Or enter a custom answer…",
  jumpToThread: "Open Thread",
  approvalShortcutsHint: "A Allow once · T All this turn · Shift+A Always · D Deny",
  approvalOnceShortcutsHint: "A Allow once · T All this turn · D Deny",
  // Diff
  liveWorkingTree: "Live Working Tree",
  turnSnapshot: "Turn #{seq} Snapshot",
  refreshDiff: "Refresh",
  landWorktree: "Land Worktree",
  landWorktreeTitle: "Merge Worktree to Target Branch",
  targetBranch: "Target Branch",
  commitMessage: "Commit Message",
  landAction: "Merge & Land",
  noDiffChanges: "No diff changes in this view",
  noDiffSubtitle: "Working tree matches the base ref cleanly.",
  directChatNoDiffTitle: "No Git workspace for Direct Chat",
  directChatNoDiffSubtitle:
    "Direct chats run in an isolated scratch directory without a bound Git repository, so file diffs and worktree merges are unavailable.",
  backToChat: "Back to Chat",
  filesChanged: "{count} files",
  // Arena
  arenaTitle: "Dual-Agent Arena",
  arenaDirectChat: "Direct Chat (No Project)",
  arenaCompareExisting: "Compare Existing",
  arenaLaunchNew: "Parallel Run",
  arenaPromptPlaceholder:
    "Enter a prompt to run simultaneously on two agents in isolated worktrees…",
  arenaDirectPromptPlaceholder:
    "Enter a prompt to compare two agents side by side in Direct Chat…",
  arenaStartRun: "Run Arena",
  arenaLeftPane: "Agent A",
  arenaRightPane: "Agent B",
  selectThread: "Select thread…",
  // Modals
  createProject: "Create Project",
  editProject: "Edit Project",
  projectName: "Project Name",
  repoPath: "Repository Path",
  browseFolder: "Browse…",
  defaultAgent: "Default Agent",
  defaultModel: "Default Model",
  defaultEffort: "Thinking Effort",
  defaultSpeed: "Inference Speed",
  defaultExecutionMode: "Default Execution Mode",
  maxExecutionMode: "Max Execution Mode Ceiling",
  noCeiling: "No limit",
  worktreePolicy: "Worktree Policy",
  worktreeIsolated: "Isolated Git Worktree (Recommended)",
  worktreeInPlace: "Shared In-Place Working Tree",
  systemPrompt: "Project System Prompt",
  saveChanges: "Save Changes",
  deleteProject: "Delete Project",
  // Accounts BYOS
  byosTitle: "BYOS Account Pool",
  byosSubtitle:
    "Manage isolated per-account credential homes, priorities, cooldowns, and OS keychain secrets.",
  addAccount: "Add Account",
  accountLabel: "Label",
  accountPriority: "Priority",
  apiKeyOptional: "API Key (stored in OS Keychain, optional)",
  cooldownActive: "Cooldown",
  clearCooldown: "Clear Cooldown",
  launchLogin: "Login Terminal",
  enabled: "Enabled",
  disabled: "Disabled",
  noAccounts: "No BYOS accounts configured yet.",
  // Agents & Doctor
  agentsTitle: "Agents & Runtime Doctor",
  agentsManageTitle: "Agents",
  builtinAgentsTitle: "Built-in CLI Agents",
  builtinAgentsHint: "Auto-detected from your local PATH and environment",
  customAgentsShort: "Custom",
  editCustomAgent: "Edit Custom Agent",
  defaultBadge: "Default",
  setAsDefault: "Set Default",
  agentDefaultUpdated: "Default agent set to {name}",
  byosAccountsCount: "{count} accounts",
  modelsCount: "{count} models",
  showAllModels: "Show all {count}",
  collapse: "Collapse",
  noCustomAgentsHint: "No custom ACP / Stdio agents registered yet.",
  filterAgentsPlaceholder: "Filter agents…",
  agentTabOverview: "Overview & Path",
  agentTabModels: "Models & Thinking",
  agentTabAccounts: "BYOS Accounts",
  binaryPathOverride: "Binary Path Override",
  binaryPathOverrideHint: "Leave empty to auto-detect from PATH; save to re-probe immediately.",
  resetAutoDetect: "Reset to Auto",
  savePath: "Save Path",
  nativeCapabilities: "Native Capabilities",
  noSpeedTierHint: "Not supported by this CLI (auto-hidden)",
  noEffortParamHint: "No thinking effort parameter (auto-hidden)",
  addCustomModel: "Add Model",
  customModelSlugPlaceholder: "Model ID / slug (e.g. my-proxy/model)",
  customModelNameOptional: "Display name (optional)",
  customModelBadge: "Custom",
  modelAddedToast: "Added custom model {id}",
  binaryOverrideSaved: "Updated binary path for {name}",
  agentHiddenToast: "{name} hidden from selectors",
  agentEnabledToast: "{name} enabled",
  noAgentAccountsHint: "Using host default CLI login. Add isolated BYOS accounts below for multi-subscription rotation & 429 cooldown failover.",
  manageByosAccounts: "Manage BYOS Accounts",
  recommendedEffort: "Recommended",
  refreshModels: "Refresh Models",
  modelsLiveBadge: "Live",
  modelsFallbackBadge: "Preset",
  loadingModels: "Fetching live models…",
  runDoctor: "Run Doctor",
  checking: "Checking…",
  installed: "Installed",
  notInstalled: "Missing",
  detectingAgents: "Detecting installed agents…",
  noInstalledAgents: "No agents installed",
  noInstalledAgentsHint:
    "No installed CLI agents were found in your PATH. Open Agents to inspect status or configure a custom binary path.",
  openAgentsManager: "Open Agents Manager",
  manageAgentsLink: "Manage agents…",
  savedAgentMissingHint:
    "The saved agent is not installed or disabled on this machine. Pick an installed agent or configure its binary path.",
  accountAgent: "Agent",
  installToSetDefault: "Install and enable this agent first to set as default",
  customAgents: "Custom Agents (ACP / Stdio)",
  addCustomAgent: "Register Custom Agent",
  agentIdLabel: "Agent ID",
  displayNameLabel: "Display Name",
  protocolLabel: "Protocol",
  commandLabel: "Command (space-separated)",
  envAllowlistLabel: "Env Allowlist (comma-separated)",
  register: "Register",
  // MCP & Browser-Use
  agentsModeCli: "CLI Agents",
  agentsModeMcp: "MCP, Browser & Computer",
  browserUseTitle: "Built-in Browser-Use",
  browserUseSubtitle:
    "Pure Rust CDP browser automation exposed as a built-in MCP server to all agents.",
  browserUseBuiltinBadge: "ollie_browser · 17 tools",
  browserUseEnabledToast: "Built-in Browser-Use enabled",
  browserUseDisabledToast: "Built-in Browser-Use disabled",
  chromeSession: "Current Chrome session",
  chromeIntro: "Use your open tabs and signed-in accounts. Chrome may ask you to allow access.",
  chromeConnect: "Connect to current Chrome",
  chromeReconnect: "Reconnect",
  chromeDisconnect: "Disconnect",
  chromeDisabled: "Enable Browser-Use to connect to Chrome.",
  chromeWaiting: "Connecting… If Chrome asks for permission to debug, choose Allow.",
  chromeConnected: "Connected",
  chromeConnectedExtension: "Connected · Extension v{version}",
  chromeConnectedExtensionNoVersion: "Connected · Extension",
  chromeConnectedRemote: "Connected · Remote debugging",
  chromePauseConnection: "Disconnect",
  chromeTemporary: "This connection temporarily overrides your browser settings. Chrome stays open when you disconnect or quit Ollie.",
  chromeExtensionConnectedHint:
    "Connected via the Ollie Chrome Extension. No debugger banner while idle; attaches on demand and auto-detaches after 15s idle. Chrome stays open when you disconnect or quit Ollie.",
  chromeExtensionIntro:
    "Install the Ollie Chrome Extension to reuse your open tabs and signed-in accounts automatically—no remote debugging setup required.",
  chromeExtensionPausedHint:
    "Chrome Extension auto-connect is disabled in Advanced Settings. Re-enable it below or connect via remote debugging.",
  chromeAutoNewTabOption: "Auto new tab in 'Ollie' group (Recommended)",
  chromeAutoNewTabDesc:
    "Opens a dedicated tab in the blue 'Ollie' group without disrupting your current page",
  chromeExtensionAutoTabHint:
    "Agents automatically open a fresh tab in the blue 'Ollie' tab group on first use and can also inspect or switch to other open tabs.",
  chromeExtensionPinnedTabHint:
    "Pinned to this starting tab. Switch back to the auto 'Ollie' group option anytime to avoid reusing an existing tab.",
  chromeExtPanelTitle: "Ollie Chrome Extension",
  chromeNativeHostReady: "Native Host registered",
  chromeExtDisabledBadge: "Auto-connect off",
  chromeExtDirLabel: "Extension folder",
  chromeOpenExtensionDir: "Open extension folder",
  chromeExtensionDirOpened: "Opened extension folder: {dir}",
  chromeExtensionDirOpenFailed: "Failed to open extension folder: {reason}",
  chromeReconnectExtension: "Reconnect extension",
  chromeReconnectWaitingToast:
    "Extension listener active. Waiting for Chrome extension to connect…",
  chromeExtStep1Prefix: "Open",
  chromeExtStep1Suffix: "in Chrome and enable Developer Mode.",
  chromeExtStep2:
    "Click \"Load unpacked\" and select the opened extension folder.",
  chromeExtStep3:
    "Auto-connects immediately without restarting Ollie.",
  chromeFallbackToggle:
    "Use chrome://inspect remote debugging without extension (fallback)",
  chromeConnectRemote: "Connect via remote debugging",
  chromeLost: "Connection lost",
  chromeLostHint: "Browser tools are paused. Reconnect to Chrome or disconnect to restore your previous settings.",
  chromeLostBanner:
    "Connection to your Chrome session was lost. Browser tools are paused and Ollie will not silently launch an empty Chrome—reconnect Chrome or click Disconnect to restore managed browser settings.",
  chromeUnavailable: "Ollie couldn’t find a Chrome session with remote debugging enabled.",
  chromeUnconfirmed: "Chrome didn’t accept the connection. Try again and allow debugging if prompted.",
  chromeSetup: "Open this address in Chrome, enable remote debugging, then reconnect.",
  chromeStartingTab: "Starting tab",
  chromeChooseTab: "Choose a tab",
  chromeUntitled: "Untitled tab",
  chromeRefreshTabs: "Refresh tabs",
  chromeTabHint: "Choosing a starting tab keeps Chrome in the background. Agents can also use other tabs. At the top of the selected page or the page in use, Ollie shows its name, desktop PID and connection or activity status.",
  chromeTabClosed: "The selected tab has closed. Choose another tab.",
  chromeNoTabs: "No tabs available",
  chromeOpenTab: "Open a webpage in Chrome, then refresh the list.",
  chromeCheckExtension: "Check Extension",
  chromeCheckingExtension: "Checking…",
  chromeCheckBadgeReady: "Installed & Ready",
  chromeCheckBadgeAttention: "Needs Attention",
  chromeCheckBadgeNotInstalled: "Not Installed",
  chromeCheckShowDetails: "Details",
  chromeCheckHideDetails: "Hide",
  chromeCheckSummaryAllPassed: "All {total} checks passed",
  chromeCheckSummaryPartial: "{passed}/{total} checks passed",
  chromeCheckLatency: "{ms} ms",
  chromeCheckLiveChip: "Chrome · Live connected",
  chromeCheckChipEnabled: "Enabled",
  chromeCheckChipDisabled: "Disabled",
  chromeCheckChipUnregistered: "Unregistered ID",
  chromeCheckChipUnpacked: "Unpacked",
  chromeCheckChipPacked: "Packed (.crx)",
  chromeCheckCheckedAt: "Checked {time}",
  chromeCheckExpectedVersion: "Expected v{version}",
  chromeCheckFailed: "Extension check failed: {reason}",
  chromeCheckToastReady: "Chrome extension ready ({browser} · {ms} ms)",
  chromeCheckToastReadySimple: "Chrome extension is installed and ready",
  chromeCheckToastNotInstalled:
    "Ollie Chrome Extension was not detected in browser profiles",
  chromeCheckToastAttention:
    "Extension check found {issues} item(s) needing attention",
  chromeCheckItemExtensionFiles: "Extension files",
  chromeCheckItemNativeHost: "Native Host",
  chromeCheckItemBrowserInstall: "Browser install",
  chromeCheckItemBridgeServer: "Bridge listener",
  chromeCheckItemLiveConnection: "Live connection",
  chromeCheckCodeFilesReady: "Local extension files & manifest are up to date",
  chromeCheckCodeFilesMissing: "Local extension files are missing or outdated",
  chromeCheckCodeHostRegistered: "Native Messaging manifest registered",
  chromeCheckCodeHostPathMismatch:
    "Native Host path points to a different Ollie binary",
  chromeCheckCodeHostNotRegistered: "Native Messaging manifest not registered",
  chromeCheckCodeInstallEnabled: "Installed and enabled in browser",
  chromeCheckCodeInstallDisabled: "Installed in browser, but currently disabled",
  chromeCheckCodeInstallUnregisteredId:
    "Detected unregistered extension ID (possible off-store .crx)",
  chromeCheckCodeInstallNotInstalled:
    "Not detected in scanned browser profiles",
  chromeCheckCodeBridgeListening: "Local extension bridge listener is active",
  chromeCheckCodeBridgeDisabled: "Extension bridge is disabled in settings",
  chromeCheckCodeBridgePaused: "Extension auto-connect is paused",
  chromeCheckCodeBridgeNotListening:
    "Local extension bridge listener is not running",
  chromeCheckCodeLiveConnectedMetrics:
    "Live ping {ms} ms · {tabs} open tab(s)",
  chromeCheckCodeLiveConnectedPing: "Live ping {ms} ms",
  chromeCheckCodeLiveConnected: "Live extension connection active",
  chromeCheckCodeLiveInstalledNotConnected:
    "Installed and enabled, waiting for connection",
  chromeCheckCodeLivePaused: "Live connection paused",
  chromeCheckCodeLiveDisconnected: "Extension is not connected yet",
  chromeCheckHintFilesMissing:
    "Click \"Open extension folder\" to re-sync v{version} into {dir}.",
  chromeCheckHintHostPathMismatch:
    "Click \"Reconnect extension\" or restart Ollie so the Native Host points to this running app.",
  chromeCheckHintHostNotRegistered:
    "Click \"Reconnect extension\" or restart Ollie to write com.ollie.browser_bridge.json automatically.",
  chromeCheckHintInstallDisabled:
    "Enable the Ollie extension in chrome://extensions. If Chrome disabled an off-store .crx package, remove the .crx extension first, turn on Developer Mode, and click \"Load unpacked\" with {dir}.",
  chromeCheckHintInstallUnregisteredId:
    "This extension ID does not match Ollie’s built-in allowlist ({expectedId}), so Chrome rejects Native Messaging. Remove any off-store .crx extension and load the unpacked folder from {dir} instead (or add its ID under Additional allowed Chrome Extension IDs below).",
  chromeCheckHintInstallNotInstalled:
    "Open chrome://extensions in Chrome, turn on Developer Mode, click \"Load unpacked\", and select {dir}.",
  chromeCheckHintBridgeDisabled:
    "Keep Built-in Browser-Use enabled and turn on \"Allow Chrome Extension auto-connect\" in Advanced Settings below.",
  chromeCheckHintBridgePaused:
    "Click \"Reconnect extension\" to resume accepting extension connections.",
  chromeCheckHintBridgeNotListening:
    "Click \"Reconnect extension\" or restart Ollie to start the local bridge listener.",
  chromeCheckHintLiveInstalledNotConnected:
    "Make sure Chrome is open, reload the Ollie extension in chrome://extensions, or click \"Reconnect extension\".",
  chromeCheckHintLivePaused:
    "Click \"Reconnect extension\" to re-establish live communication.",
  chromeCheckHintLiveDisconnected:
    "Load the unpacked extension folder in Chrome and it will connect automatically without restarting Ollie.",
  browserDoctorNotDetected: "No Chromium browser detected",
  browserDoctorNotDetectedHint:
    "Install Google Chrome, Microsoft Edge, or Brave, or configure a custom browser binary path in Advanced Settings below.",
  browserDoctorChecking: "Detecting local browser & managed session…",
  browserStatusRunningVisible: "Running (Visible)",
  browserStatusRunningHeadless: "Running (Headless)",
  browserStatusIdle: "Idle",
  browserRefresh: "Refresh",
  browserClose: "Close Browser",
  browserProfileDirLabel: "Persistent Profile",
  browserActiveEndpointLabel: "Active CDP",
  browserWindowModeLabel: "Browser Window Mode",
  browserModeVisible: "Visible Managed Window",
  browserModeVisibleRecommended: "Recommended",
  browserModeVisibleDesc:
    "Reuses the persistent profile ({profileDir}) to keep logins and lets you manually complete sign-ins or CAPTCHAs.",
  browserModeHeadless: "Headless Background",
  browserModeHeadlessDesc:
    "Runs silently in the background without opening a visible window; automatically cleaned up on app exit.",
  browserAdvancedToggle: "Advanced Settings",
  browserAdvancedCustomized: "Customized",
  browserExtensionSectionLabel: "Chrome Extension Bridge",
  browserExtensionEnabledLabel: "Allow Chrome Extension auto-connect",
  browserExtensionEnabledDesc:
    "Automatically accept Native Messaging connections from the Ollie Chrome Extension when Chrome is running.",
  browserExtensionGroupTabsLabel: "Group new tabs in the 'Ollie' tab group",
  browserExtensionGroupTabsDesc:
    "Automatically organize agent-created tabs into a blue 'Ollie' tab group in the current Chrome window.",
  browserCustomExtensionIdsLabel:
    "Additional allowed Chrome Extension IDs (Optional)",
  browserCustomExtensionIdsPlaceholder:
    "One per line or comma-separated (32-char a–p IDs)",
  browserCustomExtensionIdsHint:
    "For self-signed or unpacked builds with a custom Extension ID. Each ID must be 32 lowercase letters (a–p).",
  browserExtensionIdInvalid:
    "Invalid Chrome Extension ID \"{id}\": each ID must be 32 letters from a–p.",
  browserViewportLabel: "Viewport Size (px)",
  browserViewportWidthLabel: "Width",
  browserViewportHeightLabel: "Height",
  browserBinaryPathLabel: "Custom Browser Binary Path (Optional)",
  browserBinaryPathPlaceholder:
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  browserBinaryPathHint:
    "Leave empty to auto-detect Chrome, Edge, Brave, or Chromium.",
  browserCdpEndpointLabel: "External CDP Endpoint URL (Optional)",
  browserCdpEndpointPlaceholder:
    "http://127.0.0.1:9222 or ws://127.0.0.1:9222/devtools/browser/...",
  browserCdpEndpointHint:
    "Attach to an existing Chromium remote debugging endpoint instead of launching a managed browser.",
  browserSaveSettings: "Save Settings",
  browserResetAdvanced: "Reset Defaults",
  browserSettingsSavedToast: "Browser-Use settings saved",
  browserViewportInvalid: "Viewport width and height must be between 320 and 7680 px.",
  browserCdpInvalid:
    "External CDP endpoint must start with http:// or ws://.",
  browserClosedToast: "Managed browser closed",
  browserDoctorFailed: "Browser probe failed: {reason}",
  browserCloseFailed: "Failed to close managed browser: {reason}",
  mcpServersTitle: "External MCP Servers",
  mcpServersSubtitle:
    "Register custom Stdio MCP servers to extend all agents with extra local or remote tools.",
  mcpServersCount: "{enabled}/{total} active",
  mcpAddServer: "Add MCP Server",
  mcpEditServer: "Edit MCP Server",
  mcpServerIdLabel: "Server ID (Slug)",
  mcpServerIdPlaceholder: "filesystem",
  mcpServerIdHint:
    "Letters, digits, underscores, or hyphens ([a-zA-Z0-9_-]+). Reserved: ollie_browser, ollie_computer.",
  mcpServerNameLabel: "Display Name",
  mcpServerNamePlaceholder: "Filesystem MCP",
  mcpServerCommandLabel: "Command",
  mcpServerCommandPlaceholder: "npx or /usr/local/bin/my-mcp",
  mcpServerArgsLabel: "Arguments",
  mcpServerArgsPlaceholder:
    "-y @modelcontextprotocol/server-filesystem /path/to/workspace",
  mcpServerArgsHint:
    "Space-separated (quotes supported) or one argument per line.",
  mcpServerEnvLabel: "Environment Variables (Optional)",
  mcpServerEnvPlaceholder: "GITHUB_TOKEN=ghp_...\nLOG_LEVEL=info",
  mcpServerEnvHint: "One KEY=VALUE entry per line.",
  mcpSaveServer: "Save Server",
  mcpEditAction: "Edit",
  mcpDeleteAction: "Delete",
  mcpEnvCount: "{count} env",
  mcpEmptyTitle: "No external MCP servers configured",
  mcpEmptyHint:
    "Enabled built-in and external MCP servers are automatically injected into Codex, Claude Code, Antigravity, and ACP agents (read-only Peer Reviews never receive MCP tools, and mutating tools are blocked in Plan mode).",
  mcpInjectionFootnote:
    "Enabled built-in and external MCP servers auto-inject into Codex, Claude Code, Antigravity, and ACP agents. Peer Reviews stay isolated, and mutating tools are blocked in Plan mode.",
  mcpValidationIdRequired: "Server ID is required.",
  mcpValidationIdFormat:
    "Server ID may only contain letters, digits, underscores, and hyphens ([a-zA-Z0-9_-]+).",
  mcpValidationIdReserved:
    "“ollie_browser” and “ollie_computer” are reserved for built-in Ollie servers.",
  mcpValidationIdDuplicate: "An MCP server with ID “{id}” already exists.",
  mcpValidationNameRequired: "Display name is required.",
  mcpValidationCommandRequired: "Command is required.",
  mcpValidationEnvLine: "Invalid env line “{line}”. Expected KEY=VALUE.",
  mcpServerAddedToast: "Added MCP server “{name}”",
  mcpServerUpdatedToast: "Updated MCP server “{name}”",
  mcpServerDeletedToast: "Removed MCP server “{name}”",
  mcpServerEnabledToast: "Enabled MCP server “{name}”",
  mcpServerDisabledToast: "Disabled MCP server “{name}”",
  mcpEnabledBadge: "Active",
  // Search & Command Palette
  searchPlaceholder: "Search threads and turns (SQLite FTS5)…",
  noSearchResults: "No matching threads or turns.",
  commandPlaceholder: "Type a command or thread title…",
  // Settings
  settingsTitle: "Settings",
  settingsAutoSaved: "All changes are saved automatically",
  done: "Done",
  language: "Language",
  theme: "Theme",
  sendShortcut: "Send Shortcut",
  shortcutEnter: "Enter to send (Shift+Enter newline)",
  shortcutModEnter: "Cmd/Ctrl+Enter to send",
  preferredIde: "Preferred External IDE",
  minimizeToTray: "Minimize to system tray on close",
  runtimeInfo: "Runtime",
  // Design & Workflow UX Additions
  questionGateTitle: "Agent Question",
  cmdGroupAction: "Action",
  cmdGroupView: "View",
  cmdGroupModal: "Dialog",
  cmdGroupPreference: "Preference",
  cmdGroupThread: "Thread",
  cmdViewPrefix: "View: {name}",
  landMergedInto: "Merged into {branch}",
  landCommitSummary: "Commit {commit} · {count} files changed",
  deleteThreadTitle: "Delete conversation?",
  deleteThreadHint: "Conversation history will be permanently deleted.",
  deleteProjectTitle: "Delete this project?",
  deleteProjectHint: "This removes the project and permanently deletes its conversations ({count}), including archived ones. The project directory stays in place.",
  deleteChecking: "Checking working files and branch history…",
  deleteKeep: "Keep worktrees, branches and snapshots",
  deleteKeepRequired: "Cleanup is disabled because at least one worktree has local files, unmerged commits or an unknown status.",
  deleteCleanup: "The clean worktrees, temporary branches and snapshots will be removed.",
  deleteHistoryOnly: "Delete history only",
  deleteProjectKeep: "Delete project and keep files",
  deleteClean: "Clean · merged into the default branch",
  deleteDirty: "Local changes, untracked or ignored files",
  deleteUnmerged: "Commits outside the default branch",
  deleteDirtyUnmerged: "Local files and unmerged commits",
  deleteUnknown: "Unable to verify worktree",
  deleteShared: "No isolated worktree",
  deleteRemote: "Remote worktree kept",
  deleteChatEmpty: "No working files",
  deleteChatFiles: "Working files will be moved here for recovery",
  deleteRecovered: "Files saved in {path}",
  deleteThreadConfirm: "Delete",
  collapseSidebar: "Collapse sidebar",
  expandSidebar: "Expand sidebar",
  navWorkspace: "Workspace",
  splitDiffToggle: "Split Diff",
  diffExpandFull: "Full screen diff",
  diffCollapseSplit: "Side-by-side view",
  diffCloseDrawer: "Close diff panel",
  diffViewUnified: "Unified",
  diffViewSplit: "Split",
  diffQuoteLine: "Reference {file}:L{line} in chat",
  diffQuotedToast: "Referenced {ref} in composer",
  diffToggleFiles: "Toggle file list",
  diffNextHunk: "Next hunk (N)",
  diffPrevHunk: "Previous hunk (P)",
  pendingApprovalBanner: "{count} pending approval(s) in this thread",
  pendingQuestionBanner: "{count} pending question(s) in this thread",
  jumpToApproval: "Review now",
  toolErrorsCount: "{count} failed",
  toolRecoveredErrorsCount: "{count} recovered",
  toolRecoveredErrorsHint: "Intermediate tool call(s) failed, but this turn completed successfully",
  reEditOverwroteDraft: "Replaced previous composer draft",
  reEditBannerSingle: "Re-editing Turn #{seq} — sending will replace this turn and discard its context",
  reEditBannerWithSubsequent: "Re-editing Turn #{seq} — sending will replace it and discard {count} subsequent turn(s)",
  reEditCancel: "Cancel re-edit",
  reEditEditingBadge: "Editing",
  undo: "Undo",
  mentionFilesPlaceholder: "Filter workspace files…",
  mentionFilesEmpty: "No matching files found",
  mentionFilesLoading: "Indexing workspace files…",
  mentionButtonHint: "Mention workspace file (@)",
  slashMenuTitle: "Slash commands",
  slashPlanDesc: "Switch to Plan (read-only) mode",
  slashSupervisedDesc: "Switch to Ask before actions mode",
  slashAutoEditDesc: "Switch to Auto-edit files mode",
  slashFullAccessDesc: "Switch to Full access mode",
  slashDiffDesc: "Toggle Diff panel",
  slashReviewDesc: "Toggle Auto-review for next turn",
  slashForkDesc: "Fork thread from latest turn",
  slashNewDesc: "Start a new chat",
  slashClearDesc: "Clear current input draft",
  slashSettingsDesc: "Open Settings",
  filterModelsPlaceholder: "Filter models…",
  chatConfigInstantScope: "Changes apply immediately for future turns in this chat",
  moreActions: "More actions",
  chatViewLabel: "Chat",
  // Context Usage Ring, Thumbnails, Retry, File Ref, Sidebar Filter & Context Menu
  contextUsageTitle: "Context Window",
  contextUsageUsed: "{used} / {limit} ({pct}%)",
  contextUsageNoLimit: "{used} tokens (latest prompt)",
  contextUsageCacheHit: "Cache hit",
  contextUsageTotalTokens: "Thread total",
  contextUsageTotalCost: "Est. cost",
  contextUsageHighHint: "Context is getting full. Consider starting a fresh thread or forking.",
  contextUsageNewChat: "Start new chat",
  lightboxClose: "Close preview",
  lightboxReveal: "Reveal in File Manager",
  retryTurn: "Retry",
  retryTurnHint: "Re-send this prompt",
  fileRefClickHint: "Click to inspect in Diff or IDE (⌘/Ctrl+Click for IDE)",
  sidebarFilterPlaceholder: "Filter threads…",
  sidebarFilterAll: "All",
  sidebarFilterRunning: "Running",
  sidebarFilterPending: "Pending",
  sidebarNoMatch: "No matching threads",
  ctxRename: "Rename",
  ctxCopyPath: "Copy workspace path",
  ctxCopiedPath: "Copied workspace path",
  // Computer-Use (Desktop Automation)
  computerUseTitle: "Built-in Computer-Use",
  computerUseSubtitle:
    "Pure Rust desktop automation with native Accessibility tree (AXTree / UIAutomation) snapshots, action batching, visual screenshots, and mouse/keyboard control exposed as a built-in MCP server. Off by default; always blocks Ollie itself and OS security dialogs, and enforces Plan mode read-only.",
  computerUseBuiltinBadge: "ollie_computer · 13 tools",
  computerUseEnabledToast: "Built-in Computer-Use enabled",
  computerUseDisabledToast: "Built-in Computer-Use disabled",
  computerSettingsSavedToast: "Computer-Use settings saved",
  computerDoctorTitle: "Computer Doctor",
  computerDoctorChecking: "Checking desktop permissions and displays…",
  computerDoctorRefresh: "Refresh Doctor",
  computerDoctorUnsupported:
    "Desktop automation is not supported on this platform ({platform}). macOS 13.5+ and Windows 11 are supported.",
  computerDoctorReady: "Ready",
  computerDoctorPermissionsNeeded: "Permissions needed",
  computerPermScreenRecording: "Screen Recording",
  computerPermScreenRecordingDesc: "Capture target windows & screens",
  computerPermAccessibility: "Accessibility",
  computerPermAccessibilityDesc: "Focus windows & inject mouse/keys",
  computerPermGranted: "Granted",
  computerPermMissing: "Not granted",
  computerPermRequest: "Grant Access",
  computerPermRequesting: "Requesting…",
  computerRestartAfterGrantHint:
    "After granting Screen Recording in macOS System Settings, quit and reopen Ollie for capture to take effect.",
  computerWindowsInfoTitle: "Windows 11 DPI & UIPI",
  computerWindowsInfoDesc:
    "Multi-monitor mixed-DPI coordinate calibration is active. Because Ollie runs as a standard user, Windows UIPI blocks clicks into Administrator-elevated windows and surfaces a clear diagnostic.",
  computerDisplaysLabel: "Displays",
  computerDisplayPrimary: "Primary",
  computerNoDisplays: "No displays detected",
  computerHotkeyMetaLabel: "Emergency Stop",
  computerShortcutRegistered: "Global hotkey active",
  computerShortcutNotRegistered: "Hotkey not registered",
  computerResolutionLabel: "Screenshot Resolution",
  computerResolutionHint:
    "Proportional max long-edge downscale for visual clarity vs. token cost.",
  computerResolution1024: "1024 px — Compact & fast",
  computerResolution1280: "1280 px — Balanced (Recommended)",
  computerResolution1568: "1568 px — High detail",
  computerResolutionCompact1024: "1024 px",
  computerResolutionCompact1280: "1280 px",
  computerResolutionCompact1568: "1568 px",
  computerResolutionRecTag: "Recommended",
  computerAdvancedToggle: "Safety Guardrails & Cache",
  computerTerminalBlockedBadge: "Terminals blocked",
  computerTerminalAllowedBadge: "Terminals allowed",
  computerCustomBlockedCountBadge: "{count} blocked",
  computerEmergencyShortcutCustomLabel: "Custom Shortcut Expression",
  computerAllowTerminalLabel: "Allow Terminal Apps",
  computerAllowTerminalDesc:
    "Terminal, iTerm2, Warp, Alacritty, Kitty, and Windows Terminal are blocked by default.",
  computerAllowTerminalWarning:
    "Security warning: allowing GUI terminal apps lets agents type arbitrary commands outside Ollie’s CLI sandbox and command approval gates. Keep off unless specifically needed.",
  computerBlockedAppsLabel: "Custom Blocked Apps",
  computerBlockedAppsPlaceholder:
    "One app name, bundle ID, or executable per line or comma-separated (e.g. Slack, KeePassXC)",
  computerBlockedAppsHint:
    "Ollie itself and OS security dialogs (macOS TCC / SecurityAgent, Windows UAC) are always blocked. Password managers are blocked by default.",
  computerEmergencyShortcutLabel: "Emergency Stop Shortcut",
  computerEmergencyShortcutHint:
    "Immediately aborts the active desktop control turn and releases any held modifier keys from any app.",
  computerEmergencyShortcutPlaceholder: "CommandOrControl+Shift+Escape",
  computerShortcutPresets: "Presets",
  computerResetShortcut: "Reset Default",
  computerSaveControls: "Save",
  computerScreenshotCacheLabel: "Screenshot Cache",
  computerScreenshotCacheStats: "{count} files · {size}",
  computerScreenshotCacheHint:
    "Stored locally under {dir}. Retains at most 100 recent screenshots and auto-cleans files older than 24 hours.",
  computerClearScreenshots: "Clear Screenshots",
  computerOpenScreenshotsDir: "Open Folder",
  computerActiveControlBanner: "Ollie is actively controlling: {target}",
  computerDesktopFallback: "Desktop",
  computerEmergencyStopBtn: "Emergency Stop",
  computerDoctorFailed: "Computer-Use doctor probe failed: {reason}",
  computerPermissionRequestFailed: "Permission request failed: {reason}",
  computerScopeUpdateFailed: "Failed to update desktop scope: {reason}",
  computerScopeChecking: "Checking scope…",
  computerScopeRetry: "Scope unavailable · Retry",
  computerScopeBusy: "Wait for the desktop scope to be saved, then send again.",
  computerScopeWindowLost: "The locked window is no longer available. Desktop control is paused. Select a window to resume.",
  computerEmergencyStoppedToast:
    "Emergency stop triggered — cancelled {count} active desktop control turn(s).",
  computerEmergencyStopIdleToast:
    "Emergency stop triggered — no active desktop control session.",
  computerEmergencyStopFailed: "Emergency stop failed: {reason}",
  computerScreenshotsClearedToast: "Cleared {count} cached screenshot(s).",
  computerScreenshotsClearFailed: "Failed to clear screenshots: {reason}",
  computerScopeTitle: "Desktop Control Scope",
  computerScopeSubtitle:
    "App locks and pauses are saved. Select a window again after restarting Ollie or if it becomes unavailable.",
  computerScopeFullDesktop: "Full Desktop",
  computerScopeFullDesktopDesc:
    "Allow visible non-blocked windows (Ollie & security dialogs stay protected)",
  computerScopePaused: "Paused",
  computerScopePausedDesc:
    "Pause desktop control for this conversation until you choose another scope",
  computerScopeLockedShort: "Lock: {target}",
  computerScopeControllingShort: "Controlling: {target}",
  computerScopeWindowsHeader: "Lock to running window / app",
  computerScopeRefreshWindows: "Refresh windows",
  computerScopeLoadingWindows: "Scanning desktop windows…",
  computerScopeNoWindows: "No eligible visible windows found.",
  computerScopeLockApp: "Lock App",
  computerScopeLockAppTitle: "Lock to all windows of {app}",
  computerScopeWindowUntitled: "(Untitled window)",
  computerScopeHiddenBlocked: "{count} protected/blocked window(s) hidden",
  computerScopeStopNow: "Stop desktop control",
  computerScopeOpenSettings: "Computer-Use settings",
  toolViewScreenshot: "View Screenshot",
  toolScreenshotUnavailable:
    "Preview unavailable (file may have been cleaned up or moved).",
  computerHudControlling: "Ollie controlling: {target}",
  computerHudIdle: "Ollie Desktop Ready",
  computerHudQueued: "+{count} queued",
  computerHudStop: "Stop",
  computerHudStopping: "Stopping…",
} as const;

type Dictionary = Record<keyof typeof enUS, string>;

const zhCN: Dictionary = {
  appTitle: "Ollie",
  previewMode: "预览模式",
  // Sidebar
  newChat: "新建对话",
  newDirectChat: "新建单聊",
  newProjectThread: "在当前项目新建线程",
  newThread: "新建会话",
  draftDirectTitle: "新对话",
  draftProjectTitle: "新会话",
  newProject: "新建项目",
  sshLocation: "项目位置",
  sshLocal: "本机",
  sshRemote: "远端 SSH",
  sshCommand: "连接 SSH 主机…",
  sshHostList: "选择 SSH 主机",
  sshManual: "手动添加",
  sshConfig: "从本机 ~/.ssh/config 读取的主机别名",
  sshProjectHint: "Git 和所选智能体将在远端运行。",
  sshProxy: "Codex 代理",
  sshProxyToggle: "远端 Codex 使用本机代理",
  sshProxyHint: "仅在每轮任务期间通过 SSH 反向转发 OpenAI 和 ChatGPT 的 HTTPS 流量。Codex 登录凭据留在远端，Git 沿用原有网络设置。",
  sshProxyBuiltIn: "Ollie 内置代理",
  sshProxyBuiltInHint: "直接使用本机网络，无需另开代理软件。",
  sshProxyCustom: "本机 HTTP 代理",
  sshProxyPort: "本机 HTTP CONNECT 代理端口",
  sshProxyInvalid: "请输入 1 到 65535 之间的端口号。",
  sshProxyOff: "关闭",
  sshHost: "主机名、IP 或 SSH 别名",
  sshUser: "用户名",
  sshPort: "端口",
  sshDefault: "跟随 SSH 配置",
  sshAuthHint: "支持 OpenSSH 密钥、ssh-agent 和已配置的 Kerberos（GSSAPI）认证。留空用户名和端口时沿用已有 SSH 配置。",
  sshInvalid: "请检查主机名、用户名和端口（1–65535）。",
  sshConnect: "连接主机",
  sshConnecting: "正在连接并检查 Linux 环境…",
  sshVerify: "确认主机身份",
  sshFingerprint: "主机密钥指纹",
  sshTrustHint: "请通过管理员或主机控制台核对完整指纹，确认一致后再信任这台主机。",
  sshTrust: "信任并连接",
  sshMismatch: "无法验证主机身份。请联系管理员核实，并通过系统 SSH 检查后重试。",
  sshInstall: "安装并继续",
  sshInstallTitle: "准备远端助手",
  sshInstallHint: "在远端用户主目录安装 Ollie 助手，用于管理 Git 工作树并通过 SSH 运行智能体。无需管理员权限。",
  sshInstalling: "正在安装远端助手…",
  sshRepoTitle: "选择远端仓库",
  sshChangeHost: "更换主机",
  sshBrowse: "浏览",
  sshParent: "上级目录",
  sshHome: "主目录",
  sshNoDir: "当前没有子目录，也可以直接输入仓库绝对路径。",
  sshTruncated: "仅显示部分目录。如果未找到仓库，请输入完整路径。",
  sshChoose: "选择仓库",
  sshOpen: "打开项目",
  sshIsolated: "独立 Git 工作树",
  sshReady: "已连接",
  sshOffline: "已断开",
  sshOfflineDraft: "SSH 已断开，可以继续编辑草稿。",
  sshOfflineDiff: "重新连接后可查看远端变更。",
  sshReconnect: "重新连接",
  sshDisconnect: "断开连接",
  sshDisconnectTitle: "断开与 {host} 的连接？",
  sshDisconnectHint: "下列项目将离线。历史会话和当前窗口中的草稿会保留。",
  sshBusy: "请先停止该主机上正在运行的任务，再断开连接。",
  sshWorktree: "远端工作树",
  sshCopyPath: "复制远端路径",
  sshEmpty: "首次发送消息时，Ollie 将在 {host} 上创建独立 Git 工作树。",
  sshFiles: "发送消息时，附件将上传到 {host}。",
  sshAgentMissing: "请选择此主机已安装的智能体，或安装后重新连接。",
  sshArenaAgents: "Arena 需要在该主机上安装两个不同的智能体。",
  sshForkDetail: "创建独立的远端工作树，并回放截至此轮的会话历史。",
  sshRevert: "将远端工作树恢复到第 {seq} 轮并删除之后的会话历史？",
  sshDeleteHint: "删除项目或会话后，Git 工作树仍会保留在远端主机上。",
  sshDeleteConfirm: "确认删除项目及全部会话历史？",
  sshBack: "返回",
  sshNext: "编辑下一条消息…",
  sshPrompt: "描述要交给远端智能体的任务…",
  sshDeleteThread: "删除这条会话？",
  directChats: "单聊",
  directChat: "单聊",
  directChatHint: "独立单聊，未绑定 Git 项目工作区",
  noDirectChats: "暂无单聊",
  projects: "项目列表",
  noProjects: "暂无项目",
  noProjectsCompactHint: "添加项目以绑定 Git 仓库与独立工作树",
  noThreadsInProject: "暂无活跃会话",
  archivedThreads: "已归档",
  pinThread: "置顶",
  unpinThread: "取消置顶",
  archiveThread: "归档",
  unarchiveThread: "恢复",
  deleteThread: "删除",
  projectSettings: "项目设置",
  search: "全局搜索",
  commandPalette: "命令面板",
  accounts: "账号池 (BYOS)",
  agentsDoctor: "智能体与体检",
  settings: "偏好设置",
  // Header & Tabs
  tabChat: "对话",
  tabDiff: "变更",
  tabApprovals: "审批",
  tabArena: "竞技场",
  tabAgents: "智能体",
  openInIde: "在 IDE 中打开",
  revealInFolder: "在文件管理器中显示",
  keepAwake: "防休眠",
  keepAwakeAuto: "自动",
  keepAwakeOn: "常开",
  keepAwakeOff: "关闭",
  themeLight: "浅色",
  themeDark: "深色",
  themeSystem: "跟随系统",
  renameThreadHint: "点击重命名会话",
  // Conversation
  emptyChatTitle: "开启多智能体编程会话",
  emptyProjectDraftTitle: "在 {project} 开启新会话",
  emptyChatSubtitle:
    "在下方选择智能体、模型与执行权限。支持会话内随时切换智能体，自动采用原生续接或折叠回放。",
  emptyDirectChatTitle: "开启独立单聊",
  emptyDirectChatSubtitle:
    "无需绑定代码仓库，直接与任意已安装智能体对话。支持附件、MCP 工具、Browser-Use 与随时切换智能体。",
  noThreadSelectedTitle: "选择或新建一个会话",
  noThreadSelectedSubtitle:
    "直接发起独立单聊，或从左侧选择项目会话，协同调用 Codex、Claude、Antigravity 与 DSH。",
  jumpToBottom: "回到底部",
  performanceMode: "性能模式",
  eco: "节能",
  ecoDetail: "单任务，每秒更新 15 次，精简动画并缩小 Diff 缓存",
  balanced: "均衡",
  balancedDetail: "最多 2 个任务，每秒更新 30 次。Mac 使用电池时自动节能",
  performance: "高性能",
  performanceDetail: "最多 4 个任务，每秒更新 60 次，预加载模型和下一份 Diff",
  loadingHistory: "正在加载对话…",
  preparingTurn: "排队或准备中…",
  sendFailed: "发送失败。{reason}",
  handoffPending: "发送时，{to} 将接收来自 {from} 的对话上下文。",
  handoffFrom: "上下文来自 {agent}",
  review: "审查",
  reviewBy: "请 {agent} 只读审查第 {seq} 轮",
  reviewOf: "只读审查 #{seq}",
  reviewScope: "审查方会收到该轮请求、追加说明、回答、附件名称、类型和大小，以及可用的限长补丁。不会转发附件原件和工具日志。",
  reviewOnce: "自动审查",
  reviewOnceDetail: "本轮成功后，将额外调用一次 {agent} 进行只读审查。",
  reviewUnavailable: "请安装并启用 {agent} 以审查该轮。",
  reviewQueued: "{agent} 审查 #{seq} 排队中…",
  reviewing: "{agent} 正在只读审查 #{seq}…",
  reviewSkipped: "已跳过第 {seq} 轮审查。{reason}",
  reviewFailed: "未能启动审查。{reason}",
  reviewStart: "开始审查",
  reviewDraft: "审查中，可先起草给编写方的下一条消息…",
  sourceTurn: "跳转至第 {seq} 轮",
  retryLoad: "重新加载",
  loadingDiff: "正在加载变更…",
  unrenderablePatch: "该文件暂无文本预览",
  expandBlock: "展开代码",
  reasoning: "思考过程",
  toolCalls: "工具调用",
  planProgress: "执行计划",
  userSpeaker: "你",
  reEdit: "重编辑",
  turnReasoningMeta: "推理 {effort}",
  turnReasoningDefault: "推理 默认",
  turnSpeedMeta: "速度 {speed}",
  turnSpeedDefault: "速度 默认",
  turnStatusRunning: "执行中",
  turnStatusCompleted: "已完成",
  turnStatusCancelled: "已取消",
  turnStatusFailed: "失败",
  turnNavigator: "轮次导航",
  turnNavCounter: "第 {seq} 轮 / {total}",
  turnNavClickHint: "点击刻度跳转",
  turnNavKeyHint: "↑ ↓ 浏览轮次",
  turnNavLoading: "正在加载该轮预览…",
  turnNavEmptyPrompt: "（无文本内容）",
  thinkingAndProgress: "思考与进展",
  thinkingLiveUpdating: "实时更新",
  thinkingProcessRecord: "过程记录",
  processNotes: "过程说明",
  taskPlan: "任务计划",
  toolOperationsSingle: "1 项工具操作",
  toolOperationsCount: "{count} 项工具操作",
  toolsRunningCount: "{count} 项运行中",
  toolInputSummary: "输入摘要",
  toolOutputPreview: "输出预览",
  toolRecorded: "已记录",
  toolDenied: "已拒绝",
  toolWaiting: "正在等待工具返回详情…",
  toolNoDetails: "这条操作记录没有保存详情。",
  toolNoOutput: "没有记录到输出。",
  subAgentActivity: "子智能体活动",
  subAgentActivityHint: "这条事件仅记录子智能体的状态变化，未附带任务正文或结果。",
  subAgentCollaboration: "子智能体协作",
  workingOnTask: "正在执行任务...",
  nativeResume: "原生续接",
  replayFolded: "折叠回放",
  forkFromTurn: "分支",
  forkDetail: "从此轮创建分支。优先使用原生会话，无法使用时回放选定历史。",
  forking: "正在创建分支…",
  nativeForkCreated: "已创建原生分支「{title}」。",
  replayForkCreated: "已创建分支「{title}」，新会话将回放选定历史。",
  forkFailed: "创建分支失败。{reason}",
  revertToTurn: "回滚",
  snapshotUnavailable: "此处缺少所需的 Git 快照，无法执行该操作。",
  confirmRevert: "确认回滚到此轮？",
  cancel: "取消",
  confirm: "确认",
  steeringNote: "实时引导",
  cancelledLabel: "已中止",
  runningLabel: "执行中…",
  viewTurnDiff: "查看本轮变更",
  copyCode: "复制",
  copyReply: "复制回复",
  copied: "已复制",
  turnElapsed: "耗时 {duration}",
  turnTokenStats: "输入 {input} · 输出 {output} · 合计 {total} tokens",
  turnStatsTooltip: "输入：{input} · 输出：{output} · 合计：{total} tokens{cache}{cost}",
  turnStatsTooltipCacheRead: " · 缓存读取：{count}",
  turnStatsTooltipCacheWrite: " · 缓存写入：{count}",
  turnStatsTooltipCost: " · 费用：{cost}",
  // Composer
  composerPlaceholder: "描述任务，引用文件夹或添加附件…",
  chatConfig: "对话配置",
  chatConfigFlow: "Agent → 模型 → 推理强度 / 推理速度",
  chatConfigModels: "模型与推理参数",
  chatConfigCount: "{count} 个可用模型",
  chatConfigFollowing: "跟随默认",
  chatConfigUnlisted: "CLI 未列出",
  chatConfigMissing: "CLI 未列出已保存的模型，请核对模型 ID 或选择其他模型。",
  chatConfigEffort: "推理强度",
  chatConfigSpeed: "推理速度",
  chatConfigEffortHelp: "控制模型的推理投入",
  chatConfigSpeedHelp: "使用模型服务提供的速度档位",
  chatConfigDefault: "模型默认",
  chatConfigAuto: "默认强度",
  chatConfigAutoSpeed: "默认速度",
  chatConfigUnsupported: "不支持",
  chatConfigRecommended: "推荐",
  chatConfigApply: "应用",
  chatConfigClose: "关闭对话配置",
  chatConfigScope: "保存到此对话，仅影响后续消息",
  composeTools: "附件与审查",
  composePermissions: "执行权限",
  composeFolder: "引用文件夹路径",
  composeFormat: "文本格式",
  composeBold: "加粗",
  composeItalic: "斜体",
  composeCode: "行内代码",
  composeList: "无序列表",
  composeOrderedList: "有序列表",
  composeQuote: "引用",
  composeCodeBlock: "代码块",
  composeExpand: "展开",
  composeMaximize: "放大输入框",
  composeRestore: "还原输入框",
  composerSteerPlaceholder: "当前轮次运行中 — 输入实时引导信息调整执行方向…",
  send: "发送",
  steer: "引导",
  stop: "停止",
  attachFiles: "添加附件",
  attachmentCount: "{count} 个附件",
  attachBusy: "请等当前操作完成后再添加附件。",
  attachmentsLimit: "最多 8 个文件，每个上限 8 MiB，合计上限 12 MiB。",
  attachmentFailed: "添加附件失败。{reason}",
  removeAttachment: "移除 {name}",
  imageAttachment: "图片",
  audioAttachment: "音频",
  mediaViaPath: "以文件路径发送",
  mediaByCapability: "CLI 支持时以原生媒体发送",
  stagingFiles: "正在添加附件…",
  modePlan: "规划",
  modeSupervised: "请求批准",
  modeAcceptEdits: "自动改码",
  modeAuto: "完全访问",
  modePlanDesc: "只读调研与方案规划，不修改文件",
  modeSupervisedDesc: "修改文件或执行受限命令前请你确认",
  modeAcceptEditsDesc: "自动编辑工作区文件，受限命令需批准",
  modeAutoDesc: "免审批自动放行工具、MCP 及额外沙箱权限",
  modeAcpEditsDesc: "自动编辑工作区文件，执行命令前请你确认",
  modeAcpAutoDesc: "免审批自动放行编辑、命令及 MCP 工具调用",
  modeScope: "「完全访问」下自动放行本地工具、MCP 与本轮额外权限申请；规划、审查与 SSH 仍受限。",
  modeAgyScope: "「完全访问」下自动放行本地工具与 MCP 权限申请；CLI 显式拒绝规则仍生效。",
  modeDshScope: "「完全访问」下自动放行本地工具与 MCP 权限申请；其他模式下无法隔离网络时需逐次审批。",
  modeStdioScope: "此自定义命令不支持交互审批，实际权限由命令自身决定。",
  modeCappedByProject: "项目权限上限",
  effortAuto: "思考强度：自动",
  effortDefault: "跟随智能体默认",
  effortNone: "关闭 (None)",
  effortLow: "低 (Low)",
  effortMedium: "中 (Medium)",
  effortHigh: "高 (High)",
  effortXhigh: "超高 (XHigh)",
  effortMax: "极限 (Max)",
  effortUltra: "极致 (Ultra)",
  effortPersistent: "持久 (Persistent)",
  speedAuto: "推理速度：自动",
  speedDefault: "跟随智能体默认",
  speedStandard: "标准 (Standard)",
  speedFast: "极速 (Fast)",
  modelDefault: "默认模型",
  modelFollowAgent: "跟随智能体默认",
  customModelOption: "自定义模型 ID…",
  customModelPlaceholder: "输入自定义模型 ID…",
  // Approvals & Questions
  approvalsInbox: "待审批操作",
  questionsInbox: "待回答问题",
  noApprovalsTitle: "全部处理完成",
  noApprovalsSubtitle:
    "当前没有待确认的高风险工具调用或交互提问。触发默认拒绝门控时会实时展示在此及对话流内。",
  riskLow: "低风险",
  riskMedium: "中风险",
  riskHigh: "高风险",
  allowOnce: "允许本次",
  allowAllTurn: "允许本轮所有",
  allowAllTurnHint: "允许本次及本轮后续所有工具调用，下一轮恢复逐次审批",
  allowAlways: "本会话总是允许",
  allowTurn: "仅本轮允许",
  turnPermissions: "额外权限申请",
  turnPermissionHint: "授权对本轮后续所有操作生效，目录权限涵盖目录内的文件。",
  turnPermissionReason: "智能体说明",
  turnPermissionEnvironment: "运行环境",
  turnPermissionCwd: "工作目录",
  turnPermissionRead: "读取",
  turnPermissionWrite: "读写",
  turnPermissionNetwork: "允许访问任意网络地址",
  deny: "拒绝",
  showDetails: "查看详情",
  hideDetails: "收起详情",
  questionSubmit: "提交回答",
  freeTextPlaceholder: "或输入自定义回答…",
  jumpToThread: "进入会话",
  approvalShortcutsHint: "A 允许本次 · T 允许本轮所有 · Shift+A 总是允许 · D 拒绝",
  approvalOnceShortcutsHint: "A 允许本次 · T 允许本轮所有 · D 拒绝",
  // Diff
  liveWorkingTree: "实时工作区变更",
  turnSnapshot: "第 #{seq} 轮快照",
  refreshDiff: "刷新",
  landWorktree: "合并 Worktree",
  landWorktreeTitle: "将 Worktree 变更合并至目标分支",
  targetBranch: "目标分支",
  commitMessage: "提交信息",
  landAction: "合并并落盘",
  noDiffChanges: "当前视图无文件变更",
  noDiffSubtitle: "工作区与基准提交完全一致。",
  directChatNoDiffTitle: "单聊模式没有 Git 工作区",
  directChatNoDiffSubtitle:
    "单聊运行在独立的临时目录中，未绑定 Git 仓库，因此不包含文件变更对比与分支合并功能。",
  backToChat: "返回对话",
  filesChanged: "{count} 个文件",
  // Arena
  arenaTitle: "双智能体对比竞技场",
  arenaDirectChat: "单聊（无项目）",
  arenaCompareExisting: "对比已有会话",
  arenaLaunchNew: "并行发起对比",
  arenaPromptPlaceholder:
    "输入同一提示词，同时在两个隔离 Worktree 中启动两个智能体并行作答…",
  arenaDirectPromptPlaceholder:
    "输入同一提示词，在单聊模式下同时启动两个智能体并行对比作答…",
  arenaStartRun: "开始对比",
  arenaLeftPane: "智能体 A",
  arenaRightPane: "智能体 B",
  selectThread: "选择会话…",
  // Modals
  createProject: "新建项目",
  editProject: "编辑项目",
  projectName: "项目名称",
  repoPath: "仓库根目录",
  browseFolder: "选择目录…",
  defaultAgent: "默认智能体",
  defaultModel: "默认模型",
  defaultEffort: "默认思考强度",
  defaultSpeed: "默认推理速度",
  defaultExecutionMode: "默认执行模式",
  maxExecutionMode: "最高执行权限上限",
  noCeiling: "不设上限",
  worktreePolicy: "Worktree 隔离策略",
  worktreeIsolated: "独立 Git Worktree（推荐）",
  worktreeInPlace: "共享原地工作区",
  systemPrompt: "项目级系统提示词",
  saveChanges: "保存更改",
  deleteProject: "删除项目",
  // Accounts BYOS
  byosTitle: "BYOS 账号池管理",
  byosSubtitle:
    "管理隔离凭据目录、优先级、限流冷却状态以及系统钥匙串安全密钥。",
  addAccount: "添加账号",
  accountLabel: "账号别名",
  accountPriority: "优先级",
  apiKeyOptional: "API Key（写入系统钥匙串，可选）",
  cooldownActive: "冷却中",
  clearCooldown: "解除冷却",
  launchLogin: "打开登录终端",
  enabled: "已启用",
  disabled: "已禁用",
  noAccounts: "暂未配置 BYOS 账号。",
  // Agents & Doctor
  agentsTitle: "智能体与环境体检",
  agentsManageTitle: "智能体管理",
  builtinAgentsTitle: "内置 CLI 智能体",
  builtinAgentsHint: "自动探测本机 PATH 与运行环境，支持一键设为默认",
  customAgentsShort: "自定义",
  editCustomAgent: "编辑自定义智能体",
  defaultBadge: "默认",
  setAsDefault: "设为默认",
  agentDefaultUpdated: "已将默认智能体设为 {name}",
  byosAccountsCount: "{count} 个账号",
  modelsCount: "{count} 个模型",
  showAllModels: "展开全部 {count} 个",
  collapse: "收起",
  noCustomAgentsHint: "暂未注册自定义 ACP / Stdio 智能体。",
  filterAgentsPlaceholder: "筛选智能体…",
  agentTabOverview: "概览与路径",
  agentTabModels: "模型与思考强度",
  agentTabAccounts: "BYOS 账号池",
  binaryPathOverride: "可执行文件路径覆写 (Binary Path)",
  binaryPathOverrideHint: "留空则自动从系统 PATH 探测；保存后立即重新检测该路径。",
  resetAutoDetect: "恢复自动探测",
  savePath: "保存路径",
  nativeCapabilities: "原生能力矩阵",
  noSpeedTierHint: "该 CLI 无此选项（界面自动隐藏）",
  noEffortParamHint: "无思考强度参数（选中时自动隐藏）",
  addCustomModel: "添加模型",
  customModelSlugPlaceholder: "模型 ID（如 my-proxy/claude-sonnet）",
  customModelNameOptional: "显示名称（可选）",
  customModelBadge: "自定义",
  modelAddedToast: "已添加自定义模型 {id}",
  binaryOverrideSaved: "已更新 {name} 的可执行文件路径",
  agentHiddenToast: "已隐藏 {name}（不再出现在下拉选择器中）",
  agentEnabledToast: "已启用 {name}",
  noAgentAccountsHint: "当前默认复用宿主机 CLI 登录态；可在下方新增隔离 BYOS 账号，实现多订阅热切与 429 自动冷却轮换。",
  manageByosAccounts: "管理 BYOS 账号池",
  recommendedEffort: "推荐",
  refreshModels: "实时刷新模型",
  modelsLiveBadge: "实时同步",
  modelsFallbackBadge: "内置预设",
  loadingModels: "正在从智能体实时拉取模型…",
  runDoctor: "重新体检",
  checking: "检测中…",
  installed: "已就绪",
  notInstalled: "未安装",
  detectingAgents: "正在检测本机已安装智能体…",
  noInstalledAgents: "未检测到可用智能体",
  noInstalledAgentsHint:
    "当前环境未检测到已安装的 CLI 智能体。前往「智能体管理」查看状态或配置自定义路径。",
  openAgentsManager: "前往智能体管理",
  manageAgentsLink: "管理智能体…",
  savedAgentMissingHint:
    "当前保存的智能体在本机未安装或已禁用，建议切换为已安装智能体或前往配置路径。",
  accountAgent: "所属智能体",
  installToSetDefault: "需先安装并启用后才能设为默认",
  customAgents: "自定义智能体 (ACP / Stdio)",
  addCustomAgent: "注册自定义智能体",
  agentIdLabel: "智能体 ID",
  displayNameLabel: "显示名称",
  protocolLabel: "通信协议",
  commandLabel: "启动命令（空格分隔）",
  envAllowlistLabel: "环境变量白名单（逗号分隔）",
  register: "注册",
  // MCP & Browser-Use
  agentsModeCli: "CLI 智能体",
  agentsModeMcp: "MCP、浏览器与桌面",
  browserUseTitle: "内置 Browser-Use",
  browserUseSubtitle:
    "基于纯 Rust CDP 的内置浏览器操控引擎，以内置 MCP 服务自动提供给全部智能体。",
  browserUseBuiltinBadge: "ollie_browser · 17 个工具",
  browserUseEnabledToast: "已启用内置 Browser-Use",
  browserUseDisabledToast: "已停用内置 Browser-Use",
  chromeSession: "当前 Chrome 会话",
  chromeIntro: "直接使用已打开的标签页和已有登录状态。Chrome 可能会请求你授权。",
  chromeConnect: "连接当前 Chrome",
  chromeReconnect: "重新连接",
  chromeDisconnect: "断开连接",
  chromeDisabled: "启用 Browser-Use 后即可连接当前 Chrome。",
  chromeWaiting: "正在连接… 如果 Chrome 弹出调试请求，请点击「允许」。",
  chromeConnected: "已连接",
  chromeConnectedExtension: "已连接 · Chrome 插件 v{version}",
  chromeConnectedExtensionNoVersion: "已连接 · Chrome 插件",
  chromeConnectedRemote: "已连接 · 远程调试",
  chromePauseConnection: "暂停连接",
  chromeTemporary: "连接期间临时覆盖原有浏览器设置。断开连接或退出 Ollie 都不会关闭 Chrome。",
  chromeExtensionConnectedHint:
    "已通过 Ollie Chrome 插件自动待命。平时无黄色调试条，智能体操作时按需挂载并在空闲 15 秒后自动卸载；暂停连接或退出 Ollie 不会关闭 Chrome。",
  chromeExtensionIntro:
    "安装 Ollie Chrome 插件后即可自动待命并复用日常已登录标签页，无需手动配置远程调试。",
  chromeExtensionPausedHint:
    "已在「高级设置」中关闭 Chrome 插件自动连接。可在下方重新开启，或展开使用备用远程调试连接。",
  chromeAutoNewTabOption: "自动在「Ollie」标签组新建标签页（推荐）",
  chromeAutoNewTabDesc:
    "不覆盖当前阅读页，按需在蓝色「Ollie」标签组中创建专属标签页",
  chromeExtensionAutoTabHint:
    "智能体首次操作时会自动在蓝色「Ollie」标签组中新建标签页，同时也可按指令查看或切换其他已打开的标签页。",
  chromeExtensionPinnedTabHint:
    "已固定使用该起始标签页。随时可切回「自动在 Ollie 标签组新建标签页」以避免覆盖当前页面。",
  chromeExtPanelTitle: "Ollie Chrome 插件",
  chromeNativeHostReady: "Native Host 已自动注册",
  chromeExtDisabledBadge: "自动连接已关",
  chromeExtDirLabel: "本地插件目录",
  chromeOpenExtensionDir: "打开本地插件目录",
  chromeExtensionDirOpened: "已打开本地插件目录：{dir}",
  chromeExtensionDirOpenFailed: "打开本地插件目录失败：{reason}",
  chromeReconnectExtension: "重新检测 / 恢复插件连接",
  chromeReconnectWaitingToast:
    "已恢复插件自动监听，正在等待 Chrome 插件接入…",
  chromeExtStep1Prefix: "在 Chrome 地址栏打开",
  chromeExtStep1Suffix: "并开启右上角「开发者模式」。",
  chromeExtStep2: "点击「加载已解压的扩展程序」，选择刚打开的本地插件目录。",
  chromeExtStep3: "加载完成后立即自动连接，无需重启 Ollie。",
  chromeFallbackToggle: "使用 chrome://inspect 免插件远程调试（备用）",
  chromeConnectRemote: "通过远程调试连接",
  chromeLost: "连接已中断",
  chromeLostHint: "浏览器工具已暂停。请重新连接 Chrome，或断开连接以恢复原有设置。",
  chromeLostBanner:
    "与当前 Chrome 会话的连接已中断。浏览器工具已暂停，Ollie 绝不会静默弹出空账号 Chrome；请重新连接，或点击「断开连接」恢复使用受管浏览器。",
  chromeUnavailable: "未找到已开启远程调试的 Chrome 会话。",
  chromeUnconfirmed: "Chrome 未接受连接。请重试，并在 Chrome 提示时允许调试。",
  chromeSetup: "在 Chrome 地址栏打开以下地址，开启远程调试后重新连接。",
  chromeStartingTab: "起始标签页",
  chromeChooseTab: "选择标签页",
  chromeUntitled: "无标题标签页",
  chromeRefreshTabs: "刷新标签页",
  chromeTabHint: "选择起始页不会将 Chrome 切到前台。智能体也可访问其他标签页。Ollie 会在所选或正在操作的网页顶部显示名称、桌面进程 PID 和连接或操作状态。",
  chromeTabClosed: "所选标签页已关闭，请重新选择。",
  chromeNoTabs: "暂无可用标签页",
  chromeOpenTab: "请在 Chrome 中打开网页，然后刷新列表。",
  chromeCheckExtension: "检查插件",
  chromeCheckingExtension: "检查中…",
  chromeCheckBadgeReady: "插件已安装并就绪",
  chromeCheckBadgeAttention: "需检查配置",
  chromeCheckBadgeNotInstalled: "未检测到安装",
  chromeCheckShowDetails: "查看详情",
  chromeCheckHideDetails: "收起",
  chromeCheckSummaryAllPassed: "已通过全部 {total} 项检查",
  chromeCheckSummaryPartial: "已通过 {passed}/{total} 项检查",
  chromeCheckLatency: "延迟 {ms} ms",
  chromeCheckLiveChip: "Chrome · 已实时连接",
  chromeCheckChipEnabled: "已启用",
  chromeCheckChipDisabled: "已停用",
  chromeCheckChipUnregistered: "未授权 ID",
  chromeCheckChipUnpacked: "已解压加载",
  chromeCheckChipPacked: "打包安装 (.crx)",
  chromeCheckCheckedAt: "检查于 {time}",
  chromeCheckExpectedVersion: "期望版本 v{version}",
  chromeCheckFailed: "插件状态检查失败：{reason}",
  chromeCheckToastReady: "Chrome 插件已安装并就绪（{browser} · 延迟 {ms} ms）",
  chromeCheckToastReadySimple: "Chrome 插件已安装并就绪",
  chromeCheckToastNotInstalled: "未在浏览器配置中检测到 Ollie Chrome 插件",
  chromeCheckToastAttention: "插件检查发现 {issues} 项需处理，请查看下方诊断建议",
  chromeCheckItemExtensionFiles: "本地插件文件",
  chromeCheckItemNativeHost: "Native Host 注册",
  chromeCheckItemBrowserInstall: "浏览器插件安装",
  chromeCheckItemBridgeServer: "本地桥接服务",
  chromeCheckItemLiveConnection: "实时通信连接",
  chromeCheckCodeFilesReady: "本地插件目录与清单完整",
  chromeCheckCodeFilesMissing: "本地插件文件缺失或版本过期",
  chromeCheckCodeHostRegistered: "Native Messaging 清单已注册",
  chromeCheckCodeHostPathMismatch: "已注册路径与当前运行的 Ollie 不一致",
  chromeCheckCodeHostNotRegistered: "未检测到 Native Messaging 注册清单",
  chromeCheckCodeInstallEnabled: "已在浏览器中安装并启用",
  chromeCheckCodeInstallDisabled: "插件已安装，但当前处于停用状态",
  chromeCheckCodeInstallUnregisteredId:
    "检测到未授权 ID 的插件安装（疑似非商店 .crx）",
  chromeCheckCodeInstallNotInstalled: "未在本地浏览器配置中检测到插件",
  chromeCheckCodeBridgeListening: "本地插件桥接监听运行正常",
  chromeCheckCodeBridgeDisabled: "已在设置中关闭插件自动连接",
  chromeCheckCodeBridgePaused: "插件自动连接已手动暂停",
  chromeCheckCodeBridgeNotListening: "本地插件桥接服务未在监听",
  chromeCheckCodeLiveConnectedMetrics:
    "实时通信正常 · 延迟 {ms} ms · {tabs} 个标签页",
  chromeCheckCodeLiveConnectedPing: "实时通信正常 · 延迟 {ms} ms",
  chromeCheckCodeLiveConnected: "实时通信已建立",
  chromeCheckCodeLiveInstalledNotConnected:
    "插件已安装并启用，尚未连入 Ollie",
  chromeCheckCodeLivePaused: "实时连接已手动暂停",
  chromeCheckCodeLiveDisconnected: "尚未建立实时通信连接",
  chromeCheckHintFilesMissing:
    "点击「打开本地插件目录」重新同步最新版插件文件（v{version}）到 {dir}。",
  chromeCheckHintHostPathMismatch:
    "点击「重新检测 / 恢复插件连接」或重启 Ollie，将 Native Host 路径刷新为当前应用。",
  chromeCheckHintHostNotRegistered:
    "点击「重新检测 / 恢复插件连接」或重启 Ollie，以自动写入 com.ollie.browser_bridge.json。",
  chromeCheckHintInstallDisabled:
    "请在 chrome://extensions 中启用 Ollie 插件；若 Chrome 强制禁用了非商店 .crx 安装包，请先移除旧的 .crx 扩展，开启「开发者模式」并点击「加载已解压的扩展程序」选择本地目录：{dir}",
  chromeCheckHintInstallUnregisteredId:
    "检测到的插件 ID 与 Ollie 内置白名单（{expectedId}）不一致，Chrome 会拒绝 Native Messaging 连接。请先移除非商店 .crx 扩展，改为「加载已解压的扩展程序」选择本地目录：{dir}（或将其 ID 加入下方「附加允许的 Chrome 插件 ID」）。",
  chromeCheckHintInstallNotInstalled:
    "在 Chrome 打开 chrome://extensions，开启「开发者模式」，点击「加载已解压的扩展程序」并选择：{dir}",
  chromeCheckHintBridgeDisabled:
    "请保持「内置 Browser-Use」开启，并在下方「高级设置」中启用「允许 Chrome 插件自动连接」。",
  chromeCheckHintBridgePaused:
    "点击「重新检测 / 恢复插件连接」即可立即恢复插件自动接入。",
  chromeCheckHintBridgeNotListening:
    "点击「重新检测 / 恢复插件连接」或重启 Ollie 以重新启动桥接监听。",
  chromeCheckHintLiveInstalledNotConnected:
    "请确认 Chrome 正在运行，在 chrome://extensions 中点击 Ollie 插件的刷新图标，或点击「重新检测 / 恢复插件连接」。",
  chromeCheckHintLivePaused:
    "点击「重新检测 / 恢复插件连接」即可恢复实时通信。",
  chromeCheckHintLiveDisconnected:
    "在 Chrome 加载已解压的扩展程序后将自动连入，无需重启 Ollie。",
  browserDoctorNotDetected: "未检测到可用的 Chromium 内核浏览器",
  browserDoctorNotDetectedHint:
    "请安装 Google Chrome、Microsoft Edge 或 Brave，或在下方「高级设置」中指定自定义浏览器可执行文件路径。",
  browserDoctorChecking: "正在探测本机浏览器与受管会话…",
  browserStatusRunningVisible: "运行中（可见窗口）",
  browserStatusRunningHeadless: "运行中（Headless 后台）",
  browserStatusIdle: "空闲",
  browserRefresh: "刷新检测",
  browserClose: "关闭浏览器",
  browserProfileDirLabel: "持久化 Profile",
  browserActiveEndpointLabel: "活跃 CDP",
  browserWindowModeLabel: "浏览器窗口模式",
  browserModeVisible: "可见受管窗口",
  browserModeVisibleRecommended: "推荐",
  browserModeVisibleDesc:
    "复用独立持久化 Profile（{profileDir}）保留登录态，遇到登录墙或验证码时可直接在窗口中人工完成。",
  browserModeHeadless: "Headless 静默后台",
  browserModeHeadlessDesc:
    "后台无窗口静默运行，退出 Ollie 时自动清理受管进程。",
  browserAdvancedToggle: "高级设置",
  browserAdvancedCustomized: "已自定义",
  browserExtensionSectionLabel: "Chrome 插件桥接",
  browserExtensionEnabledLabel: "允许 Chrome 插件自动连接",
  browserExtensionEnabledDesc:
    "运行 Chrome 时自动接受 Ollie Chrome 插件的 Native Messaging 后台待命连接。",
  browserExtensionGroupTabsLabel: "新建标签页自动归入「Ollie」标签组",
  browserExtensionGroupTabsDesc:
    "将智能体自动新建的标签页归入当前窗口的蓝色「Ollie」标签组，便于区分与管理。",
  browserCustomExtensionIdsLabel: "附加允许的 Chrome 插件 ID（可选）",
  browserCustomExtensionIdsPlaceholder:
    "每行一个或用逗号分隔（32 位 a–p 字母 ID）",
  browserCustomExtensionIdsHint:
    "用于自行重新打包或自定义公钥的插件 ID。每个 ID 须为 32 位 a–p 小写字母，支持逗号或换行分隔。",
  browserExtensionIdInvalid:
    "无效的 Chrome 插件 ID「{id}」：每个 ID 须为 32 位 a–p 字母。",
  browserViewportLabel: "默认视口尺寸（px）",
  browserViewportWidthLabel: "宽度",
  browserViewportHeightLabel: "高度",
  browserBinaryPathLabel: "自定义浏览器可执行文件路径（可选）",
  browserBinaryPathPlaceholder:
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  browserBinaryPathHint:
    "留空则自动探测本机 Chrome、Edge、Brave 或 Chromium。",
  browserCdpEndpointLabel: "外部 CDP 调试地址（可选）",
  browserCdpEndpointPlaceholder:
    "http://127.0.0.1:9222 或 ws://127.0.0.1:9222/devtools/browser/...",
  browserCdpEndpointHint:
    "连接已开启远程调试端口的外部浏览器，留空则由 Ollie 自动管理受管浏览器。",
  browserSaveSettings: "保存配置",
  browserResetAdvanced: "恢复默认",
  browserSettingsSavedToast: "已保存 Browser-Use 配置",
  browserViewportInvalid: "视口宽度和高度须在 320 至 7680 像素之间。",
  browserCdpInvalid:
    "外部 CDP 地址必须以 http:// 或 ws:// 开头。",
  browserClosedToast: "已关闭受管浏览器实例",
  browserDoctorFailed: "浏览器探测失败：{reason}",
  browserCloseFailed: "关闭受管浏览器失败：{reason}",
  mcpServersTitle: "外部 MCP Servers",
  mcpServersSubtitle:
    "挂载自定义 Stdio MCP Server，为智能体扩展更多本地或远程工具能力。",
  mcpServersCount: "{enabled}/{total} 生效中",
  mcpAddServer: "添加 MCP Server",
  mcpEditServer: "编辑 MCP Server",
  mcpServerIdLabel: "服务 ID（Slug）",
  mcpServerIdPlaceholder: "filesystem",
  mcpServerIdHint:
    "仅支持字母、数字、下划线或连字符（[a-zA-Z0-9_-]+），不能与保留名 ollie_browser、ollie_computer 冲突。",
  mcpServerNameLabel: "显示名称",
  mcpServerNamePlaceholder: "本地文件系统 MCP",
  mcpServerCommandLabel: "启动命令",
  mcpServerCommandPlaceholder: "npx 或 /usr/local/bin/my-mcp",
  mcpServerArgsLabel: "命令参数",
  mcpServerArgsPlaceholder:
    "-y @modelcontextprotocol/server-filesystem /path/to/workspace",
  mcpServerArgsHint:
    "支持空格分隔（支持引号包裹含空格参数）或每行一个参数。",
  mcpServerEnvLabel: "环境变量（可选）",
  mcpServerEnvPlaceholder: "GITHUB_TOKEN=ghp_...\nLOG_LEVEL=info",
  mcpServerEnvHint: "每行一条 KEY=VALUE 键值对。",
  mcpSaveServer: "保存服务",
  mcpEditAction: "编辑",
  mcpDeleteAction: "删除",
  mcpEnvCount: "{count} 个环境变量",
  mcpEmptyTitle: "暂未配置外部 MCP Server",
  mcpEmptyHint:
    "已启用的内置与外部 MCP Server 会自动注入到 Codex、Claude Code、Antigravity 与 ACP 智能体中（只读 Peer Review 不会注入任何 MCP 工具，Plan 规划模式会自动拦截写/交互类工具）。",
  mcpInjectionFootnote:
    "已启用的内置与外部 MCP Server 会自动注入 Codex、Claude Code、Antigravity 与 ACP 智能体；只读 Peer Review 保持隔离，Plan 模式自动拦截写/交互工具。",
  mcpValidationIdRequired: "请填写服务 ID。",
  mcpValidationIdFormat:
    "服务 ID 仅允许包含字母、数字、下划线和连字符（[a-zA-Z0-9_-]+）。",
  mcpValidationIdReserved:
    "「ollie_browser」与「ollie_computer」为内置服务保留标识，请使用其他 ID。",
  mcpValidationIdDuplicate: "服务 ID「{id}」已存在，请使用唯一标识。",
  mcpValidationNameRequired: "请填写显示名称。",
  mcpValidationCommandRequired: "请填写启动命令。",
  mcpValidationEnvLine: "环境变量格式有误：「{line}」，请使用 KEY=VALUE 格式。",
  mcpServerAddedToast: "已添加 MCP 服务「{name}」",
  mcpServerUpdatedToast: "已更新 MCP 服务「{name}」",
  mcpServerDeletedToast: "已移除 MCP 服务「{name}」",
  mcpServerEnabledToast: "已启用 MCP 服务「{name}」",
  mcpServerDisabledToast: "已停用 MCP 服务「{name}」",
  mcpEnabledBadge: "生效中",
  // Search & Command Palette
  searchPlaceholder: "全文搜索会话与对话内容（SQLite FTS5）…",
  noSearchResults: "未找到匹配的会话或轮次。",
  commandPlaceholder: "输入命令或会话标题…",
  // Settings
  settingsTitle: "应用设置",
  settingsAutoSaved: "所有更改会自动保存",
  done: "完成",
  language: "界面语言",
  theme: "外观主题",
  sendShortcut: "发送快捷键",
  shortcutEnter: "Enter 发送（Shift+Enter 换行）",
  shortcutModEnter: "Cmd/Ctrl+Enter 发送",
  preferredIde: "默认外部 IDE",
  minimizeToTray: "关闭窗口时最小化到系统托盘",
  runtimeInfo: "运行环境",
  // Design & Workflow UX Additions
  questionGateTitle: "智能体提问",
  cmdGroupAction: "操作",
  cmdGroupView: "视图",
  cmdGroupModal: "窗口",
  cmdGroupPreference: "偏好",
  cmdGroupThread: "会话",
  cmdViewPrefix: "视图：{name}",
  landMergedInto: "已合并至分支 {branch}",
  landCommitSummary: "提交 {commit} · 共 {count} 个变更文件",
  deleteThreadTitle: "确认删除该会话？",
  deleteThreadHint: "此操作将永久删除该会话的对话记录，无法撤销。",
  deleteProjectTitle: "确认删除该项目？",
  deleteProjectHint: "将移除项目并永久删除全部 {count} 个会话（含已归档会话）。保留项目原目录。",
  deleteChecking: "正在检查工作区文件与分支合并状态…",
  deleteKeep: "保留工作树、分支和快照",
  deleteKeepRequired: "存在本地文件、未合并提交或无法核实的工作树，已禁用清理。",
  deleteCleanup: "将同时清理已合并的干净工作树、临时分支和快照。",
  deleteHistoryOnly: "仅删除会话记录",
  deleteProjectKeep: "删除项目并保留文件",
  deleteClean: "工作树干净，已合入默认分支",
  deleteDirty: "有本地改动、未跟踪或被忽略的文件",
  deleteUnmerged: "有未合入默认分支的提交",
  deleteDirtyUnmerged: "有本地文件和未合并提交",
  deleteUnknown: "无法核实工作树状态",
  deleteShared: "无独立工作树",
  deleteRemote: "保留远端工作树",
  deleteChatEmpty: "无工作区文件",
  deleteChatFiles: "工作区文件将移到以下位置，可在此找回",
  deleteRecovered: "文件已保存在 {path}",
  deleteThreadConfirm: "确认删除",
  collapseSidebar: "收起侧边栏",
  expandSidebar: "展开侧边栏",
  navWorkspace: "工作台",
  splitDiffToggle: "变更分栏",
  diffExpandFull: "全屏查看变更",
  diffCollapseSplit: "切回并排视图",
  diffCloseDrawer: "关闭变更分栏",
  diffViewUnified: "统一视图",
  diffViewSplit: "左右对比",
  diffQuoteLine: "引用 {file}:L{line} 到对话",
  diffQuotedToast: "已引用 {ref} 到输入框",
  diffToggleFiles: "展开/收起文件列表",
  diffNextHunk: "下一处变更块 (N)",
  diffPrevHunk: "上一处变更块 (P)",
  pendingApprovalBanner: "当前会话有 {count} 项操作等待审批",
  pendingQuestionBanner: "当前会话有 {count} 个问题等待回答",
  jumpToApproval: "立即处理",
  toolErrorsCount: "{count} 项失败",
  toolRecoveredErrorsCount: "{count} 项中途失败",
  toolRecoveredErrorsHint: "执行过程中有工具调用失败，但本轮任务已成功完成",
  reEditOverwroteDraft: "已替换输入框中的原草稿",
  reEditBannerSingle: "正在重编辑第 #{seq} 轮 · 发送后将替换本轮并重置该轮上下文",
  reEditBannerWithSubsequent: "正在重编辑第 #{seq} 轮 · 发送后将替换本轮并丢弃后续 {count} 轮对话上下文",
  reEditCancel: "取消重编辑",
  reEditEditingBadge: "正在重编辑",
  undo: "撤销",
  mentionFilesPlaceholder: "筛选工作区文件…",
  mentionFilesEmpty: "未找到匹配的文件",
  mentionFilesLoading: "正在索引工作区文件…",
  mentionButtonHint: "引用工作区文件 (@)",
  slashMenuTitle: "快捷指令",
  slashPlanDesc: "切换为「规划」只读模式",
  slashSupervisedDesc: "切换为「请求批准」模式",
  slashAutoEditDesc: "切换为「自动改码」模式",
  slashFullAccessDesc: "切换为「完全访问」模式",
  slashDiffDesc: "打开或收起变更对比面板",
  slashReviewDesc: "切换本轮「自动审查」开关",
  slashForkDesc: "从最新轮次创建分支会话",
  slashNewDesc: "开启新对话",
  slashClearDesc: "清空当前输入草稿",
  slashSettingsDesc: "打开应用设置",
  filterModelsPlaceholder: "筛选模型…",
  chatConfigInstantScope: "修改即时生效，应用于此对话的后续轮次",
  moreActions: "更多操作",
  chatViewLabel: "对话",
  // Context Usage Ring, Thumbnails, Retry, File Ref, Sidebar Filter & Context Menu
  contextUsageTitle: "上下文窗口占用",
  contextUsageUsed: "{used} / {limit}（{pct}%）",
  contextUsageNoLimit: "最近输入 {used} tokens",
  contextUsageCacheHit: "缓存命中率",
  contextUsageTotalTokens: "会话累计",
  contextUsageTotalCost: "预估费用",
  contextUsageHighHint: "上下文占用已较高，建议新建对话或分叉以保持响应质量。",
  contextUsageNewChat: "开启新对话",
  lightboxClose: "关闭预览",
  lightboxReveal: "在文件管理器中显示",
  retryTurn: "重试",
  retryTurnHint: "使用原提示词重新执行",
  fileRefClickHint: "点击查看变更或在 IDE 中打开（⌘/Ctrl+点击直达 IDE）",
  sidebarFilterPlaceholder: "筛选会话…",
  sidebarFilterAll: "全部",
  sidebarFilterRunning: "运行中",
  sidebarFilterPending: "待处理",
  sidebarNoMatch: "没有匹配的会话",
  ctxRename: "重命名",
  ctxCopyPath: "复制工作区路径",
  ctxCopiedPath: "已复制工作区路径",
  // Computer-Use (Desktop Automation)
  computerUseTitle: "内置桌面操控 (Computer-Use)",
  computerUseSubtitle:
    "基于纯 Rust 的本机桌面操控引擎，提供原生无障碍树（AXTree / UIAutomation）快照、动作批处理、视觉截图与键鼠操控，作为内置 MCP 服务按需提供给智能体。默认关闭，始终硬拦截 Ollie 自身窗口与系统鉴权弹窗，Plan 模式仅允许只读观测。",
  computerUseBuiltinBadge: "ollie_computer · 13 个工具",
  computerUseEnabledToast: "已启用内置桌面操控",
  computerUseDisabledToast: "已停用内置桌面操控",
  computerSettingsSavedToast: "已保存桌面操控配置",
  computerDoctorTitle: "桌面环境体检 (Computer Doctor)",
  computerDoctorChecking: "正在检测系统权限与显示器…",
  computerDoctorRefresh: "重新体检",
  computerDoctorUnsupported:
    "当前平台（{platform}）暂不支持桌面操控，目前支持 macOS 13.5+ 与 Windows 11。",
  computerDoctorReady: "已就绪",
  computerDoctorPermissionsNeeded: "需要授权",
  computerPermScreenRecording: "屏幕录制",
  computerPermScreenRecordingDesc: "截取目标窗口与屏幕画面",
  computerPermAccessibility: "辅助功能",
  computerPermAccessibilityDesc: "聚焦窗口并模拟键鼠操作",
  computerPermGranted: "已授权",
  computerPermMissing: "未授权",
  computerPermRequest: "前往授权",
  computerPermRequesting: "请求中…",
  computerRestartAfterGrantHint:
    "macOS 授予「屏幕录制」权限后，需完全退出并重启 Ollie 才会生效。",
  computerWindowsInfoTitle: "Windows 11 DPI 与 UIPI 保护",
  computerWindowsInfoDesc:
    "已启用跨屏异构 DPI 精确坐标校准。Ollie 以普通用户权限运行，受 Windows UIPI 隔离限制无法点击管理员提权窗口，命中时将直接返回清晰诊断提示。",
  computerDisplaysLabel: "显示器",
  computerDisplayPrimary: "主屏",
  computerNoDisplays: "未检测到显示器",
  computerHotkeyMetaLabel: "急停热键",
  computerShortcutRegistered: "全局热键已注册",
  computerShortcutNotRegistered: "热键未注册",
  computerResolutionLabel: "截图最大长边",
  computerResolutionHint:
    "按长边等比降采样，平衡视觉识别清晰度与多模态 Token 消耗。",
  computerResolution1024: "1024 px — 轻量快速",
  computerResolution1280: "1280 px — 均衡清晰（推荐）",
  computerResolution1568: "1568 px — 高清细节",
  computerResolutionCompact1024: "1024 px",
  computerResolutionCompact1280: "1280 px",
  computerResolutionCompact1568: "1568 px",
  computerResolutionRecTag: "推荐",
  computerAdvancedToggle: "安全护栏与缓存管理",
  computerTerminalBlockedBadge: "终端已拦截",
  computerTerminalAllowedBadge: "终端已放行",
  computerCustomBlockedCountBadge: "自定义屏蔽 {count} 项",
  computerEmergencyShortcutCustomLabel: "自定义快捷键表达式",
  computerAllowTerminalLabel: "允许操控桌面终端模拟器",
  computerAllowTerminalDesc:
    "默认拦截 Terminal、iTerm2、Warp、Alacritty、Kitty 及 Windows Terminal 等桌面终端。",
  computerAllowTerminalWarning:
    "安全提示：放行桌面终端模拟器可能让智能体通过图形终端输入任意命令，绕过 Ollie 的 CLI 沙箱与命令审批策略。除非确有需要，建议保持关闭。",
  computerBlockedAppsLabel: "自定义屏蔽应用列表",
  computerBlockedAppsPlaceholder:
    "每行一个或用逗号分隔，支持应用名、Bundle ID 或可执行文件名（如 Slack、KeePassXC）",
  computerBlockedAppsHint:
    "Ollie 自身窗口与系统鉴权弹窗（macOS TCC / SecurityAgent、Windows UAC）始终硬拦截不可关闭；密码管理器默认拦截。",
  computerEmergencyShortcutLabel: "全局急停快捷键",
  computerEmergencyShortcutHint:
    "在任意应用前台按下均可立即中止桌面操控回合，并自动释放可能按下的修饰键。",
  computerEmergencyShortcutPlaceholder: "CommandOrControl+Shift+Escape",
  computerShortcutPresets: "快捷预设",
  computerResetShortcut: "恢复默认",
  computerSaveControls: "保存",
  computerScreenshotCacheLabel: "截图缓存",
  computerScreenshotCacheStats: "{count} 张 · {size}",
  computerScreenshotCacheHint:
    "保存于本地 {dir}。最多保留最近 100 张，超过 24 小时自动清理。",
  computerClearScreenshots: "一键清空截图",
  computerOpenScreenshotsDir: "打开目录",
  computerActiveControlBanner: "Ollie 正在控制：{target}",
  computerDesktopFallback: "桌面",
  computerEmergencyStopBtn: "立即急停",
  computerDoctorFailed: "桌面操控环境检测失败：{reason}",
  computerPermissionRequestFailed: "权限请求失败：{reason}",
  computerScopeUpdateFailed: "切换桌面控制范围失败：{reason}",
  computerScopeChecking: "正在核对范围…",
  computerScopeRetry: "读取范围失败，点击重试",
  computerScopeBusy: "正在保存桌面控制范围，请稍后重新发送。",
  computerScopeWindowLost: "已锁定的窗口不可用，桌面控制已暂停。请重新选择窗口后继续。",
  computerEmergencyStoppedToast:
    "已触发桌面急停，中止了 {count} 个正在操控桌面的轮次。",
  computerEmergencyStopIdleToast:
    "已触发桌面急停（当前无活跃桌面控制会话）。",
  computerEmergencyStopFailed: "急停失败：{reason}",
  computerScreenshotsClearedToast: "已清理 {count} 张缓存截图。",
  computerScreenshotsClearFailed: "清空截图缓存失败：{reason}",
  computerScopeTitle: "本会话桌面控制范围",
  computerScopeSubtitle:
    "按会话保存应用锁定和暂停状态。重启 Ollie 或锁定的窗口失效后，需重新选择窗口。",
  computerScopeFullDesktop: "全桌面",
  computerScopeFullDesktopDesc:
    "允许操作所有非黑名单可见窗口（自动拦截 Ollie 自身与高危弹窗）",
  computerScopePaused: "已暂停",
  computerScopePausedDesc: "暂停本会话的桌面控制，直到你重新选择范围",
  computerScopeLockedShort: "锁定: {target}",
  computerScopeControllingShort: "正在控制: {target}",
  computerScopeWindowsHeader: "锁定到运行中的窗口或应用",
  computerScopeRefreshWindows: "刷新窗口列表",
  computerScopeLoadingWindows: "正在枚举可见桌面窗口…",
  computerScopeNoWindows: "未发现可锁定的可见桌面窗口。",
  computerScopeLockApp: "锁定应用",
  computerScopeLockAppTitle: "锁定 {app} 的全部窗口",
  computerScopeWindowUntitled: "（无标题窗口）",
  computerScopeHiddenBlocked: "已自动隐藏 {count} 个受保护/拦截窗口",
  computerScopeStopNow: "停止桌面控制",
  computerScopeOpenSettings: "桌面操控设置",
  toolViewScreenshot: "查看截图",
  toolScreenshotUnavailable: "无法加载缩略图（截图可能已被清理或移动）。",
  computerHudControlling: "Ollie 正在控制: {target}",
  computerHudIdle: "Ollie 桌面控制待命",
  computerHudQueued: "+{count} 排队",
  computerHudStop: "停止",
  computerHudStopping: "正在停止…",
};

export type TranslationKey = keyof typeof enUS;

const DICTS: Record<Locale, Dictionary> = {
  "en-US": enUS,
  "zh-CN": zhCN,
};

export interface I18nContextValue {
  locale: Locale;
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
}

export const I18nContext = createContext<I18nContextValue>({
  locale: "zh-CN",
  t: (key) => zhCN[key],
});

export function createTranslator(locale: Locale) {
  const dict = DICTS[locale] ?? zhCN;
  return (key: TranslationKey, vars?: Record<string, string | number>) => {
    let text = dict[key] ?? enUS[key] ?? key;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        text = text.replace(`{${k}}`, String(v));
      }
    }
    return text;
  };
}

export function useI18n() {
  return useContext(I18nContext);
}

export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}

function trimMetricDecimal(value: number): string {
  return value.toFixed(2).replace(/(\.\d*?[1-9])0+|\.0+$/, "$1");
}

export function formatTokenMetric(tokens: number): string {
  const safe = Number.isFinite(tokens) ? Math.max(0, Math.round(tokens)) : 0;
  if (safe < 1_000) return String(safe);
  if (safe < 1_000_000) {
    const inK = safe / 1_000;
    if (Number(inK.toFixed(2)) >= 1_000) {
      return "1M";
    }
    return `${trimMetricDecimal(inK)}K`;
  }
  return `${trimMetricDecimal(safe / 1_000_000)}M`;
}

export function formatTurnDuration(
  startedAt: string,
  completedAt: string | null | undefined,
  locale: Locale,
  nowMs?: number
): string | null {
  if (!startedAt) return null;
  const startMs = Date.parse(startedAt);
  if (Number.isNaN(startMs)) return null;

  let endMs: number;
  if (completedAt != null && completedAt !== "") {
    endMs = Date.parse(completedAt);
    if (Number.isNaN(endMs)) return null;
  } else if (typeof nowMs === "number" && Number.isFinite(nowMs)) {
    endMs = nowMs;
  } else {
    return null;
  }

  const ms = Math.max(0, endMs - startMs);
  const isZh = locale === "zh-CN";

  if (ms < 100) {
    return isZh ? "< 1 秒" : "< 1s";
  }
  if (ms < 1000) {
    const subSec = Math.max(0.1, Math.round(ms / 100) / 10);
    if (subSec >= 1) {
      return isZh ? "1 秒" : "1s";
    }
    return isZh ? `${subSec.toFixed(1)} 秒` : `${subSec.toFixed(1)}s`;
  }

  const totalSecs = Math.floor(ms / 1000);
  if (totalSecs < 60) {
    return isZh ? `${totalSecs} 秒` : `${totalSecs}s`;
  }

  if (totalSecs < 3600) {
    const mins = Math.floor(totalSecs / 60);
    const remSecs = totalSecs % 60;
    if (isZh) {
      return remSecs > 0 ? `${mins} 分 ${remSecs} 秒` : `${mins} 分`;
    }
    return remSecs > 0 ? `${mins}m ${remSecs}s` : `${mins}m`;
  }

  const hrs = Math.floor(totalSecs / 3600);
  const remMins = Math.floor((totalSecs % 3600) / 60);
  const remSecs = totalSecs % 60;
  if (isZh) {
    if (remSecs > 0) return `${hrs} 小时 ${remMins} 分 ${remSecs} 秒`;
    if (remMins > 0) return `${hrs} 小时 ${remMins} 分`;
    return `${hrs} 小时`;
  }
  if (remSecs > 0) return `${hrs}h ${remMins}m ${remSecs}s`;
  if (remMins > 0) return `${hrs}h ${remMins}m`;
  return `${hrs}h`;
}

export function formatTurnUsageTooltip(usage: TokenUsage, locale: Locale): string {
  const t = createTranslator(locale);
  const safeInt = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0);
  const fmtInt = (n: number) => n.toLocaleString("en-US");
  const input = safeInt(usage.inputTokens);
  const output = safeInt(usage.outputTokens);
  const total = input + output;
  const cacheRead = safeInt(usage.cacheReadTokens);
  const cacheWrite = safeInt(usage.cacheWriteTokens);

  const cacheParts: string[] = [];
  if (cacheRead > 0) {
    cacheParts.push(t("turnStatsTooltipCacheRead", { count: fmtInt(cacheRead) }));
  }
  if (cacheWrite > 0) {
    cacheParts.push(t("turnStatsTooltipCacheWrite", { count: fmtInt(cacheWrite) }));
  }

  const costText = formatCost(usage.totalCostUsd);
  const cost = costText ? t("turnStatsTooltipCost", { cost: costText }) : "";

  return t("turnStatsTooltip", {
    input: fmtInt(input),
    output: fmtInt(output),
    total: fmtInt(total),
    cache: cacheParts.join(""),
    cost,
  });
}

export function formatCost(usd: number | null | undefined): string | null {
  if (usd == null || Number.isNaN(usd)) return null;
  if (usd < 0.0001) return "<$0.0001";
  return `$${usd.toFixed(4)}`;
}

export function formatTurnTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function formatTurnNavCounter(seq: number, total: number, locale: Locale): string {
  const safeSeq = Math.max(0, Math.trunc(seq));
  const safeTotal = Math.max(0, Math.trunc(total));
  const padded = String(safeSeq).padStart(2, "0");
  return createTranslator(locale)("turnNavCounter", { seq: padded, total: safeTotal });
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`+([^`]+)`+/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(^|[^\w])__([^_]+)__(?=[^\w]|$)/g, "$1$2")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, "$1$2");
}

function cleanMarkdownLines(raw: string): string {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Skip horizontal rules and Markdown table separator rows
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) continue;
    if (/^\|?[\s:]*-{3,}[\s:]*(?:\|[\s:]*-{3,}[\s:]*)+\|?$/.test(trimmed)) continue;

    let cleaned = trimmed
      .replace(/^>+\s?/, "")
      .replace(/^#{1,6}\s+/, "")
      .replace(/^[-*+]\s+/, "");

    // Strip Markdown table pipes into clean inline text
    if (cleaned.includes("|")) {
      cleaned = cleaned
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((cell) => cell.trim())
        .filter(Boolean)
        .join(" ");
    }

    cleaned = stripInlineMarkdown(cleaned).replace(/\s+/g, " ").trim();
    if (cleaned) out.push(cleaned);
  }
  return out.join(" ").replace(/\s+/g, " ").trim();
}

export function extractPlainTextSnippet(raw: string, maxLength = 260): string {
  if (!raw || !raw.trim()) return "";
  const normalized = raw.replace(/\r\n?/g, "\n");
  // Remove fenced code blocks (complete or unclosed while streaming)
  const withoutFences = normalized.replace(
    /(?:^|\n)[ \t]*(?:```+|~~~+)[^\n]*(?:\n[\s\S]*?(?:\n[ \t]*(?:```+|~~~+)[ \t]*(?=\n|$)|$)|$)/g,
    "\n"
  );
  let text = cleanMarkdownLines(withoutFences);
  if (!text) {
    // Fallback for code-only replies: drop fence markers and keep compact code text
    const strippedFenceLines = normalized.replace(/^[ \t]*(?:```+|~~~+)[^\n]*$/gm, "");
    text = strippedFenceLines.replace(/\s+/g, " ").trim();
  }
  if (maxLength > 0 && text.length > maxLength) {
    return `${text.slice(0, maxLength - 1).trimEnd()}…`;
  }
  return text;
}

export function formatRelativeTime(iso: string, locale: Locale): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return locale === "zh-CN" ? "刚刚" : "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return locale === "zh-CN" ? `${mins}分钟前` : `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return locale === "zh-CN" ? `${hrs}小时前` : `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return locale === "zh-CN" ? `${days}天前` : `${days}d ago`;
}
