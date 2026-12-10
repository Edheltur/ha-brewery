<script setup lang="ts">
import { computed, ref } from "vue";
import ReportChart from "../../charts/report-chart.vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import { journalDisplay } from "../brew-display";
import type { BrewReport } from "../use-brew-report";
import { useRecipeScreenUi } from "../recipe-screen-ui";
import { chemistryEvents, chemistryLine, chemistryObservations } from "./report-chemistry";
import { useReportFormat } from "./report-format";
import { relativeSeconds } from "./report-timeline";

const props = defineProps<{ report: BrewReport; state: BrewState }>();
const { hass } = useRecipeScreenUi();
const { i18n, value } = useReportFormat();
const scale = ref<"plato" | "sg">("plato");
const display = computed(() => journalDisplay(i18n.value, hass.value!, props.state.time_zone));
const ph = computed(() =>
  chemistryObservations(props.state.started_at, props.report.ph, props.state.journal, "ph"),
);
const density = computed(() =>
  chemistryObservations(props.state.started_at, props.report.density, props.state.journal, "density"),
);
const acids = computed(() => chemistryEvents(props.state.started_at, props.state.journal, "ph"));
const changes = computed(() => chemistryEvents(props.state.started_at, props.state.journal, "density"));
const colors: Record<string, string> = {
  preparation: "#8B949E",
  mashing: "#9474D4",
  lautering: "#359B80",
  pre_boil: "#3784DB",
  boil: "#D65C79",
  cooling: "#38BBD5",
  transfer: "#505866",
};
const stages = computed(() =>
  props.report.stages.map((stage) => ({
    value: relativeSeconds(props.state.started_at, stage.entered_at),
    label: display.value.stage(stage.stage),
    color: colors[stage.stage],
  })),
);
const phPoints = computed(() =>
  chemistryLine(
    ph.value.map(({ x, observation }) => ({ x, y: observation.ph })),
    acids.value.map(({ x }) => x),
  ),
);
const densityPoints = computed(() =>
  chemistryLine(
    density.value.map(({ x, observation }) => ({ x, y: observation.density?.[scale.value] ?? null })),
    changes.value.map(({ x }) => x),
  ),
);
function eventMarks(events: typeof acids.value) {
  return events.map(({ x, row }) => ({
    value: x,
    color: "var(--primary-text-color, currentColor)",
    label: display.value.facts(row).filter(Boolean).join(" · ") || display.value.label(row),
  }));
}
const phAnnotations = computed(() => [...stages.value, ...eventMarks(acids.value)]);
const densityAnnotations = computed(() => [...stages.value, ...eventMarks(changes.value)]);
const maxTime = computed(() => props.report.elapsed_seconds > 0 ? props.report.elapsed_seconds : undefined);
const unit = computed(() => i18n.value.t(`units.recipe_target.${scale.value}`));
const target = computed(() => {
  const expected = props.report.extract.target_density;
  const final = props.report.extract.fermenters_estimate.density;
  if (!expected || !final) return [];
  const candidates = density.value.filter(({ observation, row }) =>
    observation.stage === "boil" &&
    row?.entry.type === "measurement" &&
    "checkpoint" in row.entry &&
    row.entry.checkpoint === "end" &&
    observation.density?.sg === final.sg &&
    observation.density.plato === final.plato,
  );
  const times = new Set(candidates.map(({ x }) => x));
  if (times.size !== 1) return [];
  return [{ x: candidates[0].x, y: expected[scale.value], label: "OG" }];
});
</script>

