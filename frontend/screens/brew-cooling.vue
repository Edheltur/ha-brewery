<script setup lang="ts">
import { computed } from "vue";
import ReportChart from "../charts/report-chart.vue";
import type { BrewState } from "../websocket/models.jsonschema";
import { coolingPoints, relativeSeconds } from "./report/report-timeline";
import { useReportFormat } from "./report/report-format";
import { useRecipeScreenUi } from "./recipe-screen-ui";

const props = defineProps<{ state: BrewState; elapsed?: number }>();
const { hass } = useRecipeScreenUi();
const { text, value } = useReportFormat();
const points = computed(() =>
  coolingPoints(props.state.stage_started_at, props.state.cooling ?? []),
);
const last = computed(() => props.state.cooling?.at(-1));
const age = computed(() => {
  if (!last.value) return 0;
  const seconds =
    props.elapsed === undefined
      ? relativeSeconds(last.value.occurred_at, props.state.observed_at)
      : props.elapsed - relativeSeconds(props.state.stage_started_at, last.value.occurred_at);
  return Math.max(0, Math.floor(seconds));
});
</script>

<template>
  <div v-if="last">
    <p>
      {{ text("brew.measurements.temperature.title") }} ·
      {{ value(last.temperature_c, text("units.temperature.C")) }}
    </p>
    <p>
      {{
        text("brew.messages.last_wort_reading", {
          time: value(age, text("brew.report.seconds")) ?? "",
        })
      }}
    </p>
    <p v-if="state.cooling_c_per_minute != null">
      {{ text("brew.fields.cooling_rate") }} ·
      {{ value(state.cooling_c_per_minute, text("brew.report.c_per_min")) }}
    </p>
    <ReportChart
      v-if="points.length > 1"
      :points="points"
      mode="pchip"
      :locale="hass?.language ?? 'en'"
      :number-format="hass?.locale?.number_format"
      :dark="hass?.themes?.darkMode ?? false"
      :title="text('brew.measurements.temperature.title')"
      :x-label="text('brew.report.chart_time')"
      :y-label="text('units.temperature.C')"
      :values-label="text('brew.report.chart_values')"
      :unavailable-label="text('ui.states.unavailable')"
      :x-min="0"
      color="#38BBD5"
    />
  </div>
</template>
