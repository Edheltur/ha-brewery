// @vitest-environment happy-dom
import type { ApexOptions } from "apexcharts";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import ReportChart from "./report-chart.vue";

const charts: Chart[] = [];

class Chart {
  readonly rendering = Promise.withResolvers<void>();
  readonly output = document.createElement("span");
  readonly gridLine = document.createElementNS("http://www.w3.org/2000/svg", "line");
  readonly updateOptions = vi.fn(async (_options: ApexOptions) => this);
  readonly destroy = vi.fn(() => this.output.remove());

  constructor(
    host: HTMLElement,
    readonly options: ApexOptions,
  ) {
    this.output.dataset.testChart = "";
    this.output.hidden = true;
    const series = options.series as { data: { y: number }[] }[];
    this.output.textContent = String(series[0].data[0].y);
    this.gridLine.classList.add("apexcharts-gridline");
    host.append(this.output, this.gridLine);
    charts.push(this);
  }

  async render() {
    await this.rendering.promise;
    this.output.hidden = false;
  }
}

function mount(options: Partial<InstanceType<typeof ReportChart>["$props"]> = {}, footer = false) {
  const offset = charts.length;
  const wrapper = document.createElement("div");
  const root = wrapper.attachShadow({ mode: "open" });
  document.body.append(wrapper);
  const props = shallowRef({
    points: [{ x: 1, y: 12.5 }],
    mode: "line" as const,
    locale: "en-US",
    dark: false,
    title: "Cooling",
    color: "#3B51A9",
    xLabel: "Time (min)",
    yLabel: "Temperature (°C)",
    valuesLabel: "Exact values",
    unavailableLabel: "Chart unavailable",
    ...options,
  });
  const app = createApp(() =>
    h(ReportChart, props.value, footer ? { "plot-footer": () => h("span", "Lid history") } : {}),
  );
  app.mount(root.appendChild(document.createElement("div")));
  let mounted = true;
  function unmount() {
    if (mounted) app.unmount();
    mounted = false;
  }
  onTestFinished(() => {
    unmount();
    wrapper.remove();
  });
  return {
    root,
    unmount,
    chart: (index = 0) => charts[offset + index],
    change: (value: number, patch: Partial<typeof props.value> = {}) => {
      props.value = { ...props.value, points: [{ x: 1, y: value }], ...patch };
    },
    visibleChart: () => root.querySelector("[data-test-chart]:not([hidden])")?.textContent,
    measurements: () => Array.from(root.querySelectorAll("tbody td"), (cell) => cell.textContent),
    failure: () => root.querySelector('[role="status"]')?.textContent,
  };
}

async function flush() {
  await nextTick();
  await vi.dynamicImportSettled();
  await nextTick();
}

it("does not construct a chart when unmounted before the deferred import resolves", async () => {
  const loading = Promise.withResolvers<void>();
  const imported = Promise.withResolvers<void>();
  vi.doMock("./apex", async () => {
    loading.resolve();
    await imported.promise;
    return { default: Chart };
  });
  const before = charts.length;
  const card = mount();
  await loading.promise;
  card.unmount();
  imported.resolve();
  await flush();
  expect(charts).toHaveLength(before);
  expect(card.root.querySelector("figure")).toBeNull();
});

async function ready(options?: Parameters<typeof mount>[0], footer = false) {
  vi.doMock("./apex", () => ({ default: Chart }));
  const card = mount(options, footer);
  await flush();
  return card;
}

it("exposes both annotation axes and exact localized coordinates alongside the measurements", async () => {
  const card = await ready({
    locale: "ru-RU",
    xAnnotations: [{ value: 1.234567, label: "Долив" }],
    yAnnotations: [{ value: 19.876543, label: "Цель" }, { value: 17.25 }],
  });
  const details = card.root.querySelector("ha-expansion-panel")!;
  details.expanded = true;
  expect(details.closest('[aria-hidden="true"]')).toBeNull();
  expect(Array.from(details.querySelectorAll("dt, dd"), (node) => node.textContent)).toEqual([
    "Time (min) — Долив",
    "1,234567",
    "Temperature (°C) — Цель",
    "19,876543",
    "Temperature (°C)",
    "17,25",
  ]);
  expect(card.measurements()).toEqual(["1", "12,5"]);
  card.chart().rendering.resolve();
  await flush();
});

