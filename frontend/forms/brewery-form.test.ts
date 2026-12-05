// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import { createBreweryLocalization } from "../localization";
import BreweryForm from "./brewery-form.vue";
import { preparation } from "./examples";
import Poc from "./poc/poc.vue";

it("lets the caller dismiss an invalid form definition", async ({ onTestFinished }) => {
  const root = document.createElement("div");
  const cancel = vi.fn();
  const confirm = vi.fn();
  const { state, setLocale } = createBreweryLocalization();
  await setLocale("en");
  const app = createApp(BreweryForm, {
    definition: { ...preparation, data: {} },
    i18n: state.get(),
    hass: { language: "en", callWS: vi.fn() },
    onCancel: cancel,
    onConfirm: confirm,
  });
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });

  await vi.waitFor(() =>
    expect(root.querySelector("[role=alert]")?.textContent).toContain("definition is invalid"),
  );
  expect(root.querySelector("button[type=submit]")).toBeNull();
  const button = root.querySelector<HTMLButtonElement>("button[type=button]");
  expect(button?.textContent).toContain("Cancel");
  button?.click();
  expect(cancel).toHaveBeenCalledOnce();
  expect(confirm).not.toHaveBeenCalled();
});

it("updates PoC form labels without replacing the input or losing the draft", async ({
  onTestFinished,
}) => {
  const root = document.createElement("div");
  const app = createApp(Poc, { hass: { language: "en", callWS: vi.fn() } });
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });

  root.querySelector("button")!.click();
  await vi.waitFor(() =>
    expect(root.querySelector("form")?.textContent).toContain("Mash water volume"),
  );
  const input = root.querySelector<HTMLInputElement>("form input")!;
  input.value = "26.512345";
  input.dispatchEvent(new Event("input"));
  [...root.querySelectorAll("button")].find((button) => button.textContent === "EN / RU")!.click();

  await vi.waitFor(() =>
    expect(root.querySelector("form")?.textContent).toContain("Объём воды для затора"),
  );
  expect(root.querySelector("form input")).toBe(input);
  expect(input.value).toBe("26.512345");
  root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() =>
    expect(JSON.parse(root.querySelector("output")!.textContent!)).toMatchObject({
      mash: 26.512345,
    }),
  );
});

it("waits for lazy selectors, then blocks edits and submission while pending", async ({
  onTestFinished,
}) => {
  const root = document.createElement("div");
  const pending = shallowRef(false);
  const confirm = vi.fn();
  const { state, setLocale } = createBreweryLocalization();
  await setLocale("en");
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
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  const submit = root.querySelector<HTMLButtonElement>("button[type=submit]")!;
  expect(submit.disabled).toBe(true);
  expect(root.querySelector("[role=status]")).not.toBeNull();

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
