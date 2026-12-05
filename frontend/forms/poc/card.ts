import { createApp, h, shallowRef, type App } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import Poc from "./poc.vue";
const stylesheet = "brewery-form-poc.css";
const styles = fetch(new URL(stylesheet, import.meta.url)).then(async (response) => {
  if (!response.ok) throw new Error(`Could not load form PoC styles (HTTP ${response.status})`);
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(await response.text());
  return sheet;
});

class BreweryFormPocCard extends HTMLElement {
  #hass = shallowRef<HomeAssistant>();
  #app?: App;
  #root = this.attachShadow({ mode: "open" });

  setConfig() {}

  set hass(value: HomeAssistant) {
    this.#hass.value = value;
  }

  connectedCallback() {
    void styles.then((sheet) => (this.#root.adoptedStyleSheets = [sheet]));
    const mount = document.createElement("div");
    this.#root.replaceChildren(mount);
    this.#app = createApp({
      render: () => (this.#hass.value ? h(Poc, { hass: this.#hass.value }) : null),
    });
    this.#app.mount(mount);
  }

  disconnectedCallback() {
    this.#app?.unmount();
  }
}

customElements.define("brewery-form-poc", BreweryFormPocCard);
