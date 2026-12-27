<script setup lang="ts">
import { computed, shallowRef, useTemplateRef, watch } from "vue";
import type ApexCharts from "apexcharts";
import type { ApexOptions } from "apexcharts";
import { useRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";
import type { Commands } from "../../../websocket/models.jsonschema";
import { assignedTemperature, type Point } from "./carbonation-history";

type Session = NonNullable<Commands["brewery/carbonation/save"]["request"]["session"]>;
type Trace = { name: string; data: Point[]; type: "line" | "scatter" };
type RegulatorInterval = NonNullable<
  Commands["brewery/carbonation/get"]["result"]["regulator_intervals"]
>[string][number];
const props = defineProps<{ session: Session; regulator: RegulatorInterval[] }>();
const { hass, i18n } = useRecipeScreenUi();
const t = (key: string) => i18n.value.translateDynamic(`carbonation.${key}`) ?? key;
const pressureHost = useTemplateRef<HTMLElement>("pressureHost");
const temperatureHost = useTemplateRef<HTMLElement>("temperatureHost");
const temperatures = shallowRef<Trace[]>([]);
const pressure = computed<Trace[]>(() => {
  const facts = props.session.facts ?? [];
  const points = (kind: "pressure_reading" | "spunding_setting") =>
    facts.flatMap((fact) =>
      fact.kind === kind && fact.pressure_bar !== undefined
        ? [{ x: Date.parse(fact.at), y: fact.pressure_bar }]
        : [],
    );
  return [
    {
      name: t("regulator_setting"),
      data: props.regulator.flatMap((interval, index) => {
        const x = Date.parse(interval.ended_at);
        const next = props.regulator[index + 1];
        const span: Point[] = [
          { x: Date.parse(interval.started_at), y: interval.pressure_bar },
          { x, y: interval.pressure_bar },
        ];
        if (next && Date.parse(next.started_at) > x) span.push({ x, y: null });
        return span;
      }),
      type: "line",
    },
    { name: t("spunding_setting"), data: points("spunding_setting"), type: "scatter" },
    { name: t("pressure_reading"), data: points("pressure_reading"), type: "scatter" },
  ].filter((series): series is Trace => series.data.some((point) => point.y !== null));
});
watch(
  [
    () => props.session.temperature_assignments,
    () => props.session.ended_at,
    () => Boolean(hass.value),
  ],
  ([assignments, end], _previous, cleanup) => {
    temperatures.value = [];
    if (!hass.value || !assignments?.length) return;
    let current = true;
    cleanup(() => {
      current = false;
    });
    const owner = hass.value;
    void Promise.all(
      assignments.map(async (assignment) => {
        const { raw, hourly } = await assignedTemperature(owner, assignment, end);
        return [
          {
            name: `${assignment.source_id} · ${t("recorder_detail")}`,
            data: raw,
            type: "scatter",
          } as const,
          {
            name: `${assignment.source_id} · ${t("recorder_hourly")}`,
            data: hourly,
            type: "scatter",
          } as const,
        ];
      }),
    ).then((rows) => {
      if (current)
        temperatures.value = rows
          .flat()
          .filter((trace) => trace.data.some((point) => point.y !== null));
    });
  },
  { immediate: true },
);

function renderTrace(host: typeof pressureHost, series: () => Trace[], unit: string) {
  watch(
    [host, series, () => hass.value?.themes?.darkMode],
    ([node, data, dark], _previous, cleanup) => {
      if (!node || !data.length) return;
      let current = true;
      let chart: ApexCharts | undefined;
      cleanup(() => {
        current = false;
        chart?.destroy();
      });
      void import("../../../shared/charts/apex")
        .then(async ({ default: Apex }) => {
          if (!current) return;
          const config: ApexOptions = {
            chart: {
              type: "line",
              height: 236,
              toolbar: { show: false },
              animations: { enabled: false },
              background: "transparent",
            },
            theme: { mode: dark ? "dark" : "light" },
            dataLabels: { enabled: false },
            series: data,
            xaxis: { type: "datetime" },
            yaxis: { title: { text: unit }, decimalsInFloat: 2 },
            stroke: { width: 2, curve: "straight" },
            markers: { size: 3 },
            tooltip: { shared: false, x: { format: "dd MMM HH:mm" } },
          };
          chart = new Apex(node, config);
          await chart.render();
        })
        .catch(() => {});
    },
    { flush: "post", immediate: true },
  );
}
renderTrace(pressureHost, () => pressure.value, "bar");
renderTrace(temperatureHost, () => temperatures.value, "°C");
</script>

<template>
  <div v-if="pressure.length" ref="pressureHost" :aria-label="t('pressure')" role="img"></div>
  <template v-if="session.temperature_assignments?.length">
    <h5>{{ t("telemetry") }}</h5>
    <div
      v-if="temperatures.length"
      ref="temperatureHost"
      :aria-label="t('telemetry')"
      role="img"
    ></div>
    <p v-else>{{ t("telemetry_missing") }}</p>
  </template>
</template>
