import type { Commands } from "../../websocket/models.jsonschema";
import { callBreweryWS, type HomeAssistant } from "../../websocket/home-assistant";

export function recipeCatalog(hass: HomeAssistant) {
  return {
    list: () => callBreweryWS(hass, { type: "brewery/recipes/list" }),
    get: (recipe_id: string) => callBreweryWS(hass, { type: "brewery/recipes/get", recipe_id }),
    setWaterTargets: (
      recipe_id: string,
      expected_revision: number,
      values: Commands["brewery/recipes/set_water_targets"]["request"]["values"],
    ) =>
      callBreweryWS(hass, {
        type: "brewery/recipes/set_water_targets",
        recipe_id,
        expected_revision,
        values,
      }),
    diagnoseWaterTargets: (
      values: Commands["brewery/recipes/diagnose_water_targets"]["request"]["values"],
    ) => callBreweryWS(hass, { type: "brewery/recipes/diagnose_water_targets", values }),
    preview: (document: string) =>
      callBreweryWS(hass, { type: "brewery/recipes/preview", document }),
    reimportRecipe: (request: Omit<Commands["brewery/recipes/reimport"]["request"], "type">) =>
      callBreweryWS(hass, { type: "brewery/recipes/reimport", ...request }),
    importRecipe: (document: string, position: number) =>
      callBreweryWS(hass, { type: "brewery/recipes/import", document, position }),
  };
}
