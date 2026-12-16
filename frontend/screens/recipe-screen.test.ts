// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createApp, h, nextTick } from "vue";
import RecipeScreen from "./recipe-screen.vue";
import { provideRecipeScreenUi } from "./recipe-screen-ui";

it("recovers a cold screen when the HA expansion panel registers after timeout", async ({
  onTestFinished,
}) => {
  const root = document.createElement("div");
  const hass = { language: "en", callWS: vi.fn() };
  const app = createApp({
    setup() {
      provideRecipeScreenUi(() => hass);
      return () =>
        h(RecipeScreen, { pending: false, requires: ["expansion"] }, () => [
          h("ha-expansion-panel", { header: "Water plan" }),
        ]);
    },
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    vi.useRealTimers();
    app.unmount();
    root.remove();
  });
  await vi.waitFor(() => expect(root.querySelector("[role=status]")).toBeTruthy());
  expect(root.querySelector("ha-expansion-panel")).toBeNull();

  await vi.advanceTimersByTimeAsync(5_000);
  expect(root.querySelector("[role=alert]")).toBeTruthy();
  expect(root.querySelector("ha-expansion-panel")).toBeNull();

  customElements.define("ha-expansion-panel", class extends HTMLElement {});
  await vi.waitFor(() => expect(root.querySelector("ha-expansion-panel")).toBeTruthy());
  await nextTick();
  expect(root.querySelector("[role=alert]")).toBeNull();
});