<template>
  <section>
    <h3>{{ i18n.t("brew.measurements.ph.title") }}</h3>
    <ReportChart
      v-if="ph.length"
      :points="phPoints"
      mode="line"
      :locale="hass?.language ?? 'en'"
      :number-format="hass?.locale?.number_format"
      :dark="hass?.themes?.darkMode ?? false"
      :title="i18n.t('brew.measurements.ph.title')"
      :x-label="i18n.t('brew.report.chart_time')"
      y-label="pH"
      :values-label="i18n.t('brew.report.chart_values')"
      :unavailable-label="i18n.t('ui.states.unavailable')"
      :x-min="0"
      :x-max="maxTime"
      :x-annotations="phAnnotations"
      :show-values="false"
      color="#9474D4"
    />
    <p v-else class="hint">{{ i18n.t("ui.states.no_data") }}</p>
    <details v-if="ph.length || acids.length">
      <summary>{{ i18n.t("brew.report.chart_values") }}</summary>
      <table v-if="ph.length">
        <thead>
          <tr>
            <th scope="col">{{ i18n.t("brew.report.chart_time") }}</th>
            <th scope="col">{{ i18n.t("brew.fields.stage") }}</th>
            <th scope="col">pH</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(point, index) in ph" :key="index">
            <td>{{ value(point.x, "1") }}</td>
            <td>{{ display.stage(point.observation.stage) }}</td>
            <td>{{ value(point.observation.ph, "1") }}</td>
          </tr>
        </tbody>
      </table>
      <dl v-for="{ x, row } in acids" :key="row.entry.id">
        <dt>{{ value(x, i18n.t("brew.report.seconds")) }}</dt>
        <dd>{{ display.facts(row).filter(Boolean).join(" · ") }}</dd>
      </dl>
    </details>
  </section>
  <section>
    <h3>{{ i18n.t("brew.measurements.density.title") }}</h3>
    <div class="scale" role="group" :aria-label="i18n.t('brew.measurements.density.title')">
      <ha-button
        :appearance="scale === 'plato' ? 'accent' : 'plain'"
        :aria-pressed="scale === 'plato'"
        @click="scale = 'plato'"
      >°P</ha-button>
      <ha-button
        :appearance="scale === 'sg' ? 'accent' : 'plain'"
        :aria-pressed="scale === 'sg'"
        @click="scale = 'sg'"
      >SG</ha-button>
    </div>
    <ReportChart
      v-if="density.some(({ observation }) => observation.density !== null)"
      :points="densityPoints"
      mode="line"
      :locale="hass?.language ?? 'en'"
      :number-format="hass?.locale?.number_format"
      :dark="hass?.themes?.darkMode ?? false"
      :title="i18n.t('brew.measurements.density.title')"
      :x-label="i18n.t('brew.report.chart_time')"
      :y-label="unit"
      :values-label="i18n.t('brew.report.chart_values')"
      :unavailable-label="i18n.t('ui.states.unavailable')"
      :x-min="0"
      :x-max="maxTime"
      :x-annotations="densityAnnotations"
      :point-annotations="target"
      :show-values="false"
      color="#3784DB"
    />
    <p v-else class="hint">{{ i18n.t("ui.states.no_data") }}</p>
    <details v-if="density.length || changes.length">
      <summary>{{ i18n.t("brew.report.chart_values") }}</summary>
      <table v-if="density.length">
        <thead>
          <tr>
            <th scope="col">{{ i18n.t("brew.report.chart_time") }}</th>
            <th scope="col">{{ i18n.t("brew.fields.stage") }}</th>
            <th scope="col">{{ unit }}</th>
            <th scope="col">{{ i18n.t("brew.report.original_reading") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(point, index) in density" :key="index">
            <td>{{ value(point.x, "1") }}</td>
            <td>{{ display.stage(point.observation.stage) }}</td>
            <td>{{ value(point.observation.density?.[scale] ?? null, "1") }}</td>
            <td>{{ point.row ? display.facts(point.row).filter(Boolean).join(" · ") : "—" }}</td>
          </tr>
        </tbody>
      </table>
      <dl v-for="{ x, row } in changes" :key="row.entry.id">
        <dt>{{ value(x, i18n.t("brew.report.seconds")) }}</dt>
        <dd>{{ display.label(row) }} · {{ display.facts(row).filter(Boolean).join(" · ") }}</dd>
      </dl>
      <p v-if="target.length">OG · {{ value(target[0].x, i18n.t("brew.report.seconds")) }} · {{ value(target[0].y, unit) }}</p>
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
  table-layout: fixed;
  border-collapse: collapse;
  font-size: 0.875em;
}
th,
td {
  padding: 0.25rem;
  text-align: start;
  overflow-wrap: anywhere;
  vertical-align: top;
}
</style>
