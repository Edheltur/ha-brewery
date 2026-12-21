// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { effectScope, nextTick, shallowRef } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import { useHaComponents } from "./ha-components";

it("shares lazy loading and removes the temporary selector when registration times out", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  const scope = effectScope();
  const host = document.createElement("section");
  const initiator = document.createElement("section");
  document.body.append(initiator, host);
  onTestFinished(() => {
    scope.stop();
    initiator.remove();
    host.remove();
    vi.useRealTimers();
    delete window.loadCardHelpers;
  });

  const root = Promise.withResolvers<void>();
  const getConfigElement = vi.fn(async () => {
    await root.promise;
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
  const required = shallowRef<readonly ["radios"]>(["radios"]);
  const requireRadios = (container: HTMLElement) =>
    useHaComponents(
      () => required.value,
      () => hass,
      () => container,
    );
  const [first, second] = scope.run(() => [requireRadios(initiator), requireRadios(host)])!;

  initiator.remove();
  root.resolve();
  expect(first.state.value).toBe("loading");
  await vi.advanceTimersByTimeAsync(0);
  expect(loadCardHelpers).toHaveBeenCalledOnce();
  expect(getConfigElement).toHaveBeenCalledOnce();
  const loader = host.querySelectorAll("ha-selector");
  expect(loader).toHaveLength(1);
  expect(loader[0].selector).toEqual({ select: { options: [] } });
  expect(loader[0].disabled).toBe(true);
  expect(loader[0].inert).toBe(true);

  await vi.advanceTimersByTimeAsync(5_000);
  expect(first.state.value).toBe("error");
  expect(second.state.value).toBe("error");
  expect(host.querySelector("ha-selector")).toBeNull();

  required.value = ["radios"];
  await nextTick();
  expect(second.state.value).toBe("error");

  customElements.define("ha-radio-group", class extends HTMLElement {});
  customElements.define("ha-radio-option", class extends HTMLElement {});
  await vi.advanceTimersByTimeAsync(0);
  expect(second.state.value).toBe("ready");
  expect(host.querySelector("ha-selector")).toBeNull();
});
