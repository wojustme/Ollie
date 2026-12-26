import fs from "node:fs";
import { createRequire } from "node:module";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const host = process.env.TAURI_DEV_HOST;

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
  plugins: [react(), lucideDirectImports()],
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
      ignored: ["**/src-tauri/**", "**/crates/**", "**/target/**"],
    },
  },
  build: {
    target: ["es2022", "chrome115", "safari16"],
    minify: "esbuild",
    sourcemap: false,
    rollupOptions: {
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
