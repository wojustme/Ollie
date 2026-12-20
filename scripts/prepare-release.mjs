#!/usr/bin/env node
/**
 * @fileoverview Ollie v2 多端版本一致性校验与发布前版本同步脚本（零外部依赖）。
 *
 * 职责与设计要点：
 * 1. **统一覆盖全仓版本清单**：自动发现根 `package.json`、工作区 `packages/*` 与 `apps/*`
 *    的 `package.json`，以及 Tauri v2 / Rust 清单（`apps/desktop/src-tauri/tauri.conf.json`、
 *    `apps/desktop/src-tauri/Cargo.toml` 与 `apps/desktop/src-tauri/Cargo.lock` 中的本地 crate 条目）。
 * 2. **无损格式化外科式更新**：
 *    - JSON 文件通过词法扫描精确定位根对象（深度 1）`"version"` 字符串字面量范围，
 *      不重写无关行（例如保留 `tauri.conf.json` 中的单行数组 `["app", "dmg"]` 与原始换行风格）；
 *    - `Cargo.toml` 仅更新 `[package]` 段内的 `version = "..."`；
 *    - `Cargo.lock` 仅更新匹配 `[package].name` 且不含 `source = ...` 的本地 `[[package]]` 条目。
 * 3. **先全量校验再原子落盘**：所有文件变更均在内存中计算并二次解析校验通过后，才通过
 *    临时文件 + 原子重命名写出，避免中途失败造成部分文件被污染。
 * 4. **完整发布指引**：支持 `--check`（CI 防漂移门禁）、`--dry-run`（仅预览不写入），
 *    并在准备发布时输出命令行打 Tag 与 GitHub Releases Web UI 双路径操作说明。
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
export const REPO_ROOT = resolve(__dirname, "..");

const DEFAULT_GITHUB_REPO = "wojustme/Ollie";

// 严格 SemVer 2.0.0（主.次.补丁 + 可选预发布标签）；显式拒绝 `+build` 元数据，
// 以避免 macOS/Tauri 打包与 GitHub Release Tag/资产命名不兼容。
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;

const HELP_TEXT = `Ollie Release Preparation & Version Consistency Tool

Usage:
  node scripts/prepare-release.mjs <version|next> [--dry-run]
  node scripts/prepare-release.mjs --check
  node scripts/prepare-release.mjs --help

Options:
  next        Increment 0.0.N by one after checking version consistency
  <version>   Target SemVer version (e.g. 0.0.2 or v0.0.2)
  --dry-run   Preview manifest changes without modifying any files
  --check     Verify all workspace, Tauri, and Cargo manifests share one version
  -h, --help  Show this help message

Examples:
  pnpm run release:check
  pnpm run release:prepare next --dry-run
  pnpm run release:prepare next
`;

/**
 * 校验并归一化版本号：允许可选前缀 `v`，返回规范 SemVer 字符串（不含 `v`）。
 */
export function normalizeVersion(raw) {
  if (typeof raw !== "string") {
    throw new Error("Version must be a non-empty string.");
  }
  const trimmed = raw.trim();
  const stripped = trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
  if (stripped.length === 0) {
    throw new Error("Version cannot be empty.");
  }
  if (stripped.includes("+")) {
    throw new Error(
      `Invalid version "${raw}": SemVer build metadata (+...) is not supported for Tauri/GitHub release versions.`,
    );
  }
  if (!SEMVER_RE.test(stripped)) {
    throw new Error(
      `Invalid SemVer version "${raw}". Expected MAJOR.MINOR.PATCH[-prerelease] (e.g. 0.0.2 or v0.0.1).`,
    );
  }
  return stripped;
}

/**
 * 解析命令行参数。
 */
