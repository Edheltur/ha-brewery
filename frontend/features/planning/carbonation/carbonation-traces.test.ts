// @vitest-environment happy-dom
import type { ApexOptions } from "apexcharts";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { provideRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";
import type { Commands } from "../../../websocket/models.jsonschema";
import type { HomeAssistant } from "../../../websocket/home-assistant";
import { useFermentationLookup } from "../../fermentation/fermentation-data";
import CarbonationTraces from "./carbonation-traces.vue";
import "./carbonation-apex";

const { draw } = vi.hoisted(() => ({ draw: vi.fn<(options: ApexOptions) => void>() }));
vi.mock("./carbonation-apex", () => ({
  default: class {
    constructor(_element: Element, options: ApexOptions) {
      draw(options);
    }
    async render() {}
    destroy() {}
  },
}));

it("keeps a CO₂ marker with and without numeric pressure and keeps the regulator off gap", async () => {
  type Session = NonNullable<Commands["brewery/carbonation/save"]["request"]["session"]>;
  type Interval = NonNullable<
    Commands["brewery/carbonation/get"]["result"]["regulator_intervals"]
  >[string][number];
  const started = "2026-12-26T07:00:00Z";
  const marked = "2026-12-26T07:20:00Z";
  const session = shallowRef<Session>({ id: "forced", method: "forced", started_at: started });
  const regulator = shallowRef<Interval[]>([]);
  const root = document.createElement("main");
  document.body.append(root);
  const app = createApp({
    setup() {
      const hass = {
        language: "en",
        config: { time_zone: "Europe/Berlin" },
        callWS: vi.fn(),
      };
      provideRecipeScreenUi(() => hass);
      return () => h(CarbonationTraces, { session: session.value, regulator: regulator.value });
    },
  });
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  await vi.waitFor(() =>
    expect(root.textContent).toContain("No pressure readings, settings, or CO₂ events"),
  );
  session.value = {
    ...session.value,
    facts: [{ id: "gas", kind: "co2_added", at: marked }],
  };
  await nextTick();
  expect(root.textContent).toContain("CO₂ added");
  expect(root.querySelector("time")?.dateTime).toBe("2026-12-26T07:20:00.000Z");
  expect(root.querySelector('[role="img"]')).toBeNull();
  expect(draw).not.toHaveBeenCalled();

  const on = "2026-12-26T07:30:00Z";
  regulator.value = [{ started_at: started, ended_at: started, pressure_bar: 0 }];
  await nextTick();
  expect(root.querySelector('[role="img"]')).toBeNull();
  expect(root.textContent).toContain("Regulator setting · 0 bar");
  regulator.value = [
    { started_at: started, ended_at: started, pressure_bar: 0 },
    { started_at: on, ended_at: "2026-12-26T08:00:00Z", pressure_bar: 2 },
  ];
  await vi.waitFor(() => expect(draw).toHaveBeenCalled());
  const chart = draw.mock.lastCall![0];
  expect(chart.annotations?.xaxis).toEqual([
    expect.objectContaining({ x: Date.parse(marked), label: { text: "CO₂ added" } }),
  ]);
  expect(chart.series).toEqual([
    expect.objectContaining({
      data: [
        { x: Date.parse(started), y: 0 },
        { x: Date.parse(started), y: null },
        { x: Date.parse(on), y: 2 },
        { x: Date.parse("2026-12-26T08:00:00Z"), y: 2 },
      ],
    }),
  ]);

  regulator.value = [];
  await nextTick();
  expect(root.querySelector('[role="img"]')).toBeNull();
  expect(root.querySelector("time")?.dateTime).toBe("2026-12-26T07:20:00.000Z");
  draw.mockClear();
  session.value = {
    id: "spunding",
    method: "spunding",
    started_at: started,
    ended_at: started,
    facts: [{ id: "setting", kind: "spunding_setting", at: started, pressure_bar: 0 }],
  };
  await nextTick();
  expect(root.querySelector('[role="img"]')).toBeNull();
  expect(root.textContent).toContain("Spunding setpoint · 0 bar");
  session.value = { ...session.value, ended_at: on };
  await vi.waitFor(() =>
    expect(draw.mock.lastCall?.[0].series).toEqual([
      expect.objectContaining({
        data: [
          { x: Date.parse(started), y: 0 },
          { x: Date.parse(on), y: 0 },
        ],
      }),
    ]),
  );
});

type Session = NonNullable<Commands["brewery/carbonation/save"]["request"]["session"]>;
const start = "2026-12-26T07:00:00.000Z";
const at = "2026-12-26T07:20:00.000Z";
const finish = "2026-12-26T09:00:00.000Z";
const entity = "sensor.a_sg";
const history = "history/history_during_period";
const stats = "recorder/statistics_during_period";
const lookup = "fermentation/batches";
const manualAt = "2026-12-26T07:25:00.000Z";
const manual = {
  name: "Manual SG 20/20",
  type: "scatter",
  data: [{ x: Date.parse(manualAt), y: 1.021 }],
};
const detailed = {
  name: "Recorded states",
  type: "scatter",
  data: [{ x: Date.parse(at), y: 1.019 }],
};
const raw = { [entity]: [{ lu: Date.parse(at) / 1000, s: "1.019" }] };
const bucket = { start: Date.parse(start), end: Date.parse(start) + 3600000, mean: 1.024 };

async function quantity(root: HTMLElement, index: number) {
  root.querySelectorAll<HTMLElement>(".quantity-picker ha-button")[index]!.click();
  await settleChart();
}

function mountGravity(independentContext = false, keepMounted = false) {
  draw.mockClear();
  const batch = {
    id: "a",
    device: "a-device",
    roles: { sg: entity, temperature: "sensor.a_beer" } as Record<string, string>,
    start: Date.parse(start) / 1000,
    end: null as number | null,
  };
  const authorized = { batches: [batch], recorder: true };
  const mountedBatches = structuredClone(authorized.batches);
  const readLookup = vi.fn(async () => structuredClone(authorized));
  const exact = shallowRef<string | undefined>("a");
  const readHistory = vi.fn(async (_request: object): Promise<unknown> => raw);
  const readStats = vi.fn(async (): Promise<unknown> => ({}));
  const callWS = vi.fn(async (request: { type: string }): Promise<unknown> => {
    if (request.type === lookup) return readLookup();
    if (request.type === history) return readHistory(request);
    if (request.type === stats) return readStats();
    throw Error(request.type);
  });
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  const client = shallowRef<HomeAssistant>({
    language: "en",
    user: { id: "first", is_admin: false },
    connection,
    states: { [entity]: { state: "1.019", last_updated: at } },
    callWS: callWS as HomeAssistant["callWS"],
  });
  const session = shallowRef<Session>({
    id: "spunding",
    method: "spunding",
    started_at: start,
    facts: [{ id: "manual", kind: "gravity_reading", sg_20_20: 1.021, at: manualAt }],
  });
  const visible = shallowRef(true);
  const root = document.body.appendChild(document.createElement("main"));
  const app = createApp({
    setup() {
      provideRecipeScreenUi(() => client.value);
      return () => h(screen);
    },
  });
  const screen = {
    setup() {
      const { data, recorder, recheck } = useFermentationLookup(
        () =>
          !independentContext && (keepMounted || visible.value) && exact.value
            ? [{ id: "anchor", fermentation_batch_id: exact.value, fermentation_entry_id: "entry" }]
            : [],
        true,
        () => visible.value,
      );
      return () =>
        keepMounted || visible.value
          ? h(CarbonationTraces, {
              onVnodeMounted: () => {
                void quantity(root, 2);
              },
              visible: visible.value,
              session: session.value,
              regulator: [],
              fermentations: independentContext ? mountedBatches : data.value.batches,
              fermentationId: exact.value,
              recheckFermentation: independentContext
                ? () => client.value.callWS<typeof authorized>({ type: lookup })
                : recheck,
              recorder: independentContext || recorder.value,
            })
          : null;
    },
  };
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  const calls = (type: string) =>
    callWS.mock.calls.map(([request]) => request).filter((request) => request.type === type);
  const series = () => draw.mock.lastCall?.[0].series;
  const expectManualOnly = () => {
    expect(root.textContent).not.toContain("Physical sample freshness unknown");
    expect(root.querySelector('[role="img"]')).toBeNull();
    expect(root.querySelector(".chart-values")?.textContent).toMatch(
      /Manual SG 20\/20.*1\.021.*SG/,
    );
  };
  const state = (id: string, value: string, last_updated = at) => {
    client.value = {
      ...client.value,
      states: { ...client.value.states, [id]: { state: value, last_updated } },
    };
  };
  return {
    mount: () => app.mount(root),
    root,
    batch,
    authorized,
    exact,
    readHistory,
    readStats,
    readLookup,
    client,
    session,
    visible,
    connection,
    calls,
    series,
    expectManualOnly,
    state,
  };
}

it("keeps the existing Recorder traces on a tab round trip", async () => {
  const ui = mountGravity(false, true);
  ui.mount();
  await vi.waitFor(() => {
    expect(ui.calls(history)).toHaveLength(1);
    expect(ui.calls(stats)).toHaveLength(1);
    expect(ui.series()).toBeDefined();
  });
  const lookups = ui.calls(lookup).length;
  ui.visible.value = false;
  await nextTick();
  ui.visible.value = true;
  await nextTick();
  expect(ui.calls(history)).toHaveLength(1);
  expect(ui.calls(stats)).toHaveLength(1);
  expect(ui.calls(lookup)).toHaveLength(lookups);
});

it("rechecks the exact permission after empty History before it requests Statistics", async () => {
  const ui = mountGravity();
  const pending = Promise.withResolvers<unknown>();
  ui.readHistory.mockReturnValueOnce(pending.promise);
  ui.mount();
  await vi.waitFor(() =>
    expect(ui.calls(history)).toEqual([
      expect.objectContaining({ entity_ids: [entity], start_time: start }),
    ]),
  );
  delete ui.batch.roles.sg;
  pending.resolve({});
  await vi.waitFor(() => expect(ui.calls(lookup)).toHaveLength(3));
  expect(ui.calls(stats)).toEqual([]);
  await vi.waitFor(() => ui.expectManualOnly());
});

async function settleChart() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
}

