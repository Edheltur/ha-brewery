<script setup lang="ts">
import { computed, ref, useSlots, useTemplateRef, watch } from "vue";
import type ApexCharts from "apexcharts";
import type { ApexOptions } from "apexcharts";
import { createRegionalNumberFormatter, reportNumberOptions } from "../formatting/quantity-format";
import {
  timeDomain,
  timeTickLabel,
  timeTickPosition,
  timeTicks,
  usesHours,
  type TimeAxisLayout,
} from "./time-axis";
import { samplePchip, type ChartPoint } from "./pchip";

type Annotation = Readonly<{ value: number; label?: string; color?: string; marker?: boolean }>;
type PointAnnotation = Readonly<{ x: number; y: number; label?: string }>;

const props = withDefaults(
  defineProps<{
    points: readonly ChartPoint[];
    mode: "line" | "stepline" | "scatter" | "pchip";
    locale: string;
    numberFormat?: string;
    dark: boolean;
    title: string;
    xLabel: string;
    yLabel: string;
    yUnit?: string;
    yTickUnit?: string;
    automaticYTicks?: boolean;
    valuesLabel: string;
    unavailableLabel: string;
    color: string;
    xMin?: number;
    xTicks?: Readonly<{ stepSize: number; maximumFractionDigits: number }>;
    timeAxis?: Readonly<{ minutes: string; hours: string }>;
    peerTimeLayout?: TimeAxisLayout;
    symmetricY?: boolean;
    pointDetails?: readonly (string | undefined)[];

    xMax?: number;
    showValues?: boolean;
    xAnnotations?: readonly Annotation[];
    yAnnotations?: readonly Annotation[];
    band?: Readonly<{ start: number; end: number; low: number; high: number }>;
    pointAnnotations?: readonly PointAnnotation[];
  }>(),
  { showValues: true },
);

const emit = defineEmits<{ timeLayout: [layout: TimeAxisLayout | undefined] }>();
const host = useTemplateRef<HTMLDivElement>("host");
const timeProbe = useTemplateRef<HTMLSpanElement>("timeProbe");
const labelWidth = ref(0);
const failed = ref(false);
const hasPlotFooter = Boolean(useSlots()["plot-footer"]);
const plotBounds = ref<{ left: number; width: number; containerWidth: number }>();
const hasTimeAxis = computed(() => Boolean(props.timeAxis));
const domain = computed(() => {
  if (!hasTimeAxis.value) return undefined;
  return timeDomain([
    props.xMin ?? 0,
    props.xMax ?? 0,
    ...props.points.map(({ x }) => x),
    ...(props.xAnnotations ?? []).map(({ value }) => value),
    ...(props.pointAnnotations ?? []).map(({ x }) => x),
    ...(props.band ? [props.band.start, props.band.end] : []),
  ]);
});
const hours = computed(() => domain.value !== undefined && usesHours(domain.value));
const timeTitle = computed(() => props.timeAxis?.[hours.value ? "hours" : "minutes"]);
const probeText = computed(() => {
  const { min, max } = domain.value ?? { min: 0, max: 0 };
  return [min, max]
    .map((value) => timeTickLabel(value, hours.value))
    .reduce((longest, label) => (label.length > longest.length ? label : longest));
});
const timeLayout = computed(() => {
  const bounds = plotBounds.value;
  const width = labelWidth.value;
  if (!hasTimeAxis.value || !bounds || !width || width > bounds.containerWidth) return undefined;
  return { ...bounds, labelWidth: width };
});
watch(timeLayout, (value) => emit("timeLayout", value));
const timeLabels = computed(() => {
  const range = domain.value;
  const layout = timeLayout.value;
  if (!range || !layout) return [];
  const layouts = props.peerTimeLayout ? [layout, props.peerTimeLayout] : [layout];
  return timeTicks(range, layouts).map((tick) => ({
    tick,
    ...timeTickPosition(range, layout, tick),
    label: timeTickLabel(tick, hours.value),
  }));
});
const numbers = computed(() =>
  createRegionalNumberFormatter(props.locale, props.numberFormat, { maximumSignificantDigits: 21 }),
);
const axisNumbers = computed(() =>
  createRegionalNumberFormatter(props.locale, props.numberFormat, {
    maximumFractionDigits: 3,
    signDisplay: "negative",
  }),
);
const samples = computed(() => props.points.filter((point) => point.y !== null));
const annotationGroups = computed(() => [
  { axis: props.xLabel, marks: props.xAnnotations ?? [] },
  { axis: props.yLabel, marks: props.yAnnotations ?? [] },
]);

