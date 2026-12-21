import type { Localization } from "../../domain/models/models.jsonschema";
import { createBreweryLocalization } from "./localization";

export function checkLocalization(catalog: Localization) {
  const text: string = catalog.ui.actions.refresh;
  const reference: string = catalog.recipe.author_water_treatment.reference_only;
  // @ts-expect-error A closed dictionary does not permit arbitrary keys.
  const extra = catalog.recipe.author_water_treatment.unknown;
  const { t } = createBreweryLocalization().state.get();
  t("ui.actions.refresh");
  // @ts-expect-error A typo in a closed map is a type error.
  t("ui.actions.refersh");
  // @ts-expect-error Dynamic entries go through the data-driven lookup.
  t("bjcp.styles.2021.21b.specialty_ipa_belgian_ipa.title");
  return [text, reference, extra];
}
