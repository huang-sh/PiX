import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { isAbsolute, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "electron-vite";

export default defineConfig({
  main: {
    plugins: [{
      name: "watch-server-runtime",
      buildStart() {
        if (!this.meta.watchMode) return;
        const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
        const config = "tsconfig.server.json";
        this.addWatchFile(resolve(config));
        this.addWatchFile(resolve("tsconfig.json"));
        const result = spawnSync(process.execPath, [tsc, "-p", config, "--listFiles", "--pretty", "false"], { encoding: "utf8" });
        if (result.error) throw result.error;
        const diagnostics = [];
        for (const line of result.stdout.trim().split(/\r?\n/)) {
          if (!isAbsolute(line)) diagnostics.push(line);
          else if (!line.includes("node_modules")) this.addWatchFile(line);
        }
        if (result.status !== 0) this.error(diagnostics.join("\n") || result.stderr || "Server compilation failed");
      },
    }],
    build: {
      rollupOptions: { input: resolve("src/main/index.ts") },
    },
  },
  preload: {
    build: {
      rollupOptions: {
        input: resolve("src/preload/index.ts"),
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    root: resolve("src/renderer"),
    publicDir: resolve("resources"),
    plugins: [
      vue({ template: { compilerOptions: { isCustomElement: (tag) => tag === "webview" } } }),
      tailwindcss(),
    ],
    build: {
      rollupOptions: { input: resolve("src/renderer/index.html") },
    },
  },
});
