import { useStore } from "@nanostores/vue";
import { createLocalization, type Catalog, type LocalizationState } from "@ha-brewery/localization";
import { watch } from "vue";
import type { Localization } from "./domain/models/models.jsonschema";

const catalogs = import.meta.glob<Catalog>("../custom_components/brewery/data/locales/*.json", {
  import: "default",
});
const loaders = Object.fromEntries(
  Object.entries(catalogs).map(([path, load]) => [path.split("/").at(-1)!.slice(0, -5), load]),
);

export type BreweryLocalization = LocalizationState<Localization>;

export function createBreweryLocalization() {
  return createLocalization<Localization>(loaders, "en");
}

export function useI18n(language: () => string | undefined) {
  const localization = createBreweryLocalization();
  watch(
    language,
    (locale) => {
      if (locale) void localization.setLocale(locale);
    },
    { immediate: true },
  );
  return useStore(localization.state);
}
