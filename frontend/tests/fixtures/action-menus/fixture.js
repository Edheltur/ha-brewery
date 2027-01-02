import "./modules.js";
import { load } from "./runtime.js";
import * as cardModule from "./card/brewery-card.js";
import { navigationSeed } from "./gallery/scenes.js";
import { setupScene } from "./gallery/setup.js";
import { connection } from "./connection.js";
import {
  params,
  scene,
  galleryProfile,
  language,
  buttonStyles,
  batchShopping,
  numericEditors,
  brew,
  batchStatus,
  date,
  regionalClock,
  timeZone,
  primingVisual,
  hopReport,
  brewHopRefinement,
  blockerScenario,
  waterPlanning,
} from "./data/scenario.js";
import { recipeHandlers, refuseRecipeRefresh } from "./data/recipes.js";
import {
  hopHandlers,
  hopRange,
  assignedRange,
  startHop,
  installPassportControls,
  subscribePassports,
} from "./data/hops.js";
import {
  carbonationHandlers,
  carbonationActions,
  carbonationControls,
  carbonationAckCount,
} from "./data/carbonation.js";
import { shoppingHandlers, shoppingControls } from "./data/shopping.js";
import { fermentationHandlers, fermentationMetricStates } from "./data/fermentation.js";
import { waterHandlers, installCoolingControls } from "./data/water.js";
import { brewHandlers, subscribeBrew, brewControls, setHopForecasts } from "./data/brew.js";
import {
  planningHandlers,
  setBatchReadFailure,
  setStartProjection,
  installExtractControls,
} from "./data/planning.js";
if (params.has("hopPassport")) {
  // The standalone fixture does not start HA's application language loader.
  // Initialize the pinned HA Intl polyfills and load its real locale data.
  await load(29585);
  await load(73480).K(language);
}
document.documentElement.lang = language;
document.documentElement.style.fontSize = params.has("nativeControlFont")
  ? "20px"
  : params.has("large")
    ? "200%"
    : "";
