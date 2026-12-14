<script setup lang="ts">
import { computed, ref } from "vue";
import ReportChart from "../../charts/report-chart.vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import { journalDisplay } from "../brew-display";
import type { BrewReport } from "../use-brew-report";
import { stageAppearance } from "../brew-stage-appearance";
import { useRecipeScreenUi } from "../recipe-screen-ui";
import {
  chemistryEventLabel,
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
function eventMarks(events: typeof acids.value) {
  return events.map(({ x, row }) => ({
    value: x,
    color: "var(--primary-text-color, currentColor)",
    marker: true,
    label: [
      display.value.duration(x),
      display.value.time(row.entry.occurred_at),
      chemistryEventLabel(row, display.value),
    ].join("\n"),
  }));
}
const phBand = computed(() =>
  mashPhBand(props.state.started_at, props.report.stages, props.state.mash_ph_target),
);
const phAnnotations = computed(() => [...stages.value, ...eventMarks(acids.value)]);
const densityAnnotations = computed(() => [...stages.value, ...eventMarks(changes.value)]);
const maxTime = computed(() =>
  props.report.elapsed_seconds > 0 ? props.report.elapsed_seconds : undefined,
);
const unit = computed(() => text(`units.recipe_target.${scale.value}`));
function details(
  points: readonly { x: number; y: number | null }[],
  observations: typeof ph.value | typeof density.value,
  unit: string,
) {
  const remaining = observations.filter(
    ({ observation }) => "ph" in observation || observation.density !== null,
  );
  let index = 0;
  return points.map(({ x, y }) => {
    if (y === null) return undefined;
    const { row, observation } = remaining[index++];
    return [
      display.value.duration(x),
      display.value.time(observation.occurred_at),
      display.value.stage(observation.stage),
      value(y, unit),
      ...(row ? display.value.facts(row).filter(Boolean) : []),
    ].join("\n");
  });
}
const target = computed(() =>
  ogTarget(
    density.value,
    props.report.extract.target_density,
    props.report.extract.fermenters_estimate.density,
    scale.value,
  ),
);
</script>

<template>
  <section>
    <h3>{{ text("brew.measurements.ph.title") }}</h3>
    <p>
      {{ text("ui.planning.mash_ph_target") }} ·
      {{
        state.mash_ph_target
          ? `${value(state.mash_ph_target.lower, "1")}–${value(state.mash_ph_target.upper, "1")}`
          : text("ui.planning.unknown")
      }}
    </p>
    <ReportChart
      v-if="ph.length || phBand || acids.length"
      :points="phPoints"
      :point-details="details(phPoints, ph, '1')"
      mode="line"
      :locale="hass?.language ?? 'en'"
      :number-format="hass?.locale?.number_format"
      :dark="hass?.themes?.darkMode ?? false"
      :title="text('brew.measurements.ph.title')"
      time-axis
      :x-label="text('brew.report.relative_time')"
      y-label="pH"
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
    <details v-if="ph.length || acids.length">
      <summary>{{ text("brew.report.chart_values") }}</summary>
      <div
        v-if="ph.length"
        class="table-region"
        tabindex="0"
        role="region"
        :aria-label="text('brew.measurements.ph.title')"
      >
        <table>
          <thead>
            <tr>
              <th scope="col">{{ text("brew.report.measurement_time") }}</th>
              <th scope="col">{{ i18n.t("brew.fields.stage") }}</th>
              <th scope="col">pH</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(point, index) in ph" :key="index">
              <td>
                {{ display.duration(point.x) }}
                <div class="hint">{{ display.time(point.observation.occurred_at) }}</div>
              </td>
              <td>{{ display.stage(point.observation.stage) }}</td>
              <td>{{ value(point.observation.ph, "1") }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <dl v-for="{ x, row } in acids" :key="row.entry.id">
        <dt>{{ value(x, text("brew.report.seconds")) }}</dt>
        <dd>{{ display.facts(row).filter(Boolean).join(" · ") }}</dd>
      </dl>
    </details>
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
      :point-details="details(densityPoints, density, scale)"
      in-place
      mode="line"
      :locale="hass?.language ?? 'en'"
      :number-format="hass?.locale?.number_format"
      :dark="hass?.themes?.darkMode ?? false"
      :title="text('brew.measurements.density.title')"
      time-axis
      :x-label="text('brew.report.relative_time')"
      :y-label="unit"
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
    <details v-if="density.length || changes.length">
      <summary>{{ text("brew.report.chart_values") }}</summary>
      <div
        v-if="density.length"
        class="table-region"
        tabindex="0"
        role="region"
        :aria-label="text('brew.measurements.density.title')"
      >
        <table>
          <thead>
            <tr>
              <th scope="col">{{ text("brew.report.measurement_time") }}</th>
              <th scope="col">{{ i18n.t("brew.fields.stage") }}</th>
              <th scope="col">{{ unit }}</th>
              <th scope="col">{{ i18n.t("brew.report.original_reading") }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(point, index) in density" :key="index">
              <td>
                {{ display.duration(point.x) }}
                <div class="hint">{{ display.time(point.observation.occurred_at) }}</div>
              </td>
              <td>{{ display.stage(point.observation.stage) }}</td>
              <td>{{ value(point.observation.density?.[scale] ?? null, scale) }}</td>
              <td>{{ point.row ? display.facts(point.row).filter(Boolean).join(" · ") : "—" }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <dl v-for="{ x, row } in changes" :key="row.entry.id">
        <dt>{{ value(x, text("brew.report.seconds")) }}</dt>
        <dd>{{ display.label(row) }} · {{ display.facts(row).filter(Boolean).join(" · ") }}</dd>
      </dl>
      <p v-if="target.length">
        OG · {{ value(target[0].x, text("brew.report.seconds")) }} ·
        {{ value(target[0].y, unit) }}
      </p>
    </details>
  </section>
</template>

<style scoped>
.scale {
  display: flex;
  gap: 0.25rem;
}
table {
  inline-size: 100%;
  border-collapse: collapse;
  font-size: 0.875em;
}
th,
td {
  padding: 0.25rem;
  text-align: start;
  overflow-wrap: normal;
  vertical-align: top;
}
</style>
