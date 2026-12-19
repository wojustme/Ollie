/**
 * @module @ollie/agents/driver
 *
 * 统一 CLI 子进程驱动宿主 `CliProcessAgentDriver` 与默认驱动注册表工厂。
 *
 * 架构职责（对应 `docs/05-agent-runtime-and-desktop.md` 第 1 节）：
 * 1. 实现 `@ollie/agent-sdk` 的 `AgentDriver` 接口，为五大内置 CLI 提供一致的会话管理、
 *    安装探测（`detectInstallation`）、模型目录缓存（5 分钟 TTL + 并发探测去重）、实时插话（`steer`）
 *    与两阶段进程终止（`SIGTERM` -> 2s 后 `SIGKILL`）；
 * 2. 根据 Manifest 启动命令自动路由至对应专用协议执行器（Codex App-Server / ACP v1 / Claude stream-json /
 *    DSH Headless / 通用 stdio）；
 * 3. `createBuiltinAgentDrivers()` / `createDefaultDriverRegistry()` 在注册前统一执行
 *    `validateAgentDriver()`，确保清单能力声明与方法实现严格对齐。
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, constants, mkdir } from "node:fs/promises";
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
import type { AgentId, BuiltinAgentId } from "@ollie/contracts";
import { BUILTIN_AGENT_MODELS, BUILTIN_AGENT_MODES } from "./catalogs.ts";
import { buildSanitizedAgentEnv } from "./env.ts";
import { BUILTIN_AGENT_MANIFESTS } from "./manifests.ts";
import { runAcpTurn } from "./protocol/acp-runner.ts";
import { runClaudeCodeTurn } from "./protocol/claude-runner.ts";
import {
  discoverCodexAppServerModels,
  runCodexAppServerTurn,
  type CodexModelCacheController,
} from "./protocol/codex-runner.ts";
import { runDshHeadlessTurn } from "./protocol/dsh-runner.ts";
import type { ActiveSessionState, DriverExecutionContext } from "./protocol/shared.ts";
import { runGenericStdioTurn } from "./protocol/stdio-runner.ts";

const execFileAsync = promisify(execFile);

/**
 * 生产级多协议 CLI 子进程驱动实现，覆盖全部 5 款内置编程 Agent 与自定义 stdio 插件：
 * - OpenAI Codex CLI（`codex app-server` JSON-RPC）
 * - Claude Code CLI（`claude -p --output-format stream-json --verbose`）
 * - Traex CLI（`traex acp serve` ACP v1 JSON-RPC）
 * - Antigravity CLI（`agy acp` ACP v1 JSON-RPC）
 * - DSH CLI（`dsh --profile headless --json` NDJSON / 纯文本）
 * - 自定义清单或单元测试 Mock JSON-RPC/NDJSON 子进程
 */
export class CliProcessAgentDriver implements AgentDriver {
  readonly manifest: AgentManifest;
  /** 动态模型列表缓存有效期（5 分钟），避免频繁拉起 `codex app-server` 探针 */
  private static readonly MODELS_CACHE_TTL_MS = 5 * 60_000;
  private readonly sessions = new Map<NativeSessionRef, ActiveSessionState>();
  private readonly permissionTimeoutMs: number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private cachedModels: { expiresAt: number; models: readonly AgentModelDescriptor[] } | null = null;
  private inFlightModelsPromise: Promise<AgentModelDescriptor[]> | null = null;

  constructor(
    manifest: AgentManifest,
    options?: { permissionTimeoutMs?: number; baseEnv?: NodeJS.ProcessEnv },
  ) {
    this.manifest = manifest;
    this.permissionTimeoutMs = options?.permissionTimeoutMs ?? 5 * 60 * 1000;
    this.baseEnv = options?.baseEnv ?? process.env;
  }

