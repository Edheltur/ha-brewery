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
        ["mash_water", v.mash_water_l, "l", true],
        ["sparge_water", v.sparge_water_l, "l"],
        ["top_up", v.boil_top_up_l, "l"],
        ["total_water", v.total_water_l, "l", true],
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
        ["mash_ratio", v.mash_water_l_per_kg, "l/kg", true],
        ["water_yield", v.water_yield_pct, "%", true],
        ["specific_water", v.water_l_per_transferred_l, "l/l", true],
        ["water_loss", e.estimated_pre_boil_water_loss_kg, "kg", true],
        ["specific_water_loss", e.estimated_pre_boil_water_loss_kg_per_kg, "kg/kg", true],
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
        <template v-for="[key, amount, unit, dependsOnMashWater] in rows" :key="key">
          <dt>{{ checkpointText(report, key) }}</dt>
          <dd>
            {{ value(amount, unit) }}
            <template v-if="amount !== null && dependsOnMashWater">
              <template v-if="report.volumes.mash_water_source === 'plan'">
                ({{
                  i18n.t(
                    key === "mash_water"
                      ? "brew.report.mash_water_plan"
                      : "brew.report.mash_water_estimate",
                  )
                }})
              </template>
              <template
                v-else-if="key === 'mash_water' && report.volumes.mash_water_source === 'recorded'"
              >
                ({{ i18n.t("brew.report.mash_water_recorded") }})
              </template>
            </template>
          </dd>
        </template>
      </dl>
    </template>
    <p class="hint">{{ i18n.t("brew.report.water_loss_note") }}</p>
  </section>
</template>
