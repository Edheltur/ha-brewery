<script setup lang="ts">
import { computed, ref } from "vue";
import ReportChemistryFacts from "./report-chemistry-facts.vue";
import ReportChart from "../../charts/report-chart.vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import { journalDisplay } from "../brew-display";
import type { BrewReport } from "../use-brew-report";
import { stageAppearance } from "../brew-stage-appearance";
import { useRecipeScreenUi } from "../recipe-screen-ui";
import {
  chemistryEvents,
  chemistryLine,
  chemistryObservations,
  mashPhBand,
  ogTarget,
} from "./report-chemistry";
import { useReportFormat } from "./report-format";
import { relativeSeconds } from "./report-timeline";

const props = defineProps<{ report: BrewReport; state: BrewState }>();
const { hass } = useRecipeScreenUi();
const { i18n, text, value } = useReportFormat();
const scale = ref<"plato" | "sg">("plato");
const display = computed(() => journalDisplay(i18n.value, hass.value!, props.state.time_zone));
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
  return hass.value?.themes?.darkMode ? appearance?.dark : appearance?.light;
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
    localTime: format.time(occurredAt) ?? occurredAt,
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
  return [fact.elapsed, fact.localTime, fact.stage, fact.label, fact.reading, source]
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
const maxTime = computed(() =>
  props.report.elapsed_seconds > 0 ? props.report.elapsed_seconds : undefined,
);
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
  ).map((point) => ({ ...point, label: `OG · ${value(point.y, scale.value)}` })),
);
</script>

<template>
  <section>
    <h3>{{ text("brew.measurements.ph.title") }}</h3>
    <p>
      {{ text("ui.planning.mash_ph_target") }} ·
      {{
        state.mash_ph_target
          ? `${value(state.mash_ph_target.lower, "ph")}–${value(state.mash_ph_target.upper, "ph")}`
          : text("ui.planning.unknown")
      }}
    </p>
    <ReportChart
      v-if="ph.length || phBand || acids.length"
      :points="phPoints"
      :point-details="details(phPoints, phFacts)"
      mode="line"
      :locale="hass?.language ?? 'en'"
      :number-format="hass?.locale?.number_format"
      :dark="hass?.themes?.darkMode ?? false"
      :title="text('brew.measurements.ph.title')"
      time-axis
      :x-label="text('brew.report.relative_time')"
      y-label="pH"
      y-unit="ph"
      :values-label="text('brew.report.chart_values')"
      :unavailable-label="text('ui.states.unavailable')"
      :x-min="0"
      :x-max="maxTime"
      :x-annotations="phAnnotations"
      :band="phBand"
      :show-values="false"
      color="#9474D4"
    />
    <p v-if="!ph.length" class="hint">{{ i18n.t("ui.states.no_data") }}</p>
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
      v-if="density.some(({ observation }) => observation.density !== null) || changes.length"
      :points="densityPoints"
      :point-details="details(densityPoints, densityFacts)"
      in-place
      mode="line"
      :locale="hass?.language ?? 'en'"
      :number-format="hass?.locale?.number_format"
      :dark="hass?.themes?.darkMode ?? false"
      :title="text('brew.measurements.density.title')"
      time-axis
      :x-label="text('brew.report.relative_time')"
      :y-label="unit"
      :y-unit="scale"
      :values-label="text('brew.report.chart_values')"
      :unavailable-label="text('ui.states.unavailable')"
      :x-min="0"
      :x-max="maxTime"
      :x-annotations="densityAnnotations"
      :point-annotations="target"
      :show-values="false"
      color="#3784DB"
    />
    <p v-else class="hint">{{ i18n.t("ui.states.no_data") }}</p>
    <ReportChemistryFacts
      :facts="ordered(densityFacts, changeFacts)"
      :title="text('brew.measurements.density.title')"
      :unit="unit"
    >
      <p v-if="target.length">
        OG · {{ display.duration(target[0].x) }} · {{ value(target[0].y, scale) }}
      </p>
    </ReportChemistryFacts>
  </section>
</template>

<style scoped>
.scale {
  display: flex;
  gap: 0.25rem;
}
</style>
