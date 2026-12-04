import bjcp from "../custom_components/brewery/data/bjcp-2021.json";
import type { BjcpCatalog } from "./domain/models/models.jsonschema";
import type { RecipeResult } from "./websocket/models.jsonschema";

type Recipe = RecipeResult["recipe"]["beerjson"];

const catalog = bjcp as BjcpCatalog;
const styles = catalog.categories.flatMap(({ styles }) => styles);
const unitLabels: Readonly<Record<string, string>> = {
  sg: "SG",
  plato: "°P",
  brix: "°Bx",
  IBUs: "IBU",
  Lovi: "°L",
};
const normalize = (value: string) => value.trim().toLowerCase();

function findStyle(style: Recipe["style"]) {
  if (!style || !/\bbjcp\b/i.test(style.style_guide)) return;
  const edition = style.style_guide.match(/\b\d{4}\b/)?.[0];
  if (edition && Number(edition) !== catalog.edition) return;

  const name = normalize(style.name);
  const letter = style.style_letter?.trim();
  if (style.category_number !== undefined && letter) {
    const code = normalize(`${style.category_number}${letter}`);
    const candidates = styles.filter((entry) => normalize(entry.code) === code);
    if (candidates.length === 1) return candidates[0];
    return candidates.find((entry) => normalize(entry.name) === name);
  }

  const candidates = styles.filter((entry) => normalize(entry.name) === name);
  if (candidates.length === 1) return candidates[0];
}

function convertBoundary(value: number, unit: string) {
  switch (unit) {
    case "plato":
    case "brix":
      // ASBC sucrose conversion for recipe targets in extract units.
      return ((135.997 * value - 630.272) * value + 1111.14) * value - 616.868;
    case "EBC":
      return value * 1.97;
    case "Lovi":
      return (value + 0.76) / 1.3546;
    default:
      return value;
  }
}

export function recipeTargets(recipe: Recipe) {
  const style = findStyle(recipe.style);
  const targets = [
    ["original_gravity", recipe.original_gravity, style?.ranges.og],
    ["final_gravity", recipe.final_gravity, style?.ranges.fg],
    ["ibu", recipe.ibu_estimate?.value, style?.ranges.ibu],
    ["color", recipe.color_estimate, style?.ranges.srm],
    ["alcohol_by_volume", recipe.alcohol_by_volume, style?.ranges.abv],
  ] as const;

  return targets.flatMap(([field, amount, interval]) => {
    if (!amount) return [];
    const unit = unitLabels[amount.unit] ?? amount.unit;
    let range;
    // A BeerJSON recipe style has no field selecting these catalog variants.
    if (style && typeof interval?.min === "number" && typeof interval.max === "number") {
      const min = convertBoundary(interval.min, amount.unit);
      const max = convertBoundary(interval.max, amount.unit);
      range = { code: style.code, min, max, outside: amount.value < min || amount.value > max };
    }
    return [{ field, value: amount.value, unit, range }];
  });
}
