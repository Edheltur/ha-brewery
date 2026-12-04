// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createApp } from "vue";
import BreweryForm from "./brewery-form.vue";
import { preparation } from "./examples";

it("lets the caller dismiss an invalid form definition", async ({ onTestFinished }) => {
  const root = document.createElement("div");
  const cancel = vi.fn();
  const confirm = vi.fn();
  const app = createApp(BreweryForm, {
    definition: { ...preparation, data: {} },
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
