/**
 * @module @ollie/agents/driver
 *
 * 统一 CLI 子进程驱动宿主 `CliProcessAgentDriver` 与默认驱动注册表工厂。
 *
 * 架构职责：
 * 1. 实现 `@ollie/agent-sdk` 的 `AgentDriver` 接口，完全依据声明式 `manifest.protocol` 分发至对应协议执行器
 *    （`codex-app-server` / `claude-stream-json` / `acp` / `dsh-headless` / `generic-stdio`），
 *    杜绝在核心驱动层硬编码厂商 ID 分支；
 * 2. 内置分级常驻暖会话池（Codex 共享多路复用、Claude 双向持久流、ACP 常驻子进程）、
 *    空闲 TTL（默认 10 分钟）与静默活跃看门狗（默认 15 分钟），并在退出/取消时清理整棵进程树；
 * 3. 支持 BYOS 非 `$HOME` 专用隔离目录资产镜像、轻量级被动认证探测（`probeAccount`）与被动模型目录学习。
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, constants } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import {
  validateAgentDriver,
  type AgentDriver,
  type AgentEventSink,
  type AgentManifest,
  type AgentModeDescriptor,
  type AgentModelDescriptor,
  type AgentSessionOptions,
  type AgentTurnInput,
  type AgentTurnOutcome,
  type ContextHandoffBlock,
  type NativeSessionRef,
} from "@ollie/agent-sdk";
import type {
  AccountProbeResult,
  AgentAccountRecord,
  AgentId,
  AgentProtocolKind,
  BuiltinAgentId,
  CustomAgentConfig,
} from "@ollie/contracts";
import { prepareIsolatedAccountHome, probeAccountAuth } from "./account-home.ts";
import { BUILTIN_AGENT_MODELS, UNIFIED_AGENT_MODE_DESCRIPTORS } from "./catalogs.ts";
import { buildSanitizedAgentEnv } from "./env.ts";
import { BUILTIN_AGENT_MANIFESTS, createCustomAgentManifest, resolveManifestProtocol } from "./manifests.ts";
import { AcpWarmPool, runAcpTurn } from "./protocol/acp-runner.ts";
import { ClaudeWarmPool, runClaudeCodeTurn } from "./protocol/claude-runner.ts";
import {
  CodexServerPool,
  discoverCodexAppServerModels,
  runCodexAppServerTurn,
  type CodexModelCacheController,
} from "./protocol/codex-runner.ts";
import { runDshHeadlessTurn } from "./protocol/dsh-runner.ts";
import {
  terminateProcessTree,
  type ActiveSessionState,
  type DriverExecutionContext,
} from "./protocol/shared.ts";
import { runGenericStdioTurn } from "./protocol/stdio-runner.ts";

const execFileAsync = promisify(execFile);

export interface CliProcessAgentDriverOptions {
  readonly permissionTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly silenceTimeoutMs?: number;
  readonly baseEnv?: NodeJS.ProcessEnv;
}

/**
 * 生产级多协议 CLI 子进程驱动实现，覆盖全部 5 款内置编程 Agent 与自定义本地 ACP / stdio Agent。
 */
export class CliProcessAgentDriver implements AgentDriver {
  readonly manifest: AgentManifest;
  readonly protocol: AgentProtocolKind;
  /** 动态模型列表缓存有效期（5 分钟） */
  private static readonly MODELS_CACHE_TTL_MS = 5 * 60_000;
  private readonly sessions = new Map<NativeSessionRef, ActiveSessionState>();
  private readonly permissionTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly silenceTimeoutMs: number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly codexPool = new CodexServerPool();
  private readonly claudePool = new ClaudeWarmPool();
  private readonly acpPool = new AcpWarmPool();
  private cachedModels: { expiresAt: number; models: readonly AgentModelDescriptor[]; persistent?: boolean } | null = null;
  private inFlightModelsPromise: Promise<AgentModelDescriptor[]> | null = null;

