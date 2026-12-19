// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import Card from "./brewery-card.vue";
import { createCardNavigation } from "./card-navigation";
import "./brewery-card";
import { stylesheetUrl } from "./stylesheet-url";
import type { HomeAssistant } from "./websocket/home-assistant";
import type { ActiveBrewEntry, ActiveBrewEvent, BrewState } from "./websocket/models.jsonschema";

import BrewJournal from "./screens/brew-journal.vue";
import { provideRecipeScreenUi } from "./screens/recipe-screen-ui";
import type { BrewReport } from "./screens/use-brew-report";

type CardElement = HTMLElement & {
  hass: HomeAssistant;
  layout?: string;
  preview: boolean;
  setConfig(config: { navigation_history?: boolean; navigation_session_key?: string }): void;
};

const fetchStylesheet = vi.fn(async () => new Response("section { padding: 16px; }"));

class ExpansionPanel extends HTMLElement {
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

class HaButton extends HTMLElement {
  disabled = false;

  override focus(options?: FocusOptions) {
    if (!this.hasAttribute("tabindex")) this.tabIndex = 0;
    super.focus(options);
  }
}

beforeAll(() => {
  vi.stubGlobal("fetch", fetchStylesheet);
  customElements.define("ha-button", HaButton);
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
afterAll(() => vi.unstubAllGlobals());
afterEach(() => {
  const cards = document.querySelectorAll<CardElement>("brewery-card, brewery-current-brew-card");
  document.body.replaceChildren();
  for (const card of cards) {
    // End the retained context before the next test resets its mocks and DOM.
    card.hass = {
      language: "en",
      user: { id: "disposed-test-context", is_admin: false },
    } as HomeAssistant;
  }
});

it("waits for the first catalog before showing interactive controls", async ({
  onTestFinished,
}) => {
  const catalog = Promise.withResolvers<void>();
  const started = vi.fn();
  vi.doMock("../custom_components/brewery/data/locales/en.json", async (importOriginal) => {
    started();
    await catalog.promise;
    return importOriginal();
  });
  onTestFinished(() => {
    catalog.resolve();
    vi.doUnmock("../custom_components/brewery/data/locales/en.json");
  });

  const card = mountCatalog(vi.fn(async () => []) as HomeAssistant["callWS"], true);
  await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
  expect(card.shadowRoot!.querySelector("ha-button")).toBeNull();

  catalog.resolve();
  await vi.waitFor(() => expect(card.shadowRoot!.textContent).toContain("Import recipe"));
});

it("lists Brewery in the Lovelace card picker", () => {
  expect(window.customCards).toContainEqual(
    expect.objectContaining({
      type: "brewery-card",
      name: "Brewery",
    }),
  );
});

it("resolves versioned CSS beside the entry module", () => {
  const entry = "https://ha.example/brewery/frontend/brewery-card.js?other=1&v=0.2.0-rc.1%2Bbuild";
  expect(stylesheetUrl(entry).href).toBe(
    "https://ha.example/brewery/frontend/brewery-card.css?v=0.2.0-rc.1%2Bbuild",
  );
});

it("loads CSS once and shares the sheet across separate shadow roots", async () => {
  const first = document.createElement("brewery-card");
  const second = document.createElement("brewery-card");
  document.body.append(first, second);

  const firstRoot = first.shadowRoot!;
  const secondRoot = second.shadowRoot!;
  await vi.waitFor(() => expect(secondRoot.adoptedStyleSheets).toHaveLength(1));
  const sheet = secondRoot.adoptedStyleSheets[0];

  expect(firstRoot.adoptedStyleSheets).toEqual([sheet]);
  expect(firstRoot.adoptedStyleSheets[0]).toBe(sheet);
  expect(sheet.cssRules[0].cssText).toContain("padding: 16px");
  expect(fetchStylesheet).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ pathname: expect.stringMatching(/\/brewery-card\.css$/) }),
  );
  expect(document.adoptedStyleSheets).toHaveLength(0);

  first.remove();
  document.body.append(first);
  await nextTick();
  expect(firstRoot.adoptedStyleSheets).toHaveLength(1);
});

const stout = {
  revision: 1,
  recipe: {
    id: "stout",
    beerjson: {
      name: "Dry stout",
      ingredients: {
        fermentable_additions: [{ name: "Pale malt", amount: { value: 3.8, unit: "kg" } }],
      },
    },
  },
};

function recipeEntry(result: {
  revision: number;
  recipe: { id: string; beerjson: { name: string; style?: { name: string } } };
}) {
  const { id, beerjson } = result.recipe;
  return {
    id,
    revision: result.revision,
    name: beerjson.name,
    style: beerjson.style?.name,
    glass: "pint" as const,
  };
}

const coolingSchema = [
  {
    name: "chiller_type",
    label_key: "batch.fields.chiller_type",
    selector: {
      select: {
        options: [
          { value: "unspecified", label_key: "ui.planning.chiller_unspecified" },
          ...["immersion", "counterflow", "plate", "none"].map((kind) => ({
            value: kind,
            label_key: `batch.chiller_types.${kind}.title`,
          })),
        ],
      },
    },
  },
  {
    name: "use_prechiller",
    label_key: "batch.fields.use_prechiller",
    selector: { boolean: {} },
  },
];

function batchCreateForm(form: { schema: readonly unknown[]; data: object }) {
  return {
    form: {
      schema: [...form.schema, ...coolingSchema],
      data: { chiller_type: "unspecified", use_prechiller: false, ...form.data },
    },
    recipe_name: stout.recipe.beerjson.name,
    recipe_revision: stout.revision,
    water_targets: {},
  };
}

function mountCatalog(
  callWS: HomeAssistant["callWS"],
  admin = false,
  loadBackendTranslation?: HomeAssistant["loadBackendTranslation"],
) {
  const card = document.createElement("brewery-card") as CardElement;
  card.layout = undefined;
  card.preview = false;
  card.hass = { language: "en", callWS, user: { is_admin: admin }, loadBackendTranslation };
  document.body.append(card);
  return card;
}

it.each([
  ["manual water preparation", undefined],
  ["accepted preparation without salts", {}],
])("distinguishes %s in a started batch", async (_scenario, saltAdditions) => {
  const plannedAt = "2026-12-09T14:00:00Z";
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    switch (type) {
      case "brewery/recipes/list":
        return [];
      case "brewery/batches/list":
        return [
          {
            batch_id: "batch-1",
            recipe_id: "stout",
            recipe_name: stout.recipe.beerjson.name,
            planned_at: plannedAt,
            status: "active",
            revision: 2,
          },
        ];
      case "brewery/batches/get":
        return {
          batch: {
            id: "batch-1",
            brew: { planned_at: plannedAt, started_at: plannedAt, recipe: stout.recipe },
            water_plan: {
              mash_water_volume: {
                volume: { value: 20, unit: "l" },
                temperature: { value: 20, unit: "C" },
              },
              ...(saltAdditions === undefined ? {} : { salt_additions: saltAdditions }),
            },
          },
          revision: 1,
        };
      default:
        throw new Error(type);
    }
  });
  const root = mountCatalog(callWS as HomeAssistant["callWS"]).shadowRoot!;
  const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
  await vi.waitFor(() => expect(row()).toBeTruthy());
  row()!.click();
  await vi.waitFor(() => expect(root.querySelector(".water-volumes")).toBeTruthy());
  expect(root.textContent?.includes("No salt additions")).toBe(saltAdditions !== undefined);
});

it("keeps a cancelled batch on its own snapshot and exposes history only in the overview menu", async () => {
  const planned_at = "2026-12-09T14:00:00Z";
  const pinned = { ...stout.recipe, beerjson: { ...stout.recipe.beerjson, name: "Pinned stout" } };
  const brewing = {
    recipe: pinned,
    planned_at,
    started_at: planned_at,
    journal: [{ type: "transition", to: "cancelled", occurred_at: planned_at }],
  };
  const connect = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  let revision = 2;
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    switch (type) {
      case "brewery/recipes/list":
        return revision === 2 ? [recipeEntry(stout)] : [];
      case "brewery/batches/list":
        return [
          {
            batch_id: "cancelled",
            recipe_id: "stout",
            recipe_name: "Pinned stout",
            planned_at,
            status: "cancelled",
            revision,
          },
        ];
      case "brewery/batches/get":
        return { batch: { id: "cancelled", brew: structuredClone(brewing) }, revision };
      default:
        throw new Error(type);
    }
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"]);
  card.hass = { language: "en", callWS: callWS as HomeAssistant["callWS"], connection: connect };
  const root = card.shadowRoot!;
  const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
  await vi.waitFor(() => expect(row()).toBeTruthy());
  row()!.click();
  await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Pinned stout"));
  expect(root.querySelector(".batch-state")?.textContent).toBe("Cancelled");
  expect(root.querySelector(".batch-actions > ha-button")).toBeNull();
  expect(
    [...root.querySelectorAll(".batch-actions ha-dropdown-item")].map((item) =>
      item.getAttribute("value"),
    ),
  ).toEqual(["export", "report", "journal"]);
  const calls = callWS.mock.calls.length;
  const overview = root.getElementById("batch-tab-overview")!;
  overview.focus();
  overview.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
  await nextTick();
  await nextTick();
  const ingredients = root.getElementById("batch-tab-ingredients")!;
  expect(root.activeElement).toBe(ingredients);
  expect(ingredients.getAttribute("aria-selected")).toBe("true");
  expect(root.getElementById("batch-panel-overview")!.style.display).toBe("none");
  expect(root.querySelector("#batch-panel-ingredients .ingredient-table")?.textContent).toContain(
    "Pale malt",
  );
  expect(callWS.mock.calls).toHaveLength(calls);

  revision++;
  connect.dispatchEvent(new Event("disconnected"));
  connect.dispatchEvent(new Event("ready"));
  await vi.waitFor(() =>
    expect(callWS.mock.calls.filter(([{ type }]) => type === "brewery/batches/get")).toHaveLength(
      2,
    ),
  );
  expect(ingredients.getAttribute("aria-selected")).toBe("true");
  expect(root.querySelector("h2")?.textContent).toBe("Pinned stout");
  expect(root.querySelector("#batch-panel-ingredients .ingredient-table")?.textContent).toContain(
    "Pale malt",
  );
  expect(callWS.mock.calls.some(([{ type }]) => type === "brewery/recipes/get")).toBe(false);
});

it("opens saved batches independently of recipes and refreshes on return", async () => {
  const planned = {
    batch_id: "batch-1",
    recipe_id: "stout",
    recipe_name: "Dry stout",
    planned_at: "2026-12-09T14:00:00Z",
    status: "planned",
    revision: 1,
  };
  const started = {
    ...planned,
    batch_id: "batch-2",
    planned_at: "2026-12-06T14:00:00Z",
    status: "active",
    stage: "mashing",
    started_at: "2026-12-06T15:00:00Z",
    revision: 2,
  };
  const callWS = vi.fn(async (request: { type: string; batch_id?: string }) => {
    switch (request.type) {
      case "brewery/batches/list":
        return [planned, started];
      case "brewery/batches/get":
        return { batch: { id: request.batch_id }, revision: 1 };
      default:
        throw { code: "catalog_unavailable" };
    }
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"]);
  const root = card.shadowRoot!;
  const rows = () => root.querySelectorAll<HTMLElement>(".batches ha-list-item-button");

  await vi.waitFor(() => expect(rows()).toHaveLength(2));
  expect(root.querySelector("ha-alert")).toBeTruthy();
  expect([...rows()].map((row) => row.querySelector("[slot=headline]")?.textContent)).toEqual([
    "Dry stout",
    "Dry stout",
  ]);
  expect(rows()[0].textContent).toContain("Planned");
  expect(rows()[1].textContent).toContain("Mashing");
  expect(rows()[0].querySelector("time")?.dateTime).toBe(planned.planned_at);
  rows()[1].click();
  await vi.waitFor(() => expect(rows()).toHaveLength(0));
  expect(callWS).toHaveBeenCalledWith({ type: "brewery/batches/get", batch_id: "batch-2" });

  planned.planned_at = "2026-12-12T14:00:00Z";
  root.querySelector("ha-button")!.click();
  await vi.waitFor(() =>
    expect(rows()[0]?.querySelector("time")?.dateTime).toBe(planned.planned_at),
  );
  rows()[0].click();
  await vi.waitFor(() =>
    expect(callWS).toHaveBeenCalledWith({ type: "brewery/batches/get", batch_id: "batch-1" }),
  );
  expect(callWS.mock.calls.map(([request]) => request.type)).not.toContain(
    "brewery/batches/create",
  );
});

it("retries a batch catalog error without replacing the recipe catalog", async () => {
  const batches = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([]);
  const callWS = vi.fn(async ({ type }: { type: string }) =>
    type === "brewery/batches/list" ? batches() : [recipeEntry(stout)],
  );
  const root = mountCatalog(callWS as HomeAssistant["callWS"]).shadowRoot!;

  await vi.waitFor(() => expect(root.textContent).toContain("Could not load the batch catalog."));
  expect(root.querySelector(".recipes")).toBeTruthy();
  expect(root.textContent).not.toContain("No batches");
  root.querySelector("ha-button")!.click();
  await vi.waitFor(() => expect(root.textContent).toContain("No batches"));
  expect(root.querySelector(".recipes")).toBeTruthy();
});

it("retains independent retry actions through refusal and transfers focus only on recovery", async () => {
  const refused = Promise.withResolvers<never>();
  const recipes = vi
    .fn()
    .mockRejectedValueOnce(new Error("recipes unavailable"))
    .mockImplementationOnce(() => refused.promise)
    .mockResolvedValueOnce([]);
  const batches = vi
    .fn()
    .mockRejectedValueOnce(new Error("batches unavailable"))
    .mockResolvedValue([]);
  const callWS = vi.fn(({ type }: { type: string }) =>
    type === "brewery/recipes/list" ? recipes() : batches(),
  );
  const root = mountCatalog(callWS as HomeAssistant["callWS"]).shadowRoot!;
  const section = (name: string) =>
    root.querySelector<HTMLElement>(`section[aria-label="${name}"]`)!;
  await vi.waitFor(() => expect(root.querySelectorAll("ha-alert")).toHaveLength(2));
  const recipeSection = section("Recipes");
  const batchSection = section("Batches");
  const recipeRetry = recipeSection.querySelector("ha-button")!;
  const batchRetry = batchSection.querySelector("ha-button")!;
  expect(recipeRetry.textContent).toContain("Retry");
  recipeRetry.tabIndex = 0;
  recipeRetry.focus();
  recipeRetry.click();
  recipeRetry.click();
  await nextTick();
  expect(recipeRetry.getAttribute("aria-disabled")).toBe("true");
  refused.reject(new Error("still unavailable"));
  await vi.waitFor(() => expect(recipeRetry.getAttribute("aria-disabled")).toBe("false"));
  expect(recipes).toHaveBeenCalledTimes(2);
  expect(root.activeElement).toBe(recipeRetry);
  expect(batches).toHaveBeenCalledTimes(1);

  recipeRetry.click();
  await vi.waitFor(() => expect(root.activeElement).toBe(recipeSection.querySelector("h2")));
  expect(recipeSection.querySelector("ha-alert")).toBeNull();
  expect(batchSection.querySelector("ha-button")).toBe(batchRetry);
  batchRetry.click();
  await vi.waitFor(() => expect(root.querySelector("[role=alert]")).toBeNull());
  expect(root.activeElement).toBe(root.querySelector(".empty-heading"));
});

it("recovers a refused subscription once and hands off to the failing list after both reads", async () => {
  const firstBatches = Promise.withResolvers<never[]>();
  const refused = Promise.withResolvers<never>();
  const programs = vi
    .fn()
    .mockRejectedValueOnce(new Error("subscription refused"))
    .mockImplementationOnce(() => refused.promise)
    .mockResolvedValue(async () => {});
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: programs,
  });
  const callWS = vi.fn(({ type }: { type: string }) =>
    type === "brewery/recipes/list"
      ? Promise.reject(new Error("recipes unavailable"))
      : firstBatches.promise,
  );
  const card = document.createElement("brewery-card") as CardElement;
  card.preview = false;
  card.hass = {
    language: "en",
    callWS: callWS as HomeAssistant["callWS"],
    connection: connection as HomeAssistant["connection"],
  };
  document.body.append(card);
  const root = card.shadowRoot!;
  const retry = await vi.waitFor(() => {
    const action = root.querySelector("ha-button")!;
    expect(action?.textContent).toContain("Retry");
    return action;
  });
  retry.tabIndex = 0;
  retry.focus();
  retry.click();
  retry.click();
  await nextTick();
  expect(retry.getAttribute("aria-disabled")).toBe("true");
  refused.reject(new Error("subscription refused again"));
  await vi.waitFor(() => expect(retry.getAttribute("aria-disabled")).toBe("false"));
  expect(programs).toHaveBeenCalledTimes(2);
  expect(callWS).not.toHaveBeenCalled();
  expect(root.activeElement).toBe(retry);

  retry.click();
  await vi.waitFor(() => expect(callWS).toHaveBeenCalledTimes(2));
  expect(retry.isConnected).toBe(true);
  expect(retry.getAttribute("aria-disabled")).toBe("true");
  expect(root.activeElement).toBe(retry);
  firstBatches.resolve([]);
  await vi.waitFor(() => expect(root.activeElement).toBe(root.querySelector("h2")));
  expect(root.querySelector("section[aria-label=Recipes] ha-button")?.textContent).toContain(
    "Retry",
  );
  expect(programs).toHaveBeenCalledTimes(3);
});

it.each(["recipes", "batches"] as const)(
  "hands off a focused %s retry when reconnect loses the subscription",
  async (failed) => {
    const other = failed === "recipes" ? "batches" : "recipes";
    const oldRead = Promise.withResolvers<never[]>();
    const refused = Promise.withResolvers<never>();
    const recovered = Promise.withResolvers<never[]>();
    const reads = {
      [failed]: vi
        .fn()
        .mockRejectedValueOnce(new Error("list failed"))
        .mockRejectedValueOnce(new Error("list still failed"))
        .mockResolvedValue([]),
      [other]: vi.fn().mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(recovered.promise),
    };
    const subscribeMessage = vi
      .fn()
      .mockResolvedValueOnce(async () => {})
      .mockRejectedValueOnce(new Error("reconnect refused"))
      .mockImplementationOnce(() => refused.promise)
      .mockResolvedValue(async () => {});
    const connection = Object.assign(new EventTarget(), { connected: true, subscribeMessage });
    const callWS = vi.fn(({ type }: { type: string }) =>
      reads[type === "brewery/recipes/list" ? "recipes" : "batches"](),
    );
    const focus = HTMLElement.prototype.focus;
    const spy = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (
      this: HTMLElement,
      options,
    ) {
      if (this.localName === "ha-button") this.tabIndex = 0;
      focus.call(this, options);
    });
    onTestFinished(() => spy.mockRestore());

    const card = document.createElement("brewery-card") as CardElement;
    card.preview = false;
    card.hass = {
      language: "en",
      callWS: callWS as HomeAssistant["callWS"],
      connection: connection as HomeAssistant["connection"],
    };
    document.body.append(card);
    const root = card.shadowRoot!;
    const actions = () => [...root.querySelectorAll("ha-button")];
    await vi.waitFor(() => expect(actions()).toHaveLength(1));
    expect(reads[other]).toHaveBeenCalledOnce();
    const previous = actions()[0]!;
    previous.focus();
    connection.connected = false;
    connection.dispatchEvent(new Event("disconnected"));
    connection.connected = true;
    connection.dispatchEvent(new Event("ready"));

    await vi.waitFor(() => {
      expect(actions()).toHaveLength(1);
      expect(actions()[0]).not.toBe(previous);
      expect(actions()[0]?.getAttribute("aria-disabled")).toBe("false");
    });
    const shared = actions()[0]!;
    expect(root.activeElement).toBe(shared);
    expect(callWS).toHaveBeenCalledTimes(2);

    shared.click();
    shared.click();
    await nextTick();
    expect(shared.getAttribute("aria-disabled")).toBe("true");
    refused.reject(new Error("retry refused"));
    await vi.waitFor(() => expect(shared.getAttribute("aria-disabled")).toBe("false"));
    expect(root.activeElement).toBe(shared);
    expect(subscribeMessage).toHaveBeenCalledTimes(3);

    shared.click();
    shared.click();
    await vi.waitFor(() => expect(callWS).toHaveBeenCalledTimes(4));
    oldRead.resolve([]);
    await nextTick();
    expect(actions()).toEqual([shared]);
    expect(root.activeElement).toBe(shared);
    recovered.resolve([]);
    await vi.waitFor(() => expect(root.activeElement).toBe(root.querySelector("h2")));
    expect(subscribeMessage).toHaveBeenCalledTimes(4);

    const listRetry = actions()[0]!;
    expect(actions()).toHaveLength(1);
    expect(listRetry.closest("section[aria-label]")?.getAttribute("aria-label")).toBe(
      failed === "recipes" ? "Recipes" : "Batches",
    );
    listRetry.click();
    await vi.waitFor(() => expect(actions()).toHaveLength(0));
    expect(reads[failed]).toHaveBeenCalledTimes(3);
    expect(reads[other]).toHaveBeenCalledTimes(2);
  },
);

it.each([
  ["ABC", 0, "BC", "B"],
  ["ABC", 1, "AC", "C"],
  ["ABC", 2, "AB", "B"],
  ["A", 0, "", null],
  ["ABCDE", 2, "ADE", "D"],
  ["ABCDE", 2, "XABDE", "D"],
  ["ABCDE", 2, "AX", "A"],
  ["ABCDE", 2, "X", "X"],
  ["ABCDE", 2, "ADE", "outside"],
] as const)(
  "moves focus in %s from row %s after the list changes to %s",
  async (initial, index, remaining, next) => {
    const entries = (names: string) =>
      [...names].map((name) => ({ id: name, name, revision: 1, glass: "pint" }));
    let recipes = entries(initial);
    let publish!: (event: { catalogs: string[] }) => void;
    const callWS = vi.fn(async ({ type }: { type: string }) =>
      type === "brewery/recipes/list" ? recipes : [],
    );
    const card = document.createElement("brewery-card") as CardElement;
    card.preview = false;
    card.hass = {
      language: "en",
      callWS: callWS as HomeAssistant["callWS"],
      connection: Object.assign(new EventTarget(), {
        connected: true,
        subscribeMessage: async (receive: typeof publish) => {
          publish = receive;
          return async () => {};
        },
      }) as HomeAssistant["connection"],
    };
    document.body.append(card);
    const root = card.shadowRoot!;
    const rows = () => [...root.querySelectorAll<HTMLButtonElement>(".recipes button")];
    await vi.waitFor(() => expect(rows()).toHaveLength(recipes.length));
    rows()[index].focus();
    const outside = document.createElement("button");
    if (next === "outside") {
      document.body.append(outside);
      outside.focus();
    }
    recipes = entries(remaining);
    publish({ catalogs: ["recipes"] });
    await vi.waitFor(() =>
      expect(
        rows().map((row) => row.querySelector(".recipe-text")?.firstElementChild?.textContent),
      ).toEqual([...remaining]),
    );
    if (next === "outside") {
      expect(document.activeElement).toBe(outside);
      outside.remove();
      return;
    }
    expect(root.activeElement).toBe(
      next
        ? rows().find(
            (row) => row.querySelector(".recipe-text")?.firstElementChild?.textContent === next,
          )
        : root.querySelector("section[aria-label=Recipes] h3"),
    );
  },
);

it("renders catalog status, pinned stages and HA dates in both languages", async () => {
  const planned = {
    batch_id: "planned",
    recipe_id: "stout",
    recipe_name: "Dry stout",
    planned_at: "2026-11-01T10:00:00Z",
    status: "planned",
    revision: 1,
  };
  const labels = [
    ["preparation", "Preparation", "Подготовка"],
    ["mash_water_heating", "Heating mash water", "Нагрев заторной воды"],
    ["mashing", "Mashing", "Затирание"],
    ["lautering", "Lautering and sparging", "Фильтрация и промывка"],
    ["pre_boil", "Pre-boil", "Подготовка к кипячению"],
    ["boil", "Boiling", "Кипячение"],
    ["cooling", "Cooling", "Охлаждение"],
    ["transfer", "Transfer to fermenters", "Перелив в ферментеры"],
    ["legacy_stage", "legacy_stage", "legacy_stage"],
    ["completed", "Completed", "Завершена"],
    ["cancelled", "Cancelled", "Отменена"],
  ];
  const startedAt = "2026-11-02T10:30:00Z";
  const entries = [
    planned,
    ...labels.map(([stage]) => ({
      ...planned,
      batch_id: stage,
      status: ["completed", "cancelled"].includes(stage) ? stage : "active",
      stage,
      started_at: startedAt,
    })),
  ];
  const callWS = vi.fn(async ({ type }: { type: string }) =>
    type === "brewery/batches/list" ? entries : [],
  ) as HomeAssistant["callWS"];
  const card = mountCatalog(callWS);
  const root = card.shadowRoot!;
  const rows = () => [...root.querySelectorAll(".batches [slot=supporting-text]")];
  const zone = {
    config: { time_zone: "Asia/Yekaterinburg" },
    locale: { number_format: "language", time_format: "24" as const },
  };
  for (const [language, index, plannedLabel] of [
    ["en", 1, "Planned"],
    ["ru", 2, "Запланирована"],
  ] as const) {
    card.hass = { ...zone, language, callWS };
    await vi.waitFor(() =>
      expect(rows().map((row) => row.textContent?.split("·").at(-1)?.trim())).toEqual([
        plannedLabel,
        ...labels.map((label) => label[index]),
      ]),
    );
    expect(rows().map((row) => row.querySelector("time")?.dateTime)).toEqual([
      planned.planned_at,
      ...labels.map(() => startedAt),
    ]);
    expect(rows()[0].querySelector("time")?.textContent).toContain("15:00");
    expect(rows()[1].querySelector("time")?.textContent).toContain("15:30");
  }
  expect(callWS).toHaveBeenCalledTimes(2);
});

it("catches up catalog events, retries with the focused row intact and ignores the previous connection", async () => {
  const connect = Promise.withResolvers<() => Promise<void>>();
  const initial = Promise.withResolvers<unknown[]>();
  const reconnectRead = Promise.withResolvers<unknown[]>();
  const deactivatedRead = Promise.withResolvers<unknown[]>();
  const failed = Promise.withResolvers<unknown[]>();
  const close = vi.fn(async () => {});
  type Change = { catalogs: ("recipes" | "batches")[] };
  const listeners: ((change: Change) => void)[] = [];
  const subscribeMessage = vi.fn((receive: (change: Change) => void) => {
    listeners.push(receive);
    return listeners.length === 1 ? connect.promise : Promise.resolve(close);
  });
  const connection = Object.assign(new EventTarget(), { connected: true, subscribeMessage });
  const batch = {
    batch_id: "id",
    recipe_id: "stout",
    recipe_name: "Dry stout",
    planned_at: "2026-11-01T10:00:00Z",
    status: "planned",
    revision: 1,
  };
  const batches = vi
    .fn()
    .mockReturnValueOnce(initial.promise)
    .mockResolvedValueOnce([batch])
    .mockReturnValueOnce(failed.promise)
    .mockResolvedValueOnce([{ ...batch, recipe_name: "Renamed" }])
    .mockReturnValueOnce(reconnectRead.promise)
    .mockResolvedValueOnce([{ ...batch, recipe_name: "After reconnect" }])
    .mockReturnValueOnce(deactivatedRead.promise)
    .mockResolvedValue([{ ...batch, recipe_name: "After Back" }]);
  const recipes = vi.fn(async () => [recipeEntry(stout)]);
  const callWS = vi.fn(({ type }: { type: string }) => {
    if (type === "brewery/batches/list") return batches();
    if (type === "brewery/recipes/list") return recipes();
    if (type === "brewery/recipes/get") return Promise.resolve(stout);
    throw new Error(type);
  }) as HomeAssistant["callWS"];
  const card = document.createElement("brewery-card") as CardElement;
  card.layout = undefined;
  card.preview = false;
  const hass = {
    language: "en",
    callWS,
    connection: connection as unknown as HomeAssistant["connection"],
  };
  card.hass = hass;
  document.body.append(card);
  const root = card.shadowRoot!;
  const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
  const button = () => root.querySelector<HTMLElement>("ha-button")!;
  const publish = () => listeners.at(-1)!({ catalogs: ["batches"] });

  await vi.waitFor(() => expect(listeners).toHaveLength(1));
  expect(callWS).not.toHaveBeenCalled();
  connection.dispatchEvent(new Event("ready"));
  expect(subscribeMessage).toHaveBeenCalledTimes(1);
  publish();
  connect.resolve(close);
  await vi.waitFor(() => expect(batches).toHaveBeenCalledTimes(1));
  publish();
  publish();
  expect(batches).toHaveBeenCalledTimes(1);
  initial.resolve([{ ...batch, recipe_name: "Overtaken first read" }]);
  await vi.waitFor(() => expect(row()?.textContent).toContain("Dry stout"));
  expect(batches).toHaveBeenCalledTimes(2);
  expect(recipes).toHaveBeenCalledTimes(1);

  const focused = row()!;
  focused.tabIndex = 0;
  focused.focus();
  expect(root.activeElement).toBe(focused);
  publish();
  await nextTick();
  expect(root.activeElement).toBe(focused);
  failed.reject(new Error("offline"));
  await vi.waitFor(() => expect(root.textContent).toContain("Could not load the batch catalog."));
  expect(row()).toBe(focused);
  expect(root.activeElement).toBe(focused);

  button().click();
  await vi.waitFor(() => expect(row()?.textContent).toContain("Renamed"));
  expect(row()).toBe(focused);
  expect(root.activeElement).toBe(focused);
  expect(root.textContent).not.toContain("Could not load the batch catalog.");

  card.hass = { ...hass, states: { "sensor.unrelated": { state: "1" } } };
  await nextTick();
  expect(batches).toHaveBeenCalledTimes(4);
  expect(subscribeMessage).toHaveBeenCalledTimes(1);

  publish(); // Read on the old connection is still pending.
  connection.connected = false;
  connection.dispatchEvent(new Event("disconnected"));
  connection.connected = true;
  connection.dispatchEvent(new Event("ready"));
  await vi.waitFor(() => expect(row()?.textContent).toContain("After reconnect"));
  expect(close).toHaveBeenCalledTimes(1);
  listeners[0]({ catalogs: ["batches"] });
  reconnectRead.resolve([{ ...batch, recipe_name: "Old connection" }]);
  await nextTick();
  expect(row()?.textContent).toContain("After reconnect");
  expect(batches).toHaveBeenCalledTimes(6);

  publish();
  root.querySelector<HTMLElement>(".recipes button")!.click();
  await vi.waitFor(() => expect(root.textContent).toContain("Pale malt"));
  expect(close).toHaveBeenCalledTimes(2);
  button().click();
  await vi.waitFor(() => expect(row()?.textContent).toContain("After Back"));
  deactivatedRead.resolve([{ ...batch, recipe_name: "Previous visit" }]);
  await nextTick();
  expect(row()?.textContent).toContain("After Back");
  expect(batches).toHaveBeenCalledTimes(8);
  expect(subscribeMessage).toHaveBeenCalledTimes(3);
  expect(subscribeMessage.mock.calls[0]?.slice(1)).toEqual([
    { type: "brewery/catalog/subscribe" },
    { resubscribe: false },
  ]);

  row()!.tabIndex = 0;
  row()!.focus();
  batches.mockResolvedValueOnce([]);
  publish();
  await vi.waitFor(() => expect(row()).toBeNull());
  expect(root.activeElement).toBe(root.querySelector('section[aria-label="Batches"] h2'));
});

it("shows only confirmed empty lists and keeps import focus through a live composition change", async () => {
  const firstBatches = Promise.withResolvers<never[]>();
  const recipes = vi
    .fn()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([recipeEntry(stout)]);
  const batches = vi.fn().mockReturnValueOnce(firstBatches.promise);
  let publish!: (event: { catalogs: string[] }) => void;
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async (callback: typeof publish) => {
      publish = callback;
      return async () => {};
    },
  });
  const callWS = vi.fn(async ({ type }: { type: string }) =>
    type === "brewery/recipes/list" ? recipes() : batches(),
  );
  const card = document.createElement("brewery-card") as CardElement;
  card.layout = undefined;
  card.preview = false;
  card.setConfig({});
  card.hass = {
    language: "en",
    callWS: callWS as HomeAssistant["callWS"],
    connection: connection as HomeAssistant["connection"],
    user: { is_admin: true },
  };
  document.body.append(card);
  const root = card.shadowRoot!;
  const action = () => root.querySelector<HTMLElement>(".catalog-import-action")!;
  await vi.waitFor(() =>
    expect(root.querySelector(".empty-heading")?.textContent?.trim()).toBe("No recipes"),
  );
  expect(root.querySelector('section[aria-label="Batches"]')).toBeTruthy();
  expect(root.textContent).not.toContain("No batches");
  firstBatches.resolve([]);
  await vi.waitFor(() => expect(root.querySelector('section[aria-label="Batches"]')).toBeNull());
  expect(root.querySelectorAll(".catalog-import-action")).toHaveLength(1);
  action().tabIndex = 0;
  action().focus();
  publish({ catalogs: ["recipes"] });
  await vi.waitFor(() => expect(root.querySelector(".recipe-row")).toBeTruthy());
  expect(root.querySelectorAll(".catalog-import-action")).toHaveLength(1);
  expect(action().textContent?.trim()).toBe("Import");
  expect(root.activeElement).toBe(action());
  expect(recipes).toHaveBeenCalledTimes(2);
  expect(batches).toHaveBeenCalledOnce();
  card.hass = {
    language: "en",
    callWS: callWS as HomeAssistant["callWS"],
    connection: connection as HomeAssistant["connection"],
    user: { is_admin: false },
  };
  await vi.waitFor(() => expect(action()).toBeNull());
  expect(root.activeElement).toBe(root.querySelector('section[aria-label="Recipes"] h2'));

  batches.mockResolvedValueOnce([
    {
      batch_id: "historical",
      recipe_id: "archived-recipe",
      recipe_name: "Historical stout",
      started_at: "2026-12-01T10:00:00Z",
      status: "completed",
    },
  ]);
  publish({ catalogs: ["batches"] });
  await vi.waitFor(() =>
    expect(root.querySelector(".batches")?.textContent).toContain("Historical stout"),
  );
  expect(root.querySelector(".empty-state")).toBeNull();

  recipes.mockResolvedValueOnce([]);
  publish({ catalogs: ["recipes"] });
  await vi.waitFor(() =>
    expect(root.querySelector(".empty-heading")?.textContent).toContain("No recipes"),
  );
  expect(root.querySelector(".batches")?.textContent).toContain("Historical stout");
  expect(root.querySelector('section[aria-label="Batches"]')).toBeTruthy();
  expect(action()).toBeNull();
});

async function openImport(root: ShadowRoot) {
  await vi.waitFor(() => expect(root.querySelector(".catalog-import-action")).toBeTruthy());
  root.querySelector<HTMLElement>(".catalog-import-action")?.click();
  await nextTick();
  return root.querySelector<HTMLInputElement>('input[type="file"]')!;
}

it("restores import focus to the heading if permission changes during button rendering", async ({
  onTestFinished,
}) => {
  const gate = Promise.withResolvers<void>();
  let awaitingButton = false;
  Object.defineProperty(HaButton.prototype, "updateComplete", {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.classList.contains("catalog-import-action")) return undefined;
      awaitingButton = true;
      return gate.promise;
    },
  });
  onTestFinished(() => {
    Reflect.deleteProperty(HaButton.prototype, "updateComplete");
    gate.resolve();
  });
  const callWS = vi.fn(async () => []) as HomeAssistant["callWS"];
  const card = mountCatalog(callWS, true);
  const root = card.shadowRoot!;
  await openImport(root);
  await vi.waitFor(() => expect(root.querySelector("input[type=file]")).toBeTruthy());
  root.querySelector<HTMLElement>("ha-button")!.click();
  await vi.waitFor(() => expect(awaitingButton).toBe(true));
  card.hass = { language: "en", callWS, user: { is_admin: false } };
  await vi.waitFor(() => expect(root.querySelector(".catalog-import-action")).toBeNull());
  gate.resolve();
  await vi.waitFor(() => expect(root.activeElement).toBe(root.querySelector(".empty-heading")));
});

function chooseFile(input: HTMLInputElement, contents: string) {
  const file = new File([contents], "recipes.json", { type: "application/json" });
  const transfer = new DataTransfer();
  transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(new Event("change"));
}

it("keeps a live single-recipe import locked when remounting the same element", async () => {
  const reply = Promise.withResolvers<typeof stout>();
  const next = Promise.withResolvers<typeof stout>();
  const imported = vi.fn().mockReturnValueOnce(reply.promise).mockReturnValueOnce(next.promise);
  const callWS = vi.fn(async ({ type, recipe_id }: { type: string; recipe_id?: string }) => {
    switch (type) {
      case "brewery/batches/list":
      case "brewery/recipes/list":
        return [];
      case "brewery/recipes/preview":
        return [{ position: 0, name: "Dry stout" }];
      case "brewery/recipes/import":
        return imported();
      case "brewery/recipes/get":
        return { ...stout, recipe: { ...stout.recipe, id: recipe_id } };
      default:
        throw new Error(type);
    }
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
  const root = card.shadowRoot!;
  chooseFile(await openImport(root), "first");
  await vi.waitFor(() => expect(imported).toHaveBeenCalledOnce());
  card.remove();
  document.body.append(card);
  const input = () => root.querySelector<HTMLInputElement>('input[type="file"]')!;
  await vi.waitFor(() => expect(input()?.disabled).toBe(true));
  expect(root.textContent).not.toContain("I checked the result");
  chooseFile(input(), "duplicate");
  await nextTick();
  expect(imported).toHaveBeenCalledOnce();
  reply.resolve(stout);
  await vi.waitFor(() =>
    expect(callWS).toHaveBeenCalledWith({ type: "brewery/recipes/get", recipe_id: "stout" }),
  );
  root.querySelector("ha-button")!.click();
  chooseFile(await openImport(root), "next");
  await vi.waitFor(() => expect(imported).toHaveBeenCalledTimes(2));
  next.resolve({ ...stout, recipe: { ...stout.recipe, id: "next" } });
  await vi.waitFor(() =>
    expect(callWS).toHaveBeenCalledWith({ type: "brewery/recipes/get", recipe_id: "next" }),
  );
});

it.each(["success", "missing", "manual retry"] as const)(
  "reads a saved batch once on an already-connected replacement after %s on the old connection",
  async (scenario) => {
    const planned_at = "2026-12-09T14:00:00Z";
    const planned = {
      batch_id: "batch-1",
      recipe_id: "stout",
      recipe_name: "Dry stout",
      planned_at,
      status: "planned",
      revision: 1,
    };
    const batch = {
      batch: { id: planned.batch_id, brew: { planned_at } },
      recipe_name: "Fresh plan",
      revision: 2,
      edit_form: batchCreateForm({ schema: [], data: {} }).form,
    };
    const old = Promise.withResolvers<unknown>();
    const fresh = Promise.withResolvers<unknown>();
    const getA = vi.fn(() => old.promise);
    if (scenario === "manual retry") getA.mockRejectedValueOnce({ code: "planning_unavailable" });
    const getB = vi.fn(() => fresh.promise);
    const client = (read: typeof getA) => ({
      language: "en",
      user: { is_admin: true },
      connection: Object.assign(new EventTarget(), {
        connected: true,
        subscribeMessage: async () => async () => {},
      }),
      callWS: (({ type }: { type: string }) => {
        if (type === "brewery/batches/get") return read();
        if (type === "brewery/batches/preview_grain")
          return Promise.resolve({
            options: [],
            grain: { has_grain: false, requires_milling: false },
          });
        return Promise.resolve(type === "brewery/batches/list" ? [planned] : []);
      }) as HomeAssistant["callWS"],
    });
    const card = document.createElement("brewery-card") as CardElement;
    card.hass = client(getA);
    document.body.append(card);
    const root = card.shadowRoot!;
    const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
    await vi.waitFor(() => expect(row()).toBeTruthy());
    row()!.click();
    await vi.waitFor(() => expect(getA).toHaveBeenCalledOnce());
    if (scenario === "manual retry") {
      const retry = () =>
        [...root.querySelectorAll<HTMLButtonElement>("button, ha-button")].find(
          (button) => button.textContent?.trim() === "Retry",
        );
      await vi.waitFor(() => expect(retry()).toBeTruthy());
      retry()!.click();
      await vi.waitFor(() => expect(getA).toHaveBeenCalledTimes(2));
    }
    card.hass = client(getB);
    await nextTick();
    if (scenario === "success") old.resolve({ ...batch, recipe_name: "Stale plan" });
    else old.reject({ code: "batch_not_found" });
    await vi.waitFor(() => expect(getB).toHaveBeenCalledOnce());
    expect(root.textContent).not.toContain("Stale plan");
    expect(row()).toBeNull();
    if (scenario !== "missing") {
      fresh.resolve(batch);
      await vi.waitFor(() => {
        expect(root.querySelector("h2")?.textContent).toBe("Fresh plan");
        expect(root.querySelector(".planned-start time")?.getAttribute("datetime")).toBe(
          planned_at,
        );
      });
    } else {
      fresh.reject({ code: "batch_not_found" });
      await vi.waitFor(() => expect(row()).toBeTruthy());
    }
    expect(getB).toHaveBeenCalledOnce();
  },
);

it("imports the second entry, returns to the catalog and reopens its ingredients", async () => {
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    switch (type) {
      case "brewery/batches/list":
        return [];
      case "brewery/recipes/list":
        return callWS.mock.calls.length === 1 ? [] : [recipeEntry(stout)];
      case "brewery/recipes/preview":
        return [
          { position: 0, name: "Amber" },
          { position: 1, name: "Dry stout" },
        ];
      default:
        return stout;
    }
  });
  const root = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
  chooseFile(await openImport(root), "example");
  await vi.waitFor(() => expect(root.querySelectorAll("ha-radio-option")).toHaveLength(2));
  const group = root.querySelector("ha-radio-group")!;
  group.value = root.querySelectorAll("ha-radio-option")[1].getAttribute("value")!;
  group.dispatchEvent(new Event("change"));
  await nextTick();
  const secondChoice = root.querySelector<HTMLElement>(
    '.selected-file ha-icon-button[label="Choose a BeerJSON file"]',
  )!;
  const input = root.querySelector<HTMLInputElement>('input[type="file"]')!;
  const openPicker = vi.spyOn(input, "click");
  const callsBeforeCancel = callWS.mock.calls.length;
  secondChoice.click();
  expect(openPicker).toHaveBeenCalledOnce();
  input.dispatchEvent(new Event("cancel"));
  await nextTick();
  expect(callWS.mock.calls).toHaveLength(callsBeforeCancel);
  expect(root.querySelector(".file-name")?.textContent).toBe("recipes.json");
  expect(group.value).toBe("1");
  [...root.querySelectorAll("ha-button")]
    .find((button) => button.textContent?.trim() === "Import recipe")!
    .click();
  await vi.waitFor(() => expect(root.textContent).toContain("3.8 kg"));
  expect(callWS).toHaveBeenCalledWith({
    type: "brewery/recipes/import",
    position: 1,
    document: "example",
  });

  root.querySelector("ha-button")?.click();
  await vi.waitFor(() =>
    expect(root.querySelector(".recipes")?.textContent).toContain("Dry stout"),
  );
  root.querySelector<HTMLElement>(".recipes button")?.click();
  await vi.waitFor(() => expect(root.textContent).toContain("3.8 kg"));
  expect(
    callWS.mock.calls.filter(([message]) => message.type === "brewery/recipes/get"),
  ).toHaveLength(2);
});

it("imports a single recipe as soon as the chosen file is previewed", async () => {
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    if (type === "brewery/batches/list") return [];
    if (type === "brewery/recipes/list") return [];
    if (type === "brewery/recipes/preview") return [{ position: 0, name: "Dry stout" }];
    return stout;
  });
  const root = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
  const input = await openImport(root);
  chooseFile(input, "example");
  await vi.waitFor(() => expect(root.textContent).toContain("3.8 kg"));
  expect(callWS).toHaveBeenCalledWith({
    type: "brewery/recipes/import",
    document: "example",
    position: 0,
  });
});

it("localizes invalid BeerJSON and keeps internal errors out of the card", async () => {
  const path = "$.beerjson.recipes[1].name";
  const callWS = vi.fn(async ({ type, document }: { type: string; document?: string }) => {
    if (type === "brewery/batches/list") return [];
    if (type === "brewery/recipes/list") return [];
    if (document === "invalid") {
      throw {
        code: "invalid_document",
        translation_domain: "brewery",
        translation_key: "invalid_document",
        translation_placeholders: { path },
      };
    }
    throw new Error("backend details");
  });
  const loadBackendTranslation = vi.fn(async () =>
    vi.fn((key, values) => {
      expect(key).toBe("component.brewery.exceptions.invalid_document.message");
      return `Invalid BeerJSON at ${values.path}`;
    }),
  );
  const root = mountCatalog(
    callWS as HomeAssistant["callWS"],
    true,
    loadBackendTranslation,
  ).shadowRoot!;
  const input = await openImport(root);
  input.dispatchEvent(new Event("cancel"));
  expect(callWS.mock.calls.some(([{ type }]) => type === "brewery/recipes/preview")).toBe(false);
  chooseFile(input, "invalid");
  await vi.waitFor(() => expect(root.querySelector("[role=alert]")?.textContent).toContain(path));
  expect(root.querySelector(".file-name")?.textContent).toBe("recipes.json");
  const remove = root.querySelector<HTMLElement>(
    '.selected-file ha-icon-button[label="Remove file"]',
  )!;
  expect(remove.getAttribute("label")).toBe("Remove file");
  remove.click();
  await nextTick();
  expect(root.querySelector("[role=alert]")).toBeNull();
  expect(root.querySelector(".file-name")).toBeNull();
  expect(root.activeElement?.textContent?.trim()).toBe("Choose a BeerJSON file");
  expect(loadBackendTranslation).toHaveBeenCalledWith("exceptions", ["brewery"]);

  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    chooseFile(input, "unknown");
    await vi.waitFor(() =>
      expect(root.querySelector("[role=alert]")?.textContent).toContain(
        "Could not complete the request",
      ),
    );
    expect(root.textContent).not.toContain("backend details");
    expect(warn).toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

it("shows the catalog to a non-admin without offering import", async () => {
  const callWS = vi.fn(async ({ type }: { type: string }) =>
    type === "brewery/batches/list" ? [] : [recipeEntry(stout)],
  );
  const root = mountCatalog(callWS as HomeAssistant["callWS"]).shadowRoot!;
  await vi.waitFor(() =>
    expect(root.querySelector(".recipes")?.textContent).toContain("Dry stout"),
  );
  expect(root.querySelector(".catalog-import-action")).toBeNull();
});

it("explains an empty BeerJSON preview", async () => {
  const callWS = vi.fn(async () => []);
  const root = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
  chooseFile(await openImport(root), "empty");
  await vi.waitFor(() =>
    expect(root.querySelector("[role=status]")?.textContent).toContain(
      "This file contains no recipes",
    ),
  );
  expect(root.querySelector("ha-radio-group")).toBeNull();
});

it("shows a safe message and the field path when HA has no translation", async () => {
  const path = "$.beerjson.recipes[0].name";
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    if (type === "brewery/batches/list") return [];
    if (type === "brewery/recipes/list") return [];
    throw {
      code: "invalid_document",
      translation_domain: "brewery",
      translation_key: "invalid_document",
      translation_placeholders: { path },
    };
  });
  const root = mountCatalog(
    callWS as HomeAssistant["callWS"],
    true,
    async () => () => "",
  ).shadowRoot!;
  chooseFile(await openImport(root), "invalid");
  await vi.waitFor(() => {
    const alert = root.querySelector("[role=alert]");
    expect(alert?.textContent).toContain("Could not complete the request");
    expect(alert?.querySelector("code")?.textContent).toBe(path);
  });
});

it("reads from updated hass on reconnect without refreshing on replacement alone", async () => {
  const first = vi.fn(async () => []);
  const updated = vi.fn(async ({ type }: { type: string }) =>
    type === "brewery/recipes/list" ? [recipeEntry(stout)] : [],
  );
  const socket = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  const connection = socket as HomeAssistant["connection"];
  const card = document.createElement("brewery-card") as CardElement;
  card.preview = false;
  card.hass = { language: "en", callWS: first as HomeAssistant["callWS"], connection };
  document.body.append(card);
  const root = card.shadowRoot!;
  await vi.waitFor(() => expect(root.textContent).toContain("No recipes"));

  card.hass = { language: "en", callWS: updated as HomeAssistant["callWS"], connection };
  await nextTick();
  expect(updated).not.toHaveBeenCalled();
  socket.connected = false;
  socket.dispatchEvent(new Event("disconnected"));
  socket.connected = true;
  socket.dispatchEvent(new Event("ready"));

  await vi.waitFor(() =>
    expect(root.querySelector(".recipes")?.textContent).toContain("Dry stout"),
  );
  expect(updated.mock.calls).toEqual([
    [{ type: "brewery/recipes/list" }],
    [{ type: "brewery/batches/list" }],
  ]);

  const section = root.querySelector("section");
  card.remove();
  expect(root.querySelector("section")).toBe(section);
  document.body.append(card);
  await vi.waitFor(() =>
    expect(root.querySelector(".recipes")?.textContent).toContain("Dry stout"),
  );
  await vi.waitFor(() => expect(updated).toHaveBeenCalledTimes(4));
});

it("keeps the previous catalog on return and discards a refresh from the previous visit", async () => {
  const stale = Promise.withResolvers<ReturnType<typeof recipeEntry>[]>();
  const fresh = Promise.withResolvers<ReturnType<typeof recipeEntry>[]>();
  const list = vi
    .fn()
    .mockResolvedValueOnce([recipeEntry(stout)])
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(fresh.promise);
  const callWS = vi.fn(({ type }: { type: string }) =>
    type === "brewery/batches/list"
      ? Promise.resolve([])
      : type === "brewery/recipes/list"
        ? list()
        : Promise.resolve(stout),
  );
  const card = mountCatalog(callWS as HomeAssistant["callWS"]);
  let publish!: (event: { catalogs: string[] }) => void;
  card.hass = {
    language: "en",
    callWS: callWS as HomeAssistant["callWS"],
    connection: Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: async (receive: typeof publish) => {
        publish = receive;
        return async () => {};
      },
    }) as HomeAssistant["connection"],
  };
  const root = card.shadowRoot!;

  const recipeButton = () => root.querySelector<HTMLElement>(".recipes button");
  await vi.waitFor(() => expect(recipeButton()).toBeTruthy());
  publish({ catalogs: ["recipes"] });
  expect(list).toHaveBeenCalledTimes(2);
  recipeButton()!.click();
  await vi.waitFor(() => expect(root.textContent).toContain("Pale malt"));
  root.querySelector("ha-button")!.click(); // Back
  await nextTick();
  expect(list).toHaveBeenCalledTimes(3);
  expect(recipeButton()?.textContent).toContain("Dry stout");

  stale.resolve([]);
  await stale.promise;
  await nextTick();
  expect(recipeButton()?.textContent).toContain("Dry stout");
  expect(root.querySelector(".card")?.getAttribute("aria-busy")).toBe("true");

  fresh.resolve([]);
  await vi.waitFor(() => expect(root.textContent).toContain("No recipes"));
});

it("discards a recipe response after leaving and reopening the same recipe", async () => {
  const stale = Promise.withResolvers<typeof stout>();
  const fresh = Promise.withResolvers<typeof stout>();
  const get = vi.fn().mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);
  const callWS = vi.fn(({ type }: { type: string }) =>
    type === "brewery/batches/list"
      ? Promise.resolve([])
      : type === "brewery/recipes/get"
        ? get()
        : Promise.resolve([recipeEntry(stout)]),
  );
  const root = mountCatalog(callWS as HomeAssistant["callWS"]).shadowRoot!;
  const open = async () => {
    await vi.waitFor(() => expect(root.querySelector(".recipes button")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipes button")!.click();
  };

  await open();
  await nextTick();
  expect(get).toHaveBeenCalledTimes(1);
  root.querySelector("ha-button")!.click(); // Back
  await open();
  await nextTick();
  expect(get).toHaveBeenCalledTimes(2);

  fresh.resolve(stout);
  await vi.waitFor(() => expect(root.textContent).toContain("Pale malt"));
  stale.resolve({
    ...stout,
    recipe: { ...stout.recipe, beerjson: { ...stout.recipe.beerjson, name: "Old stout" } },
  });
  await stale.promise;
  await nextTick();
  expect(root.querySelector("h2")?.textContent).toBe("Dry stout");
});

it("locks an import while it is pending and leaves another card independently usable", async () => {
  const submitted = Promise.withResolvers<typeof stout>();
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    if (type === "brewery/batches/list") return [];
    if (type === "brewery/recipes/list") return [recipeEntry(stout)];
    if (type === "brewery/recipes/preview") return [{ position: 0, name: "Dry stout" }];
    if (type === "brewery/recipes/import") return submitted.promise;
    return stout;
  });
  const first = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
  const second = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
  const input = await openImport(first);
  chooseFile(input, "example");
  const confirm = () => first.querySelectorAll("ha-button")[1];
  await vi.waitFor(() => expect(confirm()?.disabled).toBe(true));
  confirm().click();
  chooseFile(input, "another file");
  await nextTick();
  expect(confirm().disabled).toBe(true);
  expect(first.querySelector("ha-button")?.disabled).toBe(true);
  expect(callWS.mock.calls.filter(([{ type }]) => type === "brewery/recipes/preview")).toHaveLength(
    1,
  );
  expect(callWS.mock.calls.filter(([{ type }]) => type === "brewery/recipes/import")).toHaveLength(
    1,
  );
  const secondFile = await openImport(second);
  expect(secondFile.value).toBe("");
  expect(second.textContent).not.toContain("Dry stout");

  submitted.resolve(stout);
  await vi.waitFor(() => expect(first.textContent).toContain("Pale malt"));
  expect(second.querySelector('input[type="file"]')).toBe(secondFile);
  expect(second.textContent).not.toContain("Pale malt");
});

it("retains the selected recipe for retry after a failed import", async () => {
  const write = vi
    .fn()
    .mockRejectedValueOnce({
      code: "invalid_document",
      translation_domain: "brewery",
      translation_key: "invalid_document",
    })
    .mockResolvedValueOnce(stout);
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    if (type === "brewery/batches/list") return [];
    if (type === "brewery/recipes/list") return [];
    if (type === "brewery/recipes/preview") return [{ position: 0, name: "Dry stout" }];
    if (type === "brewery/recipes/import") return write();
    return stout;
  });
  const root = mountCatalog(
    callWS as HomeAssistant["callWS"],
    true,
    async () => () => "Import failed",
  ).shadowRoot!;
  chooseFile(await openImport(root), "example");
  const confirm = () =>
    [...root.querySelectorAll("ha-button")].find(
      (button) => button.textContent?.trim() === "Import recipe",
    )!;
  await vi.waitFor(() =>
    expect(root.querySelector("[role=alert]")?.textContent).toContain("Import failed"),
  );
  expect(confirm().disabled).toBe(false);
  confirm().click();
  await vi.waitFor(() => expect(root.textContent).toContain("Pale malt"));
  expect(callWS.mock.calls.filter(([{ type }]) => type === "brewery/recipes/import")).toEqual([
    [{ type: "brewery/recipes/import", document: "example", position: 0 }],
    [{ type: "brewery/recipes/import", document: "example", position: 0 }],
  ]);
});

it.each(["matched", "without ranges", "without URL", "unmatched", "missing"] as const)(
  "renders a BJCP style %s",
  async (scenario) => {
    const hasRange = scenario === "matched";
    const linked = hasRange || scenario === "without ranges";
    const confirmed = linked || scenario === "without URL";
    const url = "https://www.bjcp.org/style/2021/18/18A/";
    const entry = {
      ...stout,
      recipe: {
        ...stout.recipe,
        beerjson: {
          ...stout.recipe.beerjson,
          style:
            scenario === "missing"
              ? undefined
              : {
                  name: "Blonde Ale",
                  style_guide: "BJCP 2021",
                  category_number: 18,
                  style_letter: "A",
                  url: "javascript:alert(1)",
                },
          color_estimate: { value: 10.04, unit: "SRM" },
          original_gravity: { value: 1.0404, unit: "sg" },
          ibu_estimate: { value: { value: 15.4, unit: "IBUs" } },
          alcohol_by_volume: { value: 4.25, unit: "%" },
        },
      },
    };
    const callWS = vi.fn(async ({ type }: { type: string }) =>
      type === "brewery/batches/list"
        ? []
        : type === "brewery/recipes/list"
          ? [recipeEntry(entry)]
          : {
              ...entry,
              bjcp_style: confirmed
                ? {
                    edition: 2021,
                    code: "18A",
                    name: "Blonde Ale",
                    official_url: linked ? url : undefined,
                  }
                : undefined,
              style_ranges: hasRange
                ? [{ metric: "color", code: "18A", min: 3, max: 6, outside: true }]
                : undefined,
            },
    );
    const card = mountCatalog(callWS as HomeAssistant["callWS"]);
    const root = card.shadowRoot!;
    await vi.waitFor(() => expect(root.querySelector(".recipes button")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipes button")?.click();
    await vi.waitFor(() => expect(root.textContent).toContain("10 SRM"));

    if (hasRange) {
      expect(root.textContent).toContain("1.04 SG");
    }
    expect(root.textContent?.includes("3–6 SRM")).toBe(hasRange);
    expect(root.textContent?.match(/BJCP 18A/g) ?? []).toHaveLength(scenario === "missing" ? 0 : 1);
    expect(root.textContent?.includes("Outside style range")).toBe(hasRange);
    const link = root.querySelector(".recipe-style a");
    if (linked) {
      expect(link?.getAttribute("href")).toBe(url);
      expect(link?.getAttribute("target")).toBe("_blank");
      expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
      if (hasRange) {
        card.hass = { ...card.hass, language: "ru" };
        await vi.waitFor(() =>
          expect(root.querySelector(".recipe-style")?.textContent).toContain("(Blonde Ale)"),
        );
      }
    } else {
      expect(link).toBeNull();
    }
  },
);

it("preserves imported water-agent quantities and still rounds other small doses", async () => {
  const entry = {
    ...stout,
    recipe: {
      ...stout.recipe,
      beerjson: {
        ...stout.recipe.beerjson,
        ingredients: {
          ...stout.recipe.beerjson.ingredients,
          miscellaneous_additions: [
            { name: "Addition A", type: "water agent", amount: { value: 0.14, unit: "g" } },
            { name: "Addition B", type: "water agent", amount: { value: 120, unit: "mg" } },
            { name: "Addition C", type: "water agent", amount: { value: 0.1234, unit: "ml" } },
            { name: "Addition D", type: "spice", amount: { value: 0.14, unit: "g" } },
          ],
        },
      },
    },
  };
  const callWS = vi.fn(async ({ type }: { type: string }) =>
    type === "brewery/batches/list"
      ? []
      : type === "brewery/recipes/list"
        ? [recipeEntry(entry)]
        : entry,
  );
  const root = mountCatalog(callWS as HomeAssistant["callWS"]).shadowRoot!;
  const recipe = await vi.waitFor(() => {
    const button = root.querySelector<HTMLElement>(".recipes button");
    expect(button).toBeTruthy();
    return button!;
  });
  recipe.click();

  await vi.waitFor(() => {
    const rows = [...root.querySelectorAll(".ingredient-table tbody tr")];
    const quantities = rows
      .filter((row) =>
        row.querySelector('th[scope="row"]')?.textContent?.trim().startsWith("Addition "),
      )
      .map((row) => row.querySelector("td")?.textContent?.trim());
    expect(quantities).toEqual(["0.1 g", "0.14 g", "120 mg", "0.1234 mL"]);
    const reference = root.querySelector(".author-water-treatment");
    expect(reference?.textContent).toContain("For reference");
    expect(reference?.querySelectorAll("td")).toHaveLength(3);
    expect(reference?.textContent).not.toContain("Addition D");
  });
});

it("keeps the active recipe when HA changes language", async () => {
  const callWS = vi.fn(async ({ type }: { type: string }) =>
    type === "brewery/batches/list"
      ? []
      : type === "brewery/recipes/list"
        ? [recipeEntry(stout)]
        : stout,
  );
  const card = mountCatalog(callWS as HomeAssistant["callWS"]);
  const root = card.shadowRoot!;
  const recipeButton = await vi.waitFor(() => {
    const button = [...root.querySelectorAll<HTMLElement>(".recipes button")].find((item) =>
      item.textContent?.includes("Dry stout"),
    );
    expect(button).toBeDefined();
    return button!;
  });
  recipeButton.click();
  await vi.waitFor(() => expect(root.textContent).toContain("3.8 kg"));
  card.hass = { language: "ru", callWS: callWS as HomeAssistant["callWS"] };

  await vi.waitFor(() => expect(root.textContent).toMatch(/3[,.]8\s+кг/));
  expect(callWS.mock.calls).toEqual([
    [{ type: "brewery/recipes/list" }],
    [{ type: "brewery/batches/list" }],
    [{ type: "brewery/recipes/get", recipe_id: "stout" }],
  ]);
});

const compactShoppingIngredients = {
  fermentable_additions: [
    { name: "Pale Ale", type: "grain", amount: { value: 5, unit: "kg" } },
    { name: "Munich", type: "grain", amount: { value: 1, unit: "kg" } },
  ],
  hop_additions: [
    {
      name: "Northern Brewer",
      amount: { value: 20, unit: "g" },
      alpha_acid: { value: 8.5, unit: "%" },
    },
    { name: "Cascade", amount: { value: 30, unit: "g" }, alpha_acid: { value: 5.7, unit: "%" } },
    { name: "Cascade", amount: { value: 70, unit: "g" }, alpha_acid: { value: 5.7, unit: "%" } },
  ],
  culture_additions: [{ name: "US-05", type: "ale", amount: { value: 11, unit: "g" } }],
};

function mountShopping(
  state = "0",
  aggregate = false,
  language = "en",
  session?: string,
  ingredients?: typeof compactShoppingIngredients,
) {
  const recipe = {
    ...stout,
    recipe: {
      ...stout.recipe,
      beerjson: {
        ...stout.recipe.beerjson,
        ingredients: ingredients ?? {
          fermentable_additions: [
            { name: "Pale Ale", type: "grain", amount: { value: 5, unit: "kg" } },
            { name: "Dextrose", type: "sugar", amount: { value: 1, unit: "kg" } },
          ],
          hop_additions: aggregate
            ? [
                {
                  name: "Cascade",
                  amount: { value: 18.75, unit: "g" },
                  alpha_acid: { value: 6.25, unit: "%" },
                },
                { name: "Northern Brewer", amount: { value: 20, unit: "g" } },
                {
                  name: "Cascade",
                  amount: { value: 0.04375, unit: "kg" },
                  alpha_acid: { value: 6.25, unit: "%" },
                },
                {
                  name: "Cascade",
                  amount: { value: 10, unit: "g" },
                  alpha_acid: { value: 7, unit: "%" },
                },
                { name: "Cascade", amount: { value: 2, unit: "g" } },
              ]
            : [{ name: "Cascade", amount: { value: 20, unit: "g" } }],
          culture_additions: [
            { name: "US-05", type: "ale", amount: { value: 11, unit: "g" } },
            { name: "Lactobacillus", type: "lacto", amount: { value: 10, unit: "ml" } },
          ],
        },
      },
    },
  };
  const planned = {
    id: "batch_1",
    brew: { recipe_id: recipe.recipe.id, planned_at: "2026-12-07T10:00:00Z" },
  };
  let batchRevision = 1;
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  const registry = [
    { entity_id: "todo.shopping_list", platform: "local_todo", disabled_by: null },
    { entity_id: "todo.groceries", platform: "shopping_list", disabled_by: null },
  ];
  const addItem = vi.fn<(item: string) => Promise<void>>().mockResolvedValue(undefined);
  const beforeRead = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const callWS = vi.fn(async (message: { type: string; service_data?: { item: string } }) => {
    switch (message.type) {
      case "brewery/batches/list":
        return [
          {
            batch_id: planned.id,
            recipe_id: recipe.recipe.id,
            recipe_name: recipe.recipe.beerjson.name,
            planned_at: planned.brew.planned_at,
            status: "planned",
            revision: 1,
          },
        ];
      case "brewery/batches/get":
        await beforeRead();
        return structuredClone({
          batch: planned,
          revision: batchRevision,
          effective_recipe: {
            ...recipe.recipe,
            beerjson: {
              ...recipe.recipe.beerjson,
              ingredients: ingredients ?? {
                ...recipe.recipe.beerjson.ingredients,
                fermentable_additions: [
                  ...recipe.recipe.beerjson.ingredients.fermentable_additions,
                  { name: "Pale Ale", type: "grain", amount: { value: 250, unit: "g" } },
                  { name: "Pale ale", type: "grain", amount: { value: 1, unit: "kg" } },
                  { name: "Pale Ale ", type: "grain", amount: { value: 2, unit: "kg" } },
                ],
                culture_additions: [
                  ...recipe.recipe.beerjson.ingredients.culture_additions,
                  { name: "US-05", type: "ale", amount: { value: 0.0015, unit: "kg" } },
                  { name: "US-05", type: "ale", amount: { value: 20, unit: "ml" } },
                  { name: "US-05", type: "ale", amount: { value: 1, unit: "gal" } },
                  { name: "US-05", type: "ale", amount: { value: 1, unit: "igal" } },
                  { name: "Pale Ale", type: "ale", amount: { value: 4, unit: "kg" } },
                ],
              },
            },
          },
        });
      case "brewery/recipes/list":
        return [recipeEntry(recipe)];
      case "brewery/recipes/get":
        await beforeRead();
        return structuredClone(recipe);
      case "config/entity_registry/list":
        return registry;
      case "call_service":
        return addItem(message.service_data!.item);
    }
  });
  const client = callWS as HomeAssistant["callWS"];
  function mount() {
    if (!session) return mountCatalog(client);
    const card = document.createElement("brewery-card") as CardElement;
    card.layout = "panel";
    card.preview = false;
    card.setConfig({ navigation_history: false });
    document.body.append(card);
    return card;
  }
  let card = mount();
  const root = card.shadowRoot!;
  const setState = (state: string, nextLanguage = language, numberFormat = "language") => {
    card.hass = {
      language: nextLanguage,
      ...(session && { user: { id: session, is_admin: false } }),
      locale: { number_format: numberFormat },
      connection,
      callWS: client,
      states: { "todo.groceries": { state }, "todo.shopping_list": { state: "0" } },
    };
  };
  setState(state);
  const open = async (section: "recipes" | "batches") => {
    const selector = section === "recipes" ? ".recipes button" : ".batches ha-list-item-button";
    await vi.waitFor(() => expect(root.querySelector(selector)).not.toBeNull());
    root.querySelector<HTMLElement>(selector)!.click();
    await vi.waitFor(() => expect(root.querySelector("ha-expansion-panel")?.header).toBeTruthy());
    if (section === "batches") root.getElementById("batch-tab-ingredients")!.click();
    await nextTick();
    const purchases = root.querySelector("ha-expansion-panel")!;
    expect(purchases.expanded).toBe(false);
    purchases.expanded = true;
    return purchases;
  };
  function disconnect() {
    connection.connected = false;
    connection.dispatchEvent(new Event("disconnected"));
  }
  function ready() {
    batchRevision++;
    connection.connected = true;
    connection.dispatchEvent(new Event("ready"));
  }
  return {
    card,
    root,
    openRecipe: () => open("recipes"),
    openBatch: () => open("batches"),
    addItem,
    callWS,
    setState,
    beforeRead,
    disconnect,
    ready,
    reconnect: async () => {
      disconnect();
      await nextTick();
      ready();
    },
    replace: async () => {
      connection.connected = false;
      connection.dispatchEvent(new Event("disconnected"));
      card.remove();
      card = mount();
      connection.connected = true;
      setState(state);
      const next = card.shadowRoot!;
      await vi.waitFor(() => expect(next.getElementById("batch-tab-ingredients")).toBeTruthy());
      next.getElementById("batch-tab-ingredients")!.click();
      await nextTick();
      return next.querySelector("ha-expansion-panel")!;
    },
    changeIngredients: () => {
      recipe.recipe.beerjson.ingredients.fermentable_additions[0].amount.value = 6;
    },
  };
}

function editPurchase(purchases: HTMLElement, quantity: string) {
  const malt = purchases.querySelector<HTMLInputElement>('input[inputmode="decimal"]')!;
  malt.value = quantity;
  malt.dispatchEvent(new Event("input"));
}

it.each(["recipe", "batch"] as const)(
  "counts and sends only the four selected rows in the compact %s shopping editor",
  async (source) => {
    const { openRecipe, openBatch, addItem } = mountShopping(
      "0",
      false,
      "ru",
      undefined,
      compactShoppingIngredients,
    );
    const purchases = await (source === "recipe" ? openRecipe() : openBatch());
    const inputs = purchases.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]');
    const choices = purchases.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    const send = purchases.querySelector("ha-button")!;
    expect(send.textContent).toContain("(5)");
    expect([...inputs].map(({ value }) => value)).toEqual(["5", "1", "20", "100", "11"]);
    expect(inputs[3].getAttribute("aria-label")).toContain("Cascade (5,7 % AA)");
    choices[4].click();
    inputs[3].value = "110,5";
    inputs[3].dispatchEvent(new Event("input"));
    await nextTick();
    expect(send.textContent).toContain("(4)");
    expect(inputs[4].disabled).toBe(true);
    send.click();
    await vi.waitFor(() => expect(send.textContent).toContain("(0)"));
    expect(send.disabled).toBe(true);
    expect(addItem.mock.calls).toEqual([
      ["Солод Pale Ale — 5 кг"],
      ["Солод Munich — 1 кг"],
      ["Хмель Northern Brewer (8,5 % AA) — 20 г"],
      ["Хмель Cascade (5,7 % AA) — 110,5 г"],
    ]);
  },
);

it.each(["recipe", "batch"] as const)(
  "retains only the edited failed purchase through a %s refresh",
  async (source) => {
    const { root, openRecipe, openBatch, addItem, reconnect, changeIngredients, callWS } =
      mountShopping("0", true);
    const purchases = await (source === "recipe" ? openRecipe() : openBatch());
    const choices = purchases.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    const inputs = purchases.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]');
    const hop = source === "recipe" ? 1 : 3;
    for (const [index, choice] of choices.entries()) {
      if (index !== 0 && index !== hop) choice.click();
    }
    inputs[hop].value = "63,125";
    inputs[hop].dispatchEvent(new Event("input"));
    await nextTick();
    addItem.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Unavailable"));
    purchases.querySelector("ha-button")!.click();
    await vi.waitFor(() => expect(purchases.querySelector('[role="alert"]')).not.toBeNull());

    if (source === "batch") {
      const reads = callWS.mock.calls.length;
      root.getElementById("batch-tab-overview")!.click();
      await nextTick();
      expect(root.getElementById("batch-panel-ingredients")!.style.display).toBe("none");
      root.getElementById("batch-tab-ingredients")!.click();
      await nextTick();
      expect(root.querySelector("ha-expansion-panel")).toBe(purchases);
      expect(callWS.mock.calls).toHaveLength(reads);
    }
    await reconnect();
    const remounted = await vi.waitFor(() => {
      const current = root.querySelector("ha-expansion-panel");
      expect(current).toBe(purchases);
      expect(current?.querySelector('[role="alert"]')?.textContent).toContain("Failed: 1");
      expect(current?.querySelector("ha-button")?.disabled).toBe(false);
      return current!;
    });
    const remaining = [...remounted.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(remaining.map(({ checked }) => checked)).toEqual(
      remaining.map((_, index) => index === hop),
    );
    expect(
      remounted.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]')[hop].value,
    ).toBe("63,125");
    expect(addItem).toHaveBeenCalledTimes(2);
    remounted.querySelector("ha-button")!.click();
    await vi.waitFor(() => expect(remaining[hop].checked).toBe(false));
    expect(addItem.mock.calls.slice(1)).toEqual([
      ["Hops: Cascade (6.25 % AA) — 63.125 g"],
      ["Hops: Cascade (6.25 % AA) — 63.125 g"],
    ]);

    changeIngredients();
    await reconnect();
    await vi.waitFor(() => {
      const current = root.querySelector("ha-expansion-panel");
      expect(current).not.toBe(remounted);
      const fresh = current!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      expect(fresh).toHaveLength(choices.length);
      expect([...fresh].every(({ checked }) => checked)).toBe(true);
    });
    expect(addItem).toHaveBeenCalledTimes(3);
  },
);

it.each(["recipe", "batch"] as const)(
  "keeps the %s shopping editor focused during stale reads and explicit Retry",
  async (source) => {
    const { root, openRecipe, openBatch, beforeRead, disconnect, ready, callWS, addItem } =
      mountShopping("0", false, "en", undefined, compactShoppingIngredients);
    const panel = await (source === "recipe" ? openRecipe() : openBatch());
    const inputs = panel.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]');
    const yeast = panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[4];
    const cascade = inputs[3];
    const send = panel.querySelector("ha-button")!;
    cascade.value = "110,5";
    cascade.dispatchEvent(new Event("input"));
    yeast.click();
    cascade.focus();
    await nextTick();

    function checkStaleEditor(focus: Element) {
      expect(panel.isConnected).toBe(true);
      expect(panel.expanded).toBe(true);
      expect(root.activeElement).toBe(focus);
      expect(cascade.value).toBe("110,5");
      expect(cascade.disabled).toBe(false);
      expect(yeast.checked).toBe(false);
      expect(send.disabled).toBe(true);
      send.click();
      expect(addItem).not.toHaveBeenCalled();
    }

    const read = Promise.withResolvers<void>();
    beforeRead.mockReturnValueOnce(read.promise);
    const reads = beforeRead.mock.calls.length;
    disconnect();
    await nextTick();
    expect(beforeRead).toHaveBeenCalledTimes(reads);
    checkStaleEditor(cascade);
    ready();
    await vi.waitFor(() => expect(beforeRead).toHaveBeenCalledTimes(reads + 1));
    checkStaleEditor(cascade);
    read.resolve();
    await vi.waitFor(() => expect(send.disabled).toBe(false));
    expect(root.activeElement).toBe(cascade);

    beforeRead.mockRejectedValueOnce(new Error("Read refused"));
    disconnect();
    await nextTick();
    ready();
    await nextTick();
    const retry = await vi.waitFor(() => {
      const action = [...root.querySelectorAll("ha-button")].find(
        (button) => button.textContent?.trim() === "Retry",
      );
      expect(action).toBeTruthy();
      return action!;
    });
    checkStaleEditor(cascade);
    const retryRead = Promise.withResolvers<void>();
    beforeRead.mockReturnValueOnce(retryRead.promise);
    retry.click();
    await vi.waitFor(() => expect(beforeRead).toHaveBeenCalledTimes(reads + 3));
    const destination =
      source === "batch" ? root.querySelector<HTMLElement>("#batch-tab-overview")! : inputs[0];
    destination.focus();
    if (source === "batch") destination.click();
    await nextTick();
    checkStaleEditor(destination);
    retryRead.resolve();
    await vi.waitFor(() => expect(send.disabled).toBe(false));
    expect(root.activeElement).toBe(destination);
    if (source === "batch") root.querySelector<HTMLElement>("#batch-tab-ingredients")!.click();
    await nextTick();
    expect(panel.expanded).toBe(true);
    expect(cascade.value).toBe("110,5");
    expect(yeast.checked).toBe(false);
    expect(callWS.mock.calls.some(([{ type }]) => type === "config/entity_registry/list")).toBe(
      false,
    );
  },
);

it("restores known batch purchases in a replacement card and keeps late results isolated", async () => {
  const mock = mountShopping("0", true, "en", "brew-214-shopping");
  const purchases = await mock.openBatch();
  const boxes = (panel: HTMLElement) => [
    ...panel.querySelectorAll<HTMLInputElement>("input[type=checkbox]"),
  ];
  const fields = (panel: HTMLElement) =>
    panel.querySelectorAll<HTMLInputElement>("input[inputmode=decimal]");
  for (const [index, box] of boxes(purchases).entries()) {
    if (index !== 0 && index !== 3) box.click();
  }
  fields(purchases)[3].value = "63,125";
  fields(purchases)[3].dispatchEvent(new Event("input"));
  await nextTick();
  mock.addItem
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce({ code: "service_exception" });
  purchases.querySelector("ha-button")!.click();
  await vi.waitFor(() => expect(purchases.textContent).toContain("Failed: 1"));
  const restored = await mock.replace();
  expect(purchases.isConnected).toBe(false);
  expect(restored.textContent).toContain("Failed: 1");
  expect(fields(restored)[3].value).toBe("63,125");
  expect(boxes(restored).flatMap((box, index) => (box.checked ? [index] : []))).toEqual([3]);
  expect(mock.addItem).toHaveBeenCalledTimes(2);
  const late = Promise.withResolvers<void>();
  mock.addItem.mockReturnValueOnce(late.promise);
  restored.querySelector("ha-button")!.click();
  await vi.waitFor(() => expect(mock.addItem).toHaveBeenCalledTimes(3));
  expect(mock.addItem.mock.calls[2]).toEqual(mock.addItem.mock.calls[1]);

  const unknown = await mock.replace();
  expect(unknown.textContent).toContain("did not confirm");
  expect(unknown.textContent).not.toContain("Failed: 1");
  expect(unknown.querySelector("ha-button")?.disabled).toBe(true);
  mock.changeIngredients();
  const changed = await mock.replace();
  late.resolve();
  await nextTick();
  expect(boxes(changed).every((box) => box.checked)).toBe(true);
  expect(changed.textContent).not.toContain("did not confirm");
  expect(mock.addItem).toHaveBeenCalledTimes(3);
});

it("updates the AA display and outgoing AA when locale changes without rewriting input", async () => {
  const { openRecipe, setState, addItem } = mountShopping("0", true, "ru");
  const purchases = await openRecipe();
  const inputs = purchases.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]');
  inputs[1].value = "63,125";
  inputs[1].dispatchEvent(new Event("input"));
  expect(purchases.textContent).toContain("Cascade (6,25 % AA)");
  setState("0", "en", "decimal_comma");
  await nextTick();
  expect(purchases.textContent).toContain("Cascade (6,25 % AA)");
  setState("0", "en", "comma_decimal");
  await vi.waitFor(() => expect(purchases.textContent).toContain("Cascade (6.25 % AA)"));
  expect(inputs[1].value).toBe("63,125");
  purchases.querySelector("ha-button")!.click();
  await vi.waitFor(() =>
    expect(addItem).toHaveBeenCalledWith("Hops: Cascade (6.25 % AA) — 63.125 g"),
  );
});

it("sends edited purchases and retries only failed rows on explicit request", async () => {
  const { root, openRecipe, addItem, callWS } = mountShopping();
  const firstItem = Promise.withResolvers<void>();
  addItem.mockReturnValueOnce(firstItem.promise).mockRejectedValueOnce(new Error("Unavailable"));
  const purchases = await openRecipe();
  expect(purchases.textContent).not.toContain("Dextrose");
  expect(purchases.textContent).not.toContain("Lactobacillus");
  expect(addItem).not.toHaveBeenCalled();
  expect(purchases.querySelector<HTMLInputElement>('input[inputmode="decimal"]')?.value).toBe("5");
  editPurchase(purchases, "2,125");
  purchases.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1].click();
  await nextTick();

  const send = purchases.querySelector("ha-button")!;
  send.click();
  await vi.waitFor(() => expect(addItem).toHaveBeenCalledTimes(1));
  purchases.expanded = false;
  await nextTick();
  purchases.expanded = true;
  await nextTick();
  expect(send.disabled).toBe(true);
  expect(purchases.querySelector<HTMLInputElement>('input[inputmode="decimal"]')?.value).toBe(
    "2,125",
  );
  expect(purchases.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1].checked).toBe(
    false,
  );
  expect(addItem).toHaveBeenCalledTimes(1);
  send.click();
  firstItem.resolve();
  await vi.waitFor(() =>
    expect(purchases.querySelector('[role="alert"]')?.textContent).toContain("Failed: 1"),
  );
  expect(addItem.mock.calls).toEqual([["Malt: Pale Ale — 2.125 kg"], ["Yeast: US-05 — 11 g"]]);
  expect(callWS).toHaveBeenCalledWith({
    type: "call_service",
    domain: "todo",
    service: "add_item",
    target: { entity_id: "todo.groceries" },
    service_data: { item: "Malt: Pale Ale — 2.125 kg" },
  });
  send.click();
  await vi.waitFor(() =>
    expect(purchases.querySelector('[role="status"]')?.textContent).toContain("Added: 1"),
  );
  expect(addItem.mock.calls.at(-1)).toEqual(["Yeast: US-05 — 11 g"]);

  root.querySelector("ha-button")!.click();
  await openRecipe();
  expect(addItem).toHaveBeenCalledTimes(3);
});

it("sends a combined hop once and retries only the unconfirmed AA variant", async () => {
  const { openRecipe, addItem } = mountShopping("0", true, "ru");
  const purchases = await openRecipe();
  const inputs = purchases.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]');
  const choices = purchases.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  expect([...inputs].map(({ value }) => value)).toEqual(["5", "62,5", "20", "10", "2", "11"]);
  expect(purchases.textContent).toContain("Cascade (6,25 % AA)");
  expect(purchases.textContent).toContain("Cascade (7 % AA)");
  for (const index of [0, 2, 4, 5]) choices[index].click();

  const send = purchases.querySelector("ha-button")!;
  for (const value of ["", "0", "abc", "-1"]) {
    inputs[1].value = value;
    inputs[1].dispatchEvent(new Event("input"));
    await nextTick();
    expect(send.disabled).toBe(true);
    send.click();
  }
  expect(addItem).not.toHaveBeenCalled();

  inputs[1].value = "63.125";
  inputs[1].dispatchEvent(new Event("input"));
  await nextTick();
  addItem.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Unavailable"));
  send.click();
  await vi.waitFor(() => expect(purchases.querySelector('[role="alert"]')).not.toBeNull());
  expect(addItem.mock.calls.map(([item]) => item)).toEqual([
    expect.stringMatching(/Cascade \(6,25 % AA\).*63,125/),
    expect.stringMatching(/Cascade \(7 % AA\).*10/),
  ]);
  expect(choices[1].checked).toBe(false);
  expect(inputs[1].disabled).toBe(true);
  expect(choices[3].checked).toBe(true);

  send.click();
  await vi.waitFor(() => expect(choices[3].checked).toBe(false));
  expect(addItem).toHaveBeenCalledTimes(3);
  expect(addItem.mock.calls[2]).toEqual(addItem.mock.calls[1]);
});

it("sends purchases from the effective recipe of a saved batch", async () => {
  const { openBatch, addItem, callWS } = mountShopping("0", true);
  const purchases = await openBatch();
  expect(purchases.header).toBe("Shopping list");
  purchases.querySelector("ha-button")!.click();
  await vi.waitFor(() => expect(addItem).toHaveBeenCalledTimes(10));
  expect(addItem.mock.calls).toEqual([
    ["Malt: Pale Ale — 5.25 kg"],
    ["Malt: Pale ale — 1 kg"],
    ["Malt: Pale Ale  — 2 kg"],
    ["Hops: Cascade (6.25 % AA) — 62.5 g"],
    ["Hops: Northern Brewer — 20 g"],
    ["Hops: Cascade (7 % AA) — 10 g"],
    ["Hops: Cascade — 2 g"],
    ["Yeast: US-05 — 12.5 g"],
    ["Yeast: US-05 — 8,351.501784 mL"],
    ["Yeast: Pale Ale — 4 kg"],
  ]);
  expect(callWS.mock.calls.some(([{ type }]) => type === "brewery/recipes/get")).toBe(false);
});

it("keeps all purchases selected while Shopping List is unavailable", async () => {
  const { openRecipe, addItem, setState } = mountShopping("unavailable");
  const purchases = await openRecipe();
  purchases.querySelector("ha-button")!.click();
  await vi.waitFor(() =>
    expect(purchases.querySelector('[role="alert"]')?.textContent).toContain(
      "Shopping list is unavailable",
    ),
  );
  expect(addItem).not.toHaveBeenCalled();
  expect(purchases.querySelectorAll('input[type="checkbox"]:checked')).toHaveLength(3);
  expect(purchases.querySelector('[role="status"]')).toBeNull();

  setState("0");
  await nextTick();
  expect(addItem).not.toHaveBeenCalled();
});

it("stops a purchase series when Shopping List becomes unavailable", async () => {
  const { openRecipe, addItem, setState } = mountShopping();
  addItem.mockImplementationOnce(async () => setState("unavailable"));
  const purchases = await openRecipe();
  purchases.querySelector("ha-button")!.click();
  await vi.waitFor(() =>
    expect(purchases.querySelector('[role="alert"]')?.textContent).toContain(
      "Shopping list is unavailable",
    ),
  );
  expect(addItem.mock.calls).toEqual([["Malt: Pale Ale — 5 kg"]]);
  expect(purchases.querySelectorAll('input[type="checkbox"]:checked')).toHaveLength(2);
});

async function openPreparation(
  calls: (message: { type: string }) => Promise<unknown>,
  initiallyWaterOnly = false,
) {
  const planned = {
    id: "batch_1",
    brew: { recipe_id: stout.recipe.id, planned_at: "2026-12-07T10:00:00Z" },
  };
  const ice = "freeze_prechiller_ice";
  const water = "collect_ro_water";
  const request = {
    type: "brewery/batches/send_preparation",
    batch_id: planned.id,
    expected_revision: 4,
    expected_recipe_revision: 2,
  };
  let revision = 4;
  let prechiller = !initiallyWaterOnly;
  let dueDate = "2026-12-03";
  let volume = 26.125;
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  const callWS = vi.fn(async (message: { type: string }) => {
    switch (message.type) {
      case "brewery/recipes/list":
        return [recipeEntry(stout)];
      case "brewery/batches/list":
        return [
          {
            batch_id: planned.id,
            recipe_id: stout.recipe.id,
            recipe_name: stout.recipe.beerjson.name,
            planned_at: planned.brew.planned_at,
            status: "planned",
            revision: 1,
          },
        ];
      case "brewery/batches/get":
        return {
          batch: planned,
          recipe_name: stout.recipe.beerjson.name,
          revision,
          recipe_revision: 2,
          suggest_ice: prechiller,
          preparation_tasks: [
            ...(prechiller ? [{ kind: ice, recipe_name: "Porter {A}", due_date: dueDate }] : []),
            { kind: water, recipe_name: "Porter {A}", water_l: volume },
          ],
        };
      case request.type:
        return calls(message);
    }
    throw new Error(message.type);
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
  card.hass = {
    language: "en",
    user: { is_admin: true },
    connection,
    callWS: callWS as HomeAssistant["callWS"],
  };
  const root = card.shadowRoot!;
  await vi.waitFor(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
  const panel = await vi.waitFor(() => {
    const found = [...root.querySelectorAll<ExpansionPanel>("ha-expansion-panel")].find(
      (panel) => panel.header === "Preparation tasks",
    );
    expect(found).toBeTruthy();
    return found!;
  });
  return {
    panel,
    root,
    request,
    ice,
    water,
    async refresh(next?: { prechiller?: boolean; dueDate?: string; volume?: number }) {
      prechiller = next?.prechiller ?? prechiller;
      dueDate = next?.dueDate ?? dueDate;
      volume = next?.volume ?? volume;
      const reads = callWS.mock.calls.filter(([{ type }]) => type === "brewery/batches/get").length;
      revision++;
      connection.dispatchEvent(new Event("disconnected"));
      connection.dispatchEvent(new Event("ready"));
      await vi.waitFor(() =>
        expect(
          callWS.mock.calls.filter(([{ type }]) => type === "brewery/batches/get"),
        ).toHaveLength(reads + 1),
      );
      await nextTick();
    },
  };
}

it("sends selected preparation from a saved plan and retries only failed rows", async () => {
  const calls = vi
    .fn()
    .mockResolvedValueOnce({
      entity_id: "todo.brewery",
      added: ["freeze_prechiller_ice"],
      failed: ["collect_ro_water"],
      uncertain: [],
    })
    .mockResolvedValueOnce({
      entity_id: "todo.renamed",
      added: ["collect_ro_water"],
      failed: [],
      uncertain: [],
    });
  const { panel, root, request, ice, water } = await openPreparation(calls);
  const button = () => panel.querySelector("ha-button")!;
  const [iceBox, waterBox] = panel.querySelectorAll<HTMLInputElement>("input[type=checkbox]");
  expect(iceBox.checked).toBe(true);
  expect(waterBox.checked).toBe(true);
  expect(panel.querySelector("time")?.dateTime).toBe("2026-12-03");
  expect(panel.textContent).toContain("Porter {A}");
  expect(root.textContent).toContain("Freeze ice for the pre-chiller 3–4 days");

  iceBox.click();
  waterBox.click();
  await nextTick();
  expect(button().disabled).toBe(true);
  button().click();
  expect(calls).not.toHaveBeenCalled();

  iceBox.click();
  waterBox.click();
  await nextTick();
  button().click();
  await vi.waitFor(() => expect(button().textContent).toContain("Retry failed items"));
  expect(calls.mock.calls).toEqual([[{ ...request, selected: [ice, water] }]]);
  expect(iceBox.disabled).toBe(true);
  expect(waterBox.checked).toBe(true);
  expect(panel.querySelector('[role="alert"]')?.textContent).toContain("Some items");
  expect(panel.querySelector("a")?.getAttribute("href")).toBe("/todo?entity_id=todo.brewery");
  root.getElementById("batch-tab-ingredients")!.click();
  await nextTick();
  root.getElementById("batch-tab-overview")!.click();
  await nextTick();
  expect(panel.isConnected).toBe(true);
  expect(button().textContent).toContain("Retry failed items");
  expect(calls).toHaveBeenCalledOnce();

  button().click();
  await vi.waitFor(() =>
    expect(panel.querySelector('[role="status"]')?.textContent).toContain("2 items added"),
  );
  expect(calls.mock.calls[1]).toEqual([{ ...request, selected: [water] }]);
  expect(panel.querySelector("a")?.getAttribute("href")).toBe("/todo?entity_id=todo.renamed");
  expect(panel.querySelector('[role="alert"]')).toBeNull();
});

it("adds new preparation tasks without repeating stable confirmations and isolates late outcomes", async () => {
  const late = Promise.withResolvers<unknown>();
  const calls = vi
    .fn()
    .mockResolvedValueOnce({ added: ["collect_ro_water"], failed: [], uncertain: [] })
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce({
      added: ["freeze_prechiller_ice"],
      failed: ["collect_ro_water"],
      uncertain: [],
    });
  const { panel, refresh, request, ice } = await openPreparation(calls, true);
  const send = () => panel.querySelector("ha-button")!;
  const rows = () => [...panel.querySelectorAll("li")];
  send().click();
  await vi.waitFor(() => expect(send()).toBeNull());
  await refresh();
  expect(calls).toHaveBeenCalledOnce();
  await refresh({ prechiller: true });
  await vi.waitFor(() => expect(send()?.disabled).toBe(false));
  expect(rows()[1].querySelector("input")).toMatchObject({ checked: false, disabled: true });
  send().click();
  await vi.waitFor(() =>
    expect(calls.mock.calls[1]).toEqual([{ ...request, expected_revision: 6, selected: [ice] }]),
  );
  await refresh({ dueDate: "2026-12-04", volume: 31 });
  late.resolve({ added: [ice], failed: [], uncertain: [] });
  await vi.waitFor(() => expect(send()?.disabled).toBe(false));
  expect(rows().map((row) => row.querySelector("input")?.checked)).toEqual([true, true]);
  send().click();
  await vi.waitFor(() => expect(panel.textContent).toContain("Some items"));
  await refresh({ volume: 32 });
  expect(rows()[0].querySelector("input")).toMatchObject({ checked: false, disabled: true });
  await vi.waitFor(() =>
    expect(rows()[1].querySelector("input")).toMatchObject({ checked: true, disabled: false }),
  );
  expect(panel.textContent).not.toContain("Some items");
  expect(calls).toHaveBeenCalledTimes(3);
});

it.each([true, false])(
  "excludes unconfirmed ice from retry when water succeeds = %s",
  async (waterAdded) => {
    const calls = vi
      .fn()
      .mockResolvedValueOnce({
        entity_id: "todo.brewery",
        added: waterAdded ? ["collect_ro_water"] : [],
        failed: waterAdded ? [] : ["collect_ro_water"],
        uncertain: ["freeze_prechiller_ice"],
      })
      .mockResolvedValueOnce({
        entity_id: "todo.brewery",
        added: ["collect_ro_water"],
        failed: [],
        uncertain: [],
      });
    const { panel, request, ice, water } = await openPreparation(calls);
    panel.querySelector("ha-button")!.click();
    await vi.waitFor(() => {
      expect(panel.textContent).toContain("Outcome unconfirmed");
      expect(panel.textContent).toContain("Check the preparation list");
    });
    const [iceRow, waterRow] = panel.querySelectorAll("li");
    expect(iceRow.textContent).toContain("Outcome unconfirmed");
    expect(iceRow.querySelector("input")).toMatchObject({ disabled: true, checked: false });
    expect(panel.querySelector("a")?.getAttribute("href")).toBe("/todo?entity_id=todo.brewery");
    expect(calls.mock.calls).toEqual([[{ ...request, selected: [ice, water] }]]);
    const retry = panel.querySelector("ha-button");
    if (waterAdded) {
      expect(retry).toBeNull();
      expect(waterRow.textContent).toContain("Added");
    } else {
      expect(retry?.textContent).toContain("Retry failed items");
      retry!.click();
      await vi.waitFor(() => expect(waterRow.textContent).toContain("Added"));
      expect(calls.mock.calls[1]).toEqual([{ ...request, selected: [water] }]);
      expect(iceRow.textContent).toContain("Outcome unconfirmed");
    }
  },
);

it("keeps water unconfirmed after a lost response and sends only new ice after refresh", async () => {
  const calls = vi
    .fn()
    .mockRejectedValueOnce(new Error("Connection lost"))
    .mockResolvedValueOnce({ added: ["freeze_prechiller_ice"], failed: [], uncertain: [] });
  const { panel, refresh, request, ice, water } = await openPreparation(calls, true);
  panel.querySelector("ha-button")!.click();
  await vi.waitFor(() => {
    expect(panel.querySelector('[role="alert"]')?.textContent).toContain(
      "Check the preparation list",
    );
    expect(panel.textContent).not.toContain("Adding preparation tasks…");
  });
  const waterRow = panel.querySelector("li")!;
  expect(panel.querySelector("a")?.getAttribute("href")).toBe("/todo");
  expect(calls.mock.calls).toEqual([[{ ...request, selected: [water] }]]);

  await refresh({ prechiller: true });
  await vi.waitFor(() => expect(panel.querySelector("ha-button")?.disabled).toBe(false));
  const [iceRow, unchangedWater] = panel.querySelectorAll("li");
  expect(unchangedWater).toBe(waterRow);
  expect(unchangedWater.textContent).toContain("Outcome unconfirmed");
  expect(unchangedWater.querySelector("input")).toMatchObject({ checked: false, disabled: true });
  expect(iceRow.querySelector("input")).toMatchObject({ checked: true, disabled: false });
  expect(panel.querySelector("a")?.getAttribute("href")).toBe("/todo");
  expect(calls).toHaveBeenCalledTimes(1);

  panel.querySelector("ha-button")!.click();
  await vi.waitFor(() => expect(iceRow.textContent).toContain("Added"));
  expect(calls.mock.calls[1]).toEqual([{ ...request, expected_revision: 5, selected: [ice] }]);
  expect(waterRow.textContent).toContain("Outcome unconfirmed");
  expect(panel.querySelector("a")?.getAttribute("href")).toBe("/todo");
});

async function mountWaterProfileEditor(write?: (message: unknown) => Promise<unknown>) {
  const recipe = {
    ...stout,
    recipe: {
      ...stout.recipe,
      beerjson: {
        ...stout.recipe.beerjson,
        ingredients: {
          fermentable_additions: [
            { ...stout.recipe.beerjson.ingredients.fermentable_additions[0], type: "grain" },
          ],
        },
      },
    },
    water: {
      targets: { sulfate: 150, chloride: 50, calcium: 80.005 },
      author: [{ name: "Sparge water", values: { sulfate: 40.5, sodium: 0 }, diagnostics: {} }],
      catalog: [
        {
          name: "pale_hoppy",
          kind: "functional",
          styles: [],
          diagnostics: { ratio: 3, chloride_sulfate: 200 },
          values: { sulfate: 150, chloride: 50, calcium: 80 },
          matches_style: true,
        },
        {
          name: "pilsen",
          kind: "historical",
          styles: [{ edition: 2021, code: "3A", name: "Czech Pale Lager" }],
          diagnostics: { total: 817, alkalinity: 10.722, chloride_sulfate: 700 },
          values: {
            calcium: 51,
            magnesium: 5,
            sodium: 0,
            chloride: 0,
            sulfate: 700,
            bicarbonate: 61,
          },
        },
      ],
    },
  };
  const firstDiagnosis = Promise.withResolvers<Record<string, number>>();
  let diagnosisCount = 0;
  const callWS = vi.fn(async (message: { type: string; values?: Record<string, number> }) => {
    switch (message.type) {
      case "brewery/batches/list":
        return [];
      case "brewery/recipes/list":
        return [recipeEntry(recipe)];
      case "brewery/recipes/get":
        return recipe;
      case "brewery/recipes/diagnose_water_targets":
        return ++diagnosisCount === 1 ? firstDiagnosis.promise : { sulfate: 30 };
      case "brewery/recipes/set_water_targets":
        if (write) await write(message);
        return {
          revision: 2,
          recipe: {
            ...recipe.recipe,
            target_ions: { unit: "mg/l", values: message.values },
          },
        };
    }
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
  const root = card.shadowRoot!;
  await vi.waitFor(() => root.querySelector<HTMLElement>(".recipes button")!.click());
  await vi.waitFor(() => expect(root.querySelector("ha-expansion-panel")).toBeTruthy());
  const editor = [...root.querySelectorAll("ha-expansion-panel")].find(
    (panel) => panel.header === "Water profile",
  )!;
  const actions = root.querySelector(".planning-actions")!;
  const shopping = [...root.querySelectorAll("ha-expansion-panel")].find(
    (panel) => panel.header === "Shopping list",
  )!;
  expect(editor.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(shopping.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  shopping.expanded = true;
  const expand = async (expanded: boolean) => {
    editor.dispatchEvent(new CustomEvent("expanded-will-change", { detail: { expanded } }));
    await nextTick();
    if (expanded) expect(editor.querySelector("form")).toBeTruthy();
    editor.expanded = expanded;
    editor.dispatchEvent(new CustomEvent("expanded-changed", { detail: { expanded } }));
    await nextTick();
  };
  const tab = async (label: string) => {
    [...editor.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      .find((button) => button.textContent?.trim() === label)!
      .click();
    await nextTick();
  };
  const saveButton = () =>
    editor.querySelector(
      ".actions ha-button[appearance=filled]",
    ) as HTMLElementTagNameMap["ha-button"];
  const save = async () => {
    saveButton().click();
    await nextTick();
  };
  const requests = (suffix: string) =>
    callWS.mock.calls.filter(([message]) => message.type.endsWith(suffix));
  const choose = async (index: number) => {
    editor.querySelectorAll<HTMLInputElement>('input[type="radio"]')[index].click();
    await nextTick();
  };
  const input = (index: number) =>
    editor.querySelectorAll<HTMLInputElement>('input[type="text"]')[index];
  return { recipe, editor, expand, tab, save, saveButton, requests, choose, input, firstDiagnosis };
}

it("keeps recipe water selection and the individual draft independent across tabs", async () => {
  const { recipe, editor, expand, tab, save, requests, choose, input, firstDiagnosis } =
    await mountWaterProfileEditor();
  await expand(true);
  expect(editor.querySelector<HTMLInputElement>('input[type="radio"]')?.checked).toBe(true);
  expect(editor.querySelector(".profile-summary")?.textContent).toContain("80.005 mg/l");
  await tab("History");
  await save();
  expect(requests("/set_water_targets")).toHaveLength(0);

  await expand(true);
  await tab("History");
  await choose(0);
  expect(editor.querySelector(".profile-summary")?.textContent).toContain("Pilsen");
  expect(requests("/diagnose_water_targets")).toHaveLength(0);
  await tab("Science");
  await choose(0);
  expect(editor.querySelector(".profile-summary")?.textContent).toContain("80 mg/l");
  await tab("Custom");
  expect(input(0).value).toBe("80");
  await expand(false);
  expect(editor.querySelector("form")).toBeNull();
  expect(requests("/set_water_targets")).toHaveLength(0);

  await expand(true);
  await tab("Custom");
  expect(input(0).value).toBe("80.005");
  editor.querySelector<HTMLButtonElement>(".author ha-button")!.click();
  await nextTick();
  expect(input(2).value).toBe("0");
  expect(input(4).value).toBe("40.5");
  expect(editor.querySelector(".custom > ha-button")).toBeTruthy();
  await vi.waitFor(() => expect(requests("/diagnose_water_targets")).toHaveLength(1));
  input(4).value = "120,5";
  input(4).dispatchEvent(new Event("input"));
  input(0).value = "0";
  input(0).dispatchEvent(new Event("input"));
  await vi.waitFor(() =>
    expect(editor.querySelector(".diagnosis")?.textContent).toContain("Outside tolerance"),
  );

  firstDiagnosis.resolve({});
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(editor.querySelector(".diagnosis")?.textContent).toContain("Outside tolerance");

  await tab("History");
  await choose(0);
  expect(requests("/diagnose_water_targets")).toHaveLength(2);
  await tab("Custom");
  expect(input(4).value).toBe("120,5");
  editor.querySelector<HTMLButtonElement>(".custom > ha-button")!.click();
  await tab("Science");
  await save();
  await vi.waitFor(() =>
    expect(requests("/set_water_targets")[0]?.[0]).toEqual({
      type: "brewery/recipes/set_water_targets",
      recipe_id: recipe.recipe.id,
      expected_revision: recipe.revision,
      values: { sulfate: 120.5, sodium: 0, calcium: 0 },
    }),
  );
});

it("saves only the ions of the explicitly selected replacement water profile", async () => {
  const { recipe, expand, tab, choose, save, requests } = await mountWaterProfileEditor();
  await expand(true);
  await tab("History");
  await choose(0);
  await tab("Science");
  await choose(0);
  await save();
  await vi.waitFor(() =>
    expect(requests("/set_water_targets")[0]?.[0]).toEqual({
      type: "brewery/recipes/set_water_targets",
      recipe_id: recipe.recipe.id,
      expected_revision: recipe.revision,
      values: { calcium: 80, sulfate: 150, chloride: 50 },
    }),
  );
  expect(requests("/set_water_targets")).toHaveLength(1);
});

it("retries a rejected water profile only after another explicit activation", async () => {
  const first = Promise.withResolvers<void>();
  const write = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(undefined);
  const { editor, expand, tab, choose, save, saveButton, requests } =
    await mountWaterProfileEditor(write);
  expect(editor.secondary).toBe("Pale hoppy");
  await expand(true);
  await tab("History");
  await choose(0);
  expect(editor.secondary).toBe("Pale hoppy");
  await save();
  expect(saveButton().disabled).toBe(true);
  await save();
  expect(write).toHaveBeenCalledTimes(1);
  expect(editor.secondary).toBe("Pale hoppy");
  first.reject(new Error("Rejected"));
  await vi.waitFor(() => expect(editor.querySelector("[role=alert]")).toBeTruthy());
  expect(saveButton().disabled).toBe(false);
  expect(write).toHaveBeenCalledTimes(1);
  await save();
  await vi.waitFor(() => expect(editor.querySelector("form")).toBeNull());
  expect(editor.secondary).toBe("Pilsen");
  const attempts = requests("/set_water_targets");
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
});

it("keeps the reopened water editor diagnosis when the closed editor responds late", async () => {
  const { editor, expand, tab, input, requests, firstDiagnosis } = await mountWaterProfileEditor();
  await expand(true);
  await tab("Custom");
  await vi.waitFor(() => expect(requests("/diagnose_water_targets")).toHaveLength(1));

  await expand(false);
  expect(editor.querySelector("form")).toBeNull();
  await expand(true);
  await tab("Custom");
  input(4).value = "120,5";
  input(4).dispatchEvent(new Event("input"));
  const status = () => editor.querySelector('.diagnosis [role="status"]')?.textContent;
  await vi.waitFor(() => expect(status()).toContain("Outside tolerance"));
  expect(requests("/diagnose_water_targets").map(([message]) => message)).toEqual([
    {
      type: "brewery/recipes/diagnose_water_targets",
      values: { calcium: 80.005, sulfate: 150, chloride: 50 },
    },
    {
      type: "brewery/recipes/diagnose_water_targets",
      values: { calcium: 80.005, sulfate: 120.5, chloride: 50 },
    },
  ]);
  const details = editor.querySelector<ExpansionPanel>(".diagnosis ha-expansion-panel")!;
  details.expanded = true;
  const deviations = details.querySelector("ul")?.textContent;
  expect(deviations).toContain("120.5 mg/l");
  expect(deviations).toContain("30 mg/l");

  firstDiagnosis.resolve({});
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(status()).toContain("Outside tolerance");
  expect(editor.querySelector(".diagnosis ha-expansion-panel ul")?.textContent).toBe(deviations);
});

const names = ["mash_water_volume", "sparge_water_volume", "sparge_water_reserve_volume"];
const planningSchema = [
  {
    name: "planned_at",
    label_key: "brew.fields.planned_at",
    required: true,
    selector: { datetime: {} },
  },
  ...names.map((name) => ({
    name,
    label_key: `batch.fields.${name}`,
    required: true,
    selector: { number: { mode: "box", min: 0, step: "any", unit_of_measurement: "l" } },
  })),
];
it.each(["active", "completed", "cancelled"] as const)(
  "closes an open reschedule editor when the refreshed batch is %s",
  async (status) => {
    const planned_at = "2026-12-10T12:15:00Z";
    const planned = {
      batch_id: "batch-reschedule",
      recipe_id: "stout",
      recipe_name: "Dry stout",
      planned_at,
      status: "planned",
      revision: 1,
    };
    let started = false;
    const callWS = vi.fn(async ({ type }: { type: string }) => {
      switch (type) {
        case "brewery/recipes/list":
          return [recipeEntry(stout)];
        case "brewery/batches/list":
          return [started ? { ...planned, status, revision: 2 } : planned];
        case "brewery/batches/get":
          return started
            ? {
                batch: {
                  id: planned.batch_id,
                  brew: {
                    planned_at,
                    started_at: planned_at,
                    recipe: stout.recipe,
                    journal:
                      status === "cancelled"
                        ? [{ type: "transition", to: "cancelled", occurred_at: planned_at }]
                        : [],
                  },
                },
                revision: 2,
                completed_brew: status === "completed",
              }
            : {
                batch: { id: planned.batch_id, brew: { recipe_id: "stout", planned_at } },
                revision: 1,
                edit_form: { schema: planningSchema, data: { planned_at: "2026-12-10T12:15:00" } },
              };
        case "brewery/brews/report":
          return brewReport(2, { batch_id: planned.batch_id });
        default:
          throw new Error(type);
      }
    });
    const connection = Object.assign(new EventTarget(), {
      connected: true,
      async subscribeMessage<T>(receive: (value: T) => void, request: { type: string }) {
        if (request.type === "brewery/brews/subscribe")
          receive({ ...completedBrewWithNote(planned.batch_id, ""), revision: 2 } as T);
        return async () => {};
      },
    });
    const card = mountCatalog(callWS as HomeAssistant["callWS"]);
    const client = {
      language: "en",
      callWS: callWS as HomeAssistant["callWS"],
      config: { time_zone: "UTC" },
      connection,
    };
    card.hass = { ...client, user: { is_admin: false } };
    const root = card.shadowRoot!;
    const dateSummary = () => root.querySelector<HTMLTimeElement>(".planned-start time");
    const action = () =>
      [...root.querySelectorAll<HTMLButtonElement>("ha-dropdown-item")].find(
        (button) => button.textContent?.trim() === "Reschedule",
      );
    const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
    await vi.waitFor(() => expect(row()).toBeTruthy());
    row()!.click();
    await vi.waitFor(() => expect(dateSummary()?.dateTime).toBe(planned_at));
    expect(action()).toBeUndefined();

    card.hass = { ...client, user: { is_admin: true } };
    await vi.waitFor(() => expect(action()).toBeTruthy());
    selectMenuItem(action()!);
    await vi.waitFor(() => expect(root.querySelector("form")).toBeTruthy());
    const staleForm = root.querySelector("form")!;

    started = true;
    connection.dispatchEvent(new Event("disconnected"));
    connection.dispatchEvent(new Event("ready"));
    if (status === "completed") {
      const details = () =>
        [...root.querySelectorAll<HTMLElement>(".report footer ha-button")].find(
          (button) => button.textContent?.trim() === "Batch details",
        );
      await vi.waitFor(() => expect(details()).toBeTruthy());
      expect(root.querySelector("form")).toBeNull();
      details()!.click();
    }
    await vi.waitFor(() => {
      expect(dateSummary()?.dateTime).toBe(planned_at);
      expect(root.querySelector("form")).toBeNull();
      expect(action()).toBeUndefined();
    });
    staleForm.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(callWS.mock.calls.filter(([{ type }]) => type === "brewery/batches/reschedule")).toEqual(
      [],
    );
  },
);

it.each(["start", "downgrade", "late rejection", "late success"] as const)(
  "does not reuse the reschedule editor after %s",
  async (scenario) => {
    const batch_id = "batch-reschedule";
    const original = "2026-12-10T12:15:00Z";
    const changed = "2026-12-11T13:30:00+00:00";
    let planned_at = original;
    let revision = 1;
    let started = false;
    const pending = Promise.withResolvers<unknown>();
    const callWS = vi.fn(async (request: { type: string }) => {
      switch (request.type) {
        case "brewery/recipes/list":
          return [recipeEntry(stout)];
        case "brewery/batches/list":
          return [
            {
              batch_id,
              recipe_id: "stout",
              recipe_name: "Dry stout",
              status: started ? "active" : "planned",
              planned_at,
              revision,
            },
          ];
        case "brewery/batches/get":
          return {
            batch: {
              id: batch_id,
              brew: started
                ? { planned_at, started_at: original, recipe: stout.recipe }
                : { planned_at, recipe_id: "stout" },
            },
            revision,
            ...(started
              ? {}
              : {
                  edit_form: {
                    schema: planningSchema,
                    data: { planned_at: planned_at.slice(0, 19) },
                  },
                }),
          };
        case "brewery/batches/reschedule":
          return pending.promise;
        default:
          throw new Error(request.type);
      }
    });
    const connection = Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: async () => async () => {},
    });
    const client = {
      language: "en",
      callWS: callWS as HomeAssistant["callWS"],
      config: { time_zone: "UTC" },
      connection,
    };
    const card = mountCatalog(client.callWS, true);
    const setAdmin = (is_admin: boolean) => {
      card.hass = { ...client, user: { is_admin } };
    };
    setAdmin(true);
    const root = card.shadowRoot!;
    const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
    const button = (label: string) =>
      [...root.querySelectorAll<HTMLButtonElement>("button, ha-button, ha-dropdown-item")].find(
        (item) => item.textContent?.trim() === label,
      );
    const reads = () => callWS.mock.calls.filter(([{ type }]) => type === "brewery/batches/get");
    const moves = () =>
      callWS.mock.calls
        .map(([request]) => request)
        .filter(({ type }) => type === "brewery/batches/reschedule");
    const expectSummary = (date: string) => {
      expect(root.querySelector("form")).toBeNull();
      expect(root.querySelector<HTMLTimeElement>(".planned-start time")?.dateTime).toBe(date);
    };

    await vi.waitFor(() => expect(row()).toBeTruthy());
    row()!.click();
    await vi.waitFor(() => expect(button("Reschedule")?.disabled).toBe(false));
    selectMenuItem(button("Reschedule")!);
    const input = () => root.querySelector<HTMLInputElement>('input[id$="-planned_at"]');
    await vi.waitFor(() => expect(input()).toBeTruthy());
    input()!.value = changed.slice(0, 16);
    input()!.dispatchEvent(new Event("input"));
    await nextTick();
    const form = root.querySelector("form")!;
    const submit = () => form.dispatchEvent(new Event("submit", { cancelable: true }));
    const expectedRequests =
      scenario === "downgrade"
        ? []
        : [
            {
              type: "brewery/batches/reschedule",
              batch_id,
              expected_revision: 1,
              planned_at: changed,
            },
          ];
    if (scenario !== "downgrade") {
      submit();
      await vi.waitFor(() => {
        expect(moves()).toEqual(expectedRequests);
        expect(form.querySelector(".confirm")).toHaveProperty("disabled", true);
      });
      expect(reads()).toHaveLength(1);
    }

    if (scenario === "start") {
      started = true;
      revision = 2;
      pending.reject({ code: "planning_conflict" });
      await vi.waitFor(() => {
        expect(reads()).toHaveLength(2);
        expectSummary(original);
      });
      expect(button("Reschedule")).toBeUndefined();
      expect(button("Retry")).toBeUndefined();
    } else {
      if (scenario === "late success") {
        // The server accepted the write before the role changed. Only delivery is delayed.
        planned_at = changed;
        revision = 2;
      }
      setAdmin(false);
      await vi.waitFor(() => expectSummary(original));
      expect(button("Reschedule")).toBeUndefined();
      submit();
      await nextTick();
      expect(moves()).toEqual(expectedRequests);

      if (scenario === "late success") {
        pending.resolve({ revision, batch: { id: batch_id, brew: { planned_at } } });
        await vi.waitFor(() => expectSummary(changed));
        expect(reads()).toHaveLength(2);
      } else if (scenario === "late rejection") {
        const alert = () => root.querySelector('ha-alert[role="alert"][alert-type="error"]');
        expect(alert()).toBeNull();
        pending.reject({ code: "unauthorized" });
        await vi.waitFor(() => expect(alert()).toBeTruthy());
        expectSummary(original);
      }
      setAdmin(true);
      await vi.waitFor(() => expect(button("Reschedule")?.disabled).toBe(false));
      expectSummary(planned_at);
      expect(reads()).toHaveLength(scenario === "late success" ? 2 : 1);
    }

    submit();
    await nextTick();
    expect(moves()).toEqual(expectedRequests);
  },
);

const mashPhFields = ["lower", "upper"].map((limit) => ({
  name: `mash_ph_${limit}`,
  label_key: `ui.planning.mash_ph_${limit}`,
  required: true,
  selector: { number: { mode: "box", min: 0, max: 14, step: "any" } },
}));
const mashPhDefaults = {
  mash_ph_lower: 5.2,
  mash_ph_upper: 5.6,
  mash_ph_lower_default: 5.2,
  mash_ph_upper_default: 5.6,
};

const noGrainPreview = { options: [], grain: { has_grain: false } };

it("validates and restores a mash pH draft and submits it with the plan", async () => {
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    switch (type) {
      case "brewery/recipes/list":
        return [recipeEntry(stout)];
      case "brewery/recipes/get":
        return stout;
      case "brewery/batches/list":
        return [];
      case "brewery/batches/create_form":
        return {
          ...batchCreateForm({
            schema: [...planningSchema, ...mashPhFields],
            data: {
              planned_at: "2026-12-10T12:15:00",
              mash_water_volume: 23,
              sparge_water_volume: 10,
              sparge_water_reserve_volume: 2,
              ...mashPhDefaults,
            },
          }),
          author_mash_ph: [
            {
              step: "Длинная подпись паузы осахаривания с контрольным измерением кислотности",
              at: "start",
              value: 5.1,
            },
          ],
        };
      case "brewery/batches/preview_grain":
        return noGrainPreview;
      case "brewery/batches/create":
        return Promise.withResolvers<unknown>().promise;
      default:
        throw new Error(type);
    }
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
  card.hass = {
    language: "en",
    callWS: callWS as HomeAssistant["callWS"],
    user: { is_admin: true },
    config: { time_zone: "Europe/Riga" },
  };
  const root = card.shadowRoot!;
  const button = (label: string) =>
    [...root.querySelectorAll<HTMLButtonElement>("button, ha-button")].find(
      (element) => element.textContent?.trim() === label,
    )!;
  await openPlanFromCatalog(root);
  const lower = () => root.querySelector<HTMLInputElement>('input[id$="-mash_ph_lower"]')!;
  const enter = (value: string) => {
    lower().value = value;
    lower().dispatchEvent(new Event("input"));
  };
  await vi.waitFor(() => expect(lower()?.value, root.textContent).toBe("5.2"));
  expect(
    [...root.querySelectorAll("form h3")]
      .filter((heading) => !heading.closest("ha-expansion-panel"))
      .map((heading) => heading.textContent?.trim()),
  ).toEqual(["Water preparation", "Grain preparation", "Mash pH target", "Cooling"]);
  const row = lower().closest('[data-form-row="mash_ph_lower"]');
  const limits = [...row!.querySelectorAll<HTMLInputElement>(":scope > .field input")];
  expect(limits.map((input) => input.labels?.[0]?.textContent)).toEqual(["Minimum", "Maximum"]);
  expect(limits.map((input) => input.inputMode)).toEqual(["decimal", "decimal"]);
  const group = row?.querySelector(".planning-group");
  expect(group?.textContent).toContain(
    "Длинная подпись паузы осахаривания с контрольным измерением кислотности",
  );
  expect(group?.textContent).toContain("Start of rest");
  expect(group?.textContent).toContain("Restore 5.20–5.60");
  enter("5.9");
  await vi.waitFor(() => expect(button("Save").disabled).toBe(true));
  button("Restore 5.20–5.60").click();
  await vi.waitFor(() => expect(lower().value).toBe("5.2"));
  limits[1]!.value = "5,60";
  limits[1]!.dispatchEvent(new Event("input"));
  enter("5,35");
  await vi.waitFor(() => expect(button("Save").disabled).toBe(false));
  button("Save").click();
  await vi.waitFor(() =>
    expect(callWS).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "brewery/batches/create",
        mash_ph_target: { lower: 5.35, upper: 5.6 },
      }),
    ),
  );
});

it("shows the effective pH for a legacy plan and retries an edited range only on Save", async () => {
  const planned = {
    id: "batch-1",
    brew: { recipe_id: "stout", planned_at: "2026-12-10T10:15:00Z" },
  };
  let revision = 1;
  let target: { lower: number; upper: number } | undefined;
  let failRead = false;
  const callWS = vi.fn(async (request: { type: string; mash_ph_target?: typeof target }) => {
    switch (request.type) {
      case "brewery/recipes/list":
        return [recipeEntry(stout)];
      case "brewery/batches/list":
        return [
          {
            batch_id: planned.id,
            recipe_id: "stout",
            recipe_name: "Dry stout",
            planned_at: planned.brew.planned_at,
            status: "planned",
            revision: 1,
          },
        ];
      case "brewery/batches/get":
        if (failRead) {
          failRead = false;
          throw new Error("Connection interrupted");
        }
        return {
          batch: { ...planned, ...(target ? { clarifications: { mash_ph_target: target } } : {}) },
          revision,
          recipe_revision: 1,
          edit_form: {
            schema: mashPhFields,
            data: target
              ? { ...mashPhDefaults, mash_ph_lower: target.lower, mash_ph_upper: target.upper }
              : mashPhDefaults,
          },
        };
      case "brewery/batches/set_mash_ph_target":
        if (revision++ === 1) {
          target = { lower: 5.1, upper: 5.5 };
          failRead = true;
          throw { code: "planning_conflict" };
        }
        target = request.mash_ph_target;
        return { batch: planned, revision };
      default:
        throw new Error(request.type);
    }
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
  card.hass = {
    language: "en",
    callWS: callWS as HomeAssistant["callWS"],
    user: { is_admin: true },
  };
  const root = card.shadowRoot!;
  const button = (label: string) =>
    [...root.querySelectorAll<HTMLButtonElement>("button, ha-button")].find(
      (element) => element.textContent?.trim() === label,
    );
  const click = async (label: string) => {
    await vi.waitFor(() => expect(button(label)?.disabled).toBe(false));
    button(label)!.click();
    await nextTick();
  };
  const input = (limit: string) =>
    root.querySelector<HTMLInputElement>(`input[id$="-mash_ph_${limit}"]`)!;
  const writes = () =>
    callWS.mock.calls
      .map(([request]) => request)
      .filter(({ type }) => type === "brewery/batches/set_mash_ph_target");
  await vi.waitFor(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
  const summary = () => root.querySelector('section[aria-label="Mash pH target"]');
  await vi.waitFor(() => expect(summary()?.textContent).toContain("5.20–5.60"));
  expect(writes()).toEqual([]);
  const headings = [...root.querySelectorAll("section h3")].map((node) => node.textContent?.trim());
  expect(
    headings.filter((text) =>
      ["Water preparation", "Grain preparation", "Mash pH target", "Cooling"].includes(text ?? ""),
    ),
  ).toEqual(["Water preparation", "Grain preparation", "Mash pH target", "Cooling"]);
  await click("Edit mash pH target");
  expect(input("lower").value).toBe("5.2");
  input("lower").value = "5.31";
  input("lower").dispatchEvent(new Event("input"));
  await click("Save");
  await vi.waitFor(() => expect(button("Retry")).toBeTruthy());
  expect(button("Save")?.disabled).toBe(true);
  await click("Retry");
  await vi.waitFor(() => expect(button("Save")?.disabled).toBe(false));
  expect(writes()).toHaveLength(1);
  expect(input("lower").value).toBe("5.31");
  expect(input("upper").value).toBe("5.6");
  await click("Save");
  expect(writes()).toEqual(
    [1, 2].map((expected_revision) => ({
      type: "brewery/batches/set_mash_ph_target",
      batch_id: planned.id,
      expected_revision,
      mash_ph_target: { lower: 5.31, upper: 5.6 },
    })),
  );
  await vi.waitFor(() => expect(summary()?.textContent).toContain("5.31–5.60"));
  await click("Edit mash pH target");
  expect(input("lower").value).toBe("5.31");
  await click("Restore 5.20–5.60");
  expect(input("lower").value).toBe("5.2");
  await click("Cancel");
  expect(summary()?.textContent).toContain("5.31–5.60");
  expect(writes()).toHaveLength(2);
  await click("Edit mash pH target");
  await click("Restore 5.20–5.60");
  await click("Save");
  await vi.waitFor(() => expect(summary()?.textContent).toContain("5.20–5.60"));
  expect(writes().at(-1)?.mash_ph_target).toEqual({ lower: 5.2, upper: 5.6 });
});

it.each([
  {
    originalSparge: 15,
    scenario:
      "ignores scaling replies from before reconnect and submits the fresh manual preview revision",
  },
  { originalSparge: 0, scenario: "recovers after restoring the non-anchor volume to zero" },
])("$scenario", async ({ originalSparge }) => {
  if (!customElements.get("ha-selector-boolean")) {
    customElements.define("ha-selector-boolean", class extends HTMLElement {});
  }
  const original = {
    ...stout.recipe,
    beerjson: { ...stout.recipe.beerjson, batch_size: { value: 28, unit: "l" } },
  };
  const previews: ReturnType<typeof Promise.withResolvers<unknown>>[] = [];
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    switch (type) {
      case "brewery/recipes/list":
        return [recipeEntry(stout)];
      case "brewery/recipes/get":
        return stout;
      case "brewery/batches/list":
        return [];
      case "brewery/batches/create_form":
        return batchCreateForm({
          schema: [
            ...planningSchema,
            {
              name: "scale_recipe",
              label_key: "ui.planning.scale_recipe",
              selector: { boolean: {} },
            },
          ],
          data: {
            planned_at: "2026-12-10T12:15:00",
            scale_recipe: false,
            mash_water_volume: 23,
            sparge_water_volume: originalSparge,
            sparge_water_reserve_volume: 2,
          },
        });
      case "brewery/batches/preview_scaling": {
        const response = Promise.withResolvers<unknown>();
        previews.push(response);
        return response.promise;
      }
      case "brewery/batches/preview_grain":
        return noGrainPreview;
      case "brewery/batches/create":
        return Promise.withResolvers<unknown>().promise;
      default:
        throw new Error(type);
    }
  });
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
  card.hass = {
    language: "en",
    connection,
    callWS: callWS as HomeAssistant["callWS"],
    user: { is_admin: true },
    config: { time_zone: "Europe/Riga" },
  };
  const root = card.shadowRoot!;
  await openPlanFromCatalog(root);
  await vi.waitFor(() => expect(root.querySelector("ha-selector")).not.toBeNull());
  const selector = root.querySelector("ha-selector")!;
  selector.dispatchEvent(new CustomEvent("value-changed", { detail: { value: true } }));
  await vi.waitFor(() => expect(previews).toHaveLength(1));

  const input = (field: string) => root.querySelector<HTMLInputElement>(`input[id$="-${field}"]`)!;
  const sparge = input("sparge_water_volume");
  if (originalSparge === 0) {
    const reply = (mash: number, scale: number) => ({
      recipe_revision: 1,
      recipe_scale: scale,
      volumes: { mash, sparge: 0 },
      original,
      effective: original,
    });
    const button = root.querySelector<HTMLButtonElement>("form .confirm")!;
    previews[0].resolve(reply(23, 1));
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    const mash = input("mash_water_volume");
    mash.value = "11,500";
    mash.dispatchEvent(new Event("input"));
    await vi.waitFor(() => expect(previews).toHaveLength(2));
    previews[1].resolve(reply(11.5, 0.5));
    await vi.waitFor(() => expect(button.disabled).toBe(false));

    const restore = [...root.querySelectorAll<HTMLElement>("ha-button")].find((item) =>
      item.textContent?.includes("Restore original water volumes"),
    )!;
    const scalingError = () =>
      root.textContent?.includes("This recipe or water input cannot be scaled.");
    const reconnect = async () => {
      const reads = () =>
        callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/create_form").length;
      const before = reads();
      connection.connected = false;
      connection.dispatchEvent(new Event("disconnected"));
      connection.connected = true;
      connection.dispatchEvent(new Event("ready"));
      await vi.waitFor(() => expect(reads()).toBe(before + 1));
      await nextTick();
    };

    for (const withPendingRestore of [false, true]) {
      if (withPendingRestore) {
        restore.click();
        await vi.waitFor(() => expect(previews).toHaveLength(4));
        connection.connected = false;
        connection.dispatchEvent(new Event("disconnected"));
      }
      sparge.focus();
      sparge.value = "1,25";
      sparge.dispatchEvent(new Event("input"));
      await vi.waitFor(() => expect(scalingError()).toBe(true));
      const count = previews.length;
      await reconnect();
      if (withPendingRestore) previews[3].resolve(reply(23, 1));
      await nextTick();
      expect(previews).toHaveLength(count);
      expect(sparge.value).toBe("1,25");
      expect(root.activeElement).toBe(sparge);
      expect(scalingError()).toBe(true);
      expect(button.disabled).toBe(true);
      button.click();
      expect(callWS.mock.calls.some(([r]) => r.type === "brewery/batches/create")).toBe(false);

      if (withPendingRestore) restore.click();
      else {
        sparge.value = "0";
        sparge.dispatchEvent(new Event("input"));
      }
      await vi.waitFor(() => expect(previews).toHaveLength(count + 1));
      expect(callWS).toHaveBeenLastCalledWith(
        expect.objectContaining({ anchor: withPendingRestore ? "restore" : "mash", volume: 11.5 }),
      );
      previews.at(-1)!.resolve(reply(withPendingRestore ? 23 : 11.5, withPendingRestore ? 1 : 0.5));
      await vi.waitFor(() => expect(button.disabled).toBe(false));
      expect(sparge.value).toBe("0");
    }

    restore.click();
    await vi.waitFor(() => expect(previews).toHaveLength(6));
    previews[5].reject(new Error("preview failed"));
    await vi.waitFor(() => expect(scalingError()).toBe(true));
    await reconnect();
    expect(previews).toHaveLength(6);
    expect(scalingError()).toBe(true);
    expect(button.disabled).toBe(true);
    restore.click();
    await vi.waitFor(() => expect(previews).toHaveLength(7));
    await reconnect();
    await vi.waitFor(() => expect(previews).toHaveLength(8));
    expect(callWS).toHaveBeenLastCalledWith(expect.objectContaining({ anchor: "restore" }));
    previews[7].resolve(reply(23, 1));
    await vi.waitFor(() => expect(button.disabled).toBe(false));

    restore.click();
    await vi.waitFor(() => expect(previews).toHaveLength(9));
    mash.value = "23,0";
    mash.dispatchEvent(new Event("input"));
    await vi.waitFor(() => expect(previews).toHaveLength(10));
    await reconnect();
    await vi.waitFor(() => expect(previews).toHaveLength(11));
    expect(callWS).toHaveBeenLastCalledWith(
      expect.objectContaining({ anchor: "mash", volume: 23 }),
    );
    previews[10].resolve(reply(23, 1));
    previews[8].resolve(reply(11.5, 0.5));
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    expect(mash.value).toBe("23,0");
    return;
  }

  sparge.focus();
  sparge.value = "7,500";
  sparge.dispatchEvent(new Event("input"));
  await vi.waitFor(() => expect(previews).toHaveLength(2));
  expect(root.querySelector<HTMLButtonElement>("form .confirm")!.disabled).toBe(true);
  const writes = () =>
    callWS.mock.calls.filter(([request]) => request.type === "brewery/batches/create");
  connection.connected = false;
  connection.dispatchEvent(new Event("disconnected"));
  await nextTick();
  root.querySelector<HTMLElement>("form .confirm")!.click();
  expect(writes()).toHaveLength(0);
  connection.connected = true;
  connection.dispatchEvent(new Event("ready"));
  await vi.waitFor(() => expect(previews).toHaveLength(3));
  expect(input("sparge_water_volume")).toBe(sparge);
  expect(root.activeElement).toBe(sparge);
  previews[2].resolve({
    recipe_revision: 1,
    recipe_scale: 0.5,
    volumes: { mash: 11.5, sparge: 7.5 },
    original,
    effective: {
      ...original,
      beerjson: { ...original.beerjson, batch_size: { value: 14, unit: "l" } },
    },
  });
  await vi.waitFor(() => expect(input("mash_water_volume").value).toBe("11.5"));
  for (const preview of previews.slice(0, 2))
    preview.resolve({
      recipe_revision: 1,
      recipe_scale: 1,
      volumes: { mash: 23, sparge: 15 },
      original,
      effective: original,
    });
  await Promise.resolve();
  await nextTick();
  expect(input("mash_water_volume").value).toBe("11.5");
  expect(sparge.value).toBe("7,500");
  expect(previews).toHaveLength(3);
  expect(root.activeElement).toBe(sparge);
  expect(writes()).toHaveLength(0);
  expect(root.querySelector<HTMLButtonElement>("form .confirm")!.disabled).toBe(false);
  expect(
    callWS.mock.calls
      .filter(([request]) => request.type === "brewery/batches/preview_scaling")
      .at(-1)?.[0],
  ).toMatchObject({ anchor: "sparge", volume: 7.5, reserve: 2 });
  selector.dispatchEvent(new CustomEvent("value-changed", { detail: { value: false } }));
  await vi.waitFor(() => expect(previews).toHaveLength(4));
  previews[3].resolve({ recipe_revision: 2, recipe_scale: 1, original, effective: original });
  const submit = root.querySelector<HTMLButtonElement>("form .confirm")!;
  await vi.waitFor(() => expect(submit.disabled).toBe(false));
  submit.click();
  submit.click();
  await vi.waitFor(() =>
    expect(callWS).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "brewery/batches/create",
        expected_recipe_revision: 2,
        mash_water_volume: 11.5,
        sparge_water_volume: 7.5,
      }),
    ),
  );
  expect(callWS.mock.lastCall?.[0]).not.toHaveProperty("recipe_scale");
  expect(writes()).toHaveLength(1);
});

it("keeps local mineralization drafts and accepts only the current preview on creation", async () => {
  const salt = "calcium_chloride_dihydrate";
  const water = { mash_water_volume: 10, sparge_water_volume: 0, sparge_water_reserve_volume: 2 };
  const calculation = { doses_g_l: { [salt]: 0.05, calcium_sulfate_dihydrate: 0 } };
  const concentrations = { calcium: 13.63, chloride: 24.115, sulfate: 0 };
  const projected = { concentrations_mg_l: concentrations, deviations_mg_l: { sulfate: -50 } };
  const additionalSalt = "calcium_sulfate_dihydrate";
  const preview = {
    confirmation: "creation-quote",
    mash: { ...projected, masses_g: { [salt]: 0.5, [additionalSalt]: 0 } },
    sparge: { ...projected, masses_g: { [salt]: 0.1 } },
  };
  const volume = (value: number) => ({
    volume: { value, unit: "l" },
    temperature: { value: 20, unit: "C" },
  });
  const targets = { calcium: 50, magnesium: 0, chloride: 35 };
  const batch = {
    id: "created-water-plan",
    brew: { recipe_id: "stout", planned_at: "2026-12-09T12:00:00Z" },
    water_plan: {
      mash_water_volume: volume(10),
      sparge_water_volume: volume(0),
      sparge_water_reserve_volume: volume(2),
      salt_additions: {
        [salt]: { mash: { value: 0.5, unit: "g" }, sparge: { value: 0.1, unit: "g" } },
        [additionalSalt]: { mash: { value: 0, unit: "g" } },
      },
      calculated_profiles_mg_l: { mash: concentrations, sparge: concentrations },
    },
  };
  let refuseFirst = true;
  let savedWater = { ...water };
  let accepted = true;
  const callWS = vi.fn(async (request: { type: string; mash_water_volume?: number }) => {
    switch (request.type) {
      case "brewery/recipes/list":
        return [recipeEntry(stout)];
      case "brewery/recipes/get":
        return stout;
      case "brewery/batches/list":
        return [];
      case "brewery/batches/create_form":
        return {
          ...batchCreateForm({ schema: planningSchema, data: water }),
          water_targets: targets,
        };
      case "brewery/batches/preview_draft_water_plan":
        if (refuseFirst) {
          refuseFirst = false;
          throw new Error("Preview unavailable");
        }
        // Home Assistant's connection assigns the request ID in place.
        Object.assign(request, { id: 53 });
        return preview;
      case "brewery/batches/preview_grain":
        return noGrainPreview;
      case "brewery/batches/create":
        return { batch, revision: 1 };
      case "brewery/batches/set_water_volumes":
        if (request.mash_water_volume !== savedWater.mash_water_volume) {
          savedWater = { ...savedWater, mash_water_volume: request.mash_water_volume! };
          accepted = false;
        }
        return { batch };
      case "brewery/batches/get":
        return {
          batch: accepted ? batch : { ...batch, water_plan: undefined },
          revision: 1,
          recipe_revision: 1,
          edit_form: { schema: planningSchema, data: savedWater },
          water_plan_status: accepted ? "accepted" : "required",
          water_targets: targets,
        };
      default:
        throw new Error(request.type);
    }
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
  card.hass = {
    language: "en",
    callWS: callWS as HomeAssistant["callWS"],
    user: { is_admin: true },
    config: { time_zone: "UTC" },
  };
  const root = card.shadowRoot!;
  const enter = (field: string, value: string) => {
    const input = root.querySelector<HTMLInputElement>(`input[id$="-${field}"]`)!;
    input.value = value;
    input.dispatchEvent(new Event("input"));
  };
  const button = (label: string) =>
    Array.from(root.querySelectorAll<HTMLElement>("button, ha-button")).find(
      (button) => button.textContent?.trim() === label,
    );
  const calls = (type: string) => callWS.mock.calls.filter(([request]) => request.type === type);
  const checkDetails = (open: boolean) => {
    const tables = root.querySelectorAll("table:has(caption)");
    expect(tables).toHaveLength(1);
    expect(Boolean(tables[0]!.closest("ha-expansion-panel"))).toBe(!open);
    expect(root.querySelector(".ions")!.closest("ha-expansion-panel")).toHaveProperty(
      "expanded",
      false,
    );
    expect(root.querySelector(".water-warning")!.closest("ha-expansion-panel")).toBeNull();
    expect(
      Array.from(tables[0]!.querySelectorAll("td span:last-child"), (cell) => cell.textContent),
    ).toEqual(["0.5", "0.1", "0", "—"]);
    expect(Array.from(root.querySelectorAll(".ions dd"), (cell) => cell.textContent)).toEqual([
      "14",
      "—",
      "—",
      "24",
      "0",
      "—",
    ]);
    expect(root.querySelectorAll(".water-warning")).toHaveLength(2);
  };

  function checkTargets(inEditor: boolean) {
    const references = root.querySelectorAll(".water-targets");
    expect(references).toHaveLength(1);
    const target = references[0]!;
    expect(Boolean(target.closest("form"))).toBe(inEditor);
    expect(
      inEditor ? target.querySelector("h5")?.textContent : (target as ExpansionPanel).header,
    ).toContain("mg/l");
    expect([...target.querySelectorAll("dd")].map((cell) => cell.textContent?.trim())).toEqual([
      "50",
      "0",
      "—",
      "35",
      "—",
      "—",
    ]);
  }

  await openPlanFromCatalog(root);
  await vi.waitFor(() => expect(root.querySelector('input[id$="-planned_at"]')).toBeTruthy());
  enter("planned_at", "2026-12-09T12:00");
  const click = async (label: string) => {
    await vi.waitFor(() => expect(button(label), label).toHaveProperty("disabled", false));
    button(label)!.click();
    await nextTick();
  };
  const previews = () => calls("brewery/batches/preview_draft_water_plan");
  const forms = () => [...root.querySelectorAll<HTMLInputElement>('.forms input[type="checkbox"]')];
  await click("Set up mineralization");
  expect(forms()).toHaveLength(6);
  expect(forms().every((form) => form.checked)).toBe(true);
  expect(root.querySelector(".forms span.preference")?.textContent?.trim()).toBe("Preferred form");
  button("Prefer this form")!.tabIndex = 0;
  button("Prefer this form")!.focus();
  await click("Prefer this form");
  expect(root.activeElement).toBe(forms()[1]);
  const firstForms = forms().map(({ value }) => value);
  await click("Find salt amounts");
  await vi.waitFor(() => expect(button("Retry")).toBeDefined());
  expect(previews()[0]?.[0]).toMatchObject({
    calculation: { preferred_forms: [firstForms[1], firstForms[0], ...firstForms.slice(2)] },
  });
  await click("Retry");
  await vi.waitFor(() => checkDetails(true));
  expect(previews()[1]?.[0]).toMatchObject(previews()[0]![0]);
  forms()[0]!.click();
  await nextTick();
  expect(root.querySelector(".forms .preference")).toBeNull();
  for (const form of forms().slice(1)) {
    form.click();
    await nextTick();
  }
  await click("By dosage");
  enter(salt, "0,");
  await click("By profile");
  expect(forms().every((form) => !form.checked)).toBe(true);
  await click("By dosage");
  expect(root.querySelector<HTMLInputElement>(`input[id$="-${salt}"]`)?.value).toBe("0,");
  expect(button("Calculate composition")).toHaveProperty("disabled", true);
  expect(previews()).toHaveLength(2);
  await click("By profile");
  await click("Find salt amounts");
  await vi.waitFor(() => expect(previews()).toHaveLength(3));
  expect(previews()[2]?.[0]).toMatchObject({ calculation: { preferred_forms: [] } });
  await click("By dosage");
  enter(salt, "0.05");
  await nextTick();
  enter(additionalSalt, "0");
  await nextTick();
  expect(button("Save")).toHaveProperty("disabled", true);
  await click("Calculate composition");
  await vi.waitFor(() => checkDetails(true));
  checkTargets(true);
  expect(previews().at(-1)?.[0]).toMatchObject({
    type: "brewery/batches/preview_draft_water_plan",
    recipe_id: "stout",
    expected_recipe_revision: 1,
    ...water,
    calculation,
  });
  expect(previews().at(-1)?.[0]).toHaveProperty("calculation", calculation);
  expect(calls("brewery/batches/create")).toHaveLength(0);
  root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(root.textContent).toContain("Water plan accepted."));
  expect(calls("brewery/batches/create")).toEqual([
    [
      expect.objectContaining({
        ...water,
        mineralization: { calculation, confirmation: preview.confirmation },
      }),
    ],
  ]);
  expect(calls("brewery/batches/get")).toEqual([
    [{ type: "brewery/batches/get", batch_id: batch.id }],
  ]);
  checkDetails(false);
  checkTargets(false);

  root.querySelector<HTMLElement>("#batch-tab-technology")!.click();
  button("Edit water preparation")!.click();
  await click("Set up mineralization");
  await vi.waitFor(() => checkTargets(true));
  await click("Cancel mineralization editing");
  expect(button("Save")).toHaveProperty("disabled", false);
  await click("Save");
  await vi.waitFor(() => checkDetails(false));
  checkTargets(false);
  const writes = () => calls("brewery/batches/set_water_volumes");
  expect(writes()[0]?.[0]).not.toHaveProperty("mineralization");
  await click("Edit water preparation");
  enter("mash_water_volume", "11");
  await nextTick();
  expect(root.querySelector(".mineralization")?.textContent).toContain(
    "The water plan is out of date.",
  );
  await click("Save");
  await vi.waitFor(() => checkTargets(false));
  expect(writes()[1]?.[0]).not.toHaveProperty("mineralization");
  expect(root.querySelector(".water-warning")).toBeNull();
  card.hass = {
    language: "ru",
    callWS: callWS as HomeAssistant["callWS"],
    user: { is_admin: false },
    config: { time_zone: "UTC" },
  };
  await vi.waitFor(() =>
    expect(root.querySelector<ExpansionPanel>(".water-targets")?.header).toContain("мг/л"),
  );
  expect(root.querySelectorAll(".water-targets")).toHaveLength(1);
  expect(
    [...root.querySelectorAll(".water-targets dd")].map((cell) => cell.textContent?.trim()),
  ).toEqual(["50", "0", "—", "35", "—", "—"]);
  expect(button("Изменить водоподготовку")).toBeUndefined();
});

it("plans a batch and requires a fresh accepted plan after a stale start", async () => {
  const planned = {
    id: "batch-1",
    brew: { recipe_id: "stout", planned_at: "2026-12-09T12:00:42Z" },
    water_plan: {
      mash_water_volume: {
        volume: { value: 18.5, unit: "l" },
        temperature: { value: 20, unit: "C" },
      },
      sparge_water_volume: {
        volume: { value: 0, unit: "l" },
        temperature: { value: 20, unit: "C" },
      },
    },
  };
  const salt = "calcium_chloride_dihydrate";
  let targets = { sulfate: 50, chloride: 34 };
  const mash = {
    masses_g: { [salt]: 1.3 },
    concentrations_mg_l: { calcium: 19.1557, chloride: 33.8914, sulfate: 0 },
    deviations_mg_l: { sulfate: -50, chloride: -0.1086 },
  };
  const quotes = {
    2.5: {
      confirmation: "reserve-2.5",
      mash,
      sparge: {
        masses_g: { [salt]: 0.18 },
        concentrations_mg_l: { calcium: 19.6272, chloride: 34.7256, sulfate: 0 },
        deviations_mg_l: { sulfate: -50, chloride: 0.7256 },
      },
    },
    3.5: {
      confirmation: "reserve-3.5",
      mash,
      sparge: {
        masses_g: { [salt]: 0.25 },
        concentrations_mg_l: { calcium: 19.4714, chloride: 34.45, sulfate: 0 },
        deviations_mg_l: { sulfate: -50, chloride: 0.45 },
      },
    },
  };
  const freshQuote = {
    confirmation: "reserve-3.5-refreshed",
    mash,
    sparge: {
      masses_g: { [salt]: 0.26 },
      concentrations_mg_l: { calcium: 20.2503, chloride: 35.828, sulfate: 0 },
      deviations_mg_l: { sulfate: -50, chloride: 1.828 },
    },
  };
  const rereadAfterWaterRejection = Promise.withResolvers<void>();
  let waterRejectionNeedsRead = false;
  let accepted: (typeof quotes)[keyof typeof quotes] | undefined;
  let cooling: { chiller_type?: string; use_prechiller?: boolean } = {};
  let revision = 1;
  let externalCoolingChange = false;
  const volumes: {
    mash_water_volume: number;
    sparge_water_volume: number;
    sparge_water_reserve_volume?: number;
  } = { mash_water_volume: 18.5, sparge_water_volume: 0 };
  let recipeRevision = 1;
  let rejectNextRead = false;
  let rejectWaterSave = true;
  let status = "required";
  let date = "2026-12-09T14:00:00";
  let rejectMove = true;
  const callWS = vi.fn(
    async (request: {
      type: string;
      mineralization?: { confirmation: string };
      sparge_water_reserve_volume?: number;
      chiller_type?: string;
      use_prechiller?: boolean;
    }) => {
      switch (request.type) {
        case "brewery/recipes/list":
          return [recipeEntry(stout)];
        case "brewery/recipes/get":
          return stout;
        case "brewery/batches/list":
          return [
            {
              batch_id: planned.id,
              recipe_id: planned.brew.recipe_id,
              recipe_name: "Dry stout",
              planned_at: planned.brew.planned_at,
              status: "planned",
              revision: 1,
            },
          ];
        case "brewery/batches/create_form":
          return batchCreateForm({
            schema: planningSchema,
            data: { mash_water_volume: 20, sparge_water_reserve_volume: 2 },
          });
        case "brewery/batches/preview_grain":
          return noGrainPreview;
        case "brewery/batches/create":
          cooling = { chiller_type: request.chiller_type, use_prechiller: request.use_prechiller };
          return { batch: planned, revision };
        case "brewery/batches/set_cooling":
          if (externalCoolingChange) {
            externalCoolingChange = false;
            revision++;
            cooling = { chiller_type: "plate", use_prechiller: false };
            rejectNextRead = true;
            throw { code: "planning_conflict" };
          }
          cooling = { chiller_type: request.chiller_type, use_prechiller: request.use_prechiller };
          return { batch: planned, revision: ++revision };
        case "brewery/batches/get":
          if (waterRejectionNeedsRead) {
            waterRejectionNeedsRead = false;
            await rereadAfterWaterRejection.promise;
          }
          if (rejectNextRead) {
            rejectNextRead = false;
            throw new Error("Connection lost");
          }
          return {
            batch: {
              ...planned,
              clarifications: cooling,
              water_plan: {
                ...planned.water_plan,
                ...(volumes.sparge_water_reserve_volume === undefined
                  ? {}
                  : {
                      sparge_water_reserve_volume: {
                        volume: { value: volumes.sparge_water_reserve_volume, unit: "l" },
                        temperature: { value: 20, unit: "C" },
                      },
                    }),
                ...(accepted
                  ? {
                      salt_additions: {
                        [salt]: {
                          mash: { value: accepted.mash.masses_g[salt], unit: "g" },
                          sparge: { value: accepted.sparge.masses_g[salt], unit: "g" },
                        },
                      },
                      calculated_profiles_mg_l: {
                        mash: accepted.mash.concentrations_mg_l,
                        sparge: accepted.sparge.concentrations_mg_l,
                      },
                    }
                  : {}),
              },
            },
            suggest_ice: cooling.use_prechiller === true && cooling.chiller_type !== "none",
            revision,
            recipe_revision: recipeRevision,
            water_targets: targets,
            water_plan_status: status,
            start_form: {
              data: { instruments: [] },
              schema: [
                {
                  name: "instruments",
                  label_key: "ui.planning.instruments",
                  selector: {
                    select: {
                      multiple: true,
                      options: [
                        {
                          value: "hydrometer_sg_20c",
                          label_key: "instruments.hydrometer_sg_20c.title",
                        },
                        {
                          value: "refractometer_brix_atc_32",
                          label_key: "instruments.refractometer_brix_atc_32.title",
                        },
                      ],
                    },
                  },
                },
              ],
            },
            edit_form: {
              schema: [...planningSchema, ...coolingSchema],
              data: {
                chiller_type: cooling.chiller_type ?? "unspecified",
                use_prechiller: cooling.chiller_type !== "none" && cooling.use_prechiller === true,
                planned_at: date,
                ...volumes,
              },
            },
          };
        case "brewery/batches/set_water_volumes":
          if (request.mineralization && rejectWaterSave) {
            rejectWaterSave = false;
            waterRejectionNeedsRead = true;
            throw { code: "water_plan_outdated" };
          }
          if (request.mineralization) {
            accepted = [...Object.values(quotes), freshQuote].find(
              (quote) => quote.confirmation === request.mineralization?.confirmation,
            );
            if (!accepted) throw new Error("Missing confirmed quote");
            status = "accepted";
          }
          Object.assign(
            volumes,
            Object.fromEntries(Object.entries(request).filter(([field]) => names.includes(field))),
          );
          return { batch: planned, revision: ++revision };
        case "brewery/batches/reschedule":
          if (rejectMove) {
            rejectMove = false;
            revision++;
            throw { code: "planning_conflict" };
          }
          date = "2026-12-10T12:15:00";
          planned.brew.planned_at = "2026-12-10T12:15:00+02:00";
          return { batch: planned, revision: ++revision };
        case "brewery/batches/preview_draft_water_plan": {
          const reserve = request.sparge_water_reserve_volume;
          if (reserve !== 2.5 && reserve !== 3.5) throw new Error("Unexpected reserve");
          return reserve === 3.5 && !rejectWaterSave ? freshQuote : quotes[reserve];
        }
        case "brewery/batches/start":
          if (recipeRevision === 1) {
            targets = { ...targets, sulfate: 51 };
            status = "outdated";
            recipeRevision++;
            throw { code: "planning_conflict" };
          }
          if (recipeRevision === 2) {
            revision++;
            recipeRevision++;
            rejectNextRead = true;
            throw { code: "planning_conflict" };
          }
          return {
            batch: { ...planned, brew: { started_at: "2026-12-10T10:15:00Z" } },
            revision: ++revision,
          };
        case "brewery/brews/get":
          return brewSnapshot({ stage: "preparation" });
        default:
          throw new Error(request.type);
      }
    },
  );
  const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
  card.hass = {
    language: "en",
    callWS: callWS as HomeAssistant["callWS"],
    user: { is_admin: true },
    config: { time_zone: "Europe/Riga" },
    locale: { number_format: "language", time_format: "24" },
  };
  let root = card.shadowRoot!;
  const button = (label: string) =>
    [...root.querySelectorAll<HTMLElement>("button, ha-button, ha-dropdown-item")].find(
      (element) => element.textContent?.trim() === label,
    );
  const click = async (label: string) => {
    await vi.waitFor(() => {
      expect(button(label)).toBeDefined();
      expect(button(label)).not.toMatchObject({ disabled: true });
    });
    const action = button(label)!;
    const panel = action.closest<HTMLElement>('[role="tabpanel"]');
    if (panel) root.getElementById(panel.getAttribute("aria-labelledby")!)!.click();
    await nextTick();
    if (action.localName === "ha-dropdown-item") selectMenuItem(action);
    else action.click();
    await nextTick();
  };
  const input = (field: string) => root.querySelector<HTMLInputElement>(`input[id$="-${field}"]`)!;
  const enter = (field: string, value: string) => {
    const element = input(field);
    element.value = value;
    element.dispatchEvent(new Event("input"));
  };
  const confirm = async () => {
    root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await nextTick();
  };
  const checkDateField = () => {
    const field = input("planned_at");
    const label = root.querySelector<HTMLLabelElement>(`label[for="${field.id}"]`);
    expect(label).toBeTruthy();
    expect(label?.classList.contains("visually-hidden")).toBe(false);
    expect(field.step).toBe("1");
    expect(field.getAttribute("aria-describedby")).toBeNull();
    expect(field.closest("form")?.textContent).not.toContain("Europe/Riga");
  };
  const checkMineralization = (variant: "2.5" | "3.5" | "refreshed") => {
    const tables = root.querySelectorAll("#batch-panel-technology table");
    expect(tables).toHaveLength(1);
    expect(
      Array.from(tables[0]!.querySelectorAll("thead th"), (cell) =>
        (cell.firstElementChild ?? cell).textContent?.trim(),
      ),
    ).toEqual(["Salt", "Mash", "Sparge"]);
    expect(
      Array.from(tables[0]!.querySelectorAll("tbody tr"), (row) =>
        Array.from(row.children, (cell) => (cell.lastElementChild ?? cell).textContent?.trim()),
      ),
    ).toEqual([
      [
        "Calcium chloride dihydrate",
        "1.3",
        { "2.5": "0.18", "3.5": "0.25", refreshed: "0.26" }[variant],
      ],
    ]);
    const profiles = Array.from(root.querySelectorAll(".ions"));
    const mash = ["19", "—", "—", "34", "0", "—"];
    expect(profiles.map((profile) => profile.previousElementSibling?.textContent?.trim())).toEqual(
      variant === "3.5" ? ["Mash and sparge"] : ["Mash water", "Sparge water"],
    );
    expect(
      profiles.map((profile) =>
        Array.from(profile.querySelectorAll("dd"), (cell) => cell.textContent?.trim()),
      ),
    ).toEqual(
      variant === "3.5"
        ? [mash]
        : [mash, ["20", "—", "—", variant === "2.5" ? "35" : "36", "0", "—"]],
    );
    expect(
      Array.from(root.querySelectorAll(".water-warning"), (warning) =>
        warning.textContent?.trim().replace(/\s+/g, " "),
      ),
    ).toEqual([
      "Mash water · Outside tolerance · SO₄²⁻",
      "Sparge water · Outside tolerance · SO₄²⁻",
    ]);
  };
  const calculateAndAccept = async (action: string, rejected = false) => {
    await click(action);
    await click("Set up mineralization");
    await click("By dosage");
    enter("calcium_chloride_dihydrate", "0,07");
    await click("Calculate composition");
    await vi.waitFor(() => checkMineralization(rejected ? "2.5" : "refreshed"));
    if (rejected) {
      enter("sparge_water_reserve_volume", "3,5");
      await nextTick();
      expect(root.querySelector(".water-warning")).toBeNull();
      expect((button("Save") as HTMLButtonElement).disabled).toBe(true);
      await click("Calculate composition");
      await vi.waitFor(() => checkMineralization("3.5"));
    }
    const requests = (type: string) =>
      callWS.mock.calls.filter(([request]) => request.type === type);
    const readsBeforeSave = requests("brewery/batches/get").length;
    const writesBeforeSave = requests("brewery/batches/set_water_volumes").length;
    const previewsBeforeSave = requests("brewery/batches/preview_draft_water_plan").length;
    await click("Save");
    if (rejected) {
      await vi.waitFor(() => {
        expect(root.textContent).toContain("The water plan is out of date.");
        expect(requests("brewery/batches/get")).toHaveLength(readsBeforeSave + 1);
      });
      expect(button("Calculate composition")).toHaveProperty("disabled", true);
      rereadAfterWaterRejection.resolve();
      // Preview becomes available only once the error handler finishes rereading the batch.
      await vi.waitFor(() =>
        expect(button("Calculate composition")).toHaveProperty("disabled", false),
      );
      expect(requests("brewery/batches/get")).toHaveLength(readsBeforeSave + 1);
      expect(root.querySelector("#batch-panel-technology table")).toBeNull();
      expect(root.querySelector(".ions")).toBeNull();
      expect(root.querySelector(".water-warning")).toBeNull();
      expect(input("mash_water_volume").value).toBe("18.5");
      expect(input("sparge_water_volume").value).toBe("0");
      expect(input("sparge_water_reserve_volume").value).toBe("3,5");
      expect(input(salt).value).toBe("0,07");
      expect(button("Save")).toHaveProperty("disabled", true);
      expect(requests("brewery/batches/preview_draft_water_plan")).toHaveLength(previewsBeforeSave);
      await click("Calculate composition");
      await vi.waitFor(() => checkMineralization("refreshed"));
      expect(root.querySelector(".ions")?.closest("ha-expansion-panel")).toHaveProperty(
        "expanded",
        false,
      );
      expect(requests("brewery/batches/preview_draft_water_plan")).toHaveLength(
        previewsBeforeSave + 1,
      );
      await click("Save");
      const writes = requests("brewery/batches/set_water_volumes");
      expect(
        writes.slice(writesBeforeSave).map(([request]) => request.mineralization?.confirmation),
      ).toEqual([quotes[3.5].confirmation, freshQuote.confirmation]);
    }
    await vi.waitFor(() => expect(root.textContent).toContain("Water plan accepted."));
    checkMineralization("refreshed");
    expect(
      root.querySelector("#batch-panel-technology table")?.closest("ha-expansion-panel"),
    ).toHaveProperty("expanded", false);
    expect(root.querySelector(".water-volumes")?.textContent).toContain(
      "Sparge water reserve: 3.5 L",
    );
  };

  await openPlanFromCatalog(root);
  await vi.waitFor(() => expect(input("mash_water_volume")?.value).toBe("20"));
  checkDateField();
  expect(input("mash_water_volume").closest(".field-row")?.querySelectorAll(".field")).toHaveLength(
    3,
  );
  expect(input("sparge_water_volume").value).toBe("");
  expect(input("sparge_water_reserve_volume").value).toBe("2");
  enter("planned_at", "2026-12-09T14:00");
  enter("mash_water_volume", "18,5");
  await confirm();
  expect(callWS.mock.calls.some(([request]) => request.type === "brewery/batches/create")).toBe(
    false,
  );
  enter("sparge_water_volume", "0");
  const selector = (name: string) =>
    [...root.querySelectorAll<HTMLElement & { name: string; value: unknown }>("ha-selector")].find(
      (element) => element.name === name,
    );
  const chiller = () => selector("chiller_type");
  const prechiller = () => selector("use_prechiller");
  const changeSelector = (element: HTMLElement, value: string | boolean | string[]) => {
    element.dispatchEvent(new CustomEvent("value-changed", { detail: { value } }));
  };
  expect(chiller()?.value).toBe("unspecified");
  expect(prechiller()?.value).toBe(false);
  changeSelector(chiller()!, "plate");
  await nextTick();
  expect(prechiller()?.value).toBe(false);
  await confirm();
  expect(callWS).toHaveBeenCalledWith({
    type: "brewery/batches/create",
    recipe_id: "stout",
    expected_recipe_revision: 1,
    planned_at: "2026-12-09T14:00:00+02:00",
    mash_water_volume: 18.5,
    sparge_water_volume: 0,
    sparge_water_reserve_volume: 2,
    grain_conditioning: 2,
    chiller_type: "plate",
    use_prechiller: false,
  });

  await vi.waitFor(() => expect(root.querySelector("time")).toBeTruthy());
  const time = root.querySelector("time")!;
  expect(time.dateTime).toBe("2026-12-09T12:00:42Z");
  expect(time.textContent).toContain("14:00");
  expect(time.textContent).not.toContain("14:00:42");
  expect(root.textContent).not.toContain("Europe/Riga");
  expect(
    [...root.querySelectorAll(".water-volumes li")].map((row) =>
      row.textContent?.trim().replace(/\s+/g, " "),
    ),
  ).toEqual([
    "Mash water volume: 18.5 L",
    "Sparge water volume: 0 L",
    "Sparge water reserve: Unknown",
  ]);

  await click("Add water preparation");
  expect(input("sparge_water_volume").value).toBe("0");
  expect(input("sparge_water_reserve_volume").value).toBe("");
  await confirm();
  expect(input("sparge_water_reserve_volume").getAttribute("aria-invalid")).toBe("true");
  await click("Cancel");
  expect(root.querySelector("time")?.dateTime).toBe("2026-12-09T12:00:42Z");

  await click("Add water preparation");
  enter("mash_water_volume", "18.5");
  enter("sparge_water_reserve_volume", "2,5");
  await nextTick();
  const savedEditor = root.querySelector("form");
  const callsBeforeTabs = callWS.mock.calls.length;
  root.getElementById("batch-tab-overview")!.click();
  await nextTick();
  expect(root.getElementById("batch-panel-technology")!.style.display).toBe("none");
  root.getElementById("batch-tab-technology")!.click();
  await nextTick();
  expect(root.querySelector("form")).toBe(savedEditor);
  expect(input("sparge_water_reserve_volume").value).toBe("2,5");
  expect(callWS.mock.calls).toHaveLength(callsBeforeTabs);
  await confirm();
  expect(callWS).toHaveBeenCalledWith({
    type: "brewery/batches/set_water_volumes",
    batch_id: "batch-1",
    expected_revision: 1,
    expected_recipe_revision: 1,
    mash_water_volume: 18.5,
    sparge_water_volume: 0,
    sparge_water_reserve_volume: 2.5,
  });

  await click("Reschedule");
  await click("Cancel");
  expect(root.querySelector("time")?.dateTime).toBe("2026-12-09T12:00:42Z");
  expect(callWS.mock.calls.filter(([{ type }]) => type === "brewery/batches/reschedule")).toEqual(
    [],
  );
  await click("Reschedule");
  checkDateField();
  expect(root.querySelectorAll("form input")).toHaveLength(1);
  enter("planned_at", "2026-12-10T12:15");
  await confirm();
  const move = {
    type: "brewery/batches/reschedule",
    batch_id: "batch-1",
    expected_revision: 2,
    planned_at: "2026-12-10T12:15:00+02:00",
  };
  const moves = () =>
    callWS.mock.calls.map(([request]) => request).filter(({ type }) => type === move.type);
  await vi.waitFor(() =>
    expect(root.querySelector("form .confirm")).toHaveProperty("disabled", false),
  );
  expect(moves()).toEqual([move]);
  expect(input("planned_at").value).toBe("2026-12-10T12:15");
  await confirm();
  await vi.waitFor(() => expect(root.querySelector("time")?.dateTime).toBe(move.planned_at));
  expect(moves()).toEqual([move, { ...move, expected_revision: 3 }]);
  await calculateAndAccept("Add water preparation", true);
  expect(callWS).toHaveBeenCalledWith({
    type: "brewery/batches/set_water_volumes",
    batch_id: "batch-1",
    expected_revision: 4,
    expected_recipe_revision: 1,
    mash_water_volume: 18.5,
    sparge_water_volume: 0,
    sparge_water_reserve_volume: 3.5,
    mineralization: {
      confirmation: freshQuote.confirmation,
      calculation: { doses_g_l: { calcium_chloride_dihydrate: 0.07 } },
    },
  });

  expect(root.textContent).not.toContain("Freeze ice for the pre-chiller");
  const coolingWrites = () =>
    callWS.mock.calls
      .map(([request]) => request)
      .filter(({ type }) => type === "brewery/batches/set_cooling");
  await click("Edit cooling");
  expect(chiller()?.value).toBe("plate");
  expect(prechiller()?.value).toBe(false);
  changeSelector(chiller()!, "none");
  await nextTick();
  expect(prechiller()).toBeUndefined();
  await click("Save");
  const noChiller = {
    type: "brewery/batches/set_cooling",
    batch_id: "batch-1",
    expected_revision: 5,
    chiller_type: "none",
  };
  expect(coolingWrites()).toEqual([noChiller]);
  await vi.waitFor(() => expect(root.textContent).toContain("Not applicable"));
  expect(root.textContent).not.toContain("Freeze ice for the pre-chiller");
  expect(root.textContent).toContain("Water plan accepted.");

  await click("Edit cooling");
  expect(chiller()?.value).toBe("none");
  expect(prechiller()).toBeUndefined();
  changeSelector(chiller()!, "immersion");
  await nextTick();
  expect(prechiller()?.value).toBe(false);
  await click("Save");
  const immersionWithoutPrechiller = {
    type: "brewery/batches/set_cooling",
    batch_id: "batch-1",
    expected_revision: 6,
    chiller_type: "immersion",
    use_prechiller: false,
  };
  expect(coolingWrites()).toEqual([noChiller, immersionWithoutPrechiller]);
  await vi.waitFor(() =>
    expect(root.querySelector(".cooling-values")?.textContent).toContain("Immersion"),
  );
  expect(root.textContent).not.toContain("Freeze ice for the pre-chiller");

  await click("Edit cooling");
  changeSelector(chiller()!, "counterflow");
  await nextTick();
  changeSelector(prechiller()!, true);
  externalCoolingChange = true;
  await click("Save");
  const staleCooling = {
    type: "brewery/batches/set_cooling",
    batch_id: "batch-1",
    expected_revision: 7,
    chiller_type: "counterflow",
    use_prechiller: true,
  };
  const writesBeforeRetry = [noChiller, immersionWithoutPrechiller, staleCooling];
  await vi.waitFor(() => expect(button("Retry")).toBeDefined());
  expect(coolingWrites()).toEqual(writesBeforeRetry);
  expect(button("Save")).toHaveProperty("disabled", true);
  expect(chiller()?.value).toBe("counterflow");
  expect(prechiller()?.value).toBe(true);
  await confirm();
  expect(coolingWrites()).toEqual(writesBeforeRetry);

  await click("Retry");
  await vi.waitFor(() => expect(button("Save")).toHaveProperty("disabled", false));
  expect(coolingWrites()).toEqual(writesBeforeRetry);
  expect(chiller()?.value).toBe("counterflow");
  expect(prechiller()?.value).toBe(true);
  await click("Save");
  expect(coolingWrites()).toEqual([
    ...writesBeforeRetry,
    { ...staleCooling, expected_revision: 8 },
  ]);
  await vi.waitFor(() =>
    expect(root.querySelector(".cooling-values")?.textContent).toContain("Counterflow"),
  );
  expect(root.textContent).toContain("Freeze ice for the pre-chiller");
  expect(root.textContent).toContain("Water plan accepted.");
  checkMineralization("refreshed");

  await click("Start brew");
  expect(root.textContent).toContain("The selected instruments are fixed");
  const instrumentOptions = () =>
    Array.from(root.querySelectorAll<HTMLLabelElement>("form .instruments label"), (label) => ({
      control: label.querySelector("input")!,
      label: Array.from(label.querySelectorAll(".instrument-label > span"), (span) =>
        span.textContent?.trim(),
      ),
    }));
  const expectInstrumentLabels = () =>
    expect(instrumentOptions().map(({ control, label }) => [control.value, label])).toEqual([
      ["hydrometer_sg_20c", ["Vinoferm 013.007.0", "Hydrometer"]],
      ["refractometer_brix_atc_32", ["RHB-32 ATC", "Refractometer"]],
    ]);
  await vi.waitFor(expectInstrumentLabels);
  expect(root.querySelector("form ha-selector, form ha-expansion-panel")).toBeNull();
  const checkedInstruments = () =>
    instrumentOptions()
      .filter(({ control }) => control.checked)
      .map(({ control }) => control.value);
  const toggleInstrument = async (index: number) => {
    instrumentOptions()[index].control.click();
    await nextTick();
  };
  expect(checkedInstruments()).toEqual([]);
  await toggleInstrument(0);
  expect(checkedInstruments()).toEqual(["hydrometer_sg_20c"]);
  expectInstrumentLabels();
  await toggleInstrument(0);
  expect(checkedInstruments()).toEqual([]);
  await toggleInstrument(1);
  await click("Cancel");
  expect(
    callWS.mock.calls.filter(([request]) => request.type === "brewery/batches/start"),
  ).toHaveLength(0);
  await click("Start brew");
  await confirm();
  expect(callWS).toHaveBeenCalledWith(
    expect.objectContaining({ type: "brewery/batches/start", instruments: [] }),
  );
  await vi.waitFor(() => expect(root.textContent).toContain("The batch or recipe changed."));
  const confirmStart = root.querySelector("form .confirm");
  expect(confirmStart).toHaveProperty("disabled", true);
  expect(root.querySelector('form [role="status"]')?.textContent).toContain(
    "The water plan is out of date.",
  );
  await click("Cancel");
  const expectStaleStart = () => {
    const reasons = root.querySelector(".start-reasons");
    expect(reasons?.querySelector('[role="status"]')?.textContent).toContain(
      "The water plan is out of date.",
    );
    expect(reasons?.nextElementSibling).toBe(button("Start brew"));
    expect(button("Start brew")).toHaveProperty("disabled", true);
    expect(button("Edit water preparation")).toBeDefined();
    expect(button("Add water preparation")).toBeUndefined();
  };
  expectStaleStart();
  expect(root.textContent).not.toContain("Brew started");

  root = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
  const batchRow = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
  await vi.waitFor(() => expect(batchRow()).toBeTruthy());
  batchRow()!.click();
  await vi.waitFor(expectStaleStart);
  await calculateAndAccept("Edit water preparation");
  expect(root.querySelector(".start-reasons")).toBeNull();
  expect(button("Start brew")).toHaveProperty("disabled", false);
  await click("Start brew");
  await vi.waitFor(expectInstrumentLabels);
  await toggleInstrument(0);
  await toggleInstrument(1);
  await confirm();
  const starts = () =>
    callWS.mock.calls
      .map(([request]) => request)
      .filter(({ type }) => type === "brewery/batches/start");
  const expectedStart = {
    type: "brewery/batches/start",
    batch_id: "batch-1",
    expected_revision: 10,
    expected_recipe_revision: 2,
    instruments: ["hydrometer_sg_20c", "refractometer_brix_atc_32"],
  };
  await vi.waitFor(() => expect(button("Retry")).toBeDefined());
  expect(starts()).toHaveLength(2);
  expect(starts().at(-1)).toEqual(expectedStart);
  expect(button("Start brew")).toHaveProperty("disabled", true);
  await confirm();
  expect(starts()).toHaveLength(2);

  await click("Retry");
  await vi.waitFor(() => expect(button("Start brew")).toHaveProperty("disabled", false));
  expect(starts()).toHaveLength(2);
  await confirm();
  await vi.waitFor(() => expect(root.textContent).toContain("Open log"));
  expect(root.querySelector("h3")?.textContent).toBe("Preparation");
  expect(starts()).toHaveLength(3);
  expect(starts().at(-1)).toEqual({
    ...expectedStart,
    expected_revision: 11,
    expected_recipe_revision: 3,
  });
});

async function openPlanFromCatalog(root: ShadowRoot) {
  await vi.waitFor(() => expect(root.querySelector(".recipes button")).toBeTruthy());
  root.querySelector<HTMLElement>(".recipes button")!.click();
  const plan = () =>
    [...root.querySelectorAll("ha-button")].find((item) =>
      item.textContent?.includes("Plan a batch"),
    );
  await vi.waitFor(() => expect(plan()).toBeTruthy());
  plan()!.click();
}

async function openBatchCreation(
  create: () => Promise<unknown>,
  options: {
    list?: () => unknown;
    get?: () => unknown;
    history?: boolean;
    connection?: HomeAssistant["connection"];
    readRecipe?: () => unknown;
    readForm?: () => unknown;
    previewWater?: (request: { type: string; expected_recipe_revision?: number }) => unknown;
    previewGrain?: (request: { type: string }) => unknown;
  } = {},
) {
  const callWS = vi.fn(async (request: { type: string; expected_recipe_revision?: number }) => {
    switch (request.type) {
      case "brewery/recipes/list":
        return [recipeEntry(stout)];
      case "brewery/recipes/get":
        return options.readRecipe?.() ?? stout;
      case "brewery/batches/list":
        return options.list?.() ?? [];
      case "brewery/batches/create_form":
        return (
          options.readForm?.() ??
          batchCreateForm({
            schema: planningSchema,
            data: {
              planned_at: "2026-12-09T14:00:00",
              mash_water_volume: 20,
              sparge_water_volume: 0,
              sparge_water_reserve_volume: 2,
            },
          })
        );
      case "brewery/batches/preview_draft_water_plan":
        return options.previewWater?.(request);
      case "brewery/batches/preview_grain":
        return options.previewGrain?.(request) ?? noGrainPreview;
      case "brewery/batches/create":
        return create();
      case "brewery/batches/get":
        return options.get ? options.get() : { batch: { id: "batch-1" }, revision: 1 };
      default:
        throw new Error(request.type);
    }
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
  card.hass = {
    language: "en",
    connection: options.connection,
    callWS: callWS as HomeAssistant["callWS"],
    user: { is_admin: true },
    config: { time_zone: "Europe/Riga" },
    loadBackendTranslation: async () => (key) =>
      key === "component.brewery.exceptions.invalid_planning.message" ? "Invalid plan" : undefined,
  };
  const root = card.shadowRoot!;
  if (options.history) card.setConfig({ navigation_history: true });
  await openPlanFromCatalog(root);
  const confirm = () => root.querySelector<HTMLButtonElement>("form .confirm")!;
  await vi.waitFor(() => expect(confirm()?.disabled).toBe(false));
  return { card, root, confirm, callWS };
}

const retryWater = {
  mash_water_volume: 20,
  sparge_water_volume: 0,
  sparge_water_reserve_volume: 2,
};
const retryForm = (revision: number) => ({
  ...batchCreateForm({
    schema: planningSchema,
    data: { planned_at: "2026-12-09T14:00:00", ...retryWater },
  }),
  recipe_revision: revision,
  water_targets: { calcium: 50 },
});
const waterQuote = (confirmation: string) => ({
  confirmation,
  doses_g_l: {},
  mash: null,
  sparge: null,
});

function waterEditor(root: ShadowRoot) {
  function action(label: string) {
    return [...root.querySelectorAll<HTMLButtonElement>("ha-button, button")].find(
      (button) => button.textContent?.trim() === label,
    )!;
  }
  async function click(label: string) {
    await vi.waitFor(() => expect(action(label)?.disabled).toBe(false));
    action(label).click();
    await nextTick();
  }
  function input(name: string) {
    return root.querySelector<HTMLInputElement>(`input[id$="-${name}"]`)!;
  }
  function enter(name: string, value: string) {
    input(name).value = value;
    input(name).dispatchEvent(new Event("input"));
  }
  return { action, click, input, enter };
}

it.each(["reimport", "read refusal"] as const)(
  "recovers the unscaled creation recipe by refreshing both reads after %s",
  async (scenario) => {
    const reimport = scenario === "reimport";
    let forms = 0;
    let recipes = 0;
    let quotes = 0;
    const updated = {
      ...stout,
      revision: 2,
      recipe: {
        ...stout.recipe,
        beerjson: { ...stout.recipe.beerjson, batch_size: { value: 42, unit: "l" } },
      },
    };
    const { root, confirm, callWS } = await openBatchCreation(
      () => Promise.resolve({ batch: { id: "batch-1" }, revision: 1 }),
      {
        readForm: () => retryForm(++forms === 1 || !reimport ? 1 : 2),
        readRecipe: () => {
          recipes++;
          if (recipes === 1 || !reimport) {
            if (recipes === 2) throw new Error("Recipe read refused");
            return stout;
          }
          return updated;
        },
        previewWater: (request) =>
          waterQuote(`quote-${request.expected_recipe_revision}-${++quotes}`),
      },
    );
    const { click, enter, input } = waterEditor(root);
    const calls = (type: string) =>
      callWS.mock.calls.map(([r]) => r).filter((r) => r.type === type);
    const preview = "brewery/batches/preview_draft_water_plan";
    const create = "brewery/batches/create";
    enter("mash_water_volume", "23,5");
    await click("Set up mineralization");
    await click("Find salt amounts");
    await vi.waitFor(() => expect(confirm().disabled).toBe(false));
    expect(calls(preview)).toMatchObject([
      { expected_recipe_revision: 1, mash_water_volume: 23.5 },
    ]);
    expect(calls(create)).toHaveLength(0);
    await click("Retry");
    await vi.waitFor(() => {
      const recipes = [
        ...root.querySelectorAll<ExpansionPanel>(".water-editor > ha-expansion-panel"),
      ];
      expect(recipes.map(({ header }) => header)).toEqual(["Recipe comparison"]);
      if (reimport) expect(root.querySelector(".water-metrics")?.textContent).toContain("42 L");
    });
    const reads = calls("brewery/batches/create_form");
    expect(reads).toHaveLength(2);
    expect(recipes).toBe(3);
    expect(input("mash_water_volume").value).toBe("23,5");
    expect(confirm().disabled).toBe(true);
    expect(calls(preview)).toHaveLength(1);
    expect(calls("brewery/batches/preview_scaling")).toHaveLength(0);
    expect(calls(create)).toHaveLength(0);
    await click("Find salt amounts");
    await vi.waitFor(() => expect(confirm().disabled).toBe(false));
    confirm().click();
    await vi.waitFor(() =>
      expect(calls(create)).toMatchObject([
        {
          expected_recipe_revision: reimport ? 2 : 1,
          mash_water_volume: 23.5,
          mineralization: { confirmation: reimport ? "quote-2-2" : "quote-1-2" },
        },
      ]),
    );
  },
);

it.each(["success", "failure"] as const)(
  "discards a late mineralization %s across disconnect and saves only a fresh manual preview",
  async (outcome) => {
    const connection = Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: async () => async () => {},
    });
    const held = Promise.withResolvers<unknown>();
    let revision = 1;
    let previews = 0;
    const { root, confirm, callWS } = await openBatchCreation(
      () => Promise.resolve({ batch: { id: "batch-1" }, revision: 1 }),
      {
        connection,
        readForm: () => retryForm(revision),
        readRecipe: () => ({ ...stout, revision }),
        previewWater: () => (++previews === 1 ? held.promise : waterQuote("fresh")),
      },
    );
    const { action, click } = waterEditor(root);
    const calls = (type: string) =>
      callWS.mock.calls.map(([r]) => r).filter((r) => r.type === type);
    const create = "brewery/batches/create";
    const createForm = "brewery/batches/create_form";
    await click("Set up mineralization");
    await click("Find salt amounts");
    expect(action("Find salt amounts").disabled).toBe(true);
    expect(action("Cancel mineralization editing").disabled).toBe(true);
    expect(action("By dosage").disabled).toBe(true);
    expect(confirm().disabled).toBe(true);
    expect(root.querySelectorAll("ha-spinner")).toHaveLength(1);
    expect(root.querySelector(".mineralization-progress ha-spinner")).toBeTruthy();
    action("Find salt amounts").click();
    root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(previews).toBe(1);
    expect(calls(create)).toHaveLength(0);

    connection.connected = false;
    connection.dispatchEvent(new Event("disconnected"));
    if (outcome === "success") held.resolve(waterQuote("late"));
    else held.reject({ code: "planning_conflict" });
    await vi.waitFor(() => expect(root.querySelector(".mineralization-progress")).toBeNull());
    expect(root.querySelector(".mineralization [role=alert]")).toBeNull();
    expect(root.querySelector(".mineralization")?.textContent).not.toContain("No salt additions");
    expect(confirm().disabled).toBe(true);
    expect(calls(createForm)).toHaveLength(1);

    revision = 2;
    connection.connected = true;
    connection.dispatchEvent(new Event("ready"));
    await vi.waitFor(() => expect(action("Find salt amounts").disabled).toBe(false));
    expect(calls(createForm)).toHaveLength(2);
    expect(confirm().disabled).toBe(true);
    expect(previews).toBe(1);
    expect(calls(create)).toHaveLength(0);
    await click("Find salt amounts");
    await vi.waitFor(() => expect(confirm().disabled).toBe(false));
    confirm().click();
    await vi.waitFor(() =>
      expect(calls(create)).toMatchObject([
        { expected_recipe_revision: 2, mineralization: { confirmation: "fresh" } },
      ]),
    );
  },
);

it.each([
  ["volumes_required", false, false, ["Enter all three water volumes."]],
  [
    "manual",
    true,
    false,
    ["Confirm the water volumes against the current recipe before starting."],
  ],
  ["manual", false, true, ["The grain selection is out of date."]],
  ["manual", false, false, []],
  ["accepted", false, false, []],
  ["outdated", false, false, []],
  ["required", false, false, ["Water mineralization has not been saved."]],
  [
    "volumes_required",
    true,
    true,
    [
      "Confirm the water volumes against the current recipe before starting.",
      "Enter all three water volumes.",
      "The grain selection is out of date.",
    ],
  ],
] as const)(
  "shows server start reasons for %s / scale %s / grain %s",
  async (status, scale, grain, reasons) => {
    const planned_at = "2026-12-09T12:00:00Z";
    const savedPlan = status === "accepted" || status === "outdated";
    const waterVolume = {
      volume: { value: 20, unit: "l" },
      temperature: { value: 20, unit: "C" },
    };
    const callWS = vi.fn(async ({ type }: { type: string }) => {
      switch (type) {
        case "brewery/recipes/list":
          return [];
        case "brewery/batches/list":
          return [
            {
              batch_id: "batch-1",
              recipe_id: "stout",
              recipe_name: "Dry stout",
              planned_at,
              status: "planned",
              revision: 1,
            },
          ];
        case "brewery/batches/get":
          return {
            batch: {
              id: "batch-1",
              brew: { recipe_id: "stout", planned_at },
              clarifications: { milling_selection_outdated: grain },
              water_plan: {
                mash_water_volume: waterVolume,
                sparge_water_volume: waterVolume,
                ...(status === "volumes_required"
                  ? {}
                  : { sparge_water_reserve_volume: waterVolume }),
                ...(savedPlan ? { salt_additions: {} } : {}),
              },
            },
            revision: 1,
            recipe_revision: 1,
            water_targets: status === "required" ? { calcium: 50 } : {},
            water_plan_status: status,
            scaling_outdated: scale,
            start_form: { data: {}, schema: [] },
            edit_form: {
              schema: [],
              data: {
                mash_water_volume: 20,
                sparge_water_volume: 20,
                ...(status === "volumes_required" ? {} : { sparge_water_reserve_volume: 20 }),
              },
            },
          };
        default:
          throw new Error(type);
      }
    });
    const root = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
    await vi.waitFor(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
    const { action } = waterEditor(root);
    await vi.waitFor(() => expect(action("Start brew")?.disabled).toBe(reasons.length > 0));
    expect(
      [...root.querySelectorAll(".start-reasons [role=status]")].map((row) =>
        row.textContent?.trim(),
      ),
    ).toEqual(reasons);
    expect(action(savedPlan ? "Edit water preparation" : "Add water preparation")).toBeDefined();
    expect(action(savedPlan ? "Add water preparation" : "Edit water preparation")).toBeUndefined();
  },
);

it("previews and saves the proposed conditioning after a failed preview and input change", async () => {
  const fullMass = { value: 8, unit: "kg" };
  const selectedMass = { value: 5, unit: "kg" };
  const options = [
    { index: 0, name: "Vienna", mass: selectedMass },
    { index: 1, name: "Pale ale", mass: { value: 3, unit: "kg" } },
  ];
  const preview = (milling_mass: typeof fullMass, water: number) => ({
    options,
    grain: {
      has_grain: true,
      total_mass: fullMass,
      milling_mass,
      conditioning: {
        percentage: { value: 2, unit: "%" },
        water_mass: { value: water, unit: "g" },
      },
    },
  });
  const previewGrain = vi
    .fn()
    .mockResolvedValueOnce(preview(fullMass, 160))
    .mockRejectedValueOnce(new Error("preview failed"))
    .mockResolvedValueOnce(preview(selectedMass, 100));
  const create = vi
    .fn()
    .mockRejectedValueOnce({
      code: "invalid_planning",
      translation_domain: "brewery",
      translation_key: "invalid_planning",
    })
    .mockResolvedValueOnce({ batch: { id: "batch-1" }, revision: 1 });
  const { root, confirm, callWS } = await openBatchCreation(create, { previewGrain });
  const input = () => root.querySelector<HTMLInputElement>(".conditioning input");
  const writes = () =>
    callWS.mock.calls
      .map(([request]) => request)
      .filter(({ type }) => type === "brewery/batches/create");
  expect(input()?.value).toBe("2");
  expect(root.textContent).toContain("160 g");
  expect(previewGrain).toHaveBeenCalledExactlyOnceWith({
    type: "brewery/batches/preview_grain",
    recipe_id: "stout",
    expected_recipe_revision: 1,
    recipe_scale: 1,
    grain_conditioning: 2,
  });

  root.querySelectorAll<HTMLInputElement>(".native-grain-option input")[1]!.click();
  await nextTick();
  expect(root.querySelector(".grain-conditioning dd.outdated")?.textContent).toBe("160 g");
  expect(root.querySelector("[role=alert] ha-button")).toBeNull();
  expect(input()?.value).toBe("2");
  expect(confirm().disabled).toBe(true);
  expect(writes()).toHaveLength(0);
  expect(previewGrain).toHaveBeenCalledTimes(2);

  input()!.value = "2.0";
  input()!.dispatchEvent(new Event("input"));
  await vi.waitFor(() => expect(confirm().disabled).toBe(false));
  expect(root.textContent).toContain("100 g");
  const selected = expect.objectContaining({ milling_indices: [0], grain_conditioning: 2 });
  expect(previewGrain).toHaveBeenNthCalledWith(2, selected);
  expect(previewGrain).toHaveBeenNthCalledWith(3, previewGrain.mock.calls[1]![0]);
  expect(writes()).toHaveLength(0);
  confirm().click();
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  await vi.waitFor(() => {
    expect(root.textContent).toContain("Invalid plan");
    expect(confirm().disabled).toBe(false);
  });
  expect(input()?.value).toBe("2.0");
  expect(writes()).toEqual([selected]);
  confirm().click();
  await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  expect(writes()).toEqual([selected, writes()[0]]);
  expect(previewGrain).toHaveBeenCalledTimes(3);
});

it.each(
  ["create", "edit"].flatMap((mode) =>
    [
      "refusal",
      "disconnect",
      "revision conflict",
      "revision reconnect",
      ...(mode === "create" ? ["scaled reconnect", "scaled reconnect after refusal"] : []),
    ].map((scenario) => ({ mode, scenario })),
  ),
)("recovers grain preview in $mode after $scenario", async ({ mode, scenario }) => {
  const planned = {
    batch_id: "grain-batch",
    recipe_id: "stout",
    recipe_name: "Dry stout",
    planned_at: "2026-12-19T12:00:00Z",
    status: "planned",
    revision: 1,
  };
  const editorRead = mode === "create" ? "brewery/batches/create_form" : "brewery/batches/get";
  const write = mode === "create" ? "brewery/batches/create" : "brewery/batches/set_grain";
  const scaled = scenario.startsWith("scaled reconnect");
  const revised = scenario === "revision reconnect";
  const first = Promise.withResolvers<unknown>();
  const fresh = Promise.withResolvers<void>();
  let holdFresh = false;
  const scalingReplies: ReturnType<typeof Promise.withResolvers<unknown>>[] = [];
  const deferredRead = Promise.withResolvers<void>();
  let holdRead = false;
  let revision = 1;
  let editorPreviews = 0;
  let editing = mode === "create";
  const preview = (indices: number[] = [0, 1]) => ({
    options: (revision === 1 ? ["Vienna", "Pale ale"] : ["Munich", "Pale ale"]).map(
      (name, index) => ({ index, name, mass: { value: index ? 3 : 5, unit: "kg" } }),
    ),
    grain: {
      has_grain: true,
      requires_milling: indices.length > 0,
      total_mass: { value: 8, unit: "kg" },
      milling_mass: { value: indices.reduce((sum, index) => sum + (index ? 3 : 5), 0), unit: "kg" },
    },
  });
  const callWS = vi.fn(
    async (request: {
      type: string;
      expected_recipe_revision?: number;
      recipe_scale?: number;
      milling_indices?: number[];
    }) => {
      switch (request.type) {
        case "brewery/recipes/list":
          return [recipeEntry(stout)];
        case "brewery/recipes/get":
          return { ...stout, revision };
        case "brewery/batches/list":
          return mode === "create" ? [] : [planned];
        case "brewery/batches/create_form":
          if (holdRead) await deferredRead.promise;
          const plan = retryForm(revision);
          return {
            ...plan,
            water_targets: {},
            form: scaled
              ? {
                  schema: [
                    ...plan.form.schema,
                    {
                      name: "scale_recipe",
                      label_key: "ui.planning.scale_recipe",
                      selector: { boolean: {} },
                    },
                  ],
                  data: { ...plan.form.data, scale_recipe: false, sparge_water_volume: 10 },
                }
              : plan.form,
          };
        case "brewery/batches/preview_scaling": {
          const result = Promise.withResolvers<unknown>();
          scalingReplies.push(result);
          return result.promise;
        }
        case "brewery/batches/get":
          if (holdRead) await deferredRead.promise;
          return {
            batch: {
              id: planned.batch_id,
              ...(revised ? { recipe_scale: 0.5 } : {}),
              brew: { recipe_id: planned.recipe_id, planned_at: planned.planned_at },
              clarifications: {
                milling_indices: [0, 1],
                grain_conditioning: { value: 2, unit: "%" },
              },
            },
            revision,
            recipe_revision: revision,
            edit_form: { schema: [], data: {} },
          };
        case "brewery/batches/preview_grain":
          if (request.expected_recipe_revision !== revision) throw { code: "planning_conflict" };
          if (scaled && request.recipe_scale === 1) return new Promise(() => {});
          if (editing && ++editorPreviews === 1 && scenario !== "revision conflict")
            return first.promise;
          if (holdFresh) await fresh.promise;
          return preview(request.milling_indices);
        case "brewery/batches/create":
        case "brewery/batches/set_grain":
          return { batch: { id: planned.batch_id }, revision };
        default:
          throw new Error(request.type);
      }
    },
  );
  const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  card.hass = {
    language: "en",
    user: { is_admin: true },
    config: { time_zone: "Europe/Riga" },
    callWS: callWS as HomeAssistant["callWS"],
    connection,
  };
  const root = card.shadowRoot!;
  const { action } = waterEditor(root);
  const field = () => root.querySelector<HTMLInputElement>(".conditioning input")!;
  const choices = () => [...root.querySelectorAll<HTMLInputElement>(".native-grain-option input")];
  const save = () =>
    mode === "create" ? root.querySelector<HTMLButtonElement>("form .confirm")! : action("Save");
  const requests = (type: string) =>
    callWS.mock.calls.map(([r]) => r).filter((r) => r.type === type);
  const grainRequests = () => requests("brewery/batches/preview_grain");
  function enter(value: string) {
    field().value = value;
    field().dispatchEvent(new Event("input"));
  }
  function blocked() {
    expect(save()?.disabled).toBe(true);
    save().click();
    if (mode === "create")
      root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(requests(write)).toHaveLength(0);
  }
  const scaledReply = {
    recipe_revision: 1,
    recipe_scale: 0.5,
    volumes: { mash: 20, sparge: 10 },
    original: stout.recipe,
    effective: stout.recipe,
  };
  if (mode === "create") {
    await openPlanFromCatalog(root);
    if (scaled) {
      await vi.waitFor(() => expect(root.querySelector("ha-selector")).toBeTruthy());
      root
        .querySelector("ha-selector")!
        .dispatchEvent(new CustomEvent("value-changed", { detail: { value: true } }));
      await vi.waitFor(() => expect(scalingReplies).toHaveLength(1));
      scalingReplies[0]!.resolve(scaledReply);
    }
  } else {
    await vi.waitFor(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
    await vi.waitFor(() => expect(action("Select grain for milling")?.disabled).toBe(false));
    await vi.waitFor(() => expect(grainRequests()).toHaveLength(1));
    editing = true;
    action("Select grain for milling").click();
  }
  await vi.waitFor(() => expect(editorPreviews).toBe(1));

  if (scenario !== "revision conflict") {
    if (scenario === "refusal" || scenario.endsWith("after refusal")) {
      first.reject(new Error("first grain preview refused"));
      await nextTick();
    }
    const reconnect = scenario !== "refusal";
    const before = grainRequests().length;
    if (reconnect) {
      const reads = requests(editorRead).length;
      const previousField = field();
      connection.connected = false;
      connection.dispatchEvent(new Event("disconnected"));
      if (revised) revision = 2;
      connection.connected = true;
      connection.dispatchEvent(new Event("ready"));
      await vi.waitFor(() => expect(requests(editorRead)).toHaveLength(reads + 1));
      if (scaled) {
        await vi.waitFor(() => expect(scalingReplies).toHaveLength(2));
        scalingReplies[1]!.resolve(scaledReply);
      }
      if (revised) await vi.waitFor(() => expect(field()).not.toBe(previousField));
      await vi.waitFor(() => expect(field()?.disabled).toBe(false));
      await nextTick();
    }
    expect(grainRequests()).toHaveLength(before);
    blocked();
    expect(field().disabled).toBe(false);
    expect(choices()).toHaveLength(0);
    expect(root.querySelector(".grain-conditioning dd")).toBeNull();
    expect(action("Retry")).toBeUndefined();
    holdFresh = true;
    enter("2,5");
    await vi.waitFor(() => expect(grainRequests()).toHaveLength(before + 1));
    expect(grainRequests().at(-1)).toMatchObject({
      ...(!revised ? { grain_conditioning: 2.5 } : {}),
      expected_recipe_revision: revision,
      recipe_scale: scaled || (revised && mode === "edit") ? 0.5 : 1,
    });
    first.resolve(preview());
    await nextTick();
    blocked();
    expect(choices()).toHaveLength(0);
    holdFresh = false;
    fresh.resolve();
    if (revised) {
      await vi.waitFor(() => expect(root.textContent).toContain("Munich"));
      expect(field().value).toBe("2,5");
      expect(choices().map((choice) => choice.checked)).toEqual([false, false]);
      expect(grainRequests().at(-1)).toHaveProperty("milling_indices", []);
      choices()[0].click();
      await nextTick();
      await vi.waitFor(() => expect(action("Confirm milling selection")?.disabled).toBe(false));
      blocked();
      action("Confirm milling selection").click();
    }
    await vi.waitFor(() => expect(save()?.disabled).toBe(false));
    if (mode === "create" && !revised)
      expect(grainRequests().at(-1)).not.toHaveProperty("milling_indices");
    else expect(grainRequests().at(-1)).toHaveProperty("milling_indices", revised ? [0] : [0, 1]);
  } else {
    await vi.waitFor(() => expect(save()?.disabled).toBe(false));
    revision = 2;
    choices()[1].click();
    await nextTick();
    blocked();
    const before = grainRequests().length;
    const beforeRead = requests(editorRead).length;
    expect(grainRequests().at(-1)).toMatchObject({ expected_recipe_revision: 1 });
    expect(action("Retry")).toBeUndefined();

    holdRead = true;
    enter("2,500");
    await vi.waitFor(() => expect(requests(editorRead)).toHaveLength(beforeRead + 1));
    blocked();
    expect(grainRequests()).toHaveLength(before);
    deferredRead.resolve();
    await vi.waitFor(() => expect(root.textContent).toContain("Munich"));
    expect(field().value).toBe("2,500");
    expect(choices().map((input) => input.checked)).toEqual([false, false]);
    expect(grainRequests().at(-1)).toMatchObject({
      expected_recipe_revision: 2,
      milling_indices: [],
    });
    choices()[0].click();
    await nextTick();
    await vi.waitFor(() => expect(action("Confirm milling selection")?.disabled).toBe(false));
    blocked();
    action("Confirm milling selection").click();
    await vi.waitFor(() => expect(save()?.disabled).toBe(false));
  }
  save().click();
  await vi.waitFor(() => expect(requests(write)).toHaveLength(1));
  expect(requests(write)[0]).toMatchObject({
    expected_recipe_revision: revision,
    grain_conditioning: 2.5,
    ...(revision === 2 ? { milling_indices: [0] } : {}),
  });
});

it("requires a successful grain preview after clearing the conditioning proposal", async () => {
  const mass = { value: 5, unit: "kg" };
  const grain = {
    options: [{ index: 0, name: "Vienna", mass }],
    grain: { has_grain: true, total_mass: mass, milling_mass: mass },
  };
  const pending = Promise.withResolvers<typeof grain>();
  const retried = Promise.withResolvers<typeof grain>();
  const previewGrain = vi
    .fn()
    .mockResolvedValueOnce(grain)
    .mockReturnValueOnce(pending.promise)
    .mockReturnValueOnce(retried.promise);
  const create = vi.fn(async () => ({ batch: { id: "batch-1" }, revision: 1 }));
  const { root, confirm, callWS } = await openBatchCreation(create, { previewGrain });
  const input = root.querySelector<HTMLInputElement>(".conditioning input")!;
  const submit = () =>
    root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  const writes = () =>
    callWS.mock.calls
      .map(([request]) => request)
      .filter(({ type }) => type === "brewery/batches/create");
  const clearedPreview = {
    type: "brewery/batches/preview_grain",
    recipe_id: "stout",
    expected_recipe_revision: 1,
    recipe_scale: 1,
  };
  const expectBlocked = () => {
    expect(confirm().disabled).toBe(true);
    confirm().click();
    submit();
    expect(writes()).toHaveLength(0);
  };

  expect(input.value).toBe("2");
  expect(previewGrain.mock.calls).toEqual([[{ ...clearedPreview, grain_conditioning: 2 }]]);
  input.value = "";
  input.dispatchEvent(new Event("input"));
  submit();
  expect(writes()).toHaveLength(0);
  await nextTick();
  expect(previewGrain).toHaveBeenNthCalledWith(2, clearedPreview);
  expectBlocked();

  pending.reject(new Error("preview failed"));
  await nextTick();
  expect(root.querySelector(".grain-summary dd.outdated")).toBeTruthy();
  expect(root.querySelector("[role=alert] ha-button")).toBeNull();
  expect(input.value).toBe("");
  expectBlocked();
  expect(previewGrain).toHaveBeenCalledTimes(2);

  input.value = " ";
  input.dispatchEvent(new Event("input"));
  await nextTick();
  expectBlocked();
  expect(previewGrain).toHaveBeenNthCalledWith(3, clearedPreview);
  retried.resolve(grain);
  await vi.waitFor(() => expect(confirm().disabled).toBe(false));
  expect(writes()).toHaveLength(0);
  confirm().click();
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  expect(writes()).toHaveLength(1);
  expect(writes()[0]).not.toHaveProperty("grain_conditioning");
  expect(writes()[0]).not.toHaveProperty("milling_indices");
  expect(previewGrain).toHaveBeenCalledTimes(3);
});

it.each([
  { raw: "", value: undefined },
  { raw: "0", value: 0 },
  { raw: "2,12547", value: 2.12547 },
])("rejects malformed conditioning and saves the corrected input $raw", async ({ raw, value }) => {
  const mass = { value: 5, unit: "kg" };
  const grain = {
    options: [{ index: 0, name: "Vienna", mass }],
    grain: { has_grain: true, total_mass: mass, milling_mass: mass },
  };
  const previewGrain = vi.fn(() => grain);
  const create = vi.fn(async () => ({ batch: { id: "batch-1" }, revision: 1 }));
  const { root, confirm, callWS } = await openBatchCreation(create, { previewGrain });
  const input = () => root.querySelector<HTMLInputElement>(".conditioning input")!;
  function enter(text: string) {
    input().value = text;
    input().dispatchEvent(new Event("input"));
  }
  await vi.waitFor(() => expect(input()).toBeTruthy());
  for (const invalid of ["2,", "abc"]) {
    enter(invalid);
    await nextTick();
    expect(input().getAttribute("aria-invalid")).toBe("true");
    expect(confirm().disabled).toBe(true);
    root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(create).not.toHaveBeenCalled();
    expect(previewGrain).toHaveBeenCalledOnce();
  }
  enter(raw);
  await vi.waitFor(() => expect(confirm().disabled).toBe(false));
  expect(previewGrain).toHaveBeenCalledTimes(2);
  confirm().click();
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  const request = callWS.mock.calls.find(([r]) => r.type === "brewery/batches/create")![0];
  expect(request).not.toHaveProperty("milling_indices");
  if (value === undefined) expect(request).not.toHaveProperty("grain_conditioning");
  else expect(request).toHaveProperty("grain_conditioning", value);
});

it.each(["2,", "abc"])(
  "ignores inapplicable conditioning %s until milling is selected again",
  async (raw) => {
    const mass = { value: 5, unit: "kg" };
    const grain = {
      options: [{ index: 0, name: "Vienna", mass }],
      grain: { has_grain: true, total_mass: mass, milling_mass: mass },
    };
    const previewGrain = vi.fn((_request: { type: string }) => grain);
    const create = vi.fn(async () => ({ batch: { id: "batch-1" }, revision: 1 }));
    const { root, confirm, callWS } = await openBatchCreation(create, { previewGrain });
    const input = () => root.querySelector<HTMLInputElement>(".conditioning input");
    const milling = () => root.querySelector<HTMLInputElement>(".native-grain-option input")!;
    const submit = () =>
      root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));

    await vi.waitFor(() => expect(input()).toBeTruthy());
    expect(milling().checked).toBe(true);
    input()!.value = raw;
    input()!.dispatchEvent(new Event("input"));
    await nextTick();
    expect(confirm().disabled).toBe(true);
    expect(previewGrain).toHaveBeenCalledOnce();

    async function deselect(requestCount: number) {
      milling().click();
      await vi.waitFor(() => expect(confirm().disabled).toBe(false));
      expect(input()?.disabled).toBe(true);
      expect(input()?.value).toBe(raw);
      expect(previewGrain).toHaveBeenCalledTimes(requestCount);
      const request = previewGrain.mock.lastCall![0];
      expect(request).toHaveProperty("milling_indices", []);
      expect(request).not.toHaveProperty("grain_conditioning");
      expect(create).not.toHaveBeenCalled();
    }

    await deselect(2);
    milling().click();
    await nextTick();
    expect(input()?.value).toBe(raw);
    expect(input()?.getAttribute("aria-invalid")).toBe("true");
    expect(confirm().disabled).toBe(true);
    submit();
    expect(create).not.toHaveBeenCalled();
    expect(previewGrain).toHaveBeenCalledTimes(2);

    await deselect(3);
    confirm().click();
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    const writes = callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/create");
    expect(writes).toHaveLength(1);
    expect(writes[0]![0]).toHaveProperty("milling_indices", []);
    expect(writes[0]![0]).not.toHaveProperty("grain_conditioning");
  },
);

it("keeps grain preparation stable during HA updates and submits an explicit empty selection", async () => {
  const vienna = { value: 5, unit: "kg" };
  const pale = { value: 3, unit: "kg" };
  const initial = {
    options: [
      { index: 0, name: "Vienna", mass: vienna },
      { index: 1, name: "Pale ale", mass: pale },
    ],
    grain: {
      has_grain: true,
      total_mass: { value: 8, unit: "kg" },
      milling_mass: { value: 8, unit: "kg" },
    },
  };
  const changed = Promise.withResolvers<unknown>();
  const empty = Promise.withResolvers<unknown>();
  const unexpected = Promise.withResolvers<unknown>();
  const previewGrain = vi
    .fn()
    .mockResolvedValueOnce(initial)
    .mockReturnValueOnce(unexpected.promise);
  const create = vi.fn(async () => ({ batch: { id: "batch-1" }, revision: 1 }));
  const { card, root, confirm, callWS } = await openBatchCreation(create, { previewGrain });
  const choices = () => [...root.querySelectorAll<HTMLInputElement>(".native-grain-option input")];
  const summary = () =>
    root.querySelector(".native-grain-option")?.closest("fieldset")?.parentElement;
  await vi.waitFor(() => {
    expect(choices()).toHaveLength(2);
    expect(summary()?.querySelector(".grain-summary dd")?.textContent).toBe("8 of 8 kg");
  });
  const textBefore = summary()!.textContent;

  for (let update = 0; update < 3; update++) {
    card.hass = {
      language: "en",
      callWS: callWS as HomeAssistant["callWS"],
      user: { is_admin: true },
      config: { time_zone: "Europe/Riga" },
    };
    await nextTick();
    expect(summary()?.textContent).toBe(textBefore);
    expect(confirm().disabled).toBe(false);
  }
  expect(previewGrain).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();

  previewGrain.mockReset().mockReturnValueOnce(changed.promise).mockReturnValueOnce(empty.promise);
  const mass = () => summary()?.querySelector(".grain-summary dd");
  const outdated = () => summary()?.querySelector(".grain-summary dd.outdated");
  const massNode = mass();
  choices()[1].click();
  await nextTick();
  expect(confirm().disabled).toBe(true);
  expect(previewGrain).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ milling_indices: [0] }),
  );
  expect(mass()).toBe(massNode);
  expect(mass()?.textContent).toBe("8 of 8 kg");
  expect(outdated()).toBe(massNode);
  changed.resolve({ ...initial, grain: { ...initial.grain, milling_mass: vienna } });
  await vi.waitFor(() => {
    expect(mass()?.textContent).toBe("5 of 8 kg");
    expect(confirm().disabled).toBe(false);
  });
  expect(outdated()).toBeNull();
  expect(choices().map(({ checked }) => checked)).toEqual([true, false]);

  const late = Promise.withResolvers<unknown>();
  previewGrain.mockReset().mockReturnValueOnce(late.promise).mockReturnValueOnce(empty.promise);
  choices()[1].click();
  choices()[0].click();
  const latest = Promise.withResolvers<unknown>();
  previewGrain.mockReturnValueOnce(latest.promise);
  choices()[1].click();
  await nextTick();
  expect(mass()).toBe(massNode);
  expect(mass()?.textContent).toBe("5 of 8 kg");
  expect(outdated()).toBe(massNode);
  root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(create).not.toHaveBeenCalled();
  expect(previewGrain).toHaveBeenNthCalledWith(3, expect.objectContaining({ milling_indices: [] }));
  expect(confirm().disabled).toBe(true);
  latest.resolve({
    ...initial,
    grain: { ...initial.grain, milling_mass: { value: 0, unit: "kg" } },
  });
  await vi.waitFor(() => expect(confirm().disabled).toBe(false));
  late.resolve(initial);
  empty.resolve({ ...initial, grain: { ...initial.grain, milling_mass: pale } });
  await nextTick();
  expect(mass()?.textContent).toBe("0 of 8 kg");
  expect(outdated()).toBeNull();
  expect(root.querySelector<HTMLInputElement>(".conditioning input")?.value).toBe("2");
  expect(root.querySelector(".grain-conditioning dd")?.textContent).toBe("0 g");
  root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  expect(callWS).toHaveBeenCalledWith(
    expect.objectContaining({ type: "brewery/batches/create", milling_indices: [] }),
  );
});

it.each([
  { change: "date only", recipeRevision: 1, nextSelection: [1], raw: "2", nextConditioning: 2 },
  {
    change: "grain order with zero",
    recipeRevision: 2,
    nextSelection: [0, 1],
    raw: "0",
    nextConditioning: 0,
  },
  {
    change: "grain order with blank",
    recipeRevision: 2,
    nextSelection: [0, 1],
    raw: "",
    nextConditioning: undefined,
  },
])(
  "requires another grain Save after a conflict caused by $change",
  async ({ recipeRevision, nextSelection, raw, nextConditioning }) => {
    const planned = {
      batch_id: "grain-batch",
      recipe_id: "stout",
      recipe_name: "Dry stout",
      planned_at: "2026-12-09T12:00:00Z",
      status: "planned",
      revision: 1,
    };
    const rescheduledAt = "2026-12-10T12:00:00Z";
    let revision = 1;
    let saves = 0;
    const callWS = vi.fn(async (request: { type: string }) => {
      switch (request.type) {
        case "brewery/recipes/list":
          return [recipeEntry(stout)];
        case "brewery/batches/list":
          return [planned];
        case "brewery/batches/get":
          return {
            batch: {
              id: planned.batch_id,
              brew: {
                recipe_id: planned.recipe_id,
                planned_at:
                  revision !== 1 && recipeRevision === 1 ? rescheduledAt : planned.planned_at,
              },
            },
            revision,
            recipe_revision: revision === 1 ? 1 : recipeRevision,
            recipe_name: planned.recipe_name,
            edit_form: { data: {}, schema: [] },
          };
        case "brewery/batches/preview_grain": {
          const names =
            revision !== 1 && recipeRevision === 2
              ? ["Dark malt", "Pale malt"]
              : ["Pale malt", "Dark malt"];
          const mass = { value: 1, unit: "kg" };
          return {
            options: names.map((name, index) => ({ index, name, mass })),
            grain: {
              has_grain: true,
              requires_milling: true,
              total_mass: mass,
              milling_mass: mass,
            },
          };
        }
        case "brewery/batches/set_grain":
          if (++saves === 1) {
            revision = 2;
            throw { code: "planning_conflict" };
          }
          revision = 3;
          return {};
      }
    });
    const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
    const root = card.shadowRoot!;
    const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
    const button = (label: string) =>
      [...root.querySelectorAll<HTMLButtonElement>("button, ha-button")].find(
        (item) => item.textContent?.trim() === label,
      );
    const choices = () => [
      ...root.querySelectorAll<HTMLInputElement>(".native-grain-option input"),
    ];
    const conditioning = () => root.querySelector<HTMLInputElement>(".conditioning input")!;
    const writes = () =>
      callWS.mock.calls
        .map(([request]) => request)
        .filter(({ type }) => type === "brewery/batches/set_grain");

    await vi.waitFor(() => expect(row()).toBeTruthy());
    row()!.click();
    await vi.waitFor(() => expect(button("Select grain for milling")?.disabled).toBe(false));
    if (recipeRevision === 1) {
      const chooseGrain = button("Select grain for milling")!;
      const section = chooseGrain.closest("section")!;
      await vi.waitFor(() => expect(section.querySelectorAll("li")).toHaveLength(2));
      const summary = section.textContent;
      const calls = callWS.mock.calls.length;
      for (let update = 0; update < 3; update++) {
        card.hass = {
          language: "en",
          callWS: callWS as HomeAssistant["callWS"],
          user: { is_admin: true },
        };
        await nextTick();
        expect(section.textContent).toBe(summary);
        expect(button("Select grain for milling")).toBe(chooseGrain);
      }
      expect(callWS.mock.calls).toHaveLength(calls);
    }
    button("Select grain for milling")!.click();
    await vi.waitFor(() => expect(choices()).toHaveLength(2));
    choices()[0].click();
    conditioning().value = raw;
    conditioning().dispatchEvent(new Event("input"));
    await vi.waitFor(() =>
      expect(callWS).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "brewery/batches/preview_grain",
          milling_indices: [1],
          ...(nextConditioning === undefined ? {} : { grain_conditioning: nextConditioning }),
        }),
      ),
    );
    await vi.waitFor(() => expect(button("Save")?.disabled).toBe(false));
    if (recipeRevision === 1) {
      const calls = callWS.mock.calls.length;
      const summary = choices()[0].closest("section")!.textContent;
      for (let update = 0; update < 3; update++) {
        card.hass = {
          language: "en",
          callWS: callWS as HomeAssistant["callWS"],
          user: { is_admin: true },
        };
        await nextTick();
        expect(choices()[0].closest("section")?.textContent).toBe(summary);
        expect(button("Save")?.disabled).toBe(false);
      }
      expect(callWS.mock.calls).toHaveLength(calls);
    }
    if (recipeRevision === 1) {
      const staleSave = button("Save")!;
      card.hass = {
        language: "en",
        callWS: callWS as HomeAssistant["callWS"],
        user: { is_admin: false },
      };
      await vi.waitFor(() => expect(conditioning()).toBeNull());
      staleSave.click();
      expect(writes()).toHaveLength(0);
      card.hass = {
        language: "en",
        callWS: callWS as HomeAssistant["callWS"],
        user: { is_admin: true },
      };
      await vi.waitFor(() => expect(button("Select grain for milling")).toBeTruthy());
      button("Select grain for milling")!.click();
      await vi.waitFor(() => expect(choices()).toHaveLength(2));
      choices()[0].click();
      conditioning().value = raw;
      conditioning().dispatchEvent(new Event("input"));
      await vi.waitFor(() => expect(button("Save")?.disabled).toBe(false));
    }
    button("Save")!.click();

    await vi.waitFor(() => {
      expect(root.textContent).toContain("The batch or recipe changed");
      expect(button("Save")?.disabled).toBe(recipeRevision === 2);
    });
    if (recipeRevision === 2) {
      expect(conditioning().value).toBe(raw);
      expect(choices().every((choice) => !choice.checked)).toBe(true);
      card.hass = {
        language: "ru",
        callWS: callWS as HomeAssistant["callWS"],
        user: { is_admin: true },
      };
      await vi.waitFor(() => expect(root.textContent).toContain("Технология"));
      expect(conditioning().value).toBe(raw);
      expect(writes()).toHaveLength(1);
      card.hass = {
        language: "en",
        callWS: callWS as HomeAssistant["callWS"],
        user: { is_admin: true },
      };
      choices().forEach((choice) => choice.click());
      await vi.waitFor(() => expect(button("Confirm milling selection")?.disabled).toBe(false));
      button("Confirm milling selection")!.click();
      await vi.waitFor(() => expect(button("Save")?.disabled).toBe(false));
      expect(writes()).toHaveLength(1);
    }
    expect(root.querySelector(".planned-start time")?.getAttribute("datetime")).toBe(
      recipeRevision === 1 ? rescheduledAt : planned.planned_at,
    );
    expect(writes()).toHaveLength(1);
    expect(writes()[0]).toMatchObject({
      expected_revision: 1,
      expected_recipe_revision: 1,
      milling_indices: [1],
      ...(nextConditioning === undefined ? {} : { grain_conditioning: nextConditioning }),
    });
    expect(choices().flatMap((choice, index) => (choice.checked ? [index] : []))).toEqual(
      nextSelection,
    );
    expect(conditioning().value).toBe(nextConditioning?.toString() ?? "");

    button("Save")!.click();
    await vi.waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]).toEqual({
      type: "brewery/batches/set_grain",
      batch_id: planned.batch_id,
      expected_revision: 2,
      expected_recipe_revision: recipeRevision,
      milling_indices: nextSelection,
      ...(nextConditioning === undefined ? {} : { grain_conditioning: nextConditioning }),
    });
  },
);

it("keeps ordinary confirmation available after a confirmed create rejection", async () => {
  const create = vi
    .fn()
    .mockRejectedValueOnce({
      code: "invalid_planning",
      message: "Check the plan",
      translation_domain: "brewery",
      translation_key: "invalid_planning",
    })
    .mockResolvedValueOnce({ batch: { id: "batch-1" }, revision: 1 });
  const { root, confirm } = await openBatchCreation(create);
  confirm().click();
  await vi.waitFor(() => expect(root.textContent).toContain("Invalid plan"));
  expect(root.textContent).not.toContain("Create again despite duplicate risk");
  expect(create).toHaveBeenCalledOnce();
  expect(confirm().disabled).toBe(false);
  confirm().click();
  await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
});

it("keeps the active plan and its create warning across detach and reattach", async () => {
  const submitted = Promise.withResolvers<never>();
  const create = vi.fn(() => submitted.promise);
  const { card, root, confirm, callWS } = await openBatchCreation(create);

  const original = confirm();
  confirm().click();
  card.remove();
  document.body.append(card);
  await vi.waitFor(() => expect(confirm()?.disabled).toBe(true));
  expect(confirm()).toBe(original);
  expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/create_form")).toHaveLength(
    1,
  );
  submitted.reject({ code: 3, message: "Connection lost" });

  await vi.waitFor(() => expect(root.textContent).toContain("The batch may have been saved."));
  expect(confirm().disabled).toBe(true);
  expect(create).toHaveBeenCalledOnce();
});

it("uses the saved ID after create completes while the card is detached", async () => {
  const submitted = Promise.withResolvers<{ batch: { id: string } }>();
  const create = vi.fn(() => submitted.promise);
  const { card, root, confirm, callWS } = await openBatchCreation(create);

  confirm().click();
  card.remove();
  submitted.resolve({ batch: { id: "batch-1" } });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(callWS.mock.calls.some(([r]) => r.type === "brewery/batches/get")).toBe(false);
  document.body.append(card);

  await vi.waitFor(() => expect(root.getElementById("batch-tab-overview")).toBeTruthy());
  expect(callWS).toHaveBeenCalledWith({ type: "brewery/batches/get", batch_id: "batch-1" });
  expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/create_form")).toHaveLength(
    1,
  );
  root.querySelector("ha-button")!.click(); // Back
  await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Dry stout"));
  expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/recipes/get")).toHaveLength(3);
});

it("opts into history only for true and releases it on disable", async ({ onTestFinished }) => {
  const original = history.state;
  const push = vi.spyOn(history, "pushState").mockImplementation(() => {});
  const replace = vi.spyOn(history, "replaceState");
  const add = vi.spyOn(window, "addEventListener");
  const remove = vi.spyOn(window, "removeEventListener");
  onTestFinished(() => {
    vi.restoreAllMocks();
    history.replaceState(original, "");
  });

  const callWS = vi.fn(async ({ type }: { type: string }) =>
    type === "brewery/batches/list"
      ? []
      : type === "brewery/recipes/list"
        ? [recipeEntry(stout)]
        : stout,
  );
  const card = mountCatalog(callWS as HomeAssistant["callWS"]);
  const root = card.shadowRoot!;
  const open = async () => {
    await vi.waitFor(() => expect(root.querySelector(".recipes button")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipes button")!.click();
    await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Dry stout"));
  };

  await open();
  expect(push).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
  expect(add.mock.calls.some(([event]) => event === "popstate")).toBe(false);
  root.querySelector("ha-button")!.click();
  card.setConfig({ navigation_history: true });
  card.setConfig({ navigation_history: true });
  await open();
  expect(push).toHaveBeenCalledOnce();
  expect(add.mock.calls.filter(([event]) => event === "popstate")).toHaveLength(1);
  card.setConfig({ navigation_history: false });
  expect(remove.mock.calls.filter(([event]) => event === "popstate")).toHaveLength(1);
  root.querySelector("ha-button")!.click();
  await open();
  expect(push).toHaveBeenCalledOnce();
});

it("finds the saved batch after losing the create response", async () => {
  const saved = {
    batch_id: "batch-1",
    recipe_id: "stout",
    recipe_name: "Dry stout",
    planned_at: "2026-12-09T14:00:00+02:00",
    status: "planned",
    revision: 1,
  };
  const batches: (typeof saved)[] = [];
  const create = vi.fn(async () => {
    batches.push(saved);
    throw new Error("Connection lost");
  });
  const { root, confirm, callWS } = await openBatchCreation(create, {
    list: () => batches.slice(),
  });
  confirm().click();
  await vi.waitFor(() => expect(root.textContent).toContain("The batch may have been saved."));
  root.querySelector("ha-button")!.click();
  await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Dry stout"));
  root.querySelector("ha-button")!.click();
  const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
  await vi.waitFor(() => expect(row()?.textContent).toContain("Dry stout"));
  row()!.click();
  await vi.waitFor(() =>
    expect(callWS).toHaveBeenCalledWith({ type: "brewery/batches/get", batch_id: saved.batch_id }),
  );
  expect(create).toHaveBeenCalledOnce();
});

function mockHistory(onTestFinished: (cleanup: () => void) => void) {
  const original = history.state;
  const previous: unknown[] = [];
  const push = vi.spyOn(history, "pushState").mockImplementation((state) => {
    previous.push(history.state);
    history.replaceState(state, "");
  });
  onTestFinished(() => {
    push.mockRestore();
    history.replaceState(original, "");
  });
  const pop = (state: unknown) => {
    history.replaceState(state, "");
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  };
  return { previous, pop };
}

it("keeps the confirmed batch on Forward when the first get fails", async ({ onTestFinished }) => {
  const { previous, pop } = mockHistory(onTestFinished);
  const get = vi
    .fn()
    .mockRejectedValueOnce(new Error("Connection lost"))
    .mockResolvedValueOnce({ batch: { id: "batch-1" }, revision: 1 });
  const create = vi.fn(async () => ({ batch: { id: "batch-1" } }));
  const { root, confirm, callWS } = await openBatchCreation(create, { get, history: true });
  confirm().click();
  await vi.waitFor(() => expect(root.querySelector("ha-alert")).toBeTruthy());
  const saved = history.state;
  pop(previous.at(-1));
  await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Dry stout"));
  pop(saved);
  await vi.waitFor(() => expect(root.getElementById("batch-tab-overview")).toBeTruthy());
  const reads = callWS.mock.calls.flatMap(([request]) =>
    request.type === "brewery/batches/get" ? [request] : [],
  );
  expect(reads).toEqual([
    { type: "brewery/batches/get", batch_id: "batch-1" },
    { type: "brewery/batches/get", batch_id: "batch-1" },
  ]);
  expect(create).toHaveBeenCalledOnce();
});

it("preserves the uncertain create through the catalog until explicit retry", async () => {
  const create = vi
    .fn()
    .mockRejectedValueOnce({ code: 3, message: "Connection lost" })
    .mockResolvedValueOnce({ batch: { id: "batch-1" } });
  const { root, confirm, callWS } = await openBatchCreation(create);
  confirm().click();
  await vi.waitFor(() => expect(root.textContent).toContain("The batch may have been saved."));

  root.querySelector("ha-button")!.click(); // Back to recipe
  await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Dry stout"));
  root.querySelector("ha-button")!.click(); // Back to catalog
  await openPlanFromCatalog(root);
  await vi.waitFor(() => expect(root.textContent).toContain("The batch may have been saved."));
  expect(confirm().disabled).toBe(true);
  root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await nextTick();
  expect(create).toHaveBeenCalledOnce();

  [...root.querySelectorAll<HTMLButtonElement>("button, ha-button")]
    .find((button) => button.textContent?.trim() === "Create again despite duplicate risk")!
    .click();
  await vi.waitFor(() => expect(root.getElementById("batch-tab-overview")).toBeTruthy());
  const writes = callWS.mock.calls.filter(([request]) => request.type === "brewery/batches/create");
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
});

it("corrects a system Back during a shopping submission and allows Back after it settles", async ({
  onTestFinished,
}) => {
  const { previous, pop } = mockHistory(onTestFinished);
  const go = vi.spyOn(history, "go").mockImplementation(() => {});
  onTestFinished(() => go.mockRestore());

  const submitted = Promise.withResolvers<void>();
  const { card, root, addItem, openRecipe } = mountShopping();
  card.setConfig({ navigation_history: true });
  addItem.mockReturnValue(submitted.promise);
  const purchases = await openRecipe();
  const recipe = history.state;
  const catalog = previous.at(-1);
  purchases.querySelector("ha-button")!.click();
  await vi.waitFor(() => expect(addItem).toHaveBeenCalled());

  pop(catalog);
  expect(go).toHaveBeenCalledExactlyOnceWith(1);
  pop(recipe);
  await nextTick();
  expect(root.querySelector("h2")?.textContent).toBe("Dry stout");

  submitted.resolve();
  await vi.waitFor(() => expect(root.querySelector("ha-button")?.disabled).toBe(false));
  pop(catalog);
  await vi.waitFor(() => expect(root.querySelector(".recipes button")).toBeTruthy());
  expect(go).toHaveBeenCalledOnce();
});

function manageDialog(
  onTestFinished: (cleanup: () => void) => void,
  tag: string,
  withHistory = false,
) {
  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "open" });
  document.body.append(host);
  const listener = async (event: Event) => {
    const { dialogTag, dialogImport, dialogParams } = (
      event as CustomEvent<{
        dialogTag: string;
        dialogImport: () => Promise<unknown>;
        dialogParams: unknown;
      }>
    ).detail;
    if (dialogTag !== tag) return;
    await dialogImport();
    const dialog = Object.assign(document.createElement(dialogTag), { params: dialogParams });
    if (withHistory) {
      const lower = history.state?.dialog;
      if (lower) history.replaceState({ dialog: tag }, "");
      else history.pushState({ dialog: tag }, "");
      dialog.addEventListener("dialog-closed", () => {
        if (history.state?.dialog !== tag) return;
        if (lower) history.replaceState({ dialog: lower }, "");
        else history.back();
      });
    }
    root.append(dialog);
  };
  document.body.addEventListener("show-dialog", listener);
  const current = () =>
    root.querySelector(tag) as (HTMLElement & { closeDialog(): boolean }) | null;
  const pop = () => {
    if (!history.state?.dialog) current()?.closeDialog();
  };
  if (withHistory) window.addEventListener("popstate", pop);
  onTestFinished(() => {
    document.body.removeEventListener("show-dialog", listener);
    window.removeEventListener("popstate", pop);
    host.remove();
  });
  return current;
}

function manageDeleteDialog(onTestFinished: (cleanup: () => void) => void) {
  return manageDialog(onTestFinished, "brewery-delete-dialog");
}

function dialogButton(dialog: HTMLElement | null, label: string) {
  return [...(dialog?.shadowRoot?.querySelectorAll("ha-button") ?? [])].find(
    (button) => button.textContent === label,
  );
}

it("reconfirms an updated recipe revision after a delete conflict and refreshes both catalogs", async ({
  onTestFinished,
}) => {
  const dialog = manageDeleteDialog(onTestFinished);
  let current = stout;
  const deletion = Promise.withResolvers<null>();
  const callWS = vi.fn(async (request: { type: string; expected_revision?: number }) => {
    switch (request.type) {
      case "brewery/recipes/list":
        return current ? [recipeEntry(current)] : [];
      case "brewery/batches/list":
        return [];
      case "brewery/recipes/get":
        return current;
      case "brewery/recipes/delete":
        if (request.expected_revision === 1) {
          current = {
            revision: 2,
            recipe: {
              ...stout.recipe,
              beerjson: { ...stout.recipe.beerjson, name: "Revised stout" },
            },
          };
          throw { code: "revision_conflict" };
        }
        return deletion.promise;
    }
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
  const root = card.shadowRoot!;
  await vi.waitFor(() => expect(root.querySelector(".recipes button")).toBeTruthy());
  root.querySelector<HTMLElement>(".recipes button")!.click();
  const open = async () => {
    await vi.waitFor(() => {
      expect(root.querySelector("ha-icon-button")).toMatchObject({ disabled: false });
    });
    root.querySelector<HTMLElement>("ha-icon-button")!.click();
    await vi.waitFor(() => expect(dialog()?.shadowRoot?.querySelector("ha-dialog")).toBeTruthy());
    return dialog()!.shadowRoot!;
  };
  const cancel = await open();
  expect(cancel.querySelector("[autofocus]")?.textContent).toBe("Cancel");
  dialog()!.closeDialog();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  const deleteCalls = () => callWS.mock.calls.filter(([r]) => r.type === "brewery/recipes/delete");
  expect(deleteCalls()).toHaveLength(0);

  const first = await open();
  expect(first.textContent).toContain("Dry stout");
  first.querySelector<HTMLElement>("[variant=danger]")!.click();
  await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Revised stout"));
  expect(root.textContent).toContain("The item has changed");

  const second = await open();
  expect(second.textContent).toContain("Revised stout");
  const confirm = second.querySelector<HTMLElement>("[variant=danger]")!;
  confirm.click();
  confirm.click();
  await nextTick();
  expect(deleteCalls()).toEqual([
    [{ type: "brewery/recipes/delete", recipe_id: "stout", expected_revision: 1 }],
    [{ type: "brewery/recipes/delete", recipe_id: "stout", expected_revision: 2 }],
  ]);
  expect(root.querySelector("[inert]")).toBeTruthy();
  deletion.resolve(null);
  await vi.waitFor(() =>
    expect(callWS.mock.calls.filter(([r]) => r.type.endsWith("/list"))).toHaveLength(4),
  );
});

it.each([
  { status: "planned", link: "none" },
  { status: "cancelled", link: "none" },
  { status: "cancelled", link: "prepared" },
  { status: "cancelled", link: "confirmed" },
] as const)(
  "checks $status batch deletion with $link fermentation after a lost response",
  async ({ status, link }) => {
    const dialog = manageDeleteDialog(onTestFinished);
    let absent = false;
    const planned = {
      batch_id: "b2",
      recipe_id: "stout",
      recipe_name: "Dry stout",
      planned_at: "2090-12-09T14:00:00Z",
      status,
      revision: 1,
    };
    const callWS = vi.fn(async ({ type }: { type: string }) => {
      switch (type) {
        case "brewery/recipes/list":
          return [recipeEntry(stout)];
        case "brewery/batches/list":
          return absent ? [] : [planned];
        case "brewery/batches/get":
          if (absent) throw { code: "batch_not_found" };
          return {
            batch: {
              id: planned.batch_id,
              brew:
                status === "cancelled"
                  ? {
                      recipe: stout.recipe,
                      planned_at: planned.planned_at,
                      started_at: "2091-01-03T10:00:00Z",
                      journal: [
                        ...(link === "none"
                          ? []
                          : [
                              {
                                type: "transfer",
                                fermentation_batch_id: "synthetic-request",
                                ...(link === "confirmed"
                                  ? { fermentation_entry_id: "synthetic-entry" }
                                  : {}),
                              },
                            ]),
                        {
                          type: "transition",
                          to: "cancelled",
                          occurred_at: "2091-01-03T11:00:00Z",
                        },
                      ],
                    }
                  : { planned_at: planned.planned_at },
            },
            recipe_name: planned.recipe_name,
            ...(status === "planned" ? { edit_form: { data: {}, schema: [] } } : {}),
            revision: 3,
          };
        case "brewery/batches/delete":
          absent = true;
          throw new Error("Connection lost");
      }
    });
    const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
    const root = card.shadowRoot!;
    await vi.waitFor(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
    await vi.waitFor(() =>
      expect(root.querySelector('ha-dropdown-item[value="delete"]')).toMatchObject({
        disabled: false,
      }),
    );
    selectMenuItem(root.querySelector<HTMLElement>('ha-dropdown-item[value="delete"]')!);
    await vi.waitFor(() => expect(dialog()).toBeTruthy());
    expect(dialog()!.shadowRoot!.textContent).toContain("Dry stout");
    expect(dialog()!.shadowRoot!.textContent).toContain(status === "cancelled" ? "2091" : "2090");
    if (status === "cancelled") {
      expect(dialog()!.shadowRoot!.textContent).toContain("journal and measurements");
    }
    const externalWarning = "the resulting device cannot be linked to the deleted batch";
    expect(dialog()!.shadowRoot!.textContent?.includes(externalWarning)).toBe(link === "prepared");
    if (link === "prepared") {
      const callsBeforeCancel = callWS.mock.calls.length;
      dialog()!.shadowRoot!.querySelector<HTMLElement>('[slot="secondaryAction"]')!.click();
      await vi.waitFor(() => expect(dialog()).toBeNull());
      expect(callWS.mock.calls).toHaveLength(callsBeforeCancel);
      selectMenuItem(root.querySelector<HTMLElement>('ha-dropdown-item[value="delete"]')!);
      await vi.waitFor(() => expect(dialog()!.shadowRoot!.textContent).toContain(externalWarning));
    }
    dialog()!.shadowRoot!.querySelector<HTMLElement>("[variant=danger]")!.click();
    await vi.waitFor(() =>
      expect(root.textContent).toContain(
        "Home Assistant did not confirm the deletion. The item is now absent.",
      ),
    );
    expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/delete")).toEqual([
      [{ type: "brewery/batches/delete", batch_id: "b2", expected_revision: 3 }],
    ]);
    await vi.waitFor(() => expect(root.querySelector(".batches ha-list-item-button")).toBeNull());
    expect(
      callWS.mock.calls.every(([{ type }]) =>
        [
          "brewery/recipes/list",
          "brewery/batches/list",
          "brewery/batches/get",
          "brewery/batches/delete",
        ].includes(type),
      ),
    ).toBe(true);
  },
);

it.each([
  { kind: "recipe", result: "success" },
  { kind: "batch", result: "lost" },
])(
  "keeps a $kind deletion locked across remount until its $result result",
  async ({ kind, result }) => {
    const dialog = manageDeleteDialog(onTestFinished);
    const deletion = Promise.withResolvers<null>();
    const row = kind === "recipe" ? ".recipes button" : ".batches ha-list-item-button";
    const namespace = kind === "recipe" ? "recipes" : "batches";
    const command = `brewery/${namespace}/delete`;
    const get = `brewery/${namespace}/get`;
    let deleted = false;
    const planned = {
      batch_id: "b2",
      recipe_id: "stout",
      recipe_name: "Dry stout",
      planned_at: "2090-12-09T14:00:00Z",
      status: "planned",
      revision: 1,
    };
    const callWS = vi.fn(async ({ type }: { type: string }) => {
      switch (type) {
        case "brewery/recipes/list":
          return deleted && kind === "recipe" ? [] : [recipeEntry(stout)];
        case "brewery/batches/list":
          return deleted && kind === "batch" ? [] : [planned];
        case "brewery/recipes/get":
          return stout;
        case "brewery/batches/get":
          return {
            batch: { id: planned.batch_id, brew: { planned_at: planned.planned_at } },
            recipe_name: planned.recipe_name,
            edit_form: { data: {}, schema: [] },
            revision: 3,
          };
        case command:
          return deletion.promise;
      }
    });
    const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
    const root = card.shadowRoot!;
    const calls = (type: string) => callWS.mock.calls.filter(([request]) => request.type === type);
    const trigger = () =>
      root.querySelector<HTMLElement & { disabled: boolean }>(
        kind === "batch" ? 'ha-dropdown-item[value="delete"]' : "ha-icon-button",
      );
    await vi.waitFor(() => expect(root.querySelector(row)).toBeTruthy());
    root.querySelector<HTMLElement>(row)!.click();
    await vi.waitFor(() => expect(trigger()?.disabled).toBe(false));
    if (kind === "batch") selectMenuItem(trigger()!);
    else trigger()!.click();
    await vi.waitFor(() => expect(dialog()).toBeTruthy());
    dialog()!.shadowRoot!.querySelector<HTMLElement>("[variant=danger]")!.click();
    await vi.waitFor(() => expect(calls(command)).toHaveLength(1));

    card.remove();
    document.body.append(card);
    await vi.waitFor(() => expect(root.querySelector("[inert]")).toBeTruthy());
    expect(calls(get)).toHaveLength(1);
    expect(!trigger() || trigger()?.disabled || trigger()?.closest("[inert]")).toBeTruthy();
    expect(root.querySelector("ha-button")?.disabled).toBe(true);

    if (result === "success") {
      deleted = true;
      deletion.resolve(null);
      await vi.waitFor(() => expect(calls("brewery/batches/list")).toHaveLength(2));
      await vi.waitFor(() => expect(root.querySelector(row)).toBeNull());
    } else {
      deletion.reject(new Error("Connection lost"));
      await vi.waitFor(() => expect(root.textContent).toContain("Home Assistant did not confirm"));
      expect(calls(get)).toHaveLength(2);
      card.remove();
      document.body.append(card);
      await vi.waitFor(() => expect(trigger()?.disabled).toBe(false));
      expect(root.textContent).toContain("Home Assistant did not confirm");
    }
    expect(calls(command)).toHaveLength(1);
  },
);

it("retains a late deletion result without redirecting the other recipe", async () => {
  const dialog = manageDeleteDialog(onTestFinished);
  const deletion = Promise.withResolvers<null>();
  const other = {
    ...stout,
    recipe: {
      ...stout.recipe,
      id: "other",
      beerjson: {
        ...stout.recipe.beerjson,
        name: "Other recipe",
      },
    },
  };
  const callWS = vi.fn(async ({ type, recipe_id }: { type: string; recipe_id?: string }) => {
    if (type === "brewery/recipes/delete") return deletion.promise;
    if (type === "brewery/recipes/get") return recipe_id === "other" ? other : stout;
    return [];
  });
  const navigation = createCardNavigation();
  navigation.push({ name: "recipe", id: "stout" });
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(Card, {
    hass: { language: "en", callWS, user: { is_admin: true } },
    navigation,
    back: navigation.back,
  });
  app.mount(root);
  onTestFinished(() => app.unmount());
  const trigger = () => root.querySelector<HTMLElement & { disabled: boolean }>("ha-icon-button");
  await vi.waitFor(() => expect(trigger()?.disabled).toBe(false));
  trigger()!.click();
  await vi.waitFor(() => expect(dialog()).toBeTruthy());
  dialog()!.shadowRoot!.querySelector<HTMLElement>("[variant=danger]")!.click();
  await vi.waitFor(() => expect(root.querySelector("[inert]")).toBeTruthy());

  navigation.replace({ name: "catalog" });
  await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("No recipes"));
  navigation.push({ name: "recipe", id: "other" });
  await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Other recipe"));
  deletion.resolve(null);
  await vi.waitFor(() =>
    expect(
      navigation.deletion({ name: "recipe", id: "stout" }).state.get()["recipe:stout"],
    ).toEqual({
      phase: "deleted",
    }),
  );
  expect(root.querySelector("h2")?.textContent).toBe("Other recipe");
  navigation.push({ name: "recipe", id: "stout" });
  await vi.waitFor(() => expect(navigation.state.get().screen.name).toBe("catalog"));
});

const brewStart = "2026-10-25T00:00:00Z";
const brewObserved = "2026-10-25T02:00:00Z";
function brewSnapshot(overrides: Partial<BrewState> = {}): BrewState {
  return {
    batch_id: "batch-1",
    revision: 1,
    stage: "lautering",
    stage_started_at: brewStart,
    started_at: brewStart,
    observed_at: brewObserved,
    time_zone: "Europe/Riga",
    sparge: { added_l: 0, planned_l: 6, remaining_l: 6 },
    transferred_l: null,
    residual_l: null,
    commands: [],
    journal: [],
    ...overrides,
  };
}

function selectMenuItem(item: HTMLElement) {
  item
    .closest("ha-dropdown")!
    .dispatchEvent(
      new CustomEvent("wa-select", { detail: { item: { value: item.getAttribute("value") } } }),
    );
}

function brewFixture(
  initial: BrewState,
  respond: (request: Record<string, unknown>) => unknown,
  language = "en",
  numberFormat = "language",
  timeFormat: NonNullable<HomeAssistant["locale"]>["time_format"] = "24",
) {
  let snapshot = initial;
  let holdSnapshot = false;
  const connection = new EventTarget();
  const subscribers: ((value: BrewState) => void)[] = [];
  const unsubscribe = vi.fn(async () => {});
  const subscribeMessage = vi.fn(async (callback: (value: BrewState) => void) => {
    subscribers.push(callback);
    if (!holdSnapshot) callback(snapshot);
    return unsubscribe;
  });
  const socket = Object.assign(connection, {
    connected: true,
    subscribeMessage: (callback: (value: BrewState) => void, request: { type: string }) =>
      request.type === "brewery/catalog/subscribe"
        ? Promise.resolve(async () => {})
        : subscribeMessage(callback),
  });
  const callWS = vi.fn(async (request: Record<string, unknown>) => {
    switch (request.type) {
      case "brewery/recipes/list":
        return [];
      case "brewery/batches/list":
        return [
          {
            batch_id: "batch-1",
            recipe_id: "stout",
            recipe_name: "Dry stout",
            planned_at: brewStart,
            status: "active",
            revision: 2,
          },
        ];
      case "brewery/batches/get":
        return {
          batch: { id: "batch-1", brew: { started_at: brewStart, recipe: stout.recipe } },
          revision: snapshot.revision,
          completed_brew: snapshot.stage === "completed",
        };
      default:
        return respond(request);
    }
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
  const client: HomeAssistant = {
    callWS: callWS as HomeAssistant["callWS"],
    user: { is_admin: true },
    language,
    connection: socket as HomeAssistant["connection"],
    config: { time_zone: "Europe/Riga" },
    locale: { number_format: numberFormat, time_format: timeFormat },
  };
  card.hass = client;
  const root = card.shadowRoot!;
  const button = (label: string) =>
    [...root.querySelectorAll<HTMLElement>("button, ha-button, ha-dropdown-item")].find(
      (item) => (item.querySelector(".command-label") ?? item).textContent?.trim() === label,
    );
  async function click(label: string) {
    await vi.waitFor(() => expect(button(label), label).toBeDefined());
    const action = button(label)!;
    if (action.localName === "ha-dropdown-item") selectMenuItem(action);
    else action.click();
    await nextTick();
  }
  async function openBatch() {
    await vi.waitFor(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
    await nextTick();
  }
  async function open() {
    await openBatch();
    await click(language === "ru" ? "Открыть варку" : "Open brew");
  }
  function push(state: BrewState, publish = true) {
    snapshot = state;
    if (publish) subscribers.at(-1)?.(state);
  }
  function disconnect() {
    socket.connected = false;
    socket.dispatchEvent(new Event("disconnected"));
  }
  async function readyWithoutSnapshot() {
    holdSnapshot = true;
    const count = subscribers.length;
    socket.connected = true;
    socket.dispatchEvent(new Event("ready"));
    await vi.waitFor(() => expect(subscribers).toHaveLength(count + 1));
  }
  function enter(name: string, value: string) {
    const field = input(name);
    field.value = value;
    field.dispatchEvent(new Event("input"));
  }
  const input = (name: string) => root.querySelector<HTMLInputElement>(`input[id$="-${name}"]`)!;
  return {
    card,
    root,
    callWS,
    button,
    click,
    open,
    openBatch,
    push,
    disconnect,
    readyWithoutSnapshot,
    socket,
    client,
    subscribers,
    unsubscribe,
    input,
    enter,
  };
}

it("keeps the active brew menu usable without a cancellation command", async () => {
  const snapshot = brewSnapshot({
    commands: [
      {
        kind: "action",
        name: "add_note",
        action_type: "note",
        parameters: {},
        timing: [],
        hints: [],
        form: {
          schema: [
            {
              name: "text",
              label_key: "brew.journal.fields.text",
              selector: { text: { multiline: true } },
            },
          ],
          data: {},
        },
      },
    ],
  });
  const reply = Promise.withResolvers<{ outcome: "applied"; state: BrewState }>();
  const fixture = brewFixture(snapshot, (request) => {
    if (request.type === "brewery/brews/execute") return reply.promise;
    if (request.type === "brewery/brews/report") return brewReport(1);
    throw new Error(String(request.type));
  });
  await fixture.open();
  const values = () =>
    [...fixture.root.querySelectorAll("ha-dropdown-item")].map((item) =>
      item.getAttribute("value"),
    );
  expect(values()).toEqual(["note", "report", "journal"]);
  await fixture.click("Add note");
  const input = fixture.root.querySelector("form ha-selector")!;
  input.dispatchEvent(new CustomEvent("value-changed", { detail: { value: "Sample stirred" } }));
  const form = fixture.root.querySelector("form")!;
  for (let tap = 0; tap < 2; tap++) form.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/execute")).toEqual([
    [
      {
        type: "brewery/brews/execute",
        batch_id: snapshot.batch_id,
        expected_revision: 1,
        action: "add_note",
        values: { text: "Sample stirred" },
      },
    ],
  ]);
  reply.resolve({ outcome: "applied", state: { ...snapshot, revision: 2 } });
  await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
  await fixture.click("Open log");
  await vi.waitFor(() => expect(fixture.root.querySelector("h2")?.textContent).toBe("Brew log"));
  await fixture.click("‹ Back");
  await vi.waitFor(() => expect(values()).toEqual(["note", "report", "journal"]));
  for (const [index, stage] of [
    "preparation",
    "mash_water_heating",
    "mashing",
    "lautering",
    "pre_boil",
    "boil",
    "cooling",
    "transfer",
  ].entries()) {
    fixture.push({ ...snapshot, stage, revision: index + 3 });
    await nextTick();
    expect(values()).toEqual(["note", "report", "journal"]);
  }
  fixture.card.hass = {
    ...fixture.card.hass,
    callWS: fixture.callWS as HomeAssistant["callWS"],
    connection: fixture.socket as HomeAssistant["connection"],
    language: "en",
    user: { is_admin: false },
  };
  await vi.waitFor(() => expect(values()).toEqual(["report", "journal"]));
  fixture.socket.connected = false;
  fixture.socket.dispatchEvent(new Event("disconnected"));
  await vi.waitFor(() => expect(values()).toEqual(["journal"]));
  await fixture.click("Open log");
  await vi.waitFor(() => expect(fixture.root.querySelector("h2")?.textContent).toBe("Brew log"));
});

it("shows the same saved brew to English and Russian readers", async () => {
  const snapshot = brewSnapshot({
    stage: "preparation",
    commands: [
      {
        kind: "action",
        name: "weigh_grain",
        action_type: "confirm_operation",
        parameters: {},
        form: { schema: [], data: {} },
        hints: [
          { key: "total_mass", args: { mass: { value: 1.5, unit: "kg" } } },
          {
            key: "ingredient_amount",
            args: { name: "Pale {A}", amount: { value: 1.5, unit: "kg" } },
          },
          { key: "legacy_hint_id", args: {} },
        ],
        timing: [],
      },
    ],
  });
  const english = brewFixture(snapshot, () => undefined);
  const russian = brewFixture(snapshot, () => undefined, "ru");
  await english.open();
  await russian.open();

  await vi.waitFor(() => {
    expect(english.root.textContent).toContain("Total grain mass: 1.5 kg");
    expect(russian.root.textContent).toContain("Общая масса зерна: 1,5 кг");
  });
  expect(english.root.textContent).toContain("Pale {A} · 1.5 kg");
  expect(russian.root.textContent).toContain("Pale {A} · 1,5 кг");
  for (const { root, callWS } of [english, russian]) {
    expect(root.textContent).toContain("legacy_hint_id");
    expect(callWS).toHaveBeenCalledWith(
      expect.objectContaining({ type: "brewery/batches/get", batch_id: snapshot.batch_id }),
    );
  }
});

it("keeps historical stage, operation and timing labels visible after locale fallback", async () => {
  const enPath = "../custom_components/brewery/data/locales/en.json";
  const ruPath = "../custom_components/brewery/data/locales/ru.json";
  async function omitTimings(
    importOriginal: () => Promise<{ default: { process: { timing: Record<string, string> } } }>,
    keys: string[],
  ) {
    const catalog = structuredClone(await importOriginal());
    for (const key of keys) delete catalog.default.process.timing[key];
    return catalog;
  }
  vi.doMock(enPath, (original) => omitTimings(original, ["after_stage_end"]));
  vi.doMock(ruPath, (original) => omitTimings(original, ["before_stage_end", "after_stage_end"]));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => {
    vi.doUnmock(enPath);
    vi.doUnmock(ruPath);
    warn.mockRestore();
  });
  const historical = brewFixture(
    brewSnapshot({
      stage: "historical_stage",
      commands: [
        {
          kind: "action",
          name: "historical_operation",
          action_type: "confirm_operation",
          parameters: {},
          form: { schema: [], data: {} },
          hints: [],
          timing: [-10, 5].map((value) => ({
            recipe_addition_index: null,
            due_at: null,
            timing: { relative_to: "stage_end", offset: { value, unit: "min" } },
          })),
        },
      ],
    }),
    () => undefined,
    "ru",
  );
  await historical.open();

  await vi.waitFor(() => {
    expect(historical.root.textContent).toContain("historical_stage");
    expect(historical.root.textContent).toContain("historical_operation");
    expect(historical.root.textContent).toContain("10 мин before stage end");
    expect(historical.root.textContent).toContain("after_stage_end · 5 мин");
  });
  const missing = warn.mock.calls.filter(([message]) => message === "Missing translation");
  expect(missing).toEqual([
    ["Missing translation", "process.stages.historical_stage.title"],
    ["Missing translation", "process.common_commands.historical_operation.title"],
    ["Missing translation", "process.timing.after_stage_end"],
  ]);
});

it("saves the mash reading without showing a draft pH status", async () => {
  const snapshot = brewSnapshot({
    stage: "mashing",
    sparge: null,
    mash_ph_target: { lower: 5.2, upper: 5.6 },
    commands: [
      {
        kind: "action",
        name: "measure_sample",
        action_type: "measurement",
        parameters: {},
        timing: [],
        hints: [],
        form: {
          schema: [
            {
              name: "ph",
              label_key: "brew.measurements.ph.title",
              selector: { number: { mode: "box", min: 0, max: 14, step: "any" } },
            },
          ],
          data: {},
        },
      },
    ],
  });
  const fixture = brewFixture(snapshot, (request) =>
    request.type === "brewery/brews/execute"
      ? { outcome: "applied", state: { ...snapshot, revision: 2 } }
      : undefined,
  );
  const writes = () =>
    fixture.callWS.mock.calls
      .map(([request]) => request)
      .filter(({ type }) => type === "brewery/brews/execute");
  await fixture.open();
  await fixture.click("Measure sample");
  await vi.waitFor(() => expect(fixture.input("ph")).toBeTruthy());
  fixture.enter("ph", "5.4");
  await vi.waitFor(() =>
    expect(fixture.root.querySelector("form")?.textContent).not.toContain("Within target"),
  );
  fixture.enter("ph", "5.9");
  await vi.waitFor(() =>
    expect(fixture.root.querySelector("form")?.textContent).not.toContain("Outside target"),
  );
  expect(writes()).toEqual([]);
  fixture.root.querySelector<HTMLFormElement>("form")!.requestSubmit();
  await vi.waitFor(() =>
    expect(writes()).toEqual([
      {
        type: "brewery/brews/execute",
        batch_id: "batch-1",
        action: "measure_sample",
        expected_revision: 1,
        values: { ph: 5.9 },
      },
    ]),
  );
});

type MeasurementAction = Extract<BrewState["commands"][number], { kind: "action" }>;
function measurementNumber(name: string, required: boolean) {
  return {
    name,
    required,
    label_key:
      name === "temperature" ? "brew.measurements.temperature.title" : "brew.journal.fields.volume",
    selector: { number: { mode: "box" as const, step: "any" as const } },
  };
}

function measurementAction(
  name: string,
  metric: string,
  schema: MeasurementAction["form"]["schema"],
  checkpoint?: string,
): MeasurementAction {
  return {
    kind: "action",
    name,
    action_type: "measurement",
    parameters: { metric, ...(checkpoint ? { checkpoint } : {}) },
    form: { schema, data: {} },
    hints: [],
    timing: [],
  };
}

it.each([false, true])(
  "handles a resolved measurement revision conflict with focus moved by the user (%s)",
  async (moveFocus) => {
    const snapshot = brewSnapshot({
      stage: "boil",
      commands: [
        measurementAction("observe_wort", "wort_observation", [measurementNumber("value", false)]),
        measurementAction(
          "measure_end_volume",
          "volume",
          [measurementNumber("value", true)],
          "end",
        ),
      ],
    });
    const reply = Promise.withResolvers<{ outcome: "revision_conflict"; state: BrewState }>();
    const fixture = brewFixture(snapshot, () => reply.promise);
    const writes = () =>
      fixture.callWS.mock.calls.flatMap(([request]) =>
        request.type === "brewery/brews/execute" ? [request] : [],
      );
    await fixture.open();
    await fixture.click("Measure wort");
    const selector = fixture.root.querySelector("ha-radio-group")!;
    selector.value = "measure_end_volume";
    selector.dispatchEvent(new Event("change"));
    await nextTick();
    fixture.enter("value", "22,5");
    fixture.input("value").focus();
    const form = fixture.root.querySelector("form")!;
    const confirm = form.querySelector<HTMLElement>(".confirm")!;
    const heading = fixture.root.querySelector('h4[tabindex="-1"]')!;
    const other = fixture.root.querySelector("h3")!;
    expect(fixture.root.activeElement).toBe(fixture.input("value"));
    form.requestSubmit();
    if (moveFocus) {
      other.focus();
      expect(fixture.root.activeElement).toBe(other);
    }
    reply.resolve({ outcome: "revision_conflict", state: { ...snapshot, revision: 2 } });
    await vi.waitFor(() => expect(fixture.root.querySelector("ha-alert[role=alert]")).toBeTruthy());
    await vi.waitFor(() => expect(fixture.root.activeElement).toBe(moveFocus ? other : heading));
    expect(selector.textContent).toContain("Record post-boil volume");
    expect(selector.value).toBe("measure_end_volume");
    expect(fixture.input("value").value).toBe("22,5");
    expect(selector).toHaveProperty("disabled", true);
    expect(confirm).toHaveProperty("disabled", true);
    form.requestSubmit();
    await nextTick();
    expect(writes()).toEqual([
      {
        type: "brewery/brews/execute",
        batch_id: snapshot.batch_id,
        expected_revision: 1,
        action: "measure_end_volume",
        values: { value: 22.5 },
      },
    ]);
  },
);

it.each([1, 2])(
  "keeps measurement drafts through a refused offline write and revision %s",
  async (revision) => {
    const snapshot = brewSnapshot({
      stage: "boil",
      commands: [
        measurementAction(
          "measure_end_volume",
          "volume",
          [measurementNumber("value", true), measurementNumber("temperature", true)],
          "end",
        ),
        {
          ...measurementAction("measure_end_sample", "sample", [], "end"),
          parameters: {
            metric: "sample",
            checkpoint: "end",
            unavailable_reason: "no_sample_instruments",
          },
        },
        measurementAction("observe_wort", "wort_observation", [
          measurementNumber("temperature", true),
          measurementNumber("value", false),
        ]),
        {
          ...measurementAction("measure_sample", "sample", []),
          parameters: { metric: "sample", unavailable_reason: "no_sample_instruments" },
        },
      ],
    });
    const reply = Promise.withResolvers<never>();
    let attempts = 0;
    const fixture = brewFixture(snapshot, () =>
      ++attempts === 1
        ? reply.promise
        : { outcome: "applied", state: { ...snapshot, revision: 2 } },
    );
    const writes = () =>
      fixture.callWS.mock.calls.flatMap(([request]) =>
        request.type === "brewery/brews/execute" ? [request] : [],
      );
    await fixture.open();
    expect(fixture.root.querySelectorAll(".commands ha-button")).toHaveLength(2);
    await fixture.click("Measure wort");
    const form = () => fixture.root.querySelector<HTMLFormElement>("form")!;
    const selector = fixture.root.querySelector("ha-radio-group")!;
    expect(selector.value).toBe("observe_wort");
    const select = async (value: string) => {
      selector.value = value;
      selector.dispatchEvent(new Event("change"));
      await nextTick();
    };
    fixture.enter("temperature", "99,");
    await select("measure_end_volume");
    expect(fixture.input("temperature").value).toBe("");
    form().requestSubmit();
    expect(writes()).toHaveLength(0);
    await select("observe_wort");
    expect(fixture.input("temperature").value).toBe("99,");
    await select("measure_end_volume");
    fixture.enter("value", "22");
    fixture.enter("temperature", "100");
    form().requestSubmit();
    form().requestSubmit();
    await nextTick();
    expect(selector).toHaveProperty("disabled", true);
    expect(writes()).toHaveLength(1);
    expect(writes()[0]).toMatchObject({
      action: "measure_end_volume",
      expected_revision: 1,
      values: { value: 22, temperature: 100 },
    });
    fixture.disconnect();
    reply.reject({ code: "brew_action_unavailable", translation_domain: "brewery" });
    await vi.waitFor(() => expect(fixture.root.querySelector("ha-alert[role=alert]")).toBeTruthy());
    expect(selector.value).toBe("measure_end_volume");
    expect(fixture.input("value").value).toBe("22");
    const confirm = form().querySelector<HTMLElement>(".confirm")!;
    confirm.tabIndex = 0;
    form().requestSubmit();
    await fixture.readyWithoutSnapshot();
    form().requestSubmit();
    expect(writes()).toHaveLength(1);
    fixture.push({ ...snapshot, revision });
    await vi.waitFor(() =>
      expect(fixture.root.activeElement).toBe(
        revision === 1 ? confirm : fixture.root.querySelector('h4[tabindex="-1"]'),
      ),
    );
    expect(selector.value).toBe("measure_end_volume");
    expect(fixture.input("value").value).toBe("22");
    expect(writes()).toHaveLength(1);
    form().requestSubmit();
    if (revision === 1) {
      await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
      expect(writes()).toEqual([writes()[0], writes()[0]]);
    } else {
      await nextTick();
      expect(writes()).toHaveLength(1);
    }
  },
);

it.each([
  {
    group: "Measure sample",
    metric: "sample",
    intermediate: "measure_sample",
    end: "measure_end_sample",
    label: "Measure end-of-boil sample",
    next: "boil",
  },
  {
    group: "Measure wort",
    metric: "volume",
    intermediate: "observe_wort",
    end: "measure_end_volume",
    label: "Record post-boil volume",
    next: "cooling",
  },
])(
  "pins $end through delayed snapshots and reopens fresh commands at $next",
  async ({ group, metric, intermediate, end, label, next }) => {
    const reading = [measurementNumber("value", true)];
    const current = measurementAction(
      intermediate,
      metric === "volume" ? "wort_observation" : metric,
      reading,
    );
    const checkpoint = measurementAction(end, metric, reading, "end");
    const snapshot = brewSnapshot({ stage: "boil", commands: [current, checkpoint] });
    const fixture = brewFixture(snapshot, () => undefined);
    const writes = () =>
      fixture.callWS.mock.calls.filter(([request]) => request.type === "brewery/brews/execute");
    await fixture.open();
    await fixture.click(group);
    const selector = fixture.root.querySelector("ha-radio-group")!;
    selector.value = end;
    selector.dispatchEvent(new Event("change"));
    await nextTick();
    fixture.enter("value", "22,5");
    fixture.disconnect();
    Object.assign(fixture.card, { hass: undefined });
    await nextTick();
    expect(fixture.input("value").value).toBe("22,5");
    fixture.card.hass = fixture.client;
    await nextTick();
    await fixture.readyWithoutSnapshot();
    expect(selector).toHaveProperty("disabled", true);
    expect(fixture.input("value").value).toBe("22,5");
    fixture.push(snapshot);
    await vi.waitFor(() => expect(selector).toHaveProperty("disabled", false));
    expect(selector.value).toBe(end);
    expect(fixture.input("value").value).toBe("22,5");
    expect(writes()).toHaveLength(0);

    fixture.disconnect();
    await fixture.readyWithoutSnapshot();
    const cooling = next === "cooling";
    const fresh = {
      ...current,
      form: { ...current.form, data: { value: 18 } },
    };
    fixture.push({
      ...snapshot,
      stage: next,
      revision: 2,
      commands: cooling ? [fresh] : [fresh, checkpoint],
    });
    await vi.waitFor(() => expect(selector).toHaveProperty("disabled", true));
    expect(selector.textContent).toContain(label);
    expect(selector.value).toBe(end);
    expect(fixture.input("value").value).toBe("22,5");
    fixture.root.querySelector("form")!.requestSubmit();
    expect(writes()).toHaveLength(0);

    const focus = vi.spyOn(HaButton.prototype, "focus");
    onTestFinished(() => focus.mockRestore());
    await fixture.click("Cancel");
    if (cooling) {
      await vi.waitFor(() =>
        expect(fixture.root.activeElement).toBe(fixture.root.querySelector("h3")),
      );
      expect(focus).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(focus.mock.instances).toContain(fixture.button(group)));
    }
    await fixture.click(group);
    expect(fixture.input("value").value).toBe("18");
    expect(fixture.root.querySelector("ha-radio-group")?.value).toBe(
      cooling ? undefined : intermediate,
    );
    expect(writes()).toHaveLength(0);
  },
);

it.each([false, true])(
  "restores focus after offline cancellation only if the user did not move it (%s)",
  async (moveFocus) => {
    const snapshot = brewSnapshot({
      stage: "boil",
      commands: [
        measurementAction("observe_wort", "wort_observation", [measurementNumber("value", true)]),
      ],
    });
    const fixture = brewFixture(snapshot, () => undefined);
    await fixture.open();
    await fixture.click("Measure wort");
    fixture.disconnect();
    await nextTick();
    await fixture.click("Cancel");
    const row = fixture.button("Measure wort")!;
    row.tabIndex = 0;
    if (moveFocus) {
      const other = fixture.root.querySelector<HTMLElement>("h3")!;
      other.focus();
      expect(fixture.root.activeElement).toBe(other);
      other.blur();
    }
    await fixture.readyWithoutSnapshot();
    expect(fixture.root.activeElement).not.toBe(row);
    fixture.push(snapshot);
    await vi.waitFor(() => expect(row).toHaveProperty("disabled", false));
    if (moveFocus) expect(fixture.root.activeElement).not.toBe(row);
    else await vi.waitFor(() => expect(fixture.root.activeElement).toBe(row));
  },
);

it("shows a mash reading outside the pinned target and leaves the transition available", async () => {
  const snapshot = brewSnapshot({
    stage: "mashing",
    sparge: null,
    mash_ph_target: { lower: 5.2, upper: 5.6 },
    commands: [
      {
        kind: "transition",
        name: "finish_mashing",
        to: "lautering",
        skipped_actions: [],
        blocking_actions: [],
      },
    ],
    journal: [
      {
        stage: "mashing",
        entered_at: brewStart,
        duration_seconds: 7200,
        entries: [
          {
            entry: {
              type: "sample",
              id: "mash-ph",
              stage: "mashing",
              occurred_at: "2026-10-25T01:55:00Z",
              ph: { instrument: "ph818", value: { value: 5.9, unit: "pH" } },
            },
            form: { schema: [], data: {} },
            can_delete: true,
          },
        ],
      },
    ],
  });
  const fixture = brewFixture(snapshot, () => undefined);
  await fixture.open();
  await vi.waitFor(() => expect(fixture.root.textContent).toContain("Outside target"));
  expect(fixture.root.textContent).toContain("5 min ago");
  expect(fixture.root.querySelector(".transitions ha-button")).toMatchObject({ disabled: false });
  const { mash_ph_target: _, ...historic } = snapshot;
  fixture.push({ ...historic, revision: 2 });
  await vi.waitFor(() => expect(fixture.root.textContent).not.toContain("Outside target"));
  expect(fixture.root.textContent).toContain("Unknown");
});

it("keeps a sample correction draft after a field error and submits the corrected reading", async () => {
  const temperature = densityReadingField("hydrometer_temperature", "C", "units.temperature.C");
  const snapshot = brewSnapshot({
    stage: "boil",
    journal: [
      {
        stage: "boil",
        entered_at: brewStart,
        duration_seconds: 7200,
        entries: [
          {
            entry: {
              id: "sample",
              type: "sample",
              stage: "boil",
              occurred_at: brewObserved,
              hydrometer: {
                instrument: "as3_0_25",
                value: { value: 12.123, unit: "brix" },
                temperature: { value: 20, unit: "C" },
              },
              ph: { instrument: "ph818", value: { value: 5.432, unit: "pH" } },
              refractometer: {
                instrument: "kegland_kl25072",
                value: { value: 13.987, unit: "brix" },
              },
            },
            can_delete: true,
            form: {
              schema: [
                {
                  name: "hydrometer_instrument",
                  label_key: "brew.sample.hydrometer",
                  selector: {
                    select: {
                      options: [
                        { value: "as3_0_25", label_key: "instruments.as3_0_25.title" },
                        {
                          value: "hydrometer_sg_20c",
                          label_key: "instruments.hydrometer_sg_20c.title",
                        },
                      ],
                    },
                  },
                },
                {
                  name: "hydrometer",
                  depends_on: "hydrometer_instrument",
                  alternatives: [
                    {
                      value: "as3_0_25",
                      field: densityReadingField("hydrometer", "brix", "units.sugar_mass_fraction"),
                    },
                    {
                      value: "hydrometer_sg_20c",
                      field: densityReadingField("hydrometer", "sg", "units.recipe_target.sg"),
                    },
                  ],
                },
                {
                  name: "hydrometer_temperature",
                  depends_on: "hydrometer_instrument",
                  alternatives: [
                    { value: "as3_0_25", field: temperature },
                    { value: "hydrometer_sg_20c", field: temperature },
                  ],
                },
                densityReadingField("refractometer", "brix", "units.recipe_target.brix"),
                densityReadingField("ph", "pH", "units.acidity.pH"),
              ],
              rows: [["hydrometer", "hydrometer_temperature"]],
              resets: [
                {
                  field: "hydrometer_instrument",
                  targets: ["hydrometer", "hydrometer_temperature"],
                },
              ],
              data: {
                hydrometer_instrument: "as3_0_25",
                hydrometer: 12.123,
                hydrometer_temperature: 20,
                refractometer: 13.987,
                ph: 5.432,
              },
            },
          },
        ],
      },
    ],
  });
  const fixture = brewFixture(snapshot, (request) => {
    if (request.type !== "brewery/brews/correct_entry") return undefined;
    if (!Object.hasOwn(request.values as object, "hydrometer_temperature"))
      throw {
        code: "invalid_brew_input",
        translation_domain: "brewery",
        translation_key: "invalid_brew_input",
        translation_placeholders: {
          path: "hydrometer_temperature",
          field_message_key: "brew.sample.temperature_required",
        },
      };
    return { outcome: "applied", state: { ...snapshot, revision: 2 } };
  });
  await fixture.open();
  await fixture.click("Open log");
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".entry-content ha-icon-button")).toBeTruthy(),
  );
  const openEdit = async () => {
    fixture.root.querySelector<HTMLElement>(".entry-content ha-icon-button")!.click();
    await nextTick();
  };
  await openEdit();
  expect(fixture.input("hydrometer").value).toBe("12.123");
  await fixture.click("Cancel");
  await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
  await openEdit();
  const selectHydrometer = async (value: string) => {
    const picker = Array.from(fixture.root.querySelectorAll("form ha-selector")).find(
      (element) => (element as HTMLElement & { name: string }).name === "hydrometer_instrument",
    );
    picker!.dispatchEvent(new CustomEvent("value-changed", { detail: { value } }));
    await nextTick();
  };
  const unit = (name: string) => fixture.input(name).parentElement?.textContent;
  expect(unit("hydrometer")).toBe("%");
  await selectHydrometer("hydrometer_sg_20c");
  expect(unit("hydrometer")).toBe("SG");
  expect(fixture.input("hydrometer").value).toBe("");
  expect(fixture.input("hydrometer_temperature").value).toBe("");
  await selectHydrometer("as3_0_25");
  expect(unit("hydrometer")).toBe("%");
  expect(unit("refractometer")).toBe("°Bx");
  expect(unit("ph")).toBe("pH");
  expect(fixture.input("refractometer").value).toBe("13.987");
  expect(fixture.input("ph").value).toBe("5.432");
  fixture.enter("hydrometer", "12.345");
  await fixture.click("Save entry");
  const hint = "Enter the hydrometer sample temperature.";
  await vi.waitFor(() => expect(fixture.root.textContent).toContain(hint));
  expect(fixture.root.textContent).not.toContain("Could not complete the request");
  expect(fixture.input("hydrometer").value).toBe("12.345");

  fixture.enter("hydrometer_temperature", "20");
  await nextTick();
  expect(fixture.root.textContent).not.toContain(hint);
  await fixture.click("Save entry");
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/correct_entry",
    batch_id: "batch-1",
    entry_id: "sample",
    expected_revision: 1,
    values: {
      hydrometer_instrument: "as3_0_25",
      hydrometer: 12.345,
      hydrometer_temperature: 20,
      refractometer: 13.987,
      ph: 5.432,
    },
  });
  await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
});

it("explains an unavailable gravity reading without opening a form", async () => {
  const fixture = brewFixture(
    brewSnapshot({
      stage: "boil",
      commands: [
        {
          kind: "action",
          name: "measure_end_density",
          action_type: "measurement",
          parameters: { unavailable_reason: "no_density_instruments" },
          form: { schema: [], data: {} },
          hints: [],
          timing: [],
        },
      ],
    }),
    ({ type }) => {
      throw new Error(String(type));
    },
  );
  await fixture.open();
  const button = () => fixture.button("Record end-of-boil gravity");
  await vi.waitFor(() => expect(button()).toHaveProperty("disabled", true));
  expect(fixture.root.textContent).toContain("No density instruments were selected at brew start.");
  button()!.click();
  await nextTick();
  expect(fixture.root.querySelector("form")).toBeNull();
  expect(
    fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/brews/execute"),
  ).toBe(false);
});

const spargeCommands: BrewState["commands"] = [
  {
    kind: "action",
    name: "add_sparge_water",
    action_type: "portioned_addition",
    parameters: {
      volume: { volume: { value: 2, unit: "l" }, temperature: { value: 80, unit: "C" } },
    },
    form: { schema: [], data: {} },
    hints: [],
    timing: [],
  },
  {
    kind: "transition",
    name: "finish_lautering",
    to: "pre_boil",
    skipped_actions: ["add_sparge_water"],
  },
];

it("records a planned sparge portion with one tap and confirms skipped operations against the same revision", async ({
  onTestFinished,
}) => {
  const dialog = manageDialog(onTestFinished, "brewery-transition-dialog");
  const commands = spargeCommands;
  const initial = brewSnapshot({ commands });
  const afterPortion = brewSnapshot({
    revision: 2,
    commands,
    sparge: { added_l: 1.947, planned_l: 6, remaining_l: 4.053 },
  });
  const later = brewSnapshot({ revision: 3, stage: "pre_boil", sparge: null });
  const fixture = brewFixture(initial, (request) => {
    if (request.action === "add_sparge_water") return { outcome: "applied", state: afterPortion };
    if (!request.confirm_skips)
      return {
        outcome: "confirmation_required",
        state: afterPortion,
        skipped_actions: ["add_sparge_water"],
      };
    return { outcome: "applied", state: later };
  });
  const haptics: string[] = [];
  fixture.card.addEventListener("haptic", (event) =>
    haptics.push((event as CustomEvent<string>).detail),
  );
  await fixture.open();
  expect(fixture.root.textContent).toContain("80 °C");
  await fixture.click("Add 2 L");
  await vi.waitFor(() => expect(fixture.root.querySelector("progress")?.value).toBe(1.947));
  const progress = fixture.root.querySelector(".sparge-progress")!;
  expect(progress.querySelector(".sparge-total")?.textContent).toBe("1.95/ 6 L");
  expect(progress.querySelector("dd")?.textContent).toBe("4.05 L");
  expect(progress.textContent?.match(/20 °C/g)).toHaveLength(1);
  expect(fixture.root.querySelector("form")).toBeNull();
  expect(fixture.callWS).toHaveBeenCalledWith({
    type: "brewery/brews/execute",
    batch_id: "batch-1",
    expected_revision: 1,
    action: "add_sparge_water",
  });
  await fixture.click("Finish lautering and sparging");
  await vi.waitFor(() =>
    expect(dialog()?.shadowRoot?.querySelector("li")?.textContent).toBe("Add sparge water"),
  );
  expect(haptics).toEqual(["light", "warning"]);
  dialogButton(dialog(), "Finish stage")!.click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/execute",
    batch_id: "batch-1",
    expected_revision: 2,
    action: "finish_lautering",
    confirm_skips: true,
  });
  await vi.waitFor(() => expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil"));

  expect(haptics).toEqual(["light", "warning", "success"]);

  fixture.socket.connected = false;
  fixture.socket.dispatchEvent(new Event("disconnected"));
  fixture.subscribers[0]!(initial);
  fixture.socket.connected = true;
  fixture.push(later);
  fixture.socket.dispatchEvent(new Event("ready"));
  await vi.waitFor(() => expect(fixture.subscribers).toHaveLength(2));
  expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil");
  fixture.card.remove();
  expect(fixture.unsubscribe).toHaveBeenCalledTimes(2);
  document.body.append(fixture.card);
  await vi.waitFor(() => expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil"));
});

it.each([true, false])(
  "keeps an older pH independent of the latest pre-boil density (%s)",
  async (usable) => {
    const sample = (
      id: string,
      value: number,
      temperature: number,
    ): BrewState["journal"][number]["entries"][number] => ({
      entry: {
        id,
        stage: "lautering",
        occurred_at: brewStart,
        type: "sample",
        checkpoint: "start",
        hydrometer: {
          instrument: "hydrometer_sg_20c",
          value: { value, unit: "sg" },
          temperature: { value: temperature, unit: "C" },
        },
      },
      form: { schema: [], data: {} },
      can_delete: true,
    });
    const first = sample("first", 1.052, 20);
    if (first.entry.type !== "sample") throw new Error("Expected sample");
    first.entry.ph = { instrument: "ph818", value: { value: 5.32, unit: "pH" } };
    first.density = { sg: 1.052 };
    const last = sample("last", 1.055, usable ? 20 : 21);
    last.density = usable
      ? { sg: 1.055 }
      : { reason_key: "ui.density.temperature_outside_correction" };
    const initial = brewSnapshot({
      journal: [
        { stage: "lautering", entered_at: brewStart, duration_seconds: 50, entries: [first, last] },
      ],
    });
    const fixture = brewFixture(initial, () => undefined);
    await fixture.open();
    const observations = () =>
      [...fixture.root.querySelectorAll(".measurements > li")].map((row) => row.textContent);
    const check = () => {
      const [older, newest] = observations();
      expect(observations()).toHaveLength(2);
      expect(older).toContain("5.32");
      expect(older).toContain("1.052");
      expect(older).not.toContain("1.055");
      expect(newest).toContain("1.055");
      expect(newest).not.toContain("5.32");
    };
    await vi.waitFor(check);
    fixture.push({ ...initial, stage: "pre_boil", revision: 2, sparge: null });
    await vi.waitFor(() => expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil"));
    check();
  },
);

const localField = {
  name: "occurred_at",
  label_key: "brew.journal.fields.occurred_at",
  required: true,
  selector: { datetime: {} },
};
const volumeRow: BrewState["journal"][number]["entries"][number] = {
  entry: {
    id: "zero",
    type: "measurement",
    metric: "volume",
    stage: "cooling",
    occurred_at: "2026-10-25T00:30:00.123456Z",
    value: { volume: { value: 0, unit: "l" }, temperature: { value: 80, unit: "C" } },
  },
  form: {
    schema: [
      localField,
      {
        name: "value",
        label_key: "brew.journal.fields.value",
        required: true,
        selector: { number: { mode: "box", step: "any", min: 0, unit_of_measurement: "l" } },
      },
      {
        name: "temperature",
        label_key: "brew.journal.fields.temperature",
        required: true,
        selector: { number: { mode: "box", step: "any", unit_of_measurement: "C" } },
      },
    ],
    data: { occurred_at: "2026-10-25T03:30:00", value: 0, temperature: 80 },
  },
  can_delete: true,
  volume_at_20_c_l: 0,
};

it("keeps the original overlap instant and atomically submits volume and temperature after a rejected edit", async () => {
  const neighbor = structuredClone(volumeRow);
  neighbor.entry.id = "neighbor";
  neighbor.entry.occurred_at = "2026-10-25T01:00:00Z";
  const original = brewSnapshot({
    stage: "cooling",
    journal: [
      {
        stage: "cooling",
        entered_at: brewStart,
        duration_seconds: 7200,
        entries: [volumeRow, neighbor],
      },
    ],
  });
  let reject = true;
  const moved = structuredClone(original);
  moved.revision++;
  const edited = moved.journal[0]!.entries.shift()!;
  edited.entry.occurred_at = "2026-10-25T02:00:17Z";
  moved.journal[0]!.entries.push(edited);
  const fixture = brewFixture(original, () => {
    if (reject) throw { code: "invalid_brew_input" };
    return { outcome: "applied", state: moved };
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  await fixture.open();
  await fixture.click("Open log");
  const row = () =>
    [...fixture.root.querySelectorAll<HTMLElement>(".entry-content")].find(
      (element) =>
        element.querySelector("ha-icon-button") &&
        element.querySelector("time")?.dateTime !== neighbor.entry.occurred_at,
    )!;
  await vi.waitFor(() => expect(row()?.querySelector(".results")?.textContent).toBe("0 L80 °C"));
  row().querySelector<HTMLElement>("ha-icon-button")!.click();
  await vi.waitFor(() => expect(fixture.input("value")?.value).toBe("0"));
  const time = fixture.input("occurred_at");
  const label = fixture.root.querySelector<HTMLLabelElement>(`label[for="${time.id}"]`);
  expect(label?.textContent?.trim()).toBe("Time of event*");
  expect(label?.classList.contains("visually-hidden")).toBe(true);
  expect(time.type).toBe("datetime-local");
  expect(time.step).toBe("1");
  expect(time.getAttribute("value")).toBe("2026-10-25T03:30:00");
  expect(time.getAttribute("aria-required")).toBe("true");
  const editor = time.closest(".editor");
  expect(editor?.firstElementChild?.tagName).toBe("FORM");
  expect(editor?.textContent).not.toContain("Europe/Riga");
  expect(time.getAttribute("aria-describedby")).toBeNull();
  expect(fixture.input("temperature").inputMode).toBe("decimal");
  expect(fixture.root.querySelector("ha-expansion-panel")?.noCollapse).toBe(true);
  fixture.enter("temperature", "81,5");
  fixture.enter("occurred_at", "2026-10-25T03:31");
  await fixture.click("Save entry");
  await vi.waitFor(() =>
    expect(fixture.root.querySelector("form")?.textContent).toContain("unambiguous"),
  );
  expect(
    fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/brews/correct_entry"),
  ).toBe(false);

  expect(time.getAttribute("aria-invalid")).toBe("true");
  const help = fixture.root.getElementById(time.getAttribute("aria-describedby")!);
  expect(help?.textContent).toContain("unambiguous");

  fixture.enter("occurred_at", "2026-03-29T03:30");
  await fixture.click("Save entry");
  expect(fixture.root.querySelector("form")?.textContent).toContain("unambiguous");
  expect(fixture.input("temperature").value).toBe("81,5");
  expect(
    fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/correct_entry"),
  ).toHaveLength(0);

  fixture.enter("occurred_at", "2026-10-25T03:30");
  await fixture.click("Save entry");
  await vi.waitFor(() =>
    expect(fixture.root.querySelector("ha-alert")?.textContent).toContain("Could not complete"),
  );
  expect(fixture.input("temperature").value).toBe("81,5");
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/correct_entry",
    batch_id: "batch-1",
    expected_revision: 1,
    entry_id: "zero",
    values: { value: 0, temperature: 81.5 },
  });

  reject = false;
  fixture.enter("occurred_at", "2026-10-25T04:00:17");
  await fixture.click("Save entry");
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/correct_entry",
    batch_id: "batch-1",
    expected_revision: 1,
    entry_id: "zero",
    occurred_at: "2026-10-25T04:00:17+02:00",
    values: { value: 0, temperature: 81.5 },
  });
  await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
  expect(
    [
      ...fixture.root.querySelectorAll<HTMLTimeElement>(".entry-content:has(ha-icon-button) time"),
    ].map((time) => time.dateTime),
  ).toEqual([neighbor.entry.occurred_at, edited.entry.occurred_at]);

  row().querySelector<HTMLElement>("ha-icon-button")!.click();
  await vi.waitFor(() => expect(fixture.input("value")).toBeTruthy());
  fixture.enter("value", "2,12547");
  const deleted = structuredClone(moved);
  deleted.revision++;
  deleted.journal[0]!.entries.pop();
  fixture.push(deleted);
  await vi.waitFor(() => expect(fixture.button("Save entry")).toHaveProperty("disabled", true));
  expect(fixture.input("value").value).toBe("2,12547");
  const sends = fixture.callWS.mock.calls.length;
  fixture.root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(fixture.callWS.mock.calls).toHaveLength(sends);
  await fixture.click("Cancel");
  expect(row()).toBeUndefined();
});

it.each(["completed", "cancelled"] as const)(
  "edits the %s log and adds a note after idle time without changing the ending",
  async (ending) => {
    const observed = "2026-10-25T02:05:00Z";
    const finish = "2026-10-25T01:45:00Z";
    const early = { ...volumeRow.entry, id: "early", occurred_at: "2026-10-24T20:45:00Z" };
    const late = { ...volumeRow.entry, id: "late", occurred_at: "2026-10-24T21:03:00Z" };
    const snapshot = brewSnapshot({
      stage: ending,
      started_at: "2026-10-24T20:40:00Z",
      stage_started_at: finish,
      observed_at: observed,
      journal: [
        {
          stage: "cooling",
          entered_at: "2026-10-24T20:40:00Z",
          duration_seconds: 18300,
          entries: [
            { ...volumeRow, entry: early },
            { ...volumeRow, entry: late },
          ],
        },
        {
          stage: ending,
          entered_at: finish,
          duration_seconds: null,
          entries: [
            {
              entry: {
                id: "finish",
                type: "transition",
                stage: "cooling",
                to: ending,
                occurred_at: finish,
              },
              can_delete: false,
              form: {
                schema: [
                  {
                    name: "text",
                    label_key: "brew.journal.fields.text",
                    selector: { text: { multiline: true } },
                  },
                ],
                data: {},
              },
            },
          ],
        },
      ],
    });
    const showDialog = manageDeleteDialog(onTestFinished);
    let state = snapshot;
    const fresh = "2026-10-25T05:30:00Z";
    let reads = 0;
    let noteAttempts = 0;
    let deleted = false;
    const fixture = brewFixture(state, (request) => {
      if (request.type === "brewery/brews/get") {
        reads++;
        if (ending === "cancelled" && reads === 1)
          state = { ...state, revision: state.revision + 1 };
        return { ...state, observed_at: fresh };
      }
      if (request.type === "brewery/brews/report") {
        const report = brewReport(state.revision);
        if (deleted) report.volumes.transferred_l = 18;
        return report;
      }
      if (request.type === "brewery/brews/delete_entry") {
        if (ending === "cancelled") throw { code: "invalid_brew_input" };
        deleted = true;
        state = structuredClone(state);
        state.revision++;
        state.journal[0]!.entries.shift();
        return { outcome: "applied", state };
      }
      if (request.type === "brewery/brews/correct_entry") {
        state = structuredClone(state);
        state.revision++;
        state.journal[1]!.entries[0]!.entry.text = (request.values as { text: string }).text;
        return { outcome: "applied", state };
      }
      if (request.type === "brewery/brews/add_historical") {
        if (++noteAttempts === 1) throw { code: "invalid_brew_input" };
        state = structuredClone(state);
        state.revision++;
        state.journal[1]!.entries.push({
          entry: {
            id: "note",
            type: "note",
            stage: ending,
            occurred_at: String(request.occurred_at),
            text: (request.values as { text: string }).text,
          },
          can_delete: true,
          form: { schema: [], data: {} },
        });
        return { outcome: "applied", state };
      }
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    if (ending === "completed") await fixture.openBatch();
    else await fixture.open();
    await fixture.click(ending === "completed" ? "Brew log" : "Open log");
    await vi.waitFor(() =>
      expect(fixture.root.querySelectorAll("ha-expansion-panel")).toHaveLength(2),
    );
    const [cooling, terminal] = fixture.root.querySelectorAll("ha-expansion-panel");
    expect(cooling?.expanded).toBe(false);
    expect(terminal?.expanded).toBe(true);
    expect(terminal?.secondary).toBe("03:45");
    expect(
      [...cooling!.querySelectorAll(".entry-content time")].map((time) => time.textContent),
    ).toEqual(["23:40", "23:45", "00:03"]);
    cooling!.dispatchEvent(new CustomEvent("expanded-changed", { detail: { expanded: true } }));
    await nextTick();
    expect(cooling?.expanded).toBe(true);
    expect(terminal?.expanded).toBe(true);
    expect(cooling!.querySelector("ha-button")).toBeNull();

    const edit = (panel: HTMLElement) => panel.querySelector<HTMLElement>("ha-icon-button")!;
    const text = (value: string) => {
      fixture.root
        .querySelector("form ha-selector")!
        .dispatchEvent(new CustomEvent("value-changed", { detail: { value } }));
    };
    edit(terminal!).click();
    await vi.waitFor(() => expect(fixture.root.querySelector("form ha-selector")).toBeTruthy());
    expect(terminal!.querySelector(".editor")?.firstElementChild?.tagName).toBe("FORM");
    expect(fixture.input("occurred_at")).toBeFalsy();
    expect(fixture.button("Delete entry")).toBeUndefined();
    expect(edit(cooling!)).toHaveProperty("disabled", true);
    expect(fixture.button("Add note")).toHaveProperty("disabled", true);
    expect(terminal?.noCollapse).toBe(true);
    terminal!.dispatchEvent(new CustomEvent("expanded-changed", { detail: { expanded: false } }));
    text("End confirmed");
    await fixture.click("Save entry");
    expect(fixture.callWS).toHaveBeenLastCalledWith({
      type: "brewery/brews/correct_entry",
      batch_id: "batch-1",
      expected_revision: 1,
      entry_id: "finish",
      values: { text: "End confirmed" },
    });
    await vi.waitFor(() => expect(terminal!.textContent).toContain("End confirmed"));
    await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
    expect(terminal?.expanded).toBe(true);

    edit(cooling!).click();
    await vi.waitFor(() => expect(fixture.input("value")).toBeTruthy());
    fixture.enter("value", "2,12547");
    expect(fixture.button("Delete entry")?.getAttribute("variant")).toBe("danger");
    await fixture.click("Delete entry");
    await vi.waitFor(() => expect(showDialog()).toBeTruthy());
    expect(showDialog()!.shadowRoot!.textContent).toContain("23:45");
    expect(showDialog()!.shadowRoot!.textContent).toContain("0 L · 80 °C");
    expect(showDialog()!.shadowRoot!.textContent).toContain("recalculated");
    showDialog()!.closeDialog();
    await vi.waitFor(() =>
      expect(fixture.button("Delete entry")).toHaveProperty("disabled", false),
    );
    const deletes = () =>
      fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/delete_entry");
    expect(deletes()).toHaveLength(0);
    expect(fixture.input("value").value).toBe("2,12547");
    await fixture.click("Delete entry");
    showDialog()!.shadowRoot!.querySelector<HTMLElement>("[slot=primaryAction]")!.click();
    if (ending === "cancelled") {
      await vi.waitFor(() => expect(fixture.root.querySelector("ha-alert")).toBeTruthy());
      expect(fixture.input("value").value).toBe("2,12547");
      await fixture.click("Cancel");
    } else {
      await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
      expect(cooling!.textContent).not.toContain("23:45");
    }
    expect(deletes().map(([r]) => r)).toEqual([
      {
        type: "brewery/brews/delete_entry",
        batch_id: "batch-1",
        entry_id: "early",
        expected_revision: 2,
      },
    ]);

    await fixture.click("Add note");
    if (ending === "cancelled") {
      await vi.waitFor(() =>
        expect(fixture.root.querySelector("ha-alert")?.textContent).toContain("The brew changed"),
      );
      expect(fixture.root.querySelector("form")).toBeNull();
      await fixture.click("Add note");
    }
    expect(reads).toBe(ending === "completed" ? 1 : 2);
    await vi.waitFor(() => expect(fixture.root.querySelector("form ha-selector")).toBeTruthy());
    expect(fixture.input("occurred_at")).toBeFalsy();
    expect(fixture.root.querySelector("form ha-selector")).toHaveProperty("label", "Text");
    text("Packaged next day");
    await fixture.click("Save entry");
    await vi.waitFor(() =>
      expect(fixture.root.querySelector("ha-alert")?.textContent).toContain("Could not complete"),
    );
    fixture.push({ ...state, observed_at: "2026-10-25T08:00:00Z" });
    await fixture.click("Save entry");
    const notes = fixture.callWS.mock.calls.filter(
      ([r]) => r.type === "brewery/brews/add_historical",
    );
    const note = {
      type: "brewery/brews/add_historical",
      batch_id: "batch-1",
      expected_revision: 3,
      stage: ending,
      occurred_at: fresh,
      action: "add_note",
      values: { text: "Packaged next day" },
    };
    expect(notes.map(([r]) => r)).toEqual([note, note]);
    await vi.waitFor(() => expect(terminal!.textContent).toContain("Packaged next day"));
    expect(terminal!.querySelector('time[datetime="' + fresh + '"]')?.textContent).toBe("07:30");
    if (ending === "completed") {
      fixture.push(state, false);
      await fixture.click("‹ Back");
      await vi.waitFor(() =>
        expect(fixture.root.querySelector(".report .summary-grid dd")?.textContent).toBe("18 L"),
      );
      expect(
        fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/report"),
      ).toHaveLength(2);
      expect(deletes()).toHaveLength(1);
    }
    expect(terminal?.secondary).toBe("03:45");
    expect(
      fixture.callWS.mock.calls.some(([r]) => r.type === "brewery/brews/historical_actions"),
    ).toBe(false);
  },
);

it("changes transfer volume and preserves temperature, yeast and both timestamps", async () => {
  const snapshot = brewSnapshot({
    stage: "transfer",
    journal: [
      {
        stage: "transfer",
        entered_at: brewStart,
        duration_seconds: 7200,
        entries: [
          {
            entry: {
              type: "transfer",
              id: "transfer-1",
              stage: "transfer",
              occurred_at: volumeRow.entry.occurred_at,
              measured_volume: { value: 18, unit: "l" },
              temperature: { value: 53.6, unit: "F" },
              yeast_index: 0,
              yeast_occurred_at: "2026-10-25T01:56:00Z",
            },
            can_delete: true,
            yeast_name: "Lager yeast",
            form: {
              schema: [
                localField,
                ...(["volume", "temperature"] as const).map((name) => ({
                  name,
                  label_key: `brew.journal.fields.${name}`,
                  required: false,
                  selector: { number: { mode: "box" as const, step: "any" as const } },
                })),
                {
                  name: "volume_unit",
                  label_key: "brew.journal.fields.volume_unit",
                  selector: { select: { options: [{ value: "l", label_key: "units.volume.l" }] } },
                },
                {
                  name: "temperature_unit",
                  label_key: "brew.journal.fields.temperature_unit",
                  selector: {
                    select: {
                      options: [
                        { value: "C", label_key: "units.temperature.C" },
                        { value: "F", label_key: "units.temperature.F" },
                      ],
                    },
                  },
                },
                {
                  ...localField,
                  name: "yeast_occurred_at",
                  label_key: "brew.journal.fields.yeast_occurred_at",
                },
                {
                  name: "yeast_index",
                  label_key: "brew.journal.fields.yeast_index",
                  selector: {
                    select: {
                      options: [
                        { value: "none", label_key: "brew.journal.fields.yeast_unpitched" },
                        {
                          value: "0",
                          label: "Lager yeast",
                          label_key: "brew.journal.fields.yeast_index",
                        },
                      ],
                    },
                  },
                },
              ],
              data: {
                volume: 18,
                volume_unit: "l",
                temperature: 53.6,
                temperature_unit: "F",
                occurred_at: "2026-10-25T03:30:00",
                yeast_occurred_at: "2026-10-25T03:56:00",
                yeast_index: "0",
              },
            },
          },
        ],
      },
    ],
  });
  const corrected = structuredClone(snapshot);
  corrected.revision++;
  const entry = corrected.journal[0]!.entries[0]!.entry;
  if (entry.type === "transfer" && entry.measured_volume) entry.measured_volume.value = 19.25;
  const fixture = brewFixture(snapshot, () => ({ outcome: "applied", state: corrected }));
  await fixture.open();
  await fixture.click("Open log");
  const pencil = () => fixture.root.querySelector<HTMLElement>(".entry-content ha-icon-button");
  await vi.waitFor(() => expect(pencil()).toBeTruthy());
  expect(pencil()!.parentElement!.textContent).toContain("18 L · 53.6 °F · Lager yeast · 03:56");
  pencil()!.click();
  await vi.waitFor(() => expect(fixture.input("yeast_occurred_at")).toBeTruthy());
  const yeastTime = fixture.input("yeast_occurred_at");
  const yeastLabel = fixture.root.querySelector<HTMLLabelElement>(`label[for="${yeastTime.id}"]`);
  expect(yeastLabel?.textContent).toContain("Yeast pitched at");
  expect(yeastLabel?.classList.contains("visually-hidden")).toBe(false);
  expect(fixture.input("temperature").value).toBe("53.6");
  expect(fixture.input("temperature").inputMode).toBe("decimal");
  fixture.enter("volume", "19,25");
  await fixture.click("Save entry");
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/correct_entry",
    batch_id: "batch-1",
    expected_revision: 1,
    entry_id: "transfer-1",
    values: {
      volume: 19.25,
      volume_unit: "l",
      temperature: 53.6,
      temperature_unit: "F",
      yeast_index: "0",
    },
  });
  await vi.waitFor(() =>
    expect(pencil()!.parentElement!.textContent).toContain(
      "19.25 L · 53.6 °F · Lager yeast · 03:56",
    ),
  );
  expect(pencil()!.parentElement!.querySelector("time")?.dateTime).toBe(
    volumeRow.entry.occurred_at,
  );
});

it("renders the same journal clock and initially closed stages in read-only mode", async () => {
  const snapshot = brewSnapshot({
    stage: "completed",
    journal: [
      { stage: "cooling", entered_at: brewStart, duration_seconds: 7200, entries: [volumeRow] },
      { stage: "completed", entered_at: brewObserved, duration_seconds: null, entries: [] },
    ],
  });
  const mutate = vi.fn();
  const app = createApp({
    setup() {
      const hass: HomeAssistant = {
        language: "en",
        locale: { time_format: "12", number_format: "language" },
        user: { is_admin: true },
        callWS: vi.fn(),
      };
      provideRecipeScreenUi(() => hass);
      return () => h(BrewJournal, { state: snapshot, live: true, mutate, readOnly: true });
    },
  });
  const root = document.createElement("div");
  app.mount(root);
  onTestFinished(() => app.unmount());
  const stages = [...root.querySelectorAll("ha-expansion-panel")];
  expect(stages.map(({ expanded }) => expanded)).toEqual([false, false]);
  stages[0]!.dispatchEvent(new CustomEvent("expanded-changed", { detail: { expanded: true } }));
  await nextTick();
  expect(stages.map(({ expanded }) => expanded)).toEqual([true, false]);
  expect(stages[0]!.textContent).toContain("03:30");
  await vi.waitFor(() =>
    expect(stages[0]!.querySelector(".results")?.textContent).toBe("0 L80 °C"),
  );
  expect(root.querySelector("ha-icon-button, ha-button, form")).toBeNull();
  expect(mutate).not.toHaveBeenCalled();
});

it("isolates a late subscription to batch A after opening batch B", async () => {
  const closeA = vi.fn(async () => {});
  const closeB = vi.fn(async () => {});
  const ackA = Promise.withResolvers<typeof closeA>();
  const ackB = Promise.withResolvers<typeof closeB>();
  const events = new Map<string, (state: BrewState) => void>();
  const subscribeMessage = vi.fn(
    (callback: (state: BrewState) => void, request: { batch_id: string }) => {
      events.set(request.batch_id, callback);
      return request.batch_id === "batch-1" ? ackA.promise : ackB.promise;
    },
  );
  const callWS = vi.fn(async () => []);
  const navigation = createCardNavigation();
  navigation.push({ name: "brew", batchId: "batch-1" });
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(Card, {
    hass: {
      language: "en",
      callWS,
      user: { is_admin: true },
      connection: Object.assign(new EventTarget(), { connected: true, subscribeMessage }),
    },
    navigation,
    back: navigation.back,
  });
  app.mount(root);
  onTestFinished(() => app.unmount());
  await vi.waitFor(() => expect(events.has("batch-1")).toBe(true));
  navigation.push({ name: "brew", batchId: "batch-2" });
  await vi.waitFor(() => expect(events.has("batch-2")).toBe(true));
  ackB.resolve(closeB);
  events.get("batch-2")!(brewSnapshot({ batch_id: "batch-2", stage: "pre_boil" }));
  await vi.waitFor(() => expect(root.querySelector("h3")?.textContent).toBe("Pre-boil"));
  events.get("batch-1")!(brewSnapshot({ revision: 99 }));
  ackA.resolve(closeA);
  await vi.waitFor(() => expect(closeA).toHaveBeenCalledOnce());
  expect(root.querySelector("h3")?.textContent).toBe("Pre-boil");
  expect(subscribeMessage.mock.calls.map(([, request]) => request)).toEqual([
    { type: "brewery/brews/subscribe", batch_id: "batch-1" },
    { type: "brewery/brews/subscribe", batch_id: "batch-2" },
  ]);
  expect(closeB).not.toHaveBeenCalled();
  expect(
    callWS.mock.calls.every(
      (args: unknown[]) => !(args[0] as { type: string }).type.startsWith("brewery/brews/"),
    ),
  ).toBe(true);
  navigation.replace({ name: "catalog" });
  await vi.waitFor(() => expect(closeB).toHaveBeenCalledOnce());
});

it("sends a double tap once and retains N+2 when the N+1 ACK arrives late", async () => {
  const ack = Promise.withResolvers<{ outcome: "applied"; state: BrewState }>();
  const commands: BrewState["commands"] = [
    ...spargeCommands,
    {
      kind: "action",
      name: "add_manual_sparge_water",
      action_type: "portioned_addition",
      parameters: {},
      form: { schema: [], data: {} },
      hints: [],
      timing: [],
    },
  ];
  const fixture = brewFixture(brewSnapshot({ commands }), () => ack.promise);
  await fixture.open();
  await vi.waitFor(() => expect(fixture.button("Add 2 L")).toBeDefined());
  const button = fixture.button("Add 2 L")!;
  button.click();
  button.click();
  const writes = () =>
    fixture.callWS.mock.calls.filter(([request]) => request.type === "brewery/brews/execute");
  expect(writes()).toEqual([
    [
      {
        type: "brewery/brews/execute",
        batch_id: "batch-1",
        action: "add_sparge_water",
        expected_revision: 1,
      },
    ],
  ]);
  await nextTick();
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect(button.querySelector("ha-spinner")).toBeTruthy();
  const neighbor = fixture.button("Different portion");
  expect(neighbor).toBeTruthy();
  expect(neighbor?.querySelector("ha-spinner")).toBeNull();
  fixture.push(brewSnapshot({ revision: 3, stage: "pre_boil", sparge: null }));
  await vi.waitFor(() => expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil"));
  ack.resolve({
    outcome: "applied",
    state: brewSnapshot({ revision: 2, commands: spargeCommands }),
  });
  await vi.waitFor(() => expect(fixture.button("Open log")).toHaveProperty("disabled", false));
  expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil");
  expect(writes()).toHaveLength(1);
  fixture.card.remove();
  expect(fixture.unsubscribe).toHaveBeenCalledOnce();
});

it("keeps skip confirmation tied to its revision when a concurrent event arrives", async ({
  onTestFinished,
}) => {
  const dialog = manageDialog(onTestFinished, "brewery-transition-dialog");
  const ack = Promise.withResolvers<{
    outcome: "confirmation_required";
    state: BrewState;
    skipped_actions: string[];
  }>();
  const initial = brewSnapshot({ commands: spargeCommands });
  const fixture = brewFixture(initial, () => ack.promise);
  await fixture.open();
  await fixture.click("Finish lautering and sparging");
  ack.resolve({
    outcome: "confirmation_required",
    state: initial,
    skipped_actions: ["add_sparge_water"],
  });
  await vi.waitFor(() =>
    expect(dialogButton(dialog(), "Finish stage")).toHaveProperty("disabled", false),
  );
  fixture.push(brewSnapshot({ revision: 2, stage: "pre_boil", sparge: null }));
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy();
  expect(
    fixture.callWS.mock.calls.filter(([request]) => request.type === "brewery/brews/execute"),
  ).toEqual([
    [
      {
        type: "brewery/brews/execute",
        batch_id: "batch-1",
        action: "finish_lautering",
        expected_revision: 1,
      },
    ],
  ]);
  expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil");
  fixture.card.remove();
  expect(fixture.unsubscribe).toHaveBeenCalledOnce();
});

it.each(["saved", "unsaved"] as const)(
  "recovers a %s confirmed finish after losing the response",
  async (outcome) => {
    const original = history.state;
    const dialog = manageDialog(onTestFinished, "brewery-transition-dialog", true);
    onTestFinished(() => history.replaceState(original, ""));
    const initial = brewSnapshot({
      stage: "transfer",
      commands: [
        {
          kind: "transition",
          name: "finish_brew",
          to: "completed",
          skipped_actions: ["record_transfer"],
        },
      ],
    });
    const completed = brewSnapshot({ stage: "completed", revision: 2 });
    let results = 0;
    const fixture = brewFixture(initial, (request) => {
      if (request.type === "brewery/brews/report") return brewReport(2);
      if (!request.confirm_skips)
        return {
          outcome: "confirmation_required",
          state: initial,
          skipped_actions: ["record_transfer"],
        };
      results++;
      if (results === 1) {
        if (outcome === "saved") fixture.push(completed, false);
        throw new Error("transport closed");
      }
      fixture.push(completed, false);
      return { outcome: "applied", state: completed };
    });
    fixture.card.setConfig({ navigation_history: true });
    const haptics: string[] = [];
    fixture.card.addEventListener("haptic", (event) =>
      haptics.push((event as CustomEvent<string>).detail),
    );
    await fixture.openBatch();
    const planPosition = history.state;
    await fixture.click("Open brew");
    const brewPosition = history.state;
    await fixture.click("Finish brew day");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    dialogButton(dialog(), "Finish stage")!.click();
    await vi.waitFor(() => expect(fixture.subscribers.length).toBeGreaterThanOrEqual(2));
    expect(results).toBe(1);
    expect(haptics).toEqual(["warning"]);
    if (outcome === "unsaved") {
      await vi.waitFor(() => expect(dialog()).not.toBeNull());
      expect(dialog()?.shadowRoot?.querySelector('[role="status"]')?.textContent).toContain(
        "did not confirm",
      );
      dialogButton(dialog(), "Finish stage")!.click();
    }
    await vi.waitFor(() =>
      expect(fixture.root.querySelector(".report header")?.textContent).toContain("Completed"),
    );
    expect(results).toBe(outcome === "saved" ? 1 : 2);
    expect(haptics).toEqual(outcome === "saved" ? ["warning"] : ["warning", "success"]);
    expect(history.state).toEqual(brewPosition);
    history.back();
    await vi.waitFor(() => expect(history.state).toEqual(planPosition));
    await vi.waitFor(() => expect(fixture.root.querySelector(".report")).toBeNull());
    expect(fixture.root.querySelector(".stage")).toBeNull();
  },
);

it("gives HA dialog Back, Escape and Cancel priority over brew navigation", async ({
  onTestFinished,
}) => {
  const original = history.state;
  const dialog = manageDialog(onTestFinished, "brewery-transition-dialog", true);
  onTestFinished(() => history.replaceState(original, ""));
  const initial = brewSnapshot({ commands: spargeCommands });
  const fixture = brewFixture(initial, () => ({
    outcome: "confirmation_required",
    state: initial,
    skipped_actions: ["add_sparge_water"],
  }));
  fixture.card.setConfig({ navigation_history: true });
  await fixture.open();
  const brewPosition = history.state;
  for (const dismiss of [
    () => history.back(),
    () =>
      dialog()!
        .shadowRoot!.querySelector("ha-dialog")!
        .dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        ),
    () => dialogButton(dialog(), "Cancel")!.click(),
  ]) {
    await fixture.click("Finish lautering and sparging");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    expect(history.state).toEqual({ dialog: "brewery-transition-dialog" });
    dismiss();
    await vi.waitFor(() => expect(history.state).toEqual(brewPosition));
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Lautering and sparging");
  }
  expect(
    fixture.callWS.mock.calls
      .filter(([request]) => request.type === "brewery/brews/execute")
      .map(([request]) => request.confirm_skips),
  ).toEqual([undefined, undefined, undefined]);
  history.back();
  await vi.waitFor(() => expect(fixture.button("Open brew")).toBeDefined());
});

it("confirms the top HA dialog once when closing it replaces the history state", async ({
  onTestFinished,
}) => {
  const original = history.state;
  const dialog = manageDialog(onTestFinished, "brewery-transition-dialog", true);
  onTestFinished(() => history.replaceState(original, ""));
  const initial = brewSnapshot({
    stage: "transfer",
    commands: [
      {
        kind: "transition",
        name: "finish_brew",
        to: "completed",
        skipped_actions: ["record_transfer"],
      },
    ],
  });
  const completed = brewSnapshot({ stage: "completed", revision: 2 });
  const warning = Promise.withResolvers<unknown>();
  const fixture = brewFixture(initial, (request) => {
    if (request.type === "brewery/brews/report") return brewReport(2);
    if (!request.confirm_skips) return warning.promise;
    fixture.push(completed);
    return { outcome: "applied", state: completed };
  });
  fixture.card.setConfig({ navigation_history: true });
  await fixture.open();
  const brewPosition = history.state;
  await fixture.click("Finish brew day");
  history.pushState({ dialog: "ha-other-dialog" }, "");
  warning.resolve({
    outcome: "confirmation_required",
    state: initial,
    skipped_actions: ["record_transfer"],
  });
  await vi.waitFor(() => expect(dialog()).not.toBeNull());
  dialogButton(dialog(), "Finish stage")!.click();
  const confirms = () => fixture.callWS.mock.calls.filter(([request]) => request.confirm_skips);
  await vi.waitFor(() => expect(confirms()).toHaveLength(1));
  expect(history.state).toEqual({ dialog: "ha-other-dialog" });
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".report header")?.textContent).toContain("Completed"),
  );
  history.back();
  await vi.waitFor(() => expect(history.state).toEqual(brewPosition));
  expect(confirms()).toHaveLength(1);
});

function onceOnlyBrew() {
  const operation = {
    kind: "action",
    name: "ready_vessel",
    action_type: "confirm_operation",
    parameters: {},
    form: { schema: [], data: {} },
    hints: [],
    timing: [],
  } as const;
  const transition = {
    kind: "transition",
    name: "begin",
    to: "holding",
    blocking_actions: [operation.name],
    skipped_actions: [],
  } satisfies BrewState["commands"][number];
  const initial = brewSnapshot({
    stage: "setup",
    sparge: null,
    commands: [{ ...operation, hints: [], timing: [], form: { schema: [], data: {} } }, transition],
  });
  const marked = brewSnapshot({
    ...initial,
    revision: 2,
    commands: [{ ...transition, blocking_actions: [] }],
    journal: [
      {
        stage: "setup",
        entered_at: brewStart,
        duration_seconds: 18,
        entries: [
          {
            entry: {
              type: "operation_completed",
              action: operation.name,
              stage: "setup",
              id: "mark-1",
              occurred_at: brewObserved,
            },
            form: { schema: [], data: {} },
            can_delete: true,
          },
        ],
      },
    ],
  });
  return { operation, initial, marked };
}

it("keeps a once-only operation in place through a late acknowledgement, rejection and removal", async () => {
  const { operation, initial, marked } = onceOnlyBrew();
  const acknowledgement = Promise.withResolvers<unknown>();
  let requestCount = 0;
  const fixture = brewFixture(initial, (request) => {
    requestCount++;
    if (requestCount === 1) return acknowledgement.promise;
    if (requestCount === 2)
      throw { code: "brew_action_unavailable", translation_domain: "brewery" };
    if (request.type === "brewery/brews/delete_entry")
      return { outcome: "applied", state: { ...initial, revision: 4 } };
    return {
      outcome: "applied",
      state: { ...initial, stage: "holding", revision: 6, commands: [] },
    };
  });
  const haptics: string[] = [];
  fixture.card.addEventListener("haptic", (event) => {
    expect(event.composed && event.bubbles).toBe(true);
    haptics.push((event as CustomEvent<string>).detail);
  });
  const observer = brewFixture(initial, () => {
    throw new Error("Unexpected observer write");
  });
  const observerHaptic = vi.fn();
  observer.card.addEventListener("haptic", observerHaptic);
  await observer.open();
  await fixture.open();
  const operationButton = () => fixture.button(operation.name)!;
  await vi.waitFor(() => expect(operationButton()?.getAttribute("aria-pressed")).toBe("false"));
  const button = operationButton();
  expect(fixture.button("begin")).toHaveProperty("disabled", true);
  expect(fixture.root.textContent).toContain(
    "Complete these operations before continuing: ready_vessel.",
  );
  button.click();
  button.click();
  const concurrent = { ...marked, revision: 3 };
  fixture.push(concurrent);
  observer.push(concurrent);
  await vi.waitFor(() => expect(button.getAttribute("aria-pressed")).toBe("true"));
  expect(operationButton()).toBe(button);
  expect(observer.button(operation.name)?.getAttribute("aria-pressed")).toBe("true");
  expect(button.getAttribute("aria-busy")).toBe("true");
  fixture.button("begin")!.click();
  expect(requestCount).toBe(1);
  expect(haptics).toEqual([]);

  acknowledgement.resolve({ outcome: "applied", state: marked });
  await vi.waitFor(() => expect(haptics).toEqual(["light"]));
  fixture.push(concurrent);
  observer.push(concurrent);
  await fixture.click(operation.name);
  await vi.waitFor(() => expect(haptics).toEqual(["light", "failure"]));
  expect(button.getAttribute("aria-pressed")).toBe("true");
  expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy();
  await fixture.click(operation.name);
  await vi.waitFor(() => expect(button.getAttribute("aria-pressed")).toBe("false"));
  expect(operationButton()).toBe(button);
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/delete_entry",
    batch_id: "batch-1",
    expected_revision: 3,
    entry_id: "mark-1",
  });
  expect(haptics).toEqual(["light", "failure", "selection"]);

  fixture.push({ ...marked, revision: 5 });
  await fixture.click("begin");
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("holding"),
  );
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/execute",
    batch_id: "batch-1",
    expected_revision: 5,
    action: "begin",
  });
  expect(haptics).toEqual(["light", "failure", "selection", "success"]);
  expect(observerHaptic).not.toHaveBeenCalled();
});

it.each(["mark", "remove"] as const)(
  "recovers a committed %s after the response is lost",
  async (change) => {
    const { operation, initial, marked } = onceOnlyBrew();
    const before = change === "mark" ? initial : marked;
    const after = { ...(change === "mark" ? marked : initial), revision: before.revision + 1 };
    const fixture = brewFixture(before, () => {
      fixture.push(after, false);
      throw new Error("transport closed");
    });
    const haptic = vi.fn();
    fixture.card.addEventListener("haptic", haptic);
    await fixture.open();
    const row = () => fixture.button(operation.name);
    await vi.waitFor(() =>
      expect(row()?.getAttribute("aria-pressed")).toBe(String(change === "remove")),
    );
    const original = row();
    await fixture.click(operation.name);
    await vi.waitFor(() => expect(fixture.subscribers).toHaveLength(2));
    await vi.waitFor(() =>
      expect(row()?.getAttribute("aria-pressed")).toBe(String(change === "mark")),
    );
    expect(row()).toBe(original);
    expect(fixture.root.querySelector('[role="alert"]')?.textContent).toContain("did not confirm");
    expect(
      fixture.callWS.mock.calls.filter(
        ([request]) =>
          request.type === "brewery/brews/execute" || request.type === "brewery/brews/delete_entry",
      ),
    ).toEqual([
      [
        change === "mark"
          ? {
              type: "brewery/brews/execute",
              batch_id: before.batch_id,
              expected_revision: before.revision,
              action: operation.name,
            }
          : {
              type: "brewery/brews/delete_entry",
              batch_id: before.batch_id,
              expected_revision: before.revision,
              entry_id: "mark-1",
            },
      ],
    ]);
    expect(haptic).not.toHaveBeenCalled();
  },
);

it("renders the rounded top-up recommendation from the pair and sends full precision", async () => {
  const reading = { value: 2.12547, unit: "l" };
  const temperature = { value: 20, unit: "C" };
  const snapshot = brewSnapshot({
    stage: "boil",
    sparge: null,
    commands: [
      {
        kind: "action",
        name: "add_top_up_water",
        action_type: "top_up_water",
        parameters: {
          recommended_top_up_volume: { volume: reading, temperature },
          kettle: {
            volume_l: 20,
            volume_estimated: false,
            density_sg: 1.06,
            density_stale: false,
            target_sg: 1.05,
          },
        },
        form: {
          schema: [
            {
              name: "volume",
              label_key: "brew.journal.fields.volume",
              required: true,
              selector: { number: { mode: "box", step: "any", unit_of_measurement: "l" } },
            },
            {
              name: "temperature",
              label_key: "brew.journal.fields.temperature",
              required: true,
              selector: { number: { mode: "box", step: "any", unit_of_measurement: "C" } },
            },
          ],
          data: { volume: reading.value, temperature: temperature.value },
        },
        hints: [],
        timing: [],
      },
    ],
  });
  const fixture = brewFixture(snapshot, () => ({
    outcome: "applied",
    state: { ...snapshot, revision: 2 },
  }));
  await fixture.open();
  await vi.waitFor(() => expect(fixture.root.textContent).toContain("2.13 L at 20 °C"));
  const changed = structuredClone(snapshot);
  changed.revision++;
  const action = changed.commands[0]!;
  if (action.kind !== "action") throw new Error("Expected top-up action");
  action.parameters.recommended_top_up_volume = {
    volume: reading,
    temperature: { value: 68, unit: "F" },
  };
  fixture.push(changed);
  await vi.waitFor(() => expect(fixture.root.textContent).toContain("2.13 L at 68 °F"));
  delete action.parameters.recommended_top_up_volume;
  action.parameters.kettle = {
    volume_l: 22,
    volume_estimated: true,
    density_sg: 1.06,
    density_stale: true,
    target_sg: 1.05,
  };
  fixture.push({ ...changed, revision: 3 });
  await vi.waitFor(() => {
    expect(fixture.root.querySelector("s")?.textContent).toContain("1.06 SG");
    expect(fixture.root.textContent).toContain("≈ 22");
    expect(fixture.root.textContent).not.toContain("Recommended top-up:");
  });
  fixture.push({ ...snapshot, revision: 4 });
  await fixture.click("Top up with water");
  expect(fixture.input("volume").value).toBe("2.12547");
  await fixture.click("Confirm");
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/execute",
    batch_id: "batch-1",
    expected_revision: 4,
    action: "add_top_up_water",
    values: { volume: 2.12547, temperature: 20 },
  });
});

it("advances only the current working stage and keeps the terminal time fixed", async ({
  onTestFinished,
}) => {
  const stage = { stage: "cooling", entered_at: brewStart, duration_seconds: 10, entries: [] };
  const fixture = brewFixture(brewSnapshot({ stage: "cooling" }), () => undefined);
  await fixture.open();
  await fixture.click("Open log");
  await vi.waitFor(() => expect(fixture.root.querySelector("h2")?.textContent).toBe("Brew log"));
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  fixture.push(brewSnapshot({ stage: "cooling", revision: 2, journal: [stage] }));
  await nextTick();
  const panels = () =>
    [...fixture.root.querySelectorAll("ha-expansion-panel")].map((panel) => panel.secondary);
  expect(panels()).toEqual(["10 sec"]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(panels()).toEqual(["12 sec"]);
  fixture.push(
    brewSnapshot({
      stage: "completed",
      revision: 3,
      journal: [
        { ...stage, duration_seconds: 13 },
        { stage: "completed", entered_at: brewObserved, duration_seconds: null, entries: [] },
      ],
    }),
  );
  await nextTick();
  const finished = panels();
  expect(finished[0]).toBe("13 sec");
  expect(finished[1]).toContain("04:00");
  await vi.advanceTimersByTimeAsync(3000);
  expect(panels()).toEqual(finished);
});

it("downloads server BeerJSON unchanged and suppresses downloads on errors", async ({
  onTestFinished,
}) => {
  const document =
    '{"beerjson":{"version":3.0,"recipes":[{"name":"Dry stout","number":9007199254740993}]}}';
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:beerjson");
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  onTestFinished(() => {
    createUrl.mockRestore();
    download.mockRestore();
  });
  const result = Promise.withResolvers<{ name: string; document: string }>();
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    if (type === "brewery/recipes/list") return [recipeEntry(stout)];
    if (type === "brewery/batches/list") return [];
    if (type === "brewery/recipes/get") return stout;
    if (type === "brewery/recipes/export") return result.promise;
    throw new Error(type);
  });
  const root = mountCatalog(callWS as HomeAssistant["callWS"]).shadowRoot!;
  const button = () =>
    [...root.querySelectorAll<HTMLElement>("ha-dropdown-item")].find(
      (element) => element.textContent?.trim() === "Export BeerJSON",
    )!;
  await vi.waitFor(() => expect(root.querySelector(".recipes button")).toBeTruthy());
  root.querySelector<HTMLElement>(".recipes button")!.click();
  await vi.waitFor(() => expect(button()).toBeTruthy());
  expect(root.querySelector(".planning-actions ha-button")).toBeNull();
  expect([...root.querySelectorAll(".planning-actions ha-dropdown-item")]).toEqual([button()]);
  const trigger = root.querySelector<HTMLElement>(".planning-actions ha-icon-button")!;
  const focus = vi.spyOn(trigger, "focus");
  selectMenuItem(button());
  selectMenuItem(button());
  expect(
    callWS.mock.calls.filter(([request]) => request.type === "brewery/recipes/export"),
  ).toHaveLength(1);
  await nextTick();
  expect(trigger.getAttribute("aria-busy")).toBe("true");
  result.resolve({ name: "Dry/stout", document });
  await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(focus).toHaveBeenCalledOnce());
  expect(trigger.getAttribute("aria-busy")).toBe("false");
  expect(download.mock.contexts[0]).toMatchObject({ download: "Dry_stout.json" });
  const [blob] = createUrl.mock.calls[0]!;
  expect(blob).toBeInstanceOf(Blob);
  expect((blob as Blob).type).toBe("application/json");
  expect(await (blob as Blob).text()).toBe(document);

  callWS.mockRejectedValueOnce({ code: "export_failed" });
  selectMenuItem(button());
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')).toBeTruthy());
  expect(download).toHaveBeenCalledOnce();
});

it.each(["disconnect", "replacement"] as const)(
  "isolates recipe exports across a connection %s",
  async (change) => {
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:current");
    onTestFinished(() => {
      download.mockRestore();
      createUrl.mockRestore();
    });
    const first = Promise.withResolvers<{ name: string; document: string }>();
    const second = Promise.withResolvers<{ name: string; document: string }>();
    const socket = () =>
      Object.assign(new EventTarget(), {
        connected: true,
        subscribeMessage: async () => async () => {},
      });
    const a = socket();
    const b = socket();
    const exports = [first, second];
    let reads = 0;
    const callWS = vi.fn(async ({ type }: { type: string }) => {
      if (type === "brewery/recipes/list") return [recipeEntry(stout)];
      if (type === "brewery/batches/list") return [];
      if (type === "brewery/recipes/get") return { ...stout, revision: ++reads };
      if (type === "brewery/recipes/export") return exports.shift()!.promise;
      throw new Error(type);
    });
    const card = mountCatalog(callWS as HomeAssistant["callWS"]);
    const setConnection = (connection: typeof a) => {
      card.hass = {
        language: "en",
        user: { is_admin: true },
        callWS: callWS as HomeAssistant["callWS"],
        connection: connection as HomeAssistant["connection"],
      };
    };
    setConnection(a);
    const root = card.shadowRoot!;
    const item = () => root.querySelector<HTMLElement>('ha-dropdown-item[value="export"]')!;
    const trigger = () => root.querySelector<HTMLElement>(".planning-actions ha-icon-button")!;
    await vi.waitFor(() => expect(root.querySelector(".recipes button")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipes button")!.click();
    await vi.waitFor(() => expect(item()).toBeTruthy());
    const oldTrigger = trigger();
    const oldFocus = vi.spyOn(oldTrigger, "focus");
    selectMenuItem(item());
    await vi.waitFor(() => expect(trigger().getAttribute("aria-busy")).toBe("true"));
    if (change === "disconnect") {
      a.connected = false;
      a.dispatchEvent(new Event("disconnected"));
      a.connected = true;
      a.dispatchEvent(new Event("ready"));
    } else setConnection(b);
    await vi.waitFor(() => {
      expect(reads).toBe(2);
      expect(trigger()).toBeTruthy();
      expect(trigger()).not.toBe(oldTrigger);
      expect(trigger()).toHaveProperty("disabled", false);
      expect(root.querySelector(".planning-actions ha-button")).toHaveProperty("disabled", false);
    });
    const newFocus = vi.spyOn(trigger(), "focus");
    selectMenuItem(item());
    selectMenuItem(item());
    if (change === "disconnect") first.resolve({ name: "Old", document: "old" });
    else first.reject({ code: "export_failed" });
    await nextTick();
    await nextTick();
    expect(trigger().getAttribute("aria-busy")).toBe("true");
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(download).not.toHaveBeenCalled();
    expect(oldFocus).not.toHaveBeenCalled();
    expect(newFocus).not.toHaveBeenCalled();
    expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/recipes/export")).toEqual([
      [{ type: "brewery/recipes/export", recipe_id: stout.recipe.id }],
      [{ type: "brewery/recipes/export", recipe_id: stout.recipe.id }],
    ]);
    second.resolve({ name: "New", document: "new" });
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect(download.mock.contexts[0]).toMatchObject({ download: "New.json" });
    await vi.waitFor(() => expect(newFocus).toHaveBeenCalledOnce());
  },
);

it("creates a named recipe from a live completed brew and opens it in Russian", async () => {
  const created = Promise.withResolvers<typeof stout>();
  const label = "Создать рецепт из партии";
  const fixture = brewFixture(
    brewSnapshot(),
    ({ type, recipe_id }) => {
      if (type === "brewery/brews/report") return brewReport(2);
      if (type === "brewery/batches/create_recipe") return created.promise;
      if (type === "brewery/recipes/get" && recipe_id === "refined") {
        return {
          ...stout,
          recipe: {
            ...stout.recipe,
            id: "refined",
            beerjson: { ...stout.recipe.beerjson, name: "Уточнённый стаут" },
          },
        };
      }
      throw new Error(String(type));
    },
    "ru",
  );
  await fixture.open();
  await vi.waitFor(() => expect(fixture.root.querySelector(".stage h3")).toBeTruthy());
  expect(fixture.button("Экспорт плана партии в BeerJSON")).toBeUndefined();
  expect(fixture.button(label)).toBeUndefined();
  fixture.push(brewSnapshot({ stage: "completed", revision: 2 }));
  await fixture.click("Детали партии");
  await fixture.click(label);
  const selector = () => fixture.root.querySelector("ha-selector")!;
  await vi.waitFor(() =>
    expect(selector()).toMatchObject({ label: "Имя нового рецепта", disabled: false }),
  );
  selector().dispatchEvent(
    new CustomEvent("value-changed", { detail: { value: "  Уточнённый стаут  " } }),
  );
  const form = fixture.root.querySelector("form")!;
  form.requestSubmit();
  form.requestSubmit();
  expect(
    fixture.callWS.mock.calls.filter(
      ([request]) => request.type === "brewery/batches/create_recipe",
    ),
  ).toEqual([
    [{ type: "brewery/batches/create_recipe", batch_id: "batch-1", name: "Уточнённый стаут" }],
  ]);
  created.resolve({ ...stout, recipe: { ...stout.recipe, id: "refined" } });
  await vi.waitFor(() =>
    expect(fixture.root.querySelector("h2")?.textContent).toBe("Уточнённый стаут"),
  );
});

it.each(["rejection", "uncertain", "other screen"] as const)(
  "preserves a %s recipe creation across reconnection of the same card",
  async (outcome) => {
    const reply = Promise.withResolvers<typeof stout>();
    const refined = {
      ...stout,
      recipe: {
        ...stout.recipe,
        id: "refined",
        beerjson: { ...stout.recipe.beerjson, name: "Refined stout" },
      },
    };
    let creates = 0;
    const fixture = brewFixture(brewSnapshot({ stage: "completed" }), ({ type }) => {
      if (type === "brewery/brews/report") return brewReport(1);
      if (type === "brewery/batches/create_recipe")
        return ++creates === 1 ? reply.promise : refined;
      if (type === "brewery/recipes/get") return refined;
      throw new Error(String(type));
    });
    const label = "Create recipe from batch";
    const selector = () => fixture.root.querySelector("ha-selector");
    const enter = (value: string) =>
      selector()!.dispatchEvent(new CustomEvent("value-changed", { detail: { value } }));
    const submit = () => fixture.root.querySelector("form")!.requestSubmit();
    const reconnect = () => {
      fixture.card.remove();
      document.body.append(fixture.card);
    };
    await fixture.openBatch();
    await fixture.click("Batch details");
    await fixture.click(label);
    await vi.waitFor(() => expect(selector()?.disabled).toBe(false));
    const original = selector();
    enter("Refined stout");
    submit();
    submit();
    expect(creates).toBe(1);

    reconnect();
    await vi.waitFor(() =>
      expect(fixture.button("Export refined BeerJSON")).toMatchObject({ disabled: true }),
    );
    expect(selector()).toBe(original);
    expect(selector()?.disabled).toBe(true);

    if (outcome === "other screen") {
      await fixture.click("‹ Back to catalog");
      await vi.waitFor(() => expect(fixture.button("Batch details")).toBeTruthy());
      reply.resolve(refined);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fixture.button("Batch details")).toBeTruthy();
      expect(
        fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/recipes/get"),
      ).toBe(false);
      await fixture.click("Batch details");
      await vi.waitFor(() =>
        expect(
          [...fixture.root.querySelectorAll(".batch-actions ha-dropdown-item")].map((item) =>
            item.getAttribute("value"),
          ),
        ).toEqual(["export", "recipe", "journal"]),
      );
      await fixture.click("Open recipe");
    } else if (outcome === "rejection") {
      reply.reject({ code: "invalid_recipe_name" });
      await vi.waitFor(() =>
        expect(selector()).toMatchObject({ value: "Refined stout", disabled: false }),
      );
      enter("Corrected stout");
      submit();
      expect(fixture.callWS.mock.lastCall?.[0]).toMatchObject({
        type: "brewery/batches/create_recipe",
        batch_id: "batch-1",
        name: "Corrected stout",
      });
      expect(creates).toBe(2);
    } else if (outcome === "uncertain") {
      reply.reject({ code: "connection_lost" });
      const warning =
        "The connection was interrupted. Check the recipe catalog before trying again.";
      await vi.waitFor(() => expect(fixture.root.textContent).toContain(warning));
      reconnect();
      await vi.waitFor(() => expect(fixture.root.textContent).toContain(warning));
      expect(selector()).toBeNull();
      expect(fixture.button(label)).toBeUndefined();
      expect(creates).toBe(1);
      return;
    }
    await vi.waitFor(() =>
      expect(fixture.root.querySelector("h2")?.textContent).toBe("Refined stout"),
    );
    expect(creates).toBe(outcome === "rejection" ? 2 : 1);
  },
);

it("refreshes the scaled batch after refusing export and waits for manual preview", async ({
  onTestFinished,
}) => {
  const planned = {
    batch_id: "batch-1",
    recipe_id: stout.recipe.id,
    recipe_name: "Dry stout",
    planned_at: "2026-12-10T12:15:00Z",
    status: "planned",
    revision: 1,
  };
  const exportReply = Promise.withResolvers<never>();
  const refreshed = Promise.withResolvers<unknown>();
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  onTestFinished(() => download.mockRestore());
  const original = {
    ...stout.recipe,
    beerjson: { ...stout.recipe.beerjson, batch_size: { value: 28, unit: "l" } },
  };
  const batch = {
    batch: {
      id: planned.batch_id,
      recipe_scale: 0.5,
      brew: { recipe_id: planned.recipe_id, planned_at: planned.planned_at },
    },
    revision: 3,
    recipe_revision: 10,
    recipe_name: planned.recipe_name,
    original_water_volumes: { mash: 23, sparge: 15 },
    edit_form: {
      schema: [
        ...planningSchema,
        { name: "scale_recipe", label_key: "ui.planning.scale_recipe", selector: { boolean: {} } },
      ],
      data: {
        planned_at: "2026-12-10T12:15:00",
        scale_recipe: true,
        mash_water_volume: 11.5,
        sparge_water_volume: 7.5,
        sparge_water_reserve_volume: 2,
      },
    },
  };
  let reads = 0;
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    switch (type) {
      case "brewery/recipes/list":
        return [];
      case "brewery/batches/list":
        return [planned];
      case "brewery/batches/get":
        return ++reads === 1 ? batch : refreshed.promise;
      case "brewery/batches/export":
        return exportReply.promise;
      case "brewery/batches/preview_scaling":
        return { recipe_revision: 11, recipe_scale: 0.5, original, effective: original };
      default:
        throw new Error(type);
    }
  });
  const root = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
  const button = (label: string) =>
    [...root.querySelectorAll<HTMLElement>("button, ha-button, ha-dropdown-item")].find(
      (element) => element.textContent?.trim() === label,
    );
  async function click(label: string) {
    await vi.waitFor(() => expect(button(label)).toMatchObject({ disabled: false }));
    const action = button(label)!;
    if (action.localName === "ha-dropdown-item") selectMenuItem(action);
    else {
      root.querySelector<HTMLElement>("#batch-tab-technology")!.click();
      await nextTick();
      action.click();
    }
  }
  await vi.waitFor(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
  await click("Export batch plan as BeerJSON");
  exportReply.reject({ code: "recipe_scale_outdated" });
  await vi.waitFor(() => expect(reads).toBe(2));
  refreshed.resolve({
    ...batch,
    recipe_revision: 11,
    scaling_outdated: true,
    original_water_volumes: { mash: 24, sparge: 16 },
  });
  await vi.waitFor(() =>
    expect(root.textContent).toContain("Confirm the water volumes against the current recipe"),
  );
  expect(download).not.toHaveBeenCalled();
  expect(callWS.mock.calls.map(([request]) => request.type)).not.toContain(
    "brewery/batches/preview_scaling",
  );
  await click("Add water preparation");
  await vi.waitFor(() =>
    expect(callWS).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "brewery/batches/preview_scaling",
        batch_id: "batch-1",
        expected_revision: 3,
        expected_recipe_revision: 11,
      }),
    ),
  );
  expect(callWS.mock.calls.map(([request]) => request.type)).not.toContain(
    "brewery/batches/set_water_volumes",
  );
});

function brewReport(revision: number, overrides: Partial<BrewReport> = {}): BrewReport {
  const unknown = {
    density: null,
    mass_kg: null,
    potential_kg: null,
    efficiency_pct: null,
    extract_kg_per_kg: null,
  };
  return {
    batch_id: "batch-1",
    revision,
    observed_at: brewObserved,
    stage: "completed",
    start_before_heating: false,
    elapsed_seconds: 3600,
    stages: [
      {
        stage: "boil",
        entered_at: brewStart,
        elapsed_seconds: 3600,
        finished: true,
        planned_seconds: 3300,
        delta_seconds: 300,
      },
    ],
    chiller_type: null,
    cooling_target_c: null,
    use_prechiller: null,
    cooling_c_per_minute: null,
    cooling: [],
    ph: [],
    density: [],
    additions: [],
    boil_conditions: [],
    wcf: [],
    conclusion_issues: [
      {
        conclusion: "total_water",
        point: "mashing",
        reason: "missing_fact",
        subject: "mash_water",
      },
      {
        conclusion: "mash_water_ratio",
        point: "mashing",
        reason: "missing_fact",
        subject: "mash_water",
      },
      {
        conclusion: "observed_wcf",
        point: "wort",
        reason: "not_applicable",
        subject: "wcf_samples",
      },
      { conclusion: "cooling_rate", point: "cooling", reason: "future_stage", subject: "stage" },
    ],
    volumes: {
      mash_water_l: null,
      sparge_water_l: null,
      boil_top_up_l: null,
      total_water_l: null,
      boil_start_l: 20,
      planned_boil_start_l: 20,
      boil_start_delta_l: 0,
      boil_end_l: 21,
      transferred_l: 0,
      residual_l: null,
      planned_transfer_l: 19,
      transfer_delta_l: -19,
      water_yield_pct: null,
      mash_water_l_per_kg: null,
      water_l_per_transferred_l: null,
      pre_boil_volume_difference_l: null,
      post_boil_volume_difference_l: 21,
      transferred_wort_pct: 0,
      evaporation_balance_l: -1,
      evaporation_l_per_hour: -1,
      evaporation_pct_per_hour: -5,
    },
    extract: {
      planned_brewhouse_efficiency_pct: 75,
      brewhouse_efficiency_delta_pp: null,
      boil_start: { ...unknown, mass_kg: 2.4 },
      boil_end: { ...unknown, mass_kg: 3, potential_kg: 2.5, efficiency_pct: 120 },
      fermenters_estimate: unknown,
      grain_kg: 5,
      estimated_pre_boil_water_loss_kg: null,
      estimated_pre_boil_water_loss_kg_per_kg: null,
      unrecovered_mash_extract_kg: null,
      pre_boil_extract_kg_per_kg: 0.48,
      boil_added_extract_kg: 1.6,
      boil_extract_balance_kg: -1,
      extract_left_out_of_fermenters_kg: null,
      target_density: { sg: 1.052, plato: 12.9 },
      final_density_delta: null,
    },
    ...overrides,
  };
}

it("cancels the heating-stage mash water form without recording the plan", async () => {
  const title = "Refine mash water volume";
  const fixture = brewFixture(
    brewSnapshot({
      stage: "mash_water_heating",
      commands: [
        {
          kind: "action",
          name: "confirm_mash_water",
          action_type: "measurement",
          parameters: { metric: "mash_water_volume" },
          timing: [],
          hints: [],
          form: {
            schema: [
              {
                name: "volume",
                label_key: "brew.journal.fields.volume",
                selector: { number: { mode: "box", step: "any" } },
              },
              {
                name: "temperature",
                label_key: "brew.journal.fields.temperature",
                selector: { number: { mode: "box", step: "any" } },
              },
            ],
            data: { volume: 40, temperature: 20 },
          },
        },
      ],
    }),
    ({ type }) => {
      throw new Error(String(type));
    },
  );
  await fixture.open();
  await fixture.click(title);
  expect(fixture.input("volume").value).toBe("40");
  expect(fixture.input("temperature").value).toBe("20");
  await fixture.click("Cancel");
  expect(fixture.root.querySelector("form")).toBeNull();
  expect(
    fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/brews/execute"),
  ).toBe(false);

  fixture.push(
    brewSnapshot({
      revision: 2,
      stage: "mashing",
      stage_program: { mash_water: { value: 40, unit: "l" }, mash_water_source: "plan" },
    }),
  );
  await vi.waitFor(() => expect(fixture.root.textContent).toContain("(from plan)"));
  expect(fixture.button(title)).toBeUndefined();
});

it("marks computed water rows based on the server's plan source", async () => {
  const report = brewReport(1);
  Object.assign(report.volumes, {
    mash_water_l: 40,
    mash_water_source: "plan",
    total_water_l: 48,
    water_yield_pct: 50,
    mash_water_l_per_kg: 8,
    water_l_per_transferred_l: 2,
  });
  report.extract.estimated_pre_boil_water_loss_kg = 7;
  report.extract.estimated_pre_boil_water_loss_kg_per_kg = 1.4;
  const fixture = brewFixture(brewSnapshot(), ({ type }) => {
    if (type === "brewery/brews/report") return report;
    throw new Error(String(type));
  });
  await fixture.open();
  await fixture.click("Open report");
  await vi.waitFor(() => expect(fixture.root.textContent).toContain("(from plan)"));
  expect(fixture.root.textContent?.match(/\(plan-based estimate\)/g)).toHaveLength(6);
});

function completedBrewWithNote(batch_id: string, note: string): BrewState {
  return brewSnapshot({
    batch_id,
    stage: "completed",
    journal: [
      {
        stage: "boil",
        entered_at: brewStart,
        duration_seconds: 3600,
        entries: [
          {
            entry: {
              id: batch_id,
              type: "note",
              stage: "boil",
              occurred_at: brewStart,
              text: note,
            },
            form: { schema: [], data: {} },
            can_delete: true,
          },
        ],
      },
    ],
  });
}

it.each([
  {
    beforeHeating: true,
    label: "Before wort heating",
    otherLabel: "Start of boil",
    readings: "readings before wort heating",
    volume: "volume before wort heating",
  },
  {
    beforeHeating: false,
    label: "Start of boil",
    otherLabel: "Before wort heating",
    readings: "start-of-boil readings",
    volume: "start-of-boil volume",
  },
])(
  "labels report checkpoints from the pinned process ($beforeHeating)",
  async ({ beforeHeating, label, otherLabel, readings, volume }) => {
    const report = brewReport(1, {
      start_before_heating: beforeHeating,
      conclusion_issues: [
        {
          conclusion: "extract_mass",
          point: "boil_start",
          reason: "unusable_pair",
          subject: "boil_start_readings",
        },
        {
          conclusion: "evaporation_balance",
          point: "boil_start",
          reason: "missing_fact",
          subject: "boil_start_volume",
        },
      ],
    });
    const fixture = brewFixture(brewSnapshot(), ({ type }) => {
      if (type === "brewery/brews/report") return report;
      throw new Error(String(type));
    });
    await fixture.open();
    await fixture.click("Open report");

    function section(heading: string) {
      return [...fixture.root.querySelectorAll(".report > section")].find(
        (element) => element.querySelector("h3")?.textContent?.trim() === heading,
      );
    }
    await vi.waitFor(() => expect(section("Volume balance")).toBeDefined());
    for (const heading of ["Volume balance", "Efficiency"]) {
      const content = section(heading)?.textContent;
      expect(content).toContain(label);
      expect(content).not.toContain(otherLabel);
    }
    const completeness = fixture.root.querySelector(".report-limitations")?.textContent;
    expect(completeness).toContain(label);
    expect(completeness).not.toContain(otherLabel);
    expect(completeness).toContain(readings);
    expect(completeness).toContain(volume);
  },
);

it.each([
  [
    "en",
    "American Light Lager",
    { edition: 2021, code: "1A", name: "American Light Lager" },
    "American Light Lager · BJCP 1A",
  ],
  [
    "ru",
    "American Light Lager",
    { edition: 2021, code: "1A", name: "American Light Lager" },
    "Американский лёгкий лагер (American Light Lager) · BJCP 1A",
  ],
  ["ru", "Author's light lager", undefined, "Author's light lager"],
] as const)("shows pinned report style in %s (%s)", async (language, name, bjcp, expected) => {
  const batchId = "batch-1";
  const snapshot = completedBrewWithNote(batchId, "Boil sample");
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    switch (type) {
      case "brewery/recipes/list":
        return [];
      case "brewery/batches/list":
        return [
          {
            batch_id: batchId,
            recipe_id: "stout",
            recipe_name: "Current recipe",
            planned_at: brewStart,
            status: "active",
            revision: 2,
          },
        ];
      case "brewery/batches/get":
        return {
          batch: {
            id: batchId,
            brew: {
              recipe: {
                beerjson: {
                  name: "Pinned recipe",
                  style: { name, category_number: 1, style_letter: "A", style_guide: "BJCP 2021" },
                },
              },
            },
          },
          revision: 1,
          completed_brew: true,
          ...(bjcp && { bjcp_style: bjcp }),
        };
      case "brewery/brews/get":
        return snapshot;
      case "brewery/brews/report":
        return brewReport(1);
      default:
        throw new Error(type);
    }
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"]);
  card.hass = { language, callWS: callWS as HomeAssistant["callWS"] };
  const root = card.shadowRoot!;
  const batch = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
  await vi.waitFor(() => expect(batch()).toBeTruthy());
  batch()!.click();
  await vi.waitFor(() => {
    expect(root.querySelector(".report header h3")?.textContent).toBe("Pinned recipe");
    expect(
      root.querySelector(".report header h3 + div")?.textContent?.trim().replace(/\s+/g, " "),
    ).toBe(expected);
  });
  expect(callWS).not.toHaveBeenCalledWith(expect.objectContaining({ type: "brewery/recipes/get" }));
});

it("opens a completed catalog batch as an analytical report and returns to the catalog", async () => {
  const snapshot = completedBrewWithNote("batch-1", "Boil sample");
  const fixture = brewFixture(snapshot, ({ type }) => {
    if (type === "brewery/brews/report") return brewReport(1);
    throw new Error(String(type));
  });
  await fixture.openBatch();
  await vi.waitFor(() => expect(fixture.root.querySelector("h2")?.textContent).toBe("Brew report"));
  await vi.waitFor(() => expect(fixture.root.querySelectorAll(".report h3")).toHaveLength(11));
  expect(
    [...fixture.root.querySelectorAll(".report section h3")].map((h) => h.textContent),
  ).toEqual([
    "Results",
    "Timing",
    "Volume balance",
    "Efficiency",
    "pH",
    "Gravity",
    "Boiling",
    "Cooling",
    "Metrology",
    "Chronology",
  ]);
  expect(fixture.root.querySelector(".report header h3")?.textContent).toBe(
    stout.recipe.beerjson.name,
  );
  const [results, completeness, , volumes, extract] = [
    ...fixture.root.querySelectorAll(".report section"),
  ];
  const cells = [...results.querySelectorAll("dd")].map((cell) => cell.textContent?.trim());
  expect(cells.slice(0, 4)).toEqual(["0 L", "Plan · 19 L", "—", "Plan · 12.9 °P"]);
  const limitations = completeness.querySelector("ha-expansion-panel")!;
  expect(limitations.header).toBe("Analysis limitations");
  expect(limitations.secondary).toContain("1 reason");
  expect(limitations.expanded).toBeFalsy();
  expect(completeness.querySelectorAll("li")).toHaveLength(1);
  expect(completeness.textContent).toContain("Missing data (mash water)");
  expect(volumes.textContent).not.toContain("-1 L");
  expect(extract.textContent).toContain("120 %");
  const stage = fixture.root.querySelector<HTMLElementTagNameMap["ha-expansion-panel"]>(
    ".report-chronology ha-expansion-panel",
  )!;
  expect(stage.expanded).toBe(false);
  stage.dispatchEvent(new CustomEvent("expanded-changed", { detail: { expanded: true } }));
  await vi.waitFor(() => expect(stage.expanded).toBe(true));
  expect(stage.textContent).toContain("Boil sample");
  expect(stage.querySelector("ha-icon-button")).toBeNull();
  expect(fixture.root.querySelector("form")).toBeNull();
  await fixture.click("Batch details");
  await vi.waitFor(() =>
    expect(fixture.root.getElementById("batch-tab-overview")?.getAttribute("aria-selected")).toBe(
      "true",
    ),
  );
  fixture.root.getElementById("batch-tab-technology")!.click();
  await nextTick();
  await fixture.click("‹ Back to catalog");
  await vi.waitFor(() => expect(fixture.root.querySelector("h2")?.textContent).toBe("Brew report"));
  await fixture.click("‹ Back");
  await vi.waitFor(() => expect(fixture.root.querySelector(".batches")).toBeTruthy());
});

it("keeps the original instruments, events and unavailable reasons separate from the report scale", async () => {
  const entry = {
    id: "sample",
    type: "sample",
    stage: "transfer",
    occurred_at: brewStart,
    checkpoint: "end",
    hydrometer: {
      instrument: "as3_0_25",
      value: { value: 12.345, unit: "brix" },
      temperature: { value: 20, unit: "C" },
    },
    refractometer: { instrument: "kegland_kl25072", value: { value: 13.987, unit: "brix" } },
    ph: { instrument: "ph818", value: { value: 5.432, unit: "pH" } },
  } as const;
  const snapshot = brewSnapshot({
    stage: "transfer",
    journal: [
      {
        stage: "transfer",
        entered_at: brewStart,
        duration_seconds: null,
        entries: [
          { entry, density: { sg: 1.048 }, form: { schema: [], data: {} }, can_delete: true },
          {
            entry: {
              id: "addition",
              type: "top_up_water_added",
              stage: "transfer",
              occurred_at: brewStart,
              volume: {
                volume: { value: 0.1234, unit: "l" },
                temperature: { value: 20, unit: "C" },
              },
            },
            form: { schema: [], data: {} },
            can_delete: true,
          },
          {
            entry: {
              id: "legacy",
              type: "measurement",
              metric: "density",
              stage: "transfer",
              occurred_at: brewObserved,
              value: { value: 1.0578, unit: "sg" },
              instrument: "hydrometer_sg_20c",
              temperature: { value: 29, unit: "C" },
            },
            density: { reason_key: "ui.density.temperature_outside_correction" },
            form: { schema: [], data: {} },
            can_delete: true,
          },
        ],
      },
    ],
  });
  const measured = { plato: 11.7, sg: 1.048 };
  const observedWcf = entry.refractometer.value.value / measured.plato;
  const report = brewReport(1, {
    stage: "transfer",
    density: [
      { occurred_at: brewStart, stage: "transfer", density: measured },
      { occurred_at: brewObserved, stage: "transfer", density: null },
    ],
    ph: [{ occurred_at: brewStart, stage: "transfer", ph: 5.432 }],
    wcf: [
      {
        hydrometer: entry.hydrometer.instrument,
        refractometer: entry.refractometer.instrument,
        applied_wcf: 1.04,
        average: observedWcf,
        minimum: observedWcf,
        maximum: observedWcf,
        delta: observedWcf - 1.04,
        count: 1,
        samples: [
          {
            hydrometer_entry_id: entry.id,
            refractometer_entry_id: entry.id,
            hydrometer_plato: measured.plato,
            refractometer_brix_before_wcf: entry.refractometer.value.value,
            wcf: observedWcf,
            sg_difference: 0.007,
          },
        ],
      },
    ],
  });
  report.extract.fermenters_estimate.density = measured;
  report.extract.target_density = { plato: 12.3, sg: 1.05 };
  const fixture = brewFixture(snapshot, ({ type }) => {
    if (type === "brewery/brews/report") return report;
    throw new Error(String(type));
  });
  await fixture.open();
  const measurements = fixture.root.querySelector(".measurements");
  expect(measurements?.textContent).toContain("12.345 %");
  expect(measurements?.textContent).toContain("13.987 °Bx");
  await fixture.click("Open log");
  const sampleFacts = Array.from(fixture.root.querySelectorAll(".entry-content .facts")).find(
    (facts) => facts.textContent?.includes("13.987 °Bx"),
  );
  expect(sampleFacts?.textContent).toContain("12.345 %");
  await fixture.click("‹ Back");
  await fixture.click("Open report");

  const gravity = await vi.waitFor(() => {
    const group = fixture.root.querySelector(".scale")?.closest("section");
    expect(group?.querySelector("tbody")).toBeTruthy();
    return group!;
  });
  const details = gravity.querySelector("ha-expansion-panel")!;
  details.expanded = true;
  const [sample, event, invalid] = gravity.querySelectorAll("tbody tr");
  expect(sample.querySelector("td:nth-child(3)")?.textContent).toBe("11.7 °P");
  expect(sample.lastElementChild?.textContent).toContain("12.345 % · 20 °C");
  expect(sample.lastElementChild?.textContent).toContain("13.987 °Bx");
  expect(sample.lastElementChild?.textContent).not.toMatch(/5\.432|SG/);
  expect(event.textContent).toContain("Water top-up");
  expect(event.textContent).toContain("0.1234 L");
  expect(event.querySelector("time")?.dateTime).toBe(brewStart);
  expect(invalid.querySelector("td:nth-child(3)")?.textContent).toBe("—");
  expect(invalid.lastElementChild?.textContent).toContain("1.0578 SG · 29 °C");
  expect(invalid.lastElementChild?.textContent).toContain("outside the correction range");

  const pair = fixture.root.querySelector(".metrology .pairs > li")!;
  expect(pair.querySelector(".pair-heading span")?.textContent).toContain("Transfer");
  expect(pair.querySelector(".pair-heading")?.textContent).not.toContain("2026");
  const sources = [...pair.querySelectorAll(".pair-source")].map((source) =>
    source.textContent?.trim().replace(/\s+/g, " "),
  );
  expect(sources).toEqual(["12.345 % · 20 °C", "13.987 °Bx"]);

  const ph = fixture.root.querySelector('[aria-label="pH"] tbody')!;
  expect(ph.textContent).toContain("5.43");
  expect(ph.textContent).toContain("PH818");
  expect(ph.textContent).not.toMatch(/12\.345|13\.987/);
  for (const [unit, reading, target] of [
    ["SG", "1.048 SG", "1.050 SG"],
    ["°P", "11.7 °P", "12.3 °P"],
  ]) {
    await fixture.click(unit);
    expect(sample.querySelector("td:nth-child(3)")?.textContent).toBe(reading);
    expect(details.querySelector("p")?.textContent).toContain(target);
    expect(gravity.querySelector("ha-expansion-panel")).toBe(details);
    expect(details.expanded).toBe(true);
  }
});

function densityReadingField(name: string, unit: string, labelKey: string) {
  return {
    name,
    label_key: "brew.journal.fields.value",
    selector: {
      number: {
        mode: "box" as const,
        step: "any" as const,
        unit_of_measurement: unit,
        unit_label_key: labelKey,
      },
    },
  };
}

function historicalDensityForm(
  instrument: string,
  hydrometer: string,
  refractometer: string,
  value: number,
  temperature: number,
): BrewState["journal"][number]["entries"][number]["form"] {
  const title = (id: string) => `instruments.${id}.title`;
  return {
    schema: [
      {
        name: "instrument",
        label_key: "brew.journal.fields.instrument",
        selector: {
          select: {
            options: [hydrometer, refractometer].map((id) => ({ value: id, label_key: title(id) })),
          },
        },
      },
      {
        name: "value",
        depends_on: "instrument",
        alternatives: [
          {
            value: hydrometer,
            field: densityReadingField("value", "brix", "units.sugar_mass_fraction"),
          },
          {
            value: refractometer,
            field: densityReadingField("value", "brix", "units.recipe_target.brix"),
          },
        ],
      },
      densityReadingField("temperature", "C", "units.temperature.C"),
    ],
    data: { instrument, value, temperature },
    resets: [{ field: "instrument", targets: ["value", "temperature"] }],
  };
}

it.each([
  ["en", "as2_10_20", "Open log", "Open report", "‹ Back", "."],
  ["ru", "as3_0_25", "Открыть журнал", "Открыть отчёт", "‹ Назад", ","],
] as const)(
  "shows and edits each selected legacy density scale in %s",
  async (language, hydrometer, log, report, back, decimal) => {
    const optical = "kegland_kl25072";
    const readings = [
      {
        id: "hydro",
        instrument: hydrometer,
        value: 12.345,
        checkpoint: "start",
        occurred_at: brewStart,
        unit: "%",
      },
      {
        id: "optical",
        instrument: optical,
        value: 13.987,
        checkpoint: "end",
        occurred_at: brewObserved,
        unit: "°Bx",
      },
    ] as const;
    const entries = readings.map(({ id, instrument, value, checkpoint, occurred_at }) => ({
      entry: {
        id,
        instrument,
        type: "measurement" as const,
        metric: "density" as const,
        stage: "boil",
        checkpoint,
        occurred_at,
        value: { value, unit: "brix" as const },
        temperature: { value: 20, unit: "C" as const },
      },
      form: historicalDensityForm(instrument, hydrometer, optical, value, 20),
      can_delete: true,
    }));
    const snapshot = brewSnapshot({
      stage: "boil",
      journal: [{ stage: "boil", entered_at: brewStart, duration_seconds: null, entries }],
    });
    const fixture = brewFixture(
      snapshot,
      ({ type }) => {
        if (type !== "brewery/brews/report") return undefined;
        return brewReport(1, {
          density: readings.map(({ occurred_at }) => ({
            occurred_at,
            stage: "boil",
            density: { plato: 12.4, sg: 1.05 },
          })),
        });
      },
      language,
    );
    const primary = ({ value, unit }: (typeof readings)[number]) =>
      `${String(value).replace(".", decimal)} ${unit}`;
    await fixture.open();
    for (const reading of readings) {
      expect(fixture.root.querySelector(".measurements")?.textContent).toContain(primary(reading));
    }
    await fixture.click(log);
    for (const reading of readings) {
      const row = Array.from(fixture.root.querySelectorAll(".entry-content")).find((element) =>
        element.textContent?.includes(primary(reading)),
      );
      expect(row).toBeDefined();
      row!.querySelector<HTMLElement>("ha-icon-button")!.click();
      await nextTick();
      expect(fixture.input("value").value).toBe(
        language === "ru" ? String(reading.value).replace(".", ",") : String(reading.value),
      );
      expect(fixture.input("value").parentElement?.textContent).toBe(reading.unit);
      await fixture.click(language === "ru" ? "Отмена" : "Cancel");
      await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
    }
    await fixture.click(back);
    await fixture.click(report);
    await vi.waitFor(() => {
      const table = fixture.root
        .querySelector(".scale")
        ?.closest("section")
        ?.querySelector("tbody");
      for (const reading of readings) expect(table?.textContent).toContain(primary(reading));
      expect(table?.textContent).toContain(`12${decimal}4 °P`);
    });
  },
);

it("renders each paired reading and invalidates only the broken link in a new revision", async () => {
  const observations: BrewState["journal"][number]["entries"] = [];
  for (const [id, opticalInstrument, hydro, optical] of [
    ["1", "optical_a", 12.345, 13.987],
    ["2", "optical_a", 10.123, 10.6],
    ["3", "optical_b", 14.456, 15.678],
  ] as const) {
    observations.push(
      {
        entry: {
          id: `hydro-${id}`,
          type: "measurement",
          stage: "boil",
          metric: "density",
          occurred_at: brewStart,
          instrument: "hydro_a",
          value: { value: hydro, unit: "brix" },
          temperature: { value: 20, unit: "C" },
        },
        form: historicalDensityForm("hydro_a", "hydro_a", opticalInstrument, hydro, 20),
        can_delete: true,
      },
      {
        entry: {
          id: `optical-${id}`,
          type: "measurement",
          stage: "boil",
          metric: "density",
          occurred_at: id === "1" ? brewObserved : brewStart,
          checkpoint: id === "1" ? "end" : undefined,
          instrument: opticalInstrument,
          value: { value: optical, unit: "brix" },
          temperature: { value: 22, unit: "C" },
          paired_with: `hydro-${id}`,
        },
        form: historicalDensityForm(opticalInstrument, "hydro_a", opticalInstrument, optical, 22),
        can_delete: true,
      },
    );
  }
  const firstPair = {
    hydrometer_entry_id: "hydro-1",
    refractometer_entry_id: "optical-1",
    hydrometer_plato: 12.4,
    refractometer_brix_before_wcf: 12.37 * 1.04,
    wcf: 1.0887,
    sg_difference: -0.002,
  };
  const secondPair = {
    hydrometer_entry_id: "hydro-2",
    refractometer_entry_id: "optical-2",
    hydrometer_plato: 10.6 / 1.04,
    refractometer_brix_before_wcf: 10.6,
    wcf: 1.06,
    sg_difference: 0,
  };
  const thirdPair = {
    hydrometer_entry_id: "hydro-3",
    refractometer_entry_id: "optical-3",
    hydrometer_plato: 14.5,
    refractometer_brix_before_wcf: 14.53 * 1.03,
    wcf: 1.02,
    sg_difference: 0.001,
  };
  const remainingGroup = {
    hydrometer: "hydro_a",
    refractometer: "optical_a",
    applied_wcf: 1.04,
    average: 1.06,
    delta: 0.02,
    minimum: 1.06,
    maximum: 1.06,
    count: 1,
    samples: [secondPair],
  };
  const otherGroup = {
    hydrometer: "hydro_a",
    refractometer: "optical_b",
    applied_wcf: 1.03,
    average: 1.02,
    delta: -0.01,
    minimum: 1.02,
    maximum: 1.02,
    count: 1,
    samples: [thirdPair],
  };
  let report = brewReport(1, {
    wcf: [
      {
        ...remainingGroup,
        samples: [firstPair, secondPair],
        count: 2,
        average: 1.07435,
        delta: 0.03435,
        maximum: 1.0887,
      },
      otherGroup,
    ],
  });
  const state = (revision: number, entries: typeof observations) =>
    brewSnapshot({
      revision,
      journal: [{ stage: "boil", entered_at: brewStart, duration_seconds: 60, entries }],
    });
  const fixture = brewFixture(
    state(1, observations),
    ({ type }) => {
      if (type === "brewery/brews/report") return report;
      throw new Error(String(type));
    },
    "ru",
    "comma_decimal",
  );
  await fixture.open();
  await fixture.click("Открыть отчёт");
  const section = () => fixture.root.querySelector(".metrology");
  const groups = () => Array.from(section()?.querySelectorAll(".instrument-group") ?? []);
  const text = (element: Element) => element.textContent?.trim();
  const stats = (group: Element) => Array.from(group.querySelectorAll(":scope > dl > dd"), text);
  const rows = (group: Element) =>
    Array.from(group.querySelectorAll(".pairs > li"), (row) => ({
      heading: text(row.querySelector(".pair-heading strong")!),
      values: Array.from(row.querySelectorAll(".pair-value"), text),
      sources: Array.from(row.querySelectorAll(".pair-source"), (source) =>
        Array.from(source.childNodes)
          .filter((node) => node.nodeType === Node.TEXT_NODE)
          .map((node) => node.textContent)
          .join("")
          .replace(/\s+/g, " ")
          .trim(),
      ),
      context: Array.from(row.querySelectorAll(".pair-heading span, .pair-context"), text),
    }));
  await vi.waitFor(() => expect(groups()).toHaveLength(2));
  const [first, other] = groups();
  expect(text(first!.querySelector("h4")!)).toBe("hydro_a / optical_a");
  expect(text(other!.querySelector("h4")!)).toBe("hydro_a / optical_b");
  expect(stats(first!)).toEqual(["1.04", "1.07", "1.06–1.09", "2"]);
  expect(stats(other!)).toEqual(["1.03", "1.02", "1.02–1.02", "1"]);
  expect(rows(first!)[0]).toMatchObject({
    heading: "Пара #1",
    values: ["12.4 °P", "12.9 °Bx", "1.09", "> -0.1 °P"],
    sources: ["12.345 % · 20 °C", "13.987 °Bx · 22 °C"],
  });
  const distinctContexts = rows(first!)[0]!.context;
  expect(distinctContexts).toEqual(["Кипячение", "Кипячение · Конец"]);
  expect(rows(first!)[1]!.context).toHaveLength(1);
  expect(rows(first!)).toHaveLength(2);
  expect(rows(other!)[0]?.values.at(-1)).toBe("< +0.1 °P");
  const details = first!.querySelector("ha-expansion-panel")!;
  const summary = details.shadowRoot!.querySelector("button")!;
  expect(details.expanded).toBe(false);
  details.expanded = true;
  summary.focus();
  expect(first!.querySelector("figure")?.getAttribute("aria-label")).toContain(
    "Согласованность приборов",
  );

  const unlink = (row: (typeof observations)[number]) => {
    if (row.entry.type !== "measurement" || !("paired_with" in row.entry)) return row;
    const { paired_with: _link, ...entry } = row.entry;
    return { ...row, entry };
  };
  report = brewReport(2, { wcf: [remainingGroup, otherGroup] });
  const revised = observations.map((row) => {
    if (row.entry.id === "optical-1") return unlink(row);
    return row;
  });
  fixture.push(state(2, revised));
  await vi.waitFor(() => expect(stats(groups()[0]!)).toEqual(["1.04", "1.06", "1.06–1.06", "1"]));
  expect(groups()).toHaveLength(2);
  const [updated, unaffected] = groups();
  expect(rows(updated!)).toHaveLength(1);
  expect(rows(updated!)[0]).toMatchObject({
    heading: "Пара #1",
    values: ["10.2 °P", "10.6 °Bx", "1.06", "0 °P"],
    sources: ["10.123 % · 20 °C", "22 °C"],
  });
  expect(updated!.querySelector("ha-expansion-panel")).toBe(details);
  expect(details.expanded).toBe(true);
  expect(details.shadowRoot?.activeElement).toBe(summary);
  expect(stats(unaffected!)).toEqual(["1.03", "1.02", "1.02–1.02", "1"]);
  expect(rows(unaffected!)).toHaveLength(1);
  expect(rows(unaffected!)[0]?.values.at(-1)).toBe("< +0.1 °P");

  report = brewReport(3, {
    wcf: [
      {
        ...otherGroup,
        samples: [
          {
            ...thirdPair,
            refractometer_entry_id: "missing-optical-source",
            refractometer_brix_before_wcf: 14.7 * 1.03,
          },
        ],
      },
    ],
  });
  fixture.push(state(3, observations.map(unlink)));
  await vi.waitFor(() => expect(groups()).toHaveLength(1));
  expect(rows(groups()[0]!)[0]).toMatchObject({
    values: ["14.5 °P", "15.1 °Bx", "1.02", "+0.2 °P"],
    sources: ["14.456 % · 20 °C", "—"],
  });

  report = brewReport(4);
  fixture.push(state(4, observations.map(unlink)));
  await vi.waitFor(() => expect(section()?.textContent).toContain("Нет пригодных пар измерений."));
  expect(section()?.querySelector("figure")).toBeNull();
  expect(section()?.querySelector(".pairs")).toBeNull();
});

it("loads an analytical snapshot, ignores stale revisions and retries a refused report", async () => {
  const reports: ReturnType<typeof Promise.withResolvers<BrewReport>>[] = [];
  const fixture = brewFixture(
    brewSnapshot(),
    ({ type }) => {
      if (type !== "brewery/brews/report") throw new Error(String(type));
      const reply = Promise.withResolvers<BrewReport>();
      reports.push(reply);
      return reply.promise;
    },
    "ru",
  );
  await fixture.open();
  await fixture.click("Открыть отчёт");
  await vi.waitFor(() => expect(reports).toHaveLength(1));
  fixture.push(brewSnapshot({ revision: 2 }));
  await vi.waitFor(() => expect(reports).toHaveLength(2));
  reports[0]!.resolve(brewReport(1));
  await nextTick();
  expect(fixture.root.querySelector(".report")).toBeNull();
  reports[1]!.reject(new Error("report unavailable"));
  await vi.waitFor(() => expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy());
  await fixture.click("Повторить");
  await vi.waitFor(() => expect(reports).toHaveLength(3));
  reports[2]!.resolve(brewReport(2, { stage: "lautering" }));
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".report")?.textContent).toContain("Промежуточный отчёт"),
  );
  await fixture.click("Журнал варки");
  fixture.push(brewSnapshot({ revision: 3 }));
  await fixture.click("‹ Назад");
  await vi.waitFor(() => expect(reports).toHaveLength(4));
  reports[3]!.resolve(brewReport(3, { stage: "lautering", elapsed_seconds: 600 }));
  await vi.waitFor(() => expect(fixture.root.querySelector(".report")).toBeTruthy());
});

it.each([true, false])(
  "restores report focus when its focused limitations panel disappears (left: %s)",
  async (left) => {
    const reports: ReturnType<typeof Promise.withResolvers<BrewReport>>[] = [];
    const fixture = brewFixture(brewSnapshot(), ({ type }) => {
      if (type !== "brewery/brews/report") throw new Error(String(type));
      const reply = Promise.withResolvers<BrewReport>();
      reports.push(reply);
      return reply.promise;
    });
    await fixture.open();
    await fixture.click("Open report");
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    reports[0]!.resolve(brewReport(1));
    const panel = await vi.waitFor(() => {
      const current = fixture.root.querySelector(".report-limitations ha-expansion-panel");
      expect(current).toBeTruthy();
      return current!;
    });
    const nested = panel.shadowRoot!.querySelector("button")!;
    nested.focus();
    expect(panel.shadowRoot!.activeElement).toBe(nested);
    fixture.push(brewSnapshot({ revision: 2 }));
    await vi.waitFor(() => expect(reports).toHaveLength(2));
    expect(fixture.root.querySelector(".report-limitations ha-expansion-panel")).toBe(panel);
    expect(panel.shadowRoot!.activeElement).toBe(nested);
    const heading = fixture.root.querySelector(".report header h3");
    const back = fixture.button("‹ Back")!;
    if (left) back.focus();
    reports[1]!.resolve(brewReport(2, { conclusion_issues: [] }));
    await vi.waitFor(() => expect(fixture.root.querySelector(".report-limitations")).toBeNull());
    expect(fixture.root.activeElement).toBe(left ? back : heading);
  },
);

it("system Back restores the brew screen after its interim report becomes final", async ({
  onTestFinished,
}) => {
  const original = history.state;
  const push = vi.spyOn(history, "pushState");
  onTestFinished(() => {
    push.mockRestore();
    history.replaceState(original, "");
  });

  let report = brewReport(1, { stage: "lautering" });
  const fixture = brewFixture(brewSnapshot(), ({ type }) => {
    if (type === "brewery/brews/report") return report;
    throw new Error(String(type));
  });
  fixture.card.setConfig({ navigation_history: true });
  const heading = () => fixture.root.querySelector(".stage h3")?.textContent;
  await fixture.open();
  const brewPosition = history.state;
  await fixture.click("Open report");
  const reportPosition = history.state;
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".report")?.textContent).toContain("Interim report"),
  );

  report = brewReport(2);
  fixture.push(brewSnapshot({ stage: "completed", revision: 2 }));
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".report header")?.textContent).toContain("Completed"),
  );
  expect(fixture.root.querySelector(".report header")?.textContent).not.toContain("Interim report");

  history.back();
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Completed"),
  );
  expect(fixture.button("Export refined BeerJSON")).toBeUndefined();
  expect(heading()).toBe("Completed");
  expect(history.state).toEqual(brewPosition);
  expect(fixture.root.querySelector(".report")).toBeNull();

  history.forward();
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".report header")?.textContent).toContain("Completed"),
  );
  expect(history.state).toEqual(reportPosition);
  expect(push).toHaveBeenCalledTimes(3);

  history.go(-3);
  await vi.waitFor(() => expect(fixture.root.querySelector(".batches")).toBeTruthy());
});

it.each([true, false])(
  "finishing on the brew screen after system Back reuses the forward report entry (warn: %s)",
  async (warn) => {
    const dialog = manageDialog(onTestFinished, "brewery-transition-dialog", true);
    const original = history.state;
    onTestFinished(() => history.replaceState(original, ""));

    const active = brewSnapshot({
      stage: "transfer",
      commands: [
        {
          kind: "transition",
          name: "finish_brew",
          to: "completed",
          skipped_actions: warn ? ["measure_transfer_readings"] : [],
        },
      ],
    });
    const revision = (rev: number) => ({ ...active, revision: rev });
    const completed = brewSnapshot({ stage: "completed", revision: 3 });
    let attempts = 0;
    let report = brewReport(1, { stage: "transfer" });
    const fixture = brewFixture(active, ({ type, confirm_skips, expected_revision }) => {
      if (type === "brewery/brews/report") return report;
      if (type === "brewery/brews/execute") {
        if (warn && !confirm_skips)
          return {
            outcome: "confirmation_required",
            state: revision(Number(expected_revision)),
            skipped_actions: warn ? ["measure_transfer_readings"] : [],
          };
        attempts++;
        if (attempts === 1) return { outcome: "revision_conflict", state: revision(2) };
        if (attempts === 2)
          throw { code: "brew_action_unavailable", translation_domain: "brewery" };
        report = brewReport(3);
        fixture.push(completed);
        return { outcome: "applied", state: completed };
      }
      throw new Error(String(type));
    });
    fixture.card.setConfig({ navigation_history: true });
    await fixture.open();
    const brewPosition = history.state;
    await fixture.click("Open report");
    const reportPosition = history.state;
    const length = history.length;
    const expectFinalReport = () =>
      expect(fixture.root.querySelector(".report header")?.textContent).toContain("Completed");
    await vi.waitFor(() =>
      expect(fixture.root.querySelector(".report header")?.textContent).toContain("Interim report"),
    );

    history.back();
    await vi.waitFor(() =>
      expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Transfer to fermenters"),
    );
    expect(history.state).toEqual(brewPosition);
    const writes = () =>
      fixture.callWS.mock.calls
        .map(([request]) => request)
        .filter(({ action }) => action === "finish_brew");
    const finish = async () => {
      await fixture.click("Finish brew day");
      if (warn) {
        await vi.waitFor(() => expect(dialog()).not.toBeNull());
        dialogButton(dialog(), "Finish stage")!.click();
      }
    };
    if (warn) {
      await fixture.click("Finish brew day");
      await vi.waitFor(() => expect(dialog()).not.toBeNull());
      dialogButton(dialog(), "Cancel")!.click();
      await vi.waitFor(() => expect(dialog()).toBeNull());
      expect(writes()).toHaveLength(1);
      expect(writes()[0]).not.toHaveProperty("confirm_skips");
    }
    for (const attempt of [1, 2]) {
      await finish();
      if (attempt === 2 && warn) {
        await vi.waitFor(() => expect(dialog()).not.toBeNull());
        expect(fixture.root.querySelector(".report")).toBeNull();
        dialogButton(dialog(), "Cancel")!.click();
        await vi.waitFor(() => expect(dialog()).toBeNull());
      }
      await vi.waitFor(() => expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy());
      expect(attempts).toBe(attempt);
      expect(fixture.root.querySelector(".report")).toBeNull();
      expect(history.state).toEqual(brewPosition);
    }
    await finish();
    await vi.waitFor(expectFinalReport);
    const request = (revision: number) => ({
      type: "brewery/brews/execute",
      batch_id: active.batch_id,
      expected_revision: revision,
      action: "finish_brew",
    });
    const revisions = [1, 2, 2];
    expect(writes()).toEqual(
      warn
        ? [
            request(1),
            ...revisions.flatMap((revision) => [
              request(revision),
              { ...request(revision), confirm_skips: true },
            ]),
          ]
        : revisions.map(request),
    );
    expect(dialog()).toBeNull();
    expect(history.state).toEqual(reportPosition);
    expect(history.length).toBe(length);

    history.back();
    await vi.waitFor(() =>
      expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Completed"),
    );
    expect(fixture.button("Export refined BeerJSON")).toBeUndefined();
    expect(fixture.root.querySelector(".report")).toBeNull();
    expect(history.state).toEqual(brewPosition);

    history.forward();
    await vi.waitFor(expectFinalReport);
    expect(history.state).toEqual(reportPosition);
    history.go(-3);
    await vi.waitFor(() => expect(fixture.root.querySelector(".batches")).toBeTruthy());
  },
);

it("isolates an outstanding report read after navigating to another batch", async ({
  onTestFinished,
}) => {
  const reportA = Promise.withResolvers<BrewReport>();
  const reportB = Promise.withResolvers<BrewReport>();
  function data(batchId: string, liters: number, efficiency: number, note: string) {
    const report = brewReport(1, { batch_id: batchId });
    report.volumes.transferred_l = liters;
    report.extract.fermenters_estimate.efficiency_pct = efficiency;
    return { report, state: completedBrewWithNote(batchId, note) };
  }
  const a = data("batch-1", 27, 62, "Batch A boil note");
  const b = data("batch-2", 31, 78, "Batch B boil note");
  const callWS = vi.fn(
    async ({ type, batch_id }: { type: string; batch_id: string }): Promise<unknown> => {
      const isA = batch_id === "batch-1";
      if (type === "brewery/brews/get") return isA ? a.state : b.state;
      if (type === "brewery/brews/report") return isA ? reportA.promise : reportB.promise;
      return [];
    },
  );
  const navigation = createCardNavigation();
  navigation.push({ name: "report", batchId: "batch-1", recipeName: "Batch A" });
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(Card, {
    hass: { language: "en", callWS },
    navigation,
    back: navigation.back,
  });
  app.mount(root);
  onTestFinished(() => app.unmount());
  await vi.waitFor(() =>
    expect(callWS).toHaveBeenCalledWith({ type: "brewery/brews/report", batch_id: "batch-1" }),
  );
  navigation.push({ name: "report", batchId: "batch-2", recipeName: "Batch B" });
  await vi.waitFor(() =>
    expect(callWS).toHaveBeenCalledWith({ type: "brewery/brews/report", batch_id: "batch-2" }),
  );
  reportB.resolve(b.report);
  await vi.waitFor(() =>
    expect(
      root.querySelector<HTMLElementTagNameMap["ha-expansion-panel"]>(
        ".report-chronology ha-expansion-panel",
      ),
    ).toBeTruthy(),
  );
  const stage = root.querySelector<HTMLElementTagNameMap["ha-expansion-panel"]>(
    ".report-chronology ha-expansion-panel",
  )!;
  stage.dispatchEvent(new CustomEvent("expanded-changed", { detail: { expanded: true } }));
  function expectBatchB() {
    const view = root.querySelector(".report");
    expect(view?.querySelector("header h3")?.textContent).toBe("Batch B");
    expect(view?.textContent).toContain("31 L");
    expect(view?.textContent).toContain("78 %");
    const timeline = view?.querySelector<HTMLElementTagNameMap["ha-expansion-panel"]>(
      ".report-chronology ha-expansion-panel",
    );
    expect(timeline?.expanded).toBe(true);
    expect(timeline?.textContent).toContain("Batch B boil note");
    expect(view?.textContent).not.toContain("27 L");
    expect(view?.textContent).not.toContain("62 %");
    expect(view?.textContent).not.toContain("Batch A boil note");
  }
  await vi.waitFor(expectBatchB);
  reportA.resolve(a.report);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expectBatchB();
});

it("retries the pinned recipe independently and discards late recipes across navigation and HA loss", async () => {
  const snapshot = (id: string) => completedBrewWithNote(id, id);
  const pending: {
    id: string;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }[] = [];
  const callWS = vi.fn(async ({ type, batch_id }: { type: string; batch_id: string }) => {
    if (type === "brewery/brews/get") return snapshot(batch_id);
    if (type === "brewery/brews/report") return brewReport(1, { batch_id });
    if (type !== "brewery/batches/get") throw new Error(type);
    const reply = Promise.withResolvers<unknown>();
    pending.push({ id: batch_id, resolve: reply.resolve, reject: reply.reject });
    return reply.promise;
  });
  const reply = (id: string, name: string, style: string) => ({
    batch: { id, brew: { recipe: { beerjson: { name, style: { name: style } } } } },
  });
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async (
      callback: (state: BrewState) => void,
      request: { batch_id: string },
    ) => {
      callback(snapshot(request.batch_id));
      return async () => {};
    },
  });
  const client = {
    language: "en",
    callWS: callWS as HomeAssistant["callWS"],
    connection: connection as unknown as HomeAssistant["connection"],
  };
  const hass = shallowRef<HomeAssistant | undefined>(client);
  const navigation = createCardNavigation();
  navigation.push({ name: "report", batchId: "a" });
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(() => h(Card, { hass: hass.value, navigation, back: navigation.back }));
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });

  await vi.waitFor(() => expect(pending.map(({ id }) => id)).toEqual(["a"]));
  navigation.push({ name: "report", batchId: "b" });
  await vi.waitFor(() => expect(pending.map(({ id }) => id)).toEqual(["a", "b"]));
  pending[1].reject(new Error("Refused recipe"));
  const alert = () => root.querySelector(".report header ha-alert");
  await vi.waitFor(() => expect(alert()?.textContent).toContain("Could not load the recipe"));
  expect(root.querySelector(".summary-grid")?.textContent).toContain("19 L");
  alert()!.querySelector<HTMLElement>("ha-button")!.click();
  await vi.waitFor(() => expect(pending.map(({ id }) => id)).toEqual(["a", "b", "b"]));
  pending[2].resolve(reply("b", "Pinned B", "Porter"));
  const header = () => root.querySelector(".report header")?.textContent;
  await vi.waitFor(() => expect(header()).toContain("Porter"));
  expect(header()).toContain("Pinned B");
  expect(alert()).toBeNull();
  pending[0].resolve(reply("a", "Pinned A", "Pilsner"));
  await nextTick();
  expect(header()).not.toContain("Pilsner");
  expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/report")).toHaveLength(2);

  hass.value = undefined;
  await vi.waitFor(() =>
    expect(root.querySelector(".report-status")?.textContent).toContain("out of date"),
  );
  expect(header()).toContain("Pinned B");
  hass.value = client;
  await vi.waitFor(() => expect(pending.map(({ id }) => id)).toEqual(["a", "b", "b", "b"]));
  pending[3].resolve(reply("b", "Pinned B", "Porter"));
  await vi.waitFor(() => expect(header()).toContain("Pinned B"));
  expect(header()).toContain("Porter");
});

function currentBatch(batchId: string): ActiveBrewEntry {
  return {
    batch_id: batchId,
    recipe_id: "stout",
    recipe_name: batchId,
    started_at: brewStart,
  };
}

function currentFixture(initial: BrewState[], active: ActiveBrewEntry[]) {
  const snapshots = new Map(initial.map((snapshot) => [snapshot.batch_id, snapshot]));
  const lists = new Set<(event: ActiveBrewEvent) => void>();
  const states = new Map<string, Set<(snapshot: BrewState) => void>>();
  let membership = active;
  const subscribeMessage = vi.fn(
    async (
      callback: (event: ActiveBrewEvent | BrewState) => void,
      { type, batch_id }: { type: string; batch_id?: string },
    ) => {
      if (type === "brewery/brews/subscribe_active") {
        lists.add(callback);
        await Promise.resolve();
        callback({ brews: membership });
        return async () => {
          lists.delete(callback);
        };
      }
      const id = batch_id!;
      if (!snapshots.has(id)) throw { code: "batch_not_found" };
      const callbacks = states.get(id) ?? new Set<(snapshot: BrewState) => void>();
      states.set(id, callbacks);
      callbacks.add(callback);
      await Promise.resolve();
      callback(snapshots.get(id)!);
      return async () => {
        callbacks.delete(callback);
      };
    },
  );
  const socket = Object.assign(new EventTarget(), { connected: true, subscribeMessage });
  function publish(brews: ActiveBrewEntry[]) {
    membership = brews;
    for (const callback of lists) callback({ brews });
  }
  function push(snapshot: BrewState) {
    snapshots.set(snapshot.batch_id, snapshot);
    for (const callback of states.get(snapshot.batch_id) ?? []) callback(snapshot);
  }
  const callWS = vi.fn(
    async ({ type, batch_id }: { type: string; batch_id: string }): Promise<unknown> => {
      if (type === "brewery/brews/execute") {
        const completed = brewSnapshot({ batch_id, stage: "completed", revision: 2 });
        push(completed);
        publish(membership.filter((brew) => brew.batch_id !== batch_id));
        return { outcome: "applied", state: completed };
      }
      if (type === "brewery/brews/report") {
        return brewReport(snapshots.get(batch_id)!.revision, { batch_id });
      }
      throw new Error(type);
    },
  );
  function mount(historyEnabled = false) {
    const card = document.createElement("brewery-current-brew-card") as CardElement;
    card.layout = undefined;
    card.preview = false;
    card.setConfig({ navigation_history: historyEnabled });
    card.hass = {
      language: "en",
      callWS: callWS as HomeAssistant["callWS"],
      connection: socket as HomeAssistant["connection"],
      user: { is_admin: true },
    };
    document.body.append(card);
    return card;
  }
  return { mount, lists, states, publish, push, socket, subscribeMessage, callWS };
}

function currentRows(card: CardElement) {
  return card.shadowRoot!.querySelectorAll<HTMLElement>(".current-brews ha-list-item-button");
}

function currentButton(card: CardElement, label: string) {
  return Array.from(card.shadowRoot!.querySelectorAll<HTMLElement>("button, ha-button")).find(
    (item) => item.textContent?.trim() === label,
  );
}

it("opens a newly started sole brew from the live empty state", async () => {
  expect(window.customCards).toContainEqual(
    expect.objectContaining({ type: "brewery-current-brew-card" }),
  );
  const fixture = currentFixture([brewSnapshot()], []);
  const card = fixture.mount();
  await vi.waitFor(() => expect(card.shadowRoot!.textContent).toContain("No active brews"));
  fixture.publish([currentBatch("batch-1")]);
  await vi.waitFor(() =>
    expect(card.shadowRoot!.querySelector(".stage h3")?.textContent).toBe("Lautering and sparging"),
  );
  await vi.waitFor(() => expect(fixture.lists.size).toBe(0));
  fixture.publish([currentBatch("batch-1"), currentBatch("batch-2")]);
  await nextTick();
  expect(card.shadowRoot!.querySelector(".stage h3")?.textContent).toBe("Lautering and sparging");
  currentButton(card, "‹ batch-1")!.click();
  await vi.waitFor(() => expect(currentRows(card)).toHaveLength(2));
  fixture.publish([currentBatch("batch-2")]);
  await vi.waitFor(() => expect(currentRows(card)).toHaveLength(1));
  fixture.publish([]);
  await vi.waitFor(() => expect(card.shadowRoot!.textContent).toContain("No active brews"));
  expect(currentButton(card, "Refresh")).toBeUndefined();
  expect(fixture.lists.size).toBe(1);
  expect(fixture.callWS).not.toHaveBeenCalled();
});

it("retains the completed report and returns to an empty selection", async () => {
  const snapshot = brewSnapshot({
    stage: "transfer",
    commands: [{ kind: "transition", name: "finish_brew", to: "completed", skipped_actions: [] }],
  });
  const fixture = currentFixture(
    [snapshot, brewSnapshot({ batch_id: "batch-2" })],
    [currentBatch("batch-1")],
  );
  const card = fixture.mount();
  const root = card.shadowRoot!;
  await vi.waitFor(() => expect(currentButton(card, "Finish brew day")).toBeTruthy());
  currentButton(card, "Finish brew day")!.click();
  await vi.waitFor(() =>
    expect(root.querySelector(".report header")?.textContent).toContain("Completed"),
  );
  expect(root.querySelector(".report header h3")?.textContent).toBe("batch-1");
  expect(fixture.lists.size).toBe(0);
  fixture.publish([currentBatch("batch-2")]);
  await nextTick();
  expect(root.querySelector(".report")).toBeTruthy();
  fixture.publish([]);
  currentButton(card, "‹ Back")!.click();
  await vi.waitFor(() => expect(root.textContent).toContain("No active brews"));
  fixture.publish([currentBatch("batch-2")]);
  await vi.waitFor(() => expect(fixture.states.get("batch-2")?.size).toBe(1));
  currentButton(card, "‹ batch-2")!.click();
  await vi.waitFor(() => expect(currentRows(card)).toHaveLength(1));
});

it("keeps current-brew focus through Retry, membership changes and disconnect", async () => {
  const first = currentBatch("batch-1");
  const second = currentBatch("batch-2");
  const fixture = currentFixture([], [first, second]);
  const card = fixture.mount();
  const root = card.shadowRoot!;
  await vi.waitFor(() => expect(currentRows(card)).toHaveLength(2));
  fixture.lists.values().next().value!({ brews: null });
  await vi.waitFor(() => expect(currentButton(card, "Retry")).toBeTruthy());
  currentButton(card, "Retry")!.focus();
  currentButton(card, "Retry")!.click();
  await vi.waitFor(() => expect(root.activeElement).toBe(root.querySelector("h2")));
  expect(fixture.lists.size).toBe(1);

  const [removed, remaining] = currentRows(card);
  removed.tabIndex = remaining.tabIndex = 0;
  remaining.focus();
  fixture.publish([second, first]);
  await nextTick();
  expect(root.activeElement).toBe(remaining);
  removed.focus();
  fixture.publish([second]);
  await vi.waitFor(() => expect(root.activeElement).toBe(remaining));
  fixture.publish([]);
  await vi.waitFor(() => expect(root.activeElement).toBe(root.querySelector(".empty-heading")));

  fixture.lists.values().next().value!({ brews: null });
  await vi.waitFor(() => expect(currentButton(card, "Retry")).toBeTruthy());
  currentButton(card, "Retry")!.focus();
  fixture.socket.connected = false;
  fixture.socket.dispatchEvent(new Event("disconnected"));
  await vi.waitFor(() => expect(root.activeElement).toBe(root.querySelector("h2")));
  expect(fixture.lists.size).toBe(0);
  fixture.socket.connected = true;
  fixture.socket.dispatchEvent(new Event("ready"));
  await vi.waitFor(() => expect(root.querySelector(".empty-heading")).toBeTruthy());
  expect(fixture.lists.size).toBe(1);
});

it.each(["empty", "several", "refused", "outside", "leave"] as const)(
  "settles deferred focus after the first active-list read reconnects: %s",
  async (outcome) => {
    const fixture = currentFixture([], []);
    let readyEvent: ((event: ActiveBrewEvent) => void) | undefined;
    fixture.subscribeMessage
      .mockImplementationOnce(async (callback) => {
        callback({ brews: null });
        return async () => {};
      })
      .mockImplementationOnce(async (callback) => {
        readyEvent = callback;
        return async () => {};
      });
    const card = fixture.mount();
    const root = card.shadowRoot!;
    await vi.waitFor(() => expect(currentButton(card, "Retry")).toBeTruthy());
    currentButton(card, "Retry")!.focus();
    fixture.socket.connected = false;
    fixture.socket.dispatchEvent(new Event("disconnected"));
    await vi.waitFor(() => expect(root.activeElement?.localName).toBe("h2"));
    fixture.socket.connected = true;
    fixture.socket.dispatchEvent(new Event("ready"));
    fixture.socket.dispatchEvent(new Event("ready"));
    await vi.waitFor(() => {
      expect(readyEvent).toBeDefined();
      expect(root.querySelector("h2")).toBeNull();
      expect(root.querySelector(".initial ha-spinner")).toBeTruthy();
    });
    expect(fixture.subscribeMessage).toHaveBeenCalledTimes(2);
    expect(root.activeElement).toBeNull();
    const outside = document.createElement("button");
    document.body.append(outside);
    if (outcome === "outside") {
      outside.focus();
      outside.blur();
    }
    if (outcome === "leave") card.remove();
    readyEvent!({
      brews:
        outcome === "refused"
          ? null
          : outcome === "several"
            ? [currentBatch("a"), currentBatch("b")]
            : [],
    });
    if (outcome === "leave") {
      await nextTick();
      expect(root.activeElement).toBeNull();
      return;
    }
    await vi.waitFor(() => expect(root.querySelector(".initial")).toBeNull());
    const target = outcome === "empty" ? ".empty-heading" : "h2";
    if (outcome === "outside") expect(root.activeElement).toBeNull();
    else await vi.waitFor(() => expect(root.activeElement?.matches(target)).toBe(true));
  },
);

it("auto-opens the next sole brew after a previously selected batch disappears", async () => {
  const fixture = currentFixture(
    [brewSnapshot({ batch_id: "batch-2" })],
    [currentBatch("missing"), currentBatch("batch-2")],
  );
  const card = fixture.mount();
  await vi.waitFor(() => expect(currentRows(card)).toHaveLength(2));
  currentRows(card)[0]!.click();
  fixture.publish([]);
  await vi.waitFor(() =>
    expect(card.shadowRoot!.querySelector(".empty-heading")?.textContent).toContain(
      "No active brews",
    ),
  );
  fixture.publish([currentBatch("batch-2")]);
  await vi.waitFor(() => expect(fixture.states.get("batch-2")?.size).toBe(1));
  expect(fixture.lists.size).toBe(0);
});

it("keeps the selected report and isolates other active brews", async () => {
  const fixture = currentFixture(
    [brewSnapshot(), brewSnapshot({ batch_id: "batch-2" })],
    [currentBatch("batch-1"), currentBatch("batch-2")],
  );
  const first = fixture.mount();
  const second = fixture.mount();
  await vi.waitFor(() => {
    expect(currentRows(first)).toHaveLength(2);
    expect(currentRows(second)).toHaveLength(2);
  });
  currentRows(first)[0]!.click();
  currentRows(second)[1]!.click();
  await vi.waitFor(() => {
    expect(fixture.states.get("batch-1")?.size).toBe(1);
    expect(fixture.states.get("batch-2")?.size).toBe(1);
    expect(fixture.lists.size).toBe(0);
  });
  const completed = brewSnapshot({ stage: "completed", revision: 2 });
  fixture.push(completed);
  fixture.publish([currentBatch("batch-2")]);
  await vi.waitFor(() =>
    expect(first.shadowRoot!.querySelector(".report header h3")?.textContent).toBe("batch-1"),
  );
  expect(second.shadowRoot!.querySelector(".stage h3")?.textContent).toBe("Lautering and sparging");
  const late = fixture.states.get("batch-1")!.values().next().value!;
  currentButton(first, "‹ Back")!.click();
  await vi.waitFor(() => expect(currentRows(first)).toHaveLength(1));
  fixture.publish([currentBatch("batch-2"), currentBatch("batch-3")]);
  await vi.waitFor(() => expect(currentRows(first)).toHaveLength(2));
  fixture.publish([currentBatch("batch-2")]);
  await vi.waitFor(() => expect(currentRows(first)).toHaveLength(1));
  currentRows(first)[0]!.click();
  await vi.waitFor(() => expect(fixture.states.get("batch-2")?.size).toBe(2));
  late(completed);
  await nextTick();
  expect(first.shadowRoot!.querySelector(".stage h3")?.textContent).toBe("Lautering and sparging");
  expect(first.shadowRoot!.querySelector(".report")).toBeNull();
  first.remove();
  second.remove();
  await vi.waitFor(() => {
    expect(fixture.states.get("batch-1")?.size).toBe(0);
    expect(fixture.states.get("batch-2")?.size).toBe(0);
    expect(fixture.lists.size).toBe(0);
  });
});

it("shows read errors and ignores stale subscription events after reconnect", async () => {
  const fixture = currentFixture([], []);
  const card = fixture.mount();
  const root = card.shadowRoot!;
  await vi.waitFor(() => expect(root.textContent).toContain("No active brews"));
  const stale = fixture.lists.values().next().value!;
  stale({ brews: null });
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')).toBeTruthy());
  expect(root.textContent).not.toContain("No active brews");
  fixture.socket.connected = false;
  fixture.socket.dispatchEvent(new Event("disconnected"));
  fixture.socket.connected = true;
  fixture.socket.dispatchEvent(new Event("ready"));
  await vi.waitFor(() => expect(root.textContent).toContain("No active brews"));
  stale({ brews: [currentBatch("stale")] });
  await nextTick();
  expect(root.textContent).toContain("No active brews");
  expect(fixture.subscribeMessage).toHaveBeenCalledTimes(2);
  card.remove();
  fixture.socket.dispatchEvent(new Event("ready"));
  expect(fixture.subscribeMessage).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(fixture.lists.size).toBe(0));
});

it("allows system Back from automatic entry without reopening the sole active brew", async ({
  onTestFinished,
}) => {
  const original = history.state;
  onTestFinished(() => history.replaceState(original, ""));
  const fixture = currentFixture([brewSnapshot()], [currentBatch("batch-1")]);
  const card = fixture.mount(true);
  const root = card.shadowRoot!;
  const heading = () => root.querySelector(".stage h3, h2")?.textContent;
  await vi.waitFor(() => expect(heading()).toBe("Lautering and sparging"));
  const position = history.state;
  history.back();
  await vi.waitFor(() => expect(currentRows(card)).toHaveLength(1));
  expect(heading()).toBe("Current brew");
  history.forward();
  await vi.waitFor(() => expect(heading()).toBe("Lautering and sparging"));
  expect(history.state).toEqual(position);
  card.remove();
  document.body.append(card);
  await vi.waitFor(() => expect(heading()).toBe("Lautering and sparging"));
  history.back();
  await vi.waitFor(() => expect(currentRows(card)).toHaveLength(1));
});

function preparationSnapshot() {
  const operation = {
    kind: "action",
    name: "prepare_brewery",
    action_type: "confirm_operation",
    parameters: {},
    form: { schema: [], data: {} },
    hints: [],
    timing: [],
  } satisfies BrewState["commands"][number];
  const transition = {
    kind: "transition",
    name: "start_mash_water_heating",
    to: "mash_water_heating",
    blocking_actions: [operation.name],
    skipped_actions: [],
  } satisfies BrewState["commands"][number];
  return brewSnapshot({
    stage: "preparation",
    sparge: null,
    stage_program: {
      mash_water: { value: 21, unit: "l" },
      heating_temperature: { value: 73, unit: "C" },
      mash: {
        seconds: 2700,
        rests: [{ name: "Saccharification", seconds: 2700, temperature: { value: 65, unit: "C" } }],
      },
      boil: {
        seconds: 3600,
        additions: [
          {
            kind: "miscellaneous",
            index: 1,
            name: "Whirlfloc",
            number: 1,
            command: "add_miscellaneous",
            phase: "boil",
            temperature: null,
            step: null,
            step_offset_seconds: null,
            amount: { value: 1, unit: "unit" },
            from_start_seconds: 3000,
            to_end_seconds: 600,
          },
        ],
      },
    },
    commands: [operation, transition],
  });
}

it("opens the same readiness program from the catalog and the current brew card", async () => {
  const snapshot = preparationSnapshot();
  const program = snapshot.stage_program!;
  program.mash!.seconds = 5400;
  program.mash!.rests[0]!.seconds = 5400;
  program.boil!.seconds = 4500;
  const base = program.boil!.additions[0]!;
  program.boil!.additions = [
    { name: "Magnum", mass: 12.5, start: 15, end: 60 },
    { name: "Cascade", mass: 18.75, start: 45, end: 30 },
    { name: "Centennial", mass: 43.75, start: 70, end: 5 },
  ].map(({ name, mass, start, end }, index) => ({
    ...base,
    kind: "hop",
    command: "add_hop",
    index,
    number: index + 1,
    name,
    amount: { value: mass, unit: "g" },
    from_start_seconds: start * 60,
    to_end_seconds: end * 60,
  }));
  const catalog = brewFixture(snapshot, () => {
    throw new Error("Unexpected write");
  });
  const current = currentFixture([snapshot], [currentBatch(snapshot.batch_id)]).mount();
  await catalog.open();

  for (const card of [catalog.card, current]) {
    const root = card.shadowRoot!;
    await vi.waitFor(() =>
      expect(root.querySelector(".stage h3")?.textContent).toBe("Preparation"),
    );
    expect(currentButton(card, "Export batch plan as BeerJSON")).toBeUndefined();
    expect(root.querySelector(".readiness-count")?.textContent).toContain("Ready: 0 of 1");
    expect(currentButton(card, "Start heating mash water")).toHaveProperty("disabled", true);
    const group = root.querySelector<ExpansionPanel>(".operations ha-expansion-panel")!;
    expect(group.expanded).toBe(false);
    group.shadowRoot!.querySelector("button")!.click();
    expect(group.expanded).toBe(true);
    const boil = group.querySelector('table[aria-label="Boil program"]')!;
    expect(
      [...boil.querySelectorAll("thead .quantity")].map((cell) => cell.textContent?.trim()),
    ).toEqual(["From start", "To end"]);
    expect(
      [...boil.querySelectorAll("tbody tr")].map((row) =>
        [...row.children].map((cell) => cell.textContent?.trim().replace(/\s/g, " ")),
      ),
    ).toEqual([
      ["1. Magnum", "12.5 g", "15", "60"],
      ["2. Cascade", "18.75 g", "45", "30"],
      ["3. Centennial", "43.75 g", "70", "5"],
    ]);
    expect(
      [...group.querySelectorAll("h4 span")].map((item) => item.textContent?.replace(/\s/g, " ")),
    ).toEqual(["90 min", "75 min"]);
    expect(group.textContent).toContain("Saccharification");
  }
});

it("collapses confirmed readiness and sends the initial charge transition once", async () => {
  const snapshot = preparationSnapshot();
  const [operation, transition] = snapshot.commands;
  if (!operation || transition?.kind !== "transition")
    throw new Error("Invalid preparation fixture");
  const preparing = brewSnapshot({
    ...snapshot,
    revision: 2,
    commands: [{ ...transition, blocking_actions: [] }],
    journal: [
      {
        stage: "preparation",
        entered_at: brewStart,
        duration_seconds: 30,
        entries: [
          {
            entry: {
              type: "operation_completed",
              action: operation.name,
              stage: "preparation",
              id: "brewery-ready",
              occurred_at: brewObserved,
            },
            form: { schema: [], data: {} },
            can_delete: true,
          },
        ],
      },
    ],
  });
  const heating = brewSnapshot({
    ...snapshot,
    revision: 3,
    stage: "mash_water_heating",
    stage_program: {
      initial_grain: { value: 4, unit: "kg" },
      initial_other_additions: [
        { kind: "hop", index: 2, name: "Mash Cascade", amount: { value: 12.5, unit: "g" } },
      ],
      mash_water: snapshot.stage_program!.mash_water,
    },
    commands: [{ kind: "transition", name: "start_mashing", to: "mashing", skipped_actions: [] }],
  });
  const mashing = brewSnapshot({
    ...snapshot,
    revision: 6,
    stage: "mashing",
    stage_program: { mash: snapshot.stage_program!.mash },
    commands: [],
  });
  const result = Promise.withResolvers<unknown>();
  const confirm = Promise.withResolvers<unknown>();
  const reopened = brewSnapshot({ ...snapshot, revision: 3 });
  const heatingAfterReconfirm = { ...heating, revision: 5 };
  const fixture = brewFixture(snapshot, ({ action, type, expected_revision }) => {
    if (action === operation.name)
      return expected_revision === 1
        ? confirm.promise
        : { outcome: "applied", state: { ...preparing, revision: 4 } };
    if (type === "brewery/brews/delete_entry") return { outcome: "applied", state: reopened };
    if (action === transition.name) return { outcome: "applied", state: heatingAfterReconfirm };
    if (action === "start_mashing") return result.promise;
    throw new Error(String(action));
  });
  await fixture.open();
  const group = fixture.root.querySelector<ExpansionPanel>(".operations ha-expansion-panel")!;
  const summary = group.shadowRoot!.querySelector("button")!;
  summary.click();
  const confirmLabel = "Confirm readiness";
  const clearLabel = "Clear readiness";
  const button = fixture.button(confirmLabel)!;
  button.focus();
  button.click();
  button.click();
  await nextTick();
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect(button.getAttribute("aria-disabled")).toBe("true");
  expect(
    fixture.callWS.mock.calls.filter(([request]) => request.action === operation.name),
  ).toHaveLength(1);
  confirm.resolve({ outcome: "applied", state: preparing });
  await vi.waitFor(() => expect(group.expanded).toBe(false));
  expect(group.shadowRoot!.activeElement).toBe(summary);
  expect(fixture.root.querySelector(".readiness-count")?.textContent).toContain("Ready: 1 of 1");
  summary.click();
  expect(group.expanded).toBe(true);
  const clear = fixture.button(clearLabel)!;
  expect(clear.getAttribute("aria-pressed")).toBe("true");
  clear.focus();
  clear.click();
  await vi.waitFor(() => expect(fixture.button(confirmLabel)).toBe(clear));
  expect(fixture.root.activeElement).toBe(clear);
  expect(group.expanded).toBe(true);
  expect(clear.getAttribute("aria-pressed")).toBe("false");
  expect(fixture.callWS).toHaveBeenCalledWith({
    type: "brewery/brews/delete_entry",
    batch_id: snapshot.batch_id,
    expected_revision: 2,
    entry_id: "brewery-ready",
  });
  await fixture.click(confirmLabel);
  await vi.waitFor(() => expect(group.expanded).toBe(false));
  await fixture.click("Start heating mash water");
  await vi.waitFor(() => expect(fixture.root.textContent).toContain("Initial grain charge"));
  const charge = [...fixture.root.querySelectorAll("dt")].find(
    (item) => item.textContent === "Mash Cascade",
  );
  expect(charge?.nextElementSibling?.textContent?.replace(/\s/g, " ")).toBe("12.5 g");
  const start = fixture.button("Start mash")!;
  start.click();
  start.click();
  expect(
    fixture.callWS.mock.calls
      .map(([request]) => request)
      .filter((request) => request.action === "start_mashing"),
  ).toEqual([
    {
      type: "brewery/brews/execute",
      action: "start_mashing",
      batch_id: snapshot.batch_id,
      expected_revision: 5,
    },
  ]);
  result.resolve({ outcome: "applied", state: mashing });
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Mashing"),
  );
  expect(fixture.button("Start mash")).toBeUndefined();
  expect(fixture.root.textContent).toContain("Saccharification");
});

it("confirms identical boil additions independently from the active brew and removes an earlier fact", async () => {
  const planned = preparationSnapshot().stage_program!.boil!.additions[0]!;
  const additions = [0, 1].map((index) => ({ ...planned, index, number: index + 1 }));
  const snapshot = (revision: number, confirmed: number[]) =>
    brewSnapshot({
      stage: "boil",
      revision,
      additions,
      commands: [
        {
          kind: "action",
          name: planned.command,
          action_type: "recipe_addition",
          parameters: {},
          form: { schema: [], data: {} },
          hints: [],
          timing: additions
            .filter(({ index }) => !confirmed.includes(index))
            .map(({ index }) => ({ recipe_addition_index: index, timing: null, due_at: null })),
        },
      ],
      journal: [
        {
          stage: "boil",
          entered_at: brewStart,
          duration_seconds: 30,
          entries: confirmed.map((index) => ({
            entry: {
              type: "ingredient_added",
              ingredient_kind: "miscellaneous",
              recipe_addition_index: index,
              id: `addition-${index}`,
              stage: "boil",
              occurred_at: brewObserved,
            },
            form: { schema: [], data: {} },
            can_delete: true,
          })),
        },
      ],
    });
  const results = [snapshot(2, [0]), snapshot(3, [0, 1]), snapshot(4, [1])];
  let refuseRemoval = true;
  const fixture = brewFixture(snapshot(1, []), (request) => {
    if (request.type === "brewery/brews/delete_entry" && refuseRemoval) {
      refuseRemoval = false;
      throw { code: "brew_action_unavailable", translation_domain: "brewery" };
    }
    return { outcome: "applied", state: results.shift() };
  });
  await fixture.open();
  const buttons = () => [
    ...fixture.root.querySelectorAll<HTMLButtonElement>('button[aria-label*="Whirlfloc"]'),
  ];
  for (const [index, revision] of [
    [0, 1],
    [1, 2],
  ] as const) {
    await vi.waitFor(() => expect(buttons()).toHaveLength(2));
    const button = buttons()[index]!;
    expect(button.getAttribute("aria-label")).toMatch(new RegExp(`^${index + 1}\\.`));
    button.click();
    button.click();
    await vi.waitFor(() => expect(button.getAttribute("aria-pressed")).toBe("true"));
    expect(fixture.callWS).toHaveBeenLastCalledWith({
      type: "brewery/brews/execute",
      batch_id: "batch-1",
      expected_revision: revision,
      action: planned.command,
      values: { recipe_addition_index: String(index) },
    });
  }
  buttons()[0]!.click();
  await vi.waitFor(() => expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy());
  expect(buttons().map((button) => button.getAttribute("aria-pressed"))).toEqual(["true", "true"]);
  buttons()[0]!.click();
  await vi.waitFor(() =>
    expect(buttons().map((button) => button.getAttribute("aria-pressed"))).toEqual([
      "false",
      "true",
    ]),
  );
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/delete_entry",
    batch_id: "batch-1",
    expected_revision: 3,
    entry_id: "addition-0",
  });
  expect(
    fixture.callWS.mock.calls.filter(([request]) => request.type === "brewery/brews/execute"),
  ).toHaveLength(2);
});

it.each([
  ["hop", "g", "g"],
  ["miscellaneous", "unit", "pcs"],
  ["miscellaneous", "ml", "mL"],
] as const)(
  "corrects the saved %s dose in %s after a delayed revision conflict",
  async (kind, unit, label) => {
    const snapshot = brewSnapshot({
      stage: "boil",
      journal: [
        {
          stage: "boil",
          entered_at: brewStart,
          duration_seconds: 30,
          entries: [
            {
              entry: {
                type: "ingredient_added",
                ingredient_kind: kind,
                recipe_addition_index: 0,
                id: "ingredient-dose",
                stage: "boil",
                occurred_at: brewObserved,
                amount: { unit, value: 2 },
              },
              can_delete: true,
              ingredient: { name: kind === "hop" ? "Cascade" : "Kettle finings" },
              form: {
                schema: [
                  localField,
                  {
                    name: "amount",
                    label_key: "brew.journal.fields.amount",
                    required: true,
                    selector: { number: { mode: "box", step: "any", unit_of_measurement: unit } },
                  },
                ],
                data: { amount: 2, occurred_at: "2026-10-25T04:00:00" },
              },
            },
          ],
        },
      ],
    });
    const amount = unit === "unit" ? 4 : 4.5;
    const updated = structuredClone(snapshot);
    updated.revision = 2;
    const applied = structuredClone(updated);
    applied.revision++;
    const dose = applied.journal[0]!.entries[0]!;
    if (dose.entry.type === "ingredient_added") dose.entry.amount = { unit, value: amount };
    dose.form.data.amount = amount;
    const conflict = Promise.withResolvers<unknown>();
    const fixture = brewFixture(snapshot, (request) =>
      request.expected_revision === 1 ? conflict.promise : { outcome: "applied", state: applied },
    );
    await fixture.open();
    await fixture.click("Open log");
    const pencil = () => fixture.root.querySelector<HTMLElement>(".entry-content ha-icon-button");
    await vi.waitFor(() => expect(pencil()).toBeTruthy());
    pencil()!.click();
    await vi.waitFor(() => expect(fixture.input("amount")?.value).toBe("2"));
    expect(fixture.input("amount")?.parentElement?.querySelector("span")?.textContent).toBe(label);
    const submit = () => fixture.root.querySelector("form")!.requestSubmit();
    const writes = () =>
      fixture.callWS.mock.calls
        .filter(([r]) => r.type === "brewery/brews/correct_entry")
        .map(([r]) => r);
    const command = {
      type: "brewery/brews/correct_entry",
      batch_id: "batch-1",
      expected_revision: 1,
      entry_id: "ingredient-dose",
      values: { amount },
    };
    fixture.enter("amount", String(amount).replace(".", ","));
    submit();
    submit();
    expect(writes()).toEqual([command]);
    conflict.resolve({ outcome: "revision_conflict", state: updated });
    await vi.waitFor(() =>
      expect(fixture.root.querySelector("ha-alert")?.textContent).toContain("The brew changed"),
    );
    expect(fixture.input("amount").value).toBe(String(amount).replace(".", ","));
    submit();
    expect(writes()).toEqual([command]);
    await fixture.click("Cancel");
    pencil()!.click();
    await vi.waitFor(() => expect(fixture.input("amount")?.value).toBe("2"));
    fixture.enter("amount", String(amount).replace(".", ","));
    await fixture.click("Save entry");
    expect(writes()).toEqual([command, { ...command, expected_revision: 2 }]);
    await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
    expect(pencil()!.parentElement!.textContent).toContain(`${amount} ${label}`);
  },
);

it("keeps seconds in the reference table and active boil rows with regional formatting", async () => {
  const snapshot = preparationSnapshot();
  const program = snapshot.stage_program!;
  const boil = program.boil!;
  boil.seconds = 4500;
  program.mash!.seconds = 60001;
  program.mash!.rests[0]!.seconds = 60001;
  const [base] = boil.additions;
  const addition = {
    ...base!,
    amount: { value: 12.5, unit: "g" as const },
    from_start_seconds: 901,
    to_end_seconds: 3599,
  };
  boil.additions = [addition];
  const fixture = brewFixture(
    snapshot,
    () => {
      throw new Error("Unexpected write");
    },
    "en",
    "decimal_comma",
  );
  const normalize = (text: string | null | undefined) => text?.trim().replace(/\s+/g, " ");
  await fixture.open();
  const group = fixture.root.querySelector<ExpansionPanel>(".operations ha-expansion-panel")!;
  group.shadowRoot!.querySelector("button")!.click();
  const table = group.querySelector(".boil-program")!;
  const cells = [...table.querySelectorAll("tbody td")];
  expect(cells.map((cell) => normalize(cell.textContent))).toEqual(["12,5 g", "15:01", "59:59"]);
  expect(cells.slice(1).map((cell) => normalize(cell.getAttribute("aria-label")))).toEqual([
    "15 min 1 sec",
    "59 min 59 sec",
  ]);
  expect([...group.querySelectorAll("h4 span")].map((el) => normalize(el.textContent))).toContain(
    "1.000 min 1 sec",
  );

  fixture.push(
    brewSnapshot({ stage: "boil", revision: snapshot.revision + 1, additions: [addition] }),
  );
  await vi.waitFor(() => {
    const row = fixture.root.querySelector(".additions button.operation");
    expect(normalize(row?.getAttribute("aria-label"))).toContain(
      "12,5 g · From start: 15 min 1 sec · To end: 59 min 59 sec",
    );
    expect(normalize(row?.querySelector("small")?.textContent)).toBe(
      "From start: 15 min 1 sec · To end: 59 min 59 sec",
    );
  });
});

it("shows the same recipe conditions in preparation and on the active brew", async () => {
  const preparation = preparationSnapshot();
  const program = preparation.stage_program!;
  const base = program.boil!.additions[0]!;
  const stageOffset = { from_start_seconds: null, to_end_seconds: null };
  const boil = [
    { ...base, ...stageOffset, name: "Boil offset", step: 2, step_offset_seconds: 600 },
    { ...base, ...stageOffset, index: 2, number: 2, name: "Boil seconds", to_end_seconds: 30 },
    { ...base, ...stageOffset, index: 3, number: 3, name: "Boil gravity" },
  ];
  const mash = [
    {
      ...base,
      ...stageOffset,
      phase: "mash" as const,
      name: "Mash offset",
      step: 2,
      step_offset_seconds: 600,
    },
    { ...base, ...stageOffset, phase: "mash" as const, index: 2, number: 2, name: "Mash pH" },
  ];
  program.boil!.additions = boil;
  program.other_additions = [{ stage: "mashing", additions: mash }];
  const fixture = brewFixture(preparation, () => {
    throw new Error("Unexpected write");
  });
  await fixture.open();
  const summary = () =>
    fixture.root
      .querySelector(".operations ha-expansion-panel")
      ?.shadowRoot?.querySelector("button");
  await vi.waitFor(() => expect(summary()).toBeTruthy());
  summary()!.click();
  const expected = [
    ["boil", boil, ["10 min before boil step 2 ends", "To end 30 sec", "Timing incomplete"]],
    ["mashing", mash, ["10 min after mash step 2 starts", "Timing incomplete"]],
  ] as const;
  const normalized = (value: string | null | undefined) => value?.replace(/\s+/g, " ");
  for (const [, , labels] of expected)
    for (const label of labels)
      expect(
        normalized(fixture.root.querySelector(".operations ha-expansion-panel")?.textContent),
      ).toContain(label);
  for (const [index, [stage, additions, labels]] of expected.entries()) {
    fixture.push(
      brewSnapshot({
        stage,
        revision: preparation.revision + index + 1,
        additions: [...additions],
      }),
    );
    const rows = () =>
      [...fixture.root.querySelectorAll<HTMLButtonElement>("button.operation")].filter((button) =>
        additions.some(({ name }) => button.getAttribute("aria-label")?.includes(name)),
      );
    await vi.waitFor(() =>
      expect(
        rows().map((button) => normalized(button.querySelector("small")?.textContent)),
      ).toEqual(labels),
    );
  }
});

it.each([{ choices: ["US-05"] }, { choices: ["US-05", "S-04"] }])(
  "records and toggles yeast on a physical transfer with choices $choices",
  async ({ choices }) => {
    const strain = choices.at(-1)!;
    const yeastIndex = choices.length - 1;
    const row = {
      entry: {
        type: "transfer" as const,
        id: "transfer-1",
        stage: "transfer",
        occurred_at: brewObserved,
        yeast_index: null,
      },
      form: { schema: [], data: {} },
      can_delete: true,
    };
    const first = { ...row, yeast_name: "US-05", entry: { ...row.entry, yeast_index: 0 } };
    const snapshot = (revision: number, entry?: BrewState["journal"][number]["entries"][number]) =>
      brewSnapshot({
        stage: "transfer",
        revision,
        transferred_l: null,
        planned_transfer_l: 20,
        residual_l: null,
        commands: [
          {
            kind: "transition",
            name: "finish_brew",
            to: "completed",
            skipped_actions: ["measure_transfer_readings"],
            blocking_actions:
              entry?.entry.type === "transfer" && entry.entry.yeast_index === null
                ? ["record_transfer_yeast"]
                : [],
          },
          {
            kind: "action",
            name: "record_transfer",
            action_type: "wort_transfer",
            parameters: {},
            form: {
              schema: [
                {
                  name: "volume",
                  label_key: "brew.journal.fields.volume",
                  required: false,
                  selector: { number: { mode: "box", step: "any" } },
                },
                {
                  name: "temperature",
                  label_key: "brew.journal.fields.temperature",
                  required: false,
                  selector: { number: { mode: "box", step: "any" } },
                },
                {
                  name: "yeast_index",
                  label_key: "brew.journal.fields.yeast_index",
                  required: false,
                  selector: {
                    select: {
                      options: [
                        { value: "none", label_key: "brew.journal.fields.yeast_unpitched" },
                      ],
                    },
                  },
                },
              ],
              data: { temperature: 18, yeast_index: "none" },
              rows: [["volume", "temperature"]],
            },
            hints: [],
            timing: [],
          },
          ...(entry
            ? [
                {
                  kind: "action" as const,
                  name: "record_transfer_yeast",
                  action_type: "transfer_yeast",
                  parameters: {
                    yeast_choices: choices,
                    transfer_ids: ["transfer-1", "transfer-2"],
                  },
                  form: {
                    schema: [
                      {
                        name: "yeast_index",
                        label_key: "brew.journal.fields.yeast_index",
                        required: true,
                        selector: {
                          select: {
                            options: choices.map((name, index) => ({
                              value: String(index),
                              label: name,
                              label_key: "brew.journal.fields.yeast_index",
                            })),
                          },
                        },
                      },
                    ],
                    data: {},
                  },
                  hints: [],
                  timing: [],
                } satisfies BrewState["commands"][number],
              ]
            : []),
        ],
        journal: [
          {
            stage: "transfer",
            entered_at: brewStart,
            duration_seconds: 30,
            entries: entry
              ? [first, { ...entry, entry: { ...entry.entry, id: "transfer-2" } }]
              : [first],
          },
        ],
      });
    const results = [
      snapshot(2, row),
      snapshot(3, {
        ...row,
        yeast_name: strain,
        entry: {
          ...row.entry,
          yeast_index: yeastIndex,
          yeast_occurred_at: "2026-01-01T10:01:00+00:00",
        },
      }),
      snapshot(4, row),
    ];
    const delayed = Promise.withResolvers<{ outcome: "applied"; state: BrewState }>();
    let refused = false;
    const fixture = brewFixture(snapshot(1), ({ action, values }) => {
      if (action === "record_transfer") return { outcome: "applied", state: results[0] };
      if ((values as { yeast_index: string }).yeast_index !== "none") return delayed.promise;
      if (!refused) {
        refused = true;
        throw { code: "brew_action_unavailable", translation_domain: "brewery" };
      }
      return { outcome: "applied", state: results[2] };
    });
    const haptics: string[] = [];
    fixture.card.addEventListener("haptic", (event) =>
      haptics.push((event as CustomEvent<string>).detail),
    );
    const yeastButton = (label: string, index = 2) =>
      fixture.root.querySelector<HTMLButtonElement>(
        `button[aria-label="Transfer ${index} · ${label}"]`,
      );
    await fixture.open();
    expect(yeastButton("Not pitched")).toBeNull();
    await fixture.click("Add transfer");
    await vi.waitFor(() => expect(fixture.input("temperature")?.value).toBe("18"));
    expect(fixture.input("volume")?.value).toBe("");
    fixture.input("temperature")!.value = "";
    fixture.input("temperature")!.dispatchEvent(new Event("input", { bubbles: true }));
    fixture.root.querySelector("form")!.requestSubmit();
    const writes = () =>
      fixture.callWS.mock.calls.map(([request]) => request).filter(({ action }) => action);
    await vi.waitFor(() => expect(yeastButton("Not pitched")).toBeTruthy());
    expect(fixture.button("Finish brew day")).toHaveProperty("disabled", true);
    expect(fixture.root.querySelector(".transition [role=status]")?.textContent).toContain(
      "Record yeast",
    );
    fixture.button("Finish brew day")!.click();
    expect(writes()).toHaveLength(1);
    expect(writes()[0]).toMatchObject({
      action: "record_transfer",
      expected_revision: 1,
      values: { yeast_index: "none" },
    });
    expect((writes()[0]!.values as Record<string, unknown>).temperature ?? "").toBe("");

    yeastButton("Not pitched")!.click();
    if (choices.length > 1) {
      await vi.waitFor(() => expect(fixture.root.querySelector("ha-selector")).toBeTruthy());
      expect(fixture.root.querySelector('h4[tabindex="-1"]')?.textContent).toContain("Transfer 2");
      const selector = fixture.root.querySelector<HTMLElement & { value?: string }>("ha-selector")!;
      expect(selector.value ?? "").toBe("");
      expect(writes()).toHaveLength(1);
      selector.dispatchEvent(
        new CustomEvent("value-changed", { detail: { value: String(yeastIndex) } }),
      );
      fixture.root.querySelector("form")!.requestSubmit();
    }
    await vi.waitFor(() =>
      expect(yeastButton("Not pitched")?.getAttribute("aria-busy")).toBe("true"),
    );
    expect(yeastButton("US-05", 1)?.getAttribute("aria-busy")).toBe("false");
    expect(yeastButton("US-05", 1)?.getAttribute("aria-pressed")).toBe("true");
    yeastButton("US-05", 1)!.click();
    expect(writes()).toHaveLength(2);
    delayed.resolve({ outcome: "applied", state: results[1]! });
    await vi.waitFor(() => expect(yeastButton(strain)?.getAttribute("aria-pressed")).toBe("true"));
    expect(writes()[1]).toMatchObject({
      action: "record_transfer_yeast",
      expected_revision: 2,
      values: { entry_id: "transfer-2", yeast_index: String(yeastIndex) },
    });
    yeastButton(strain)!.click();
    await vi.waitFor(() => expect(haptics).toEqual(["failure"]));
    await vi.waitFor(() => expect(yeastButton(strain)?.getAttribute("aria-busy")).toBe("false"));
    expect(yeastButton(strain)?.getAttribute("aria-pressed")).toBe("true");
    expect(haptics).not.toContain("selection");
    yeastButton(strain)!.click();
    await vi.waitFor(() =>
      expect(yeastButton("Not pitched")?.getAttribute("aria-pressed")).toBe("false"),
    );
    expect(writes()[3]).toMatchObject({
      action: "record_transfer_yeast",
      expected_revision: 3,
      values: { entry_id: "transfer-2", yeast_index: "none" },
    });
    fixture.push(results[2]!);
    await nextTick();
    expect(haptics.filter((event) => event === "selection")).toEqual(["selection"]);
    expect(yeastButton("US-05", 1)?.getAttribute("aria-pressed")).toBe("true");
  },
);

it("reimports from recipe details only after confirmation and preserves the recipe after a yeast refusal", async () => {
  const path = "$.beerjson.recipes[0].ingredients.culture_additions";
  const requestFailed = "Add yeast in the recipe editor";
  let current = stout;
  const callWS = vi.fn(async (request: Record<string, unknown>) => {
    switch (request.type) {
      case "brewery/recipes/list":
        return [recipeEntry(current)];
      case "brewery/recipes/get":
        return current;
      case "brewery/batches/list":
        return [
          { recipe_id: stout.recipe.id, status: "planned", revision: 1 },
          { recipe_id: stout.recipe.id, status: "active", revision: 2 },
          { recipe_id: "other", status: "planned", revision: 1 },
        ];
      case "brewery/recipes/preview":
        return [{ position: 0, name: "Revised stout" }];
      case "brewery/recipes/reimport":
        if (request.document === "missing yeast") {
          throw {
            code: "missing_yeast",
            translation_domain: "brewery",
            translation_key: "missing_yeast",
            translation_placeholders: { path },
          };
        }
        current = {
          ...stout,
          revision: stout.revision + 1,
          recipe: {
            ...stout.recipe,
            beerjson: { ...stout.recipe.beerjson, name: "Revised stout" },
          },
        };
        return current;
      default:
        throw new Error(String(request.type));
    }
  });
  const root = mountCatalog(
    callWS as HomeAssistant["callWS"],
    true,
    async () => (_key, values) => `${requestFailed}. ${values?.path}`,
  ).shadowRoot!;
  const reimport = () =>
    [...root.querySelectorAll<HTMLButtonElement>("ha-button, ha-dropdown-item")].find(
      (button) => button.textContent?.trim() === "Update from BeerJSON",
    );
  const writes = () =>
    callWS.mock.calls
      .map(([request]) => request)
      .filter(({ type }) => type === "brewery/recipes/reimport");
  await vi.waitFor(() => expect(root.querySelector(".recipes button")).toBeTruthy());
  root.querySelector<HTMLElement>(".recipes button")!.click();
  await vi.waitFor(() => expect(reimport()).toBeTruthy());
  selectMenuItem(reimport()!);
  await vi.waitFor(() => expect(root.textContent).toContain("Replace recipe Dry stout"));
  [...root.querySelectorAll<HTMLElement>("ha-button")]
    .find((button) => button.textContent?.trim() === "‹ Back to catalog")!
    .click();
  await vi.waitFor(() => expect(reimport()?.localName).toBe("ha-dropdown-item"));
  expect(writes()).toHaveLength(0);
  selectMenuItem(reimport()!);
  await vi.waitFor(() => expect(root.querySelector('input[type="file"]')).toBeTruthy());
  const file = root.querySelector<HTMLInputElement>('input[type="file"]')!;
  chooseFile(file, "missing yeast");
  await vi.waitFor(() => expect(root.textContent).toContain("Planned batches: 1."));
  expect(writes()).toHaveLength(0);
  reimport()!.click();
  await vi.waitFor(() =>
    expect(root.querySelector("[role=alert]")?.textContent).toContain(requestFailed),
  );
  expect(root.querySelector("[role=alert]")?.textContent).toContain(path);
  expect(current).toBe(stout);
  const readsAndWrites = callWS.mock.calls.length;
  const openPicker = vi.spyOn(file, "click");
  root
    .querySelector<HTMLElement>('.selected-file ha-icon-button[label="Choose a BeerJSON file"]')!
    .click();
  expect(openPicker).toHaveBeenCalledOnce();
  file.dispatchEvent(new Event("cancel"));
  await nextTick();
  expect(callWS.mock.calls).toHaveLength(readsAndWrites);
  expect(root.querySelector("[role=alert]")?.textContent).toContain(path);
  expect(root.querySelector(".file-name")?.textContent).toBe("recipes.json");
  chooseFile(file, "valid recipe");
  await nextTick();
  await vi.waitFor(() => expect(reimport()?.disabled).toBe(false));
  reimport()!.click();
  await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Revised stout"));
  expect(writes()).toEqual(
    ["missing yeast", "valid recipe"].map((document) => ({
      type: "brewery/recipes/reimport",
      recipe_id: stout.recipe.id,
      expected_revision: stout.revision,
      document,
      position: 0,
    })),
  );
});

it.each(["catalog", "current"] as const)(
  "keeps cancellation addressable through dismissal, rejection and a late reply (%s)",
  async (entry) => {
    const original = history.state;
    const dialog = manageDialog(onTestFinished, "brewery-transition-dialog", true);
    onTestFinished(() => history.replaceState(original, ""));
    const cancel = {
      kind: "transition",
      name: "cancel_brew",
      to: "cancelled",
      skipped_actions: [],
    } satisfies BrewState["commands"][number];
    const initial = preparationSnapshot();
    initial.commands.push(cancel, {
      kind: "transition",
      name: "alternative",
      to: "mashing",
      skipped_actions: [],
    });
    const first = Promise.withResolvers<never>();
    const late = Promise.withResolvers<{ outcome: "revision_conflict"; state: BrewState }>();
    const fixture = await (async () => {
      if (entry === "catalog") {
        let requests = 0;
        const catalog = brewFixture(initial, () =>
          ++requests === 1 ? first.promise : late.promise,
        );
        catalog.card.setConfig({ navigation_history: true });
        await catalog.open();
        return catalog;
      }
      const current = currentFixture([initial], [currentBatch(initial.batch_id)]);
      current.callWS
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => late.promise);
      return { ...current, root: current.mount(true).shadowRoot! };
    })();
    const { root, push } = fixture;
    const writes = () =>
      fixture.callWS.mock.calls.filter(([request]) => request.type === "brewery/brews/execute");
    const menu = () => root.querySelector("ha-dropdown")!;
    const trigger = () => menu().querySelector<HTMLElement>("ha-icon-button")!;
    const select = () =>
      menu().dispatchEvent(
        new CustomEvent("wa-select", {
          detail: {
            item: {
              value: menu()
                .querySelector('ha-dropdown-item[value="cancel"]')
                ?.getAttribute("value"),
            },
          },
        }),
      );
    await vi.waitFor(() => expect(menu()).toBeTruthy());
    const position = history.state;
    expect(root.querySelectorAll("ha-dropdown")).toHaveLength(1);
    expect(root.querySelector(".transitions ha-button")).toHaveProperty("disabled", true);
    expect(trigger()).toHaveProperty("disabled", false);
    const stableTrigger = trigger();
    const focus = vi.spyOn(stableTrigger, "focus");
    const open = async () => {
      trigger().click();
      select();
      await vi.waitFor(() => expect(dialogButton(dialog(), "Cancel brew")).toBeTruthy());
    };

    for (const dismiss of [
      () => history.back(),
      () =>
        dialog()!
          .shadowRoot!.querySelector("ha-dialog")!
          .dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
          ),
      () => dialogButton(dialog(), "Cancel")!.click(),
    ]) {
      focus.mockClear();
      await open();
      dismiss();
      await vi.waitFor(() => expect(dialog()).toBeNull());
      await vi.waitFor(() => expect(history.state).toEqual(position));
      await vi.waitFor(() => expect(focus).toHaveBeenCalledOnce());
      expect(writes()).toHaveLength(0);
    }

    await open();
    const revised = { ...initial, revision: 2, commands: [cancel] };
    push(revised);
    await vi.waitFor(() => expect(dialog()).toBeNull());
    await vi.waitFor(() => expect(history.state).toEqual(position));
    expect(writes()).toHaveLength(0);
    expect(root.querySelectorAll(".transitions ha-button")).toHaveLength(0);
    // Keep an ordinary transition alongside the retry to verify addressability.
    push({ ...initial, revision: 3 });
    await vi.waitFor(() => expect(root.querySelector(".transitions ha-button")).toBeTruthy());

    focus.mockClear();
    await open();
    expect(writes()).toHaveLength(0);
    dialogButton(dialog(), "Cancel brew")!.click();
    await vi.waitFor(() => expect(trigger().getAttribute("aria-busy")).toBe("true"));
    expect(trigger()).toBe(stableTrigger);
    expect(trigger()).toHaveProperty("disabled", true);
    expect([...root.querySelectorAll("ha-spinner")]).toEqual([
      trigger().querySelector("ha-spinner"),
    ]);
    expect(root.querySelector('.transitions [aria-busy="true"]')).toBeNull();
    select();
    expect(writes()).toEqual([
      [
        {
          type: "brewery/brews/execute",
          batch_id: initial.batch_id,
          action: "cancel_brew",
          expected_revision: 3,
        },
      ],
    ]);
    first.reject({ code: "brew_action_unavailable", translation_domain: "brewery" });
    await vi.waitFor(() => expect(focus).toHaveBeenCalledOnce());
    expect(trigger()).toHaveProperty("disabled", false);
    expect(trigger().getAttribute("aria-busy")).toBe("false");
    expect(trigger().querySelector("ha-spinner")).toBeNull();
    expect(root.querySelector('[role="alert"]')).toBeTruthy();

    await open();
    expect(writes()).toHaveLength(1);
    dialogButton(dialog(), "Cancel brew")!.click();
    await vi.waitFor(() => expect(trigger().getAttribute("aria-busy")).toBe("true"));
    expect(writes()).toHaveLength(2);
    push({ ...initial, revision: 4 });
    late.resolve({ outcome: "revision_conflict", state: { ...revised, commands: [] } });
    await vi.waitFor(() => expect(trigger()).toHaveProperty("disabled", false));
    expect(root.querySelector(".transitions ha-button")).toBeTruthy();
    await open();
    dialogButton(dialog(), "Cancel")!.click();
    await vi.waitFor(() => expect(history.state).toEqual(position));
    expect(writes()).toHaveLength(2);
  },
);

it.each(["reject", "reply", "leave"] as const)(
  "restores cancellation focus only on the current brew after reconnect (%s)",
  async (outcome) => {
    const dialog = manageDialog(onTestFinished, "brewery-transition-dialog");
    const initial = brewSnapshot({
      commands: [{ kind: "transition", name: "cancel_brew", to: "cancelled", skipped_actions: [] }],
    });
    const first = Promise.withResolvers<{ outcome: "revision_conflict"; state: BrewState }>();
    const retry = Promise.withResolvers<{ outcome: "applied"; state: BrewState }>();
    const fixture = brewFixture(initial, (request) => {
      if (request.type === "brewery/brews/execute") {
        return request.expected_revision === 1 ? first.promise : retry.promise;
      }
      throw new Error(String(request.type));
    });
    await fixture.open();
    const trigger = fixture.root.querySelector<HTMLElement>("ha-dropdown ha-icon-button")!;
    const focus = vi.spyOn(trigger, "focus");
    const writes = () =>
      fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/execute");
    const confirm = async () => {
      selectMenuItem(fixture.root.querySelector<HTMLElement>('ha-dropdown-item[value="cancel"]')!);
      await vi.waitFor(() => expect(dialogButton(dialog(), "Cancel brew")).toBeTruthy());
      dialogButton(dialog(), "Cancel brew")!.click();
      await vi.waitFor(() => expect(trigger.getAttribute("aria-busy")).toBe("true"));
    };
    await confirm();
    fixture.socket.connected = false;
    fixture.socket.dispatchEvent(new Event("disconnected"));
    await vi.waitFor(() => expect(fixture.button("Open report")).toBeUndefined());
    if (outcome === "reply") first.resolve({ outcome: "revision_conflict", state: initial });
    else first.reject(new Error("Connection lost"));
    await vi.waitFor(() => expect(trigger.getAttribute("aria-busy")).toBe("false"));
    expect(focus).not.toHaveBeenCalled();
    if (outcome === "leave") {
      await fixture.click("Open log");
      await vi.waitFor(() => expect(trigger.isConnected).toBe(false));
    }
    fixture.push({ ...initial, revision: 3 }, false);
    fixture.socket.connected = true;
    fixture.socket.dispatchEvent(new Event("ready"));
    expect(writes()).toHaveLength(1);
    if (outcome === "leave") {
      await vi.waitFor(() =>
        expect(fixture.root.querySelector("h2")?.textContent).toBe("Brew log"),
      );
      expect(focus).not.toHaveBeenCalled();
      return;
    }
    await vi.waitFor(() => expect(focus).toHaveBeenCalledOnce());
    await confirm();
    expect(writes().map(([r]) => r.expected_revision)).toEqual([1, 3]);
    retry.resolve({
      outcome: "applied",
      state: { ...initial, revision: 4, stage: "cancelled", commands: [] },
    });
    await vi.waitFor(() =>
      expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Cancelled"),
    );
    expect(writes()).toHaveLength(2);
  },
);

it.each([
  ["ru", "Измерить плотность", "Измерить объём", "За 10 мин до конца этапа", "00:02"],
  ["en", "Measure gravity", "Measure volume", "10 min before stage end", "12:02 AM"],
] as const)(
  "renders compact active brew labels and precise machine-readable deadlines (%s)",
  async (language, gravity, volume, relative, clock) => {
    const action = (name: string): Extract<BrewState["commands"][number], { kind: "action" }> => ({
      kind: "action",
      name,
      action_type: "measurement",
      parameters: {},
      form: { schema: [], data: {} },
      hints: [],
      timing: [],
    });
    const sample = action("measure_pre_boil_sample");
    sample.parameters = { unavailable_reason: "no_sample_instruments" };
    const fixture = brewFixture(
      brewSnapshot({
        commands: [sample, action("measure_start_volume")],
      }),
      () => undefined,
      language,
      "language",
      language === "en" ? "12" : "24",
    );
    await fixture.open();
    await vi.waitFor(() => expect(fixture.button(gravity)).toHaveProperty("disabled", true));
    expect(fixture.button(volume)).toHaveProperty("disabled", false);
    const due = "2026-10-24T21:02:43Z";
    const offsets = [
      { value: -10, unit: "min" },
      { value: 1.01, unit: "min" },
      { value: -59.999, unit: "sec" },
      { value: 60, unit: "sec" },
      { value: 3599.999, unit: "sec" },
      { value: 60, unit: "min" },
      { value: 0.000001, unit: "day" },
      { value: -0.5, unit: "week" },
      { value: 0, unit: "hr" },
    ] as const;
    const timing = offsets.map((offset, index) => ({
      recipe_addition_index: null,
      due_at: index === 0 ? due : null,
      timing: { relative_to: "stage_end" as const, offset },
    })) satisfies typeof sample.timing;
    fixture.push(
      brewSnapshot({
        stage: "boil",
        revision: 2,
        commands: [
          {
            ...action("insert_chiller"),
            action_type: "confirm_operation",
            timing,
          },
          { ...action("alternative"), timing },
        ],
      }),
    );
    const deadlines = () =>
      [...fixture.root.querySelectorAll("time")].filter(
        (time) => time.getAttribute("datetime") === due,
      );
    await vi.waitFor(() => expect(deadlines()).toHaveLength(2));
    for (const time of deadlines()) {
      expect(time.textContent?.trim().replace(/\s+/g, " ")).toBe(clock);
      expect(time.parentElement?.textContent?.replace(/\s+/g, " ")).toContain(relative + " · ");
    }
    const expected =
      language === "ru"
        ? [
            "Через 1 мин 0,6 с после конца этапа",
            "За 59,999 с до конца этапа",
            "Через 1 мин после конца этапа",
            "Через 59 мин 59,999 с после конца этапа",
            "Через 1 ч после конца этапа",
            "Через 0,0864 с после конца этапа",
            "За 84 ч до конца этапа",
            "В конце этапа",
          ]
        : [
            "1 min 0.6 sec after stage end",
            "59.999 sec before stage end",
            "1 min after stage end",
            "59 min 59.999 sec after stage end",
            "1 hr after stage end",
            "0.0864 sec after stage end",
            "84 hr before stage end",
            "At stage end",
          ];
    const root = fixture.root;
    for (const rows of [
      root.querySelectorAll(".operations .operation-detail"),
      root.querySelectorAll(".command .command-detail"),
    ]) {
      const [dated, ...undated] = [...rows];
      expect(dated.querySelector("time")?.getAttribute("datetime")).toBe(due);
      expect(undated.map((row) => row.textContent?.trim().replace(/\s+/g, " "))).toEqual(expected);
      expect(undated.every((row) => !row.querySelector("time"))).toBe(true);
    }
  },
);

it("restores creation only for the same user and discards it on Cancel", async () => {
  const create = vi.fn(async () => ({ batch: { id: "batch-1" }, revision: 1 }));
  const { card: original, callWS } = await openBatchCreation(create);
  original.remove();
  const user = "planning-draft-owner";
  const mount = (id: string) => {
    const card = document.createElement("brewery-card") as CardElement;
    card.layout = "panel";
    card.preview = false;
    card.setConfig({ navigation_history: false });
    card.hass = {
      language: "en",
      callWS: callWS as HomeAssistant["callWS"],
      user: { id, is_admin: true },
      config: { time_zone: "UTC" },
    };
    document.body.append(card);
    return card;
  };
  const input = (card: CardElement) =>
    card.shadowRoot!.querySelector<HTMLInputElement>('input[id$="-mash_water_volume"]');
  const first = mount(user);
  await openPlanFromCatalog(first.shadowRoot!);
  await vi.waitFor(() => expect(input(first)).toBeTruthy());
  input(first)!.focus();
  input(first)!.value = "21,125470";
  input(first)!.dispatchEvent(new Event("input"));
  first.remove();

  const other = mount("planning-draft-other");
  await vi.waitFor(() => expect(other.shadowRoot!.querySelector(".recipes")).toBeTruthy());
  expect(input(other)).toBeNull();
  other.remove();

  const second = mount(user);
  await vi.waitFor(() => {
    expect(input(second)?.value).toBe("21,125470");
    expect(second.shadowRoot!.activeElement).toBe(input(second));
  });
  expect(create).not.toHaveBeenCalled();
  [...second.shadowRoot!.querySelectorAll<HTMLElement>("form ha-button")]
    .find((button) => button.textContent?.trim() === "Cancel")!
    .click();
  await vi.waitFor(() => expect(input(second)).toBeNull());
  second.remove();

  const third = mount(user);
  await vi.waitFor(() => {
    const plan = [...third.shadowRoot!.querySelectorAll<HTMLElement>("ha-button")].find(
      (button) => button.textContent?.trim() === "Plan a batch",
    );
    expect(plan).toBeTruthy();
    plan!.click();
  });
  await vi.waitFor(() => expect(input(third)?.value).toBe("20"));
});

function planningReviewFixture(
  user: string,
  batchId?: string,
  originalSparge = 15,
  previewGrain?: (request: Record<string, unknown>) => unknown,
  saveVolumes?: (request: Record<string, unknown>) => unknown,
) {
  const planned_at = "2026-12-10T12:15:00";
  const { form } = batchCreateForm({
    schema: [
      ...planningSchema,
      { name: "scale_recipe", label_key: "ui.planning.scale_recipe", selector: { boolean: {} } },
      ...mashPhFields,
    ],
    data: {
      planned_at,
      mash_water_volume: 23,
      sparge_water_volume: originalSparge,
      sparge_water_reserve_volume: 2,
      scale_recipe: false,
      ...mashPhDefaults,
    },
  });
  const state = { revision: 1, batchRevision: 10 };
  const previews: ReturnType<typeof Promise.withResolvers<unknown>>[] = [];
  const callWS = vi.fn(async (request: Record<string, unknown>) => {
    switch (request.type) {
      case "brewery/recipes/list":
        return [recipeEntry(stout)];
      case "brewery/recipes/get":
        return stout;
      case "brewery/batches/list":
        return batchId
          ? [
              {
                batch_id: batchId,
                recipe_id: "stout",
                recipe_name: "Dry stout",
                planned_at: planned_at + "Z",
                status: "planned",
              },
            ]
          : [];
      case "brewery/batches/create_form":
        return { form, recipe_name: "Dry stout", recipe_revision: state.revision };
      case "brewery/batches/get":
        return {
          batch: { id: batchId, brew: { planned_at: planned_at + "Z" } },
          recipe_revision: state.revision,
          revision: state.batchRevision,
          edit_form: form,
          original_water_volumes: { mash: 23, sparge: originalSparge },
        };
      case "brewery/batches/preview_grain": {
        if (previewGrain) return previewGrain(request);
        const mass = { value: 2, unit: "kg" };
        const labels = state.revision % 2 ? ["Pale", "Vienna"] : ["Vienna", "Pale"];
        return {
          options: labels.map((name, index) => ({ index, name, mass })),
          grain: { has_grain: true, total_mass: mass, milling_mass: mass },
        };
      }
      case "brewery/batches/preview_scaling": {
        const preview = Promise.withResolvers<unknown>();
        previews.push(preview);
        return preview.promise;
      }
      case "brewery/batches/create":
      case "brewery/batches/set_water_volumes":
        return saveVolumes ? saveVolumes(request) : Promise.withResolvers<never>().promise;
      default:
        throw new Error(String(request.type));
    }
  });
  let card: CardElement;
  let connection: EventTarget;
  function mount() {
    const socket = Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: async () => async () => {},
    });
    connection = socket;
    card = document.createElement("brewery-card") as CardElement;
    card.layout = "panel";
    card.preview = false;
    card.setConfig({ navigation_history: false });
    card.hass = {
      language: "en",
      callWS: callWS as HomeAssistant["callWS"],
      user: { id: user, is_admin: true },
      config: { time_zone: "UTC" },
      connection: socket,
    };
    document.body.append(card);
    return card.shadowRoot!;
  }
  let root = mount();
  const button = (label: string) =>
    [...root.querySelectorAll<HTMLElement>("button, ha-button")].find(
      (element) => element.textContent?.trim() === label,
    );
  const input = (selector: string) => root.querySelector<HTMLInputElement>(selector)!;
  const requests = (type: string) =>
    callWS.mock.calls.map(([request]) => request).filter((request) => request.type === type);
  return {
    state,
    previews,
    button,
    input,
    requests,
    root: () => root,
    enter(selector: string, value: string) {
      const field = input(selector);
      field.value = value;
      field.dispatchEvent(new Event("input"));
    },
    writes: () => [
      ...requests("brewery/batches/create"),
      ...requests("brewery/batches/set_water_volumes"),
    ],
    confirm: () => root.querySelector<HTMLButtonElement>("form .confirm")!,
    async open() {
      if (!batchId) return openPlanFromCatalog(root);
      const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
      await vi.waitFor(() => expect(row()).toBeTruthy());
      row()!.click();
      await vi.waitFor(() => expect(button("Add water preparation")).toBeTruthy());
      root.querySelector<HTMLElement>("#batch-tab-technology")!.click();
      await nextTick();
      button("Add water preparation")!.click();
    },
    card: () => card,
    replace(between?: () => void) {
      card.remove();
      between?.();
      root = mount();
    },
    reconnect() {
      connection.dispatchEvent(new Event("disconnected"));
      connection.dispatchEvent(new Event("ready"));
    },
    scaling(enabled: boolean) {
      const selector = [
        ...root.querySelectorAll<HTMLElement & { name: string }>("ha-selector"),
      ].find((element) => element.name === "scale_recipe")!;
      selector.dispatchEvent(new CustomEvent("value-changed", { detail: { value: enabled } }));
    },
  };
}

it.each(["button", "submit"])(
  "blocks grain creation via %s until the current scale and grain are confirmed",
  async (action) => {
    const grain = (scale: number) => {
      const mass = { value: 8 * scale, unit: "kg" };
      return {
        options: [{ index: 0, name: "Vienna", mass }],
        grain: { has_grain: true, total_mass: mass, milling_mass: mass },
      };
    };
    const atScaleTwo = Promise.withResolvers<unknown>();
    const previousGrain = Promise.withResolvers<unknown>();
    const atScaleThree = Promise.withResolvers<unknown>();
    const previewGrain = vi
      .fn()
      .mockResolvedValueOnce(grain(1))
      .mockReturnValueOnce(atScaleTwo.promise)
      .mockReturnValueOnce(previousGrain.promise)
      .mockReturnValueOnce(atScaleThree.promise);
    const plan = planningReviewFixture(
      `review-grain-current-scale-${action}`,
      undefined,
      15,
      previewGrain,
    );
    const mash = 'input[id$="-mash_water_volume"]';
    const reply = (scale: number) => ({
      recipe_revision: 1,
      recipe_scale: scale,
      volumes: { mash: 23 * scale, sparge: 15 * scale },
      original: stout.recipe,
      effective: stout.recipe,
    });
    const mass = () => plan.root().querySelector(".grain-summary dd")?.textContent;
    const outdated = () => plan.root().querySelector(".grain-summary dd.outdated")?.textContent;
    const scales = () =>
      plan.requests("brewery/batches/preview_grain").map(({ recipe_scale }) => recipe_scale);
    const submit = () =>
      plan
        .root()
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { cancelable: true }));
    const blocked = (text: string, requests: number[]) => {
      expect(mass()).toBe(text);
      expect(outdated()).toBe(text);
      expect(scales()).toEqual(requests);
      expect(plan.confirm().disabled).toBe(true);
      plan.confirm().click();
      submit();
      expect(plan.writes()).toHaveLength(0);
    };

    await plan.open();
    await vi.waitFor(() => expect(plan.confirm()?.disabled).toBe(false));
    plan.scaling(true);
    await vi.waitFor(() => expect(plan.previews).toHaveLength(1));
    plan.previews[0]!.resolve(reply(1));
    await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
    expect(scales()).toEqual([1]);

    plan.enter(mash, "46");
    await nextTick();
    blocked("8 of 8 kg", [1]);
    plan.previews[1]!.resolve(reply(2));
    await vi.waitFor(() => expect(scales()).toEqual([1, 2]));
    blocked("8 of 8 kg", [1, 2]);
    atScaleTwo.resolve(grain(2));
    await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));

    plan.enter(".conditioning input", "3");
    await vi.waitFor(() => expect(scales()).toEqual([1, 2, 2]));
    plan.enter(mash, "69");
    await nextTick();
    previousGrain.resolve(grain(99));
    await nextTick();
    blocked("16 of 16 kg", [1, 2, 2]);
    plan.enter(mash, "69.5");
    await vi.waitFor(() => expect(plan.previews).toHaveLength(4));
    plan.previews[3]!.reject(new Error("preview failed"));
    await vi.waitFor(() => expect(plan.button("Retry")).toBeTruthy());
    blocked("16 of 16 kg", [1, 2, 2]);
    plan.button("Retry")!.click();
    await vi.waitFor(() => expect(plan.previews).toHaveLength(5));
    blocked("16 of 16 kg", [1, 2, 2]);
    plan.previews[4]!.resolve(reply(3));
    await vi.waitFor(() => expect(scales()).toEqual([1, 2, 2, 3]));
    plan.previews[2]!.resolve(reply(2.5));
    await nextTick();
    blocked("16 of 16 kg", [1, 2, 2, 3]);

    atScaleThree.resolve(grain(3));
    await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
    expect(mass()).toBe("24 of 24 kg");
    expect(outdated()).toBeUndefined();
    if (action === "button") plan.confirm().click();
    else submit();
    expect(plan.writes()).toEqual([
      expect.objectContaining({
        type: "brewery/batches/create",
        recipe_scale: 3,
        grain_conditioning: 3,
      }),
    ]);
  },
);

it("blocks a restored reversed pH pair until correction and writes once", async () => {
  const plan = planningReviewFixture("review-ph");
  const lower = 'input[id$="-mash_ph_lower"]';
  const upper = 'input[id$="-mash_ph_upper"]';
  await plan.open();
  await vi.waitFor(() => expect(plan.input(lower)?.disabled).toBe(false));
  plan.enter(lower, "5.6");
  plan.enter(upper, "5.2");
  plan.replace();
  await vi.waitFor(() => {
    expect(plan.input(lower)?.value).toBe("5.6");
    expect(plan.input(upper)?.value).toBe("5.2");
    expect(plan.root().textContent).toContain("ascending order");
    expect(plan.confirm().disabled).toBe(true);
  });
  plan.confirm().click();
  expect(plan.writes()).toHaveLength(0);
  plan.enter(lower, "5.1");
  await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
  plan.confirm().click();
  plan.confirm().click();
  expect(plan.writes()).toEqual([
    expect.objectContaining({ mash_ph_target: { lower: 5.1, upper: 5.2 } }),
  ]);
});

it.each([
  { raw: "", fields: {} },
  { raw: "0", fields: { grain_conditioning: 0 } },
])(
  "preserves explicit conditioning input '$raw' across card replacement",
  async ({ raw, fields }) => {
    const plan = planningReviewFixture(`conditioning-remount-${raw}`);
    const conditioning = ".conditioning input";
    await plan.open();
    await vi.waitFor(() => expect(plan.input(conditioning)?.value).toBe("2"));
    plan.enter(conditioning, raw);
    const request = () => plan.requests("brewery/batches/preview_grain").at(-1)!;
    await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
    const count = plan.requests("brewery/batches/preview_grain").length;
    plan.replace();
    await vi.waitFor(() => {
      expect(plan.input(conditioning)?.value).toBe(raw);
      expect(plan.confirm().disabled).toBe(false);
    });
    expect(plan.requests("brewery/batches/preview_grain")).toHaveLength(count + 1);
    const assertConditioning = (payload: Record<string, unknown>) => {
      if (raw === "") expect(payload).not.toHaveProperty("grain_conditioning");
      else expect(payload).toMatchObject(fields);
    };
    assertConditioning(request());
    expect(plan.writes()).toHaveLength(0);
    plan.confirm().click();
    plan.confirm().click();
    expect(plan.writes()).toHaveLength(1);
    assertConditioning(plan.writes()[0]!);
  },
);

it("requires a fresh grain choice after replacement and another live recipe revision", async () => {
  const plan = planningReviewFixture("review-grain");
  const checks = () => [
    ...plan.root().querySelectorAll<HTMLInputElement>('fieldset input[type="checkbox"]'),
  ];
  const conditioning = ".conditioning input";
  await plan.open();
  await vi.waitFor(() => expect(checks()).toHaveLength(2));
  checks()[1].click();
  plan.enter(conditioning, "2,125470");
  await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
  plan.state.revision = 2;
  plan.replace();
  const assertNewBasis = async (revision: number) => {
    await vi.waitFor(() => {
      expect(plan.input(conditioning)?.value).toBe("2,125470");
      expect(checks().map((input) => input.checked)).toEqual([false, false]);
      expect(plan.button("Confirm milling selection")).toBeTruthy();
      expect(plan.confirm().disabled).toBe(true);
    });
    const requests = plan
      .requests("brewery/batches/preview_grain")
      .filter((request) => request.expected_recipe_revision === revision);
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) expect(request.milling_indices).toEqual([]);
  };
  const confirmGrain = async (position: number) => {
    checks()[position].click();
    expect(plan.confirm().disabled).toBe(true);
    await vi.waitFor(() => expect(plan.button("Confirm milling selection")).toBeTruthy());
    plan.button("Confirm milling selection")!.click();
    await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
  };
  await assertNewBasis(2);
  await confirmGrain(1);
  plan.state.revision = 3;
  plan.reconnect();
  await assertNewBasis(3);
  await confirmGrain(0);
  expect(plan.writes()).toHaveLength(0);
  plan.confirm().click();
  expect(plan.writes()).toEqual([
    expect.objectContaining({
      expected_recipe_revision: 3,
      milling_indices: [0],
      grain_conditioning: 2.12547,
    }),
  ]);
});

it.each(["correction", "restore"] as const)(
  "keeps an incompatible sparge input through card replacement until explicit %s",
  async (action) => {
    const batchId = `review-zero-sparge-${action}`;
    const plan = planningReviewFixture(`review-invalid-anchor-${action}`, batchId, 0);
    const mash = 'input[id$="-mash_water_volume"]';
    const sparge = 'input[id$="-sparge_water_volume"]';
    const scaledReply = (revision: number, mash: number, scale: number) => ({
      recipe_revision: revision,
      recipe_scale: scale,
      volumes: { mash, sparge: 0 },
      original: stout.recipe,
      effective: stout.recipe,
    });
    const blocked = () => {
      expect(plan.root().textContent).toContain("This recipe or water input cannot be scaled.");
      expect(plan.input(mash)?.value).toBe("11,500");
      expect(plan.input(sparge)?.value).toBe("1,25");
      expect(plan.button("Retry")).toBeUndefined();
      expect(plan.confirm().disabled).toBe(true);
      expect(plan.previews).toHaveLength(2);
      plan.confirm().click();
      expect(plan.writes()).toHaveLength(0);
    };
    await plan.open();
    await vi.waitFor(() => expect(plan.confirm()?.disabled).toBe(false));
    plan.scaling(true);
    await vi.waitFor(() => expect(plan.previews).toHaveLength(1));
    plan.previews[0].resolve(scaledReply(1, 23, 1));
    await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
    plan.enter(mash, "11,500");
    await vi.waitFor(() => expect(plan.previews).toHaveLength(2));
    plan.previews[1].resolve(scaledReply(1, 11.5, 0.5));
    await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));

    plan.enter(sparge, "1,25");
    await vi.waitFor(blocked);
    plan.state.revision = 2;
    plan.state.batchRevision = 11;
    plan.replace();
    await vi.waitFor(blocked);
    plan.enter('input[id$="-sparge_water_reserve_volume"]', "2,125470");
    await vi.waitFor(blocked);
    if (action === "restore") plan.button("Restore original water volumes")!.click();
    else plan.enter(sparge, "0");
    await vi.waitFor(() => expect(plan.previews).toHaveLength(3));
    expect(plan.requests("brewery/batches/preview_scaling").at(-1)).toMatchObject({
      batch_id: batchId,
      expected_revision: 11,
      anchor: action === "restore" ? "restore" : "mash",
      volume: 11.5,
    });
    expect(plan.writes()).toHaveLength(0);
    const restored = action === "restore";
    plan.previews[2].resolve(scaledReply(2, restored ? 23 : 11.5, restored ? 1 : 0.5));
    await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
    expect(plan.input(mash).value).toBe(restored ? "23" : "11,500");
    expect(plan.input(sparge).value).toBe("0");
    plan.confirm().click();
    expect(plan.writes()).toEqual([
      expect.objectContaining({
        type: "brewery/batches/set_water_volumes",
        expected_revision: 11,
        expected_recipe_revision: 2,
        mash_water_volume: restored ? 23 : 11.5,
        sparge_water_volume: 0,
        sparge_water_reserve_volume: 2.12547,
      }),
    ]);
  },
);

it.each(
  [undefined, "review-water"].flatMap((batchId) =>
    [false, true].flatMap((restore) =>
      [false, true].map((refused) => ({
        batchId,
        restore,
        refused,
        scenario: `${batchId ? "water edit" : "creation"}, ${restore ? "original volumes" : "manual preview"}, ${refused ? "refused" : "pending"}`,
      })),
    ),
  ),
)(
  "restores the preview requirement for $scenario",
  async ({ batchId, restore, refused, scenario }) => {
    const plan = planningReviewFixture(scenario, batchId);
    const reply = (revision: number, withVolumes: boolean) => ({
      recipe_revision: revision,
      recipe_scale: 1,
      ...(withVolumes ? { volumes: { mash: 23, sparge: 15 } } : {}),
      original: stout.recipe,
      effective: stout.recipe,
    });
    const restoreLabel = "Restore original water volumes";
    const error = "This recipe or water input cannot be scaled.";
    await plan.open();
    await vi.waitFor(() => expect(plan.confirm()?.disabled).toBe(false));
    const reserve = 'input[id$="-sparge_water_reserve_volume"]';
    const sparge = 'input[id$="-sparge_water_volume"]';
    plan.enter(reserve, "2,125470");
    if (restore) {
      plan.button(restoreLabel)!.click();
    } else {
      plan.scaling(true);
      await vi.waitFor(() => expect(plan.previews).toHaveLength(1));
      plan.previews[0].resolve(reply(1, true));
      await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
      plan.enter(sparge, "15,000");
      plan.scaling(false);
    }
    const oldCount = restore ? 1 : 2;
    await vi.waitFor(() => expect(plan.previews).toHaveLength(oldCount));
    if (refused) {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      plan.previews.at(-1)!.reject(new Error("refused"));
      await vi.waitFor(() => expect(plan.root().textContent).toContain(error));
    }
    plan.state.revision = 2;
    plan.state.batchRevision = 11;
    plan.replace();
    await vi.waitFor(() => expect(plan.confirm()?.disabled).toBe(true));
    if (refused) {
      await vi.waitFor(() => expect(plan.root().textContent).toContain(error));
      expect(plan.previews).toHaveLength(oldCount);
      plan.reconnect();
      await vi.waitFor(() =>
        expect(
          plan.requests(batchId ? "brewery/batches/get" : "brewery/batches/create_form"),
        ).toHaveLength(3),
      );
      expect(plan.previews).toHaveLength(oldCount);
      plan.button(restore ? restoreLabel : "Retry")!.click();
    }
    await vi.waitFor(() => expect(plan.previews).toHaveLength(oldCount + 1));
    expect(plan.requests("brewery/batches/preview_scaling").at(-1)).toMatchObject({
      enabled: false,
      anchor: restore ? "restore" : "manual",
      expected_recipe_revision: 2,
      ...(batchId ? { batch_id: batchId, expected_revision: 11 } : {}),
    });
    expect(plan.confirm().disabled).toBe(true);
    expect(plan.writes()).toHaveLength(0);
    plan.previews.at(-1)!.resolve(reply(2, restore));
    await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
    expect(plan.input(reserve).value).toBe("2,125470");
    if (!restore) expect(plan.input(sparge).value).toBe("15,000");
    expect(plan.writes()).toHaveLength(0);
    plan.confirm().click();
    expect(plan.writes()).toEqual([
      expect.objectContaining({
        expected_recipe_revision: 2,
        sparge_water_reserve_volume: 2.12547,
        ...(batchId ? { batch_id: batchId, expected_revision: 11 } : {}),
      }),
    ]);
  },
);

it("returns to the recipe after discarding a malformed nested draft and can open a fresh plan", async () => {
  const user = "review-corrupt";
  const plan = planningReviewFixture(user);
  await plan.open();
  await vi.waitFor(() => expect(plan.confirm()?.disabled).toBe(false));
  const key = Object.keys(sessionStorage).find(
    (key) => key.startsWith("ha-brewery/planning:") && key.includes(user),
  )!;
  expect(key).toBeTruthy();
  plan.replace(() => sessionStorage.setItem(key, JSON.stringify({ grain: { conditioning: 2 } })));
  await vi.waitFor(() => expect(plan.button("Plan a batch")).toBeTruthy());
  expect(plan.confirm()).toBeNull();
  plan.button("Plan a batch")!.click();
  await vi.waitFor(() => expect(plan.confirm()?.disabled).toBe(false));
});

it.each(["panel", "masonry"])(
  "retains the catalog across live and disconnected reattachment in %s",
  async (layout) => {
    const latest = Promise.withResolvers<ReturnType<typeof recipeEntry>[]>();
    const subscriptions: ((event: { catalogs: string[] }) => void)[] = [];
    const close = vi.fn(async () => {});
    const socket = Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: vi.fn(async (receive: (typeof subscriptions)[number]) => {
        subscriptions.push(receive);
        return close;
      }),
    });
    const recipes = vi
      .fn()
      .mockResolvedValueOnce([recipeEntry(stout)])
      .mockResolvedValueOnce([recipeEntry(stout)])
      .mockReturnValueOnce(latest.promise);
    const callWS = vi.fn(({ type }: { type: string }) =>
      type === "brewery/recipes/list" ? recipes() : Promise.resolve([]),
    );
    const card = document.createElement("brewery-card") as CardElement;
    card.layout = layout;
    card.preview = false;
    card.setConfig({ navigation_history: false });
    card.hass = {
      language: "en",
      user: { id: `retention-${layout}`, is_admin: false },
      callWS: callWS as HomeAssistant["callWS"],
      connection: socket as HomeAssistant["connection"],
    };
    document.body.append(card);
    const root = card.shadowRoot!;
    const row = () => root.querySelector(".recipe-row");
    await vi.waitFor(() => expect(row()).toBeTruthy());
    const original = row();

    card.remove();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    subscriptions[0]({ catalogs: ["recipes"] });
    expect(recipes).toHaveBeenCalledOnce();
    document.body.append(card);
    await vi.waitFor(() => expect(recipes).toHaveBeenCalledTimes(2));
    expect(row()).toBe(original);

    card.remove();
    socket.connected = false;
    socket.dispatchEvent(new Event("disconnected"));
    document.body.append(card);
    await nextTick();
    expect(recipes).toHaveBeenCalledTimes(2);
    expect(row()).toBe(original);
    socket.connected = true;
    socket.dispatchEvent(new Event("ready"));
    socket.dispatchEvent(new Event("ready"));
    await vi.waitFor(() => expect(recipes).toHaveBeenCalledTimes(3));
    expect(row()).toBe(original);
    expect(root.querySelector(".initial")).toBeNull();
    subscriptions[1]({ catalogs: ["recipes"] });
    latest.resolve([recipeEntry(stout)]);
    await nextTick();
    expect(row()).toBe(original);
    expect(socket.subscribeMessage).toHaveBeenCalledTimes(3);
  },
);

it.each(["timeout", "frozen clock", "cancelled timeout"])(
  "uses the detach deadline safely with a %s",
  async (scenario) => {
    const call = vi.fn(async ({ type }: { type: string }) =>
      type === "brewery/recipes/list" ? [recipeEntry(stout)] : [],
    );
    const card = mountCatalog(call as HomeAssistant["callWS"]);
    // Only the catalog recipe rows are needed for the lifecycle assertion.
    const root = card.shadowRoot!;
    await vi.waitFor(() => expect(root.querySelector(".recipe-row")).toBeTruthy());
    const original = root.querySelector(".recipe-row");
    const now = Date.now();
    const timeout = vi.spyOn(window, "setTimeout");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    onTestFinished(() => {
      clock.mockRestore();
      timeout.mockRestore();
    });
    card.remove();
    const expire = timeout.mock.calls.find(([, delay]) => delay === 300_000)?.[0] as () => void;
    expect(expire).toBeTypeOf("function");
    if (scenario !== "cancelled timeout") clock.mockReturnValue(now + 300_000);
    if (scenario === "timeout") {
      expire();
      expect(root.querySelector("section")).toBeNull();
      expire();
    }
    document.body.append(card);
    await vi.waitFor(() => expect(root.querySelector(".recipe-row")).toBeTruthy());
    if (scenario === "cancelled timeout") {
      clock.mockReturnValue(now + 300_000);
      expire();
      expect(root.querySelector(".recipe-row")).toBe(original);
    } else {
      expect(root.querySelector(".recipe-row")).not.toBe(original);
    }
  },
);

it.each(["user", "rights", "view", "config", "another owner"])(
  "discards the retained application after a change of %s",
  async (change) => {
    const locationBefore = location.href;
    const historyBefore = history.state;
    const client = {
      language: "en",
      user: { id: `retained-${change}`, is_admin: true },
      callWS: vi.fn(async ({ type }: { type: string }) => {
        if (type === "brewery/recipes/list") return [recipeEntry(stout)];
        if (type === "brewery/recipes/get") return stout;
        return [];
      }) as HomeAssistant["callWS"],
    };
    const create = () => {
      const element = document.createElement("brewery-card") as CardElement;
      element.layout = "panel";
      element.preview = false;
      element.setConfig({ navigation_history: false });
      element.hass = client;
      document.body.append(element);
      return element;
    };
    onTestFinished(() => history.replaceState(historyBefore, "", locationBefore));
    const card = create();
    const root = card.shadowRoot!;
    const row = () => root.querySelector<HTMLButtonElement>(".recipe-row");
    await vi.waitFor(() => expect(row()).toBeTruthy());
    row()!.click();
    await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Dry stout"));
    const original = root.querySelector(".card");
    card.remove();

    let competing: CardElement | undefined;
    if (change === "user" || change === "rights") {
      card.hass = {
        ...client,
        user: { id: change === "user" ? "another-user" : client.user.id, is_admin: false },
      };
    } else if (change === "view") {
      history.replaceState(null, "", "/different-view");
    } else if (change === "config") {
      card.setConfig({ navigation_history: false, navigation_session_key: "different-card" });
    } else {
      competing = create();
      await vi.waitFor(() =>
        expect(competing!.shadowRoot!.querySelector("h2")?.textContent).toBe("Dry stout"),
      );
    }

    document.body.append(card);
    await vi.waitFor(() => expect(root.querySelector(".card")).not.toBe(original));
    if (change === "another owner") {
      expect(competing!.shadowRoot!.querySelector("h2")?.textContent).toBe("Dry stout");
      await vi.waitFor(() => expect(row()).toBeTruthy());
    }
  },
);

it.each([
  "reattach",
  "expiry before ACK",
  "expiry after ACK",
  "replacement before ACK",
  "replacement after ACK",
  "competing edit",
])("clears only the submitted volume draft on successful ACK across %s", async (scenario) => {
  const submitted = Promise.withResolvers<null>();
  const user = `volume-ack-${scenario}`;
  const plan = planningReviewFixture(user, "saved-batch", 15, undefined, () => submitted.promise);
  const mash = 'input[id$="-mash_water_volume"]';
  const storedDraftKey = () =>
    Object.keys(sessionStorage).find(
      (key) => key.startsWith("ha-brewery/planning:") && key.includes(user),
    );
  await plan.open();
  await vi.waitFor(() => expect(plan.input(mash)).toBeTruthy());
  plan.enter(mash, "24");
  await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
  const key = storedDraftKey()!;
  expect(sessionStorage.getItem(key)).toContain("24");
  plan.confirm().click();
  await vi.waitFor(() => expect(plan.writes()).toHaveLength(1));

  const card = plan.card();
  const timers = vi.spyOn(window, "setTimeout");
  onTestFinished(() => timers.mockRestore());
  card.remove();
  const expire = timers.mock.calls.find(([, delay]) => delay === 300_000)?.[0] as () => void;
  expect(expire).toBeTypeOf("function");
  if (scenario === "expiry before ACK") {
    expire();
    expect(card.shadowRoot!.querySelector("section")).toBeNull();
  }
  if (scenario === "replacement before ACK" || scenario === "competing edit") {
    plan.replace();
    await vi.waitFor(() => expect(plan.input(mash)?.value).toBe("24"));
    if (scenario === "competing edit") {
      const old = sessionStorage.getItem(key);
      plan.enter(mash, "25");
      await nextTick();
      plan.enter(mash, "24");
      await vi.waitFor(() => {
        expect(sessionStorage.getItem(key)).not.toBe(old);
        expect(JSON.parse(sessionStorage.getItem(key)!).form.numbers.mash_water_volume).toBe("24");
      });
    }
  }

  const beforeAck = sessionStorage.getItem(key);
  submitted.resolve(null);
  await vi.waitFor(() =>
    expect(sessionStorage.getItem(key)).toBe(scenario === "competing edit" ? beforeAck : null),
  );
  if (scenario === "replacement before ACK") {
    plan.input(mash).dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await nextTick();
    expect(sessionStorage.getItem(key)).toBeNull();
  }
  if (scenario === "reattach") {
    document.body.append(card);
    await vi.waitFor(() => expect(plan.button("Add water preparation")).toBeTruthy());
    expect(plan.input(mash)).toBeNull();
  }
  if (scenario === "expiry after ACK") {
    expire();
    expect(card.shadowRoot!.querySelector("section")).toBeNull();
  }
  plan.replace();
  await vi.waitFor(() => expect(plan.root().getElementById("batch-tab-technology")).toBeTruthy());
  if (scenario === "competing edit") {
    await vi.waitFor(() => expect(plan.input(mash)?.value).toBe("24"));
  } else {
    await vi.waitFor(() => expect(plan.button("Add water preparation")).toBeTruthy());
    expect(plan.input(mash)).toBeNull();
  }
  expect(plan.writes()).toHaveLength(1);
});

it.each(["success", "error", "localized error", "reconnect"] as const)(
  "keeps the fresh recipe after a stale deletion verification %s",
  async (late) => {
    const dialog = manageDeleteDialog(onTestFinished);
    const first = Promise.withResolvers<typeof stout>();
    const second = Promise.withResolvers<typeof stout>();
    const translation = Promise.withResolvers<() => string>();
    const finalDelete = Promise.withResolvers<null>();
    const translations = vi.fn(() => translation.promise);
    const reads = vi
      .fn()
      .mockResolvedValueOnce(stout)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const writes = vi
      .fn()
      .mockRejectedValueOnce({ code: "revision_conflict" })
      .mockReturnValueOnce(finalDelete.promise);
    const socket = Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: async () => async () => {},
    });
    const callWS = vi.fn(async (request: { type: string }) => {
      switch (request.type) {
        case "brewery/recipes/list":
          return [recipeEntry(stout)];
        case "brewery/batches/list":
          return [];
        case "brewery/recipes/get":
          return reads();
        case "brewery/recipes/delete":
          return writes(request);
        default:
          throw new Error(request.type);
      }
    });
    const card = mountCatalog(callWS as HomeAssistant["callWS"], true, translations);
    card.hass = {
      language: "en",
      user: { is_admin: true },
      callWS: callWS as HomeAssistant["callWS"],
      connection: socket,
      loadBackendTranslation: translations,
    };
    const root = card.shadowRoot!;
    const trigger = () => root.querySelector<HTMLElement & { disabled: boolean }>("ha-icon-button");
    const confirm = async () => {
      await vi.waitFor(() => expect(trigger()?.disabled).toBe(false));
      trigger()!.click();
      await vi.waitFor(() =>
        expect(dialog()?.shadowRoot?.querySelector("[variant=danger]")).toBeTruthy(),
      );
      return dialog()!.shadowRoot!.querySelector<HTMLElement>("[variant=danger]")!;
    };
    await vi.waitFor(() => expect(root.querySelector(".recipe-row")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipe-row")!.click();
    (await confirm()).click();
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));

    const failure = {
      code: "catalog_unavailable",
      translation_domain: "brewery",
      translation_key: "catalog_unavailable",
    };
    if (late === "localized error") {
      first.reject(failure);
      await vi.waitFor(() => expect(translations).toHaveBeenCalledOnce());
    }
    if (late === "reconnect") {
      socket.connected = false;
      socket.dispatchEvent(new Event("disconnected"));
      socket.connected = true;
      socket.dispatchEvent(new Event("ready"));
      socket.dispatchEvent(new Event("ready"));
    } else {
      card.remove();
      await nextTick();
      document.body.append(card);
    }
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(3));
    const updated = {
      revision: 2,
      recipe: { ...stout.recipe, beerjson: { ...stout.recipe.beerjson, name: "Fresh stout" } },
    };
    second.resolve(updated);
    await vi.waitFor(() => {
      expect(root.querySelector("h2")?.textContent).toBe("Fresh stout");
      expect(trigger()?.disabled).toBe(false);
    });
    if (late === "error") first.reject(failure);
    else if (late === "localized error") translation.resolve(() => "Stale localized error");
    else first.resolve(stout);

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(root.querySelector("h2")?.textContent).toBe("Fresh stout");
    expect(root.textContent).not.toContain("Stale localized error");
    expect(root.textContent).not.toContain("Could not complete the request");
    if (late === "error") expect(translations).not.toHaveBeenCalled();
    expect(writes).toHaveBeenCalledOnce();
    const next = await confirm();
    expect(writes).toHaveBeenCalledOnce();
    next.click();
    expect(writes).toHaveBeenLastCalledWith({
      type: "brewery/recipes/delete",
      recipe_id: "stout",
      expected_revision: 2,
    });
    finalDelete.resolve(null);
    await vi.waitFor(() => expect(root.querySelector(".recipe-row")).toBeTruthy());
  },
);