const structure = computed(() => {
  const marker = props.xAnnotations?.some((annotation) => annotation.marker);
  if (!samples.value.length && !props.band && !marker) return undefined;
  // Only numeric axes need a new instance when an optional bound is removed.
  // Time axes always supply both resolved bounds to Apex.
  return JSON.stringify([
    props.mode,
    Boolean(props.band),
    Boolean(marker),
    hasTimeAxis.value
      ? "time"
      : [props.xMin !== undefined, props.xMax !== undefined, props.xTicks !== undefined],
  ]);
});

const chartModel = computed<{ signature: string; options: ApexOptions } | undefined>((previous) => {
  const band = props.band;
  if (!structure.value) return undefined;
  // Include the inputs captured by formatter and tooltip functions.
  const signature = JSON.stringify([
    structure.value,
    props.points,
    props.locale,
    props.numberFormat,
    props.dark,
    props.title,
    props.xLabel,
    props.yLabel,
    props.yUnit,
    props.yTickUnit,
    props.automaticYTicks,
    props.color,
    domain.value ?? [props.xMin, props.xMax, props.xTicks],
    props.symmetricY,
    props.pointDetails,
    props.xAnnotations,
    props.yAnnotations,
    band,
    props.pointAnnotations,
  ]);
  if (previous?.signature === signature) return previous;

  const mode = props.mode;
  const name = props.title;
  const points = props.points.map(({ x, y }) => ({ x, y }));
  const color = props.color;
  const foreground = "var(--primary-text-color, currentColor)";
  const axisLabel = axisNumbers.value.format;
  const xTicks = props.xTicks;
  const xLabel = xTicks
    ? createRegionalNumberFormatter(props.locale, props.numberFormat, {
        maximumFractionDigits: xTicks.maximumFractionDigits,
      }).format
    : axisLabel;
  const timeRange = domain.value;
  const yPrecision = props.yUnit ? reportNumberOptions(props.yUnit) : undefined;
  const yNumber = yPrecision
    ? createRegionalNumberFormatter(props.locale, props.numberFormat, {
        ...yPrecision,
        signDisplay: "negative",
      })
    : undefined;
  const yStep = yPrecision ? 10 ** -yPrecision.maximumFractionDigits : undefined;
  const yLabels = yNumber?.format ?? axisLabel;
  const yTickUnit = props.yTickUnit;
  const annotationLabel = ({ label }: { label?: string }) =>
    label === undefined
      ? undefined
      : { text: label, style: { color: foreground, background: "var(--card-background-color)" } };
  const actualValues = points.flatMap(({ y }) => (y === null ? [] : [y]));
  const targets = [
    ...(props.yAnnotations ?? []).map(({ value }) => value),
    ...(props.pointAnnotations ?? []).map(({ y }) => y),
    ...(band ? [band.low, band.high] : []),
  ];
  const actualMin = Math.min(...actualValues);
  const actualMax = Math.max(...actualValues);
  const min = Math.min(actualMin, ...targets);
  const max = Math.max(actualMax, ...targets);
  const referenceValues = props.yAnnotations?.map((mark) => mark.value) ?? [];
  const scatterRange =
    mode === "scatter" && referenceValues.length
      ? [...samples.value.map((point) => point.y!), ...referenceValues]
      : [];
  const scatterMin = Math.min(...scatterRange);
  const scatterMax = Math.max(...scatterRange);
  const padding = Math.max((scatterMax - scatterMin) * 0.05, Math.abs(scatterMin) * 0.001, 0.001);
  const symmetricLimit = Math.max(yStep ?? 0.01, Math.abs(actualMin), Math.abs(actualMax)) * 1.05;
  const details = props.pointDetails;
  const markers = props.xAnnotations?.filter((mark) => mark.marker) ?? [];
  const detailOffset = mode === "pchip" || band ? 1 : 0;
  const options: ApexOptions & { series: Exclude<ApexOptions["series"], number[] | undefined> } = {
    chart: {
      type: mode === "scatter" ? "scatter" : "line",
      height: 224,
      background: "transparent",
      foreColor: foreground,
      animations: { enabled: false },
      accessibility: { enabled: false },
      toolbar: { show: false },
      zoom: { enabled: false, allowMouseWheelZoom: false },
      selection: { enabled: false },
    },
    series:
      mode === "pchip"
        ? [
            { name, type: "line", data: samplePchip(points) },
            { name, type: "scatter", data: points.filter(({ y }) => y !== null) },
          ]
        : band
          ? [
              {
                type: "rangeArea",
                data: [
                  { x: band.start, y: [band.low, band.high] },
                  { x: band.end, y: [band.low, band.high] },
                ],
              },
              { name, type: "line", data: points },
            ]
          : [{ name, data: points }],
    ...(band ? { fill: { opacity: [0.2, 1] } } : {}),
    colors: [color, color],
    stroke: {
      curve: mode === "stepline" ? "stepline" : "straight",
      width: band ? [0, 2] : mode === "scatter" ? 0 : 2,
    },
    markers: { size: band || mode === "pchip" ? [0, 4] : 4 },
    dataLabels: { enabled: false },
    tooltip: {
      enabled: Boolean(details?.length || markers.length),
      shared: false,
      intersect: true,
      custom: ({ seriesIndex, dataPointIndex }) => {
        const content =
          seriesIndex === detailOffset
            ? details?.[dataPointIndex]
            : seriesIndex === detailOffset + 1
              ? markers[dataPointIndex]?.label
              : undefined;
        if (!content) return null;
        const element = document.createElement("div");
        element.className = "point-details";
        element.textContent = content;
        return element;
      },
    },
    legend: { show: false },
    grid: { borderColor: "var(--divider-color, #888)" },
    theme: { mode: props.dark ? "dark" : "light" },
    xaxis: {
      type: "numeric",
      ...(timeRange
        ? {
            // Keep the numeric plot domain exact. Apex cannot place round steps
            // independently of the endpoints, so the labels use the SVG grid below.
            min: timeRange.min,
            max: timeRange.max === timeRange.min ? timeRange.min + 1 : timeRange.max,
            tickAmount: 1,
            labels: { show: false },
            axisTicks: { show: false },
          }
        : {
            min: props.xMin,
            max: props.xMax,
            stepSize: xTicks?.stepSize,
            title: { text: props.xLabel },
            labels: { formatter: (value) => xLabel(Number(value)) },
          }),
    },
    yaxis: {
      min: min < actualMin ? min : undefined,
      max: max > actualMax ? max : undefined,
      labels: {
        formatter: (tick) => {
          const label = yLabels(tick === 0 ? 0 : tick);
          return yTickUnit ? `${label} ${yTickUnit}` : label;
        },
      },
      ...(props.symmetricY
        ? { min: -symmetricLimit, max: symmetricLimit, forceNiceScale: false }
        : scatterRange.length
          ? { min: scatterMin - padding, max: scatterMax + padding }
          : {}),
    },
    annotations: {
      xaxis:
        props.xAnnotations
          ?.filter((mark) => !mark.marker)
          .map((mark) => ({
            x: mark.value,
            borderColor: mark.color ?? foreground,
          })) ?? [],
      yaxis:
        props.yAnnotations?.map((mark) => ({
          y: mark.value,
          strokeDashArray: 4,
          borderColor: mark.color ?? foreground,
          label: annotationLabel(mark),
        })) ?? [],
      points:
        props.pointAnnotations?.map((mark) => ({
          x: mark.x,
          y: mark.y,
          label: annotationLabel(mark),
          marker: { size: 8, fillColor: "transparent", strokeColor: foreground, strokeWidth: 2 },
        })) ?? [],
    },
  };

  if (markers.length) {
    // Event markers share the observation axis. Position them inside its lower edge.
    const floor = Number.isFinite(min) ? min : 0;
    const span = Number.isFinite(max) ? Math.max(0, max - floor) : 0;
    const inset = Math.max(span * 0.06, Math.abs(floor) * 0.001, 0.001);
    options.yaxis = { ...options.yaxis, min: floor - inset * 2, max: Math.max(floor + inset, max) };
    options.series.push({
      name: "",
      type: "scatter",
      data: markers.map(({ value }) => ({ x: value, y: floor - inset })),
    });
    options.colors = band ? [color, color, foreground] : [color, foreground];
    options.markers = {
      size: band ? [0, 4, 5] : [4, 5],
      shape: band ? ["circle", "circle", "diamond"] : ["circle", "diamond"],
    };
    options.stroke = { ...options.stroke, width: band ? [0, 2, 0] : [2, 0] };
  }
  if (
    !props.automaticYTicks &&
    yStep !== undefined &&
    Number.isFinite(min) &&
    Number.isFinite(max)
  ) {
    const axis = options.yaxis;
    if (axis && !Array.isArray(axis)) {
      const lower = typeof axis.min === "number" ? axis.min : min;
      const upper = typeof axis.max === "number" ? axis.max : max;
      const desired = Math.max(yStep, (upper - lower) / 5);
      const magnitude = 10 ** Math.floor(Math.log10(desired));
      const interval =
        magnitude * ([1, 2, 5].find((factor) => factor * magnitude >= desired) ?? 10);
      // Align bounds to the label step without changing the observation coordinates.
      axis.stepSize = interval;
      axis.min = Math.floor(lower / interval) * interval;
      axis.max = Math.max(axis.min + interval, Math.ceil(upper / interval) * interval);
    }
  }
  return { signature, options };
});

