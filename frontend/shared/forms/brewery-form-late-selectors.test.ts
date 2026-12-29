// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import BreweryForm from "./brewery-form.vue";
import { preparation } from "./examples";
import { englishFormLocalization, mountForm } from "./brewery-form-test-fixture";

it("waits for lazy selectors, then blocks edits and submission while pending", async ({
  onTestFinished,
}) => {
  const pending = shallowRef(false);
  const confirm = vi.fn();
  const { state } = await englishFormLocalization();
  const app = createApp({
    render: () =>
      h(BreweryForm, {
        definition: preparation,
        i18n: state.get(),
        hass: { language: "en", callWS: vi.fn() },
        pending: pending.value,
        onConfirm: confirm,
      }),
  });
  const root = mountForm(app, onTestFinished);
  const submit = root.querySelector<HTMLButtonElement>("button[type=submit]")!;
  expect(submit.disabled).toBe(true);
  expect(root.querySelector(".section-pending[aria-busy=true]")).not.toBeNull();

  customElements.define(
    "ha-selector",
    class extends HTMLElement {
      disabled = false;
      name?: string;
    },
  );
  await vi.waitFor(() => expect(root.querySelector("ha-selector")).not.toBeNull());
  expect(submit.disabled).toBe(true);
  customElements.define("ha-selector-select", class extends HTMLElement {});
  customElements.define("ha-selector-boolean", class extends HTMLElement {});
  await vi.waitFor(() => expect(submit.disabled).toBe(false));

  const selectorByName = (name: string) =>
    [
      ...root.querySelectorAll<HTMLElement & { name: string; disabled: boolean }>("ha-selector"),
    ].find((element) => element.name === name);
  const selector = selectorByName("chiller")!;
  const selectPlate = () =>
    selector.dispatchEvent(new CustomEvent("value-changed", { detail: { value: "plate" } }));
  pending.value = true;
  await nextTick();
  expect(selector.disabled).toBe(true);
  selectPlate();
  root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(confirm).not.toHaveBeenCalled();

  pending.value = false;
  await nextTick();
  expect(selector.disabled).toBe(false);
  expect(selectorByName("prechiller")).not.toBeNull();
  selectPlate();
  await nextTick();
  expect(selectorByName("prechiller")).toBeUndefined();
});
