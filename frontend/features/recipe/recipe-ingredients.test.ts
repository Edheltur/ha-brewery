// @vitest-environment happy-dom
import { expect, it, onTestFinished } from "vitest";
import { createApp, h, nextTick, ref } from "vue";
import { createBreweryLocalization } from "../../shared/localization/localization";
import RecipeIngredients from "./recipe-ingredients.vue";
import IngredientTable from "./ingredient-table.vue";
import { provideRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { ingredientAppearance } from "./ingredient-appearance";

type Props = InstanceType<typeof RecipeIngredients>["$props"];

async function renderRecipe(targets: Partial<Props["recipe"]>, styleRanges?: Props["styleRanges"]) {
  const { state, setLocale } = createBreweryLocalization();
  await setLocale("en");
  const container = document.createElement("div");
  const app = createApp(RecipeIngredients, {
    recipe: { ingredients: {}, ...targets },
    language: "en",
    i18n: state.get(),
    part: "targets",
    styleRanges,
  });
  app.mount(container);
  onTestFinished(() => app.unmount());
  return container;
}

it.each([
  [{ value: 1.049, unit: "sg" }, "12.2 °P", "1.049 SG"],
  [{ value: 1.013, unit: "sg" }, "3.3 °P", "1.013 SG"],
  [{ value: 1.0486, unit: "sg" }, "12.1 °P", "1.049 SG"],
  [{ value: 0.998, unit: "sg" }, "-0.5 °P", "0.998 SG"],
  [{ value: 1, unit: "sg" }, "0 °P", "1.000 SG"],
  [{ value: 0, unit: "plato" }, "0 °P", "1.000 SG"],
  [{ value: 12.144, unit: "plato" }, "12.1 °P", "1.049 SG"],
  [{ value: 12.144, unit: "brix" }, "12.1 °P", "1.049 SG"],
  [{ value: 100, unit: "brix" }, "100 °Bx", undefined],
  [{ value: 0, unit: "sg" }, "0.000 SG", undefined],
] as const)("displays recipe gravity %j", async (amount, primary, sg) => {
  const view = await renderRecipe({ final_gravity: amount });
  expect(view.querySelector(".target-primary")?.textContent?.trim()).toBe(primary);
  expect(view.querySelector(".target-secondary")?.textContent?.trim()).toBe(sg);
  expect(view.querySelectorAll(".target-group")).toHaveLength(1);
});

it.each([
  [{ value: 4.5, unit: "SRM" }, "4.5 SRM", true],
  [{ value: 8.865, unit: "EBC" }, "8.9 EBC", true],
  [{ value: 0, unit: "SRM" }, "0 SRM", true],
  [{ value: 80, unit: "SRM" }, "80 SRM", true],
  [{ value: 4.5, unit: "Lovi" }, "4.5 °L", false],
  [{ value: -1, unit: "SRM" }, "-1 SRM", false],
] as const)(
  "retains source color %j and samples only applicable units",
  async (amount, label, swatch) => {
    const view = await renderRecipe({ color_estimate: amount });
    expect(view.querySelector(".target-primary")?.textContent?.trim()).toBe(label);
    const square = view.querySelector<HTMLElement>(".swatch");
    expect(Boolean(square?.style.backgroundColor)).toBe(swatch);
    if (swatch) expect(square?.getAttribute("aria-hidden")).toBe("true");
  },
);

it("hides absent values and keeps supplied BJCP bounds in the source unit", async () => {
  const empty = await renderRecipe({});
  expect(empty.querySelector(".targets")).toBeNull();

  const view = await renderRecipe(
    {
      original_gravity: { value: 1.049, unit: "sg" },
      alcohol_by_volume: { value: 0, unit: "%" },
      color_estimate: { value: 4.5, unit: "SRM" },
    },
    [{ metric: "original_gravity", code: "18A", min: 1.038, max: 1.047, outside: true }],
  );
  expect(Array.from(view.querySelectorAll("dt"), (term) => term.textContent)).toEqual([
    "Original gravity",
    "Alcohol",
    "Color",
  ]);
  expect(view.querySelector(".outside")?.textContent).toContain("1.038–1.047 SG");
  expect(view.querySelector(".outside")?.textContent).toContain("Outside style range");
  expect(view.querySelector(".other .target-primary")?.textContent?.trim()).toBe("0 %");
});

it("compares individual additions in order and leaves the recipe quantities intact", async () => {
  const { state, setLocale } = createBreweryLocalization();
  await setLocale("en");
  const ingredients = (scale: number) => ({
    fermentable_additions: [
      {
        name: "Malt",
        type: "grain",
        amount: { value: 5 * scale, unit: "kg" },
        color: { value: 2, unit: "Lovi" },
      },
      {
        name: "Malt",
        type: "grain",
        amount: { value: 3 * scale, unit: "kg" },
        color: { value: 80, unit: "EBC" },
      },
      { name: "Lactose", type: "sugar", amount: { value: 500 * scale, unit: "g" } },
    ],
    hop_additions: [20, 30, 70].map((value, index) => ({
      name: index === 0 ? "Northern Brewer" : "Cascade",
      amount: { value: value * scale, unit: "g" },
    })),
    culture_additions: [{ name: "US-05", amount: { value: 18 * scale, unit: "g" } }],
    miscellaneous_additions: [
      { name: "Gypsum", type: "water agent", amount: { value: 1, unit: "g" } },
      { name: "Lactic acid", type: "water agent", amount: { value: 2, unit: "ml" } },
      { name: "Coriander", type: "spice", amount: { value: 10 * scale, unit: "g" } },
    ],
    water_additions: [
      { name: "Mash water", amount: { value: 24 * scale, unit: "l" } },
      { name: "Sparge water", amount: { value: 15 * scale, unit: "l" } },
    ],
  });
  const recipe = { ingredients: ingredients(1) };
  const effective = { ingredients: ingredients(0.5) };
  const container = document.createElement("div");
  const compare = ref(true);
  type TableProps = InstanceType<typeof IngredientTable>["$props"];
  const app = createApp({
    setup() {
      provideRecipeScreenUi(() => undefined);
      return () =>
        h(IngredientTable, {
          recipe: recipe as TableProps["recipe"],
          comparison: compare.value ? (effective as TableProps["recipe"]) : undefined,
          language: "en",
          i18n: state.get(),
        });
    },
  });
  app.mount(container);
  onTestFinished(() => app.unmount());
  expect(container.querySelectorAll("table")).toHaveLength(1);
  const rows = [...container.querySelectorAll("tbody tr")].map((row) =>
    [...row.children].map((cell) => cell.textContent?.trim().replaceAll("\u00a0", " ")),
  );
  expect(rows).toEqual([
    ["Malt", "5 kg", "2.5 kg"],
    ["Malt", "3 kg", "1.5 kg"],
    ["Lactose", "500 g", "250 g"],
    ["Northern Brewer", "20 g", "10 g"],
    ["Cascade", "30 g", "15 g"],
    ["Cascade", "70 g", "35 g"],
    ["US-05", "18 g", "9 g"],
    ["Coriander", "10 g", "5 g"],
  ]);
  expect(container.querySelector('ha-icon[icon="mdi:cube-outline"]')).not.toBeNull();
  const grains = () =>
    [...container.querySelectorAll('ha-icon[icon="mdi:barley"]')].map((icon) =>
      icon.getAttribute("style"),
    );
  const comparisonColors = grains();
  expect(comparisonColors).toHaveLength(2);
  expect(comparisonColors[0]).not.toBe(comparisonColors[1]);

  compare.value = false;
  await nextTick();
  expect(grains()).toEqual(comparisonColors);
  expect(container.querySelector(".author-water-treatment")?.textContent).toContain("Gypsum");
  expect(container.querySelector(".author-water-treatment")?.textContent).toContain("Lactic acid");
  expect(container.textContent).not.toMatch(/Mash water|Sparge water/);
  expect(recipe.ingredients).toEqual(ingredients(1));
});

it.each([false, true])("maps grain color units and invalid values in theme %s", (dark) => {
  const appearance = (value: number, unit: string) =>
    ingredientAppearance("malt", dark, { value, unit });
  expect(appearance(20, "SRM")).toEqual(appearance(39.4, "EBC"));
  expect(appearance(20, "SRM")).toEqual(appearance(20, "Lovi"));
  const colors = [0, 2, 20, 80, 500].map((value) => appearance(value, "SRM").color);
  expect(new Set(colors).size).toBe(5);
  expect(appearance(900, "Lovi")).toEqual(appearance(500, "Lovi"));
  const fallback = ingredientAppearance("malt", dark);
  for (const [value, unit] of [
    [-1, "SRM"],
    [NaN, "EBC"],
    [20, "unknown"],
  ] as const) {
    expect(appearance(value, unit)).toEqual(fallback);
  }
  expect(appearance(0, "SRM")).not.toEqual(fallback);
});
