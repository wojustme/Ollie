#!/usr/bin/env node
/**
 * Idempotently configures the generated Tauri v2 iOS XcodeGen project (`src-mobile/gen/apple/`)
 * after `tauri ios init`:
 *   1. Copies native AVFoundation QR scanner sources from `src-mobile/ios-native/`.
 *   2. Patches `project.yml` with `Info.plist` keys, `AVFoundation.framework`,
 *      `Externals` static-lib exclusion, and optional `DEVELOPMENT_TEAM`.
 *   3. Regenerates 24-bit opaque RGB AppIcon PNGs from `src-mobile/icons/icon.png` on macOS.
 *   4. Runs `xcodegen generate` to refresh `ollie-mobile.xcodeproj` and `Info.plist`.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const NATIVE_FILES = ["OllieQrScanner.h", "OllieQrScanner.mm", "main.mm"];

const INFO_PLIST_YAML_ENTRIES = [
  {
    key: "CFBundleDisplayName",
    block: "        CFBundleDisplayName: OllieMobile",
  },
  {
    key: "NSLocalNetworkUsageDescription",
    block:
      "        NSLocalNetworkUsageDescription: OllieMobile uses your local Wi-Fi network to discover and establish an end-to-end encrypted LAN connection with Ollie.app on your computer.",
  },
  {
    key: "NSBonjourServices",
    block: "        NSBonjourServices:\n          - _ollie._tcp",
  },
  {
    key: "NSCameraUsageDescription",
    block:
      "        NSCameraUsageDescription: Scan pairing QR codes from Ollie.app and capture photos to attach to coding threads.",
  },
  {
    key: "NSPhotoLibraryUsageDescription",
    block:
      "        NSPhotoLibraryUsageDescription: Select screenshots or photos from your library to attach to coding threads.",
  },
  {
    key: "CFBundleURLTypes",
    block: [
      "        CFBundleURLTypes:",
      "          - CFBundleTypeRole: Editor",
      "            CFBundleURLName: dev.ollie.mobile",
      "            CFBundleURLSchemes:",
      "              - ollie",
    ].join("\n"),
  },
];

/**
 * Idempotently patches `src-mobile/gen/apple/project.yml`.
 */
export function patchIosProjectYml(ymlText, options = {}) {
  const teamId = typeof options.teamId === "string" ? options.teamId.trim() : "";
  const lines = ymlText.replace(/\r\n/g, "\n").split("\n");

  // 1. Optional DEVELOPMENT_TEAM inside settingGroups -> app -> base
  if (teamId) {
    const teamIdx = lines.findIndex((l) => /^\s*DEVELOPMENT_TEAM\s*:/.test(l));
    if (teamIdx >= 0) {
      const indent = lines[teamIdx].match(/^(\s*)/)[1];
      lines[teamIdx] = `${indent}DEVELOPMENT_TEAM: ${teamId}`;
    } else {
      const bundleIdx = lines.findIndex((l) => /^\s*PRODUCT_BUNDLE_IDENTIFIER\s*:/.test(l));
      if (bundleIdx >= 0) {
        const indent = lines[bundleIdx].match(/^(\s*)/)[1];
        lines.splice(bundleIdx + 1, 0, `${indent}DEVELOPMENT_TEAM: ${teamId}`);
      }
    }
  }

  // 2. Ensure `Externals` source entry excludes `**/*.a` so xcodegen never bundles libapp.a as a resource
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)-\s+path:\s*Externals\s*$/);
    if (m) {
      const baseIndent = m[1];
      const nextLine = lines[i + 1] ?? "";
      if (!nextLine.includes("excludes:")) {
        lines.splice(i + 1, 0, `${baseIndent}  excludes: ["**/*.a"]`);
      }
      break;
    }
  }

  // 3. Ensure `AVFoundation.framework` is listed under `dependencies:`
  let text = lines.join("\n");
  if (!text.includes("AVFoundation.framework")) {
    text = text.replace(
      /^(\s*dependencies:\s*\n)/m,
      (full, head) => `${head}      - sdk: AVFoundation.framework\n`
    );
  }

  // 4. Merge missing Info.plist properties right under `properties:` inside `info:`
  const missingInfoBlocks = INFO_PLIST_YAML_ENTRIES.filter(
    (entry) => !new RegExp(`^\\s*${entry.key}:`, "m").test(text)
  ).map((entry) => entry.block);

  if (missingInfoBlocks.length > 0) {
    const insertion = `${missingInfoBlocks.join("\n")}\n`;
    if (/^(\s*properties:\s*\n)/m.test(text)) {
      text = text.replace(/^(\s*properties:\s*\n)/m, (full, head) => `${head}${insertion}`);
    } else {
      throw new Error("Could not locate `info.properties:` block in project.yml");
    }
  }

  return text;
}

/**
 * Flatten `srcIconPath` onto opaque 24-bit RGB PNGs for every icon listed in `AppIcon.appiconset/Contents.json`.
 * Uses macOS CoreGraphics via `swift` (always present alongside Xcode, zero external dependencies).
 */
