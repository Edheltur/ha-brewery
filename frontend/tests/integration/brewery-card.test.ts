// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import Card from "../../app/brewery-card.vue";
import { createCardNavigation } from "../../app/navigation/card-navigation";
import { sessionKey } from "../../app/navigation/navigation-session";
import "../../brewery-card";
import { stylesheetUrl } from "../../app/stylesheet-url";
import { registerStubHaTabs } from "../fixtures/ha-tabs";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type {
  ActiveBrewEntry,
  ActiveBrewEvent,
  BrewState,
} from "../../websocket/models.jsonschema";

import BrewJournal from "../../features/brew/brew-journal.vue";
import { provideRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import type { BrewReport } from "../../features/report/use-brew-report";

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

let renderNativeTransitionButton = false;

class HaButton extends HTMLElement {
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

class HaCheckbox extends HTMLElement {
  checked = false;
  value = "";
  disabled = false;

  override click() {
    if (this.disabled) return;
    this.checked = !this.checked;
    this.dispatchEvent(new Event("change", { bubbles: true }));
  }
}

beforeAll(() => {
  vi.stubGlobal("fetch", fetchStylesheet);
  customElements.define("ha-button", HaButton);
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
  vi.doMock("../../../custom_components/brewery/data/locales/en.json", async (importOriginal) => {
    started();
    await catalog.promise;
    return importOriginal();
  });
  onTestFinished(() => {
    catalog.resolve();
    vi.doUnmock("../../../custom_components/brewery/data/locales/en.json");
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

function changeSelector(element: HTMLElement, value: string | boolean | string[]) {
  element.dispatchEvent(new CustomEvent("value-changed", { detail: { value } }));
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
    recipe_heading: recipeEntry(stout),
    batch_size: { value: 19, unit: "l" },
    recipe_revision: stout.revision,
    water_targets: {},
  };
}

function detachAndExpire(card: CardElement) {
  const timers = vi.spyOn(window, "setTimeout");
  try {
    card.remove();
    const expire = timers.mock.calls.find(([, delay]) => delay === 300_000)?.[0] as () => void;
    expect(expire).toBeTypeOf("function");
    expire();
  } finally {
    timers.mockRestore();
  }
}

function mountCatalog(
  callWS: HomeAssistant["callWS"],
  admin = false,
  loadBackendTranslation?: HomeAssistant["loadBackendTranslation"],
  connection?: HomeAssistant["connection"],
) {
  const card = document.createElement("brewery-card") as CardElement;
  card.layout = undefined;
  card.preview = false;
  card.hass = {
    language: "en",
    callWS,
    user: { is_admin: admin },
    loadBackendTranslation,
    connection,
  };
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
  const endedAt = "2026-12-19T20:17:42Z";
  const planned_at = endedAt;
  const pinned = { ...stout.recipe, beerjson: { ...stout.recipe.beerjson, name: "Pinned stout" } };
  const brewing = {
    recipe: pinned,
    planned_at,
    started_at: planned_at,
    journal: [
      { type: "transition", to: "cancelled", occurred_at: endedAt },
      { type: "note", occurred_at: "2026-12-19T20:18:00Z", text: "After cancel" },
    ],
  };
  const revision = 2;
  const rejected = Promise.withResolvers<never>();
  const accepted = Promise.withResolvers<unknown>();
  const delayedReport = Promise.withResolvers<never>();
  let reportReads = 0;
  const snapshot = () => ({ batch: { id: "cancelled", brew: structuredClone(brewing) }, revision });
  const read = vi
    .fn()
    .mockImplementationOnce(snapshot)
    .mockReturnValueOnce(rejected.promise)
    .mockReturnValueOnce(accepted.promise)
    .mockImplementation(snapshot);
  let timeZone = "Asia/Yekaterinburg";
  const currentBrew = () =>
    brewSnapshot({
      batch_id: "cancelled",
      revision,
      stage: "cancelled",
      stage_started_at: endedAt,
      started_at: endedAt,
      observed_at: "2026-12-19T21:00:00Z",
      time_zone: timeZone,
      journal: [
        {
          stage: "cancelled",
          entered_at: endedAt,
          duration_seconds: 0,
          entries: [
            {
              entry: {
                id: "note",
                type: "note",
                stage: "cancelled",
                occurred_at: endedAt,
                text: "After cancel",
              },
              form: { schema: [], data: {} },
              can_delete: false,
            },
          ],
        },
      ],
    });
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    async subscribeMessage(receive: (state: BrewState) => void, { type }: { type: string }) {
      if (type === "brewery/brews/subscribe") receive(currentBrew());
      return async () => {};
    },
  });
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    switch (type) {
      case "brewery/recipes/list":
        return [recipeEntry(stout)];
      case "brewery/batches/list":
        return [
          {
            batch_id: "cancelled",
            recipe_id: "stout",
            recipe_name: "Pinned stout",
            planned_at,
            status: "cancelled",
            ended_at: endedAt,
            revision,
          },
        ];
      case "brewery/batches/get":
        return read();
      case "brewery/brews/get":
        return currentBrew();
      case "brewery/brews/report":
        if (++reportReads === 1) return delayedReport.promise;
        return brewReport(revision, { batch_id: "cancelled", stage: "cancelled" });
      default:
        throw new Error(type);
    }
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"]);
  const client: HomeAssistant = {
    language: "en",
    locale: { number_format: "language", time_format: "24" },
    config: { time_zone: timeZone },
    callWS: callWS as HomeAssistant["callWS"],
    connection: connection as HomeAssistant["connection"],
  };
  card.hass = client;
  const root = card.shadowRoot!;
  const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
  await vi.waitFor(() => expect(row()).toBeTruthy());
  row()!.click();
  await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Pinned stout"));
  expect(root.querySelector(".calendar-status")?.textContent).toBe("Cancelled");
  expect(root.querySelector(".batch-calendar time")?.getAttribute("datetime")).toBe(endedAt);
  expect(root.querySelector(".batch-actions > ha-button")).toBeNull();
  expect(
    [...root.querySelectorAll(".batch-actions ha-dropdown-item")].map((item) =>
      item.getAttribute("value"),
    ),
  ).toEqual(["export", "report", "journal"]);
  const calls = callWS.mock.calls.length;
  const ingredients = root.getElementById("batch-tab-ingredients")!;
  ingredients.focus();
  ingredients.click();
  await nextTick();
  await nextTick();
  expect(ingredients.getAttribute("aria-selected")).toBe("true");
  expect(root.getElementById("batch-panel-overview")!.style.display).toBe("none");
  expect(root.querySelector("#batch-panel-ingredients .ingredient-table")?.textContent).toContain(
    "Pale malt",
  );
  expect(callWS.mock.calls).toHaveLength(calls);

  const dates = () => [
    ...root.querySelectorAll<HTMLTimeElement>(".batch-calendar time, .historical-date time"),
  ];
  const assertDates = (day: number, clock: string) => {
    expect(dates()).toHaveLength(3);
    for (const date of dates()) {
      expect(date.dateTime).toBe(endedAt);
      expect(date.textContent).toMatch(new RegExp(`December ${day}|${day} December`));
      expect(date.textContent).toContain(clock);
    }
  };
  assertDates(20, "01:17");
  const calendar = dates()[0];
  const callsBeforeRefresh = callWS.mock.calls.length;
  timeZone = "UTC";
  card.hass = { ...client, config: { time_zone: timeZone } };
  await nextTick();
  assertDates(20, "01:17");
  expect(callWS.mock.calls).toHaveLength(callsBeforeRefresh);
  connection.dispatchEvent(new Event("disconnected"));
  connection.dispatchEvent(new Event("ready"));
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  assertDates(20, "01:17");
  rejected.reject({ code: "planning_unavailable" });
  const retry = await vi.waitFor(() => {
    const button = [...root.querySelectorAll<HTMLElement>("ha-button")].find(
      (button) => button.textContent?.trim() === "Retry",
    );
    expect(button).toBeTruthy();
    return button!;
  });
  assertDates(20, "01:17");
  expect(root.activeElement).toBe(ingredients);
  retry.tabIndex = 0;
  retry.focus();
  expect(root.activeElement).toBe(retry);
  retry.click();
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  assertDates(20, "01:17");
  accepted.resolve(snapshot());
  await vi.waitFor(() => assertDates(19, "20:17"));
  expect(dates()[0]).toBe(calendar);
  expect(ingredients.getAttribute("aria-selected")).toBe("true");
  expect(root.activeElement).toBe(ingredients);
  expect(callWS.mock.calls.slice(callsBeforeRefresh).map(([{ type }]) => type)).toEqual([
    "brewery/batches/get",
    "brewery/batches/get",
  ]);

  root.getElementById("batch-tab-overview")!.click();
  await nextTick();
  selectMenuItem(root.querySelector<HTMLElement>('ha-dropdown-item[value="report"]')!);
  const spinner = () => root.querySelector(".batch-actions ha-icon-button ha-spinner");
  expect(spinner()).toBeNull();
  await vi.waitFor(() => expect(spinner()).toBeTruthy());
  delayedReport.reject(new Error("Report unavailable"));
  await vi.waitFor(() => expect(root.querySelector("ha-alert ha-button")).toBeTruthy());
  expect(spinner()).toBeNull();
  root.querySelector<HTMLElement>("ha-alert ha-button")!.click();
  await vi.waitFor(() => {
    expect(reportReads).toBe(2);
    expect(spinner()).toBeNull();
    expect(root.querySelector(".report .batch-calendar time")?.textContent).toContain("20:17");
    expect(root.querySelector(".report .batch-calendar time")?.getAttribute("datetime")).toBe(
      endedAt,
    );
    expect(root.querySelector(`.report-chronology time[datetime="${endedAt}"]`)?.textContent).toBe(
      "20:17",
    );
  });
  const back = () =>
    [...root.querySelectorAll<HTMLElement>("ha-button")].find((button) =>
      button.querySelector('ha-icon[icon="mdi:arrow-left"]'),
    )!;
  back().click();
  await vi.waitFor(() => expect(root.querySelector("#batch-tab-overview")).toBeTruthy());
  back().click();
  await vi.waitFor(() => {
    expect(row()?.querySelector("time")?.textContent).toContain("20:17");
    expect(row()?.querySelector("time")?.dateTime).toBe(endedAt);
  });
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
  const slowBatch = Promise.withResolvers<void>();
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
        await slowBatch.promise;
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
  expect([...rows()].map((row) => row.querySelector(".calendar-name")?.textContent)).toEqual([
    "Dry stout",
    "Dry stout",
  ]);
  expect(rows()[0].textContent).toContain("Planned");
  expect(rows()[1].textContent).toContain("Mashing");
  expect(rows()[0].querySelector("time")?.dateTime).toBe(planned.planned_at);
  rows()[1].click();
  expect(root.querySelector("ha-spinner")).toBeNull();
  await vi.waitFor(() => expect(rows()[1].querySelector('ha-spinner[slot="end"]')).toBeTruthy());
  expect(root.querySelectorAll("ha-spinner")).toHaveLength(1);
  expect(rows()[0].querySelector("ha-spinner")).toBeNull();
  slowBatch.resolve();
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

  await vi.waitFor(() => expect(root.textContent).toContain("Could not load the batch catalog"));
  expect(root.querySelector(".recipes")).toBeTruthy();
  expect(root.textContent).not.toContain("No batches");
  root.querySelector<HTMLElement>("ha-alert + ha-button")!.click();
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
  const recipeRetry = recipeSection.querySelector<HTMLElement>("ha-alert + ha-button")!;
  const batchRetry = batchSection.querySelector<HTMLElement>("ha-alert + ha-button")!;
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
  await vi.waitFor(() => expect(root.activeElement).toBe(root.querySelector("h2[tabindex]")));
  expect(root.querySelector("section[aria-label=Recipes] ha-button")?.textContent).toContain(
    "Retry",
  );
  expect(programs).toHaveBeenCalledTimes(3);
});

it.each([
  ["full", false],
  ["empty", false],
  ["full", true],
  ["empty", true],
] as const)(
  "restores focus after shared Retry in a %s catalog (focus moved: %s)",
  async (catalog, moved) => {
    const recipes = Promise.withResolvers<unknown[]>();
    const subscribeMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error("subscription refused"))
      .mockResolvedValue(async () => {});
    const connection = Object.assign(new EventTarget(), { connected: true, subscribeMessage });
    const callWS = vi.fn(({ type }: { type: string }) => {
      if (type === "brewery/recipes/list") return recipes.promise;
      if (type === "brewery/recipes/get") return Promise.resolve(stout);
      return Promise.resolve([]);
    });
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
    expect(root.activeElement).toBe(retry);
    retry.click();
    const outside = document.createElement("button");
    document.body.append(outside);
    try {
      if (moved) outside.focus();
      recipes.resolve(catalog === "full" ? [recipeEntry(stout)] : []);
      const heading = await vi.waitFor(() => {
        expect(retry.isConnected).toBe(false);
        const region = root.querySelector('[role="region"][aria-label="Catalog"]')!;
        expect(region.querySelector(".heading")).toBeNull();
        const target = region.querySelector("h2")!;
        expect(target.textContent?.trim()).toBe(catalog === "full" ? "Recipes" : "No recipes");
        return target;
      });
      if (moved) expect(document.activeElement).toBe(outside);
      else expect(root.activeElement).toBe(heading);
      if (catalog === "full") {
        root.querySelector<HTMLElement>(".recipe-row")!.click();
        const back = await vi.waitFor(() => {
          const button = root.querySelector("ha-button")!;
          expect(button.textContent).toContain("Catalog");
          return button;
        });
        back.click();
        await vi.waitFor(() => expect(root.querySelector(".recipe-row")).toBeTruthy());
      }
    } finally {
      outside.remove();
    }
  },
);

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
    await vi.waitFor(() => expect(root.activeElement).toBe(root.querySelector("h2[tabindex]")));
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
    const rows = () => [...root.querySelectorAll<HTMLElement>(".recipes ha-list-item-button")];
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
      expect(rows().map((row) => row.querySelector("[slot=headline]")?.textContent)).toEqual([
        ...remaining,
      ]),
    );
    if (next === "outside") {
      expect(document.activeElement).toBe(outside);
      outside.remove();
      return;
    }
    expect(root.activeElement).toBe(
      next
        ? rows().find((row) => row.querySelector("[slot=headline]")?.textContent === next)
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
  const endedAt = "2026-12-19T20:17:42Z";
  const entries = [
    planned,
    ...labels.map(([stage]) => ({
      ...planned,
      batch_id: stage,
      status: ["completed", "cancelled"].includes(stage) ? stage : "active",
      stage,
      started_at: startedAt,
      ...(["completed", "cancelled"].includes(stage) ? { ended_at: endedAt } : {}),
    })),
  ];
  const callWS = vi.fn(async ({ type }: { type: string }) =>
    type === "brewery/batches/list" ? entries : [],
  ) as HomeAssistant["callWS"];
  const card = document.createElement("brewery-card") as CardElement;
  const catalogListeners: ((event: { catalogs: ["batches"] }) => void)[] = [];
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async (receive: (event: { catalogs: ["batches"] }) => void) => {
      catalogListeners.push(receive);
      return async () => {};
    },
  }) as HomeAssistant["connection"];
  const rows = () => [...card.shadowRoot!.querySelectorAll(".batches .batch-calendar")];
  const zone = {
    config: { time_zone: "Asia/Yekaterinburg" },
    locale: { number_format: "language", time_format: "24" as const },
  };
  card.hass = { ...zone, language: "en", callWS, connection };
  document.body.append(card);
  for (const [language, index, plannedLabel] of [
    ["en", 1, "Planned"],
    ["ru", 2, "Запланирована"],
  ] as const) {
    card.hass = { ...zone, language, callWS, connection };
    await vi.waitFor(() =>
      expect(rows().map((row) => row.querySelector(".calendar-status")?.textContent)).toEqual([
        plannedLabel,
        ...labels.map((label) => label[index]),
      ]),
    );
    expect(rows().map((row) => row.querySelector("time")?.dateTime)).toEqual([
      planned.planned_at,
      ...labels.map(([stage]) =>
        ["completed", "cancelled"].includes(stage) ? endedAt : startedAt,
      ),
    ]);
    expect(rows()[0].querySelector("time")?.textContent).toContain("15:00");
    expect(rows()[1].querySelector("time")?.textContent).toContain("15:30");
  }
  const terminal = () => rows().at(-1)?.querySelector("time");
  expect(terminal()?.textContent).toMatch(/20 декабря.*01:17/);
  card.hass = { ...zone, config: { time_zone: "UTC" }, language: "ru", callWS, connection };
  expect(terminal()?.dateTime).toBe(endedAt);
  catalogListeners[0]({ catalogs: ["batches"] });
  await vi.waitFor(() => expect(terminal()?.textContent).toMatch(/19 декабря.*20:17/));
  expect(terminal()?.dateTime).toBe(endedAt);
  expect(callWS).toHaveBeenCalledTimes(3);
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
  await vi.waitFor(() => expect(root.textContent).toContain("Could not load the batch catalog"));
  expect(row()).toBe(focused);
  expect(root.activeElement).toBe(focused);

  button().click();
  await vi.waitFor(() => expect(row()?.textContent).toContain("Renamed"));
  expect(row()).toBe(focused);
  expect(root.activeElement).toBe(focused);
  expect(root.textContent).not.toContain("Could not load the batch catalog");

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
  root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click();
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