it.each([false, true])(
  "drops valid Statistics and detail at the final gate (fixed props: %s)",
  async (fixedProps) => {
    const ui = mountGravity(fixedProps);
    ui.session.value = { ...ui.session.value, ended_at: finish };
    const later = "2026-12-26T08:30:00.000Z";
    ui.readHistory.mockResolvedValue({ [entity]: [{ lu: Date.parse(later) / 1000, s: "1.019" }] });
    const pending = Promise.withResolvers<unknown>();
    ui.readStats.mockReturnValueOnce(pending.promise);
    ui.mount();
    await vi.waitFor(() =>
      expect(ui.calls(stats)).toEqual([
        expect.objectContaining({ statistic_ids: [entity], start_time: start, end_time: finish }),
      ]),
    );
    expect(ui.calls(history)).toEqual([
      expect.objectContaining({ entity_ids: [entity], start_time: start, end_time: finish }),
    ]);
    const finalGate = Promise.withResolvers<typeof ui.authorized>();
    ui.readLookup.mockReturnValueOnce(finalGate.promise);
    pending.resolve({ [entity]: [bucket] });
    const lookups = fixedProps ? 3 : 4;
    await vi.waitFor(() => expect(ui.calls(lookup)).toHaveLength(lookups));
    await vi.waitFor(() => ui.expectManualOnly());
    const before = draw.mock.calls.length;
    finalGate.resolve({ batches: [], recorder: true });
    await settleChart();
    await vi.waitFor(() => ui.expectManualOnly());
    expect(
      draw.mock.calls
        .slice(before)
        .every(
          ([options]) =>
            Array.isArray(options.series) &&
            options.series.every(
              (series) => typeof series === "object" && series.name === manual.name,
            ),
        ),
    ).toBe(true);
    expect(ui.calls(lookup)).toHaveLength(lookups);
    expect(ui.calls(stats)).toHaveLength(1);
    expect(ui.calls(history)).toHaveLength(1);
  },
);

