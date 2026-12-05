import { createApp, h, shallowRef, type App } from "vue";
import Card from "./brewery-card.vue";

export interface HomeAssistant {
  language: string;
  states?: Readonly<Record<string, { state: string }>>;
  user?: { is_admin: boolean };
  locale?: { number_format: string };
  callWS<T>(message: { type: string; [key: string]: unknown }): Promise<T>;
  loadBackendTranslation?(
    category: "exceptions",
    integrations: string[],
  ): Promise<(key: string, values?: Record<string, string>) => string | undefined>;
}

declare global {
  interface Window {
    customCards?: { type: string; name?: string; description?: string }[];
  }
}

const cardType = "brewery-card";
const stylesheet = "brewery-card.css";
let stylesheetRequest: Promise<CSSStyleSheet | undefined> | undefined;

function loadStylesheet() {
  return (stylesheetRequest ??= fetch(new URL(stylesheet, import.meta.url))
    .then(async (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(await response.text());
      return sheet;
    })
    .catch((error: unknown) => {
      stylesheetRequest = undefined;
      console.warn("Could not load brewery card styles", error);
      return undefined;
    }));
}

class BreweryCard extends HTMLElement {
  #root = this.attachShadow({ mode: "open" });
  #mount = document.createElement("div");
  #app?: App;
  #hass = shallowRef<HomeAssistant>();

  constructor() {
    super();
    this.#root.append(this.#mount);
  }

  set hass(hass: HomeAssistant) {
    this.#hass.value = hass;
  }

  setConfig() {
    // The card has no configurable options.
  }

  getCardSize() {
    return 2;
  }

  connectedCallback() {
    void loadStylesheet().then((sheet) => {
      if (sheet && !this.#root.adoptedStyleSheets.includes(sheet)) {
        this.#root.adoptedStyleSheets.push(sheet);
      }
    });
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

if (!customElements.get(cardType)) {
  customElements.define(cardType, BreweryCard);
}

const customCards = (window.customCards ??= []);
if (!customCards.some((card) => card.type === cardType)) {
  customCards.push({
    type: cardType,
    name: "Brewery",
    description: "Browse and import BeerJSON recipes.",
  });
}
