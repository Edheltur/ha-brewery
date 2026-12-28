<script setup lang="ts">
import { computed, shallowRef, useTemplateRef, watch } from "vue";
import type ApexCharts from "apexcharts";
import type { ApexOptions } from "apexcharts";
import { useRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";
import { createQuantityFormatter } from "../../../shared/formatting/quantity-format";
import { formatDateTime } from "../../../shared/formatting/date-time-format";
import { callBreweryWS } from "../../../websocket/home-assistant";
import type { Commands } from "../../../websocket/models.jsonschema";
import {
  exactFermentation,
  type useFermentationLookup,
} from "../../fermentation/fermentation-data";
import {
  assignedTemperature,
  gravityWindow,
  recordedGravity,
  type Point,
} from "./carbonation-history";

type Session = NonNullable<Commands["brewery/carbonation/save"]["request"]["session"]>;
type Trace = { name: string; data: Point[]; type: "line" | "scatter" };
type RegulatorInterval = NonNullable<
  Commands["brewery/carbonation/get"]["result"]["regulator_intervals"]
>[string][number];
const props = defineProps<{
  session: Session;
  regulator: RegulatorInterval[];
  fermentationId?: string;
  fermentations?: ReturnType<typeof useFermentationLookup>["data"]["value"]["batches"];
  recorder?: boolean;
  recheckFermentation?: ReturnType<typeof useFermentationLookup>["recheck"];
}>();
const { hass, i18n, language, numberFormat } = useRecipeScreenUi();
const t = (key: string) => i18n.value.translateDynamic(`carbonation.${key}`) ?? key;
const pressureHost = useTemplateRef<HTMLElement>("pressureHost");
const gravityHost = useTemplateRef<HTMLElement>("gravityHost");
const sgSource = computed(() =>
  props.session.method === "spunding"
    ? exactFermentation(props.fermentations ?? [], props.fermentationId, "sg")
    : undefined,
);
const reconnect = shallowRef(0);
watch(
  () => hass.value?.connection,
  (connection, _, cleanup) => {
    const ready = () => {
      reconnect.value++;
    };
    connection?.addEventListener("ready", ready);
    cleanup(() => connection?.removeEventListener("ready", ready));
  },
  { immediate: true, flush: "sync" },
);
const gravity = shallowRef<Awaited<ReturnType<typeof recordedGravity>>>();
const gravitySeries = computed<Trace[]>(() =>
  [
    {
      name: t("gravity_manual"),
      type: "scatter",
      data: (props.session.facts ?? []).flatMap((fact) =>
        fact.kind === "gravity_reading" && fact.sg_20_20 !== undefined
          ? [{ x: Date.parse(fact.at), y: fact.sg_20_20 }]
          : [],
      ),
    },
    { name: t("recorder_detail"), type: "scatter", data: gravity.value?.raw ?? [] },
    { name: t("recorder_hourly"), type: "scatter", data: gravity.value?.hourly ?? [] },
  ].filter((trace): trace is Trace => trace.data.length > 0),
);

watch(
  [
    () => hass.value?.connection,
    () => reconnect.value,
    () => props.recorder,
    () => hass.value?.user?.id,
    () => hass.value?.user?.is_admin,
    () => props.session.id,
    () => props.session.started_at,
    () => props.session.ended_at,
    () => props.fermentationId,
    () => sgSource.value?.entity,
    () => sgSource.value?.batch.start,
    () => sgSource.value?.batch.end,
    () => sgSource.value?.batch.device,
    () => hass.value?.states?.[sgSource.value?.batch.roles.start ?? ""]?.state,
    () => hass.value?.states?.[sgSource.value?.batch.roles.end ?? ""]?.state,
    () => Boolean(sgSource.value && hass.value?.states?.[sgSource.value.entity]),
  ],
  (_, _previous, cleanup) => {
    gravity.value = undefined;
    const source = sgSource.value;
    const client = hass.value;
    const connection = client?.connection;
    const recheck = props.recheckFermentation;
    if (
      !props.recorder ||
      !source ||
      !recheck ||
      !client?.states?.[source.entity] ||
      connection?.connected === false
    )
      return;
    const id = source.entity;
    const batch = source.batch;
    let current = true;
    let busy = false;
    let dirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const authorized = async () => {
      if (!current) return false;
      const response = await recheck(() => current);
      const resolved = exactFermentation(response?.batches ?? [], batch.id, "sg");
      return (
        current &&
        response?.recorder === true &&
        resolved?.entity === id &&
        resolved.batch.device === batch.device &&
        resolved.batch.start === batch.start &&
        resolved.batch.end === batch.end
      );
    };
    const refresh = async () => {
      timer = undefined;
      const window = gravityWindow(props.session, batch, Date.now());
      if (!window) return;
      busy = true;
      dirty = false;
      const points = await recordedGravity(client, id, window, authorized, () => current);
      busy = false;
      if (!current) return;
      gravity.value = points;
      if (dirty) schedule();
    };
    const schedule = () => {
      dirty = true;
      if (!busy && timer === undefined) timer = setTimeout(refresh, 30_000);
    };
    const stop = watch(
      () => hass.value?.states?.[id]?.last_updated,
      () => {
        if (!props.session.ended_at && (batch.end == null || batch.end * 1000 > Date.now()))
          schedule();
      },
    );
    const disconnect = () => {
      current = false;
      gravity.value = undefined;
      clearTimeout(timer);
    };
    connection?.addEventListener("disconnected", disconnect);
    cleanup(() => {
      disconnect();
      stop();
      connection?.removeEventListener("disconnected", disconnect);
    });
    void refresh();
  },
  { immediate: true, flush: "sync" },
);

const temperatureHost = useTemplateRef<HTMLElement>("temperatureHost");
const temperatures = shallowRef<Trace[]>([]);
const manualTemperatures = computed<Trace>(() => ({
  name: t("manual_temperature_trace"),
  type: "scatter",
  data: (props.session.facts ?? []).flatMap((fact) =>
    fact.temperature_c === undefined
      ? []
      : [{ x: Date.parse(fact.temperature_at ?? fact.at), y: fact.temperature_c }],
  ),
}));
const temperatureSeries = computed(() => [
  ...(manualTemperatures.value.data.length ? [manualTemperatures.value] : []),
  ...temperatures.value,
]);
const recommendations = shallowRef<Point[]>([]);
watch(
  [temperatureSeries, () => props.session.target_vols, () => Boolean(hass.value)],
  ([series, target], _previous, cleanup) => {
    recommendations.value = [];
    if (!hass.value || target === undefined) return;
    const points = series
      .flatMap((trace) => trace.data)
      .filter((point): point is { x: number; y: number } => point.y !== null)
      .sort((a, b) => a.x - b.x);
    if (!points.length) return;
    const client = hass.value;
    let active = true;
    cleanup(() => {
      active = false;
    });
    // Bound the density of the plotted recommendation without changing the saved measurements.
    const every = Math.ceil(points.length / 255);
    const picked = points.filter(
      (_point, index) => index % every === 0 || index === points.length - 1,
    );
    void callBreweryWS(client, {
      type: "brewery/carbonation/calculate",
      target_vols: target,
      temperatures_c: picked.map(({ y }) => y),
    }).then(
      (result) => {
        if (active && result.pressure_series_bar)
          recommendations.value = picked.map(({ x }, index) => ({
            x,
            y: result.pressure_series_bar?.[index] ?? null,
          }));
      },
      () => {},
    );
  },
  { immediate: true },
);

const additions = computed(() =>
  (props.session.facts ?? []).flatMap((fact) =>
    fact.kind === "co2_added" ? [{ x: Date.parse(fact.at), label: { text: t("co2_fact") } }] : [],
  ),
);
const pressure = computed<Trace[]>(() => {
  const facts = [...(props.session.facts ?? [])].sort(
    (a, b) => Date.parse(a.at) - Date.parse(b.at),
  );
  const thresholds = facts.filter(
    (fact) => fact.kind === "spunding_setting" && fact.pressure_bar !== undefined,
  );
  const sessionEnd = props.session.ended_at ? Date.parse(props.session.ended_at) : Date.now();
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
    {
      name: t("spunding_setting"),
      type: "line",
      data: thresholds.flatMap((fact, index): Point[] => {
        const x = Date.parse(fact.at);
        const end = props.session.spunding_assignments?.find(
          (assignment) => assignment.id === fact.spunding_assignment_id,
        )?.ended_at;
        const next = thresholds[index + 1];
        const nextAt = next ? Date.parse(next.at) : sessionEnd;
        const until = Math.min(end ? Date.parse(end) : sessionEnd, nextAt);
        const y = fact.pressure_bar!;
        return [{ x, y }, { x: until, y }, ...(until < nextAt ? [{ x: until, y: null }] : [])];
      }),
    },
    {
      name: t("pressure_reading"),
      type: "scatter",
      data: facts.flatMap((fact) =>
        fact.kind === "pressure_reading" && fact.pressure_bar !== undefined
          ? [{ x: Date.parse(fact.at), y: fact.pressure_bar }]
          : [],
      ),
    },
    { name: t("recommendation"), type: "scatter", data: recommendations.value },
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

function renderTrace(
  host: typeof pressureHost,
  series: () => Trace[],
  unit: "bar" | "C" | "sg",
  marks = () => [] as typeof additions.value,
) {
  watch(
    [host, series, () => hass.value?.themes?.darkMode, marks, language, numberFormat],
    ([node, data, dark, annotations, lang, regionalFormat], _previous, cleanup) => {
      if (!node || !data.length) return;
      let current = true;
      let chart: ApexCharts | undefined;
      const plot = document.createElement("div");
      node.replaceChildren(plot);
      cleanup(() => {
        current = false;
        chart?.destroy();
        plot.remove();
      });
      void import("./carbonation-apex")
        .then(async ({ default: Apex }) => {
          if (!current) return;
          const quantities = createQuantityFormatter(i18n.value, lang, regionalFormat);
          const formatY = (value: number) => quantities.number(value, unit, "carbonation");
          const clock = new Intl.DateTimeFormat(lang, {
            timeZone: hass.value?.config?.time_zone ?? "UTC",
            day: "numeric",
            month: "short",
            hour: "2-digit",
            minute: "2-digit",
          });
          const timestamps = [
            ...data.flatMap((trace) => trace.data.map(({ x }) => x)),
            ...annotations.map(({ x }) => x),
          ];
          const start = timestamps.reduce((min, value) => Math.min(min, value));
          const finish = timestamps.reduce((max, value) => Math.max(max, value));
          const padding = start === finish ? 60_000 : 0;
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
            legend: { showForSingleSeries: true },
            series: data,
            annotations: { xaxis: annotations },
            xaxis: {
              type: "datetime",
              labels: {
                formatter: (label, timestamp) =>
                  timestamp === undefined ? String(label) : clock.format(timestamp),
              },
              min: start - padding,
              max: finish + padding,
            },
            yaxis: {
              title: { text: { bar: "bar", C: "°C", sg: "SG" }[unit] },
              labels: { formatter: formatY },
            },
            stroke: { width: 2, curve: "straight" },
            markers: { size: 3 },
            tooltip: {
              shared: false,
              fixed: { enabled: true, position: "topLeft" },
              style: { fontSize: "inherit" },
              y: { formatter: formatY },
              x: { formatter: (timestamp) => clock.format(Number(timestamp)) },
            },
          };
          chart = new Apex(plot, config);
          await chart.render();
        })
        .catch(() => {
          if (current) chart?.destroy();
        });
    },
    { flush: "post", immediate: true },
  );
}
renderTrace(
  pressureHost,
  () => pressure.value,
  "bar",
  () => additions.value,
);
renderTrace(temperatureHost, () => temperatureSeries.value, "C");
renderTrace(gravityHost, () => gravitySeries.value, "sg");
</script>

<template>
  <div v-if="pressure.length" ref="pressureHost" :aria-label="t('pressure')" role="img"></div>
  <ul v-else-if="additions.length">
    <li v-for="(addition, index) in additions" :key="index">
      {{ addition.label.text }} ·
      <time :datetime="new Date(addition.x).toISOString()">
        {{
          hass
            ? formatDateTime(new Date(addition.x).toISOString(), hass)
            : new Date(addition.x).toISOString()
        }}
      </time>
    </li>
  </ul>
  <p v-else>{{ t("pressure_data_missing") }}</p>
  <h5>{{ t("telemetry") }}</h5>
  <div
    v-if="temperatureSeries.length"
    ref="temperatureHost"
    :aria-label="t('telemetry')"
    role="img"
  ></div>
  <p v-else>
    {{
      t(session.temperature_assignments?.length ? "telemetry_missing" : "temperature_data_missing")
    }}
  </p>
  <section v-if="session.method === 'spunding'">
    <h5>{{ t("gravity_history") }}</h5>
    <div
      v-if="gravitySeries.length"
      ref="gravityHost"
      :aria-label="t('gravity_history')"
      role="img"
    ></div>
    <p v-if="!gravity?.raw.length && !gravity?.hourly.length">{{ t("gravity_history_missing") }}</p>
    <p v-else>{{ t("linked_gravity_freshness_unknown") }}</p>
  </section>
</template>

<style scoped>
:deep(.apexcharts-tooltip) {
  max-width: calc(100% - 24px);
  font-size: inherit;
  white-space: normal;
  overflow-wrap: anywhere;
}
</style>
