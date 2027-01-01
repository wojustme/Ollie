#!/usr/bin/env node
/**
 * Race-free, idempotent GitHub Release notes section merger used by both
 * `release-desktop.yml` and `release-mobile.yml` so parallel workflows can
 * attach their respective download sections to the same `v*` Release in any order.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function upsertMarkedSection(existingBody, markerName, sectionContent, position = "append") {
  const startTag = `<!-- ${markerName}:start -->`;
  const endTag = `<!-- ${markerName}:end -->`;
  const wrapped = `${startTag}\n${sectionContent.trim()}\n${endTag}`;
  const existing = (existingBody ?? "").replace(/\r\n/g, "\n").trim();

  const blockRe = new RegExp(
    `${escapeRegExp(startTag)}[\\s\\S]*?${escapeRegExp(endTag)}`,
    "m"
  );

  if (blockRe.test(existing)) {
    return `${existing.replace(blockRe, wrapped)}\n`;
  }
  if (!existing) {
    return `${wrapped}\n`;
  }
  if (position === "prepend") {
    return `${wrapped}\n\n${existing}\n`;
  }
  return `${existing}\n\n${wrapped}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let marker = "";
  let position = "append";
  let bodyFile = "";
  let sectionFile = "";
  let outFile = "";

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--marker" && args[i + 1]) marker = args[++i];
    else if (args[i] === "--position" && args[i + 1]) position = args[++i];
    else if (args[i] === "--body-file" && args[i + 1]) bodyFile = args[++i];
    else if (args[i] === "--section-file" && args[i + 1]) sectionFile = args[++i];
    else if (args[i] === "--out-file" && args[i + 1]) outFile = args[++i];
  }

  if (!marker || !sectionFile || !outFile) {
    console.error(
      "Usage: release-notes.mjs --marker <name> --section-file <path> --out-file <path> [--body-file <path>] [--position append|prepend]"
    );
    process.exit(1);
  }

  const existing = bodyFile && existsSync(bodyFile) ? readFileSync(bodyFile, "utf8") : "";
  const section = readFileSync(sectionFile, "utf8");
  const result = upsertMarkedSection(existing, marker, section, position);
  writeFileSync(outFile, result, "utf8");
}
