import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    vue({ template: { compilerOptions: { isCustomElement: (tag) => tag.startsWith("ha-") } } }),
  ],
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    lib: {
      entry: fileURLToPath(new URL("./brewery-card.ts", import.meta.url)),
      cssFileName: "brewery-card",
      formats: ["es"],
      fileName: () => "brewery-card.js",
    },
    outDir: "dist/card",
    emptyOutDir: true,
    manifest: true,
    license: { fileName: "THIRD-PARTY-LICENSES.md" },
    minify: "esbuild",
  },
});
