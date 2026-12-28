import { useStore } from "@nanostores/vue";
import { createLocalization, type Catalog, type LocalizationState } from "@ha-brewery/localization";
import { computed } from "nanostores";
import { watch } from "vue";
import type { Localization } from "../../domain/models/models.jsonschema";

const catalogs = import.meta.glob<Catalog>(
  "../../../custom_components/brewery/data/locales/*.json",
  {
    import: "default",
  },
);
const loaders = Object.fromEntries(
  Object.entries(catalogs).map(([path, load]) => [path.split("/").at(-1)!.slice(0, -5), load]),
);

export type BreweryLocalization = LocalizationState<Localization>;

type BjcpStyle = { edition: number; code: string; name: string; name_ru?: string };

export function bjcpStyleWithOriginal(
  i18n: BreweryLocalization,
  style: BjcpStyle,
  original = style.name,
) {
  const translation = translateBjcpStyle(i18n, style);
  return translation === original
    ? original
    : i18n.t("recipe.messages.bjcp_style_with_original", { translation, original });
}

export function translateBjcpStyle(
  i18n: BreweryLocalization,
  { edition, code, name, name_ru }: BjcpStyle,
) {
  if (name_ru && i18n.locale?.split("-")[0] === "ru") return name_ru;
  const nameKey = name
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  return (
    i18n.translateOptional(`bjcp.styles.${edition}.${code.toLowerCase()}.${nameKey}.title`) ?? name
  );
}

export function createBreweryLocalization() {
  const localization = createLocalization<Localization>(loaders, "en");
  return {
    ...localization,
    state: computed(localization.state, (locale): BreweryLocalization => ({
      ...locale,
      translateDynamic: (key, values) => {
        const match = /^instruments\.([a-z0-9_]+)\.(title|description)$/.exec(key);
        if (!match) return locale.translateDynamic(key, values);
        return (
          locale.translateOptional(key, values) ?? (match[2] === "title" ? match[1] : undefined)
        );
      },
    })),
  };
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
