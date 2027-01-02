// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import Card from "../../app/brewery-card.vue";
import { createCardNavigation } from "../../app/navigation/card-navigation";
import { installBreweryCardFixture } from "../fixtures/brewery-card";
import { stout } from "../fixtures/brewery-card-helpers";
import { brewReport, brewSnapshot } from "../fixtures/brew-snapshots";
import { waitForUi } from "../wait-for-ui";

installBreweryCardFixture();
customElements.define("ha-button-toggle-group", class extends HTMLElement {});

const start = "2026-01-01T12:00:00Z";
const portion = (id: string, name: string) =>
  ({
    type: "fermenter_preparation",
    stage: "prepare_in_fermenter",
    id,
    name,
    occurred_at: start,
    yeast_index: 0,
    yeast_occurred_at: start,
    fermentation_entry_id: id,
    fermentation_batch_id: id,
  }) as const;
const a = portion("a", "Tank");
const b = portion("b", "Tank");
const c = portion("c", "Tank (1)");
const recipe = {
  ...stout.recipe,
  beerjson: {
    ...stout.recipe.beerjson,
    type: "all grain",
    ibu_estimate: { value: { value: 31, unit: "IBUs" } },
  },
};
function observation(id: string, prefix = id) {
  return {
    id,
    device: prefix,
    start: 1,
    end: null,
    roles: Object.fromEntries(
      ["start", "end", "og", "sg", "fg", "abv", "final_abv"].map((role) => [
        role,
        `sensor.${prefix}_${role}`,
      ]),
    ),
  };
}
type Lookup = { batches: ReturnType<typeof observation>[] };
const reading = (state: string, unit = "SG") => ({
  state,
  attributes: { unit_of_measurement: unit },
});
const table = (prefix: string, og: string, sg: string, abv: string) => ({
  [`sensor.${prefix}_start`]: reading(start),
  [`sensor.${prefix}_end`]: reading("unknown"),
  [`sensor.${prefix}_og`]: reading(og),
  [`sensor.${prefix}_sg`]: reading(sg),
  [`sensor.${prefix}_fg`]: reading("1.010"),
  [`sensor.${prefix}_abv`]: reading(abv, "%"),
  [`sensor.${prefix}_final_abv`]: reading("6.7", "%"),
});
const initialStates = {
  ...table("a", "1.060", "1.037", "4.1"),
  ...table("b", "1.075", "1.041", "3.7"),
  ...table("c", "1.083", "1.024", "5.2"),
  ...table("other", "1.095", "1.054", "7.4"),
  ...table("viewer", "1.045", "1.020", "2.9"),
};

