<script setup lang="ts">
import { computed } from "vue";
import ReportChart from "../../charts/report-chart.vue";
import type { BrewReport } from "../use-brew-report";
import { useRecipeScreenUi } from "../recipe-screen-ui";
import { useReportFormat } from "./report-format";
import { boilTimeline } from "./report-timeline";

const props = defineProps<{ report: BrewReport }>();
const { hass } = useRecipeScreenUi();
const { i18n, text, value, checkpointText } = useReportFormat();
const stage = computed(() => props.report.stages.find(({ stage }) => stage === "boil"));
const timeline = computed(() =>
  stage.value ? boilTimeline(stage.value, props.report.boil_conditions) : undefined,
);
const rows = computed(() => {
  const v = props.report.volumes;
  return [
    ["evaporation", v.evaporation_balance_l, "l", true],
    ["evaporation_rate_volume", v.evaporation_l_per_hour, text("brew.report.l_per_hour"), true],
    [
      "evaporation_rate_percent",
      v.evaporation_pct_per_hour,
      text("brew.report.pct_per_hour"),
      true,
    ],
    ["boil_start", v.boil_start_l, "l"],
    ["boil_end", v.boil_end_l, "l"],
    ["top_up", v.boil_top_up_l, "l"],
  ] as const;
});
function lidLabel(open: boolean | null) {
  return open === null
    ? i18n.value.t("ui.states.unknown")
    : i18n.value.t(
        open ? "brew.journal.fields.lid_position_open" : "brew.journal.fields.lid_position_closed",
      );
}
function lidClass(open: boolean | null) {
  return open === null ? "unknown" : open ? "open" : "closed";
}
</script>

<template>
  <section>
    <h3>{{ text("process.stages.boil.title") }}</h3>
    <dl>
      <dt>{{ i18n.t("ui.fields.duration") }}</dt>
      <dd>
        {{ stage?.finished ? value(stage.elapsed_seconds, text("brew.report.seconds")) : "—" }}
      </dd>
      <template v-for="[key, amount, unit, signed] in rows" :key="key">
        <dt>{{ checkpointText(report, `${key}`) }}</dt>
        <dd>{{ value(amount, unit, signed) }}</dd>
      </template>
    </dl>
    <p
      v-if="
        report.volumes.evaporation_balance_l !== null && report.volumes.evaporation_balance_l < 0
      "
      class="hint"
    >
      {{ i18n.t("brew.report.negative_evaporation") }}
    </p>
    <template v-if="timeline?.records.length">
      <p class="hint">{{ i18n.t("brew.report.boil_settings_note") }}</p>
      <dl v-if="timeline.records.length === 1">
        <dt>{{ i18n.t("brew.journal.fields.power_w") }}</dt>
        <dd>{{ value(timeline.records[0].power_w, text("units.power.W")) }}</dd>
        <dt>{{ i18n.t("brew.journal.fields.lid_open") }}</dt>
        <dd>{{ lidLabel(timeline.records[0].lid_open) }}</dd>
        <dt>{{ i18n.t("brew.report.chart_time") }}</dt>
        <dd>{{ value(timeline.records[0].x, "1") }}</dd>
      </dl>
      <template v-else>
        <ReportChart
          :points="timeline.power"
          mode="stepline"
          :locale="hass?.language ?? 'en'"
          :number-format="hass?.locale?.number_format"
          :dark="hass?.themes?.darkMode ?? false"
          :title="text('brew.journal.fields.power_w')"
          :x-label="text('brew.report.chart_time')"
          :y-label="text('units.power.W')"
          :values-label="text('brew.report.chart_values')"
          :unavailable-label="text('ui.states.unavailable')"
          :x-min="0"
          :x-max="stage && stage.elapsed_seconds > 0 ? stage.elapsed_seconds : undefined"
          :show-values="false"
          color="#D65C79"
        >
          <template #plot-footer>
            <template v-if="stage && stage.elapsed_seconds > 0">
              <p>{{ i18n.t("brew.journal.fields.lid_open") }}</p>
              <div class="lid-history" aria-hidden="true">
                <span
                  v-for="interval in timeline.lid"
                  :key="interval.from"
                  :class="lidClass(interval.open)"
                  :style="{
                    width: ((interval.to - interval.from) / stage.elapsed_seconds) * 100 + '%',
                  }"
                />
              </div>
              <div class="axis" aria-hidden="true">
                <span>0</span>
                <span>{{ value(stage.elapsed_seconds, text("brew.report.seconds")) }}</span>
              </div>
            </template>
          </template>
        </ReportChart>
        <template v-if="stage && stage.elapsed_seconds > 0">
          <div class="legend">
            <span v-for="open in [null, false, true]" :key="String(open)">
              <i :class="lidClass(open)" aria-hidden="true" />{{ lidLabel(open) }}
            </span>
          </div>
        </template>
        <details>
          <summary>{{ i18n.t("brew.report.chart_values") }}</summary>
          <table>
            <thead>
              <tr>
                <th scope="col">{{ i18n.t("brew.report.chart_time") }}</th>
                <th scope="col">{{ i18n.t("brew.journal.fields.power_w") }}</th>
                <th scope="col">{{ i18n.t("brew.journal.fields.lid_open") }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(record, index) in timeline.records" :key="index">
                <td>{{ value(record.x, "1") }}</td>
                <td>{{ value(record.power_w, text("units.power.W")) }}</td>
                <td>{{ lidLabel(record.lid_open) }}</td>
              </tr>
            </tbody>
          </table>
        </details>
      </template>
    </template>
    <p v-else class="hint">{{ i18n.t("ui.states.no_data") }}</p>
  </section>
</template>

<style scoped>
.lid-history {
  display: flex;
  height: 0.8rem;
  background: var(--divider-color);
}
.unknown {
  background: var(--divider-color);
}
.closed {
  background: #d65c79;
}
.open {
  background: #359b80;
}
.axis,
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
  font-size: 0.875em;
}
.axis {
  justify-content: space-between;
}
.legend i {
  display: inline-block;
  width: 0.7rem;
  height: 0.7rem;
  margin-inline-end: 0.25rem;
}
table {
  inline-size: 100%;
  border-collapse: collapse;
}
th,
td {
  padding: 0.25rem;
  text-align: start;
  overflow-wrap: anywhere;
}
</style>
