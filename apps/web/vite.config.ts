import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@ollie/contracts": resolve(import.meta.dirname, "../../packages/contracts/src/index.ts"),
      "@ollie/client": resolve(import.meta.dirname, "../../packages/client/src/index.ts"),
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/healthz": "http://127.0.0.1:3410",
      "/api": "http://127.0.0.1:3410",
      "/v2/blobs": "http://127.0.0.1:3410",
      "/v2/rpc": {
        target: "ws://127.0.0.1:3410",
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: false,
  },
});