function setup() {
  let journal = [a, b, c, portion("recipe-alike", "Recipe"), portion("suffix", "Recipe (4)")];
  journal.push(portion("ru-alike", "Рецепт"), portion("ru-suffix", "Рецепт (6)"));
  let revision = 2;
  let forecast: number | undefined;
  let soda = false;
  let lookup: Lookup = { batches: [observation("a"), observation("b"), observation("c")] };
  let lookupGate: ReturnType<typeof Promise.withResolvers<Lookup>> | undefined;
  let batchGate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const snapshot = () =>
    brewSnapshot({
      stage: "completed",
      journal: [
        {
          stage: "prepare_in_fermenter",
          entered_at: start,
          duration_seconds: null,
          entries: journal.map((entry) => ({
            entry,
            can_delete: false,
            form: { schema: [], data: {} },
          })),
        },
      ],
    });
  const connection = () =>
    Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: async (
        cb: (value: ReturnType<typeof snapshot>) => void,
        request: { type: string },
      ) => {
        if (request.type === "brewery/brews/subscribe") cb(snapshot());
        return async () => {};
      },
    });
  const callWS = vi.fn(async (request: Record<string, unknown>) => {
    if (request.type === "brewery/batches/get") {
      const gate = batchGate;
      batchGate = undefined;
      await gate?.promise;
      const other = request.batch_id === "batch-2";
      return {
        batch: {
          id: request.batch_id,
          brew: {
            started_at: start,
            recipe: soda ? { ...recipe, beerjson: { ...recipe.beerjson, type: "soda" } } : recipe,
            journal: other ? [{ ...a, name: "Other tank" }] : journal,
          },
        },
        diagnostics: [
          {
            code: "bjcp",
            severity: "warning",
            ranges: [{ metric: "ibu", min: 40, max: 60, value: 31, unit: "IBUs" }],
          },
        ],
        revision,
        completed_brew: true,
        effective_hop_ibu: forecast,
        effective_hop_range: { lower_ibu: 22, upper_ibu: 30, coverage: "3/3" },
      };
    }
    if (request.type === "brewery/brews/report") return brewReport(1, { stage: "completed" });
    if (request.type === "brewery/brews/get") return snapshot();
    if (request.type === "fermentation/batches") {
      const gate = lookupGate;
      lookupGate = undefined;
      return gate?.promise ?? lookup;
    }
    if (request.type === "brewery/recipes/list" || request.type === "brewery/batches/list")
      return [];
    throw new Error(String(request.type));
  });
  const socket = connection();
  const client = shallowRef<HomeAssistant>({
    language: "en",
    user: { id: "brewer", is_admin: true },
    states: initialStates,
    connection: socket as HomeAssistant["connection"],
    callWS: callWS as HomeAssistant["callWS"],
  });
  const navigation = createCardNavigation();
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(() => h(Card, { hass: client.value, navigation, back: navigation.back }));
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  const metrics = () => root.querySelector(".batch-metrics");
  const values = () =>
    [...(metrics()?.querySelectorAll(".metric-value:not(.reserved)") ?? [])].map((node) =>
      node.textContent?.trim().replace(/\s+/g, " "),
    );
  const readings = () =>
    [...(metrics()?.querySelectorAll(".density .metric-secondary > :not(.reserved)") ?? [])].map(
      (node) => node.textContent?.trim(),
    );
  const toggle = () =>
    metrics()?.querySelector<
      HTMLElement & {
        buttons: { label: string; value: string }[];
      }
    >("ha-button-toggle-group");
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  return {
    root,
    openBatch: () => navigation.push({ name: "planning", recipeId: "stout", batchId: "batch-1" }),
    openOther: () => navigation.push({ name: "planning", recipeId: "stout", batchId: "batch-2" }),
    async openReport() {
      const button = () =>
        [...root.querySelectorAll<HTMLElement>("ha-button")].find(
          (control) => control.textContent?.trim() === "Brew report",
        );
      await waitForUi(() => expect(button()).toBeTruthy());
      button()!.click();
    },
    disconnect() {
      socket.connected = false;
      socket.dispatchEvent(new Event("disconnected"));
    },
    callWS,
    metrics,
    values,
    readings,
    toggle,
    settle,
    count: () => callWS.mock.calls.filter(([r]) => r.type === "fermentation/batches").length,
    async pick(label: string) {
      await waitForUi(() =>
        expect(toggle()?.buttons.filter((button) => button.label === label)).toHaveLength(1),
      );
      const button = toggle()!.buttons.find((item) => item.label === label)!;
      toggle()!.dispatchEvent(
        new CustomEvent("value-changed", { detail: { value: button.value } }),
      );
      await nextTick();
      expect(toggle()?.getAttribute("active")).toBe(button.value);
      return button.value;
    },
    async tab(name: string) {
      const control = () => root.querySelector<HTMLElement>(`#batch-tab-${name}`);
      await waitForUi(() => expect(control()).toBeTruthy());
      control()!.click();
      await waitForUi(() => expect(control()?.getAttribute("aria-selected")).toBe("true"));
    },
    async back() {
      root.querySelector<HTMLElement>(".navigation ha-button")!.click();
      await settle();
    },
    language(language: string) {
      client.value = { ...client.value, language };
    },
    states(states: HomeAssistant["states"]) {
      client.value = { ...client.value, states: { ...initialStates, ...states } };
    },
    viewer() {
      client.value = { ...client.value, user: { id: "viewer", is_admin: false } };
    },
    replaceConnection() {
      client.value = { ...client.value, connection: connection() as HomeAssistant["connection"] };
    },
    ready() {
      const socket = client.value.connection!;
      socket.connected = true;
      (socket as unknown as EventTarget).dispatchEvent(new Event("ready"));
    },
    setLookup(batches: Lookup["batches"]) {
      lookup = { batches };
    },
    holdLookup() {
      lookupGate = Promise.withResolvers<Lookup>();
      return lookupGate;
    },
    holdBatch() {
      batchGate = Promise.withResolvers<void>();
      return batchGate;
    },
    project(change: { journal?: typeof journal; forecast?: number; soda?: boolean }) {
      if (change.journal) journal = change.journal;
      forecast = change.forecast;
      soda = change.soda ?? false;
      revision++;
    },
    noWrites() {
      expect(
        callWS.mock.calls
          .map(([r]) => r.type)
          .filter(
            (type) =>
              ![
                "brewery/recipes/list",
                "brewery/batches/list",
                "brewery/batches/get",
                "brewery/brews/report",
                "brewery/brews/get",
                "fermentation/batches",
              ].includes(String(type)),
          ),
      ).toEqual([]);
    },
  };
}