it.each(["panel", "masonry"])(
  "shows confirmed empty lists and keeps focus through a live composition change in %s",
  async (layout) => {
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
    card.layout = layout;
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
    expect(root.querySelector('[role="region"][aria-label="Catalog"] .heading h2')).toBeNull();
    expect(root.querySelector('[role="region"][aria-label="Catalog"]')).toBeTruthy();
    expect(Boolean(root.querySelector(".center-content"))).toBe(layout === "panel");
    expect(root.querySelectorAll(".catalog-import-action")).toHaveLength(1);
    action().tabIndex = 0;
    action().focus();
    publish({ catalogs: ["recipes"] });
    await vi.waitFor(() => expect(root.querySelector(".recipe-row")).toBeTruthy());
    expect(root.querySelectorAll(".catalog-import-action")).toHaveLength(1);
    expect(action().textContent?.trim()).toBe("Import");
    expect(root.querySelector(".center-content")).toBeNull();
    expect(root.activeElement).toBe(action());
    expect(recipes).toHaveBeenCalledTimes(2);
    expect(batches).toHaveBeenCalledOnce();
    card.hass = {
      language: "en",
      callWS: callWS as HomeAssistant["callWS"],
      connection: connection as HomeAssistant["connection"],
      user: undefined,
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

    const row = root.querySelector<HTMLElement>(".batches ha-list-item-button")!;
    row.tabIndex = 0;
    row.focus();
    batches.mockResolvedValueOnce([]);
    publish({ catalogs: ["batches"] });
    await vi.waitFor(() => {
      expect(root.querySelector(".batches")).toBeNull();
      expect(root.activeElement).toBe(root.querySelector(".catalog-empty .empty-heading"));
    });
    expect(root.querySelector('[role="region"][aria-label="Catalog"] .heading h2')).toBeNull();
    expect(root.querySelector('[role="region"][aria-label="Catalog"]')).toBeTruthy();
    expect(Boolean(root.querySelector(".center-content"))).toBe(layout === "panel");
  },
);

it.each([
  ["brewery-card", "panel", false],
  ["brewery-current-brew-card", "panel", false],
  ["brewery-card", "masonry", false],
  ["brewery-card", "panel", true],
] as const)(
  "keeps %s geometry mode through loading, Retry and reconnect (%s, preview: %s)",
  async (type, layout, preview) => {
    const first = Promise.withResolvers<never>();
    const currentBrew = type === "brewery-current-brew-card";
    let publish: ((event: ActiveBrewEvent) => void) | undefined;
    const subscribeMessage = vi
      .fn(async (callback: (event: ActiveBrewEvent) => void) => {
        publish = callback;
        return async () => {};
      })
      .mockReturnValueOnce(first.promise);
    const connection = Object.assign(new EventTarget(), { connected: true, subscribeMessage });
    const card = document.createElement(type) as CardElement;
    card.layout = layout;
    card.preview = preview;
    card.setConfig({});
    card.hass = {
      language: "en",
      callWS: vi.fn().mockResolvedValue([]),
      connection: connection as HomeAssistant["connection"],
      user: { is_admin: true },
    };
    document.body.append(card);
    const root = card.shadowRoot!;
    const screen = () => root.querySelector("ha-card.card")!;
    const panel = layout === "panel" && !preview;
    const expectLayout = () => expect(Boolean(screen().closest(".panel"))).toBe(panel);
    const empty = () => root.querySelector(".empty-heading");

    await vi.waitFor(() => {
      expect(subscribeMessage).toHaveBeenCalledOnce();
      expect(screen().classList.contains("initial")).toBe(true);
    });
    expectLayout();
    expect(empty()).toBeNull();

    expect(screen().querySelector(".loading")).toBeNull();
    first.reject(new Error("Subscription refused"));
    const retry = await vi.waitFor(() => {
      const button = [...root.querySelectorAll("ha-button")].find((item) =>
        item.textContent?.includes("Retry"),
      );
      expect(button).toBeTruthy();
      return button!;
    });
    expectLayout();
    expect(empty()).toBeNull();
    retry.click();
    await vi.waitFor(() => expect(subscribeMessage).toHaveBeenCalledTimes(2));
    if (currentBrew) publish?.({ brews: [] });
    await vi.waitFor(() => expect(empty(), screen().textContent ?? "").toBeTruthy());
    expectLayout();

    connection.connected = false;
    connection.dispatchEvent(new Event("disconnected"));
    connection.connected = true;
    connection.dispatchEvent(new Event("ready"));
    await vi.waitFor(() => expect(subscribeMessage).toHaveBeenCalledTimes(3));
    if (currentBrew) publish?.({ brews: [] });
    await vi.waitFor(() => expect(empty(), screen().textContent ?? "").toBeTruthy());
    expectLayout();
  },
);

async function openImport(root: ShadowRoot) {
  await vi.waitFor(() => expect(root.querySelector(".catalog-import-action")).toBeTruthy());
  root.querySelector<HTMLElement>(".catalog-import-action")?.click();
  await nextTick();
  return root.querySelector<HTMLInputElement>('input[type="file"]')!;
}

it("restores import focus to the heading if the user becomes unavailable during button rendering", async ({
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
  card.hass = { language: "en", callWS, user: undefined };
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
    expect(row()).toBeTruthy();
    if (scenario !== "missing") {
      fresh.resolve(batch);
      await vi.waitFor(() => {
        expect(root.querySelector("h2")?.textContent).toBe("Fresh plan");
        expect(root.querySelector(".batch-calendar time")?.getAttribute("datetime")).toBe(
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
  root.querySelector<HTMLElement>(".recipes ha-list-item-button")?.click();
  await vi.waitFor(() => expect(root.textContent).toContain("3.8 kg"));
  expect(
    callWS.mock.calls.filter(([message]) => message.type === "brewery/recipes/get"),
  ).toHaveLength(2);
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

it("shows the catalog to a non-admin with brewing actions and without whole-recipe deletion", async () => {
  const callWS = vi.fn(async ({ type }: { type: string }) =>
    type === "brewery/recipes/get"
      ? stout
      : type === "brewery/batches/list"
        ? []
        : [recipeEntry(stout)],
  );
  const card = mountCatalog(callWS as HomeAssistant["callWS"]);
  const root = card.shadowRoot!;
  await vi.waitFor(() =>
    expect(root.querySelector(".recipes")?.textContent).toContain("Dry stout"),
  );
  const empty = root.querySelector(".empty-state")!;
  expect(empty.querySelector("p")).toBeTruthy();
  expect(root.querySelector(".catalog-import-action")).toBeTruthy();
  expect(root.querySelectorAll("ha-card")).toHaveLength(1);
  const client = { language: "en", callWS: callWS as HomeAssistant["callWS"] };
  card.hass = { ...client, user: { is_admin: true } };
  await vi.waitFor(() => expect(empty.querySelector("p")).toBeTruthy());
  expect(root.querySelector(".catalog-import-action")).toBeTruthy();
  card.hass = { ...client, user: { is_admin: false } };
  await vi.waitFor(() => expect(empty.querySelector("p")).toBeTruthy());
  root.querySelector<HTMLElement>(".recipe-row")!.click();
  await vi.waitFor(() => expect(root.querySelector("ha-dropdown-item[value=export]")).toBeTruthy());
  expect(
    [...root.querySelectorAll("ha-dropdown-item")].map((item) => item.getAttribute("value")),
  ).toEqual(["reimport", "export"]);
  expect(root.querySelector("ha-dropdown hr")).toBeNull();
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

  const recipeButton = () => root.querySelector<HTMLElement>(".recipes ha-list-item-button");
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

it("discards a superseded recipe read while keeping the catalog visible", async () => {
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
    await vi.waitFor(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click();
  };

  await open();
  await nextTick();
  expect(get).toHaveBeenCalledTimes(1);
  expect(root.querySelector("h2")?.textContent).toBe("Recipes");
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

it("auto-imports a single recipe once while keeping another card independently usable", async () => {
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
  expect(callWS.mock.calls.filter(([{ type }]) => type === "brewery/recipes/import")).toEqual([
    [{ type: "brewery/recipes/import", document: "example", position: 0 }],
  ]);
  const secondFile = await openImport(second);
  expect(secondFile.value).toBe("");
  expect(second.textContent).not.toContain("Dry stout");

  submitted.resolve(stout);
  await vi.waitFor(() => expect(first.textContent).toContain("3.8 kg"));
  expect(first.textContent).toContain("Pale malt");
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
              diagnostics: hasRange
                ? [
                    {
                      code: "bjcp",
                      severity: "warning",
                      ranges: [{ metric: "color", min: 3, max: 6, value: 10, unit: "SRM" }],
                    },
                  ]
                : [],
            },
    );
    const card = mountCatalog(callWS as HomeAssistant["callWS"]);
    const root = card.shadowRoot!;
    await vi.waitFor(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipes ha-list-item-button")?.click();
    await vi.waitFor(() => expect(root.textContent).toContain("10 SRM"));

    if (hasRange) {
      expect(root.textContent).toContain("1.040 SG");
    }
    expect(root.textContent?.includes("3–6 SRM")).toBe(hasRange);
    expect(root.textContent?.match(/BJCP 18A/g) ?? []).toHaveLength(scenario === "missing" ? 0 : 1);
    expect(root.querySelector(".targets .outside")).toBeNull();
    expect(Boolean(root.querySelector('[data-code="bjcp"]'))).toBe(hasRange);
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
    const button = root.querySelector<HTMLElement>(".recipes ha-list-item-button");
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
    const button = [...root.querySelectorAll<HTMLElement>(".recipes ha-list-item-button")].find(
      (item) => item.textContent?.includes("Dry stout"),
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
    { name: "Munich {A} ' # <b>", type: "grain", amount: { value: 1, unit: "kg" } },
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
  ingredients?: Omit<typeof compactShoppingIngredients, "fermentable_additions"> & {
    fermentable_additions: ((typeof compactShoppingIngredients.fermentable_additions)[number] & {
      grain_group?: string;
    })[];
    miscellaneous_additions?: {
      name: string;
      type: string;
      amount?: { value: number; unit: string };
    }[];
  },
  effectiveExtras = false,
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
    ...(effectiveExtras && { recipe_scale: 30 / 23 }),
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
              ingredients: effectiveExtras
                ? {
                    ...recipe.recipe.beerjson.ingredients,
                    fermentable_additions: [
                      ...recipe.recipe.beerjson.ingredients.fermentable_additions,
                      { name: "Pale Ale", type: "grain", amount: { value: 250, unit: "g" } },
                      { name: "Pale ale", type: "grain", amount: { value: 1, unit: "kg" } },
                      { name: "Pale Ale ", type: "grain", amount: { value: 2, unit: "kg" } },
                    ],
                    miscellaneous_additions: [
                      { name: "Vanilla", type: "flavor", amount: { value: 30 / 23, unit: "tsp" } },
                      { name: "Trace", type: "flavor", amount: { value: 0.024, unit: "tsp" } },
                      { name: "Liquid", type: "flavor", amount: { value: 0.123456, unit: "l" } },
                    ],
                    culture_additions: [
                      ...recipe.recipe.beerjson.ingredients.culture_additions,
                      { name: "US-05", type: "ale", amount: { value: 0.0015, unit: "kg" } },
                      { name: "US-05", type: "ale", amount: { value: 20.123456, unit: "ml" } },
                      { name: "US-05", type: "ale", amount: { value: 1, unit: "gal" } },
                      { name: "US-05", type: "ale", amount: { value: 1, unit: "igal" } },
                      { name: "Pale Ale", type: "ale", amount: { value: 4, unit: "kg" } },
                    ],
                  }
                : recipe.recipe.beerjson.ingredients,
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
      user: { id: session, is_admin: false },
      locale: { number_format: numberFormat },
      connection,
      callWS: client,
      states: { "todo.groceries": { state }, "todo.shopping_list": { state: "0" } },
    };
  };
  setState(state);
  const open = async (section: "recipes" | "batches") => {
    const selector =
      section === "recipes" ? ".recipes ha-list-item-button" : ".batches ha-list-item-button";
    await vi.waitFor(() => expect(root.querySelector(selector)).not.toBeNull());
    root.querySelector<HTMLElement>(selector)!.click();
    if (section === "recipes") {
      await vi.waitFor(() => expect(root.querySelector(".planning-actions")).toBeTruthy());
      return;
    }
    await vi.waitFor(() => expect(root.getElementById("batch-tab-ingredients")).toBeTruthy());
    root.getElementById("batch-tab-ingredients")!.click();
    const purchases = await vi.waitFor(() => {
      const panel = root.querySelector<ExpansionPanel>(
        "#batch-panel-ingredients ha-expansion-panel",
      );
      expect(panel?.header).toBeTruthy();
      return panel!;
    });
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
    openBatch: async () => (await open("batches"))!,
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

it("keeps recipe details and shopping confined to the saved batch", async () => {
  const { root, openRecipe, openBatch, reconnect, callWS } = mountShopping();
  const expectRecipe = () => {
    expect(root.querySelector("h2")?.textContent).toBe("Dry stout");
    expect(root.textContent).toContain("Pale Ale");
    expect(root.querySelector(".planning-actions")).toBeTruthy();
    expect(root.querySelector("ha-expansion-panel:has(> .row)")).toBeNull();
  };
  await openRecipe();
  expectRecipe();
  await reconnect();
  await vi.waitFor(() =>
    expect(callWS.mock.calls.filter(([{ type }]) => type === "brewery/recipes/get")).toHaveLength(
      2,
    ),
  );
  expectRecipe();
  root.querySelector("ha-button")!.click();
  await openBatch();
  root.querySelector("ha-button")!.click();
  await openRecipe();
  expectRecipe();
  expect(callWS.mock.calls.some(([{ type }]) => type === "config/entity_registry/list")).toBe(
    false,
  );
});

it("sends all supported purchase categories with known amounts and keeps types and units distinct", async () => {
  const { openBatch, addItem } = mountShopping("0", false, "en", undefined, {
    fermentable_additions: [
      { name: "Lactose", type: "sugar", amount: { value: 500, unit: "g" } },
      { name: "Lactose", type: "sugar", amount: { value: 0.25, unit: "kg" } },
      { name: "Lactose", type: "extract", amount: { value: 0.5, unit: "kg" } },
      {
        name: "Flaked oats",
        type: "grain",
        grain_group: "flaked",
        amount: { value: 0.4, unit: "kg" },
      },
      { name: "Raw barley", type: "grain", amount: { value: 0.3, unit: "kg" } },
    ],
    hop_additions: [],
    culture_additions: [],
    miscellaneous_additions: [
      { name: "Vanilla", type: "flavor", amount: { value: 3, unit: "g" } },
      { name: "Vanilla", type: "flavor", amount: { value: 0.002, unit: "kg" } },
      { name: "Vanilla", type: "flavor", amount: { value: 4, unit: "ml" } },
      { name: "Vanilla", type: "spice", amount: { value: 2, unit: "g" } },
      { name: "Gypsum", type: "water agent", amount: { value: 3, unit: "g" } },
      { name: "Lactic acid", type: "water agent", amount: { value: 2, unit: "ml" } },
      { name: "Unknown", type: "other" },
      { name: "Zero", type: "other", amount: { value: 0, unit: "g" } },
    ],
  });
  const purchases = await openBatch();
  expect(purchases.querySelectorAll("ha-checkbox")).toHaveLength(7);
  purchases.querySelector("ha-button")!.click();
  await vi.waitFor(() =>
    expect(addItem.mock.calls).toEqual([
      ["Lactose — 750 g"],
      ["Lactose — 0.5 kg"],
      ["Flaked oats — 400 g"],
      ["Raw barley — 300 g"],
      ["Vanilla (Flavoring) — 5 g"],
      ["Vanilla — 4 mL"],
      ["Vanilla (Spice) — 2 g"],
    ]),
  );
});

it.each([
  {
    language: "en",
    labels: [
      "Malt extract (Dry extract)",
      "Malt extract (Liquid extract)",
      "Barley (Flaked grain)",
      "Barley (Roasted grain)",
      "Ordinary sugar",
      "Vanilla (Flavoring)",
      "Vanilla (Spice)",
    ],
    item: "Malt extract (Liquid extract) — 0.5 kg",
  },
  {
    language: "ru",
    labels: [
      "Malt extract (Сухой экстракт)",
      "Malt extract (Жидкий экстракт)",
      "Barley (Хлопья)",
      "Barley (Жжёное зерно)",
      "Ordinary sugar",
      "Vanilla (Вкусовая добавка)",
      "Vanilla (Пряность)",
    ],
    item: "Vanilla (Пряность) — 5 г",
  },
])(
  "distinguishes equally sized purchases with different types in $language",
  async ({ language, labels, item }) => {
    const mass = { value: 0.5, unit: "kg" };
    const dose = { value: 5, unit: "g" };
    const { openBatch, addItem } = mountShopping("0", false, language, undefined, {
      fermentable_additions: [
        { name: "Malt extract", type: "dry extract", amount: mass },
        { name: "Malt extract", type: "extract", amount: mass },
        { name: "Barley", type: "grain", grain_group: "flaked", amount: mass },
        { name: "Barley", type: "grain", grain_group: "roasted", amount: mass },
        { name: "Ordinary sugar", type: "sugar", amount: mass },
      ],
      hop_additions: [],
      culture_additions: [],
      miscellaneous_additions: [
        { name: "Vanilla", type: "flavor", amount: dose },
        { name: "Vanilla", type: "spice", amount: dose },
      ],
    });
    const panel = await openBatch();
    const rows = [...panel.querySelectorAll(".row")];
    const choices = [...panel.querySelectorAll<HaCheckbox>("ha-checkbox")];
    expect(choices.map((choice) => choice.textContent?.trim())).toEqual(labels);
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual(labels);
    const fields = [...panel.querySelectorAll('input[inputmode="decimal"]')];
    expect(fields.map((field) => field.getAttribute("aria-label")?.split(" · ").at(-1))).toEqual(
      labels,
    );

    const selectedLabel = item.split(" — ")[0];
    for (const [index, choice] of choices.entries()) {
      if (labels[index] !== selectedLabel) choice.click();
    }
    await nextTick();
    panel.querySelector("ha-button")!.click();
    await vi.waitFor(() => expect(addItem.mock.calls).toEqual([[item]]));
  },
);

it("sends imperial malt in the metric units shown in the editable shopping list", async () => {
  const { openBatch, addItem } = mountShopping("0", false, "ru", undefined, {
    fermentable_additions: [
      { name: "Pale", type: "grain", amount: { value: 1, unit: "lb" } },
      { name: "Munich", type: "grain", amount: { value: 36, unit: "oz" } },
    ],
    hop_additions: [],
    culture_additions: [],
  });
  const purchases = await openBatch();
  purchases.querySelector("ha-button")!.click();
  await vi.waitFor(() =>
    expect(addItem.mock.calls).toEqual([["Pale — 454 г"], ["Munich — 1,021 кг"]]),
  );
});

it("counts and sends only the four selected rows in the compact batch shopping editor", async () => {
  const { openBatch, addItem } = mountShopping(
    "0",
    false,
    "ru",
    undefined,
    compactShoppingIngredients,
  );
  const purchases = await openBatch();
  const inputs = purchases.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]');
  const choices = purchases.querySelectorAll<HaCheckbox>("ha-checkbox");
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
  expectDestination(purchases, "/todo?entity_id=todo.groceries");
  expect(addItem.mock.calls).toEqual([
    ["Pale Ale — 5 кг"],
    ["Munich {A} ' # <b> — 1 кг"],
    ["Хмель Northern Brewer (8,5 % AA) — 20 г"],
    ["Хмель Cascade (5,7 % AA) — 110,5 г"],
  ]);
});

it("rounds calculated purchases after combining units and preserves close AA through retry", async () => {
  const scale = 30 / 23;
  const { openBatch, addItem } = mountShopping("0", false, "ru", undefined, {
    fermentable_additions: [
      { name: "Base", type: "grain", amount: { value: 3.2 * scale, unit: "kg" } },
      { name: "Crystal", type: "grain", amount: { value: 0.6 * scale, unit: "kg" } },
      { name: "Mixed", type: "grain", amount: { value: 500.025, unit: "g" } },
      { name: "Mixed", type: "grain", amount: { value: 0.500025, unit: "kg" } },
      { name: "Below", type: "grain", amount: { value: 999.96, unit: "g" } },
      { name: "Scaled", type: "grain", amount: { value: 600.0000000000001, unit: "g" } },
    ],
    hop_additions: [5.01, 5.04].map((value) => ({
      name: "Cascade",
      alpha_acid: { value, unit: "%" },
      amount: { value: 8 * scale, unit: "g" },
    })),
    culture_additions: [
      { name: "Small", type: "ale", amount: { value: 0.024, unit: "g" } },
      { name: "Midpoint", type: "ale", amount: { value: 19.05, unit: "g" } },
    ],
  });
  const panel = await openBatch();
  const inputs = [...panel.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]')];
  expect(inputs.map(({ value }) => value)).toEqual([
    "4,174",
    "783",
    "1",
    "1000",
    "600",
    "10,4",
    "10,4",
    "0,024",
    "19,1",
  ]);
  expect(inputs[5].getAttribute("aria-label")).toContain("Cascade (5,01 % AA)");
  expect(inputs[6].getAttribute("aria-label")).toContain("Cascade (5,04 % AA)");
  const boxes = panel.querySelectorAll<HaCheckbox>("ha-checkbox");
  boxes[6].click();
  boxes[6].click();
  expect(inputs[6].value).toBe("10,4");
  addItem.mockImplementation(async (item) => {
    if (item.includes("5,04 % AA")) throw new Error("Unavailable");
  });
  panel.querySelector("ha-button")!.click();
  await vi.waitFor(() => expect(panel.querySelector('[role="alert"]')).not.toBeNull());
  expect(addItem.mock.calls).toEqual([
    ["Base — 4,174 кг"],
    ["Crystal — 783 г"],
    ["Mixed — 1 кг"],
    [`Below — ${new Intl.NumberFormat("ru").format(1000)} г`],
    ["Scaled — 600 г"],
    ["Хмель Cascade (5,01 % AA) — 10,4 г"],
    ["Хмель Cascade (5,04 % AA) — 10,4 г"],
    ["Дрожжи Small — 0,024 г"],
    ["Дрожжи Midpoint — 19,1 г"],
  ]);
  expect(inputs[6].getAttribute("aria-label")).toContain("Cascade (5,04 % AA)");
  addItem.mockResolvedValue(undefined);
  panel.querySelector("ha-button")!.click();
  await vi.waitFor(() => expect(boxes[6].checked).toBe(false));
  expect(addItem.mock.calls.at(-1)).toEqual(["Хмель Cascade (5,04 % AA) — 10,4 г"]);
});

it("retains only the edited failed purchase through a batch refresh", async () => {
  const { root, openBatch, addItem, reconnect, changeIngredients, callWS } = mountShopping(
    "0",
    true,
  );
  const purchases = await openBatch();
  const choices = purchases.querySelectorAll<HaCheckbox>("ha-checkbox");
  const inputs = purchases.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]');
  const hop = 1;
  for (const [index, choice] of choices.entries()) {
    if (index !== 0 && index !== hop) choice.click();
  }
  inputs[hop].value = "63,125";
  inputs[hop].dispatchEvent(new Event("input"));
  await nextTick();
  addItem.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Unavailable"));
  purchases.querySelector("ha-button")!.click();
  await vi.waitFor(() => expect(purchases.querySelector('[role="alert"]')).not.toBeNull());

  {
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
  const remaining = [...remounted.querySelectorAll<HaCheckbox>("ha-checkbox")];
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
    ["Hops: Cascade (6.3 % AA) — 63.125 g"],
    ["Hops: Cascade (6.3 % AA) — 63.125 g"],
  ]);

  changeIngredients();
  await reconnect();
  await vi.waitFor(() => {
    const current = root.querySelector("ha-expansion-panel");
    expect(current).not.toBe(remounted);
    const fresh = current!.querySelectorAll<HaCheckbox>("ha-checkbox");
    expect(fresh).toHaveLength(choices.length);
    expect([...fresh].every(({ checked }) => checked)).toBe(true);
  });
  expect(addItem).toHaveBeenCalledTimes(3);
});

it("keeps the batch shopping editor focused during stale reads and explicit Retry", async () => {
  const { root, openBatch, beforeRead, disconnect, ready, callWS, addItem } = mountShopping(
    "0",
    false,
    "en",
    undefined,
    compactShoppingIngredients,
  );
  const panel = await openBatch();
  const inputs = panel.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]');
  expect(inputs[1].getAttribute("aria-label")).toContain("Munich {A} ' # <b>");
  const yeast = panel.querySelectorAll<HaCheckbox>("ha-checkbox")[4];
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
  const destination = root.querySelector<HTMLElement>("#batch-tab-overview")!;
  destination.focus();
  destination.click();
  await nextTick();
  checkStaleEditor(destination);
  retryRead.resolve();
  await vi.waitFor(() => expect(send.disabled).toBe(false));
  expect(root.activeElement).toBe(destination);
  root.querySelector<HTMLElement>("#batch-tab-ingredients")!.click();
  await nextTick();
  expect(panel.expanded).toBe(true);
  expect(cascade.value).toBe("110,5");
  expect(yeast.checked).toBe(false);
  expect(callWS.mock.calls.some(([{ type }]) => type === "config/entity_registry/list")).toBe(
    false,
  );
});

it("restores known batch purchases in a replacement card and keeps late results isolated", async () => {
  const mock = mountShopping("0", true, "en", "brew-214-shopping", undefined, true);
  const purchases = await mock.openBatch();
  const boxes = (panel: HTMLElement) => [...panel.querySelectorAll<HaCheckbox>("ha-checkbox")];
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
  expect(restored).toBe(purchases);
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
  expect(unknown.textContent).toContain("Adding items");
  expect(unknown.textContent).not.toContain("Failed: 1");
  expect(unknown.querySelector("ha-button")?.disabled).toBe(true);
  mock.changeIngredients();
  const changed = await mock.replace();
  late.resolve();
  await nextTick();
  await vi.waitFor(() => expect(boxes(changed).every((box) => box.checked)).toBe(true));
  expect(changed.textContent).not.toContain("did not confirm");
  expect(mock.addItem).toHaveBeenCalledTimes(3);
});

it("updates the AA display and outgoing AA when locale changes without rewriting input", async () => {
  const { openBatch, setState, addItem } = mountShopping("0", true, "ru");
  const purchases = await openBatch();
  const inputs = purchases.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]');
  inputs[1].value = "63,125";
  inputs[1].dispatchEvent(new Event("input"));
  expect(purchases.textContent).toContain("Cascade (6,3 % AA)");
  setState("0", "en", "decimal_comma");
  await nextTick();
  expect(purchases.textContent).toContain("Cascade (6,3 % AA)");
  setState("0", "en", "comma_decimal");
  await vi.waitFor(() => expect(purchases.textContent).toContain("Cascade (6.3 % AA)"));
  expect(inputs[1].value).toBe("63,125");
  purchases.querySelector("ha-button")!.click();
  await vi.waitFor(() =>
    expect(addItem).toHaveBeenCalledWith("Hops: Cascade (6.3 % AA) — 63.125 g"),
  );
});

it("sends edited purchases and retries only failed rows on explicit request", async () => {
  const { root, openBatch, addItem, callWS } = mountShopping();
  const firstItem = Promise.withResolvers<void>();
  addItem.mockReturnValueOnce(firstItem.promise).mockRejectedValueOnce(new Error("Unavailable"));
  const purchases = await openBatch();
  expect(purchases.textContent).not.toContain("Lactobacillus");
  expect(addItem).not.toHaveBeenCalled();
  expect(purchases.querySelector<HTMLInputElement>('input[inputmode="decimal"]')?.value).toBe("5");
  editPurchase(purchases, "2,125");
  purchases.querySelectorAll<HaCheckbox>("ha-checkbox")[1].click();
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
  expect(purchases.querySelectorAll<HaCheckbox>("ha-checkbox")[1].checked).toBe(false);
  expect(addItem).toHaveBeenCalledTimes(1);
  send.click();
  firstItem.resolve();
  await vi.waitFor(() =>
    expect(purchases.querySelector('[role="alert"]')?.textContent).toContain("Failed: 1"),
  );
  expect(addItem.mock.calls).toEqual([["Pale Ale — 2.125 kg"], ["Yeast: US-05 — 11 g"]]);
  expect(callWS).toHaveBeenCalledWith({
    type: "call_service",
    domain: "todo",
    service: "add_item",
    target: { entity_id: "todo.groceries" },
    service_data: { item: "Pale Ale — 2.125 kg" },
  });
  send.click();
  await vi.waitFor(() =>
    expect(purchases.querySelector('[role="status"]')?.textContent).toContain("Added: 1"),
  );
  expect(addItem.mock.calls.at(-1)).toEqual(["Yeast: US-05 — 11 g"]);

  root.querySelector("ha-button")!.click();
  const reopened = await openBatch();
  expect(
    [...reopened.querySelectorAll<HaCheckbox>("ha-checkbox")].every((box) => box.checked),
  ).toBe(true);
  expect(addItem).toHaveBeenCalledTimes(3);
});

it("sends a combined hop once and retries only the unconfirmed AA variant", async () => {
  const { openBatch, addItem } = mountShopping("0", true, "ru");
  const purchases = await openBatch();
  const inputs = purchases.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]');
  const choices = purchases.querySelectorAll<HaCheckbox>("ha-checkbox");
  expect([...inputs].map(({ value }) => value)).toEqual(["5", "62,5", "20", "10", "2", "11"]);
  expect(purchases.textContent).toContain("Cascade (6,3 % AA)");
  expect(purchases.textContent).toContain("Cascade (7 % AA)");
  for (const index of [0, 2, 4, 5]) choices[index].click();

  const send = purchases.querySelector("ha-button")!;
  expect(choices[0].checked).toBe(false);
  for (const [value, message] of [
    ["", "Обязательное поле"],
    ["0", "Больше 0 г"],
    ["abc", "Введите число"],
    ["-1", "Больше 0 г"],
  ]) {
    inputs[1].value = value;
    inputs[1].dispatchEvent(new Event("input"));
    await nextTick();
    expect(send.disabled).toBe(true);
    inputs[1].dispatchEvent(new Event("focusout", { bubbles: true }));
    await nextTick();
    expect(inputs[1].closest(".decimal")?.querySelector("[role=alert]")?.textContent).toBe(message);
    send.click();
  }
  expect(addItem).not.toHaveBeenCalled();
  choices[0].click();
  inputs[0].value = "0";
  inputs[0].dispatchEvent(new Event("input"));
  await nextTick();
  inputs[0].dispatchEvent(new Event("focusout", { bubbles: true }));
  await nextTick();
  expect(inputs[0].closest(".decimal")?.querySelector("[role=alert]")?.textContent).toBe(
    "Больше 0 кг",
  );
  choices[0].click();

  inputs[1].value = "63.125";
  inputs[1].dispatchEvent(new Event("input"));
  await nextTick();
  addItem.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Unavailable"));
  send.click();
  await vi.waitFor(() => expect(purchases.querySelector('[role="alert"]')).not.toBeNull());
  expect(addItem.mock.calls.map(([item]) => item)).toEqual([
    expect.stringMatching(/Cascade \(6,3 % AA\).*63,125/),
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
  const { root, openBatch, addItem, callWS } = mountShopping(
    "0",
    true,
    "en",
    undefined,
    undefined,
    true,
  );
  const purchases = await openBatch();
  expect(purchases.header).toBe("Shopping list");
  const amounts = root.querySelector(".ingredient-table")?.textContent;
  expect(amounts).toContain("20 mL");
  expect(amounts).not.toContain("20.123456");
  expect(amounts).toContain("1.3 US tsp");
  expect(amounts).toContain("0.024 US tsp");
  expect(amounts).toContain("0.123 L");
  const volumes = [
    ...purchases.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]'),
  ].slice(-3);
  expect(volumes.map(({ value }) => value)).toEqual(["1.3", "0.024", "0.123"]);
  volumes[2].value = "0.1223456";
  volumes[2].dispatchEvent(new Event("input"));
  await nextTick();
  purchases.querySelector("ha-button")!.click();
  await vi.waitFor(() => expect(addItem).toHaveBeenCalledTimes(13));
  expect(addItem.mock.calls).toEqual([
    ["Pale Ale — 5.25 kg"],
    ["Pale ale — 1 kg"],
    ["Pale Ale  — 2 kg"],
    ["Hops: Cascade (6.3 % AA) — 62.5 g"],
    ["Hops: Northern Brewer — 20 g"],
    ["Hops: Cascade (7 % AA) — 10 g"],
    ["Hops: Cascade — 2 g"],
    ["Yeast: US-05 — 12.5 g"],
    ["Yeast: US-05 — 8,352 mL"],
    ["Yeast: Pale Ale — 4 kg"],
    ["Vanilla — 1.3 US tsp"],
    ["Trace — 0.024 US tsp"],
    ["Liquid — 0.1223456 L"],
  ]);
  expect(callWS.mock.calls.some(([{ type }]) => type === "brewery/recipes/get")).toBe(false);
});

it("locks an unconfirmed purchase and sends only the remaining rows after reconnect", async () => {
  const { openBatch, addItem, reconnect } = mountShopping();
  const purchases = await openBatch();
  addItem.mockRejectedValueOnce({ code: 3, message: "Connection lost" });
  const send = purchases.querySelector("ha-button")!;
  send.click();
  await vi.waitFor(() => expect(purchases.textContent).toContain("did not confirm"));
  expect(addItem.mock.calls).toEqual([["Pale Ale — 5 kg"]]);
  await reconnect();
  await vi.waitFor(() => expect(send.disabled).toBe(false));

  const first = purchases.querySelector<HaCheckbox>("ha-checkbox")!;
  expect(first.checked).toBe(true);
  expect(first.disabled).toBe(true);
  send.click();
  await vi.waitFor(() => expect(addItem.mock.calls).toHaveLength(3));
  expect(addItem.mock.calls.slice(1)).toEqual([["Hops: Cascade — 20 g"], ["Yeast: US-05 — 11 g"]]);
});

it("keeps all purchases selected while Shopping List is unavailable", async () => {
  const { openBatch, addItem, setState } = mountShopping("unavailable");
  const purchases = await openBatch();
  purchases.querySelector("ha-button")!.click();
  await vi.waitFor(() =>
    expect(purchases.querySelector('[role="alert"]')?.textContent).toContain(
      "Shopping list is unavailable",
    ),
  );
  expect(addItem).not.toHaveBeenCalled();
  expect(
    [...purchases.querySelectorAll<HaCheckbox>("ha-checkbox")].filter((box) => box.checked),
  ).toHaveLength(3);
  expect(purchases.querySelector('[role="status"]')).toBeNull();

  setState("0");
  await nextTick();
  expect(addItem).not.toHaveBeenCalled();
});

it("stops a purchase series when Shopping List becomes unavailable", async () => {
  const { openBatch, addItem, setState } = mountShopping();
  addItem.mockImplementationOnce(async () => setState("unavailable"));
  const purchases = await openBatch();
  purchases.querySelector("ha-button")!.click();
  await vi.waitFor(() =>
    expect(purchases.querySelector('[role="alert"]')?.textContent).toContain(
      "Shopping list is unavailable",
    ),
  );
  expect(addItem.mock.calls).toEqual([["Pale Ale — 5 kg"]]);
  expect(
    [...purchases.querySelectorAll<HaCheckbox>("ha-checkbox")].filter((box) => box.checked),
  ).toHaveLength(2);
});

function expectDestination(panel: HTMLElement, path: string) {
  const navigate = vi.spyOn(history, "pushState").mockImplementation(() => {});
  try {
    panel.querySelector<HTMLElement>(".ha-destination")!.click();
    expect(navigate).toHaveBeenCalledWith(null, "", path);
  } finally {
    navigate.mockRestore();
  }
}

async function openPreparation(
  calls: (message: { type: string }) => Promise<unknown>,
  initiallyWaterOnly = false,
  sessionUser?: string,
  mode: "keyed" | "unkeyed" | "fallback" = "keyed",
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
  const card = mountCatalog(callWS as HomeAssistant["callWS"]);
  if (sessionUser)
    card.setConfig({
      navigation_session_key: mode === "unkeyed" ? undefined : sessionUser,
      navigation_history: mode === "unkeyed" ? undefined : false,
    });
  const client: HomeAssistant = {
    language: "en",
    user: { id: sessionUser, is_admin: Boolean(sessionUser) },
    states: { "todo.brewery": { state: "0" }, "todo.renamed": { state: "1" } },
    connection,
    callWS: callWS as HomeAssistant["callWS"],
  };
  card.hass = client;
  const root = card.shadowRoot!;
  await vi.waitFor(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
  const findPanel = () =>
    vi.waitFor(() => {
      const found = [...root.querySelectorAll<ExpansionPanel>("ha-expansion-panel")].find(
        (panel) => panel.header === "Preparation tasks",
      );
      expect(found).toBeTruthy();
      return found!;
    });
  return {
    panel: await findPanel(),
    card,
    client,
    findPanel,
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

it.each([
  ["keyed", "pending"],
  ["keyed", "partial"],
  ["keyed", "another user"],
  ["unkeyed", "pending"],
  ["unkeyed", "lost"],
  ["unkeyed", "another user"],
  ["unkeyed", "another configuration"],
  ["fallback", "partial"],
  ["fallback", "pending"],
] as const)(
  "restores preparation safely after a detached role change (%s, %s)",
  async (mode, scenario) => {
    const storage = vi.spyOn(window, "sessionStorage", "get");
    onTestFinished(() => storage.mockRestore());
    if (mode === "fallback")
      storage.mockImplementation(() => {
        throw new DOMException("denied", "SecurityError");
      });
    const pending = scenario === "pending" || scenario === "lost";
    const isolated = scenario === "another user" || scenario === "another configuration";
    const write = Promise.withResolvers<unknown>();
    const items: string[] = [];
    const calls = vi
      .fn()
      .mockImplementationOnce(() => {
        items.push("freeze_prechiller_ice");
        return write.promise;
      })
      .mockImplementationOnce(() => {
        items.push("collect_ro_water");
        return Promise.resolve({ added: ["collect_ro_water"], failed: [], uncertain: [] });
      });
    const { card, client, root, panel, findPanel, request, refresh, ice, water } =
      await openPreparation(calls, false, `preparation-role-${mode}-${scenario}`, mode);
    panel.querySelector("ha-button")!.click();
    expect(items).toEqual([ice]);
    expect(calls.mock.calls).toEqual([[{ ...request, selected: [ice, water] }]]);
    if (scenario === "partial") {
      write.resolve({ added: [ice], failed: [water], uncertain: [] });
      await vi.waitFor(() => expect(panel.textContent).toContain("Retry (1)"));
    }
    const mount = root.firstElementChild;
    card.remove();
    card.hass = {
      ...client,
      user: {
        id: scenario === "another user" ? "preparation-other" : client.user?.id,
        is_admin: false,
      },
    };
    if (scenario === "another configuration") card.setConfig({ navigation_history: false });
    document.body.append(card);
    if (mode !== "keyed" || isolated) {
      await vi.waitFor(() =>
        expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy(),
      );
      root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
    }
    const restored = await findPanel();
    expect(root.firstElementChild).not.toBe(mount);
    expect(restored).not.toBe(panel);
    const [iceRow, waterRow] = restored.querySelectorAll("li");
    if (mode === "unkeyed" && scenario !== "another configuration")
      expect(storage).not.toHaveBeenCalled();
    if (isolated) {
      expect(iceRow.querySelector("ha-checkbox")).toBeTruthy();
      expect(waterRow.querySelector("ha-checkbox")).toBeTruthy();
      expect(restored.textContent).not.toContain("Outcome unconfirmed");
      write.resolve({ added: [ice], failed: [water], uncertain: [] });
      await nextTick();
      expect(iceRow.querySelector("ha-checkbox")).toBeTruthy();
      expect(calls).toHaveBeenCalledOnce();
      return;
    }
    expect(iceRow.querySelector("ha-checkbox")).toBeNull();
    if (pending) {
      expect(iceRow.textContent).toContain("Outcome unconfirmed");
      expect(waterRow.textContent).toContain("Outcome unconfirmed");
      expect(restored.textContent).toContain("Check the preparation list");
      if (scenario === "lost") write.reject(new Error("Connection lost"));
      else write.resolve({ added: [ice], failed: [water], uncertain: [] });
      await nextTick();
      expect(waterRow.textContent).toContain("Outcome unconfirmed");
      expect(restored.textContent).not.toContain("Retry");
      await refresh({ volume: 31 });
      expect(iceRow.querySelector("ha-checkbox")).toBeNull();
      expect(restored.querySelectorAll("li")[1].querySelector("ha-checkbox")).toBeTruthy();
    } else {
      expect(iceRow.textContent).toContain("Added");
      expect(waterRow.textContent).toContain("Could not add this item");
    }
    expect(calls).toHaveBeenCalledOnce();
    const send = () => restored.querySelector<HTMLButtonElement>("ha-button:not(.ha-destination)");
    await vi.waitFor(() => expect(send()?.disabled).toBe(false));
    send()!.click();
    await vi.waitFor(() =>
      expect(restored.querySelectorAll("li")[1].textContent).toContain("Added"),
    );
    expect(calls.mock.calls[1]).toEqual([
      {
        ...request,
        expected_revision: pending ? 5 : 4,
        selected: [water],
      },
    ]);
    expect(items).toEqual([ice, water]);
  },
);

it.each(["unkeyed", "fallback"] as const)(
  "keeps preparation outcomes on the originating element (%s)",
  async (mode) => {
    const storage = vi.spyOn(window, "sessionStorage", "get");
    onTestFinished(() => storage.mockRestore());
    if (mode === "fallback")
      storage.mockImplementation(() => {
        throw new DOMException("denied", "SecurityError");
      });
    const write = Promise.withResolvers<unknown>();
    const calls = vi.fn().mockReturnValueOnce(write.promise);
    const user = "preparation-new-element-" + mode;
    const { card, client, panel, ice } = await openPreparation(calls, false, user, mode);
    panel.querySelector("ha-button")!.click();
    expect(calls).toHaveBeenCalledOnce();
    const mount = card.shadowRoot!.firstElementChild;
    card.remove();

    const next = document.createElement("brewery-card") as CardElement;
    next.layout = undefined;
    next.preview = false;
    next.setConfig({
      navigation_session_key: mode === "fallback" ? user : undefined,
      navigation_history: mode === "fallback" ? false : undefined,
    });
    next.hass = client;
    document.body.append(next);
    const root = next.shadowRoot!;
    if (mode === "unkeyed") {
      const row = await vi.waitFor(() => {
        const row = root.querySelector<HTMLElement>(".batches ha-list-item-button");
        expect(row).toBeTruthy();
        return row!;
      });
      expect(root.firstElementChild).not.toBe(mount);
      expect(storage).not.toHaveBeenCalled();
      row.click();
    } else {
      await vi.waitFor(() => expect(root.firstElementChild).toBe(mount));
    }

    const choices = () => root.querySelectorAll(".tasks ha-checkbox");
    await vi.waitFor(() => expect(choices()).toHaveLength(2));
    write.resolve({ added: [ice], failed: [], uncertain: [] });
    await nextTick();
    expect(choices()).toHaveLength(2);
    expect(root.textContent).not.toContain("Outcome unconfirmed");
    expect(calls).toHaveBeenCalledOnce();
  },
);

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
  const [iceBox, waterBox] = panel.querySelectorAll<HaCheckbox>("ha-checkbox");
  expect(iceBox.checked).toBe(true);
  expect(waterBox.checked).toBe(true);
  expect(panel.querySelector("time")?.dateTime).toBe("2026-12-03");
  expect(panel.textContent).not.toContain("Porter {A}");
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
  await vi.waitFor(() => expect(button().textContent).toContain("Retry (1)"));
  expect(calls.mock.calls).toEqual([[{ ...request, selected: [ice, water] }]]);
  expect(iceBox.isConnected).toBe(false);
  expect(waterBox.checked).toBe(true);
  expect(panel.querySelector('[role="alert"]')?.textContent).toContain("Some items");
  expectDestination(panel, "/todo?entity_id=todo.brewery");
  root.getElementById("batch-tab-ingredients")!.click();
  await nextTick();
  root.getElementById("batch-tab-overview")!.click();
  await nextTick();
  expect(panel.isConnected).toBe(true);
  expect(button().textContent).toContain("Retry (1)");
  expect(calls).toHaveBeenCalledOnce();

  button().click();
  await vi.waitFor(() =>
    expect(panel.querySelector('[role="status"].visually-hidden')?.textContent).toContain(
      "2 items added",
    ),
  );
  expect(calls.mock.calls[1]).toEqual([{ ...request, selected: [water] }]);
  expectDestination(panel, "/todo?entity_id=todo.renamed");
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
      entity_id: "todo.brewery",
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
  expect(rows()[1].querySelector("ha-checkbox")).toBeNull();
  send().click();
  await vi.waitFor(() =>
    expect(calls.mock.calls[1]).toEqual([{ ...request, expected_revision: 6, selected: [ice] }]),
  );
  await refresh({ dueDate: "2026-12-04", volume: 31 });
  late.resolve({ added: [ice], failed: [], uncertain: [] });
  await vi.waitFor(() => expect(send()?.disabled).toBe(false));
  expect(rows().map((row) => row.querySelector<HaCheckbox>("ha-checkbox")?.checked)).toEqual([
    true,
    true,
  ]);
  send().click();
  await vi.waitFor(() => expect(panel.textContent).toContain("Some items"));
  await refresh({ volume: 32 });
  expect(rows()[0].querySelector("ha-checkbox")).toBeNull();
  await vi.waitFor(() =>
    expect(rows()[1].querySelector<HaCheckbox>("ha-checkbox")).toMatchObject({
      checked: true,
      disabled: false,
    }),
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
    expect(iceRow.querySelector("ha-checkbox")).toBeNull();
    expectDestination(panel, "/todo?entity_id=todo.brewery");
    expect(calls.mock.calls).toEqual([[{ ...request, selected: [ice, water] }]]);
    const retry = panel.querySelector<HTMLElement>("ha-button:not(.ha-destination)");
    if (waterAdded) {
      expect(retry).toBeNull();
      expect(waterRow.textContent).toContain("Added");
    } else {
      expect(retry?.textContent).toContain("Retry (1)");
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
  expectDestination(panel, "/todo");
  expect(calls.mock.calls).toEqual([[{ ...request, selected: [water] }]]);

  await refresh({ prechiller: true });
  await vi.waitFor(() => expect(panel.querySelector("ha-button")?.disabled).toBe(false));
  const [iceRow, unchangedWater] = panel.querySelectorAll("li");
  expect(unchangedWater).toBe(waterRow);
  expect(unchangedWater.textContent).toContain("Outcome unconfirmed");
  expect(unchangedWater.querySelector("ha-checkbox")).toBeNull();
  expect(iceRow.querySelector<HaCheckbox>("ha-checkbox")).toMatchObject({
    checked: true,
    disabled: false,
  });
  expectDestination(panel, "/todo");
  expect(calls).toHaveBeenCalledTimes(1);

  panel.querySelector("ha-button")!.click();
  await vi.waitFor(() => expect(iceRow.textContent).toContain("Added"));
  expect(calls.mock.calls[1]).toEqual([{ ...request, expected_revision: 5, selected: [ice] }]);
  expect(waterRow.textContent).toContain("Outcome unconfirmed");
  expectDestination(panel, "/todo");
});

it("keeps a returning preparation proposal reserved after its response is lost", async () => {
  const write = Promise.withResolvers<never>();
  const calls = vi.fn().mockReturnValueOnce(write.promise);
  const { panel, refresh, request, water } = await openPreparation(calls, true);
  panel.querySelector("ha-button")!.click();
  expect(calls.mock.calls).toEqual([[{ ...request, selected: [water] }]]);

  await refresh({ volume: 31 });
  expect(panel.querySelector<HaCheckbox>("ha-checkbox")?.checked).toBe(true);
  await refresh({ volume: 26.125 });
  write.reject(new Error("Connection lost"));
  await vi.waitFor(() => expect(panel.textContent).toContain("Outcome unconfirmed"));
  expect(panel.querySelector("ha-checkbox")).toBeNull();
  expect(panel.textContent).not.toContain("Retry (");
  expectDestination(panel, "/todo");
  expect(calls).toHaveBeenCalledOnce();
});

it.each(["added", "failed"] as const)(
  "applies a late %s result to the returning preparation proposal",
  async (outcome) => {
    const write = Promise.withResolvers<unknown>();
    const calls = vi
      .fn()
      .mockReturnValueOnce(write.promise)
      .mockResolvedValueOnce({
        entity_id: "todo.renamed",
        added: ["collect_ro_water"],
        failed: [],
        uncertain: [],
      });
    const { panel, refresh, request, water } = await openPreparation(calls, true);
    panel.querySelector("ha-button")!.click();
    await refresh({ volume: 31 });
    await refresh({ volume: 26.125, prechiller: true });
    write.resolve({
      entity_id: "todo.renamed",
      added: outcome === "added" ? [water] : [],
      failed: outcome === "failed" ? [water] : [],
      uncertain: [],
    });

    const [iceRow, waterRow] = panel.querySelectorAll("li");
    await vi.waitFor(() =>
      expect(waterRow.textContent).toContain(
        outcome === "added" ? "Added" : "Could not add this item",
      ),
    );
    expectDestination(panel, "/todo?entity_id=todo.renamed");
    expect(iceRow.querySelector<HaCheckbox>("ha-checkbox")?.checked).toBe(true);
    expect(panel.textContent).not.toContain("Outcome unconfirmed");
    expect(calls.mock.calls).toEqual([[{ ...request, selected: [water] }]]);

    const retry = [...panel.querySelectorAll("ha-button")].find((button) =>
      button.textContent.includes("Retry (1)"),
    );
    if (outcome === "added") {
      expect(retry).toBeUndefined();
      expect(waterRow.querySelector("ha-checkbox")).toBeNull();
      return;
    }
    const choice = waterRow.querySelector<HaCheckbox>("ha-checkbox")!;
    choice.click();
    await nextTick();
    expect(retry?.disabled).toBe(true);
    choice.click();
    await nextTick();
    retry?.click();
    expect(calls.mock.calls[1]).toEqual([{ ...request, expected_revision: 6, selected: [water] }]);
    await vi.waitFor(() => expect(waterRow.textContent).toContain("Added"));
    expect(iceRow.querySelector<HaCheckbox>("ha-checkbox")?.checked).toBe(true);
  },
);

it("applies a late result while only a neighboring preparation proposal changes", async () => {
  const write = Promise.withResolvers<unknown>();
  const calls = vi.fn().mockReturnValueOnce(write.promise);
  const { panel, refresh, request, ice, water } = await openPreparation(calls);
  panel.querySelector("ha-button")!.click();
  await refresh({ dueDate: "2026-12-04" });
  write.resolve({ entity_id: "todo.brewery", added: [ice, water], failed: [], uncertain: [] });
  const [iceRow, waterRow] = panel.querySelectorAll("li");
  await vi.waitFor(() => expect(waterRow.textContent).toContain("Added"));
  expect(iceRow.querySelector("time")?.dateTime).toBe("2026-12-04");
  expect(iceRow.querySelector<HaCheckbox>("ha-checkbox")?.checked).toBe(true);
  expect(iceRow.textContent).not.toContain("Added");
  expectDestination(panel, "/todo?entity_id=todo.brewery");
  expect(calls.mock.calls).toEqual([[{ ...request, selected: [ice, water] }]]);
});

it("requires a fresh plan after a preparation revision conflict before retrying", async () => {
  const calls = vi
    .fn()
    .mockRejectedValueOnce({ code: "planning_conflict" })
    .mockResolvedValueOnce({ added: ["collect_ro_water"], failed: [], uncertain: [] });
  const { panel, refresh, request, water } = await openPreparation(calls, true);
  const add = panel.querySelector("ha-button")!;
  add.click();
  await vi.waitFor(() => expect(add.disabled).toBe(true));
  expect(panel.textContent).not.toContain("Outcome unconfirmed");
  add.click();
  expect(calls).toHaveBeenCalledOnce();

  await refresh({ volume: 31 });
  await vi.waitFor(() => expect(add.disabled).toBe(false));
  add.click();
  expect(calls.mock.calls[1]).toEqual([{ ...request, expected_revision: 5, selected: [water] }]);
  await vi.waitFor(() => expect(panel.textContent).toContain("Added"));
});

async function mountWaterProfileEditor(
  write?: (message: unknown, commit: () => void) => Promise<unknown>,
  options: {
    duplicateAuthor?: boolean;
    noTarget?: boolean;
    nonAdmin?: boolean;
    custom?: boolean;
    readBack?: () => Promise<void>;
    connection?: HomeAssistant["connection"];
  } = {},
) {
  const author = { name: "Sparge water", values: { sulfate: 40.5, sodium: 0 }, diagnostics: {} };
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
      targets: options.noTarget
        ? {}
        : options.custom
          ? { sodium: 0, sulfate: 40.5 }
          : { sulfate: 150, chloride: 50, calcium: 80.005 },
      author: options.duplicateAuthor
        ? [author, { ...author, values: { sulfate: 42, sodium: 0 } }]
        : [author],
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
  let saved = recipe;
  const replaceWater = () => {
    saved = {
      ...recipe,
      revision: 2,
      water: { ...recipe.water, targets: { calcium: 99, sulfate: 150, chloride: 50 } },
    };
  };
  const callWS = vi.fn(async (message: { type: string; values?: Record<string, number> }) => {
    switch (message.type) {
      case "brewery/batches/list":
        return [];
      case "brewery/recipes/list":
        return [recipeEntry(recipe)];
      case "brewery/recipes/get":
        if (saved !== recipe) await options.readBack?.();
        return saved;
      case "brewery/recipes/diagnose_water_targets":
        return ++diagnosisCount === 1 ? firstDiagnosis.promise : { sulfate: 30 };
      case "brewery/recipes/set_water_targets": {
        const commit = () => {
          saved = {
            ...recipe,
            revision: 2,
            water: { ...recipe.water, targets: message.values! },
            recipe: {
              ...recipe.recipe,
            },
          };
        };
        if (write) await write(message, commit);
        commit();
        return saved;
      }
    }
  });
  const card = mountCatalog(
    callWS as HomeAssistant["callWS"],
    !options.nonAdmin,
    undefined,
    options.connection,
  );
  const root = card.shadowRoot!;
  await vi.waitFor(() => root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click());
  const editor = await vi.waitFor(() => {
    const section = root.querySelector<HTMLElement>(".recipe-water");
    expect(section).toBeTruthy();
    return section!;
  });
  const overview = () => editor.querySelector(".profile-overview");
  const toggle = () =>
    editor.querySelector<HTMLElementTagNameMap["ha-button"]>(
      ".profile-heading > :is(ha-button, ha-icon-button)",
    )!;
  const actions = root.querySelector(".planning-actions")!;
  expect(editor.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(root.querySelector("ha-expansion-panel:has(> .row)")).toBeNull();
  const expand = async (expanded: boolean) => {
    toggle().click();
    await nextTick();
    expect(toggle().getAttribute("aria-expanded")).toBe(String(expanded));
  };
  const tab = async (label: string) => {
    const button = await vi.waitFor(() => {
      const match = [...editor.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
        (tab) => tab.textContent?.trim() === label,
      );
      expect(match).toBeTruthy();
      return match!;
    });
    button.click();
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
  return {
    card,
    callWS: callWS as HomeAssistant["callWS"],
    recipe,
    editor,
    overview,
    toggle,
    expand,
    tab,
    save,
    saveButton,
    requests,
    choose,
    input,
    replaceWater,
    firstDiagnosis,
  };
}

it.each(["saved", "newly selected"])(
  "uses author water instead of the %s target",
  async (start) => {
    const { recipe, editor, expand, tab, save, requests, choose, input, firstDiagnosis } =
      await mountWaterProfileEditor();
    await expand(true);
    expect(editor.querySelector(".profile-summary dd")?.textContent).toBe("80.005");
    expect(editor.querySelector(".profile-summary")?.textContent?.match(/mg\/l/g)).toHaveLength(1);
    if (start === "newly selected") {
      await tab("History");
      await choose(0);
    }
    await tab("Custom");
    expect(input(0).value).toBe(start === "saved" ? "80.005" : "51");
    expect(editor.querySelector(".author ha-select")).toBeNull();
    expect(editor.querySelector(".author")?.textContent).toContain("Sparge water");
    expect([...editor.querySelectorAll(".author-preview dd")].map((e) => e.textContent)).toContain(
      "0",
    );
    expect(editor.querySelector(".author-preview")?.textContent).toContain("—");
    const useAuthor = editor.querySelector<HTMLElement>(".author-preview ha-button")!;
    const heading = editor.querySelector<HTMLElement>(".target-heading")!;
    const customTab = editor.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!;
    const root = editor.getRootNode() as ShadowRoot;
    const initialFocus = start === "saved" ? useAuthor : customTab;
    initialFocus.focus();
    expect(root.activeElement).toBe(initialFocus);
    useAuthor.click();
    await nextTick();
    expect(heading.hasAttribute("tabindex")).toBe(false);
    expect(root.activeElement).toBe(customTab);
    expect(input(0).value).toBe("");
    expect(input(2).value).toBe("0");
    expect(input(4).value).toBe("40.5");
    expect(editor.querySelector(".author-preview")).toBeNull();
    await vi.waitFor(() => expect(requests("/diagnose_water_targets")).toHaveLength(1));

    if (start === "newly selected") {
      const sulfate = input(4);
      sulfate.focus();
      sulfate.value = "120,5";
      sulfate.setSelectionRange(3, 3);
      sulfate.dispatchEvent(new Event("input"));
      await vi.waitFor(() =>
        expect(editor.querySelector(".diagnosis")?.textContent).toContain("Outside tolerance"),
      );
      expect(editor.querySelector(".author-preview")).toBeTruthy();
      expect(input(4)).toBe(sulfate);
      expect(root.activeElement).toBe(sulfate);
      expect(sulfate.selectionStart).toBe(3);
      firstDiagnosis.resolve({});
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(editor.querySelector(".diagnosis")?.textContent).toContain("Outside tolerance");
    }
    expect(requests("/set_water_targets")).toHaveLength(0);
    await save();
    const values = { sodium: 0, sulfate: start === "saved" ? 40.5 : 120.5 };
    await vi.waitFor(() => expect(requests("/set_water_targets")).toHaveLength(1));
    expect(requests("/set_water_targets")[0][0]).toEqual({
      type: "brewery/recipes/set_water_targets",
      recipe_id: recipe.recipe.id,
      expected_revision: recipe.revision,
      values,
    });
    await vi.waitFor(() => expect(editor.querySelector("form")).toBeNull());
    await expand(true);
    expect(input(2).value).toBe("0");
    expect(input(4).value).toBe(String(values.sulfate));
  },
);

it("shows no description gap before choosing a science water target", async () => {
  const { editor, expand, choose, requests } = await mountWaterProfileEditor(undefined, {
    noTarget: true,
  });
  await expand(true);
  expect(editor.querySelector(".summary-description")).toBeNull();
  await choose(0);
  expect(editor.querySelector(".summary-description")).toBeTruthy();
  expect(requests("/set_water_targets")).toHaveLength(0);
});

it.each(["keyboard", "touch", "focus moved"] as const)(
  "applies the second same-name author composition with %s activation",
  async (activation) => {
    const { editor, expand, tab, input, requests } = await mountWaterProfileEditor(undefined, {
      duplicateAuthor: true,
    });
    await expand(true);
    await tab("Custom");
    const selector = editor.querySelector<HTMLElement & { options: { label: string }[] }>(
      ".author ha-select",
    )!;
    expect(selector.options.map(({ label }) => label)).toEqual([
      "Sparge water (1)",
      "Sparge water (2)",
    ]);
    selector.dispatchEvent(new CustomEvent("selected", { detail: { value: 1 } }));
    await nextTick();
    const button = editor.querySelector<HTMLElement>(".author-preview ha-button")!;
    const customTab = editor.querySelector<HTMLElement>('ha-tab-group-tab[panel="custom"]')!;
    const root = editor.getRootNode() as ShadowRoot;
    const field = input(0);
    button.focus();
    if (activation === "focus moved") field.focus();
    button.dispatchEvent(
      new PointerEvent("click", {
        bubbles: true,
        detail: activation === "touch" ? 1 : 0,
        pointerType: activation === "touch" ? "touch" : "",
      }),
    );
    await nextTick();
    const expectedFocus = { keyboard: customTab, touch: null, "focus moved": field };
    expect(root.activeElement).toBe(expectedFocus[activation]);
    expect(editor.querySelector(".author-preview")).toBeNull();
    expect(input(4).value).toBe("42");
    expect(requests("/set_water_targets")).toHaveLength(0);
  },
);

it("retains raw water input during tab visits and replaces it on explicit profile choice", async () => {
  const { editor, expand, tab, save, saveButton, choose, input, requests } =
    await mountWaterProfileEditor();
  await expand(true);
  await tab("History");
  await save();
  expect(requests("/set_water_targets")).toHaveLength(0);

  await expand(true);
  await tab("Custom");
  expect(input(0).value).toBe("80.005");
  input(4).value = ",";
  input(4).dispatchEvent(new Event("input"));
  await nextTick();
  input(4).dispatchEvent(new Event("focusout", { bubbles: true }));
  await nextTick();
  expect(input(4).closest(".decimal")?.querySelector("[role=alert]")?.textContent).toBe(
    "Enter a number",
  );
  input(4).value = "-1";
  input(4).dispatchEvent(new Event("input"));
  await nextTick();
  expect(input(4).closest(".decimal")?.querySelector("[role=alert]")?.textContent).toBe(
    "At least 0 mg/l",
  );
  input(4).value = ",";
  input(4).dispatchEvent(new Event("input"));
  for (const name of ["Science", "History"]) {
    await tab(name);
    expect(saveButton().disabled).toBe(true);
    expect(editor.querySelector(".save-reason")?.textContent).toContain("Check the concentrations");
    await save();
    editor.querySelector<HTMLElement>(".save-reason ha-button")!.click();
    await vi.waitFor(() =>
      expect((input(4).getRootNode() as ShadowRoot).activeElement).toBe(input(4)),
    );
    expect(input(4).value).toBe(",");
    expect(input(4).getAttribute("aria-invalid")).toBe("true");
  }
  expect(requests("/set_water_targets")).toHaveLength(0);

  await tab("History");
  await choose(0);
  expect(editor.querySelector(".save-reason")).toBeNull();
  expect(saveButton().disabled).toBe(false);
  await tab("Custom");
  expect(input(0).value).toBe("51");
  expect(input(4).value).toBe("700");
  expect(requests("/diagnose_water_targets")).toHaveLength(0);
  input(4).value = "120,5";
  input(4).dispatchEvent(new Event("input"));
  await tab("Science");
  await save();
  await vi.waitFor(() => expect(requests("/set_water_targets")).toHaveLength(1));
  expect(requests("/set_water_targets")[0][0].values).toEqual({
    calcium: 51,
    magnesium: 5,
    sodium: 0,
    chloride: 0,
    sulfate: 120.5,
    bicarbonate: 61,
  });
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

it.each([
  [{ nonAdmin: true }, "Pale hoppy", ["80.005", "—", "—", "50", "150", "—"]],
  [{ nonAdmin: true, custom: true }, "Custom composition", ["—", "—", "0", "—", "40.5", "—"]],
  [{ nonAdmin: true, noTarget: true }, "Not set", []],
] as const)(
  "shows saved goals and editing actions to a non-admin",
  async (options, title, values) => {
    const { overview, toggle, requests } = await mountWaterProfileEditor(undefined, options);
    expect(overview()?.textContent).toContain(title);
    expect([...overview()!.querySelectorAll("dd")].map((item) => item.textContent)).toEqual(values);
    expect(toggle()).toBeTruthy();
    expect(requests("/set_water_targets")).toHaveLength(0);
  },
);

it("retains a collapsed invalid water draft until explicit cancellation", async () => {
  const { card, callWS, editor, overview, toggle, expand, tab, input, requests } =
    await mountWaterProfileEditor(undefined, { duplicateAuthor: true });
  await expand(true);
  await tab("Custom");
  const sulfate = input(4);
  sulfate.value = ",";
  sulfate.dispatchEvent(new Event("input"));
  const author = editor.querySelector<HTMLElement & { value: number }>(".author ha-select")!;
  author.dispatchEvent(new CustomEvent("selected", { detail: { value: 1 } }));
  await nextTick();
  await expand(false);
  expect(editor.querySelector("[hidden][inert] form")).toBeTruthy();
  expect(overview()?.textContent).toContain("80.005");
  expect(overview()?.textContent).toContain("There are unsaved changes");
  card.hass = { callWS, language: "ru", user: { is_admin: true } };
  await nextTick();
  await expand(true);
  expect(overview()).toBeNull();
  expect(input(4)).toBe(sulfate);
  expect(sulfate.value).toBe(",");
  expect(author.value).toBe(1);
  editor.querySelector<HTMLElement>(".actions ha-button[appearance=plain]")!.click();
  await nextTick();
  await vi.waitFor(() => expect((editor.getRootNode() as ShadowRoot).activeElement).toBe(toggle()));
  await expand(true);
  expect(input(4)).toBeUndefined();
  await tab("Свой");
  expect(input(4).value).toBe("150");
  expect(requests("/set_water_targets")).toHaveLength(0);
});

it("retains a rejected water draft and waits for a fresh read after explicit retry", async () => {
  const reply = Promise.withResolvers<void>();
  const readBack = Promise.withResolvers<void>();
  const write = vi.fn().mockReturnValueOnce(reply.promise).mockResolvedValueOnce(undefined);
  const { editor, overview, toggle, expand, tab, choose, save, saveButton, requests } =
    await mountWaterProfileEditor(write, { readBack: () => readBack.promise });
  await expand(true);
  await tab("History");
  await choose(0);
  await save();
  expect(saveButton().disabled).toBe(true);
  expect(toggle().disabled).toBe(true);
  await save();
  expect(write).toHaveBeenCalledTimes(1);
  reply.reject({ code: "invalid_water_targets" });
  await vi.waitFor(() => expect(editor.querySelector("[role=alert]")).toBeTruthy());
  expect(saveButton().disabled).toBe(false);
  expect(write).toHaveBeenCalledTimes(1);
  await save();
  expect(saveButton().disabled).toBe(true);
  expect(overview()).toBeNull();
  readBack.resolve();
  await vi.waitFor(() => expect(overview()?.textContent).toContain("Pilsen"));
  const attempts = requests("/set_water_targets");
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
});

it("keeps an unknown water result locked after a reconnect read overtakes the commit", async () => {
  const acknowledgement = Promise.withResolvers<void>();
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: vi.fn(async () => async () => {}),
  });
  let commitLater!: () => void;
  const { editor, overview, expand, tab, choose, save, saveButton, requests } =
    await mountWaterProfileEditor(
      async (_message, commit) => {
        commitLater = commit;
        await acknowledgement.promise;
      },
      { connection },
    );
  await expand(true);
  await tab("History");
  await choose(0);
  await save();
  connection.connected = false;
  connection.dispatchEvent(new Event("disconnected"));
  connection.connected = true;
  connection.dispatchEvent(new Event("ready"));
  await vi.waitFor(() => expect(requests("/get")).toHaveLength(2));
  acknowledgement.reject({ code: "unknown_error" });
  await vi.waitFor(() =>
    expect(editor.querySelector("[role=alert]")?.textContent).toContain(
      "The save was not confirmed",
    ),
  );
  expect(requests("/get")).toHaveLength(3);
  expect(saveButton().disabled).toBe(true);
  await save();
  expect(requests("/set_water_targets")).toHaveLength(1);
  commitLater();
  editor.querySelector<HTMLElement>(":scope > ha-button")!.click();
  await vi.waitFor(() => expect(overview()?.textContent).toContain("Pilsen"));
  expect(requests("/get")).toHaveLength(4);
  expect(requests("/set_water_targets")).toHaveLength(1);
});

it("keeps the original water draft on conflict after a lost reply and opens the new baseline after Cancel", async () => {
  const { editor, overview, expand, tab, choose, save, saveButton, requests, replaceWater, input } =
    await mountWaterProfileEditor(async () => {
      throw { code: "unknown_error" };
    });
  await expand(true);
  await tab("History");
  await choose(0);
  await save();
  await vi.waitFor(() =>
    expect(editor.querySelector("[role=alert]")?.textContent).toContain(
      "The save was not confirmed",
    ),
  );
  expect(saveButton().disabled).toBe(true);
  replaceWater();
  editor.querySelector<HTMLElement>(":scope > ha-button")!.click();
  await vi.waitFor(() =>
    expect(editor.querySelector("[role=alert]")?.textContent).toContain("The recipe changed"),
  );
  expect(editor.querySelector(".profile-summary")?.textContent).toContain("Pilsen");
  expect(saveButton().disabled).toBe(true);
  editor.querySelector<HTMLElement>(".actions ha-button[appearance=plain]")!.click();
  await vi.waitFor(() => expect(overview()?.textContent).toContain("99"));
  await expand(true);
  expect(input(0).value).toBe("99");
  expect(requests("/set_water_targets")).toHaveLength(1);
});

it("blocks another save when reconnect finds a newer water revision before the reply", async () => {
  const reply = Promise.withResolvers<void>();
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: vi.fn(async () => async () => {}),
  });
  const { editor, expand, tab, choose, save, saveButton, replaceWater, requests } =
    await mountWaterProfileEditor(() => reply.promise, { connection });
  await expand(true);
  await tab("History");
  await choose(0);
  await save();
  replaceWater();
  connection.connected = false;
  connection.dispatchEvent(new Event("disconnected"));
  connection.connected = true;
  connection.dispatchEvent(new Event("ready"));
  await vi.waitFor(() =>
    expect(editor.querySelector("[role=alert]")?.textContent).toContain("The recipe changed"),
  );
  expect(saveButton().disabled).toBe(true);
  await save();
  expect(requests("/set_water_targets")).toHaveLength(1);
  reply.reject({ code: "revision_conflict" });
});

it("allows Back while retaining an unanswered water write across reopening the recipe", async () => {
  const never = Promise.withResolvers<void>();
  const { card, callWS, replaceWater, expand, tab, choose, save, saveButton, requests } =
    await mountWaterProfileEditor(() => never.promise);
  const root = card.shadowRoot!;
  const back = () =>
    root.querySelector<HTMLElementTagNameMap["ha-button"]>(".navigation ha-button")!;
  await expand(true);
  await tab("History");
  await choose(0);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await save();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(saveButton().disabled).toBe(true);
    await save();
    expect(back().disabled).toBe(false);
    card.hass = { callWS, language: "en", user: undefined };
    await nextTick();
    back().click();
    await vi.advanceTimersByTimeAsync(0);
  } finally {
    vi.useRealTimers();
  }
  await vi.waitFor(() => root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click());
  await vi.waitFor(() =>
    expect(root.querySelector(".recipe-water [role=alert]")?.textContent).toContain(
      "The save was not confirmed",
    ),
  );
  const section = root.querySelector(".recipe-water")!;
  expect(section.querySelector(".profile-overview")?.textContent).toContain("Pale hoppy");
  expect(section.querySelector("ha-icon-button")).toBeNull();
  replaceWater();
  section.querySelector<HTMLElement>(":scope > ha-button")!.click();
  await vi.waitFor(() =>
    expect(section.querySelector(".profile-overview")?.textContent).toContain("99"),
  );
  card.hass = { callWS, language: "en", user: { is_admin: true } };
  await nextTick();
  const edit = section.querySelector<HTMLElementTagNameMap["ha-button"]>("ha-icon-button")!;
  expect(edit.disabled).toBe(false);
  edit.click();
  await vi.waitFor(() =>
    expect(section.querySelector<HTMLInputElement>('input[type="text"]')?.value).toBe("99"),
  );
  const reads = requests("/get").length;
  never.reject({ code: "revision_conflict" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(section.querySelector("[role=alert]")).toBeNull();
  expect(section.querySelector<HTMLInputElement>('input[type="text"]')?.value).toBe("99");
  expect(requests("/get")).toHaveLength(reads);
  expect(requests("/set_water_targets")).toHaveLength(1);
});

it("reconciles an unanswered water write and ignores its late acknowledgement", async () => {
  const acknowledgement = Promise.withResolvers<void>();
  const { overview, expand, tab, choose, save, requests } = await mountWaterProfileEditor(
    async (_message, commit) => {
      commit();
      await acknowledgement.promise;
    },
  );
  await expand(true);
  await tab("History");
  await choose(0);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await save();
    expect(overview()).toBeNull();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(overview()?.textContent).toContain("Pilsen");
    acknowledgement.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests("/get")).toHaveLength(2);
    expect(requests("/set_water_targets")).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["ack", "reconnect", "timeout", "refused"] as const)(
  "reconciles an accepted water write after the user becomes unavailable (%s)",
  async (scenario) => {
    const reply = Promise.withResolvers<void>();
    const readBack = Promise.withResolvers<void>();
    const connection = Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: vi.fn(async () => async () => {}),
    });
    const { card, callWS, editor, overview, toggle, expand, tab, choose, save, requests } =
      await mountWaterProfileEditor(() => reply.promise, {
        readBack: () => readBack.promise,
        connection,
      });
    const back = () =>
      card.shadowRoot!.querySelector<HTMLElementTagNameMap["ha-button"]>(".navigation ha-button")!;
    await expand(true);
    await tab("History");
    await choose(0);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await save();
      const reads = requests("/get").length;
      card.hass = { callWS, language: "en", user: undefined, connection };
      await nextTick();
      expect(editor.querySelector("form")).toBeNull();
      expect(toggle()).toBeNull();
      expect(back().disabled).toBe(true);
      expect(overview()?.textContent).toContain("Pale hoppy");

      if (scenario === "reconnect") {
        connection.connected = false;
        connection.dispatchEvent(new Event("disconnected"));
        connection.connected = true;
        connection.dispatchEvent(new Event("ready"));
        await vi.advanceTimersByTimeAsync(0);
      } else if (scenario === "timeout") {
        await vi.advanceTimersByTimeAsync(15_000);
      }
      const earlyReads = scenario === "reconnect" || scenario === "timeout" ? 1 : 0;
      expect(requests("/get")).toHaveLength(reads + earlyReads);
      expect(overview()?.textContent).toContain("Pale hoppy");
      if (scenario !== "timeout") expect(back().disabled).toBe(true);

      if (scenario === "timeout") {
        card.hass = { callWS, language: "en", user: { is_admin: true }, connection };
        await nextTick();
        expect(toggle().disabled).toBe(true);
        toggle().click();
        await nextTick();
        expect(editor.querySelector("form")).toBeNull();
        card.hass = { callWS, language: "en", user: undefined, connection };
      }
      if (scenario === "refused") reply.reject({ code: "invalid_water_targets" });
      else reply.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(requests("/get")).toHaveLength(reads + earlyReads + 1);
      if (scenario === "refused") {
        card.hass = { callWS, language: "en", user: { is_admin: true }, connection };
        await nextTick();
        expect(toggle().disabled).toBe(false);
        expect(overview()?.textContent).toContain("Pale hoppy");
        expect(requests("/set_water_targets")).toHaveLength(1);
        return;
      }
      expect(overview()?.textContent).toContain("Pale hoppy");
      expect(toggle()).toBeNull();
      readBack.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(overview()?.textContent).toContain("Pilsen");
      expect(editor.querySelector("form")).toBeNull();
      expect(toggle()).toBeNull();
      expect(back().disabled).toBe(false);
      expect(requests("/set_water_targets")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("keeps the water draft and its revision on a conflict, through loss of admin rights", async () => {
  const { card, callWS, editor, expand, tab, choose, save, saveButton, requests } =
    await mountWaterProfileEditor(async () => {
      throw { code: "revision_conflict" };
    });
  await expand(true);
  await tab("History");
  await choose(0);
  await save();
  await vi.waitFor(() =>
    expect(editor.querySelector("[role=alert]")?.textContent).toContain("The recipe changed"),
  );
  expect(editor.querySelector(".profile-summary")?.textContent).toContain("Pilsen");
  expect(saveButton().disabled).toBe(true);
  await save();
  expect(requests("/set_water_targets")[0][0]).toMatchObject({ expected_revision: 1 });
  expect(requests("/set_water_targets")).toHaveLength(1);
  card.hass = { callWS, language: "en", user: { is_admin: false } };
  await nextTick();
  expect(editor.querySelector("form")).toBeTruthy();
  expect(editor.querySelector(".profile-summary")?.textContent).toContain("Pilsen");
  expect(saveButton().disabled).toBe(true);
});

it("keeps the reopened water editor diagnosis when the closed editor responds late", async () => {
  const { editor, expand, tab, input, requests, firstDiagnosis } = await mountWaterProfileEditor();
  await expand(true);
  await tab("Custom");
  input(4).value = "149";
  input(4).dispatchEvent(new Event("input"));
  await vi.waitFor(() => expect(requests("/diagnose_water_targets")).toHaveLength(1));

  await expand(false);
  expect(editor.querySelector("[hidden][inert] form")).toBeTruthy();
  await expand(true);
  await tab("Custom");
  input(4).value = "120,5";
  input(4).dispatchEvent(new Event("input"));
  const status = () => editor.querySelector('.diagnosis [role="status"]')?.textContent;
  await vi.waitFor(() => expect(status()).toContain("Outside tolerance"));
  expect(requests("/diagnose_water_targets").map(([message]) => message)).toEqual([
    {
      type: "brewery/recipes/diagnose_water_targets",
      values: { calcium: 80.005, sulfate: 149, chloride: 50 },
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
        case "brewery/brews/get":
          return brewSnapshot({ batch_id: planned.batch_id, revision: 2, stage: status });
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
    const dateSummary = () => root.querySelector<HTMLTimeElement>(".batch-calendar time");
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

    await vi.waitFor(() => {
      expect(root.querySelector<HTMLTimeElement>(".historical-date time")?.dateTime).toBe(
        planned_at,
      );
      expect(root.querySelector("form")).toBeNull();
      expect(action()).toBeUndefined();
    });
    staleForm.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(callWS.mock.calls.filter(([{ type }]) => type === "brewery/batches/reschedule")).toEqual(
      [],
    );
  },
);

it.each(["start", "user unavailable", "late rejection", "late success"] as const)(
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
      card.hass = { ...client, user: is_admin ? { is_admin } : undefined };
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
      expect(root.querySelector<HTMLTimeElement>(".batch-calendar time")?.dateTime).toBe(date);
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
      scenario === "user unavailable"
        ? []
        : [
            {
              type: "brewery/batches/reschedule",
              batch_id,
              expected_revision: 1,
              planned_at: changed,
            },
          ];
    if (scenario !== "user unavailable") {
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

it.each(["same host", "late ACK", "lost ACK"])(
  "commits inline pH and keeps reverted cooling and the start barrier with %s",
  async (mode) => {
    const planned = {
      id: "batch-1",
      brew: { recipe_id: "stout", planned_at: "2026-12-10T10:15:00Z" },
    };
    let target = { lower: 5.2, upper: 5.6 };
    const cooling = { chiller_type: "immersion", use_prechiller: true };
    let revision = 1;
    const firstWrite = Promise.withResolvers<void>();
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
        case "brewery/batches/preview_grain":
          return noGrainPreview;
        case "brewery/batches/get":
          return {
            author_mash_ph: [{ step: "Mash", at: "start", value: 5.4 }],
            batch: { ...planned, clarifications: { ...cooling, mash_ph_target: target } },
            revision,
            recipe_revision: 1,
            water_plan_status: "accepted",
            start_form: { schema: [], data: {} },
            edit_form: {
              schema: [...mashPhFields, ...coolingSchema],
              data: {
                ...cooling,
                ...mashPhDefaults,
                mash_ph_lower: target.lower,
                mash_ph_upper: target.upper,
              },
            },
          };
        case "brewery/batches/set_mash_ph_target":
          target = request.mash_ph_target!;
          const acknowledged = ++revision;
          if (acknowledged === 2) await firstWrite.promise;
          return { batch: planned, revision: acknowledged };
        default:
          throw new Error(request.type);
      }
    });
    function mount() {
      const card = document.createElement("brewery-card") as CardElement;
      card.layout = "panel";
      card.preview = false;
      card.setConfig({ navigation_history: false });
      card.hass = {
        language: "en",
        callWS: callWS as HomeAssistant["callWS"],
        user: { id: `technology-handoff-${mode}`, is_admin: true },
      };
      document.body.append(card);
      return card;
    }
    let card = mount();
    let root = card.shadowRoot!;
    const input = (limit: string) =>
      root.querySelector<HTMLInputElement>(`input[id$="-mash_ph_${limit}"]`)!;
    const enter = (limit: string, value: string) => {
      input(limit).value = value;
      input(limit).dispatchEvent(new Event("input"));
    };
    const writes = () =>
      callWS.mock.calls
        .map(([r]) => r)
        .filter((r) => r.type === "brewery/batches/set_mash_ph_target");
    const focusout = (from: HTMLElement, to: HTMLElement) =>
      from.dispatchEvent(new FocusEvent("focusout", { relatedTarget: to, bubbles: true }));
    await vi.waitFor(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
    await vi.waitFor(() => expect(input("lower")).toBeTruthy());
    const tab = (name: string) => root.getElementById(`batch-tab-${name}`)!;
    const action = (name: string) => waterEditor(root).action(name);
    tab("technology").click();
    expect(writes()).toHaveLength(0);

    enter("lower", "5.25");
    focusout(input("lower"), input("upper"));
    await nextTick();
    expect(writes()).toHaveLength(0);
    enter("upper", "5.7");
    focusout(input("upper"), tab("overview"));
    tab("overview").click();
    await vi.waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({
      expected_revision: 1,
      mash_ph_target: { lower: 5.25, upper: 5.7 },
    });
    expect(action("Start brew").disabled).toBe(true);
    const selector = (name: string) =>
      [
        ...root.querySelectorAll<HTMLElement & { name: string; value: unknown }>("ha-selector"),
      ].find((element) => element.name === name);
    const coolingWrites = () =>
      callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/patch_cooling");
    tab("technology").click();
    await nextTick();
    expect(selector("use_prechiller")?.value).toBe(true);
    changeSelector(selector("chiller_type")!, "none");
    await nextTick();
    expect(selector("use_prechiller")).toBeUndefined();
    changeSelector(selector("chiller_type")!, "immersion");
    await nextTick();
    expect(selector("use_prechiller")?.value).toBe(true);
    expect(coolingWrites()).toHaveLength(0);
    tab("overview").click();
    await nextTick();
    expect(action("Start brew").disabled).toBe(true);
    if (mode !== "same host") {
      const surface = root.querySelector(".card");
      const previous = card;
      card = mount();
      previous.remove();
      root = card.shadowRoot!;
      await vi.waitFor(() => expect(root.querySelector(".card")).toBe(surface));
      expect(previous.shadowRoot!.querySelector(".card")).toBeNull();
      expect(root.querySelector(".initial")).toBeNull();
      expect(action("Start brew").disabled).toBe(true);
      expect(writes()).toHaveLength(1);
    }
    if (mode === "lost ACK") {
      firstWrite.reject({ code: 3, message: "Connection lost" });
      await vi.waitFor(() => expect(action("Check the plan")).toBeTruthy());
      expect(action("Start brew").disabled).toBe(true);
      action("Check the plan").click();
    } else firstWrite.resolve();
    await vi.waitFor(() => expect(action("Start brew").disabled).toBe(false));
    expect(writes()).toHaveLength(1);
    expect(coolingWrites()).toHaveLength(0);
    const saved =
      callWS.mock.results[
        callWS.mock.calls.findLastIndex(([r]) => r.type === "brewery/batches/get")
      ].value;
    expect(await saved).toMatchObject({ batch: { clarifications: cooling } });
    expect(selector("chiller_type")?.value).toBe("immersion");
    expect(selector("use_prechiller")?.value).toBe(true);

    tab("technology").click();
    input("lower").focus();
    enter("lower", "5.3");
    const restore = root.querySelector<HTMLElement>(
      'section[aria-label="Target pH"] ha-icon-button',
    )!;
    const pointer = new Event("pointerdown", { cancelable: true, bubbles: true });
    restore.dispatchEvent(pointer);
    expect(pointer.defaultPrevented).toBe(true);
    focusout(input("lower"), restore);
    restore.click();
    await vi.waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]).toMatchObject({
      expected_revision: 2,
      mash_ph_target: { lower: 5.2, upper: 5.6 },
    });
    focusout(input("lower"), tab("overview"));
    tab("overview").click();
    await vi.waitFor(() => expect(action("Start brew").disabled).toBe(false));
    expect(writes()).toHaveLength(2);

    tab("technology").click();
    enter("lower", "5.7");
    focusout(input("lower"), input("upper"));
    await nextTick();
    expect(input("lower").getAttribute("aria-invalid")).toBe("false");
    const reference = input("upper")
      .closest("form")!
      .querySelector<HTMLElement>("ha-expansion-panel")!;
    expect(reference).toBeTruthy();
    focusout(input("upper"), mode === "same host" ? reference : tab("overview"));
    await nextTick();
    expect(input("lower").getAttribute("aria-invalid")).toBe("true");
    expect(input("upper").getAttribute("aria-invalid")).toBe("true");
    expect(input("lower").closest("form")?.querySelector('[role="alert"]')?.textContent).toContain(
      "Minimum must be less",
    );
    expect(writes()).toHaveLength(2);
    enter("lower", "5.2");
    enter("upper", "invalid");
    focusout(input("upper"), tab("overview"));
    tab("overview").click();
    await nextTick();
    expect(action("Start brew").disabled).toBe(true);
    expect(writes()).toHaveLength(2);
    tab("technology").click();
    action("Cancel").click();
    await vi.waitFor(() => expect(action("Start brew").disabled).toBe(false));
    expect(writes()).toHaveLength(2);
  },
);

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
  let rejectCoolingRefresh = false;
  let coolingReadError = false;
  let coolingReadGate: Promise<void> | undefined;
  const volumes: {
    mash_water_volume: number;
    sparge_water_volume: number;
    sparge_water_reserve_volume?: number;
  } = { mash_water_volume: 18.5, sparge_water_volume: 0 };
  let recipeRevision = 1;
  let rejectNextRead = false;
  let startAvailable = true;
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
      changes?: { chiller_type?: string; use_prechiller?: boolean };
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
        case "brewery/batches/patch_cooling":
          if (externalCoolingChange) {
            externalCoolingChange = false;
            revision++;
            cooling = { chiller_type: "plate", use_prechiller: false };
            rejectNextRead = true;
            throw { code: "planning_conflict" };
          }
          cooling = { ...cooling, ...request.changes };
          if (rejectCoolingRefresh) {
            rejectCoolingRefresh = false;
            coolingReadError = true;
          }
          return { batch: { ...planned, clarifications: cooling }, revision: ++revision };
        case "brewery/batches/get":
          if (waterRejectionNeedsRead) {
            waterRejectionNeedsRead = false;
            await rereadAfterWaterRejection.promise;
          }
          if (coolingReadError) {
            coolingReadError = false;
            throw { code: "planning_unavailable" };
          }
          if (coolingReadGate) await coolingReadGate;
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
            start_form: startAvailable
              ? {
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
                              value: "stevenson_reeves_s1500",
                              label_key: "instruments.stevenson_reeves_s1500.title",
                            },
                            {
                              value: "refractometer_brix_atc_32",
                              label_key: "instruments.refractometer_brix_atc_32.title",
                            },
                            {
                              value: "ph818",
                              label_key: "instruments.ph818.title",
                            },
                            {
                              value: "new_profile",
                              label: "New instrument profile",
                              label_key: "instruments.new_profile.title",
                            },
                          ],
                        },
                      },
                    },
                  ],
                }
              : undefined,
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
  const socket = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  const startHass = (isAdmin: boolean): HomeAssistant => ({
    language: "en",
    callWS: callWS as HomeAssistant["callWS"],
    user: { id: "brew-0171", is_admin: isAdmin },
    connection: socket,
    config: { time_zone: "Europe/Riga" },
    locale: { number_format: "language", time_format: "24" },
  });
  const mountStartCatalog = (isAdmin = true) => {
    const card = document.createElement("brewery-card") as CardElement;
    card.layout = "panel";
    card.preview = false;
    card.setConfig({ navigation_history: false });
    card.hass = startHass(isAdmin);
    document.body.append(card);
    return card;
  };
  const card = mountStartCatalog();
  let root = card.shadowRoot!;
  const button = (label: string) =>
    [
      ...root.querySelectorAll<HTMLElement>(
        "button, ha-button, ha-icon-button, ha-dropdown-item, ha-tab-group-tab",
      ),
    ].find((element) => (element.getAttribute("label") ?? element.textContent?.trim()) === label);
  const click = async (label: string) => {
    await vi.waitFor(() => {
      expect(button(label), label).toBeDefined();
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
    expect(tables.length).toBeGreaterThan(0);
    const table = tables[tables.length - 1]!;
    expect(
      Array.from(table.querySelectorAll("thead th"), (cell) =>
        (cell.firstElementChild ?? cell).textContent?.trim(),
      ),
    ).toEqual(["Salt", "Mash", "Sparge"]);
    expect(
      Array.from(table.querySelectorAll("tbody tr"), (row) =>
        Array.from(row.children, (cell) => (cell.lastElementChild ?? cell).textContent?.trim()),
      ),
    ).toEqual([
      [
        "Calcium chloride dihydrate",
        "1.3",
        { "2.5": "0.18", "3.5": "0.25", refreshed: "0.26" }[variant],
      ],
    ]);
    const profiles = Array.from(root.querySelectorAll(".ions")).slice(variant === "3.5" ? -1 : -2);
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
    await vi.waitFor(() => checkMineralization(rejected ? "2.5" : "refreshed"));
    if (rejected) {
      enter("sparge_water_reserve_volume", "3,5");
      await nextTick();
      expect(root.querySelector(".water-warning")).toBeNull();
      expect((button("Save water preparation") as HTMLButtonElement).disabled).toBe(true);
      await vi.waitFor(() => checkMineralization("3.5"));
    }
    const requests = (type: string) =>
      callWS.mock.calls.filter(([request]) => request.type === type);
    const readsBeforeSave = requests("brewery/batches/get").length;
    const writesBeforeSave = requests("brewery/batches/set_water_volumes").length;
    const previewsBeforeSave = requests("brewery/batches/preview_draft_water_plan").length;
    await click("Save water preparation");
    if (rejected) {
      await vi.waitFor(() => {
        expect(root.textContent).toContain("The water plan is out of date.");
        expect(requests("brewery/batches/get")).toHaveLength(readsBeforeSave + 1);
      });
      rereadAfterWaterRejection.resolve();
      expect(requests("brewery/batches/get")).toHaveLength(readsBeforeSave + 1);
      expect(root.querySelector("#batch-panel-technology table")).toBeNull();
      expect(root.querySelector(".ions")).toBeNull();
      expect(root.querySelector(".water-warning")).toBeNull();
      expect(input("mash_water_volume").value).toBe("18.5");
      expect(input("sparge_water_volume").value).toBe("0");
      expect(input("sparge_water_reserve_volume").value).toBe("3,5");
      expect(button("Save water preparation")).toHaveProperty("disabled", true);
      expect(requests("brewery/batches/preview_draft_water_plan")).toHaveLength(previewsBeforeSave);
      await vi.waitFor(() => checkMineralization("refreshed"));
      expect(root.querySelector(".ions")?.closest("ha-expansion-panel")).toHaveProperty(
        "expanded",
        false,
      );
      expect(requests("brewery/batches/preview_draft_water_plan")).toHaveLength(
        previewsBeforeSave + 1,
      );
      await click("Save water preparation");
      const writes = requests("brewery/batches/set_water_volumes");
      expect(
        writes.slice(writesBeforeSave).map(([request]) => request.mineralization?.confirmation),
      ).toEqual([quotes[3.5].confirmation, freshQuote.confirmation]);
    }
    await vi.waitFor(() => expect(root.textContent).toContain("Water plan accepted"));
    checkMineralization("refreshed");
    expect(
      root.querySelector("#batch-panel-technology table")?.closest("ha-expansion-panel"),
    ).toHaveProperty("expanded", false);
    expect(root.querySelector(".water-volumes div:last-child dd")?.textContent).toBe("3.5 L");
  };

  await openPlanFromCatalog(root);
  await vi.waitFor(() => expect(input("sparge_water_volume")?.value).toBe(""));
  checkDateField();
  expect(input("mash_water_volume")).toBeNull();
  expect(input("sparge_water_reserve_volume")).toBeNull();
  enter("planned_at", "2026-12-09T14:00");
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
  expect(chiller()).toBeUndefined();
  expect(prechiller()).toBeUndefined();
  await confirm();
  expect(callWS).toHaveBeenCalledWith({
    type: "brewery/batches/create",
    recipe_id: "stout",
    expected_recipe_revision: 1,
    planned_at: "2026-12-09T14:00:00+02:00",
    mash_water_volume: 20,
    sparge_water_volume: 0,
    sparge_water_reserve_volume: 2,
    grain_conditioning: 2,
    use_prechiller: false,
  });

  await vi.waitFor(() => expect(root.querySelector("time")).toBeTruthy());
  expect(root.getElementById("batch-tab-technology")?.getAttribute("aria-selected")).toBe("true");
  const time = root.querySelector("time")!;
  expect(time.dateTime).toBe("2026-12-09T12:00:42Z");
  expect(time.textContent).toContain("14:00");
  expect(time.textContent).not.toContain("14:00:42");
  expect(root.textContent).not.toContain("Europe/Riga");
  expect(
    [...root.querySelectorAll(".water-volumes div")].map((row) => [
      row.querySelector("dt")?.textContent?.trim(),
      row.querySelector("dd")?.textContent,
    ]),
  ).toEqual([
    ["Mash", "18.5 L"],
    ["Sparge", "0 L"],
    ["Reserve", "Unknown"],
  ]);

  await click("Add water preparation");
  expect(input("sparge_water_volume").value).toBe("0");
  expect(input("sparge_water_reserve_volume").value).toBe("");
  expect(button("Save water preparation")).toHaveProperty("disabled", true);
  await click("Discard changes");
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
  await click("Cancel mineralization editing");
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
  expect(root.querySelectorAll("#batch-panel-overview form input")).toHaveLength(1);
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
  await calculateAndAccept("Edit water preparation", true);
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
      calculation: { preferred_forms: expect.arrayContaining([salt]) },
    },
  });

  expect(root.textContent).not.toContain("Freeze ice for the pre-chiller");
  const coolingWrites = () =>
    callWS.mock.calls
      .map(([request]) => request)
      .filter(({ type }) => type === "brewery/batches/patch_cooling");
  await click("Technology");
  expect(chiller()?.value).toBe("unspecified");
  expect(prechiller()?.value).toBe(false);
  rejectCoolingRefresh = true;
  changeSelector(chiller()!, "none");
  const noChiller = {
    type: "brewery/batches/patch_cooling",
    batch_id: "batch-1",
    expected_revision: 5,
    changes: { chiller_type: "none" },
  };
  await vi.waitFor(() => expect(root.textContent).toContain("Save outcome is unknown"));
  expect(prechiller()).toBeUndefined();
  const coolingStatus = button("Check the plan")!.closest('[role="alert"]');
  expect(coolingStatus?.querySelectorAll("ha-button")).toHaveLength(1);
  expect(coolingStatus?.textContent).not.toContain("Cancel");
  expect(coolingWrites()).toEqual([noChiller]);
  root.getElementById("batch-tab-overview")!.click();
  await nextTick();
  expect(button("Start brew")).toHaveProperty("disabled", true);
  const retryRead = Promise.withResolvers<void>();
  coolingReadGate = retryRead.promise;
  await click("Check the plan");
  expect(button("Start brew")).toHaveProperty("disabled", true);
  expect(coolingWrites()).toEqual([noChiller]);
  retryRead.resolve();
  coolingReadGate = undefined;
  await vi.waitFor(() => expect(button("Check the plan")).toBeUndefined());
  expect(coolingWrites()).toEqual([noChiller]);
  expect(chiller()?.value).toBe("none");
  expect(root.textContent).toContain("Water plan accepted");

  changeSelector(chiller()!, "immersion");
  await vi.waitFor(() => expect(coolingWrites()).toHaveLength(2));
  expect(coolingWrites()[1]).toMatchObject({
    expected_revision: 6,
    changes: { chiller_type: "immersion" },
  });
  await vi.waitFor(() => expect(prechiller()?.value).toBe(false));

  externalCoolingChange = true;
  changeSelector(chiller()!, "counterflow");
  await vi.waitFor(() => expect(button("Check the plan")).toBeDefined());
  await click("Check the plan");
  await vi.waitFor(() => expect(button("Retry")).toBeDefined());
  await click("Check the plan");
  await vi.waitFor(() => expect(button("Check the plan")).toBeUndefined());
  expect(coolingWrites()).toHaveLength(3);
  expect(chiller()?.value).toBe("counterflow");
  await click("Cancel");
  expect(chiller()?.value).toBe("plate");

  await click("Edit water preparation");
  enter("sparge_water_reserve_volume", "4");
  changeSelector(prechiller()!, true);
  await vi.waitFor(() => expect(root.textContent).toContain("Freeze ice for the pre-chiller"));
  expect(coolingWrites()[3]).toMatchObject({
    expected_revision: 8,
    changes: { use_prechiller: true },
  });
  expect(input("sparge_water_reserve_volume").value).toBe("4");
  await click("Discard changes");
  expect(root.textContent).toContain("Water plan accepted");
  checkMineralization("refreshed");

  await click("Start brew");
  expect(root.textContent).toContain("Choose instruments for the entire brew");
  type InstrumentList = HTMLElement & {
    value: string[];
    selector: {
      select: { mode: string; multiple: boolean; options: { value: string; label: string }[] };
    };
  };
  const groupPanels = () => [
    ...root.querySelectorAll<ExpansionPanel>(".instruments ha-expansion-panel"),
  ];
  const instrumentList = (name: string) =>
    root.querySelector<InstrumentList>(`.instruments ha-selector[name="${name}"]`)!;
  const counts = () => groupPanels().map(({ secondary }) => secondary);
  const expectInstrumentLabels = () => {
    expect(groupPanels().map(({ header }) => header)).toEqual([
      "Hydrometers",
      "Refractometers",
      "pH meters",
    ]);
    const hydrometers = instrumentList("hydrometer").selector.select;
    expect(hydrometers).toMatchObject({ mode: "list", multiple: true });
    expect(hydrometers.options.map(({ label }) => label)).toEqual([
      "Vinoferm 013.007.0",
      "Stevenson Reeves S1500",
    ]);
    expect(
      instrumentList("refractometer").selector.select.options.map(({ label }) => label),
    ).toEqual(["RHB-32 ATC"]);
    expect(instrumentList("instruments").selector.select.options.map(({ label }) => label)).toEqual(
      ["New instrument profile"],
    );
  };
  const choose = async (group: string, value: string[]) => {
    instrumentList(group).dispatchEvent(new CustomEvent("value-changed", { detail: { value } }));
    await nextTick();
  };
  const toggleGroup = async (index: number) => {
    const panel = groupPanels()[index];
    panel.shadowRoot!.querySelector("button")!.click();
    panel.dispatchEvent(
      new CustomEvent("expanded-changed", { detail: { expanded: panel.expanded } }),
    );
    await nextTick();
  };
  await vi.waitFor(expectInstrumentLabels);
  expect(groupPanels().map(({ expanded }) => expanded)).toEqual([false, false, false]);
  expect(counts()).toEqual(["0 of 2", "0 of 1", "0 of 1"]);
  await toggleGroup(0);
  await toggleGroup(1);
  await toggleGroup(2);
  expect(groupPanels().map(({ expanded }) => expanded)).toEqual([true, true, true]);
  await choose("hydrometer", ["hydrometer_sg_20c", "stevenson_reeves_s1500", "hydrometer_sg_20c"]);
  expect(counts()).toEqual(["2 of 2", "0 of 1", "0 of 1"]);
  await choose("refractometer", ["refractometer_brix_atc_32", "hydrometer_sg_20c"]);
  await choose("ph_meter", ["ph818"]);
  await choose("instruments", ["new_profile"]);
  await toggleGroup(0);
  expect(counts()).toEqual(["2 of 2", "1 of 1", "1 of 1"]);
  expect(groupPanels().map(({ expanded }) => expanded)).toEqual([false, true, true]);
  await toggleGroup(0);
  expect(instrumentList("hydrometer").value).toEqual([
    "hydrometer_sg_20c",
    "stevenson_reeves_s1500",
  ]);
  await choose("hydrometer", ["stevenson_reeves_s1500"]);
  expect(counts()).toEqual(["1 of 2", "1 of 1", "1 of 1"]);
  expect(instrumentList("refractometer").value).toEqual(["refractometer_brix_atc_32"]);
  expect(instrumentList("instruments").value).toEqual(["new_profile"]);
  await choose("refractometer", []);
  expect(counts()).toEqual(["1 of 2", "0 of 1", "1 of 1"]);
  expect(instrumentList("ph_meter").value).toEqual(["ph818"]);
  await toggleGroup(0);
  const groupBeforeReconnect = groupPanels()[0];
  const readsBeforeReconnect = callWS.mock.calls.filter(
    ([r]) => r.type === "brewery/batches/get",
  ).length;
  socket.connected = false;
  socket.dispatchEvent(new Event("disconnected"));
  await nextTick();
  expect(root.querySelector("form .confirm")).toHaveProperty("disabled", true);
  socket.connected = true;
  socket.dispatchEvent(new Event("ready"));
  await vi.waitFor(() =>
    expect(root.querySelector("form .confirm")).toHaveProperty("disabled", false),
  );
  expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/get")).toHaveLength(
    readsBeforeReconnect + 1,
  );
  expect(groupPanels()[0]).toBe(groupBeforeReconnect);
  expect(groupPanels().map(({ expanded }) => expanded)).toEqual([false, true, true]);
  expect(counts()).toEqual(["1 of 2", "0 of 1", "1 of 1"]);
  expect(instrumentList("ph_meter").value).toEqual(["ph818"]);
  expect(instrumentList("instruments").value).toEqual(["new_profile"]);
  const readsBeforeReplacement = callWS.mock.calls.filter(
    ([r]) => r.type === "brewery/batches/get",
  ).length;
  card.remove();
  onTestFinished(() => {
    card.hass = { ...card.hass, user: { id: "disposed-start-card", is_admin: false } };
  });
  let mountedStartCard = mountStartCatalog();
  root = mountedStartCard.shadowRoot!;
  await vi.waitFor(() =>
    expect(root.querySelector("form .confirm")).toHaveProperty("disabled", false),
  );
  expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/get")).toHaveLength(
    readsBeforeReplacement + 1,
  );
  expect(groupPanels()[0]).toBe(groupBeforeReconnect);
  expect(groupPanels().map(({ expanded }) => expanded)).toEqual([false, true, true]);
  expect(counts()).toEqual(["1 of 2", "0 of 1", "1 of 1"]);
  expect(instrumentList("ph_meter").value).toEqual(["ph818"]);
  expect(instrumentList("instruments").value).toEqual(["new_profile"]);
  const startReads = () =>
    callWS.mock.calls.filter(([request]) => request.type === "brewery/batches/get").length;
  const assertCleanSelection = () => {
    expect(counts()).toEqual(["0 of 2", "0 of 1", "0 of 1"]);
    expect(groupPanels().map(({ expanded }) => expanded)).toEqual([false, false, false]);
    expect(instrumentList("ph_meter").value).toEqual([]);
  };
  const rereadStart = async () => {
    const before = callWS.mock.calls.length;
    socket.connected = false;
    socket.dispatchEvent(new Event("disconnected"));
    socket.connected = true;
    socket.dispatchEvent(new Event("ready"));
    await vi.waitFor(() => expect(button("Retry")).toBeUndefined());
    const requests = callWS.mock.calls.slice(before).map(([request]) => request.type);
    expect(requests.filter((type) => type === "brewery/batches/get")).toHaveLength(1);
    expect(
      requests.filter((type) => type === "brewery/batches/preview_grain").length,
    ).toBeLessThanOrEqual(1);
    expect(
      requests.every(
        (type) => type === "brewery/batches/get" || type === "brewery/batches/preview_grain",
      ),
    ).toBe(true);
  };
  startAvailable = false;
  await rereadStart();
  expect(groupPanels()).toHaveLength(0);
  startAvailable = true;
  await rereadStart();
  expect(groupPanels()).toHaveLength(0);
  await click("Start brew");
  assertCleanSelection();
  await choose("ph_meter", ["ph818"]);

  const replaceStartCard = async (isAdmin: boolean) => {
    const before = startReads();
    const previous = mountedStartCard;
    previous.remove();
    onTestFinished(() => {
      previous.hass = { ...startHass(false), user: { id: "disposed-start-card", is_admin: false } };
    });
    mountedStartCard = mountStartCatalog(isAdmin);
    root = mountedStartCard.shadowRoot!;
    await vi.waitFor(() => expect(root.querySelector("#batch-tab-overview")).toBeTruthy());
    expect(startReads()).toBe(before + 1);
    expect(groupPanels()).toHaveLength(0);
  };
  startAvailable = false;
  await replaceStartCard(false);
  startAvailable = true;
  mountedStartCard.hass = startHass(true);
  await nextTick();
  await replaceStartCard(true);
  await click("Start brew");
  assertCleanSelection();
  await choose("ph_meter", ["ph818"]);
  await click("Cancel");
  expect(
    callWS.mock.calls.filter(([request]) => request.type === "brewery/batches/start"),
  ).toHaveLength(0);
  await click("Start brew");
  assertCleanSelection();
  await confirm();
  expect(callWS).toHaveBeenCalledWith(
    expect.objectContaining({ type: "brewery/batches/start", instruments: [] }),
  );
  await vi.waitFor(() => expect(root.textContent).toContain("The batch or recipe changed."));
  const confirmStart = root.querySelector("form .confirm");
  expect(confirmStart).toHaveProperty("disabled", true);
  expect(
    root.querySelector('form [data-code="ui.planning.status.outdated"]')?.textContent,
  ).toContain("The water plan is out of date.");
  await click("Cancel");
  const expectStaleStart = () => {
    const reasons = root.querySelector(".start-reasons");
    expect(
      reasons?.querySelector('[data-code="ui.planning.status.outdated"]')?.textContent,
    ).toContain("The water plan is out of date.");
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
  await choose("hydrometer", ["hydrometer_sg_20c"]);
  await choose("refractometer", ["refractometer_brix_atc_32"]);
  await choose("hydrometer", ["hydrometer_sg_20c", "stevenson_reeves_s1500"]);
  await choose("ph_meter", ["ph818"]);
  await choose("instruments", ["new_profile"]);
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
    instruments: [
      "hydrometer_sg_20c",
      "refractometer_brix_atc_32",
      "stevenson_reeves_s1500",
      "ph818",
      "new_profile",
    ],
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
  await vi.waitFor(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click();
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
    getRecipe?: () => unknown;
    history?: boolean;
    sessionUser?: string;
    connection?: HomeAssistant["connection"];
    readForm?: () => unknown;
  } = {},
) {
  const callWS = vi.fn(async (request: { type: string; expected_recipe_revision?: number }) => {
    switch (request.type) {
      case "brewery/recipes/list":
        return [recipeEntry(stout)];
      case "brewery/recipes/get":
        return options.getRecipe ? options.getRecipe() : stout;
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
      case "brewery/batches/preview_grain":
        return noGrainPreview;
      case "brewery/batches/create":
        return create();
      case "brewery/batches/get":
        return options.get ? options.get() : { batch: { id: "batch-1" }, revision: 1 };
      default:
        throw new Error(request.type);
    }
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
  if (options.sessionUser) {
    card.layout = "panel";
    card.setConfig({ navigation_history: Boolean(options.history) });
  }
  card.hass = {
    language: "en",
    connection: options.connection,
    callWS: callWS as HomeAssistant["callWS"],
    user: { id: options.sessionUser, is_admin: true },
    config: { time_zone: "Europe/Riga" },
    loadBackendTranslation: async () => (key) =>
      key === "component.brewery.exceptions.invalid_planning.message" ? "Invalid plan" : undefined,
  };
  const root = card.shadowRoot!;
  if (options.history) card.setConfig({ navigation_history: true });
  await openPlanFromCatalog(root);
  const confirm = () => root.querySelector<HTMLButtonElement>("form .confirm")!;
  await vi.waitFor(() => expect(confirm()).toBeTruthy());
  return { card, root, confirm, callWS };
}

function creationDraftKey(user: string) {
  return Object.keys(sessionStorage).find(
    (key) => key.startsWith("ha-brewery/planning:") && key.includes(user),
  )!;
}

function waterEditor(root: ShadowRoot) {
  function action(label: string) {
    return [...root.querySelectorAll<HTMLButtonElement>("ha-button, button, ha-icon-button")].find(
      (button) => (button.getAttribute("label") ?? button.textContent?.trim()) === label,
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

it.each([
  ["volumes_required", false, false, ["Enter all three water volumes"]],
  ["manual", true, false, ["Confirm the water volumes against the current recipe before starting"]],
  ["manual", false, true, []],
  ["manual", false, false, []],
  ["accepted", false, false, []],
  ["outdated", false, false, []],
  ["required", false, false, ["Water mineralization has not been saved"]],
  [
    "volumes_required",
    true,
    true,
    [
      "Confirm the water volumes against the current recipe before starting",
      "Enter all three water volumes",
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
      root
        .querySelector(
          '#batch-panel-overview [data-code="batch.messages.milling_selection_outdated"]',
        )
        ?.textContent?.includes("Milling selection was reset after the recipe changed") ?? false,
    ).toBe(grain);

    expect(
      [...root.querySelectorAll(".start-reasons [data-code] > span[aria-hidden]")].map((row) =>
        row.textContent?.trim(),
      ),
    ).toEqual(reasons);
    expect(
      action(
        status !== "volumes_required" || savedPlan
          ? "Edit water preparation"
          : "Add water preparation",
      ),
    ).toBeDefined();
    expect(
      action(
        status !== "volumes_required" || savedPlan
          ? "Add water preparation"
          : "Edit water preparation",
      ),
    ).toBeUndefined();
  },
);

it("waits for the latest grain preview across tabs and serializes grain writes", async () => {
  const planned = {
    batch_id: "grain-batch",
    recipe_id: "stout",
    recipe_name: "Dry stout",
    planned_at: "2026-12-19T12:00:00Z",
    status: "planned",
    revision: 1,
  };
  const previews: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];
  const firstWrite = Promise.withResolvers<void>();
  let indices: number[] | undefined;
  let percentage: number | undefined = 2;
  let revision = 1;
  let started = false;
  const callWS = vi.fn(
    async (request: {
      type: string;
      milling_indices?: number[];
      changes?: { milling_indices?: number[]; grain_conditioning?: number | null };
    }) => {
      switch (request.type) {
        case "brewery/recipes/list":
          return [recipeEntry(stout)];
        case "brewery/batches/list":
          return [planned];
        case "brewery/batches/get":
          return {
            batch: {
              id: planned.batch_id,
              brew: { recipe_id: planned.recipe_id, planned_at: planned.planned_at },
              clarifications: {
                milling_indices: indices,
                grain_conditioning:
                  percentage === undefined ? undefined : { value: percentage, unit: "%" },
              },
            },
            revision,
            recipe_revision: 1,
            water_plan_status: "accepted",
            edit_form: { schema: [], data: {} },
            start_form: { schema: [], data: {} },
          };
        case "brewery/batches/preview_grain": {
          if (request.milling_indices !== undefined) {
            const preview = Promise.withResolvers<void>();
            previews.push(preview);
            await preview.promise;
          }
          const selected = request.milling_indices ?? [0, 1];
          return {
            options: ["Vienna", "Pale ale"].map((name, index) => ({
              index,
              name,
              mass: { value: 4, unit: "kg" },
            })),
            grain: {
              has_grain: true,
              requires_milling: selected.length > 0,
              total_mass: { value: 8.35, unit: "kg" },
              milling_mass: { value: selected.length * 4, unit: "kg" },
            },
          };
        }
        case "brewery/batches/patch_grain":
          if (revision === 1) await firstWrite.promise;
          indices = request.changes?.milling_indices ?? indices;
          if (request.changes && "grain_conditioning" in request.changes)
            percentage = request.changes.grain_conditioning ?? undefined;
          return { batch: { id: planned.batch_id }, revision: ++revision };
        case "brewery/batches/start":
          started = true;
          return { batch: { id: planned.batch_id, brew: { recipe: stout } }, revision: ++revision };
        case "brewery/brews/get":
          return brewSnapshot({ stage: "preparation" });
        default:
          throw new Error(request.type);
      }
    },
  );
  const root = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
  const { action } = waterEditor(root);
  const tab = (name: string) => root.getElementById(`batch-tab-${name}`)!;
  const choices = () => [...root.querySelectorAll<HaCheckbox>("fieldset ha-checkbox")];
  const writes = () =>
    callWS.mock.calls.map(([r]) => r).filter((r) => r.type === "brewery/batches/patch_grain");
  await vi.waitFor(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
  await vi.waitFor(() => expect(choices()).toHaveLength(2));
  tab("technology").click();
  expect(writes()).toHaveLength(0);
  const mass = () => root.querySelector(".grain-summary dd")!;
  expect(mass().textContent).toContain("8 of 8 kg");
  const moisture = root.querySelector<HTMLInputElement>(".conditioning input")!;
  moisture.value = "101";
  moisture.dispatchEvent(new Event("input"));
  await nextTick();
  moisture.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  await nextTick();
  expect(mass().classList.contains("outdated")).toBe(false);
  expect(root.querySelector(".conditioning [role=alert]")?.textContent).toContain("100 %");
  expect(writes()).toHaveLength(0);
  action("Cancel").click();
  await nextTick();
  await vi.waitFor(() => expect(choices()).toHaveLength(2));
  choices()[0].click();
  choices()[1].click();
  await vi.waitFor(() => expect(previews).toHaveLength(2));
  expect(mass().classList.contains("outdated")).toBe(true);
  expect(mass().closest("section")?.textContent).not.toContain("Cancel");
  tab("overview").click();
  await nextTick();
  expect(action("Start brew").disabled).toBe(true);
  previews[0].resolve();
  await nextTick();
  expect(writes()).toHaveLength(0);
  vi.useFakeTimers();
  try {
    previews[1].resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes()).toHaveLength(1);
    const saving = () => mass().closest("section")?.querySelector("h3 [role=status]");
    await vi.advanceTimersByTimeAsync(499);
    expect(saving()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(saving()).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
  expect(writes()[0]).toMatchObject({
    expected_recipe_revision: 1,
    expected_revision: 1,
    changes: { milling_indices: [] },
  });
  expect(action("Start brew").disabled).toBe(true);

  tab("technology").click();
  const field = root.querySelector<HTMLInputElement>(".conditioning input")!;
  expect(field.disabled).toBe(false);
  field.value = "0";
  field.dispatchEvent(new Event("input"));
  expect(previews).toHaveLength(2);
  field.dispatchEvent(
    new FocusEvent("focusout", { bubbles: true, relatedTarget: tab("overview") }),
  );
  tab("overview").click();
  await vi.waitFor(() => expect(previews).toHaveLength(3));
  previews[2].resolve();
  await nextTick();
  expect(writes()).toHaveLength(1);
  firstWrite.resolve();
  await vi.waitFor(() => expect(writes()).toHaveLength(2));
  expect(writes()[1]).toMatchObject({
    expected_recipe_revision: 1,
    expected_revision: 2,
    changes: { grain_conditioning: 0 },
  });
  await vi.waitFor(() => expect(action("Start brew").disabled).toBe(false));
  action("Start brew").click();
  await vi.waitFor(() => expect(root.querySelector("form .confirm")).toBeTruthy());
  root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(started).toBe(true));
  expect(writes()).toHaveLength(2);
  expect(indices).toEqual([]);
  expect(percentage).toBe(0);
});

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
  const readForm = vi.fn(() =>
    batchCreateForm({
      schema: planningSchema,
      data: {
        planned_at: "2026-12-09T14:00:00",
        sparge_water_volume: 0,
        sparge_water_reserve_volume: 2,
      },
    }),
  );
  const { root, confirm, callWS } = await openBatchCreation(create, { readForm });
  waterEditor(root).enter("mash_water_volume", "21,5");
  await nextTick();
  confirm().click();
  await vi.waitFor(() => expect(root.textContent).toContain("Invalid plan"));
  expect(root.textContent).not.toContain("Create again despite duplicate risk");
  expect(create).toHaveBeenCalledOnce();
  expect(confirm().disabled).toBe(false);
  confirm().click();
  await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  const writes = callWS.mock.calls
    .map(([r]) => r)
    .filter((r) => r.type === "brewery/batches/create");
  expect(writes[0]).toMatchObject({ mash_water_volume: 21.5, sparge_water_volume: 0 });
  expect(writes[1]).toEqual(writes[0]);
  expect(readForm).toHaveBeenCalledOnce();
});

it("keeps the active plan and its create warning across detach and reattach", async () => {
  const submitted = Promise.withResolvers<never>();
  const create = vi
    .fn()
    .mockReturnValueOnce(submitted.promise)
    .mockResolvedValueOnce({ batch: { id: "batch-1" } });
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
  expect(confirm().closest("form")?.style.display).toBe("none");
  expect(create).toHaveBeenCalledOnce();
  const writes = () => callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/create");
  const [originalWrite] = writes();
  await waterEditor(root).click("Create again despite duplicate risk");
  await vi.waitFor(() =>
    expect(root.getElementById("batch-tab-technology")?.getAttribute("aria-selected")).toBe("true"),
  );
  expect(writes()).toEqual([originalWrite, originalWrite]);
});

it("commits a detached create once at Technology without losing its History entry", async () => {
  const priorHistory = history.state;
  const push = vi.spyOn(history, "pushState");
  const replace = vi.spyOn(history, "replaceState");
  onTestFinished(() => {
    push.mockRestore();
    replace.mockRestore();
    history.replaceState(priorHistory, "");
  });
  const scroller = document.createElement("div");
  const scrollingElement = vi.spyOn(document, "scrollingElement", "get").mockReturnValue(scroller);
  const scrollTo = vi.spyOn(scroller, "scrollTo").mockImplementation((options) => {
    scroller.scrollTop = (options as ScrollToOptions).top ?? 0;
  });
  onTestFinished(() => {
    scrollingElement.mockRestore();
    scrollTo.mockRestore();
  });
  const submitted = Promise.withResolvers<{ batch: { id: string } }>();
  const user = "late-create-success";
  const { card, root, confirm, callWS } = await openBatchCreation(() => submitted.promise, {
    history: true,
    sessionUser: user,
  });
  waterEditor(root).enter("planned_at", "2026-12-10T12:15");
  await nextTick();
  const key = creationDraftKey(user);
  const draft = sessionStorage.getItem(key)!;
  expect(JSON.parse(draft).form.edits.planned_at).toBe("2026-12-10T12:15");
  const otherKey = key.replace(/"stout"\]$/, '"other"]');
  expect(otherKey).not.toBe(key);
  sessionStorage.setItem(otherKey, draft);

  const navigationKey = Object.keys(sessionStorage).find(
    (entry) => entry.startsWith("ha-brewery/navigation:") && entry.includes(user),
  )!;
  const active = () => {
    const saved = JSON.parse(sessionStorage.getItem(navigationKey)!);
    return saved.entries[saved.cursor];
  };
  const writes = () => callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/create");
  const reads = () => callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/get");
  scroller.scrollTop = 320;
  window.dispatchEvent(new Event("scroll"));
  await vi.waitFor(() => expect(active().context?.scroll).toBe(320));
  const original = active().key;
  const position = history.state;
  const length = history.length;
  push.mockClear();
  replace.mockClear();

  confirm().click();
  expect(writes()).toEqual([
    [expect.objectContaining({ planned_at: "2026-12-10T12:15:00+02:00" })],
  ]);
  card.remove();
  submitted.resolve({ batch: { id: "batch-1" } });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(active().screen).toEqual({ name: "planning", recipeId: "stout" });
  expect(sessionStorage.getItem(key)).toBe(draft);
  expect(reads()).toHaveLength(0);
  expect(writes()).toHaveLength(1);
  expect(history.state).toEqual(position);
  expect(push).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();

  document.body.append(card);
  await vi.waitFor(() =>
    expect(root.getElementById("batch-tab-technology")?.getAttribute("aria-selected")).toBe("true"),
  );
  expect(active()).toMatchObject({
    key: original,
    screen: { name: "planning", recipeId: "stout", batchId: "batch-1" },
    context: { tab: "technology", scroll: 0 },
  });
  expect(scroller.scrollTop).toBe(0);
  expect(sessionStorage.getItem(key)).toBeNull();
  expect(sessionStorage.getItem(otherKey)).toBe(draft);
  expect(reads()).toEqual([[{ type: "brewery/batches/get", batch_id: "batch-1" }]]);
  expect(history.length).toBe(length);
  expect(push).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();

  history.back();
  await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Dry stout"));
  expect(active().screen).toEqual({ name: "recipe", id: "stout" });
  expect(writes()).toHaveLength(1);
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
    await vi.waitFor(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click();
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
  await vi.waitFor(() =>
    expect(root.getElementById("batch-tab-overview")?.getAttribute("aria-selected")).toBe("true"),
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

it("hands browser History to the new host with one Back and one active listener", async ({
  onTestFinished,
}) => {
  const { previous, pop } = mockHistory(onTestFinished);
  const added = vi.spyOn(window, "addEventListener");
  const removed = vi.spyOn(window, "removeEventListener");
  const back = vi.spyOn(history, "back").mockImplementation(() => pop(previous[0]));
  onTestFinished(() => {
    back.mockRestore();
    added.mockRestore();
    removed.mockRestore();
  });
  const callWS = vi.fn(async ({ type }: { type: string }) =>
    type === "brewery/recipes/list"
      ? [recipeEntry(stout)]
      : type === "brewery/recipes/get"
        ? stout
        : [],
  ) as HomeAssistant["callWS"];
  function mount() {
    const card = document.createElement("brewery-card") as CardElement;
    card.layout = "panel";
    card.preview = false;
    card.setConfig({ navigation_history: true });
    card.hass = { language: "en", callWS, user: { id: "history-handoff", is_admin: false } };
    document.body.append(card);
    return card;
  }
  const first = mount();
  const row = () => first.shadowRoot!.querySelector<HTMLElement>(".recipe-row");
  await vi.waitFor(() => expect(row()).toBeTruthy());
  row()!.click();
  await vi.waitFor(() =>
    expect(first.shadowRoot!.querySelector("h2")?.textContent).toBe("Dry stout"),
  );
  const oldMount = first.shadowRoot!.firstElementChild;
  const entry = history.state;
  const second = mount();
  first.remove();
  const root = second.shadowRoot!;
  await vi.waitFor(() => expect(root.firstElementChild).toBe(oldMount));
  expect(first.shadowRoot!.childElementCount).toBe(0);
  expect(history.state).toEqual(entry);
  const popListeners = (mock: typeof added) =>
    mock.mock.calls.filter(([name]) => name === "popstate").map(([, listener]) => listener);
  expect(popListeners(added)).toHaveLength(2);
  expect(popListeners(removed)).toEqual([popListeners(added)[0]]);
  waterEditor(root).action("Catalog").click();
  await vi.waitFor(() => expect(root.querySelector(".recipe-row")).toBeTruthy());
  expect(back).toHaveBeenCalledOnce();
  expect(previous).toHaveLength(1);
  second.remove();
  expect(popListeners(removed)).toEqual(popListeners(added));
});

it("retries the recipe in its Back entry and preserves Forward to the batch", async ({
  onTestFinished,
}) => {
  const { previous, pop } = mockHistory(onTestFinished);
  let recipeReads = 0;
  const create = vi.fn(async () => ({ batch: { id: "batch-1" }, revision: 1 }));
  const { root, confirm } = await openBatchCreation(create, {
    history: true,
    getRecipe: () => {
      if (++recipeReads === 2) throw new Error("Temporary recipe read failure");
      return stout;
    },
  });
  const { click, action } = waterEditor(root);
  confirm().click();
  await vi.waitFor(() => expect(root.getElementById("batch-tab-overview")).toBeTruthy());
  const batchEntry = history.state;
  const recipeHistoryEntry = previous.at(-1);
  expect(previous).toHaveLength(2);
  pop(recipeHistoryEntry);
  await vi.waitFor(() => expect(action("Retry")).toBeTruthy());
  expect(root.querySelector("form")).toBeNull();
  expect(history.state).toEqual(recipeHistoryEntry);
  await click("Retry");
  await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Dry stout"));
  expect(history.state).toEqual(recipeHistoryEntry);
  pop(batchEntry);
  await vi.waitFor(() => expect(root.getElementById("batch-tab-overview")).toBeTruthy());
  expect(history.state).toEqual(batchEntry);
  expect(previous).toHaveLength(2);
  expect(recipeReads).toBe(3);
  expect(create).toHaveBeenCalledOnce();
});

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
  let revision = 1;
  let formReads = 0;
  const rejectedRead = Promise.withResolvers<never>();
  const retryRead = Promise.withResolvers<unknown>();
  function projection() {
    return {
      ...batchCreateForm({
        schema: planningSchema,
        data: {
          planned_at: "2026-12-09T14:00:00",
          mash_water_volume: revision === 1 ? 20 : -1,
          sparge_water_volume: revision === 1 ? 0 : 17,
          sparge_water_reserve_volume: 2,
        },
      }),
      recipe_revision: revision,
    };
  }
  const { root, confirm, callWS } = await openBatchCreation(create, {
    sessionUser: "uncertain-create-retry",
    readForm: () => {
      formReads++;
      if (formReads === 2) return rejectedRead.promise;
      if (formReads === 3) return retryRead.promise;
      return projection();
    },
  });
  const key = creationDraftKey("uncertain-create-retry");
  const { action, click } = waterEditor(root);
  const retryLabel = "Create again despite duplicate risk";
  confirm().click();
  await vi.waitFor(() => expect(root.textContent).toContain("The batch may have been saved."));

  root.querySelector("ha-button")!.click(); // Back to recipe
  await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Dry stout"));
  root.querySelector("ha-button")!.click(); // Back to catalog
  revision = 2;
  await openPlanFromCatalog(root);
  await vi.waitFor(() => expect(formReads).toBe(2));
  expect(action(retryLabel)?.disabled).not.toBe(false);
  expect(create).toHaveBeenCalledOnce();
  rejectedRead.reject(new Error("Cannot read planning proposal"));
  await vi.waitFor(() => expect(action("Retry")?.disabled).toBe(false));
  expect(action(retryLabel)).toBeUndefined();
  expect(root.querySelector("h2")?.textContent).toBe("Dry stout");
  expect(create).toHaveBeenCalledOnce();
  await click("Retry");
  await vi.waitFor(() => expect(formReads).toBe(3));
  expect(action(retryLabel)?.disabled).not.toBe(false);
  retryRead.resolve(projection());
  await vi.waitFor(() => expect(action(retryLabel).disabled).toBe(false));
  expect(confirm().disabled).toBe(true);
  expect(confirm().closest("form")?.style.display).toBe("none");
  expect(create).toHaveBeenCalledOnce();

  expect(sessionStorage.getItem(key)).not.toBeNull();
  await click(retryLabel);
  await vi.waitFor(() =>
    expect(root.getElementById("batch-tab-technology")?.getAttribute("aria-selected")).toBe("true"),
  );
  expect(sessionStorage.getItem(key)).toBeNull();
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
  const { card, root, addItem, openBatch } = mountShopping();
  card.setConfig({ navigation_history: true });
  addItem.mockReturnValue(submitted.promise);
  const purchases = await openBatch();
  const batch = history.state;
  const catalog = previous.at(-1);
  purchases.querySelector("ha-button")!.click();
  await vi.waitFor(() => expect(addItem).toHaveBeenCalled());

  pop(catalog);
  expect(go).toHaveBeenCalledExactlyOnceWith(1);
  pop(batch);
  await nextTick();
  expect(root.querySelector("h2")?.textContent).toBe("Dry stout");

  submitted.resolve();
  await vi.waitFor(() => expect(root.querySelector("ha-button")?.disabled).toBe(false));
  pop(catalog);
  await vi.waitFor(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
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
  await vi.waitFor(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click();
  const open = async () => {
    await vi.waitFor(() => {
      expect(root.querySelector("ha-icon-button")).toMatchObject({ disabled: false });
    });
    selectMenuItem(root.querySelector<HTMLElement>('ha-dropdown-item[value="delete"]')!);
    await vi.waitFor(() => expect(dialog()?.shadowRoot?.querySelector("ha-dialog")).toBeTruthy());
    return dialog()!.shadowRoot!;
  };
  await vi.waitFor(() =>
    expect(
      [...root.querySelectorAll("ha-dropdown-item")].map((item) => item.getAttribute("value")),
    ).toEqual(["reimport", "export", "delete"]),
  );
  const menuTrigger = root.querySelector<HTMLElement>("ha-dropdown ha-icon-button")!;
  const restoreFocus = vi.spyOn(menuTrigger, "focus");
  const cancel = await open();
  expect(cancel.querySelector("[autofocus]")?.textContent).toBe("Cancel");
  dialog()!.closeDialog();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  await vi.waitFor(() => expect(restoreFocus).toHaveBeenCalledOnce());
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

it.each(["absent", "present"] as const)(
  "reconciles recipe deletion from the menu after a lost response: %s",
  async (result) => {
    const dialog = manageDeleteDialog(onTestFinished);
    const reply = Promise.withResolvers<null>();
    const verification = Promise.withResolvers<typeof stout>();
    const updated = {
      revision: 2,
      recipe: {
        ...stout.recipe,
        beerjson: { ...stout.recipe.beerjson, name: "Refreshed stout" },
      },
    };
    let current: typeof stout | undefined = stout;
    const callWS = vi.fn(async ({ type }: { type: string }) => {
      switch (type) {
        case "brewery/recipes/list":
          return current ? [recipeEntry(current)] : [];
        case "brewery/batches/list":
          return [];
        case "brewery/recipes/get":
          return current === stout ? stout : verification.promise;
        case "brewery/recipes/delete":
          if (current === stout) return reply.promise;
          current = undefined;
          return null;
      }
    });
    const connection = Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: async () => async () => {},
    });
    const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
    card.hass = {
      language: "en",
      user: { is_admin: true },
      callWS: callWS as HomeAssistant["callWS"],
      connection: connection as HomeAssistant["connection"],
    };
    const root = card.shadowRoot!;
    const calls = (type: string) => callWS.mock.calls.filter(([r]) => r.type === type);
    const writes = () => calls("brewery/recipes/delete");
    const deletion = (revision: number) => [
      { type: "brewery/recipes/delete", recipe_id: "stout", expected_revision: revision },
    ];
    const removeItem = () =>
      root.querySelector<HTMLElement & { disabled: boolean }>('ha-dropdown-item[value="delete"]');
    async function openConfirmation() {
      await vi.waitFor(() => expect(removeItem()?.disabled).toBe(false));
      selectMenuItem(removeItem()!);
      return vi.waitFor(() => {
        const confirm = dialog()?.shadowRoot?.querySelector<HTMLElement>("[variant=danger]");
        expect(confirm).toBeTruthy();
        return confirm!;
      });
    }

    await vi.waitFor(() => expect(root.querySelector(".recipe-row")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipe-row")!.click();
    const confirm = await openConfirmation();
    expect(writes()).toHaveLength(0);
    confirm.click();
    confirm.click();
    expect(writes()).toEqual([deletion(1)]);

    connection.connected = false;
    connection.dispatchEvent(new Event("disconnected"));
    current = result === "present" ? updated : undefined;
    reply.reject(new Error("Connection lost"));
    await nextTick();
    expect(calls("brewery/recipes/get")).toHaveLength(1);
    expect(root.querySelector("[inert]")).toBeTruthy();
    expect(writes()).toEqual([deletion(1)]);

    connection.connected = true;
    connection.dispatchEvent(new Event("ready"));
    await vi.waitFor(() => expect(calls("brewery/recipes/get")).toHaveLength(2));
    expect(writes()).toEqual([deletion(1)]);
    if (result === "absent") {
      verification.reject({ code: "recipe_not_found" });
      await vi.waitFor(() => {
        expect(root.querySelector('[role="region"][aria-label="Catalog"] .heading h2')).toBeNull();
        expect(root.querySelector('[role="region"][aria-label="Catalog"]')).toBeTruthy();
        expect(root.textContent).toContain(
          "Home Assistant did not confirm the deletion. The item is now absent.",
        );
      });
      expect(root.querySelector(".recipe-row")).toBeNull();
      expect(writes()).toEqual([deletion(1)]);
      return;
    }

    verification.resolve(updated);
    await vi.waitFor(() => {
      expect(root.querySelector(".heading h2")?.textContent).toBe("Refreshed stout");
      expect(root.textContent).toContain(
        "Home Assistant did not confirm the deletion. Check the current data before trying again.",
      );
      expect(removeItem()?.disabled).toBe(false);
      expect(root.querySelector("ha-dropdown ha-icon-button")).toHaveProperty("disabled", false);
    });
    expect(writes()).toEqual([deletion(1)]);
    const retry = await openConfirmation();
    expect(dialog()?.shadowRoot?.textContent).toContain("Refreshed stout");
    expect(writes()).toEqual([deletion(1)]);
    retry.click();
    await vi.waitFor(() =>
      expect(root.querySelector('[role="region"][aria-label="Catalog"]')).toBeTruthy(),
    );
    expect(writes()).toEqual([deletion(1), deletion(2)]);
  },
);

it.each([
  { status: "planned", link: "none", acknowledged: false },
  { status: "cancelled", link: "none", acknowledged: false },
  { status: "cancelled", link: "prepared", acknowledged: false },
  { status: "cancelled", link: "confirmed", acknowledged: false },
  { status: "completed", link: "prepared", acknowledged: false },
  { status: "completed", link: "confirmed", acknowledged: true },
] as const)(
  "checks $status batch deletion with $link fermentation with and without acknowledgment",
  async ({ status, link, acknowledged }) => {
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
        case "brewery/brews/get":
          return brewSnapshot({ batch_id: planned.batch_id, revision: 3, stage: "completed" });
        case "brewery/brews/report":
          return brewReport(3, { batch_id: planned.batch_id });
        case "brewery/batches/get":
          if (absent) throw { code: "batch_not_found" };
          return {
            batch: {
              id: planned.batch_id,
              brew:
                status !== "planned"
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
                          to: status,
                          occurred_at: "2091-01-03T11:00:00Z",
                        },
                      ],
                    }
                  : { planned_at: planned.planned_at },
            },
            recipe_name: planned.recipe_name,
            ...(status === "planned" ? { edit_form: { data: {}, schema: [] } } : {}),
            completed_brew: status === "completed",
            revision: 3,
          };
        case "brewery/batches/delete":
          absent = true;
          if (acknowledged) return null;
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
    if (status === "completed")
      expect(root.querySelector(".batch-actions ha-button")?.textContent).toContain("Brew report");
    selectMenuItem(root.querySelector<HTMLElement>('ha-dropdown-item[value="delete"]')!);
    await vi.waitFor(() => expect(dialog()).toBeTruthy());
    expect(dialog()!.shadowRoot!.textContent).toContain("Dry stout");
    expect(dialog()!.shadowRoot!.textContent).toContain(status !== "planned" ? "2091" : "2090");
    if (status !== "planned") {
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
    if (!acknowledged) {
      await vi.waitFor(() =>
        expect(root.textContent).toContain(
          "Home Assistant did not confirm the deletion. The item is now absent.",
        ),
      );
    }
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
          "brewery/brews/get",
          "brewery/brews/report",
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
    const row = kind === "recipe" ? ".recipes ha-list-item-button" : ".batches ha-list-item-button";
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
      root.querySelector<HTMLElement & { disabled: boolean }>('ha-dropdown-item[value="delete"]');
    await vi.waitFor(() => expect(root.querySelector(row)).toBeTruthy());
    root.querySelector<HTMLElement>(row)!.click();
    await vi.waitFor(() => expect(trigger()?.disabled).toBe(false));
    selectMenuItem(trigger()!);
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
  selectMenuItem(root.querySelector<HTMLElement>('ha-dropdown-item[value="delete"]')!);
  await vi.waitFor(() => expect(dialog()).toBeTruthy());
  dialog()!.shadowRoot!.querySelector<HTMLElement>("[variant=danger]")!.click();
  await vi.waitFor(() => expect(root.querySelector("[inert]")).toBeTruthy());

  navigation.replace({ name: "catalog" });
  await vi.waitFor(() =>
    expect(root.querySelector(".empty-heading")?.textContent).toBe("No recipes"),
  );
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
  const readBrew = vi.fn(async () => snapshot);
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
      case "brewery/brews/get":
        return readBrew();
      case "brewery/batches/get":
        return {
          batch: { id: "batch-1", brew: { started_at: brewStart, recipe: stout.recipe } },
          revision: snapshot.revision,
          completed_brew: snapshot.stage === "completed",
        };
      default:
        const result = await respond(request);
        if (result && typeof result === "object" && "state" in result) {
          const updated = result.state as BrewState;
          if (updated.batch_id === snapshot.batch_id && updated.revision >= snapshot.revision)
            snapshot = updated;
        }
        return result;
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
    [
      ...root.querySelectorAll<HTMLElement>(
        "button, ha-button, ha-dropdown-item, ha-checkbox.operation",
      ),
    ].find((item) => (item.querySelector(".command-label") ?? item).textContent?.trim() === label);
  async function click(label: string) {
    await vi.waitFor(() => expect(button(label), label).toBeDefined());
    const action = button(label)!;
    if (action.localName === "ha-dropdown-item") selectMenuItem(action);
    else action.click();
    // Allow immediate scripted reads and the subsequent Vue update to settle.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  async function openBatch() {
    await vi.waitFor(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
    await nextTick();
  }
  async function open() {
    await openBatch();
    await click(language === "ru" ? "Открыть варку" : "Open brew");
    await vi.waitFor(() => expect(root.querySelector(".stage")).toBeTruthy());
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
    readBrew,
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
  await fixture.click("Brew");
  await vi.waitFor(() => expect(values()).toEqual(["note", "report", "journal"]));
  fixture.push({ ...snapshot, stage: "pre_boil", revision: 3, sparge: null });
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Pre-boil"),
  );
  expect(values()).toEqual(["note", "report", "journal"]);
  fixture.card.hass = {
    ...fixture.card.hass,
    callWS: fixture.callWS as HomeAssistant["callWS"],
    connection: fixture.socket as HomeAssistant["connection"],
    language: "en",
    user: { is_admin: false },
  };
  await vi.waitFor(() => expect(values()).toEqual(["note", "report", "journal"]));
  fixture.socket.connected = false;
  fixture.socket.dispatchEvent(new Event("disconnected"));
  await vi.waitFor(() => expect(values()).toEqual(["note", "journal"]));
  await fixture.click("Open log");
  await vi.waitFor(() => expect(fixture.root.querySelector("h2")?.textContent).toBe("Brew log"));
});

it.each([
  [
    "en",
    "At the end of the boil",
    "10 min before the end of the boil",
    "Duration 20 min",
    "Cooling",
    "Some recipe additions have no supported phase",
  ],
  [
    "ru",
    "В конце кипячения",
    "За 10 мин до конца кипячения",
    "Длительность 20 мин",
    "Охлаждение",
    "Для части рецептурных внесений этап не определён",
  ],
])(
  "shows the authored boil reference and keeps an unexplained preparation warning (%s)",
  async (language, steepTime, boilTime, duration, cooling, incomplete) => {
    const snapshot = preparationSnapshot();
    snapshot.stage_program!.incomplete_additions = true;
    snapshot.manual_additions = (
      [
        ["Mash cocoa", "mash", { use: "add_to_mash", time: { value: 0, unit: "min" } }],
        ["Boil cocoa", "boil", { use: "add_to_boil", time: { value: 10, unit: "min" } }],
        [
          "Steep cocoa",
          "cooling",
          {
            use: "add_to_boil",
            time: { value: 0, unit: "min" },
            duration: { value: 20, unit: "min" },
          },
        ],
      ] as const
    ).map(([name, phase, timing], index) => ({
      position: { array: "miscellaneous_additions", index, name, amount: { value: 30, unit: "g" } },
      phase,
      timing,
      preparation: false,
      missing_operation: true,
    }));
    const fixture = brewFixture(snapshot, () => undefined, language);
    await fixture.open();
    const content = () => fixture.root.textContent ?? "";
    await vi.waitFor(() => {
      for (const text of [
        "Mash cocoa",
        "Boil cocoa",
        "Steep cocoa",
        steepTime,
        boilTime,
        duration,
        cooling,
        incomplete,
      ])
        expect(content()).toContain(text);
    });

    fixture.push({
      ...snapshot,
      revision: snapshot.revision + 1,
      stage: "mashing",
      stage_program: undefined,
      commands: [],
    });
    await vi.waitFor(() => expect(content()).not.toContain("Steep cocoa"));
    expect(content()).toContain("Mash cocoa");
    fixture.push({
      ...snapshot,
      revision: snapshot.revision + 2,
      stage: "cooling",
      stage_program: undefined,
      commands: [],
    });
    await vi.waitFor(() => expect(content()).toContain(steepTime));
    expect(content()).toContain(duration);
    expect(content()).toContain(cooling);
    expect(content()).not.toContain("Mash cocoa");
    expect(content()).not.toContain("Boil cocoa");
    expect(
      fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/brews/execute"),
    ).toBe(false);
  },
);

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
  const enPath = "../../../custom_components/brewery/data/locales/en.json";
  const ruPath = "../../../custom_components/brewery/data/locales/ru.json";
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
        parameters: { metric: "sample" },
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
  let attempts = 0;
  const fixture = brewFixture(snapshot, (request) => {
    if (request.type !== "brewery/brews/execute") return;
    if (++attempts === 1) throw { code: "brew_action_unavailable", translation_domain: "brewery" };
    return { outcome: "applied", state: { ...snapshot, revision: 2 } };
  });
  const writes = () =>
    fixture.callWS.mock.calls
      .map(([request]) => request)
      .filter(({ type }) => type === "brewery/brews/execute");
  await fixture.open();
  await fixture.click("Measure sample");
  await vi.waitFor(() => expect(fixture.input("ph")).toBeTruthy());
  const submit = () => fixture.root.querySelector<HTMLButtonElement>("form .confirm")!;
  expect(submit().disabled).toBe(true);
  fixture.enter("ph", "5.39");
  await nextTick();
  expect(submit().disabled).toBe(false);
  fixture.enter("ph", "");
  await nextTick();
  expect(submit().disabled).toBe(true);
  fixture.enter("ph", "5.4");
  await vi.waitFor(() =>
    expect(fixture.root.querySelector("form")?.textContent).not.toContain("Within range"),
  );
  fixture.enter("ph", "5.9");
  await vi.waitFor(() =>
    expect(fixture.root.querySelector("form")?.textContent).not.toContain("Out of range"),
  );
  expect(writes()).toEqual([]);
  fixture.root.querySelector<HTMLFormElement>("form")!.requestSubmit();
  const write = {
    type: "brewery/brews/execute",
    batch_id: "batch-1",
    action: "measure_sample",
    expected_revision: 1,
    values: { ph: 5.9 },
  };
  await vi.waitFor(() => expect(fixture.root.querySelector("ha-alert[role=alert]")).toBeTruthy());
  expect(writes()).toEqual([write]);
  expect(fixture.input("ph").value).toBe("5.9");
  expect(fixture.root.querySelector(".mash-ph .warning, .mash-ph .success")).toBeNull();
  fixture.root.querySelector<HTMLFormElement>("form")!.requestSubmit();
  await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
  expect(fixture.root.querySelector("ha-alert[role=alert]")).toBeNull();
  expect(writes()).toEqual([write, write]);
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

it.each([
  ["en", false],
  ["en", true],
  ["ru", false],
  ["ru", true],
] as const)(
  "shows the current mash pH status in %s (dark: %s) without blocking the transition",
  async (language, darkMode) => {
    const [target, latest, empty, outside, within, age, separator] =
      language === "ru"
        ? [
            "Целевой pH",
            "Последний pH",
            "Нет данных",
            "Вне диапазона",
            "В диапазоне",
            "5 мин назад",
            ",",
          ]
        : ["Target pH", "Latest pH", "No data", "Out of range", "Within range", "5 min ago", "."];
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
                ph: { instrument: "ph818", value: { value: 5.7, unit: "pH" } },
              },
              form: { schema: [], data: {} },
              can_delete: true,
            },
          ],
        },
      ],
    });
    const fixture = brewFixture({ ...snapshot, journal: [] }, () => undefined, language);
    fixture.card.hass = { ...fixture.client, themes: { darkMode } };
    await fixture.open();
    const ph = fixture.root.querySelector(".mash-ph")!;
    expect(ph.textContent).toContain(target);
    expect(ph.textContent).toContain(latest);
    expect(ph.querySelector(".info")?.textContent).toContain(empty);

    fixture.push({ ...snapshot, revision: 2 });
    await vi.waitFor(() => {
      expect(ph.querySelector(".warning")?.textContent).toBe(outside);
      expect(ph.querySelector(".warning ha-icon")?.getAttribute("icon")).toBe("mdi:alert-outline");
      expect(ph.textContent).toContain(`5${separator}70`);
      expect(ph.textContent).toContain(age);
    });
    const journal = structuredClone(snapshot.journal);
    const reading = journal[0]!.entries[0]!.entry;
    if (reading.type !== "sample" || !reading.ph) throw new Error("Missing mash pH reading");
    journal[0]!.entries.push({
      ...journal[0]!.entries[0]!,
      entry: {
        ...reading,
        id: "mash-ph-recheck",
        ph: { ...reading.ph, value: { value: 5.4, unit: "pH" } },
      },
    });
    fixture.push({ ...snapshot, revision: 3, journal });
    await vi.waitFor(() => {
      expect(ph.querySelector(".warning")).toBeNull();
      expect(ph.querySelector(".success")?.textContent).toBe(within);
      expect(ph.querySelector(".success ha-icon")?.getAttribute("icon")).toBe(
        "mdi:check-circle-outline",
      );
      expect(ph.textContent).toContain(`5${separator}40`);
    });
    expect(fixture.root.querySelector(".transitions ha-button")).toMatchObject({ disabled: false });
    const { mash_ph_target: _, ...historic } = snapshot;
    fixture.push({ ...historic, revision: 4, journal });
    await vi.waitFor(() => expect(ph.querySelector(".message")).toBeNull());
    expect(ph.textContent).toContain(`5${separator}40`);
  },
);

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
  const unit = (name: string) =>
    fixture.input(name).closest(".decimal")?.querySelector(".unit")?.textContent;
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
  const hint = "Enter the hydrometer sample temperature";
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
  expect(fixture.root.textContent).toContain("No density instruments were selected at brew start");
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

it.each([
  [0.01234, "Add 0.01234 L"],
  [0.003, "Add 0.003 L"],
])("shows the exact offered sparge portion %s on its button", async (portion, label) => {
  const commands = spargeCommands.map((command) =>
    command.kind === "action"
      ? {
          ...command,
          parameters: {
            volume: {
              volume: { value: portion, unit: "l" },
              temperature: { value: 80, unit: "C" },
            },
          },
        }
      : command,
  );
  const initial = brewSnapshot({ commands });
  const fixture = brewFixture(initial, () => ({ outcome: "applied", state: initial }));
  await fixture.open();
  await fixture.click(label);
  expect(fixture.callWS).toHaveBeenCalledWith({
    type: "brewery/brews/execute",
    batch_id: "batch-1",
    expected_revision: 1,
    action: "add_sparge_water",
  });
});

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
  await vi.waitFor(() =>
    expect(fixture.root.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe(
      "1.947",
    ),
  );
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
    const warning = fixture.root.querySelector(".measurements .warning");
    if (usable) expect(warning).toBeNull();
    else expect(warning?.textContent).toContain("Temp. outside correction range");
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
    if (ending === "completed") {
      await fixture.openBatch();
      await fixture.click("Brew report");
    } else await fixture.open();
    await fixture.click(ending === "completed" ? "Brew log" : "Open log");
    fixture.readBrew.mockImplementation(async () => {
      reads++;
      if (ending === "cancelled" && reads === 1) state = { ...state, revision: state.revision + 1 };
      return { ...state, observed_at: fresh };
    });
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
      await fixture.click("Report");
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
  await vi.waitFor(() => expect(operationButton()).toHaveProperty("checked", false));
  const button = operationButton();
  expect(fixture.button("begin")).toHaveProperty("disabled", true);
  expect(
    fixture.root.querySelector('.transition [data-code="ready_vessel"]')?.textContent,
  ).toContain("ready_vessel");
  button.click();
  button.click();
  const concurrent = { ...marked, revision: 3 };
  fixture.push(concurrent);
  observer.push(concurrent);
  await vi.waitFor(() => expect(button).toHaveProperty("checked", true));
  expect(operationButton()).toBe(button);
  expect(observer.button(operation.name)).toHaveProperty("checked", true);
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
  expect(button).toHaveProperty("checked", true);
  expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy();
  await fixture.click(operation.name);
  await vi.waitFor(() => expect(button).toHaveProperty("checked", false));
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
    await vi.waitFor(() => expect(row()).toHaveProperty("checked", change === "remove"));
    const original = row();
    await fixture.click(operation.name);
    await vi.waitFor(() => expect(fixture.subscribers).toHaveLength(2));
    await vi.waitFor(() => expect(row()).toHaveProperty("checked", change === "mark"));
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

it("shows and records the server top-up proposal, with manual entry below one step", async () => {
  const reading = { value: 2.3, unit: "l" };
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
  await vi.waitFor(() => expect(fixture.root.textContent).toContain("2.3 L at 20 °C"));
  expect(fixture.root.querySelector(".kettle")?.textContent).toContain("20 L");
  expect(fixture.root.querySelector(".kettle")?.textContent?.match(/20 °C/g)).toHaveLength(1);
  const changed = structuredClone(snapshot);
  changed.revision++;
  const action = changed.commands[0]!;
  if (action.kind !== "action") throw new Error("Expected top-up action");
  action.parameters.recommended_top_up_volume = {
    volume: reading,
    temperature: { value: 68, unit: "F" },
  };
  fixture.push(changed);
  await vi.waitFor(() => expect(fixture.root.textContent).toContain("2.3 L at 68 °F"));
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
    expect(fixture.root.querySelector("s")?.textContent).toContain("1.060 SG");
    expect(fixture.root.textContent).toContain("≈ 22");
    expect(fixture.root.textContent).not.toContain("Recommended top-up:");
  });
  action.parameters.kettle = {
    volume_l: 22,
    volume_estimated: false,
    density_sg: 1.05,
    density_stale: false,
    target_sg: 1.05,
  };
  fixture.push({ ...changed, revision: 4 });
  await vi.waitFor(() =>
    expect(fixture.root.textContent).toContain("No dilution needed to adjust gravity"),
  );
  action.parameters.top_up_below_step = { volume: { value: 0.04, unit: "l" }, temperature };
  action.form!.data = { temperature: 20 };
  fixture.push({ ...changed, revision: 5 });
  await vi.waitFor(() => expect(fixture.root.textContent).toContain("< 0.1 L"));
  await fixture.click("Top up with water");
  expect(fixture.input("volume").value).toBe("");
  await fixture.click("Confirm");
  expect(
    fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/brews/execute"),
  ).toBe(false);
  await fixture.click("Cancel");
  fixture.push({ ...snapshot, revision: 6 });
  await fixture.click("Top up with water");
  expect(fixture.input("volume").value).toBe("2.3");
  await fixture.click("Confirm");
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/execute",
    batch_id: "batch-1",
    expected_revision: 6,
    action: "add_top_up_water",
    values: { volume: 2.3, temperature: 20 },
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
  await vi.waitFor(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click();
  await vi.waitFor(() => expect(button()).toBeTruthy());
  expect(root.querySelector(".planning-actions ha-button")).toBeTruthy();
  expect(root.querySelector(".planning-actions ha-dropdown-item[value=delete]")).toBeNull();
  const trigger = root.querySelector<HTMLElement>(".planning-actions ha-icon-button")!;
  const focus = vi.spyOn(trigger, "focus");
  selectMenuItem(button());
  selectMenuItem(button());
  expect(
    callWS.mock.calls.filter(([request]) => request.type === "brewery/recipes/export"),
  ).toHaveLength(1);
  await nextTick();
  expect(trigger.getAttribute("aria-busy")).toBe("true");
  expect(root.querySelector("ha-spinner")).toBeNull();
  await vi.waitFor(() =>
    expect([...root.querySelectorAll("ha-spinner")]).toEqual([trigger.querySelector("ha-spinner")]),
  );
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
    await vi.waitFor(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click();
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
    const delayedRecipe = Promise.withResolvers<typeof refined>();
    const supersededReport = Promise.withResolvers<BrewReport>();
    let reads = 0;
    let creates = 0;
    const fixture = brewFixture(brewSnapshot({ stage: "completed" }), ({ type }) => {
      if (type === "brewery/brews/report") return reads ? supersededReport.promise : brewReport(1);
      if (type === "brewery/batches/create_recipe")
        return ++creates === 1 ? reply.promise : refined;
      if (type === "brewery/recipes/get") {
        if (outcome === "other screen") {
          reads++;
          if (reads === 1) return delayedRecipe.promise;
          if (reads === 2) throw new Error("Read failed");
        }
        return refined;
      }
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
      await fixture.click("Brew report");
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
        ).toEqual(["export", "recipe", "journal", "delete"]),
      );
      await fixture.click("Open recipe");
      const spinner = () => fixture.root.querySelector(".batch-actions ha-icon-button ha-spinner");
      expect(spinner()).toBeNull();
      await vi.waitFor(() => expect(spinner()).toBeTruthy());
      await fixture.click("Brew report");
      await vi.waitFor(() => expect(spinner()).toBeNull());
      delayedRecipe.resolve(refined);
      await vi.waitFor(() => expect(fixture.button("Brew report")).toHaveProperty("loading", true));
      expect(spinner()).toBeNull();
      await fixture.click("Open recipe");
      supersededReport.resolve(brewReport(1));
      await vi.waitFor(() => expect(fixture.button("Retry")).toBeTruthy());
      expect(spinner()).toBeNull();
      expect(fixture.button("Open recipe")).toBeTruthy();
      await fixture.click("Retry");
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
    expect(fixture.root.querySelector("ha-spinner")).toBeNull();
    if (outcome === "other screen") expect(reads).toBe(3);
  },
);

it("shows only the current saved plan's resolved style through recipe reimports", async () => {
  const planned_at = "2026-12-19T20:17:42Z";
  const batch = {
    batch: {
      id: "batch-style",
      brew: { planned_at, recipe_id: stout.recipe.id },
      recipe_scale: 0.5,
    },
    revision: 1,
    recipe_name: "Dry stout",
  };
  const supported = { edition: 2021, code: "18A", name: "Blonde Ale" };
  const style = { name: "Blonde Ale", style_guide: "BJCP", category_number: 18, style_letter: "A" };
  const replies = [
    { ...batch, recipe_revision: 10, scaling_outdated: true, bjcp_style: supported },
    { ...batch, recipe_revision: 11, scaling_outdated: true },
    {
      ...batch,
      recipe_revision: 12,
      scaling_outdated: false,
      bjcp_style: supported,
      effective_recipe: {
        ...stout.recipe,
        beerjson: { ...stout.recipe.beerjson, style: { ...style, name: "Original recipe name" } },
      },
    },
  ];
  const read = vi.fn(() => replies.shift());
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    if (type === "brewery/batches/get") return read();
    if (type === "brewery/batches/list")
      return [
        {
          batch_id: batch.batch.id,
          recipe_id: stout.recipe.id,
          recipe_name: batch.recipe_name,
          planned_at,
          status: "planned",
          revision: 1,
        },
      ];
    if (type === "brewery/recipes/list") return [];
    throw new Error(type);
  });
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"]);
  card.hass = { language: "ru", connection, callWS: callWS as HomeAssistant["callWS"] };
  const root = card.shadowRoot!;
  const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
  const heading = () => root.querySelector(".batch-style, .recipe-style");
  await vi.waitFor(() => expect(row()).toBeTruthy());
  row()!.click();
  await vi.waitFor(() =>
    expect(heading()?.textContent).toMatch(/Блонд-эль \(Blonde Ale\).*BJCP 18A/s),
  );
  const refresh = () => {
    connection.dispatchEvent(new Event("disconnected"));
    connection.dispatchEvent(new Event("ready"));
  };
  refresh();
  await vi.waitFor(() => {
    expect(read).toHaveBeenCalledTimes(2);
    expect(heading()).toBeNull();
  });
  refresh();
  await vi.waitFor(() => {
    expect(heading()?.textContent).toMatch(/Блонд-эль \(Original recipe name\).*BJCP 18A/s);
    expect(heading()?.textContent).not.toContain("Blonde Ale");
  });
  expect(callWS.mock.calls.map(([{ type }]) => type)).toEqual([
    "brewery/recipes/list",
    "brewery/batches/list",
    "brewery/batches/get",
    "brewery/batches/get",
    "brewery/batches/get",
  ]);
});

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
    [
      ...root.querySelectorAll<HTMLElement>("button, ha-button, ha-icon-button, ha-dropdown-item"),
    ].find((element) => (element.getAttribute("label") ?? element.textContent?.trim()) === label);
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

it.each([
  ["en", "decimal_comma", "Open report", "5,3", "1 d 5 h", "0,1"],
  ["ru", "comma_decimal", "Открыть отчёт", "5.3", "1 д 5 ч", "0.1"],
] as const)(
  "formats fermentation in %s with HA number format %s",
  async (language, numberFormat, openReport, abv, days, step) => {
    const link = {
      id: "transfer-1",
      fermentation_batch_id: "fermentation-1",
      fermentation_device_id: "device-1",
    };
    const second = {
      id: "transfer-2",
      name: "Split",
      fermentation_batch_id: "fermentation-2",
      fermentation_device_id: "device-2",
    };
    const roles = {
      abv: "sensor.abv",
      extract: "sensor.extract",
      delta_extract: "sensor.delta",
      duration: "sensor.duration",
      start: "sensor.start",
      end: "sensor.end",
    };
    const fixture = brewFixture(
      brewSnapshot({
        journal: [
          {
            stage: "transfer",
            entered_at: brewStart,
            duration_seconds: null,
            entries: [link, second].map((transfer) => ({
              entry: {
                ...transfer,
                type: "transfer",
                stage: "transfer",
                occurred_at: brewObserved,
              },
              can_delete: false,
              form: { schema: [], data: {} },
            })),
          },
        ],
      }),
      ({ type }) => {
        if (type === "brewery/brews/report") return brewReport(1);
        if (type === "fermentation/batches")
          return {
            batches: [link, second].map((transfer) => ({
              id: transfer.fermentation_batch_id,
              device: transfer.fermentation_device_id,
              start: 1,
              end: null,
              roles,
            })),
          };
        throw new Error(String(type));
      },
      language,
      numberFormat,
    );
    const client: HomeAssistant = {
      ...fixture.client,
      callWS: async <T>(request: { type: string }) => {
        const result = await fixture.client.callWS<T>(request);
        if (request.type !== "brewery/batches/list" || !Array.isArray(result)) return result;
        return result.flatMap((row) => [
          { ...row, transfers: [link] },
          { ...row, batch_id: "batch-split", transfers: [link, second] },
        ]) as T;
      },
      states: {
        "sensor.abv": { state: "5.26" },
        "sensor.extract": { state: "0" },
        "sensor.delta": { state: "0.02" },
        "sensor.duration": { state: "1.234", attributes: { unit_of_measurement: "d" } },
      },
    };
    fixture.card.hass = client;
    await vi.waitFor(() =>
      expect(fixture.root.querySelector(".fermentation-line")?.textContent).toContain(days),
    );
    expect(fixture.root.querySelectorAll(".fermentation-line")[1]?.textContent?.trim()).toBe(
      language === "ru" ? "Наблюдение: 2" : "Observing: 2",
    );
    const withDuration = (state: string, start: string, end: string): HomeAssistant => ({
      ...client,
      states: {
        ...client.states,
        "sensor.duration": { state, attributes: { unit_of_measurement: "d" } },
        "sensor.start": { state: start },
        "sensor.end": { state: end },
      },
    });
    const past = "2020-01-01T00:00:00Z";
    const future = "9999-01-01T00:00:00Z";
    const statuses =
      language === "ru"
        ? ["Наблюдение", "Завершено", "Ожидание старта брожения"]
        : ["Observing", "Ended", "Waiting for fermentation to start"];
    const cases = [
      {
        client: withDuration("0", past, future),
        label: `${statuses[0]} · ${language === "ru" ? "0 мин" : "0 min"}`,
      },
      {
        client: withDuration("0.07", past, past),
        label: `${statuses[1]} · ${language === "ru" ? "1 ч 41 мин" : "1 h 41 min"}`,
      },
      { client: withDuration("unknown", past, past), label: statuses[1] },
      { client: withDuration("0.07", future, future), label: statuses[2] },
    ];
    for (const scenario of cases) {
      fixture.card.hass = scenario.client;
      await vi.waitFor(() =>
        expect(fixture.root.querySelector(".fermentation-line")?.textContent?.trim()).toBe(
          scenario.label,
        ),
      );
    }
    fixture.card.hass = client;
    await fixture.open();
    await fixture.click(openReport);
    const values = () =>
      [
        ...fixture.root.querySelectorAll(
          ".report .fermentation-row:first-of-type .fermentation-metrics dd",
        ),
      ].map((node) => node.textContent);
    await vi.waitFor(() => expect(values()).toEqual([abv, "0", `< +${step}`]));
    expect(fixture.root.querySelector(".report .fermentation-heading")?.textContent).toContain(
      days,
    );
    const beforeOpen = fixture.callWS.mock.calls.length;
    const [mainHeading, splitHeading] = fixture.root.querySelectorAll<HTMLElement>(
      ".report .fermentation-heading",
    );
    expectDestination(mainHeading, "/config/devices/device/device-1");
    expect(splitHeading.querySelector(".ha-destination")?.textContent?.trim()).toBe("Split");
    expectDestination(splitHeading, "/config/devices/device/device-2");
    expect(fixture.callWS).toHaveBeenCalledTimes(beforeOpen);
    fixture.card.hass = {
      ...client,
      states: {
        ...client.states,
        "sensor.extract": { state: "unavailable" },
        "sensor.delta": { state: "-0.02" },
      },
    };
    await vi.waitFor(() => expect(values()).toEqual([abv, "—", `> -${step}`]));
    for (const scenario of cases) {
      fixture.card.hass = scenario.client;
      await vi.waitFor(() =>
        expect(
          fixture.root
            .querySelector(".report .fermentation-status")
            ?.parentElement?.textContent?.trim(),
        ).toBe(scenario.label),
      );
    }
  },
);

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
                  ...stout.recipe.beerjson,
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
  await vi.waitFor(() => expect(root.querySelector(".batch-actions > ha-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".batch-actions > ha-button")!.click();
  await vi.waitFor(() => {
    expect(root.querySelector(".report header h3")?.textContent).toBe("Pinned recipe");
    expect(
      root
        .querySelector(".report header .recipe-heading + div")
        ?.textContent?.trim()
        .replace(/\s+/g, " "),
    ).toBe(expected);
  });
  expect(callWS).not.toHaveBeenCalledWith(expect.objectContaining({ type: "brewery/recipes/get" }));
});

it("keeps the batch visible through a failed brew read and opens it after Retry", async () => {
  const snapshot = brewSnapshot();
  const fixture = brewFixture(snapshot, () => undefined);
  const incomplete = Promise.withResolvers<BrewState>();
  fixture.readBrew.mockReturnValueOnce(incomplete.promise);
  await fixture.openBatch();
  await fixture.click("Open brew");
  expect(fixture.root.getElementById("batch-tab-overview")).toBeTruthy();
  expect(fixture.root.querySelector("ha-spinner")).toBeNull();
  await vi.waitFor(() => expect(fixture.button("Open brew")).toHaveProperty("loading", true));
  expect(fixture.root.querySelector("ha-spinner")).toBeNull();
  incomplete.reject(new Error("Temporary brew read failure"));
  await vi.waitFor(() => expect(fixture.button("Retry")).toBeTruthy());
  expect(fixture.root.getElementById("batch-tab-overview")).toBeTruthy();
  await fixture.click("Retry");
  await vi.waitFor(() => expect(fixture.button("Open log")).toBeTruthy());
  expect(fixture.readBrew).toHaveBeenCalledTimes(2);
});

it.each(["success", "failure", "failed already", "same socket reconnect"] as const)(
  "keeps the newer report request when a late journal read succeeds (%s)",
  async (scenario) => {
    const snapshot = brewSnapshot();
    const results = [Promise.withResolvers<BrewReport>(), Promise.withResolvers<BrewReport>()];
    const readReport = vi
      .fn()
      .mockReturnValueOnce(results[0]!.promise)
      .mockReturnValueOnce(results[1]!.promise);
    const fixture = brewFixture(snapshot, ({ type }) =>
      type === "brewery/brews/report" ? readReport() : undefined,
    );
    await fixture.open();
    const journal = Promise.withResolvers<BrewState>();
    fixture.readBrew.mockReturnValueOnce(journal.promise);
    await fixture.click("Open log");
    await fixture.click("Open report");
    await vi.waitFor(() => expect(readReport).toHaveBeenCalledOnce());
    const spinner = () => fixture.root.querySelector("ha-icon-button ha-spinner");
    await vi.waitFor(() => expect(spinner()).toBeTruthy());

    const reconnect = scenario === "same socket reconnect";
    const failedAlready = scenario === "failed already";
    if (reconnect) {
      fixture.disconnect();
      await fixture.readyWithoutSnapshot();
      fixture.push(snapshot);
      await vi.waitFor(() => expect(readReport).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(spinner()).toBeTruthy());
    } else if (failedAlready) {
      results[0]!.reject(new Error("Report temporarily unavailable"));
      await vi.waitFor(() => expect(fixture.button("Retry")).toBeTruthy());
    }

    journal.resolve(snapshot);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(fixture.root.querySelector(".stage")).toBeTruthy();
    if (failedAlready) expect(fixture.button("Retry")).toBeTruthy();
    else expect(spinner()).toBeTruthy();

    if (scenario === "failure") {
      results[0]!.reject(new Error("Report temporarily unavailable"));
      await vi.waitFor(() => expect(fixture.button("Retry")).toBeTruthy());
    }
    if (scenario === "failure" || failedAlready) {
      await fixture.click("Retry");
      await vi.waitFor(() => expect(readReport).toHaveBeenCalledTimes(2));
    }
    if (reconnect) results[0]!.resolve(brewReport(snapshot.revision));
    results[scenario === "success" ? 0 : 1]!.resolve(
      brewReport(snapshot.revision, { stage: snapshot.stage }),
    );
    await vi.waitFor(() => expect(fixture.root.querySelector(".report")).toBeTruthy());
    expect(fixture.button("Retry")).toBeUndefined();
    expect(readReport).toHaveBeenCalledTimes(scenario === "success" ? 1 : 2);
  },
);

it("downloads once from the batch while a report read fails, then retries the report", async ({
  onTestFinished,
}) => {
  const snapshot = completedBrewWithNote("batch-1", "Boil sample");
  const report = Promise.withResolvers<BrewReport>();
  const exported = Promise.withResolvers<{ name: string; document: string }>();
  const readReport = vi
    .fn()
    .mockReturnValueOnce(report.promise)
    .mockResolvedValueOnce(brewReport(snapshot.revision));
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:report-export");
  onTestFinished(() => {
    download.mockRestore();
    createUrl.mockRestore();
  });
  const fixture = brewFixture(snapshot, ({ type }) => {
    if (type === "brewery/brews/report") return readReport();
    if (type === "brewery/batches/export") return exported.promise;
    throw new Error(String(type));
  });
  await fixture.openBatch();
  const item = () => fixture.root.querySelector<HTMLElement>('ha-dropdown-item[value="export"]')!;
  await vi.waitFor(() => expect(item()).toHaveProperty("disabled", false));
  selectMenuItem(item());
  expect(
    fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/export"),
  ).toHaveLength(1);
  selectMenuItem(item());
  await fixture.click("Brew report");
  await vi.waitFor(() => expect(readReport).toHaveBeenCalledTimes(1));
  expect(fixture.root.getElementById("batch-tab-overview")).toBeTruthy();
  await vi.waitFor(() => expect(fixture.button("Brew report")).toHaveProperty("loading", true));
  await vi.waitFor(() =>
    expect(fixture.root.querySelector("ha-icon-button ha-spinner")).toBeTruthy(),
  );
  expect(fixture.root.querySelectorAll("ha-spinner")).toHaveLength(1);
  report.reject(new Error("Temporary report failure"));
  await fixture.click("Retry");
  await vi.waitFor(() => expect(fixture.root.querySelector(".report")).toBeTruthy());
  expect(readReport).toHaveBeenCalledTimes(2);
  expect(fixture.root.querySelectorAll("ha-spinner")).toHaveLength(1);
  const status = () => fixture.root.querySelector(".report-title [role=status]");
  expect(status()?.querySelector("ha-spinner")).toBeTruthy();
  expect(status()?.getAttribute("aria-label")).toContain("BeerJSON");
  expect(status()?.getAttribute("aria-busy")).toBe("true");
  exported.resolve({ name: "Dry/stout", document: "{}" });
  await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
  expect(download.mock.contexts[0]).toMatchObject({ download: "Dry_stout — 2026-10-25.json" });
  expect(
    fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/export"),
  ).toHaveLength(1);
  expect(fixture.root.querySelectorAll("ha-spinner")).toHaveLength(0);
  expect(status()?.getAttribute("aria-busy")).toBe("false");
});

it.each([
  "report",
  "planning",
  "reconnect",
  "other batch",
  "other connection",
  "revoked access",
] as const)("reports an export failure only in its current batch context (%s)", async (context) => {
  const snapshot = completedBrewWithNote("batch-1", "Boil sample");
  const exported = Promise.withResolvers<never>();
  const message = "The batch could not be exported.";
  const localize = vi.fn(async () => () => message);
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const createUrl = vi.spyOn(URL, "createObjectURL");
  onTestFinished(() => {
    download.mockRestore();
    createUrl.mockRestore();
  });
  const fixture = brewFixture(snapshot, ({ type }) => {
    if (type === "brewery/brews/report") return brewReport(snapshot.revision);
    if (type === "brewery/batches/export") return exported.promise;
    throw new Error(String(type));
  });
  fixture.card.hass = { ...fixture.client, loadBackendTranslation: localize };
  if (context === "other batch") {
    const read = fixture.callWS.getMockImplementation()!;
    fixture.callWS.mockImplementation(async (request) => {
      if (request.type === "brewery/batches/get" && request.batch_id === "batch-2")
        return {
          batch: { id: "batch-2", brew: { planned_at: brewStart, recipe_id: "stout" } },
          recipe_name: "Another stout",
          revision: 1,
        };
      const result = await read(request);
      if (request.type === "brewery/batches/list" && Array.isArray(result))
        return [
          ...result,
          {
            batch_id: "batch-2",
            recipe_id: "stout",
            recipe_name: "Another stout",
            status: "planned",
            planned_at: brewStart,
            revision: 1,
          },
        ];
      return result;
    });
  }
  await fixture.openBatch();
  const item = () => fixture.root.querySelector<HTMLElement>('ha-dropdown-item[value="export"]')!;
  await vi.waitFor(() => expect(item()).toHaveProperty("disabled", false));
  selectMenuItem(item());
  expect(
    fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/export"),
  ).toHaveLength(1);
  if (context !== "planning") {
    await fixture.click("Brew report");
    await vi.waitFor(() => expect(fixture.root.querySelector(".report")).toBeTruthy());
  }
  if (context === "other batch") {
    const back = () => fixture.root.querySelector<HTMLButtonElement>(".navigation ha-button")!;
    back().click();
    await vi.waitFor(() => expect(fixture.root.getElementById("batch-tab-overview")).toBeTruthy());
    await fixture.click("Catalog");
    await vi.waitFor(() =>
      expect(fixture.root.querySelectorAll(".batches ha-list-item-button")).toHaveLength(2),
    );
    fixture.root.querySelectorAll<HTMLElement>(".batches ha-list-item-button")[1]!.click();
    await vi.waitFor(() =>
      expect(fixture.root.querySelector("h2")?.textContent).toBe("Another stout"),
    );
  } else if (context === "reconnect") {
    const active = () => fixture.root.querySelector(".report-export[aria-busy=true]");
    expect(active()).toBeTruthy();
    fixture.disconnect();
    await fixture.readyWithoutSnapshot();
    fixture.push(snapshot);
    await nextTick();
    expect(active()).toBeNull();
    expect(
      fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/export"),
    ).toHaveLength(1);
  } else if (context === "other connection") {
    const connection = Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: fixture.client.connection!.subscribeMessage,
    });
    fixture.card.hass = { ...fixture.client, connection, loadBackendTranslation: localize };
  } else if (context === "revoked access") {
    fixture.card.hass = {
      ...fixture.client,
      user: { is_admin: false },
      loadBackendTranslation: localize,
    };
  }
  exported.reject({
    code: "export_failed",
    translation_key: "export_failed",
    translation_domain: "brewery",
  });
  const error = () =>
    [...fixture.root.querySelectorAll('[role="alert"]')].find((alert) =>
      alert.textContent?.includes(message),
    );
  if (context === "report" || context === "planning") {
    await vi.waitFor(() => expect(error()).toBeTruthy());
    if (context === "report") {
      expect(error()?.textContent).toContain("Export refined BeerJSON");
      expect(
        fixture.root.querySelector(".report-export[aria-busy=true], .report-export ha-spinner"),
      ).toBeNull();
    } else expect(item()).toHaveProperty("disabled", false);
  } else {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(error()).toBeUndefined();
    expect(localize).not.toHaveBeenCalled();
  }
  expect(createUrl).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
});

it("opens a completed catalog batch in Overview and returns through it from the report", async () => {
  const snapshot = completedBrewWithNote("batch-1", "Boil sample");
  const fixture = brewFixture(snapshot, ({ type }) => {
    if (type === "brewery/brews/report") return brewReport(1);
    throw new Error(String(type));
  });
  await fixture.openBatch();
  await vi.waitFor(() =>
    expect(fixture.root.getElementById("batch-tab-overview")?.getAttribute("aria-selected")).toBe(
      "true",
    ),
  );
  expect(fixture.callWS.mock.calls.some(([r]) => r.type === "brewery/brews/report")).toBe(false);
  await fixture.click("Brew report");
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
  await fixture.click("Brew report");
  await fixture.click("Batch");
  await vi.waitFor(() => expect(fixture.root.getElementById("batch-tab-overview")).toBeTruthy());
  fixture.root.getElementById("batch-tab-technology")!.click();
  await nextTick();
  await fixture.click("Catalog");
  await vi.waitFor(() => expect(fixture.root.querySelector(".batches")).toBeTruthy());
  await fixture.openBatch();
  await vi.waitFor(() =>
    expect(fixture.root.getElementById("batch-tab-overview")?.getAttribute("aria-selected")).toBe(
      "true",
    ),
  );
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
  const sampleFacts = Array.from(fixture.root.querySelectorAll(".entry > .sample-detail")).find(
    (facts) => facts.textContent?.includes("13.987 °Bx"),
  );
  expect(sampleFacts?.textContent).toContain("12.345 %");
  await fixture.click("Brew");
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
  ["en", "as2_10_20", "Open log", "Open report", "Brew", "."],
  ["ru", "as3_0_25", "Открыть журнал", "Открыть отчёт", "Варка", ","],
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
        value: Number("13.987654321098765"),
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
        if (type === "brewery/brews/correct_entry") {
          const updated = structuredClone(snapshot);
          updated.revision = 2;
          const corrected = updated.journal[0]!.entries[1]!.entry;
          if (corrected.type === "measurement" && corrected.metric === "density")
            corrected.temperature = { value: 21, unit: "C" };
          return { outcome: "applied", state: updated };
        }
        if (type !== "brewery/brews/report") return undefined;
        return brewReport(2, {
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
      const row = Array.from(fixture.root.querySelectorAll(".entry")).find((element) =>
        element.textContent?.includes(primary(reading)),
      );
      expect(row).toBeDefined();
      const edit = row!.querySelector<HTMLElement>("ha-icon-button")!;
      edit.click();
      await nextTick();
      expect(fixture.input("value").value).toBe(
        language === "ru" ? String(reading.value).replace(".", ",") : String(reading.value),
      );
      expect(fixture.input("value").closest(".decimal")?.querySelector(".unit")?.textContent).toBe(
        reading.unit,
      );
      if (reading.id === "optical") {
        fixture.enter("temperature", "21");
        await fixture.click(language === "ru" ? "Сохранить запись" : "Save entry");
        expect(fixture.callWS).toHaveBeenLastCalledWith({
          type: "brewery/brews/correct_entry",
          batch_id: "batch-1",
          entry_id: "optical",
          expected_revision: 1,
          values: { instrument: optical, value: reading.value, temperature: 21 },
        });
      } else {
        await fixture.click(language === "ru" ? "Отмена" : "Cancel");
      }
      await vi.waitFor(() => {
        expect(fixture.root.querySelector("form")).toBeNull();
        expect(fixture.root.activeElement).toBe(edit);
        if (reading.id === "optical") {
          expect(row!.querySelector(".readings")?.textContent).toContain("21 °C");
        }
      });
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
        density:
          id === "1"
            ? { sg: 1.05, warning_key: "ui.density.outside_recommended_temperature" }
            : undefined,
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
  expect(stats(first!)).toEqual(["1.040", "1.074", "1.060–1.089", "2"]);
  expect(stats(other!)).toEqual(["1.030", "1.020", "1.020–1.020", "1"]);
  expect(rows(first!)[0]).toMatchObject({
    heading: "Пара #1",
    values: ["12.4 °P", "12.9 °Bx", "1.089", "> -0.1 °P"],
    sources: ["12.345 % · 20 °C", "13.987 °Bx · 22 °C"],
  });
  const distinctContexts = rows(first!)[0]!.context;
  expect(distinctContexts).toEqual(["Кипячение", "Кипячение · Конец"]);
  expect(rows(first!)[1]!.context).toHaveLength(1);
  expect(rows(first!)).toHaveLength(2);
  const warning = first!.querySelector('[data-code="ui.density.outside_recommended_temperature"]');
  expect(warning?.closest(".pair-instrument")?.querySelector("dt")?.textContent).toBe("Ареометр");
  expect(warning?.textContent).toContain("°t вне рекомендуемого диапазона");
  expect(first!.querySelectorAll(".pair-metric")).toHaveLength(4);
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
  await vi.waitFor(() =>
    expect(stats(groups()[0]!)).toEqual(["1.040", "1.060", "1.060–1.060", "1"]),
  );
  expect(groups()).toHaveLength(2);
  const [updated, unaffected] = groups();
  expect(rows(updated!)).toHaveLength(1);
  expect(rows(updated!)[0]).toMatchObject({
    heading: "Пара #1",
    values: ["10.2 °P", "10.6 °Bx", "1.060", "0 °P"],
    sources: ["10.123 % · 20 °C", "22 °C"],
  });
  expect(updated!.querySelector("ha-expansion-panel")).toBe(details);
  expect(details.expanded).toBe(true);
  expect(details.shadowRoot?.activeElement).toBe(summary);
  expect(stats(unaffected!)).toEqual(["1.030", "1.020", "1.020–1.020", "1"]);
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
    values: ["14.5 °P", "15.1 °Bx", "1.020", "+0.2 °P"],
    sources: ["14.456 % · 20 °C", "—"],
  });

  report = brewReport(4);
  fixture.push(state(4, observations.map(unlink)));
  await vi.waitFor(() => expect(section()?.textContent).toContain("Нет пригодных пар измерений"));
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
  expect(fixture.root.querySelector(".report")).toBeNull();
  reports[0]!.resolve(brewReport(1, { stage: "lautering" }));
  await vi.waitFor(() => expect(fixture.root.querySelector(".report")).toBeTruthy());
  fixture.push(brewSnapshot({ revision: 2 }));
  await vi.waitFor(() => expect(reports).toHaveLength(2));
  const article = fixture.root.querySelector(".report")!;
  const busy = () => article.closest("ha-card")?.getAttribute("aria-busy");
  const stale = () => article.querySelector(".report-status span:not([aria-hidden])");
  expect(busy()).toBe("true");
  expect(stale()).toBeNull();
  expect(article.textContent).not.toContain("Отчёт обновляется");
  reports[1]!.reject(new Error("report unavailable"));
  await vi.waitFor(() => expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy());
  expect(stale()?.textContent).toContain("Отчёт устарел");
  expect(busy()).toBe("false");
  await fixture.click("Повторить");
  await vi.waitFor(() => expect(reports).toHaveLength(3));
  expect(busy()).toBe("true");
  reports[2]!.resolve(brewReport(2, { stage: "lautering" }));
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".report")?.textContent).toContain("Промежуточный отчёт"),
  );
  await vi.waitFor(() => expect(busy()).toBe("false"));
  expect(stale()).toBeNull();
  expect(fixture.root.querySelector(".report")).toBe(article);
  await fixture.click("Журнал варки");
  fixture.push(brewSnapshot({ revision: 3 }));
  await fixture.click("Отчёт");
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
    const back = fixture.button("Brew")!;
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

  const endedAt = "2026-12-19T20:17:42Z";
  const calendarTime = () => fixture.root.querySelector<HTMLTimeElement>(".report header time");
  let report = brewReport(1, { stage: "lautering" });
  const fixture = brewFixture(brewSnapshot(), ({ type }) => {
    if (type === "brewery/brews/report") return report;
    throw new Error(String(type));
  });
  fixture.card.setConfig({ navigation_history: true });
  await fixture.open();
  const brewPosition = history.state;
  await fixture.click("Open report");
  const reportPosition = history.state;
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".report")?.textContent).toContain("Interim report"),
  );

  expect(calendarTime()?.dateTime).toBe(brewSnapshot().started_at);
  report = brewReport(2);
  fixture.push(brewSnapshot({ stage: "completed", revision: 2, stage_started_at: endedAt }));
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".report header")?.textContent).toContain("Completed"),
  );
  expect(fixture.root.querySelector(".report header")?.textContent).not.toContain("Interim report");
  expect(calendarTime()?.dateTime).toBe(endedAt);

  history.back();
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Completed"),
  );
  expect(fixture.button("Export refined BeerJSON")).toBeUndefined();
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
      if (type === "brewery/brews/get") {
        const snapshot = snapshots.get(batch_id);
        if (!snapshot) throw { code: "batch_not_found" };
        return snapshot;
      }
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
  function mount(historyEnabled = false, session?: { user: string; language: string }) {
    const card = document.createElement("brewery-current-brew-card") as CardElement;
    card.layout = session ? "panel" : undefined;
    card.preview = false;
    card.setConfig({ navigation_history: historyEnabled });
    card.hass = {
      language: session?.language ?? "en",
      callWS: callWS as HomeAssistant["callWS"],
      connection: socket as HomeAssistant["connection"],
      user: { id: session?.user, is_admin: true },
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
  currentButton(card, "Brews")!.click();
  await vi.waitFor(() => expect(currentRows(card)).toHaveLength(2));
  fixture.publish([currentBatch("batch-2")]);
  await vi.waitFor(() => expect(currentRows(card)).toHaveLength(1));
  fixture.publish([]);
  await vi.waitFor(() => expect(card.shadowRoot!.textContent).toContain("No active brews"));
  expect(currentButton(card, "Refresh")).toBeUndefined();
  expect(fixture.lists.size).toBe(1);
  expect(fixture.callWS.mock.calls).toEqual([[{ type: "brewery/brews/get", batch_id: "batch-1" }]]);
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
  const back = currentButton(card, "Brews")!;
  expect(back).toHaveProperty("accessibleLabel", "Return to the list of active brews");
  back.click();
  await vi.waitFor(() => expect(root.textContent).toContain("No active brews"));
  fixture.publish([currentBatch("batch-2")]);
  await vi.waitFor(() => expect(fixture.states.get("batch-2")?.size).toBe(1));
  currentButton(card, "Brews")!.click();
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
  currentButton(first, "Brews")!.click();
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
  const heading = () =>
    (root.querySelector(".stage h3") ?? root.querySelector(".heading h2"))?.textContent;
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

it.each(["brew", "report"] as const)(
  "returns from a restored current %s to the saved active-brew selection",
  async (screen) => {
    const { pop, previous } = mockHistory(onTestFinished);
    const back = vi.spyOn(history, "back").mockImplementation(() => pop(previous.at(-1)));
    onTestFinished(() => back.mockRestore());
    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "scrollHeight", { value: 1200 });
    const scrollingElement = vi
      .spyOn(document, "scrollingElement", "get")
      .mockReturnValue(scroller);
    const scrollTo = vi.spyOn(scroller, "scrollTo").mockImplementation((options) => {
      scroller.scrollTop = (options as ScrollToOptions).top ?? 0;
    });
    onTestFinished(() => {
      scrollingElement.mockRestore();
      scrollTo.mockRestore();
    });

    const user = `current-selection-${screen}`;
    const fixture = currentFixture(
      [
        brewSnapshot({
          stage: "transfer",
          commands: [
            { kind: "transition", name: "finish_brew", to: "completed", skipped_actions: [] },
          ],
        }),
        brewSnapshot({ batch_id: "batch-2" }),
      ],
      [currentBatch("batch-2"), currentBatch("batch-1")],
    );
    const first = fixture.mount(true, { user, language: "en" });
    await vi.waitFor(() => expect(currentRows(first)).toHaveLength(2));
    const key = sessionKey(user, location.pathname, "brewery-current-brew-card");
    onTestFinished(() => sessionStorage.removeItem(key));
    const saved = () => JSON.parse(sessionStorage.getItem(key)!);
    scroller.scrollTop = 320;
    window.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(saved()?.entries[0]?.context?.scroll).toBe(320));
    currentRows(first)[1]!.click();
    await vi.waitFor(() => expect(currentButton(first, "Finish brew day")).toBeTruthy());
    if (screen === "report") {
      currentButton(first, "Finish brew day")!.click();
      await vi.waitFor(() => expect(first.shadowRoot!.querySelector(".report")).toBeTruthy());
    }

    const selected = history.state;
    expect(saved().entries.map((entry: { screen: { name: string } }) => entry.screen.name)).toEqual(
      ["catalog", screen],
    );
    first.remove();
    const restored = fixture.mount(true, { user, language: "ru" });
    const root = restored.shadowRoot!;
    const section = screen === "report" ? ".report" : ".stage";
    await vi.waitFor(() => expect(root.querySelector(section)).toBeTruthy());
    expect(root.querySelector(section)).not.toBe(first.shadowRoot!.querySelector(section));
    expect(history.state).toEqual(selected);
    expect(currentRows(restored)).toHaveLength(0);
    const returnButton = currentButton(restored, "Варки")!;
    expect(returnButton).toHaveProperty("accessibleLabel", "Вернуться к списку активных варок");

    const subscriptions = fixture.subscribeMessage.mock.calls.filter(
      ([, request]) => request.type === "brewery/brews/subscribe",
    ).length;
    returnButton.click();
    await vi.waitFor(() => {
      expect(
        [...currentRows(restored)].map(
          (row) => row.querySelector('[slot="headline"]')?.textContent,
        ),
      ).toEqual(screen === "report" ? ["batch-2"] : ["batch-2", "batch-1"]);
      expect(scroller.scrollTop).toBe(320);
    });
    expect(back).toHaveBeenCalledOnce();
    expect(history.state).toEqual(previous.at(-1));
    expect(saved().cursor).toBe(0);
    expect(saved().entries[0].context.scroll).toBe(320);
    expect(root.querySelector(section)).toBeNull();
    expect(
      fixture.subscribeMessage.mock.calls.filter(
        ([, request]) => request.type === "brewery/brews/subscribe",
      ),
    ).toHaveLength(subscriptions);
  },
);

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
    { name: "Magnum", mass: (20 * 19) / 22, start: 15, end: 60 },
    { name: "Cascade", mass: (25 * 19) / 22, start: 45, end: 30 },
    { name: "Centennial", mass: (15 * 19) / 22, start: 70, end: 5 },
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
  program.other_additions = [{ stage: "boil", additions: program.boil!.additions }];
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
      ["1. Magnum", "17.3 g", "15", "60"],
      ["2. Cascade", "21.6 g", "45", "30"],
      ["3. Centennial", "13 g", "70", "5"],
    ]);
    expect(
      [...group.querySelectorAll("h4 span")].map((item) => item.textContent?.replace(/\s/g, " ")),
    ).toEqual(["90 min", "75 min"]);
    expect(group.textContent).toContain("Saccharification");
    expect(group.querySelector("ul")?.textContent?.replace(/\s/g, " ")).toContain(
      "Magnum · 17.3 g",
    );
  }
});

