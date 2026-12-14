<script setup lang="ts">
import { computed } from "vue";
import type { BrewReport } from "../use-brew-report";
import { useReportFormat } from "./report-format";

const props = defineProps<{ report: BrewReport }>();
const { i18n, value } = useReportFormat();
const rows = computed(() => {
  const { volumes, extract } = props.report;
  const density = extract.fermenters_estimate.density;
  return [
    {
      label: i18n.value.t("brew.report.summary_volume"),
      unit: "l",
      plan: volumes.planned_transfer_l,
      actual: volumes.transferred_l,
      delta: volumes.transfer_delta_l,
    },
    {
      label: "OG · °P",
      unit: "plato",
      plan: extract.target_density?.plato ?? null,
      actual: density?.plato ?? null,
      delta: extract.final_density_delta?.plato ?? null,
    },
    {
      label: "OG · SG",
      unit: "sg",
      plan: extract.target_density?.sg ?? null,
      actual: density?.sg ?? null,
      delta: extract.final_density_delta?.sg ?? null,
    },
    {
      label: i18n.value.t("brew.report.efficiency"),
      unit: "%",
      deltaUnit: "pp",
      plan: extract.planned_brewhouse_efficiency_pct,
      actual: extract.fermenters_estimate.efficiency_pct,
      delta: extract.brewhouse_efficiency_delta_pp,
    },
  ];
});
</script>

<template>
  <section>
    <h3>{{ i18n.t("brew.report.summary") }}</h3>
    <table :aria-label="i18n.t('brew.report.summary')">
      <thead>
        <tr>
          <th scope="col">{{ i18n.t("brew.report.metric") }}</th>
          <th scope="col">{{ i18n.t("brew.report.plan") }}</th>
          <th scope="col">{{ i18n.t("brew.report.actual") }}</th>
          <th scope="col">{{ i18n.t("brew.report.delta") }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="row.unit">
          <th scope="row">{{ row.label }}</th>
          <td>{{ value(row.plan, row.unit) }}</td>
          <td>{{ value(row.actual, row.unit) }}</td>
          <td>{{ value(row.delta, row.deltaUnit ?? row.unit, true) }}</td>
        </tr>
      </tbody>
    </table>
    <p class="hint">
      {{ i18n.t("brew.report.reference") }} {{ i18n.t("brew.report.efficiency_note") }}
      <template v-if="report.extract.fermenters_estimate.density">
        {{ i18n.t("brew.report.og_estimate_note") }}
      </template>
    </p>
  </section>
</template>

<style scoped>
table {
  width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
  font-size: 0.875em;
}
th,
td {
  padding: 0.35rem 0.15rem;
  text-align: end;
  border-block-end: 1px solid var(--divider-color);
}
th:first-child {
  width: 42%;
  text-align: start;
}
td {
  font-variant-numeric: tabular-nums;
}
.hint {
  color: var(--secondary-text-color);
  font-size: 0.875em;
}
</style>
