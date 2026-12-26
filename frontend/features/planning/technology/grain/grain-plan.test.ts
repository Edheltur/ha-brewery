// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, reactive, shallowRef } from "vue";
import type { HomeAssistant } from "../../../../websocket/home-assistant";
import GrainPlan from "./grain-plan.vue";
import { provideRecipeScreenUi } from "../../../../shared/components/recipe-screen-ui";

it("recalculates the grain plan and preserves the draft through HA loss", async () => {
  const preview = (name: string, value: number, water?: number) => {
    const mass = { value, unit: "kg" };
    return {
      options: [{ index: 0, name, mass }],
      grain: {
        has_grain: true,
        requires_milling: value > 0,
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
  const props = reactive({ recipeId: "vienna", recipeRevision: 1, scale: 1, editing: true });
  const saved = { milling_indices: [0] };
  const onChange = vi.fn();
  const renderError = vi.fn();
  const app = createApp({
    setup() {
      provideRecipeScreenUi(() => hass.value);
      return () => h(GrainPlan, { ...props, saved, onChange });
    },
  });
  app.config.errorHandler = renderError;
  const root = document.createElement("div");
  app.mount(root);
  onTestFinished(() => app.unmount());
  const conditioning = () => root.querySelector<HTMLInputElement>(".conditioning input")!;
  const option = () => root.querySelector<HTMLInputElement>("ha-checkbox");
  const mass = () => root.querySelector(".grain-summary dd")?.textContent;
  const water = () => root.querySelector(".water-instruction")?.textContent?.trim();
  const outdated = () => root.querySelector(".grain-summary dd.outdated");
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
  expect(water()).toBeUndefined();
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
  await vi.waitFor(() => expect(outdated()).toBeTruthy());
  expect(retry()).toBeNull();
  expect(callWS.mock.lastCall?.[0]).toMatchObject({ grain_conditioning: 0 });
  expect(onChange).toHaveBeenLastCalledWith({ ...saved, grain_conditioning: 0 }, false, []);
  enterConditioning("0.0");
  await vi.waitFor(() =>
    expect(onChange).toHaveBeenLastCalledWith({ ...saved, grain_conditioning: 0 }, true, [0]),
  );
  expect(callWS.mock.lastCall?.[0]).toMatchObject({ grain_conditioning: 0 });
  expect(conditioning().value).toBe("0.0");
  expect(water()).toBeUndefined();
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
  expect(outdated()).toBeTruthy();
  expect(onChange).toHaveBeenLastCalledWith(draft, false, []);

  const beforeReconnect = callWS.mock.calls.length;
  events.dispatchEvent(new Event("ready"));
  await nextTick();
  expect(option()).toBeTruthy();
  expect(mass()).toBe("8 of 8 kg");
  expect(outdated()).toBeTruthy();
  expect(onChange).toHaveBeenLastCalledWith(draft, false, []);
  expect(callWS).toHaveBeenCalledTimes(beforeReconnect);
  enterConditioning("2.0");
  expect(callWS.mock.lastCall?.[0]).toMatchObject({ ...draft, recipe_scale: 2 });

  fresh.resolve(preview("Fresh Vienna", 4.9, 98));
  await vi.waitFor(() => expect(water()).toBe("Add 98 mL of water"));
  expect(outdated()).toBeNull();
  expect(
    Array.from(
      option()?.querySelectorAll(".grain-option > span") ?? [],
      (cell) => cell.textContent,
    ),
  ).toEqual(["Fresh Vienna", "4.9 kg"]);
  expect(onChange).toHaveBeenLastCalledWith(draft, true, [0]);
  expect(conditioning().value).toBe("2.0");
  expect(root.querySelector<HTMLInputElement>("ha-checkbox")?.checked).toBe(true);

  const changes = onChange.mock.calls.length;
  old.resolve(preview("Outdated Vienna", 99, 1980));
  await old.promise;
  await nextTick();
  expect(
    Array.from(
      option()?.querySelectorAll(".grain-option > span") ?? [],
      (cell) => cell.textContent,
    ),
  ).toEqual(["Fresh Vienna", "4.9 kg"]);
  expect(water()).toBe("Add 98 mL of water");
  expect(onChange.mock.calls).toHaveLength(changes);

  callWS.mockResolvedValue({
    ...preview("Fresh Vienna", 4.9),
    grain: {
      ...preview("Fresh Vienna", 4.9).grain,
      requires_milling: false,
      milling_mass: { value: 0, unit: "kg" },
    },
  });
  option()!.checked = false;
  option()!.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(mass()).toBe("0 g of 4.9 kg"));
  expect(water()).toBeUndefined();
  expect(conditioning().value).toBe("2.0");

  callWS.mockResolvedValue(preview("Fresh Vienna", 4.9, 98));
  option()!.checked = true;
  option()!.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(water()).toBe("Add 98 mL of water"));
  expect(conditioning().value).toBe("2.0");
  expect(callWS.mock.lastCall?.[0]).toMatchObject(draft);
  props.editing = false;
  await nextTick();
  expect(water()).toBe("Add 98 mL of water");

  expect(renderError).not.toHaveBeenCalled();
});