  constructor(manifest: AgentManifest, options?: CliProcessAgentDriverOptions) {
    this.manifest = manifest;
    this.protocol = resolveManifestProtocol(manifest);
    this.permissionTimeoutMs = options?.permissionTimeoutMs ?? 5 * 60 * 1000;
    this.idleTimeoutMs = options?.idleTimeoutMs ?? 10 * 60 * 1000;
    this.silenceTimeoutMs = options?.silenceTimeoutMs ?? 15 * 60 * 1000;
    this.baseEnv = options?.baseEnv ?? process.env;
  }

  private get executionContext(): DriverExecutionContext {
    return {
      manifest: this.manifest,
      baseEnv: this.baseEnv,
      permissionTimeoutMs: this.permissionTimeoutMs,
      idleTimeoutMs: this.idleTimeoutMs,
      silenceTimeoutMs: this.silenceTimeoutMs,
    };
  }

  private get codexModelCache(): CodexModelCacheController {
    return {
      ttlMs: CliProcessAgentDriver.MODELS_CACHE_TTL_MS,
      getCached: () => this.cachedModels,
      setCached: (models) => {
        this.cachedModels = {
          expiresAt: Date.now() + CliProcessAgentDriver.MODELS_CACHE_TTL_MS,
          models,
        };
      },
      getInFlight: () => this.inFlightModelsPromise,
    };
  }

  /**
   * 扫描白名单 `PATH` 中首个可执行二进制并尝试读取 `--version` 首行输出，
   * 供 `/api/doctor` 展示各 Agent 的安装就绪状态。
   */
  async detectInstallation(): Promise<{
    installed: boolean;
    binaryPath: string | null;
    version: string | null;
  }> {
    const binary = this.manifest.command[0]!;
    let foundPath: string | null = null;
    if (binary.includes("/") || binary.includes("\\")) {
      try {
        await access(binary, constants.X_OK);
        foundPath = binary;
      } catch {
        foundPath = null;
      }
    } else {
      const pathEnv = this.baseEnv.PATH ?? "";
      const dirs = pathEnv.split(delimiter).filter(Boolean);
      for (const dir of dirs) {
        const candidate = join(dir, binary);
        try {
          await access(candidate, constants.X_OK);
          foundPath = candidate;
          break;
        } catch {
          // 继续检索下一个 PATH 目录
        }
      }
    }
    if (!foundPath) {
      return { installed: false, binaryPath: null, version: null };
    }
    try {
      const { stdout } = await execFileAsync(foundPath, ["--version"], {
        timeout: 3000,
        env: buildSanitizedAgentEnv(this.manifest, this.baseEnv),
      });
      return {
        installed: true,
        binaryPath: foundPath,
        version: stdout.trim().split("\n")[0] ?? null,
      };
    } catch {
      return { installed: true, binaryPath: foundPath, version: null };
    }
  }

  /** 从 SQLite 持久化缓存预热模型列表，避免服务重启后退回过时静态列表 */
  setCachedModels(models: readonly AgentModelDescriptor[]): void {
    if (models.length === 0) return;
    this.cachedModels = {
      expiresAt: Date.now() + CliProcessAgentDriver.MODELS_CACHE_TTL_MS,
      models: [...models],
      persistent: true,
    };
  }

  /** 显式刷新模型目录（仅在用户点击 Refresh Models 时触发主动探测） */
  async refreshModels(): Promise<readonly AgentModelDescriptor[]> {
    this.cachedModels = null;
    if (this.protocol === "codex-app-server") {
      const discovered = await discoverCodexAppServerModels(this.manifest, this.baseEnv).catch(() => []);
      if (discovered.length > 0) {
        this.cachedModels = {
          expiresAt: Date.now() + CliProcessAgentDriver.MODELS_CACHE_TTL_MS,
          models: discovered,
        };
        return discovered;
      }
    }
    return this.listModels();
  }

