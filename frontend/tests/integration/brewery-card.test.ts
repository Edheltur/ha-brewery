// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import Card from "../../app/brewery-card.vue";
import { createCardNavigation } from "../../app/navigation/card-navigation";
import { sessionKey } from "../../app/navigation/navigation-session";
import { stylesheetUrl } from "../../app/stylesheet-url";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type { ActiveBrewEvent, BrewState } from "../../websocket/models.jsonschema";
import type { BrewReport } from "../../features/report/use-brew-report";
import {
  createBreweryCard,
  installBreweryCardFixture,
  type ExpansionPanel,
  type CardElement,
} from "../fixtures/brewery-card";
import {
  expectDestination,
  mockHistory,
  mountCatalog,
  recipeEntry,
  selectMenuItem,
  stout,
} from "../fixtures/brewery-card-helpers";
import { manageDialog, dialogButton } from "../fixtures/brewery-card-dialogs";
import {
  brewStart,
  brewObserved,
  brewSnapshot,
  brewReport,
  completedBrewWithNote,
} from "../fixtures/brew-snapshots";
import { planningSchema } from "../fixtures/batch-planning";
import { brewFixture } from "../fixtures/active-brew";
import { currentBatch, currentButton, currentFixture } from "../fixtures/current-brew";

const { fetchStylesheet } = installBreweryCardFixture();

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
  const first = createBreweryCard();
  const second = createBreweryCard();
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

function currentRows(card: CardElement) {
  return card.shadowRoot!.querySelectorAll<HTMLElement>(".current-brews ha-list-item-button");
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
