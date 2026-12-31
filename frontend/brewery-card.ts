import { fermentationReturn } from "./features/fermentation/fermentation-return";
import "./shared/ha/ha-button.css";
import { createApp, h, shallowRef, type App } from "vue";
import Card from "./app/brewery-card.vue";
import HopPackagesCardScreen from "./app/hop-packages-card.vue";
import { createCardNavigation } from "./app/navigation/card-navigation";
import { carbonationScreen } from "./app/navigation/card-navigation";
import { connectNavigationHistory, type HistoryBinding } from "./app/navigation/navigation-history";
import {
  initialNavigationStack,
  openNavigationSession,
  restoredNavigation,
  sessionKey,
} from "./app/navigation/navigation-session";
import { sameLovelaceView } from "./app/navigation/lovelace-view";
import { watchFrontendUpdate } from "./app/frontend-update";
import { stylesheetUrl } from "./app/stylesheet-url";

import type { PreparationSession } from "./features/planning/overview/preparation-draft";
import type { HopWriteRef } from "./features/planning/technology/hops/hop-write-receipt";
import type { HomeAssistant } from "./websocket/home-assistant";

declare global {
  interface Window {
    customCards?: { type: string; name?: string; description?: string }[];
  }
}

const retentionMs = 300_000;
const cardType = "brewery-card";
const currentBrewType = "brewery-current-brew-card";
const hopPackagesType = "brewery-hop-packages-card";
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

type CardContext = {
  document: Document;
  path?: string;
  key?: string;
  user?: string;
  admin?: boolean;
  type: string;
  layout?: string;
  layoutKnown: boolean;
  preview?: boolean;
  history?: boolean;
  historyReady: boolean;
  externalRoute?: boolean;
  sessionOption?: string;
};

type InitialStack = ReturnType<typeof initialNavigationStack>;
const initialStacks = new WeakMap<HTMLElement, InitialStack>();

const runtimes = new WeakMap<Document, Map<string, Set<CardRuntime>>>();

function registry(context: CardContext) {
  const { document, key } = context;
  if (!key) return;
  let cards = runtimes.get(document);
  if (!cards) runtimes.set(document, (cards = new Map()));
  let group = cards.get(key);
  if (!group) cards.set(key, (group = new Set()));
  return { cards, key, group };
}

function compatible(a: CardContext, b: CardContext) {
  return (
    a.document === b.document &&
    a.path === b.path &&
    a.key === b.key &&
    a.user === b.user &&
    a.admin === b.admin &&
    a.type === b.type &&
    a.layout === b.layout &&
    a.layoutKnown === b.layoutKnown &&
    a.preview === b.preview &&
    a.history === b.history &&
    a.historyReady === b.historyReady &&
    a.externalRoute === b.externalRoute &&
    a.sessionOption === b.sessionOption
  );
}