it("fills genuinely purged History with complete authorized hours beside the manual measurement", async () => {
  const ui = mountGravity();
  ui.session.value = { ...ui.session.value, ended_at: finish };
  ui.readHistory.mockResolvedValue({});
  ui.readStats.mockResolvedValue({
    [entity]: [bucket, { ...bucket, start: bucket.end + 1, end: Date.parse(finish) + 1 }],
  });
  ui.mount();
  await vi.waitFor(() =>
    expect(ui.series()).toEqual([
      manual,
      { name: "Hourly mean", type: "scatter", data: [{ x: bucket.start, y: bucket.mean }] },
    ]),
  );
  expect(ui.calls(history)).toEqual([
    expect.objectContaining({ entity_ids: [entity], start_time: start, end_time: finish }),
  ]);
  expect(ui.calls(stats)).toEqual([
    expect.objectContaining({ statistic_ids: [entity], start_time: start, end_time: finish }),
  ]);
});

it("keeps detailed and manual SG when Statistics fails", async () => {
  const ui = mountGravity();
  ui.readStats.mockRejectedValueOnce(Error("statistics unavailable"));
  ui.mount();
  await vi.waitFor(() => expect(ui.series()).toEqual([manual, detailed]));
  expect(ui.calls(stats)).toEqual([expect.objectContaining({ statistic_ids: [entity] })]);
});

it.each(["legacy", "duplicate", "missing", "no recorder"] as const)(
  "keeps manual SG and avoids Recorder with %s",
  async (reason) => {
    const ui = mountGravity();
    if (reason === "legacy") ui.exact.value = undefined;
    if (reason === "duplicate")
      ui.authorized.batches.push({ ...ui.batch, id: "reused", device: "reused-device" });
    if (reason === "missing") ui.authorized.batches = [];
    if (reason === "no recorder") ui.authorized.recorder = false;
    ui.mount();
    await vi.waitFor(() => {
      ui.expectManualOnly();
      expect(ui.calls(lookup)).toHaveLength(reason === "legacy" ? 0 : 1);
    });
    expect(ui.calls(history)).toEqual([]);
    expect(ui.calls(stats)).toEqual([]);
  },
);

it.each(["user", "session", "reconnect"] as const)(
  "discards a held History response on %s and accepts the fresh context",
  async (change) => {
    const ui = mountGravity(true);
    ui.session.value = { ...ui.session.value, ended_at: finish };
    const held = Promise.withResolvers<unknown>();
    ui.readHistory.mockReturnValueOnce(held.promise);
    ui.mount();
    await vi.waitFor(() => expect(ui.calls(history)).toHaveLength(1));
    if (change === "user")
      ui.client.value = { ...ui.client.value, user: { id: "second", is_admin: false } };
    if (change === "session") {
      ui.session.value = { ...ui.session.value, id: "next" };
      await nextTick();
      await quantity(ui.root, 2);
    }
    if (change === "reconnect") {
      ui.connection.connected = false;
      ui.connection.dispatchEvent(new Event("disconnected"));
      ui.connection.connected = true;
      ui.connection.dispatchEvent(new Event("ready"));
    }
    await vi.waitFor(() => expect(ui.series()).toEqual([manual, detailed]));
    expect(ui.calls(history)).toEqual([
      expect.objectContaining({ entity_ids: [entity], start_time: start, end_time: finish }),
      expect.objectContaining({ entity_ids: [entity], start_time: start, end_time: finish }),
    ]);
    held.resolve({ [entity]: [{ lu: Date.parse(at) / 1000, s: "1.099" }] });
    await nextTick();
    await nextTick();
    expect(ui.calls(stats)).toEqual([expect.objectContaining({ statistic_ids: [entity] })]);
    expect(ui.series()).toEqual([manual, detailed]);
  },
);

it("uses the new permitted end when live SG disappears without a readable end entity", async () => {
  const ui = mountGravity();
  ui.mount();
  await vi.waitFor(() => expect(ui.series()).toEqual([manual, detailed]));
  const cutoff = "2026-12-26T08:00:00.000Z";
  ui.batch.end = Date.parse(cutoff) / 1000;
  ui.readHistory.mockResolvedValue({
    [entity]: [...raw[entity], { lu: Date.parse(finish) / 1000, s: "1.001" }],
  });
  ui.state(entity, "unavailable", finish);
  await vi.waitFor(() => expect(ui.calls(stats)).toHaveLength(2));
  expect(ui.calls(history)).toHaveLength(2);
  expect(ui.calls(history)[1]).toMatchObject({
    entity_ids: [entity],
    start_time: start,
    end_time: cutoff,
  });
  expect(ui.calls(stats)[1]).toMatchObject({
    statistic_ids: [entity],
    start_time: start,
    end_time: cutoff,
  });
  await vi.waitFor(() => expect(ui.series()).toEqual([manual, detailed]));
});

