import { defineConfig } from "vite";

export default defineConfig({
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    lib: {
      entry: "src/card.tsx",
      formats: ["es"],
      fileName: () => "brewery-react-poc.js",
    },
    rolldownOptions: { output: { minify: true } },
    license: { fileName: "THIRD-PARTY-NOTICES.md" },
  },
});
