<script setup lang="ts">
import { computed } from "vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import { journalDisplay } from "../brew/brew-display";
import { seriesColor } from "../brew/brew-stage-appearance";
import ReportChart from "../../shared/charts/report-chart.vue";
import type { BrewReport } from "./use-brew-report";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { useReportFormat } from "./report-format";
import { boilTimeline } from "./report-timeline";

const props = defineProps<{ report: BrewReport; state: BrewState }>();
const { formatting, language, numberFormat, dark } = useRecipeScreenUi();
const { i18n, text, value, checkpointText, timeAxis } = useReportFormat();
const display = computed(() => journalDisplay(i18n.value, formatting.value, props.state.time_zone));
const stage = computed(() => props.report.stages.find(({ stage }) => stage === "boil"));
const timeline = computed(() =>
  stage.value ? boilTimeline(stage.value, props.report.boil_conditions) : undefined,
);
const rows = computed(() => {
  const v = props.report.volumes;
  return [
    [
      v.evaporation_balance_l !== null && v.evaporation_l_per_hour === null
        ? "evaporation_mismatch"
        : "evaporation",
      v.evaporation_balance_l,
      "l",
      true,
    ],
    ["evaporation_rate_volume", v.evaporation_l_per_hour, "l_per_hour", true],
    ["evaporation_rate_percent", v.evaporation_pct_per_hour, "pct_per_hour", true],
  ] as const;
});
function lidLabel(open: boolean | null) {
  return open === null
    ? i18n.value.t("ui.states.unknown")
    : i18n.value.t(
        open ? "brew.journal.fields.lid_position_open" : "brew.journal.fields.lid_position_closed",
      );
}
function powerDetails(x: number) {
  const record = timeline.value?.records.findLast((reading) => reading.x === x);
  if (!record) return undefined;
  return [
    display.value.duration(x),
    display.value.eventTime(record.occurred_at),
    value(record.power_w, "W"),
    lidLabel(record.lid_open),
  ].join("\n");
}
function lidClass(open: boolean | null) {
  return open === null ? "unknown" : open ? "open" : "closed";
}
const powerTooltips = computed(() => timeline.value?.power.map(({ x }) => powerDetails(x)));
</script>

<template>
  <section>
    <h3>
      {{
        text(
          report.volumes.thermal_stage === "heating"
            ? "process.stages.heating.title"
            : "process.stages.boil.title",
        )
      }}
    </h3>
    <dl>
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
        <dd>{{ value(timeline.records[0].power_w, "W") }}</dd>
        <dt>{{ i18n.t("brew.journal.fields.lid_open") }}</dt>
        <dd>{{ lidLabel(timeline.records[0].lid_open) }}</dd>
        <dt>{{ i18n.t("brew.report.measurement_time") }}</dt>
        <dd>
          {{ display.duration(timeline.records[0].x) }} ·
          {{ display.eventTime(timeline.records[0].occurred_at) }}
        </dd>
      </dl>
      <template v-else>
        <ReportChart
          :points="timeline.power"
          :point-details="powerTooltips"
          mode="stepline"
          :locale="language"
          :number-format="numberFormat"
          :dark="dark"
          :title="text('brew.journal.fields.power_w')"
          :time-axis="timeAxis('stage')"
          :x-label="text('brew.report.chart_time')"
          :y-label="text('units.power.W')"
          :y-tick-unit="text('units.power.W')"
          :values-label="text('brew.report.chart_values')"
          :unavailable-label="text('ui.states.unavailable')"
          :x-min="0"
          :x-max="stage && stage.elapsed_seconds > 0 ? stage.elapsed_seconds : undefined"
          :show-values="false"
          :color="seriesColor('power', dark)"
        >
          <template #plot-footer="{ domain }">
            <template v-if="domain && domain.max > domain.min && timeline.lid.length">
              <p>{{ i18n.t("brew.journal.fields.lid_open") }}</p>
              <div
                aria-hidden="true"
                :style="{
                  /* ha-lint-disable-next-line ha-spacing -- Align the overlay with the measured time axis. */
                  marginLeft:
                    ((timeline.lid[0].from - domain.min) / (domain.max - domain.min)) * 100 + '%',
                  width:
                    ((timeline.lid.at(-1)!.to - timeline.lid[0].from) / (domain.max - domain.min)) *
                      100 +
                    '%',
                }"
              >
                <div class="lid-history">
                  <span
                    v-for="interval in timeline.lid"
                    :key="interval.from"
                    :class="lidClass(interval.open)"
                    :style="{ flexGrow: interval.to - interval.from }"
                  />
                </div>
                <div class="lid-endpoints">
                  <span>{{
                    timeline.lid[0].from === 0 ? 0 : display.duration(timeline.lid[0].from)
                  }}</span>
                  <span>{{ display.duration(timeline.lid.at(-1)!.to) }}</span>
                </div>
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
        <ha-expansion-panel :header="i18n.t('brew.report.chart_values') ?? ''">
          <div
            class="table-region"
            tabindex="0"
            role="region"
            :aria-label="text('process.stages.boil.title')"
          >
            <table>
              <thead>
                <tr>
                  <th scope="col">{{ i18n.t("brew.report.measurement_time") }}</th>
                  <th scope="col">{{ i18n.t("brew.journal.fields.power_w") }}</th>
                  <th scope="col">{{ i18n.t("brew.journal.fields.lid_open") }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(record, index) in timeline.records" :key="index">
                  <td>
                    {{ display.duration(record.x) }}
                    <div class="hint">{{ display.eventTime(record.occurred_at) }}</div>
                  </td>
                  <td>{{ value(record.power_w, "W") }}</td>
                  <td>{{ lidLabel(record.lid_open) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </ha-expansion-panel>
      </template>
    </template>
  </section>
</template>

<style scoped>
.lid-history {
  display: flex;
  height: 0.8rem;
}
.unknown {
  background: var(--divider-color);
}
.closed {
  /* ha-lint-disable-next-line ha-colors -- Lid timeline encodes open and closed intervals. */
  background: #d65c79;
}
.open {
  /* ha-lint-disable-next-line ha-colors -- Lid timeline encodes open and closed intervals. */
  background: #359b80;
}
.lid-endpoints,
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ha-space-2, 8px);
  font-size: var(--ha-font-size-s, 12px);
}
.lid-endpoints {
  justify-content: space-between;
  overflow-wrap: anywhere;
}
.legend i {
  display: inline-block;
  width: 0.7rem;
  height: 0.7rem;
  margin-inline-end: var(--ha-space-1, 4px);
}
table {
  inline-size: 100%;
  border-collapse: collapse;
}
th,
td {
  padding: var(--ha-space-1, 4px);
  text-align: start;
  overflow-wrap: normal;
}
</style>
