import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const searchDirs = ["src", "scripts"];

function collectTests(dir, found) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "target") {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTests(full, found);
    } else if (entry.isFile() && entry.name.endsWith(".test.mjs")) {
      found.push(relative(rootDir, full).replaceAll("\\", "/"));
    }
  }
}

const files = [];
for (const dir of searchDirs) {
  collectTests(join(rootDir, dir), files);
}
files.sort();

if (files.length === 0) {
  console.error("No frontend *.test.mjs files found.");
  process.exit(1);
}

const extraArgs = process.argv.slice(2);
const result = spawnSync(
  process.execPath,
  ["--experimental-strip-types", "--test", ...extraArgs, ...files],
  { cwd: rootDir, stdio: "inherit" }
);

if (result.error) {
  console.error(result.error);
  process.exit(1);
}
process.exit(result.status ?? 1);
