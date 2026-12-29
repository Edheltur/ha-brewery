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
const props = withDefaults(
  defineProps<{
    session: Session;
    visible?: boolean;
    sourceLabel?: (id: string) => string;
    regulator: RegulatorInterval[];
    fermentationId?: string;
    fermentations?: ReturnType<typeof useFermentationLookup>["data"]["value"]["batches"];
    recorder?: boolean;
    recheckFermentation?: ReturnType<typeof useFermentationLookup>["recheck"];
  }>(),
  { visible: true },
);
const { hass, i18n, language, numberFormat, dark } = useRecipeScreenUi();
const t = (key: string) => i18n.value.translateDynamic(`carbonation.${key}`) ?? key;
const pressureHost = useTemplateRef<HTMLElement>("pressureHost");
const gravityHost = useTemplateRef<HTMLElement>("gravityHost");
const sgSource = computed(() =>
  props.session.method === "spunding"
    ? exactFermentation(props.fermentations ?? [], props.fermentationId, "sg")
    : undefined,
);
const timeZone = computed(() => hass.value?.config?.time_zone ?? "UTC");
const reconnect = shallowRef(0);
const online = shallowRef(true);
watch(
  () => hass.value?.connection,
  (connection, _, cleanup) => {
    online.value = connection?.connected !== false;
    const disconnected = () => {
      online.value = false;
      reconnect.value++;
    };
    const ready = () => {
      online.value = true;
      reconnect.value++;
    };
    connection?.addEventListener("ready", ready);
    connection?.addEventListener("disconnected", disconnected);
    cleanup(() => {
      connection?.removeEventListener("ready", ready);
      connection?.removeEventListener("disconnected", disconnected);
    });
  },
  { immediate: true, flush: "sync" },
);
const visible = computed(() => props.visible !== false);

function whenVisible(run: () => void, cleanup: (stop: () => void) => void) {
  if (visible.value) {
    run();
  } else {
    cleanup(
      watch(
        visible,
        (shown) => {
          if (shown) run();
        },
        { once: true },
      ),
    );
  }
}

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
    () => props.session.method,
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
    const recheck = props.recheckFermentation;
    if (!props.recorder || !source || !recheck || !client?.states?.[source.entity] || !online.value)
      return;
    const id = source.entity;
    const batch = source.batch;
    let current = true;
    let busy = false;
    let dirty = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const authorized = async () => {
      if (!current || !visible.value) return false;
      const response = await recheck(() => current && visible.value);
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
      const owner = hass.value;
      if (!visible.value || !owner) return;
      const window = gravityWindow(props.session, batch, Date.now());
      if (!window) return;
      busy = true;
      dirty = false;
      const points = await recordedGravity(owner, id, window, authorized, () => current);
      busy = false;
      if (!current) return;
      if (!visible.value) {
        dirty = true;
        return;
      }
      gravity.value = points;
      if (dirty) schedule();
    };
    const schedule = () => {
      dirty = true;
      if (visible.value && !busy && timer === undefined) timer = setTimeout(refresh, 30_000);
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
    const stopVisibility = watch(visible, (shown) => {
      if (!shown) {
        clearTimeout(timer);
        timer = undefined;
      } else if (dirty && !busy) {
        void refresh();
      }
    });
    cleanup(() => {
      disconnect();
      stopVisibility();
      stop();
    });
    if (visible.value) void refresh();
  },
  { immediate: true, flush: "sync" },
);

const temperatureHost = useTemplateRef<HTMLElement>("temperatureHost");
const temperatures = shallowRef<
  { source: string; kind: "recorder_detail" | "recorder_hourly"; data: Point[] }[]
