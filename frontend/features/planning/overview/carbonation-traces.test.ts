// @vitest-environment happy-dom
import type { ApexOptions } from "apexcharts";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { provideRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";
import type { Commands } from "../../../websocket/models.jsonschema";
import type { HomeAssistant } from "../../../websocket/home-assistant";
import { useFermentationLookup } from "../../fermentation/fermentation-data";
import CarbonationTraces from "./carbonation-traces.vue";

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

  const off = "2026-12-26T07:10:00Z";
  const on = "2026-12-26T07:30:00Z";
  regulator.value = [
    { started_at: started, ended_at: off, pressure_bar: 1.5 },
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
        { x: Date.parse(started), y: 1.5 },
        { x: Date.parse(off), y: 1.5 },
        { x: Date.parse(off), y: null },
        { x: Date.parse(on), y: 2 },
        { x: Date.parse("2026-12-26T08:00:00Z"), y: 2 },
      ],
    }),
  ]);

  regulator.value = [];
  await nextTick();
  expect(root.querySelector('[role="img"]')).toBeNull();
  expect(root.querySelector("time")?.dateTime).toBe("2026-12-26T07:20:00.000Z");
});

type Session = NonNullable<Commands["brewery/carbonation/save"]["request"]["session"]>;
const start = "2026-12-26T07:00:00.000Z";
const at = "2026-12-26T07:20:00.000Z";
const finish = "2026-12-26T09:00:00.000Z";
const entity = "sensor.a_sg";
const history = "history/history_during_period";
const stats = "recorder/statistics_during_period";
const lookup = "fermentation/batches";
const manual = {
  name: "Manual SG 20/20",
  type: "scatter",
  data: [{ x: Date.parse(at), y: 1.021 }],
};
const detailed = {
  name: "Recorded states",
  type: "scatter",
  data: [{ x: Date.parse(at), y: 1.019 }],
};
const raw = { [entity]: [{ lu: Date.parse(at) / 1000, s: "1.019" }] };
const bucket = { start: Date.parse(start), end: Date.parse(start) + 3600000, mean: 1.024 };

function mountGravity(independentContext = false) {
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
    facts: [{ id: "manual", kind: "gravity_reading", sg_20_20: 1.021, at }],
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
          !independentContext && visible.value && exact.value
            ? [{ id: "anchor", fermentation_batch_id: exact.value, fermentation_entry_id: "entry" }]
            : [],
        true,
      );
      return () =>
        visible.value
          ? h(CarbonationTraces, {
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
    state,
  };
}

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
  await vi.waitFor(() => expect(ui.series()).toEqual([manual]));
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
    await vi.waitFor(() => expect(ui.series()).toEqual([manual]));
    const before = draw.mock.calls.length;
    finalGate.resolve({ batches: [], recorder: true });
    await settleChart();
    await vi.waitFor(() => expect(ui.series()).toEqual([manual]));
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
      expect(ui.series()).toEqual([manual]);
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
    if (change === "session") ui.session.value = { ...ui.session.value, id: "next" };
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

    const expected = change === "denied" ? [manual] : [manual, detailed];
    await vi.waitFor(() => expect(ui.series()).toEqual(expected));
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