class CardRuntime {
  readonly mount: HTMLElement;
  context: CardContext;
  #host?: HTMLElement;
  #app?: App;
  #active = shallowRef(false);
  #retained?: { deadline: number; timer: number };
  #disposed = false;
  #client?: HomeAssistant;
  #connectionEpoch = 0;
  #hass = shallowRef<HomeAssistant>();
  #navigation;
  #session;
  #fallbackPreparation = shallowRef<PreparationSession>();
  #unsubscribe?: () => void;
  #historyBinding?: HistoryBinding;
  #history?: ReturnType<typeof connectNavigationHistory>;
  #registration;
  #conflict: boolean;
  #ambiguousNavigationIdentity = false;
  #updateWatch?: {
    connection: NonNullable<HomeAssistant["connection"]>;
    user?: string;
    stop: () => void;
  };

  constructor(
    context: CardContext,
    conflict: boolean,
    private readonly hopWrites: Map<string, HopWriteRef>,
    initialStack?: InitialStack,
  ) {
    this.context = context;
    this.mount = context.document.createElement("div");
    const view = context.document.defaultView;
    if (!conflict && view && context.key) {
      this.#session = openNavigationSession(view, context.key);
      this.#historyBinding = this.#session?.restored?.history;
    }
    this.#navigation = this.#session
      ? restoredNavigation(this.#session)
      : createCardNavigation(initialStack);
    this.#conflict = conflict;
    this.#registration = registry(context);
    this.#registration?.group.add(this);
    if (conflict && context.key && this.#registration) {
      for (const runtime of this.#registration.group) runtime.#ambiguousNavigationIdentity = true;
      for (const slot of ["intent", "claim"] as const) {
        if (fermentationReturn[slot]?.navigationIdentity === context.key)
          fermentationReturn[slot] = undefined;
      }
    }
  }

  expireIfDue() {
    if (this.#retained && Date.now() >= this.#retained.deadline) this.dispose();
  }

  matches(context: CardContext) {
    this.expireIfDue();
    return !this.#disposed && compatible(this.context, context);
  }

  retained() {
    return this.#retained !== undefined;
  }

  owns(host: HTMLElement) {
    return this.#host === host;
  }

  #inView = () => {
    const { document, path, user, admin } = this.context;
    return (
      this.#host?.isConnected === true &&
      this.#host.ownerDocument === document &&
      document.defaultView?.location.pathname === path &&
      this.#client?.user?.id === user &&
      this.#client?.user?.is_admin === admin
    );
  };

  #syncUpdateWatch = () => {
    const { document, path, user, preview } = this.context;
    const view = document.defaultView;
    const connection = this.#client?.connection;
    const isCurrent = () =>
      this.#host?.isConnected === true &&
      preview === false &&
      view !== null &&
      path !== undefined &&
      sameLovelaceView(this.#host, path, view.location.pathname) &&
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

  attach(host: HTMLElement, client: HomeAssistant | undefined, preparation: PreparationSession) {
    if (this.#disposed || this.#host) return false;
    if (this.#session && !this.#session.resume()) return false;
    this.#syncHistory();
    if (
      this.#retained &&
      !this.#history &&
      this.#historyEnabled() &&
      this.#historyBinding?.disconnected
    )
      return false;
    const resuming = this.retained();
    this.#cancelRetention();
    this.#host = host;
    this.#fallbackPreparation.value = preparation;
    host.shadowRoot!.append(this.mount);
    this.#listenToSession();
    this.updateClient(client);
    this.#navigation.resume();
    if (resuming) this.#saveSession();
    this.mount.hidden = false;
    this.mount.inert = false;
    this.#active.value = true;
    this.context.document.defaultView?.addEventListener("location-changed", this.#syncUpdateWatch);
    this.#mountApp();
    return true;
  }

  #historyEnabled() {
    const { history, layout, preview, historyReady } = this.context;
    return !this.#conflict && historyReady && preview === false && (history ?? layout === "panel");
  }

  #syncHistory() {
    if (!this.#historyEnabled()) {
      this.#history?.disconnect();
      this.#history = undefined;
      return;
    }
    const { document, user, path, type, sessionOption, externalRoute } = this.context;
    this.#historyBinding ??= { owner: crypto.getRandomValues(new Uint32Array(4)).join("-") };
    this.#historyBinding.scope = JSON.stringify(
      externalRoute
        ? [user, path, type, sessionOption, "explicit"]
        : [user, path, type, sessionOption],
    );
    this.#history ??= connectNavigationHistory(
      document,
      this.#navigation,
      this.#historyBinding,
      () => this.#saveSession(),
    );
  }

  reconfigure(
    context: CardContext,
    client: HomeAssistant | undefined,
    preparation: PreparationSession,
  ) {
    // HA can change permissions in place. Keep the screen so its permission
    // watchers can invalidate forms without restoring navigation from storage.
    if (
      !compatible(
        {
          ...this.context,
          admin: context.admin,
          history: context.history,
          historyReady: context.historyReady,
        },
        context,
      )
    )
      return false;
    this.context = context;
    this.#fallbackPreparation.value = preparation;
    this.#syncHistory();
    this.updateClient(client);
    return true;
  }

  #saveSession() {
    this.#session?.save(this.#navigation, this.#historyBinding, this.#history?.checkpoint());
  }

  #listenToSession() {
    const session = this.#session;
    if (!session) return;
    const navigation = this.#navigation;
    const epoch = this.#connectionEpoch;
    const save = () => {
      if (epoch === this.#connectionEpoch) this.#saveSession();
    };
    const stopNavigation = navigation.state.listen(({ screen, key }, previous) => {
      const from = previous?.screen;
      const nested = carbonationScreen(screen);
      const previousNested = from && carbonationScreen(from);
      const withinCarbonation =
        (nested || previousNested) &&
        (nested?.planningKey ?? key) === (previousNested?.planningKey ?? previous?.key) &&
        from?.name === screen.name;
      if (from && from !== screen && !withinCarbonation) {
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
  }

  #back = (key?: number) => {
    if (!this.#inView() || this.#navigation.isPaused()) return;
    if (this.#history) this.#history.back(key);
    else if (key !== undefined) this.#navigation.moveTo(key);
    else this.#navigation.back();
  };

  updateClient(client: HomeAssistant | undefined) {
    if (client === this.#client && this.#active.value) return;
    this.#client = client;
    this.#syncUpdateWatch();
    const epoch = this.#connectionEpoch;
    const connection = client?.connection;
    const user = client?.user?.id;
    const admin = client?.user?.is_admin;
    const current = () =>
      this.#host?.isConnected === true &&
      this.#active.value &&
      epoch === this.#connectionEpoch &&
      this.#client?.connection === connection &&
      this.#client?.user?.id === user &&
      this.#client?.user?.is_admin === admin;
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

  #mountApp() {
    if (this.#app) return;
    const { preview, layout, layoutKnown, type } = this.context;
    const panel = layout === "panel";
    const localScroll = !preview && layoutKnown && !panel;
    this.mount.style.overflowY = localScroll ? "auto" : "";
    this.mount.style.maxBlockSize = localScroll ? "calc(100dvh - var(--header-height, 56px))" : "";
    this.mount.style.overscrollBehaviorY = localScroll ? "contain" : "";
    this.mount.style.overflowAnchor = preview ? "" : "none";
    const passportWrite =
      type === hopPackagesType ? this.#session?.passportWrite(JSON.stringify([layout])) : undefined;
    this.#app = createApp({
      render: () =>
        type === hopPackagesType
          ? h(HopPackagesCardScreen, {
              client: this.#hass,
              attached: this.#active,
              navigation: this.#navigation,
              back: this.#back,
              inView: this.#inView,
              scrollHost: preview || (!panel && !localScroll) ? undefined : this.mount,
              panelScroll: panel && !preview,
              passportWrite,
              preview,
            })
          : h(Card, {
              navigationIdentity: this.#conflict ? undefined : this.context.key,
              ownsNavigationIdentity: () =>
                this.#inView() &&
                !this.#ambiguousNavigationIdentity &&
                this.#registration?.group.size === 1,
              client: this.#hass,
              attached: this.#active,
              navigation: this.#navigation,
              back: this.#back,
              currentBrew: type === currentBrewType,
              inView: this.#inView,
              scrollHost: preview || (!panel && !localScroll) ? undefined : this.mount,
              panelScroll: panel && !preview,
              planningDrafts: this.#session?.drafts,
              shoppingSession: this.#session?.shopping,
              preparationSession: this.#session?.preparation ?? this.#fallbackPreparation.value,
              startSession: this.#session?.start,
              hopWrites: this.hopWrites,
            }),
    });
    this.#app.mount(this.mount);
  }

  #pause() {
    this.#host = undefined;
    this.#client = undefined;
    this.context.document.defaultView?.removeEventListener(
      "location-changed",
      this.#syncUpdateWatch,
    );
    this.#updateWatch?.stop();
    this.#updateWatch = undefined;
    this.mount.hidden = true;
    this.mount.inert = true;
    this.#connectionEpoch++;
    this.#navigation.pause();
    this.#active.value = false;
    this.#saveSession();
    this.#history?.disconnect();
    this.#history = undefined;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#session?.pause();
  }

  detach(host: HTMLElement) {
    if (!this.owns(host)) return;
    this.#pause();
    const view = this.context.document.defaultView;
    if (!view) {
      this.dispose();
      return;
    }
    const retained = {
      deadline: Date.now() + retentionMs,
      timer: view.setTimeout(() => {
        if (this.#retained === retained) this.dispose();
      }, retentionMs),
    };
    this.#retained = retained;
  }

  #cancelRetention() {
    const retained = this.#retained;
    this.#retained = undefined;
    if (retained) this.context.document.defaultView?.clearTimeout(retained.timer);
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#host) this.#pause();
    this.#cancelRetention();
    this.#app?.unmount();
    this.#app = undefined;
    this.#hass.value = undefined;
    this.mount.remove();
    this.#session?.release();
    const registration = this.#registration;
    registration?.group.delete(this);
    if (registration?.group.size === 0) registration.cards.delete(registration.key);
  }
}

class BreweryCard extends HTMLElement {
  #root = this.attachShadow({ mode: "open" });
  #runtime?: CardRuntime;
  #client?: HomeAssistant;
  #configured = false;
  #layout?: string;
  #layoutKnown = false;
  #preview?: boolean;
  #history?: boolean;
  #sessionOption?: string;
  #scheduled = false;
  #view?: Window;
  // Retain only submitted receipts across a user-context remount on this card.
  #hopWrites = new Map<string, HopWriteRef>();
  // Memory-mode preparation belongs to this element, across its runtimes.
  #preparation: PreparationSession = {};
  #preparationScope?: Pick<CardContext, "document" | "path" | "user">;

  #preparationFor(context: CardContext) {
    const scope = this.#preparationScope;
    if (
      scope?.document !== context.document ||
      scope.path !== context.path ||
      scope.user !== context.user
    ) {
      this.#preparation = {};
      this.#preparationScope = context;
    }
    return this.#preparation;
  }

  #schedule = () => {
    if (this.#scheduled || !this.isConnected) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      if (this.isConnected) this.#sync();
    });
  };

  #context(): CardContext {
    const document = this.ownerDocument;
    const path = document.defaultView?.location.pathname;
    const user = this.#client?.user?.id;
    const externalRoute = initialStacks.has(this);
    const key =
      !externalRoute &&
      this.#preview === false &&
      this.#configured &&
      this.#layoutKnown &&
      typeof this.#client?.user?.is_admin === "boolean" &&
      user &&
      path &&
      (this.#layout === "panel" || this.#sessionOption)
        ? sessionKey(user, path, this.localName, this.#sessionOption)
        : undefined;
    return {
      document,
      path,
      user,
      key,
      admin: this.#client?.user?.is_admin,
      type: this.localName,
      layout: this.#layout,
      layoutKnown: this.#layoutKnown,
      preview: this.#preview,
      history: this.#history,
      historyReady: this.#configured && this.#layoutKnown && this.#preview !== undefined,
      externalRoute,
      sessionOption: this.#sessionOption,
    };
  }

  #sync(deferCollision = true) {
    const client = this.#client;
    const ready = this.#configured && this.#layoutKnown && this.#preview !== undefined;
    if (this.#preview !== true && (!client || (client.user?.id && !ready))) return;
    const context = this.#context();
    const preparation = this.#preparationFor(context);
    const previous = this.#runtime;
    if (previous?.owns(this) && previous.reconfigure(context, client, preparation)) return;
    if (previous?.owns(this)) previous.dispose();

    const group = context.key ? runtimes.get(context.document)?.get(context.key) : undefined;
    const local = previous?.mount.parentNode === this.#root ? previous : undefined;
    const candidate = local?.retained()
      ? local
      : group && group.size === 1
        ? group.values().next().value
        : undefined;
    if (candidate?.retained()) {
      if (candidate.matches(context) && candidate.attach(this, client, preparation)) {
        this.#runtime = candidate;
        return;
      }
      candidate.dispose();
    }
    if (deferCollision && group?.size === 1 && candidate && !candidate.retained()) {
      // Allow Lovelace's connect-before-disconnect order to settle before
      // classifying two connected hosts as a real key collision.
      queueMicrotask(() => {
        if (this.isConnected && !this.#runtime?.owns(this)) this.#sync(false);
      });
      return;
    }
    const runtime = new CardRuntime(
      context,
      Boolean(group && group.size),
      this.#hopWrites,
      initialStacks.get(this),
    );
    if (initialStacks.has(this)) initialStacks.set(this, undefined);
    this.#runtime = runtime;
    runtime.attach(this, client, preparation);
  }

  #invalidateRetained(resetPreparation = true) {
    if (resetPreparation) this.#preparationScope = undefined;
    // A previous shell can still hold a reference after a successful handoff.
    const runtime = this.#runtime;
    if (runtime?.retained() && runtime.mount.parentNode === this.#root) runtime.dispose();
  }

  set hass(client: HomeAssistant | undefined) {
    const previous = this.#client;
    this.#client = client;
    if (client && client.user?.id !== this.#preparationScope?.user)
      this.#preparationScope = undefined;
    if (!this.isConnected) {
      if (
        client &&
        (client.user?.id !== previous?.user?.id ||
          client.user?.is_admin !== previous?.user?.is_admin)
      )
        this.#invalidateRetained(false);
      return;
    }
    const runtime = this.#runtime;
    if (runtime?.owns(this) && !this.#scheduled) {
      if (!client) {
        runtime.updateClient(undefined);
        return;
      }
      const context = this.#context();
      if (runtime.reconfigure(context, client, this.#preparationFor(context))) return;
    }
    this.#schedule();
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
    this.#schedule();
  }

  setConfig(config?: { navigation_history?: boolean; navigation_session_key?: string }) {
    const history =
      typeof config?.navigation_history === "boolean" ? config.navigation_history : undefined;
    const key = config?.navigation_session_key;
    const session = typeof key === "string" ? key.trim() || undefined : undefined;
    if (this.#history !== history || this.#sessionOption !== session) this.#invalidateRetained();
    this.#configured = true;
    this.#history = history;
    this.#sessionOption = session;
    if (this.#runtime?.owns(this) && !this.#client?.user?.id) this.#sync();
    else this.#schedule();
  }

  adoptedCallback() {
    this.#invalidateRetained();
  }

  getCardSize() {
    return 2;
  }

  connectedCallback() {
    this.#view = this.ownerDocument.defaultView ?? undefined;
    this.#view?.addEventListener("location-changed", this.#schedule);
    const runtime = this.#runtime;
    if (runtime?.mount.parentNode === this.#root && runtime.retained()) runtime.expireIfDue();
    this.#schedule();
    void loadStylesheet().then((sheet) => {
      if (sheet && !this.#root.adoptedStyleSheets.includes(sheet)) {
        this.#root.adoptedStyleSheets.push(sheet);
      }
    });
  }

  disconnectedCallback() {
    this.#view?.removeEventListener("location-changed", this.#schedule);
    this.#view = undefined;
    this.#runtime?.detach(this);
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

class CurrentBrewCard extends BreweryCard {}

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

class HopPackagesCard extends BreweryCard {}

if (!customElements.get(hopPackagesType)) {
  customElements.define(hopPackagesType, HopPackagesCard);
}
if (!customCards.some((card) => card.type === hopPackagesType)) {
  customCards.push({
    type: hopPackagesType,
    name: "Brewery — Hop packages",
    description: "Manage hop packages.",
  });
}

// Module composition entry point for hosts that own the initial route.
export function createBreweryCard(
  document: Document,
  type: typeof cardType | typeof currentBrewType | typeof hopPackagesType,
  route: unknown,
) {
  const card = document.createElement(type) as BreweryCard;
  initialStacks.set(card, initialNavigationStack(route, type));
  return card;
}

export { default as ReportChart } from "./shared/charts/report-chart.vue";