it("keeps precise weighing and milling instructions beside the compact grain total", async () => {
  const snapshot = preparationSnapshot();
  const operation = snapshot.commands[0];
  if (operation?.kind !== "action") throw new Error("Missing preparation action");
  snapshot.commands[0] = { ...operation, name: "prepare_grain" };
  const malt = { name: "Pale malt", mass: { value: 1.23456, unit: "kg" as const } };
  const munich = { name: "Munich", mass: { value: 3.66544, unit: "kg" as const } };
  snapshot.stage_program!.grain = {
    items: [
      { ...malt, mill: true },
      { ...munich, mill: true },
      { name: "Flakes", mass: { value: 12.34567890123456, unit: "g" }, mill: false },
    ],
    has_grain: true,
    requires_conditioning: true,
    requires_milling: true,
    milling_items: [malt, munich],
    total_mass: { value: 4.912345678901234, unit: "kg" },
    milling_mass: { value: 4.9, unit: "kg" },
    conditioning: {
      percentage: { value: 2, unit: "%" },
      water_mass: { value: 98, unit: "g" },
    },
  };
  const fixture = brewFixture(
    snapshot,
    () => {
      throw new Error("Unexpected write");
    },
    "en",
    "decimal_comma",
  );
  await fixture.open();
  const group = fixture.root.querySelector<ExpansionPanel>(".operations ha-expansion-panel")!;
  group.shadowRoot!.querySelector("button")!.click();
  expect([...group.querySelectorAll("tbody .quantity")].map((cell) => cell.textContent)).toEqual([
    "1,235 kg",
    "3,665 kg",
    "12 g",
  ]);
  expect(group.querySelector(".grain-summary")?.textContent).toContain("4,912 kg");
  expect(group.querySelector(".water-instruction")?.textContent?.trim()).toBe("Add 98 mL of water");
  expect(
    fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/brews/execute"),
  ).toBe(false);
});