it("coalesces relevant SG changes for 30 seconds and cancels the queued read on exit", async () => {
  const ui = mountGravity();
  ui.mount();
  await vi.waitFor(() => expect(ui.series()).toEqual([manual, detailed]));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const initialLookups = ui.calls(lookup).length;
  ui.state("sensor.ambient", "25", finish);
  await nextTick();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(ui.calls(history)).toHaveLength(1);
  expect(ui.calls(lookup)).toHaveLength(initialLookups);
  ui.state(entity, "1.018", "2026-12-26T08:00:00.000Z");
  await nextTick();
  await vi.advanceTimersByTimeAsync(15_000);
  ui.state(entity, "1.017", "2026-12-26T08:10:00.000Z");
  await nextTick();
  await vi.advanceTimersByTimeAsync(14_999);
  expect(ui.calls(history)).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(ui.calls(history)).toHaveLength(2);
  expect(ui.calls(history)[1]).toMatchObject({ entity_ids: [entity], start_time: start });
  expect(ui.calls(stats)).toHaveLength(2);
  const lookupsBeforeExit = ui.calls(lookup).length;
  ui.state(entity, "1.016", "2026-12-26T08:20:00.000Z");
  await nextTick();
  ui.visible.value = false;
  await nextTick();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(ui.calls(history)).toHaveLength(2);
  expect(ui.calls(stats)).toHaveLength(2);
  expect(ui.calls(lookup)).toHaveLength(lookupsBeforeExit);
});

it("restarts history with the newly authorized interval discovered at the Statistics gate", async () => {
  const ui = mountGravity();
  const held = Promise.withResolvers<unknown>();
  ui.readHistory.mockReturnValueOnce(held.promise);
  ui.mount();
  await vi.waitFor(() => expect(ui.calls(history)).toHaveLength(1));
  const cutoff = "2026-12-26T08:00:00.000Z";
  ui.batch.end = Date.parse(cutoff) / 1000;
  held.resolve({ [entity]: [{ lu: Date.parse(finish) / 1000, s: "1.099" }] });
  await vi.waitFor(() => expect(ui.series()).toEqual([manual, detailed]));
  expect(ui.calls(history)).toHaveLength(2);
  expect(ui.calls(history)[1]).toMatchObject({
    entity_ids: [entity],
    start_time: start,
    end_time: cutoff,
  });
  expect(ui.calls(stats)).toEqual([
    expect.objectContaining({ statistic_ids: [entity], start_time: start, end_time: cutoff }),
  ]);
});

it.each(["same", "denied", "shorter"] as const)(
  "uses the newer %s SG contract when a closed session's earlier recheck resolves late",
  async (change) => {
    const ui = mountGravity();
    ui.session.value = { ...ui.session.value, ended_at: finish };
    ui.state("sensor.a_beer", "12");
    const detail = Promise.withResolvers<unknown>();
    ui.readHistory.mockReturnValueOnce(detail.promise);
    ui.mount();
    await vi.waitFor(() => expect(ui.calls(history)).toHaveLength(1));

    const old = structuredClone(ui.authorized);
    const held = Promise.withResolvers<typeof old>();
    ui.readLookup.mockReturnValueOnce(held.promise);
    const oldDetail = { [entity]: [{ lu: Date.parse("2026-12-26T08:30:00Z") / 1000, s: "1.099" }] };
    detail.resolve(change === "same" ? raw : oldDetail);
    await vi.waitFor(() => expect(ui.calls(lookup)).toHaveLength(3));

    const cutoff = "2026-12-26T08:00:00.000Z";
    if (change === "denied") delete ui.batch.roles.sg;
    if (change === "shorter") ui.batch.end = Date.parse(cutoff) / 1000;
    ui.state("sensor.a_beer", "unavailable");
    await vi.waitFor(() => expect(ui.calls(lookup).length).toBeGreaterThanOrEqual(4));
    await settleChart();
    held.resolve(old);
    await settleChart();

    await vi.waitFor(() => {
      if (change === "denied") ui.expectManualOnly();
      else expect(ui.series()).toEqual([manual, detailed]);
    });
    expect(ui.calls(history)).toEqual([
      expect.objectContaining({ entity_ids: [entity], start_time: start, end_time: finish }),
      ...(change === "shorter"
        ? [expect.objectContaining({ entity_ids: [entity], start_time: start, end_time: cutoff })]
        : []),
    ]);
    expect(ui.calls(stats)).toEqual(
      change === "denied"
        ? []
        : [
            expect.objectContaining({
              statistic_ids: [entity],
              start_time: start,
              end_time: change === "shorter" ? cutoff : finish,
            }),
          ],
    );
    expect(ui.calls(lookup)).toHaveLength(change === "denied" ? 4 : change === "same" ? 5 : 7);
  },
);

