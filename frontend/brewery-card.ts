import { createApp, h, shallowRef, type App } from "vue";
import Card from "./brewery-card.vue";
import { createCardNavigation } from "./card-navigation";
import { connectNavigationHistory, type HistoryBinding } from "./navigation-history";
import { stylesheetUrl } from "./stylesheet-url";

import type { HomeAssistant } from "./websocket/home-assistant";

declare global {
  interface Window {
    customCards?: { type: string; name?: string; description?: string }[];
  }
}

const cardType = "brewery-card";
let stylesheetRequest: Promise<CSSStyleSheet | undefined> | undefined;

function loadStylesheet() {
  return (stylesheetRequest ??= fetch(stylesheetUrl(import.meta.url))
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
  #navigation = createCardNavigation();
  #currentBrew: boolean;
  #historyEnabled = false;
  #historyBinding?: HistoryBinding;
  #history?: ReturnType<typeof connectNavigationHistory>;

  #syncHistory() {
    if (this.#historyEnabled && this.#app) {
      this.#historyBinding ??= { owner: crypto.getRandomValues(new Uint32Array(4)).join("-") };
      this.#history ??= connectNavigationHistory(
        this.ownerDocument,
        this.#navigation,
        this.#historyBinding,
      );
    } else {
      this.#history?.disconnect();
      this.#history = undefined;
    }
  }

  #back = () => {
    if (this.#history) this.#history.back();
    else this.#navigation.back();
  };

  constructor(currentBrew = false) {
    super();
    this.#currentBrew = currentBrew;
    this.#root.append(this.#mount);
  }

  set hass(hass: HomeAssistant) {
    this.#hass.value = hass;
  }

  setConfig(config?: { navigation_history?: boolean }) {
    this.#historyEnabled = config?.navigation_history === true;
    this.#syncHistory();
  }

  getCardSize() {
    return 2;
  }

  connectedCallback() {
    if (this.#app) return;
    void loadStylesheet().then((sheet) => {
      if (sheet && !this.#root.adoptedStyleSheets.includes(sheet)) {
        this.#root.adoptedStyleSheets.push(sheet);
      }
    });
    this.#app = createApp({
      render: () =>
        h(Card, {
          hass: this.#hass.value,
          navigation: this.#navigation,
          back: this.#back,
          currentBrew: this.#currentBrew,
        }),
    });
    this.#app.mount(this.#mount);
    this.#syncHistory();
  }

  disconnectedCallback() {
    this.#app?.unmount();
    this.#app = undefined;
    this.#syncHistory();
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

class CurrentBrewCard extends BreweryCard {
  constructor() {
    super(true);
  }
}

const currentBrewType = "brewery-current-brew-card";
if (!customElements.get(currentBrewType)) {
  customElements.define(currentBrewType, CurrentBrewCard);
}
if (!customCards.some((card) => card.type === currentBrewType)) {
  customCards.push({
    type: currentBrewType,
    name: "Brewery — Current brew",
    description: "Open an active brew and its report.",
  });
}

export { default as ReportChart } from "./charts/report-chart.vue";
