// @vitest-environment happy-dom
import { waitForUi } from "../wait-for-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import { nextTick } from "vue";
import { sessionKey } from "../../app/navigation/navigation-session";
import type { HomeAssistant } from "../../websocket/home-assistant";
import {
  createBreweryCard,
  installBreweryCardFixture,
  type HaCheckbox,
  type ExpansionPanel,
} from "../fixtures/brewery-card";
import {
  expectDestination,
  mountCatalog,
  recipeEntry,
  stout,
} from "../fixtures/brewery-card-helpers";

installBreweryCardFixture();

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
          preparation_tasks: [
            ...(prechiller ? [{ kind: ice, recipe_name: "Porter {A}" }] : []),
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
  await waitForUi(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
  const findPanel = () =>
    waitForUi(() => {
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
    async refresh(next?: { prechiller?: boolean; plannedAt?: string; volume?: number }) {
      prechiller = next?.prechiller ?? prechiller;
      if (next?.plannedAt) planned.brew.planned_at = next.plannedAt;
      volume = next?.volume ?? volume;
      const reads = callWS.mock.calls.filter(([{ type }]) => type === "brewery/batches/get").length;
      revision++;
      connection.dispatchEvent(new Event("disconnected"));
      connection.dispatchEvent(new Event("ready"));
      await waitForUi(() =>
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
    const sessionUser = `preparation-role-${mode}-${scenario}`;
    const persisted = window.sessionStorage;
    const key = sessionKey(sessionUser, location.pathname, "brewery-card", sessionUser);
    const previous = persisted.getItem(key);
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
      await openPreparation(calls, false, sessionUser, mode);
    if (mode === "keyed") {
      expect(persisted.getItem(key)).not.toBe(previous);
      onTestFinished(() => expect(persisted.getItem(key)).toBe(previous));
    }
    panel.querySelector("ha-button")!.click();
    expect(items).toEqual([ice]);
    expect(calls.mock.calls).toEqual([[{ ...request, selected: [ice, water] }]]);
    if (scenario === "partial") {
      write.resolve({ added: [ice], failed: [water], uncertain: [] });
      await waitForUi(() => expect(panel.textContent).toContain("Retry (1)"));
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
      await waitForUi(() =>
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
    await waitForUi(() => expect(send()?.disabled).toBe(false));
    send()!.click();
    await waitForUi(() =>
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
    if (mode === "unkeyed") {
      const schedule = vi.spyOn(window, "setTimeout");
      const cancel = vi.spyOn(window, "clearTimeout");
      card.remove();
      const timer =
        schedule.mock.results[schedule.mock.calls.findIndex(([, delay]) => delay === 300_000)]
          ?.value;
      schedule.mockRestore();
      onTestFinished(() => {
        const cancelled = cancel.mock.calls.some(([id]) => id === timer);
        cancel.mockRestore();
        expect(mount?.parentNode).toBeNull();
        expect(cancelled).toBe(true);
      });
      expect(timer).toBeDefined();
    } else {
      card.remove();
    }

    const next = createBreweryCard();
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
      const row = await waitForUi(() => {
        const row = root.querySelector<HTMLElement>(".batches ha-list-item-button");
        expect(row).toBeTruthy();
        return row!;
      });
      expect(root.firstElementChild).not.toBe(mount);
      expect(storage).not.toHaveBeenCalled();
      row.click();
    } else {
      await waitForUi(() => expect(root.firstElementChild).toBe(mount));
    }

    const choices = () => root.querySelectorAll(".tasks ha-checkbox");
    await waitForUi(() => expect(choices()).toHaveLength(2));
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
  expect(panel.textContent).not.toContain("Porter {A}");
  expect(root.textContent).not.toContain("3–4 days");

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
  await waitForUi(() => expect(button().textContent).toContain("Retry (1)"));
  expect(calls.mock.calls).toEqual([[{ ...request, selected: [ice, water] }]]);
  expect(iceBox.isConnected).toBe(false);
  expect(waterBox.checked).toBe(true);
  expect(panel.querySelector('[role="alert"]')?.textContent).toContain("Some items");
  expectDestination(panel, "/todo?entity_id=todo.brewery");
  root.getElementById("batch-tab-ingredients")!.click();
  await nextTick();
  root.getElementById("batch-tab-technology")!.click();
  await nextTick();
  expect(panel.isConnected).toBe(true);
  expect(button().textContent).toContain("Retry (1)");
  expect(calls).toHaveBeenCalledOnce();

  button().click();
  await waitForUi(() =>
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
      added: [],
      entity_id: "todo.brewery",
      failed: ["collect_ro_water"],
      uncertain: [],
    });
  const { panel, refresh, request, ice } = await openPreparation(calls, true);
  const send = () => panel.querySelector("ha-button")!;
  const rows = () => [...panel.querySelectorAll("li")];
  send().click();
  await waitForUi(() => expect(send()).toBeNull());
  await refresh();
  expect(calls).toHaveBeenCalledOnce();
  await refresh({ prechiller: true });
  await waitForUi(() => expect(send()?.disabled).toBe(false));
  expect(rows()[1].querySelector("ha-checkbox")).toBeNull();
  send().click();
  await waitForUi(() =>
    expect(calls.mock.calls[1]).toEqual([{ ...request, expected_revision: 6, selected: [ice] }]),
  );
  await refresh({ volume: 31 });
  late.resolve({ added: [ice], failed: [], uncertain: [] });
  await waitForUi(() => expect(send()?.disabled).toBe(false));
  expect(rows()[0].querySelector("ha-checkbox")).toBeNull();
  expect(rows()[0].textContent).toContain("Added");
  expect(rows()[1].querySelector<HaCheckbox>("ha-checkbox")?.checked).toBe(true);
  send().click();
  await waitForUi(() => expect(panel.textContent).toContain("Some items"));
  expect(calls.mock.calls[2]).toEqual([
    { ...request, expected_revision: 7, selected: ["collect_ro_water"] },
  ]);
  await refresh({ volume: 32 });
  expect(rows()[0].querySelector("ha-checkbox")).toBeNull();
  await waitForUi(() =>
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
    await waitForUi(() => {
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
      await waitForUi(() => expect(waterRow.textContent).toContain("Added"));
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
  await waitForUi(() => {
    expect(panel.querySelector('[role="alert"]')?.textContent).toContain(
      "Check the preparation list",
    );
    expect(panel.textContent).not.toContain("Adding preparation tasks…");
  });
  const waterRow = panel.querySelector("li")!;
  expectDestination(panel, "/todo");
  expect(calls.mock.calls).toEqual([[{ ...request, selected: [water] }]]);

  await refresh({ prechiller: true });
  await waitForUi(() => expect(panel.querySelector("ha-button")?.disabled).toBe(false));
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
  await waitForUi(() => expect(iceRow.textContent).toContain("Added"));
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
  await waitForUi(() => expect(panel.textContent).toContain("Outcome unconfirmed"));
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
    await waitForUi(() =>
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
    await waitForUi(() => expect(waterRow.textContent).toContain("Added"));
    expect(iceRow.querySelector<HaCheckbox>("ha-checkbox")?.checked).toBe(true);
  },
);

it("applies a late result while only a neighboring preparation proposal changes", async () => {
  const write = Promise.withResolvers<unknown>();
  const calls = vi.fn().mockReturnValueOnce(write.promise);
  const { panel, refresh, request, ice, water } = await openPreparation(calls);
  panel.querySelector("ha-button")!.click();
  await refresh({ volume: 31 });
  write.resolve({ entity_id: "todo.brewery", added: [ice, water], failed: [], uncertain: [] });
  const [iceRow, waterRow] = panel.querySelectorAll("li");
  await waitForUi(() => expect(iceRow.textContent).toContain("Added"));
  expect(waterRow.querySelector<HaCheckbox>("ha-checkbox")?.checked).toBe(true);
  expect(waterRow.textContent).not.toContain("Added");
  expectDestination(panel, "/todo?entity_id=todo.brewery");
  expect(calls.mock.calls).toEqual([[{ ...request, selected: [ice, water] }]]);
});

it.each(["Added", "Outcome unconfirmed"])(
  "preserves ice outcome %s when only the brew date changes",
  async (outcome) => {
    const calls = vi.fn().mockResolvedValue({
      added: outcome === "Added" ? ["freeze_prechiller_ice"] : [],
      uncertain: outcome === "Added" ? [] : ["freeze_prechiller_ice"],
      failed: [],
    });
    const { panel, refresh, request, ice } = await openPreparation(calls);
    const [iceRow, waterRow] = panel.querySelectorAll("li");
    waterRow.querySelector<HaCheckbox>("ha-checkbox")!.click();
    panel.querySelector("ha-button")!.click();
    await waitForUi(() => expect(iceRow.textContent).toContain(outcome));
    await refresh({ plannedAt: "2026-12-10T10:00:00+05:00" });
    expect(panel.querySelectorAll("li")[0]).toBe(iceRow);
    expect(iceRow.textContent).toContain(outcome);
    expect(iceRow.querySelector("ha-checkbox")).toBeNull();
    expect(calls.mock.calls).toEqual([[{ ...request, selected: [ice] }]]);
  },
);

it("requires a fresh plan after a preparation revision conflict before retrying", async () => {
  const calls = vi
    .fn()
    .mockRejectedValueOnce({ code: "planning_conflict" })
    .mockResolvedValueOnce({ added: ["collect_ro_water"], failed: [], uncertain: [] });
  const { panel, refresh, request, water } = await openPreparation(calls, true);
  const add = panel.querySelector("ha-button")!;
  add.click();
  await waitForUi(() => expect(add.disabled).toBe(true));
  expect(panel.textContent).not.toContain("Outcome unconfirmed");
  add.click();
  expect(calls).toHaveBeenCalledOnce();

  await refresh({ volume: 31 });
  await waitForUi(() => expect(add.disabled).toBe(false));
  add.click();
  expect(calls.mock.calls[1]).toEqual([{ ...request, expected_revision: 5, selected: [water] }]);
  await waitForUi(() => expect(panel.textContent).toContain("Added"));
});

it("loads only the pressed preparation action and clears the delay on a user change", async () => {
  const initial = Promise.withResolvers<unknown>();
  const retry = Promise.withResolvers<unknown>();
  const late = Promise.withResolvers<unknown>();
  const calls = vi
    .fn()
    .mockReturnValueOnce(initial.promise)
    .mockReturnValueOnce(retry.promise)
    .mockReturnValueOnce(late.promise);
  const { panel, root, card, client, ice, water, refresh } = await openPreparation(
    calls,
    true,
    "delay",
  );
  root.getElementById("batch-tab-technology")!.click();
  await nextTick();
  const button = (text: string) =>
    [...panel.querySelectorAll("ha-button")].find((item) => item.textContent?.includes(text))!;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    button("Add tasks").click();
    button("Add tasks").click();
    await vi.advanceTimersByTimeAsync(499);
    expect(calls).toHaveBeenCalledOnce();
    expect(button("Add tasks").getAttribute("aria-busy")).toBe("true");
    expect(button("Add tasks").disabled).toBe(true);
    expect(button("Add tasks")).toHaveProperty("loading", false);
    await vi.advanceTimersByTimeAsync(2);
    expect(button("Add tasks")).toHaveProperty("loading", true);
    initial.resolve({ entity_id: "todo.brewery", added: [], failed: [water] });
    await vi.advanceTimersByTimeAsync(0);
    expect(button("Retry (1)")).toHaveProperty("loading", false);
  } finally {
    vi.useRealTimers();
  }

  await refresh({ prechiller: true });
  const add = await waitForUi(() => {
    expect(button("Retry (1)")?.disabled).toBe(false);
    expect(button("Add tasks")?.disabled).toBe(false);
    return button("Add tasks");
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    button("Retry (1)").click();
    await vi.advanceTimersByTimeAsync(501);
    expect(calls).toHaveBeenCalledTimes(2);
    expect(add.disabled).toBe(true);
    expect(add.getAttribute("aria-busy")).toBe("false");
    expect(add).toHaveProperty("loading", false);
    expect(button("Retry (1)")).toHaveProperty("loading", true);
    retry.resolve({ entity_id: "todo.brewery", added: [water], failed: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(button("Retry (1)")).toBeUndefined();
    add.click();
    await vi.advanceTimersByTimeAsync(499);
    card.hass = { ...client, user: { id: "another-user", is_admin: true } };
    await vi.advanceTimersByTimeAsync(2);
    if (add.isConnected) expect(add).toHaveProperty("loading", false);
    late.resolve({ entity_id: "todo.brewery", added: [ice], failed: [] });
    await vi.advanceTimersByTimeAsync(501);
    expect(root.querySelector('ha-button[aria-busy="true"]')).toBeNull();
    expect(calls.mock.calls.map(([request]) => request.selected)).toEqual([
      [water],
      [water],
      [ice],
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("cancels the delay after quick preparation partial failure and quick explicit retry", async () => {
  const write = Promise.withResolvers<unknown>();
  const calls = vi
    .fn()
    .mockResolvedValueOnce({
      entity_id: "todo.brewery",
      added: ["freeze_prechiller_ice"],
      failed: ["collect_ro_water"],
    })
    .mockReturnValueOnce(write.promise);
  const { panel, root, ice, water } = await openPreparation(calls);
  root.getElementById("batch-tab-technology")!.click();
  await nextTick();
  const add = panel.querySelector("ha-button")!;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    add.click();
    await vi.advanceTimersByTimeAsync(300);
    expect(add.isConnected).toBe(false);
    const retry = panel.querySelector("ha-button")!;
    expect(retry.textContent).toContain("Retry (1)");
    expect(retry.getAttribute("aria-busy")).toBe("false");
    expect(retry).toHaveProperty("loading", false);
    retry.click();
    await vi.advanceTimersByTimeAsync(201);
    expect(retry.getAttribute("aria-busy")).toBe("true");
    expect(retry).toHaveProperty("loading", false);
    write.resolve({ entity_id: "todo.brewery", added: [], failed: [water] });
    await vi.advanceTimersByTimeAsync(501);
    expect(panel.querySelector("ha-button")).toBe(retry);
    expect(retry.getAttribute("aria-busy")).toBe("false");
    expect(retry).toHaveProperty("loading", false);
    expect(calls.mock.calls.map(([request]) => request.selected)).toEqual([[ice, water], [water]]);
  } finally {
    vi.useRealTimers();
  }
});
