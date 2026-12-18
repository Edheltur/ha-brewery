import instruments from "../../custom_components/brewery/data/instruments.json";
import type { BreweryLocalization } from "../localization";

const types = new Map(instruments.profiles.map(({ name, principle }) => [name, principle]));

export function instrumentType(i18n: BreweryLocalization, id: string) {
  const principle = types.get(id);
  if (!principle) return undefined;
  return i18n.translateOptional(`brew.sample.${principle === "ph_meter" ? "ph" : principle}`);
}