it("retries readiness refusals and heats only after both groups are confirmed", async () => {
  renderNativeTransitionButton = true;
  onTestFinished(() => {
    renderNativeTransitionButton = false;
  });
  const snapshot = preparationSnapshot();
  const [brewery, transition] = snapshot.commands;
  if (brewery?.kind !== "action" || transition?.kind !== "transition")
    throw new Error("Invalid preparation fixture");
  const instruments = { ...brewery, name: "prepare_instruments" };
  const initiallyBlocked = {
    ...transition,
    blocking_actions: [brewery.name, instruments.name],
  };
  const afterBrewery = { ...transition, blocking_actions: [instruments.name] };
  snapshot.commands = [brewery, instruments, initiallyBlocked];

  const fact = (action: string, id: string) => ({
    entry: {
      type: "operation_completed" as const,
      action,
      stage: "preparation" as const,
      id,
      occurred_at: brewObserved,
    },
    form: { schema: [], data: {} },
    can_delete: true,
  });
  const breweryFact = fact(brewery.name, "brewery-ready");
  const preparing = brewSnapshot({
    ...snapshot,
    revision: 2,
    commands: [instruments, afterBrewery],
    journal: [
      {
        stage: "preparation",
        entered_at: brewStart,
        duration_seconds: 30,
        entries: [breweryFact],
      },
    ],
  });
  const reopened = brewSnapshot({ ...snapshot, revision: 3 });
  const prepared = brewSnapshot({
    ...preparing,
    revision: 5,
    commands: [{ ...transition, blocking_actions: [] }],
    journal: [
      {
        ...preparing.journal[0]!,
        entries: [breweryFact, fact(instruments.name, "instruments-ready")],
      },
    ],
  });
  const heating = brewSnapshot({
    ...snapshot,
    revision: 6,
    stage: "mash_water_heating",
    stage_program: {
      initial_grain: { value: 1.23456, unit: "kg" },
      initial_other_additions: [
        {
          kind: "hop",
          index: 2,
          name: "Mash Cascade",
          amount: { value: (20 * 19) / 22, unit: "g" },
        },
      ],
      mash_water: snapshot.stage_program!.mash_water,
    },
    commands: [{ kind: "transition", name: "start_mashing", to: "mashing", skipped_actions: [] }],
  });
  const mashing = brewSnapshot({
    ...snapshot,
    revision: 7,
    stage: "mashing",
    stage_program: { mash: snapshot.stage_program!.mash },
    commands: [],
  });

  const confirmRefusal = Promise.withResolvers<unknown>();
  const confirm = Promise.withResolvers<unknown>();
  const cancelRefusal = Promise.withResolvers<unknown>();
  const cancel = Promise.withResolvers<unknown>();
  const confirmInstruments = Promise.withResolvers<unknown>();
  const result = Promise.withResolvers<unknown>();
  const confirmBrewery = vi
    .fn()
    .mockReturnValueOnce(confirmRefusal.promise)
    .mockReturnValueOnce(confirm.promise)
    .mockReturnValueOnce({ outcome: "applied", state: { ...preparing, revision: 4 } });
  const cancelBrewery = vi
    .fn()
    .mockReturnValueOnce(cancelRefusal.promise)
    .mockReturnValueOnce(cancel.promise);
  const fixture = brewFixture(snapshot, (request) => {
    if (request.action === brewery.name) return confirmBrewery(request);
    if (request.type === "brewery/brews/delete_entry") return cancelBrewery(request);
    if (request.action === instruments.name) return confirmInstruments.promise;
    if (request.action === transition.name) return { outcome: "applied", state: heating };
    if (request.action === "start_mashing") return result.promise;
    throw new Error(String(request.action));
  });

  await fixture.open();
  const groups = fixture.root.querySelectorAll<ExpansionPanel>(".operations ha-expansion-panel");
  expect(groups).toHaveLength(2);
  const group = groups[0]!;
  const other = groups[1]!;
  const summary = group.shadowRoot!.querySelector("button")!;
  const otherSummary = other.shadowRoot!.querySelector("button")!;
  const button = group.querySelector<HaButton>("ha-button")!;
  const otherButton = other.querySelector<HaButton>("ha-button")!;
  const heat = fixture.root.querySelector<HaButton>(".transition ha-button")!;
  const description = () =>
    heat.shadowRoot!.querySelector("button")!.getAttribute("aria-description");
  const error = () => fixture.root.querySelector('[role="alert"]');
  const icon = (panel: ExpansionPanel) => panel.querySelector('[slot="leading-icon"] ha-icon');
  const count = () => fixture.root.querySelector(".readiness-count")?.textContent?.trim();
  const bothReasons = "Brewery not prepared. Instruments not prepared";
  const instrumentReason = "Instruments not prepared";
  const refusal = {
    code: "brew_action_unavailable",
    translation_domain: "brewery",
    translation_key: "brew_action_unavailable",
  };
  const execute = (action: string, revision: number) => ({
    type: "brewery/brews/execute",
    batch_id: snapshot.batch_id,
    expected_revision: revision,
    action,
  });
  const deleteBrewery = {
    type: "brewery/brews/delete_entry",
    batch_id: snapshot.batch_id,
    expected_revision: 2,
    entry_id: "brewery-ready",
  };

  function expectBlocked(reasons: string) {
    expect(heat.disabled).toBe(true);
    expect(description()).toBe(reasons);
    expect(fixture.root.querySelector(".transition [data-code]")).toBeNull();
    heat.click();
    expect(
      fixture.callWS.mock.calls.filter(([request]) => request.action === transition.name),
    ).toHaveLength(0);
  }
  function expectBothOpen() {
    expect(group.expanded).toBe(true);
    expect(other.expanded).toBe(true);
  }
  async function pressTwice(control: HaButton) {
    control.focus();
    control.click();
    control.click();
    await nextTick();
    expect(control).toHaveProperty("loading", true);
    expect(control.getAttribute("aria-busy")).toBe("true");
    expect(control.getAttribute("aria-disabled")).toBe("true");
  }
  async function expectRefusal() {
    await vi.waitFor(() => {
      expect(button.getAttribute("aria-busy")).toBe("false");
      expect(button.getAttribute("aria-disabled")).toBe("false");
      expect(button).toHaveProperty("loading", false);
      expect(error()?.textContent?.trim()).toBe("Could not complete the request. Try again.");
    });
    expectBothOpen();
  }

  summary.click();
  otherSummary.click();
  await vi.waitFor(() => expectBlocked(bothReasons));
  await pressTwice(button);
  expect(confirmBrewery.mock.calls).toEqual([[execute(brewery.name, 1)]]);
  expect(icon(group)).toBeNull();
  expectBothOpen();
  confirmRefusal.reject(refusal);
  await expectRefusal();
  expect(fixture.root.activeElement).toBe(button);
  expect(count()).toBe("Ready: 0 of 2");
  expect(icon(group)).toBeNull();
  expect(button.textContent?.trim()).toBe("Confirm readiness");
  expectBlocked(bothReasons);

  await pressTwice(button);
  expect(confirmBrewery.mock.calls).toEqual([
    [execute(brewery.name, 1)],
    [execute(brewery.name, 1)],
  ]);
  confirm.resolve({ outcome: "applied", state: preparing });
  await vi.waitFor(() => {
    expect(group.expanded).toBe(false);
    expect(description()).toBe(instrumentReason);
    expect(error()).toBeNull();
  });
  expect(group.shadowRoot!.activeElement).toBe(summary);
  expect(count()).toBe("Ready: 1 of 2");
  expect(other.expanded).toBe(true);
  expect(icon(group)?.getAttribute("icon")).toBe("mdi:check");
  expectBlocked(instrumentReason);

  summary.click();
  expectBothOpen();
  expect(button.textContent?.trim()).toBe("Cancel readiness");
  await pressTwice(button);
  expect(cancelBrewery.mock.calls).toEqual([[deleteBrewery]]);
  expect(icon(group)).toBeTruthy();
  otherSummary.focus();
  cancelRefusal.reject(refusal);
  await expectRefusal();
  expect(other.shadowRoot!.activeElement).toBe(otherSummary);
  expect(count()).toBe("Ready: 1 of 2");
  expect(icon(group)?.getAttribute("icon")).toBe("mdi:check");
  expect(button.textContent?.trim()).toBe("Cancel readiness");
  expectBlocked(instrumentReason);

  await pressTwice(button);
  expect(cancelBrewery.mock.calls).toEqual([[deleteBrewery], [deleteBrewery]]);
  cancel.resolve({ outcome: "applied", state: reopened });
  await vi.waitFor(() => {
    expect(button.textContent?.trim()).toBe("Confirm readiness");
    expect(description()).toBe(bothReasons);
    expect(error()).toBeNull();
  });
  expect(fixture.root.activeElement).toBe(button);
  expectBothOpen();
  expect(count()).toBe("Ready: 0 of 2");
  expect(icon(group)).toBeNull();
  expectBlocked(bothReasons);

  button.click();
  otherSummary.focus();
  await vi.waitFor(() => {
    expect(group.expanded).toBe(false);
    expect(description()).toBe(instrumentReason);
  });
  expect(other.shadowRoot!.activeElement).toBe(otherSummary);
  expectBlocked(instrumentReason);
  await pressTwice(otherButton);
  expect(
    fixture.callWS.mock.calls.filter(([request]) => request.action === instruments.name),
  ).toEqual([[execute(instruments.name, 4)]]);
  expect(count()).toBe("Ready: 1 of 2");
  expect(icon(other)).toBeNull();
  expectBlocked(instrumentReason);
  confirmInstruments.resolve({ outcome: "applied", state: prepared });
  await vi.waitFor(() => {
    expect(count()).toBe("Ready: 2 of 2");
    expect(description()).toBeNull();
    expect(heat.disabled).toBe(false);
  });
  expect(icon(other)?.getAttribute("icon")).toBe("mdi:check");
  expect(other.shadowRoot!.activeElement).toBe(otherSummary);
  await fixture.click("Start heating mash water");
  expect(
    fixture.callWS.mock.calls.filter(([request]) => request.action === transition.name),
  ).toEqual([[execute(transition.name, 5)]]);
  await vi.waitFor(() => expect(fixture.root.textContent).toContain("Initial grain charge"));
  expect(
    [...fixture.root.querySelectorAll("dt")].find(
      (item) => item.textContent === "Initial grain charge",
    )?.nextElementSibling?.textContent,
  ).toBe("1.235 kg");

  const charge = [...fixture.root.querySelectorAll("dt")].find(
    (item) => item.textContent === "Mash Cascade",
  );
  expect(charge?.nextElementSibling?.textContent?.replace(/\s/g, " ")).toBe("17.3 g");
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
      expected_revision: 6,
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
  const additions = [0, 1].map((index) => ({
    ...planned,
    index,
    number: index + 1,
    amount: { unit: "g" as const, value: (20 * 19) / 22 },
  }));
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
    ...fixture.root.querySelectorAll<HaCheckbox>('ha-checkbox[aria-label*="Whirlfloc"]'),
  ];
  for (const [index, revision] of [
    [0, 1],
    [1, 2],
  ] as const) {
    await vi.waitFor(() => expect(buttons()).toHaveLength(2));
    const button = buttons()[index]!;
    expect(fixture.root.textContent?.replace(/\s/g, " ")).toContain("17.3 g");
    expect(button.getAttribute("aria-label")).toMatch(new RegExp(`^${index + 1}\\.`));
    button.click();
    button.click();
    await vi.waitFor(() => expect(button).toHaveProperty("checked", true));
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
  expect(buttons().map((button) => button.checked)).toEqual([true, true]);
  buttons()[0]!.click();
  await vi.waitFor(() => expect(buttons().map((button) => button.checked)).toEqual([false, true]));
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

const lactosePlan = 530.2226086956522;
it.each([
  ["fermentable", lactosePlan, lactosePlan, "530,2", undefined],
  ["fermentable", lactosePlan, lactosePlan, "530,2", 500],
  ["hop", 25.93456789, 25.93456789, "25,9", undefined],
  ["malt", 757.5, 757.5, "758", undefined],
  ["fermentable", lactosePlan, 500.12345, "500,12345", undefined],
] as const)(
  "saves %s plan %s and fact %s displayed as %s with edit %s",
  async (kind, planned, initial, shown, edit) => {
    const unit = "g";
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
                amount: { unit, value: initial },
              },
              can_delete: true,
              ingredient: { name: "Lactose", amount: { unit, value: planned } },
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
                data: { amount: initial, occurred_at: "2026-10-25T04:00:00" },
              },
            },
          ],
        },
      ],
    });

    const fixture = brewFixture(
      snapshot,
      () => ({ outcome: "applied", state: { ...snapshot, revision: 2 } }),
      "en",
      "decimal_comma",
    );
    await fixture.open();
    await fixture.click("Open log");
    const pencil = () => fixture.root.querySelector<HTMLElement>(".entry-content ha-icon-button");
    await vi.waitFor(() => expect(pencil()).toBeTruthy());
    pencil()!.click();
    await vi.waitFor(() => expect(fixture.input("amount")?.value).toBe(shown));
    if (edit !== undefined) fixture.enter("amount", String(edit));
    else fixture.enter("occurred_at", "2026-10-25T04:00:01");
    await fixture.click("Save entry");
    expect(
      fixture.callWS.mock.calls.find(([r]) => r.type === "brewery/brews/correct_entry")?.[0],
    ).toMatchObject({ values: { amount: edit ?? initial } });
  },
);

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
    const row = fixture.root.querySelector(".additions ha-checkbox.operation");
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
      kind: "malt" as const,
      amount: { value: 0.3474, unit: "kg" as const },
      step: 2,
      step_offset_seconds: 600,
    },
    {
      ...base,
      ...stageOffset,
      phase: "mash" as const,
      index: 2,
      number: 2,
      name: "Mash pH",
      kind: "malt" as const,
      amount: { value: 1.2345, unit: "kg" as const },
    },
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
      [...fixture.root.querySelectorAll<HaCheckbox>("ha-checkbox.operation")].filter((button) =>
        additions.some(({ name }) => button.getAttribute("aria-label")?.includes(name)),
      );
    await vi.waitFor(() =>
      expect(
        rows().map((button) => normalized(button.querySelector("small")?.textContent)),
      ).toEqual(labels),
    );
    if (stage === "mashing") {
      expect(normalized(rows()[0].textContent)).toContain("347 g");
      expect(normalized(rows()[1].textContent)).toContain("1.235 kg");
      fixture.push(
        brewSnapshot({
          stage,
          revision: preparation.revision + index + 2,
          additions: [...additions],
          journal: [
            {
              stage,
              entered_at: brewStart,
              duration_seconds: 30,
              entries: additions.map(({ index }) => ({
                entry: {
                  type: "ingredient_added",
                  ingredient_kind: "malt",
                  recipe_addition_index: index,
                  id: `malt-${index}`,
                  stage,
                  occurred_at: brewObserved,
                },
                form: { schema: [], data: {} },
                can_delete: true,
              })),
            },
          ],
        }),
      );
      await vi.waitFor(() => expect(rows().map((row) => row.checked)).toEqual([true, true]));
      expect(normalized(rows()[0].textContent)).toContain("347 g");
      expect(normalized(rows()[1].textContent)).toContain("1.235 kg");
    }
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
      fixture.root.querySelector<HaCheckbox>(
        `ha-checkbox[aria-label="Transfer ${index} · ${label}"]`,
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
    expect(
      fixture.root.querySelector('.transition [data-code="record_transfer_yeast"]')?.textContent,
    ).toContain("Yeast addition not confirmed");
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
    expect(yeastButton("US-05", 1)).toHaveProperty("checked", true);
    yeastButton("US-05", 1)!.click();
    expect(writes()).toHaveLength(2);
    delayed.resolve({ outcome: "applied", state: results[1]! });
    await vi.waitFor(() => expect(yeastButton(strain)).toHaveProperty("checked", true));
    expect(writes()[1]).toMatchObject({
      action: "record_transfer_yeast",
      expected_revision: 2,
      values: { entry_id: "transfer-2", yeast_index: String(yeastIndex) },
    });
    yeastButton(strain)!.click();
    await vi.waitFor(() => expect(haptics).toEqual(["failure"]));
    await vi.waitFor(() => expect(yeastButton(strain)?.getAttribute("aria-busy")).toBe("false"));
    expect(yeastButton(strain)).toHaveProperty("checked", true);
    expect(haptics).not.toContain("selection");
    yeastButton(strain)!.click();
    await vi.waitFor(() => expect(yeastButton("Not pitched")).toHaveProperty("checked", false));
    expect(writes()[3]).toMatchObject({
      action: "record_transfer_yeast",
      expected_revision: 3,
      values: { entry_id: "transfer-2", yeast_index: "none" },
    });
    fixture.push(results[2]!);
    await nextTick();
    expect(haptics.filter((event) => event === "selection")).toEqual(["selection"]);
    expect(yeastButton("US-05", 1)).toHaveProperty("checked", true);
  },
);

