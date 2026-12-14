// @vitest-environment happy-dom
import type { ApexOptions } from "apexcharts";
import { afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import Card from "./brewery-card.vue";
import { createCardNavigation } from "./card-navigation";
import { createQuantityFormatter } from "./quantity-format";
import {
  chemistryEvents,
  chemistryLine,
  chemistryObservations,
} from "./screens/report/report-chemistry";
import { pairedCoordinates } from "./screens/report/report-metrology";
import { boilTimeline, coolingPoints } from "./screens/report/report-timeline";
import type { BrewReport } from "./screens/use-brew-report";
import type { HomeAssistant } from "./websocket/home-assistant";
import type { BrewState } from "./websocket/models.jsonschema";

vi.mock("./quantity-format", { spy: true });
vi.mock("./screens/report/report-timeline", { spy: true });
vi.mock("./screens/report/report-chemistry", { spy: true });
vi.mock("./screens/report/report-metrology", { spy: true });

const chart = vi.hoisted(() => ({
  options: vi.fn<(options: ApexOptions) => void>(),
  render: vi.fn<(options: ApexOptions) => void>(),
  update: vi.fn(),
  destroy: vi.fn(),
}));
vi.mock("apexcharts/features/annotations", () => ({}));
vi.mock("apexcharts/line", () => ({
  default: class {
    constructor(
      _host: HTMLElement,
      readonly options: ApexOptions,
    ) {
      chart.options(options);
    }
    render() {
      chart.render(this.options);
    }
    updateOptions = chart.update;
    destroy = chart.destroy;
  },
}));

const selectorUpdates = vi.fn();
beforeAll(() => {
  customElements.define(
    "ha-expansion-panel",
    class extends HTMLElement {
      secondary = "";
    },
  );
  customElements.define(
    "ha-selector",
    class extends HTMLElement {
      set hass(value: HomeAssistant) {
        selectorUpdates(value);
      }
    },
  );
  for (const tag of [
    "ha-dialog",
    "ha-dialog-footer",
    "ha-dropdown",
    "ha-dropdown-item",
    "ha-selector-select",
    "ha-icon-button",
    "ha-button",
  ]) {
    customElements.define(tag, class extends HTMLElement {});
  }
});
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

const start = "2026-12-14T10:00:00Z";
const mashStart = "2026-12-14T08:30:00Z";
const boilStart = "2026-12-14T09:00:00Z";
const observed = "2026-12-14T10:01:30Z";
const cooling = [
  { occurred_at: start, temperature_c: 95 },
  { occurred_at: "2026-12-14T10:01:00Z", temperature_c: 42.5 },
];
const densityForm = {
  schema: [
    {
      name: "occurred_at",
      label_key: "brew.journal.fields.occurred_at",
      required: true,
      selector: { datetime: {} },
    },
    {
      name: "instrument",
      label_key: "brew.journal.fields.instrument",
      required: true,
      selector: {
        select: {
          options: [
            { value: "optical", label_key: "instruments.optical.title", label: "Refractometer" },
          ],
        },
      },
    },
    {
      name: "value",
      label_key: "brew.journal.fields.value",
      required: true,
      selector: { number: { mode: "box", step: "any", unit_of_measurement: "brix" } },
    },
  ],
  data: { occurred_at: "2026-12-14T10:01:00", instrument: "optical", value: 12.5 },
} satisfies BrewState["journal"][number]["entries"][number]["form"];

function coolingState(): BrewState {
  return {
    batch_id: "batch-1",
    revision: 1,
    stage: "cooling",
    stage_started_at: start,
    started_at: start,
    observed_at: observed,
    time_zone: "UTC",
    sparge: null,
    transferred_l: null,
    residual_l: null,
    commands: [],
    cooling,
    journal: [
      {
        stage: "cooling",
        entered_at: start,
        duration_seconds: 90,
        entries: [
          {
            entry: {
              id: "density-1",
              type: "measurement",
              metric: "density",
              stage: "cooling",
              occurred_at: cooling[1]!.occurred_at,
              instrument: "optical",
              temperature: { value: 20, unit: "C" },
              value: { value: 12.5, unit: "brix" },
            },
            form: densityForm,
            can_delete: true,
          },
        ],
      },
    ],
  };
}

const phReading = {
  id: "ph-1",
  type: "measurement",
  stage: "mashing",
  metric: "ph",
  value: { value: 5.3, unit: "pH" },
  occurred_at: "2026-12-14T08:30:10Z",
} as const;
const boiled: BrewReport["boil_conditions"] = [
  {
    id: "boil-1",
    type: "boil_conditions",
    stage: "boil",
    occurred_at: boilStart,
    power_w: 2500,
    lid_open: true,
  },
  {
    id: "boil-2",
    type: "boil_conditions",
    stage: "boil",
    occurred_at: "2026-12-14T09:30:00Z",
    power_w: 1800,
    lid_open: false,
  },
];
const pairedAt = cooling[1]!.occurred_at;
type JournalRow = BrewState["journal"][number]["entries"][number];
function fact(entry: JournalRow["entry"]): JournalRow {
  return { entry, form: { schema: [], data: {} }, can_delete: true };
}

function fullReportState(): BrewState {
  const snapshot = coolingState();
  const coolingStage = snapshot.journal[0]!;
  coolingStage.entries.unshift(
    fact({
      id: "hydro-1",
      stage: "cooling",
      type: "measurement",
      metric: "density",
      instrument: "hydrometer",
      occurred_at: pairedAt,
      value: { value: 1.05, unit: "sg" },
      temperature: { value: 20, unit: "C" },
    }),
  );
  const optical = coolingStage.entries[1]!.entry;
  if (optical.type === "measurement" && optical.metric === "density")
    optical.paired_with = "hydro-1";
  return {
    ...snapshot,
    started_at: mashStart,
    journal: [
      {
        stage: "mashing",
        entered_at: mashStart,
        duration_seconds: 1800,
        entries: [fact(phReading)],
      },
      {
        stage: "boil",
        entered_at: boilStart,
        duration_seconds: 3600,
        entries: boiled.map(fact),
      },
      coolingStage,
    ],
  };
}

function mashState(): BrewState {
  return {
    ...coolingState(),
    stage: "mashing",
    stage_started_at: mashStart,
    started_at: mashStart,
    observed_at: "2026-12-14T08:30:30Z",
    cooling: [],
    mash_ph_target: { lower: 5.2, upper: 5.6 },
    journal: [
      {
        stage: "mashing",
        entered_at: mashStart,
        duration_seconds: 30,
        entries: [fact(phReading)],
      },
    ],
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
            densityForm.schema[1]!,
            {
              name: "ph",
              label_key: "brew.measurements.ph.title",
              required: true,
              selector: { number: { mode: "box", min: 0, max: 14, step: "any" } },
            },
          ],
          data: { instrument: "optical", ph: 5.3 },
        },
      },
    ],
  };
}

