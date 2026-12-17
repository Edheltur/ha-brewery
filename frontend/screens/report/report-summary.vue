<script setup lang="ts">
import { computed } from "vue";
import type { BrewReport } from "../use-brew-report";
import { useReportFormat } from "./report-format";

const props = defineProps<{ report: BrewReport; duration: string }>();
const { i18n, value } = useReportFormat();
const rows = computed(() => {
  const { volumes, extract } = props.report;
  return [
    {
      label: i18n.value.t("brew.report.summary_volume"),
      plan: value(volumes.planned_transfer_l, "l"),
      actual: value(volumes.transferred_l, "l"),
    },
    {
      label: "OG · °P",
      plan: value(extract.target_density?.plato ?? null, "plato"),
      actual: value(extract.fermenters_estimate.density?.plato ?? null, "plato"),
    },
    {
      label: i18n.value.t(
        ["completed", "cancelled"].includes(props.report.stage)
          ? "brew.report.total_duration"
          : "brew.report.finished_duration",
      ),
      actual: props.duration,
    },
    {
      label: i18n.value.t("brew.report.efficiency"),
      actual: value(extract.fermenters_estimate.efficiency_pct, "%"),
    },
  ];
});
</script>

<template>
  <section class="summary">
    <h3>{{ i18n.t("brew.report.summary") }}</h3>
    <dl class="summary-grid">
      <div v-for="row in rows" :key="row.label">
        <dt>{{ row.label }}</dt>
        <dd>{{ row.actual }}</dd>
        <dd v-if="row.plan !== undefined" class="hint">
          {{ i18n.t("brew.report.plan") }} · {{ row.plan }}
        </dd>
      </div>
    </dl>
    <p v-if="report.extract.fermenters_estimate.density" class="hint">
      {{ i18n.t("brew.report.og_estimate_note") }}
    </p>
  </section>
</template>

<style scoped>
.summary-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.6rem;
}
.summary-grid > div {
  padding: 0.65rem;
  border: 1px solid var(--divider-color);
  border-radius: 0.5rem;
}
dt {
  font-weight: 500;
}
.summary-grid dd {
  text-align: start;
}
dd:first-of-type {
  font-size: 1.35em;
}
</style>