it("retains batch diagnostics and recipe notes through reconnect until a fresh overview arrives", async () => {
  const plannedAt = "2026-12-09T14:00:00Z";
  const initial = {
    batch: {
      id: "batch-1",
      brew: { recipe_id: stout.recipe.id, planned_at: plannedAt, journal: [] },
    },
    revision: 1,
    effective_recipe: {
      ...stout.recipe,
      beerjson: { ...stout.recipe.beerjson, notes: "Keep the brew day notes open." },
    },
    diagnostics: [{ code: "boil_time", severity: "info" }],
  };
  const clean = { ...initial, revision: 2, diagnostics: [] };
  const late = Promise.withResolvers<typeof initial>();
  const fresh = Promise.withResolvers<typeof clean>();
  const reads = vi
    .fn()
    .mockResolvedValueOnce(initial)
    .mockReturnValueOnce(late.promise)
    .mockReturnValueOnce(fresh.promise);
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    switch (type) {
      case "brewery/recipes/list":
        return [];
      case "brewery/batches/list":
        return [
          {
            batch_id: initial.batch.id,
            recipe_id: stout.recipe.id,
            recipe_name: stout.recipe.beerjson.name,
            planned_at: plannedAt,
            status: "planned",
            revision: 1,
          },
        ];
      case "brewery/batches/get":
        return reads();
      default:
        throw new Error(type);
    }
  });
  const root = mountCatalog(
    callWS as HomeAssistant["callWS"],
    false,
    undefined,
    connection,
  ).shadowRoot!;
  const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
  const diagnostics = () =>
    root.querySelector<ExpansionPanel>(".recipe-diagnostics ha-expansion-panel");
  await vi.waitFor(() => expect(row()).toBeTruthy());
  row()!.click();
  await vi.waitFor(() => expect(diagnostics()).toBeTruthy());
  const panel = diagnostics()!;
  const notes = [...root.querySelectorAll<ExpansionPanel>("ha-expansion-panel")].find(
    (section) => section.header === "Recipe notes",
  )!;
  const count = callWS.mock.calls.length;
  notes.shadowRoot!.querySelector("button")!.click();
  const button = panel.shadowRoot!.querySelector("button")!;
  button.click();
  button.focus();
  expect(callWS.mock.calls).toHaveLength(count);
  const heading = root.querySelector<HTMLElement>(".recipe-heading h2")!;
  const restoreFocus = vi.spyOn(heading, "focus");

  function reconnect() {
    connection.connected = false;
    connection.dispatchEvent(new Event("disconnected"));
    connection.connected = true;
    connection.dispatchEvent(new Event("ready"));
  }
  reconnect();
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
  expect(diagnostics()).toBe(panel);
  expect(panel.expanded).toBe(true);
  expect(notes.expanded).toBe(true);
  reconnect();
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(3));
  fresh.resolve(clean);
  await vi.waitFor(() => expect(diagnostics()).toBeNull());
  expect(restoreFocus).toHaveBeenCalledWith({ preventScroll: true });
  expect(notes.isConnected && notes.expanded).toBe(true);
  late.resolve(initial);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(diagnostics()).toBeNull();
});

