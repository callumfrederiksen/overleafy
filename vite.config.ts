/// <reference types="vitest/config" />
import { defineConfig } from "vite";

// The UI is plain web tech: inside Tauri it talks to the Rust core over IPC,
// and in a browser it talks to the dev backend (dev-server/) over /api.
export default defineConfig({
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    proxy: { "/api": `http://127.0.0.1:${process.env.OVERLEAFY_PORT ?? 5174}` },
  },
  build: {
    target: "es2022",
    outDir: "dist",
    chunkSizeWarningLimit: 2000,
  },
  test: {
    environment: "happy-dom",
    // tests/e2e skips itself unless run-projects.sh has produced logs.
    include: ["src/**/*.test.ts", "tests/e2e/**/*.e2e.test.ts"],
  },
});
