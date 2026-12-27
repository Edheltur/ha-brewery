<script setup lang="ts">
import { computed } from "vue";
import type { BrewReport } from "./use-brew-report";
import { useReportFormat } from "./report-format";

const props = defineProps<{ report: BrewReport }>();
const { i18n, value, checkpointText } = useReportFormat();
const initialFinal = computed(() => {
  const v = props.report.volumes;
  return [
    ["initial_ratio", v.initial_ratio_l_per_kg, v.planned_initial_ratio_l_per_kg],
    ["final_ratio", v.final_ratio_l_per_kg, v.planned_final_ratio_l_per_kg],
  ] as const;
});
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
    <dl v-if="report.volumes.final_output_l !== undefined">
      <template v-for="[key, fact, plan] in initialFinal" :key="key">
        <dt>{{ checkpointText(report, key) }}</dt>
        <dd>
          {{ value(fact ?? null, "l/kg") }}
          <span class="hint"
            >{{ i18n.t("brew.report.plan") }} · {{ value(plan ?? null, "l/kg") }}</span
          >
        </dd>
      </template>
      <dt>{{ checkpointText(report, "total_water") }}</dt>
      <dd>{{ value(report.volumes.total_water_l, "l") }}</dd>
      <dt>{{ checkpointText(report, "water_yield") }}</dt>
      <dd>{{ value(report.volumes.water_yield_pct, "%") }}</dd>
      <template v-if="report.volumes.thermal_stage === 'boil'">
        <dt>{{ checkpointText(report, "boil_start") }}</dt>
        <dd>{{ value(report.volumes.boil_start_l, "l") }}</dd>
        <dt>{{ checkpointText(report, "boil_end") }}</dt>
        <dd>{{ value(report.volumes.boil_end_l, "l") }}</dd>
      </template>
      <template v-if="report.volumes.has_transfer ?? report.volumes.transferred_l != null">
        <dt>{{ checkpointText(report, "physical_transfer") }}</dt>
        <dd>{{ value(report.volumes.transferred_l, "l") }}</dd>
      </template>
    </dl>
    <template v-else v-for="{ title, rows } in groups" :key="title">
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
    <p
      v-if="
        report.volumes.final_output_l !== undefined &&
        (report.volumes.final_ratio_l_per_kg === null || report.volumes.total_water_l === null)
      "
      class="hint"
    >
      {{ i18n.t("brew.report.pre_pitch_inputs") }}
    </p>
    <p v-if="report.volumes.final_output_l === undefined" class="hint">
      {{ i18n.t("brew.report.water_loss_note") }}
    </p>
  </section>
</template>
