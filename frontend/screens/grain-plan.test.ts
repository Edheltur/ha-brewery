// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, reactive, shallowRef } from "vue";
import type { HomeAssistant } from "../websocket/home-assistant";
import GrainPlan from "./grain-plan.vue";
import { provideRecipeScreenUi } from "./recipe-screen-ui";

it("recalculates the grain plan and preserves the draft through HA loss and revision reload", async () => {
  const preview = (name: string, value: number, water?: number) => {
    const mass = { value, unit: "kg" };
    return {
      options: [{ index: 0, name, mass }],
      grain: {
        has_grain: true,
        total_mass: mass,
        milling_mass: mass,
        ...(water === undefined
          ? {}
          : {
              conditioning: {
                percentage: { value: 2, unit: "%" },
                water_mass: { value: water, unit: "g" },
              },
            }),
      },
    };
  };
  const callWS = vi.fn().mockResolvedValue(preview("Vienna", 4));
  const client: HomeAssistant = { language: "en", callWS };
  const hass = shallowRef<HomeAssistant | undefined>(client);
  const props = reactive({ recipeId: "vienna", recipeRevision: 1, scale: 1 });
  const saved = { milling_indices: [0] };
  const onChange = vi.fn();
  const onReload = vi.fn(() => {
    props.recipeRevision = 3;
  });
  const renderError = vi.fn();
  const app = createApp({
    setup() {
      provideRecipeScreenUi(() => hass.value);
      return () => h(GrainPlan, { ...props, saved, editing: true, onChange, onReload });
    },
  });
  app.config.errorHandler = renderError;
  const root = document.createElement("div");
  app.mount(root);
  onTestFinished(() => app.unmount());
  const conditioning = () => root.querySelector<HTMLInputElement>(".conditioning input")!;
  const option = () => root.querySelector(".native-grain-option");
  const paragraphs = () => Array.from(root.querySelectorAll("p"), (p) => p.textContent);
  const masses = () =>
    Array.from(root.querySelectorAll(".grain-summary dd"), (dd) => dd.textContent);
  const retry = () => root.querySelector<HTMLButtonElement>("[role=alert] ha-button")!;

  function enterConditioning(value: string) {
    conditioning().value = value;
    conditioning().dispatchEvent(new Event("input"));
  }

  await vi.waitFor(() => expect(masses()).toEqual(["4 kg", "4 kg"]));
  expect(
    Array.from(
      option()?.querySelectorAll(".grain-option > span") ?? [],
      (cell) => cell.textContent,
    ),
  ).toEqual(["Vienna", "4 kg"]);
  expect(conditioning().value).toBe("");
  expect(callWS.mock.lastCall?.[0]).not.toHaveProperty("grain_conditioning");

  callWS.mockResolvedValue(preview("Vienna", 8));
  props.scale = 2;
  await vi.waitFor(() =>
    expect(
      Array.from(
        option()?.querySelectorAll(".grain-option > span") ?? [],
        (cell) => cell.textContent,
      ),
    ).toEqual(["Vienna", "8 kg"]),
  );
  expect(masses()).toEqual(["8 kg", "8 kg"]);
  expect(callWS.mock.lastCall?.[0]).toMatchObject({ recipe_scale: 2 });

  callWS.mockRejectedValueOnce(new Error("offline"));
  enterConditioning("0");
  await vi.waitFor(() => expect(retry()).toBeTruthy());
  expect(callWS.mock.lastCall?.[0]).toMatchObject({ grain_conditioning: 0 });
  expect(onChange).toHaveBeenLastCalledWith({ ...saved, grain_conditioning: 0 }, false, []);
  retry().click();
  await vi.waitFor(() =>
    expect(onChange).toHaveBeenLastCalledWith({ ...saved, grain_conditioning: 0 }, true, [0]),
  );
  expect(callWS.mock.lastCall?.[0]).toMatchObject({ grain_conditioning: 0 });
  expect(conditioning().value).toBe("0");
  expect(masses()).toEqual(["8 kg", "8 kg"]);

  const old = Promise.withResolvers<unknown>();
  const fresh = Promise.withResolvers<unknown>();
  callWS.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  enterConditioning("2");
  const draft = { ...saved, grain_conditioning: 2 };
  expect(callWS.mock.lastCall?.[0]).toMatchObject(draft);
  hass.value = undefined;
  await nextTick();
  expect(renderError).not.toHaveBeenCalled();
  expect(option()).toBeNull();
  expect(paragraphs()).toEqual([]);
  expect(onChange).toHaveBeenLastCalledWith(draft, false, []);

  hass.value = { ...client };
  await nextTick();
  expect(option()).toBeNull();
  expect(paragraphs()).toEqual([]);
  expect(onChange).toHaveBeenLastCalledWith(draft, false, []);
  expect(callWS.mock.lastCall?.[0]).toMatchObject({ ...draft, recipe_scale: 2 });

  fresh.resolve(preview("Fresh Vienna", 6, 120));
  await vi.waitFor(() =>
    expect(paragraphs()[0]).toMatch(/For 6 kg of grain at 2\s?%, use 120 g of water/),
  );
  expect(
    Array.from(
      option()?.querySelectorAll(".grain-option > span") ?? [],
      (cell) => cell.textContent,
    ),
  ).toEqual(["Fresh Vienna", "6 kg"]);
  expect(onChange).toHaveBeenLastCalledWith(draft, true, [0]);
  expect(conditioning().value).toBe("2");
  expect(root.querySelector<HTMLInputElement>(".native-grain-option input")?.checked).toBe(true);

  const changes = onChange.mock.calls.length;
  old.resolve(preview("Outdated Vienna", 99, 1980));
  await old.promise;
  await nextTick();
  expect(
    Array.from(
      option()?.querySelectorAll(".grain-option > span") ?? [],
      (cell) => cell.textContent,
    ),
  ).toEqual(["Fresh Vienna", "6 kg"]);
  expect(paragraphs()[0]).toContain("120 g");
  expect(onChange.mock.calls).toHaveLength(changes);

  callWS.mockRejectedValueOnce({ code: "planning_conflict" });
  props.recipeRevision = 2;
  await vi.waitFor(() => expect(retry()).toBeTruthy());
  expect(callWS.mock.lastCall?.[0]).toMatchObject({ expected_recipe_revision: 2 });
  expect(callWS).toHaveBeenCalledTimes(7);
  callWS.mockResolvedValueOnce(preview("Munich", 5, 100));
  retry().click();
  expect(onReload).toHaveBeenCalledOnce();
  await vi.waitFor(() =>
    expect(
      Array.from(
        option()?.querySelectorAll(".grain-option > span") ?? [],
        (cell) => cell.textContent,
      ),
    ).toEqual(["Munich", "5 kg"]),
  );
  expect(paragraphs()[0]).toContain("100 g");
  expect(onChange).toHaveBeenLastCalledWith(draft, true, [0]);
  expect(callWS.mock.lastCall?.[0]).toMatchObject({
    recipe_id: "vienna",
    expected_recipe_revision: 3,
  });
  expect(renderError).not.toHaveBeenCalled();
});
