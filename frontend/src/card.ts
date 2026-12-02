import { createApp, h, shallowRef, type App } from "vue";
import Card from "./BreweryCard.vue";
import styles from "./card.css?inline";

export interface HomeAssistant {
  language: string;
  callWS<T>(message: { type: string }): Promise<T>;
}

class BreweryCard extends HTMLElement {
  #mount = document.createElement("div");
  #app?: App;
  #hass = shallowRef<HomeAssistant>();

  constructor() {
    super();
    const style = document.createElement("style");
    style.textContent = styles;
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
