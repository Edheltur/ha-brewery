<script setup lang="ts">
import { computed } from "vue";
import type { BrewReport } from "../use-brew-report";
import ReportBar from "./report-bar.vue";
import { useReportFormat } from "./report-format";

const props = defineProps<{ report: BrewReport }>();
const { i18n, value, checkpointText } = useReportFormat();
const water = computed(
  () =>
    [
      { key: "mash_water", liters: props.report.volumes.mash_water_l, color: "#3784DB" },
      { key: "sparge_water", liters: props.report.volumes.sparge_water_l, color: "#359B80" },
      { key: "top_up", liters: props.report.volumes.boil_top_up_l, color: "#D65C79" },
    ] as const,
);
const segments = computed(() =>
  water.value.flatMap(({ liters, color }) => (liters === null ? [] : [{ value: liters, color }])),
);
const rows = computed(() => {
  const v = props.report.volumes;
  return [
    {
      key: "boil_start",
      actual: v.boil_start_l,
      plan: v.planned_boil_start_l,
      delta: v.boil_start_delta_l,
    },
    { key: "boil_end", actual: v.boil_end_l, plan: null, delta: null },
    {
      key: "transferred",
      actual: v.transferred_l,
      plan: v.planned_transfer_l,
      delta: v.transfer_delta_l,
    },
  ] as const;
});
const maximum = computed(() =>
  Math.max(0, ...rows.value.flatMap(({ actual, plan }) => [actual ?? 0, plan ?? 0])),
);
const balance = computed(() => {
  const v = props.report.volumes;
  return [
    ["residual", v.residual_l, "l"],
    ["pre_boil_difference", v.pre_boil_volume_difference_l, "l", true],
    ["post_boil_difference", v.post_boil_volume_difference_l, "l", true],
    ["evaporation", v.evaporation_balance_l, "l", true],
    ["water_yield", v.water_yield_pct, "%"],
    ["specific_water", v.water_l_per_transferred_l, "l/l"],
    ["mash_ratio", v.mash_water_l_per_kg, "l/kg"],
    ["transferred_pct", v.transferred_wort_pct, "%"],
    ["water_loss", props.report.extract.estimated_pre_boil_water_loss_kg, "kg"],
    ["specific_water_loss", props.report.extract.estimated_pre_boil_water_loss_kg_per_kg, "kg/kg"],
  ] as const;
});
</script>
<template>
  <section>
    <h3>{{ i18n.t("brew.report.volumes") }}</h3>
    <p class="hint">{{ i18n.t("brew.report.reference") }}</p>
    <dl>
      <dt><strong>{{ i18n.t("brew.report.total_water") }}</strong></dt>
      <dd>{{ value(report.volumes.total_water_l, "l") }}</dd>
    </dl>
    <ReportBar
      v-if="report.volumes.total_water_l !== null"
      :segments="segments"
      :maximum="report.volumes.total_water_l"
    />
    <dl>
      <template v-for="item in water" :key="item.key">
        <dt>
          <span class="swatch" :style="{ background: item.color }" aria-hidden="true" />{{
            i18n.t(`brew.report.${item.key}`)
          }}
        </dt>
        <dd>{{ value(item.liters, "l") }}</dd>
      </template>
    </dl>
    <div v-for="row in rows" :key="row.key">
      <dl>
        <dt>{{ checkpointText(report, `${row.key}`) }}</dt>
        <dd>{{ value(row.actual, "l") }}</dd>
      </dl>
      <ReportBar
        v-if="row.actual !== null"
        :segments="[{ value: row.actual }]"
        :maximum="maximum"
      />
      <p v-if="row.plan !== null" class="hint">
        {{ i18n.t("brew.report.plan") }} {{ value(row.plan, "l") }} ·
        {{ i18n.t("brew.report.delta") }} {{ value(row.delta, "l", true) }}
      </p>
    </div>
    <dl>
      <template v-for="[key, amount, unit, signed] in balance" :key="key">
        <dt>{{ i18n.t(`brew.report.${key}`) }}</dt>
        <dd>{{ value(amount, unit, signed) }}</dd>
      </template>
    </dl>
    <p class="hint">{{ i18n.t("brew.report.water_loss_note") }}</p>
  </section>
</template>

<style scoped>
.swatch {
  display: inline-block;
  width: 0.65rem;
  height: 0.65rem;
  margin-inline-end: 0.35rem;
}
</style>