>([]);
const manualTemperatures = computed(() =>
  (props.session.facts ?? []).flatMap((fact) =>
    fact.temperature_c === undefined
      ? []
      : [{ x: Date.parse(fact.temperature_at ?? fact.at), y: fact.temperature_c }],
  ),
);
const temperaturePoints = computed(() => [
  ...manualTemperatures.value,
  ...temperatures.value.flatMap(({ data }) => data),
]);
function finalTrace(key: "pressure_bar" | "temperature_c", label: string): Trace {
  const value = props.session.final_measurements?.[key];
  return {
    name: t(label),
    type: "scatter",
    data: props.session.ended_at && value !== undefined ? [{ x: sessionEnd.value, y: value }] : [],
  };
}
const temperatureSeries = computed<Trace[]>(() =>
  [
    { name: t("manual_temperature_trace"), data: manualTemperatures.value, type: "scatter" },
    ...temperatures.value.map(({ source, kind, data }) => ({
      name: `${props.sourceLabel?.(source) ?? source} · ${t(kind)}`,
      data,
      type: "scatter" as const,
    })),
    finalTrace("temperature_c", "final_temperature"),
  ].filter((trace): trace is Trace => trace.data.length > 0),
);
const temperaturePending = shallowRef(false);
const recommendations = shallowRef<Point[]>([]);
watch(
  [
    temperaturePoints,
    () => props.session.target_vols,
    () => Boolean(hass.value),
    () => props.session.method,
    () => hass.value?.connection,
    () => hass.value?.user?.id,
    () => hass.value?.user?.is_admin,
    () => reconnect.value,
    () => temperaturePending.value,
  ],
  ([points, target, connected, method], _previous, cleanup) => {
    recommendations.value = [];
    if (
      !connected ||
      !online.value ||
      !hass.value ||
      temperaturePending.value ||
      target === undefined ||
      method === "priming"
    )
      return;
    const sorted = points
      .filter((point): point is { x: number; y: number } => point.y !== null)
      .sort((a, b) => a.x - b.x);
    if (!sorted.length) return;
    let active = true;
    cleanup(() => {
      active = false;
    });
    // Bound the density of the plotted recommendation without changing the saved measurements.
    const every = Math.ceil(sorted.length / 255);
    const picked = sorted.filter(
      (_point, index) => index % every === 0 || index === sorted.length - 1,
    );
    whenVisible(() => {
      const client = hass.value;
      if (!client) return;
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
    }, cleanup);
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
        const nextAt = next ? Date.parse(next.at) : sessionEnd.value;
        const until = Math.min(end ? Date.parse(end) : sessionEnd.value, nextAt);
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
    finalTrace("pressure_bar", "final_pressure"),
    { name: t("recommendation"), type: "scatter", data: recommendations.value },
  ].filter((series): series is Trace => series.data.some((point) => point.y !== null));
});
const assignmentIntervals = computed(() =>
  JSON.stringify(
    (props.session.temperature_assignments ?? []).map(({ id, source_id, started_at, ended_at }) => [
      id,
      source_id,
      started_at,
      ended_at,
    ]),
  ),
);
const temperatureSourceState = computed(() =>
  JSON.stringify(
    props.session.ended_at
      ? []
      : (props.session.temperature_assignments ?? [])
          .filter(({ ended_at }) => !ended_at)
          .map(({ source_id }) => {
            const state = hass.value?.states?.[source_id];
            return [
              source_id,
              state?.state,
              state?.last_updated,
              state?.attributes?.unit_of_measurement,
            ];
          }),
  ),
);
let requestedTemperatureState: string | undefined;
const hiddenTemperatureChanges = shallowRef(0);
watch(
  [temperatureSourceState, visible],
  ([state, shown]) => {
    if (!shown && state !== requestedTemperatureState) hiddenTemperatureChanges.value++;
  },
  { flush: "sync" },
);