document.body.classList.toggle("dark", params.has("dark"));
const standaloneTheme = Boolean(scene) || params.has("standaloneTheme");
if (standaloneTheme) {
  const theme = params.has("dark") ? "dark" : "light";
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = `./ha-theme-${theme}.css`;
  await new Promise((resolve, reject) => {
    link.onload = resolve;
    link.onerror = () => reject(Error(`Could not load the HA ${theme} theme`));
    document.head.append(link);
  });
  document.documentElement.classList.add(`standalone-theme-${theme}`);
  document.body.classList.add("standalone-theme");
}
if (galleryProfile?.size === "28") {
  document.documentElement.style.fontSize = "28px";
  document.documentElement.style.setProperty("--ha-font-size-scale", "2");
}
// The standalone fixture has no HA theme provider. Supply the missing theme
// inputs for both builds, without styling the controls or their shadow roots.
if (!standaloneTheme && (params.has("operationRows") || params.has("technologyInline"))) {
  document.body.style.cssText += `
    --wa-border-style: solid;
    --wa-focus-ring: 2px solid var(--primary-color);
    --wa-focus-ring-offset: 2px;
    --wa-color-brand-on-loud: white;
    --ha-border-width-md: 2px;
    --ha-color-border-neutral-normal: var(--secondary-text-color);
    --ha-color-border-neutral-loud: var(--primary-text-color);
    --ha-color-fill-primary-loud-resting: var(--primary-color);
    --primary-color: #038aca;
    --secondary-background-color: ${params.has("dark") ? "#303030" : "#efefef"};
  `;
}
if (!standaloneTheme && params.has("technologyInline")) {
  document.body.style.cssText += `
    color: var(--primary-text-color);
    --ha-color-fill-primary-normal-resting: var(--primary-color);
    --ha-color-border-primary-loud: var(--primary-color);
    --ha-color-on-primary-normal: white;
    --ha-color-on-neutral-normal: var(--primary-text-color);
    --ha-color-fill-disabled-quiet-resting: var(--secondary-background-color);
  `;
}
if (numericEditors) {
  await Promise.all(
    ["ha-input", "ha-checkbox", "ha-expansion-panel", "ha-tab-group"].map((tag) =>
      customElements.whenDefined(tag),
    ),
  );
}
if (primingVisual) {
  const cold = params.has("coldCarbonation");
  document.body.style.color = "var(--primary-text-color)";
  const { load } = await import("./runtime.js");
  const context = load(97403);
  const values = new Map([
    [
      context.D5,
      {
        localize: (key) => key,
        language,
        translationMetadata: { translations: {} },
        loadBackendTranslation: async () => {},
      },
    ],
    [context.iN, {}],
    [context.Hd, { entities: {}, devices: {}, areas: {}, floors: {} }],
    [context.WF, { userData: {}, auth: {} }],
  ]);
  document.addEventListener("context-request", (event) => {
    if (values.has(event.context)) event.callback(values.get(event.context));
  });
  load(7108);
  if (!cold) load(41420);
  if (!cold) {
    window.registerPrimingControls = async () => {
      for (const id of [15785, 66640, 59810, 29470]) load(id);
    };
  }
}
if (params.has("hopPassport")) {
  const { load } = await import("./runtime.js");
  const { D5: i18nContext } = load(97403);
  // The standalone fixture has no HA shell to provide the country picker's locale.
  document.addEventListener("context-request", (event) => {
    if (event.context === i18nContext && event.composedPath()[0]?.localName === "ha-country-picker")
      event.callback({ locale: { language }, localize: () => undefined });
  });
}
let failBrewSubscription = false;
window.fixture = {
  ...brewControls,
  ...shoppingControls,
  ...carbonationControls,
  refuseRecipeRefresh,
  setStartProjection,
  setHopForecasts(forecasts, number_format) {
    setHopForecasts(forecasts);
    el.hass = { ...client, locale: { number_format } };
  },
  setHopLanguage(language) {
    el.hass = { ...client, language };
  },
  hopConnection(connected) {
    connection.connected = connected;
    connection.dispatchEvent(new Event(connected ? "ready" : "disconnected"));
  },
  get carbonationAckCount() {
    return carbonationAckCount;
  },
  switchCarbonationUser(id) {
    this.updateCarbonationPortion("Portion B under second user");
    el.hass = { ...client, user: { id, is_admin: true } };
  },
  disconnect() {
    connection.connected = false;
    connection.dispatchEvent(new Event("disconnected"));
  },
  reconnect({ fail = false } = {}) {
    setBatchReadFailure(fail && batchStatus === "planned");
    failBrewSubscription = fail && brew;
    connection.connected = false;
    connection.dispatchEvent(new Event("disconnected"));
    connection.connected = true;
    connection.dispatchEvent(new Event("ready"));
  },
  setAdmin(is_admin) {
    el.hass = { ...client, user: { is_admin } };
  },
  setBrewViewer(viewer) {
    el.hass = { ...client, user: viewer ? undefined : client.user };
  },
};

installCoolingControls();
installPassportControls();
let waterMessageId = 0;
const calls = [];
window.calls = calls;

