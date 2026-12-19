/**
 * @fileoverview `ollie` 顶层 CLI 命令行路由解析器。
 *
 * 统一将命令行参数分流到 5 类运行模式：
 * - `tui`（默认）：直接运行 `ollie` 或 `ollie <dir>` 启动交互式终端对话工作台；
 * - `web`：`ollie web [dir]` 拉起本地 `ollied` 并用默认浏览器打开 Local Web Workbench；
 * - `daemon`：`ollie start|stop|restart|status|logs` 管理本地后台守护进程生命周期；
 * - `doctor`：`ollie doctor` 探测本地 Node/SQLite、守护进程与 5 款内置 CLI Agent；
 * - `help` / `version`：打印使用说明或版本号。
 */
import { resolve } from "node:path";
import {
  AGENT_ACCOUNT_STATUSES,
  type AgentAccountStatus,
  type AgentId,
} from "@ollie/contracts";

/**
 * `ollie` CLI 解析后的结构化路由判别联合类型。
 */
export type CliCommandRoute =
  | {
      /** 交互式 TUI 对话工作台模式 */
      mode: "tui";
      /** 规范化后的本地项目根目录绝对路径 */
      projectDir: string;
      /** 指定重新挂载的已有会话 ID（`--thread`），缺省时自动选用项目会话或新建 */
      threadId: string | null;
      /** 覆盖会话默认 Agent（`--agent`） */
      agentOverride: AgentId | null;
      /** 远程团队 `ollied` WebSocket RPC 地址（`--server`），缺省时连接本机守护进程 */
      serverUrl: string | null;
    }
  | {
      /** 拉起本地守护进程并打开浏览器 Web 工作台 */
      mode: "web";
      /** 预先绑定/激活的项目目录绝对路径 */
      projectDir: string;
      /** 本地守护进程监听端口（默认 3410） */
      port: number;
    }
  | {
      /** 本地守护进程生命周期管理子命令 */
      mode: "daemon";
      action: "start" | "stop" | "restart" | "status" | "logs";
      /** 是否前台阻塞运行（`--foreground`），便于调试或系统服务托管 */
      foreground: boolean;
      /** 守护进程监听端口（默认 3410） */
      port: number;
    }
  | {
      /** 环境与 5 款 CLI Agent 可用性自检模式 */
      mode: "doctor";
    }
  | {
      /** BYOS 多账号池管理子命令（严格通过 WS RPC 与 `ollied` 通信） */
      mode: "accounts";
      action: "list" | "add" | "remove";
      agentId: AgentId | null;
      accountId: string | null;
      label: string | null;
      homePath: string | null;
      priority: number | null;
      status: AgentAccountStatus | null;
      serverUrl: string | null;
      json: boolean;
    }
  | {
      /** 帮助文档或版本号输出模式 */
      mode: "help" | "version";
    };

/**
 * 解析 `ollie` CLI 参数并生成路由描述对象。
 *
 * 无子命令（裸 `ollie` 或 `ollie <dir>`）默认进入交互式 TUI 工作台，
 * 以便开发者在任意仓库目录下零心智负担一键进入多 Agent 对话。
 */
export function parseOllieCliArgs(
  argv: readonly string[],
  cwd = process.cwd(),
): CliCommandRoute {
  if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
    return { mode: "help" };
  }
  if (argv.includes("--version") || argv.includes("-v") || argv[0] === "version") {
    return { mode: "version" };
  }

  const first = argv[0];
  if (first === "doctor") {
    return { mode: "doctor" };
  }

  if (first === "accounts") {
    return parseAccountsCliArgs(argv.slice(1));
  }

  const portIdx = argv.indexOf("--port");
  const port =
    portIdx >= 0 && argv[portIdx + 1] ? Number.parseInt(argv[portIdx + 1]!, 10) || 3410 : 3410;

  if (first === "start" || first === "stop" || first === "restart" || first === "status" || first === "logs") {
    return {
      mode: "daemon",
      action: first,
      foreground: argv.includes("--foreground"),
      port,
    };
  }

  if (first === "web") {
    const dirArg = argv[1] && !argv[1].startsWith("-") ? argv[1] : ".";
    return {
      mode: "web",
      projectDir: resolve(cwd, dirArg),
      port,
    };
  }

  // 默认分支：交互式 TUI 对话工作台（`ollie` 或 `ollie <dir>`）
  let dirArg = ".";
  let threadId: string | null = null;
  let agentOverride: AgentId | null = null;
  let serverUrl: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--thread" && argv[i + 1]) {
      threadId = argv[++i]!;
    } else if (arg === "--agent" && argv[i + 1]) {
      agentOverride = argv[++i]!;
    } else if (arg === "--server" && argv[i + 1]) {
      serverUrl = argv[++i]!;
    } else if (!arg.startsWith("-") && i === 0) {
      dirArg = arg;
    }
  }

  return {
    mode: "tui",
    projectDir: resolve(cwd, dirArg),
    threadId,
    agentOverride,
    serverUrl,
  };
}

function parseAccountsCliArgs(
  args: readonly string[],
): Extract<CliCommandRoute, { mode: "accounts" }> {
  let action: "list" | "add" | "remove" = "list";
  let startIdx = 0;

  const sub = args[0];
  if (sub === "list" || sub === "ls") {
    action = "list";
    startIdx = 1;
  } else if (sub === "add" || sub === "register") {
    action = "add";
    startIdx = 1;
  } else if (sub === "remove" || sub === "rm" || sub === "delete") {
    action = "remove";
    startIdx = 1;
  }

  let agentId: AgentId | null = null;
  let accountId: string | null = null;
  let label: string | null = null;
  let homePath: string | null = null;
  let priority: number | null = null;
  let status: AgentAccountStatus | null = null;
  let serverUrl: string | null = null;
  let json = false;
  const positionals: string[] = [];

  for (let i = startIdx; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--agent" && args[i + 1]) {
      agentId = args[++i]!;
    } else if ((arg === "--id" || arg === "--account-id") && args[i + 1]) {
      accountId = args[++i]!;
    } else if ((arg === "--label" || arg === "--name") && args[i + 1]) {
      label = args[++i]!;
    } else if ((arg === "--home" || arg === "--isolated-home") && args[i + 1]) {
      homePath = args[++i]!;
    } else if (arg === "--priority" && args[i + 1]) {
      const parsed = Number.parseInt(args[++i]!, 10);
      if (Number.isFinite(parsed)) {
        priority = parsed;
      }
    } else if (arg === "--status" && args[i + 1]) {
      const rawStatus = args[++i]!;
      if ((AGENT_ACCOUNT_STATUSES as readonly string[]).includes(rawStatus)) {
        status = rawStatus as AgentAccountStatus;
      }
    } else if (arg === "--server" && args[i + 1]) {
      serverUrl = args[++i]!;
    } else if (!arg.startsWith("-")) {
      positionals.push(arg);
    }
  }

  if (action === "list") {
    if (!agentId && positionals[0]) {
      agentId = positionals[0]!;
    }
  } else if (action === "add") {
    if (!agentId && positionals[0]) {
      agentId = positionals[0]!;
      if (!label && positionals[1]) {
        label = positionals[1]!;
      }
    } else if (!label && positionals[0]) {
      label = positionals[0]!;
    }
  } else if (action === "remove") {
    if (!accountId && positionals[0]) {
      accountId = positionals[0]!;
    }
  }

  return {
    mode: "accounts",
    action,
    agentId,
    accountId,
    label,
    homePath,
    priority,
    status,
    serverUrl,
    json,
  };
}
