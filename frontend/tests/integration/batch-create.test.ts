// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { nextTick } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import {
  createBreweryCard,
  installBreweryCardFixture,
  type CardElement,
} from "../fixtures/brewery-card";
import {
  batchCreateForm,
  mockHistory,
  mountCatalog,
  recipeEntry,
  stout,
  waterEditor,
} from "../fixtures/brewery-card-helpers";
import {
  detachAndExpire,
  planningSchema,
  noGrainPreview,
  openPlanFromCatalog,
  planningReviewFixture,
} from "../fixtures/batch-planning";

installBreweryCardFixture();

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
    const card = createBreweryCard();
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

it.each([
  { field: "mash_water_volume", proposal: 0, route: "conflict" },
  { field: "sparge_water_volume", proposal: 20, route: "conflict" },
  { field: "mash_water_volume", proposal: 20, route: "reconnect" },
  { field: "sparge_water_volume", proposal: 0, route: "reconnect" },
  { field: "mash_water_volume", proposal: 0, route: "read retry" },
  { field: "sparge_water_volume", proposal: 20, route: "read retry" },
] as const)(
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
