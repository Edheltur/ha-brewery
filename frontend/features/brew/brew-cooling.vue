<script setup lang="ts">
import { seriesColor } from "./brew-stage-appearance";
import { computed } from "vue";
import MetricCard from "../../shared/components/metric-card.vue";
import MetricGrid from "../../shared/components/metric-grid.vue";
import CoolingMeasurements from "../report/cooling-measurements.vue";
import ReportChart from "../../shared/charts/report-chart.vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import { journalDisplay } from "./brew-display";
import BrewClock from "./brew-clock.vue";
import { relativeSeconds } from "../../shared/formatting/date-time-format";
import { coolingPoints } from "../report/report-timeline";
import { useReportFormat } from "../report/report-format";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

const props = defineProps<{ state: BrewState }>();
const { formatting, language, numberFormat, dark } = useRecipeScreenUi();
const { i18n, text, value, timeAxis } = useReportFormat();
const points = computed(() =>
  coolingPoints(props.state.stage_started_at, props.state.cooling ?? []),
);
const display = computed(() => journalDisplay(i18n.value, formatting.value, props.state.time_zone));
const last = computed(() => props.state.cooling?.at(-1));
function age(elapsed: number | undefined) {
  if (!last.value) return 0;
  const seconds =
    elapsed === undefined
      ? relativeSeconds(last.value.occurred_at, props.state.observed_at)
      : elapsed - relativeSeconds(props.state.stage_started_at, last.value.occurred_at);
  return Math.max(0, Math.floor(seconds));
}
</script>

<template>
  <div v-if="last">
    <MetricGrid class="cooling-metrics">
      <MetricCard
        :label="text('brew.measurements.temperature.title')"
        :value="value(last.temperature_c, 'C')"
      >
        <template #hint>
          <BrewClock v-slot="{ elapsed }">
            {{
              text("brew.messages.cooling_point_age", { time: value(age(elapsed), "sec") ?? "" })
            }}
          </BrewClock>
        </template>
      </MetricCard>
      <MetricCard
        :label="text('brew.fields.cooling_rate')"
        :value="value(state.cooling_c_per_minute ?? null, 'c_per_min')"
      >
        <template #hint>{{ text("brew.fields.cooling_rate_basis") }}</template>
      </MetricCard>
    </MetricGrid>
    <div class="cooling-series">
      <ReportChart
        v-if="points.length > 1"
        :points="points"
        mode="pchip"
        :locale="language"
        :number-format="numberFormat"
        :dark="dark"
        :title="text('brew.measurements.temperature.title')"
        :time-axis="timeAxis('stage')"
        :x-label="text('brew.report.chart_time')"
        y-unit="C"
        automatic-y-ticks
        :y-label="text('units.temperature.C')"
        :y-tick-unit="text('units.temperature.C')"
        :values-label="text('brew.report.chart_values')"
        :unavailable-label="text('ui.states.unavailable')"
        :x-min="0"
        :color="seriesColor('temperature', dark)"
        :show-values="false"
        :point-details="
          state.cooling?.map((reading, index) =>
            [
              display.duration(points[index].x),
              display.eventTime(reading.occurred_at),
              value(reading.temperature_c, 'C'),
            ].join('\n'),
          )
        "
      />
      <CoolingMeasurements
        :readings="state.cooling ?? []"
        :elapsed="points.map((point) => point.x)"
        :zone="state.time_zone"
      />
    </div>
  </div>
</template>

<style scoped>
.cooling-series {
  border: 1px solid var(--divider-color);
  border-radius: var(--ha-border-radius-md, 8px);
  padding: var(--ha-space-2, 8px);
}
</style>