function fullReport(): BrewReport {
  const unknown = {
    density: null,
    mass_kg: null,
    potential_kg: null,
    efficiency_pct: null,
    extract_kg_per_kg: null,
  };
  return {
    batch_id: "batch-1",
    revision: 1,
    observed_at: observed,
    stage: "cooling",
    start_before_heating: false,
    elapsed_seconds: 5490,
    stages: [
      ...[
        { stage: "mashing", entered_at: mashStart, elapsed_seconds: 1800 },
        { stage: "boil", entered_at: boilStart, elapsed_seconds: 3600 },
      ].map((stage) => ({ ...stage, finished: true, planned_seconds: null, delta_seconds: null })),
      {
        stage: "cooling",
        entered_at: start,
        elapsed_seconds: 90,
        finished: false,
        planned_seconds: null,
        delta_seconds: null,
      },
    ],
    chiller_type: null,
    cooling_target_c: null,
    use_prechiller: null,
    cooling_c_per_minute: null,
    cooling,
    ph: [{ stage: "mashing", occurred_at: phReading.occurred_at, ph: phReading.value.value }],
    density: [{ stage: "cooling", occurred_at: pairedAt, density: { plato: 12.4, sg: 1.05 } }],
    additions: [],
    boil_conditions: boiled,
    wcf: [
      {
        hydrometer: "hydrometer",
        refractometer: "optical",
        applied_wcf: 1.04,
        average: 1.05,
        delta: 0.01,
        minimum: 1.05,
        maximum: 1.05,
        count: 1,
        samples: [
          {
            hydrometer_entry_id: "hydro-1",
            refractometer_entry_id: "density-1",
            hydrometer_plato: 12.4,
            refractometer_brix_before_wcf: 13.02,
            wcf: 1.05,
            sg_difference: 0.0005,
          },
        ],
      },
    ],
    conclusion_issues: [],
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
  };
}

