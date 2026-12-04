// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createApp } from "vue";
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
  input.value = "26.5";
  input.dispatchEvent(new Event("input"));
  [...root.querySelectorAll("button")].find((button) => button.textContent === "EN / RU")!.click();

  await vi.waitFor(() =>
    expect(root.querySelector("form")?.textContent).toContain("Объём воды для затора"),
  );
  expect(root.querySelector("form input")).toBe(input);
  expect(input.value).toBe("26.5");
  root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() =>
    expect(JSON.parse(root.querySelector("output")!.textContent!)).toMatchObject({ mash: 26.5 }),
  );
});
