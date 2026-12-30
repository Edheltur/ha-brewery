import { afterAll, afterEach, beforeAll, beforeEach, onTestFinished, vi } from "vitest";
import "../../brewery-card";
import type { HomeAssistant } from "../../websocket/home-assistant";
import { registerStubHaTabs } from "./ha-tabs";

export type CardElement = HTMLElement & {
  hass: HomeAssistant;
  layout?: string;
  preview: boolean;
  setConfig(config: { navigation_history?: boolean; navigation_session_key?: string }): void;
};

export class ExpansionPanel extends HTMLElement {
  header = "";
  expanded = false;
  noCollapse = false;
  secondary = "";

  connectedCallback() {
    if (this.shadowRoot) return;
    const root = this.attachShadow({ mode: "open" });
    const summary = document.createElement("button");
    summary.setAttribute("part", "summary");
    summary.addEventListener("click", () => {
      this.expanded = !this.expanded;
    });
    root.append(summary, document.createElement("slot"));
  }
}

let renderNativeTransitionButton = false;

export function useNativeTransitionButton() {
  renderNativeTransitionButton = true;
  onTestFinished(() => {
    renderNativeTransitionButton = false;
  });
}

export class HaButton extends HTMLElement {
  disabled = false;

  connectedCallback() {
    if (!renderNativeTransitionButton || !this.closest(".transition") || this.shadowRoot) return;
    const control = document.createElement("button");
    control.setAttribute("part", "base");
    control.append(document.createElement("slot"));
    this.attachShadow({ mode: "open" }).append(control);
  }

  override focus(options?: FocusOptions) {
    if (!this.hasAttribute("tabindex")) this.tabIndex = 0;
    super.focus(options);
  }
}

export class HaCheckbox extends HTMLElement {
  checked = false;
  value = "";
  disabled = false;

  override click() {
    if (this.disabled) return;
    this.checked = !this.checked;
    this.dispatchEvent(new Event("change", { bubbles: true }));
  }
}

const cards = new Set<CardElement>();

export function createBreweryCard(
  tag: "brewery-card" | "brewery-current-brew-card" | "brewery-hop-packages-card" = "brewery-card",
) {
  const card = document.createElement(tag) as CardElement;
  cards.add(card);
  return card;
}

export function installBreweryCardFixture() {
  const fetchStylesheet = vi.fn(async () => new Response("section { padding: 16px; }"));
  beforeAll(() => {
    vi.stubGlobal("fetch", fetchStylesheet);
    if (!customElements.get("ha-button")) customElements.define("ha-button", HaButton);
    customElements.define("ha-checkbox", HaCheckbox);
    customElements.define("ha-icon-button", class extends HaButton {});
    customElements.define("ha-dropdown-item", class extends HaButton {});
    customElements.define("ha-dialog-footer", class extends HTMLElement {});
    customElements.define(
      "ha-dialog",
      class extends HTMLElement {
        #open = false;
        get open() {
          return this.#open;
        }
        set open(value: boolean) {
          this.#open = value;
          if (!value) queueMicrotask(() => this.dispatchEvent(new Event("closed")));
        }
      },
    );
    customElements.define("ha-expansion-panel", ExpansionPanel);
    customElements.define(
      "ha-radio-group",
      class extends HTMLElement {
        value = "";
      },
    );
    customElements.define("ha-radio-option", class extends HTMLElement {});
    registerStubHaTabs();

    for (const tag of [
      "ha-alert",
      "ha-spinner",
      "ha-dropdown",
      "ha-list-base",
      "ha-list-item-base",
      "ha-list-item-button",
      "ha-selector",
      "ha-selector-select",
      "ha-selector-boolean",
      "ha-selector-text",
    ]) {
      customElements.define(tag, class extends HTMLElement {});
    }
  });
  // Capture storage before individual scenarios can make the window getter throw.
  const snapshot = new Map<string, string>();
  let storage: Storage;
  beforeEach(() => {
    storage = window.sessionStorage;
    for (const key of Object.keys(storage)) snapshot.set(key, storage.getItem(key)!);
  });
  afterAll(() => vi.unstubAllGlobals());
  afterEach(() => {
    document.body.replaceChildren();
    for (const card of cards) {
      // End the retained context before the next test resets its mocks and DOM.
      card.hass = {
        language: "en",
        user: { id: "disposed-test-context", is_admin: false },
      } as HomeAssistant;
    }
    cards.clear();

    // Disposing retained navigation can still write to storage.
    for (const key of Object.keys(storage)) {
      if (!snapshot.has(key)) storage.removeItem(key);
    }
    for (const [key, value] of snapshot) {
      if (storage.getItem(key) !== value) storage.setItem(key, value);
    }
    snapshot.clear();
  });
  return { fetchStylesheet };
}
