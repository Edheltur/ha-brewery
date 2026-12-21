import { readFileSync } from "node:fs";
import { defineConfig, mergeConfig } from "vite";
import config from "../../../vite.config";

export default mergeConfig(
  config,
  defineConfig({
    server: {
      watch: null,
      proxy: {
        "/hafixture": { target: "http://127.0.0.1:4182", rewrite: (path) => path.slice(10) },
      },
    },
    plugins: [
      {
        name: "brewery-numeric-forms",
        configureServer(server) {
          server.middlewares.use("/numeric-forms.json", (_, response) => {
            response.setHeader("Content-Type", "application/json");
            response.end(readFileSync(process.env.BREW_FORMS_DATA!));
          });
        },
      },
    ],
  }),
);
