import { expect, it, vi } from "vitest";
import { createCardNavigation } from "./card-navigation";
import type { HomeAssistant } from "../../websocket/home-assistant";

const request = {
  recipe_id: "stout",
  planned_at: "2026-12-09T14:00:00+02:00",
  mash_water_volume: 20,
  sparge_water_volume: 0,
  sparge_water_reserve_volume: 2,
};

it("binds a late success to its own entry without moving the current cursor", async () => {
  const navigation = createCardNavigation();
  navigation.push({ name: "recipe", id: "stout" });
  navigation.openPlanning("stout");
  const { key } = navigation.state.get();
  navigation.setScroll(420);
  const operation = navigation.creation(key, { name: "planning", recipeId: "stout" });
  const reply = Promise.withResolvers<{ batch: { id: string } }>();
  const callWS = vi.fn(() => reply.promise);
  const hass = { callWS } as unknown as HomeAssistant;

  const pending = operation.create(hass, request);
  navigation.back();
  const recipe = navigation.state.get().screen;
  reply.resolve({ batch: { id: "batch-1" } });
  await pending;
  expect(navigation.state.get().screen).toBe(recipe);
  navigation.forward();
  expect(navigation.state.get()).toMatchObject({
    key,
    screen: { name: "planning", recipeId: "stout", batchId: "batch-1" },
    context: { tab: "technology", scroll: 0 },
    canForward: false,
  });
});

it("reuses the same uncertain attempt when opening its plan again from the recipe", async () => {
  const navigation = createCardNavigation();
  const plan = { name: "planning", recipeId: "stout" } as const;
  navigation.push({ name: "recipe", id: "stout" });
  navigation.openPlanning("stout");
  const operation = navigation.creation(navigation.state.get().key, plan);
  const callWS = vi.fn().mockRejectedValueOnce(new Error("Connection lost"));
  const hass = { callWS } as unknown as HomeAssistant;

  await operation.create(hass, request);
  navigation.back();
  navigation.openPlanning("stout");
  const reopened = navigation.creation(navigation.state.get().key, plan);
  expect(reopened.state.get()).toMatchObject({ phase: "uncertain" });
  await reopened.create(hass, request);
  expect(callWS).toHaveBeenCalledOnce();
});