function mountBrew(initial = coolingState()) {
  let snapshot = initial;
  const subscribers: ((value: BrewState) => void)[] = [];
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: vi.fn(async (receive: (value: BrewState) => void) => {
      subscribers.push(receive);
      receive(snapshot);
      return async () => {};
    }),
  });
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    if (type === "brewery/brews/report") return { ...fullReport(), revision: snapshot.revision };
    if (type === "brewery/batches/get") {
      return {
        batch: { id: snapshot.batch_id, brew: { recipe: { beerjson: { name: "Stout" } } } },
      };
    }
    throw new Error(`Unexpected request ${type}`);
  });
  const latest = shallowRef<HomeAssistant>({
    callWS: callWS as HomeAssistant["callWS"],
    connection: connection as HomeAssistant["connection"],
    language: "en",
    user: { is_admin: true },
    locale: { number_format: "language", time_format: "24" },
    themes: { darkMode: false },
  });
  const navigation = createCardNavigation();
  navigation.push({ name: "brew", batchId: snapshot.batch_id });
  const root = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(Card, { hass: latest.value, navigation, back: navigation.back }));
  const updates: Record<string, number> = {};
  app.mixin({
    updated() {
      const component = this.$.type;
      const name = "__name" in component && component.__name;
      if (typeof name === "string") updates[name] = (updates[name] ?? 0) + 1;
    },
  });
  app.mount(root);
  onTestFinished(() => app.unmount());
  return {
    root,
    latest,
    connection,
    subscribers,
    callWS,
    updates,
    publish(next: BrewState) {
      snapshot = next;
      subscribers.at(-1)!(next);
    },
    async click(label: string) {
      const element = [...root.querySelectorAll<HTMLElement>("button, ha-button")].find(
        (button) => button.textContent?.trim() === label,
      );
      expect(element, label).toBeDefined();
      element!.click();
      await settle();
    },
  };
}

async function settle() {
  await nextTick();
  await vi.dynamicImportSettled();
  await nextTick();
}

const baseline = process.env.BREW_REACTIVITY_BASELINE === "1";

