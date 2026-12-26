import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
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
