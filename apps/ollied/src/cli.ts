#!/usr/bin/env node
import { OllieDaemon } from "./index.ts";

/**
 * CLI entrypoint for `ollied` (used both standalone for Local Web and as a Tauri v2 Sidecar).
 */
export function startCliDaemon(argv = process.argv.slice(2)): OllieDaemon {
  const portFlagIdx = argv.indexOf("--port");
  const port =
    portFlagIdx >= 0 && argv[portFlagIdx + 1]
      ? Number.parseInt(argv[portFlagIdx + 1]!, 10)
      : 3410;
  const dbFlagIdx = argv.indexOf("--db");
  const databasePath =
    dbFlagIdx >= 0 && argv[dbFlagIdx + 1] ? argv[dbFlagIdx + 1]! : ":memory:";

  return new OllieDaemon({
    mode: "local_solo",
    host: "127.0.0.1",
    port,
    databasePath,
  });
}
