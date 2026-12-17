// @vitest-environment happy-dom
import { expect, it, onTestFinished } from "vitest";
import { createApp } from "vue";
import { createBreweryLocalization } from "./localization";
import RecipeIngredients from "./recipe-ingredients.vue";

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
  [{ value: 1, unit: "sg" }, "0 °P", "1 SG"],
  [{ value: 0, unit: "plato" }, "0 °P", "1 SG"],
  [{ value: 12.144, unit: "plato" }, "12.1 °P", "1.049 SG"],
  [{ value: 12.144, unit: "brix" }, "12.1 °P", "1.049 SG"],
  [{ value: 100, unit: "brix" }, "100 °Bx", undefined],
  [{ value: 0, unit: "sg" }, "0 SG", undefined],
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