it("keeps background HA updates and clock ticks local through the brew, journal and report", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  const view = mountBrew();
  await vi.waitFor(() => expect(view.root.querySelector("figure")).toBeTruthy());
  await settle();
  expect(chart.render).toHaveBeenCalled();

  const totals = () => ({
    requests: view.callWS.mock.calls.length,
    subscriptions: view.connection.subscribeMessage.mock.calls.length,
    formatters: vi.mocked(createQuantityFormatter).mock.calls.length,
    chemistryObservations: vi.mocked(chemistryObservations).mock.calls.length,
    chemistryEvents: vi.mocked(chemistryEvents).mock.calls.length,
    chemistryLines: vi.mocked(chemistryLine).mock.calls.length,
    boilProjections: vi.mocked(boilTimeline).mock.calls.length,
    pairedProjections: vi.mocked(pairedCoordinates).mock.calls.length,
    coolingProjections: vi.mocked(coolingPoints).mock.calls.length,
    chartRenders: chart.render.mock.calls.length,
    chartUpdates: chart.update.mock.calls.length,
    chartDestroys: chart.destroy.mock.calls.length,
    selectors: selectorUpdates.mock.calls.length,
    controls: view.updates["brew-controls"] ?? 0,
    cooling: view.updates["brew-cooling"] ?? 0,
    journal: view.updates["brew-journal"] ?? 0,
    chemistry: view.updates["report-chemistry"] ?? 0,
    boil: view.updates["report-boil"] ?? 0,
    metrology: view.updates["report-metrology"] ?? 0,
    chartComponents: view.updates["report-chart"] ?? 0,
    journalFacts: view.updates["brew-journal-fact"] ?? 0,
    report: view.updates["brew-report-screen"] ?? 0,
    forms: view.updates["brewery-form"] ?? 0,
  });
  async function measure(label: string, operation: () => Promise<void>, selectors = 0) {
    const before = totals();
    await operation();
    const after = totals();
    const delta = Object.fromEntries(
      Object.entries(before).map(([name, count]) => [
        name,
        after[name as keyof typeof after] - count,
      ]),
    );
    console.info(label, JSON.stringify(delta));
    if (!baseline) {
      for (const [name, count] of Object.entries(delta)) {
        const expected = name === "selectors" || name === "forms" ? selectors : 0;
        expect(count, `${label}: ${name}`).toBe(expected);
      }
    }
  }
  async function hassBurst() {
    for (let index = 0; index < 100; index++) {
      const hass = view.latest.value;
      view.latest.value = {
        ...hass,
        locale: { ...hass.locale! },
        user: { ...hass.user! },
        themes: { ...hass.themes! },
        states: { "sensor.unrelated": { state: String(index) } },
      };
      await settle();
    }
  }
  async function ticks() {
    for (let index = 0; index < 60; index++) {
      await vi.advanceTimersByTimeAsync(1000);
      await settle();
    }
  }

  const timer = () => view.root.querySelector(".stage time")?.textContent?.trim();
  expect(timer()).toBe("0:01");
  await measure("brew: 100 hass", hassBurst);
  await measure("brew: 60 ticks", ticks);
  expect(timer()).toBe("0:02");
  expect(view.root.textContent).toContain("Last reading: 90");

  await view.click("Brew log");
  const panel = view.root.querySelector("ha-expansion-panel")!;
  expect(panel.secondary).toBe("1 min 30 sec");
  view.root.querySelector<HTMLElement>(".entry-content ha-icon-button")!.click();
  await settle();
  const input = view.root.querySelector<HTMLInputElement>('input[id$="-value"]')!;
  input.focus();
  input.value = "13.25";
  input.dispatchEvent(new Event("input"));
  const editor = view.root.querySelector<HTMLElement>(".editor")!;
  editor.scrollTop = 42;
  await settle();
  await measure("journal: 100 hass", hassBurst, 100);
  expect(selectorUpdates).toHaveBeenLastCalledWith(view.latest.value);
  await measure("journal: 60 ticks", ticks);
  expect(panel.secondary).toBe("2 min 30 sec");
  expect(view.root.querySelector('input[id$="-value"]')).toBe(input);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("13.25");
  expect(editor.scrollTop).toBe(42);

  await view.click("Cancel");
  await view.click("‹ Back");
  view.publish({ ...mashState(), revision: 2 });
  await settle();
  await view.click("Measure sample");
  const phInput = view.root.querySelector<HTMLInputElement>('input[id$="-ph"]')!;
  phInput.focus();
  phInput.value = "5.42";
  phInput.dispatchEvent(new Event("input"));
  await settle();
  expect(view.root.textContent).toContain("20 sec ago");
  await measure("mash draft: 60 ticks", ticks);
  expect(view.root.textContent).toContain("1 min 20 sec ago");
  expect(document.activeElement).toBe(phInput);
  expect(phInput.value).toBe("5.42");
  await measure("mash draft: 100 hass", hassBurst, 100);
  expect(selectorUpdates).toHaveBeenLastCalledWith(view.latest.value);
  const submit = view.root.querySelector<HTMLButtonElement>(".brew-controls button[type=submit]")!;
  expect(submit.disabled).toBe(false);
  view.latest.value = { ...view.latest.value, user: { is_admin: false } };
  await settle();
  if (!baseline) expect(submit.disabled).toBe(true);
  view.latest.value = { ...view.latest.value, user: { is_admin: true } };
  await settle();
  expect(submit.disabled).toBe(false);
  expect(view.root.querySelector('input[id$="-ph"]')).toBe(phInput);
  expect(document.activeElement).toBe(phInput);
  expect(phInput.value).toBe("5.42");
  await view.click("Cancel");

  const beforeReport = totals();
  view.publish({ ...fullReportState(), revision: 3 });
  await settle();
  // Count report mounts separately from the active cooling chart.
  const beforeReportRenders = chart.render.mock.calls.length;
  await view.click("Brew report");
  const rendered = () =>
    chart.render.mock.calls
      .slice(beforeReportRenders)
      .map(
        ([options]) =>
          (options.series as { name?: string; data: unknown[] }[]).find(
            ({ data, name }) => name && data.length,
          )?.name,
      );
  await vi.waitFor(() => expect(rendered()).toHaveLength(5));
  expect(rendered()).toEqual(
    expect.arrayContaining([
      "pH",
      "Gravity",
      "Declared heating power",
      "Instrument agreement",
      "Temperature",
    ]),
  );
  const ready = totals();
  expect(ready.chemistryObservations - beforeReport.chemistryObservations).toBe(2);
  expect(ready.chemistryEvents - beforeReport.chemistryEvents).toBe(2);
  expect(ready.chemistryLines - beforeReport.chemistryLines).toBe(2);
  expect(ready.boilProjections - beforeReport.boilProjections).toBe(1);
  expect(ready.pairedProjections - beforeReport.pairedProjections).toBe(1);
  expect(ready.coolingProjections - beforeReport.coolingProjections).toBeGreaterThan(0);
  await measure("report: 100 hass", hassBurst);

  const requestCount = view.callWS.mock.calls.length;
  const densityUpdates = chart.update.mock.calls.length;
  view.latest.value = { ...view.latest.value, themes: { darkMode: true } };
  await settle();
  expect(chart.options.mock.lastCall?.[0].theme?.mode).toBe("dark");
  expect(chart.update.mock.calls.length).toBeGreaterThan(densityUpdates);
  view.latest.value = {
    ...view.latest.value,
    locale: { number_format: "decimal_comma", time_format: "12" },
  };
  await settle();
  expect(view.root.querySelector(".report")?.textContent).toContain("42,5");
  expect(view.root.querySelector(".report header time")?.textContent).toContain("AM");
  view.latest.value = { ...view.latest.value, language: "ru" };
  await settle();
  await vi.waitFor(() => expect(view.root.querySelector("h2")?.textContent).toBe("Отчёт о варке"));
  expect(view.callWS.mock.calls).toHaveLength(requestCount);
});