export function parseCliArgs(argv) {
  let check = false;
  let dryRun = false;
  let help = false;
  const positional = [];

  for (const arg of argv) {
    if (arg === "--") {
      // 忽略 pnpm/npm 参数转发带来的独立 `--` 分隔符
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--check") {
      check = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    positional.push(arg);
  }

  if (help) {
    return { mode: "help" };
  }

  if (check) {
    if (dryRun) {
      throw new Error("Cannot combine --check with --dry-run.");
    }
    if (positional.length > 0) {
      throw new Error(`Unexpected version argument with --check: ${positional.join(" ")}`);
    }
    return { mode: "check" };
  }

  if (positional.length === 0) {
    throw new Error("Missing target version. Pass <version> or use --check (see --help).");
  }
  if (positional.length > 1) {
    throw new Error(`Expected a single version argument, received: ${positional.join(" ")}`);
  }

  return {
    mode: "prepare",
    version: positional[0] === "next" ? "next" : normalizeVersion(positional[0]),
    dryRun,
  };
}

/**
 * 在 JSON 文本中定位顶层对象（depth === 1）内 `"version"` 属性对应字符串值的起止字节索引。
 * 忽略嵌套对象中的同名字段，确保替换时完全保留原始排版、数组单行格式与换行符。
 */
export function findTopLevelJsonVersionSpan(source, fileLabel = "JSON") {
  let i = 0;
  const len = source.length;
  let depth = 0;

  const skipWhitespace = () => {
    while (i < len && /\s/.test(source[i])) {
      i += 1;
    }
  };

  const readString = () => {
    const start = i;
    if (source[i] !== '"') {
      throw new Error(`Expected string literal in ${fileLabel} at offset ${i}`);
    }
    i += 1;
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        return { start, end: i, raw: source.slice(start, i) };
      }
      i += 1;
    }
    throw new Error(`Unterminated string literal in ${fileLabel} starting at offset ${start}`);
  };

  skipWhitespace();
  if (source[i] !== "{") {
    throw new Error(`Expected top-level JSON object in ${fileLabel}`);
  }

  while (i < len) {
    const ch = source[i];
    if (ch === "{") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      i += 1;
      if (depth === 0) {
        break;
      }
      continue;
    }
    if (ch === '"') {
      const str = readString();
      if (depth === 1) {
        const afterKey = i;
        skipWhitespace();
        if (source[i] === ":") {
          const keyName = JSON.parse(str.raw);
          i += 1;
          skipWhitespace();
          if (keyName === "version") {
            if (source[i] !== '"') {
              throw new Error(`Top-level "version" in ${fileLabel} must be a JSON string.`);
            }
            const valueToken = readString();
            return {
              start: valueToken.start,
              end: valueToken.end,
              value: JSON.parse(valueToken.raw),
            };
          }
          continue;
        }
        i = afterKey;
      }
      continue;
    }
    i += 1;
  }

  throw new Error(`Top-level "version" field not found in ${fileLabel}.`);
}

/**
 * 读取并按需外科式更新 JSON 清单的顶层 `version` 字段。
 */