it("keeps Overview readings scoped across live roles, navigation, denial and replacement", async () => {
  const view = setup();
  await view.openBatch();
  await waitForUi(() => expect(view.readings()).toEqual(["1.060 SG", "1.037 SG"]));
  expect(await view.pick("Tank (2)")).toBe("portion:a");
  expect(await view.pick("Tank (3)")).toBe("portion:b");
  expect(view.readings()).toEqual(["1.075 SG", "1.041 SG"]);
  expect(await view.pick("Tank (1)")).toBe("portion:c");
  expect(view.readings()).toEqual(["1.083 SG", "1.024 SG"]);
  expect(await view.pick("Recipe (5)")).toBe("portion:recipe-alike");
  expect(view.values().slice(0, 3)).toEqual(["—", "—", "—"]);
  view.language("ru");
  expect(await view.pick("Рецепт (7)")).toBe("portion:ru-alike");
  expect(await view.pick("Рецепт (6)")).toBe("portion:ru-suffix");
  view.language("en");
  await view.pick("Tank (3)");

  view.states({ "sensor.b_end": reading(start) });
  await waitForUi(() => {
    expect(view.readings()).toEqual(["1.075 SG", "1.010 SG"]);
    expect(view.values()[2]).toBe("6.7 %");
  });
  view.states({ "sensor.b_final_abv": reading("unknown", "%"), "sensor.b_end": reading(start) });
  await waitForUi(() => expect(view.values()[2]).toBe("—"));
  view.states({ "sensor.b_abv": reading("0", "%"), "sensor.b_sg": reading("unavailable") });
  await waitForUi(() => expect(view.values().slice(1, 3)).toEqual(["—", "0 %"]));
  view.states({ "sensor.b_start": reading("unknown") });
  await waitForUi(() => expect(view.values().slice(1, 3)).toEqual(["—", "—"]));
  view.states({});
  await waitForUi(() => expect(view.readings()).toEqual(["1.075 SG", "1.041 SG"]));
  expect(view.count()).toBe(1);

  await view.tab("fermentation");
  await waitForUi(() =>
    expect(view.root.querySelector(".fermentation-row")?.textContent).toContain("4.1"),
  );
  await view.tab("technology");
  await view.openReport();
  await waitForUi(() =>
    expect(view.root.querySelector(".report .fermentation-row")?.textContent).toContain("4.1"),
  );
  const batchReads = () =>
    view.callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/get").length;
  const beforeBack = batchReads();
  const returning = view.holdBatch();
  await view.back();
  await waitForUi(() => expect(batchReads()).toBe(beforeBack + 1));
  expect(view.metrics()).toBeNull();
  expect(view.count()).toBe(1);
  returning.resolve();
  await view.tab("overview");
  await waitForUi(() => {
    expect(view.readings()).toEqual(["1.060 SG", "1.037 SG"]);
    expect(view.values()[2]).toBe("4.1 %");
  });
  expect(view.count()).toBe(1);
  await view.pick("Tank (3)");

  await view.tab("technology");
  view.disconnect();
  view.project({ journal: [c, b, a] });
  view.ready();
  await view.settle();
  expect(view.count()).toBe(1);
  const old = view.holdLookup();
  await view.tab("overview");
  await waitForUi(() => expect(view.count()).toBe(2));
  expect(view.toggle()?.getAttribute("active")).toBe("portion:b");

  await view.back();
  view.setLookup([observation("a", "other")]);
  await view.openOther();
  await waitForUi(() => expect(view.readings()).toEqual(["1.095 SG", "1.054 SG"]));
  expect(view.count()).toBe(3);
  old.resolve({ batches: [observation("a")] });
  await view.settle();
  expect(view.readings()).toEqual(["1.095 SG", "1.054 SG"]);

  const previousActor = view.holdLookup();
  view.ready();
  await waitForUi(() => expect(view.count()).toBe(4));
  view.setLookup([observation("a", "viewer")]);
  view.viewer();
  await waitForUi(() => expect(view.readings()).toEqual(["1.045 SG", "1.020 SG"]));
  expect(view.count()).toBe(5);
  previousActor.resolve({ batches: [observation("a", "other")] });
  await view.settle();
  expect(view.readings()).toEqual(["1.045 SG", "1.020 SG"]);

  const previousConnection = view.holdLookup();
  view.ready();
  await waitForUi(() => expect(view.count()).toBe(6));
  view.setLookup([observation("a", "other")]);
  view.replaceConnection();
  await waitForUi(() => expect(view.values()[2]).toBe("7.4 %"));
  expect(view.count()).toBe(7);
  previousConnection.resolve({ batches: [observation("a", "viewer")] });
  await view.settle();
  expect(view.values()[2]).toBe("7.4 %");

  const olderRefresh = view.holdLookup();
  view.ready();
  await waitForUi(() => expect(view.count()).toBe(8));
  const denied = view.holdLookup();
  view.ready();
  await waitForUi(() => expect(view.count()).toBe(9));
  denied.reject({ code: "unauthorized" });
  await waitForUi(() => expect(view.values().slice(0, 3)).toEqual(["—", "—", "—"]));
  olderRefresh.resolve({ batches: [observation("a", "other")] });
  await view.settle();
  expect(view.values().slice(0, 3)).toEqual(["—", "—", "—"]);
  view.setLookup([observation("a", "viewer")]);
  view.ready();
  await waitForUi(() => expect(view.values()[2]).toBe("2.9 %"));
  view.setLookup([{ ...observation("a", "viewer"), roles: { og: "sensor.viewer_og" } }]);
  view.ready();
  await waitForUi(() => expect(view.readings()).toEqual(["1.045 SG", ""]));
  expect(view.values()[2]).toBe("—");
  view.setLookup([]);
  view.ready();
  await waitForUi(() => expect(view.values().slice(0, 3)).toEqual(["—", "—", "—"]));
  expect(view.count()).toBe(12);
  view.noWrites();
}, 20000);