it.skipIf(baseline)(
  "keeps a journal draft through fresh observations, rights changes and reconnect",
  async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const view = mountBrew();
    await vi.waitFor(() => expect(view.root.querySelector("figure")).toBeTruthy());
    await view.click("Brew log");
    const panel = view.root.querySelector("ha-expansion-panel")!;
    view.root.querySelector<HTMLElement>(".entry-content ha-icon-button")!.click();
    await settle();
    const field = view.root.querySelector<HTMLInputElement>('input[id$="-value"]')!;
    field.value = "13.25";
    field.dispatchEvent(new Event("input"));
    const save = () =>
      [...view.root.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.trim() === "Save entry",
      )!;
    await nextTick();
    expect(save().disabled).toBe(false);

    await vi.advanceTimersByTimeAsync(5000);
    expect(panel.secondary).toBe("1 min 35 sec");
    view.publish(coolingState());
    await nextTick();
    expect(panel.secondary).toBe("1 min 35 sec");

    function observation(at: string, duration: number, revision = 1) {
      const next = coolingState();
      next.revision = revision;
      next.observed_at = at;
      next.journal[0]!.duration_seconds = duration;
      return next;
    }
    const fresh = observation("2026-12-14T10:01:40.000500Z", 100);
    view.publish(fresh);
    await nextTick();
    expect(panel.secondary).toBe("1 min 40 sec");
    expect(save().disabled).toBe(false);
    view.publish(observation("2026-12-14T10:01:40.000400Z", 99));
    await nextTick();
    expect(panel.secondary).toBe("1 min 40 sec");

    view.latest.value = { ...view.latest.value, user: { is_admin: false } };
    await nextTick();
    expect(save().disabled).toBe(true);
    view.latest.value = { ...view.latest.value, user: { is_admin: true } };
    await nextTick();
    expect(save().disabled).toBe(false);

    const oldSubscription = view.subscribers.at(-1)!;
    view.connection.dispatchEvent(new Event("disconnected"));
    await nextTick();
    expect(save().disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(panel.secondary).toBe("1 min 40 sec");

    view.publish(observation("2026-12-14T10:01:50Z", 110));
    view.connection.dispatchEvent(new Event("ready"));
    await nextTick();
    expect(panel.secondary).toBe("1 min 50 sec");
    expect(save().disabled).toBe(false);
    oldSubscription(observation("2026-12-14T10:03:00Z", 180, 3));
    await vi.advanceTimersByTimeAsync(1000);
    expect(panel.secondary).toBe("1 min 51 sec");
    expect(save().disabled).toBe(false);

    view.publish(observation("2026-12-14T10:01:52Z", 112, 2));
    await nextTick();
    expect(save().disabled).toBe(true);
    expect(field.value).toBe("13.25");
    expect(view.root.querySelector('input[id$="-value"]')).toBe(field);
  },
);