  /**
   * 返回当前 Agent 的可用模型列表：优先返回有效缓存/被动学到的模型，
   * 对 Codex App-Server 支持并发去重的动态 `model/list`，其余返回静态基线目录。
   */
  async listModels(): Promise<readonly AgentModelDescriptor[]> {
    if (this.cachedModels && (this.cachedModels.persistent || Date.now() < this.cachedModels.expiresAt)) {
      return this.cachedModels.models;
    }
    if (this.protocol === "codex-app-server") {
      if (!this.inFlightModelsPromise) {
        this.inFlightModelsPromise = discoverCodexAppServerModels(this.manifest, this.baseEnv)
          .catch(() => [])
          .finally(() => {
            this.inFlightModelsPromise = null;
          });
      }
      const discovered = await this.inFlightModelsPromise;
      if (discovered.length > 0) {
        this.cachedModels = {
          expiresAt: Date.now() + CliProcessAgentDriver.MODELS_CACHE_TTL_MS,
          models: discovered,
        };
        return discovered;
      }
    }
    const builtin = BUILTIN_AGENT_MODELS[this.manifest.id as BuiltinAgentId];
    return builtin ?? [{ id: "default", displayName: `${this.manifest.displayName} Default`, contextWindow: null, isDefault: true }];
  }

  /** 所有内置与自定义 Agent 统一暴露同一套 4 档执行模式（Plan / Supervised / Accept Edits / Auto） */
  async listModes(): Promise<readonly AgentModeDescriptor[]> {
    return UNIFIED_AGENT_MODE_DESCRIPTORS;
  }

  /** 轻量级被动探测 BYOS 账号的本地登录凭据状态 */
  async probeAccount(account: AgentAccountRecord): Promise<AccountProbeResult> {
    return probeAccountAuth(this.manifest, account, this.baseEnv);
  }

  /**
   * 建立或恢复内存会话映射；若绑定了 BYOS 账号隔离目录，自动确保目录存在并镜像非凭据用户资产。
   */
  async ensureSession(
    ref: NativeSessionRef | null,
    options: AgentSessionOptions,
  ): Promise<NativeSessionRef> {
    if (options.account?.isolatedHomePath) {
      await prepareIsolatedAccountHome(this.manifest, options.account, this.baseEnv.HOME);
    }
    if (ref && this.sessions.has(ref)) {
      const existing = this.sessions.get(ref)!;
      existing.options = options;
      existing.lastActivityAt = Date.now();
      return ref;
    }
    const resolvedRef = ref ?? `${this.manifest.id}-sess-${randomUUID().slice(0, 12)}`;
    const isSynthetic = resolvedRef.startsWith(`${this.manifest.id}-sess-`);
    this.sessions.set(resolvedRef, {
      ref: resolvedRef,
      options,
      activeChild: null,
      nativeThreadId: isSynthetic ? null : resolvedRef,
      aborted: false,
      lastActivityAt: Date.now(),
    });
    return resolvedRef;
  }

  /**
   * 严格按声明式 `manifest.protocol` 路由执行单轮对话，并被动捕获协议上报的 `models.discovered`。
   */
  async runTurn(
    ref: NativeSessionRef,
    input: AgentTurnInput,
    contextBlocks: readonly ContextHandoffBlock[],
    sink: AgentEventSink,
  ): Promise<AgentTurnOutcome> {
    const session = this.sessions.get(ref);
    if (!session) {
      return {
        status: "failed",
        answerText: "",
        usage: null,
        failureReason: `Session ${ref} not initialized`,
      };
    }

    const wrappedSink: AgentEventSink = {
      emit: async (event) => {
        if (event.type === "models.discovered" && event.models.length > 0) {
          this.setCachedModels(event.models);
        }
        await sink.emit(event);
      },
      requestPermission: (req) => sink.requestPermission(req),
      ...(sink.requestQuestion ? { requestQuestion: (req) => sink.requestQuestion!(req) } : {}),
    };

    const ctx = this.executionContext;
    switch (this.protocol) {
      case "codex-app-server":
        return runCodexAppServerTurn(ctx, this.codexModelCache, this.codexPool, session, input, contextBlocks, wrappedSink);
      case "claude-stream-json":
        return runClaudeCodeTurn(ctx, this.claudePool, session, input, contextBlocks, wrappedSink);
      case "acp":
        return runAcpTurn(ctx, this.acpPool, session, input, contextBlocks, wrappedSink);
      case "dsh-headless":
        return runDshHeadlessTurn(ctx, session, input, contextBlocks, wrappedSink);
      case "generic-stdio":
      default:
        return runGenericStdioTurn(ctx, session, input, contextBlocks, wrappedSink);
    }
  }