it("keeps the mounted recipe coherent across reconnect and ignores a superseded diagnostic read", async () => {
  const initial = {
    ...stout,
    diagnostics: [{ code: "boil_time", severity: "info" }],
  };
  const clean = {
    ...initial,
    revision: initial.revision + 1,
    recipe: { ...initial.recipe, beerjson: { ...initial.recipe.beerjson, name: "Updated A" } },
    diagnostics: [],
  };
  const other = {
    ...initial,
    recipe: {
      ...initial.recipe,
      id: "other",
      beerjson: { ...initial.recipe.beerjson, name: "Recipe B" },
    },
    diagnostics: [{ code: "efficiency", severity: "info" }],
  };
  const socket = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  const old = Promise.withResolvers<typeof initial>();
  const fresh = Promise.withResolvers<typeof clean>();
  const reads = vi
    .fn()
    .mockResolvedValueOnce(initial)
    .mockReturnValueOnce(old.promise)
    .mockReturnValueOnce(fresh.promise);
  const callWS = vi.fn(async (request: Record<string, unknown>) => {
    switch (request.type) {
      case "brewery/recipes/list":
        return [recipeEntry(initial), recipeEntry(other)];
      case "brewery/batches/list":
        return [];
      case "brewery/recipes/get":
        return request.recipe_id === other.recipe.id ? other : reads();
      default:
        throw new Error(String(request.type));
    }
  });
  const root = mountCatalog(
    callWS as HomeAssistant["callWS"],
    false,
    undefined,
    socket,
  ).shadowRoot!;
  const rows = () => [...root.querySelectorAll<HTMLElement>(".recipes ha-list-item-button")];
  const panel = () => root.querySelector<ExpansionPanel>(".recipe-diagnostics ha-expansion-panel");
  await vi.waitFor(() => expect(rows()).toHaveLength(2));
  rows()
    .find((row) => row.textContent?.includes(initial.recipe.beerjson.name))!
    .click();
  await vi.waitFor(() => expect(panel()).toBeTruthy());
  const originalPanel = panel()!;
  const heading = root.querySelector("h2")!;
  const focus = vi.spyOn(heading, "focus");
  const button = originalPanel.shadowRoot!.querySelector("button")!;
  const before = callWS.mock.calls.length;
  button.click();
  button.focus();
  expect(callWS.mock.calls).toHaveLength(before);
  socket.connected = false;
  socket.dispatchEvent(new Event("disconnected"));
  await nextTick();
  socket.connected = true;
  socket.dispatchEvent(new Event("ready"));
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
  expect(panel()).toBe(originalPanel);
  expect(originalPanel.expanded).toBe(true);
  expect(originalPanel.shadowRoot!.activeElement).toBe(button);
  expect(heading.textContent).toBe(initial.recipe.beerjson.name);
  expect(originalPanel.querySelector('[data-code="boil_time"]')).toBeTruthy();
  socket.dispatchEvent(new Event("ready"));
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(3));
  fresh.resolve(clean);
  await vi.waitFor(() => {
    expect(panel()).toBeNull();
    expect(heading.textContent).toBe("Updated A");
    expect(root.activeElement).toBe(heading);
  });
  expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  old.resolve(initial);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(panel()).toBeNull();
  expect(heading.textContent).toBe("Updated A");

  root.querySelector<HTMLElement>(".navigation ha-button")!.click();
  await vi.waitFor(() => expect(rows()).toHaveLength(2));
  rows()
    .find((row) => row.textContent?.includes("Recipe B"))!
    .click();
  await vi.waitFor(() => expect(panel()?.querySelector('[data-code="efficiency"]')).toBeTruthy());
  expect(panel()!.expanded).toBe(false);
  expect(panel()!.querySelector('[data-code="boil_time"]')).toBeNull();
});

