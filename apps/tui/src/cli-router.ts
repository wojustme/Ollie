import { resolve } from "node:path";
import type { AgentId } from "@ollie/contracts";

export type CliCommandRoute =
  | {
      mode: "tui";
      projectDir: string;
      threadId: string | null;
      agentOverride: AgentId | null;
      serverUrl: string | null;
    }
  | {
      mode: "web";
      projectDir: string;
      port: number;
    }
  | {
      mode: "daemon";
      action: "start" | "stop" | "restart" | "status" | "logs";
      foreground: boolean;
      port: number;
    }
  | {
      mode: "doctor";
    }
  | {
      mode: "help" | "version";
    };

/**
 * Parses `ollie` CLI arguments.
 * Running bare `ollie` or `ollie <dir>` launches the interactive TUI conversational workbench directly.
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

  // Default: Interactive TUI Conversational Workbench (`ollie` or `ollie <dir>`)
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
