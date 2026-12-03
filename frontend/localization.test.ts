import { describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { useI18n } from "./localization";

const en = {
  card: { title: "Brewery", count: "{count, plural, one {# recipe} other {# recipes}}" },
};
const ru = { card: { title: "Пивоварение" } };
const path = (locale: string) => `../custom_components/brewery/data/locales/${locale}.json`;

function setup(language: string, loadRussian = async () => ru) {
  const activeLanguage = ref(language);
  const loadEnglish = vi.fn(async () => en);
  const { translateDynamic: t } = useI18n(() => activeLanguage.value, {
    [path("en")]: loadEnglish,
    [path("ru")]: loadRussian,
  });
  return { activeLanguage, loadEnglish, t };
}

describe("card localization", () => {
  it("loads RU for a regional tag and EN only when a key needs it", async () => {
    const { loadEnglish, t } = setup("ru-RU");
    await vi.waitFor(() => expect(t("card.title")).toBe("Пивоварение"));
    expect(loadEnglish).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(t("card.count", { count: 21 })).toBe("21 recipes"));
  });

  it("returns the key after exhausting the catalogs", async () => {
    const { t } = setup("ru");
    await vi.waitFor(() => expect(t("card.missing")).toBe("card.missing"));
  });

  it("falls back when loading the selected locale fails", async () => {
    const { t } = setup("ru", async () => {
      throw new Error("request failed");
    });
    await vi.waitFor(() => expect(t("card.title")).toBe("Brewery"));
  });

  it("falls back past an invalid ICU template", async () => {
    const { t } = setup("ru", async () => ({ card: { title: "{" } }));
    await vi.waitFor(() => expect(t("card.title")).toBe("Brewery"));
  });

  it("keeps the new language when the previous request finishes later", async () => {
    const russian = Promise.withResolvers<typeof ru>();
    const { activeLanguage, t } = setup("ru", () => russian.promise);

    expect(t("card.title")).toBeUndefined();
    activeLanguage.value = "en";
    await vi.waitFor(() => expect(t("card.title")).toBe("Brewery"));

    russian.resolve(ru);
    await russian.promise;
    expect(t("card.title")).toBe("Brewery");
  });
});

it.each([
  [0, "Нет рецептов"],
  [1, "1 рецепт"],
  [2, "2 рецепта"],
  [5, "5 рецептов"],
  [21, "21 рецепт"],
])("formats %i recipes using the shipped Russian catalog", async (count, expected) => {
  const { t } = useI18n(() => "ru");
  await vi.waitFor(() => expect(t("ui.card.recipe_count", { count })).toBe(expected));
});

it.each(["en", "ru"])("preserves user names in the shipped %s templates", async (language) => {
  const { t } = useI18n(() => language);
  const name = "Porter {A} ' # <b>";
  await vi.waitFor(() => {
    const message = t("tasks.shopping.malt", { name, amount: "1.5 kg" });
    expect(message).toBe(language === "en" ? `Malt · ${name}, 1.5 kg` : `Солод · ${name}, 1.5 kg`);
  });
});

it("resolves distinct Russian BJCP variants sharing a style code", async () => {
  const { translateDynamic } = useI18n(() => "ru");
  await vi.waitFor(() => {
    const belgian = "bjcp.styles.2021.21b.specialty_ipa_belgian_ipa.title";
    const black = "bjcp.styles.2021.21b.specialty_ipa_black_ipa.title";
    expect(translateDynamic(belgian)).toBeTruthy();
    expect(translateDynamic(black)).toBeTruthy();
    expect(translateDynamic(belgian)).not.toBe(belgian);
    expect(translateDynamic(black)).not.toBe(black);
    expect(translateDynamic(belgian)).not.toBe(translateDynamic(black));
  });
});

it.each([
  ["en", "kg", "US beer bbl", "imp bbl"],
  ["ru", "кг", "пивной баррель (США)", "баррель (имп.)"],
])("localizes mass and distinct barrel units in %s", async (language, mass, us, imperial) => {
  const { t } = useI18n(() => language);
  await vi.waitFor(() => {
    expect(t("units.mass.kg")).toBe(mass);
    expect(t("units.volume.bbl")).toBe(us);
    expect(t("units.volume.ibbl")).toBe(imperial);
  });
});
