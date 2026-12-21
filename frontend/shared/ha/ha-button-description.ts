import type { ObjectDirective } from "vue";

async function describe(
  button: HTMLElement & { updateComplete?: Promise<unknown> },
  value: string,
) {
  let control: Element | null | undefined = button;
  if (button.localName === "ha-button") {
    // HA exposes an accessible label prop, but its native control needs the description.
    await customElements.whenDefined("ha-button");
    await button.updateComplete;
    control = button.shadowRoot?.querySelector('button[part~="base"]');
  }
  if (value) control?.setAttribute("aria-description", value);
  else control?.removeAttribute("aria-description");
}

export const vDescribe: ObjectDirective<HTMLElement, string> = {
  mounted: (button, { value }) => void describe(button, value),
  updated: (button, { value, oldValue }) => {
    if (value !== oldValue) void describe(button, value);
  },
};