it("discards the report lookup when the returning batch confirms empty or changed anchors", async () => {
  const view = setup();
  view.project({ journal: [a] });
  await view.openBatch();
  await waitForUi(() => {
    expect(view.readings()).toEqual(["1.060 SG", "1.037 SG"]);
    expect(view.values()[2]).toBe("4.1 %");
  });
  expect(view.count()).toBe(1);

  await view.tab("fermentation");
  await waitForUi(() =>
    expect(view.root.querySelector(".fermentation-row")?.textContent).toContain("4.1"),
  );
  const old = view.holdLookup();
  view.ready();
  await waitForUi(() => expect(view.count()).toBe(2));
  await view.tab("technology");
  await view.openReport();
  await waitForUi(() =>
    expect(view.root.querySelector(".report .fermentation-row")?.textContent).toContain("4.1"),
  );

  const batchReads = () =>
    view.callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/get").length;
  const beforeBack = batchReads();
  const empty = view.holdBatch();
  await view.back();
  await waitForUi(() => expect(batchReads()).toBe(beforeBack + 1));
  expect(view.metrics()).toBeNull();
  expect(view.count()).toBe(2);
  view.project({ journal: [] });
  empty.resolve();
  await view.tab("overview");
  await waitForUi(() => expect(view.values().slice(0, 3)).toEqual(["—", "—", "—"]));
  expect(view.toggle()).toBeNull();
  old.resolve({ batches: [observation("a")] });
  await view.settle();
  expect(view.values().slice(0, 3)).toEqual(["—", "—", "—"]);
  expect(view.toggle()).toBeNull();
  const beforeEmptyRefresh = batchReads();
  view.ready();
  await waitForUi(() => expect(batchReads()).toBe(beforeEmptyRefresh + 1));
  await view.settle();
  expect(view.count()).toBe(2);
  await view.tab("fermentation");
  await view.settle();
  expect(view.root.querySelectorAll(".fermentation-row")).toHaveLength(0);
  expect(view.count()).toBe(2);

  const rebound = view.holdLookup();
  view.project({ journal: [{ ...a, fermentation_batch_id: "other" }] });
  view.ready();
  await waitForUi(() => expect(view.count()).toBe(3));
  await view.tab("overview");
  expect(view.toggle()?.getAttribute("active")).toBe("portion:a");
  expect(view.values().slice(0, 3)).toEqual(["—", "—", "—"]);
  rebound.resolve({ batches: [observation("other")] });
  await waitForUi(() => {
    expect(view.readings()).toEqual(["1.095 SG", "1.054 SG"]);
    expect(view.values()[2]).toBe("7.4 %");
  });
  expect(view.count()).toBe(3);
  view.noWrites();
}, 20000);

