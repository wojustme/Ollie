import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const host = process.env.TAURI_DEV_HOST;

// Browser-only mock previews use the same fixed runner and response headers as
// the native custom protocol. No model HTML is served from the main app page.
function prototypeFrame(): Plugin {
  const policy = JSON.parse(fs.readFileSync(new URL("./src/prototypes/policy.json", import.meta.url), "utf8"));
  const middleware = (req: { url?: string; method?: string }, res: import("node:http").ServerResponse, next: () => void) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/prototype-frame.html") return next();
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Content-Security-Policy", policy.csp);
    res.setHeader("Permissions-Policy", policy.permissionsPolicy);
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-DNS-Prefetch-Control", "off");
    res.setHeader("Cache-Control", "no-store");
    // Do not let query strings fall through to Vite's public-file middleware,
    // which would serve the same runner without its restrictive response CSP.
    if (url.search || req.method !== "GET") {
      res.statusCode = 404;
      res.end("Not found");
      return;
    }
    res.end(fs.readFileSync(new URL("./public/prototype-frame.html", import.meta.url)));
  };
  return {
    name: "ollie-prototype-frame",
    configureServer(server) { server.middlewares.use(middleware); },
    configurePreviewServer(server) { server.middlewares.use(middleware); },
  };
}

// Rewrite named barrel imports from "lucide-react" to direct ESM icon files
// during production builds so Rollup does not parse/transform all 1,600+ icon
// modules before tree-shaking them down to the ~90 icons actually used.
function lucideDirectImports(): Plugin {
  const exportMap = new Map<string, string>();
  let loaded = false;

  const ensureLoaded = () => {
    if (loaded) return;
    loaded = true;
    try {
      const require = createRequire(import.meta.url);
      const entry = require.resolve("lucide-react/dist/esm/lucide-react.js");
      const source = fs.readFileSync(entry, "utf8");
      const lineRe = /^export\s*\{([^}]+)\}\s*from\s*['"]\.\/([^'"]+)['"];?$/gm;
      let match: RegExpExecArray | null;
      while ((match = lineRe.exec(source)) !== null) {
        const specs = match[1];
        const target = `lucide-react/dist/esm/${match[2]}`;
        for (const spec of specs.split(",")) {
          const m = /^\s*default\s+as\s+(\w+)\s*$/.exec(spec);
          if (m) exportMap.set(m[1], target);
        }
      }
    } catch {
      exportMap.clear();
    }
  };

  return {
    name: "ollie-lucide-direct-imports",
    apply: "build",
    transform(code, id) {
      if (id.includes("/node_modules/") || !code.includes("lucide-react")) return null;
      ensureLoaded();
      if (exportMap.size === 0) return null;
      let changed = false;
      const rewritten = code.replace(
        /(^|\n)import\s*\{([^}]+)\}\s*from\s*["']lucide-react["'];?/g,
        (full, prefix: string, specList: string) => {
          const imports: string[] = [];
          for (const raw of specList.split(",")) {
            const trimmed = raw.trim();
            if (!trimmed) continue;
            const m = /^(\w+)(?:\s+as\s+(\w+))?$/.exec(trimmed);
            if (!m) return full;
            const imported = m[1];
            const local = m[2] ?? imported;
            const target = exportMap.get(imported);
            if (!target) return full;
            imports.push(`import ${local} from "${target}";`);
          }
          if (imports.length === 0) return full;
          changed = true;
          return `${prefix}${imports.join("\n")}`;
        }
      );
      return changed ? { code: rewritten, map: null } : null;
    },
  };
}

export default defineConfig({
  plugins: [react(), lucideDirectImports(), prototypeFrame()],
  clearScreen: false,
  optimizeDeps: {
    include: ["lucide-react"],
  },
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**", "**/src-mobile/**", "**/crates/**", "**/target/**"],
    },
  },
  build: {
    target: ["es2022", "chrome115", "safari16"],
    minify: "esbuild",
    sourcemap: false,
    rollupOptions: {
      input: {
        desktop: fileURLToPath(new URL("./index.html", import.meta.url)),
        mobile: fileURLToPath(new URL("./mobile.html", import.meta.url)),
      },
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, "/");
          if (normalized.includes("/node_modules/")) {
            if (
              normalized.includes("/node_modules/react/") ||
              normalized.includes("/node_modules/react-dom/") ||
              normalized.includes("/node_modules/scheduler/")
            ) {
              return "react";
            }
            if (normalized.includes("/node_modules/react-virtuoso/")) {
              return "virtuoso";
            }
            if (normalized.includes("/node_modules/@tauri-apps/")) {
              return "tauri";
            }
            if (normalized.includes("/node_modules/marked/")) {
              return "markdown";
            }
            if (normalized.includes("/node_modules/lucide-react/")) {
              return "icons";
            }
          }
          if (normalized.endsWith("/src/i18n/index.ts")) {
            return "i18n";
          }
          return undefined;
        },
      },
    },
  },
});