watch(
  [host, structure, timeProbe],
  ([container, kind, probe], _, onCleanup) => {
    failed.value = false;
    if (!container || !kind) {
      plotBounds.value = undefined;
      return;
    }
    const mount = container.ownerDocument.createElement("div");
    container.append(mount);
    let disposed = false;
    let running = false;
    let chart: ApexCharts | undefined;
    let drawn: typeof chartModel.value;
    let mutations: MutationObserver | undefined;
    let resize: ResizeObserver | undefined;

    function measurePlot() {
      if (disposed || (!hasPlotFooter && !probe)) return;
      if (probe) labelWidth.value = probe.getBoundingClientRect().width;
      const grid = mount.querySelector(".apexcharts-gridline")?.getBoundingClientRect();
      const { left: containerLeft, width: containerWidth } = container!.getBoundingClientRect();
      if (!grid?.width) {
        // Keep the last alignment across redraws at the same width. At a new
        // width the unaligned footer can use the container until the grid returns.
        if (plotBounds.value?.containerWidth !== containerWidth) plotBounds.value = undefined;
        return;
      }
      const left = grid.left - containerLeft;
      const previous = plotBounds.value;
      if (
        previous?.left !== left ||
        previous.width !== grid.width ||
        previous.containerWidth !== containerWidth
      ) {
        plotBounds.value = { left, width: grid.width, containerWidth };
      }
    }

    function destroy() {
      chart?.destroy();
      chart = undefined;
    }

    async function draw() {
      if (disposed || running) return;
      running = true;
      try {
        while (!disposed && structure.value === kind) {
          const next = chartModel.value;
          if (!next || next === drawn) break;
          drawn = next;
          try {
            if (chart) {
              await chart.updateOptions(next.options, false, false, false);
            } else {
              const { default: Apex } = await import("./apex");
              if (disposed || structure.value !== kind) break;
              if (next !== chartModel.value) continue;
              chart = new Apex(mount, next.options);
              await chart.render();
            }
            if (!disposed) {
              failed.value = false;
              measurePlot();
            }
          } catch {
            destroy();
            if (!disposed) failed.value = true;
          }
        }
      } finally {
        running = false;
        if (disposed) destroy();
      }
    }

    if (hasPlotFooter || probe) {
      // Apex redraws asynchronously on resize; the SVG grid defines the time labels and footer.
      mutations = new MutationObserver(measurePlot);
      mutations.observe(mount, {
        childList: true,
        subtree: true,
        attributeFilter: ["x1", "x2"],
      });
      resize = new ResizeObserver(measurePlot);
      resize.observe(container);
      if (probe) resize.observe(probe);
    }
    const stopUpdates = watch(chartModel, draw, { flush: "post" });
    onCleanup(() => {
      disposed = true;
      stopUpdates();
      mutations?.disconnect();
      resize?.disconnect();
      if (!running) destroy();
      mount.remove();
    });
    void draw();
  },
  { flush: "post" },
);
</script>