it("hides the built-in values only when explicitly disabled while still rendering the chart", async () => {
  const card = await ready({ showValues: false });
  card.chart().rendering.resolve();
  await flush();
  expect(card.visibleChart()).toBe("12.5");
  expect(card.root.querySelector("ha-expansion-panel")).toBeNull();
  expect(card.measurements()).toEqual([]);
});

it.each([
  ["comma_decimal", "1,234.56789", "1,234.568"],
  ["none", "1234.56789", "1234.568"],
])(
  "uses HA's %s number format for axes, observations and references",
  async (numberFormat, exact, rounded) => {
    const card = await ready({
      locale: "ru-RU",
      numberFormat,
      points: [{ x: 1234.56789, y: 1234.56789 }],
      yAnnotations: [{ value: 1234.56789 }],
    });
    expect(card.measurements()).toEqual([exact, exact]);
    expect(card.root.querySelector("ha-expansion-panel dd")?.textContent).toBe(exact);
    const options = card.chart().options;
    const axis = options.yaxis;
    if (!axis || Array.isArray(axis)) throw new Error("Expected a single numeric axis");
    expect(options.xaxis?.labels?.formatter?.("1234.56789")).toBe(rounded);
    expect(axis.labels?.formatter?.(1234.56789)).toBe(rounded);
    card.chart().rendering.resolve();
    await flush();
  },
);

it("passes independent scatter observations and the applied reference to ApexCharts", async () => {
  const points = [
    { x: 1, y: 1.08 },
    { x: 2, y: 1.09 },
  ];
  const card = await ready({ mode: "scatter", points, yAnnotations: [{ value: 1.04 }] });
  expect(card.chart().options.chart?.type).toBe("scatter");
  expect(card.chart().options.series).toEqual([{ name: "Cooling", data: points }]);
  expect(card.chart().options.annotations?.yaxis?.[0]?.y).toBe(1.04);
  expect(card.chart().options.stroke?.width).toBe(0);
  expect(card.chart().options.yaxis).toEqual(
    expect.objectContaining({ min: expect.any(Number), max: expect.any(Number) }),
  );
  const axis = card.chart().options.yaxis;
  if (!axis || Array.isArray(axis)) throw new Error("Expected a single numeric axis");
  expect(axis.min).toBeLessThan(1.04);
  expect(axis.max).toBeGreaterThan(1.09);
  card.chart().rendering.resolve();
  await flush();
});

it("cleans up a replaced pending render without replacing the new chart", async () => {
  const card = await ready();
  const old = card.chart();
  card.change(18.25, { mode: "pchip" });
  await flush();
  card.chart(1).rendering.resolve();
  await flush();
  expect(card.visibleChart()).toBe("18.25");
  old.rendering.resolve();
  await flush();
  expect(old.destroy).toHaveBeenCalledTimes(1);
  expect(old.output.isConnected).toBe(false);
  expect(card.visibleChart()).toBe("18.25");
  expect(card.measurements()).toEqual(["1", "18.25"]);
});

it("cleans up when a render settles after unmount", async () => {
  const card = await ready();
  const chart = card.chart();
  card.unmount();
  expect(chart.output.isConnected).toBe(false);
  chart.rendering.resolve();
  await flush();
  expect(chart.destroy).toHaveBeenCalledTimes(1);
  expect(card.root.querySelector("[data-test-chart]")).toBeNull();
});

it("ignores an obsolete render failure after a newer chart succeeds", async () => {
  const card = await ready();
  const old = card.chart();
  card.change(20.25, { mode: "scatter" });
  await flush();
  card.chart(1).rendering.resolve();
  await flush();
  old.rendering.reject(new Error("Obsolete render"));
  await flush();
  expect(old.destroy).toHaveBeenCalledTimes(1);
  expect(card.failure()).toBeUndefined();
  expect(card.visibleChart()).toBe("20.25");
  expect(card.measurements()).toEqual(["1", "20.25"]);
});

it("keeps exact measurements available through a render failure and recovers on new data", async () => {
  const card = await ready();
  const bad = card.chart();
  bad.rendering.reject(new Error("Render failed"));
  await flush();
  expect(bad.destroy).toHaveBeenCalledTimes(1);
  expect(card.failure()).toBe("Chart unavailable");
  expect(card.visibleChart()).toBeUndefined();
  expect(card.measurements()).toEqual(["1", "12.5"]);

  card.change(22.75);
  await flush();
  card.chart(1).rendering.resolve();
  await flush();
  expect(card.failure()).toBeUndefined();
  expect(card.visibleChart()).toBe("22.75");
  expect(card.measurements()).toEqual(["1", "22.75"]);
});

