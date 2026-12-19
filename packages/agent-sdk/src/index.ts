import type { AgentAccountRecord, AgentId, TokenUsage } from "@ollie/contracts";

/**
 * Capability-driven CLI Agent manifest.
 * Core logic dispatches strictly on declared capability flags, never on `id` string checks.
 */
export interface AgentCapabilities {
  readonly resume: boolean;
  readonly steer: boolean;
  readonly fork: boolean;
  readonly revert: boolean;
  readonly models: boolean;
  readonly usage: boolean;
  readonly contextInjection: "native" | "extension" | "prompt";
  /** `none` means lack of tool hook — runtime MUST enforce strict sandbox/approval policy, never auto-allow. */
  readonly permissionHook: "native" | "extension" | "none";
}

export interface AgentManifest {
  readonly id: AgentId;
  readonly displayName: string;
  /** Argv array executed directly via `child_process.spawn` without shell interpolation */
  readonly command: readonly string[];
  readonly processModel: "shared" | "per-session";
  readonly maxConcurrency: number;
  /** Strict environment variable allowlist passed to child CLI process */
  readonly envAllowlist: readonly string[];
  /** Environment variable overrides used to isolate BYOS account directories */
  readonly accountHomeEnvKeys: readonly string[];
  readonly capabilities: AgentCapabilities;
}

export type NativeSessionRef = string;

export interface AgentSessionOptions {
  readonly threadId: string;
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly additionalReadOnlyRoots?: readonly string[];
  readonly account?: AgentAccountRecord;
  readonly modelId: string;
  readonly purpose: "coding" | "utility";
}

export interface ContextHandoffBlock {
  readonly blockId: string;
  readonly kind: "system_policy" | "cold_checkpoint" | "warm_history" | "hot_history" | "ambient_chat";
  readonly content: string;
}

export interface AgentTurnInput {
  readonly turnId: string;
  readonly promptText: string;
  readonly modelId: string;
  readonly reasoningEffort?: string;
  readonly agentMode?: string;
  readonly attachments?: readonly {
    readonly name: string;
    readonly mountedPath: string;
    readonly mime: string;
  }[];
}

export interface AgentPermissionRequest {
  readonly requestId: string;
  readonly turnId: string;
  readonly toolName: string;
  readonly targetSummary: string;
  readonly cwd?: string;
  readonly touchedPaths?: readonly string[];
  readonly riskDetail?: Record<string, unknown>;
  readonly expiresAt?: string;
}

export interface AgentPermissionOutcome {
  /** Any timeout, transport disconnect, or parse error MUST resolve to `deny` (Fail-Closed). */
  readonly decision: "allow" | "deny";
  readonly reason: string;
}

export type AgentRuntimeEvent =
  | { type: "session.ready"; turnId: string; nativeSessionRef: NativeSessionRef }
  | { type: "text.delta"; turnId: string; delta: string }
  | { type: "thinking.delta"; turnId: string; delta: string }
  | {
      type: "tool.started";
      turnId: string;
      callId: string;
      toolName: string;
      summary: string;
    }
  | {
      type: "tool.completed";
      turnId: string;
      callId: string;
      toolName: string;
      filesRead?: readonly string[];
      filesChanged?: readonly string[];
      commandRun?: { command: string; exitCode: number };
    }
  | {
      type: "rate_limited";
      turnId: string;
      resetAt: string | null;
      message: string;
    };

export interface AgentEventSink {
  emit(event: AgentRuntimeEvent): Promise<void>;
  requestPermission(request: AgentPermissionRequest): Promise<AgentPermissionOutcome>;
}

export interface AgentModelDescriptor {
  readonly id: string;
  readonly displayName: string;
  readonly contextWindow: number | null;
  readonly isDefault?: boolean;
  readonly supportedReasoningEfforts?: readonly string[];
  readonly defaultReasoningEffort?: string;
}

export interface AgentModeDescriptor {
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  readonly isDefault?: boolean;
}

export interface AgentTurnOutcome {
  readonly status: "completed" | "failed" | "cancelled" | "rate_limited";
  readonly answerText: string;
  readonly usage: TokenUsage | null;
  readonly failureReason: string | null;
  readonly rateLimitResetAt?: string | null;
}

export interface AgentDriver {
  readonly manifest: AgentManifest;
  /** Probes local machine PATH / binary availability for zero-config onboarding */
  detectInstallation(): Promise<{ installed: boolean; binaryPath: string | null; version: string | null }>;
  /** Creates a fresh native session (`ref === null`) or resumes an existing one */
  ensureSession(ref: NativeSessionRef | null, options: AgentSessionOptions): Promise<NativeSessionRef>;
  /** Runs one turn against the session, streaming events & permission prompts to `sink` */
  runTurn(
    ref: NativeSessionRef,
    input: AgentTurnInput,
    contextBlocks: readonly ContextHandoffBlock[],
    sink: AgentEventSink,
  ): Promise<AgentTurnOutcome>;
  /** Injects mid-run user guidance without interrupting the active turn */
  steer?(ref: NativeSessionRef, steeringText: string): Promise<void>;
  abort(ref: NativeSessionRef): Promise<void>;
  listModels?(): Promise<readonly AgentModelDescriptor[]>;
  listModes?(): Promise<readonly AgentModeDescriptor[]>;
  dispose(ref: NativeSessionRef): Promise<void>;
  shutdown?(): Promise<void>;
}

export function validateAgentDriver(driver: AgentDriver): void {
  const { manifest } = driver;
  if (!/^[a-z][a-z0-9-]*$/.test(manifest.id) || !manifest.displayName.trim()) {
    throw new Error(`Invalid agent manifest id or displayName: ${manifest.id}`);
  }
  if (!Number.isSafeInteger(manifest.maxConcurrency) || manifest.maxConcurrency < 1) {
    throw new Error(`Invalid maxConcurrency for agent ${manifest.id}`);
  }
  if (manifest.command.length === 0 || manifest.command.some((arg) => !arg.trim())) {
    throw new Error(`Agent ${manifest.id} command argv must be non-empty`);
  }
  if (manifest.capabilities.steer && typeof driver.steer !== "function") {
    throw new Error(`Agent ${manifest.id} declares steer capability without implementing steer()`);
  }
  if (manifest.capabilities.models && typeof driver.listModels !== "function") {
    throw new Error(`Agent ${manifest.id} declares models capability without implementing listModels()`);
  }
}
