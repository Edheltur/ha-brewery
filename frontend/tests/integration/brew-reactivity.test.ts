// @vitest-environment happy-dom
import { waitForUi } from "../wait-for-ui";
import type { ApexOptions } from "apexcharts";
import { afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import Card from "../../app/brewery-card.vue";
import { createCardNavigation } from "../../app/navigation/card-navigation";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import {
  chemistryEvents,
  chemistryLine,
  chemistryObservations,
} from "../../features/report/report-chemistry";
import { pairedCoordinates } from "../../features/report/report-metrology";
import { boilTimeline, coolingPoints } from "../../features/report/report-timeline";
import {
  mashStart,
  observed,
  densityForm,
  coolingState,
  phReading,
  fact,
  fullReportState,
  fullReport,
} from "../fixtures/brew-report";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type { BrewState } from "../../websocket/models.jsonschema";

vi.mock("../../shared/formatting/quantity-format", { spy: true });
vi.mock("../../features/report/report-timeline", { spy: true });
vi.mock("../../features/report/report-chemistry", { spy: true });
vi.mock("../../features/report/report-metrology", { spy: true });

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
  const callWS = vi.fn(async ({ type }: { type: string }): Promise<unknown> => {
    if (type === "brewery/brews/get") return snapshot;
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
      const element = [
        ...root.querySelectorAll<HTMLElement>("button, ha-button, ha-dropdown-item"),
      ].find((button) => button.textContent?.trim() === label);
      expect(element, label).toBeDefined();
      if (element!.localName === "ha-dropdown-item") {
        element!.closest("ha-dropdown")!.dispatchEvent(
          new CustomEvent("wa-select", {
            detail: { item: { value: element!.getAttribute("value") } },
          }),
        );
      } else element!.click();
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
  await waitForUi(() => expect(view.root.querySelector("figure")).toBeTruthy());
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
  expect(view.root.querySelector(".cooling-metrics .hint")?.textContent).toBe("90 s ago");

  await view.click("Open log");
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
  await view.click("Brew");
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
  const submit = view.root.querySelector<HTMLButtonElement>(".brew-controls form .confirm")!;
  expect(submit.disabled).toBe(false);
  view.latest.value = { ...view.latest.value, user: { is_admin: false } };
  await settle();
  expect(submit.disabled).toBe(false);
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
  await view.click("Open report");
  const rendered = () =>
    chart.render.mock.calls
      .slice(beforeReportRenders)
      .map(
        ([options]) =>
          (options.series as { name?: string; data: unknown[] }[]).find(
            ({ data, name }) => name && data.length,
          )?.name,
      );
  await waitForUi(() => expect(rendered()).toHaveLength(5));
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
  expect((chart.update.mock.lastCall?.[0] as ApexOptions | undefined)?.theme?.mode).toBe("dark");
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
  await waitForUi(() => expect(view.root.querySelector("h2")?.textContent).toBe("Отчёт о варке"));
  expect(view.callWS.mock.calls).toHaveLength(requestCount);
});

it.skipIf(baseline)(
  "keeps a journal draft through fresh observations, rights changes and reconnect",
  async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const view = mountBrew();
    await waitForUi(() => expect(view.root.querySelector("figure")).toBeTruthy());
    await view.click("Open log");
    const panel = view.root.querySelector("ha-expansion-panel")!;
    view.root.querySelector<HTMLElement>(".entry-content ha-icon-button")!.click();
    await settle();
    const field = view.root.querySelector<HTMLInputElement>('input[id$="-value"]')!;
    field.value = "13.25";
    field.dispatchEvent(new Event("input"));
    const save = () =>
      [...view.root.querySelectorAll<HTMLButtonElement>("button, ha-button")].find(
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
    expect(save().disabled).toBe(false);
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

it.skipIf(baseline).each([
  { historical: false, field: "ph", raw: "5,42317", value: 5.42317, type: "execute" },
  { historical: true, field: "value", raw: "13,25471", value: 13.25471, type: "correct_entry" },
])("saves $type once after reconnect with its decimal draft intact", async (scenario) => {
  const { historical, field, raw, value, type } = scenario;
  const initial = historical ? coolingState() : mashState();
  const view = mountBrew(initial);
  const command = `brewery/brews/${type}`;
  const writes = () =>
    view.callWS.mock.calls
      .map(([request]) => request)
      .filter((request) => request.type === command);
  const findInput = () => view.root.querySelector<HTMLInputElement>(`form input[id$="-${field}"]`)!;
  const confirm = () => view.root.querySelector<HTMLButtonElement>("form .confirm")!;

  async function edit() {
    if (historical) view.root.querySelector<HTMLElement>(".entry-content ha-icon-button")!.click();
    else await view.click("Measure sample");
    await waitForUi(() => expect(findInput()).toBeTruthy());
    const input = findInput();
    input.focus();
    input.value = raw;
    input.dispatchEvent(new Event("input"));
    return input;
  }

  if (historical) {
    await waitForUi(() => expect(view.root.querySelector("figure")).toBeTruthy());
    await view.click("Open log");
  } else {
    await waitForUi(() => expect(view.root.querySelector(".stage")).toBeTruthy());
  }
  const input = await edit();
  await settle();
  const button = confirm();
  const oldSubscription = view.subscribers.at(-1)!;
  const subscriptionsBefore = view.subscribers.length;
  view.connection.connected = false;
  view.connection.dispatchEvent(new Event("disconnected"));
  await settle();
  expect(button.disabled).toBe(true);
  button.click();
  expect(writes()).toEqual([]);

  const fresh = { ...initial, revision: initial.revision + 1 };
  view.publish(fresh);
  view.connection.connected = true;
  view.connection.dispatchEvent(new Event("ready"));
  await waitForUi(() => expect(view.subscribers).toHaveLength(subscriptionsBefore + 1));
  oldSubscription({ ...initial, revision: fresh.revision + 10 });
  await settle();
  expect(findInput()).toBe(input);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe(raw);
  expect(button.disabled).toBe(true);
  button.click();
  expect(writes()).toEqual([]);

  await view.click("Cancel");
  await edit();
  const currentButton = confirm();
  expect(currentButton.disabled).toBe(false);
  const applied = { ...fresh, revision: fresh.revision + 1 };
  const response = Promise.withResolvers<never>();
  view.callWS.mockReturnValueOnce(response.promise);
  currentButton.click();
  currentButton.click();
  await settle();
  expect(writes()).toEqual([
    {
      type: command,
      batch_id: initial.batch_id,
      expected_revision: fresh.revision,
      ...(historical
        ? { entry_id: initial.journal[0]!.entries[0]!.entry.id }
        : { action: "measure_sample" }),
      values: { instrument: "optical", [field]: value },
    },
  ]);

  const writingSubscription = view.subscribers.at(-1)!;
  view.connection.connected = false;
  view.connection.dispatchEvent(new Event("disconnected"));
  view.publish(applied);
  view.connection.connected = true;
  view.connection.dispatchEvent(new Event("ready"));
  writingSubscription(initial);
  await settle();
  expect(writes()).toHaveLength(1);
  // The write was applied before the reply was lost.
  response.reject(new Error("Connection closed"));
  await settle();
  expect(writes()).toHaveLength(1);
  expect(confirm()?.disabled ?? true).toBe(true);
});

it.skipIf(baseline).each(["transfer", "completed"])(
  "restores the recorded journal duration on entry into %s",
  async (nextStage) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const initial = coolingState();
    initial.journal[0]!.duration_seconds = 10;
    const view = mountBrew(initial);
    await waitForUi(() => expect(view.root.querySelector(".stage")).toBeTruthy());
    await view.click("Open log");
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
      await waitForUi(() => expect(panel.secondary).toBe("10 с"));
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

it("keeps complete and partial samples in order and matches the journal densities", async () => {
  const initial = mashState();
  const a = "a0000000-0000-4000-8000-000000000001";
  const b = "b0000000-0000-4000-8000-000000000002";
  const first = {
    id: "sample-full",
    checkpoint: "end",
    portion_id: b,
    type: "sample",
    stage: "mashing",
    occurred_at: "2026-12-14T08:30:07Z",
    hydrometer: {
      instrument: "as3_0_25",
      value: { value: 12.54321, unit: "brix" },
      temperature: { value: 22.125, unit: "C" },
    },
    refractometer: {
      instrument: "refractometer_brix_atc_32",
      value: { value: 13.2, unit: "brix" },
    },
    ph: { instrument: "ph818", value: { value: 5.30456, unit: "pH" } },
  } as const;
  const second = {
    ...first,
    id: "sample-unavailable",
    occurred_at: "2026-12-14T08:30:19Z",
    checkpoint: "start",
    refractometer: undefined,
    ph: undefined,
    hydrometer: {
      instrument: "hydrometer_sg_20c",
      value: { value: 1.052481, unit: "sg" },
      temperature: { value: 24, unit: "C" },
    },
  } as const;
  const third = {
    id: "sample-ph",
    portion_id: a,
    checkpoint: "start",
    type: "sample",
    stage: "mashing",
    occurred_at: "2026-12-14T08:30:25Z",
    ph: { instrument: "ph818", value: { value: 0, unit: "pH" } },
  } as const;
  const trace = {
    ...first,
    id: "sample-trace",
    checkpoint: "end",
    ph: undefined,
    refractometer: undefined,
    hydrometer: {
      ...first.hydrometer,
      value: { value: 0.02, unit: "brix" },
      temperature: { value: 20, unit: "C" },
    },
  } as const;
  const zero = {
    ...trace,
    id: "sample-zero",
    portion_id: a,
    checkpoint: "start",
    hydrometer: { ...trace.hydrometer, value: { value: 0, unit: "brix" } },
  } as const;
  initial.journal[0]!.entries = [
    { ...fact(first), density: { sg: 1.050481 } },
    { ...fact(second), density: { reason_key: "ui.density.temperature_outside_correction" } },
    fact(third),
    { ...fact(zero), density: { sg: 1 } },
    { ...fact(trace), density: { sg: 1.0001 } },
  ].map((row) => ({ ...row, portion_label: "Shared fermenter name" }));
  const view = mountBrew(initial);
  const samples = () => [...view.root.querySelectorAll(".measurements > li")];
  const clean = (node: Element | null | undefined) => node?.textContent?.replaceAll(" ", " ");
  await waitForUi(() => expect(samples()).toHaveLength(5));
  const rows = samples();
  expect(rows.map((row) => row.querySelector("time")?.dateTime)).toEqual(
    [first, second, third, zero, trace].map((entry) => entry.occurred_at),
  );
  expect(rows.map((row) => row.querySelectorAll(".readings dt").length)).toEqual([3, 1, 1, 1, 1]);
  expect(clean(rows[2].querySelector(".sample-cards dd"))).toBe("0.00 pH");
  expect(rows.every((row) => row.textContent?.includes("Shared fermenter name"))).toBe(true);
  expect(rows[1].querySelector("[data-code]")).toBeTruthy();
  expect(clean(rows[1].querySelector(".reading-amount"))).toBe("1.052481 SG");
  expect(rows[1].querySelector(".readings")?.textContent).toContain("24");
  expect(rows[3].textContent).not.toContain("0.00 pH");
  const densities = rows.map((row) => clean(row.querySelector(".sample-cards .density dd")));
  expect(densities).toEqual(["12.5 °P", undefined, undefined, "0 °P", "< 0.1 °P"]);

  await view.click("Open log");
  const journal = [...view.root.querySelectorAll(".entry .density strong")];
  expect(journal.map(clean)).toEqual(densities.filter(Boolean));
  const details = [...view.root.querySelectorAll(".entry > .sample-detail")];
  expect(details).toHaveLength(5);
  expect(details[0].querySelectorAll(".readings dt")).toHaveLength(3);
  expect(details[1].querySelector("[data-code]")).toBeTruthy();
  expect(details[2].querySelector(".density")).toBeNull();
  expect(details.map((detail) => clean(detail.parentElement?.querySelector("time")))).toEqual(
    Array(5).fill("08:30"),
  );
});

it("keeps the saved pH status outside the sample form while the draft changes", async () => {
  const view = mountBrew(mashState());
  await waitForUi(() => expect(view.root.textContent).toContain("Within range"));
  await view.click("Measure sample");
  const input = view.root.querySelector<HTMLInputElement>('form input[id$="-ph"]')!;
  input.focus();
  input.value = "6,117";
  input.dispatchEvent(new Event("input"));
  await settle();
  expect(view.root.textContent).toContain("Within range");
  expect(view.root.querySelector("form")?.textContent).not.toContain("Out of range");
  expect(view.root.querySelector("form")?.textContent).not.toContain("Within range");
  expect(document.activeElement).toBe(input);
});

it.each(["correct_entry", "execute"] as const)(
  "keeps a sample draft through a field error and a same-revision reconnect during %s",
  async (operation) => {
    const initial = mashState();
    const entry = {
      id: "history-sample",
      type: "sample",
      stage: "mashing",
      occurred_at: "2026-12-14T08:30:07Z",
      checkpoint: "start",
      hydrometer: {
        instrument: "as3_0_25",
        value: { value: 12.54321, unit: "brix" },
        temperature: { value: 22.125, unit: "C" },
      },
    } as const;
    const row = {
      ...fact(entry),
      form: {
        schema: [
          {
            name: "hydrometer",
            label_key: "instruments.as3_0_25.title",
            helper_key: "instruments.as3_0_25.description",
            selector: { number: { mode: "box", step: "any", min: 5, max: 25 } },
          },
          {
            name: "hydrometer_temperature",
            label_key: "brew.sample.hydrometer_temperature",
            selector: { number: { mode: "box", step: "any" } },
          },
          {
            name: "occurred_at",
            label_key: "brew.journal.fields.occurred_at",
            selector: { datetime: {} },
            required: true,
          },
        ],
        data: {
          hydrometer: 12.54321,
          hydrometer_temperature: 22.125,
          occurred_at: "2026-12-14T08:30:07",
        },
        rows: [["hydrometer", "hydrometer_temperature"]],
      },
    } satisfies BrewState["journal"][number]["entries"][number];
    initial.journal[0]!.entries = [row];
    const history = operation === "correct_entry";
    const command = initial.commands[0]!;
    if (command.kind !== "action") throw new Error("Missing sample action");
    command.form = { schema: row.form.schema.slice(0, 2), rows: row.form.rows, data: {} };
    const view = mountBrew(initial);
    await waitForUi(() => expect(view.root.querySelector(".stage")).toBeTruthy());
    let opener: HTMLElement | undefined;
    if (history) {
      await view.click("Open log");
      opener = view.root.querySelector<HTMLElement>(".entry-content ha-icon-button")!;
      opener.click();
    } else {
      await view.click("Measure sample");
    }
    await settle();
    const find = (name: string) =>
      view.root.querySelector<HTMLInputElement>(`form input[id$="-${name}"]`)!;
    const source = find("hydrometer");
    const temperature = find("hydrometer_temperature");
    const edit = (field: HTMLInputElement, value: string) => {
      field.value = value;
      field.dispatchEvent(new Event("input"));
    };
    const writes = () =>
      view.callWS.mock.calls.map(([r]) => r).filter((r) => r.type === `brewery/brews/${operation}`);
    expect(source.value).toBe(history ? "12.54321" : "");
    expect(view.root.querySelector("form .row-help")?.textContent).toContain("meniscus");
    edit(source, "12,543219");
    edit(temperature, "");
    view.callWS.mockRejectedValueOnce({
      code: "invalid_brew_input",
      translation_domain: "brewery",
      translation_key: "invalid_brew_input",
      translation_placeholders: {
        path: "hydrometer_temperature",
        field_message_key: "brew.sample.temperature_required",
      },
    });
    await view.click(history ? "Save entry" : "Confirm");
    await waitForUi(() => expect(temperature.getAttribute("aria-invalid")).toBe("true"));
    expect(view.root.querySelector("form [role=alert]")?.textContent).toContain(
      "sample temperature",
    );
    expect(view.root.querySelector("form .row-help")?.textContent).toContain("meniscus");
    expect(source.value).toBe("12,543219");
    if (history) expect(find("occurred_at").value).toBe("2026-12-14T08:30:07");
    expect(writes()).toHaveLength(1);

    edit(temperature, "22,125");
    source.focus();
    source.setSelectionRange(2, 2);
    await settle();
    expect(temperature.getAttribute("aria-invalid")).toBe("false");
    view.connection.connected = false;
    view.connection.dispatchEvent(new Event("disconnected"));
    await settle();
    const save = view.root.querySelector<HTMLButtonElement>(".confirm")!;
    expect(save.disabled).toBe(true);
    view.connection.connected = true;
    view.connection.dispatchEvent(new Event("ready"));
    await waitForUi(() => expect(save.disabled).toBe(false));
    expect(find("hydrometer_temperature")).toBe(temperature);
    expect(find("hydrometer")).toBe(source);
    expect(document.activeElement).toBe(source);
    expect(source.value).toBe("12,543219");
    expect(source.selectionStart).toBe(2);
    expect(temperature.value).toBe("22,125");
    expect(writes()).toHaveLength(1);

    view.callWS.mockResolvedValueOnce({
      outcome: "applied",
      state: { ...initial, revision: initial.revision + 1 },
    });
    await view.click(history ? "Save entry" : "Confirm");
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toMatchObject({
      ...(history ? { entry_id: entry.id } : { action: "measure_sample" }),
      expected_revision: initial.revision,
      values: { hydrometer: 12.543219, hydrometer_temperature: 22.125 },
    });
    expect(writes()[1]).not.toHaveProperty("occurred_at");
    expect(writes()[1]).not.toHaveProperty("values.checkpoint");
    if (opener) expect(document.activeElement).toBe(opener);
  },
);
