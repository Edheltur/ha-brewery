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
  const events = new EventTarget();
  const client: HomeAssistant = {
    language: "en",
    callWS,
    connection: {
      connected: true,
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      subscribeMessage: vi.fn(),
    },
  };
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
  const mass = () => root.querySelector(".grain-summary dd")?.textContent;
  const water = () => root.querySelector(".grain-conditioning dd")?.textContent;
  const status = () => root.querySelector('[role="status"]:not([aria-hidden])');
  const retry = () => root.querySelector<HTMLButtonElement>("[role=alert] ha-button")!;

  function enterConditioning(value: string) {
    conditioning().value = value;
    conditioning().dispatchEvent(new Event("input"));
  }

  await vi.waitFor(() => expect(mass()).toBe("4 of 4 kg"));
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
  expect(mass()).toBe("8 of 8 kg");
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
  expect(mass()).toBe("8 of 8 kg");

  const old = Promise.withResolvers<unknown>();
  const fresh = Promise.withResolvers<unknown>();
  callWS.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  enterConditioning("2");
  const draft = { ...saved, grain_conditioning: 2 };
  expect(callWS.mock.lastCall?.[0]).toMatchObject(draft);
  events.dispatchEvent(new Event("disconnected"));
  await nextTick();
  expect(renderError).not.toHaveBeenCalled();
  expect(option()).toBeTruthy();
  expect(mass()).toBe("8 of 8 kg");
  expect(status()?.textContent).toContain("Calculation outdated");
  expect(onChange).toHaveBeenLastCalledWith(draft, false, []);

  events.dispatchEvent(new Event("ready"));
  await nextTick();
  expect(option()).toBeTruthy();
  expect(mass()).toBe("8 of 8 kg");
  expect(status()?.textContent).toContain("Calculation outdated");
  expect(onChange).toHaveBeenLastCalledWith(draft, false, []);
  expect(callWS.mock.lastCall?.[0]).toMatchObject({ ...draft, recipe_scale: 2 });

  fresh.resolve(preview("Fresh Vienna", 6, 120));
  await vi.waitFor(() => expect(water()).toBe("120 g"));
  expect(status()).toBeNull();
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
  expect(water()).toBe("120 g");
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
  expect(water()).toBe("100 g");
  expect(onChange).toHaveBeenLastCalledWith(draft, true, [0]);
  expect(callWS.mock.lastCall?.[0]).toMatchObject({
    recipe_id: "vienna",
    expected_recipe_revision: 3,
  });
  expect(renderError).not.toHaveBeenCalled();
});
