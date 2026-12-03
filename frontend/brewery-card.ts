import { createApp, h, shallowRef, type App } from "vue";
import Card from "./brewery-card.vue";

export interface HomeAssistant {
  language: string;
  callWS<T>(message: { type: string }): Promise<T>;
}

const stylesheet = "brewery-card.css";

class BreweryCard extends HTMLElement {
  #mount = document.createElement("div");
  #app?: App;
  #hass = shallowRef<HomeAssistant>();

  constructor() {
    super();
    const style = document.createElement("link");
    style.rel = "stylesheet";
    style.href = new URL(stylesheet, import.meta.url).href;
    this.attachShadow({ mode: "open" }).append(style, this.#mount);
  }

  set hass(hass: HomeAssistant) {
    this.#hass.value = hass;
  }

  setConfig() {
    // The sample card has no configurable options.
  }

  getCardSize() {
    return 2;
  }

  connectedCallback() {
    this.#app = createApp({
      render: () => h(Card, { hass: this.#hass.value }),
    });
    this.#app.mount(this.#mount);
  }

  disconnectedCallback() {
    this.#app?.unmount();
    this.#app = undefined;
  }
}

if (!customElements.get("brewery-card")) {
  customElements.define("brewery-card", BreweryCard);
}