it("shares the session interval and plots edited finals independently of late history", async () => {
  draw.mockClear();
  const started = "2026-12-26T14:15:00Z";
  const reading = "2026-12-26T14:24:00Z";
  const gas = "2026-12-26T14:30:00Z";
  const ended = "2026-12-26T14:31:00Z";
  const sensor = "sensor.beer_temperature";
  const pending = Promise.withResolvers<unknown>();
  const callWS = vi.fn(async ({ type }: { type: string }) =>
    type === history ? pending.promise : {},
  );
  const hass = shallowRef<HomeAssistant>({
    language: "en",
    config: { time_zone: "UTC" },
    callWS: callWS as HomeAssistant["callWS"],
  });
  const session = shallowRef<Session>({
    id: "forced",
    method: "forced",
    started_at: started,
    ended_at: ended,
    final_measurements: { pressure_bar: 0.6, temperature_c: 4 },
    temperature_assignments: [{ id: "thermometer", source_id: sensor, started_at: reading }],
    facts: [
      { id: "temp", kind: "temperature_reading", at: started, temperature_c: 20 },
      { id: "gauge", kind: "pressure_reading", at: reading, pressure_bar: 0.8, temperature_c: 4 },
      { id: "gas", kind: "co2_added", at: gas, pressure_before_bar: 0.7, pressure_after_bar: 0.9 },
    ],
  });
  const root = document.body.appendChild(document.createElement("main"));
  const app = createApp({
    setup() {
      provideRecipeScreenUi(() => hass.value);
      return () => h(CarbonationTraces, { session: session.value, regulator: [] });
    },
  });
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  const chart = (unit: string) =>
    draw.mock.calls
      .map(([value]) => value)
      .findLast((value) => {
        const axis = value.yaxis;
        return axis && !Array.isArray(axis) && axis.title?.text === unit;
      });
  const range = (end: string) => ({ min: Date.parse(started), max: Date.parse(end) });
  const trace = (x: string, y: number) =>
    expect.objectContaining({ data: [{ x: Date.parse(x), y }] });

  await vi.waitFor(() => expect(chart("bar")).toBeDefined());
  await quantity(root, 1);
  expect(root.querySelectorAll('[role="img"]')).toHaveLength(1);
  await vi.waitFor(() => expect(chart("°C")?.xaxis).toMatchObject(range(ended)));
  expect(chart("bar")).toMatchObject({
    chart: { zoom: { enabled: false }, selection: { enabled: false } },
    xaxis: { ...range(ended), type: "numeric", tickAmount: 2 },
    annotations: { xaxis: [expect.objectContaining({ x: Date.parse(gas) })] },
    series: [trace(reading, 0.8), trace(ended, 0.6)],
  });
  expect(chart("bar")?.yaxis).toMatchObject({
    min: expect.closeTo(0.55),
    max: expect.closeTo(0.85),
  });
  expect(chart("°C")?.series).toEqual([
    expect.objectContaining({
      data: [
        { x: Date.parse(started), y: 20 },
        { x: Date.parse(reading), y: 4 },
      ],
    }),
    trace(ended, 4),
  ]);

  pending.resolve({
    [sensor]: [{ lu: Date.parse(gas) / 1000, s: "5", a: { unit_of_measurement: "°C" } }],
  });
  await vi.waitFor(() => expect(chart("°C")?.series).toHaveLength(3));
  expect(chart("°C")?.xaxis).toMatchObject(range(ended));
  expect(chart("°C")?.series).toContainEqual(trace(gas, 5));
  expect(session.value.facts?.[2]).toMatchObject({
    pressure_before_bar: 0.7,
    pressure_after_bar: 0.9,
  });

  draw.mockClear();
  hass.value = { ...hass.value, language: "ru", themes: { darkMode: true } };
  await vi.waitFor(() => expect(chart("°C")?.theme).toMatchObject({ mode: "dark" }));
  expect(callWS).toHaveBeenCalledTimes(2);

  const corrected = "2026-12-29T14:32:00Z";
  session.value = {
    ...session.value,
    ended_at: corrected,
    final_measurements: { temperature_c: 5 },
  };
  await vi.waitFor(() => expect(chart("°C")?.xaxis).toMatchObject(range(corrected)));
  expect(root.querySelectorAll('[role="img"]')).toHaveLength(1);
  expect(root.textContent).not.toContain("Замер давления · 0,8 бар");
  expect(chart("°C")?.series).toContainEqual(trace(corrected, 5));

  callWS.mockClear();
  draw.mockClear();
  session.value = { ...session.value, method: "priming", final_measurements: { note: "Bottled" } };
  await settleChart();
  expect(root.querySelector('[role="img"]')).toBeNull();
  expect(draw).not.toHaveBeenCalled();
  expect(callWS).not.toHaveBeenCalled();

  session.value = {
    id: "instant",
    method: "forced",
    started_at: ended,
    ended_at: ended,
    final_measurements: { pressure_bar: 0 },
  };
  await vi.waitFor(() =>
    expect(root.textContent).toContain("Итоговое избыточное давление · 0 бар"),
  );
  expect(draw).not.toHaveBeenCalled();

  const opened = Date.now();
  session.value = {
    id: "undated",
    method: "spunding",
    facts: [
      { id: "first", kind: "temperature_reading", at: started, temperature_c: 20 },
      { id: "sg", kind: "gravity_reading", at: reading, sg_20_20: 1.015 },
      { id: "sg-2", kind: "gravity_reading", at: gas, sg_20_20: 1.015 },
      { id: "t-2", kind: "temperature_reading", at: gas, temperature_c: 20 },
    ],
  };
  await nextTick();
  await quantity(root, 1);
  await quantity(root, 2);
  await vi.waitFor(() => expect(chart("SG")?.xaxis).toMatchObject({ min: Date.parse(started) }));
  const end = chart("SG")?.xaxis?.max ?? 0;
  expect(end).toBeGreaterThanOrEqual(opened);
  expect(end).toBeLessThanOrEqual(Date.now());
  expect(chart("°C")?.xaxis).toMatchObject({ min: Date.parse(started), max: end });
  expect(chart("SG")?.yaxis).toMatchObject({
    min: expect.closeTo(1.014),
    max: expect.closeTo(1.016),
  });
});

