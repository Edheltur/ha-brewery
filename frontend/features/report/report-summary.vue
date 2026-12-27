<script setup lang="ts">
import { computed } from "vue";
import type { BrewReport } from "./use-brew-report";
import { useReportFormat } from "./report-format";

const props = defineProps<{ report: BrewReport; duration: string }>();
const { i18n, value } = useReportFormat();
const rows = computed(() => {
  const { volumes, extract } = props.report;
  return [
    {
      label: i18n.value.t(
        volumes.final_output_l === undefined
          ? "brew.report.summary_volume"
          : "brew.report.final_output",
      ),
      plan: value(
        volumes.planned_output_l === undefined
          ? volumes.planned_transfer_l
          : volumes.planned_output_l,
        "l",
      ),
      actual: value(
        volumes.final_output_l === undefined ? volumes.transferred_l : volumes.final_output_l,
        "l",
      ),
    },
    {
      label: "OG",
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
      label: i18n.value.t(
        volumes.final_output_l === undefined
          ? "brew.report.efficiency"
          : "brew.report.extract_recovery",
      ),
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
    <p v-if="report.volumes.final_output_issue" class="hint">
      {{ i18n.t(`brew.report.final_volume_${report.volumes.final_output_issue}`) }}
    </p>
    <p
      v-else-if="
        report.volumes.final_output_l === undefined && report.extract.fermenters_estimate.density
      "
      class="hint"
    >
      {{ i18n.t("brew.report.og_estimate_note") }}
    </p>
  </section>
</template>

<style scoped>
.summary-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--ha-space-2, 8px);
}
.summary-grid > div {
  padding: var(--ha-space-2, 8px);
  border: 1px solid var(--divider-color);
  border-radius: var(--ha-border-radius-md, 8px);
}
dt {
  font-weight: 500;
}
.summary-grid dd {
  text-align: start;
}
dd:first-of-type {
  font-size: max(var(--ha-font-size-xl, 20px), var(--ha-font-size-m, 14px));
}
</style>
