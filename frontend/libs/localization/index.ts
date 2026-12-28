import { IntlMessageFormat } from "intl-messageformat";
import { atom, readonlyType } from "nanostores";

type FixedMessageKeys<Catalog> = string extends keyof Catalog
  ? never
  : {
      [Key in keyof Catalog & string]-?: NonNullable<Catalog[Key]> extends string
        ? Key
        : `${Key}.${FixedMessageKeys<NonNullable<Catalog[Key]>>}`;
    }[keyof Catalog & string];

type MessageValues = Record<string, number | string>;
export type Catalog = Record<string, unknown>;
type Loader = () => Promise<Catalog>;
type Translate<Key extends string> = (key: Key, values?: MessageValues) => string | undefined;

export interface LocalizationState<Messages> {
  readonly locale?: string;
  readonly status: "initial" | "switching" | "ready";
  readonly t: Translate<FixedMessageKeys<Messages>>;
  readonly translateDynamic: Translate<string>;
  readonly translateOptional: Translate<string>;
}

function findMessage(catalog: Catalog, key: string): string | undefined {
  let value: unknown = catalog;
  for (const part of key.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) return;
    value = (value as Catalog)[part];
  }
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function createLocalization<Messages>(
  loaders: Readonly<Record<string, Loader>>,
  fallback: string,
) {
  const state = atom<LocalizationState<Messages>>({
    status: "initial",
    t: () => undefined,
    translateDynamic: () => undefined,
    translateOptional: () => undefined,
  });
  const resources = new Map<string, Promise<Catalog | undefined>>();
  const formatters = new Map<string, IntlMessageFormat | undefined>();
  const missing = new Set<string>();
  let request = 0;

  function load(locale: string) {
    const cached = resources.get(locale);
    if (cached) return cached;
    if (!Object.hasOwn(loaders, locale)) return;
    const pending = Promise.resolve()
      .then(loaders[locale])
      .catch((error: unknown) => {
        console.warn("Could not load locale", locale, error);
        return undefined;
      });
    resources.set(locale, pending);
    return pending;
  }

  async function setLocale(language: string) {
    const id = ++request;
    const fallbackLocale = fallback.toLowerCase();
    let locales = [fallbackLocale];
    try {
      const tag = new Intl.Locale(language.replaceAll("_", "-"));
      locales = [
        ...new Set([tag.baseName.toLowerCase(), tag.language.toLowerCase(), fallbackLocale]),
      ];
    } catch (error) {
      console.warn("Invalid locale", language, error);
    }

    const current = state.get();
    if (current.status === "ready") state.set({ ...current, status: "switching" });
    const catalogs = await Promise.all(locales.map(load));
    if (id !== request) return;

    const translate = (key: string, values?: MessageValues, optional = false) => {
      for (const [index, catalog] of catalogs.entries()) {
        const message = catalog && findMessage(catalog, key);
        if (!message) continue;
        const locale = locales[index];
        const cacheKey = `${locale}:${key}`;
        if (!formatters.has(cacheKey)) {
          try {
            formatters.set(cacheKey, new IntlMessageFormat(message, locale));
          } catch (error) {
            formatters.set(cacheKey, undefined);
            console.warn("Invalid translation", cacheKey, error);
          }
        }
        try {
          const formatter = formatters.get(cacheKey);
          if (formatter) return String(formatter.format(values));
        } catch (error) {
          console.warn("Could not format translation", cacheKey, error);
        }
      }

      if (optional) return undefined;
      const missingKey = `${locales.join(",")}:${key}`;
      if (!missing.has(missingKey)) {
        missing.add(missingKey);
        console.warn("Missing translation", key);
      }
      return key;
    };
    state.set({
      status: "ready",
      locale: locales.find((_, index) => catalogs[index] !== undefined),
      t: translate,
      translateDynamic: translate,
      translateOptional: (key, values) => translate(key, values, true),
    });
  }

  return { state: readonlyType<LocalizationState<Messages>>(state), setLocale };
}
