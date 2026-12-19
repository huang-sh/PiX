import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";
export default defineConfig({
  plugins: [vue({ template: { transformAssetUrls: false } })],
  resolve: {
    // Resolves "@/..." in tests, matching the tsconfig paths and the Vite plugin.
    alias: { "@": fileURLToPath(new URL("./src/renderer", import.meta.url)) },
  },
  test: {
    environment: "jsdom",
    include: ["test/renderer/**/*.test.ts"],
    setupFiles: ["test/renderer/setup.ts"],
    // The DOM-heavy suites run 4s+ each when healthy and get starved further
    // under parallel environment setup; the 5s default times them out spuriously.
    testTimeout: 15_000,
  },
});
