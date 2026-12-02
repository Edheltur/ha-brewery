import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [svelte({ compilerOptions: { css: "injected" } })],
  build: {
    license: true,
    rolldownOptions: {
      input: "src/card.ts",
      output: {
        entryFileNames: "brewery-svelte-poc.js",
      },
    },
  },
});