it("keeps a shared interval on display redraws and late calculations", async () => {
  draw.mockClear();
  const started = Date.parse("2026-12-26T14:15:00Z");
  const halfHour = 30 * 60_000;
  let clock = started + halfHour;
  const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
  onTestFinished(() => now.mockRestore());
  const pending = Promise.withResolvers<unknown>();
  const callWS = vi.fn(() => pending.promise);
  const hass = shallowRef<HomeAssistant>({
    language: "en",
    config: { time_zone: "UTC" },
    callWS: callWS as HomeAssistant["callWS"],
  });
  const session = shallowRef<Session>({
    id: "active",
    method: "spunding",
    started_at: new Date(started).toISOString(),
    target_vols: 2.4,
    facts: [
      {
        id: "t",
        kind: "temperature_reading",
        at: new Date(started).toISOString(),
        temperature_c: 20,
      },
      { id: "p", kind: "pressure_reading", at: new Date(started).toISOString(), pressure_bar: 0.8 },
      { id: "sg", kind: "gravity_reading", at: new Date(started).toISOString(), sg_20_20: 1.02 },
      {
        id: "sg-2",
        kind: "gravity_reading",
        at: new Date(started + 1000).toISOString(),
        sg_20_20: 1.02,
      },
      {
        id: "t-2",
        kind: "temperature_reading",
        at: new Date(started + 1000).toISOString(),
        temperature_c: 20,
      },
      {
        id: "p-2",
        kind: "pressure_reading",
        at: new Date(started + 1000).toISOString(),
        pressure_bar: 0.8,
      },
    ],
  });
  const regulator: never[] = [];
  const root = document.body.appendChild(document.createElement("main"));
  const app = createApp({
    setup() {
      provideRecipeScreenUi(() => hass.value);
      return () => h(CarbonationTraces, { session: session.value, regulator });
    },
  });
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  async function check(end: number) {
    for (const [index, unit] of ["bar", "°C", "SG"].entries()) {
      await quantity(root, index);
      await vi.waitFor(() => {
        const chart = draw.mock.lastCall?.[0];
        expect(chart?.yaxis).toMatchObject({ title: { text: unit } });
        expect(chart?.xaxis).toMatchObject({ min: started, max: end });
        expect(root.querySelectorAll('[role="img"]')).toHaveLength(1);
      });
    }
  }
  const snapshot = clock;
  await check(snapshot);
  for (const update of [
    { language: "ru" },
    { themes: { darkMode: true } },
    { config: { time_zone: "Asia/Yekaterinburg" } },
  ]) {
    clock += halfHour;
    hass.value = { ...hass.value, ...update };
    await check(snapshot);
    expect(callWS).toHaveBeenCalledTimes(1);
  }
  clock += halfHour;
  pending.resolve({ pressure_series_bar: [1.4, 1.4] });
  await check(snapshot);
  expect(callWS).toHaveBeenCalledTimes(1);

  const ended = clock - 60_000;
  session.value = { ...session.value, ended_at: new Date(ended).toISOString() };
  await check(ended);
  const calls = callWS.mock.calls.length;
  draw.mockClear();
  clock += halfHour;
  hass.value = { ...hass.value, themes: { darkMode: false } };
  await check(ended);
  expect(callWS).toHaveBeenCalledTimes(calls);
});

it.each(["visible sample", "reconnect", "replacement"])(
  "refreshes forced temperature traces on return after %s",
  async (change) => {
    draw.mockClear();
    const sensor = "sensor.forced_temperature";
    const started = Date.parse("2026-12-26T14:00:00Z");
    const step = 600_000;
    let clock = started + step;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    onTestFinished(() => now.mockRestore());
    const held = Promise.withResolvers<unknown>();
    const connection = () =>
      Object.assign(new EventTarget(), {
        connected: true,
        subscribeMessage: async () => async () => {},
      });
    const first = connection();
    let temperature = 6;
    let hold = false;
    type Request = { type: string; end_time?: string; temperatures_c?: number[] };
    const callWS = vi.fn(async ({ type, temperatures_c }: Request) => {
      if (type === history) {
        if (hold) return held.promise;
        return { [sensor]: [{ lu: (clock - 1000) / 1000, s: String(temperature) }] };
      }
      if (type === stats) return {};
      return { pressure_series_bar: temperatures_c?.map((value) => value / 10) };
    });
    const client = shallowRef<HomeAssistant>({
      language: "en",
      connection: first,
      user: { id: "first", is_admin: false },
      callWS: callWS as HomeAssistant["callWS"],
    });
    function publish(value: number) {
      temperature = value;
      client.value = {
        ...client.value,
        states: {
          [sensor]: {
            state: String(value),
            last_updated: new Date(clock - 1000).toISOString(),
            attributes: { unit_of_measurement: "°C" },
          },
        },
      };
    }
    publish(6);
    const visible = shallowRef(true);
    const session: Session = {
      id: "forced",
      method: "forced",
      started_at: new Date(started).toISOString(),
      target_vols: 2.4,
      temperature_assignments: [
        { id: "probe", source_id: sensor, started_at: new Date(started).toISOString() },
      ],
    };
    const root = document.body.appendChild(document.createElement("main"));
    const app = createApp({
      setup() {
        provideRecipeScreenUi(() => client.value);
        return () => h(CarbonationTraces, { session, visible: visible.value, regulator: [] });
      },
    });
    app.mount(root);
    onTestFinished(() => {
      app.unmount();
      root.remove();
    });
    const requests = (type: string) =>
      callWS.mock.calls.map(([request]) => request).filter((request) => request.type === type);
    const calculate = "brewery/carbonation/calculate";
    await vi.waitFor(() => expect(requests(calculate)).toHaveLength(1));
    expect(requests(history)).toHaveLength(1);

    visible.value = false;
    await nextTick();
    clock += step;
    visible.value = true;
    await settleChart();
    expect(callWS.mock.calls).toHaveLength(3);

    if (change === "visible sample") {
      clock += step;
      publish(7);
      await settleChart();
      expect(callWS.mock.calls).toHaveLength(3);
      visible.value = false;
      await settleChart();
      expect(callWS.mock.calls).toHaveLength(3);
      clock += step;
      visible.value = true;
      await vi.waitFor(() => expect(requests(calculate)).toHaveLength(2));
      await settleChart();
      expect(requests(history).at(-1)?.end_time).toBe(new Date(clock).toISOString());
      expect(requests(calculate).at(-1)?.temperatures_c).toEqual([7]);
      expect(root.textContent).toMatch(/0\.7 bar/);
      await quantity(root, 1);
      expect(root.textContent).toMatch(/Recorded states.*7 °C/);
      expect(draw).not.toHaveBeenCalled();
      visible.value = false;
      await settleChart();
      clock += step;
      visible.value = true;
      await settleChart();
      expect(requests(history)).toHaveLength(2);
      expect(requests(stats)).toHaveLength(2);
      expect(requests(calculate)).toHaveLength(2);
      return;
    }

    visible.value = false;
    await nextTick();
    clock += step;
    hold = true;
    publish(7);
    await settleChart();
    expect(callWS.mock.calls).toHaveLength(3);
    visible.value = true;
    await vi.waitFor(() => expect(requests(history)).toHaveLength(2));
    expect(requests(history).at(-1)?.end_time).toBe(new Date(clock).toISOString());
    expect(requests(calculate)).toHaveLength(1);

    visible.value = false;
    await nextTick();
    clock += step;
    if (change === "reconnect") {
      first.connected = false;
      first.dispatchEvent(new Event("disconnected"));
      first.connected = true;
      first.dispatchEvent(new Event("ready"));
    } else {
      client.value = {
        ...client.value,
        connection: connection(),
        user: { id: "new", is_admin: false },
      };
    }
    publish(8);
    hold = false;
    await settleChart();
    const refreshedClient = vi.fn((request: Request) => callWS(request));
    client.value = { ...client.value, callWS: refreshedClient as HomeAssistant["callWS"] };
    await settleChart();
    expect(callWS.mock.calls).toHaveLength(5);

    visible.value = true;
    await vi.waitFor(() => expect(requests(calculate)).toHaveLength(2));
    expect(requests(history).at(-1)?.end_time).toBe(new Date(clock).toISOString());
    expect(requests(calculate).at(-1)?.temperatures_c).toEqual([8]);
    held.resolve({ [sensor]: [{ lu: (started + step) / 1000, s: "7" }] });
    await settleChart();
    expect(root.textContent).toMatch(/0\.8 bar/);
    await quantity(root, 1);
    expect(root.textContent).toMatch(/Recorded states.*8 °C/);
    expect(root.textContent).not.toMatch(/Recorded states.*7 °C/);
    expect(draw).not.toHaveBeenCalled();
    expect(requests(history)).toHaveLength(3);
    expect(requests(stats)).toHaveLength(3);
    expect(refreshedClient).toHaveBeenCalledTimes(3);
    expect(requests(calculate)).toHaveLength(2);
  },
);