it.each(["empty", "absent"] as const)(
  "keeps recipe diagnostics revision-aligned through refusal and a delayed reimport read (%s)",
  async (projection) => {
    const path = "$.beerjson.recipes[0].ingredients.culture_additions";
    const requestFailed = "Add yeast in the recipe editor";
    let current = stout;
    const refreshed = Promise.withResolvers<typeof stout & { diagnostics?: [] }>();
    const initialDiagnostics = [
      {
        code: "bjcp",
        severity: "warning",
        ranges: [
          { metric: "ibu", min: 20, max: 40, value: 40.1, unit: "IBUs" },
          { metric: "alcohol_by_volume", min: 4, max: 6, value: 6.04, unit: "%" },
        ],
      },
    ];
    const callWS = vi.fn(async (request: Record<string, unknown>) => {
      switch (request.type) {
        case "brewery/recipes/list":
          return [recipeEntry(current)];
        case "brewery/recipes/get":
          return current === stout
            ? { ...current, diagnostics: initialDiagnostics }
            : refreshed.promise;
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
    await vi.waitFor(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click();
    await vi.waitFor(() => expect(reimport()).toBeTruthy());
    selectMenuItem(reimport()!);
    await vi.waitFor(() => expect(root.textContent).toContain("Replace recipe Dry stout"));
    const back = root.querySelector<HTMLElement & { accessibleLabel: string }>(
      ".navigation ha-button",
    )!;
    expect(back.textContent?.trim()).toBe("Recipe");
    expect(back.accessibleLabel).toBe("Return to recipe");
    back.click();
    await vi.waitFor(() => expect(reimport()?.localName).toBe("ha-dropdown-item"));
    expect(writes()).toHaveLength(0);
    const panel = root.querySelector<ExpansionPanel>(".recipe-diagnostics ha-expansion-panel")!;
    const callsBeforeDisclosure = callWS.mock.calls.length;
    panel.shadowRoot!.querySelector("button")!.click();
    expect(panel.expanded).toBe(true);
    expect(panel.textContent).toContain("40.1");
    expect(panel.textContent).toContain("6.04");
    expect(callWS.mock.calls).toHaveLength(callsBeforeDisclosure);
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
    await vi.waitFor(() => {
      expect(
        callWS.mock.calls.filter(([request]) => request.type === "brewery/recipes/get"),
      ).toHaveLength(3);
      expect(root.querySelector('input[type="file"]')).toBeNull();
    });
    expect(root.textContent).not.toContain("Revised stout");
    expect(root.querySelector(".diagnostics-unavailable")).toBeNull();
    refreshed.resolve(projection === "empty" ? { ...current, diagnostics: [] } : current);
    await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Revised stout"));
    expect(root.querySelector(".recipe-diagnostics")).toBeNull();
    expect(Boolean(root.querySelector(".diagnostics-unavailable"))).toBe(projection === "absent");
    expect(root.activeElement).toBe(root.querySelector("h2"));
    expect(
      callWS.mock.calls.filter(([request]) => request.type === "brewery/recipes/get"),
    ).toHaveLength(3);
    expect(writes()).toEqual(
      ["missing yeast", "valid recipe"].map((document) => ({
        type: "brewery/recipes/reimport",
        recipe_id: stout.recipe.id,
        expected_revision: stout.revision,
        document,
        position: 0,
      })),
    );
  },
);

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
      const read = current.callWS.getMockImplementation()!;
      let writes = 0;
      current.callWS.mockImplementation((request) =>
        request.type === "brewery/brews/execute"
          ? ++writes === 1
            ? first.promise
            : late.promise
          : read(request),
      );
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
  const { card: original, callWS } = await openBatchCreation(create, {
    readForm: () =>
      batchCreateForm({
        schema: planningSchema,
        data: {
          planned_at: "2026-12-09T14:00:00",
          sparge_water_volume: 0,
          sparge_water_reserve_volume: 2,
        },
      }),
  });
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
  detachAndExpire(first);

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
  await vi.waitFor(() => expect(input(third)?.value).toBe(""));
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
  const state = {
    revision: 1,
    batchRevision: 10,
    basis: { mash: 23, sparge: originalSparge } as { mash: number | null; sparge: number | null },
    scaleAvailable: true,
    waterTargets: undefined as { sulfate: number } | undefined,
    legacySalts: false,
    externallyStarted: false,
    canStart: false,
    readFails: false,
    readGate: undefined as Promise<void> | undefined,
    savedMash: 23 as number | undefined,
    savedSparge: originalSparge,
    savedScale: undefined as number | undefined,
    language: "en",
    layout: "panel",
  };
  const previews: ReturnType<typeof Promise.withResolvers<unknown>>[] = [];
  const waterPreviews: ReturnType<typeof Promise.withResolvers<unknown>>[] = [];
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
      case "brewery/batches/get": {
        if (state.readGate) await state.readGate;
        if (state.readFails) throw new Error("Read failed");
        if (state.externallyStarted)
          return {
            batch: {
              id: batchId,
              brew: { planned_at, started_at: planned_at, recipe: stout.recipe },
            },
            revision: state.batchRevision + 1,
          };
        const editForm = {
          ...form,
          schema: form.schema.filter(
            (field) => state.scaleAvailable || (field as { name: string }).name !== "scale_recipe",
          ),
          data: {
            ...Object.fromEntries(
              Object.entries(form.data).filter(
                ([name]) => state.scaleAvailable || name !== "scale_recipe",
              ),
            ),
            mash_water_volume: state.savedMash,
            sparge_water_volume: state.savedSparge,
            scale_recipe: state.savedScale !== undefined,
          },
        };
        return {
          batch: {
            id: batchId,
            brew: {
              planned_at: planned_at + "Z",
              ...(state.legacySalts && { recipe_id: "stout" }),
            },
            recipe_scale: state.savedScale,
            ...(state.legacySalts
              ? {
                  water_plan: {
                    salt_additions: {
                      calcium_chloride_dihydrate: { mash: { value: 1.15, unit: "g" } },
                    },
                  },
                }
              : {}),
          },
          water_targets: state.waterTargets,
          water_plan_status: state.legacySalts || state.canStart ? "accepted" : undefined,
          effective_recipe: stout.recipe,
          recipe_revision: state.revision,
          revision: state.batchRevision,
          edit_form: editForm,
          start_form: state.canStart ? { schema: [], data: {} } : undefined,
          original_water_volumes: state.basis,
        };
      }
      case "brewery/batches/preview_grain": {
        if (previewGrain) return previewGrain(request);
        const mass = { value: 2, unit: "kg" };
        const labels = state.revision % 2 ? ["Pale", "Vienna"] : ["Vienna", "Pale"];
        return {
          options: labels.map((name, index) => ({ index, name, mass })),
          grain: { has_grain: true, total_mass: mass, milling_mass: mass },
        };
      }
      case "brewery/batches/preview_draft_water_plan": {
        request.id = waterPreviews.length + 1;
        const preview = Promise.withResolvers<unknown>();
        waterPreviews.push(preview);
        return preview.promise;
      }
      case "brewery/batches/preview_scaling": {
        const preview = Promise.withResolvers<unknown>();
        previews.push(preview);
        return preview.promise;
      }
      case "brewery/batches/create":
      case "brewery/batches/patch_cooling":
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
    card.layout = state.layout;
    card.preview = false;
    card.setConfig({ navigation_history: false });
    card.hass = {
      language: state.language,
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
    [...root.querySelectorAll<HTMLElement>("button, ha-button, ha-icon-button")].find(
      (element) => (element.getAttribute("label") ?? element.textContent?.trim()) === label,
    );
  const input = (selector: string) => root.querySelector<HTMLInputElement>(selector)!;
  const requests = (type: string) =>
    callWS.mock.calls.map(([request]) => request).filter((request) => request.type === type);
  return {
    state,
    previews,
    waterPreviews,
    button,
    input,
    requests,
    lastRead: () =>
      callWS.mock.results[
        callWS.mock.calls.findLastIndex(([request]) => request.type === "brewery/batches/get")
      ]?.value,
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
    async open(edit = true, editLabel = "Add water preparation") {
      if (!batchId) return openPlanFromCatalog(root);
      const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
      await vi.waitFor(() => expect(row()).toBeTruthy());
      row()!.click();
      const technology = () => root.querySelector<HTMLElement>("#batch-tab-technology");
      await vi.waitFor(() => expect(technology()).toBeTruthy());
      if (edit) await vi.waitFor(() => expect(button(editLabel)).toBeTruthy());
      technology()!.click();
      await nextTick();
      if (edit) button(editLabel)!.click();
    },
    card: () => card,
    replace(between?: () => void, cold = false) {
      if (cold) detachAndExpire(card);
      else card.remove();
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

it("shows a scaled nonmetric ingredient beside the exact original in the comparison", async () => {
  const scale = 30 / 23;
  const plan = planningReviewFixture("precision-tsp", "precision-tsp");
  await plan.open();
  plan.scaling(true);
  await vi.waitFor(() => expect(plan.previews).toHaveLength(1));
  const recipe = (value: number) => ({
    ...stout.recipe,
    beerjson: {
      ...stout.recipe.beerjson,
      ingredients: {
        ...stout.recipe.beerjson.ingredients,
        miscellaneous_additions: [
          { name: "Vanilla", type: "flavor", amount: { value, unit: "tsp" } },
          { name: "Other", type: "flavor", amount: { value: 1.234567 * value, unit: "tsp" } },
        ],
      },
    },
  });
  plan.previews[0].resolve({
    recipe_revision: 1,
    recipe_scale: scale,
    volumes: { mash: 30, sparge: 15 * scale },
    original: recipe(1),
    effective: recipe(scale),
  });
  const amounts = (name: string) => {
    const row = [...plan.root().querySelectorAll(".ingredient-table.comparison tbody tr")].find(
      (row) => row.querySelector("th")?.textContent?.trim() === name,
    );
    return [...(row?.querySelectorAll("td") ?? [])].map((cell) => cell.textContent?.trim());
  };
  await vi.waitFor(() => expect(amounts("Vanilla")).toEqual(["1 US tsp", "1.3 US tsp"]));
  expect(amounts("Other")).toEqual(["1.234567 US tsp", "1.6 US tsp"]);
  expect(plan.writes()).toHaveLength(0);
});

it.each([
  [15.2, 12, "0.8"],
  [16, 12.63, "0.842"],
])("shows a compact water plan for %s L of mash water", async (mash, summary, factor) => {
  const scale = mash / 19;
  const sparge = 15 * scale;
  const id = `precision-${mash}`;
  const plan = planningReviewFixture(id, id, 15, undefined, (request) => {
    plan.state.savedMash = request.mash_water_volume as number;
    plan.state.savedSparge = request.sparge_water_volume as number;
    plan.state.savedScale = request.recipe_scale as number;
    plan.state.batchRevision++;
    return {};
  });
  plan.state.basis = { mash: 19, sparge: 15 };
  plan.state.savedMash = mash;
  plan.state.savedSparge = sparge;
  plan.state.savedScale = scale;
  await plan.open(false);
  await vi.waitFor(() => {
    expect(plan.root().querySelector(".water-volumes div:nth-child(2) dd")?.textContent).toBe(
      `${summary} L`,
    );
    expect(plan.root().querySelector(".water-metrics")?.textContent).toContain(`×${factor}`);
  });
  const edit = plan.button("Add water preparation") ?? plan.button("Edit water preparation");
  edit!.click();
  await vi.waitFor(() =>
    expect(plan.input('input[id$="-sparge_water_volume"]')?.value).toBe(String(summary)),
  );
  expect(plan.writes()).toHaveLength(0);
  if (mash !== 16) return;

  await vi.waitFor(() => expect(plan.previews).toHaveLength(1));
  plan.previews[0].resolve({
    recipe_revision: 1,
    recipe_scale: scale,
    volumes: { mash, sparge },
    original: stout.recipe,
    effective: stout.recipe,
  });
  await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
  const reads = () => plan.requests("brewery/batches/get");
  const count = reads().length;
  plan.confirm().click();
  await vi.waitFor(() => {
    expect(reads()).toHaveLength(count + 1);
    expect(plan.root().querySelector(".water-volumes div:nth-child(2) dd")?.textContent).toBe(
      "12.63 L",
    );
  });
  expect(plan.writes()).toEqual([
    expect.objectContaining({
      type: "brewery/batches/set_water_volumes",
      batch_id: id,
      expected_revision: 10,
      mash_water_volume: 16,
      sparge_water_volume: sparge,
      recipe_scale: scale,
    }),
  ]);
  expect(await plan.lastRead()).toMatchObject({
    batch: { recipe_scale: scale },
    edit_form: { data: { sparge_water_volume: sparge } },
    revision: 11,
  });
  (plan.button("Add water preparation") ?? plan.button("Edit water preparation"))!.click();
  await vi.waitFor(() =>
    expect(plan.input('input[id$="-sparge_water_volume"]')?.value).toBe(String(summary)),
  );
});

it("explains an unavailable scale from the latest batch read and omits it from the write", async () => {
  const plan = planningReviewFixture("water-basis", "water-basis", 0, undefined, () => ({}));
  plan.state.scaleAvailable = false;
  plan.state.basis = { mash: null, sparge: 15 };
  await plan.open();

  const unavailable = () => plan.root().querySelector(".scale-unavailable");
  const why = () => unavailable()?.querySelector("small")?.textContent?.trim();
  const notice = () => plan.root().querySelector(".water-dirty");
  await vi.waitFor(() => {
    expect(why()).toBe("Could not determine the original mash water volume");
    expect(unavailable()?.querySelector("ha-selector")).toMatchObject({
      value: false,
      disabled: true,
    });
  });
  expect(notice()).toBeNull();
  unavailable()
    ?.querySelector("ha-selector")
    ?.dispatchEvent(new CustomEvent("value-changed", { detail: { value: true } }));
  expect(plan.previews).toHaveLength(0);

  const updateBasis = async (mash: number | null, sparge: number | null, message: string) => {
    plan.state.basis = { mash, sparge };
    plan.state.revision++;
    plan.reconnect();
    await vi.waitFor(() => expect(why()).toBe(message));
    expect(notice()).toBeNull();
  };
  await updateBasis(23, null, "Could not determine the original sparge water volume");
  await updateBasis(null, null, "Could not determine the original water volumes for scaling");
  plan.state.readFails = true;
  plan.reconnect();
  await vi.waitFor(() => expect(plan.button("Retry")).toBeTruthy());
  expect(why()).toBeUndefined();
  expect(plan.confirm().disabled).toBe(true);
  plan.state.readFails = false;
  plan.state.revision++;
  plan.state.basis = { mash: 0, sparge: 0 };
  plan.button("Retry")!.click();
  await vi.waitFor(() =>
    expect(why()).toBe("The original mash and sparge water volumes are both zero"),
  );

  // The backend can permit one zero when the other vessel supplies the scale basis.
  plan.state.scaleAvailable = true;
  plan.state.basis = { mash: 23, sparge: 0 };
  plan.state.revision++;
  plan.reconnect();
  await vi.waitFor(() => expect(unavailable()).toBeNull());
  expect(plan.root().querySelector("ha-selector")).toHaveProperty("name", "scale_recipe");
  plan.state.scaleAvailable = false;
  await updateBasis(null, null, "Could not determine the original water volumes for scaling");
  plan.enter('input[id$="-mash_water_volume"]', "23.25");
  await vi.waitFor(() => expect(notice()).not.toBeNull());
  expect(plan.previews).toHaveLength(0);
  expect(plan.writes()).toHaveLength(0);
  plan.confirm().click();
  await vi.waitFor(() =>
    expect(plan.writes()).toEqual([
      {
        type: "brewery/batches/set_water_volumes",
        batch_id: "water-basis",
        expected_revision: 10,
        expected_recipe_revision: plan.state.revision,
        mash_water_volume: 23.25,
        sparge_water_volume: 0,
        sparge_water_reserve_volume: 2,
      },
    ]),
  );
});

it.each(["planning_conflict", "water_plan_outdated"])(
  "hides the scale explanation during a failed refresh after %s",
  async (code) => {
    const save = Promise.withResolvers<never>();
    const get = Promise.withResolvers<void>();
    const id = `water-conflict-${code}`;
    const plan = planningReviewFixture(id, id, 15, undefined, () => save.promise);
    plan.state.basis = { mash: null, sparge: null };
    plan.state.scaleAvailable = false;
    await plan.open();
    const why = () => plan.root().querySelector(".scale-unavailable small")?.textContent?.trim();
    const reserve = 'input[id$="-sparge_water_reserve_volume"]';
    await vi.waitFor(() =>
      expect(why()).toBe("Could not determine the original water volumes for scaling"),
    );
    const reads = () => plan.requests("brewery/batches/get");
    const count = reads().length;
    plan.enter(reserve, "4.125");
    await nextTick();
    plan.confirm().click();
    plan.state.readGate = get.promise;
    save.reject({ code });
    await vi.waitFor(() => expect(reads()).toHaveLength(count + 1));
    expect(why()).toBeUndefined();
    expect(plan.confirm().disabled).toBe(true);
    expect(plan.input(reserve).value).toBe("4.125");
    get.reject(new Error("Read failed"));
    await vi.waitFor(() => expect(plan.button("Retry")).toBeTruthy());
    expect(why()).toBeUndefined();
    plan.state.readGate = undefined;
    plan.state.batchRevision++;
    plan.state.basis = { mash: 0, sparge: 0 };
    plan.button("Retry")!.click();
    await vi.waitFor(() =>
      expect(why()).toBe("The original mash and sparge water volumes are both zero"),
    );
    expect(plan.input(reserve).value).toBe("4.125");
    expect(reads()).toHaveLength(count + 2);
    expect(plan.previews).toHaveLength(0);
    expect(plan.writes()).toEqual([
      {
        type: "brewery/batches/set_water_volumes",
        batch_id: id,
        expected_revision: 10,
        expected_recipe_revision: 1,
        mash_water_volume: 23,
        sparge_water_volume: 15,
        sparge_water_reserve_volume: 4.125,
      },
    ]);
  },
);

it("tracks invalid raw water input in Masonry without a navigation session", async () => {
  const plan = planningReviewFixture("water-masonry", "water-masonry");
  plan.state.layout = "masonry";
  plan.state.savedMash = undefined;
  plan.state.language = "ru";
  plan.replace();
  const storage = vi.spyOn(sessionStorage, "setItem");
  onTestFinished(() => storage.mockRestore());
  await plan.open(true, "Добавить водоподготовку");
  const mash = 'input[id$="-mash_water_volume"]';
  const dirty = () => plan.root().querySelector(".water-dirty");
  await vi.waitFor(() => expect(plan.input(mash)?.value).toBe(""));
  expect(dirty()).toBeNull();

  plan.enter(mash, ",");
  await vi.waitFor(() => expect(dirty()?.textContent?.trim()).toBe("Есть несохранённые изменения"));
  expect(plan.input(mash).value).toBe(",");
  plan.enter(mash, "");
  await vi.waitFor(() => expect(dirty()).toBeNull());
  expect(plan.input(mash).value).toBe("");
  expect(plan.writes()).toHaveLength(0);
  expect(storage).not.toHaveBeenCalled();
});

it("compares restored raw water input with the latest confirmed plan", async () => {
  const save = Promise.withResolvers<never>();
  const plan = planningReviewFixture(
    "water-dirty",
    "water-dirty",
    15,
    undefined,
    () => save.promise,
  );
  plan.state.savedMash = undefined;
  plan.state.language = "ru";
  plan.replace();
  await plan.open(true, "Добавить водоподготовку");
  const mash = 'input[id$="-mash_water_volume"]';
  const dirty = () => plan.root().querySelector(".water-dirty");
  await vi.waitFor(() => expect(plan.input(mash)?.value).toBe(""));
  expect(dirty()).toBeNull();
  plan.enter(mash, ",");
  await vi.waitFor(() => expect(dirty()).not.toBeNull());
  plan.replace();
  await vi.waitFor(() => {
    expect(plan.input(mash)?.value).toBe(",");
    expect(dirty()).not.toBeNull();
  });
  plan.enter(mash, "");
  await vi.waitFor(() => expect(dirty()).toBeNull());
  expect(plan.writes()).toHaveLength(0);

  plan.button("Отменить изменения")!.click();
  plan.state.savedMash = 23;
  plan.reconnect();
  await vi.waitFor(() =>
    expect(plan.button("Добавить водоподготовку")).toMatchObject({ disabled: false }),
  );
  plan.button("Добавить водоподготовку")!.click();
  await vi.waitFor(() => expect(plan.input(mash)?.value).toBe("23"));
  expect(dirty()).toBeNull();
  plan.enter(mash, "2,125470");
  await vi.waitFor(() => expect(dirty()).not.toBeNull());
  const reads = plan.requests("brewery/batches/get").length;
  plan.confirm().click();
  await vi.waitFor(() => expect(plan.confirm().disabled).toBe(true));
  plan.state.savedMash = 25;
  plan.state.batchRevision++;
  save.reject({ code: "planning_conflict" });
  await vi.waitFor(() => {
    expect(plan.requests("brewery/batches/get")).toHaveLength(reads + 1);
    expect(plan.confirm().disabled).toBe(false);
  });
  expect(plan.input(mash).value).toBe("2,125470");
  plan.enter(mash, "23");
  await nextTick();
  expect(dirty()).not.toBeNull();
  plan.enter(mash, "25");
  await vi.waitFor(() => expect(dirty()).toBeNull());
  expect(plan.writes()).toEqual([
    expect.objectContaining({
      type: "brewery/batches/set_water_volumes",
      mash_water_volume: 2.12547,
    }),
  ]);
});

it("accepts only the latest automatic water preview after a failure and retry", async () => {
  const plan = planningReviewFixture("water-race", "water-race");
  plan.state.waterTargets = { sulfate: 50 };
  await plan.open();
  const reserve = 'input[id$="-sparge_water_reserve_volume"]';
  const reply = (confirmation: string, value: number) => ({
    confirmation,
    doses_g_l: {},
    mash: {
      masses_g: { calcium_chloride_dihydrate: value },
      concentrations_mg_l: { sulfate: 0 },
      deviations_mg_l: { sulfate: -50 },
    },
    sparge: null,
  });
  await vi.waitFor(() => expect(plan.waterPreviews).toHaveLength(1));
  plan.enter(reserve, "4.125");
  await vi.waitFor(() => expect(plan.waterPreviews).toHaveLength(2));
  plan.waterPreviews[1]!.reject(new Error("Preview unavailable"));
  await vi.waitFor(() => expect(plan.button("Retry")).toBeTruthy());
  expect(plan.confirm().disabled).toBe(true);
  expect(plan.writes()).toHaveLength(0);
  plan.button("Retry")!.click();
  await vi.waitFor(() => expect(plan.waterPreviews).toHaveLength(3));
  plan.waterPreviews[2]!.resolve(reply("current", 1.24));
  await vi.waitFor(() => {
    expect(plan.root().textContent).toContain("Outside tolerance");
    expect(plan.root().querySelector(".mineralization table")?.textContent).toContain("1.24");
    expect(plan.confirm().disabled).toBe(false);
  });
  plan.waterPreviews[0]!.resolve(reply("obsolete", 9.99));
  await nextTick();
  expect(plan.root().querySelector(".mineralization table")?.textContent).toContain("1.24");
  expect(plan.writes()).toHaveLength(0);
  plan.confirm().click();
  plan.confirm().click();
  await vi.waitFor(() =>
    expect(plan.writes()).toEqual([
      expect.objectContaining({
        type: "brewery/batches/set_water_volumes",
        sparge_water_reserve_volume: 4.125,
        mineralization: {
          calculation: { preferred_forms: expect.any(Array) },
          confirmation: "current",
        },
      }),
    ]),
  );
});

it("discards a preview on reconnect and keeps volume edits on local cancellation", async () => {
  const plan = planningReviewFixture("water-cancel", "water-cancel");
  plan.state.waterTargets = { sulfate: 50 };
  await plan.open();
  await vi.waitFor(() => expect(plan.waterPreviews).toHaveLength(1));
  const reserve = 'input[id$="-sparge_water_reserve_volume"]';
  plan.enter(reserve, "4.125");
  await vi.waitFor(() => expect(plan.waterPreviews).toHaveLength(2));
  plan.reconnect();
  plan.waterPreviews[1]!.resolve({ confirmation: "obsolete", doses_g_l: {} });
  await vi.waitFor(() => expect(plan.waterPreviews).toHaveLength(3));
  expect(plan.confirm().disabled).toBe(true);
  plan.button("Cancel mineralization editing")!.click();
  await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
  expect(plan.input(reserve).value).toBe("4.125");
  expect(plan.writes()).toHaveLength(0);
  plan.button("Discard changes")!.click();
  await vi.waitFor(() => expect(plan.button("Add water preparation")).toBeTruthy());
  expect(plan.writes()).toHaveLength(0);
});

it.each(["unchanged", "cancelled", "removed"])(
  "saves legacy salt additions without a target only according to explicit removal (%s)",
  async (action) => {
    const plan = planningReviewFixture(`legacy-${action}`, `legacy-${action}`);
    plan.state.legacySalts = true;
    await plan.open(true, "Edit water preparation");
    await vi.waitFor(() => expect(plan.confirm()?.disabled).toBe(false));
    expect(plan.root().textContent).toContain("Calcium chloride dihydrate");
    expect(plan.waterPreviews).toHaveLength(0);
    if (action !== "unchanged") {
      plan.button("Remove salt additions")!.click();
      await vi.waitFor(() => expect(plan.root().textContent).toContain("Saving will remove"));
      if (action === "cancelled") {
        plan.button("Cancel")!.click();
        await vi.waitFor(() => expect(plan.button("Remove salt additions")).toBeTruthy());
      }
    }
    expect(plan.writes()).toHaveLength(0);
    plan.confirm().click();
    await vi.waitFor(() => expect(plan.writes()).toHaveLength(1));
    expect(plan.writes()[0]).toMatchObject({
      mash_water_volume: 23,
      sparge_water_volume: 15,
      sparge_water_reserve_volume: 2,
    });
    if (action === "removed") expect(plan.writes()[0]?.mineralization).toBeNull();
    else expect(plan.writes()[0]).not.toHaveProperty("mineralization");
  },
);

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
      expect(plan.root().textContent).toContain("This recipe or water input cannot be scaled");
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
  ["review-water"].flatMap((batchId) =>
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
    const error = "This recipe or water input cannot be scaled";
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

it("opens a clean creation form with the current proposals when storage contains a pre-1.0 draft", async () => {
  const user = "obsolete-create-draft";
  const plan = planningReviewFixture(user);
  await plan.open();
  await vi.waitFor(() => expect(plan.confirm()?.disabled).toBe(false));
  const date = 'input[id$="-planned_at"]';
  plan.enter(date, "2026-12-11T12:15:00");
  const key = Object.keys(sessionStorage).find(
    (key) => key.startsWith("ha-brewery/planning:") && key.includes(user),
  )!;
  expect(key).toBeTruthy();
  plan.replace(() => {
    sessionStorage.setItem(key.replace(":[2,", ":[1,"), sessionStorage.getItem(key)!);
    sessionStorage.removeItem(key);
  }, true);
  await vi.waitFor(() => expect(plan.input(date)?.value).toBe("2026-12-10T12:15"));
  expect(plan.input('input[id$="-mash_water_volume"]')).toBeNull();
  expect(plan.writes()).toHaveLength(0);
});

it.each([
  { mash: -1, sparge: 15 },
  { mash: 0, sparge: 15 },
  { mash: 20, sparge: 15 },
  { mash: 20, sparge: -1 },
  { mash: 20, sparge: 0 },
  { mash: undefined, sparge: undefined },
])(
  "uses revision-scoped creation proposals for mash $mash and sparge $sparge",
  async ({ mash, sparge }) => {
    const create = vi.fn().mockResolvedValue({ batch: { id: "batch-1" }, revision: 1 });
    const readForm = vi.fn(() => ({
      ...batchCreateForm({
        schema: planningSchema,
        data: {
          planned_at: "2026-12-09T14:00:00",
          mash_water_volume: mash,
          sparge_water_volume: sparge,
          sparge_water_reserve_volume: 2,
        },
      }),
      recipe_revision: 7,
    }));
    const { root, confirm, callWS } = await openBatchCreation(create, { readForm });
    const { input, enter } = waterEditor(root);
    expect(confirm().textContent?.trim()).toBe("Create batch");
    expect(root.querySelector(".creation-heading svg")).toBeTruthy();
    expect(root.querySelector(".creation-heading")?.textContent).toContain("19 L");
    expect(input("sparge_water_reserve_volume")).toBeNull();
    for (const [field, proposed] of [
      ["mash_water_volume", mash],
      ["sparge_water_volume", sparge],
    ] as const) {
      if (proposed !== undefined && proposed >= 0) {
        expect(input(field)).toBeNull();
        continue;
      }
      expect(input(field).value).toBe("");
      expect(input(field).closest(".field")?.textContent).toContain("no usable suggestion");
      enter(field, "-2");
      await nextTick();
      confirm().click();
      expect(create).not.toHaveBeenCalled();
      enter(field, "21,5");
    }
    await nextTick();
    confirm().click();
    const expected = {
      type: "brewery/batches/create",
      recipe_id: "stout",
      planned_at: "2026-12-09T14:00:00+02:00",
      expected_recipe_revision: 7,
      mash_water_volume: mash === undefined || mash < 0 ? 21.5 : mash,
      sparge_water_volume: sparge === undefined || sparge < 0 ? 21.5 : sparge,
      sparge_water_reserve_volume: 2,
      grain_conditioning: 2,
      use_prechiller: false,
    };
    await vi.waitFor(() =>
      expect(
        callWS.mock.calls.map(([r]) => r).filter((r) => r.type === "brewery/batches/create"),
      ).toEqual([expected]),
    );
    expect(readForm).toHaveBeenCalledOnce();
    expect(callWS.mock.calls.some(([r]) => r.type.startsWith("brewery/batches/preview_"))).toBe(
      false,
    );
  },
);

it("rereads the whole creation proposal on conflict and waits for an explicit new confirmation", async () => {
  let revision = 1;
  const create = vi.fn(async () => {
    if (revision === 1) {
      revision++;
      throw { code: "planning_conflict" };
    }
    return { batch: { id: "batch-1" }, revision: 1 };
  });
  const { root, confirm, callWS } = await openBatchCreation(create, {
    readForm: () => ({
      ...batchCreateForm({
        schema: planningSchema,
        data: {
          planned_at: "2026-12-09T14:00:00",
          mash_water_volume: revision === 1 ? -1 : 23,
          sparge_water_volume: revision === 1 ? 15 : 17,
          sparge_water_reserve_volume: 2,
        },
      }),
      recipe_revision: revision,
      batch_size: { value: revision === 1 ? 19 : 21, unit: "l" },
    }),
  });
  const { enter, input } = waterEditor(root);
  enter("mash_water_volume", "20");
  await nextTick();
  confirm().click();
  await vi.waitFor(() => {
    expect(root.querySelector(".creation-heading")?.textContent).toContain("21 L");
    expect(confirm().disabled).toBe(false);
  });
  expect(input("mash_water_volume")).toBeNull();
  expect(create).toHaveBeenCalledOnce();
  confirm().click();
  await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  expect(
    callWS.mock.calls.map(([r]) => r).filter((r) => r.type === "brewery/batches/create"),
  ).toMatchObject([
    { expected_recipe_revision: 1, mash_water_volume: 20, sparge_water_volume: 15 },
    { expected_recipe_revision: 2, mash_water_volume: 23, sparge_water_volume: 17 },
  ]);
});

it.each(
  (["mash_water_volume", "sparge_water_volume"] as const).flatMap((field) =>
    [0, 20].flatMap((proposal) =>
      (["conflict", "reconnect", "read retry"] as const).map((route) => ({
        field,
        proposal,
        route,
      })),
    ),
  ),
)(
  "requires manual $field after $route changes proposal $proposal",
  async ({ field, proposal, route }) => {
    const other = field === "mash_water_volume" ? "sparge_water_volume" : "mash_water_volume";
    const socket = Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: async () => async () => {},
    });
    let revision = 1;
    let failRead = route === "read retry";
    const create = vi.fn(async () => {
      if (revision === 1) {
        revision++;
        throw { code: "planning_conflict" };
      }
      return { batch: { id: "batch-1" }, revision: 1 };
    });
    const { root, confirm, callWS } = await openBatchCreation(create, {
      connection: socket,
      readForm: () => {
        if (revision === 2 && failRead) {
          failRead = false;
          throw new Error("Cannot read planning proposal");
        }
        return {
          ...batchCreateForm({
            schema: planningSchema,
            data: {
              planned_at: "2026-12-09T14:00:00",
              [field]: revision === 1 ? proposal : proposal === 0 ? undefined : -1,
              [other]: revision === 1 ? 15 : 17,
              sparge_water_reserve_volume: 2,
            },
          }),
          recipe_revision: revision,
        };
      },
    });
    const { action, click, enter, input } = waterEditor(root);
    const writes = () =>
      callWS.mock.calls.map(([r]) => r).filter((r) => r.type === "brewery/batches/create");
    expect(input(field)).toBeNull();
    enter("planned_at", "2026-12-11T12:15");
    await nextTick();
    if (route === "conflict") confirm().click();
    else {
      revision++;
      socket.connected = false;
      socket.dispatchEvent(new Event("disconnected"));
      socket.connected = true;
      socket.dispatchEvent(new Event("ready"));
    }
    if (route === "read retry") {
      await vi.waitFor(() => expect(action("Retry")?.disabled).toBe(false));
      expect(confirm().disabled).toBe(true);
      expect(input(field)).toBeNull();
      confirm().click();
      expect(writes()).toHaveLength(0);
      await click("Retry");
    }
    await vi.waitFor(() => expect(input(field)?.value).toBe(""));
    expect(input("planned_at").value).toBe("2026-12-11T12:15");
    const before = route === "conflict" ? 1 : 0;
    expect(writes()).toHaveLength(before);
    confirm().click();
    expect(writes()).toHaveLength(before);
    enter(field, "21,50");
    await nextTick();
    confirm().click();
    await vi.waitFor(() => expect(writes()).toHaveLength(before + 1));
    expect(writes().at(-1)).toMatchObject({
      planned_at: "2026-12-11T12:15:00+02:00",
      [field]: 21.5,
      [other]: 17,
      sparge_water_reserve_volume: 2,
      expected_recipe_revision: 2,
    });
  },
);

it("keeps applicable manual input but drops it once the proposal replaces its field", async () => {
  const socket = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  let revision = 1;
  const create = vi.fn();
  const { root, callWS } = await openBatchCreation(create, {
    connection: socket,
    readForm: () => ({
      ...batchCreateForm({
        schema: planningSchema,
        data: {
          planned_at: "2026-12-09T14:00:00",
          mash_water_volume: revision === 2 ? 0 : -1,
          sparge_water_reserve_volume: 2,
        },
      }),
      recipe_revision: revision,
    }),
  });
  const { enter, input } = waterEditor(root);
  enter("mash_water_volume", "21,50");
  enter("sparge_water_volume", "14,75");
  async function reconnect() {
    revision++;
    socket.dispatchEvent(new Event("disconnected"));
    socket.dispatchEvent(new Event("ready"));
    await vi.waitFor(() =>
      expect(
        callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/create_form"),
      ).toHaveLength(revision),
    );
  }
  await reconnect();
  await vi.waitFor(() => expect(input("mash_water_volume")).toBeNull());
  expect(input("sparge_water_volume").value).toBe("14,75");
  await reconnect();
  await vi.waitFor(() => expect(input("mash_water_volume")?.value).toBe(""));
  expect(input("sparge_water_volume").value).toBe("14,75");
  expect(create).not.toHaveBeenCalled();
});

it.each([
  ["panel", "same host"],
  ["masonry", "same host"],
  ["panel", "remove first"],
  ["masonry", "connect first"],
])(
  "retains the catalog across live and disconnected reattachment in %s (%s)",
  async (layout, order) => {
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
    function create() {
      const card = document.createElement("brewery-card") as CardElement;
      card.layout = layout;
      card.preview = false;
      card.setConfig({
        navigation_history: false,
        ...(order === "connect first" && { navigation_session_key: "secondary" }),
      });
      card.hass = {
        language: "en",
        user: { id: `retention-${layout}-${order}`, is_admin: false },
        callWS: callWS as HomeAssistant["callWS"],
        connection: socket as HomeAssistant["connection"],
      };
      return card;
    }
    let card = create();
    document.body.append(card);
    let root = card.shadowRoot!;
    const row = () => root.querySelector(".recipe-row");
    await vi.waitFor(() => expect(row()).toBeTruthy());
    const original = row();

    card.remove();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    subscriptions[0]({ catalogs: ["recipes"] });
    expect(recipes).toHaveBeenCalledOnce();
    if (order === "remove first") card = create();
    document.body.append(card);
    root = card.shadowRoot!;
    await vi.waitFor(() => expect(recipes).toHaveBeenCalledTimes(2));
    expect(row()).toBe(original);

    socket.connected = false;
    socket.dispatchEvent(new Event("disconnected"));
    const previous = card;
    if (order === "connect first") {
      card = create();
      document.body.append(card);
      await Promise.resolve();
      previous.remove();
    } else {
      previous.remove();
      if (order === "remove first") card = create();
      document.body.append(card);
    }
    root = card.shadowRoot!;
    if (previous !== card)
      await vi.waitFor(() => expect(previous.shadowRoot!.children).toHaveLength(0));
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

it.each(["patch_cooling", "set_water_volumes"])(
  "refreshes an externally started batch after %s refuses the planned mutation",
  async (command) => {
    const plan = planningReviewFixture(command, "saved-batch", 15, undefined, () => {
      plan.state.externallyStarted = true;
      plan.state.readFails = true;
      throw { code: "batch_started" };
    });
    plan.state.canStart = true;
    const tab = (name: string) => plan.root().getElementById(`batch-tab-${name}`)!;
    const writes = () => plan.requests(`brewery/batches/${command}`);
    await plan.open(false);
    tab("overview").click();
    await vi.waitFor(() => expect(plan.button("Start brew")).toHaveProperty("disabled", false));
    tab("technology").click();
    await nextTick();
    if (command === "patch_cooling") {
      const field = [
        ...plan.root().querySelectorAll<HTMLElement & { name: string }>("ha-selector"),
      ].find((element) => element.name === "chiller_type")!;
      changeSelector(field, "immersion");
    } else {
      plan.button("Add water preparation")!.click();
      const field = 'input[id$="-mash_water_volume"]';
      await vi.waitFor(() => expect(plan.input(field)).toBeTruthy());
      plan.enter(field, "24");
      await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
      plan.confirm().click();
    }
    await vi.waitFor(() => expect(writes()).toHaveLength(1));
    expect(plan.button("Start brew")).toHaveProperty("disabled", true);
    expect(plan.button("Cancel")).toBeUndefined();
    const retry = await vi.waitFor(() => {
      const retry = plan.button("Retry");
      expect(retry).toBeTruthy();
      return retry!;
    });
    const read = Promise.withResolvers<void>();
    plan.state.readFails = false;
    plan.state.readGate = read.promise;
    retry.click();
    tab("overview").click();
    await nextTick();
    expect(plan.button("Start brew")).toHaveProperty("disabled", true);
    read.resolve();
    await vi.waitFor(() => expect(plan.button("Open brew")).toBeTruthy());
    expect(plan.button("Start brew")).toBeUndefined();
    expect(plan.requests("brewery/batches/start")).toHaveLength(0);
    expect(writes()).toHaveLength(1);
  },
);

it("keeps the water form during replacement and ignores a late refresh failure", async () => {
  const plan = planningReviewFixture("handoff-water", "saved-batch");
  const field = 'input[id$="-mash_water_volume"]';
  await plan.open();
  await vi.waitFor(() => expect(plan.input(field)).toBeTruthy());
  plan.enter(field, "24");
  await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
  const editor = plan.input(field);
  const read = Promise.withResolvers<void>();
  plan.state.readGate = read.promise;
  const before = plan.requests("brewery/batches/get").length;
  plan.reconnect();
  await vi.waitFor(() => expect(plan.requests("brewery/batches/get")).toHaveLength(before + 1));
  plan.state.readGate = undefined;
  plan.replace();
  await vi.waitFor(() => expect(plan.requests("brewery/batches/get")).toHaveLength(before + 2));
  expect(plan.input(field)).toBe(editor);
  expect(editor.value).toBe("24");
  expect(plan.root().getElementById("batch-tab-technology")?.getAttribute("aria-selected")).toBe(
    "true",
  );
  expect(plan.root().querySelector(".initial")).toBeNull();
  read.reject({ code: "batch_not_found" });
  await nextTick();
  expect(plan.input(field)).toBe(editor);
  expect(plan.writes()).toHaveLength(0);
});

it.each(["key", "collision", "preview", "unkeyed masonry", "type", "rights"] as const)(
  "isolates the live mount and saved navigation across %s",
  async (change) => {
    const callWS = vi.fn(async ({ type }: { type: string }) =>
      type === "brewery/recipes/list"
        ? [recipeEntry(stout)]
        : type === "brewery/recipes/get"
          ? stout
          : [],
    ) as HomeAssistant["callWS"];
    function create(second: boolean) {
      const card = document.createElement(
        second && change === "type" ? "brewery-current-brew-card" : "brewery-card",
      ) as CardElement;
      card.layout = change === "unkeyed masonry" ? "masonry" : "panel";
      card.preview = second && change === "preview";
      const key =
        change === "unkeyed masonry" ? undefined : second && change === "key" ? "other" : "test";
      card.setConfig({ navigation_history: false, navigation_session_key: key });
      card.hass = {
        language: "en",
        callWS,
        user: { id: `isolated-${change}`, is_admin: !second || change !== "rights" },
      };
      document.body.append(card);
      return card;
    }
    const first = create(false);
    const root = first.shadowRoot!;
    const row = await vi.waitFor(() => {
      const row = root.querySelector<HTMLElement>(".recipe-row");
      expect(row).toBeTruthy();
      return row!;
    });
    row.click();
    await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Dry stout"));
    const mount = root.firstElementChild;
    const saved = sessionKey(`isolated-${change}`, location.pathname, "brewery-card", "test");
    const previous = sessionStorage.getItem(saved);

    if (change !== "collision") first.remove();
    const second = create(true);
    await vi.waitFor(() => expect(second.shadowRoot!.querySelector(".card")).toBeTruthy());
    expect(second.shadowRoot!.firstElementChild).not.toBe(mount);
    if (change === "collision") {
      expect(first.shadowRoot!.firstElementChild).toBe(mount);
      await vi.waitFor(() => expect(second.shadowRoot!.querySelector(".recipe-row")).toBeTruthy());
      expect(sessionStorage.getItem(saved)).toBe(previous);
    }
    if (!first.isConnected) first.hass = { language: "en", callWS };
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
    const row = () => root.querySelector<HTMLElement>(".recipe-row");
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
    if (scenario === "competing edit") expire();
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
    await vi.waitFor(() => expect(plan.input(mash)).toBeNull());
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

it.each(["derived focus", "competing edit"] as const)(
  "settles an unversioned volume draft across cold replacement with %s",
  async (change) => {
    const submitted = Promise.withResolvers<null>();
    const user = `legacy-water-ack-${change}`;
    const batch = "saved-batch";
    const scope = sessionKey(user, location.pathname, "brewery-card");
    const key = `ha-brewery/planning:${JSON.stringify([1, scope, "water", batch])}`;
    const legacy = JSON.stringify({
      form: { edits: { mash_water_volume: 24 }, numbers: { mash_water_volume: "24" } },
    });
    sessionStorage.setItem(key, legacy);
    onTestFinished(() => sessionStorage.removeItem(key));

    const plan = planningReviewFixture(user, batch, 15, undefined, () => submitted.promise);
    const mash = 'input[id$="-mash_water_volume"]';
    await plan.open(false);
    await vi.waitFor(() => {
      expect(plan.input(mash)?.value).toBe("24");
      expect(plan.confirm()?.disabled).toBe(false);
    });
    expect(sessionStorage.getItem(key)).toBe(legacy);
    expect(plan.previews).toHaveLength(0);

    plan.confirm().click();
    await vi.waitFor(() => expect(plan.writes()).toHaveLength(1));
    expect(plan.writes()[0]).toMatchObject({ mash_water_volume: 24 });
    const accepted = JSON.parse(sessionStorage.getItem(key)!);

    plan.replace(undefined, true);
    await vi.waitFor(() => expect(plan.input(mash)?.value).toBe("24"));
    plan.input(mash).dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await vi.waitFor(() =>
      expect(JSON.parse(sessionStorage.getItem(key)!).focus).toBe("mash_water_volume"),
    );
    expect(JSON.parse(sessionStorage.getItem(key)!).version).toBe(accepted.version);

    if (change === "competing edit") {
      plan.enter(mash, "25");
      const intermediate = JSON.parse(sessionStorage.getItem(key)!).version;
      expect(intermediate).not.toBe(accepted.version);
      await nextTick();
      plan.enter(mash, "24");
      await vi.waitFor(() => {
        const current = JSON.parse(sessionStorage.getItem(key)!);
        expect(current.form.numbers.mash_water_volume).toBe("24");
        expect(current.version).not.toBe(intermediate);
        expect(current.version).not.toBe(accepted.version);
      });
    }
    const beforeAck = sessionStorage.getItem(key);
    submitted.resolve(null);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(accepted.version).toEqual(expect.any(String));
    expect(sessionStorage.getItem(key)).toBe(change === "competing edit" ? beforeAck : null);

    plan.replace(undefined, true);
    await vi.waitFor(() => expect(plan.root().getElementById("batch-tab-technology")).toBeTruthy());
    if (change === "competing edit") {
      await vi.waitFor(() => expect(plan.input(mash)?.value).toBe("24"));
    } else {
      await vi.waitFor(() => expect(plan.button("Add water preparation")).toBeTruthy());
      expect(plan.input(mash)).toBeNull();
    }
    expect(plan.writes()).toHaveLength(1);
  },
);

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
      selectMenuItem(root.querySelector<HTMLElement>('ha-dropdown-item[value="delete"]')!);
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

it("shows only the current server transition blockers and never sends a blocked command", async () => {
  const snapshot = preparationSnapshot();
  const transition = {
    kind: "transition",
    name: "finish_brew",
    to: "completed",
    blocking_actions: ["record_transfer", "record_transfer_yeast", "record_transfer"],
    skipped_actions: [],
  } satisfies BrewState["commands"][number];
  const initial = brewSnapshot({
    ...snapshot,
    stage: "transfer",
    commands: [transition],
  });
  const fixture = brewFixture(initial, (request) => {
    throw new Error(`Unexpected request: ${request.type}`);
  });
  await fixture.open();
  const reasons = () =>
    Array.from(fixture.root.querySelectorAll(".transition [data-code]"), (node) =>
      node.getAttribute("data-code"),
    );
  expect(reasons()).toEqual(["record_transfer", "record_transfer_yeast"]);
  const action = fixture.root.querySelector<HaButton>(".transition ha-button")!;
  expect(action.disabled).toBe(true);
  const baseline = fixture.callWS.mock.calls.length;
  action.click();

  fixture.push({
    ...initial,
    revision: initial.revision + 1,
    commands: [{ ...transition, blocking_actions: ["record_transfer_yeast"] }],
  });
  await nextTick();
  expect(reasons()).toEqual(["record_transfer_yeast"]);
  expect(action.disabled).toBe(true);
  action.click();

  fixture.push({
    ...initial,
    revision: initial.revision + 2,
    commands: [{ ...transition, blocking_actions: [] }],
  });
  await nextTick();
  expect(reasons()).toEqual([]);
  expect(action.disabled).toBe(false);
  expect(fixture.callWS.mock.calls).toHaveLength(baseline);
});

it("retains all preparation blocker descriptions while collapsed groups show readiness", async () => {
  renderNativeTransitionButton = true;
  onTestFinished(() => {
    renderNativeTransitionButton = false;
  });
  const snapshot = preparationSnapshot();
  const [brewery, transition] = snapshot.commands;
  if (brewery?.kind !== "action" || transition?.kind !== "transition")
    throw new Error("Invalid preparation fixture");
  const instruments = { ...brewery, name: "prepare_instruments" };
  const initial = {
    ...snapshot,
    commands: [
      brewery,
      instruments,
      { ...transition, blocking_actions: [brewery.name, instruments.name, "manual_check"] },
    ],
  };
  const fixture = brewFixture(initial, () => {
    throw new Error("Unexpected write");
  });
  await fixture.open();
  const groups = [
    ...fixture.root.querySelectorAll<ExpansionPanel>(".operations ha-expansion-panel"),
  ];
  expect(groups.map(({ expanded }) => expanded)).toEqual([false, false]);
  expect(fixture.root.querySelector(".readiness-count")?.textContent).toContain("Ready: 0 of 2");
  const button = fixture.root.querySelector<HaButton>(".transition ha-button")!;
  expect(button.disabled).toBe(true);
  await vi.waitFor(() =>
    expect(button.shadowRoot!.querySelector("button")?.getAttribute("aria-description")).toBe(
      "Brewery not prepared. Instruments not prepared. manual_check",
    ),
  );
  expect(
    [...fixture.root.querySelectorAll(".transition [data-code]")].map((node) =>
      node.getAttribute("data-code"),
    ),
  ).toEqual(["manual_check"]);
});

it("retains the fermenter blocker on refusal and clears it only when the server acknowledges readiness", async () => {
  renderNativeTransitionButton = true;
  onTestFinished(() => {
    renderNativeTransitionButton = false;
  });
  const operation = {
    kind: "action",
    name: "prepare_fermenter",
    action_type: "confirm_operation",
    parameters: {},
    form: { schema: [], data: {} },
    hints: [],
    timing: [],
  } satisfies BrewState["commands"][number];
  const transition = {
    kind: "transition",
    name: "finish_cooling",
    to: "transfer",
    blocking_actions: [operation.name],
    skipped_actions: [],
  } satisfies BrewState["commands"][number];
  const snapshot = brewSnapshot({
    stage: "cooling",
    sparge: null,
    commands: [operation, transition],
  });
  const reply = Promise.withResolvers<unknown>();
  const writes = vi.fn(() => {
    if (writes.mock.calls.length === 1)
      throw { code: "brew_action_unavailable", translation_domain: "brewery" };
    return reply.promise;
  });
  const fixture = brewFixture(snapshot, (request) => {
    expect(request).toMatchObject({
      type: "brewery/brews/execute",
      expected_revision: snapshot.revision,
      action: operation.name,
    });
    return writes();
  });
  await fixture.open();
  const button = fixture.root.querySelector<HaButton>(".transition ha-button")!;
  const description = () =>
    button.shadowRoot!.querySelector("button")!.getAttribute("aria-description");
  const blocked = () => {
    expect(button.disabled).toBe(true);
    expect(description()).toBe("Fermenter not prepared");
    expect(fixture.root.querySelector(".transition [data-code]")).toBeNull();
  };
  await vi.waitFor(blocked);
  await fixture.click("Fermenter ready");
  await vi.waitFor(() => expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy());
  blocked();
  await fixture.click("Fermenter ready");
  blocked();
  expect(writes).toHaveBeenCalledTimes(2);
  reply.resolve({
    outcome: "applied",
    state: {
      ...snapshot,
      revision: 2,
      commands: [{ ...transition, blocking_actions: [] }],
      journal: [
        {
          stage: "cooling",
          entered_at: brewStart,
          entries: [
            {
              entry: {
                type: "operation_completed",
                action: operation.name,
                stage: "cooling",
                id: "fermenter-ready",
                occurred_at: brewObserved,
              },
              form: { schema: [], data: {} },
              can_delete: true,
            },
          ],
        },
      ],
    },
  });
  await vi.waitFor(() => {
    expect(button.disabled).toBe(false);
    expect(description()).toBeNull();
  });
});

it("keeps an open scaled brew note through measurement ACK, event, reconnect, and journal return", async () => {
  const snapshot = brewSnapshot({
    stage: "mashing",
    recipe_notes: {
      scale: "scaled",
      groups: [{ key: "general", notes: [{ kind: "notes", text: "Lactose 500 g.\n".repeat(90) }] }],
    },
    commands: [
      {
        kind: "action",
        name: "measure_sample",
        action_type: "measurement",
        parameters: { metric: "sample" },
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
  const reply = Promise.withResolvers<{ outcome: "applied"; state: BrewState }>();
  const fixture = brewFixture(snapshot, () => reply.promise);
  await fixture.open();
  const trigger = fixture.root.querySelector<HTMLElement>("ha-icon-button[aria-controls]")!;
  const calls = fixture.callWS.mock.calls.length;
  trigger.click();
  await nextTick();
  const body = fixture.root.querySelector(".note p");
  expect(body?.textContent).toContain("Lactose 500 g.");
  expect(fixture.root.querySelector(".notes-context")).not.toBeNull();
  expect(fixture.callWS.mock.calls).toHaveLength(calls);
  await fixture.click("Measure sample");
  fixture.enter("ph", "5.4");
  fixture.root.querySelector<HTMLFormElement>("form")!.requestSubmit();
  const measured = { ...snapshot, revision: snapshot.revision + 1 };
  reply.resolve({ outcome: "applied", state: structuredClone(measured) });
  await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
  expect(fixture.root.querySelector(".note p")).toBe(body);
  fixture.push({ ...structuredClone(measured), observed_at: "2026-12-10T12:15:00Z" });
  await nextTick();
  expect(fixture.root.querySelector(".note p")).toBe(body);
  expect(fixture.callWS.mock.calls.slice(calls)).toEqual([
    [
      {
        type: "brewery/brews/execute",
        batch_id: snapshot.batch_id,
        expected_revision: snapshot.revision,
        action: "measure_sample",
        values: { ph: 5.4 },
      },
    ],
  ]);
  await fixture.click("Open log");
  await fixture.click("Brew");
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".note p")?.textContent).toContain("Lactose 500 g."),
  );
  const returnedBody = fixture.root.querySelector(".note p");
  const beforeReconnect = fixture.callWS.mock.calls.length;
  fixture.disconnect();
  await fixture.readyWithoutSnapshot();
  expect(fixture.root.querySelector(".note p")).toBe(returnedBody);
  fixture.push({ ...structuredClone(measured), observed_at: "2026-12-10T12:16:00Z" });
  await nextTick();
  expect(fixture.root.querySelector(".note p")).toBe(returnedBody);
  expect(fixture.callWS.mock.calls).toHaveLength(beforeReconnect);
  fixture.push({ ...measured, revision: measured.revision + 1, stage: "lautering" });
  await nextTick();
  expect(fixture.root.querySelector(".note p")).toBeNull();
});

it("opens the pinned chilling description from standalone Current brew without additional reads", async () => {
  const state = brewSnapshot({
    stage: "cooling",
    recipe_notes: {
      scale: "original",
      groups: [
        {
          key: "boil",
          notes: [
            { kind: "step", title: "Cooling", source_index: 1, text: "Use the immersion chiller." },
          ],
        },
      ],
    },
  });
  const fixture = currentFixture([state], [currentBatch(state.batch_id)]);
  const card = fixture.mount();
  const reference = () =>
    card.shadowRoot!.querySelector<HTMLElement>("ha-icon-button[aria-controls]");
  await vi.waitFor(() => expect(reference()).not.toBeNull());
  const calls = fixture.callWS.mock.calls.length;
  reference()!.click();
  await nextTick();
  expect(card.shadowRoot!.textContent).toContain("Use the immersion chiller.");
  expect(card.shadowRoot!.querySelector(".notes-context")).toBeNull();
  reference()!.click();
  await nextTick();
  expect(card.shadowRoot!.textContent).not.toContain("Use the immersion chiller.");
  expect(fixture.callWS.mock.calls).toHaveLength(calls);
});

it("counts only expanded short texts for the shared Finish reading button", async () => {
  const snapshot = brewSnapshot({
    recipe_notes: {
      scale: "original",
      groups: [
        { key: "general", notes: [{ kind: "notes", text: "First short" }] },
        { key: "mash", notes: [{ kind: "notes", text: "Earlier long" }] },
        { key: "boil", notes: [{ kind: "notes", text: "Second short" }] },
        { key: "packaging", notes: [{ kind: "notes", text: "Last long" }] },
      ],
    },
  });
  const fixture = currentFixture([snapshot], [currentBatch(snapshot.batch_id)]);
  const card = fixture.mount();
  const root = card.shadowRoot!;
  const trigger = await vi.waitFor(() => {
    const button = root.querySelector<HTMLElement>("ha-icon-button[aria-controls]");
    expect(button).not.toBeNull();
    return button!;
  });
  const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
  const oldRect = HTMLElement.prototype.getBoundingClientRect;
  const oldRects = HTMLElement.prototype.getClientRects;
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      const text = this.querySelector(":scope > .note")?.textContent?.trim();
      if (text) return new DOMRect(0, 0, 320, text.endsWith("long") ? 500 : 250);
      return oldRect.call(this);
    });
  const rects = vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.querySelector(":scope > .note")) {
      return [this.getBoundingClientRect()] as unknown as DOMRectList;
    }
    return oldRects.call(this);
  });
  onTestFinished(() => {
    height.mockRestore();
    rect.mockRestore();
    rects.mockRestore();
  });
  trigger.click();
  await nextTick();
  const reference = root.getElementById(trigger.getAttribute("aria-controls")!)!;
  const panels = [...reference.querySelectorAll("ha-expansion-panel")];
  const count = () =>
    [...reference.querySelectorAll("ha-button")].filter(
      (button) => button.textContent?.trim() === "Finish reading",
    ).length;
  async function expand(index: number) {
    panels[index].dispatchEvent(
      new CustomEvent("expanded-will-change", { detail: { expanded: true } }),
    );
    await nextTick();
  }
  await expand(0);
  expect(count()).toBe(0);
  await expand(2);
  expect(count()).toBe(1);
  await expand(1);
  expect(count()).toBe(2);
  await expand(3);
  expect(count()).toBe(2);
});
