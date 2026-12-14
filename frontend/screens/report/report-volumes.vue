<script setup lang="ts">
import { computed } from "vue";
import type { BrewReport } from "../use-brew-report";
import { useReportFormat } from "./report-format";

const props = defineProps<{ report: BrewReport }>();
const { i18n, value, checkpointText } = useReportFormat();
const groups = computed(() => {
  const { volumes: v, extract: e } = props.report;
  return [
    {
      title: "water_use",
      rows: [
        ["mash_water", v.mash_water_l, "l"],
        ["sparge_water", v.sparge_water_l, "l"],
        ["top_up", v.boil_top_up_l, "l"],
        ["total_water", v.total_water_l, "l"],
      ],
    },
    {
      title: "wort_volumes",
      rows: [
        ["boil_start", v.boil_start_l, "l"],
        ["boil_end", v.boil_end_l, "l"],
        ["transferred", v.transferred_l, "l"],
        ["residual", v.residual_l, "l"],
      ],
    },
    {
      title: "volume_indicators",
      rows: [
        ["mash_ratio", v.mash_water_l_per_kg, "l/kg"],
        ["water_yield", v.water_yield_pct, "%"],
        ["specific_water", v.water_l_per_transferred_l, "l/l"],
        ["water_loss", e.estimated_pre_boil_water_loss_kg, "kg"],
        ["specific_water_loss", e.estimated_pre_boil_water_loss_kg_per_kg, "kg/kg"],
      ],
    },
  ] as const;
});
</script>

<template>
  <section>
    <h3>{{ i18n.t("brew.report.volumes") }}</h3>
    <p class="hint">{{ i18n.t("brew.report.reference") }}</p>
    <template v-for="{ title, rows } in groups" :key="title">
      <h4>{{ i18n.t(`brew.report.${title}`) }}</h4>
      <dl>
        <template v-for="[key, amount, unit] in rows" :key="key">
          <dt>{{ checkpointText(report, key) }}</dt>
          <dd>{{ value(amount, unit) }}</dd>
        </template>
      </dl>
    </template>
    <p class="hint">{{ i18n.t("brew.report.water_loss_note") }}</p>
  </section>
</template>