connection.subscribeMessage = async (cb, msg) => {
  if (msg.type === "brewery/hop_packages/subscribe") {
    calls.push(msg);
    return subscribePassports(cb);
  }
  if (msg.type === "brewery/brews/subscribe") {
    if (blockerScenario || params.has("visualEvidence")) calls.push(msg);
    if (failBrewSubscription) {
      failBrewSubscription = false;
      throw { code: "unauthorized" };
    }

    subscribeBrew(cb, msg.batch_id);
    return async () => {};
  }
  if (msg.type === "brewery/brews/subscribe_active" && params.has("brewHeaderList")) {
    cb({
      brews: [
        {
          batch_id: "batch-1",
          recipe_id: "stout",
          recipe_name: params.get("brewHeaderList"),
          started_at: date,
        },
        { batch_id: "batch-2", recipe_id: "stout", recipe_name: "Other stout", started_at: date },
      ],
    });
    return async () => {};
  }
  // These fixture projections are static and deliberately emit no subscription events.
  if (
    msg.type === "brewery/catalog/subscribe" ||
    msg.type === "brewery/brews/subscribe_active" ||
    msg.type === "config_entries/subscribe" ||
    msg.type === "config_entries/flow/subscribe"
  ) {
    return async () => {};
  }
  throw Error(`Unsupported fixture subscription: ${msg.type}`);
};
const handlers = {
  ...recipeHandlers,
  ...planningHandlers,
  ...hopHandlers,
  ...waterHandlers,
  ...shoppingHandlers,
  ...fermentationHandlers,
  ...carbonationHandlers,
  ...brewHandlers,
};
let heldPreviewRecipe;
const callWS = async (msg) => {
  if (waterPlanning) msg.id = ++waterMessageId;
  calls.push(msg);

  if (
    params.has("previewPocLateRecipe") &&
    msg.type === "brewery/recipes/get" &&
    !heldPreviewRecipe
  ) {
    const current = handlers[msg.type](msg);
    return new Promise((resolve) => {
      heldPreviewRecipe = window.fixture.releasePreviewRecipe = () =>
        resolve({
          ...current,
          recipe: {
            ...current.recipe,
            beerjson: { ...current.recipe.beerjson, name: "Stale recipe" },
          },
        });
    });
  }
  if (params.has("previewPocRejectRecipe") && msg.type === "brewery/recipes/get") {
    throw { code: "unauthorized" };
  }
  if (msg.type === "brewery/recipes/get" && msg.recipe_id === "preview-poc-missing") {
    throw { code: "recipe_not_found" };
  }
  if (!Object.hasOwn(handlers, msg.type)) throw Error(msg.type);
  return handlers[msg.type](msg);
};
if (startHop !== null) window.fixture.request = callWS;
const cardType =
  scene?.card ??
  (params.has("managePassports")
    ? "brewery-hop-packages-card"
    : params.has("brewHeaderList")
      ? "brewery-current-brew-card"
      : "brewery-card");
const initialRecipe = params.get("pocRecipe");
const initialSession = params.get("initialCarbonation");
const initialOverview = params.has("initialCarbonationOverview");
const initialEntries =
  initialSession !== null
    ? [
        { key: 0, screen: { name: "catalog" } },
        {
          key: 1,
          screen: { name: "planning", recipeId: "stout", batchId: "batch-1" },
          context: { tab: initialOverview ? "overview" : "carbonation" },
        },
        {
          key: 2,
          screen: {
            name: "planning",
            recipeId: "stout",
            batchId: "batch-1",
            planningKey: 1,
            carbonation: { sessionId: initialSession },
          },
        },
      ]
    : initialRecipe !== null
      ? [
          { key: 0, screen: { name: "catalog" } },
          { key: 1, screen: { name: "recipe", id: initialRecipe } },
        ]
      : undefined;
const el = scene
  ? cardModule.createBreweryCard(document, cardType, navigationSeed(scene))
  : initialEntries
    ? cardModule.createBreweryCard(document, cardType, {
        entries: initialEntries,
        cursor: params.has("initialCarbonationParent") ? 1 : initialEntries.length - 1,
        nextKey: initialEntries.length,
      })
    : document.createElement(cardType);