watch(
  [
    () => props.session.id,
    () => props.session.method,
    assignmentIntervals,
    () => props.session.ended_at,
    () => Boolean(hass.value),
    () => hass.value?.connection,
    () => hass.value?.user?.id,
    () => hass.value?.user?.is_admin,
    () => reconnect.value,
    () => hiddenTemperatureChanges.value,
  ],
  (_, _previous, cleanup) => {
    const { method, temperature_assignments: assignments, ended_at: end } = props.session;
    if (temperatures.value.length) temperatures.value = [];
    temperaturePending.value = Boolean(method !== "priming" && hass.value && assignments?.length);
    if (!hass.value || !assignments?.length || method === "priming" || !online.value) return;
    let current = true;
    cleanup(() => {
      current = false;
    });
    whenVisible(() => {
      const owner = hass.value;
      if (!owner) return;
      requestedTemperatureState = temperatureSourceState.value;
      const now = Date.now();
      void Promise.all(
        assignments.map(async (assignment) => {
          const { raw, hourly } = await assignedTemperature(owner, assignment, end, now);
          return [
            { source: assignment.source_id, kind: "recorder_detail", data: raw } as const,
            { source: assignment.source_id, kind: "recorder_hourly", data: hourly } as const,
          ];
        }),
      ).then((rows) => {
        if (!current) return;
        temperatures.value = rows
          .flat()
          .filter((trace) => trace.data.some((point) => point.y !== null));
        temperaturePending.value = false;
      });
    }, cleanup);
  },
  { immediate: true, flush: "sync" },
);

const chartContext = computed(() => ({
  visible: visible.value,
  language: language.value,
  dark: dark.value,
  zone: timeZone.value,
  numberFormat: numberFormat.value,
  localization: i18n.value,
  end: props.session.ended_at ? Date.parse(props.session.ended_at) : Date.now(),
  // Each redraw trigger participates in the same snapshot, including chart host
  // changes and a calculation resolving after the measurements were drawn.
  data: [props.session, props.regulator, temperatures.value, gravity.value, recommendations.value],
  hosts: [pressureHost.value, temperatureHost.value, gravityHost.value],
}));
const sessionEnd = computed(() => chartContext.value.end);

const timeRange = computed(() => {
  const end = sessionEnd.value;
  // With no recorded start, show the earliest available evidence on every chart.
  const start = props.session.started_at
    ? Date.parse(props.session.started_at)
    : [pressure.value, temperatureSeries.value, gravitySeries.value].flat().reduce(
        (earliest, trace) => trace.data.reduce((min, point) => Math.min(min, point.x), earliest),
        additions.value.reduce((min, mark) => Math.min(min, mark.x), end),
      );
  const padding = start === end ? 60_000 : 0;
  return { min: start - padding, max: end + padding };
});

let apexModule: Promise<typeof import("./carbonation-apex")> | undefined;
function loadApex() {
  return (apexModule ??= import("./carbonation-apex").catch((error: unknown) => {
    apexModule = undefined;
    throw error;
  }));
}

