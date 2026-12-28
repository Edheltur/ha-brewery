// @vitest-environment happy-dom
import { waitForUi } from "../wait-for-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import { nextTick } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type { BrewReport } from "../../features/report/use-brew-report";
import { installBreweryCardFixture } from "../fixtures/brewery-card";
import { mountCatalog, recipeEntry, selectMenuItem, stout } from "../fixtures/brewery-card-helpers";
import {
  brewStart,
  brewSnapshot,
  brewReport,
  completedBrewWithNote,
} from "../fixtures/brew-snapshots";
import { planningSchema } from "../fixtures/batch-planning";
import { brewFixture } from "../fixtures/active-brew";

installBreweryCardFixture();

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
  await waitForUi(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click();
  await waitForUi(() => expect(button()).toBeTruthy());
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
  await waitForUi(() =>
    expect([...root.querySelectorAll("ha-spinner")]).toEqual([trigger.querySelector("ha-spinner")]),
  );
  result.resolve({ name: "Dry/stout", document });
  await waitForUi(() => expect(download).toHaveBeenCalledOnce());
  await waitForUi(() => expect(focus).toHaveBeenCalledOnce());
  expect(trigger.getAttribute("aria-busy")).toBe("false");
  expect(download.mock.contexts[0]).toMatchObject({ download: "Dry_stout.json" });
  const [blob] = createUrl.mock.calls[0]!;
  expect(blob).toBeInstanceOf(Blob);
  expect((blob as Blob).type).toBe("application/json");
  expect(await (blob as Blob).text()).toBe(document);

  callWS.mockRejectedValueOnce({ code: "export_failed" });
  selectMenuItem(button());
  await waitForUi(() => expect(root.querySelector('[role="alert"]')).toBeTruthy());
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
    await waitForUi(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click();
    await waitForUi(() => expect(item()).toBeTruthy());
    const oldTrigger = trigger();
    const oldFocus = vi.spyOn(oldTrigger, "focus");
    selectMenuItem(item());
    await waitForUi(() => expect(trigger().getAttribute("aria-busy")).toBe("true"));
    if (change === "disconnect") {
      a.connected = false;
      a.dispatchEvent(new Event("disconnected"));
      a.connected = true;
      a.dispatchEvent(new Event("ready"));
    } else setConnection(b);
    await waitForUi(() => {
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
    await waitForUi(() => expect(download).toHaveBeenCalledOnce());
    expect(download.mock.contexts[0]).toMatchObject({ download: "New.json" });
    await waitForUi(() => expect(newFocus).toHaveBeenCalledOnce());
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
  await waitForUi(() => expect(fixture.root.querySelector(".stage h3")).toBeTruthy());
  expect(fixture.button("Экспорт плана партии в BeerJSON")).toBeUndefined();
  expect(fixture.button(label)).toBeUndefined();
  fixture.push(brewSnapshot({ stage: "completed", revision: 2 }));
  await fixture.click("Детали партии");
  await fixture.click(label);
  const selector = () => fixture.root.querySelector("ha-selector")!;
  await waitForUi(() =>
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
  await waitForUi(() =>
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
    await waitForUi(() => expect(selector()?.disabled).toBe(false));
    const original = selector();
    enter("Refined stout");
    submit();
    submit();
    expect(creates).toBe(1);

    reconnect();
    await waitForUi(() =>
      expect(fixture.button("Export refined BeerJSON")).toMatchObject({ disabled: true }),
    );
    expect(selector()).toBe(original);
    expect(selector()?.disabled).toBe(true);

    if (outcome === "other screen") {
      await fixture.click("Brew report");
      await waitForUi(() => expect(fixture.button("Batch details")).toBeTruthy());
      reply.resolve(refined);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fixture.button("Batch details")).toBeTruthy();
      expect(
        fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/recipes/get"),
      ).toBe(false);
      await fixture.click("Batch details");
      await waitForUi(() =>
        expect(
          [...fixture.root.querySelectorAll(".batch-actions ha-dropdown-item")].map((item) =>
            item.getAttribute("value"),
          ),
        ).toEqual(["export", "recipe", "journal", "delete"]),
      );
      await fixture.click("Open recipe");
      const spinner = () => fixture.root.querySelector(".batch-actions ha-icon-button ha-spinner");
      expect(spinner()).toBeNull();
      await waitForUi(() => expect(spinner()).toBeTruthy());
      await fixture.click("Brew report");
      await waitForUi(() => expect(spinner()).toBeNull());
      delayedRecipe.resolve(refined);
      await waitForUi(() => expect(fixture.button("Brew report")).toHaveProperty("loading", true));
      expect(spinner()).toBeNull();
      await fixture.click("Open recipe");
      supersededReport.resolve(brewReport(1));
      await waitForUi(() => expect(fixture.button("Retry")).toBeTruthy());
      expect(spinner()).toBeNull();
      expect(fixture.button("Open recipe")).toBeTruthy();
      await fixture.click("Retry");
    } else if (outcome === "rejection") {
      reply.reject({ code: "invalid_recipe_name" });
      await waitForUi(() =>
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
      await waitForUi(() => expect(fixture.root.textContent).toContain(warning));
      reconnect();
      await waitForUi(() => expect(fixture.root.textContent).toContain(warning));
      expect(selector()).toBeNull();
      expect(fixture.button(label)).toBeUndefined();
      expect(creates).toBe(1);
      return;
    }
    await waitForUi(() =>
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
    await waitForUi(() => expect(button(label)).toMatchObject({ disabled: false }));
    const action = button(label)!;
    if (action.localName === "ha-dropdown-item") selectMenuItem(action);
    else {
      root.querySelector<HTMLElement>("#batch-tab-technology")!.click();
      await nextTick();
      action.click();
    }
  }
  await waitForUi(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
  await click("Export batch plan as BeerJSON");
  exportReply.reject({ code: "recipe_scale_outdated" });
  await waitForUi(() => expect(reads).toBe(2));
  refreshed.resolve({
    ...batch,
    recipe_revision: 11,
    scaling_outdated: true,
    original_water_volumes: { mash: 24, sparge: 16 },
  });
  await waitForUi(() =>
    expect(root.textContent).toContain("Confirm the water volumes against the current recipe"),
  );
  expect(download).not.toHaveBeenCalled();
  expect(callWS.mock.calls.map(([request]) => request.type)).not.toContain(
    "brewery/batches/preview_scaling",
  );
  await click("Add water preparation");
  await waitForUi(() =>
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
  await waitForUi(() => expect(item()).toHaveProperty("disabled", false));
  selectMenuItem(item());
  expect(
    fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/export"),
  ).toHaveLength(1);
  selectMenuItem(item());
  await fixture.click("Brew report");
  await waitForUi(() => expect(readReport).toHaveBeenCalledTimes(1));
  expect(fixture.root.getElementById("batch-tab-overview")).toBeTruthy();
  await waitForUi(() => expect(fixture.button("Brew report")).toHaveProperty("loading", true));
  await waitForUi(() =>
    expect(fixture.root.querySelector("ha-icon-button ha-spinner")).toBeTruthy(),
  );
  expect(fixture.root.querySelectorAll("ha-spinner")).toHaveLength(1);
  report.reject(new Error("Temporary report failure"));
  await fixture.click("Retry");
  await waitForUi(() => expect(fixture.root.querySelector(".report")).toBeTruthy());
  expect(readReport).toHaveBeenCalledTimes(2);
  expect(fixture.root.querySelectorAll("ha-spinner")).toHaveLength(1);
  const status = () => fixture.root.querySelector(".report-title [role=status]");
  expect(status()?.querySelector("ha-spinner")).toBeTruthy();
  expect(status()?.getAttribute("aria-label")).toContain("BeerJSON");
  expect(status()?.getAttribute("aria-busy")).toBe("true");
  const source = JSON.stringify({
    beerjson: {
      recipes: [
        {
          ingredients: {
            hop_additions: [{ name: "Cascade", amount: { value: 0.02004321, unit: "kg" } }],
          },
        },
      ],
    },
  });
  exported.resolve({ name: "Dry/stout", document: source });
  await waitForUi(() => expect(download).toHaveBeenCalledOnce());
  expect(await (createUrl.mock.calls[0]![0] as Blob).text()).toBe(source);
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
  await waitForUi(() => expect(item()).toHaveProperty("disabled", false));
  selectMenuItem(item());
  expect(
    fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/export"),
  ).toHaveLength(1);
  if (context !== "planning") {
    await fixture.click("Brew report");
    await waitForUi(() => expect(fixture.root.querySelector(".report")).toBeTruthy());
  }
  if (context === "other batch") {
    const back = () => fixture.root.querySelector<HTMLButtonElement>(".navigation ha-button")!;
    back().click();
    await waitForUi(() => expect(fixture.root.getElementById("batch-tab-overview")).toBeTruthy());
    await fixture.click("Catalog");
    await waitForUi(() =>
      expect(fixture.root.querySelectorAll(".batches ha-list-item-button")).toHaveLength(2),
    );
    fixture.root.querySelectorAll<HTMLElement>(".batches ha-list-item-button")[1]!.click();
    await waitForUi(() =>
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
    await waitForUi(() => expect(error()).toBeTruthy());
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
