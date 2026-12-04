import { fileURLToPath } from "node:url";
import { mergeConfig } from "vite";
import cardConfig from "../../vite.config";

export default mergeConfig(cardConfig, {
  build: {
    lib: {
      entry: fileURLToPath(new URL("./card.ts", import.meta.url)),
      cssFileName: "brewery-form-poc",
      fileName: () => "brewery-form-poc.js",
    },
    outDir: "dist/form-poc",
  },
});
