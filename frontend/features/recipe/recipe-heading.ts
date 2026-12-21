import type { Commands } from "../../websocket/models.jsonschema";
import type { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import { colorSwatch } from "./recipe-color";

type Recipe = Commands["brewery/recipes/list"]["result"][number];
type Quantity = ReturnType<typeof createQuantityFormatter>;
type I18n = Parameters<typeof createQuantityFormatter>[0];

export function recipeMetrics(entry: Recipe, quantity: Quantity) {
  const values = [];
  if (entry.ibu) {
    const { value, unit } = entry.ibu;
    values.push(`${quantity.number(value, unit, "recipeTarget")} IBU`);
  }
  if (entry.alcohol_by_volume) {
    const { value, unit } = entry.alcohol_by_volume;
    values.push(`${quantity.number(value, unit, "recipeTarget")}%`);
  }
  return values;
}

export function colorDescription(
  color: Recipe["color_estimate"],
  quantity: Quantity,
  i18n: I18n,
  precision: "recipeTarget" | "source" = "recipeTarget",
) {
  const t = i18n.t;
  if (!color) return t("ui.catalog.color_unknown");
  const amount = quantity.quantity(color, precision) ?? "";
  return colorSwatch(color)
    ? t("ui.catalog.color_value", { amount })
    : t("ui.catalog.color_unsupported", { amount });
}
