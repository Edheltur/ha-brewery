import { IntlMessageFormat } from "intl-messageformat";
import type english from "./locales/en.json";

type MessageKey = keyof typeof english;
type Catalog = Partial<Record<MessageKey, string>>;
type Translate = (key: MessageKey, values?: Record<string, number | string>) => string;

const catalogs = import.meta.glob<Catalog>("./locales/*.json", { import: "default" });
const keys = ["title", "refresh", "loading", "unavailable", "recipe_count"] as const;

export async function loadMessages(language: string): Promise<Translate> {
  const catalogsByKey = new Map<MessageKey, IntlMessageFormat>();
  const tag = new Intl.Locale(language.replaceAll("_", "-"));
  for (const locale of new Set([tag.baseName, tag.language, "en"])) {
    const load = catalogs[`./locales/${locale.toLowerCase()}.json`];
    if (!load) continue;

    const catalog = await load();
    for (const key of keys) {
      const message = catalog[key];
      if (message && !catalogsByKey.has(key)) {
        catalogsByKey.set(key, new IntlMessageFormat(message, locale));
      }
    }
    if (catalogsByKey.size === keys.length) break;
  }

  return (key, values) => {
    const message = catalogsByKey.get(key);
    if (message) return String(message.format(values));
    console.warn(`Missing brewery translation: ${key}`);
    return key;
  };
}
