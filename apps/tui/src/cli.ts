#!/usr/bin/env node
import { parseOllieCliArgs } from "./cli-router.ts";
import { probeInstalledAgents } from "./tui-workbench.ts";

export async function runOllieCli(argv = process.argv.slice(2)): Promise<number> {
  const route = parseOllieCliArgs(argv);

  if (route.mode === "version") {
    process.stdout.write("ollie v2.0.0-alpha.0\n");
    return 0;
  }

  if (route.mode === "help") {
    process.stdout.write(
      [
        "Ollie — Local-First Multi-Agent Workbench (TUI + Local Web + Desktop)",
        "",
        "Usage:",
        "  ollie [dir]              Launch interactive TUI conversational workbench (default)",
        "  ollie web [dir]          Ensure ollied is running and open Local Web workbench",
        "  ollie start|stop|status  Manage background ollied daemon",
        "  ollie doctor             Detect local Git, SQLite, and 5 CLI Agents on PATH",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (route.mode === "doctor") {
    const probes = await probeInstalledAgents();
    process.stdout.write("Ollie Environment Doctor:\n");
    for (const p of probes) {
      const badge = p.installedPath ? `✓ ${p.installedPath}` : "✗ not found on PATH";
      process.stdout.write(`  - ${p.displayName} (${p.agentId}): ${badge}\n`);
    }
    return 0;
  }

  process.stdout.write(`Ollie [${route.mode}] ready.\n`);
  return 0;
}
