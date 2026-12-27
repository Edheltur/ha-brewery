<script setup lang="ts">
import { computed, ref } from "vue";
import ReportChemistryFacts from "./report-chemistry-facts.vue";
import ReportChart from "../../shared/charts/report-chart.vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import { journalDisplay } from "../brew/brew-display";
import type { BrewReport } from "./use-brew-report";
import { seriesColor, stageAppearance } from "../brew/brew-stage-appearance";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import {
  chemistryEvents,
  chemistryLine,
  chemistryObservations,
  mashPhBand,
  ogTarget,
} from "./report-chemistry";
import { useReportFormat } from "./report-format";
import { timeDomain, type TimeAxisLayout } from "../../shared/charts/time-axis";
import { relativeSeconds } from "../../shared/formatting/date-time-format";

const props = defineProps<{ report: BrewReport; state: BrewState }>();
const { formatting, language, numberFormat, dark } = useRecipeScreenUi();
const { i18n, text, value, timeAxis } = useReportFormat();
const scale = ref<"plato" | "sg">("plato");
const display = computed(() => journalDisplay(i18n.value, formatting.value, props.state.time_zone));
const ph = computed(() =>
  chemistryObservations(props.state.started_at, props.report.ph, props.state.journal, "ph"),
);
const density = computed(() =>
  chemistryObservations(
    props.state.started_at,
    props.report.density,
    props.state.journal,
    "density",
  ),
);
const acids = computed(() => chemistryEvents(props.state.started_at, props.state.journal, "ph"));
const changes = computed(() =>
  chemistryEvents(props.state.started_at, props.state.journal, "density"),
);
const stages = computed(() =>
  props.report.stages.map((stage) => ({
    value: relativeSeconds(props.state.started_at, stage.entered_at),
    label: display.value.stage(stage.stage),
    color: stageColor(stage.stage),
  })),
);
function stageColor(stage: string) {
  const appearance = stageAppearance(stage);
  return dark.value ? appearance?.dark : appearance?.light;
}
const phPoints = computed(() =>
  chemistryLine(
    ph.value.map(({ x, observation }) => ({ x, y: observation.ph })),
    acids.value.map(({ x }) => x),
  ),
);
const densityPoints = computed(() =>
  chemistryLine(
    density.value.map(({ x, observation }) => ({
      x,
      y: observation.density?.[scale.value] ?? null,
    })),
    changes.value.map(({ x }) => x),
  ),
);
const journalOrder = computed(
  () =>
    new Map(
      props.state.journal
        .flatMap(({ entries }) => entries)
        .map(({ entry }, index) => [entry.id, index]),
    ),
);
function fact(
  x: number,
  stage: string,
  occurredAt: string,
  row: (typeof ph.value)[number]["row"],
  reading?: string,
  metric?: "ph" | "density",
) {
  const format = display.value;
  return {
    x,
    occurredAt,
    elapsed: format.duration(x),
    localTime: format.eventTime(occurredAt),
    stage: format.stage(stage),
    label: row ? format.label(row) : undefined,
    reading,
    source: row
      ? format
          .facts(row, {
            includeDensity: metric !== "ph",
            includePh: metric !== "density",
            includeNormalized: false,
          })
          .filter(Boolean)
          .join(" · ")
      : "",
    diagnostics: row && metric === "density" ? format.densityMessages(row) : [],
    normalizationUnavailable:
      metric === "density" && row?.density && "reason_key" in row.density && !("sg" in row.density),
    order: row ? (journalOrder.value.get(row.entry.id) ?? Infinity) : Infinity,
  };
}
function eventFacts(events: typeof acids.value) {
  return events.map(({ x, row }) => fact(x, row.entry.stage, row.entry.occurred_at, row));
}
const acidFacts = computed(() => eventFacts(acids.value));
const changeFacts = computed(() => eventFacts(changes.value));
const phFacts = computed(() =>
  ph.value.map(({ x, row, observation }) =>
    fact(x, observation.stage, observation.occurred_at, row, value(observation.ph, "ph"), "ph"),
  ),
);
const densityFacts = computed(() =>
  density.value.map(({ x, row, observation }) =>
    fact(
      x,
      observation.stage,
      observation.occurred_at,
      row,
      value(observation.density?.[scale.value] ?? null, scale.value),
      "density",
    ),
  ),
);
function ordered(readings: typeof phFacts.value, events: typeof acidFacts.value) {
  return [...readings, ...events].sort((a, b) => a.x - b.x || a.order - b.order);
}
function tooltip(fact: (typeof phFacts.value)[number]) {
  const source =
    fact.source && fact.reading !== undefined
      ? `${text("brew.report.original_reading")} · ${fact.source}`
      : fact.source;
  return [
    fact.elapsed,
    fact.localTime,
    fact.stage,
    fact.label,
    fact.reading,
    source,
    ...fact.diagnostics.map(({ description }) => description),
  ]
    .filter(Boolean)
    .join("\n");
}
function eventMarks(events: typeof acidFacts.value) {
  return events.map((event) => ({
    value: event.x,
    color: "var(--primary-text-color, currentColor)",
    marker: true,
    label: tooltip(event),
  }));
}
const phBand = computed(() =>
  mashPhBand(props.state.started_at, props.report.stages, props.state.mash_ph_target),
);
const phAnnotations = computed(() => [...stages.value, ...eventMarks(acidFacts.value)]);
const densityAnnotations = computed(() => [...stages.value, ...eventMarks(changeFacts.value)]);
const unit = computed(() => text(`units.recipe_target.${scale.value}`));
function details(points: typeof phPoints.value, readings: typeof phFacts.value) {
  const shown = readings.filter(({ reading }) => reading !== "—");
  let index = 0;
  return points.map(({ y }) => (y === null ? undefined : tooltip(shown[index++])));
}
const target = computed(() =>
  ogTarget(
    density.value,
    props.report.extract.target_density,
    props.report.extract.fermenters_estimate.density,
    scale.value,
  ).map((point) => ({
    ...point,
    label: `${text("brew.report.og_target")} · ${value(point.y, scale.value)}`,
  })),
);
const showPh = computed(() => Boolean(ph.value.length || phBand.value || acids.value.length));
const showDensity = computed(
  () =>
    density.value.some(({ observation }) => observation.density !== null) ||
    changes.value.length > 0,
);
const phLayout = ref<TimeAxisLayout>();
const densityLayout = ref<TimeAxisLayout>();
const domain = computed(() =>
  timeDomain([
    props.report.elapsed_seconds,
    ...phPoints.value.map(({ x }) => x),
    ...densityPoints.value.map(({ x }) => x),
    ...phAnnotations.value.map(({ value }) => value),
    ...densityAnnotations.value.map(({ value }) => value),
    ...target.value.map(({ x }) => x),
    ...(phBand.value ? [phBand.value.start, phBand.value.end] : []),
  ]),
);
</script>

