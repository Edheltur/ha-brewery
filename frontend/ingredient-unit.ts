import type { BreweryLocalization } from "./localization";

export function ingredientUnitLabel(i18n: BreweryLocalization, unit: string) {
  const t = i18n.t;
  switch (unit) {
    case "mg":
    case "g":
    case "kg":
    case "lb":
    case "oz":
      return t(`units.mass.${unit}`);
    case "1":
    case "dimensionless":
      return "";
    case "unit":
    case "each":
      return t("ui.catalog.pieces");
    case "pkg":
      return t("ui.catalog.packages");
    default:
      return i18n.translateDynamic(`units.volume.${unit}`);
  }
}
