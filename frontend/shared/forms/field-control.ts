import type { ObjectDirective } from "vue";

const controlSelector =
  'input:not([type="hidden"]), select, textarea, button, [role="combobox"][tabindex], [role="radio"][tabindex]';

export async function formControl(host: HTMLElement): Promise<HTMLElement | undefined> {
  if (host.matches("[hidden], [inert], :disabled, [aria-disabled=true]")) return;
  if (
    host.matches(controlSelector) &&
    (host.checkVisibility?.({ checkVisibilityCSS: true }) ?? true)
  )
    return host;

  // HA selectors and inputs render the interactive node inside nested Lit roots.
  const update = (host as HTMLElement & { updateComplete?: Promise<unknown> }).updateComplete;
  if (update) await update;
  for (const root of [host, host.shadowRoot]) {
    if (!root) continue;
    for (const child of root.children) {
      if (!(child instanceof HTMLElement)) continue;
      const control = await formControl(child);
      if (control) return control;
    }
  }
}

async function describeSelector(host: HTMLElement, error: string | undefined) {
  const control = await formControl(host);
  if (!control?.isConnected || host.dataset.error !== error) return;
  host.toggleAttribute("data-radio-error", Boolean(error) && control.matches('[role="radio"]'));
  if (error) {
    control.setAttribute("aria-invalid", "true");
    control.setAttribute("aria-description", error);
  } else {
    control.removeAttribute("aria-invalid");
    control.removeAttribute("aria-description");
  }
}

export const vSelectorError: ObjectDirective<HTMLElement, string | undefined> = {
  mounted: (host, { value }) => {
    if (value) void describeSelector(host, value);
  },
  updated: (host, { value, oldValue }) => {
    if (value !== oldValue) void describeSelector(host, value);
  },
};
