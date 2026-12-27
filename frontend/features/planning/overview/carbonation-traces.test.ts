// @vitest-environment happy-dom
import type { ApexOptions } from "apexcharts";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { provideRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";
import type { Commands } from "../../../websocket/models.jsonschema";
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
