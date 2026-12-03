import type { Recipe } from "./documents.jsonschema";

export interface RecipeResult {
  recipe: Recipe;
  revision: number;
}