it("keeps an unknown sensor update and its estimate separate from the history threshold", async () => {
  draw.mockClear();
  const id = "probe";
  const source = "sensor.probe";
  const later = "2026-12-26T07:40:00.000Z";
  const callWS = vi.fn(async (request: { type: string; temperatures_c?: number[] }) =>
    request.type === "brewery/carbonation/calculate"
      ? { pressure_series_bar: request.temperatures_c?.map((value) => value / 10) }
      : {},
  );
  const client = shallowRef<HomeAssistant>({
    language: "en",
    callWS: callWS as HomeAssistant["callWS"],
  });
  const session = shallowRef<Session>({
    id: "sparse",
    method: "forced",
    target_vols: 2.4,
    started_at: start,
    ended_at: finish,
    temperature_assignments: [{ id, source_id: source, started_at: start, ended_at: finish }],
    facts: [
      { id: "manual", kind: "temperature_reading", at: start, temperature_c: 6 },
      {
        id: "known",
        kind: "temperature_reading",
        at,
        temperature_c: 9,
        temperature_assignment_id: id,
        temperature_at: start,
      },
      {
        id: "unknown",
        kind: "temperature_reading",
        at: later,
        temperature_c: 12,
        temperature_assignment_id: id,
      },
      { id: "gauge", kind: "pressure_reading", at: start, pressure_bar: 1.4 },
      { id: "gas", kind: "co2_added", at },
    ],
  });
  const original = session.value;
  const root = document.body.appendChild(document.createElement("main"));
  const app = createApp({
    setup() {
      provideRecipeScreenUi(() => client.value);
      return () =>
        h(CarbonationTraces, {
          session: session.value,
          regulator: [],
          sourceLabel: () => "Cellar probe",
        });
    },
  });
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  const plots = () => root.querySelectorAll('[role="img"]');
  await vi.waitFor(() => {
    expect(root.textContent).toContain(
      "Pressure estimate from saved temperature at event time (HA update time unknown) · 1.2 bar",
    );
  });
  await quantity(root, 1);
  await vi.waitFor(() => {
    expect(root.textContent).toContain("Manual beer temperature · 6 °C");
    expect(root.textContent).toContain("Cellar probe · HA update · 9 °C");
    expect(root.textContent).toContain(
      "Cellar probe · Saved temperature at event time (HA update time unknown) · 12 °C",
    );
  });
  expect(plots()).toHaveLength(0);
  expect(draw).not.toHaveBeenCalled();
  expect(
    callWS.mock.calls.findLast(
      ([request]) => request.type === "brewery/carbonation/calculate",
    )?.[0],
  ).toMatchObject({ temperatures_c: [6, 9, 12], target_vols: 2.4 });

  session.value = {
    ...original,
    facts: [
      ...original.facts!,
      { id: "independent", kind: "temperature_reading", at, temperature_c: 6 },
    ],
  };
  const last = (unit: string) =>
    draw.mock.calls.findLast(
      ([{ yaxis }]) => !Array.isArray(yaxis) && yaxis?.title?.text === unit,
    )?.[0];
  await quantity(root, 0);
  await vi.waitFor(() => {
    expect(plots()).toHaveLength(1);
    expect(last("bar")?.series).toContainEqual({
      name: "Pressure estimate from saved temperature at event time (HA update time unknown)",
      type: "scatter",
      data: [{ x: Date.parse(later), y: 1.2 }],
    });
  });
  await quantity(root, 1);
  await vi.waitFor(() => {
    expect(plots()).toHaveLength(1);
    expect(last("°C")?.series).toContainEqual({
      name: "Cellar probe · Saved temperature at event time (HA update time unknown)",
      type: "scatter",
      data: [{ x: Date.parse(later), y: 12 }],
    });
  });
  const interval = { min: Date.parse(start), max: Date.parse(finish) };
  expect(last("bar")?.xaxis).toMatchObject(interval);
  expect(last("°C")?.xaxis).toMatchObject(interval);
  expect(last("bar")?.annotations?.xaxis).toHaveLength(1);
  const calls = callWS.mock.calls.length;
  client.value = { ...client.value, language: "ru", themes: { darkMode: true } };
  await settleChart();
  expect(callWS).toHaveBeenCalledTimes(calls);
  session.value = original;
  await vi.waitFor(() => expect(plots()).toHaveLength(0));
});

