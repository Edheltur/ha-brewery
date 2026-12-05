import { callBreweryWS, type HomeAssistant } from "./websocket/home-assistant";

export function recipeCatalog(hass: HomeAssistant) {
  return {
    list: () => callBreweryWS(hass, { type: "brewery/recipes/list" }),
    get: (recipe_id: string) => callBreweryWS(hass, { type: "brewery/recipes/get", recipe_id }),
    preview: (document: string) =>
      callBreweryWS(hass, { type: "brewery/recipes/preview", document }),
    importRecipe: (document: string, position: number) =>
      callBreweryWS(hass, { type: "brewery/recipes/import", document, position }),
  };
}
