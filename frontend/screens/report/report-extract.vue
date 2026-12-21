<script setup lang="ts">
import { computed } from "vue";
import type { BrewReport } from "../use-brew-report";
import { useReportFormat } from "./report-format";

const props = defineProps<{ report: BrewReport }>();
const { i18n, value, checkpointText } = useReportFormat();
const points = computed(() => {
  const { boil_start, boil_end, fermenters_estimate } = props.report.extract;
  return [
    { key: "points.boil_start", data: boil_start },
    { key: "points.boil_end", data: boil_end },
    { key: "points.fermenters", data: fermenters_estimate },
  ];
});
const commonPotential = computed(() => {
  const potential = points.value[0].data.potential_kg;
  return points.value.every(({ data }) => data.potential_kg === potential) ? potential : null;
});
const balance = computed(() => {
  const e = props.report.extract;
  return [
    ["unrecovered_extract", e.unrecovered_mash_extract_kg, "kg", false],
    ["extract_balance", e.boil_extract_balance_kg, "kg", true],
    ["extract_left_out", e.extract_left_out_of_fermenters_kg, "kg", false],
    ["transferred_pct", props.report.volumes.transferred_wort_pct, "%", false],
  ] as const;
});
</script>

<template>
  <section>
    <h3>{{ i18n.t("brew.report.extract") }}</h3>
    <table>
      <thead>
        <tr>
          <th scope="col">{{ i18n.t("brew.report.point") }}</th>
          <th scope="col">{{ i18n.t("brew.report.extract_mass") }}</th>
          <th scope="col" :aria-label="i18n.t('brew.report.extract')">
            {{ i18n.t("brew.report.efficiency_short") }}
          </th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="{ key, data } in points" :key="key">
          <th scope="row">
            {{ checkpointText(report, key) }}
            <div v-if="commonPotential === null && data.potential_kg !== null" class="hint">
              {{ i18n.t("brew.report.potential") }} · {{ value(data.potential_kg, "kg") }}
            </div>
          </th>
          <td>{{ value(data.mass_kg, "kg") }}</td>
          <td>{{ value(data.efficiency_pct, "%") }}</td>
        </tr>
      </tbody>
    </table>
    <p v-if="commonPotential !== null" class="hint">
      {{ i18n.t("brew.report.potential") }} · {{ value(commonPotential, "kg") }}
    </p>
    <p class="hint">{{ i18n.t("brew.report.efficiency_note") }}</p>
    <h4>{{ i18n.t("brew.report.specific_extract") }}</h4>
    <dl>
      <template v-for="{ key, data } in points" :key="key">
        <dt>{{ checkpointText(report, key) }}</dt>
        <dd>{{ value(data.extract_kg_per_kg, "kg/kg") }}</dd>
      </template>
    </dl>
    <h4>{{ i18n.t("brew.report.extract_balance_title") }}</h4>
    <dl>
      <template v-for="[key, amount, unit, signed] in balance" :key="key">
        <dt>{{ i18n.t(`brew.report.${key}`) }}</dt>
        <dd>{{ value(amount, unit, signed) }}</dd>
      </template>
    </dl>
  </section>
</template>

<style scoped>
table {
  width: 100%;
  border-collapse: collapse;
}
th,
td {
  padding: var(--ha-space-1, 4px);
  text-align: start;
  border-block-end: 1px solid var(--divider-color);
}
td {
  text-align: end;
  font-variant-numeric: tabular-nums;
}
</style>
