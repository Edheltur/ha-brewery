// @vitest-environment happy-dom
import { expect, it, onTestFinished } from "vitest";
import { createApp, h, nextTick, ref } from "vue";
import { createBreweryLocalization } from "../../shared/localization/localization";
import recipeFixture from "../../tests/fixtures/recipe-notes.json";
import RecipeIngredients from "./recipe-ingredients.vue";

type Props = InstanceType<typeof RecipeIngredients>["$props"];

it("keeps recipe rows, author timing and the original volume across mode changes and refresh", async () => {
  customElements.define("ha-button-toggle-group", class extends HTMLElement {});
  const { state, setLocale } = createBreweryLocalization();
  await setLocale("en");
  const hop = {
    name: "Magnum",
    alpha_acid: { value: 13.96, unit: "%" },
    amount: { value: 1, unit: "g" },
    timing: { use: "add_to_boil", time: { value: 10, unit: "min" } },
  } as const;
  const recipe = {
    ...recipeFixture,
    ingredients: {
      ...recipeFixture.ingredients,
      fermentable_additions: [
        {
          name: "Initial",
          type: "grain",
          amount: { value: 1, unit: "kg" },
          timing: { use: "add_to_mash", time: { value: 0, unit: "min" } },
        },
        {
          name: "Manual",
          type: "grain",
          amount: { value: 1, unit: "kg" },
          timing: { use: "add_to_mash" },
        },
        {
          name: "Manual step",
          type: "grain",
          amount: { value: 1, unit: "kg" },
          timing: { use: "add_to_mash", step: 0 },
        },
        recipeFixture.ingredients.fermentable_additions.find(({ name }) => name === "Lactose")!,
      ],
      hop_additions: [
        hop,
        {
          ...hop,
          alpha_acid: { value: 14.04, unit: "%" },
          timing: { use: "add_to_fermentation", pH: { value: 4.2, unit: "pH" } },
        },
      ],
    },
  } as Props["recipe"];
  const doses = ref<Props["normalizedIngredients"]>([
    { array: "hop_additions", index: 0, value: 0.002, unit: "g/l" },
    { array: "hop_additions", index: 1, value: 0, unit: "g/l" },
  ]);
  const recipeId = ref("a");
  const localization = ref(state.get());
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp({
    render: () =>
      h(RecipeIngredients, {
        recipe,
        recipeId: recipeId.value,
        normalizedIngredients: doses.value,
        hass: {} as Props["hass"],
        language: "en",
        i18n: localization.value,
      }),
  });
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  await nextTick();
  await nextTick();
  const control = root.querySelector("ha-button-toggle-group")!;
  expect(control.getAttribute("aria-label")).toBe("Ingredients. Per unit");
  expect(control.getAttribute("variant")).toBe("neutral");
  expect(control.getAttribute("active-variant")).toBe("brand");
  const rows = [...root.querySelectorAll("tbody tr")];
  const volume = root.querySelector(".source-volume");
  const labels = () =>
    [...root.querySelectorAll(".ingredient small")].map((node) => node.textContent);
  const values = () =>
    [...root.querySelectorAll(".amount-variants span:not(.concealed)")].map(
      (node) => node.textContent,
    );
  expect(values()).toEqual(["< 0.01 g/L", "0 g/L"]);
  const secondary = labels();
  expect(secondary.slice(0, 2)).toEqual(["Mash", "Mash · Step 0"]);
  expect(secondary).toContain("13.96 % AA · Boil · 10 min before the end");
  expect(secondary).toContain("14.04 % AA · Fermentation · At pH 4.2");
  control.dispatchEvent(new CustomEvent("value-changed", { detail: { value: "original" } }));
  await nextTick();
  expect(control.getAttribute("aria-label")).toBe("Ingredients. Original");
  expect(values()).toEqual(["1 g", "1 g"]);
  doses.value = doses.value?.map((dose) => ({ ...dose }));
  await nextTick();
  expect(values()).toEqual(["1 g", "1 g"]);
  expect(labels()).toEqual(secondary);
  expect(root.querySelector(".source-volume")).toBe(volume);
  expect([...root.querySelectorAll("tbody tr")].every((row, i) => row === rows[i])).toBe(true);
  function checkBoilTiming(expected: string) {
    for (const name of ["Lactose", "Magnum"]) {
      const row = [...root.querySelectorAll("tbody tr")].find((row) =>
        row.textContent?.includes(name),
      );
      expect(row?.querySelector(".ingredient small")?.textContent?.trim().endsWith(expected)).toBe(
        true,
      );
    }
  }
  checkBoilTiming("Boil · 10 min before the end");
  await setLocale("ru");
  localization.value = state.get();
  await nextTick();
  checkBoilTiming("Кипячение · За 10 мин до конца");
  control.dispatchEvent(new CustomEvent("value-changed", { detail: { value: "normalized" } }));
  await nextTick();
  checkBoilTiming("Кипячение · За 10 мин до конца");
  await setLocale("en");
  localization.value = state.get();
  await nextTick();
  checkBoilTiming("Boil · 10 min before the end");
  recipeId.value = "b";
  await nextTick();
  expect(values()).toEqual(["< 0.01 g/L", "0 g/L"]);
});
