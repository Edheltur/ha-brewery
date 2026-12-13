<script setup lang="ts">
import { computed, ref, useSlots, useTemplateRef, watchEffect } from "vue";
import type { ApexOptions } from "apexcharts";
import { createRegionalNumberFormatter } from "../quantity-format";
import { samplePchip, type ChartPoint } from "./pchip";

type Annotation = Readonly<{ value: number; label?: string; color?: string }>;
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
    valuesLabel: string;
    unavailableLabel: string;
    color?: string;
    xMin?: number;
    xMax?: number;
    showValues?: boolean;
    xAnnotations?: readonly Annotation[];
    yAnnotations?: readonly Annotation[];
    band?: Readonly<{ start: number; end: number; low: number; high: number }>;
    pointAnnotations?: readonly PointAnnotation[];
  }>(),
  { showValues: true },
);

const host = useTemplateRef<HTMLDivElement>("host");
const failed = ref(false);
const hasPlotFooter = Boolean(useSlots()["plot-footer"]);
const plotBounds = ref<{ left: number; width: number }>();
const numbers = computed(() =>
  createRegionalNumberFormatter(props.locale, props.numberFormat, { maximumSignificantDigits: 21 }),
);
const axisNumbers = computed(() =>
  createRegionalNumberFormatter(props.locale, props.numberFormat, { maximumFractionDigits: 3 }),
);
const samples = computed(() => props.points.filter((point) => point.y !== null));
const annotationGroups = computed(() => [
  { axis: props.xLabel, marks: props.xAnnotations ?? [] },
  { axis: props.yLabel, marks: props.yAnnotations ?? [] },
]);

watchEffect(
  (onCleanup) => {
    failed.value = false;
    plotBounds.value = undefined;
    const container = host.value;
    const band = props.band;
    if (!container || (!samples.value.length && !band)) return;

    const mode = props.mode;
    const name = props.title;
    const points = props.points.map(({ x, y }) => ({ x, y }));
    const color = props.color ?? "var(--primary-color, #147d81)";
    const foreground = "var(--primary-text-color, currentColor)";
    const axisLabel = axisNumbers.value.format;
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
    const options: ApexOptions = {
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
      tooltip: { enabled: false },
      legend: { show: false },
      grid: { borderColor: "var(--divider-color, #888)" },
      theme: { mode: props.dark ? "dark" : "light" },
      xaxis: {
        type: "numeric",
        min: props.xMin,
        max: props.xMax,
        title: { text: props.xLabel },
        labels: { formatter: (value) => axisLabel(Number(value)) },
      },
      yaxis: {
        min: min < actualMin ? min : undefined,
        max: max > actualMax ? max : undefined,
        title: { text: props.yLabel },
        labels: { formatter: axisLabel },
        ...(scatterRange.length ? { min: scatterMin - padding, max: scatterMax + padding } : {}),
      },
      annotations: {
        xaxis: props.xAnnotations?.map((mark) => ({
          x: mark.value,
          borderColor: mark.color ?? foreground,
          label: annotationLabel(mark),
        })),
        yaxis: props.yAnnotations?.map((mark) => ({
          y: mark.value,
          strokeDashArray: 4,
          borderColor: mark.color ?? foreground,
          label: annotationLabel(mark),
        })),
        points: props.pointAnnotations?.map((mark) => ({
          x: mark.x,
          y: mark.y,
          label: annotationLabel(mark),
          marker: { size: 5, fillColor: "transparent", strokeColor: foreground },
        })),
      },
    };

    const mount = container.ownerDocument.createElement("div");
    container.append(mount);
    let disposed = false;
    let destroy: (() => void) | undefined;
    let mutations: MutationObserver | undefined;
    let resize: ResizeObserver | undefined;
    function alignFooter() {
      if (disposed) return;
      // The horizontal grid line spans the real numeric plot, not the card.
      const grid = Array.from(mount.querySelectorAll(".apexcharts-gridline"), (line) =>
        line.getBoundingClientRect(),
      ).find(({ width }) => width > 0);
      plotBounds.value = grid
        ? { left: grid.left - container!.getBoundingClientRect().left, width: grid.width }
        : undefined;
    }
    onCleanup(() => {
      disposed = true;
      mutations?.disconnect();
      resize?.disconnect();
      destroy?.();
      mount.remove();
    });

    void import("./apex")
      .then(async ({ default: ApexCharts }) => {
        if (disposed) return;
        const chart = new ApexCharts(mount, options);
        try {
          await chart.render();
        } catch (error) {
          chart.destroy();
          throw error;
        }
        if (disposed) chart.destroy();
        else {
          destroy = () => chart.destroy();
          if (hasPlotFooter) {
            alignFooter();
            // Apex redraws asynchronously on resize; observe its new SVG geometry.
            mutations = new MutationObserver(alignFooter);
            mutations.observe(mount, { childList: true, subtree: true, attributes: true });
            resize = new ResizeObserver(alignFooter);
            resize.observe(container);
          }
        }
      })
      .catch(() => {
        if (!disposed) failed.value = true;
      });
  },
  { flush: "post" },
);
</script>

<template>
  <figure class="report-chart">
    <figcaption>{{ title }} · {{ yLabel }}</figcaption>
    <div v-if="samples.length || band" ref="host" class="plot" aria-hidden="true"></div>
    <div
      v-if="plotBounds && hasPlotFooter"
      class="plot-footer"
      :style="{ marginLeft: plotBounds.left + 'px', width: plotBounds.width + 'px' }"
    >
      <slot name="plot-footer" />
    </div>
    <p v-if="failed" role="status">{{ unavailableLabel }}</p>
    <details v-if="samples.length && showValues">
      <summary>{{ valuesLabel }}</summary>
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
    </details>
  </figure>
</template>

<style scoped>
.report-chart {
  margin: 0;
  min-inline-size: 0;
}
.plot {
  overflow: hidden;
  touch-action: pan-y pinch-zoom;
}
table {
  border-collapse: collapse;
  inline-size: 100%;
  text-align: start;
}
th,
td {
  padding: 0.25rem;
  text-align: start;
  overflow-wrap: anywhere;
}
</style>
