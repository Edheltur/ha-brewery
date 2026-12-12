import { ions } from "../water-ions";
import type { RecipeResult } from "../websocket/models.jsonschema";

type Water = NonNullable<RecipeResult["water"]>;
export type Targets = Water["catalog"][number]["values"];

export function sameTargets(left: Targets, right: Targets, tolerance = 0): boolean {
  return ions.every((ion) => {
    const a = left[ion];
    const b = right[ion];
    return a === undefined || b === undefined ? a === b : a >= b - tolerance && a <= b + tolerance;
  });
}

export function recognizeProfile(targets: Targets, catalog: Water["catalog"]) {
  const matches = catalog.filter(({ values }) => sameTargets(targets, values, 0.01));
  return matches.length === 1 ? matches[0] : undefined;
}
