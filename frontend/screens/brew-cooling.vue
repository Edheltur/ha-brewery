<script setup lang="ts">
import { computed } from "vue";
import ReportChart from "../charts/report-chart.vue";
import type { BrewState } from "../websocket/models.jsonschema";
import BrewClock from "./brew-clock.vue";
import { relativeSeconds } from "../date-time-format";
import { coolingPoints } from "./report/report-timeline";
import { useReportFormat } from "./report/report-format";
import { useRecipeScreenUi } from "./recipe-screen-ui";

const props = defineProps<{ state: BrewState }>();
const { language, numberFormat, dark } = useRecipeScreenUi();
const { text, value, timeAxis } = useReportFormat();
const points = computed(() =>
  coolingPoints(props.state.stage_started_at, props.state.cooling ?? []),
);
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
    <p>
      {{ text("brew.measurements.temperature.title") }} ·
      {{ value(last.temperature_c, "C") }}
    </p>
    <BrewClock v-slot="{ elapsed }">
      <p>
        {{
          text("brew.messages.last_wort_reading", {
            time: value(age(elapsed), "sec") ?? "",
          })
        }}
      </p>
    </BrewClock>
    <p v-if="state.cooling_c_per_minute != null">
      {{ text("brew.fields.cooling_rate") }} ·
      {{ value(state.cooling_c_per_minute, "c_per_min") }}
    </p>
    <ReportChart
      show-caption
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
      :values-label="text('brew.report.chart_values')"
      :unavailable-label="text('ui.states.unavailable')"
      :x-min="0"
      color="#38BBD5"
    />
  </div>
</template>
