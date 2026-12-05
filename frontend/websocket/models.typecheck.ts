import { recipe } from "../domain/models/models.typecheck";
import { callBreweryWS, type HomeAssistant } from "./home-assistant";
import type { RecipePreview, RecipeResult } from "./models.jsonschema";

export function checkRecipeResult() {
  const valid: RecipeResult = { recipe, revision: 1 };
  // @ts-expect-error The revision must be numeric.
  const invalid: RecipeResult = { recipe, revision: "1" };
  return [valid, invalid];
}

export async function checkBreweryCommands(hass: HomeAssistant) {
  const previews: RecipePreview[] = await callBreweryWS(hass, {
    type: "brewery/recipes/preview",
    document: "{}",
  });
  const result = await callBreweryWS(hass, {
    type: "brewery/recipes/reimport",
    document: "{}",
    position: 0,
    recipe_id: "stout",
    expected_revision: 1,
  });
  const revision: number = result.revision;
  const list: RecipeResult[] = await callBreweryWS(hass, { type: "brewery/recipes/list" });

  // @ts-expect-error Unknown command.
  await callBreweryWS(hass, { type: "brewery/recipes/remove", recipe_id: "stout" });
  // @ts-expect-error Reimport requires an expected revision.
  await callBreweryWS(hass, {
    type: "brewery/recipes/reimport",
    document: "{}",
    position: 0,
    recipe_id: "stout",
  });
  // @ts-expect-error List takes no parameters.
  await callBreweryWS(hass, { type: "brewery/recipes/list", recipe_id: "stout" });
  // @ts-expect-error The position must be numeric.
  await callBreweryWS(hass, { type: "brewery/recipes/import", document: "{}", position: "0" });
  // @ts-expect-error The result of reimport is a single recipe result.
  result.map((item: RecipeResult) => item.recipe);

  return { previews, revision, list };
}
