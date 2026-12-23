import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { build, type Plugin } from "vite";
import { defineConfig } from "vitest/config";

// vitest shares this config, so tests get __APP_VERSION__ too.
const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

const root = fileURLToPath(new URL(".", import.meta.url));
const alias = { "@": fileURLToPath(new URL("./src", import.meta.url)) };

// The worker must live at a fixed root URL (its scope is /), so it can't be a hashed chunk of the app build. A classic IIFE with no
// fetch handler: a worker that intercepted fetches would pin old pages after a deploy.
function serviceWorker(): Plugin {
  return {
    name: "knotebook-service-worker",
    apply: "build",
    async closeBundle() {
      await build({
        configFile: false,
        root,
        publicDir: false,
        logLevel: "warn",
        plugins: [],
        resolve: { alias },
        // Lib mode doesn't replace process.env.*, and the worker has no `process`.
        define: { __APP_VERSION__: JSON.stringify(pkg.version), "process.env.NODE_ENV": '"production"' },
        build: {
          lib: { entry: "src/sw/sw.ts", formats: ["iife"], name: "knotebookServiceWorker", fileName: () => "sw.js" },
          outDir: "dist",
          emptyOutDir: false,
          copyPublicDir: false,
        },
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), serviceWorker()],
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  build: {
    rollupOptions: {
      output: {
        // Rollup names dynamic chunks after the source file, so a package entry named index.mjs (shiki) yields a second
        // index-<hash>.js, which check-bundle-size.mjs's exactly-one-entry check rejects (#96). Use the package name.
        chunkFileNames(chunkInfo) {
          if (chunkInfo.name === "index") {
            const pkg = chunkInfo.facadeModuleId
              ?.match(/\.pnpm\/(.+?)@\d/)?.[1]
              ?.replace(/[@+]/g, "");
            return `assets/${pkg ?? "chunk"}-[hash].js`;
          }
          return "assets/[name]-[hash].js";
        },
      },
    },
  },
  resolve: { alias },
  server: {
    proxy: {
      "/api": "http://localhost:3000",
      "/frame-host": "http://localhost:3000",
      "/collab": { target: "ws://localhost:3000", ws: true },
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    css: true,
    // Well above test/setup.ts's 10 s asyncUtilTimeout, so even two slow waits in one test fail with the query's own
    // error, not a vitest timeout.
    testTimeout: 30_000,
  },
});
