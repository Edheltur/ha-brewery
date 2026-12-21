<script setup lang="ts">
import { computed } from "vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import { journalDisplay } from "../brew/brew-display";
import type { BrewReport } from "./use-brew-report";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { useReportFormat } from "./report-format";

const props = defineProps<{
  readings: BrewReport["cooling"];
  elapsed: readonly number[];
  zone: BrewState["time_zone"];
}>();
const { formatting } = useRecipeScreenUi();
const { i18n, text, value } = useReportFormat();
const display = computed(() => journalDisplay(i18n.value, formatting.value, props.zone));
</script>

<template>
  <ha-expansion-panel v-if="readings.length" :header="text('brew.report.chart_values')">
    <table :aria-label="text('brew.measurements.temperature.title')">
      <thead>
        <tr>
          <th scope="col">{{ text("brew.report.measurement_time") }}</th>
          <th scope="col">{{ text("units.temperature.C") }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(reading, index) in readings" :key="index">
          <td>
            {{ display.duration(elapsed[index]) }}
            <div class="recorded-time">
              <time :datetime="reading.occurred_at">{{
                display.eventTime(reading.occurred_at)
              }}</time>
            </div>
          </td>
          <td>{{ value(reading.temperature_c, "C") }}</td>
        </tr>
      </tbody>
    </table>
  </ha-expansion-panel>
</template>

<style scoped>
table {
  border-collapse: collapse;
  inline-size: 100%;
  font-size: var(--ha-font-size-s, 12px);
}
th,
td {
  padding: var(--ha-space-1, 4px);
  text-align: start;
  vertical-align: top;
}
.recorded-time {
  color: var(--secondary-text-color);
  font-size: var(--ha-font-size-s, 12px);
}
</style>
