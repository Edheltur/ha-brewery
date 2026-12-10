<script setup lang="ts">
import { computed } from "vue";
import ReportChart from "../../charts/report-chart.vue";
import type { BrewReport } from "../use-brew-report";
import { useRecipeScreenUi } from "../recipe-screen-ui";
import { useReportFormat } from "./report-format";
import { coolingPoints } from "./report-timeline";

const props = defineProps<{ report: BrewReport }>();
const { hass } = useRecipeScreenUi();
const { i18n, value } = useReportFormat();
const stage = computed(() => props.report.stages.find(({ stage }) => stage === "cooling"));
const points = computed(() =>
  stage.value ? coolingPoints(stage.value, props.report.cooling) : [],
);
const target = computed(() =>
  props.report.cooling_target_c === null
    ? []
    : [{ value: props.report.cooling_target_c, label: i18n.value.t("brew.report.cooling_goal") }],
);
const chiller = computed(() =>
  props.report.chiller_type === null
    ? "—"
    : i18n.value.t(`batch.chiller_types.${props.report.chiller_type}.title`),
);
</script>

<template>
  <section>
    <h3>{{ i18n.t("process.stages.cooling.title") }}</h3>
    <dl>
      <dt>{{ i18n.t("brew.report.first_temperature") }}</dt>
      <dd>{{ value(points[0]?.y ?? null, i18n.t("units.temperature.C")) }}</dd>
      <template v-if="points.length > 1">
        <dt>{{ i18n.t("brew.report.last_temperature") }}</dt>
        <dd>{{ value(points[points.length - 1].y, i18n.t("units.temperature.C")) }}</dd>
      </template>
      <dt>{{ i18n.t("brew.fields.cooling_duration") }}</dt>
      <dd>
        {{ stage?.finished ? value(stage.elapsed_seconds, i18n.t("brew.report.seconds")) : "—" }}
      </dd>
      <dt>{{ i18n.t("brew.fields.cooling_rate") }}</dt>
      <dd>{{ value(report.cooling_c_per_minute, i18n.t("brew.report.c_per_min")) }}</dd>
      <dt>{{ i18n.t("batch.fields.chiller_type") }}</dt>
      <dd>{{ chiller }}</dd>
      <dt>{{ i18n.t("batch.fields.use_prechiller") }}</dt>
      <dd>
        {{
          report.use_prechiller === null
            ? "—"
            : i18n.t(report.use_prechiller ? "brew.report.yes" : "brew.report.no")
        }}
      </dd>
      <dt>{{ i18n.t("brew.report.cooling_goal") }}</dt>
      <dd>{{ value(report.cooling_target_c, i18n.t("units.temperature.C")) }}</dd>
      <template v-if="points.length === 1">
        <dt>{{ i18n.t("brew.report.chart_time") }}</dt>
        <dd>{{ value(points[0].x, "1") }}</dd>
      </template>
    </dl>
    <ReportChart
      v-if="points.length > 1"
      :points="points"
      mode="pchip"
      :locale="hass?.language ?? 'en'"
      :number-format="hass?.locale?.number_format"
      :dark="hass?.themes?.darkMode ?? false"
      :title="i18n.t('brew.measurements.temperature.title')"
      :x-label="i18n.t('brew.report.chart_time')"
      :y-label="i18n.t('units.temperature.C')"
      :values-label="i18n.t('brew.report.chart_values')"
      :unavailable-label="i18n.t('ui.states.unavailable')"
      :x-min="0"
      :y-annotations="target"
      color="#38BBD5"
    />
  </section>
</template>