  /**
   * 向正在运行的常驻或活跃子进程实时写入用户插话纠偏指令。
   */
  async steer(ref: NativeSessionRef, steeringText: string): Promise<void> {
    const session = this.sessions.get(ref);
    if (!session) return;
    if (session.steerCurrentTurn) {
      await session.steerCurrentTurn(steeringText);
      return;
    }
    const child = session.activeChild;
    if (!child || child.stdin.destroyed) {
      return;
    }
    const payload =
      this.protocol === "acp"
        ? {
            jsonrpc: "2.0",
            method: "session/prompt",
            params: { sessionId: session.nativeThreadId ?? ref, prompt: [{ type: "text", text: steeringText }] },
          }
        : {
            jsonrpc: "2.0",
            method: "turn/steer",
            params: { threadId: session.nativeThreadId ?? ref, input: [{ type: "text", text: steeringText }] },
          };
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  /**
   * 中止当前轮次（常驻进程优先走协议内取消，避免连带误杀同进程的其他并发会话；否则回收整棵进程树）。
   */
  async abort(ref: NativeSessionRef): Promise<void> {
    const session = this.sessions.get(ref);
    if (!session) return;
    session.aborted = true;
    if (session.abortCurrentTurn) {
      await session.abortCurrentTurn();
      return;
    }
    terminateProcessTree(session.activeChild);
  }

  async dispose(ref: NativeSessionRef): Promise<void> {
    const session = this.sessions.get(ref);
    await this.abort(ref);
    if (session?.disposeWarm) {
      await session.disposeWarm();
    }
    this.acpPool.disposeSession(ref);
    this.claudePool.disposeSession(ref);
    this.sessions.delete(ref);
  }

  async shutdown(): Promise<void> {
    for (const ref of [...this.sessions.keys()]) {
      await this.dispose(ref);
    }
    this.codexPool.disposeAll();
    this.claudePool.disposeAll();
    this.acpPool.disposeAll();
  }
}

/**
 * 根据清单映射批量构造并校验内置 Agent 驱动实例集合。
 */
export function createBuiltinAgentDrivers(
  manifests: Readonly<Record<BuiltinAgentId, AgentManifest>>,
  options?: CliProcessAgentDriverOptions,
): Map<AgentId, AgentDriver> {
  const drivers = new Map<AgentId, AgentDriver>();
  for (const manifest of Object.values(manifests)) {
    const driver = new CliProcessAgentDriver(manifest, options);
    validateAgentDriver(driver);
    drivers.set(manifest.id, driver);
  }
  return drivers;
}

/**
 * 构造并校验用户注册的自定义本地 ACP / stdio Agent 驱动实例。
 */
export function createCustomAgentDriver(
  config: CustomAgentConfig,
  options?: CliProcessAgentDriverOptions,
): CliProcessAgentDriver {
  const manifest = createCustomAgentManifest(config);
  const driver = new CliProcessAgentDriver(manifest, options);
  validateAgentDriver(driver);
  return driver;
}

/**
 * 创建包含全部 5 款内置 CLI Agent 的默认驱动注册表（供 `apps/ollied` 启动时注入）。
 */
export function createDefaultDriverRegistry(
  options?: CliProcessAgentDriverOptions,
): Map<AgentId, AgentDriver> {
  return createBuiltinAgentDrivers(BUILTIN_AGENT_MANIFESTS, options);
}