function renderTrace(
  host: typeof pressureHost,
  series: () => Trace[],
  unit: "bar" | "C" | "sg",
  marks = () => [] as typeof additions.value,
) {
  watch(
    [host, series, marks, timeRange, chartContext],
    ([node, data, annotations, range, context], _previous, cleanup) => {
      const { language: lang, dark, zone, numberFormat: regionalFormat, localization } = context;
      if (!context.visible || !node || !data.length) return;
      let current = true;
      let chart: ApexCharts | undefined;
      const plot = document.createElement("div");
      node.replaceChildren(plot);
      // Apex's touchend can clear a marker tooltip in the same gesture as
      // the synthesized mouse events. Replay the hover after a confirmed tap.
      plot.addEventListener("click", (event) => {
        if (event.pointerType !== "touch" || !(event.target instanceof Element)) return;
        const marker = event.target.closest(".apexcharts-marker[rel]");
        if (!marker) return;
        requestAnimationFrame(() => {
          if (!current || !plot.contains(marker)) return;
          marker.dispatchEvent(
            new MouseEvent("mousemove", { clientX: event.clientX, clientY: event.clientY }),
          );
        });
      });
      cleanup(() => {
        current = false;
        chart?.destroy();
        plot.remove();
      });
      void loadApex()
        .then(async ({ default: Apex }) => {
          if (!current) return;
          const quantities = createQuantityFormatter(localization, lang, regionalFormat);
          const formatY = (value: number) => quantities.number(value, unit, "carbonation");
          const clock = new Intl.DateTimeFormat(lang, {
            timeZone: zone,
            day: "numeric",
            month: "short",
            hour: "2-digit",
            minute: "2-digit",
          });
          const duration = range.max - range.min;
          const date = new Intl.DateTimeFormat(lang, {
            timeZone: zone,
            month: "short",
            day: "numeric",
            ...(duration >= 365 * 86_400_000 && { year: "2-digit" }),
          });
          const ticks = [range.min, (range.min + range.max) / 2, range.max];
          const dates = new Set(ticks.map((tick) => date.format(tick)));
          const timeOptions: Intl.DateTimeFormatOptions = {
            timeZone: zone,
            hourCycle: "h23",
            hour: "2-digit",
            minute: "2-digit",
            ...(duration < 120_000 && { second: "2-digit" }),
            ...(duration < 2_000 && { fractionalSecondDigits: 3 }),
          };
          const time = new Intl.DateTimeFormat(lang, timeOptions);
          const ambiguous =
            new Set(ticks.map((tick) => `${date.format(tick)} ${time.format(tick)}`)).size <
            ticks.length;
          const tickTime = ambiguous
            ? new Intl.DateTimeFormat(lang, {
                ...timeOptions,
                timeZoneName: "shortOffset",
              })
            : time;
          const label = (value: string | number) => {
            const tick = Number(value);
            if (dates.size === ticks.length) return date.format(tick);
            const clock = tickTime.format(tick);
            return dates.size > 1 ? [date.format(tick), clock] : clock;
          };
          let min = Infinity;
          let max = -Infinity;
          for (const trace of data) {
            for (const { y } of trace.data) {
              if (y === null) continue;
              min = Math.min(min, y);
              max = Math.max(max, y);
            }
          }
          const padding = Math.max((max - min) * 0.05, { bar: 0.05, C: 0.5, sg: 0.001 }[unit]);
          const config: ApexOptions = {
            chart: {
              type: "line",
              height: 236,
              toolbar: { show: false },
              zoom: { enabled: false },
              selection: { enabled: false },
              animations: { enabled: false },
              background: "transparent",
            },
            theme: { mode: dark ? "dark" : "light" },
            dataLabels: { enabled: false },
            legend: { showForSingleSeries: true },
            series: data,
            annotations: { xaxis: annotations },
            xaxis: {
              // Use epoch milliseconds with explicit ticks. The datetime scale can
              // omit every label when no calendar tick fits inside a short session.
              type: "numeric",
              ...range,
              tickAmount: 2,
              labels: { formatter: label },
            },
            yaxis: {
              title: { text: { bar: "bar", C: "°C", sg: "SG" }[unit] },
              min: min - padding,
              max: max + padding,
              tickAmount: 4,
              labels: { formatter: formatY, minWidth: 48 },
            },
            stroke: { width: 2, curve: "straight" },
            markers: { size: 3 },
            tooltip: {
              intersect: true,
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
  <template v-if="session.method !== 'priming'">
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
        t(
          session.temperature_assignments?.length
            ? "telemetry_missing"
            : "temperature_data_missing",
        )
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
      <p v-if="!gravity?.raw.length && !gravity?.hourly.length">
        {{ t("gravity_history_missing") }}
      </p>
      <p v-else>{{ t("linked_gravity_freshness_unknown") }}</p>
    </section>
  </template>
</template>

<style scoped>
:deep(.apexcharts-canvas) {
  touch-action: pan-y;
}

:deep(.apexcharts-tooltip) {
  max-width: calc(100% - 24px);
  font-size: inherit;
  white-space: normal;
  overflow-wrap: anywhere;
}
</style>
