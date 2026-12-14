import { IntlMessageFormat } from "intl-messageformat";
import process from "../custom_components/brewery/data/process.json";
import en from "../custom_components/brewery/data/locales/en.json";
import ru from "../custom_components/brewery/data/locales/ru.json";
import historicalProcess from "../tests/fixtures/process-with-separate-measurements.json";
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

type MessageElement = ReturnType<IntlMessageFormat["getAst"]>[number];

function messageArguments(nodes: readonly MessageElement[]): string[] {
  return nodes.flatMap((node) => {
    if ("options" in node) {
      return [
        node.value,
        ...Object.values(node.options).flatMap(({ value }) => messageArguments(value)),
      ];
    }
    if ("children" in node) return messageArguments(node.children);
    return "value" in node && node.type !== 0 ? [node.value] : [];
  });
}

type HintBinding = { args: object } & (
  | { key: string; item_key?: undefined }
  | { item_key: string; key?: undefined }
);
type HintCommand = { name: string; hints?: readonly HintBinding[] };
type HintProcess = {
  stages: readonly { commands?: readonly HintCommand[] }[];
  common_commands: readonly HintCommand[];
};

it.each([
  ["en", en],
  ["ru", ru],
] as const)(
  "matches %s ICU hint arguments to current and historical process bindings",
  (language, catalog) => {
    const templates: Record<string, string> = catalog.process.hints;
    const definitions: readonly HintProcess[] = [process, historicalProcess];
    for (const definition of definitions) {
      const commands = [
        ...definition.stages.flatMap(({ commands }) => commands ?? []),
        ...definition.common_commands,
      ];
      for (const command of commands) {
        for (const hint of command.hints ?? []) {
          const key = hint.item_key ?? hint.key;
          const template = templates[key];
          expect(template, key).toBeDefined();
          const args = messageArguments(new IntlMessageFormat(template, language).getAst());
          expect([...new Set(args)].sort(), key).toEqual(Object.keys(hint.args).sort());
        }
      }
    }
  },
);
