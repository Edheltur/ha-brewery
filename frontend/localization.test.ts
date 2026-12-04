import { expect, it } from "vitest";
import { createBreweryLocalization } from "./localization";

it.each([
  [0, "Нет рецептов"],
  [1, "1 рецепт"],
  [2, "2 рецепта"],
  [5, "5 рецептов"],
  [21, "21 рецепт"],
])("formats %i recipes using the shipped Russian catalog", async (count, expected) => {
  const { state, setLocale } = createBreweryLocalization();
  await setLocale("ru");
  const { t } = state.get();
  expect(t("ui.card.recipe_count", { count })).toBe(expected);
});

it.each(["en", "ru"])("preserves user names in the shipped %s templates", async (language) => {
  const { state, setLocale } = createBreweryLocalization();
  await setLocale(language);
  const { t } = state.get();
  const name = "Porter {A} ' # <b>";
  const message = t("tasks.shopping.malt", { name, amount: "1.5 kg" });
  expect(message).toBe(language === "en" ? `Malt · ${name}, 1.5 kg` : `Солод · ${name}, 1.5 kg`);
});

it("resolves distinct Russian BJCP variants sharing a style code", async () => {
  const { state, setLocale } = createBreweryLocalization();
  await setLocale("ru");
  const { translateDynamic } = state.get();
  const belgian = "bjcp.styles.2021.21b.specialty_ipa_belgian_ipa.title";
  const black = "bjcp.styles.2021.21b.specialty_ipa_black_ipa.title";
  expect(translateDynamic(belgian)).toBeTruthy();
  expect(translateDynamic(black)).toBeTruthy();
  expect(translateDynamic(belgian)).not.toBe(belgian);
  expect(translateDynamic(black)).not.toBe(black);
  expect(translateDynamic(belgian)).not.toBe(translateDynamic(black));
});

it.each([
  ["en", "kg", "US beer bbl", "imp bbl"],
  ["ru", "кг", "пивной баррель (США)", "баррель (имп.)"],
])("localizes mass and distinct barrel units in %s", async (language, mass, us, imperial) => {
  const { state, setLocale } = createBreweryLocalization();
  await setLocale(language);
  const { t } = state.get();
  expect(t("units.mass.kg")).toBe(mass);
  expect(t("units.volume.bbl")).toBe(us);
  expect(t("units.volume.ibbl")).toBe(imperial);
});