it("destroys the first chart while the second Shadow Root retains its own chart and data", async () => {
  const first = await ready();
  const second = await ready({ points: [{ x: 7, y: 25.75 }] });
  first.chart().rendering.resolve();
  second.chart().rendering.resolve();
  await flush();
  expect(first.visibleChart()).toBe("12.5");
  expect(second.visibleChart()).toBe("25.75");

  first.unmount();
  expect(first.chart().destroy).toHaveBeenCalledTimes(1);
  expect(first.root.querySelector("[data-test-chart]")).toBeNull();
  expect(second.chart().destroy).not.toHaveBeenCalled();
  expect(second.visibleChart()).toBe("25.75");
  expect(second.measurements()).toEqual(["7", "25.75"]);
});

it("aligns a plot footer with the actual grid after narrow-layout redraws", async () => {
  const card = await ready({}, true);
  const chart = card.chart();
  let grid = new DOMRect(48, 0, 252, 0);
  vi.spyOn(chart.gridLine, "getBoundingClientRect").mockImplementation(() => grid);
  chart.rendering.resolve();
  await flush();
  const footer = card.root.querySelector<HTMLElement>(".plot-footer")!;
  expect(footer.style.marginLeft).toBe("48px");
  expect(footer.style.width).toBe("252px");
  expect(footer.textContent).toBe("Lid history");

  grid = new DOMRect(52, 0, 288, 0);
  chart.gridLine.setAttribute("x2", "288");
  await vi.waitFor(() => {
    expect(footer.style.marginLeft).toBe("52px");
    expect(footer.style.width).toBe("288px");
  });
  card.unmount();
  expect(card.root.querySelector(".plot-footer")).toBeNull();
});

it("draws the pH target between the mash boundaries, keeping the recorded points", async () => {
  const points = [
    { x: 7, y: 5.85 },
    { x: 88, y: 5.61 },
  ];
  const panel = mount({ points, band: { start: 20, end: 70, low: 5.2, high: 5.6 } });
  await vi.waitFor(() => expect(panel.chart()).toBeDefined());
  expect(panel.chart().options.series).toEqual([
    {
      type: "rangeArea",
      data: [
        { x: 20, y: [5.2, 5.6] },
        { x: 70, y: [5.2, 5.6] },
      ],
    },
    { name: "Cooling", type: "line", data: points },
  ]);
});

it("mounts the mash band without inventing pH samples", async () => {
  const panel = await ready({
    points: [],
    band: { start: 20, end: 70, low: 5.2, high: 5.6 },
  });
  const series = panel.chart().options.series;
  expect(series).toEqual([
    {
      type: "rangeArea",
      data: [
        { x: 20, y: [5.2, 5.6] },
        { x: 70, y: [5.2, 5.6] },
      ],
    },
    { name: "Cooling", type: "line", data: [] },
  ]);
  panel.chart().rendering.resolve();
  await flush();
  expect(panel.visibleChart()).toBe("5.2,5.6");
  expect(panel.measurements()).toEqual([]);
});

it("updates the existing density plot with the new scale and tooltip data", async () => {
  const card = await ready({ pointDetails: ["12.5 °P"] });
  const chart = card.chart();
  chart.rendering.resolve();
  await flush();
  for (const [unit, y, label, og] of [
    ["sg", 1.05, "1.050 SG", 1.05],
    ["plato", 12.5, "12.5 °P", 12.6],
  ] as const) {
    const target = { x: 1, y: og, label: "OG" };
    card.change(y, {
      yUnit: unit,
      yLabel: unit,
      pointDetails: [label],
      pointAnnotations: [target],
    });
    await vi.waitFor(() => {
      const updated = chart.updateOptions.mock.lastCall?.[0];
      expect(updated?.series).toEqual([{ name: "Cooling", data: [{ x: 1, y }] }]);
      expect(updated?.annotations?.points?.[0]).toMatchObject({
        x: target.x,
        y: og,
        marker: { fillColor: "transparent" },
      });
      const tooltip = updated?.tooltip?.custom;
      if (typeof tooltip !== "function") throw new Error("Missing custom tooltip");
      expect(
        tooltip({ seriesIndex: 0, dataPointIndex: 0 } as Parameters<typeof tooltip>[0]),
      ).toHaveProperty("textContent", label);
      const axis = updated?.yaxis;
      if (!axis || Array.isArray(axis)) throw new Error("Missing numeric axis");
      expect(axis.labels?.formatter?.(y)).toBe(label.split(" ")[0]);
    });
  }
  expect(card.chart(1)).toBeUndefined();
  expect(chart.destroy).not.toHaveBeenCalled();
  expect(card.measurements()).toEqual(["1", "12.5"]);
});

