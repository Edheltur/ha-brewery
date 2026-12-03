import { recipe } from "../domain/models/models.typecheck";
import type { RecipeResult } from "./models.jsonschema";

export function checkRecipeResult() {
  const valid: RecipeResult = { recipe, revision: 1 };
  // @ts-expect-error The revision must be numeric.
  const invalid: RecipeResult = { recipe, revision: "1" };
  return [valid, invalid];
}
