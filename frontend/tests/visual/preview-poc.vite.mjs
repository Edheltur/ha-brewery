import { defineConfig, mergeConfig } from "vite";
import production from "../../vite.config.ts";

// Compile a separate probe. The ordinary card and its public config are untouched.
export default defineConfig(
  mergeConfig(production, {
    build: { outDir: "dist/preview-stack-card" },
    plugins: [
      {
        name: "preview-poc-initial-stack",
        enforce: "pre",
        transform(source, id) {
          if (!id.endsWith("/frontend/brewery-card.ts")) return;
          const anchor =
            "    this.#navigation = this.#session ? restoredNavigation(this.#session) : createCardNavigation();";
          if (!source.includes(anchor)) throw new Error("CardRuntime composition point changed");
          return source.replace(
            anchor,
            `
          const requested = new URLSearchParams(view?.location.search).get("pocRecipe");
          if (requested === "stout" || requested === "preview-poc-missing") {
            this.#navigation = createCardNavigation({
              entries: [
                { key: 0, screen: { name: "catalog" } },
                { key: 1, screen: { name: "recipe", id: requested } },
              ],
              cursor: 1,
              nextKey: 2,
            });
          } else {
            ${anchor}
          }
        `,
          );
        },
      },
    ],
  }),
);
