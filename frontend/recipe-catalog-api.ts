import type { HomeAssistant } from "./brewery-card";
import type { RecipeResult } from "./websocket/models.jsonschema";

export type RecipePreview = { position: number; name: string };

export function recipeCatalog(hass: HomeAssistant) {
  return {
    list: () => hass.callWS<RecipeResult[]>({ type: "brewery/recipes/list" }),
    get: (recipe_id: string) =>
      hass.callWS<RecipeResult>({ type: "brewery/recipes/get", recipe_id }),
    preview: (document: string) =>
      hass.callWS<RecipePreview[]>({ type: "brewery/recipes/preview", document }),
    importRecipe: (document: string, position: number) =>
      hass.callWS<RecipeResult>({ type: "brewery/recipes/import", document, position }),
  };
}

export async function catalogError(hass: HomeAssistant | undefined, error: unknown) {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    "translation_domain" in error &&
    error.translation_domain === "brewery" &&
    "translation_key" in error &&
    error.translation_key === error.code
  ) {
    const path =
      "translation_placeholders" in error &&
      error.translation_placeholders &&
      typeof error.translation_placeholders === "object" &&
      "path" in error.translation_placeholders &&
      typeof error.translation_placeholders.path === "string"
        ? error.translation_placeholders.path
        : undefined;
    try {
      const localize = await hass?.loadBackendTranslation?.("exceptions", ["brewery"]);
      const message = localize?.(
        `component.brewery.exceptions.${error.translation_key}.message`,
        path === undefined ? undefined : { path },
      );
      if (message || path !== undefined) return { message, path };
    } catch (translationError) {
      console.warn("Could not load Brewery exception translations", translationError);
    }
    if (path !== undefined) return { path };
  }
  console.warn("Brewery recipe catalog request failed", error);
  return {};
}
