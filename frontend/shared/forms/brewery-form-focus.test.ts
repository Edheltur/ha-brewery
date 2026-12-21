// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import { createBreweryLocalization } from "../localization/localization";
import BreweryForm from "./brewery-form.vue";
import type { FormDefinition } from "./models.jsonschema";

customElements.define(
  "ha-selector",
  class extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" }).append(document.createElement("button"));
    }
  },
);
customElements.define("ha-selector-select", class extends HTMLElement {});

it.each(["input", "return", "external", "disabled", "replacement", "server response"] as const)(
  "cancels focus and scrolling after %s while the HA control is rendering",
  async (interruption) => {
    const shell = document.createElement("div");
    const root = shell.attachShadow({ mode: "open" });
    const mount = document.createElement("div");
    const outside = document.createElement("input");
    const elsewhere = document.createElement("input");
    elsewhere.value = "outside";
    root.append(mount);
    document.body.append(shell, outside, elsewhere);

    const { state, setLocale } = createBreweryLocalization();
    await setLocale("en");
    const schema: FormDefinition["schema"] = [
      {
        name: "choice",
        label_key: "ui.fields.amount",
        required: true,
        selector: { select: { options: [{ value: "one", label_key: "ui.fields.amount" }] } },
      },
      {
        name: "amount",
        label_key: "ui.fields.amount",
        selector: { number: { step: "any", mode: "box" } },
      },
    ];
    const definition = shallowRef<FormDefinition>({ schema, data: { amount: 125 } });
    const disabled = shallowRef(false);
    const errors = shallowRef<Record<string, string>>({});
    const confirm = vi.fn();
    const app = createApp(() =>
      h(BreweryForm, {
        definition: definition.value,
        confirmDisabled: disabled.value,
        errors: errors.value,
        i18n: state.get(),
        hass: { language: "en", callWS: vi.fn() },
        onConfirm: confirm,
      }),
    );
    app.mount(mount);
    onTestFinished(() => {
      app.unmount();
      shell.remove();
      outside.remove();
      elsewhere.remove();
    });

    await vi.waitFor(() => expect(mount.querySelector("ha-selector")).toBeTruthy());
    const selector = mount.querySelector("ha-selector")!;
    const control = selector.shadowRoot!.querySelector("button")!;
    const field = selector.closest<HTMLElement>(".field")!;
    const scrollField = vi.spyOn(field, "scrollIntoView");
    const scrollControl = vi.spyOn(control, "scrollIntoView");
    const form = mount.querySelector("form")!;
    const input = form.querySelector("input")!;
    const render = Promise.withResolvers<void>();
    const updateComplete = vi.fn(() => render.promise);
    Object.defineProperty(selector, "updateComplete", { get: updateComplete });

    const initial = interruption === "external" ? outside : input;
    initial.focus();
    expect(root.activeElement).toBe(interruption === "external" ? null : initial);
    form.requestSubmit();
    // The accessible description and the actual focus request both wait for Lit.
    await vi.waitFor(() => expect(updateComplete.mock.calls.length).toBeGreaterThanOrEqual(2));

    let expectedFocus = initial;
    switch (interruption) {
      case "input":
        input.value = "12345";
        input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        break;
      case "return":
        outside.focus();
        input.focus();
        break;
      case "external":
        elsewhere.focus();
        expectedFocus = elsewhere;
        break;
      case "disabled":
        disabled.value = true;
        await nextTick();
        disabled.value = false;
        break;
      case "replacement":
        definition.value = { schema, data: { amount: 789 } };
        break;
      case "server response":
        errors.value = { base: "ui.states.component_unavailable" };
        break;
    }
    expectedFocus.setSelectionRange(1, 1);
    root.host.scrollTop = 42;
    render.resolve();
    await vi.waitFor(() => expect(control.getAttribute("aria-description")).toBe("Required field"));
    expect(root.activeElement ?? document.activeElement).toBe(expectedFocus);
    expect(expectedFocus.selectionStart).toBe(1);
    expect(root.host.scrollTop).toBe(42);
    expect(scrollField).not.toHaveBeenCalled();
    expect(scrollControl).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();

    form.requestSubmit();
    await vi.waitFor(() => expect(selector.shadowRoot!.activeElement).toBe(control));
    expect(confirm).not.toHaveBeenCalled();
  },
);
