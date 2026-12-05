// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { effectScope } from "vue";
import type { HomeAssistant } from "./brewery-card";
import { useHaComponents } from "./ha-components";

it("shares lazy loading and removes the temporary selector when registration times out", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  const scope = effectScope();
  const host = document.createElement("section");
  document.body.append(host);
  onTestFinished(() => {
    scope.stop();
    host.remove();
    vi.useRealTimers();
    delete window.loadCardHelpers;
  });

  const getConfigElement = vi.fn(async () => {
    customElements.define("ha-selector", class extends HTMLElement {});
    return document.createElement("div");
  });
  const loadCardHelpers = vi.fn(async () => {
    customElements.define(
      "hui-button-card",
      class extends HTMLElement {
        static getConfigElement = getConfigElement;
      },
    );
  });
  window.loadCardHelpers = loadCardHelpers;
  const hass: HomeAssistant = { language: "en", callWS: vi.fn() };
  const requireUpload = () =>
    useHaComponents(
      () => ["upload"],
      () => hass,
      () => host,
    );
  const [first, second] = scope.run(() => [requireUpload(), requireUpload()])!;

  expect(first.state.value).toBe("loading");
  await vi.advanceTimersByTimeAsync(0);
  expect(loadCardHelpers).toHaveBeenCalledOnce();
  expect(getConfigElement).toHaveBeenCalledOnce();
  const loader = host.querySelectorAll("ha-selector");
  expect(loader).toHaveLength(1);
  expect(loader[0].selector).toEqual({ file: {} });
  expect(loader[0].disabled).toBe(true);
  expect(loader[0].inert).toBe(true);

  await vi.advanceTimersByTimeAsync(5_000);
  expect(first.state.value).toBe("error");
  expect(second.state.value).toBe("error");
  expect(host.querySelector("ha-selector")).toBeNull();
});
