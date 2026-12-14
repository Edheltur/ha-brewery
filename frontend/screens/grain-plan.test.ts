// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, reactive, shallowRef } from "vue";
import type { HomeAssistant } from "../websocket/home-assistant";
import GrainPlan from "./grain-plan.vue";
import { provideRecipeScreenUi } from "./recipe-screen-ui";

it("recalculates the grain plan for changed inputs and recovers after retry and HA loss", async () => {
  const preview = (value: number) => {
    const mass = { value, unit: "kg" };
    return {
      options: [{ index: 0, name: "Vienna", mass }],
      grain: { has_grain: true, total_mass: mass, milling_mass: mass },
    };
  };
  const callWS = vi.fn().mockResolvedValue(preview(4));
  const client: HomeAssistant = { language: "en", callWS };
  const hass = shallowRef<HomeAssistant | undefined>(client);
  const props = reactive({ recipeId: "vienna", recipeRevision: 1, scale: 1 });
  const onChange = vi.fn();
  const onReload = vi.fn();
  const app = createApp({
    setup() {
      provideRecipeScreenUi(() => hass.value);
      return () => h(GrainPlan, { ...props, editing: true, onChange, onReload });
    },
  });
  const root = document.createElement("div");
  app.mount(root);
  onTestFinished(() => app.unmount());
  await vi.waitFor(() => expect(root.querySelector("p")?.textContent).toContain("4 kg"));
  expect(callWS.mock.lastCall?.[0]).not.toHaveProperty("grain_conditioning");

  callWS.mockResolvedValue(preview(8));
  props.scale = 2;
  await vi.waitFor(() => expect(root.querySelector("p")?.textContent).toContain("8 kg"));
  expect(callWS.mock.lastCall?.[0]).toMatchObject({ recipe_scale: 2 });

  const conditioning = root.querySelector<HTMLInputElement>(".conditioning input")!;
  function enterConditioning(value: string) {
    conditioning.value = value;
    conditioning.dispatchEvent(new Event("input"));
  }

  callWS.mockRejectedValueOnce(new Error("offline"));
  enterConditioning("0");
  const retry = () => root.querySelector<HTMLButtonElement>("[role=alert] button")!;
  await vi.waitFor(() => expect(retry()).toBeTruthy());
  expect(callWS.mock.lastCall?.[0]).toMatchObject({ grain_conditioning: 0 });
  expect(onChange).toHaveBeenLastCalledWith({ grain_conditioning: 0 }, false, []);
  retry().click();
  await vi.waitFor(() =>
    expect(onChange).toHaveBeenLastCalledWith({ grain_conditioning: 0 }, true, [0]),
  );
  expect(callWS.mock.lastCall?.[0]).toMatchObject({ grain_conditioning: 0 });

  const pending = Promise.withResolvers<unknown>();
  callWS.mockReturnValueOnce(pending.promise);
  enterConditioning("2");
  expect(callWS.mock.lastCall?.[0]).toMatchObject({ grain_conditioning: 2 });
  hass.value = undefined;
  pending.resolve(preview(99));
  await nextTick();
  expect(root.querySelector("p")).toBeNull();
  expect(onChange).toHaveBeenLastCalledWith({ grain_conditioning: 2 }, false, []);

  hass.value = { ...client };
  await vi.waitFor(() =>
    expect(onChange).toHaveBeenLastCalledWith({ grain_conditioning: 2 }, true, [0]),
  );
  expect(callWS.mock.lastCall?.[0]).toMatchObject({ recipe_scale: 2, grain_conditioning: 2 });

  callWS.mockRejectedValueOnce({ code: "planning_conflict" });
  props.recipeRevision = 2;
  await vi.waitFor(() => expect(retry()).toBeTruthy());
  expect(callWS.mock.lastCall?.[0]).toMatchObject({ expected_recipe_revision: 2 });
  retry().click();
  expect(onReload).toHaveBeenCalledOnce();
  expect(callWS).toHaveBeenCalledTimes(7);

  props.recipeId = "pale";
  await vi.waitFor(() =>
    expect(onChange).toHaveBeenLastCalledWith({ grain_conditioning: 2 }, true, [0]),
  );
  expect(callWS.mock.lastCall?.[0]).toMatchObject({ recipe_id: "pale" });
});
