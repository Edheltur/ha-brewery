import { IntlMessageFormat } from "intl-messageformat";
import mead from "../../../custom_components/brewery/data/bjcp-mead-2026.json";
import process from "../../../custom_components/brewery/data/processes/brewing/all_grain.json";
import en from "../../../custom_components/brewery/data/locales/en.json";
import ru from "../../../custom_components/brewery/data/locales/ru.json";
import historicalProcess from "../../../tests/fixtures/process-with-separate-measurements.json";
import { expect, it } from "vitest";
import {
  bjcpStyleWithOriginal,
  createBreweryLocalization,
  translateBjcpStyle,
} from "./localization";

it("uses Russian plural forms for added preparation tasks", async () => {
  const { state, setLocale } = createBreweryLocalization();
  await setLocale("ru");
  const { t } = state.get();
  expect([21, 2, 5].map((count) => t("tasks.results.added_count", { count }))).toEqual([
    "Добавлена 21 позиция",
    "Добавлено 2 позиции",
    "Добавлено 5 позиций",
  ]);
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

it("uses the factual Mead 2026 names in RU/EN while preserving distinct author names", async () => {
  const { state, setLocale } = createBreweryLocalization();
  const styles = mead.categories.flatMap<{ code: string; name: string; name_ru: string }>(
    ({ styles }) => styles,
  );
  const selected = ["M1A", "M2A"].map((code) => ({
    ...styles.find((style) => style.code === code)!,
    edition: mead.edition,
  }));
  const beer = { code: "1A", name: "American Light Lager", edition: 2021 };
  await setLocale("ru-RU");
  expect(selected.map((style) => translateBjcpStyle(state.get(), style))).toEqual([
    "Сухая медовуха",
    "Яблочная медовуха",
  ]);
  const authorNames = ["Мёд с пасеки", "Orchard batch"];
  const withAuthor = () =>
    selected.map((style, index) => bjcpStyleWithOriginal(state.get(), style, authorNames[index]));
  expect(withAuthor()).toEqual([
    "Сухая медовуха (Мёд с пасеки)",
    "Яблочная медовуха (Orchard batch)",
  ]);
  expect(translateBjcpStyle(state.get(), beer)).not.toBe(beer.name);
  await setLocale("en");
  expect(selected.map((style) => translateBjcpStyle(state.get(), style))).toEqual([
    "Dry Mead",
    "Cyser",
  ]);
  expect(withAuthor()).toEqual(["Dry Mead (Мёд с пасеки)", "Cyser (Orchard batch)"]);
  expect(translateBjcpStyle(state.get(), beer)).toBe(beer.name);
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