<template>
  <section>
    <h3>{{ text("brew.measurements.ph.title") }}</h3>
    <p v-if="report.volumes.final_output_l === undefined">
      {{ text("ui.planning.mash_ph_target") }} ·
      {{
        state.mash_ph_target
          ? `${value(state.mash_ph_target.lower, "ph")}–${value(state.mash_ph_target.upper, "ph")}`
          : text("ui.planning.unknown")
      }}
    </p>
    <ReportChart
      v-if="showPh && !report.mixed_series?.includes('ph')"
      :points="phPoints"
      :point-details="details(phPoints, phFacts)"
      mode="line"
      :locale="language"
      :number-format="numberFormat"
      :dark="dark"
      :title="text('brew.measurements.ph.title')"
      :time-axis="timeAxis('brew')"
      :peer-time-layout="showDensity ? densityLayout : undefined"
      :x-label="text('brew.report.chart_time')"
      y-label="pH"
      y-unit="ph"
      :values-label="text('brew.report.chart_values')"
      :unavailable-label="text('ui.states.unavailable')"
      :x-min="domain.min"
      :x-max="domain.max"
      :x-annotations="phAnnotations"
      @time-layout="phLayout = $event"
      :band="phBand"
      :show-values="false"
      :color="seriesColor('ph', dark)"
    />
    <p v-if="report.mixed_series?.includes('ph')" class="hint">
      {{ text("brew.report.portion_series_unavailable") }}
    </p>
    <p v-else-if="!ph.length" class="hint">{{ i18n.t("ui.states.no_data") }}</p>
    <ReportChemistryFacts
      :facts="ordered(phFacts, acidFacts)"
      :title="text('brew.measurements.ph.title')"
      unit="pH"
    />
  </section>
  <section>
    <h3>{{ text("brew.measurements.density.title") }}</h3>
    <div class="scale" role="group" :aria-label="text('brew.measurements.density.title')">
      <ha-button
        :appearance="scale === 'plato' ? 'filled' : 'plain'"
        :aria-pressed="scale === 'plato'"
        @click="scale = 'plato'"
        >°P</ha-button
      >
      <ha-button
        :appearance="scale === 'sg' ? 'filled' : 'plain'"
        :aria-pressed="scale === 'sg'"
        @click="scale = 'sg'"
        >SG</ha-button
      >
    </div>
    <ReportChart
      v-if="showDensity && !report.mixed_series?.includes('density')"
      :points="densityPoints"
      :point-details="details(densityPoints, densityFacts)"
      mode="line"
      :locale="language"
      :number-format="numberFormat"
      :dark="dark"
      :title="text('brew.measurements.density.title')"
      :time-axis="timeAxis('brew')"
      :peer-time-layout="showPh ? phLayout : undefined"
      :x-label="text('brew.report.chart_time')"
      :y-label="unit"
      :y-unit="scale"
      :values-label="text('brew.report.chart_values')"
      :unavailable-label="text('ui.states.unavailable')"
      :x-min="domain.min"
      :x-max="domain.max"
      :x-annotations="densityAnnotations"
      @time-layout="densityLayout = $event"
      :point-annotations="target"
      :show-values="false"
      :color="seriesColor('density', dark)"
    />
    <p v-else-if="report.mixed_series?.includes('density')" class="hint">
      {{ text("brew.report.portion_series_unavailable") }}
    </p>
    <p v-else class="hint">{{ i18n.t("ui.states.no_data") }}</p>
    <ReportChemistryFacts
      :facts="ordered(densityFacts, changeFacts)"
      :title="text('brew.measurements.density.title')"
      :unit="unit"
    >
      <p v-if="target.length">
        {{ text("brew.report.og_target") }} · {{ display.duration(target[0].x) }} ·
        {{ value(target[0].y, scale) }}
      </p>
    </ReportChemistryFacts>
  </section>
</template>

<style scoped>
.scale {
  display: flex;
  gap: var(--ha-space-1, 4px);
}
</style>