it("ties the SG freshness warning to usable Recorder data independently of temperature", async () => {
  const ui = mountGravity();
  ui.session.value = {
    ...ui.session.value,
    facts: [{ id: "thermometer", kind: "temperature_reading", at: start, temperature_c: 5 }],
  };
  ui.mount();
  const warning = "Physical sample freshness unknown";
  await vi.waitFor(() => expect(ui.root.textContent).toContain(warning));
  expect(ui.root.querySelector('[aria-label="Gravity history (SG)"][role="img"]')).toBeNull();
  const reads = [ui.calls(history).length, ui.calls(stats).length, ui.calls(lookup).length];
  ui.session.value = {
    ...ui.session.value,
    facts: [{ id: "manual", kind: "gravity_reading", sg_20_20: 1.021, at: manualAt }],
  };
  await nextTick();
  expect(ui.root.textContent).toContain(warning);
  expect(ui.root.querySelector('[aria-label="Gravity history (SG)"][role="img"]')).not.toBeNull();
  expect([ui.calls(history).length, ui.calls(stats).length, ui.calls(lookup).length]).toEqual(
    reads,
  );
});

it("uses the pinned check time for a single zero pressure and keeps its snapshot after corrections", async () => {
  draw.mockClear();
  const snapshotEnd = "2026-12-29T14:32:00Z";
  const reading = { id: "p", kind: "pressure_reading" as const, at, pressure_bar: 0 };
  const entry = {
    id: "end",
    stage: "completed",
    at: snapshotEnd,
    command: "finish",
    skipped: [],
    final_fact: reading,
  };
  const session = shallowRef<Session>({
    id: "portion",
    method: "forced",
    started_at: start,
    ended_at: snapshotEnd,
    process_execution: {
      process: {} as NonNullable<Session["process_execution"]>["process"],
      entries: [entry],
    },
    facts: [reading],
    final_measurements: { pressure_bar: 0 },
  });
  const root = document.body.appendChild(document.createElement("main"));
  const app = createApp({
    setup() {
      provideRecipeScreenUi(
        () =>
          ({
            language: "en",
            config: { time_zone: "UTC" },
            callWS: async () => ({}),
          }) as HomeAssistant,
      );
      return () => h(CarbonationTraces, { session: session.value, regulator: [] });
    },
  });
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  const values = () =>
    [...root.querySelectorAll(".chart-values li")].map((row) => ({
      label: row.textContent?.trim(),
      at: row.querySelector("time")?.dateTime,
    }));
  const final = {
    label: expect.stringMatching(/(?:Final gauge pressure|final_pressure_value) · 0 /),
    at: new Date(at).toISOString(),
  };
  await settleChart();
  expect(values()).toEqual([final]);
  expect(draw).not.toHaveBeenCalled();
  session.value = { ...session.value, final_measurements: { pressure_bar: 0.7, temperature_c: 6 } };
  await nextTick();
  const correction = () => root.querySelector(".corrected-final");
  expect(values()).toEqual([final]);
  expect(correction()?.textContent).toMatch(
    /(?:Corrected final value|corrected_final_value) · 0[.,]7 /,
  );
  expect(correction()?.querySelector("time")).toBeNull();
  expect(draw).not.toHaveBeenCalled();

  await quantity(root, 1);
  expect(values()).toEqual([]);
  expect(correction()?.textContent).toMatch(/ · 6 °C/);
  expect(correction()?.querySelector("time")).toBeNull();

  const sensorReading = {
    ...reading,
    temperature_c: 4,
    temperature_assignment_id: "beer",
    temperature_at: start,
  };
  session.value = {
    ...session.value,
    process_execution: {
      ...session.value.process_execution!,
      entries: [{ ...entry, final_fact: sensorReading }],
    },
    facts: [sensorReading],
    temperature_assignments: [{ id: "beer", source_id: "sensor.beer", started_at: start }],
  };
  await nextTick();
  expect(values()).toEqual([
    {
      label: expect.stringMatching(/ · 4 °C .*sensor\.beer/s),
      at: new Date(start).toISOString(),
    },
  ]);
  expect(correction()?.textContent).toMatch(/ · 6 °C/);
  expect(correction()?.textContent).not.toContain("sensor.beer");
  expect(correction()?.querySelector("time")).toBeNull();
  expect(draw).not.toHaveBeenCalled();

  await quantity(root, 0);
  session.value = { ...session.value, facts: [{ ...reading, pressure_bar: 1 }] };
  await nextTick();
  expect(values()).toEqual([
    { label: expect.stringMatching(/(?:Pressure reading|pressure_reading) · 1 /), at: final.at },
    final,
  ]);
  expect(draw).not.toHaveBeenCalled();
  session.value = { ...session.value, facts: [] };
  await nextTick();
  expect(values()).toEqual([final]);
  expect(draw).not.toHaveBeenCalled();
});
