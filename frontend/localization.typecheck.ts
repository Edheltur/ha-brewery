import type { Localization } from "./domain/models/models.jsonschema";
import { useI18n } from "./localization";

export function checkLocalization(catalog: Localization) {
  const text: string = catalog.ui.actions.refresh;
  const { t } = useI18n(() => "en");
  t("ui.actions.refresh");
  // @ts-expect-error A typo in a closed map is a type error.
  t("ui.actions.refersh");
  // @ts-expect-error Dynamic entries go through the data-driven lookup.
  t("bjcp.styles.2021.21b.specialty_ipa_belgian_ipa.title");
  return text;
}
