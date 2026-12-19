#!/usr/bin/env node
/**
 * @fileoverview Tauri v2 生产级自包含 `ollied` Sidecar 构建脚本（零新增依赖）。
 *
 * 设计要点：
 * 1. **零新增依赖打包**：复用工作区 `@ollie/web` 中 Vite 8 自带的 `rolldown`，将
 *    `apps/ollied/src/cli.ts`、全部 `@ollie/*` 源码包以及 `ws` 合并为单文件 CommonJS 可执行产物，
 *    仅外部化 Node.js 内置模块与 `ws` 的可选原生扩展（`bufferutil` / `utf-8-validate`）。
 * 2. **无后缀可执行兼容**：Node.js 执行无扩展名的 `#!/usr/bin/env node` 脚本时默认按 CommonJS 解析，
 *    因此输出 `format: "cjs"` 可直接作为 `apps/desktop/src-tauri/binaries/ollied-<target-triple>` 运行。
 * 3. **跨符号链接 `import.meta.url` 兼容**：在 macOS 下 `/tmp` 指向 `/private/tmp`，若直接用
 *    `__filename` 替换 `import.meta.url`，会导致 `cli.ts` 的直接执行判断失效；通过
 *    `require.main === module` 结合 `resolve(process.argv[1])` 定义 `import.meta.url`，
 *    保证在 `.app` 包、符号链接目录和相对路径启动时均能稳定进入守护进程主流程。
 * 4. **本地仓库路径防泄漏**：构建完成后强制校验产物不包含本地 `REPO_ROOT` 绝对路径，
 *    并通过临时文件 + `chmod 0o755` + 原子重命名写出最终 Sidecar 二进制。
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, "..");

const ENTRY_POINT = resolve(REPO_ROOT, "apps/ollied/src/cli.ts");
const BINARIES_DIR = resolve(REPO_ROOT, "apps/desktop/src-tauri/binaries");

// `ws` 内部以 try/catch 包裹的可选原生加速依赖；Node 24 已内置对应能力，保持 external 可避免构建告警。
const OPTIONAL_EXTERNAL_MODULES = new Set(["bufferutil", "utf-8-validate"]);

// 同时覆盖带 `node:` 前缀与不带前缀的 Node 内置模块名（例如 `ws` 内部直接 require("http")）。
const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((mod) => (mod.startsWith("node:") ? mod : `node:${mod}`)),
]);

/**
 * 读取命令行 `--flag <value>` 形式的可选参数值。
 */
function readCliArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

/**
 * 当本机未安装 `rustc` 或调用失败时，根据 Node 进程平台与架构回退推导 Rust Target Triple。
 */
function detectFallbackTargetTriple() {
  const key = `${process.platform}-${process.arch}`;
  const table = {
    "darwin-arm64": "aarch64-apple-darwin",
    "darwin-x64": "x86_64-apple-darwin",
    "linux-arm64": "aarch64-unknown-linux-gnu",
    "linux-x64": "x86_64-unknown-linux-gnu",
    "win32-x64": "x86_64-pc-windows-msvc",
    "win32-arm64": "aarch64-pc-windows-msvc",
  };
  const triple = table[key];
  if (!triple) {
    throw new Error(`Unsupported host platform/arch for Tauri sidecar: ${key}`);
  }
  return triple;
}

/**
 * 解析 Tauri `externalBin` 所需的 Rust Target Triple。
 * 优先级：`--target` 参数 > `TAURI_ENV_TARGET_TRIPLE` / `OLLIE_SIDECAR_TARGET` > `rustc -vV` > 平台回退表。
 */
