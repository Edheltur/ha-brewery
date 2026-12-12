<script setup lang="ts">
import { computed } from "vue";
import type { BrewReport } from "../use-brew-report";
import ReportBar from "./report-bar.vue";
import { useReportFormat } from "./report-format";

const props = defineProps<{ report: BrewReport }>();
const { i18n, value, checkpointText } = useReportFormat();
const points = computed(
  () =>
    [
      { key: "boil_start", efficiency: "mash_efficiency", data: props.report.extract.boil_start },
      { key: "boil_end", efficiency: "kettle_efficiency", data: props.report.extract.boil_end },
      {
        key: "fermenters",
        efficiency: "efficiency",
        data: props.report.extract.fermenters_estimate,
      },
    ] as const,
);
const efficiencyMax = computed(() =>
  Math.max(100, ...points.value.map(({ data }) => data.efficiency_pct ?? 0)),
);
const massMax = computed(() =>
  Math.max(0, ...points.value.flatMap(({ data }) => [data.mass_kg ?? 0, data.potential_kg ?? 0])),
);
const balance = computed(() => {
  const e = props.report.extract;
  return [
    ["unrecovered_extract", e.unrecovered_mash_extract_kg],
    ["added_extract", e.boil_added_extract_kg],
    ["extract_balance", e.boil_extract_balance_kg],
    ["extract_left_out", e.extract_left_out_of_fermenters_kg],
  ] as const;
});
</script>

<template>
  <section>
    <h3>{{ i18n.t("brew.report.extract") }}</h3>
    <p class="hint">{{ i18n.t("brew.report.efficiency_note") }}</p>
    <div v-for="point in points" :key="point.key">
      <dl>
        <dt>{{ i18n.t(`brew.report.${point.efficiency}`) }}</dt>
        <dd>{{ value(point.data.efficiency_pct, "%") }}</dd>
      </dl>
      <ReportBar
        v-if="point.data.efficiency_pct !== null"
        :segments="[{ value: point.data.efficiency_pct }]"
        :maximum="efficiencyMax"
        :marker="100"
      />
    </div>
    <p v-if="points.some(({ data }) => data.efficiency_pct !== null)" class="hint">
      {{ i18n.t("brew.report.efficiency_marker") }}
    </p>
    <h4>{{ i18n.t("brew.report.extract_mass") }}</h4>
    <div v-for="point in points" :key="point.key">
      <strong>{{ checkpointText(report, `points.${point.key}`) }}</strong>
      <dl>
        <dt>{{ i18n.t("brew.report.potential") }}</dt>
        <dd>{{ value(point.data.potential_kg, "kg") }}</dd>
      </dl>
      <ReportBar
        v-if="point.data.potential_kg !== null"
        :segments="[{ value: point.data.potential_kg, color: 'var(--secondary-text-color)' }]"
        :maximum="massMax"
      />
      <dl>
        <dt>{{ i18n.t("brew.report.actual") }}</dt>
        <dd>{{ value(point.data.mass_kg, "kg") }}</dd>
      </dl>
      <ReportBar
        v-if="point.data.mass_kg !== null"
        :segments="[{ value: point.data.mass_kg }]"
        :maximum="massMax"
      />
    </div>
    <dl>
      <template v-for="[key, amount] in balance" :key="key">
        <dt>{{ i18n.t(`brew.report.${key}`) }}</dt>
        <dd>{{ value(amount, "kg", key === "extract_balance") }}</dd>
      </template>
    </dl>
    <table :aria-label="i18n.t('brew.report.specific_extract')">
      <thead>
        <tr>
          <th scope="col">{{ i18n.t("brew.report.point") }}</th>
          <th scope="col">{{ i18n.t("brew.report.specific_extract") }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="point in points" :key="point.key">
          <th scope="row">{{ checkpointText(report, `points.${point.key}`) }}</th>
          <td>{{ value(point.data.extract_kg_per_kg, "kg/kg") }}</td>
        </tr>
      </tbody>
    </table>
  </section>
</template>

<style scoped>
table {
  width: 100%;
  border-collapse: collapse;
}
th,
td {
  padding: 0.35rem 0;
  text-align: start;
  border-block-end: 1px solid var(--divider-color);
}
th:last-child,
td {
  text-align: end;
  font-variant-numeric: tabular-nums;
}
</style>