it("uses the applicable IBU projection across zero, staleness and replacement", async () => {
  const view = setup();
  view.project({ journal: [] });
  await view.openBatch();
  const ibu = () => view.values()[3];
  const source = () =>
    view
      .metrics()
      ?.querySelector(".other .metric-secondary > :not(.reserved)")
      ?.textContent?.trim();
  const bjcp = () => view.root.querySelector(".recipe-diagnostics")?.textContent;
  await waitForUi(() => expect(ibu()).toBe("31 IBU"));
  expect(view.toggle()).toBeNull();
  expect(view.values()[4]).toBe("—");
  await waitForUi(() => expect(bjcp()).toContain("31 IBU"));
  const diagnostic = bjcp();
  view.project({ forecast: 0 });
  view.ready();
  await waitForUi(() => expect(ibu()).toBe("0 IBU"));
  expect(source()).toBe("Accepted forecast");
  view.project({ journal: [a], forecast: 26.4 });
  view.ready();
  await waitForUi(() => expect(ibu()).toBe("26.4 IBU"));
  await view.pick("Recipe");
  expect(ibu()).toBe("31 IBU");
  await view.pick("Tank");
  expect(ibu()).toBe("26.4 IBU");
  view.project({ journal: [b, a], forecast: 26.4 });
  view.ready();
  await waitForUi(() => expect(view.toggle()?.buttons).toHaveLength(3));
  expect(view.toggle()?.getAttribute("active")).toBe("portion:a");
  const reload = view.holdBatch();
  view.project({ journal: [b], forecast: 29.8 });
  view.ready();
  await waitForUi(() => expect(ibu()).toBe("31 IBU"));
  expect(source()).toBe("Recipe");
  reload.resolve();
  await waitForUi(() => expect(view.toggle()?.getAttribute("active")).toBe("recipe"));
  await view.pick("Tank");
  expect(ibu()).toBe("29.8 IBU");
  expect(source()).toBe("Accepted forecast");
  expect(bjcp()).toBe(diagnostic);
  expect(view.root.querySelector("#batch-panel-overview .range-result")).toBeNull();
  view.project({ soda: true });
  view.ready();
  await waitForUi(() => expect(view.metrics()).toBeNull());
  view.noWrites();
}, 20000);