const setupWithoutHistory = scene?.setup === "new-session";
el.setConfig(
  setupWithoutHistory || params.has("carbonationHistoryOff") ? { navigation_history: false } : {},
);
if (assignedRange) el.layout = "masonry";
else if (!params.has("ordinaryCard")) el.layout = "panel";
if (blockerScenario || (brewHopRefinement && params.has("large"))) {
  el.style.fontSize = "28px";
  el.style.setProperty("--ha-font-size-m", "28px");
}
if (buttonStyles) {
  // Load the focus declarations verbatim from the pinned HA frontend bundle.
  const sheet = new CSSStyleSheet();
  const response = await fetch("./ha-focus.css");
  if (!response.ok) throw Error(`Failed to load ha-focus.css: HTTP ${response.status}`);
  sheet.replaceSync(await response.text());
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
}
if (numericEditors || buttonStyles) {
  const size = params.get("size");
  el.style.fontSize = `${size}px`;
  el.style.setProperty("--ha-font-size-m", `${size}px`);
  el.style.setProperty("--disabled-text-color", params.has("dark") ? "#999" : "#767676");
}
el.preview = false;
const client = {
  callWS,
  connection,
  language,
  ...(fermentationMetricStates && { states: fermentationMetricStates }),
  ...(params.has("carbonationMetrics") && {
    states: {
      "sensor.north_cellar_conditioning_station_beer_temperature": {
        state: "18.75",
        last_updated: "2026-10-25T01:20:00Z",
        attributes: {
          unit_of_measurement: "°C",
          friendly_name: "NorthCellarConditioningStationPrecisionBeerTemperatureProbe",
        },
      },
    },
  }),
  ...(batchShopping && { states: { "todo.groceries": { state: "0" } } }),
  user:
    scene?.id === "read-only"
      ? undefined
      : {
          ...((waterPlanning ||
            carbonationActions ||
            batchShopping ||
            params.has("batchNavigation") ||
            initialEntries ||
            scene) && {
            id: scene ? "gallery-user" : "fixture-user",
          }),
          is_admin: !hopReport && !params.has("viewer"),
        },
  config: { time_zone: timeZone },
  themes: { darkMode: params.has("dark") },
};
el.hass = client;
if (params.has("carbonationMetrics")) {
  window.fixture.publishBeerTemperature = (entity, value, at) => {
    client.states[entity] = {
      ...client.states["sensor.north_cellar_conditioning_station_beer_temperature"],
      state: value,
      last_updated: at,
    };
    el.hass = { ...client, states: { ...client.states } };
  };
}
if (params.has("coldPassport")) {
  window.fixture.setPassportLanguage = (language) => {
    el.hass = { ...client, language };
  };
}
if (regionalClock) {
  window.fixture.setHopClock = (time_format) => {
    el.hass = {
      ...client,
      config: { time_zone: "UTC" },
      locale: { number_format: "language", time_format },
    };
  };
}
if (hopRange) {
  window.fixture.updateHopHass = (state) => {
    el.hass = { ...client, states: { "sensor.unrelated": { state: String(state) } } };
  };
}

installExtractControls(client);
window.fixture.environment = () => ({
  language: client.language,
  dark: client.themes.darkMode,
  zone: client.config.time_zone,
});
if (params.has("holdInitialCarbonation")) carbonationControls.holdNextCarbonationRead();
const main = document.querySelector("main");
main.append(el);
if (params.has("secondInitialCard")) {
  const second = cardModule.createBreweryCard(document, "brewery-card", {
    entries: [
      { key: 0, screen: { name: "catalog" } },
      { key: 1, screen: { name: "recipe", id: "stout" } },
    ],
    cursor: 1,
    nextKey: 2,
  });
  second.setConfig({});
  second.layout = "panel";
  second.preview = false;
  second.hass = client;
  main.append(second);
}
el.addEventListener("show-dialog", async ({ detail }) => {
  await detail.dialogImport();
  const dialog = document.createElement(detail.dialogTag);
  dialog.params = detail.dialogParams;
  if (
    (params.has("passportDeletion") || params.has("carbonationNavigation")) &&
    detail.dialogTag === "brewery-delete-dialog"
  ) {
    const previous = history.state;
    const back = () => {
      if (history.state?.dialog !== detail.dialogTag) dialog.closeDialog();
    };
    history.pushState({ ...previous, dialog: detail.dialogTag }, "");
    window.addEventListener("popstate", back);
    dialog.addEventListener(
      "dialog-closed",
      () => {
        window.removeEventListener("popstate", back);
        if (history.state?.dialog === detail.dialogTag) history.back();
      },
      { once: true },
    );
  }
  document.body.append(dialog);
  if (carbonationActions && detail.dialogTag === "brewery-delete-dialog") {
    dialog.shadowRoot.querySelector("ha-dialog").addEventListener(
      "after-show",
      () => {
        dialog.setAttribute("data-after-show", "");
      },
      { once: true },
    );
  }
});

if (scene) {
  await setupScene(el, scene.setup);
  if (setupWithoutHistory) el.setConfig({});
  document.documentElement.dataset.scene = scene.id;
}