export function generateOpaqueIosIcons(srcIconPath, iconsetDir) {
  const contentsPath = join(iconsetDir, "Contents.json");
  if (!existsSync(srcIconPath) || !existsSync(contentsPath)) {
    return 0;
  }
  const contents = JSON.parse(readFileSync(contentsPath, "utf8"));
  const images = Array.isArray(contents.images) ? contents.images : [];
  const targets = [];
  const seen = new Set();

  for (const img of images) {
    if (!img.filename || !img.size) continue;
    const basePx = parseFloat(String(img.size).split("x")[0]);
    const scale = parseFloat(String(img.scale ?? "1x").replace("x", "")) || 1;
    const px = Math.round(basePx * scale);
    if (!px || seen.has(img.filename)) continue;
    seen.add(img.filename);
    targets.push({ filename: img.filename, px });
  }

  if (targets.length === 0) return 0;

  const swiftCode = `
import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

let args = CommandLine.arguments
let srcPath = args[1]
let outDir = args[2]
let specJson = args[3]

guard let srcData = try? Data(contentsOf: URL(fileURLWithPath: srcPath)),
      let srcProvider = CGDataProvider(data: srcData as CFData),
      let srcImage = CGImage(pngDataProviderSource: srcProvider, decode: nil, shouldInterpolate: true, intent: .defaultIntent) else {
  fputs("Failed to decode source PNG: \\(srcPath)\\n", stderr)
  exit(1)
}

struct Target: Decodable { let filename: String; let px: Int }
let targets = try JSONDecoder().decode([Target].self, from: Data(specJson.utf8))
let colorSpace = CGColorSpaceCreateDeviceRGB()

for t in targets {
  let w = t.px
  let h = t.px
  guard let ctx = CGContext(
    data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
    space: colorSpace, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
  ) else {
    fputs("Failed to allocate CGContext for \\(t.filename)\\n", stderr)
    exit(1)
  }
  ctx.setFillColor(CGColor(red: 0.035, green: 0.035, blue: 0.043, alpha: 1.0))
  ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
  ctx.interpolationQuality = .high
  ctx.draw(srcImage, in: CGRect(x: 0, y: 0, width: w, height: h))
  guard let outImage = ctx.makeImage() else { exit(1) }
  let outUrl = URL(fileURLWithPath: outDir).appendingPathComponent(t.filename)
  guard let dest = CGImageDestinationCreateWithURL(outUrl as CFURL, UTType.png.identifier as CFString, 1, nil) else {
    fputs("Failed to create PNG destination for \\(t.filename)\\n", stderr)
    exit(1)
  }
  CGImageDestinationAddImage(dest, outImage, nil)
  if !CGImageDestinationFinalize(dest) {
    fputs("Failed to write PNG for \\(t.filename)\\n", stderr)
    exit(1)
  }
}
`;

  execFileSync("swift", ["-", srcIconPath, iconsetDir, JSON.stringify(targets)], {
    input: swiftCode,
    stdio: ["pipe", "inherit", "inherit"],
  });
  return targets.length;
}

export function prepareMobileIos(options = {}) {
  const mobileRoot = resolve(options.mobileRoot ?? join(dirname(fileURLToPath(import.meta.url)), "..", "src-mobile"));
  const appleDir = join(mobileRoot, "gen", "apple");
  const projectYmlPath = join(appleDir, "project.yml");
  if (!existsSync(projectYmlPath)) {
    throw new Error(`Missing ${projectYmlPath}. Run 'tauri ios init' in src-mobile first.`);
  }

  // 1. Copy native Objective-C++ QR scanner sources
  const nativeSrcDir = join(mobileRoot, "ios-native");
  const genSourcesDir = join(appleDir, "Sources", "ollie-mobile");
  mkdirSync(genSourcesDir, { recursive: true });
  for (const file of NATIVE_FILES) {
    const src = join(nativeSrcDir, file);
    if (!existsSync(src)) {
      throw new Error(`Missing native iOS source: ${src}`);
    }
    copyFileSync(src, join(genSourcesDir, file));
  }

  // 2. Patch project.yml
  const originalYml = readFileSync(projectYmlPath, "utf8");
  const patchedYml = patchIosProjectYml(originalYml, { teamId: options.teamId });
  writeFileSync(projectYmlPath, patchedYml, "utf8");

  // 3. Flatten AppIcons to 24-bit opaque RGB on macOS
  if (!options.skipIcons && process.platform === "darwin") {
    const iconSrc = join(mobileRoot, "icons", "icon.png");
    const iconsetDir = join(appleDir, "Assets.xcassets", "AppIcon.appiconset");
    const count = generateOpaqueIosIcons(iconSrc, iconsetDir);
    console.log(`Generated ${count} opaque 24-bit iOS AppIcon PNGs.`);
  }

  // 4. Regenerate Xcode project & Info.plist
  if (!options.skipXcodegen) {
    execFileSync("xcodegen", ["generate"], { cwd: appleDir, stdio: "inherit" });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let teamId = process.env.IOS_DEVELOPMENT_TEAM || process.env.APPLE_DEVELOPMENT_TEAM || "";
  let skipIcons = false;
  let skipXcodegen = false;
  let mobileRoot;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--team" && args[i + 1]) {
      teamId = args[++i];
    } else if (args[i] === "--mobile-root" && args[i + 1]) {
      mobileRoot = args[++i];
    } else if (args[i] === "--skip-icons") {
      skipIcons = true;
    } else if (args[i] === "--skip-xcodegen") {
      skipXcodegen = true;
    }
  }

  prepareMobileIos({ mobileRoot, teamId, skipIcons, skipXcodegen });
  console.log("Prepared OllieMobile iOS XcodeGen project.");
}
