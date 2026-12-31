import { defineConfig, mergeConfig } from "vite";
import production from "../../vite.config.ts";

// Keep the historical probe output location while using the production entry point.
export default defineConfig(
  mergeConfig(production, { build: { outDir: "dist/preview-stack-card" } }),
);
