import "./shared/ha/ha-button.css";
import { createApp, h, shallowRef, type App } from "vue";
import Card from "./app/brewery-card.vue";
import { createCardNavigation } from "./app/navigation/card-navigation";
import { connectNavigationHistory, type HistoryBinding } from "./app/navigation/navigation-history";
import {
  openNavigationSession,
  restoredNavigation,
  sessionKey,
} from "./app/navigation/navigation-session";
import { sameLovelaceView } from "./app/navigation/lovelace-view";
import { watchFrontendUpdate } from "./app/frontend-update";
import { stylesheetUrl } from "./app/stylesheet-url";

import type { HomeAssistant } from "./websocket/home-assistant";

declare global {
  interface Window {
    customCards?: { type: string; name?: string; description?: string }[];
  }
}

const retentionMs = 300_000;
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
  #active = shallowRef(false);
  #retained?: { deadline: number; timer: number; view: Window };
  #view?: Window;
  #presentation?: string;
  #panelScroll?: boolean;
  #mountedClient?: HomeAssistant;
  #connectionEpoch = 0;
  #hass = shallowRef<HomeAssistant>();
  #client?: HomeAssistant;
  #navigation = createCardNavigation();
  #currentBrew: boolean;
  #historyOption?: boolean;
  #sessionOption?: string;
  #configured = false;
  #layout?: string;
  #layoutKnown = false;
  #preview?: boolean;
  #context?: string;
  #session?: ReturnType<typeof openNavigationSession>;
  #unsubscribe?: () => void;
  #historyBinding?: HistoryBinding;
  #history?: ReturnType<typeof connectNavigationHistory>;
  #scheduled = false;
  #updatePath?: string;
  #updateWatch?: {
    connection: NonNullable<HomeAssistant["connection"]>;
    user?: string;
    stop: () => void;
  };

  #syncUpdateWatch = () => {
    const view = this.ownerDocument.defaultView;
    const path = this.#updatePath;
    const user = this.#client?.user?.id;
    const connection = this.#client?.connection;
    const isCurrent = () =>
      this.isConnected &&
      this.#preview === false &&
      view !== null &&
      path !== undefined &&
      sameLovelaceView(this, path, view.location.pathname) &&
      this.#client?.connection === connection &&
      this.#client?.user?.id === user;

    if (
      isCurrent() &&
      this.#updateWatch?.connection === connection &&
      this.#updateWatch?.user === user
    )
      return;
    this.#updateWatch?.stop();
    this.#updateWatch = undefined;
    if (view && connection && isCurrent()) {
      const stop = watchFrontendUpdate(view, connection, isCurrent);
      if (stop) this.#updateWatch = { connection, user, stop };
    }
  };

  #schedule = () => {
    if (this.#scheduled || !this.isConnected) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      if (this.isConnected) this.#syncContext();
    });
  };

  #stopHistory() {
    this.#history?.disconnect();
    this.#history = undefined;
  }

  #releaseSession() {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#session?.release();
    this.#session = undefined;
  }

  #disposeApp() {
    this.#cancelRetention();
    this.#active.value = false;
    this.#connectionEpoch++;
    this.#app?.unmount();
    this.#app = undefined;
    this.#mountedClient = undefined;
  }

  #expireApp() {
    if (this.#session && !this.#session.isLatest()) this.#context = undefined;
    this.#disposeApp();
    this.#releaseSession();
  }

  #cancelRetention() {
    const retained = this.#retained;
    this.#retained = undefined;
    if (retained) retained.view.clearTimeout(retained.timer);
  }

  #syncContext() {
    const view = this.ownerDocument.defaultView;
    const user = this.#client?.user?.id;
    const path = view?.location.pathname;
    const working = this.#preview !== true;
    const panel = this.#layout === "panel";
    const ready = this.#configured && this.#layoutKnown && this.#preview !== undefined;
    // HA sets these properties separately on the same element. Never let a provisional
    // catalog mount issue reads or overwrite a snapshot before its context is known.
    if (working && (!this.#client || (user && !ready))) return;

    const key =
      working && ready && user && path && (panel || this.#sessionOption)
        ? sessionKey(user, path, this.localName, this.#sessionOption)
        : undefined;
    const context = JSON.stringify([user, path, working, key, this.#sessionOption]);
    const presentation = JSON.stringify([
      this.#layout,
      this.#historyOption,
      this.#client?.user?.is_admin,
    ]);
    const resuming = this.#retained !== undefined;
    const differentContext =
      this.#context !== context ||
      (resuming && (this.#retained?.view !== view || this.#presentation !== presentation));
    const changed =
      differentContext || (resuming && this.#session !== undefined && !this.#session.resume());
    this.#cancelRetention();
    if (changed) {
      this.#disposeApp();
      this.#stopHistory();
      this.#releaseSession();
      this.#context = context;
      this.#session = view && key ? openNavigationSession(view, key) : undefined;
      this.#navigation = this.#session ? restoredNavigation(this.#session) : createCardNavigation();
      this.#historyBinding = this.#session?.restored?.history;
    } else if (!this.#app && view && key) {
      // Preserve the live navigation and in-flight operations on a same-element remount.
      this.#releaseSession();
      this.#session = openNavigationSession(view, key);
    }

    if (this.#app && this.#panelScroll !== panel) this.#disposeApp();
    this.#presentation = presentation;

    const historyEnabled = working && ready && (this.#historyOption ?? panel);
    if (historyEnabled) {
      this.#historyBinding ??= { owner: crypto.getRandomValues(new Uint32Array(4)).join("-") };
      this.#historyBinding.scope = JSON.stringify([
        user,
        path,
        this.localName,
        this.#sessionOption,
      ]);
      this.#history ??= connectNavigationHistory(
        this.ownerDocument,
        this.#navigation,
        this.#historyBinding,
      );
    } else {
      this.#stopHistory();
    }

    if (resuming && !changed && historyEnabled && !this.#history && this.#app) {
      this.#disposeApp();
      this.#releaseSession();
      this.#session = view && key ? openNavigationSession(view, key) : undefined;
      this.#navigation = this.#session ? restoredNavigation(this.#session) : createCardNavigation();
      this.#historyBinding = this.#session?.restored?.history;
    }

    if (this.#session && !this.#unsubscribe) {
      const session = this.#session;
      const navigation = this.#navigation;
      const save = () =>
        session.save(navigation, this.#historyBinding, this.#history?.checkpoint());
      // The History adapter updates its browser marker in the same store notification.
      const stopNavigation = navigation.state.listen(({ screen }, previous) => {
        const from = previous?.screen;
        if (from && from !== screen) {
          session.shopping.draft.value = undefined;
          if (from.name === "planning") session.drafts.save(from.recipeId, from.batchId);
        }
        queueMicrotask(save);
      });
      const stopWrites = navigation.writes.listen(save);
      this.#unsubscribe = () => {
        stopNavigation();
        stopWrites();
      };
      if (!changed) save();
    }

    this.#setAppClient();
    this.#navigation.resume();
    this.#active.value = true;
    this.#mount.hidden = false;
    this.#mount.inert = false;
    this.#mountApp();
  }

  #back = () => {
    if (!this.isConnected || this.#navigation.isPaused()) return;
    if (this.#history) this.#history.back();
    else this.#navigation.back();
  };

  constructor(currentBrew = false) {
    super();
    this.#currentBrew = currentBrew;
    this.#root.append(this.#mount);
  }

  #setAppClient() {
    const client = this.#client;
    if (client === this.#mountedClient && this.#app && this.#active.value) return;
    this.#mountedClient = client;
    const epoch = this.#connectionEpoch;
    const navigation = this.#navigation;
    const current = () =>
      this.isConnected &&
      this.#active.value &&
      epoch === this.#connectionEpoch &&
      this.#navigation === navigation &&
      this.#client?.user?.id === client?.user?.id &&
      this.#client?.user?.is_admin === client?.user?.is_admin &&
      this.#client?.connection === client?.connection;
    this.#hass.value = client && {
      ...client,
      callWS: (message) =>
        current()
          ? client.callWS(message)
          : Promise.reject(new Error("Card connection unavailable")),
      callApi:
        client.callApi &&
        ((method, path) =>
          current()
            ? client.callApi!(method, path)
            : Promise.reject(new Error("Card connection unavailable"))),
      loadBackendTranslation:
        client.loadBackendTranslation &&
        ((...args) =>
          current() ? client.loadBackendTranslation!(...args) : Promise.resolve(() => undefined)),
      localize: client.localize?.bind(client),
    };
  }

  set hass(hass: HomeAssistant | undefined) {
    const previous = this.#client ?? this.#mountedClient;
    const sameUser = hass?.user?.id === previous?.user?.id;
    this.#client = hass;
    this.#syncUpdateWatch();
    if (!this.isConnected) {
      if (hass && (!sameUser || hass.user?.is_admin !== previous?.user?.is_admin))
        this.#invalidateRetained();
    } else if ((!hass || sameUser) && this.#app && !this.#scheduled && this.#active.value) {
      this.#setAppClient();
      this.#presentation = JSON.stringify([
        this.#layout,
        this.#historyOption,
        hass?.user?.is_admin,
      ]);
    } else {
      this.#schedule();
    }
  }

  #invalidateRetained() {
    if (!this.#retained) return;
    this.#expireApp();
    this.#context = undefined;
  }

  set layout(layout: string | undefined) {
    if (this.#layout !== layout) this.#invalidateRetained();
    this.#layout = layout;
    this.#layoutKnown = true;
    this.#schedule();
  }

  set preview(preview: boolean) {
    if (this.#preview !== preview) this.#invalidateRetained();
    this.#preview = preview;
    this.#syncUpdateWatch();
    this.#schedule();
  }

  setConfig(config?: { navigation_history?: boolean; navigation_session_key?: string }) {
    const history =
      typeof config?.navigation_history === "boolean" ? config.navigation_history : undefined;
    const key = config?.navigation_session_key;
    const session = typeof key === "string" ? key.trim() || undefined : undefined;
    if (this.#historyOption !== history || this.#sessionOption !== session)
      this.#invalidateRetained();
    this.#configured = true;
    this.#historyOption = history;
    this.#sessionOption = session;
    if (this.isConnected && this.#app && !this.#client?.user?.id) this.#syncContext();
    else this.#schedule();
  }

  adoptedCallback() {
    this.#invalidateRetained();
    this.#context = undefined;
  }

  getCardSize() {
    return 2;
  }

  connectedCallback() {
    const view = this.ownerDocument.defaultView;
    this.#view = view ?? undefined;
    if (this.#retained && Date.now() >= this.#retained.deadline) this.#expireApp();
    this.#mount.hidden = Boolean(this.#retained && !this.#client && this.#preview !== true);
    this.#updatePath = view?.location.pathname;
    view?.addEventListener("location-changed", this.#syncUpdateWatch);
    this.#syncUpdateWatch();
    this.ownerDocument.defaultView?.addEventListener("location-changed", this.#schedule);
    this.#schedule();
    void loadStylesheet().then((sheet) => {
      if (sheet && !this.#root.adoptedStyleSheets.includes(sheet)) {
        this.#root.adoptedStyleSheets.push(sheet);
      }
    });
  }

  #mountApp() {
    if (this.#app) return;
    const view = this.ownerDocument.defaultView;
    const path = view?.location.pathname;
    const user = this.#client?.user?.id;
    const panel = this.#layout === "panel";
    this.#panelScroll = panel;
    const localScroll = !this.#preview && this.#layoutKnown && !panel;
    this.#mount.style.overflowY = localScroll ? "auto" : "";
    this.#mount.style.maxBlockSize = localScroll ? "calc(100dvh - var(--header-height, 56px))" : "";
    this.#mount.style.overscrollBehaviorY = localScroll ? "contain" : "";
    this.#mount.style.overflowAnchor = this.#preview ? "" : "none";
    this.#app = createApp({
      render: () =>
        h(Card, {
          client: this.#hass,
          attached: this.#active,
          navigation: this.#navigation,
          back: this.#back,
          currentBrew: this.#currentBrew,
          inView: () =>
            this.isConnected && view?.location.pathname === path && this.#client?.user?.id === user,
          scrollHost: this.#preview || (!panel && !localScroll) ? undefined : this.#mount,
          panelScroll: panel,
          planningDrafts: this.#session?.drafts,
          shoppingSession: this.#session?.shopping,
          startSession: this.#session?.start,
        }),
    });
    this.#app.mount(this.#mount);
  }

  disconnectedCallback() {
    const view = this.#view;
    this.#view = undefined;
    view?.removeEventListener("location-changed", this.#syncUpdateWatch);
    view?.removeEventListener("location-changed", this.#schedule);
    this.#updateWatch?.stop();
    this.#updateWatch = undefined;
    this.#mount.inert = true;
    this.#connectionEpoch++;
    this.#active.value = false;
    this.#navigation.pause();
    this.#session?.save(this.#navigation, this.#historyBinding, this.#history?.checkpoint());
    this.#stopHistory();
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#session?.pause();
    if (!view || !this.#app) {
      this.#disposeApp();
      this.#releaseSession();
      return;
    }
    if (this.#retained) return;
    const retained = {
      deadline: Date.now() + retentionMs,
      view,
      timer: view.setTimeout(() => {
        if (this.#retained !== retained) return;
        this.#expireApp();
      }, retentionMs),
    };
    this.#retained = retained;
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

export { default as ReportChart } from "./shared/charts/report-chart.vue";