it.skipIf(baseline).each(["transfer", "completed"])(
  "restores the recorded journal duration on entry into %s",
  async (nextStage) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const initial = coolingState();
    initial.journal[0]!.duration_seconds = 10;
    const view = mountBrew(initial);
    await vi.waitFor(() => expect(view.root.querySelector(".stage")).toBeTruthy());
    await view.click("Brew log");
    const panel = view.root.querySelector("ha-expansion-panel")!;
    expect(panel.secondary).toBe("10 sec");
    const journalUpdates = view.updates["brew-journal"] ?? 0;
    const factUpdates = view.updates["brew-journal-fact"] ?? 0;
    await vi.advanceTimersByTimeAsync(2000);
    expect(panel.secondary).toBe("12 sec");
    expect(view.updates["brew-journal"] ?? 0).toBe(journalUpdates);
    expect(view.updates["brew-journal-fact"] ?? 0).toBe(factUpdates);

    view.publish({
      ...initial,
      stage: nextStage,
      stage_started_at: observed,
      revision: 2,
      journal: [
        initial.journal[0]!,
        {
          stage: nextStage,
          entered_at: observed,
          duration_seconds: nextStage === "completed" ? null : 0,
          entries: [],
        },
      ],
    });
    await settle();
    expect(view.root.querySelector("ha-expansion-panel")).toBe(panel);
    expect(panel.secondary).toBe("10 sec");
    const next = view.root.querySelectorAll("ha-expansion-panel")[1]!;
    if (nextStage === "completed") {
      expect(next.secondary).toBe("10:01");
      view.latest.value = { ...view.latest.value, language: "ru" };
      await settle();
      await vi.waitFor(() => expect(panel.secondary).toBe("10 с"));
      expect(next.secondary).toBe("10:01");
    } else {
      expect(next.secondary).toBe("0 sec");
      await vi.advanceTimersByTimeAsync(2000);
      expect(next.secondary).toBe("2 sec");
    }
    await vi.advanceTimersByTimeAsync(3000);
    expect(panel.secondary).toBe(nextStage === "completed" ? "10 с" : "10 sec");
  },
);