export function updateJsonManifestVersion(source, nextVersion, fileLabel) {
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch (err) {
    throw new Error(
      `Failed to parse JSON in ${fileLabel}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (typeof parsed?.version !== "string") {
    throw new Error(`Expected string top-level "version" in ${fileLabel}.`);
  }

  const span = findTopLevelJsonVersionSpan(source, fileLabel);
  if (span.value !== parsed.version) {
    throw new Error(
      `Internal parser mismatch in ${fileLabel}: scanner saw "${span.value}" but JSON.parse saw "${parsed.version}".`,
    );
  }

  if (nextVersion === undefined) {
    return { currentVersion: span.value, updatedContent: source, changed: false };
  }

  const updatedContent = `${source.slice(0, span.start)}${JSON.stringify(nextVersion)}${source.slice(span.end)}`;
  const reparsed = JSON.parse(updatedContent);
  if (reparsed.version !== nextVersion) {
    throw new Error(`Post-update validation failed for ${fileLabel}.`);
  }

  return {
    currentVersion: span.value,
    updatedContent,
    changed: span.value !== nextVersion,
  };
}

/**
 * 读取并按需外科式更新 `Cargo.toml` 中 `[package]` 段的 `version` 字段，同时返回 crate 名称。
 */
export function updateCargoTomlVersion(source, nextVersion, fileLabel = "Cargo.toml") {
  const lines = source.split(/(\r?\n)/);
  let inPackageSection = false;
  let packageName;
  let versionLineIndex = -1;
  let currentVersion;
  let versionMatch;

  for (let idx = 0; idx < lines.length; idx += 2) {
    const line = lines[idx];
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && !trimmed.startsWith("[[")) {
      const sectionMatch = trimmed.match(/^\[([^\]]+)\]/);
      if (sectionMatch) {
        inPackageSection = sectionMatch[1].trim() === "package";
        continue;
      }
    } else if (trimmed.startsWith("[[")) {
      inPackageSection = false;
      continue;
    }

    if (!inPackageSection) {
      continue;
    }

    const nameMatch = line.match(/^(\s*name\s*=\s*)"([^"]+)"(\s*(?:#.*)?)$/);
    if (nameMatch && packageName === undefined) {
      packageName = nameMatch[2];
    }

    const verMatch = line.match(/^(\s*version\s*=\s*)"([^"]+)"(\s*(?:#.*)?)$/);
    if (verMatch && versionLineIndex === -1) {
      versionLineIndex = idx;
      currentVersion = verMatch[2];
      versionMatch = verMatch;
    }
  }

  if (!packageName) {
    throw new Error(`Could not find [package] name in ${fileLabel}.`);
  }
  if (versionLineIndex === -1 || currentVersion === undefined || !versionMatch) {
    throw new Error(`Could not find [package] version in ${fileLabel}.`);
  }

  if (nextVersion === undefined) {
    return {
      packageName,
      currentVersion,
      updatedContent: source,
      changed: false,
    };
  }

  lines[versionLineIndex] = `${versionMatch[1]}"${nextVersion}"${versionMatch[3]}`;
  return {
    packageName,
    currentVersion,
    updatedContent: lines.join(""),
    changed: currentVersion !== nextVersion,
  };
}

/**
 * 读取并按需外科式更新 `Cargo.lock` 中指定本地 crate（无 `source = ...`）的 `version` 字段。
 */
export function updateCargoLockPackageVersion(
  source,
  packageName,
  nextVersion,
  fileLabel = "Cargo.lock",
) {
  const lines = source.split(/(\r?\n)/);
  const matches = [];

  let blockStart = -1;
  let blockName;
  let blockVersionIndex = -1;
  let blockVersion;
  let blockVersionMatch;
  let blockHasSource = false;

  const flushBlock = () => {
    if (blockStart !== -1 && blockName === packageName && !blockHasSource) {
      matches.push({
        versionIndex: blockVersionIndex,
        version: blockVersion,
        versionMatch: blockVersionMatch,
      });
    }
    blockStart = -1;
    blockName = undefined;
    blockVersionIndex = -1;
    blockVersion = undefined;
    blockVersionMatch = undefined;
    blockHasSource = false;
  };

  for (let idx = 0; idx < lines.length; idx += 2) {
    const line = lines[idx];
    const trimmed = line.trim();
    if (trimmed === "[[package]]") {
      flushBlock();
      blockStart = idx;
      continue;
    }
    if (trimmed.startsWith("[")) {
      flushBlock();
      continue;
    }
    if (blockStart === -1) {
      continue;
    }

    const nameMatch = line.match(/^name\s*=\s*"([^"]+)"\s*$/);
    if (nameMatch) {
      blockName = nameMatch[1];
      continue;
    }
    if (/^source\s*=/.test(line)) {
      blockHasSource = true;
      continue;
    }
    const verMatch = line.match(/^(\s*version\s*=\s*)"([^"]+)"(\s*)$/);
    if (verMatch && blockVersionIndex === -1) {
      blockVersionIndex = idx;
      blockVersion = verMatch[2];
      blockVersionMatch = verMatch;
    }
  }
  flushBlock();

  if (matches.length === 0) {
    throw new Error(`Could not find local [[package]] "${packageName}" in ${fileLabel}.`);
  }
  if (matches.length > 1) {
    throw new Error(
      `Found ${matches.length} local [[package]] entries named "${packageName}" in ${fileLabel}; expected 1.`,
    );
  }

  const target = matches[0];
  if (target.versionIndex === -1 || target.version === undefined || !target.versionMatch) {
    throw new Error(`Local [[package]] "${packageName}" in ${fileLabel} is missing a version field.`);
  }

  if (nextVersion === undefined) {
    return {
      currentVersion: target.version,
      updatedContent: source,
      changed: false,
    };
  }

  lines[target.versionIndex] = `${target.versionMatch[1]}"${nextVersion}"${target.versionMatch[3]}`;
  return {
    currentVersion: target.version,
    updatedContent: lines.join(""),
    changed: target.version !== nextVersion,
  };
}

/**
 * 从 `pnpm-workspace.yaml` 读取顶层工作区目录通配符（如 `packages/*`、`apps/*`）。
 */
function readWorkspaceGlobs(repoRoot) {
  const workspaceFile = resolve(repoRoot, "pnpm-workspace.yaml");
  if (!existsSync(workspaceFile)) {
    return ["packages/*", "apps/*"];
  }

  const content = readFileSync(workspaceFile, "utf8");
  const globs = [];
  let inPackages = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "");
    if (/^\s*packages\s*:\s*$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      if (/^\S/.test(line) && line.trim().length > 0) {
        break;
      }
      const itemMatch = line.match(/^\s*-\s*["']?([^"'\s]+)["']?\s*$/);
      if (itemMatch?.[1]) {
        globs.push(itemMatch[1]);
      }
    }
  }

  return globs.length > 0 ? globs : ["packages/*", "apps/*"];
}

/**
 * 发现仓库内全部需要版本同步/校验的清单文件，并按确定性顺序返回。
 */
export function discoverManifests(repoRoot = REPO_ROOT) {
  const manifests = [];
  const seen = new Set();

  const addManifest = (absPath, kind, extra = {}) => {
    if (seen.has(absPath)) {
      return;
    }
    seen.add(absPath);
    manifests.push({
      path: absPath,
      relPath: relative(repoRoot, absPath).split("\\").join("/"),
      kind,
      ...extra,
    });
  };

  // 1. 根 package.json
  const rootPkg = resolve(repoRoot, "package.json");
  if (!existsSync(rootPkg)) {
    throw new Error(`Root package.json not found at ${rootPkg}`);
  }
  addManifest(rootPkg, "json");

  // 2. pnpm workspace 子包 package.json
  const globs = readWorkspaceGlobs(repoRoot);
  for (const glob of globs) {
    if (glob.startsWith("!")) {
      continue;
    }
    if (glob.endsWith("/*")) {
      const baseDir = resolve(repoRoot, glob.slice(0, -2));
      if (!existsSync(baseDir)) {
        continue;
      }
      const entries = readdirSync(baseDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      for (const dirName of entries) {
        const pkgPath = resolve(baseDir, dirName, "package.json");
        if (existsSync(pkgPath)) {
          addManifest(pkgPath, "json");
        }
      }
    } else {
      const pkgPath = resolve(repoRoot, glob, "package.json");
      if (existsSync(pkgPath)) {
        addManifest(pkgPath, "json");
      }
    }
  }

  // 3. Tauri v2 配置
  const tauriConf = resolve(repoRoot, "apps/desktop/src-tauri/tauri.conf.json");
  if (existsSync(tauriConf)) {
    addManifest(tauriConf, "json");
  }

  // 4. Rust Cargo.toml 与 Cargo.lock
  const cargoToml = resolve(repoRoot, "apps/desktop/src-tauri/Cargo.toml");
  if (existsSync(cargoToml)) {
    addManifest(cargoToml, "cargo-toml");
    const cargoLock = resolve(repoRoot, "apps/desktop/src-tauri/Cargo.lock");
    if (existsSync(cargoLock)) {
      addManifest(cargoLock, "cargo-lock");
    }
  }

  return manifests;
}

/**
 * 计算全部清单的当前版本以及（若指定 `nextVersion`）预期更新内容。
 * 纯读取阶段不写入磁盘，可用于 `--check`、`--dry-run` 或实际写入前的预校验。
 */
export function planManifestUpdates(repoRoot = REPO_ROOT, nextVersion = undefined) {
  const manifests = discoverManifests(repoRoot);
  const plans = [];
  let cargoPackageName;

  for (const manifest of manifests) {
    const originalContent = readFileSync(manifest.path, "utf8");

    if (manifest.kind === "json") {
      const result = updateJsonManifestVersion(originalContent, nextVersion, manifest.relPath);
      plans.push({
        ...manifest,
        currentVersion: result.currentVersion,
        nextVersion: nextVersion ?? result.currentVersion,
        changed: result.changed,
        updatedContent: result.updatedContent,
      });
    } else if (manifest.kind === "cargo-toml") {
      const result = updateCargoTomlVersion(originalContent, nextVersion, manifest.relPath);
      cargoPackageName = result.packageName;
      plans.push({
        ...manifest,
        packageName: result.packageName,
        currentVersion: result.currentVersion,
        nextVersion: nextVersion ?? result.currentVersion,
        changed: result.changed,
        updatedContent: result.updatedContent,
      });
    } else if (manifest.kind === "cargo-lock") {
      if (!cargoPackageName) {
        throw new Error(`Cannot inspect ${manifest.relPath} before reading Cargo.toml.`);
      }
      const result = updateCargoLockPackageVersion(
        originalContent,
        cargoPackageName,
        nextVersion,
        manifest.relPath,
      );
      plans.push({
        ...manifest,
        packageName: cargoPackageName,
        currentVersion: result.currentVersion,
        nextVersion: nextVersion ?? result.currentVersion,
        changed: result.changed,
        updatedContent: result.updatedContent,
      });
    }
  }

  return plans;
}

/**
 * 校验全仓所有版本清单是否完全一致且符合规范 SemVer。
 */
export function checkReleaseVersions(repoRoot = REPO_ROOT) {
  const plans = planManifestUpdates(repoRoot);
  if (plans.length === 0) {
    throw new Error("No versioned manifests discovered.");
  }

  const rootVersion = plans[0].currentVersion;
  let validRootSemver = true;
  let rootSemverError;
  try {
    const normalized = normalizeVersion(rootVersion);
    if (normalized !== rootVersion) {
      validRootSemver = false;
      rootSemverError = `Manifest version "${rootVersion}" must not include a leading "v" prefix (expected "${normalized}").`;
    }
  } catch (err) {
    validRootSemver = false;
    rootSemverError = err instanceof Error ? err.message : String(err);
  }

  const mismatches = plans.filter((item) => item.currentVersion !== rootVersion);
  return {
    ok: validRootSemver && mismatches.length === 0,
    expectedVersion: rootVersion,
    rootSemverError,
    manifests: plans,
    mismatches,
  };
}

/**
 * 原子写出单个文本文件（临时文件 + rename），出错时自动清理临时文件。
 */
function writeFileAtomic(filePath, content) {
  const tempPath = `${filePath}.tmp-${process.pid}`;
  try {
    writeFileSync(tempPath, content, "utf8");
    renameSync(tempPath, filePath);
  } catch (err) {
    rmSync(tempPath, { force: true });
    throw err;
  }
}

/**
 * 同步全仓所有版本清单至指定 SemVer 版本（支持 `dryRun: true` 仅预览）。
 */
export function prepareRelease(versionInput, options = {}) {
  const { repoRoot = REPO_ROOT, dryRun = false } = options;
  let targetVersion;
  if (versionInput === "next") {
    const { ok, expectedVersion } = checkReleaseVersions(repoRoot);
    if (!ok || !/^0\.0\.\d+$/.test(expectedVersion)) {
      throw new Error("Expected synchronized 0.0.N versions before incrementing. Run release:check.");
    }
    targetVersion = `0.0.${BigInt(expectedVersion.slice(4)) + 1n}`;
  } else {
    targetVersion = normalizeVersion(versionInput);
  }
  const plans = planManifestUpdates(repoRoot, targetVersion);

  if (!dryRun) {
    for (const plan of plans) {
      if (plan.changed) {
        writeFileAtomic(plan.path, plan.updatedContent);
      }
    }
  }

  return {
    version: targetVersion,
    tag: `v${targetVersion}`,
    dryRun,
    manifests: plans,
    changedCount: plans.filter((p) => p.changed).length,
  };
}

/**
 * 解析当前仓库 GitHub `owner/repo` 标识（优先读取 `origin` remote，回退至 `wojustme/Ollie`）。
 */
export function detectGitHubRepoSlug(repoRoot = REPO_ROOT) {
  try {
    const remoteUrl = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const match = remoteUrl.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/i);
    if (match?.[1]) {
      return match[1];
    }
  } catch {
    // 非 Git 仓库或无 origin 时回退至默认仓库路径
  }
  return DEFAULT_GITHUB_REPO;
}

/**
 * 生成发布后续步骤说明（同时涵盖命令行推 Tag 与 GitHub Releases Web UI）。
 */
export function formatNextSteps(version, repoSlug = DEFAULT_GITHUB_REPO, dryRun = false) {
  const tag = `v${version}`;
  const releaseUrl = `https://github.com/${repoSlug}/releases/new?tag=${encodeURIComponent(tag)}`;
  const header = dryRun
    ? "Next steps (after re-running without --dry-run):"
    : "Next steps to cut the GitHub Release:";

  return [
    header,
    "  1. Review changes & verify checks:",
    "       git diff",
    "       pnpm run release:check && pnpm run check",
    "  2. Commit and push the version bump to main:",
    `       git add -A && git commit -m "chore(release): prepare ${tag}" && git push origin main`,
    "  3. Create the GitHub Release via EITHER option:",
    "     - Option A (CLI tag push — automatically publishes the macOS DMGs):",
    `       git tag -a ${tag} -m "Release ${tag}" && git push origin ${tag}`,
    "     - Option B (GitHub Releases Web UI — auto-categorized release notes + builds):",
    `       ${releaseUrl}`,
  ].join("\n");
}

/**
 * CLI 主入口，返回进程退出码。
 */
export function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? ((msg) => process.stdout.write(`${msg}\n`));
  const stderr = io.stderr ?? ((msg) => process.stderr.write(`${msg}\n`));
  const repoRoot = io.repoRoot ?? REPO_ROOT;

  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    stderr(`[prepare-release] Error: ${err instanceof Error ? err.message : String(err)}`);
    stderr("Run with --help for usage.");
    return 1;
  }

  if (parsed.mode === "help") {
    stdout(HELP_TEXT.trimEnd());
    return 0;
  }

  if (parsed.mode === "check") {
    try {
      const report = checkReleaseVersions(repoRoot);
      if (report.ok) {
        stdout(
          `[prepare-release] OK: all ${report.manifests.length} manifests are synchronized at v${report.expectedVersion}.`,
        );
        return 0;
      }

      if (report.rootSemverError) {
        stderr(`[prepare-release] Invalid root version: ${report.rootSemverError}`);
      }
      if (report.mismatches.length > 0) {
        stderr(
          `[prepare-release] Version drift detected (expected ${report.expectedVersion} from package.json):`,
        );
        for (const item of report.mismatches) {
          stderr(`  - ${item.relPath}: ${item.currentVersion} (expected ${report.expectedVersion})`);
        }
        stderr(
          `Run \`pnpm run release:prepare -- ${report.expectedVersion}\` to synchronize all manifests.`,
        );
      }
      return 1;
    } catch (err) {
      stderr(`[prepare-release] Check failed: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  try {
    const result = prepareRelease(parsed.version, { repoRoot, dryRun: parsed.dryRun });
    const modeLabel = result.dryRun ? "DRY RUN" : "UPDATED";
    stdout(
      `[prepare-release] ${modeLabel}: target version ${result.version} (${result.changedCount}/${result.manifests.length} manifests ${result.dryRun ? "would change" : "updated"}):`,
    );
    for (const item of result.manifests) {
      const status = item.changed
        ? `${item.currentVersion} -> ${item.nextVersion}`
        : `${item.currentVersion} (unchanged)`;
      stdout(`  - ${item.relPath}: ${status}`);
    }
    stdout("");
    stdout(formatNextSteps(result.version, detectGitHubRepoSlug(repoRoot), result.dryRun));
    return 0;
  } catch (err) {
    stderr(`[prepare-release] Failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

const isDirectExecution =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(__filename);

if (isDirectExecution) {
  process.exit(runCli());
}
