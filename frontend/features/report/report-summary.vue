<script setup lang="ts">
import { computed } from "vue";
import MetricCard from "../../shared/components/metric-card.vue";
import MetricGrid from "../../shared/components/metric-grid.vue";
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
    <MetricGrid class="summary-grid">
      <MetricCard v-for="row in rows" :key="row.label" :label="row.label" :value="row.actual">
        <template v-if="row.plan !== undefined" #hint>
          {{ i18n.t("brew.report.plan") }} · {{ row.plan }}
        </template>
      </MetricCard>
    </MetricGrid>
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