  private get executionContext(): DriverExecutionContext {
    return {
      manifest: this.manifest,
      baseEnv: this.baseEnv,
      permissionTimeoutMs: this.permissionTimeoutMs,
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

  private get isRealCodexAppServer(): boolean {
    return (
      this.manifest.id === "codex" &&
      this.manifest.command[0] === "codex" &&
      this.manifest.command[1] === "app-server"
    );
  }

  private get isRealAcpServer(): boolean {
    return (
      (this.manifest.id === "antigravity" &&
        this.manifest.command[0] === "agy" &&
        this.manifest.command[1] === "acp") ||
      (this.manifest.id === "traex" &&
        this.manifest.command[0] === "traex" &&
        this.manifest.command[1] === "acp")
    );
  }

  private get isRealClaudeCode(): boolean {
    return this.manifest.id === "claude" && this.manifest.command[0] === "claude";
  }

  private get isRealDshHeadless(): boolean {
    return this.manifest.id === "dsh" && this.manifest.command[0] === "dsh";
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
    const pathEnv = this.baseEnv.PATH ?? "";
    const dirs = pathEnv.split(delimiter).filter(Boolean);
    let foundPath: string | null = null;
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

  /**
   * 返回当前 Agent 的可用模型列表。
   * 对真实 `codex app-server` 执行带 5 分钟缓存与并发去重（`inFlightModelsPromise`）的动态探测，
   * 探测失败或其余 Agent 则即时返回内置静态基线目录。
   */
  async listModels(): Promise<readonly AgentModelDescriptor[]> {
    if (this.isRealCodexAppServer) {
      if (this.cachedModels && Date.now() < this.cachedModels.expiresAt) {
        return this.cachedModels.models;
      }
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

  async listModes(): Promise<readonly AgentModeDescriptor[]> {
    const builtin = BUILTIN_AGENT_MODES[this.manifest.id as BuiltinAgentId];
    return builtin ?? [{ id: "default", displayName: "Default", isDefault: true }];
  }

  /**
   * 建立或恢复内存会话映射；若绑定了 BYOS 账号隔离目录，自动确保该目录已存在。
   * 区分合成临时引用（`<agentId>-sess-*`）与真实远端/本地原生会话 ID，避免拿合成 ID 请求 `resume`。
   */
  async ensureSession(
    ref: NativeSessionRef | null,
    options: AgentSessionOptions,
  ): Promise<NativeSessionRef> {
    if (ref && this.sessions.has(ref)) {
      return ref;
    }
    if (options.account?.isolatedHomePath) {
      await mkdir(options.account.isolatedHomePath, { recursive: true });
    }
    const resolvedRef = ref ?? `${this.manifest.id}-sess-${randomUUID().slice(0, 12)}`;
    const isSynthetic = resolvedRef.startsWith(`${this.manifest.id}-sess-`);
    this.sessions.set(resolvedRef, {
      ref: resolvedRef,
      options,
      activeChild: null,
      nativeThreadId: isSynthetic ? null : resolvedRef,
      aborted: false,
    });
    return resolvedRef;
  }

  /**
   * 按目标 CLI 协议路由并执行单轮对话。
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

    const ctx = this.executionContext;
    if (this.isRealAcpServer) {
      return runAcpTurn(ctx, session, input, contextBlocks, sink);
    }
    if (this.isRealCodexAppServer) {
      return runCodexAppServerTurn(ctx, this.codexModelCache, session, input, contextBlocks, sink);
    }
    if (this.isRealClaudeCode) {
      return runClaudeCodeTurn(ctx, session, input, contextBlocks, sink);
    }
    if (this.isRealDshHeadless) {
      return runDshHeadlessTurn(ctx, session, input, contextBlocks, sink);
    }
    return runGenericStdioTurn(ctx, session, input, contextBlocks, sink);
  }

  /**
   * 向正在运行的子进程实时写入用户插话纠偏指令（ACP 走 `session/prompt`，Codex/通用协议走 `turn/steer`）。
   */
  async steer(ref: NativeSessionRef, steeringText: string): Promise<void> {
    const session = this.sessions.get(ref);
    const child = session?.activeChild;
    if (!child || child.stdin.destroyed) {
      return;
    }
    const payload = this.isRealAcpServer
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
   * 标记会话已中止并优雅终止当前子进程（先发 `SIGTERM`，2 秒仍未退出则强制 `SIGKILL` 兜底）。
   */
  async abort(ref: NativeSessionRef): Promise<void> {
    const session = this.sessions.get(ref);
    if (!session) return;
    session.aborted = true;
    const child = session.activeChild;
    if (child && !child.killed) {
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!child.killed) {
          child.kill("SIGKILL");
        }
      }, 2000).unref();
    }
  }

  async dispose(ref: NativeSessionRef): Promise<void> {
    await this.abort(ref);
    this.sessions.delete(ref);
  }

  async shutdown(): Promise<void> {
    for (const ref of [...this.sessions.keys()]) {
      await this.dispose(ref);
    }
  }
}

/**
 * 根据清单映射批量构造并校验内置 Agent 驱动实例集合。
 */
export function createBuiltinAgentDrivers(
  manifests: Readonly<Record<BuiltinAgentId, AgentManifest>>,
  options?: { permissionTimeoutMs?: number; baseEnv?: NodeJS.ProcessEnv },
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
 * 创建包含全部 5 款 Phase 1 内置 CLI Agent 的默认驱动注册表（供 `apps/ollied` 启动时注入）。
 */
export function createDefaultDriverRegistry(options?: {
  permissionTimeoutMs?: number;
  baseEnv?: NodeJS.ProcessEnv;
}): Map<AgentId, AgentDriver> {
  return createBuiltinAgentDrivers(BUILTIN_AGENT_MANIFESTS, options);
}