function detectTargetTriple() {
  const override =
    readCliArg("--target") ??
    process.env.TAURI_ENV_TARGET_TRIPLE ??
    process.env.OLLIE_SIDECAR_TARGET;
  if (override && override.trim().length > 0) {
    return override.trim();
  }

  try {
    const out = execFileSync("rustc", ["-vV"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const match = out.match(/^host:\s*(\S+)/m);
    if (match?.[1]) {
      return match[1];
    }
  } catch {
    // 无 rustc 环境时自动降级到 Node 平台/架构映射表
  }

  return detectFallbackTargetTriple();
}

/**
 * 从工作区已有 `node_modules` 加载 `rolldown`（优先根级解析，其次经 `@ollie/web` 的 Vite 8 传递解析），
 * 无需向仓库添加任何额外打包器依赖。
 */
async function loadRolldown() {
  const candidates = [];

  try {
    const rootReq = createRequire(resolve(REPO_ROOT, "package.json"));
    candidates.push(rootReq.resolve("rolldown"));
  } catch {
    // pnpm 严格隔离模式下未提升到根目录，转由 apps/web -> vite -> rolldown 解析
  }

  try {
    const webReq = createRequire(resolve(REPO_ROOT, "apps/web/package.json"));
    const vitePkgPath = webReq.resolve("vite/package.json");
    const viteReq = createRequire(vitePkgPath);
    candidates.push(viteReq.resolve("rolldown"));
  } catch {
    // 若全部候选均失败，将在下方抛出明确指引错误
  }

  for (const resolvedPath of candidates) {
    const mod = await import(pathToFileURL(resolvedPath).href);
    if (typeof mod.rolldown === "function") {
      return mod.rolldown;
    }
  }

  throw new Error(
    "Unable to resolve `rolldown` from workspace node_modules (expected via Vite 8 in apps/web). Run `pnpm install` first.",
  );
}

/**
 * 判断模块 ID 是否保持外部引用：仅放行 Node 内置模块与 `ws` 可选原生扩展，
 * 其余全部工作区源码与第三方依赖均内联进单文件 Sidecar。
 */
function isExternalImport(id) {
  if (id.startsWith("node:")) {
    return true;
  }
  if (NODE_BUILTINS.has(id)) {
    return true;
  }
  if (OPTIONAL_EXTERNAL_MODULES.has(id)) {
    return true;
  }
  return false;
}

/**
 * 将字节数格式化为人类可读的体积字符串（B / KiB / MiB）。
 */
function formatBytes(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

/**
 * 执行完整 Sidecar 打包流程：
 * 1. 使用 `conditionNames: ["development", ...]` 直接从最新 TypeScript 源码打包，避免消费过期 `dist/`；
 * 2. 替换 CJS 环境下的 `import.meta.url` 以兼容符号链接与 `.app` 相对路径启动；
 * 3. 统一输出单个 `#!/usr/bin/env node` 头并校验零本地仓库路径泄漏；
 * 4. 原子写入 `apps/desktop/src-tauri/binaries/ollied-<target-triple>` 并赋予 `0755` 可执行权限。
 */
async function buildSidecar() {
  const targetTriple = detectTargetTriple();
  const ext = targetTriple.includes("windows") ? ".exe" : "";
  const outFile = resolve(BINARIES_DIR, `ollied-${targetTriple}${ext}`);
  const tempFile = `${outFile}.tmp-${process.pid}`;

  const rolldown = await loadRolldown();

  // 在 CommonJS 产物中安全模拟 `import.meta.url`：直接执行时采用 `resolve(process.argv[1])`，
  // 避免 macOS `/tmp -> /private/tmp` 符号链接造成 `cli.ts` 的 `isDirectExecution` 误判为 false。
  const importMetaUrlExpr =
    'require("node:url").pathToFileURL(require.main === module && process.argv[1] ? require("node:path").resolve(process.argv[1]) : __filename).href';

  const bundle = await rolldown({
    input: ENTRY_POINT,
    cwd: REPO_ROOT,
    platform: "node",
    external: isExternalImport,
    resolve: {
      conditionNames: ["development", "node", "import", "require", "default"],
    },
    transform: {
      define: {
        "import.meta.url": importMetaUrlExpr,
      },
    },
  });

  let generatedCode;
  try {
    const result = await bundle.generate({
      format: "cjs",
      codeSplitting: false,
      comments: false,
      sourcemap: false,
      minify: false,
    });
    if (!result.output || result.output.length !== 1 || result.output[0].type !== "chunk") {
      throw new Error(
        `Expected a single bundled chunk from rolldown, got ${result.output?.length ?? 0} outputs.`,
      );
    }
    generatedCode = result.output[0].code;
  } finally {
    await bundle.close();
  }

  // 剥离源码可能残留的前置 shebang，确保最终产物头部仅包含唯一一行 `#!/usr/bin/env node`。
  const body = generatedCode.replace(/^(?:#![^\n]*\r?\n)+/, "");
  const finalCode = `#!/usr/bin/env node\n${body}`;

  // 强校验守卫：禁止任何本机绝对仓库路径（如 `/Users/.../MeOllie`）泄漏进可分发 Sidecar 产物。
  if (finalCode.includes(REPO_ROOT)) {
    throw new Error(
      `Bundled sidecar unexpectedly contains hardcoded repo path (${REPO_ROOT}).`,
    );
  }

  mkdirSync(BINARIES_DIR, { recursive: true });
  try {
    writeFileSync(tempFile, finalCode, { encoding: "utf8", mode: 0o755 });
    chmodSync(tempFile, 0o755);
    renameSync(tempFile, outFile);
  } catch (err) {
    rmSync(tempFile, { force: true });
    throw err;
  }

  const size = statSync(outFile).size;
  const relPath = relative(REPO_ROOT, outFile);
  console.log(
    `[build-desktop-sidecar] Built self-contained sidecar for ${targetTriple}: ${relPath} (${formatBytes(size)}, ${size} bytes)`,
  );
}

buildSidecar().catch((err) => {
  console.error(
    `[build-desktop-sidecar] Failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
  );
  process.exit(1);
});
