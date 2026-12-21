// Reflect the controlled selection and emit a tab change for tests without HA.
export function registerStubHaTabs() {
  customElements.define(
    "ha-tab-group",
    class extends HTMLElement {
      #active = "";

      set active(name: string) {
        this.#active = name;
        queueMicrotask(() => {
          for (const tab of this.querySelectorAll("ha-tab-group-tab")) {
            tab.setAttribute("aria-selected", String(tab.getAttribute("panel") === this.#active));
          }
        });
      }
    },
  );
  customElements.define(
    "ha-tab-group-tab",
    class extends HTMLElement {
      connectedCallback() {
        this.setAttribute("role", "tab");
        this.tabIndex = 0;
      }

      override click() {
        this.closest("ha-tab-group")?.dispatchEvent(
          new CustomEvent("wa-tab-show", { detail: { name: this.getAttribute("panel") } }),
        );
      }
    },
  );
}