<template>
  <figure class="report-chart" :aria-label="`${title} · ${yLabel} · ${timeTitle ?? xLabel}`">
    <div v-if="structure" class="chart-area">
      <div ref="host" class="plot" aria-hidden="true"></div>
      <p v-if="failed" class="chart-error" role="status">{{ unavailableLabel }}</p>
      <div v-if="timeAxis" class="time-axis" aria-hidden="true">
        <div class="time-labels">
          <span ref="timeProbe" class="time-probe">{{ probeText }}</span>
          <template v-for="{ tick, x, left, label } in timeLabels" :key="tick">
            <span class="time-tick" :style="{ left: x + 'px' }" />
            <span class="time-label" :style="{ left: left + 'px' }">{{ label }}</span>
          </template>
        </div>
        <div class="time-title">{{ timeTitle }}</div>
      </div>
    </div>
    <div
      v-if="hasPlotFooter"
      class="plot-footer"
      :style="
        plotBounds && {
          /* ha-lint-disable-next-line ha-spacing -- Align the overlay with the measured time axis. */
          marginLeft: plotBounds.left + 'px',
          width: plotBounds.width + 'px',
        }
      "
    >
      <slot name="plot-footer" :domain="domain" />
    </div>
    <ha-expansion-panel v-if="samples.length && showValues" :header="valuesLabel">
      <table>
        <caption>
          {{ title }}
        </caption>
        <thead>
          <tr>
            <th scope="col">{{ xLabel }}</th>
            <th scope="col">{{ yLabel }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(sample, index) in samples" :key="index">
            <td>{{ numbers.format(sample.x) }}</td>
            <td>{{ sample.y === null ? "" : numbers.format(sample.y) }}</td>
          </tr>
        </tbody>
      </table>
      <dl v-if="annotationGroups.some(({ marks }) => marks.length)">
        <template v-for="({ axis, marks }, axisIndex) in annotationGroups" :key="axisIndex">
          <div v-for="(mark, index) in marks" :key="index">
            <dt>{{ axis }}<template v-if="mark.label"> — {{ mark.label }}</template></dt>
            <dd>{{ numbers.format(mark.value) }}</dd>
          </div>
        </template>
      </dl>
    </ha-expansion-panel>
  </figure>
</template>

<style scoped>
.report-chart {
  margin: 0;
  min-inline-size: 0;
}
.chart-area {
  position: relative;
}
.chart-error {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  margin: 0;
}
.plot {
  block-size: 224px;
  overflow: hidden;
  touch-action: pan-y pinch-zoom;
}
.time-axis {
  color: var(--primary-text-color);
  line-height: 1.25;
}
.time-labels {
  position: relative;
  min-block-size: 1.5em;
  font-variant-numeric: tabular-nums;
}
.time-probe,
.time-label,
.time-tick {
  position: absolute;
  white-space: nowrap;
}
.time-probe {
  visibility: hidden;
  inline-size: max-content;
}
.time-label {
  top: 0.2em;
}
.time-tick {
  block-size: 0.2em;
  border-inline-start: 1px solid var(--divider-color, #888);
}
.time-title {
  text-align: center;
  overflow-wrap: anywhere;
}
table {
  border-collapse: collapse;
  inline-size: 100%;
  text-align: start;
}
th,
td {
  padding: var(--ha-space-1, 4px);
  text-align: start;
  overflow-wrap: anywhere;
}
.plot :deep(.apexcharts-point-annotation-marker) {
  pointer-events: none;
}
.plot :deep(.point-details) {
  padding: var(--ha-space-2, 8px);
  white-space: pre-line;
  max-inline-size: 15rem;
}
</style>
