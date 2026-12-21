import { ions } from "./water-ions";
import type { RecipeResult } from "../../websocket/models.jsonschema";

type Water = NonNullable<RecipeResult["water"]>;
export type Targets = Water["catalog"][number]["values"];

export function targetsMgL(source?: { values: Targets; unit: string }): Targets {
  if (!source) return {};
  return Object.fromEntries(
    ions.flatMap((ion) => {
      const value = source.values[ion];
      return value === undefined ? [] : [[ion, value / (source.unit === "ppb" ? 1000 : 1)]];
    }),
  );
}

export function sameTargets(left: Targets, right: Targets, tolerance = 0): boolean {
  return ions.every((ion) => {
    const a = left[ion];
    const b = right[ion];
    return a === undefined || b === undefined ? a === b : a >= b - tolerance && a <= b + tolerance;
  });
}

export function recognizeProfile<T extends { values: Targets }>(
  targets: Targets,
  catalog: readonly T[],
) {
  const matches = catalog.filter(({ values }) => sameTargets(targets, values, 0.01));
  return matches.length === 1 ? matches[0] : undefined;
}
