// @vitest-environment happy-dom
import { waitForUi } from "../wait-for-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import { nextTick } from "vue";
import * as dateTimeFormatting from "../../shared/formatting/date-time-format";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type { ActiveBrewEvent, BrewState } from "../../websocket/models.jsonschema";
import {
  createBreweryCard,
  installBreweryCardFixture,
  type ExpansionPanel,
} from "../fixtures/brewery-card";
import { mountCatalog, recipeEntry, selectMenuItem, stout } from "../fixtures/brewery-card-helpers";

import { brewSnapshot, brewReport } from "../fixtures/brew-snapshots";

installBreweryCardFixture();

it.each([
  ["ru", "M1A", "Dry Mead", "Сухая медовуха", "Мёд с пасеки", "Сухая медовуха (Мёд с пасеки)"],
  ["en", "M1A", "Dry Mead", "Сухая медовуха", "Мёд с пасеки", "Dry Mead (Мёд с пасеки)"],
  ["ru", "M2A", "Cyser", "Яблочная медовуха", "Orchard batch", "Яблочная медовуха (Orchard batch)"],
  ["en", "M2A", "Cyser", "Яблочная медовуха", "Orchard batch", "Cyser (Orchard batch)"],
])(
  "shows the canonical and author names on the %s recipe details for %s",
  async (language, code, name, name_ru, author, expected) => {
    const result = {
      ...stout,
      recipe: {
        id: "mead",
        beerjson: {
          ...stout.recipe.beerjson,
          type: "mead",
          name: "Mead batch",
          style: {
            type: "mead",
            style_guide: "BJCP Mead 2026",
            category: code === "M1A" ? "Traditional Mead" : "Fruit Mead",
            category_number: Number(code[1]),
            style_letter: "A",
            name: author,
          },
        },
      },
      bjcp_style: { family: "mead", edition: 2026, code, name, name_ru },
    };
    const callWS = vi.fn(async ({ type, recipe_id }: { type: string; recipe_id?: string }) => {
      switch (type) {
        case "brewery/recipes/list":
          return [recipeEntry(result)];
        case "brewery/batches/list":
          return [];
        case "brewery/recipes/get":
          if (recipe_id === result.recipe.id) return result;
      }
      throw new Error(type);
    });
    const card = createBreweryCard();
    card.layout = undefined;
    card.preview = false;
    card.hass = { language, callWS: callWS as HomeAssistant["callWS"], user: { is_admin: false } };
    document.body.append(card);
    const root = card.shadowRoot!;
    const row = await waitForUi(() => {
      const row = root.querySelector<HTMLElement>(".recipe-row");
      expect(row).toBeTruthy();
      return row!;
    });
    row.click();
    await waitForUi(() =>
      expect(root.querySelector(".recipe-style > span")?.textContent?.trim()).toBe(expected),
    );
    expect(callWS).toHaveBeenCalledWith({ type: "brewery/recipes/get", recipe_id: "mead" });
  },
);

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
  await waitForUi(() => expect(row()).toBeTruthy());
  row()!.click();
  await waitForUi(() => expect(root.querySelector(".water-volumes")).toBeTruthy());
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
  await waitForUi(() => expect(row()).toBeTruthy());
  row()!.click();
  await waitForUi(() => expect(root.querySelector("h2")?.textContent).toBe("Pinned stout"));
  expect(root.querySelector(".calendar-status")?.textContent).toBe("Cancelled");
  expect(root.querySelector(".batch-calendar time")?.getAttribute("datetime")).toBe(endedAt);
  const overview = root.getElementById("batch-panel-overview")!;
  const brewingPanel = root.getElementById("batch-panel-technology")!;
  expect(overview.querySelector(".batch-actions > ha-button")).toBeNull();
  expect(
    [...overview.querySelectorAll(".batch-actions ha-dropdown-item")].map((item) =>
      item.getAttribute("value"),
    ),
  ).toEqual(["export"]);
  expect(brewingPanel.style.display).toBe("none");
  expect(brewingPanel.querySelector(".batch-actions ha-dropdown-item")?.getAttribute("value")).toBe(
    "journal",
  );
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
  await waitForUi(() => expect(read).toHaveBeenCalledTimes(2));
  assertDates(20, "01:17");
  rejected.reject({ code: "planning_unavailable" });
  const retry = await waitForUi(() => {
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
  await waitForUi(() => expect(read).toHaveBeenCalledTimes(3));
  assertDates(20, "01:17");
  accepted.resolve(snapshot());
  await waitForUi(() => assertDates(19, "20:17"));
  expect(dates()[0]).toBe(calendar);
  expect(ingredients.getAttribute("aria-selected")).toBe("true");
  expect(root.activeElement).toBe(ingredients);
  expect(callWS.mock.calls.slice(callsBeforeRefresh).map(([{ type }]) => type)).toEqual([
    "brewery/batches/get",
    "brewery/batches/get",
  ]);

  root.getElementById("batch-tab-technology")!.click();
  await nextTick();
  const report = brewingPanel.querySelector<HTMLElement>(".batch-actions > ha-button")!;
  expect(report.textContent?.trim()).toBe("Brew report");
  report.click();
  await waitForUi(() => expect(report).toHaveProperty("loading", true));
  delayedReport.reject(new Error("Report unavailable"));
  await waitForUi(() => expect(root.querySelector("ha-alert ha-button")).toBeTruthy());
  expect(report).toHaveProperty("loading", false);
  root.querySelector<HTMLElement>("ha-alert ha-button")!.click();
  await waitForUi(() => {
    expect(reportReads).toBe(2);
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
  const expectBrewingTab = () =>
    expect(root.getElementById("batch-tab-technology")?.getAttribute("aria-selected")).toBe("true");
  back().click();
  await waitForUi(expectBrewingTab);
  const journal = root.querySelector<HTMLElement>(
    '#batch-panel-technology ha-dropdown-item[value="journal"]',
  )!;
  selectMenuItem(journal);
  await waitForUi(() => expect(root.querySelector(".timeline")).toBeTruthy());
  back().click();
  await waitForUi(expectBrewingTab);
  back().click();
  await waitForUi(() => {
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

  await waitForUi(() => expect(rows()).toHaveLength(2));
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
  await waitForUi(() => expect(rows()[1].querySelector('ha-spinner[slot="end"]')).toBeTruthy());
  expect(root.querySelectorAll("ha-spinner")).toHaveLength(1);
  expect(rows()[0].querySelector("ha-spinner")).toBeNull();
  slowBatch.resolve();
  await waitForUi(() => expect(rows()).toHaveLength(0));
  expect(callWS).toHaveBeenCalledWith({ type: "brewery/batches/get", batch_id: "batch-2" });

  planned.planned_at = "2026-12-12T14:00:00Z";
  root.querySelector("ha-button")!.click();
  await waitForUi(() =>
    expect(rows()[0]?.querySelector("time")?.dateTime).toBe(planned.planned_at),
  );
  rows()[0].click();
  await waitForUi(() =>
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

  await waitForUi(() => expect(root.textContent).toContain("Could not load the batch catalog"));
  expect(root.querySelector(".recipes")).toBeTruthy();
  expect(root.textContent).not.toContain("No batches");
  root.querySelector<HTMLElement>("ha-alert + ha-button")!.click();
  await waitForUi(() => expect(root.textContent).toContain("No batches"));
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
  await waitForUi(() => expect(root.querySelectorAll("ha-alert")).toHaveLength(2));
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
  await waitForUi(() => expect(recipeRetry.getAttribute("aria-disabled")).toBe("false"));
  expect(recipes).toHaveBeenCalledTimes(2);
  expect(root.activeElement).toBe(recipeRetry);
  expect(batches).toHaveBeenCalledTimes(1);

  recipeRetry.click();
  await waitForUi(() => expect(root.activeElement).toBe(recipeSection.querySelector("h2")));
  expect(recipeSection.querySelector("ha-alert")).toBeNull();
  expect(batchSection.querySelector("ha-button")).toBe(batchRetry);
  batchRetry.click();
  await waitForUi(() => expect(root.querySelector("[role=alert]")).toBeNull());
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
  const card = createBreweryCard();
  card.preview = false;
  card.hass = {
    language: "en",
    callWS: callWS as HomeAssistant["callWS"],
    connection: connection as HomeAssistant["connection"],
  };
  document.body.append(card);
  const root = card.shadowRoot!;
  const retry = await waitForUi(() => {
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
  await waitForUi(() => expect(retry.getAttribute("aria-disabled")).toBe("false"));
  expect(programs).toHaveBeenCalledTimes(2);
  expect(callWS).not.toHaveBeenCalled();
  expect(root.activeElement).toBe(retry);

  retry.click();
  await waitForUi(() => expect(callWS).toHaveBeenCalledTimes(2));
  expect(retry.isConnected).toBe(true);
  expect(retry.getAttribute("aria-disabled")).toBe("true");
  expect(root.activeElement).toBe(retry);
  firstBatches.resolve([]);
  await waitForUi(() => expect(root.activeElement).toBe(root.querySelector("h2[tabindex]")));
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
    const card = createBreweryCard();
    card.preview = false;
    card.hass = {
      language: "en",
      callWS: callWS as HomeAssistant["callWS"],
      connection: connection as HomeAssistant["connection"],
    };
    document.body.append(card);
    const root = card.shadowRoot!;
    const retry = await waitForUi(() => {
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
      const heading = await waitForUi(() => {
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
        const back = await waitForUi(() => {
          const button = root.querySelector("ha-button")!;
          expect(button.textContent).toContain("Catalog");
          return button;
        });
        back.click();
        await waitForUi(() => expect(root.querySelector(".recipe-row")).toBeTruthy());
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

    const card = createBreweryCard();
    card.preview = false;
    card.hass = {
      language: "en",
      callWS: callWS as HomeAssistant["callWS"],
      connection: connection as HomeAssistant["connection"],
    };
    document.body.append(card);
    const root = card.shadowRoot!;
    const actions = () => [...root.querySelectorAll("ha-button")];
    await waitForUi(() => expect(actions()).toHaveLength(1));
    expect(reads[other]).toHaveBeenCalledOnce();
    const previous = actions()[0]!;
    previous.focus();
    connection.connected = false;
    connection.dispatchEvent(new Event("disconnected"));
    connection.connected = true;
    connection.dispatchEvent(new Event("ready"));

    await waitForUi(() => {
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
    await waitForUi(() => expect(shared.getAttribute("aria-disabled")).toBe("false"));
    expect(root.activeElement).toBe(shared);
    expect(subscribeMessage).toHaveBeenCalledTimes(3);

    shared.click();
    shared.click();
    await waitForUi(() => expect(callWS).toHaveBeenCalledTimes(4));
    oldRead.resolve([]);
    await nextTick();
    expect(actions()).toEqual([shared]);
    expect(root.activeElement).toBe(shared);
    recovered.resolve([]);
    await waitForUi(() => expect(root.activeElement).toBe(root.querySelector("h2[tabindex]")));
    expect(subscribeMessage).toHaveBeenCalledTimes(4);

    const listRetry = actions()[0]!;
    expect(actions()).toHaveLength(1);
    expect(listRetry.closest("section[aria-label]")?.getAttribute("aria-label")).toBe(
      failed === "recipes" ? "Recipes" : "Batches",
    );
    listRetry.click();
    await waitForUi(() => expect(actions()).toHaveLength(0));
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
    const card = createBreweryCard();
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
    await waitForUi(() => expect(rows()).toHaveLength(recipes.length));
    rows()[index].focus();
    const outside = document.createElement("button");
    if (next === "outside") {
      document.body.append(outside);
      outside.focus();
    }
    recipes = entries(remaining);
    publish({ catalogs: ["recipes"] });
    await waitForUi(() =>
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
  const formatDateTime = vi.spyOn(dateTimeFormatting, "formatDateTime");
  const beforeMidnight = Date.parse("2027-01-02T18:55:00Z");
  vi.setSystemTime(beforeMidnight);
  onTestFinished(() => {
    formatDateTime.mockRestore();
    vi.useRealTimers();
  });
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
  let entries = [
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
  const card = createBreweryCard();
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
  const en = { ...zone, language: "en", callWS, connection };
  card.hass = en;
  document.body.append(card);
  const renderedDates = () => rows().map((row) => row.querySelector("time")?.textContent);
  await waitForUi(() => expect(renderedDates().filter(Boolean)).toHaveLength(entries.length));
  expect(formatDateTime).toHaveBeenCalledTimes(entries.length);
  const initialDates = renderedDates();
  expect(initialDates[0]).toContain("15:00");
  expect(initialDates.at(-1)).toMatch(/Sunday, December 20.*01:17/);
  formatDateTime.mockClear();
  for (let update = 0; update < 100; update++) {
    vi.setSystemTime(beforeMidnight + (update + 1) * 1000);
    card.hass = {
      ...en,
      config: { ...zone.config },
      locale: { ...zone.locale },
      states: { "sensor.unrelated": { state: String(update) } },
    };
    await nextTick();
  }
  expect(renderedDates()).toEqual(initialDates);
  expect(formatDateTime).toHaveBeenCalledTimes(0);

  // Local midnight crosses the 14-day boundary while the UTC day stays the same.
  vi.setSystemTime(new Date("2027-01-02T19:00:00Z"));
  card.hass = { ...en };
  await nextTick();
  expect(renderedDates().at(-1)).toMatch(/December 20, 2026.*01:17/);
  card.hass = { ...en, locale: { ...zone.locale, time_format: "12" } };
  await nextTick();
  expect(renderedDates()[0]).toMatch(/3:00\s*PM/);

  for (const [language, index, plannedLabel] of [
    ["en", 1, "Planned"],
    ["ru", 2, "Запланирована"],
  ] as const) {
    card.hass = { ...zone, language, callWS, connection };
    await waitForUi(() =>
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
  await nextTick();
  expect(terminal()?.textContent).toMatch(/20 декабря.*01:17/);
  expect(terminal()?.dateTime).toBe(endedAt);
  catalogListeners[0]({ catalogs: ["batches"] });
  await waitForUi(() => expect(terminal()?.textContent).toMatch(/19 декабря.*20:17/));
  expect(terminal()?.dateTime).toBe(endedAt);
  expect(callWS).toHaveBeenCalledTimes(3);
  const changedDate = "2026-11-01T11:00:00Z";
  entries = [{ ...planned, planned_at: changedDate }, ...entries.slice(1)];
  catalogListeners[0]({ catalogs: ["batches"] });
  await waitForUi(() => expect(renderedDates()[0]).toContain("11:00"));
  expect(rows()[0].querySelector("time")?.dateTime).toBe(changedDate);
  Object.assign(card, { hass: undefined });
  await nextTick();
  expect(renderedDates()).toEqual(entries.map(() => undefined));
  expect(rows()[0].textContent).toContain("Нет данных");
  card.hass = { ...en, config: { time_zone: "UTC" } };
  await waitForUi(() => expect(renderedDates()[0]).toContain("11:00"));
});

it("refreshes the same recipe row when juice and authored carbonation change", async () => {
  const events: ((event: { catalogs: ["recipes"] }) => void)[] = [];
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async (receive: (typeof events)[number]) => {
      events.push(receive);
      return async () => {};
    },
  });
  const base = { id: "soda", revision: 1, name: "Apple soda", glass: "tumbler" };
  let entry: typeof base & { carbonated?: boolean } = base;
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    if (type === "brewery/recipes/list") return [entry];
    if (type === "brewery/batches/list") return [];
    throw new Error(type);
  });
  const card = createBreweryCard();
  card.layout = undefined;
  card.preview = false;
  card.hass = {
    language: "en",
    callWS: callWS as HomeAssistant["callWS"],
    connection: connection as unknown as HomeAssistant["connection"],
  };
  document.body.append(card);
  const root = card.shadowRoot!;
  const row = () => root.querySelector(".recipe-row")!;
  const outline = () => row().querySelector("svg > path")?.getAttribute("d");
  const bubbles = () => row().querySelectorAll("svg circle").length;
  const waterOutline = await waitForUi(() => {
    expect(row()?.textContent).toContain(base.name);
    expect(events).toHaveLength(1);
    expect(outline()).toBeTruthy();
    return outline();
  });
  const original = row();
  expect(bubbles()).toBe(0);

  entry = { ...base, revision: 2, glass: "highball" };
  events[0]!({ catalogs: ["recipes"] });
  await waitForUi(() => expect(outline()).not.toBe(waterOutline));
  const juiceOutline = outline();
  expect(row()).toBe(original);
  expect(bubbles()).toBe(0);

  entry = { ...entry, revision: 3, carbonated: true };
  events[0]!({ catalogs: ["recipes"] });
  await waitForUi(() => expect(bubbles()).toBe(3));
  expect(row()).toBe(original);
  expect(outline()).toBe(juiceOutline);
  expect(row().textContent).toContain(base.name);
  expect(callWS.mock.calls.map(([message]) => message.type).sort()).toEqual([
    "brewery/batches/list",
    "brewery/recipes/list",
    "brewery/recipes/list",
    "brewery/recipes/list",
  ]);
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
  const card = createBreweryCard();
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

  await waitForUi(() => expect(listeners).toHaveLength(1));
  expect(callWS).not.toHaveBeenCalled();
  connection.dispatchEvent(new Event("ready"));
  expect(subscribeMessage).toHaveBeenCalledTimes(1);
  publish();
  connect.resolve(close);
  await waitForUi(() => expect(batches).toHaveBeenCalledTimes(1));
  publish();
  publish();
  expect(batches).toHaveBeenCalledTimes(1);
  initial.resolve([{ ...batch, recipe_name: "Overtaken first read" }]);
  await waitForUi(() => expect(row()?.textContent).toContain("Dry stout"));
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
  await waitForUi(() => expect(root.textContent).toContain("Could not load the batch catalog"));
  expect(row()).toBe(focused);
  expect(root.activeElement).toBe(focused);

  button().click();
  await waitForUi(() => expect(row()?.textContent).toContain("Renamed"));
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
  await waitForUi(() => expect(row()?.textContent).toContain("After reconnect"));
  expect(close).toHaveBeenCalledTimes(1);
  listeners[0]({ catalogs: ["batches"] });
  reconnectRead.resolve([{ ...batch, recipe_name: "Old connection" }]);
  await nextTick();
  expect(row()?.textContent).toContain("After reconnect");
  expect(batches).toHaveBeenCalledTimes(6);

  publish();
  root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click();
  await waitForUi(() => expect(root.textContent).toContain("Pale malt"));
  expect(close).toHaveBeenCalledTimes(2);
  button().click();
  await waitForUi(() => expect(row()?.textContent).toContain("After Back"));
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
  await waitForUi(() => expect(row()).toBeNull());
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
    const card = createBreweryCard();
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
    await waitForUi(() =>
      expect(root.querySelector(".empty-heading")?.textContent?.trim()).toBe("No recipes"),
    );
    expect(root.querySelector('section[aria-label="Batches"]')).toBeTruthy();
    expect(root.textContent).not.toContain("No batches");
    firstBatches.resolve([]);
    await waitForUi(() => expect(root.querySelector('section[aria-label="Batches"]')).toBeNull());
    expect(root.querySelector('[role="region"][aria-label="Catalog"] .heading h2')).toBeNull();
    expect(root.querySelector('[role="region"][aria-label="Catalog"]')).toBeTruthy();
    expect(Boolean(root.querySelector(".center-content"))).toBe(layout === "panel");
    expect(root.querySelectorAll(".catalog-import-action")).toHaveLength(1);
    action().tabIndex = 0;
    action().focus();
    publish({ catalogs: ["recipes"] });
    await waitForUi(() => expect(root.querySelector(".recipe-row")).toBeTruthy());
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
    await waitForUi(() => expect(action()).toBeNull());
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
    await waitForUi(() =>
      expect(root.querySelector(".batches")?.textContent).toContain("Historical stout"),
    );
    expect(root.querySelector(".empty-state")).toBeNull();

    recipes.mockResolvedValueOnce([]);
    publish({ catalogs: ["recipes"] });
    await waitForUi(() =>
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
    await waitForUi(() => {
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
    const card = createBreweryCard(type);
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

    await waitForUi(() => {
      expect(subscribeMessage).toHaveBeenCalledOnce();
      expect(screen().classList.contains("initial")).toBe(true);
    });
    expectLayout();
    expect(empty()).toBeNull();

    expect(screen().querySelector(".loading")).toBeNull();
    first.reject(new Error("Subscription refused"));
    const retry = await waitForUi(() => {
      const button = [...root.querySelectorAll("ha-button")].find((item) =>
        item.textContent?.includes("Retry"),
      );
      expect(button).toBeTruthy();
      return button!;
    });
    expectLayout();
    expect(empty()).toBeNull();
    retry.click();
    await waitForUi(() => expect(subscribeMessage).toHaveBeenCalledTimes(2));
    if (currentBrew) publish?.({ brews: [] });
    await waitForUi(() => expect(empty(), screen().textContent ?? "").toBeTruthy());
    expectLayout();

    connection.connected = false;
    connection.dispatchEvent(new Event("disconnected"));
    connection.connected = true;
    connection.dispatchEvent(new Event("ready"));
    await waitForUi(() => expect(subscribeMessage).toHaveBeenCalledTimes(3));
    if (currentBrew) publish?.({ brews: [] });
    await waitForUi(() => expect(empty(), screen().textContent ?? "").toBeTruthy());
    expectLayout();
  },
);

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
  await waitForUi(() => expect(root.querySelector(".recipes")?.textContent).toContain("Dry stout"));
  const empty = root.querySelector(".empty-state")!;
  expect(empty.querySelector("p")).toBeTruthy();
  expect(root.querySelector(".catalog-import-action")).toBeTruthy();
  expect(root.querySelectorAll("ha-card")).toHaveLength(1);
  const client = { language: "en", callWS: callWS as HomeAssistant["callWS"] };
  card.hass = { ...client, user: { is_admin: true } };
  await waitForUi(() => expect(empty.querySelector("p")).toBeTruthy());
  expect(root.querySelector(".catalog-import-action")).toBeTruthy();
  card.hass = { ...client, user: { is_admin: false } };
  await waitForUi(() => expect(empty.querySelector("p")).toBeTruthy());
  root.querySelector<HTMLElement>(".recipe-row")!.click();
  await waitForUi(() => expect(root.querySelector("ha-dropdown-item[value=export]")).toBeTruthy());
  expect(
    [...root.querySelectorAll("ha-dropdown-item")].map((item) => item.getAttribute("value")),
  ).toEqual(["reimport", "export"]);
  expect(root.querySelector("ha-dropdown hr")).toBeNull();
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
  const card = createBreweryCard();
  card.preview = false;
  card.hass = { language: "en", callWS: first as HomeAssistant["callWS"], connection };
  document.body.append(card);
  const root = card.shadowRoot!;
  await waitForUi(() => expect(root.textContent).toContain("No recipes"));

  card.hass = { language: "en", callWS: updated as HomeAssistant["callWS"], connection };
  await nextTick();
  expect(updated).not.toHaveBeenCalled();
  socket.connected = false;
  socket.dispatchEvent(new Event("disconnected"));
  socket.connected = true;
  socket.dispatchEvent(new Event("ready"));

  await waitForUi(() => expect(root.querySelector(".recipes")?.textContent).toContain("Dry stout"));
  expect(updated.mock.calls).toEqual([
    [{ type: "brewery/recipes/list" }],
    [{ type: "brewery/batches/list" }],
  ]);

  const section = root.querySelector("section");
  card.remove();
  expect(root.querySelector("section")).toBe(section);
  document.body.append(card);
  await waitForUi(() => expect(root.querySelector(".recipes")?.textContent).toContain("Dry stout"));
  await waitForUi(() => expect(updated).toHaveBeenCalledTimes(4));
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
  await waitForUi(() => expect(recipeButton()).toBeTruthy());
  publish({ catalogs: ["recipes"] });
  expect(list).toHaveBeenCalledTimes(2);
  recipeButton()!.click();
  await waitForUi(() => expect(root.textContent).toContain("Pale malt"));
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
  await waitForUi(() => expect(root.textContent).toContain("No recipes"));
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
    await waitForUi(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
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
  await waitForUi(() => expect(root.textContent).toContain("Pale malt"));
  stale.resolve({
    ...stout,
    recipe: { ...stout.recipe, beerjson: { ...stout.recipe.beerjson, name: "Old stout" } },
  });
  await stale.promise;
  await nextTick();
  expect(root.querySelector("h2")?.textContent).toBe("Dry stout");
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
  const recipeButton = await waitForUi(() => {
    const button = [...root.querySelectorAll<HTMLElement>(".recipes ha-list-item-button")].find(
      (item) => item.textContent?.includes("Dry stout"),
    );
    expect(button).toBeDefined();
    return button!;
  });
  recipeButton.click();
  await waitForUi(() => expect(root.textContent).toContain("3.8 kg"));
  card.hass = { language: "ru", callWS: callWS as HomeAssistant["callWS"] };

  await waitForUi(() => expect(root.textContent).toMatch(/3[,.]8\s+кг/));
  expect(callWS.mock.calls).toEqual([
    [{ type: "brewery/recipes/list" }],
    [{ type: "brewery/batches/list" }],
    [{ type: "brewery/recipes/get", recipe_id: "stout" }],
  ]);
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
  await waitForUi(() => expect(rows()).toHaveLength(2));
  rows()
    .find((row) => row.textContent?.includes(initial.recipe.beerjson.name))!
    .click();
  await waitForUi(() => expect(panel()).toBeTruthy());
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
  await waitForUi(() => expect(reads).toHaveBeenCalledTimes(2));
  expect(panel()).toBe(originalPanel);
  expect(originalPanel.expanded).toBe(true);
  expect(originalPanel.shadowRoot!.activeElement).toBe(button);
  expect(heading.textContent).toBe(initial.recipe.beerjson.name);
  expect(originalPanel.querySelector('[data-code="boil_time"]')).toBeTruthy();
  socket.dispatchEvent(new Event("ready"));
  await waitForUi(() => expect(reads).toHaveBeenCalledTimes(3));
  fresh.resolve(clean);
  await waitForUi(() => {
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
  await waitForUi(() => expect(rows()).toHaveLength(2));
  rows()
    .find((row) => row.textContent?.includes("Recipe B"))!
    .click();
  await waitForUi(() => expect(panel()?.querySelector('[data-code="efficiency"]')).toBeTruthy());
  expect(panel()!.expanded).toBe(false);
  expect(panel()!.querySelector('[data-code="boil_time"]')).toBeNull();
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
      const card = createBreweryCard();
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
    await waitForUi(() => expect(row()).toBeTruthy());
    const original = row();

    card.remove();
    await waitForUi(() => expect(close).toHaveBeenCalledOnce());
    subscriptions[0]({ catalogs: ["recipes"] });
    expect(recipes).toHaveBeenCalledOnce();
    if (order === "remove first") card = create();
    document.body.append(card);
    root = card.shadowRoot!;
    await waitForUi(() => expect(recipes).toHaveBeenCalledTimes(2));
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
      await waitForUi(() => expect(previous.shadowRoot!.children).toHaveLength(0));
    await nextTick();
    expect(recipes).toHaveBeenCalledTimes(2);
    expect(row()).toBe(original);
    socket.connected = true;
    socket.dispatchEvent(new Event("ready"));
    socket.dispatchEvent(new Event("ready"));
    await waitForUi(() => expect(recipes).toHaveBeenCalledTimes(3));
    expect(row()).toBe(original);
    expect(root.querySelector(".initial")).toBeNull();
    subscriptions[1]({ catalogs: ["recipes"] });
    latest.resolve([recipeEntry(stout)]);
    await nextTick();
    expect(row()).toBe(original);
    expect(socket.subscribeMessage).toHaveBeenCalledTimes(3);
  },
);
