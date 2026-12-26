// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import BreweryForm from "./brewery-form.vue";
import { waterVolumes } from "./examples";
import { englishFormLocalization, mountForm } from "./brewery-form-test-fixture";

it("upgrades the form actions after late HA registration without replacing the draft", async ({
  onTestFinished,
}) => {
  const pending = shallowRef(false);
  const confirm = vi.fn(() => {
    pending.value = true;
  });
  const cancel = vi.fn();
  const { state } = await englishFormLocalization();
  const app = createApp(() =>
    h(BreweryForm, {
      definition: waterVolumes,
      i18n: state.get(),
      hass: { language: "en", callWS: vi.fn() },
      pending: pending.value,
      onConfirm: confirm,
      onCancel: cancel,
    }),
  );
  const root = mountForm(app, onTestFinished);
  const input = root.querySelector("input")!;
  input.focus();
  input.value = "26.512345";
  input.dispatchEvent(new Event("input"));
  expect(root.querySelector("button.confirm")).toBeTruthy();

  customElements.define("ha-button", class extends HTMLElement {});
  await vi.waitFor(() => expect(root.querySelector("ha-button.confirm")).toBeTruthy());
  expect(root.querySelector("input")).toBe(input);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("26.512345");
  const save = root.querySelector<HTMLElement>("ha-button.confirm")!;
  expect(save.getAttribute("type")).toBe("button");
  save.click();
  await nextTick();
  expect(save).toHaveProperty("disabled", true);
  save.click();
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mash: 26.512345 }));

  pending.value = false;
  await nextTick();
  root.querySelector<HTMLElement>("ha-button[appearance=plain]")!.click();
  expect(cancel).toHaveBeenCalledOnce();
});
