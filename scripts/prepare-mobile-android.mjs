#!/usr/bin/env node
/**
 * Idempotently merges required LAN/Camera/Notification permissions from
 * `src-mobile/android-manifest-permissions.xml` into the generated Tauri v2 Android
 * manifest (`src-mobile/gen/android/app/src/main/AndroidManifest.xml`).
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function mergeAndroidManifestPermissions(manifestXml, permissionsXml) {
  const permMatches = [...permissionsXml.matchAll(/<uses-permission\s+android:name="([^"]+)"\s*\/>/g)];
  const missingTags = [];

  for (const match of permMatches) {
    const permName = match[1];
    if (!manifestXml.includes(`"${permName}"`)) {
      missingTags.push(`    <uses-permission android:name="${permName}" />`);
    }
  }

  if (missingTags.length === 0) {
    return manifestXml;
  }

  const block = `${missingTags.join("\n")}\n`;
  if (/<application[\s>]/.test(manifestXml)) {
    return manifestXml.replace(/(\s*<application[\s>])/, `\n${block}$1`);
  }
  if (manifestXml.includes("</manifest>")) {
    return manifestXml.replace("</manifest>", `${block}</manifest>`);
  }
  throw new Error("Invalid AndroidManifest.xml: missing <application> and </manifest> tags.");
}

export function prepareMobileAndroid(options = {}) {
  const mobileRoot = resolve(
    options.mobileRoot ?? join(dirname(fileURLToPath(import.meta.url)), "..", "src-mobile")
  );
  const manifestPath = join(
    mobileRoot,
    "gen",
    "android",
    "app",
    "src",
    "main",
    "AndroidManifest.xml"
  );
  const permsPath = join(mobileRoot, "android-manifest-permissions.xml");

  if (!existsSync(manifestPath)) {
    throw new Error(`Missing ${manifestPath}. Run 'tauri android init' in src-mobile first.`);
  }
  if (!existsSync(permsPath)) {
    throw new Error(`Missing ${permsPath}.`);
  }

  const manifestXml = readFileSync(manifestPath, "utf8");
  const permsXml = readFileSync(permsPath, "utf8");
  const merged = mergeAndroidManifestPermissions(manifestXml, permsXml);
  writeFileSync(manifestPath, merged, "utf8");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let mobileRoot;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--mobile-root" && args[i + 1]) {
      mobileRoot = args[++i];
    }
  }
  prepareMobileAndroid({ mobileRoot });
  console.log("Prepared Ollie Mobile AndroidManifest.xml permissions.");
}