it("labels an Apex floating-point residual at the zero tick as zero", async () => {
  const card = await ready({ yUnit: "l_per_hour" });
  const axis = card.chart().options.yaxis;
  if (!axis || Array.isArray(axis)) throw new Error("Missing numeric axis");
  expect(axis.labels?.formatter?.(-2.220446049250313e-16)).toBe("0");
  expect(axis.labels?.formatter?.(0.1)).toBe("0.1");
});

it("serializes data changes during render and update, skipping equal inputs", async () => {
  const card = await ready();
  const chart = card.chart();
  card.change(18);
  await flush();
  expect(chart.updateOptions).not.toHaveBeenCalled();
  const firstUpdate = Promise.withResolvers<Chart>();
  chart.updateOptions.mockReturnValueOnce(firstUpdate.promise);
  chart.rendering.resolve();
  await flush();
  expect(chart.updateOptions).toHaveBeenCalledTimes(1);
  card.change(19);
  await flush();
  card.change(20);
  await flush();
  expect(chart.updateOptions).toHaveBeenCalledTimes(1);
  firstUpdate.resolve(chart);
  await flush();
  expect(chart.updateOptions).toHaveBeenCalledTimes(2);
  expect(chart.updateOptions.mock.lastCall?.[0].series).toEqual([
    { name: "Cooling", data: [{ x: 1, y: 20 }] },
  ]);
  card.change(20);
  await flush();
  expect(chart.updateOptions).toHaveBeenCalledTimes(2);
  expect(card.chart(1)).toBeUndefined();
});

it("keeps the footer and values during a failed update and recovers on new input", async () => {
  const card = await ready({}, true);
  const old = card.chart();
  old.rendering.resolve();
  await flush();
  const footer = card.root.querySelector(".plot-footer");
  old.updateOptions.mockRejectedValueOnce(new Error("Update failed"));
  card.change(18);
  await flush();
  expect(old.destroy).toHaveBeenCalledTimes(1);
  expect(card.failure()).toBe("Chart unavailable");
  expect(card.measurements()).toEqual(["1", "18"]);
  expect(card.root.querySelector(".plot-footer")).toBe(footer);
  card.change(19);
  await flush();
  card.chart(1).rendering.resolve();
  await flush();
  expect(card.failure()).toBeUndefined();
  expect(card.visibleChart()).toBe("19");
});

it("centres instrument disagreement on zero without rounding observations", async () => {
  const points = [
    { x: 12.3456789, y: -0.12345678 },
    { x: 13.1234567, y: 0.04567891 },
    { x: 14.2345678, y: 0 },
  ];
  const card = await ready({
    mode: "scatter",
    symmetricY: true,
    xMin: 12,
    xMax: 15,
    xTicks: { stepSize: 1, maximumFractionDigits: 1 },
    pointDetails: ["first", "second", "third"],
    points,
    yAnnotations: [{ value: 0 }],
  });
  const options = card.chart().options;
  expect(options.xaxis).toMatchObject({ min: 12, max: 15, stepSize: 1 });
  expect(options.xaxis?.labels?.formatter?.("12.3456789")).toBe("12.3");
  const tooltip = options.tooltip?.custom;
  if (typeof tooltip !== "function") throw new Error("Missing scatter tooltip");
  expect(
    tooltip({ seriesIndex: 0, dataPointIndex: 1 } as Parameters<typeof tooltip>[0]),
  ).toHaveProperty("textContent", "second");
  expect(options.series).toEqual([{ name: "Cooling", data: points }]);
  expect(options.annotations?.yaxis?.[0]?.y).toBe(0);
  const axis = options.yaxis;
  if (!axis || Array.isArray(axis)) throw new Error("Expected a single numeric axis");
  expect(axis.min).toBe(-axis.max!);
  expect(axis.max).toBeGreaterThan(0.12345678);
  card.chart().rendering.resolve();
  await flush();
});
