import { IntlMessageFormat } from "intl-messageformat";
import { computed, shallowReactive } from "vue";
import type { Localization } from "./domain/models/models.jsonschema";

type FixedMessageKeys<Catalog> = string extends keyof Catalog
  ? never
  : {
      [Key in keyof Catalog & string]-?: NonNullable<Catalog[Key]> extends string
        ? Key
        : `${Key}.${FixedMessageKeys<NonNullable<Catalog[Key]>>}`;
    }[keyof Catalog & string];

type MessageKey = FixedMessageKeys<Localization>;
type MessageValues = Record<string, number | string>;

type Catalog = Record<string, unknown>;
type CatalogLoaders = Record<string, () => Promise<Catalog>>;
const catalogs = import.meta.glob<Catalog>("../custom_components/brewery/data/locales/*.json", {
  import: "default",
});

function findMessage(catalog: Catalog, key: string): string | undefined {
  let value: unknown = catalog;
  for (const part of key.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) return;
    value = (value as Catalog)[part];
  }
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function useI18n(language: () => string | undefined, loaders: CatalogLoaders = catalogs) {
  const loaded = shallowReactive(new Map<string, Catalog | undefined>());
  const pending = new Set<string>();
  const formatters = new Map<string, IntlMessageFormat | undefined>();
  const missing = new Set<string>();

  const languages = computed(() => {
    const languageTag = language();
    if (!languageTag) return [];
    try {
      const tag = new Intl.Locale(languageTag.replaceAll("_", "-"));
      return [...new Set([tag.baseName, tag.language, "en"].map((tag) => tag.toLowerCase()))];
    } catch (error) {
      console.warn("Invalid brewery locale", languageTag, error);
      return ["en"];
    }
  });

  function translate(key: string, values?: MessageValues): string | undefined {
    if (!languages.value.length) return;
    for (const locale of languages.value) {
      const load = loaders[`../custom_components/brewery/data/locales/${locale}.json`];
      if (!load) continue;
      if (!loaded.has(locale)) {
        if (!pending.has(locale)) {
          pending.add(locale);
          void load().then(
            (catalog) => loaded.set(locale, catalog),
            (error: unknown) => {
              console.warn("Could not load brewery locale", locale, error);
              loaded.set(locale, undefined);
            },
          );
        }
        return;
      }

      const catalog = loaded.get(locale);
      const message = catalog && findMessage(catalog, key);
      if (!message) continue;
      const id = `${locale}:${key}`;
      try {
        if (!formatters.has(id)) formatters.set(id, new IntlMessageFormat(message, locale));
        const formatter = formatters.get(id);
        if (formatter) return String(formatter.format(values));
      } catch (error) {
        console.warn("Invalid brewery translation", id, error);
        if (!formatters.has(id)) formatters.set(id, undefined);
      }
    }

    const id = `${languages.value.join(",")}:${key}`;
    if (!missing.has(id)) {
      missing.add(id);
      console.warn(`Missing brewery translation: ${key}`);
    }
    return key;
  }

  const t: (key: MessageKey, values?: MessageValues) => string | undefined = translate;
  return { t, translateDynamic: translate };
}
